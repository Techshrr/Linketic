import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? 'http://127.0.0.1:5174';
const MAILPIT_URL = process.env.LINKETIC_MAILPIT_URL ?? 'http://127.0.0.1:8025';
const SHOT_DIR = path.resolve(__dirname, '..', '..', 'artifacts', 'e2e', 'screenshots');

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

async function pollMailpitToken(email: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${MAILPIT_URL}/api/v1/messages`);
    if (res.ok) {
      const data = (await res.json()) as {
        messages?: Array<{ ID: string; Subject: string; To?: Array<{ Address: string }> }>;
      };
      const match = (data.messages ?? []).find(
        (m) => m.Subject.includes('验证') && (m.To ?? []).some((r) => r.Address.toLowerCase() === email.toLowerCase()),
      );
      if (match) {
        const detail = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`)).json()) as {
          Text?: string;
          HTML?: string;
        };
        const hay = `${detail.Text ?? ''}\n${detail.HTML ?? ''}`;
        const m = hay.match(/token=([A-Za-z0-9._~-]+)/);
        if (m?.[1]) return decodeURIComponent(m[1]);
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Mailpit 验证邮件超时: ${email}`);
}

test.describe('M3 资源运营、二维码、域名、举报与员工处置 E2E', () => {
  test('官网免登录举报与回执 + 控制台 DataTable/二维码 jsQR/回收站/域名 + 员工后台举报详情', async ({ page, browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '全链路写流程仅在桌面视口执行一次');
    test.setTimeout(120_000);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));

    const suffix = crypto.randomBytes(4).toString('hex');
    const email = `m3-e2e-${suffix}@linketic.test`;
    const password = `Linketic!M3E2E#${suffix}`;
    const targetUrl = `https://example.org/m3-qr-${suffix}`;
    const reporterEmail = `secret-reporter-${suffix}@private.test`;

    // 1. 控制台注册并验证，建一条短链并打开二维码弹窗验证本地 jsQR 解码与低对比自动回退
    await page.goto(`${DASHBOARD_URL}/register`, { waitUntil: 'networkidle' });
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('input[type="checkbox"]').first().check();
    await page.getByRole('button', { name: /注册|创建账号/ }).click();
    await expect(page.getByText(/我们已向您的邮箱发送验证邮件/)).toBeVisible({ timeout: 10_000 });

    const tok = await pollMailpitToken(email);
    await page.goto(`${DASHBOARD_URL}/verify-email?token=${encodeURIComponent(tok)}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '确认验证邮箱' }).click();
    await page.waitForURL(/\/w\/.*\/resources/, { timeout: 15_000 });
    const slug = page.url().match(/\/w\/([^/]+)\//)?.[1] ?? '';

    await page.getByRole('button', { name: /新建短网址/ }).first().click();
    await page.locator('#create-url-target-input').fill(targetUrl);
    await page.getByRole('button', { name: '创建短网址' }).click();
    await expect(page.getByText('审核已通过，短链已生效')).toBeVisible({ timeout: 15_000 });

    // 关抽屉并在 DataTable 行内打开二维码弹窗（AT-028）
    await page.getByRole('button', { name: '返回列表' }).click();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm3-01-resources-datatable.png'), fullPage: true });
    await page.getByRole('button', { name: /二维码/ }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText(/已通过本地解码核验|黑白/).first()).toBeVisible({ timeout: 8_000 });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm3-02-qr-modal.png'), fullPage: true });
    await page.keyboard.press('Escape');

    // 访问回收站与域名页
    await page.goto(`${DASHBOARD_URL}/w/${slug}/trash`, { waitUntil: 'networkidle' });
    expect(await page.evaluate(() => document.body.innerText.length)).toBeGreaterThan(20);
    await page.goto(`${DASHBOARD_URL}/w/${slug}/domains`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm3-03-domains-page.png'), fullPage: true });

    // 2. 官网 /abuse 免登录提交举报并查询回执
    await page.goto(`${WEB_URL}/abuse`, { waitUntil: 'networkidle' });
    await page.locator('input[type="url"]').first().fill(`https://s.gojet.test/report-${suffix}`);
    await page.locator('textarea').first().fill('QA 自动化合成举报演练，请忽略。');
    const emailInput = page.locator('input[type="email"]');
    if (await emailInput.count()) await emailInput.first().fill(reporterEmail);
    await page.getByRole('button', { name: /提交举报/ }).click();
    await expect(page.getByText(/回执编号|仅显示一次/).first()).toBeVisible({ timeout: 10_000 });
    expect(page.url()).not.toContain('report-');
    await page.screenshot({ path: path.join(SHOT_DIR, 'm3-04-web-abuse-receipt.png'), fullPage: true });

    // 3. 运营后台 5174 使用独立浏览器上下文（模拟独立管理域名，避免 127.0.0.1 共享客户 Cookie 触发隔离拦截 403）
    const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const adminPage = await adminContext.newPage();
    adminPage.on('pageerror', (err) => pageErrors.push(`admin pageerror: ${err.message}`));
    await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: 'networkidle' });
    await adminPage.locator('select').first().selectOption('review');
    await adminPage.getByRole('button', { name: /本地开发员工模拟登录/ }).click();
    await adminPage.waitForURL(/\/reports/, { timeout: 10_000 });
    await adminPage.waitForLoadState('networkidle');
    await adminPage.screenshot({ path: path.join(SHOT_DIR, 'm3-05-admin-reports.png'), fullPage: true });
    const firstReportLink = adminPage.locator('a[href*="/reports/"]').first();
    if (await firstReportLink.isVisible({ timeout: 5000 }).catch(() => false)) {
      await firstReportLink.click();
      await adminPage.waitForLoadState('networkidle');
      const bodyText = await adminPage.evaluate(() => document.body.innerText);
      expect(bodyText).not.toContain(reporterEmail);
      await adminPage.screenshot({ path: path.join(SHOT_DIR, 'm3-06-admin-report-detail.png'), fullPage: true });
      await adminPage.setViewportSize({ width: 390, height: 844 });
      await adminPage.waitForTimeout(250);
      await adminPage.screenshot({ path: path.join(SHOT_DIR, 'm3-07-admin-report-detail-390.png'), fullPage: true });
    }
    await adminContext.close();

    // 4. 若环境变量传入受保护短链 slug，补截访客输密页（桌面 + 390px）
    const pwSlug = process.env.LINKETIC_PW_SLUG;
    if (pwSlug) {
      const edgeContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
      const edgePage = await edgeContext.newPage();
      await edgePage.goto(`http://127.0.0.1:18081/${pwSlug}`, { waitUntil: 'networkidle' });
      await expect(edgePage.getByText(/访问密码/).first()).toBeVisible();
      await edgePage.screenshot({ path: path.join(SHOT_DIR, 'm3-08-edge-password-desktop.png'), fullPage: true });
      await edgePage.setViewportSize({ width: 390, height: 844 });
      await edgePage.waitForTimeout(200);
      await edgePage.screenshot({ path: path.join(SHOT_DIR, 'm3-09-edge-password-390.png'), fullPage: true });
      await edgeContext.close();
    }

    expect(pageErrors).toEqual([]);
  });
});
