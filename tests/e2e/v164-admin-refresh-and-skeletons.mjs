#!/usr/bin/env node
/**
 * Linketic v1.6.4 运营后台首刷卡死、KPI 空安全、bootstrap 超时恢复与全站 1:1 骨架屏 TDD 回归测试
 *
 * 运行方式：
 *   node tests/e2e/v164-admin-refresh-and-skeletons.mjs
 *   node tests/e2e/v164-admin-refresh-and-skeletons.mjs apps/admin/dist apps/dashboard/dist
 *   CHROMIUM_PATH=/path/to/chrome node tests/e2e/v164-admin-refresh-and-skeletons.mjs <adminDist> <dashboardDist>
 *
 * 约束：
 *   - 仅加载本地静态构建产物并使用纯合成接口响应，零外部联网。
 *   - 覆盖 5 个用例：
 *     1. Admin 10 条路由在「API 先于分片返回」「分片先于 API 返回」两种时序下的首刷与连续刷新不卡骨架屏、FiberRoot 空闲、事件次数 <= 2、零错误。
 *     2. Admin Overview KPI 缺字段空安全（不抛 toLocaleString 错误、不出现「后台页面异常」）。
 *     3. Admin bootstrap HTTP 503 与 abort 可恢复（不卡死骨架屏、不误踢 /login、展示「重新检查会话」并在恢复后正常进入 /settings/general）。
 *     4. Admin 1:1 真实结构骨架屏 DOM 断言（6/4/6 子页签、右侧分组标识、brand-assets-grid、split-section、promo-grid、templates-workbench、5 列 KPI、侧栏精确高亮）。
 *     5. Dashboard 4 条路由骨架屏与无死循环断言（/account/profile、/w/p-demo/settings、/w/p-demo/billing、/w/p-demo/analytics）。
 */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { chromium } from "@playwright/test";

const ADMIN_DIST = resolve(process.argv[2] || "apps/admin/dist");
const DASHBOARD_DIST = resolve(process.argv[3] || "apps/dashboard/dist");
const ADMIN_ORIGIN = "https://admin.example.com";
const DASH_ORIGIN = "https://app.example.com";
const SYSTEM_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const ADMIN_CASE1_ROUTES = [
  { path: "/settings/general", expectedTitle: "基础与品牌" },
  { path: "/", expectedTitle: "运营工作台" },
  { path: "/users", expectedTitle: "客户管理" },
  { path: "/invoices", expectedTitle: "账单与交易" },
  { path: "/flags", expectedTitle: "功能开关" },
  { path: "/settings/mail-templates", expectedTitle: "邮件模板" },
  { path: "/settings/plans", expectedTitle: "套餐与定价" },
  { path: "/settings/promos", expectedTitle: "营销活动" },
  { path: "/settings/upgrade", expectedTitle: "系统升级" },
  { path: "/settings/captcha", expectedTitle: "安全校验" },
];

const SYNTHETIC_STAFF_BOOTSTRAP = {
  authenticated: true,
  dev_login_enabled: false,
  csrf: "mock-staff-csrf",
  role: "super_admin",
  staff: {
    id: "st-demo-1",
    display_name: "测试超管",
    label: "测试超管",
    email: "admin@example.com",
    role: "super_admin",
    state: "active",
  },
};

const SYNTHETIC_OVERVIEW_FULL = {
  kpis: {
    users_total: 12,
    users_active: 10,
    workspaces_total: 4,
    resources_total: 28,
    resources_active: 25,
    domains_custom: 2,
    domains_active: 2,
    tickets_open: 1,
    tickets_pending_approval: 0,
    reports_pending: 0,
    appeals_pending: 0,
    invoices_paid_count: 3,
    invoices_paid_minor: 9900,
    mail_sent_24h: 18,
    mail_failed_24h: 0,
    flags_enabled: 5,
  },
  settings_summary: {
    brand_name: "Linketic 合成品牌",
    allow_registration: true,
    captcha_provider: "builtin",
    mail_mode: "smtp",
    billing_mode: "stripe",
    legal_published_count: 9,
    allow_indexing: true,
    domain_mode: "caddy",
    threat_mode: "webrisk",
    tickets_enabled: true,
    maintenance_mode: false,
  },
  recent_audit: [],
  recent_tickets: [],
};

const SYNTHETIC_BRAND_ASSETS = {
  brand_assets: {
    logo_light_url: "/favicon.svg",
    logo_dark_url: "/favicon.svg",
    favicon_url: "/favicon.svg",
    og_image_url: "",
    footer_qr_1_url: "",
    footer_qr_2_url: "",
  },
};

const SYNTHETIC_GENERAL_SETTINGS = {
  brand_name: "Linketic 合成品牌",
  subtitle: "合成测试站点",
  icp_number: "",
  public_security_beian: "",
  telecom_license: "",
  support_email: "support@example.com",
  abuse_email: "abuse@example.com",
  allow_registration: true,
  effective_allow_registration: true,
  public_registration_flag: true,
  announcement_enabled: false,
  announcement_text: "",
  announcement_url: "",
  maintenance_mode: false,
  maintenance_message: "",
  min_password_length: 8,
  closure_cooling_days: 30,
  super_admin_idle_minutes: 60,
  staff_idle_minutes: 30,
  staff_session_ttl_hours: 8,
  auth_mode: "live",
  google_enabled: false,
  google_client_id: "",
  has_google_client_secret: false,
  enable_google_onetap: false,
  google_onetap_pages: [],
  effective_google_onetap_pages: [],
  github_enabled: false,
  github_client_id: "",
  has_github_client_secret: false,
  github_redirect_url: "",
  runtime_origins: {
    web_origin: "https://www.example.com",
    app_origin: "https://app.example.com",
    staff_origin: "https://admin.example.com",
    short_host: "s.example.com",
    file_host: "f.example.com",
  },
  version: 1,
  updated_at: "2027-01-01T00:00:00Z",
};

const SYNTHETIC_UPGRADE_OVERVIEW = {
  version: "v1.6.3",
  stage: "stable",
  deploy_mode: "docker",
  commit: "0000000",
  build_time: "2027-01-01T00:00:00Z",
  os: "linux",
  arch: "amd64",
  db_schema_applied: 10,
  db_schema_expected: 10,
  disk_free_bytes: 10 * 1024 * 1024 * 1024,
  disk_free_status: "ok",
  helper_configured: false,
  upgrade_allow_live_exec: false,
  live_exec_ready: false,
  default_github_repo: "example/linketic",
  upgrade_config: {
    source_mode: "github_release",
    github_repo: "example/linketic",
    has_github_token: false,
    channel: "stable",
    feed_url: "",
    auto_check: false,
    keep_backups: 3,
    allow_prerelease: false,
    has_feed_token: false,
  },
  active_run: null,
  recent_runs: [],
  backups: [],
};

const SYNTHETIC_DASH_USER = {
  id: "u-demo-1",
  email: "demo@example.com",
  display_name: "合成演示用户",
  state: "active",
  time_zone: "Asia/Shanghai",
  mfa: false,
  methods: ["password"],
};

const SYNTHETIC_DASH_WORKSPACE = {
  id: "ws-demo-1",
  slug: "p-demo",
  name: "演示空间",
  kind: "personal",
  role: "owner",
  tier: "free",
  region: "global",
  state: "active",
};

const SYNTHETIC_DASH_META = {
  auth_mode: "live",
  google_enabled: false,
  github_enabled: false,
  allow_registration: true,
  brand_name: "Linketic 合成品牌",
  brand_assets: {
    logo_light_url: "/favicon.svg",
    logo_dark_url: "/favicon.svg",
    favicon_url: "/favicon.svg",
  },
  site_appearance: {
    theme_default: "light",
    allow_user_theme_switch: true,
  },
  web_origin: "https://www.example.com",
};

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

function resolveStaticFile(distRoot, pathname) {
  const decoded = decodeURIComponent(pathname);
  const safeRel = normalize(decoded).replace(/^([/\\]+|\.\.([/\\]|$))+/, "");
  const candidate = resolve(distRoot, safeRel);
  if (!candidate.startsWith(distRoot)) {
    return null;
  }
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return candidate;
  }
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRouteChunkAsset(pathname) {
  if (!pathname.startsWith("/assets/") || !pathname.endsWith(".js")) return false;
  const name = pathname.slice("/assets/".length);
  if (
    name.startsWith("index-") ||
    name.startsWith("vendor-") ||
    name.startsWith("rolldown-runtime-")
  ) {
    return false;
  }
  return true;
}

function buildAdminApiResponse(pathname) {
  if (pathname === "/staff/auth/bootstrap") {
    return { json: SYNTHETIC_STAFF_BOOTSTRAP };
  }
  if (pathname === "/api/v1/staff/overview") {
    return { json: SYNTHETIC_OVERVIEW_FULL };
  }
  if (pathname === "/api/v1/staff/settings/brand-assets") {
    return { json: SYNTHETIC_BRAND_ASSETS };
  }
  if (pathname === "/api/v1/staff/settings/general") {
    return { json: SYNTHETIC_GENERAL_SETTINGS };
  }
  if (pathname === "/api/v1/staff/settings/plans") {
    return { json: { items: [] } };
  }
  if (pathname === "/api/v1/staff/settings/billing-config") {
    return { json: {} };
  }
  if (pathname === "/api/v1/staff/settings/promos") {
    return { json: { items: [], version: 1, updated_at: "2027-01-01T00:00:00Z" } };
  }
  if (pathname === "/api/v1/staff/settings/mail-templates") {
    return { json: { items: [] } };
  }
  if (pathname === "/api/v1/staff/settings/mail") {
    return { json: { mode: "smtp", host: "", port: 587, from: "", version: 1 } };
  }
  if (pathname === "/api/v1/staff/captcha") {
    return {
      json: {
        active_provider: "builtin",
        enable_login: true,
        enable_register: true,
        enable_forgot_password: true,
        enable_staff_login: true,
        providers: {},
        version: 1,
        updated_at: "2027-01-01T00:00:00Z",
      },
    };
  }
  if (pathname === "/api/v1/staff/system/upgrade") {
    return { json: SYNTHETIC_UPGRADE_OVERVIEW };
  }
  if (pathname === "/api/v1/staff/system/health") {
    return {
      json: {
        postgres: { ok: true, status: "ok", latency_ms: 2 },
        redis: { ok: true, status: "ok", latency_ms: 1 },
        minio: { ok: true, configured: true, status: "ok" },
        outbox: { pending: 0, failed: 0, backlog: 0 },
        probes: { targets_total: 1, targets_healthy: 1, down: 0 },
      },
    };
  }
  if (
    pathname === "/api/v1/staff/users" ||
    pathname === "/api/v1/staff/invoices" ||
    pathname === "/api/v1/staff/workspaces" ||
    pathname === "/api/v1/staff/flags"
  ) {
    return { json: { items: [], next_cursor: null } };
  }
  if (pathname.startsWith("/staff/auth/captcha/config")) {
    return { json: { enabled: false, provider: "none" } };
  }
  return { json: { items: [] } };
}

function buildDashboardApiResponse(pathname) {
  if (pathname === "/api/v1/auth/bootstrap") {
    return { json: { authenticated: true, csrf: "mock-dash-csrf" } };
  }
  if (pathname === "/api/v1/me") {
    return { json: SYNTHETIC_DASH_USER };
  }
  if (pathname === "/api/v1/workspaces") {
    return { json: { items: [SYNTHETIC_DASH_WORKSPACE], next_cursor: null } };
  }
  if (pathname === "/api/v1/meta") {
    return { json: SYNTHETIC_DASH_META };
  }
  if (pathname === "/api/v1/legal") {
    return {
      json: {
        items: ["terms", "privacy"].map((doc) => ({
          id: doc,
          document: doc,
          version: "sample",
        })),
      },
    };
  }
  if (pathname === "/api/v1/plans") {
    return { json: { items: [] } };
  }
  if (pathname === "/api/v1/me/notifications") {
    return { json: { items: [] } };
  }
  if (pathname === "/api/v1/workspaces/ws-demo-1/billing") {
    return {
      json: {
        tier: "free",
        state: "active",
        currency: "CNY",
        usage: [],
        subscription: null,
      },
    };
  }
  if (pathname === "/api/v1/workspaces/ws-demo-1/billing/invoices") {
    return { json: { items: [] } };
  }
  if (pathname === "/api/v1/workspaces/ws-demo-1/analytics") {
    return { json: { totals: {}, series: [], breakdown: {} } };
  }
  if (pathname === "/api/v1/workspaces/ws-demo-1/resources") {
    return { json: { items: [], next_cursor: null } };
  }
  if (pathname === "/api/v1/workspaces/ws-demo-1/domains") {
    return { json: { items: [] } };
  }
  return { json: { items: [] } };
}

async function createPageWithCounters(browser, origin, distRoot, routeHandler) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 1440, height: 920 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);

  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  await page.addInitScript(() => {
    window.__lkBrandUpdatedCount = 0;
    window.addEventListener("lk-admin-brand-updated", () => {
      window.__lkBrandUpdatedCount += 1;
    });
  });

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;

    if (url.origin !== origin) {
      return route.abort();
    }

    const handled = await routeHandler(route, req, url, pathname);
    if (handled) return;

    const staticFile = resolveStaticFile(distRoot, pathname);
    if (staticFile) {
      return route.fulfill({ path: staticFile });
    }
    if (pathname.endsWith(".js")) {
      return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: "" });
    }
    if (req.resourceType() === "document") {
      return route.fulfill({ path: join(distRoot, "index.html") });
    }
    return route.abort();
  });

  return { context, page, pageErrors, consoleErrors };
}

async function inspectFiberAndEvents(page) {
  return page.evaluate(() => {
    const rootEl = document.getElementById("root");
    let fiber = { found: false, pendingLanes: -1, hasCallback: true, callbackNodeType: "missing" };
    if (rootEl) {
      const containerKey = Object.keys(rootEl).find(
        (k) => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"),
      );
      if (containerKey) {
        const node = rootEl[containerKey];
        const root = node?.stateNode;
        if (root && typeof root.pendingLanes === "number") {
          fiber = {
            found: true,
            pendingLanes: root.pendingLanes,
            hasCallback: root.callbackNode !== null && root.callbackNode !== undefined,
            callbackNodeType: root.callbackNode ? typeof root.callbackNode : "null",
          };
        }
      } else if (rootEl._reactRootContainer?._internalRoot) {
        const root = rootEl._reactRootContainer._internalRoot;
        fiber = {
          found: true,
          pendingLanes: root.pendingLanes,
          hasCallback: root.callbackNode !== null && root.callbackNode !== undefined,
          callbackNodeType: root.callbackNode ? typeof root.callbackNode : "null",
        };
      }
    }

    const h1 = document.querySelector("h1");
    const skeletonCount = document.querySelectorAll(".lk-page-skeleton").length;
    return {
      fiber,
      skeletonCount,
      h1Text: h1 ? (h1.textContent || "").trim() : "",
      h1Visible: Boolean(h1 && h1.offsetParent !== null),
      brandUpdatedCount: window.__lkBrandUpdatedCount ?? 0,
      pathname: window.location.pathname,
    };
  });
}

async function assertRouteSettled(page, pageErrors, consoleErrors, label, expectedTitle) {
  let exitError = null;
  try {
    await page.waitForFunction(
      () => {
        const skel = document.querySelector(".lk-page-skeleton");
        const h1 = document.querySelector("h1");
        return !skel && Boolean(h1 && h1.textContent && h1.textContent.trim().length > 0);
      },
      null,
      { timeout: 3000 },
    );
  } catch (err) {
    exitError = err;
  }

  // 给自激死循环一个短稳态观察窗口
  await page.waitForTimeout(250);
  const snap = await inspectFiberAndEvents(page);

  const problems = [];
  if (exitError) {
    problems.push(
      `3s 内未退出 .lk-page-skeleton 或未渲染真实 h1（skeletonCount=${snap.skeletonCount}, h1="${snap.h1Text}"）`,
    );
  } else {
    assert.equal(snap.skeletonCount, 0, `${label}: 稳态下仍存在 .lk-page-skeleton`);
    if (expectedTitle) {
      if (!snap.h1Text.includes(expectedTitle)) {
        problems.push(`预期 h1 包含 "${expectedTitle}"，实际为 "${snap.h1Text}"`);
      }
    } else if (!snap.h1Text) {
      problems.push("h1 文本为空");
    }
  }

  if (!snap.fiber.found) {
    problems.push("未找到 React FiberRoot（无法校验 pendingLanes/callbackNode）");
  } else {
    if (snap.fiber.pendingLanes !== 0) {
      problems.push(`FiberRoot pendingLanes=${snap.fiber.pendingLanes} (预期 0)`);
    }
    if (snap.fiber.hasCallback) {
      problems.push(`FiberRoot callbackNode 非空 (${snap.fiber.callbackNodeType})`);
    }
  }

  if (snap.brandUpdatedCount > 2) {
    problems.push(`lk-admin-brand-updated 触发 ${snap.brandUpdatedCount} 次 (预期 <= 2)`);
  }
  if (pageErrors.length > 0) {
    problems.push(`pageerror(${pageErrors.length}): ${pageErrors.join(" | ")}`);
  }
  if (consoleErrors.length > 0) {
    problems.push(`console.error(${consoleErrors.length}): ${consoleErrors.join(" | ")}`);
  }

  if (problems.length > 0) {
    throw new Error(`${label}: ${problems.join("; ")}`);
  }
}

/** 用例 1：首刷 & 连续刷新不卡骨架屏（2 种时序 × 10 条 Admin 路由 × goto + reload） */
async function runCase1(browser) {
  const timings = [
    { name: "api_before_chunk", apiDelayMs: 0, chunkDelayMs: 180 },
    { name: "chunk_before_api", apiDelayMs: 180, chunkDelayMs: 0 },
  ];
  const failures = [];
  let totalChecks = 0;

  for (const timing of timings) {
    for (const routeItem of ADMIN_CASE1_ROUTES) {
      const { context, page, pageErrors, consoleErrors } = await createPageWithCounters(
        browser,
        ADMIN_ORIGIN,
        ADMIN_DIST,
        async (route, _req, _url, pathname) => {
          if (pathname.startsWith("/staff/auth/") || pathname.startsWith("/api/v1/staff/")) {
            if (timing.apiDelayMs > 0) await sleep(timing.apiDelayMs);
            await route.fulfill(buildAdminApiResponse(pathname));
            return true;
          }
          if (timing.chunkDelayMs > 0 && isRouteChunkAsset(pathname)) {
            await sleep(timing.chunkDelayMs);
            const staticFile = resolveStaticFile(ADMIN_DIST, pathname);
            if (staticFile) {
              await route.fulfill({ path: staticFile });
              return true;
            }
          }
          return false;
        },
      );

      try {
        // 首次访问
        totalChecks += 1;
        try {
          await page.goto(`${ADMIN_ORIGIN}${routeItem.path}`);
          await assertRouteSettled(
            page,
            pageErrors,
            consoleErrors,
            `[${timing.name}] goto ${routeItem.path}`,
            routeItem.expectedTitle,
          );
        } catch (err) {
          failures.push(err.message);
        }

        // 清空上一轮错误计数后执行连续刷新
        pageErrors.length = 0;
        consoleErrors.length = 0;
        totalChecks += 1;
        try {
          await page.reload();
          await assertRouteSettled(
            page,
            pageErrors,
            consoleErrors,
            `[${timing.name}] reload ${routeItem.path}`,
            routeItem.expectedTitle,
          );
        } catch (err) {
          failures.push(err.message);
        }
      } finally {
        await context.close();
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `失败 ${failures.length}/${totalChecks} 项；首条错误: ${failures[0]}；全部样本(前 6 条):\n  - ${failures.slice(0, 6).join("\n  - ")}`,
    );
  }
  return `2 种时序 × ${ADMIN_CASE1_ROUTES.length} 路由 × (goto+reload) 共 ${totalChecks} 项全绿`;
}

/** 用例 2：Overview KPI 缺字段空安全 */
async function runCase2(browser) {
  const { context, page, pageErrors, consoleErrors } = await createPageWithCounters(
    browser,
    ADMIN_ORIGIN,
    ADMIN_DIST,
    async (route, _req, _url, pathname) => {
      if (pathname === "/staff/auth/bootstrap") {
        await route.fulfill({ json: SYNTHETIC_STAFF_BOOTSTRAP });
        return true;
      }
      if (pathname === "/api/v1/staff/overview") {
        await route.fulfill({
          json: { kpis: { users_total: 5 }, settings_summary: { brand_name: "Linketic" } },
        });
        return true;
      }
      if (pathname === "/api/v1/staff/settings/brand-assets") {
        await route.fulfill({ json: { brand_assets: {} } });
        return true;
      }
      if (pathname.startsWith("/api/v1/staff/")) {
        await route.fulfill(buildAdminApiResponse(pathname));
        return true;
      }
      return false;
    },
  );

  try {
    await page.goto(`${ADMIN_ORIGIN}/`);
    await page.waitForFunction(
      () => {
        const text = document.body?.innerText || "";
        const hasCrash = text.includes("后台页面异常");
        const hasH1 = Boolean(document.querySelector("h1")?.textContent?.trim());
        const hasSkel = Boolean(document.querySelector(".lk-page-skeleton"));
        return hasCrash || (hasH1 && !hasSkel);
      },
      null,
      { timeout: 5000 },
    );
    await page.waitForTimeout(250);

    const bodyText = await page.evaluate(() => document.body?.innerText || "");
    assert.ok(
      !bodyText.includes("后台页面异常"),
      `Overview 缺 KPI 字段时触发错误边界「后台页面异常」；pageErrors=${JSON.stringify(pageErrors)}`,
    );
    assert.equal(
      await page.locator(".lk-page-skeleton").count(),
      0,
      "Overview 页面仍卡在骨架屏",
    );
    assert.deepEqual(
      pageErrors,
      [],
      `Overview 缺 KPI 字段时抛出 pageerror: ${pageErrors.join(" | ")}`,
    );
    assert.deepEqual(
      consoleErrors,
      [],
      `Overview 缺 KPI 字段时出现 console.error: ${consoleErrors.join(" | ")}`,
    );
    return "局部 KPI 缺失下 Overview 正常渲染、无错误边界与 pageerror";
  } finally {
    await context.close();
  }
}

/** 用例 3：bootstrap HTTP 503 与 abort 可恢复 UI */
async function runCase3(browser) {
  const modes = ["status503", "abort"];
  const failures = [];

  for (const mode of modes) {
    let recover = false;
    const { context, page } = await createPageWithCounters(
      browser,
      ADMIN_ORIGIN,
      ADMIN_DIST,
      async (route, _req, _url, pathname) => {
        if (pathname === "/staff/auth/bootstrap") {
          if (!recover) {
            if (mode === "status503") {
              await route.fulfill({
                status: 503,
                contentType: "application/problem+json; charset=utf-8",
                body: JSON.stringify({
                  type: "about:blank",
                  title: "服务暂不可用",
                  status: 503,
                  detail: "运营后台暂时不可用，请稍后重试。",
                }),
              });
            } else {
              await route.abort("failed");
            }
            return true;
          }
          await route.fulfill({ json: SYNTHETIC_STAFF_BOOTSTRAP });
          return true;
        }
        if (pathname.startsWith("/api/v1/staff/")) {
          await route.fulfill(buildAdminApiResponse(pathname));
          return true;
        }
        return false;
      },
    );

    try {
      await page.goto(`${ADMIN_ORIGIN}/settings/general`);
      await page.waitForFunction(
        () => !document.querySelector(".lk-page-skeleton"),
        null,
        { timeout: 4000 },
      );
      await page.waitForTimeout(150);

      const currentPath = await page.evaluate(() => window.location.pathname);
      assert.equal(
        currentPath,
        "/settings/general",
        `bootstrap ${mode} 误将用户踢到 ${currentPath}（预期保留在 /settings/general）`,
      );

      const retryBtn = page.getByRole("button", { name: "重新检查会话" });
      const btnCount = await retryBtn.count();
      assert.ok(btnCount > 0, `bootstrap ${mode} 未展示「重新检查会话」按钮`);
      assert.ok(await retryBtn.first().isVisible(), `bootstrap ${mode} 「重新检查会话」按钮不可见`);

      recover = true;
      await retryBtn.first().click();

      await page.waitForFunction(
        () => {
          const skel = document.querySelector(".lk-page-skeleton");
          const h1 = document.querySelector("h1")?.textContent?.trim() || "";
          return !skel && h1.includes("基础与品牌");
        },
        null,
        { timeout: 4000 },
      );
    } catch (err) {
      failures.push(`[${mode}] ${err.message}`);
    } finally {
      await context.close();
    }
  }

  if (failures.length > 0) {
    throw new Error(failures.join(" | "));
  }
  return "status503 与 abort 均保留原路径、展示可恢复卡片并成功重新检查进入 /settings/general";
}

async function readAdminSkeletonSnapshot(page) {
  return page.evaluate(() => {
    const skel = document.querySelector(".lk-page-skeleton");
    if (!skel) return null;

    const subtabsNav = skel.querySelector('[data-skeleton="settings-subtabs"]');
    const subtabs = skel.querySelectorAll('[data-skeleton="subtab"]');

    let hasGroupLabel = false;
    if (subtabsNav) {
      const explicitLabel = subtabsNav.querySelector(
        '.adm-underline-group-label, [data-skeleton="settings-group-label"], [data-skeleton="group-label"]',
      );
      if (explicitLabel) {
        const rect = explicitLabel.getBoundingClientRect();
        hasGroupLabel = rect.width > 0 && rect.height > 0;
      } else {
        const lastChild = subtabsNav.lastElementChild;
        if (lastChild && !lastChild.querySelector('[data-skeleton="subtab"]')) {
          const rect = lastChild.getBoundingClientRect();
          hasGroupLabel = rect.width > 0 && rect.height > 0;
        }
      }
    }

    const navGroups = Array.from(skel.querySelectorAll(".lk-ps-aside .lk-ps-nav-group"));
    const activePositions = [];
    navGroups.forEach((group, gIdx) => {
      const items = Array.from(group.querySelectorAll(".lk-ps-nav-item"));
      items.forEach((item, iIdx) => {
        if (item.getAttribute("data-active") === "true") {
          activePositions.push(`${gIdx}:${iIdx}`);
        }
      });
    });

    const promoGrid = skel.querySelector('[data-skeleton="promo-grid"]');
    const promoCardCount = promoGrid ? promoGrid.children.length : 0;

    return {
      variant: skel.getAttribute("data-variant"),
      subtabsCount: subtabs.length,
      hasSubtabsNav: Boolean(subtabsNav),
      hasGroupLabel,
      hasBrandAssetsGrid: Boolean(skel.querySelector('[data-skeleton="brand-assets-grid"]')),
      hasSplitSection: Boolean(skel.querySelector('[data-skeleton="split-section"]')),
      hasLegacySettingsSplit: Boolean(skel.querySelector(".lk-ps-settings-split")),
      hasKpi5: Boolean(skel.querySelector('.lk-kpi-strip[data-cols="5"]')),
      hasPromoGrid: Boolean(promoGrid),
      promoCardCount,
      hasTemplatesWorkbench: Boolean(skel.querySelector('[data-skeleton="templates-workbench"]')),
      activePositions,
    };
  });
}

/** 用例 4：Admin 1:1 真实结构骨架屏 DOM 断言 */
async function runCase4(browser) {
  // 侧栏二维索引对照 AdminShell.tsx STAFF_MENU_GROUPS：
  // 0=运营总览, 1=客户与资产(0=客户管理), 2=风控与交易(2=账单与交易),
  // 3=系统设置(0=站点与合规, 1=分发与邮件, 2=商业与风控), 4=运维与安全
  const cases = [
    {
      path: "/settings/general",
      expectedSubtabs: 6,
      requireGroupLabel: true,
      requireBrandAssetsGrid: true,
      requireSplitSection: true,
      forbidLegacySplit: true,
      expectedActive: "3:0",
      activeLabel: "站点与合规",
    },
    {
      path: "/settings/mail",
      expectedSubtabs: 4,
      requireGroupLabel: true,
      forbidLegacySplit: true,
      expectedActive: "3:1",
      activeLabel: "分发与邮件",
    },
    {
      path: "/settings/plans",
      expectedSubtabs: 6,
      requireGroupLabel: true,
      forbidLegacySplit: true,
      expectedActive: "3:2",
      activeLabel: "商业与风控",
    },
    {
      path: "/settings/upgrade",
      expectedSubtabs: 6,
      requireGroupLabel: true,
      requireKpi5: true,
      forbidLegacySplit: true,
      expectedActive: "3:2",
      activeLabel: "商业与风控",
    },
    {
      path: "/settings/captcha",
      expectedSubtabs: 6,
      requireGroupLabel: true,
      forbidLegacySplit: true,
      expectedActive: "3:2",
      activeLabel: "商业与风控",
    },
    {
      path: "/settings/promos",
      expectedSubtabs: 6,
      requireGroupLabel: true,
      requirePromoGrid: true,
      forbidLegacySplit: true,
      expectedActive: "3:0",
      activeLabel: "站点与合规",
    },
    {
      path: "/settings/mail-templates",
      expectedSubtabs: 4,
      requireGroupLabel: true,
      requireTemplatesWorkbench: true,
      forbidLegacySplit: true,
      expectedActive: "3:1",
      activeLabel: "分发与邮件",
    },
    {
      path: "/users",
      expectedActive: "1:0",
      activeLabel: "客户管理",
    },
    {
      path: "/invoices",
      expectedActive: "2:2",
      activeLabel: "账单与交易",
    },
  ];

  const failures = [];
  const activeByPath = {};

  for (const spec of cases) {
    const { context, page } = await createPageWithCounters(
      browser,
      ADMIN_ORIGIN,
      ADMIN_DIST,
      async (route, _req, _url, pathname) => {
        if (pathname === "/staff/auth/bootstrap") {
          await sleep(2500);
          try {
            await route.fulfill({ json: SYNTHETIC_STAFF_BOOTSTRAP });
          } catch {
            // 上下文可能已关闭，忽略
          }
          return true;
        }
        if (pathname.startsWith("/api/v1/staff/")) {
          await route.fulfill(buildAdminApiResponse(pathname));
          return true;
        }
        return false;
      },
    );

    try {
      await page.goto(`${ADMIN_ORIGIN}${spec.path}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".lk-page-skeleton", { timeout: 3000 });
      const snap = await readAdminSkeletonSnapshot(page);
      assert.ok(snap, `${spec.path}: 未读取到骨架屏节点`);
      activeByPath[spec.path] = snap.activePositions.join(",");

      const errs = [];
      if (typeof spec.expectedSubtabs === "number" && snap.subtabsCount !== spec.expectedSubtabs) {
        errs.push(`subtabs=${snap.subtabsCount} (预期 ${spec.expectedSubtabs})`);
      }
      if (spec.requireGroupLabel && !snap.hasGroupLabel) {
        errs.push("缺少右侧分组标识");
      }
      if (spec.requireBrandAssetsGrid && !snap.hasBrandAssetsGrid) {
        errs.push('缺少 [data-skeleton="brand-assets-grid"]');
      }
      if (spec.requireSplitSection && !snap.hasSplitSection) {
        errs.push('缺少 [data-skeleton="split-section"]');
      }
      if (spec.requireKpi5 && !snap.hasKpi5) {
        errs.push('缺少 .lk-kpi-strip[data-cols="5"]');
      }
      if (spec.requirePromoGrid) {
        if (!snap.hasPromoGrid) {
          errs.push('缺少 [data-skeleton="promo-grid"]');
        } else if (snap.promoCardCount !== 10) {
          errs.push(`promo-grid 卡片数=${snap.promoCardCount} (预期 10)`);
        }
      }
      if (spec.requireTemplatesWorkbench && !snap.hasTemplatesWorkbench) {
        errs.push('缺少 [data-skeleton="templates-workbench"]');
      }
      if (spec.forbidLegacySplit && snap.hasLegacySettingsSplit) {
        errs.push("仍残留旧版 .lk-ps-settings-split");
      }
      if (spec.expectedActive) {
        const actualActive = snap.activePositions.join(",");
        if (actualActive !== spec.expectedActive) {
          errs.push(
            `侧栏高亮=${actualActive || "无"} (预期 ${spec.expectedActive} 即「${spec.activeLabel}」)`,
          );
        }
      }

      if (errs.length > 0) {
        failures.push(`[${spec.path}] ${errs.join("; ")}`);
      }
    } catch (err) {
      failures.push(`[${spec.path}] ${err.message}`);
    } finally {
      await context.close();
    }
  }

  if (
    activeByPath["/users"] &&
    activeByPath["/invoices"] &&
    activeByPath["/users"] === activeByPath["/invoices"]
  ) {
    failures.push(
      `/users 与 /invoices 侧栏高亮写死同一项 (${activeByPath["/users"]})`,
    );
  }

  if (failures.length > 0) {
    throw new Error(`失败 ${failures.length} 项:\n  - ${failures.join("\n  - ")}`);
  }
  return `${cases.length} 条 Admin 路由骨架结构与侧栏高亮全部精确匹配`;
}

/** 用例 5：Dashboard 骨架与无死循环 */
async function runCase5(browser) {
  const cases = [
    {
      path: "/account/profile",
      expectedSubtabs: 4,
      requireSplitSection: true,
      forbidLegacySplit: true,
      expectedTitle: "个人资料",
    },
    {
      path: "/w/p-demo/settings",
      expectedSubtabs: 2,
      requireSplitSection: true,
      forbidLegacySplit: true,
      expectedTitle: "空间设置",
    },
    {
      path: "/w/p-demo/billing",
      forbidLegacySplit: true,
      expectedTitle: "套餐与账单",
    },
    {
      path: "/w/p-demo/analytics",
      forbidLegacySplit: true,
      expectedTitle: "数据分析",
    },
  ];

  const failures = [];

  for (const spec of cases) {
    let releaseBoot;
    const bootGate = new Promise((resolveGate) => {
      releaseBoot = resolveGate;
    });

    const { context, page, pageErrors, consoleErrors } = await createPageWithCounters(
      browser,
      DASH_ORIGIN,
      DASHBOARD_DIST,
      async (route, _req, _url, pathname) => {
        if (pathname === "/api/v1/auth/bootstrap") {
          await bootGate;
          try {
            await route.fulfill(buildDashboardApiResponse(pathname));
          } catch {
            // 上下文可能已关闭
          }
          return true;
        }
        if (pathname.startsWith("/api/v1/")) {
          await route.fulfill(buildDashboardApiResponse(pathname));
          return true;
        }
        return false;
      },
    );

    try {
      await page.goto(`${DASH_ORIGIN}${spec.path}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".lk-page-skeleton", { timeout: 3000 });

      const skelSnap = await page.evaluate(() => {
        const skel = document.querySelector(".lk-page-skeleton");
        if (!skel) return null;
        return {
          variant: skel.getAttribute("data-variant"),
          subtabsCount: skel.querySelectorAll('[data-skeleton="subtab"]').length,
          hasSplitSection: Boolean(skel.querySelector('[data-skeleton="split-section"]')),
          hasLegacySettingsSplit: Boolean(skel.querySelector(".lk-ps-settings-split")),
        };
      });

      const errs = [];
      if (!skelSnap) {
        errs.push("未捕获到骨架屏节点");
      } else {
        if (typeof spec.expectedSubtabs === "number" && skelSnap.subtabsCount !== spec.expectedSubtabs) {
          errs.push(`subtabs=${skelSnap.subtabsCount} (预期 ${spec.expectedSubtabs})`);
        }
        if (spec.requireSplitSection && !skelSnap.hasSplitSection) {
          errs.push('缺少 [data-skeleton="split-section"]');
        }
        if (spec.forbidLegacySplit && skelSnap.hasLegacySettingsSplit) {
          errs.push("仍残留旧版 .lk-ps-settings-split");
        }
      }

      // 放行 bootstrap，验证无死循环并正常渲染真实页面
      releaseBoot();
      try {
        await assertRouteSettled(
          page,
          pageErrors,
          consoleErrors,
          `[dashboard] ${spec.path}`,
          spec.expectedTitle,
        );
      } catch (err) {
        errs.push(err.message);
      }

      if (errs.length > 0) {
        failures.push(`[${spec.path}] ${errs.join("; ")}`);
      }
    } catch (err) {
      releaseBoot();
      failures.push(`[${spec.path}] ${err.message}`);
    } finally {
      releaseBoot();
      await context.close();
    }
  }

  if (failures.length > 0) {
    throw new Error(`失败 ${failures.length} 项:\n  - ${failures.join("\n  - ")}`);
  }
  return `${cases.length} 条 Dashboard 路由骨架结构与无死循环全部通过`;
}

async function main() {
  assert.ok(
    existsSync(join(ADMIN_DIST, "index.html")),
    `缺少 Admin 构建产物: ${join(ADMIN_DIST, "index.html")}`,
  );
  assert.ok(
    existsSync(join(DASHBOARD_DIST, "index.html")),
    `缺少 Dashboard 构建产物: ${join(DASHBOARD_DIST, "index.html")}`,
  );

  console.log(`ADMIN_DIST=${ADMIN_DIST}`);
  console.log(`DASHBOARD_DIST=${DASHBOARD_DIST}`);

  const browser = await chromium.launch(resolveLaunchOptions());
  const results = [];
  const suites = [
    ["用例1 Admin首刷与连续刷新不卡骨架屏", runCase1],
    ["用例2 Admin Overview KPI缺字段空安全", runCase2],
    ["用例3 Admin bootstrap 503/abort可恢复", runCase3],
    ["用例4 Admin 1:1真实结构骨架屏DOM断言", runCase4],
    ["用例5 Dashboard骨架与无死循环", runCase5],
  ];

  try {
    for (const [name, fn] of suites) {
      try {
        const detail = await fn(browser);
        console.log(`PASS ${name}: ${detail}`);
        results.push({ name, ok: true, detail });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`FAIL ${name}: ${msg}`);
        results.push({ name, ok: false, error: msg });
      }
    }
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`SUMMARY: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
