import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { safeLogoutStaffInFinally } from "./helpers/staffSession";

const WEB_URL = process.env.LINKETIC_WEB_URL ?? "http://127.0.0.1:4321";
const DASH_URL = process.env.LINKETIC_DASHBOARD_URL ?? "http://127.0.0.1:5173";
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? "http://127.0.0.1:5174";
const EDGE_URL = process.env.LINKETIC_EDGE_URL ?? "http://127.0.0.1:18081";
const OUT_DIR = path.resolve(process.cwd(), "artifacts/audit/v112-final-ux");

const CUST_EMAIL = process.env.UX_CUST_EMAIL ?? "";
const CUST_PASS = process.env.UX_CUST_PASS ?? "";
const CUST_SLUG = process.env.UX_CUST_SLUG ?? "";

test.beforeAll(() => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
});

async function fillBuiltinCaptchaIfPresent(page: Page) {
  const captchaImg = page.locator('img[src^="data:image/svg+xml;base64,"]').first();
  if (!(await captchaImg.isVisible({ timeout: 2_000 }).catch(() => false))) return;
  const src = (await captchaImg.getAttribute("src")) ?? "";
  const raw = Buffer.from(src.replace(/^data:image\/svg\+xml;base64,/, ""), "base64").toString("utf8");
  const code = [...raw.matchAll(/>([A-Z0-9])<\/text>/g)].map((m) => m[1]).join("");
  if (code) {
    const captchaInput = page
      .getByLabel(/图形验证码|验证码/i)
      .or(page.locator('input[placeholder*="验证码"]'))
      .first();
    await captchaInput.fill(code);
  }
}

async function selectCustomOption(page: Page, optionRegex: RegExp) {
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

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const res = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(res.scrollWidth, `${label} 横向溢出 (${res.scrollWidth} > ${res.innerWidth})`).toBeLessThanOrEqual(
    res.innerWidth + 1,
  );
}

test.describe("Linketic v1.1.2 全端真实浏览器 UI/UX 专项验收", () => {
  test("1. 官网全页面（桌面 1440 / 平板 768 / 移动 390 / 浅暗主题 / 键盘焦点 / 零占位符）", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在 desktop-1440 执行");
    test.setTimeout(90_000);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const failed404Urls: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("response", (r) => {
      if (r.status() >= 400 && !r.url().includes("favicon")) {
        failed404Urls.push(`${r.status()} ${r.url()}`);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    const webPaths = ["/", "/pricing", "/developers", "/docs", "/help", "/legal/terms"];
    for (const p of webPaths) {
      await page.goto(`${WEB_URL}${p}`, { waitUntil: "networkidle" });
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await assertNoHorizontalOverflow(page, `web-1440${p}`);
    }

    // 校验 /docs 包含 7 个合法作用域
    await page.goto(`${WEB_URL}/docs`, { waitUntil: "networkidle" });
    const docsText = await page.locator("main").innerText();
    for (const sc of [
      "resources.read",
      "resources.write",
      "files.read",
      "files.write",
      "domains.read",
      "analytics.read",
      "jobs.read",
    ]) {
      expect(docsText).toContain(sc);
    }

    // 校验 /legal/terms 正式静态构建无草案占位符
    await page.goto(`${WEB_URL}/legal/terms`, { waitUntil: "networkidle" });
    const legalText = await page.locator("main").innerText();
    expect(legalText).not.toContain("审阅草案");
    expect(legalText).not.toContain("{{");
    await page.screenshot({ path: path.join(OUT_DIR, "web-legal-terms-1440.png"), fullPage: true });

    // 首页桌面浅色 + 暗色 + 键盘焦点 + 平板 + 移动
    await page.goto(`${WEB_URL}/`, { waitUntil: "networkidle" });
    await page.keyboard.press("Tab");
    await page.screenshot({ path: path.join(OUT_DIR, "web-home-1440-light.png") });

    const themeBtn = page.getByRole("button", { name: /切换为暗色主题|暗色/ }).first();
    if (await themeBtn.isVisible().catch(() => false)) {
      await themeBtn.click();
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(OUT_DIR, "web-home-1440-dark.png") });
    }

    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(150);
    await assertNoHorizontalOverflow(page, "web-768/");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertNoHorizontalOverflow(page, "web-390/");
    await page.screenshot({ path: path.join(OUT_DIR, "web-home-390.png") });

    expect(pageErrors, "官网 pageerror").toEqual([]);
    // 静态 preview 模式下未签发法律接口(/api/v1/legal/public/*)或 /api/v1/seo 若返 404 允许记录，严禁其他资源 404
    const unexpectedFailures = failed404Urls.filter(
      (u) => !u.includes("/api/v1/legal/public/") && !u.includes("/api/v1/seo") && !u.includes("/api/v1/site/"),
    );
    expect(unexpectedFailures, "官网异常 4xx/5xx 请求").toEqual([]);
    await ctx.close();
  });

  test("2. 控制台全页面（登录、注册、空间全功能页、工单、安全、通知、隐私去 501 死按钮）", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在 desktop-1440 执行");
    test.skip(!CUST_EMAIL || !CUST_PASS || !CUST_SLUG, "缺少 UX_CUST_* 环境变量");
    test.setTimeout(120_000);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const failed404Urls: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("response", (r) => {
      if (r.status() >= 400 && !r.url().includes("favicon")) {
        failed404Urls.push(`${r.status()} ${r.url()}`);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    // 公开认证页
    await page.goto(`${DASH_URL}/login`, { waitUntil: "networkidle" });
    await assertNoHorizontalOverflow(page, "dash-1440/login");
    await page.keyboard.press("Tab");
    await page.screenshot({ path: path.join(OUT_DIR, "dash-login-1440.png") });

    await page.goto(`${DASH_URL}/register`, { waitUntil: "networkidle" });
    await assertNoHorizontalOverflow(page, "dash-1440/register");

    // 登录真实本地隔离账户
    await page.goto(`${DASH_URL}/login`, { waitUntil: "networkidle" });
    await page.locator('input[type="email"]').first().fill(CUST_EMAIL);
    await page.locator('input[type="password"]').first().fill(CUST_PASS);
    await fillBuiltinCaptchaIfPresent(page);
    await page.getByRole("button", { name: "登录控制台" }).click();
    await page.waitForURL(/\/w\/[^/]+/, { timeout: 15_000 });

    const dashPaths = [
      `/w/${CUST_SLUG}/resources`,
      `/w/${CUST_SLUG}/files`,
      `/w/${CUST_SLUG}/text`,
      `/w/${CUST_SLUG}/bio`,
      `/w/${CUST_SLUG}/domains`,
      `/w/${CUST_SLUG}/analytics`,
      `/w/${CUST_SLUG}/billing`,
      `/w/${CUST_SLUG}/developers`,
      "/tickets",
      "/account/security",
      "/account/notifications",
      "/account/privacy",
    ];
    for (const p of dashPaths) {
      await page.goto(`${DASH_URL}${p}`, { waitUntil: "networkidle" });
      await assertNoHorizontalOverflow(page, `dash-1440${p}`);
    }

    // 重点验证 /account/privacy 提供个人数据自助导出入口与工单中心兜底
    await page.goto(`${DASH_URL}/account/privacy`, { waitUntil: "networkidle" });
    await expect(page.getByText("导出个人数据")).toBeVisible();
    await expect(page.getByRole("link", { name: "前往工单中心申请导出" })).toBeVisible();
    await page.screenshot({ path: path.join(OUT_DIR, "dash-privacy-1440-light.png"), fullPage: true });

    // 切换暗色 + 截图
    const themeBtn = page.getByRole("button", { name: /切换为暗色主题|暗色/ }).first();
    if (await themeBtn.isVisible().catch(() => false)) {
      await themeBtn.click();
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(OUT_DIR, "dash-privacy-1440-dark.png"), fullPage: true });
    }

    // 平板 & 移动溢出检查
    await page.goto(`${DASH_URL}/w/${CUST_SLUG}/resources`, { waitUntil: "networkidle" });
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(150);
    await assertNoHorizontalOverflow(page, "dash-768/resources");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertNoHorizontalOverflow(page, "dash-390/resources");
    await page.screenshot({ path: path.join(OUT_DIR, "dash-resources-390.png") });

    expect(pageErrors, "控制台 pageerror").toEqual([]);
    const unexpectedDashFailures = failed404Urls.filter(
      (u) => !u.includes("401") && !u.includes("/api/v1/me"),
    );
    expect(unexpectedDashFailures, "控制台异常 4xx/5xx 请求").toEqual([]);
    await ctx.close();
  });

  test("3. 运营后台全页面（登录、总览、工单、设置全核心页、Stripe Webhook 防裁切、法律发布广播开关）", async ({
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440", "自带多视口切换，仅在 desktop-1440 执行");
    test.setTimeout(120_000);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
    try {
      const page = await ctx.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const failed404Urls: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      page.on("response", (r) => {
        if (r.status() >= 400 && !r.url().includes("favicon")) {
          failed404Urls.push(`${r.status()} ${r.url()}`);
        }
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
      await assertNoHorizontalOverflow(page, "admin-1440/login");
      await selectCustomOption(page, /超管|super_admin/i);
      await fillBuiltinCaptchaIfPresent(page);
      await page.getByRole("button", { name: /本地开发员工模拟登录/ }).click();
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(500);

      const adminPaths = [
        "/",
        "/tickets",
        "/settings/general",
        "/settings/mail",
        "/settings/payments",
        "/settings/legal",
        "/settings/upgrade",
      ];
      for (const p of adminPaths) {
        await page.goto(`${ADMIN_URL}${p}`, { waitUntil: "networkidle" });
        await assertNoHorizontalOverflow(page, `admin-1440${p}`);
      }

      // 重点验证 /settings/payments 的 Stripe Webhook Endpoint 在 1440px 下无裁切
      await page.goto(`${ADMIN_URL}/settings/payments`, { waitUntil: "networkidle" });
      const webhookInput = page.getByRole("textbox", { name: "Stripe Webhook Endpoint" });
      await expect(webhookInput).toBeVisible();
      const clipInfo = await webhookInput.evaluate((el) => {
        const inp = el as HTMLInputElement;
        return {
          value: inp.value,
          scrollWidth: inp.scrollWidth,
          clientWidth: inp.clientWidth,
          fontSize: window.getComputedStyle(inp).fontSize,
        };
      });
      expect(
        clipInfo.scrollWidth,
        `Stripe Webhook Endpoint 被裁切 (${clipInfo.value}: scroll=${clipInfo.scrollWidth} > client=${clipInfo.clientWidth}, font=${clipInfo.fontSize})`,
      ).toBeLessThanOrEqual(clipInfo.clientWidth + 2);
      await page.screenshot({ path: path.join(OUT_DIR, "admin-payments-1440-light.png"), fullPage: true });

      // 重点验证 /settings/legal 新文案与默认关闭的 notify_users 勾选框
      await page.goto(`${ADMIN_URL}/settings/legal`, { waitUntil: "networkidle" });
      await expect(page.getByText(/已发布的不可变快照不受影响/).first()).toBeVisible();
      await page.getByRole("button", { name: "9 份法律文档编辑" }).click();
      const notifyCheckbox = page
        .locator("label", { hasText: "发布后向活跃已验证用户发送「服务政策更新」通知邮件（默认关闭）" })
        .locator('input[type="checkbox"]');
      await expect(notifyCheckbox).toBeVisible();
      await expect(notifyCheckbox).not.toBeChecked();
      await page.screenshot({ path: path.join(OUT_DIR, "admin-legal-1440-light.png"), fullPage: true });

      // 暗色主题 + 截图
      const themeBtn = page.getByRole("button", { name: /切换为暗色主题|暗色/ }).first();
      if (await themeBtn.isVisible().catch(() => false)) {
        await themeBtn.click();
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(OUT_DIR, "admin-legal-1440-dark.png"), fullPage: true });
      }

      // 平板 & 移动溢出检查
      await page.goto(`${ADMIN_URL}/`, { waitUntil: "networkidle" });
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.waitForTimeout(150);
      await assertNoHorizontalOverflow(page, "admin-768/");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await assertNoHorizontalOverflow(page, "admin-390/");
      await page.screenshot({ path: path.join(OUT_DIR, "admin-overview-390.png") });

      expect(pageErrors, "运营后台 pageerror").toEqual([]);
      expect(
        failed404Urls.filter((u) => !u.startsWith("401 ")),
        "运营后台异常 4xx/5xx 请求",
      ).toEqual([]);
    } finally {
      await safeLogoutStaffInFinally(ctx, ADMIN_URL, {
        label: "ux-audit-admin-cleanup",
        protectedPath: "/api/v1/staff/me",
      });
      await ctx.close();
    }
  });

  test("4. 访客边缘页探针（404 中文兜底页与安全头）", async ({ request }) => {
    const resp = await request.get(`${EDGE_URL}/nonexistent-ux-audit-check`, { maxRedirects: 0 });
    expect([404, 410]).toContain(resp.status());
    const csp = resp.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("default-src 'none'");
    const body = await resp.text();
    expect(body).not.toMatch(/<script\b/i);
  });
});
