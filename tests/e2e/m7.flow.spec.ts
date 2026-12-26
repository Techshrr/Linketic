import { expect, test } from "@playwright/test";
import { safeLogoutStaffInFinally } from "./helpers/staffSession";

const DASHBOARD_URL = "http://127.0.0.1:5173";
const ADMIN_URL = "http://127.0.0.1:5174";
const SHOTS_DIR = "artifacts/e2e/screenshots";

async function loginCustomer(page: import("@playwright/test").Page, email: string, password: string) {
  await page.goto(`${DASHBOARD_URL}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(password);
  await page.getByRole("button", { name: "登录控制台" }).click();
  await page.waitForURL(/\/w\/[^/]+/, { timeout: 15_000 });
}

test.describe("M7 计费中心与完整 9 大菜单运营后台 E2E", () => {
  test("AT-056 & AT-061: /billing 微信支付锁 prepaid + admin 独立上下文菜单与越权 403", async ({ browser }) => {
    const email = process.env.M7_E2E_EMAIL ?? "";
    const password = process.env.M7_E2E_PASSWORD ?? "";
    const slug = process.env.M7_E2E_WS_SLUG ?? "";
    test.skip(!email || !password || !slug, "缺少 M7_E2E 环境变量（由 verify_m7_live.mjs 注入）");

    // 1. 控制台 /billing
    const custCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await custCtx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await loginCustomer(page, email, password);
    await page.goto(`${DASHBOARD_URL}/w/${slug}/billing`, { waitUntil: "networkidle" });
    await expect(page.getByText("沙箱计费提示")).toBeVisible();
    await expect(page.getByText("BILLING_MODE=fixture")).toBeVisible();

    // 6 项配额条
    const quotaBars = page.locator('[role="progressbar"], .lk-quota, .lk-quota-bar');
    const quotaCount = await quotaBars.count();
    expect(quotaCount).toBeGreaterThanOrEqual(6);

    // 选择微信支付 → 自动锁定 prepaid 且禁用下拉
    const methodSel = page.getByLabel("支付方式");
    const modeSel = page.getByLabel("计费模式");
    await expect(modeSel).toBeEnabled();
    await methodSel.selectOption("wechat_pay");
    await expect(modeSel).toBeDisabled();
    await expect(modeSel).toHaveValue("prepaid");
    await expect(page.getByText("微信/支付宝仅支持单次预付，不支持自动续费")).toBeVisible();

    await page.screenshot({ path: `${SHOTS_DIR}/m7-01-billing-desktop.png`, fullPage: true });

    // 390px 移动视口无横向溢出
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const overflowBilling = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflowBilling).toBe(false);
    await page.screenshot({ path: `${SHOTS_DIR}/m7-02-billing-390.png`, fullPage: true });

    expect(pageErrors).toEqual([]);
    await custCtx.close();

    // 2. 独立浏览器上下文访问运营后台 5174（避免共享 127.0.0.1 客户 Cookie 触发 403）
    const secCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const adminPage = await secCtx.newPage();
      const adminErrors: string[] = [];
      adminPage.on("pageerror", (e) => adminErrors.push(String(e)));

      await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
      await adminPage.locator("select").first().selectOption("security");
      await adminPage.getByRole("button", { name: /本地开发员工模拟登录/ }).click();
      await adminPage.waitForLoadState("networkidle");
      await adminPage.waitForTimeout(400);

      // 核验全部核心业务菜单均可见
      for (const label of [
        "账号管理",
        "工作空间",
        "资源管理",
        "举报队列",
        "申诉复审",
        "域名与证书",
        "发票与退款",
        "邮件投递",
        "异步任务",
        "功能开关",
        "隐私请求",
        "员工管理",
        "安全审计",
      ]) {
        await expect(adminPage.getByRole("link", { name: new RegExp(label) })).toBeVisible();
      }

      // security 访问 /audit 正常
      await adminPage.goto(`${ADMIN_URL}/audit`, { waitUntil: "networkidle" });
      await expect(adminPage.getByRole("heading", { name: "安全审计" })).toBeVisible();
      await adminPage.screenshot({ path: `${SHOTS_DIR}/m7-03-admin-audit-desktop.png`, fullPage: true });

      // security 越权访问 /invoices 显示 403 无权
      await adminPage.goto(`${ADMIN_URL}/invoices`, { waitUntil: "networkidle" });
      await expect(adminPage.getByText(/无权访问|权限不足|403/)).toBeVisible();
      await adminPage.screenshot({ path: `${SHOTS_DIR}/m7-04-admin-invoices-403.png`, fullPage: true });

      expect(adminErrors).toEqual([]);
    } finally {
      await safeLogoutStaffInFinally(secCtx, ADMIN_URL, {
        label: "m7-security-cleanup",
        protectedPath: "/api/v1/staff/me",
      });
      await secCtx.close();
    }

    // 3. ops 角色访问 /flags 与 390px 移动视口
    const opsCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const opsPage = await opsCtx.newPage();
      const opsErrors: string[] = [];
      opsPage.on("pageerror", (e) => opsErrors.push(String(e)));

      await opsPage.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
      await opsPage.locator("select").first().selectOption("ops");
      await opsPage.getByRole("button", { name: /本地开发员工模拟登录/ }).click();
      await opsPage.waitForLoadState("networkidle");
      await opsPage.waitForTimeout(400);

      await opsPage.goto(`${ADMIN_URL}/flags`, { waitUntil: "networkidle" });
      await expect(opsPage.getByRole("heading", { name: "功能开关" })).toBeVisible();
      await opsPage.screenshot({ path: `${SHOTS_DIR}/m7-05-admin-flags-desktop.png`, fullPage: true });

      await opsPage.setViewportSize({ width: 390, height: 844 });
      await opsPage.waitForTimeout(200);
      const overflowAdmin = await opsPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowAdmin).toBe(false);
      await opsPage.screenshot({ path: `${SHOTS_DIR}/m7-06-admin-flags-390.png`, fullPage: true });

      expect(opsErrors).toEqual([]);
    } finally {
      await safeLogoutStaffInFinally(opsCtx, ADMIN_URL, {
        label: "m7-ops-cleanup",
        protectedPath: "/api/v1/staff/me",
      });
      await opsCtx.close();
    }
  });
});
