import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
const EDGE_URL = process.env.LINKETIC_EDGE_ROUTER_URL ?? 'http://127.0.0.1:18081';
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
        (m) =>
          m.Subject.includes('验证') &&
          (m.To ?? []).some((r) => r.Address.toLowerCase() === email.toLowerCase()),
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
  throw new Error(`等待 Mailpit 验证邮件超时: ${email}`);
}

async function edgeCheck(slug: string, host = 's.gojet.test') {
  const res = await fetch(`${EDGE_URL}/${slug}`, {
    redirect: 'manual',
    headers: { Host: host },
  });
  return { status: res.status, location: res.headers.get('location') };
}

test.describe('M1 第一条短链真实全链路 E2E', () => {
  test('官网 4321 交接 → 5173 注册 → Mailpit 防预取验证 → 自动预填 → 审核 302 → 暂停 410 → 恢复 302', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '全链路写流程仅在桌面视口执行一次');
    test.setTimeout(90_000);

    const unexpectedErrors: string[] = [];
    page.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // 忽略未登录冷启动探测 /api/v1/me 时浏览器打印的预期 401
      if (text.includes('401 (Unauthorized)')) return;
      unexpectedErrors.push(`console.error: ${text}`);
    });

    const suffix = crypto.randomBytes(4).toString('hex');
    const targetUrl = `https://example.org/e2e-m1-${suffix}`;
    const customAlias = `M1E2E-${suffix}`;
    const expectedSlug = customAlias.toLowerCase();
    const email = `e2e-${suffix}@linketic.test`;
    const password = `Linketic!E2E#2026-${suffix}`;

    // 1. 官网加载完成后再监听预览操作：确保填写目标网址与本地预览期间零 /api/v1/ 请求（排除进站只读 GET /api/v1/seo）
    await page.goto(WEB_URL, { waitUntil: 'networkidle' });
    let apiCallsDuringPreview = 0;
    const onReq = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/v1/')) apiCallsDuringPreview++;
    };
    page.on('request', onReq);
    await page.locator('input[type="url"]').first().fill(targetUrl);
    await page.getByRole('button', { name: '预览短链' }).click();
    await expect(page.getByText('本地预览 · 尚未公开')).toBeVisible();
    expect(apiCallsDuringPreview).toBe(0);
    page.off('request', onReq);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-01-web-preview.png'), fullPage: true });

    await page.getByRole('button', { name: '登录并继续' }).click();
    await page.waitForURL(/\/login\?handoff=/, { timeout: 15_000 });
    expect(page.url()).not.toContain('example.org');
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-02-dashboard-login-handoff.png'), fullPage: true });

    // 2. 前往注册页：先验证确认密码不一致阻断，再解析真实 SVG 内置图形验证码完成注册
    await page.goto(`${DASHBOARD_URL}/register`, { waitUntil: 'networkidle' });
    await page.locator('input[type="email"]').fill(email);
    const pwInputs = page.locator('input[type="password"]');
    await expect(pwInputs).toHaveCount(2);
    await pwInputs.nth(0).fill(password);
    await pwInputs.nth(1).fill(`${password}-mismatch`);
    await page.locator('input[type="checkbox"]').first().check();

    const captchaImg = page.locator('img[src^="data:image/svg+xml;base64,"]').first();
    await expect(captchaImg).toBeVisible({ timeout: 10_000 });
    const decodeSvgCode = async () => {
      const src = (await captchaImg.getAttribute('src')) ?? '';
      const raw = Buffer.from(src.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').toString('utf8');
      return [...raw.matchAll(/>([A-Z0-9])<\/text>/g)].map((m) => m[1]).join('');
    };
    const captchaInput = page.getByLabel(/图形验证码|验证码/i).or(page.locator('input[placeholder*="验证码"]')).first();
    const firstCode = await decodeSvgCode();
    expect(firstCode).toHaveLength(4);
    await captchaInput.fill(firstCode);

    // 确认密码不一致必须前端拦截提示
    await page.getByRole('button', { name: /注册|创建账号/ }).click();
    await expect(page.getByText(/两次输入的密码不一致/)).toBeVisible({ timeout: 5_000 });

    // 修正确认密码并提交真实注册
    await pwInputs.nth(1).fill(password);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-03-dashboard-register.png'), fullPage: true });
    await page.getByRole('button', { name: /注册|创建账号/ }).click();
    await expect(page.getByText(/我们已向您的邮箱发送验证邮件/)).toBeVisible({ timeout: 10_000 });

    // 3. Mailpit 实取验证令牌，GET /verify-email 不自动发起 POST 激活
    const token = await pollMailpitToken(email);
    let verifyPostFired = false;
    const onVerifyReq = (req: import('@playwright/test').Request) => {
      if (req.method() === 'POST' && req.url().includes('/api/v1/auth/email/verify')) {
        verifyPostFired = true;
      }
    };
    page.on('request', onVerifyReq);
    await page.goto(`${DASHBOARD_URL}/verify-email?token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('button', { name: '确认验证邮箱' })).toBeVisible();
    await page.waitForTimeout(400);
    expect(verifyPostFired).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-04-verify-email.png'), fullPage: true });

    await page.getByRole('button', { name: '确认验证邮箱' }).click();
    await page.waitForURL(/\/w\/.*\/resources/, { timeout: 15_000 });
    expect(verifyPostFired).toBe(true);
    page.off('request', onVerifyReq);

    // 4. 自动兑换官网交接草稿并预填新建抽屉（绝不自动发布）
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('已恢复来自官网的草稿')).toBeVisible();
    const drawerTarget = page.locator('#create-url-target-input');
    await expect(drawerTarget).toHaveValue(targetUrl);

    // 填写大写别名确认规范化预览（等待抽屉打开后 60ms 自动聚焦完成，避免聚焦竞态）
    await page.waitForTimeout(150);
    await page.locator('input[placeholder*="launch-2026"]').fill(customAlias);
    await expect(page.getByText(`/${expectedSlug}`)).toBeVisible();
    await page.getByRole('button', { name: '创建短网址' }).click();

    // 5. 等待审核通过出现公开短网址 CopyField 与测试入口
    await expect(page.getByText('审核已通过，短链已生效')).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-05-drawer-approved.png'), fullPage: true });

    // 验证 edge-router 302 跳转
    const liveEdge = await edgeCheck(expectedSlug);
    expect(liveEdge.status).toBe(302);
    expect(liveEdge.location).toBe(targetUrl);

    // 6. 进入详情页：暂停 → 410 → 恢复 → 302
    await page.getByRole('link', { name: '查看详情与控制' }).click();
    await page.waitForURL(/\/w\/.*\/resources\/.+/, { timeout: 10_000 });
    await page.getByRole('button', { name: '暂停分发' }).click();
    await page.getByRole('button', { name: '确认暂停' }).click();
    await expect(page.getByText('已暂停分发')).toBeVisible({ timeout: 10_000 });

    await expect
      .poll(async () => (await edgeCheck(expectedSlug)).status, { timeout: 5_000, intervals: [200] })
      .not.toBe(302);
    const pausedEdge = await edgeCheck(expectedSlug);
    expect(pausedEdge.location).toBeNull();
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-06-detail-paused.png'), fullPage: true });

    await page.getByRole('button', { name: '恢复分发' }).click();
    await page.getByRole('button', { name: '确认恢复' }).click();
    await expect(page.getByText('已恢复分发状态')).toBeVisible({ timeout: 10_000 });

    await expect
      .poll(async () => (await edgeCheck(expectedSlug)).status, { timeout: 5_000, intervals: [200] })
      .toBe(302);
    const resumedEdge = await edgeCheck(expectedSlug);
    expect(resumedEdge.location).toBe(targetUrl);

    // 7. 移动端 390px 检查资源库无横向溢出
    await page.goto(page.url().replace(/\/resources\/.+$/, '/resources'), { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-07-resources-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'm1-08-resources-mobile-390.png'), fullPage: true });

    expect(unexpectedErrors).toEqual([]);
  });
});
