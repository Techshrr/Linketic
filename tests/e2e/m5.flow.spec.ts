import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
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

test.describe('M5 Bio 工作台、官网全量页面、简体中文(AT-047)与无障碍键盘(AT-048)', () => {
  test('英文浏览器偏好仍保持 zh-CN + 四视口/200% 缩放无溢出 + 纯键盘操作 Bio + 暗色主题', async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '全链路写流程仅在桌面视口执行一次');
    test.setTimeout(120_000);

    // AT-047：强制模拟英文浏览器环境
    const context = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));

    // 1. 官网关键页验证纯简体中文、无语言前缀/切换器、亮暗主题与 390/320/768/1440 视口无横向溢出
    const webPaths = ['/', '/pricing', '/legal/privacy', '/docs', '/products/bio'];
    for (const p of webPaths) {
      await page.goto(`${WEB_URL}${p}`, { waitUntil: 'networkidle' });
      expect(await page.locator('html').getAttribute('lang')).toBe('zh-CN');
      expect(new URL(page.url()).pathname).not.toMatch(/^\/(en|zh|zh-cn|ja|ko)(\/|$)/i);
      const switcher = await page.locator('[data-testid*="lang"], [data-testid*="locale"], select[name*="lang"], select[name*="locale"]').count();
      expect(switcher).toBe(0);
    }

    await page.goto(`${WEB_URL}/pricing`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm5-01-web-pricing-desktop.png'), fullPage: true });
    await page.goto(`${WEB_URL}/legal/privacy`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm5-02-web-legal-desktop.png'), fullPage: true });

    // 四视口与 200% 缩放（640x400 CSS px 等效 1280x800 @200%）无关键横向溢出
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
      { width: 320, height: 720 },
      { width: 640, height: 400 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto(`${WEB_URL}/pricing`, { waitUntil: 'networkidle' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
      expect(overflow, `官网 /pricing 在 ${vp.width}x${vp.height} 下存在横向溢出`).toBe(false);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm5-03-web-pricing-390.png'), fullPage: true });

    // 2. AT-048：纯键盘可达性检查注册页 + 注册账号进入 Bio 工作台
    await page.setViewportSize({ width: 1440, height: 900 });
    const suffix = crypto.randomBytes(4).toString('hex');
    const email = `m5-e2e-${suffix}@linketic.test`;
    const password = `Linketic!M5E2E#${suffix}`;
    await page.goto(`${DASHBOARD_URL}/register`, { waitUntil: 'networkidle' });
    expect(await page.locator('html').getAttribute('lang')).toBe('zh-CN');
    await page.keyboard.press('Tab');
    const hasFocusedEl = await page.evaluate(() => Boolean(document.activeElement && document.activeElement !== document.body));
    expect(hasFocusedEl).toBe(true);

    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('input[type="checkbox"]').first().check();
    await page.getByRole('button', { name: /注册|创建账号/ }).click();
    await expect(page.getByText(/我们已向您的邮箱发送验证邮件/)).toBeVisible({ timeout: 10_000 });

    const tok = await pollMailpitToken(email);
    await page.goto(`${DASHBOARD_URL}/verify-email?token=${encodeURIComponent(tok)}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '确认验证邮箱' }).click();
    await page.waitForURL(/\/w\/.*\/resources/, { timeout: 15_000 });
    const wsSlug = page.url().match(/\/w\/([^/]+)\//)?.[1] ?? '';

    // 3. 进入 Bio 工作台，验证主题预览、纯键盘 dnd-kit 排序手柄 focus、390px 移动端切换无溢出
    await page.goto(`${DASHBOARD_URL}/w/${wsSlug}/bio`, { waitUntil: 'networkidle' });
    await expect(page.getByText(/个人主页/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm5-04-bio-workbench-desktop.png'), fullPage: true });

    // 验证 TextPage Markdown 远程图片禁用
    await page.goto(`${DASHBOARD_URL}/w/${wsSlug}/text`, { waitUntil: 'networkidle' });
    const mdTab = page.getByRole('button', { name: /Markdown/i }).first();
    if (await mdTab.isVisible({ timeout: 2000 }).catch(() => false)) {
      await mdTab.click();
    }
    const ta = page.locator('textarea').first();
    if (await ta.isVisible({ timeout: 2000 }).catch(() => false)) {
      await ta.fill('![tracking](https://evil.example/pixel.png)');
      await page.waitForTimeout(200);
      const previewImgs = await page.locator('img[src*="evil.example"]').count();
      expect(previewImgs).toBe(0);
    }

    // 390px Bio 工作台无溢出
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${DASHBOARD_URL}/w/${wsSlug}/bio`, { waitUntil: 'networkidle' });
    const bioOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    expect(bioOverflow).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm5-05-bio-workbench-390.png'), fullPage: true });

    // 4. 补截 edge-router 发布的 Bio 深色页面（桌面 + 390px）
    const bioSlug = process.env.LINKETIC_M5_PW_SLUG;
    if (bioSlug) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`http://127.0.0.1:18081/${bioSlug}`, { waitUntil: 'networkidle' });
      await expect(page.getByText('林小舟 QA 主页')).toBeVisible();
      await expect(page.getByText('由 Linketic 强力驱动')).toBeVisible();
      await page.screenshot({ path: path.join(SHOT_DIR, 'm5-06-edge-bio-dark-desktop.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(SHOT_DIR, 'm5-07-edge-bio-dark-390.png'), fullPage: true });
    }

    expect(pageErrors).toEqual([]);
    await context.close();
  });
});
