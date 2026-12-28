#!/usr/bin/env node
/**
 * Linketic v1.2.3 复查修复前端自动化验收测试（A4 结账分治与并发乱序 + B2 plan_intent 恢复 + 1:1 真实骨架屏）
 *
 * 运行方式：
 *   node tests/e2e/v123-fe-remediation.mjs
 *   node tests/e2e/v123-fe-remediation.mjs --capture-screenshots="C:/path/to/dir"
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DASHBOARD_DIST = path.join(REPO_ROOT, "apps", "dashboard", "dist");
const ADMIN_DIST = path.join(REPO_ROOT, "apps", "admin", "dist");
const SYSTEM_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const screenshotArg = process.argv.find((a) => a.startsWith("--capture-screenshots="));
const SCREENSHOT_DIR = screenshotArg ? screenshotArg.slice("--capture-screenshots=".length).replace(/^["']|["']$/g, "") : null;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function startSpaServer(distDir) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(path.join(distDir, "index.html"))) {
      reject(new Error(`缺少构建产物: ${path.join(distDir, "index.html")}，请先执行 build`));
      return;
    }
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = path.join(distDir, safePath === "/" ? "index.html" : safePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, "index.html");
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
    server.on("error", reject);
  });
}

const SAMPLE_PLANS = [
  {
    id: "plan_free",
    tier: "free",
    name: "免费版",
    prices: { CNY: { month: 0, year: 0 }, USD: { month: 0, year: 0 } },
    limits: {},
  },
  {
    id: "plan_lite",
    tier: "lite",
    name: "轻量版",
    prices: { CNY: { month: 1900, year: 18200 }, USD: { month: 290, year: 2780 } },
    limits: {},
  },
  {
    id: "plan_pro",
    tier: "pro",
    name: "专业版",
    prices: { CNY: { month: 3900, year: 37400 }, USD: { month: 590, year: 5660 } },
    limits: {},
  },
  {
    id: "plan_business",
    tier: "business",
    name: "商业版",
    prices: { CNY: { month: 12900, year: 123800 }, USD: { month: 1990, year: 19100 } },
    limits: {},
  },
];

const SAMPLE_POLICIES = [
  { id: "pol_terms_v1", document: "terms", version: "1.0.0", title: "服务条款", effective_at: "2026-01-01T00:00:00Z" },
  { id: "pol_privacy_v1", document: "privacy", version: "1.0.0", title: "隐私告知", effective_at: "2026-01-01T00:00:00Z" },
];

const SAMPLE_BILL = {
  tier: "pro",
  mode: "recurring",
  status: "active",
  renew_at: "2027-01-27T00:00:00Z",
  usage: [
    { metric: "creations", used: 120, reserved: 0, limit: 1000 },
    { metric: "bytes_stored", used: 250000000, reserved: 0, limit: 5000000000 },
    { metric: "bytes_egress", used: 1000000000, reserved: 0, limit: 50000000000 },
    { metric: "domains", used: 2, reserved: 0, limit: 10 },
  ],
};

const SAMPLE_INVOICES = [
  {
    id: "inv_20261201_001",
    amount_minor: 37400,
    currency: "CNY",
    state: "paid",
    created_at: "2026-12-01T10:00:00Z",
  },
  {
    id: "inv_20261101_002",
    amount_minor: 3900,
    currency: "CNY",
    state: "paid",
    created_at: "2026-11-01T10:00:00Z",
  },
];

function jsonReply(route, status, body) {
  return route.fulfill({
    status,
    contentType: status >= 400 ? "application/problem+json; charset=utf-8" : "application/json; charset=utf-8",
    body: JSON.stringify(body),
  });
}

async function disableWebStorage(context) {
  await context.addInitScript(() => {
    const blocked = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "length") return 0;
          return () => {
            throw new DOMException("Storage disabled in test", "SecurityError");
          };
        },
      },
    );
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        return blocked;
      },
    });
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        return blocked;
      },
    });
  });
}

async function chooseSelect(page, labelOrSelector, optionTextOrRe, { force = false } = {}) {
  const trigger =
    typeof labelOrSelector === "string" && labelOrSelector.startsWith("#")
      ? page.locator(labelOrSelector)
      : page.getByLabel(labelOrSelector);
  await trigger.click({ force });
  const option = page.locator('[role="listbox"] [role="option"]', { hasText: optionTextOrRe }).first();
  await option.waitFor({ state: "visible", timeout: 3000 });
  await option.click({ force });
}

async function waitForUrlMatch(page, regex, timeout = 6000) {
  await page.waitForFunction(
    ({ source, flags }) => new RegExp(source, flags).test(`${window.location.pathname}${window.location.search}`),
    { source: regex.source, flags: regex.flags },
    { timeout },
  );
}

const results = [];

async function runCase(name, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    results.push({ name, ok: true, ms });
    console.log(`  PASS  ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - start;
    results.push({ name, ok: false, ms, error: err instanceof Error ? err.message : String(err) });
    console.error(`  FAIL  ${name} (${ms}ms)\n        ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const dashSrv = await startSpaServer(DASHBOARD_DIST);
  const adminSrv = await startSpaServer(ADMIN_DIST);
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" && fs.existsSync(SYSTEM_CHROME) ? { executablePath: SYSTEM_CHROME } : {}),
  });

  if (SCREENSHOT_DIR) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }

  try {
    console.log("\n=== Suite 1: A4 BillingPage 结账状态、实时报价、并发乱序与链接分治 ===");

    await runCase("A4-1 初始选择与实时报价区分 + 切换周期/币种/套餐立变", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const token = "pi_v123_initial_year_pro_0001";

      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "csrf_1", authenticated: true });
        if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox", web_origin: "http://127.0.0.1:4321" });
        if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "owner@linketic.test", display_name: "Owner", state: "active" });
        if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: [{ id: "ws1", slug: "ws-owner", name: "主工作空间", role: "owner", tier: "pro", region: "global" }] });
        if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
        if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
        if (p === `/api/v1/plan-intents/${token}`) {
          return jsonReply(route, 200, {
            token,
            plan_id: "plan_pro",
            tier: "pro",
            cycle: "year",
            currency: "CNY",
            expires_at: "2027-01-01T00:00:00Z",
          });
        }
        if (p === "/api/v1/workspaces/ws1/billing") return jsonReply(route, 200, SAMPLE_BILL);
        if (p === "/api/v1/workspaces/ws1/billing/invoices") return jsonReply(route, 200, { items: SAMPLE_INVOICES });
        if (p === "/api/v1/notifications") return jsonReply(route, 200, { items: [] });
        return jsonReply(route, 200, { items: [] });
      });

      await page.goto(`${dashSrv.url}/w/ws-owner/billing?plan_intent=${token}`, { waitUntil: "networkidle" });
      await page.getByText("来自官网的初始套餐选择（不会自动扣款）").waitFor({ timeout: 5000 });

      const quoteCard = page.getByTestId("current-checkout-quote");
      await quoteCard.waitFor({ timeout: 5000 });
      const initialQuoteText = await quoteCard.innerText();
      assert.match(initialQuoteText, /专业版/);
      assert.match(initialQuoteText, /按年|年付/);
      assert.match(initialQuoteText, /¥374\.00/);

      // 切换周期为月付
      await chooseSelect(page, "计费周期", "按月计费");
      const monthQuoteText = await quoteCard.innerText();
      assert.match(monthQuoteText, /按月|月付/);
      assert.match(monthQuoteText, /¥39\.00/);
      await page.getByText("您已在下方调整为新的结账选项，实际下单将以下方当前结账报价为准").waitFor({ timeout: 3000 });

      // 切换币种为 USD
      await chooseSelect(page, "币种", "USD");
      const usdQuoteText = await quoteCard.innerText();
      assert.match(usdQuoteText, /\$5\.90/);
      assert.match(usdQuoteText, /USD/);

      // 切换套餐为商业版
      await chooseSelect(page, "目标套餐", "商业版");
      const bizQuoteText = await quoteCard.innerText();
      assert.match(bizQuoteText, /商业版/);
      assert.match(bizQuoteText, /\$19\.90/);

      await ctx.close();
    });

    await runCase("A4-2 年付建单 A -> 切月付立清链接 A -> 月付 503 失败无旧链接残留 -> 切币种/切空间失效", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      let checkoutCalls = 0;

      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "csrf_1", authenticated: true });
        if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox" });
        if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "owner@linketic.test", display_name: "Owner", state: "active" });
        if (p === "/api/v1/workspaces") {
          return jsonReply(route, 200, {
            items: [
              { id: "ws1", slug: "ws-owner", name: "空间一", role: "owner", tier: "pro", region: "global" },
              { id: "ws2", slug: "ws-second", name: "空间二", role: "owner", tier: "free", region: "global" },
            ],
          });
        }
        if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
        if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
        if (p === "/api/v1/workspaces/ws1/billing" || p === "/api/v1/workspaces/ws2/billing") return jsonReply(route, 200, SAMPLE_BILL);
        if (p === "/api/v1/workspaces/ws1/billing/invoices" || p === "/api/v1/workspaces/ws2/billing/invoices") return jsonReply(route, 200, { items: SAMPLE_INVOICES });
        if (p === "/api/v1/notifications") return jsonReply(route, 200, { items: [] });
        if (p === "/api/v1/workspaces/ws1/billing/checkout") {
          checkoutCalls += 1;
          const body = route.request().postDataJSON();
          if (checkoutCalls === 1 && body.period === "year") {
            return jsonReply(route, 200, { url: "https://checkout.test/session-year-A" });
          }
          if (checkoutCalls === 2 && body.period === "month") {
            return jsonReply(route, 503, {
              title: "服务暂不可用",
              status: 503,
              code: "service_unavailable",
              detail: "支付网关暂时不可用，请稍后重试。",
            });
          }
          return jsonReply(route, 200, { url: `https://checkout.test/session-${body.period}-${body.currency}` });
        }
        if (p === "/api/v1/workspaces/ws1/billing/portal") {
          return jsonReply(route, 200, { url: "https://portal.test/ws1-portal" });
        }
        if (p === "/api/v1/workspaces/ws1/billing/invoices/inv_20261201_001") {
          return jsonReply(route, 200, { url: "https://receipt.test/ws1-inv-001" });
        }
        return jsonReply(route, 200, { items: [] });
      });

      await page.goto(`${dashSrv.url}/w/ws-owner/billing`, { waitUntil: "networkidle" });
      await chooseSelect(page, "计费周期", "按年计费");
      await page.getByRole("button", { name: "发起测试结账" }).click();

      const sessionBox = page.getByTestId("checkout-session-box");
      await sessionBox.waitFor({ timeout: 5000 });
      const hrefA = await sessionBox.locator('a[href="https://checkout.test/session-year-A"]').getAttribute("href");
      assert.equal(hrefA, "https://checkout.test/session-year-A");

      // 切换月付 -> 报价立变为月付，链接 A 立即消失
      await chooseSelect(page, "计费周期", "按月计费");
      assert.equal(await sessionBox.count(), 0, "切换周期后旧结账链接 A 必须立即消失");
      assert.equal(await page.locator('a[href="https://checkout.test/session-year-A"]').count(), 0);
      assert.match(await page.getByTestId("current-checkout-quote").innerText(), /¥39\.00/);

      // 月付提交遇到 503 -> 展示错误且绝不残留旧链接
      await page.getByRole("button", { name: "发起测试结账" }).click();
      await page.getByText("支付网关暂时不可用，请稍后重试。").first().waitFor({ timeout: 5000 });
      assert.equal(await sessionBox.count(), 0, "503 失败后绝不可残留旧结账会话卡片");
      assert.equal(await page.locator('a[href*="checkout.test"]').count(), 0, "503 失败后绝不可有旧结账链接可点击");

      // 再次月付建单成功，测试切币种立即失效
      await page.getByRole("button", { name: "发起测试结账" }).click();
      await sessionBox.waitFor({ timeout: 5000 });
      await chooseSelect(page, "币种", "USD");
      assert.equal(await sessionBox.count(), 0, "切换币种后结账链接必须立即清空");

      // 再次建单 + 门户，确认收据链接指向当前空间，然后切换工作空间 -> 结账与门户全部清空且收据链接跟随切换
      await page.getByRole("button", { name: "发起测试结账" }).click();
      await sessionBox.waitFor({ timeout: 5000 });
      await page.getByRole("button", { name: "账单门户" }).click();
      await page.getByTestId("portal-link-box").waitFor({ timeout: 5000 });
      assert.equal(await page.getByRole("link", { name: "查看 / 收据" }).first().getAttribute("href"), "/w/ws-owner/billing/invoices/inv_20261201_001");

      await chooseSelect(page, "#workspace-switcher", "空间二");
      await waitForUrlMatch(page, /\/w\/ws-second\/billing/);
      assert.equal(await page.getByTestId("checkout-session-box").count(), 0, "切换工作空间后结账链接必须清空");
      assert.equal(await page.getByTestId("portal-link-box").count(), 0, "切换工作空间后门户链接必须清空");
      assert.equal(await page.getByTestId("receipt-link-box").count(), 0, "切换工作空间后收据链接必须清空");

      await ctx.close();
    });

    await runCase("A4-3 异步乱序（年付慢 400ms / 月付快 50ms）最终仅保留月付 + 门户/收据/结账三类链接互不覆盖", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();

      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "csrf_1", authenticated: true });
        if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox" });
        if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "owner@linketic.test", display_name: "Owner", state: "active" });
        if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: [{ id: "ws1", slug: "ws-owner", name: "空间一", role: "owner", tier: "pro", region: "global" }] });
        if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
        if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
        if (p === "/api/v1/workspaces/ws1/billing") return jsonReply(route, 200, SAMPLE_BILL);
        if (p === "/api/v1/workspaces/ws1/billing/invoices") return jsonReply(route, 200, { items: SAMPLE_INVOICES });
        if (p === "/api/v1/notifications") return jsonReply(route, 200, { items: [] });
        if (p === "/api/v1/workspaces/ws1/billing/checkout") {
          const body = route.request().postDataJSON();
          const delay = body.period === "year" ? 450 : 50;
          await new Promise((r) => setTimeout(r, delay));
          return jsonReply(route, 200, {
            url: body.period === "year"
              ? "https://checkout.test/stale-year-450ms"
              : "https://checkout.test/fresh-month-50ms",
          });
        }
        if (p === "/api/v1/workspaces/ws1/billing/portal") {
          return jsonReply(route, 200, { url: "https://portal.test/isolated-portal" });
        }
        if (p === "/api/v1/workspaces/ws1/billing/invoices/inv_20261201_001") {
          return jsonReply(route, 200, { url: "https://receipt.test/isolated-receipt" });
        }
        return jsonReply(route, 200, { items: [] });
      });

      await page.goto(`${dashSrv.url}/w/ws-owner/billing`, { waitUntil: "networkidle" });
      await chooseSelect(page, "计费周期", "按年计费");
      await page.getByRole("button", { name: "发起测试结账" }).click();

      // 40ms 后立即切月付并提交（此时年付请求仍在飞行）
      await page.waitForTimeout(40);
      await chooseSelect(page, "计费周期", "按月计费");
      await page.getByRole("button", { name: "发起测试结账" }).click();

      // 等待月付返回，再多等 550ms 确保年付迟到响应也已到达浏览器
      const sessionBox = page.getByTestId("checkout-session-box");
      await sessionBox.waitFor({ timeout: 5000 });
      await page.waitForTimeout(600);

      assert.equal(await sessionBox.locator('a[href="https://checkout.test/fresh-month-50ms"]').count(), 1, "必须保留月付结账链接");
      assert.equal(await page.locator('a[href="https://checkout.test/stale-year-450ms"]').count(), 0, "迟到的年付响应必须被丢弃");

      // 触发门户，确认结账与门户链接互不覆盖，且收据入口直接指向独立收据详情页
      await page.getByRole("button", { name: "账单门户" }).click();
      await page.getByTestId("portal-link-box").waitFor({ timeout: 5000 });

      assert.equal(await page.getByTestId("checkout-session-box").locator('a[href="https://checkout.test/fresh-month-50ms"]').count(), 1);
      assert.equal(await page.getByTestId("portal-link-box").locator('a[href="https://portal.test/isolated-portal"]').count(), 1);
      const receiptHref = await page.getByRole("link", { name: "查看 / 收据" }).first().getAttribute("href");
      assert.equal(receiptHref, "/w/ws-owner/billing/invoices/inv_20261201_001", "收据入口应跳转独立收据详情页");
      await page.getByRole("link", { name: "查看 / 收据" }).first().click();
      await waitForUrlMatch(page, /\/w\/ws-owner\/billing\/invoices\/inv_20261201_001/);

      await ctx.close();
    });

    await runCase("A4-4 Step-Up 弹窗打开后修改周期会清理 pendingAction 防止旧参数提交", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const checkoutPayloads = [];

      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "csrf_1", authenticated: true });
        if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox" });
        if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "owner@linketic.test", display_name: "Owner", state: "active" });
        if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: [{ id: "ws1", slug: "ws-owner", name: "空间一", role: "owner", tier: "pro", region: "global" }] });
        if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
        if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
        if (p === "/api/v1/workspaces/ws1/billing") return jsonReply(route, 200, SAMPLE_BILL);
        if (p === "/api/v1/workspaces/ws1/billing/invoices") return jsonReply(route, 200, { items: SAMPLE_INVOICES });
        if (p === "/api/v1/notifications") return jsonReply(route, 200, { items: [] });
        if (p === "/api/v1/workspaces/ws1/billing/checkout") {
          checkoutPayloads.push(route.request().postDataJSON());
          if (checkoutPayloads.length === 1) {
            return jsonReply(route, 403, { status: 403, code: "step_up_required", detail: "请先完成身份再验证" });
          }
          return jsonReply(route, 200, { url: "https://checkout.test/after-step-up" });
        }
        return jsonReply(route, 200, { items: [] });
      });

      await page.goto(`${dashSrv.url}/w/ws-owner/billing`, { waitUntil: "networkidle" });
      await chooseSelect(page, "计费周期", "按年计费");
      await page.getByRole("button", { name: "发起测试结账" }).click();

      await page.getByRole("dialog").waitFor({ timeout: 5000 });
      // 在弹窗处于打开态时触发底层周期下拉变更，应立即关闭未完成的 Step-Up 弹窗并清理 pendingAction
      await page.getByLabel("计费周期").evaluate((el) => el.click());
      const monthOpt = page.locator('[role="listbox"] [role="option"]', { hasText: "按月计费" }).first();
      await monthOpt.waitFor({ state: "visible", timeout: 3000 });
      await monthOpt.click();
      await page.waitForTimeout(100);
      assert.equal(await page.getByRole("dialog").count(), 0, "表单项变化后应关闭未完成的 Step-Up 弹窗并清理 pendingAction");
      assert.equal(checkoutPayloads.length, 1, "不得用旧年付参数再次提交");

      await ctx.close();
    });

    console.log("\n=== Suite 2: B2 /register 与 /login 统一 plan_intent 恢复（390x844 禁用存储） ===");

    async function runB2Scenario(title, { entryPaths, workspaces, intentStatus = 200, expectedUrlRe, expectText }) {
      await runCase(title, async () => {
        for (const entry of entryPaths) {
          const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
          await disableWebStorage(ctx);
          const page = await ctx.newPage();
          let checkoutCalled = 0;
          const token = "pi_b2_remediation_token_001";

          await page.route("**/api/v1/**", async (route) => {
            const url = new URL(route.request().url());
            const p = url.pathname;
            if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "csrf_b2", authenticated: true });
            if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox", web_origin: "http://127.0.0.1:4321" });
            if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u_b2", email: "user@linketic.test", display_name: "测试用户", state: "active" });
            if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: workspaces });
            if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
            if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
            if (p === `/api/v1/plan-intents/${token}`) {
              if (intentStatus === 410) {
                return jsonReply(route, 410, { status: 410, code: "plan_intent_expired", detail: "套餐选择已过期" });
              }
              return jsonReply(route, 200, { token, plan_id: "plan_pro", tier: "pro", cycle: "year", currency: "CNY" });
            }
            if (p.endsWith("/billing")) return jsonReply(route, 200, SAMPLE_BILL);
            if (p.endsWith("/billing/invoices")) return jsonReply(route, 200, { items: [] });
            if (p.endsWith("/billing/checkout")) {
              checkoutCalled += 1;
              return jsonReply(route, 200, { url: "https://checkout.test/should-not-happen" });
            }
            return jsonReply(route, 200, { items: [] });
          });

          await page.goto(`${dashSrv.url}${entry}?plan_intent=${token}`, { waitUntil: "networkidle" });
          await waitForUrlMatch(page, expectedUrlRe, 4000);
          if (expectText) {
            await page.getByText(expectText).first().waitFor({ timeout: 4000 });
          }
          assert.equal(checkoutCalled, 0, `${entry} 恢复流程绝不可自动下单`);
          await ctx.close();
        }
      });
    }

    await runB2Scenario("B2-1 已登录单空间（/register 与 /login）禁用存储恢复账单页", {
      entryPaths: ["/register", "/login"],
      workspaces: [{ id: "ws_solo", slug: "ws-solo", name: "个人空间", role: "owner", tier: "free", region: "global" }],
      expectedUrlRe: /\/w\/ws-solo\/billing\?plan_intent=pi_b2_remediation_token_001/,
      expectText: "来自官网的初始套餐选择（不会自动扣款）",
    });

    await runB2Scenario("B2-2 已登录多空间优先 owner（member 在前、owner 在后）", {
      entryPaths: ["/register", "/login"],
      workspaces: [
        { id: "ws_m", slug: "ws-member", name: "协作空间", role: "member", tier: "pro", region: "global" },
        { id: "ws_o", slug: "ws-owner", name: "自有空间", role: "owner", tier: "free", region: "global" },
      ],
      expectedUrlRe: /\/w\/ws-owner\/billing\?plan_intent=pi_b2_remediation_token_001/,
      expectText: "来自官网的初始套餐选择（不会自动扣款）",
    });

    await runB2Scenario("B2-3 已登录仅非 owner 空间进入账单页保留引用并提示权限", {
      entryPaths: ["/register", "/login"],
      workspaces: [{ id: "ws_m", slug: "ws-member", name: "协作空间", role: "member", tier: "pro", region: "global" }],
      expectedUrlRe: /\/w\/ws-member\/billing\?plan_intent=pi_b2_remediation_token_001/,
      expectText: "仅空间所有者可管理订阅与付款",
    });

    await runB2Scenario("B2-4 已登录无空间跳首页并保留 URL plan_intent 与明确提示", {
      entryPaths: ["/register", "/login"],
      workspaces: [],
      expectedUrlRe: /\/\?plan_intent=pi_b2_remediation_token_001/,
      expectText: "暂无可用工作空间",
    });

    await runB2Scenario("B2-5 过期引用 410 在账单页展示明确过期提示并清理引用", {
      entryPaths: ["/register", "/login"],
      workspaces: [{ id: "ws_solo", slug: "ws-solo", name: "个人空间", role: "owner", tier: "free", region: "global" }],
      intentStatus: 410,
      expectedUrlRe: /\/w\/ws-solo\/billing/,
      expectText: "套餐选择已失效",
    });

    await runCase("B2-6 已登录后退出换账号登录进新账号账单页（禁用存储、零自动下单）", async () => {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      await disableWebStorage(ctx);
      const page = await ctx.newPage();
      const token = "pi_b2_switch_account_token_001";
      let currentAccount = "A";
      let checkoutCalled = 0;

      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === "/api/v1/auth/bootstrap") {
          return jsonReply(route, 200, { csrf: `csrf_${currentAccount}`, authenticated: currentAccount !== "anon" });
        }
        if (p === "/api/v1/auth/captcha/config") return jsonReply(route, 200, { enabled: false, provider: "none" });
        if (p === "/api/v1/meta") return jsonReply(route, 200, { billing_mode: "sandbox", billing_effective_mode: "sandbox" });
        if (p === "/api/v1/auth/logout") {
          currentAccount = "anon";
          return jsonReply(route, 204, {});
        }
        if (p === "/api/v1/auth/login") {
          currentAccount = "B";
          return jsonReply(route, 200, { next: "complete", csrf: "csrf_B" });
        }
        if (p === "/api/v1/me") {
          if (currentAccount === "anon") return jsonReply(route, 401, { status: 401, code: "unauthorized" });
          return jsonReply(
            route,
            200,
            currentAccount === "A"
              ? { id: "u_a", email: "a@linketic.test", display_name: "账号 A", state: "active" }
              : { id: "u_b", email: "b@linketic.test", display_name: "账号 B", state: "active" },
          );
        }
        if (p === "/api/v1/workspaces") {
          return jsonReply(
            route,
            200,
            currentAccount === "A"
              ? { items: [{ id: "ws_a", slug: "ws-a", name: "账号 A 空间", role: "owner", tier: "free", region: "global" }] }
              : {
                  items: [
                    { id: "ws_b_mem", slug: "ws-b-mem", name: "B 协作空间", role: "member", tier: "pro", region: "global" },
                    { id: "ws_b_own", slug: "ws-b-owner", name: "B 自有空间", role: "owner", tier: "free", region: "global" },
                  ],
                },
          );
        }
        if (p === "/api/v1/plans") return jsonReply(route, 200, { items: SAMPLE_PLANS });
        if (p === "/api/v1/legal") return jsonReply(route, 200, { items: SAMPLE_POLICIES });
        if (p === `/api/v1/plan-intents/${token}`) {
          return jsonReply(route, 200, { token, plan_id: "plan_pro", tier: "pro", cycle: "year", currency: "CNY" });
        }
        if (p.endsWith("/billing")) return jsonReply(route, 200, SAMPLE_BILL);
        if (p.endsWith("/billing/invoices")) return jsonReply(route, 200, { items: [] });
        if (p.endsWith("/billing/checkout")) {
          checkoutCalled += 1;
          return jsonReply(route, 200, { url: "https://checkout.test/should-not-happen" });
        }
        return jsonReply(route, 200, { items: [] });
      });

      // 账号 A 访问 /register?plan_intent=... -> 自动进入账号 A 账单页
      await page.goto(`${dashSrv.url}/register?plan_intent=${token}`, { waitUntil: "networkidle" });
      await waitForUrlMatch(page, /\/w\/ws-a\/billing\?plan_intent=pi_b2_switch_account_token_001/, 4000);

      // 账号 A 点击退出
      await page.getByRole("button", { name: "退出" }).click();
      await waitForUrlMatch(page, /\/login/, 4000);

      // 换账号 B 带 plan_intent 从 /register 点「去登录」进入 /login?plan_intent=... 登录
      await page.goto(`${dashSrv.url}/register?plan_intent=${token}`, { waitUntil: "networkidle" });
      await page.getByRole("link", { name: "去登录" }).click();
      await waitForUrlMatch(page, /\/login\?.*plan_intent=pi_b2_switch_account_token_001/, 4000);

      await page.getByLabel("电子邮箱").fill("b@linketic.test");
      await page.getByLabel("登录密码").fill("StrongPass#2026");
      await page.getByRole("button", { name: "登录控制台" }).click();

      await waitForUrlMatch(page, /\/w\/ws-b-owner\/billing\?plan_intent=pi_b2_switch_account_token_001/, 4000);
      await page.locator("#dashboard-main").getByText("B 自有空间").first().waitFor({ timeout: 5000 });
      assert.equal(checkoutCalled, 0, "换账号登录后绝不可自动下单");
      await ctx.close();
    });

    console.log("\n=== Suite 3: 全站 1:1 真实布局骨架屏（Dashboard & Admin，浅色/深色/多视口/减弱动效） ===");

    await runCase("SK-1 Dashboard 1:1 真实外壳与 8:4 / 4 列连体 KPI / 14 项侧栏骨架（浅色 & 深色）", async () => {
      for (const theme of ["light", "dark"]) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
        await ctx.addCookies([{ name: "lk_theme", value: theme, url: dashSrv.url }]);
        const page = await ctx.newPage();
        await page.addInitScript((t) => {
          try {
            window.localStorage.setItem("linketic-theme", t);
          } catch {}
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        // 挂起 bootstrap 保持全页骨架态
        await page.route("**/api/v1/auth/bootstrap", () => {});
        await page.route("**/api/v1/meta", () => {});

        await page.goto(`${dashSrv.url}/`, { waitUntil: "domcontentloaded" });
        const root = page.locator('.lk-page-skeleton[data-shell="dashboard"][data-variant="dashboard"]');
        await root.waitFor({ timeout: 5000 });

        const metrics = await page.evaluate(() => {
          const aside = document.querySelector(".lk-ps-aside");
          const wsBox = document.querySelector(".lk-ps-ws-box");
          const navItems = document.querySelectorAll(".lk-ps-nav-item").length;
          const kpiCells = document.querySelectorAll(".lk-kpi-strip .lk-kpi-cell").length;
          const panel = document.querySelector(".lk-ps-panel");
          const oldCardGrid = document.querySelectorAll(".lk-card-grid-skeleton").length;
          const oldTable = document.querySelectorAll(".lk-table-skeleton").length;
          const skBlock = document.querySelector(".lk-skeleton");
          return {
            asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
            hasWsBox: Boolean(wsBox),
            navItems,
            kpiCells,
            panelRadius: panel ? getComputedStyle(panel).borderRadius : "",
            shellBg: getComputedStyle(document.querySelector(".lk-page-skeleton")).backgroundColor,
            skBg: skBlock ? getComputedStyle(skBlock).backgroundColor : "",
            oldCardGrid,
            oldTable,
          };
        });

        assert.equal(metrics.asideWidth, 244, "Dashboard 侧栏骨架宽度应为 244px");
        assert.equal(metrics.hasWsBox, true, "Dashboard 侧栏骨架应包含工作空间切换盒占位");
        assert.equal(metrics.navItems, 14, "Dashboard 侧栏导航项应 1:1 为 6+6+2=14 项");
        assert.equal(metrics.kpiCells, 4, "Dashboard 概览应为 4 列连体 KPI 条");
        assert.equal(metrics.panelRadius, "14px", "Inset Panel 圆角应为 14px");
        assert.equal(metrics.oldCardGrid, 0, "禁止残留旧版 CardGridSkeleton");
        assert.equal(metrics.oldTable, 0, "Dashboard 概览禁止残留旧版 4x5 TableSkeleton");
        if (theme === "dark") {
          // 深色骨架块严禁出现刺眼白块
          assert.match(metrics.skBg, /rgb\(\s*(\d+),\s*(\d+),\s*(\d+)/);
          const [, r, g, b] = metrics.skBg.match(/rgb\(\s*(\d+),\s*(\d+),\s*(\d+)/).map(Number);
          assert.ok(r < 60 && g < 60 && b < 60, `深色骨架块颜色过亮: ${metrics.skBg}`);
        }

        if (SCREENSHOT_DIR) {
          await page.screenshot({
            path: path.join(SCREENSHOT_DIR, `skeleton-dashboard-1440-${theme}.png`),
            fullPage: false,
          });
        }
        await ctx.close();
      }
    });

    await runCase("SK-2 Dashboard 路由精准映射变体 + 768px 图标侧栏 + 390px 移动全宽 + prefers-reduced-motion", async () => {
      const routes = [
        ["/w/demo/analytics", "dashboard-analytics"],
        ["/w/demo/billing", "dashboard-billing"],
        ["/w/demo/resources", "dashboard-table"],
        ["/account/profile", "dashboard-settings"],
      ];
      for (const [routePath, expectedVariant] of routes) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.route("**/api/v1/auth/bootstrap", () => {});
        await page.route("**/api/v1/meta", () => {});
        await page.goto(`${dashSrv.url}${routePath}`, { waitUntil: "domcontentloaded" });
        await page.locator(`.lk-page-skeleton[data-shell="dashboard"][data-variant="${expectedVariant}"]`).waitFor({ timeout: 5000 });
        await ctx.close();
      }

      // 平板 768px 应收缩为 68px 图标侧栏
      const tabletCtx = await browser.newContext({ viewport: { width: 768, height: 1024 } });
      const tabletPage = await tabletCtx.newPage();
      await tabletPage.route("**/api/v1/auth/bootstrap", () => {});
      await tabletPage.route("**/api/v1/meta", () => {});
      await tabletPage.goto(`${dashSrv.url}/`, { waitUntil: "domcontentloaded" });
      await tabletPage.locator('.lk-page-skeleton[data-shell="dashboard"]').waitFor({ timeout: 5000 });
      const tabletAsideW = await tabletPage.evaluate(() => Math.round(document.querySelector(".lk-ps-aside").getBoundingClientRect().width));
      assert.equal(tabletAsideW, 68, "768px 平板 Dashboard 骨架侧栏应收缩为 68px");
      await tabletCtx.close();

      // 移动 390px 隐藏侧栏、面板全宽、无水平滚动；且测试 prefers-reduced-motion
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        reducedMotion: "reduce",
      });
      const mobilePage = await mobileCtx.newPage();
      await mobilePage.route("**/api/v1/auth/bootstrap", () => {});
      await mobilePage.route("**/api/v1/meta", () => {});
      await mobilePage.goto(`${dashSrv.url}/`, { waitUntil: "domcontentloaded" });
      await mobilePage.locator('.lk-page-skeleton[data-shell="dashboard"]').waitFor({ timeout: 5000 });
      const mobCheck = await mobilePage.evaluate(() => {
        const aside = document.querySelector(".lk-ps-aside");
        const sk = document.querySelector(".lk-skeleton");
        const afterStyle = sk ? getComputedStyle(sk, "::after") : null;
        return {
          asideDisplay: aside ? getComputedStyle(aside).display : "",
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          afterAnim: afterStyle ? afterStyle.animationName : "",
        };
      });
      assert.equal(mobCheck.asideDisplay, "none", "390px 移动视口应隐藏侧栏");
      assert.equal(mobCheck.overflow, false, "390px 移动骨架屏不得产生水平溢出");
      assert.notEqual(mobCheck.afterAnim, "lk-skeleton-shimmer", "reduced-motion 下必须禁用位移 shimmer 动画");
      await mobileCtx.close();
    });

    await runCase("SK-3 Admin 1:1 真实外壳 + 5 组 18 项侧栏 + 8 项运行条 + 2 组 4 列 KPI + 1:1 双栏（浅色 & 深色）", async () => {
      for (const theme of ["light", "dark"]) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
        await ctx.addCookies([{ name: "lk_theme", value: theme, url: adminSrv.url }]);
        const page = await ctx.newPage();
        await page.addInitScript((t) => {
          try {
            window.localStorage.setItem("linketic-theme", t);
          } catch {}
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await page.route("**/staff/auth/bootstrap", () => {});

        await page.goto(`${adminSrv.url}/`, { waitUntil: "domcontentloaded" });
        const root = page.locator('.lk-page-skeleton[data-shell="admin"][data-variant="admin"]');
        await root.waitFor({ timeout: 5000 });

        const metrics = await page.evaluate(() => {
          const aside = document.querySelector(".lk-ps-aside");
          const navGroups = document.querySelectorAll(".lk-ps-nav-group").length;
          const navItems = document.querySelectorAll(".lk-ps-nav-item").length;
          const runtimeItems = document.querySelectorAll(".lk-runtime-bar .lk-runtime-item").length;
          const kpiStrips = document.querySelectorAll(".lk-kpi-strip").length;
          const kpiCells = document.querySelectorAll(".lk-kpi-strip .lk-kpi-cell").length;
          const splitCards = document.querySelectorAll(".lk-ps-admin-split > *").length;
          const skBlock = document.querySelector(".lk-skeleton");
          return {
            asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
            navGroups,
            navItems,
            runtimeItems,
            kpiStrips,
            kpiCells,
            splitCards,
            skBg: skBlock ? getComputedStyle(skBlock).backgroundColor : "",
          };
        });

        assert.equal(metrics.asideWidth, 236, "Admin 侧栏骨架宽度应为 236px");
        assert.equal(metrics.navGroups, 5, "Admin 侧栏导航分组应为 5 组");
        assert.equal(metrics.navItems, 18, "Admin 侧栏导航项应 1:1 为 2+4+4+3+5=18 项");
        assert.equal(metrics.runtimeItems, 8, "Admin 概览应有 8 项运行状态条");
        assert.equal(metrics.kpiStrips, 2, "Admin 概览应有 2 组连体 KPI 条");
        assert.equal(metrics.kpiCells, 8, "Admin 2 组 KPI 共 8 格");
        assert.equal(metrics.splitCards, 2, "Admin 底部应为 1:1 等宽双栏卡片");
        if (theme === "dark") {
          assert.match(metrics.skBg, /rgb\(\s*(\d+),\s*(\d+),\s*(\d+)/);
          const [, r, g, b] = metrics.skBg.match(/rgb\(\s*(\d+),\s*(\d+),\s*(\d+)/).map(Number);
          assert.ok(r < 60 && g < 60 && b < 60, `Admin 深色骨架块颜色过亮: ${metrics.skBg}`);
        }

        if (SCREENSHOT_DIR) {
          await page.screenshot({
            path: path.join(SCREENSHOT_DIR, `skeleton-admin-1440-${theme}.png`),
            fullPage: false,
          });
        }
        await ctx.close();
      }

      // Admin 路由变体映射验证
      for (const [routePath, expectedVariant] of [
        ["/users", "admin-table"],
        ["/settings/upgrade", "admin-settings"],
      ]) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.route("**/staff/auth/bootstrap", () => {});
        await page.goto(`${adminSrv.url}${routePath}`, { waitUntil: "domcontentloaded" });
        await page.locator(`.lk-page-skeleton[data-shell="admin"][data-variant="${expectedVariant}"]`).waitFor({ timeout: 5000 });
        await ctx.close();
      }
    });

    await runCase("SK-4 局部加载态全部替换 CardGridSkeleton（HomePage / Analytics / Admin Overview / UpgradeSettings）", async () => {
      // 1) Dashboard HomePage kpiLoading 态
      {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.route("**/api/v1/**", async (route) => {
          const p = new URL(route.request().url()).pathname;
          if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "c", authenticated: true });
          if (p === "/api/v1/meta") return jsonReply(route, 200, {});
          if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "o@test", state: "active" });
          if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: [{ id: "ws1", slug: "ws-1", name: "空间", role: "owner", tier: "pro", region: "global" }] });
          if (p.includes("/resources") || p.includes("/domains") || p.includes("/billing")) return; // 挂起以检查局部骨架
          return jsonReply(route, 200, { items: [] });
        });
        await page.goto(`${dashSrv.url}/`, { waitUntil: "domcontentloaded" });
        await page.locator('.lk-kpi-strip[data-skeleton="true"]').waitFor({ timeout: 5000 });
        assert.equal(await page.locator(".lk-card-grid-skeleton").count(), 0, "HomePage 不应再渲染 CardGridSkeleton");
        await ctx.close();
      }

      // 2) AnalyticsInsightBoard loading 态 -> 5 列连体 KPI 条骨架
      {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.route("**/api/v1/**", async (route) => {
          const p = new URL(route.request().url()).pathname;
          if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { csrf: "c", authenticated: true });
          if (p === "/api/v1/meta") return jsonReply(route, 200, {});
          if (p === "/api/v1/me") return jsonReply(route, 200, { id: "u1", email: "o@test", state: "active" });
          if (p === "/api/v1/workspaces") return jsonReply(route, 200, { items: [{ id: "ws1", slug: "ws-1", name: "空间", role: "owner", tier: "pro", region: "global" }] });
          if (p.includes("/stats/insights")) return; // 挂起以检查局部骨架
          return jsonReply(route, 200, { items: [] });
        });
        await page.goto(`${dashSrv.url}/w/ws-1/analytics`, { waitUntil: "domcontentloaded" });
        await page.locator('.lk-kpi-strip[data-cols="5"][data-skeleton="true"]').waitFor({ timeout: 5000 });
        assert.equal(await page.locator(".lk-card-grid-skeleton").count(), 0, "Analytics 不应再渲染 CardGridSkeleton");
        await ctx.close();
      }

      // 3) Admin OverviewPage & UpgradeSettingsPage loading 态
      {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.route("**/staff/auth/bootstrap", (route) =>
          jsonReply(route, 200, {
            authenticated: true,
            dev_login_enabled: false,
            csrf: "sc",
            role: "super_admin",
            staff: { id: "s1", label: "超管", role: "super_admin" },
          }),
        );
        await page.route("**/api/v1/staff/overview", () => {});
        await page.route("**/api/v1/staff/system/upgrade", () => {});

        await page.goto(`${adminSrv.url}/`, { waitUntil: "domcontentloaded" });
        await page.locator('.lk-kpi-strip[data-skeleton="true"]').first().waitFor({ timeout: 5000 });
        assert.equal(await page.locator('.lk-kpi-strip[data-skeleton="true"]').count(), 2, "Admin Overview 应渲染 2 组 KpiStripSkeleton");
        assert.equal(await page.locator(".lk-card-grid-skeleton").count(), 0);

        await page.goto(`${adminSrv.url}/settings/upgrade`, { waitUntil: "domcontentloaded" });
        await page.locator('.lk-kpi-strip[data-cols="5"][data-skeleton="true"]').waitFor({ timeout: 5000 });
        assert.equal(await page.locator(".lk-card-grid-skeleton").count(), 0, "UpgradeSettingsPage 不应再渲染 CardGridSkeleton");
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
    dashSrv.server.close();
    adminSrv.server.close();
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${results.length} total`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
