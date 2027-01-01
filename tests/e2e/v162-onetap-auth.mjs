#!/usr/bin/env node
/**
 * Linketic v1.6.2 Google One Tap 前端与浏览器回归测试
 *
 * 运行方式：
 *   node tests/e2e/v162-onetap-auth.mjs
 *   node tests/e2e/v162-onetap-auth.mjs apps/dashboard/dist
 *   CHROMIUM_PATH=/path/to/chrome node tests/e2e/v162-onetap-auth.mjs static/dashboard
 *
 * 说明：
 *   - 仅加载本地静态构建产物并使用合成接口响应，不访问真实 Google 或任何线上站点。
 *   - 场景 A：login / register 两次同步重复 GIS 回调仅提交 1 次，校验 context / auto_select / 展示标题。
 *   - 场景 B：One Tap 首次 503 失败后重放旧回调仍不二次提交，点击普通「Google 登录」按钮新建事务并完成重试。
 *   - 场景 C：forgot-password、关闭注册、仅开 home + 关闭展示区 + 锁定深色主题下不弹出 One Tap，零 pageerror。
 */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { chromium } from "@playwright/test";

const DIST_ROOT = resolve(process.argv[2] || "apps/dashboard/dist");
const ORIGIN = "https://app.example.com";
const SYSTEM_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const SYNTHETIC_GIS_SDK = `
window.events = [];
window.configs = [];
window.tokenClientCalls = 0;
window.google = {
  accounts: {
    id: {
      initialize(cfg) {
        window.config = cfg;
        window.configs.push(cfg);
        window.events.push(cfg.context);
      },
      prompt() {
        window.events.push("prompt");
      },
      cancel() {
        window.events.push("cancel");
      }
    },
    oauth2: {
      initTokenClient(cfg) {
        return {
          requestAccessToken() {
            window.tokenClientCalls += 1;
            window.events.push("oauth2_request");
            cfg.callback({ access_token: "mock-access-token" });
          }
        };
      }
    }
  }
};
`;

const DEFAULT_LEGAL_ITEMS = ["terms", "privacy"].map((doc) => ({
  document: doc,
  version: "sample",
  id: doc,
}));

function buildBaseMeta() {
  return {
    auth_mode: "live",
    google_enabled: true,
    google_client_id: "mock-client-id.apps.googleusercontent.com",
    enable_google_onetap: true,
    google_onetap_pages: ["home", "login", "register"],
    allow_registration: true,
    web_origin: "https://www.example.com",
    auth_stage: {
      enabled: true,
      headline: "站长自定义展示标题",
    },
  };
}

function resolveLaunchOptions() {
  const explicit = process.env.CHROMIUM_PATH?.trim();
  if (explicit) {
    return { headless: true, executablePath: explicit };
  }
  if (process.platform === "win32" && existsSync(SYSTEM_CHROME)) {
    return { headless: true, executablePath: SYSTEM_CHROME };
  }
  return { headless: true };
}

function resolveStaticFile(pathname) {
  const decoded = decodeURIComponent(pathname);
  const safeRel = normalize(decoded).replace(/^([/\\]+|\.\.([/\\]|$))+/, "");
  const candidate = resolve(DIST_ROOT, safeRel);
  if (!candidate.startsWith(DIST_ROOT)) {
    return null;
  }
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return candidate;
  }
  return null;
}

function parseJsonBody(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function createInterceptedContext(browser, state) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 1440, height: 920 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (err) => state.pageErrors.push(err.message));

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;

    if (url.origin === "https://accounts.google.com" && pathname === "/gsi/client") {
      return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: SYNTHETIC_GIS_SDK });
    }
    if (url.origin !== ORIGIN) {
      return route.abort();
    }

    if (pathname.startsWith("/api/")) {
      if (pathname.endsWith("/social/start")) {
        const body = parseJsonBody(req.postData());
        const tx = state.nextTransaction();
        state.socialStarts.push({ transaction: tx, body });
        return route.fulfill({ json: { transaction: tx, nonce: `nonce-${tx}` } });
      }
      if (pathname.endsWith("/google/credential")) {
        const body = parseJsonBody(req.postData());
        state.credentialPosts.push(body);
        const reply = state.onCredentialPost(body, state.credentialPosts.length);
        return route.fulfill(reply);
      }
      if (pathname.endsWith("/meta")) {
        return route.fulfill({ json: state.meta });
      }
      if (pathname.endsWith("/legal")) {
        return route.fulfill({ json: { items: DEFAULT_LEGAL_ITEMS } });
      }
      if (pathname.endsWith("/auth/bootstrap")) {
        return route.fulfill({ json: { authenticated: false, csrf: "mock-csrf" } });
      }
      return route.fulfill({ json: { authenticated: false, csrf: "mock-csrf" } });
    }

    const staticFile = resolveStaticFile(pathname);
    if (staticFile) {
      return route.fulfill({ path: staticFile });
    }
    if (pathname.endsWith(".js")) {
      return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: "" });
    }
    if (req.resourceType() === "document") {
      return route.fulfill({ path: join(DIST_ROOT, "index.html") });
    }
    return route.abort();
  });

  return { context, page };
}

function createScenarioState(overrides = {}) {
  let txSeq = 0;
  return {
    meta: buildBaseMeta(),
    socialStarts: [],
    credentialPosts: [],
    pageErrors: [],
    nextTransaction() {
      txSeq += 1;
      return `mocktx-${txSeq}`;
    },
    onCredentialPost() {
      return { json: { next: "pending" } };
    },
    ...overrides,
  };
}

/** 场景 A：login / register 两次同步重复 GIS 回调仅提交 1 次。 */
async function runScenarioA(browser) {
  for (const [pagePath, expectedContext] of [
    ["login", "signin"],
    ["register", "signup"],
  ]) {
    const state = createScenarioState();
    const { context, page } = await createInterceptedContext(browser, state);
    try {
      await page.goto(`${ORIGIN}/${pagePath}`);
      await page.waitForFunction(() => window.events?.includes("prompt"));

      assert.equal(await page.evaluate(() => window.config.context), expectedContext);
      assert.equal(await page.evaluate(() => window.config.auto_select), false);
      assert.equal(
        await page.locator(".lk-auth-stage-headline").innerText(),
        state.meta.auth_stage.headline,
      );

      await page.evaluate(() => {
        const emit = window.config.callback;
        emit({ credential: "mock-onetap-token" });
        emit({ credential: "mock-onetap-token" });
      });
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(150);

      assert.equal(state.socialStarts.length, 1, `${pagePath}: 应仅发起 1 次 social/start`);
      assert.equal(state.credentialPosts.length, 1, `${pagePath}: 两次同步回调仅允许提交 1 次`);
      assert.equal(state.credentialPosts[0].transaction, state.socialStarts[0].transaction);
      assert.equal(state.credentialPosts[0].entry, "onetap");
      assert.deepEqual(state.pageErrors, [], `${pagePath}: 不应出现 pageerror`);
      console.log(`场景A [${pagePath}] PASS: context=${expectedContext}, credentialPosts=${state.credentialPosts.length}`);
    } finally {
      await context.close();
    }
  }
}

/** 场景 B：One Tap 首次 503 失败后重放旧回调不二次提交，点击普通按钮新建事务完成重试。 */
async function runScenarioB(browser) {
  const txNames = ["mocktx-onetap", "mocktx-retry"];
  let txIdx = 0;
  let credentialAttempts = 0;
  const state = createScenarioState({
    nextTransaction() {
      const name = txNames[txIdx] ?? `mocktx-extra-${txIdx + 1}`;
      txIdx += 1;
      return name;
    },
    onCredentialPost() {
      credentialAttempts += 1;
      if (credentialAttempts === 1) {
        return {
          status: 503,
          contentType: "application/problem+json; charset=utf-8",
          body: JSON.stringify({
            type: "about:blank",
            title: "身份验证服务暂不可用",
            status: 503,
            detail: "上游身份验证服务暂时不可用，请稍后重试。",
          }),
        };
      }
      return {
        status: 200,
        json: { next: "complete", csrf: "mock-csrf-retry" },
      };
    },
  });

  const { context, page } = await createInterceptedContext(browser, state);
  try {
    await page.goto(`${ORIGIN}/login`);
    await page.waitForFunction(() => window.events?.includes("prompt"));

    const firstCredentialResp = page.waitForResponse(
      (resp) => resp.url().endsWith("/api/v1/auth/google/credential") && resp.status() === 503,
    );
    await page.evaluate(() => {
      const emit = window.config.callback;
      emit({ credential: "mock-onetap-token-1" });
      emit({ credential: "mock-onetap-token-1" });
    });
    await firstCredentialResp;

    const alertText = await page.locator('[role="alert"]').first().innerText();
    assert.ok(
      alertText.includes("暂时不可用") || alertText.includes("503"),
      `预期页面展示 503 错误提示，实际为: ${alertText}`,
    );
    assert.equal(state.credentialPosts.length, 1, "首次 503 期间重复回调仅允许提交 1 次");
    assert.equal(state.credentialPosts[0].transaction, "mocktx-onetap");
    assert.equal(state.credentialPosts[0].entry, "onetap");

    // 错误出现后再次触发旧回调，原地 consumed 标记必须阻止二次提交
    await page.evaluate(() => {
      window.config.callback({ credential: "mock-onetap-token-replay" });
    });
    await page.waitForTimeout(250);
    assert.equal(state.credentialPosts.length, 1, "503 失败后重放旧 One Tap 回调仍不得二次提交");

    const retryCredentialResp = page.waitForResponse(
      (resp) => resp.url().endsWith("/api/v1/auth/google/credential") && resp.status() === 200,
    );
    const googleBtn = page.getByRole("button", { name: "使用 Google 账号登录" });
    await googleBtn.click();
    const retryResp = await retryCredentialResp;
    assert.deepEqual(await retryResp.json(), { next: "complete", csrf: "mock-csrf-retry" });
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(200);

    assert.ok(state.socialStarts.length >= 2, "手动重试必须发起新的 social/start");
    assert.equal(state.socialStarts[0].transaction, "mocktx-onetap");
    assert.equal(state.socialStarts[1].transaction, "mocktx-retry");
    assert.notEqual(state.socialStarts[0].transaction, state.socialStarts[1].transaction);

    assert.equal(state.credentialPosts.length, 2, "最终 credential 提交总数应恰为 2");
    assert.equal(state.credentialPosts[1].transaction, "mocktx-retry");
    assert.equal(state.credentialPosts[1].entry, "button");
    assert.equal(state.credentialPosts[1].credential, "mock-access-token");
    assert.equal(await page.evaluate(() => window.tokenClientCalls), 1);
    assert.deepEqual(state.pageErrors, [], "场景 B 不应出现 pageerror");

    console.log(
      `场景B [503后手动重试] PASS: socialStarts=${state.socialStarts.map((s) => s.transaction).join(",")}, credentialPosts=${state.credentialPosts.length}`,
    );
  } finally {
    await context.close();
  }
}

/** 场景 C：door/gate 关闭与深色外观锁定下不触发 One Tap。 */
async function runScenarioC(browser) {
  const cases = [
    {
      name: "forgot-password",
      path: "/forgot-password",
      configure(meta) {
        return meta;
      },
      async waitReady(page) {
        await page.waitForSelector('input[type="email"]');
      },
    },
    {
      name: "register-closed",
      path: "/register",
      configure(meta) {
        meta.allow_registration = false;
        return meta;
      },
      async waitReady(page) {
        await page.waitForSelector(".lk-auth-shell");
        await page.waitForFunction(
          () => !document.querySelector(".lk-auth-form-skeleton"),
        );
      },
    },
    {
      name: "login-home-only-dark-locked",
      path: "/login",
      configure(meta) {
        meta.google_onetap_pages = ["home"];
        meta.auth_stage.enabled = false;
        meta.site_appearance = { theme_default: "dark", allow_user_theme_switch: false };
        Object.assign(meta, meta.site_appearance);
        return meta;
      },
      async waitReady(page) {
        await page.waitForSelector('input[type="email"]');
      },
      async extraAssert(page) {
        assert.equal(await page.locator(".lk-auth-stage, .lk-theme-toggle").count(), 0);
        assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
      },
    },
  ];

  for (const item of cases) {
    const state = createScenarioState();
    item.configure(state.meta);
    const { context, page } = await createInterceptedContext(browser, state);
    try {
      await page.goto(`${ORIGIN}${item.path}`);
      await item.waitReady(page);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(200);

      assert.equal(
        await page.evaluate(() => Boolean(window.events?.includes("prompt"))),
        false,
        `${item.name}: 不应弹出 One Tap`,
      );
      assert.equal(state.socialStarts.length, 0, `${item.name}: 不应发起 social/start`);
      assert.equal(state.credentialPosts.length, 0, `${item.name}: 不应提交 credential`);
      if (item.extraAssert) {
        await item.extraAssert(page);
      }
      assert.deepEqual(state.pageErrors, [], `${item.name}: 不应出现 pageerror`);
      console.log(`场景C [${item.name}] PASS`);
    } finally {
      await context.close();
    }
  }
}

async function main() {
  assert.ok(
    existsSync(join(DIST_ROOT, "index.html")),
    `缺少控制台构建产物: ${join(DIST_ROOT, "index.html")}`,
  );
  const browser = await chromium.launch(resolveLaunchOptions());
  try {
    await runScenarioA(browser);
    await runScenarioB(browser);
    await runScenarioC(browser);
    console.log("PASS");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
