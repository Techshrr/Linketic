import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
const SHOT_DIR = path.resolve(__dirname, '..', '..', 'artifacts', 'e2e', 'screenshots');

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

test.describe('M2 身份、安全、社交登录与团队协作 E2E', () => {
  test('帮助中心合规 + 找回中性反馈 + Google local_fixture consent 建号 + 安全/个人/团队页可达 + 退出不回弹 + 390px', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '全链路写流程仅在桌面视口执行一次');
    test.setTimeout(90_000);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));

    const suffix = crypto.randomBytes(4).toString('hex');
    const gEmail = `m2-e2e-${suffix}@linketic.test`;
    const gCred = `fixture-google:ge2e-${suffix}:${gEmail}`;

    // 1. 官网帮助页纯简体中文、无语言切换
    await page.goto(`${WEB_URL}/help`, { waitUntil: 'networkidle' });
    expect(await page.locator('html').getAttribute('lang')).toBe('zh-CN');
    await expect(page.getByText(/帮助/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm2-01-web-help.png'), fullPage: true });

    // 2. 找回密码：未知邮箱返回中性提示
    await page.goto(`${DASHBOARD_URL}/forgot-password`, { waitUntil: 'networkidle' });
    await page.locator('input[type="email"]').fill(`unknown-${suffix}@linketic.test`);
    await page.getByRole('button', { name: /发送|找回|提交/ }).click();
    await expect(page.getByText(/如果该邮箱可用于找回账号/)).toBeVisible({ timeout: 10_000 });

    // 3. /login 社交入口与明确标注「本地测试身份适配器」
    await page.goto(`${DASHBOARD_URL}/login`, { waitUntil: 'networkidle' });
    await expect(page.getByText(/本地测试身份适配器/)).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm2-02-login-social.png'), fullPage: true });

    // 点击 Google 本地测试按钮并完成 consent 条款确认
    await page.getByRole('button', { name: 'Google 登录' }).click();
    const credInput = page.getByLabel('测试凭据标识');
    await expect(credInput).toBeVisible({ timeout: 5_000 });
    await credInput.fill(gCred);
    await page.getByRole('button', { name: '提交本地测试凭据' }).click();
    await expect(page.getByText('确认服务条款')).toBeVisible({ timeout: 10_000 });
    const consentCheck = page.locator('input[type="checkbox"]').first();
    await consentCheck.check();
    await page.getByRole('button', { name: '创建账号并继续' }).click();
    await page.waitForURL(/\/w\/.*\/resources/, { timeout: 15_000 });
    const wsMatch = page.url().match(/\/w\/([^/]+)\//);
    const slug = wsMatch?.[1] ?? '';
    expect(slug.length).toBeGreaterThan(0);

    // 4. 遍历个人中心、通知/申诉、团队治理页面（确保无运行时报错、无空白页）
    await page.goto(`${DASHBOARD_URL}/account/security`, { waitUntil: 'networkidle' });
    await expect(page.getByText(/google/i).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm2-03-security-desktop.png'), fullPage: true });

    // 390px 移动视口检查无横向溢出
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const overflowSec = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflowSec).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm2-04-security-mobile-390.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });

    const routes = [
      '/account/profile',
      '/account/notifications',
      '/account/privacy',
      '/inbox',
      '/appeals',
      `/w/${slug}/members`,
      `/w/${slug}/audit`,
      `/w/${slug}/settings`,
    ];
    for (const r of routes) {
      await page.goto(`${DASHBOARD_URL}${r}`, { waitUntil: 'networkidle' });
      const textLen = await page.evaluate(() => document.body.innerText.trim().length);
      expect(textLen).toBeGreaterThan(20);
      if (r.endsWith('/members')) {
        await page.screenshot({ path: path.join(SHOT_DIR, 'm2-05-members-desktop.png'), fullPage: true });
      }
      if (r.endsWith('/settings')) {
        await page.screenshot({ path: path.join(SHOT_DIR, 'm2-06-settings-desktop.png'), fullPage: true });
      }
    }

    // 5. AT-018：主动退出后回首页/登录页不自动重新登录
    const logoutBtn = page.getByRole('button', { name: '退出' }).first();
    await logoutBtn.click();
    await page.waitForURL(/\/login/, { timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(page.url()).toContain('/login');

    expect(pageErrors).toEqual([]);
  });
});
