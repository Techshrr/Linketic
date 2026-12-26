import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const DASH_URL = process.env.LINKETIC_DASHBOARD_URL ?? process.env.E2E_DASH_URL ?? "http://127.0.0.1:5173";
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? process.env.E2E_ADMIN_URL ?? "http://127.0.0.1:5174";
const OUT_DIR = path.resolve(process.cwd(), "artifacts/audit/v111-remediation");

test.beforeAll(() => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
});

test("v1.1.1 复核：Google GIS 先建事务再用同 nonce 初始化 + 键盘与明暗主题 + 移动无溢出", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  const callOrder: string[] = [];
  let capturedNonce = "";
  const serverNonce = "nonce-v111-test-xyz";

  await page.route("**/api/v1/auth/bootstrap", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: false }) }),
  );
  await page.route("**/api/v1/meta", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: "1.1.1",
        allow_registration: true,
        min_password_length: 8,
        auth_mode: "live",
        google_enabled: true,
        google_client_id: "test-google.apps.googleusercontent.com",
        enable_google_onetap: true,
        billing_effective_mode: "disabled",
      }),
    }),
  );
  await page.route("**/api/v1/auth/captcha/config*", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ provider: "none", enabled: false }) }),
  );
  await page.route("**/api/v1/csrf", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ csrf_token: "stub-csrf" }) }),
  );
  await page.route("**/api/v1/auth/social/start", async (r) => {
    callOrder.push("social_start");
    await r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        transaction: "tx-v111-1",
        nonce: serverNonce,
        authorization_url: "",
        expires_in: 300,
      }),
    });
  });

  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__gisEvents = [] as string[];
    const w = window as unknown as Record<string, unknown>;
    w.google = {
      accounts: {
        id: {
          initialize(cfg: { nonce?: string }) {
            (w.__gisEvents as string[]).push(`gis_init:${cfg.nonce ?? ""}`);
          },
          renderButton(el: HTMLElement) {
            el.innerHTML = '<button type="button">使用 Google 账号登录（测试替身）</button>';
          },
          prompt() {
            (w.__gisEvents as string[]).push("gis_prompt");
          },
        },
      },
    };
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${DASH_URL}/login`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);

  const gisEvents = await page.evaluate(() => (window as unknown as { __gisEvents: string[] }).__gisEvents);
  const initEvt = gisEvents.find((e) => e.startsWith("gis_init:")) ?? "";
  capturedNonce = initEvt.replace("gis_init:", "");
  expect(callOrder[0]).toBe("social_start");
  expect(capturedNonce).toBe(serverNonce);

  // 键盘焦点检查（Tab 进入可交互元素）
  await page.keyboard.press("Tab");
  await page.screenshot({ path: path.join(OUT_DIR, "login-desktop-light.png") });

  // 切换至暗色主题并断言 data-theme="dark"
  const toggleBtn = page.getByRole("button", { name: "切换为暗色主题" });
  await toggleBtn.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.waitForTimeout(550);
  await page.screenshot({ path: path.join(OUT_DIR, "login-desktop-dark.png") });

  // 切换到移动端 390×844 并验证无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);
  await page.screenshot({ path: path.join(OUT_DIR, "login-mobile.png") });
  expect(consoleErrors).toEqual([]);
});

test("v1.1.1 复核：后台设置显示环境锁与即时生效状态（亮暗主题/桌面）", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  await page.route("**/staff/auth/bootstrap", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: true,
        staff: { id: "s1", role: "super_admin", display_name: "超管测试" },
        dev_login_enabled: false,
      }),
    }),
  );
  await page.route("**/api/v1/staff/me", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "s1", role: "super_admin", display_name: "超管测试" }),
    }),
  );
  await page.route("**/api/v1/staff/settings/payments", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        billing_mode: "stripe",
        allow_paid_checkout: true,
        stripe_publishable_key: "",
        stripe_api_base_url: "",
        has_stripe_secret_key: false,
        has_stripe_webhook_secret: false,
        stripe_price_map: {},
        alipay_enabled: false,
        alipay_app_id: "",
        has_alipay_private_key: false,
        wechat_enabled: false,
        wechat_mch_id: "",
        wechat_app_id: "",
        has_wechat_api_v3_key: false,
        webhook_url: "https://app.linketic.com/callbacks/stripe",
        version: 1,
        runtime_meta: {
          apply_mode: "realtime",
          env_locked: true,
          effective_summary: "配置模式：stripe · 生效模式：disabled（环境总开关 ALLOW_PAID_CHECKOUT=false，禁止发起真实付款。）",
        },
      }),
    }),
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${ADMIN_URL}/settings/payments`, { waitUntil: "networkidle" });
  await expect(page.getByText("受环境总开关限制")).toBeVisible();
  await expect(page.getByText(/ALLOW_PAID_CHECKOUT=false/)).toBeVisible();
  await page.screenshot({ path: path.join(OUT_DIR, "admin-payments-env-lock.png") });

  await page.getByRole("button", { name: "切换为暗色主题" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.waitForTimeout(550);
  await page.screenshot({ path: path.join(OUT_DIR, "admin-payments-env-lock-dark.png") });
  expect(consoleErrors).toEqual([]);
});

test("v1.1.1 复核：后台设置加载失败态与控制台结账禁用模式", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  // 1. 后台支付设置 500 加载失败态
  await page.route("**/staff/auth/bootstrap", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: true,
        staff: { id: "s1", role: "super_admin", display_name: "超管测试" },
        dev_login_enabled: false,
      }),
    }),
  );
  await page.route("**/api/v1/staff/me", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "s1", role: "super_admin", display_name: "超管测试" }),
    }),
  );
  await page.route("**/api/v1/staff/settings/payments", (r) =>
    r.fulfill({
      status: 500,
      contentType: "application/problem+json",
      body: JSON.stringify({
        title: "加载配置失败",
        status: 500,
        code: "internal_error",
        detail: "模拟服务异常",
      }),
    }),
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${ADMIN_URL}/settings/payments`, { waitUntil: "networkidle" });
  await expect(page.getByText("无法加载支付设置")).toBeVisible();
  await expect(page.getByText("模拟服务异常")).toBeVisible();
  expect(consoleErrors).toEqual([]);

  // 2. 控制台 billing_effective_mode="disabled" + ?checkout=cancelled
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route("**/api/v1/auth/bootstrap", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: true, csrf: "stub-csrf" }),
    }),
  );
  await page.route("**/api/v1/me", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "u-demo",
        email: "demo@linketic.test",
        email_verified: true,
        display_name: "演示用户",
        marketing_opt_in: false,
        mfa_enabled: false,
      }),
    }),
  );
  await page.route("**/api/v1/workspaces?*", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            id: "ws-demo",
            name: "演示空间",
            slug: "ws-demo",
            role: "owner",
            kind: "personal",
            status: "active",
            tier: "free",
          },
        ],
      }),
    }),
  );
  await page.route("**/api/v1/meta", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        version: "1.1.1",
        allow_registration: true,
        min_password_length: 8,
        auth_mode: "local_fixture",
        billing_mode: "stripe",
        billing_effective_mode: "disabled",
        allow_paid_checkout: false,
      }),
    }),
  );
  await page.route("**/api/v1/plans", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            id: "plan-free",
            tier: "free",
            price_minor: 0,
            currency: "CNY",
            period: "month",
            limits: { creations: "50", bytes_stored: "104857600", domains: "0", seats: "1" },
          },
          {
            id: "plan-pro",
            tier: "pro",
            price_minor: 9900,
            currency: "CNY",
            period: "month",
            limits: { creations: "5000", bytes_stored: "10737418240", domains: "5", seats: "5" },
          },
        ],
      }),
    }),
  );
  await page.route("**/api/v1/legal/policies*", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [{ id: "lg-1", document: "terms", version: "1.0.0", url: "/legal/terms" }] }),
    }),
  );
  await page.route("**/api/v1/workspaces/ws-demo/billing/invoices*", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }),
  );
  await page.route("**/api/v1/workspaces/ws-demo/billing", (r) =>
    r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tier: "free",
        mode: "free",
        status: "free",
        usage: [
          { metric: "creations", used: 2, reserved: 0, limit: 50 },
          { metric: "bytes_stored", used: 1024, reserved: 0, limit: 104857600 },
          { metric: "domains", used: 0, reserved: 0, limit: 0 },
          { metric: "seats", used: 1, reserved: 0, limit: 1 },
        ],
      }),
    }),
  );

  await page.goto(`${DASH_URL}/w/ws-demo/billing?checkout=cancelled`, { waitUntil: "networkidle" });
  await expect(page.getByText("已取消本次结账操作，未产生任何扣款。")).toBeVisible();
  await expect(page.getByRole("button", { name: "暂未开放结账" })).toBeDisabled();
  await page.screenshot({ path: path.join(OUT_DIR, "billing-disabled.png") });
  expect(consoleErrors).toEqual([]);
});
