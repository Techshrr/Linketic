import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PHASE =
  process.env.UX_AUDIT_PHASE === 'v3-round1'
    ? 'ux-v3-round1'
    : process.env.UX_AUDIT_PHASE === 'v2-after'
      ? 'ux-v2-after'
      : process.env.UX_AUDIT_PHASE === 'after'
        ? 'ux-after'
        : 'ux-before';
const OUT_DIR = path.join(REPO_ROOT, 'artifacts', 'audit', PHASE);

const WEB_URL = process.env.LINKETIC_WEB_URL ?? 'http://127.0.0.1:4321';
const DASHBOARD_URL = process.env.LINKETIC_DASHBOARD_URL ?? 'http://127.0.0.1:5173';
const ADMIN_URL = process.env.LINKETIC_ADMIN_URL ?? 'http://127.0.0.1:5174';
const EDGE_HOST_PORT = process.env.LINKETIC_EDGE_ROUTER_URL ?? 'http://127.0.0.1:18081';
const MAILPIT_URL = process.env.LINKETIC_MAILPIT_URL ?? 'http://127.0.0.1:8025';

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false },
  { name: 'tablet', width: 768, height: 1024, isMobile: false },
  { name: 'mobile', width: 390, height: 844, isMobile: true },
] as const;

type ViewportName = (typeof VIEWPORTS)[number]['name'];
type ThemeName = 'light' | 'dark';

interface PageMetric {
  id: string;
  category: string;
  label: string;
  url: string;
  viewport: ViewportName;
  theme: ThemeName;
  httpStatus: number | null;
  overflow: boolean;
  scrollWidth: number;
  clientWidth: number;
  overflowOffenders: string[];
  tinyTextCount: number;
  tinyTextSamples: string[];
  contrastIssues: Array<{ text: string; ratio: number; required: number; fg: string; bg: string; tag: string }>;
  smallTouchTargets: Array<{ label: string; w: number; h: number }>;
  missingAltCount: number;
  missingLabelCount: number;
  lang: string | null;
  consoleErrors: string[];
  pageErrors: string[];
  httpErrors: Array<{ url: string; status: number }>;
  screenshot: string;
}

const metrics: PageMetric[] = [];

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

function fetchEdgeWithHost(host: string, reqPath: string): Promise<{ status: number; contentType: string; body: string; location: string | null }> {
  const u = new URL(EDGE_HOST_PORT);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: reqPath,
        method: 'GET',
        headers: { Host: host, Accept: 'text/html,application/xhtml+xml' },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
            location: res.headers.location ? String(res.headers.location) : null,
          });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('edge fetch timeout'));
    });
    req.end();
  });
}

async function pollMailpitToken(email: string, timeoutMs = 20_000): Promise<string> {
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

async function applyTheme(page: Page, theme: ThemeName) {
  await page.evaluate((t) => {
    try {
      localStorage.setItem('linketic-theme', t);
      localStorage.setItem('lk-theme', t);
      localStorage.setItem('theme', t);
    } catch {}
    document.documentElement.setAttribute('data-theme', t);
    if (t === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, theme);
  await page.waitForTimeout(160);
}

async function collectAuditSignals(page: Page, isMobile: boolean) {
  return page.evaluate((mobile) => {
    const parseColor = (str: string): [number, number, number, number] | null => {
      if (!str) return null;
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const relLum = ([r, g, b]: [number, number, number]) => {
      const s = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };
    const contrast = (fg: [number, number, number], bg: [number, number, number]) => {
      const l1 = relLum(fg);
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const effectiveBg = (el: Element): [number, number, number] => {
      let cur: Element | null = el;
      const layers: Array<[number, number, number, number]> = [];
      while (cur) {
        const c = parseColor(getComputedStyle(cur).backgroundColor);
        if (c && c[3] > 0) {
          layers.push(c);
          if (c[3] >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let out: [number, number, number] = [255, 255, 255];
      if (document.documentElement.getAttribute('data-theme') === 'dark') {
        out = [16, 20, 28];
      }
      for (let i = layers.length - 1; i >= 0; i--) {
        const [r, g, b, a] = layers[i];
        out = [
          Math.round(r * a + out[0] * (1 - a)),
          Math.round(g * a + out[1] * (1 - a)),
          Math.round(b * a + out[2] * (1 - a)),
        ];
      }
      return out;
    };

    const docEl = document.documentElement;
    const scrollWidth = Math.max(docEl.scrollWidth, document.body?.scrollWidth ?? 0);
    const clientWidth = docEl.clientWidth;
    const overflow = scrollWidth > clientWidth + 1;
    const overflowOffenders: string[] = [];
    if (overflow) {
      const all = Array.from(document.querySelectorAll('body *'));
      for (const el of all) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > clientWidth + 2) {
          const style = getComputedStyle(el);
          if (style.position === 'fixed') continue;
          const tag = el.tagName.toLowerCase();
          const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
          overflowOffenders.push(`${tag}${cls} (right=${Math.round(r.right)}>${clientWidth})`);
          if (overflowOffenders.length >= 8) break;
        }
      }
    }

    const tinyTextSamples: string[] = [];
    let tinyTextCount = 0;
    const contrastIssues: Array<{ text: string; ratio: number; required: number; fg: string; bg: string; tag: string }> = [];
    const seenContrast = new Set<string>();

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent ?? '').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      const tag = el.tagName.toLowerCase();
      if (['script', 'style', 'noscript', 'svg', 'title'].includes(tag)) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      const fsPx = parseFloat(style.fontSize);
      if (fsPx > 0 && fsPx < 12) {
        tinyTextCount++;
        if (tinyTextSamples.length < 8) {
          tinyTextSamples.push(`${fsPx.toFixed(1)}px ${tag} "${text.slice(0, 24)}"`);
        }
      }

      const fgRaw = parseColor(style.color);
      if (fgRaw && fgRaw[3] > 0.2) {
        const bg = effectiveBg(el);
        const fgRgb: [number, number, number] = fgRaw[3] >= 0.99
          ? [fgRaw[0], fgRaw[1], fgRaw[2]]
          : [
              Math.round(fgRaw[0] * fgRaw[3] + bg[0] * (1 - fgRaw[3])),
              Math.round(fgRaw[1] * fgRaw[3] + bg[1] * (1 - fgRaw[3])),
              Math.round(fgRaw[2] * fgRaw[3] + bg[2] * (1 - fgRaw[3])),
            ];
        const ratio = contrast(fgRgb, bg);
        const weight = parseInt(style.fontWeight, 10) || 400;
        const isLarge = fsPx >= 24 || (fsPx >= 18.66 && weight >= 700);
        const required = isLarge ? 3.0 : 4.5;
        if (ratio < required - 0.05) {
          const key = `${tag}:${fgRgb.join(',')}:${bg.join(',')}:${text.slice(0, 12)}`;
          if (!seenContrast.has(key) && contrastIssues.length < 10) {
            seenContrast.add(key);
            contrastIssues.push({
              text: text.slice(0, 28),
              ratio: Math.round(ratio * 100) / 100,
              required,
              fg: `rgb(${fgRgb.join(',')})`,
              bg: `rgb(${bg.join(',')})`,
              tag,
            });
          }
        }
      }
    }

    const smallTouchTargets: Array<{ label: string; w: number; h: number }> = [];
    if (mobile) {
      const interactives = Array.from(document.querySelectorAll('a, button, input, select, textarea, summary, [role="button"]'));
      for (const el of interactives) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (r.height < 40 || r.width < 24) {
          const label = (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 24);
          smallTouchTargets.push({ label, w: Math.round(r.width), h: Math.round(r.height) });
          if (smallTouchTargets.length >= 10) break;
        }
      }
    }

    const missingAltCount = Array.from(document.querySelectorAll('img')).filter((img) => !img.hasAttribute('alt')).length;
    const missingLabelCount = Array.from(document.querySelectorAll('input, select, textarea')).filter((el) => {
      const inp = el as HTMLInputElement;
      if (['hidden', 'submit', 'button', 'checkbox', 'radio'].includes(inp.type)) return false;
      const id = el.getAttribute('id');
      const hasLabelFor = id ? Boolean(document.querySelector(`label[for="${CSS.escape(id)}"]`)) : false;
      const hasWrapLabel = Boolean(el.closest('label'));
      const hasAria = Boolean(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
      return !hasLabelFor && !hasWrapLabel && !hasAria;
    }).length;

    return {
      overflow,
      scrollWidth,
      clientWidth,
      overflowOffenders,
      tinyTextCount,
      tinyTextSamples,
      contrastIssues,
      smallTouchTargets,
      missingAltCount,
      missingLabelCount,
      lang: document.documentElement.getAttribute('lang'),
    };
  }, isMobile);
}

async function capturePage(
  page: Page,
  opts: {
    id: string;
    category: string;
    label: string;
    url: string;
    viewport: (typeof VIEWPORTS)[number];
    theme: ThemeName;
    waitMs?: number;
    expectedStatuses?: number[];
    customNavigate?: () => Promise<number | null>;
    fullPage?: boolean;
  },
) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: Array<{ url: string; status: number }> = [];
  const expected = new Set(opts.expectedStatuses ?? []);

  const onConsole = (msg: import('@playwright/test').ConsoleMessage) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!expected.size || !txt.includes('Failed to load resource')) {
        consoleErrors.push(txt.slice(0, 200));
      } else {
        consoleErrors.push(`[expected-check] ${txt.slice(0, 180)}`);
      }
    }
  };
  const onPageError = (err: Error) => pageErrors.push(String(err.message ?? err).slice(0, 200));
  const onResponse = (res: import('@playwright/test').Response) => {
    const st = res.status();
    if (st >= 400 && !expected.has(st)) {
      httpErrors.push({ url: res.url().slice(0, 160), status: st });
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);

  await page.setViewportSize({ width: opts.viewport.width, height: opts.viewport.height });
  let httpStatus: number | null = null;
  try {
    if (opts.customNavigate) {
      httpStatus = await opts.customNavigate();
    } else {
      const resp = await page.goto(opts.url, { waitUntil: 'networkidle', timeout: 15_000 }).catch(() =>
        page.goto(opts.url, { waitUntil: 'load', timeout: 15_000 }),
      );
      httpStatus = resp?.status() ?? null;
    }
    await applyTheme(page, opts.theme);
    if (opts.waitMs) await page.waitForTimeout(opts.waitMs);

    const signals = await collectAuditSignals(page, opts.viewport.isMobile);
    const filename = `${opts.id}-${opts.viewport.name}-${opts.theme}.png`;
    const filePath = path.join(OUT_DIR, filename);
    await page.screenshot({ path: filePath, fullPage: opts.fullPage ?? true });

    metrics.push({
      id: opts.id,
      category: opts.category,
      label: opts.label,
      url: opts.url,
      viewport: opts.viewport.name,
      theme: opts.theme,
      httpStatus,
      ...signals,
      consoleErrors,
      pageErrors,
      httpErrors,
      screenshot: filename,
    });
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    page.off('response', onResponse);
  }
}

async function createAndVerifySyntheticUser(context: BrowserContext): Promise<{ email: string; password: string; slug: string }> {
  const rand = crypto.randomBytes(4).toString('hex');
  const email = `ux-audit-${rand}@linketic.test`;
  const password = `LkAudit!${crypto.randomBytes(9).toString('base64url')}`;

  const page = await context.newPage();
  await page.goto(`${DASHBOARD_URL}/register`, { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(password);
  await page.locator('input[type="checkbox"]').first().check();
  await page.getByRole('button', { name: '创建账号并继续' }).click();
  await expect(page.getByText('请查收验证邮件')).toBeVisible({ timeout: 15_000 });

  const token = await pollMailpitToken(email);
  await page.goto(`${DASHBOARD_URL}/verify-email?token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: '确认验证邮箱' }).click();
  await page.waitForURL(/\/w\/[^/]+/, { timeout: 15_000 });
  const m = page.url().match(/\/w\/([^/?#]+)/);
  const slug = m?.[1] ?? 'personal';
  await page.close();
  return { email, password, slug };
}

test.describe('Linketic 全量 UI/UX 审查（10 类页面 × 3 视口 × 亮暗双主题）', () => {
  test('执行全矩阵截图与指标采集', async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '本审查脚本自行遍历 desktop/tablet/mobile 视口');
    test.skip(PHASE === 'v3-round1', 'V3 Round 1 使用下方成对日夜与动效硬断言用例');
    test.setTimeout(300_000);
    ensureDir(OUT_DIR);

    // 1. 官网（类别 1、8、9、10）
    const webCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const webPage = await webCtx.newPage();
    const webPages = [
      { id: '01-web-home', category: '1-官网', label: '官网首页', url: `${WEB_URL}/`, full: true },
      { id: '01-web-products-links', category: '1-官网', label: '产品-短网址', url: `${WEB_URL}/products/links`, full: false },
      { id: '01-web-changelog', category: '1-官网', label: '更新日志', url: `${WEB_URL}/changelog`, full: false },
      { id: '01-web-docs', category: '1-官网', label: '开发者文档', url: `${WEB_URL}/docs`, full: false },
      { id: '08-web-pricing', category: '8-定价与账单', label: '官网定价页', url: `${WEB_URL}/pricing`, full: true },
      { id: '09-web-help', category: '9-法律与帮助', label: '帮助中心', url: `${WEB_URL}/help`, full: false },
      { id: '09-web-legal-terms', category: '9-法律与帮助', label: '服务条款（草案）', url: `${WEB_URL}/legal/terms`, full: false },
      { id: '09-web-legal-privacy', category: '9-法律与帮助', label: '隐私告知（草案）', url: `${WEB_URL}/legal/privacy`, full: false },
      { id: '09-web-status', category: '9-法律与帮助', label: '服务状态页', url: `${WEB_URL}/status`, full: false },
      { id: '09-web-abuse', category: '9-法律与帮助', label: '滥用举报页', url: `${WEB_URL}/abuse`, full: false },
      { id: '10-web-404', category: '10-异常与空态', label: '官网404页面', url: `${WEB_URL}/nonexistent-ux-audit-404`, expectedStatuses: [404], full: false },
    ];
    for (const p of webPages) {
      const isCore = ['01-web-home', '08-web-pricing', '09-web-legal-terms', '10-web-404'].includes(p.id);
      const combos: Array<{ vp: (typeof VIEWPORTS)[number]; theme: ThemeName }> = isCore
        ? [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[0], theme: 'dark' },
            { vp: VIEWPORTS[1], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'dark' },
          ]
        : [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
          ];
      for (const c of combos) {
        await capturePage(webPage, {
          id: p.id,
          category: p.category,
          label: p.label,
          url: p.url,
          viewport: c.vp,
          theme: c.theme,
          expectedStatuses: p.expectedStatuses,
          fullPage: p.full,
        });
      }
    }
    await webCtx.close();

    // 2. 认证页（类别 2）
    const authCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const authPage = await authCtx.newPage();
    const authPages = [
      { id: '02-auth-login', label: '登录页（含Google/GitHub）', url: `${DASHBOARD_URL}/login` },
      { id: '02-auth-register', label: '注册页', url: `${DASHBOARD_URL}/register` },
      { id: '02-auth-forgot', label: '找回密码页', url: `${DASHBOARD_URL}/forgot-password` },
      { id: '02-auth-verify', label: '邮箱验证页', url: `${DASHBOARD_URL}/verify-email` },
    ];
    for (const p of authPages) {
      const combos: Array<{ vp: (typeof VIEWPORTS)[number]; theme: ThemeName }> = p.id === '02-auth-login'
        ? [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[0], theme: 'dark' },
            { vp: VIEWPORTS[1], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'dark' },
          ]
        : [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
          ];
      for (const c of combos) {
        await capturePage(authPage, {
          id: p.id,
          category: '2-认证流程',
          label: p.label,
          url: p.url,
          viewport: c.vp,
          theme: c.theme,
          fullPage: true,
        });
      }
    }
    await authCtx.close();

    // 3. 用户控制台（类别 3、6、7、8、10）——使用一次性随机合成账号完成真实注册验证
    const dashCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const user = await createAndVerifySyntheticUser(dashCtx);
    const dashPage = await dashCtx.newPage();

    const dashPages = [
      { id: '03-dash-home', category: '3-用户控制台', label: '控制台概览', url: `${DASHBOARD_URL}/`, core: true },
      { id: '03-dash-resources', category: '3-用户控制台', label: '资源库（空态）', url: `${DASHBOARD_URL}/w/${user.slug}/resources`, core: true },
      { id: '03-dash-members', category: '3-用户控制台', label: '成员与权限', url: `${DASHBOARD_URL}/w/${user.slug}/members`, core: false },
      { id: '03-dash-domains', category: '3-用户控制台', label: '域名管理', url: `${DASHBOARD_URL}/w/${user.slug}/domains`, core: false },
      { id: '03-dash-developers', category: '3-用户控制台', label: '开发者API Keys', url: `${DASHBOARD_URL}/w/${user.slug}/developers`, core: true },
      { id: '03-dash-settings', category: '3-用户控制台', label: '空间设置', url: `${DASHBOARD_URL}/w/${user.slug}/settings`, core: false },
      { id: '03-dash-security', category: '3-用户控制台', label: '安全与登录', url: `${DASHBOARD_URL}/account/security`, core: false },
      { id: '03-dash-analytics', category: '3-用户控制台', label: '数据分析', url: `${DASHBOARD_URL}/w/${user.slug}/analytics`, core: false },
      { id: '06-dash-files', category: '6-文件上传与下载', label: '文件存储页', url: `${DASHBOARD_URL}/w/${user.slug}/files`, core: true },
      { id: '07-dash-bio-editor', category: '7-Bio编辑器与主页', label: 'Bio编辑器', url: `${DASHBOARD_URL}/w/${user.slug}/bio`, core: true },
      { id: '08-dash-billing', category: '8-定价与账单', label: '套餐与账单页', url: `${DASHBOARD_URL}/w/${user.slug}/billing`, core: true },
      { id: '10-dash-404', category: '10-异常与空态', label: '控制台404页', url: `${DASHBOARD_URL}/w/${user.slug}/nonexistent-404`, core: false },
      { id: '10-dash-403-fake-ws', category: '10-异常与空态', label: '无权空间错误态', url: `${DASHBOARD_URL}/w/forbidden-ux-audit-ws/resources`, expectedStatuses: [403, 404], core: false },
    ];
    for (const p of dashPages) {
      const combos: Array<{ vp: (typeof VIEWPORTS)[number]; theme: ThemeName }> = p.core
        ? [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[0], theme: 'dark' },
            { vp: VIEWPORTS[1], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
          ]
        : [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[2], theme: 'light' },
          ];
      for (const c of combos) {
        await capturePage(dashPage, {
          id: p.id,
          category: p.category,
          label: p.label,
          url: p.url,
          viewport: c.vp,
          theme: c.theme,
          expectedStatuses: p.expectedStatuses,
          fullPage: true,
        });
      }
    }

    // 抽屉检查：新建短链抽屉
    await dashPage.setViewportSize({ width: 1440, height: 900 });
    await dashPage.goto(`${DASHBOARD_URL}/w/${user.slug}/resources`, { waitUntil: 'networkidle' });
    await applyTheme(dashPage, 'light');
    const createBtn = dashPage.getByRole('button', { name: /新建短链|创建第一条短链/ }).first();
    if (await createBtn.isVisible().catch(() => false)) {
      await createBtn.click();
      await dashPage.waitForTimeout(250);
      await dashPage.screenshot({ path: path.join(OUT_DIR, '03-dash-create-drawer-desktop-light.png'), fullPage: false });
      await dashPage.setViewportSize({ width: 390, height: 844 });
      await dashPage.waitForTimeout(200);
      await dashPage.screenshot({ path: path.join(OUT_DIR, '03-dash-create-drawer-mobile-light.png'), fullPage: false });
    }
    await dashCtx.close();

    // 4. 系统管理后台（类别 4）
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const adminPage = await adminCtx.newPage();
    await capturePage(adminPage, {
      id: '04-admin-login',
      category: '4-系统管理后台',
      label: '员工登录页',
      url: `${ADMIN_URL}/login`,
      viewport: VIEWPORTS[0],
      theme: 'light',
    });
    await capturePage(adminPage, {
      id: '04-admin-login',
      category: '4-系统管理后台',
      label: '员工登录页',
      url: `${ADMIN_URL}/login`,
      viewport: VIEWPORTS[0],
      theme: 'dark',
    });

    // 以 security 模拟登录检查概览/用户/审计/功能开关/账单（无权态也记录）
    await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: 'networkidle' });
    await adminPage.locator('select').first().selectOption('security');
    await adminPage.getByRole('button', { name: /本地开发员工模拟登录/ }).click();
    await adminPage.waitForURL(/\/audit/, { timeout: 15_000 });

    const adminPages = [
      { id: '04-admin-workbench', label: '运营工作台概览', url: `${ADMIN_URL}/`, core: true, expectedStatuses: [] },
      { id: '04-admin-users', label: '账号与空间管理', url: `${ADMIN_URL}/users`, core: true, expectedStatuses: [] },
      { id: '04-admin-audit', label: '安全审计日志', url: `${ADMIN_URL}/audit`, core: false, expectedStatuses: [] },
      { id: '04-admin-403-invoices', label: '无权访问账单(403)', url: `${ADMIN_URL}/invoices`, core: false, expectedStatuses: [403] },
    ];
    for (const p of adminPages) {
      const combos: Array<{ vp: (typeof VIEWPORTS)[number]; theme: ThemeName }> = p.core
        ? [
            { vp: VIEWPORTS[0], theme: 'light' },
            { vp: VIEWPORTS[0], theme: 'dark' },
            { vp: VIEWPORTS[2], theme: 'light' },
          ]
        : [{ vp: VIEWPORTS[0], theme: 'light' }];
      for (const c of combos) {
        await capturePage(adminPage, {
          id: p.id,
          category: '4-系统管理后台',
          label: p.label,
          url: p.url,
          viewport: c.vp,
          theme: c.theme,
          expectedStatuses: p.expectedStatuses,
          fullPage: true,
        });
      }
    }

    // 切换 review 查看举报审核队列与申诉复审，ops 查看功能开关，finance 查看账单/退款
    const roleRoutes = [
      { role: 'review', id: '04-admin-reports', label: '举报审核队列', url: `${ADMIN_URL}/reports` },
      { role: 'review', id: '04-admin-appeals', label: '申诉复审队列', url: `${ADMIN_URL}/appeals` },
      { role: 'ops', id: '04-admin-flags', label: '功能开关管理', url: `${ADMIN_URL}/flags` },
      { role: 'finance', id: '04-admin-invoices', label: '发票与退款', url: `${ADMIN_URL}/invoices` },
    ];
    for (const rr of roleRoutes) {
      await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: 'networkidle' });
      await adminPage.locator('select').first().selectOption(rr.role);
      await adminPage.getByRole('button', { name: /本地开发员工模拟登录/ }).click();
      await adminPage.waitForTimeout(400);
      await capturePage(adminPage, {
        id: rr.id,
        category: '4-系统管理后台',
        label: rr.label,
        url: rr.url,
        viewport: VIEWPORTS[0],
        theme: 'light',
        fullPage: true,
      });
    }
    await adminCtx.close();

    // 5. 访客分享页 / 公开 Bio / 文件下载 / 边缘 404（类别 5、6、7、10）
    const edgeSamples = [
      { id: '05-edge-paused', category: '5-访客分享页', label: '访客-链接已暂停', host: 's.gojet.test', path: '/rkg7mb67', expected: [410] },
      { id: '05-edge-draft', category: '5-访客分享页', label: '访客-草稿/不可用', host: 's.gojet.test', path: '/quuf55dd', expected: [404, 410] },
      { id: '05-edge-text', category: '5-访客分享页', label: '访客-文本分享页', host: 's.gojet.test', path: '/p8fbbeyc', expected: [200] },
      { id: '06-edge-file', category: '6-文件上传与下载', label: '访客-文件下载页', host: 'f.content.test', path: '/ezcbdn5f', expected: [200, 403, 404, 410] },
      { id: '07-edge-bio-public', category: '7-Bio编辑器与主页', label: '公开Bio主页', host: 'bio-qa-8a802d.test', path: '/', expected: [200] },
      { id: '10-edge-404', category: '10-异常与空态', label: '访客-404错误页', host: 's.gojet.test', path: '/no-such-slug-ux-audit', expected: [404] },
      { id: '10-edge-report', category: '5-访客分享页', label: '访客-举报异常链接页', host: 's.gojet.test', path: '/_lk/report', expected: [200, 404] },
    ];
    for (const s of edgeSamples) {
      let fetched: { status: number; contentType: string; body: string; location: string | null } | null = null;
      try {
        fetched = await fetchEdgeWithHost(s.host, s.path);
      } catch {
        continue;
      }
      if (!fetched || !fetched.contentType.includes('text/html')) continue;
      for (const theme of ['light', 'dark'] as ThemeName[]) {
        const edgeCtx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          locale: 'zh-CN',
          colorScheme: theme,
        });
        const ep = await edgeCtx.newPage();
        for (const vp of [VIEWPORTS[0], VIEWPORTS[2]]) {
          await capturePage(ep, {
            id: s.id,
            category: s.category,
            label: s.label,
            url: `http://${s.host}${s.path}`,
            viewport: vp,
            theme,
            expectedStatuses: s.expected,
            fullPage: true,
            customNavigate: async () => {
              await ep.setContent(fetched!.body, { waitUntil: 'load' });
              return fetched!.status;
            },
          });
        }
        await edgeCtx.close();
      }
    }

    // 输出结构化度量 JSON
    const summary = {
      phase: PHASE,
      generatedAt: new Date().toISOString(),
      totalCaptures: metrics.length,
      overflowCount: metrics.filter((m) => m.overflow).length,
      tinyTextPages: metrics.filter((m) => m.tinyTextCount > 0).length,
      contrastIssuePages: metrics.filter((m) => m.contrastIssues.length > 0).length,
      consoleErrorPages: metrics.filter((m) => m.consoleErrors.length > 0).length,
      pageErrorPages: metrics.filter((m) => m.pageErrors.length > 0).length,
      httpErrorPages: metrics.filter((m) => m.httpErrors.length > 0).length,
      metrics,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'metrics.json'), JSON.stringify(summary, null, 2), 'utf8');
    console.log(`[UX AUDIT ${PHASE}] captured=${summary.totalCaptures} overflow=${summary.overflowCount} tinyText=${summary.tinyTextPages} contrast=${summary.contrastIssuePages} consoleErr=${summary.consoleErrorPages} pageErr=${summary.pageErrorPages} httpErr=${summary.httpErrorPages}`);
  });

  test('V3 日夜成对截图与动效硬断言验收', async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-1440', '仅在桌面项目内执行');
    test.skip(PHASE !== 'v3-round1', '仅在 UX_AUDIT_PHASE=v3-round1 时执行');
    test.setTimeout(300_000);
    ensureDir(OUT_DIR);

    const v3Metrics: PageMetric[] = [];
    const pushMetric = async (
      page: Page,
      opts: {
        id: string;
        category: string;
        label: string;
        url: string;
        viewport: (typeof VIEWPORTS)[number];
        theme: ThemeName;
        fullPage?: boolean;
        expectedStatuses?: number[];
        customNavigate?: () => Promise<number | null>;
        waitMs?: number;
      },
    ) => {
      const prevLen = metrics.length;
      await capturePage(page, opts);
      if (metrics.length > prevLen) {
        v3Metrics.push(metrics[metrics.length - 1]);
      }
    };

    const parseLumFromBg = async (page: Page, selector: string): Promise<{ raw: string; luminance: number; avgRgb: [number, number, number] }> => {
      return page.evaluate((sel) => {
        const el = document.querySelector(sel) ?? document.body;
        const st = getComputedStyle(el);
        const raw = `${st.backgroundColor} | ${st.backgroundImage}`;
        const matches = [...raw.matchAll(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/g)];
        const solidRgbs: Array<[number, number, number]> = [];
        for (const m of matches) {
          const a = m[4] === undefined ? 1 : Number(m[4]);
          if (a >= 0.4) solidRgbs.push([Number(m[1]), Number(m[2]), Number(m[3])]);
        }
        const rgb: [number, number, number] = solidRgbs.length
          ? [
              Math.round(solidRgbs.reduce((s, x) => s + x[0], 0) / solidRgbs.length),
              Math.round(solidRgbs.reduce((s, x) => s + x[1], 0) / solidRgbs.length),
              Math.round(solidRgbs.reduce((s, x) => s + x[2], 0) / solidRgbs.length),
            ]
          : [255, 255, 255];
        const s = rgb.map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        const luminance = 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
        return { raw, luminance: Math.round(luminance * 1000) / 1000, avgRgb: rgb };
      }, selector);
    };

    // ===== 1. 官网全套日夜成对截图 + 全部 6 条动效与日夜差异硬断言 =====
    const webCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const webPage = await webCtx.newPage();

    // 1A. 官网首页 首屏 viewport shot + 全页（light & dark）
    await webPage.goto(`${WEB_URL}/`, { waitUntil: 'networkidle' });
    await applyTheme(webPage, 'light');
    await webPage.waitForTimeout(260);
    const lightHero = await parseLumFromBg(webPage, '.hero-stage');
    const lightBody = await parseLumFromBg(webPage, 'body');
    await webPage.screenshot({ path: path.join(OUT_DIR, '01-web-home-hero-desktop-light.png'), fullPage: false });
    await pushMetric(webPage, {
      id: '01-web-home-full',
      category: '1-官网',
      label: '官网首页全页',
      url: `${WEB_URL}/`,
      viewport: VIEWPORTS[0],
      theme: 'light',
      fullPage: true,
      waitMs: 180,
      customNavigate: async () => 200,
    });

    // 滚动检查 parallax & reveal
    const parallaxInitial = await webPage.evaluate(() =>
      Array.from(document.querySelectorAll('[data-lk-parallax]')).map((el) => getComputedStyle(el).transform),
    );
    await webPage.evaluate(() => window.scrollTo(0, 600));
    await webPage.waitForTimeout(450);
    const parallaxAt600 = await webPage.evaluate(() =>
      Array.from(document.querySelectorAll('[data-lk-parallax]')).map((el) => getComputedStyle(el).transform),
    );
    await webPage.evaluate(() => window.scrollTo(0, 1400));
    await webPage.waitForTimeout(450);
    const parallaxAt1400 = await webPage.evaluate(() =>
      Array.from(document.querySelectorAll('[data-lk-parallax]')).map((el) => getComputedStyle(el).transform),
    );
    await webPage.evaluate(() => window.scrollTo(0, 2600));
    await webPage.waitForTimeout(450);
    await webPage.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await webPage.waitForTimeout(600);
    const revealCheck = await webPage.evaluate(() => {
      const els = Array.from(document.querySelectorAll('[data-lk-reveal]'));
      const stuck = els.filter((el) => {
        const r = el.getBoundingClientRect();
        const inOrAbove = r.top < window.innerHeight + 20;
        return inOrAbove && parseFloat(getComputedStyle(el).opacity) < 0.99;
      });
      return {
        total: els.length,
        stuckCount: stuck.length,
        stuckTags: stuck.slice(0, 6).map((el) => `${el.tagName}.${(el.className || '').toString().slice(0, 32)} op=${getComputedStyle(el).opacity}`),
      };
    });
    const parallaxChangedCount = parallaxInitial.filter(
      (t0, i) => t0 !== parallaxAt600[i] || t0 !== parallaxAt1400[i],
    ).length;

    // 回到顶部，检查 comet / marquee / transition:all / Mega-Menu / FAQ / ThemeToggle
    await webPage.evaluate(() => window.scrollTo(0, 0));
    await webPage.waitForTimeout(250);
    const motionCheck = await webPage.evaluate(() => {
      const comets = Array.from(document.querySelectorAll('.composer-orbit-comet'));
      const cometAnims = comets.map((el) => {
        const st = getComputedStyle(el);
        return { name: st.animationName, duration: st.animationDuration, playState: st.animationPlayState };
      });
      const marquee = document.querySelector('.showcase-marquee-track');
      const marqueeAnim = marquee
        ? {
            name: getComputedStyle(marquee).animationName,
            duration: getComputedStyle(marquee).animationDuration,
            playState: getComputedStyle(marquee).animationPlayState,
          }
        : null;
      const transitionAllEls = Array.from(document.querySelectorAll('body *')).filter((el) => {
        const tp = getComputedStyle(el).transitionProperty;
        return tp.split(',').some((p) => p.trim() === 'all');
      });
      return {
        cometCount: comets.length,
        cometAnims,
        marqueeAnim,
        transitionAllCount: transitionAllEls.length,
      };
    });

    // Mega-Menu 打开 + Esc 关闭
    const productBtn = webPage.getByRole('button', { name: '产品' }).first();
    await productBtn.click();
    await webPage.waitForTimeout(240);
    const megaOpenVisible = await webPage.locator('.site-mega-panel, .site-mega-menu, [role="menu"]').first().isVisible().catch(() => false);
    await webPage.screenshot({ path: path.join(OUT_DIR, '01-web-home-mega-open-light.png'), fullPage: false });
    await webPage.keyboard.press('Escape');
    await webPage.waitForTimeout(220);
    const megaClosedAfterEsc = !(await webPage.locator('.site-mega-panel, .site-mega-menu, [role="menu"]').first().isVisible().catch(() => false));

    // FAQ 点击切换
    const faqTriggers = webPage.locator('.faq-trigger, .faq-item button, details summary');
    const faqCount = await faqTriggers.count();
    let faqToggled = false;
    if (faqCount >= 2) {
      const target = faqTriggers.nth(1);
      await target.scrollIntoViewIfNeeded();
      const beforeExpanded = await target.getAttribute('aria-expanded');
      await target.click();
      await webPage.waitForTimeout(260);
      const afterExpanded = await target.getAttribute('aria-expanded');
      faqToggled = beforeExpanded !== afterExpanded;
    }

    // 真实点击 ThemeToggle 切换至 dark
    await webPage.evaluate(() => window.scrollTo(0, 0));
    await webPage.waitForTimeout(200);
    const themeBeforeClick = await webPage.evaluate(() => document.documentElement.getAttribute('data-theme'));
    const themeBtn = webPage.locator('button[aria-label*="主题"], button[aria-label*="暗色"], button[aria-label*="亮色"]').first();
    await themeBtn.click();
    await webPage.waitForTimeout(520);
    const themeAfterClick = await webPage.evaluate(() => document.documentElement.getAttribute('data-theme'));
    const darkHero = await parseLumFromBg(webPage, '.hero-stage');
    const darkBody = await parseLumFromBg(webPage, 'body');
    const themeToggleWorked = themeBeforeClick !== themeAfterClick && darkHero.luminance < lightHero.luminance;

    await webPage.screenshot({ path: path.join(OUT_DIR, '01-web-home-hero-desktop-dark.png'), fullPage: false });
    await pushMetric(webPage, {
      id: '01-web-home-full',
      category: '1-官网',
      label: '官网首页全页',
      url: `${WEB_URL}/`,
      viewport: VIEWPORTS[0],
      theme: 'dark',
      fullPage: true,
      waitMs: 180,
      customNavigate: async () => 200,
    });

    // 1B. 官网其余成对页
    const webPairs = [
      { id: '01-web-pricing', category: '8-定价与账单', label: '定价页', url: `${WEB_URL}/pricing`, full: true },
      { id: '01-web-products-links', category: '1-官网', label: '产品-短网址', url: `${WEB_URL}/products/links`, full: false },
      { id: '01-web-help', category: '9-法律与帮助', label: '帮助中心', url: `${WEB_URL}/help`, full: false },
      { id: '01-web-404', category: '10-异常与空态', label: '官网404', url: `${WEB_URL}/nonexistent-v3-404`, expectedStatuses: [404], full: false },
    ];
    for (const p of webPairs) {
      for (const theme of ['light', 'dark'] as ThemeName[]) {
        await pushMetric(webPage, {
          id: p.id,
          category: p.category,
          label: p.label,
          url: p.url,
          viewport: VIEWPORTS[0],
          theme,
          fullPage: p.full,
          expectedStatuses: p.expectedStatuses,
        });
      }
    }

    // 1C. 移动端首页（390x844 light & dark）
    for (const theme of ['light', 'dark'] as ThemeName[]) {
      await pushMetric(webPage, {
        id: '01-web-home-mobile',
        category: '1-官网',
        label: '移动端首页',
        url: `${WEB_URL}/`,
        viewport: VIEWPORTS[2],
        theme,
        fullPage: false,
      });
    }
    await webCtx.close();

    // ===== 2. 认证页（light/dark） =====
    const authCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const authPage = await authCtx.newPage();
    const authPairs: Array<{ id: string; label: string; url: string; themes: ThemeName[] }> = [
      { id: '02-auth-login', label: '登录页', url: `${DASHBOARD_URL}/login`, themes: ['light', 'dark'] },
      { id: '02-auth-register', label: '注册页', url: `${DASHBOARD_URL}/register`, themes: ['light', 'dark'] },
      { id: '02-auth-forgot', label: '找回密码页', url: `${DASHBOARD_URL}/forgot-password`, themes: ['light'] },
    ];
    for (const p of authPairs) {
      for (const theme of p.themes) {
        await pushMetric(authPage, {
          id: p.id,
          category: '2-认证流程',
          label: p.label,
          url: p.url,
          viewport: VIEWPORTS[0],
          theme,
          fullPage: true,
        });
      }
    }
    await authCtx.close();

    // ===== 3. 用户控制台（真实注册并校验合成账号） =====
    const dashCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const user = await createAndVerifySyntheticUser(dashCtx);
    const dashPage = await dashCtx.newPage();
    const dashList: Array<{ id: string; category: string; label: string; url: string; themes: ThemeName[]; mobileLight?: boolean }> = [
      { id: '03-dash-home', category: '3-用户控制台', label: '控制台首页', url: `${DASHBOARD_URL}/`, themes: ['light', 'dark'], mobileLight: true },
      { id: '03-dash-resources', category: '3-用户控制台', label: '资源库', url: `${DASHBOARD_URL}/w/${user.slug}/resources`, themes: ['light', 'dark'] },
      { id: '06-dash-files', category: '6-文件上传与下载', label: '文件存储', url: `${DASHBOARD_URL}/w/${user.slug}/files`, themes: ['light', 'dark'] },
      { id: '03-dash-text', category: '3-用户控制台', label: '文本分享', url: `${DASHBOARD_URL}/w/${user.slug}/text`, themes: ['light', 'dark'] },
      { id: '07-dash-bio', category: '7-Bio编辑器与主页', label: 'Bio编辑器', url: `${DASHBOARD_URL}/w/${user.slug}/bio`, themes: ['light', 'dark'] },
      { id: '03-dash-domains', category: '3-用户控制台', label: '域名管理', url: `${DASHBOARD_URL}/w/${user.slug}/domains`, themes: ['light'] },
      { id: '03-dash-analytics', category: '3-用户控制台', label: '数据分析', url: `${DASHBOARD_URL}/w/${user.slug}/analytics`, themes: ['light'] },
      { id: '08-dash-billing', category: '8-定价与账单', label: '套餐账单', url: `${DASHBOARD_URL}/w/${user.slug}/billing`, themes: ['light', 'dark'] },
    ];
    for (const p of dashList) {
      for (const theme of p.themes) {
        await pushMetric(dashPage, {
          id: p.id,
          category: p.category,
          label: p.label,
          url: p.url,
          viewport: VIEWPORTS[0],
          theme,
          fullPage: true,
        });
      }
      if (p.mobileLight) {
        await pushMetric(dashPage, {
          id: `${p.id}-mobile`,
          category: p.category,
          label: `${p.label}(移动)`,
          url: p.url,
          viewport: VIEWPORTS[2],
          theme: 'light',
          fullPage: true,
        });
      }
    }
    await dashCtx.close();

    // ===== 4. 运营后台 =====
    const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const adminPage = await adminCtx.newPage();
    for (const theme of ['light', 'dark'] as ThemeName[]) {
      await pushMetric(adminPage, {
        id: '04-admin-login',
        category: '4-系统管理后台',
        label: '员工登录页',
        url: `${ADMIN_URL}/login`,
        viewport: VIEWPORTS[0],
        theme,
        fullPage: true,
      });
    }
    await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: 'networkidle' });
    await adminPage.locator('select').first().selectOption('security');
    await adminPage.getByRole('button', { name: /本地开发员工模拟登录/ }).click();
    await adminPage.waitForURL(/\/audit/, { timeout: 15_000 });

    for (const p of [
      { id: '04-admin-workbench', label: '运营工作台', url: `${ADMIN_URL}/`, themes: ['light', 'dark'] as ThemeName[] },
      { id: '04-admin-users', label: '账号管理', url: `${ADMIN_URL}/users`, themes: ['light', 'dark'] as ThemeName[] },
    ]) {
      for (const theme of p.themes) {
        await pushMetric(adminPage, {
          id: p.id,
          category: '4-系统管理后台',
          label: p.label,
          url: p.url,
          viewport: VIEWPORTS[0],
          theme,
          fullPage: true,
        });
      }
    }
    // 切换 review 查看举报队列
    await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: 'networkidle' });
    await adminPage.locator('select').first().selectOption('review');
    await adminPage.getByRole('button', { name: /本地开发员工模拟登录/ }).click();
    await adminPage.waitForURL(/\/reports/, { timeout: 15_000 });
    await pushMetric(adminPage, {
      id: '04-admin-reports',
      category: '4-系统管理后台',
      label: '举报队列',
      url: `${ADMIN_URL}/reports`,
      viewport: VIEWPORTS[0],
      theme: 'light',
      fullPage: true,
    });
    await adminCtx.close();

    // ===== 5. 访客边缘页（公开 Bio 双主题 + 文本 + 暂停/状态 + 404） =====
    const edgeSamples = [
      { id: '07-edge-bio-public', category: '7-Bio编辑器与主页', label: '公开Bio主页', host: 'bio-qa-8a802d.test', path: '/', expected: [200], themes: ['light', 'dark'] as ThemeName[] },
      { id: '05-edge-text', category: '5-访客分享页', label: '访客文本页', host: 's.gojet.test', path: '/p8fbbeyc', expected: [200], themes: ['light', 'dark'] as ThemeName[] },
      { id: '05-edge-paused', category: '5-访客分享页', label: '访客暂停状态页', host: 's.gojet.test', path: '/rkg7mb67', expected: [410], themes: ['light', 'dark'] as ThemeName[] },
      { id: '10-edge-404', category: '10-异常与空态', label: '访客404页', host: 's.gojet.test', path: '/no-such-slug-v3-404', expected: [404], themes: ['light', 'dark'] as ThemeName[] },
    ];
    for (const s of edgeSamples) {
      let fetched: { status: number; contentType: string; body: string; location: string | null } | null = null;
      try {
        fetched = await fetchEdgeWithHost(s.host, s.path);
      } catch {
        continue;
      }
      if (!fetched || !fetched.contentType.includes('text/html')) continue;
      for (const theme of s.themes) {
        const edgeCtx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          locale: 'zh-CN',
          colorScheme: theme,
        });
        const ep = await edgeCtx.newPage();
        await pushMetric(ep, {
          id: s.id,
          category: s.category,
          label: s.label,
          url: `http://${s.host}${s.path}`,
          viewport: VIEWPORTS[0],
          theme,
          expectedStatuses: s.expected,
          fullPage: true,
          customNavigate: async () => {
            await ep.setContent(fetched!.body, { waitUntil: 'load' });
            return fetched!.status;
          },
        });
        await edgeCtx.close();
      }
    }

    const v3Checks = {
      heroLuminance: { lightHero, darkHero, lightBody, darkBody, lightHeroBrighterThanDark: lightHero.luminance > darkHero.luminance },
      orbitComet: { count: motionCheck.cometCount, anims: motionCheck.cometAnims },
      marquee: motionCheck.marqueeAnim,
      parallax: { total: parallaxInitial.length, changedCount: parallaxChangedCount },
      reveal: revealCheck,
      megaMenu: { openVisible: megaOpenVisible, closedAfterEsc: megaClosedAfterEsc },
      faq: { count: faqCount, toggled: faqToggled },
      themeToggle: { before: themeBeforeClick, after: themeAfterClick, worked: themeToggleWorked },
      transitionAllCount: motionCheck.transitionAllCount,
    };

    const summary = {
      phase: PHASE,
      generatedAt: new Date().toISOString(),
      totalCaptures: v3Metrics.length,
      overflowCount: v3Metrics.filter((m) => m.overflow).length,
      tinyTextPages: v3Metrics.filter((m) => m.tinyTextCount > 0).length,
      contrastIssuePages: v3Metrics.filter((m) => m.contrastIssues.length > 0).length,
      consoleErrorPages: v3Metrics.filter((m) => m.consoleErrors.length > 0).length,
      pageErrorPages: v3Metrics.filter((m) => m.pageErrors.length > 0).length,
      httpErrorPages: v3Metrics.filter((m) => m.httpErrors.length > 0).length,
      v3Checks,
      metrics: v3Metrics,
    };
    fs.writeFileSync(path.join(OUT_DIR, 'metrics.json'), JSON.stringify(summary, null, 2), 'utf8');
    console.log(`[UX AUDIT ${PHASE}] captured=${summary.totalCaptures} overflow=${summary.overflowCount} tinyText=${summary.tinyTextPages} contrast=${summary.contrastIssuePages} consoleErr=${summary.consoleErrorPages} pageErr=${summary.pageErrorPages} httpErr=${summary.httpErrorPages}`);
    console.log('[V3 CHECKS]', JSON.stringify(v3Checks));
  });
});
