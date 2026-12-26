import { expect, test } from "@playwright/test";
import { safeLogoutStaffInFinally } from "./helpers/staffSession";

const WEB_URL = "http://127.0.0.1:4321";
const DASHBOARD_URL = "http://127.0.0.1:5173";
const ADMIN_URL = "http://127.0.0.1:5174";
const SHOTS_DIR = "artifacts/e2e/screenshots";

async function fillBuiltinCaptchaIfPresent(page: import("@playwright/test").Page) {
  const captchaImg = page.locator('img[src^="data:image/svg+xml;base64,"]').first();
  if (!(await captchaImg.isVisible({ timeout: 3_000 }).catch(() => false))) return;
  const src = (await captchaImg.getAttribute("src")) ?? "";
  const raw = Buffer.from(src.replace(/^data:image\/svg\+xml;base64,/, ""), "base64").toString("utf8");
  const code = [...raw.matchAll(/>([A-Z0-9])<\/text>/g)].map((m) => m[1]).join("");
  if (code) {
    const captchaInput = page.getByLabel(/图形验证码|验证码/i).or(page.locator('input[placeholder*="验证码"]')).first();
    await captchaInput.fill(code);
  }
}

async function selectCustomOption(page: import("@playwright/test").Page, optionRegex: RegExp) {
  const nativeSelect = page.locator("select").first();
  if ((await nativeSelect.count()) > 0 && (await nativeSelect.isVisible().catch(() => false))) {
    const val = await nativeSelect.evaluate((el, reStr) => {
      const re = new RegExp(reStr, "i");
      const opts = Array.from((el as HTMLSelectElement).options);
      return opts.find((o) => re.test(o.value) || re.test(o.text))?.value ?? "";
    }, optionRegex.source);
    if (val) {
      await nativeSelect.selectOption(val);
      return;
    }
  }
  const trigger = page.locator('button[role="combobox"], button[aria-haspopup="listbox"]').first();
  await trigger.click();
  await page.locator('[role="option"]').filter({ hasText: optionRegex }).first().click();
}

async function loginCustomer(page: import("@playwright/test").Page, email: string, password: string) {
  await page.goto(`${DASHBOARD_URL}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(password);
  await fillBuiltinCaptchaIfPresent(page);
  await page.getByRole("button", { name: "登录控制台" }).click();
  await page.waitForURL(/\/w\/[^/]+/, { timeout: 15_000 });
}

test.describe("M8 最终全端收口验收 E2E", () => {
  test("官网/控制台/运营后台全端简体中文、修复项复检与 390px 响应式", async ({ browser }, testInfo) => {
    const email = process.env.M8_E2E_EMAIL ?? "";
    const password = process.env.M8_E2E_PASSWORD ?? "";
    const slug = process.env.M8_E2E_WS_SLUG ?? "";
    test.skip(!email || !password || !slug, "缺少 M8_E2E 环境变量（由 verify_m8_live.mjs 注入）");
    test.skip(testInfo.project.name !== "desktop-1440", "M8 综合验收自带 390px 切换，仅在桌面项目执行一次");
    test.setTimeout(90_000);

    // 1. 官网：/pricing（窄卡年付换行）、/changelog（M0-M8）、/legal/terms（草案警示与 noindex）
    const webCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    const webPage = await webCtx.newPage();
    const webErrs: string[] = [];
    webPage.on("pageerror", (e) => webErrs.push(String(e)));

    await webPage.goto(`${WEB_URL}/pricing`, { waitUntil: "networkidle" });
    await expect(webPage.locator("html")).toHaveAttribute("lang", "zh-CN");
    // 切换至年付核验无末尾「年」换行
    const yearBtn = webPage.getByRole("button", { name: /年付/ }).first();
    if (await yearBtn.isVisible().catch(() => false)) await yearBtn.click();
    await webPage.waitForTimeout(200);
    await webPage.screenshot({ path: `${SHOTS_DIR}/m8-01-web-pricing-desktop.png`, fullPage: true });
    await expect(webPage.getByText(/年付总额：.*\/年/).first()).toBeVisible();

    await webPage.goto(`${WEB_URL}/changelog`, { waitUntil: "networkidle" });
    await expect(webPage.getByText(/M8/).first()).toBeVisible();
    await webPage.screenshot({ path: `${SHOTS_DIR}/m8-02-web-changelog-desktop.png`, fullPage: true });

    await webPage.goto(`${WEB_URL}/legal/terms`, { waitUntil: "networkidle" });
    await expect(webPage.getByText(/审阅草案/).first()).toBeVisible();
    const robots = await webPage.locator('meta[name="robots"]').getAttribute("content");
    expect(robots ?? "").toContain("noindex");
    expect(webErrs).toEqual([]);
    await webCtx.close();

    // 2. 控制台 /billing（修复项：自定义域名=未开放、简体中文订阅/发票状态、暗色模式、390px）
    const dashCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const dashPage = await dashCtx.newPage();
    const dashErrs: string[] = [];
    dashPage.on("pageerror", (e) => dashErrs.push(String(e)));

    await loginCustomer(dashPage, email, password);
    await dashPage.goto(`${DASHBOARD_URL}/w/${slug}/billing`, { waitUntil: "networkidle" });
    await expect(dashPage.getByText("自定义域名")).toBeVisible();
    await expect(dashPage.getByText("当前套餐未开放").first()).toBeVisible();
    await expect(dashPage.getByText("免费版").first()).toBeVisible();
    // 确认已付/部分退款/已退款枚举不再裸露英文
    const billingText = await dashPage.locator("main").innerText();
    expect(billingText).not.toMatch(/\bpartially_refunded\b|\brefunded\b|\bcancelling\b/);
    await dashPage.screenshot({ path: `${SHOTS_DIR}/m8-03-billing-light.png`, fullPage: true });

    // 切换暗色主题截图
    const themeBtn = dashPage.getByRole("button", { name: /切换为暗色主题|暗色/ }).first();
    if (await themeBtn.isVisible().catch(() => false)) {
      await themeBtn.click();
      await dashPage.waitForTimeout(200);
      await dashPage.screenshot({ path: `${SHOTS_DIR}/m8-04-billing-dark.png`, fullPage: true });
    }

    // 390px 无横向溢出
    await dashPage.setViewportSize({ width: 390, height: 844 });
    await dashPage.waitForTimeout(200);
    const dashOverflow = await dashPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(dashOverflow).toBe(false);
    await dashPage.screenshot({ path: `${SHOTS_DIR}/m8-05-billing-390.png`, fullPage: true });
    expect(dashErrs).toEqual([]);
    await dashCtx.close();

    // 3. 运营后台 /audit（状态与更新时间列完整显示）与 /flags（空态文案修复）
    const secCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      const secPage = await secCtx.newPage();
      const secErrs: string[] = [];
      secPage.on("pageerror", (e) => secErrs.push(String(e)));

      await secPage.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
      await selectCustomOption(secPage, /安全|security/i);
      await fillBuiltinCaptchaIfPresent(secPage);
      await secPage.getByRole("button", { name: /本地开发员工模拟登录/ }).click();
      await secPage.waitForLoadState("networkidle");
      await secPage.waitForTimeout(400);
      await secPage.goto(`${ADMIN_URL}/audit`, { waitUntil: "networkidle" });
      await expect(secPage.getByRole("heading", { name: "安全审计" })).toBeVisible();
      const auditBody = await secPage.locator("table tbody").innerText();
      expect(auditBody).not.toContain("—\n—");
      expect(auditBody).toMatch(/202\d/);
      await secPage.screenshot({ path: `${SHOTS_DIR}/m8-06-admin-audit-fixed.png`, fullPage: true });
      expect(secErrs).toEqual([]);
    } finally {
      await safeLogoutStaffInFinally(secCtx, ADMIN_URL, {
        label: "m8-security-cleanup",
        protectedPath: "/api/v1/staff/me",
      });
      await secCtx.close();
    }

    const opsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      const opsPage = await opsCtx.newPage();
      const opsErrs: string[] = [];
      opsPage.on("pageerror", (e) => opsErrs.push(String(e)));

      await opsPage.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
      await selectCustomOption(opsPage, /运维|ops/i);
      await fillBuiltinCaptchaIfPresent(opsPage);
      await opsPage.getByRole("button", { name: /本地开发员工模拟登录/ }).click();
      await opsPage.waitForLoadState("networkidle");
      await opsPage.waitForTimeout(400);
      await opsPage.goto(`${ADMIN_URL}/flags`, { waitUntil: "networkidle" });
      const flagsText = await opsPage.locator("main").innerText();
      expect(flagsText).not.toContain("点击下方按钮创建第一条记录");
      await opsPage.screenshot({ path: `${SHOTS_DIR}/m8-07-admin-flags-fixed.png`, fullPage: true });
      expect(opsErrs).toEqual([]);
    } finally {
      await safeLogoutStaffInFinally(opsCtx, ADMIN_URL, {
        label: "m8-ops-cleanup",
        protectedPath: "/api/v1/staff/me",
      });
      await opsCtx.close();
    }
  });
});
