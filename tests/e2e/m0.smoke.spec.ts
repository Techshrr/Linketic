import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? 'http://127.0.0.1:5174';
const SHOT_DIR = path.resolve(__dirname, '..', '..', 'artifacts', 'e2e', 'screenshots');

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

async function assertZhCNNoSwitcher(page: import('@playwright/test').Page) {
  const htmlLang = await page.locator('html').getAttribute('lang');
  expect(htmlLang).toBe('zh-CN');

  // 不应存在语言切换器
  const switcherCount = await page
    .locator('[data-testid*="lang"], [data-testid*="locale"], select[name*="lang"], select[name*="locale"]')
    .count();
  expect(switcherCount).toBe(0);

  // URL 不应包含语言前缀
  const pathname = new URL(page.url()).pathname;
  expect(pathname).not.toMatch(/^\/(en|zh|zh-cn|zh-hans|ja|ko)(\/|$)/i);
}

test.describe('M0 烟雾与隔离验证', () => {
  test('官网首页可达、简体中文、无控制台错误', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    const resp = await page.goto(WEB_URL, { waitUntil: 'networkidle' });
    expect(resp?.status()).toBe(200);
    await assertZhCNNoSwitcher(page);
    await expect(page.getByRole('heading', { level: 1, name: /一个链接，\s*分享网址、文件、文本和主页。/ })).toBeVisible();

    await page.screenshot({
      path: path.join(SHOT_DIR, `m0-web-${testInfo.project.name}.png`),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  });

  test('用户控制台可达、简体中文、拒绝 /api/v1/staff/* 代理', async ({ page, request }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    const resp = await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle' });
    expect(resp?.status()).toBe(200);
    await page.waitForURL(/\/login/, { timeout: 10_000 });
    await assertZhCNNoSwitcher(page);

    // 验证控制台开发代理显式拦截员工路径
    const staffResp = await request.get(`${DASHBOARD_URL}/api/v1/staff/me`);
    expect([403, 404]).toContain(staffResp.status());

    await page.screenshot({
      path: path.join(SHOT_DIR, `m0-dashboard-${testInfo.project.name}.png`),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  });

  test('平台管理后台可达、简体中文、隔离标注清晰', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    const resp = await page.goto(ADMIN_URL, { waitUntil: 'networkidle' });
    expect(resp?.status()).toBe(200);
    await page.waitForURL(/\/login/, { timeout: 10_000 });
    await assertZhCNNoSwitcher(page);
    await expect(page.getByText('平台运营后台').first()).toBeVisible();

    await page.screenshot({
      path: path.join(SHOT_DIR, `m0-admin-${testInfo.project.name}.png`),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  });
});
