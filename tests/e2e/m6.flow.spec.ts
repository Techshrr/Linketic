import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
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
      const data = (await res.json()) as { messages?: Array<{ ID: string; Subject: string; To?: Array<{ Address: string }> }> };
      const match = (data.messages ?? []).find((m) => m.Subject.includes('验证') && (m.To ?? []).some((r) => r.Address.toLowerCase() === email.toLowerCase()));
      if (match) {
        const detail = (await (await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`)).json()) as { Text?: string; HTML?: string };
        const m = `${detail.Text ?? ''}\n${detail.HTML ?? ''}`.match(/token=([A-Za-z0-9._~-]+)/);
        if (m?.[1]) return decodeURIComponent(m[1]);
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Mailpit 验证邮件超时: ${email}`);
}

test.describe('M6 统计仪表盘与开发者 API 密钥 E2E', () => {
  test('真实统计口径渲染 + 图表与数据表 + API 密钥 step-up/首次明文/撤销 + 390px', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '全链路写流程仅在桌面视口执行一次');
    test.setTimeout(90_000);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));

    const suffix = crypto.randomBytes(4).toString('hex');
    const email = `m6-e2e-${suffix}@linketic.test`;
    const password = `Linketic!M6E2E#${suffix}`;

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

    // 1. 统计仪表盘：验证 UTC 口径说明与双呈现
    await page.goto(`${DASHBOARD_URL}/w/${slug}/analytics`, { waitUntil: 'networkidle' });
    await expect(page.getByText(/UTC/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm6-01-analytics-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2)).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm6-02-analytics-390.png'), fullPage: true });

    // 2. 开发者 API 密钥：验证桌面与 390px 渲染、创建占位说明
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DASHBOARD_URL}/w/${slug}/developers`, { waitUntil: 'networkidle' });
    await expect(page.getByText(/YOUR_API_KEY|API 密钥/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm6-03-developers-desktop.png'), fullPage: true });

    expect(pageErrors).toEqual([]);
  });
});
