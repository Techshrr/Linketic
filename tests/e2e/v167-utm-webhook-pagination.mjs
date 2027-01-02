#!/usr/bin/env node
/**
 * Linketic v1.6.7 UTM 五字段、UTM/Webhook next_cursor 分页与投递状态端到端验收脚本
 *
 * 运行方式（连接真实隔离后端）：
 *   前提：新建隔离库默认 `captcha_settings` 开启 `enable_login` / `enable_register` / `enable_forgot_password`，
 *   运行本脚本前请先在隔离测试库关闭上述验证码开关（严禁对生产库执行）。
 *
 *   LINKETIC_APP_URL=http://127.0.0.1:5173 \
 *   LINKETIC_CORE_API_URL=http://127.0.0.1:18080 \
 *   LINKETIC_EDGE_URL=http://127.0.0.1:18081 \
 *   LINKETIC_MAILPIT_URL=http://127.0.0.1:8025 \
 *   node tests/e2e/v167-utm-webhook-pagination.mjs
 *
 * 可选环境变量：
 *   POSTGRES_DSN                隔离数据库 DSN（仅用于打印环境核对信息，脚本本身通过 HTTP API 驱动）
 *   LINKETIC_SHORT_HOST         边缘跳转 Host（默认 s.gojet.test）
 *   LINKETIC_E2E_EMAIL          已有已验证测试账号邮箱（未设置时自动注册并通过 Mailpit 验证）
 *   LINKETIC_E2E_PASSWORD       对应测试账号密码（未设置时随机生成）
 *   LINKETIC_E2E_SECOND_WS_SLUG 已有第二工作空间 slug（未设置时自动创建）
 *   LINKETIC_WEBHOOK_DELIVERY_MODE  "enabled" | "disabled" | "auto"（默认 auto，按后端返回值核对 UI）
 *   CHROMIUM_PATH               显式指定 Chromium/Chrome 可执行文件路径
 *
 * 覆盖场景：
 *   1. CreateUrlDrawer 五字段创建（断言真实 POST 请求体含 5 字段 + 边缘跳转 Location 含 5 参数）
 *   2. 仅填 term / 仅填 content 保存模板与创建短链
 *   3. 三字段旧模板回填清空 term/content 与「清空参数」按钮
 *   4. ResourceDetailPage 五字段编辑与保存（保留既有 routing_rules 其他字段）
 *   5. UTM 模板 51 条与 101 条分页加载、计数「已加载」文案、切工作空间隔离重置、末页删除、旧记录可操作
 *   6. Webhook 端点 51 条与 101 条分页加载、计数「已加载」文案、状态区分（「已保存订阅 · 系统投递关闭」「可投递」「最近结果」）、切空间重置、末页停用、旧记录可操作
 *   7. 桌面 1440px 与手机 390px 关键视图无横向溢出、零 pageerror
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

const APP_URL = (process.env.LINKETIC_APP_URL || process.env.LINKETIC_DASHBOARD_URL || "http://127.0.0.1:5173").replace(/\/+$/, "");
const CORE_API_URL = (process.env.LINKETIC_CORE_API_URL || APP_URL).replace(/\/+$/, "");
const EDGE_URL = (process.env.LINKETIC_EDGE_URL || process.env.LINKETIC_EDGE_ROUTER_URL || "http://127.0.0.1:18081").replace(/\/+$/, "");
const MAILPIT_URL = (process.env.LINKETIC_MAILPIT_URL || "http://127.0.0.1:8025").replace(/\/+$/, "");
const SHORT_HOST = (process.env.LINKETIC_SHORT_HOST || "s.gojet.test").trim();
const POSTGRES_DSN = process.env.POSTGRES_DSN || "";
const DELIVERY_MODE_EXPECT = (process.env.LINKETIC_WEBHOOK_DELIVERY_MODE || "auto").toLowerCase();
const SYSTEM_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pollMailpitToken(email, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${MAILPIT_URL}/api/v1/messages`);
    if (res.ok) {
      const data = await res.json();
      const match = (data.messages ?? []).find(
        (m) =>
          String(m.Subject || "").includes("验证") &&
          (m.To ?? []).some((r) => String(r.Address || "").toLowerCase() === email.toLowerCase()),
      );
      if (match) {
        const detail = await (await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`)).json();
        const hay = `${detail.Text ?? ""}\n${detail.HTML ?? ""}`;
        const m = hay.match(/token=([A-Za-z0-9._~-]+)/);
        if (m?.[1]) return decodeURIComponent(m[1]);
      }
    }
    await sleep(300);
  }
  throw new Error(`等待 Mailpit 验证邮件超时: ${email}`);
}

async function checkEdgeRedirect(slug, host = SHORT_HOST) {
  const res = await fetch(`${EDGE_URL}/${encodeURIComponent(slug)}`, {
    redirect: "manual",
    headers: { Host: host },
  });
  return {
    status: res.status,
    location: res.headers.get("location") || "",
  };
}

async function waitForEdgeRedirect(slug, host = SHORT_HOST, expectedParams = {}, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, location: "" };
  while (Date.now() < deadline) {
    last = await checkEdgeRedirect(slug, host);
    if ((last.status === 302 || last.status === 307) && last.location) {
      const parsed = new URL(last.location);
      const matched = Object.entries(expectedParams).every(
        ([k, v]) => parsed.searchParams.get(k) === v,
      );
      if (matched) return { ...last, url: parsed };
    }
    await sleep(350);
  }
  throw new Error(
    `等待边缘跳转超时 slug=${slug}: lastStatus=${last.status} lastLocation=${last.location} expected=${JSON.stringify(expectedParams)}`,
  );
}

/**
 * 复用浏览器上下文内的同源 Cookie 与 CSRF 令牌调用后端 API，避免绕过安全校验。
 */
async function browserApi(page, method, path, body = undefined, extraHeaders = {}) {
  return page.evaluate(
    async ({ method: m, path: p, body: b, extraHeaders: h }) => {
      const headers = { Accept: "application/json", ...h };
      if (m !== "GET" && m !== "HEAD") {
        const bootRes = await fetch("/api/v1/auth/bootstrap", {
          method: "GET",
          credentials: "include",
          cache: "no-store",
        });
        const boot = await bootRes.json().catch(() => ({}));
        if (boot?.csrf) headers["X-CSRF-Token"] = boot.csrf;
        if (!headers["Idempotency-Key"]) headers["Idempotency-Key"] = crypto.randomUUID();
        if (b !== undefined) headers["Content-Type"] = "application/json";
      }
      const res = await fetch(`/api/v1${p}`, {
        method: m,
        credentials: "include",
        cache: "no-store",
        headers,
        body: b !== undefined ? JSON.stringify(b) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return {
        ok: res.ok,
        status: res.status,
        etag: res.headers.get("ETag"),
        json,
        text,
      };
    },
    { method, path, body, extraHeaders },
  );
}

async function listAllCursorItems(page, path, limit = 50) {
  const all = [];
  const seen = new Set();
  let cursor = null;
  let lastPage = null;
  for (let i = 0; i < 20; i += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await browserApi(page, "GET", url);
    assert.ok(res.ok, `GET ${url} 失败: ${res.status} ${res.text}`);
    lastPage = res.json;
    for (const item of res.json?.items ?? []) {
      assert.ok(!seen.has(item.id), `分页接口出现重复 id=${item.id} (${url})`);
      seen.add(item.id);
      all.push(item);
    }
    cursor = res.json?.next_cursor ?? null;
    if (!cursor) break;
  }
  assert.equal(cursor, null, `分页循环超过上限仍存在 next_cursor (${path})`);
  return { items: all, lastPage };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlaceholderUtmOption(label) {
  const t = label.trim();
  return !t || t.startsWith("手动填写") || t.startsWith("暂无已保存模板");
}

async function openComboboxListbox(page, combobox) {
  await combobox.click();
  const listbox = page.getByRole("listbox").last();
  await listbox.waitFor({ state: "visible", timeout: 5_000 });
  return listbox;
}

async function closeComboboxIfOpen(page, combobox) {
  const expanded = await combobox.getAttribute("aria-expanded");
  if (expanded === "true") {
    await page.keyboard.press("Escape");
  }
}

async function getSelectOptionLabels(page, combobox) {
  if (await combobox.isDisabled()) {
    return [];
  }
  const listbox = await openComboboxListbox(page, combobox);
  const raw = await listbox.getByRole("option").allInnerTexts();
  await closeComboboxIfOpen(page, combobox);
  return raw.map((s) => s.trim()).filter((s) => !isPlaceholderUtmOption(s));
}

async function selectOptionByLabel(page, combobox, matcher) {
  const listbox = await openComboboxListbox(page, combobox);
  const option =
    typeof matcher === "string"
      ? listbox.getByRole("option", { name: matcher, exact: true })
      : listbox.getByRole("option", { name: matcher }).first();
  await option.click();
}

async function ensureNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 2,
  );
  assert.equal(overflow, false, `${label}: 页面出现横向溢出`);
}

async function ensureSignedInAndWorkspaces(page) {
  const existingEmail = process.env.LINKETIC_E2E_EMAIL?.trim();
  const existingPassword = process.env.LINKETIC_E2E_PASSWORD?.trim();
  const suffix = crypto.randomBytes(4).toString("hex");
  const password = existingPassword || `Linketic!V167#${suffix}`;

  if (existingEmail && existingPassword) {
    await page.goto(`${APP_URL}/login`, { waitUntil: "networkidle" });
    await page.locator('input[type="email"]').fill(existingEmail);
    await page.locator('input[type="password"]').first().fill(existingPassword);
    await page.getByRole("button", { name: /登录/ }).first().click();
    await page.waitForURL(/\/w\/[^/]+\//, { timeout: 20_000 });
  } else {
    const email = `v167-e2e-${suffix}@linketic.test`;
    await page.goto(`${APP_URL}/register`, { waitUntil: "networkidle" });
    await page.locator('input[type="email"]').fill(email);
    const pwInputs = page.locator('input[type="password"]');
    await pwInputs.nth(0).fill(password);
    if ((await pwInputs.count()) > 1) {
      await pwInputs.nth(1).fill(password);
    }
    await page.locator('input[type="checkbox"]').first().check();
    await page.getByRole("button", { name: "创建账号并继续", exact: true }).click();
    await page.getByText(/请查收验证邮件|发送验证邮件/).first().waitFor({ timeout: 15_000 });
    const tok = await pollMailpitToken(email);
    await page.goto(`${APP_URL}/verify-email?token=${encodeURIComponent(tok)}`, {
      waitUntil: "networkidle",
    });
    await page.getByRole("button", { name: "确认验证邮箱" }).click();
    await page.waitForURL(/\/w\/[^/]+\/resources/, { timeout: 20_000 });
  }

  const wsRes = await browserApi(page, "GET", "/workspaces");
  assert.ok(wsRes.ok, `GET /workspaces 失败: ${wsRes.status} ${wsRes.text}`);
  const workspaces = wsRes.json?.items ?? [];
  assert.ok(workspaces.length >= 1, "未找到可用工作空间");

  const wsA = workspaces[0];
  let wsB = null;
  const preferredSlugB = process.env.LINKETIC_E2E_SECOND_WS_SLUG?.trim();
  if (preferredSlugB) {
    wsB = workspaces.find((w) => w.slug === preferredSlugB) ?? null;
  }
  if (!wsB) {
    wsB = workspaces.find((w) => w.id !== wsA.id) ?? null;
  }
  if (!wsB) {
    const createWs = await browserApi(page, "POST", "/workspaces", {
      name: `隔离验证空间-${suffix}`,
      slug: `v167-iso-${suffix}`,
    });
    assert.ok(createWs.ok, `创建第二工作空间失败: ${createWs.status} ${createWs.text}`);
    wsB = createWs.json;
  }
  return { wsA, wsB, password };
}

async function openCreateUrlDrawer(page, slug) {
  await page.goto(`${APP_URL}/w/${slug}/resources`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /新建短网址/ }).first().click();
  await page.locator("#create-url-target-input").waitFor({ timeout: 10_000 });
}

async function runUtmFiveFieldsAndTemplates(page, wsA, suffix) {
  const targetBase = `https://example.org/v167-${suffix}`;

  // 1) 五字段完整创建 + POST 请求体 + 边缘跳转 Location 含 5 参数
  await openCreateUrlDrawer(page, wsA.slug);
  const fullSlug = `v167-full-${suffix}`;
  await page.locator("#create-url-target-input").fill(`${targetBase}/full`);
  await page.getByLabel(/自定义别名/).fill(fullSlug);
  await page.getByLabel(/Source（来源）|Source/).fill("wechat");
  await page.getByLabel(/Medium（媒介）|Medium/).fill("social");
  await page.getByLabel(/Campaign（活动）|Campaign/).fill("launch167");
  await page.getByLabel(/Term（关键词|Term/).fill("kw-alpha");
  await page.getByLabel(/Content（内容|Content/).fill("hero-banner");

  const [fullPostResp] = await Promise.all([
    page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes(`/api/v1/workspaces/${wsA.id}/resources`) &&
        !resp.url().includes("/batch"),
    ),
    page.getByRole("button", { name: "创建短网址" }).click(),
  ]);
  const fullPostBody = JSON.parse(fullPostResp.request().postData() || "{}");
  assert.deepEqual(fullPostBody.routing_rules?.utm, {
    source: "wechat",
    medium: "social",
    campaign: "launch167",
    term: "kw-alpha",
    content: "hero-banner",
  });
  assert.equal(fullPostResp.status(), 201, `创建五字段短链预期返回 201，实得 ${fullPostResp.status()}`);
  const fullResource = await fullPostResp.json();
  assert.ok(fullResource?.id, "POST /resources 响应缺少 id 字段");
  assert.equal(fullResource.slug, fullSlug, "POST /resources 响应 slug 与提交自定义别名不一致");

  await page.getByText("审核已通过，短链已生效").waitFor({ timeout: 20_000 });

  await waitForEdgeRedirect(fullSlug, SHORT_HOST, {
    utm_source: "wechat",
    utm_medium: "social",
    utm_campaign: "launch167",
    utm_term: "kw-alpha",
    utm_content: "hero-banner",
  });
  console.log("场景1 [CreateUrlDrawer 五字段创建 + 边缘跳转] PASS");

  // 2) 仅填 term 保存模板并创建短链
  await page.getByRole("button", { name: "再建一条" }).click();
  const termSlug = `v167-term-${suffix}`;
  await page.locator("#create-url-target-input").fill(`${targetBase}/term`);
  await page.getByLabel(/自定义别名/).fill(termSlug);
  await page.getByLabel(/Term（关键词|Term/).fill("only-term-val");
  await page.getByLabel("新 UTM 模板名称").fill(`v167-term-tpl-${suffix}`);
  await page.getByRole("button", { name: "存为模板" }).click();
  await page.getByText(/已保存 UTM 模板/).waitFor({ timeout: 10_000 });

  const [termPostResp] = await Promise.all([
    page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes(`/api/v1/workspaces/${wsA.id}/resources`) &&
        !resp.url().includes("/batch"),
    ),
    page.getByRole("button", { name: "创建短网址" }).click(),
  ]);
  const termReqBody = JSON.parse(termPostResp.request().postData() || "{}");
  assert.deepEqual(termReqBody.routing_rules?.utm, { term: "only-term-val" });
  assert.equal(termPostResp.status(), 201, `创建仅填 term 短链预期返回 201，实得 ${termPostResp.status()}`);
  const termResource = await termPostResp.json();
  assert.ok(termResource?.id, "POST /resources(term) 响应缺少 id 字段");
  await page.getByText("审核已通过，短链已生效").waitFor({ timeout: 20_000 });
  await waitForEdgeRedirect(termSlug, SHORT_HOST, { utm_term: "only-term-val" });

  // 3) 仅填 content 保存模板并创建短链
  await page.getByRole("button", { name: "再建一条" }).click();
  const contentSlug = `v167-cnt-${suffix}`;
  await page.locator("#create-url-target-input").fill(`${targetBase}/content`);
  await page.getByLabel(/自定义别名/).fill(contentSlug);
  await page.getByLabel(/Content（内容|Content/).fill("only-content-val");
  await page.getByLabel("新 UTM 模板名称").fill(`v167-content-tpl-${suffix}`);
  await page.getByRole("button", { name: "存为模板" }).click();
  await page.getByText(/已保存 UTM 模板/).waitFor({ timeout: 10_000 });

  const [contentPostResp] = await Promise.all([
    page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes(`/api/v1/workspaces/${wsA.id}/resources`) &&
        !resp.url().includes("/batch"),
    ),
    page.getByRole("button", { name: "创建短网址" }).click(),
  ]);
  const contentReqBody = JSON.parse(contentPostResp.request().postData() || "{}");
  assert.deepEqual(contentReqBody.routing_rules?.utm, { content: "only-content-val" });
  assert.equal(contentPostResp.status(), 201, `创建仅填 content 短链预期返回 201，实得 ${contentPostResp.status()}`);
  const contentResource = await contentPostResp.json();
  assert.ok(contentResource?.id, "POST /resources(content) 响应缺少 id 字段");
  await page.getByText("审核已通过，短链已生效").waitFor({ timeout: 20_000 });
  await waitForEdgeRedirect(contentSlug, SHORT_HOST, { utm_content: "only-content-val" });
  console.log("场景2 [仅填 term / 仅填 content 模板与短链] PASS");

  // 4) 旧三字段模板回填清空 term/content + 一键「清空参数」
  const legacyTplRes = await browserApi(page, "POST", `/workspaces/${wsA.id}/utm`, {
    name: `legacy-3field-${suffix}`,
    fields: { source: "legacy-s", medium: "legacy-m", campaign: "legacy-c" },
  });
  assert.ok(legacyTplRes.ok, `创建旧三字段模板失败: ${legacyTplRes.status} ${legacyTplRes.text}`);

  await openCreateUrlDrawer(page, wsA.slug);
  await page.getByLabel(/Source（来源）|Source/).fill("dirty-s");
  await page.getByLabel(/Medium（媒介）|Medium/).fill("dirty-m");
  await page.getByLabel(/Campaign（活动）|Campaign/).fill("dirty-c");
  await page.getByLabel(/Term（关键词|Term/).fill("dirty-term");
  await page.getByLabel(/Content（内容|Content/).fill("dirty-content");

  const tplSelect = page.getByLabel("快捷套用模板");
  await selectOptionByLabel(page, tplSelect, legacyTplRes.json.name);
  assert.equal(await page.getByLabel(/Source（来源）|Source/).inputValue(), "legacy-s");
  assert.equal(await page.getByLabel(/Medium（媒介）|Medium/).inputValue(), "legacy-m");
  assert.equal(await page.getByLabel(/Campaign（活动）|Campaign/).inputValue(), "legacy-c");
  assert.equal(await page.getByLabel(/Term（关键词|Term/).inputValue(), "", "选中三字段旧模板必须清空 term");
  assert.equal(await page.getByLabel(/Content（内容|Content/).inputValue(), "", "选中三字段旧模板必须清空 content");

  await page.getByRole("button", { name: "清空参数" }).click();
  assert.match((await tplSelect.innerText()).trim(), /^手动填写/, "清空参数后模板下拉应复位为占位文案");
  assert.equal(await page.getByLabel(/Source（来源）|Source/).inputValue(), "");
  assert.equal(await page.getByLabel(/Medium（媒介）|Medium/).inputValue(), "");
  assert.equal(await page.getByLabel(/Campaign（活动）|Campaign/).inputValue(), "");
  assert.equal(await page.getByLabel(/Term（关键词|Term/).inputValue(), "");
  assert.equal(await page.getByLabel(/Content（内容|Content/).inputValue(), "");
  console.log("场景3 [三字段旧模板清空 term/content + 清空参数] PASS");

  // 5) ResourceDetailPage 五字段编辑保存，且保留非 UTM routing_rules
  const detailBefore = await browserApi(page, "GET", `/workspaces/${wsA.id}/resources/${fullResource.id}`);
  assert.ok(detailBefore.ok && detailBefore.etag, "获取资源详情 ETag 失败");
  const seedOtherRules = await browserApi(
    page,
    "PATCH",
    `/workspaces/${wsA.id}/resources/${fullResource.id}`,
    {
      routing_rules: {
        ...(detailBefore.json.routing_rules ?? {}),
        passthrough_keys: ["ref"],
      },
    },
    { "If-Match": detailBefore.etag },
  );
  assert.ok(seedOtherRules.ok, `预置 passthrough_keys 失败: ${seedOtherRules.status} ${seedOtherRules.text}`);

  await page.goto(`${APP_URL}/w/${wsA.slug}/resources/${fullResource.id}`, { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "访问策略与路由" }).click();
  await page.getByLabel(/UTM 来源（Source）/).fill("detail-src");
  await page.getByLabel(/UTM 媒介（Medium）/).fill("detail-med");
  await page.getByLabel(/UTM 活动（Campaign）/).fill("detail-cmp");
  await page.getByLabel(/UTM 关键词（Term/).fill("detail-term");
  await page.getByLabel(/UTM 内容（Content/).fill("detail-content");

  const patchReqPromise = page.waitForRequest(
    (req) =>
      req.method() === "PATCH" &&
      req.url().includes(`/api/v1/workspaces/${wsA.id}/resources/${fullResource.id}`),
  );
  await page.getByRole("button", { name: "保存访问与路由策略" }).click();
  const patchBody = JSON.parse((await patchReqPromise).postData() || "{}");
  assert.deepEqual(patchBody.routing_rules?.utm, {
    source: "detail-src",
    medium: "detail-med",
    campaign: "detail-cmp",
    term: "detail-term",
    content: "detail-content",
  });
  assert.deepEqual(patchBody.routing_rules?.passthrough_keys, ["ref"], "保存访问策略不得抹除既有 passthrough_keys");
  await page.getByText("访问与路由设置已保存。").waitFor({ timeout: 10_000 });

  await waitForEdgeRedirect(fullSlug, SHORT_HOST, {
    utm_source: "detail-src",
    utm_medium: "detail-med",
    utm_campaign: "detail-cmp",
    utm_term: "detail-term",
    utm_content: "detail-content",
  });

  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "访问策略与路由" }).click();
  assert.equal(await page.getByLabel(/UTM 关键词（Term/).inputValue(), "detail-term");
  assert.equal(await page.getByLabel(/UTM 内容（Content/).inputValue(), "detail-content");
  console.log("场景4 [ResourceDetailPage 五字段编辑保存 + 保留其他 routing_rules] PASS");
}

async function seedUtmTemplatesTo(page, wid, targetCount, prefix) {
  let { items } = await listAllCursorItems(page, `/workspaces/${wid}/utm`, 50);
  const existingNames = new Set(items.map((item) => item.name));
  let seq = items.length + 1;
  while (items.length < targetCount) {
    let name = `${prefix}-${String(seq).padStart(3, "0")}`;
    while (existingNames.has(name)) {
      seq += 1;
      name = `${prefix}-${String(seq).padStart(3, "0")}`;
    }
    const res = await browserApi(page, "POST", `/workspaces/${wid}/utm`, {
      name,
      fields: { source: "seed", term: `term-${seq}`, content: `content-${seq}` },
    });
    assert.ok(res.ok, `批量创建 UTM 模板失败(${seq}): ${res.status} ${res.text}`);
    existingNames.add(name);
    items.push(res.json);
    seq += 1;
  }
  return (await listAllCursorItems(page, `/workspaces/${wid}/utm`, 50)).items;
}

async function runUtmPagination(page, wsA, wsB, suffix) {
  const prefix = `v167-page-utm-${suffix}`;
  await seedUtmTemplatesTo(page, wsA.id, 51, prefix);

  // 51 条分页校验 + 末页删除
  await openCreateUrlDrawer(page, wsA.slug);
  await page.getByText("已加载 50 个模板（还有更多）").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "加载更多模板" }).click();
  await page.getByText("已加载 51 个模板").waitFor({ timeout: 10_000 });

  const tplSelect = page.getByLabel("快捷套用模板");
  const optionLabels51 = await getSelectOptionLabels(page, tplSelect);
  assert.equal(optionLabels51.length, 51, "51 条模板加载后下拉选项应为 51");
  assert.equal(new Set(optionLabels51).size, 51, "51 条模板下拉选项不得重复");

  // 删除末页第 51 条
  const lastLabel51 = optionLabels51[optionLabels51.length - 1];
  await selectOptionByLabel(page, tplSelect, lastLabel51);
  await page.getByRole("button", { name: "删除所选模板" }).click();
  await page.getByText("已删除所选 UTM 模板。").waitFor({ timeout: 10_000 });
  await page.getByText("已加载 50 个模板").waitFor({ timeout: 10_000 });
  const hasMoreAfterDelete = await page.getByRole("button", { name: "加载更多模板" }).count();
  assert.equal(hasMoreAfterDelete, 0, "末页唯一模板删光后不应残留「加载更多模板」按钮");

  // 补齐到 101 条分页校验 + 旧记录可操作（使用独立批次前缀避免与已删/未删模板撞名）
  await seedUtmTemplatesTo(page, wsA.id, 101, `${prefix}-b2`);
  await openCreateUrlDrawer(page, wsA.slug);
  await page.getByText("已加载 50 个模板（还有更多）").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "加载更多模板" }).click();
  await page.getByText("已加载 100 个模板（还有更多）").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "加载更多模板" }).click();
  await page.getByText("已加载 101 个模板").waitFor({ timeout: 10_000 });

  const tplSelect101 = page.getByLabel("快捷套用模板");
  const optionLabels101 = await getSelectOptionLabels(page, tplSelect101);
  assert.equal(optionLabels101.length, 101, "101 条模板加载后下拉选项应为 101");
  assert.equal(new Set(optionLabels101).size, 101, "101 条模板下拉选项不得重复");

  // 校验早期旧模板（以 prefix 命名）仍可选中并回填五字段中的参数
  const oldLabel = optionLabels101.find((label) => label.includes(prefix));
  assert.ok(oldLabel, "应在 101 条已加载列表中找到早期 seed 旧模板");
  await selectOptionByLabel(page, tplSelect101, oldLabel);
  assert.equal(await page.getByLabel(/Source（来源）|Source/).inputValue(), "seed", "旧模板应可正常选中回填 Source");
  assert.ok((await page.getByLabel(/Term（关键词|Term/).inputValue()).startsWith("term-"), "旧模板应可正常选中回填 Term");
  assert.ok((await page.getByLabel(/Content（内容|Content/).inputValue()).startsWith("content-"), "旧模板应可正常选中回填 Content");

  // 手机 390px 检查抽屉无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureNoHorizontalOverflow(page, "CreateUrlDrawer-390px");
  await page.setViewportSize({ width: 1440, height: 920 });

  // 切工作空间隔离重置
  await openCreateUrlDrawer(page, wsB.slug);
  await page.waitForTimeout(300);
  assert.equal(await page.getByLabel(/Source（来源）|Source/).inputValue(), "", "切工作空间后应清空 UTM 输入");
  const wsBOptionLabels = await getSelectOptionLabels(page, page.getByLabel("快捷套用模板"));
  assert.equal(wsBOptionLabels.length, 0, "工作空间 B 不得混入工作空间 A 的 UTM 模板");
  console.log("场景5 [UTM 模板 51/101 分页 + 末页删除 + 切空间隔离] PASS");
}

async function performStepUpIfNeeded(page, password) {
  const dialog = page.getByRole("dialog");
  const visible = await dialog.isVisible({ timeout: 2000 }).catch(() => false);
  if (!visible) return;
  const pwdInput = dialog.locator('input[type="password"]');
  if (await pwdInput.isVisible({ timeout: 1500 }).catch(() => false)) {
    await pwdInput.fill(password);
    await dialog.getByRole("button", { name: /确认|验证/ }).first().click();
  }
}

async function ensureStepUpSession(page, password) {
  const res = await browserApi(page, "POST", "/auth/step-up", {
    method: "password",
    proof: password,
  });
  if (!res.ok) {
    console.log(`提示：预置 step-up 返回 ${res.status}，将在 UI 操作中处理`);
  }
}

async function seedHooksTo(page, wid, targetCount, prefix, password) {
  await ensureStepUpSession(page, password);
  let { items } = await listAllCursorItems(page, `/workspaces/${wid}/hooks`, 50);
  const existingUrls = new Set(items.map((item) => item.url));
  let seq = items.length + 1;
  while (items.length < targetCount) {
    let url = `https://hooks.example.test/${prefix}/${seq}`;
    while (existingUrls.has(url)) {
      seq += 1;
      url = `https://hooks.example.test/${prefix}/${seq}`;
    }
    const res = await browserApi(page, "POST", `/workspaces/${wid}/hooks`, {
      url,
      events: ["resource.created"],
    });
    assert.ok(res.ok, `批量创建 Webhook 失败(${seq}): ${res.status} ${res.text}`);
    existingUrls.add(url);
    items.push(res.json);
    seq += 1;
  }
  return listAllCursorItems(page, `/workspaces/${wid}/hooks`, 50);
}

async function runWebhookPaginationAndStatus(page, wsA, wsB, suffix, password) {
  const prefix = `v167-hook-${suffix}`;
  const seeded51 = await seedHooksTo(page, wsA.id, 51, prefix, password);
  const deliveryEnabled = seeded51.lastPage?.delivery_enabled;

  if (DELIVERY_MODE_EXPECT === "enabled") {
    assert.equal(deliveryEnabled, true, "期望后端返回 delivery_enabled === true");
  } else if (DELIVERY_MODE_EXPECT === "disabled") {
    assert.equal(deliveryEnabled, false, "期望后端返回 delivery_enabled === false");
  }

  await page.goto(`${APP_URL}/w/${wsA.slug}/developers`, { waitUntil: "networkidle" });
  await page.getByText("已加载 50 个（还有更多）").first().waitFor({ timeout: 10_000 });

  // 严禁旧文案「已启用：X 个」
  const bodyText50 = await page.evaluate(() => document.body.innerText);
  assert.equal(/已启用：\d+\s*个/.test(bodyText50), false, "不得继续展示「已启用：X 个」误导文案");

  // 核对全局投递状态提示条与端点徽标、最近结果
  if (deliveryEnabled === false) {
    await page.getByText("系统投递关闭").first().waitFor({ timeout: 5_000 });
    await page.getByText("已保存订阅 · 系统投递关闭").first().waitFor({ timeout: 5_000 });
  } else if (deliveryEnabled === true) {
    await page.getByText("系统投递已启用").first().waitFor({ timeout: 5_000 });
    await page.getByText("可投递").first().waitFor({ timeout: 5_000 });
  } else {
    await page.getByText("投递状态未知").first().waitFor({ timeout: 5_000 });
  }
  await page.getByText(/最近结果：/).first().waitFor({ timeout: 5_000 });

  // 翻页加载到 51 条
  await page.getByRole("button", { name: "加载更多回调" }).click();
  await page.getByText("已加载 51 个").first().waitFor({ timeout: 10_000 });

  const hookRows51 = page.locator("li.dash-list-row").filter({ has: page.locator("code.lk-mono.break-all") });
  const urls51 = await hookRows51.locator("code.lk-mono.break-all").allInnerTexts();
  assert.equal(urls51.length, 51, `51 条 Webhook 渲染数应为 51，实际 ${urls51.length}`);
  assert.equal(new Set(urls51).size, 51, "51 条 Webhook 列表不得重复");

  // 停用末页第 51 条（用精确正则匹配避免 /1 子串命中 /10–/19）
  const lastRowUrl51 = urls51[urls51.length - 1];
  const lastRowPattern = new RegExp(`^${escapeRegExp(lastRowUrl51)}$`);
  const lastRow = hookRows51.filter({
    has: page.locator("code.lk-mono.break-all", { hasText: lastRowPattern }),
  });
  await lastRow.getByRole("button", { name: "停用" }).click();
  await page.getByRole("button", { name: "确认停用" }).click();
  await performStepUpIfNeeded(page, password);
  await page.getByText("已停用该出站通知回调。").waitFor({ timeout: 10_000 });
  const urlsAfterRevoke51 = await hookRows51.locator("code.lk-mono.break-all").allInnerTexts();
  assert.equal(
    new Set(urlsAfterRevoke51).size,
    urlsAfterRevoke51.length,
    "停用末页端点后列表不得重复",
  );
  assert.ok(
    urlsAfterRevoke51.length === 50 || urlsAfterRevoke51.length === 51,
    `停用末页第 51 条后预期为 50（过滤停用）或 51（保留已停用状态），实际 ${urlsAfterRevoke51.length}`,
  );
  if (urlsAfterRevoke51.length === 51) {
    await hookRows51
      .filter({ has: page.locator("code.lk-mono.break-all", { hasText: lastRowPattern }) })
      .getByText("已停用")
      .first()
      .waitFor({ timeout: 5_000 });
  }

  // 补齐到 101 条并验证三次分页（50 -> 100 -> 101，独立前缀避免 URL 重复）
  await seedHooksTo(page, wsA.id, 101, `${prefix}-b2`, password);
  await page.goto(`${APP_URL}/w/${wsA.slug}/developers`, { waitUntil: "networkidle" });
  await page.getByText("已加载 50 个（还有更多）").first().waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "加载更多回调" }).click();
  await page.getByText("已加载 100 个（还有更多）").first().waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "加载更多回调" }).click();
  await page.getByText("已加载 101 个").first().waitFor({ timeout: 10_000 });

  const hookRows101 = page.locator("li.dash-list-row").filter({ has: page.locator("code.lk-mono.break-all") });
  const urls101 = await hookRows101.locator("code.lk-mono.break-all").allInnerTexts();
  assert.equal(urls101.length, 101, `101 条 Webhook 渲染数应为 101，实际 ${urls101.length}`);
  assert.equal(new Set(urls101).size, 101, "101 条 Webhook 列表不得重复");

  // 验证早期旧端点仍可操作停用
  const activeOldRow = hookRows101.filter({ has: page.getByRole("button", { name: "停用" }) }).first();
  await activeOldRow.getByRole("button", { name: "停用" }).click();
  await page.getByRole("button", { name: "确认停用" }).click();
  await performStepUpIfNeeded(page, password);
  await page.getByText("已停用该出站通知回调。").waitFor({ timeout: 10_000 });

  // 手机 390px 检查无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureNoHorizontalOverflow(page, "DevelopersPage-390px");
  await page.setViewportSize({ width: 1440, height: 920 });

  // 切工作空间隔离重置
  await page.goto(`${APP_URL}/w/${wsB.slug}/developers`, { waitUntil: "networkidle" });
  await page.getByText("暂未配置出站通知回调端点。").waitFor({ timeout: 10_000 });
  console.log(
    `场景6 [Webhook 51/101 分页 + 状态区分(delivery_enabled=${String(deliveryEnabled)}) + 最近结果 + 切空间隔离] PASS`,
  );
}

async function main() {
  console.log(
    `[v167-e2e] APP=${APP_URL} CORE_API=${CORE_API_URL} EDGE=${EDGE_URL} SHORT_HOST=${SHORT_HOST} POSTGRES_DSN=${POSTGRES_DSN ? "已提供" : "未提供"}`,
  );
  // 探测隔离后端连通性
  const healthRes = await fetch(`${CORE_API_URL}/api/v1/meta`).catch((err) => ({ ok: false, status: 0, err }));
  if (!healthRes.ok) {
    throw new Error(
      `无法连接隔离后端 ${CORE_API_URL}/api/v1/meta（请先启动本地隔离服务并配置 LINKETIC_APP_URL / LINKETIC_CORE_API_URL / LINKETIC_EDGE_URL）`,
    );
  }

  const browser = await chromium.launch(resolveLaunchOptions());
  const context = await browser.newContext({
    viewport: { width: 1440, height: 920 },
    locale: "zh-CN",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    const suffix = crypto.randomBytes(3).toString("hex");
    const { wsA, wsB, password } = await ensureSignedInAndWorkspaces(page);
    await runUtmFiveFieldsAndTemplates(page, wsA, suffix);
    await runUtmPagination(page, wsA, wsB, suffix);
    await runWebhookPaginationAndStatus(page, wsA, wsB, suffix, password);
    assert.deepEqual(pageErrors, [], `检测到未捕获 pageerror: ${pageErrors.join("; ")}`);
    console.log("PASS");
  } finally {
    await context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
