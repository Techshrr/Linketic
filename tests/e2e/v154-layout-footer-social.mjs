#!/usr/bin/env node
/**
 * Linketic v1.5.4 中文导语宽度 + 官网页脚自适应 1–5 列 + 社交媒体图标回归测试
 *
 * 运行方式：
 *   node tests/e2e/v154-layout-footer-social.mjs
 *   node tests/e2e/v154-layout-footer-social.mjs --base-url http://127.0.0.1:4321 --out-dir ./artifacts
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WEB_DIST = path.join(REPO_ROOT, "apps", "web", "dist");
const SYSTEM_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const LONG_TAGLINE =
  "面向运营团队、开发者、独立创作者与企业客户的多租户简体中文链接、受控文件、阅后即焚文本与个人主页统一分发平台。";

const VIEWPORTS = [
  { width: 1440, height: 900, label: "1440x900" },
  { width: 1024, height: 900, label: "1024x900" },
  { width: 768, height: 900, label: "768x900" },
  { width: 390, height: 844, label: "390x844" },
  { width: 320, height: 844, label: "320x844" },
];

const THEMES = ["light", "dark"];

const COLUMN_PRESETS = {
  3: [
    {
      title: "产品能力",
      links: [
        { label: "短网址与二维码", href: "/products/links", visible: true },
        { label: "受控文件分发", href: "/products/files", visible: true },
        { label: "文本与阅后即焚", href: "/products/text", visible: true },
      ],
    },
    {
      title: "方案与开发",
      links: [
        { label: "团队协作", href: "/solutions/teams", visible: true },
        { label: "定价与配额", href: "/pricing", visible: true },
        { label: "API 文档", href: "/docs", visible: true },
      ],
    },
    {
      title: "支持与治理",
      links: [
        { label: "帮助中心", href: "/help", visible: true },
        { label: "服务状态", href: "/status", visible: true },
        { label: "联系方式", href: "/contact", visible: true },
      ],
    },
  ],
  4: [
    {
      title: "产品能力",
      links: [
        { label: "短网址与二维码", href: "/products/links", visible: true },
        { label: "受控文件分发", href: "/products/files", visible: true },
        { label: "创作者主页", href: "/products/bio", visible: true },
      ],
    },
    {
      title: "解决方案",
      links: [
        { label: "团队协作", href: "/solutions/teams", visible: true },
        { label: "开发者方案", href: "/solutions/developers", visible: true },
      ],
    },
    {
      title: "开发资源",
      links: [
        { label: "API 文档", href: "/docs", visible: true },
        { label: "更新日志", href: "/changelog", visible: true },
        { label: "定价与配额", href: "/pricing", visible: true },
      ],
    },
    {
      title: "支持与治理",
      links: [
        { label: "帮助中心", href: "/help", visible: true },
        { label: "举报不当内容", href: "/abuse", visible: true },
        { label: "服务状态", href: "/status", visible: true },
      ],
    },
  ],
  5: [
    {
      title: "产品",
      links: [
        { label: "短网址", href: "/products/links", visible: true },
        { label: "文件分发", href: "/products/files", visible: true },
        { label: "文本分享", href: "/products/text", visible: true },
      ],
    },
    {
      title: "方案",
      links: [
        { label: "团队协作", href: "/solutions/teams", visible: true },
        { label: "开发者", href: "/solutions/developers", visible: true },
        { label: "创作者主页", href: "/products/bio", visible: true },
      ],
    },
    {
      title: "文档",
      links: [
        { label: "API 文档", href: "/docs", visible: true },
        { label: "更新日志", href: "/changelog", visible: true },
        { label: "定价说明", href: "/pricing", visible: true },
      ],
    },
    {
      title: "支持",
      links: [
        { label: "帮助中心", href: "/help", visible: true },
        { label: "服务状态", href: "/status", visible: true },
        { label: "联系方式", href: "/contact", visible: true },
      ],
    },
    {
      title: "合规",
      links: [
        { label: "服务条款", href: "/legal/terms", visible: true },
        { label: "隐私政策", href: "/legal/privacy", visible: true },
        { label: "举报入口", href: "/abuse", visible: true },
      ],
    },
  ],
};

function buildSocialPayload(count) {
  if (count === 0) return [];
  if (count === 4) {
    return [
      {
        platform: "github",
        label: "GitHub 开源仓库",
        url: "https://github.com/example/linketic",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "x",
        label: "恶意脚本测试",
        url: "javascript:alert(1)",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "bilibili",
        label: "data协议过滤",
        url: "data:text/html,<script>alert(1)</script>",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "weibo",
        label: "相对路径过滤",
        url: "/relative-path",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "wechat",
        label: "",
        url: "https://example.com/wechat",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "xiaohongshu",
        label: "已隐藏",
        url: "https://example.com/xhs-hidden",
        visible: false,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "zhihu",
        label: "仅邮件展示",
        url: "https://example.com/zhihu-mail-only",
        visible: true,
        show_in_footer: false,
        show_in_mail: true,
      },
      {
        platform: "bilibili",
        label: "哔哩哔哩",
        url: "https://space.bilibili.com/123456",
        visible: true,
        show_in_footer: true,
        show_in_mail: true,
      },
      {
        platform: "website",
        label: "官方博客",
        url: "https://example.com/blog",
        visible: true,
        show_in_footer: true,
        show_in_mail: false,
      },
    ];
  }
  return [
    { platform: "github", label: "GitHub", url: "https://github.com/example", visible: true, show_in_footer: true, show_in_mail: true },
    { platform: "x", label: "X", url: "https://x.com/example", visible: true, show_in_footer: true, show_in_mail: true },
    { platform: "wechat", label: "微信", url: "https://example.com/wechat", visible: true, show_in_footer: true, show_in_mail: true },
    { platform: "xiaohongshu", label: "小红书", url: "https://example.com/xhs", visible: true, show_in_footer: true, show_in_mail: true },
    { platform: "bilibili", label: "哔哩哔哩", url: "https://space.bilibili.com/123456", visible: true, show_in_footer: true, show_in_mail: false },
    { platform: "youtube", label: "YouTube", url: "https://youtube.com/@example", visible: true, show_in_footer: true, show_in_mail: false },
    { platform: "discord", label: "超过上限", url: "https://discord.gg/example", visible: true, show_in_footer: true, show_in_mail: false },
  ];
}

function parseArgs(argv) {
  const opts = { baseUrl: null, outDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--base-url=")) {
      opts.baseUrl = arg.slice("--base-url=".length).trim().replace(/\/+$/, "");
    } else if (arg === "--base-url" && argv[i + 1]) {
      opts.baseUrl = argv[++i].trim().replace(/\/+$/, "");
    } else if (arg.startsWith("--out-dir=")) {
      opts.outDir = arg.slice("--out-dir=".length).trim().replace(/^["']|["']$/g, "");
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = argv[++i].trim().replace(/^["']|["']$/g, "");
    }
  }
  return opts;
}

function startStaticServer(distDir) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(path.join(distDir, "index.html"))) {
      reject(new Error(`缺少构建产物: ${path.join(distDir, "index.html")}，请先构建 @linketic/web`));
      return;
    }
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const reqPath = decodeURIComponent(reqUrl.pathname);
      if (reqPath.startsWith("/api/")) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ detail: "未在静态服务器中mock该接口" }));
        return;
      }
      const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = path.join(distDir, safePath === "/" ? "index.html" : safePath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, "index.html");
      } else if (!fs.existsSync(filePath) && !path.extname(filePath)) {
        const idx = path.join(distDir, safePath, "index.html");
        if (fs.existsSync(idx)) filePath = idx;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
    server.on("error", reject);
  });
}

function makeQrSvg(label, accent) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="176" height="176" viewBox="0 0 176 176">
  <rect width="176" height="176" fill="#ffffff"/>
  <rect x="12" y="12" width="48" height="48" rx="4" fill="none" stroke="#111113" stroke-width="8"/>
  <rect x="26" y="26" width="20" height="20" fill="${accent}"/>
  <rect x="116" y="12" width="48" height="48" rx="4" fill="none" stroke="#111113" stroke-width="8"/>
  <rect x="130" y="26" width="20" height="20" fill="#111113"/>
  <rect x="12" y="116" width="48" height="48" rx="4" fill="none" stroke="#111113" stroke-width="8"/>
  <rect x="26" y="130" width="20" height="20" fill="#111113"/>
  <rect x="76" y="76" width="24" height="24" fill="${accent}"/>
  <text x="88" y="168" text-anchor="middle" font-size="9" font-family="sans-serif" fill="#52525b">${label}</text>
</svg>`;
}

function jsonReply(route, status, body) {
  return route.fulfill({
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(body),
  });
}

async function applyTheme(context, theme) {
  await context.addInitScript((nextTheme) => {
    try {
      localStorage.setItem("linketic-theme", nextTheme);
    } catch {
      // 忽略禁用存储环境
    }
    document.cookie = `lk_theme=${nextTheme}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }, theme);
}

async function setupRoutes(page, { cols = 3, qrCount = 0, socialCount = 0 } = {}) {
  const qrItems = [];
  const brandAssets = {};
  if (qrCount >= 1) {
    brandAssets.footer_qr_1_url = "/__test_qr_1.svg";
    qrItems.push({ slot: "footer_qr_1", title: "微信公众号", subtitle: "扫码关注最新动态" });
  }
  if (qrCount >= 2) {
    brandAssets.footer_qr_2_url = "/__test_qr_2.svg";
    qrItems.push({ slot: "footer_qr_2", title: "客服微信", subtitle: "工作日 9:00–18:00" });
  }

  await page.route("**/__test_qr_1.svg", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: makeQrSvg("QR-1", "#2563eb") }),
  );
  await page.route("**/__test_qr_2.svg", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: makeQrSvg("QR-2", "#059669") }),
  );
  await page.route("**/api/v1/**", async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/v1/meta") {
      return jsonReply(route, 200, {
        brand_name: "Linketic",
        subtitle: LONG_TAGLINE,
        site_mode: "live",
        brand_assets: brandAssets,
        site_chrome: {
          footer: {
            tagline: LONG_TAGLINE,
            show_status_badge: false,
            copyright_text: "© Linketic",
            columns: COLUMN_PRESETS[cols],
            qr_codes: qrItems,
            show_social_in_mail: true,
            social_links: buildSocialPayload(socialCount),
          },
        },
      });
    }
    if (p === "/api/v1/seo") return jsonReply(route, 200, {});
    if (p === "/api/v1/auth/bootstrap") return jsonReply(route, 200, { authenticated: false });
    if (p === "/api/v1/plans") return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    return jsonReply(route, 200, { items: [] });
  });
}

async function waitForSettled(page) {
  await page.waitForTimeout(220);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
}

async function runLeadWidthSuite(browser, baseUrl, opts) {
  const failures = [];
  const leadRecords = [];
  const pages = [
    { path: "/legal/terms", selector: ".subpage-lead", shot: "v154-lead-legal-terms-1440-light.png" },
    { path: "/docs", selector: ".subpage-lead", shot: "v154-lead-docs-1440-light.png" },
    { path: "/pricing", selector: ".pricing-hero-lead", shot: "v154-lead-pricing-1440-light.png" },
    { path: "/help", selector: ".subpage-lead", shot: null },
  ];

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await applyTheme(ctx, "light");
  const page = await ctx.newPage();
  await setupRoutes(page, { cols: 3, qrCount: 0, socialCount: 0 });

  for (const item of pages) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}${item.path}`, { waitUntil: "networkidle" });
    await waitForSettled(page);

    const desktopInfo = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        text: el.textContent?.trim() || "",
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
        textWrap: getComputedStyle(el).textWrap,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        clipped: el.scrollWidth > el.clientWidth + 1.5,
      };
    }, item.selector);

    if (!desktopInfo) {
      failures.push(`lead${item.path}: 未找到导语元素 ${item.selector}`);
      continue;
    }
    if (desktopInfo.width <= 720) {
      failures.push(`lead${item.path} (1440px): 导语宽度过窄 ${desktopInfo.width}px <= 720px`);
    }
    if (desktopInfo.overflowX || desktopInfo.clipped) {
      failures.push(`lead${item.path} (1440px): 出现溢出/裁切 overflowX=${desktopInfo.overflowX} clipped=${desktopInfo.clipped}`);
    }

    if (opts.outDir && item.shot) {
      await page.screenshot({ path: path.join(opts.outDir, item.shot), fullPage: false });
    }

    for (const mobileVp of [
      { width: 390, height: 844, label: "390x844" },
      { width: 320, height: 844, label: "320x844" },
    ]) {
      await page.setViewportSize({ width: mobileVp.width, height: mobileVp.height });
      await waitForSettled(page);
      const mobInfo = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const r = el?.getBoundingClientRect();
        return {
          width: r ? Number(r.width.toFixed(2)) : 0,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          clipped: el ? el.scrollWidth > el.clientWidth + 1.5 : true,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      }, item.selector);

      if (mobInfo.overflowX || mobInfo.clipped) {
        failures.push(
          `lead${item.path} (${mobileVp.label}): 溢出/裁切 scroll=${mobInfo.docScrollWidth} inner=${mobInfo.innerWidth} clipped=${mobInfo.clipped}`,
        );
      }
      leadRecords.push({ path: item.path, viewport: mobileVp.label, ...mobInfo });
    }

    leadRecords.push({ path: item.path, viewport: "1440x900", ...desktopInfo });
  }

  await ctx.close();
  return { leadRecords, failures };
}

async function runFooterSocialSuite(browser, baseUrl, opts) {
  const failures = [];
  const records = [];
  const scenarios = [
    { cols: 3, qrCount: 0, socialCount: 0, shotTag: "c3-qr0-s0" },
    { cols: 3, qrCount: 2, socialCount: 4, shotTag: "c3-qr2-s4" },
    { cols: 4, qrCount: 0, socialCount: 4, shotTag: "c4-qr0-s4" },
    { cols: 5, qrCount: 2, socialCount: 6, shotTag: "c5-qr2-s6" },
  ];

  for (const theme of THEMES) {
    for (const sc of scenarios) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await applyTheme(ctx, theme);
      const page = await ctx.newPage();
      await setupRoutes(page, sc);
      await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
      await page.evaluate(() => {
        const footer = document.querySelector(".site-footer");
        if (footer) footer.scrollIntoView({ block: "end", behavior: "instant" });
      });

      await page.waitForFunction(
        ({ expectedCols, expectedQr, expectedSocial }) => {
          const grid = document.querySelector("[data-footer-nav-grid]");
          const colsReady =
            grid &&
            grid.querySelectorAll(".site-footer-col").length === expectedCols &&
            grid.getAttribute("data-footer-cols") === String(expectedCols);
          const qrImgs = Array.from(document.querySelectorAll(".site-footer-qr-img"));
          const qrReady =
            document.querySelectorAll(".site-footer-qr-card").length === expectedQr &&
            qrImgs.every((img) => img.complete && img.naturalWidth > 0);
          const socialEl = document.querySelector("[data-footer-social]");
          const socialCount = socialEl ? socialEl.querySelectorAll("a.site-footer-social-link").length : -1;
          const socialReady = expectedSocial === 0 ? Boolean(socialEl?.hidden) : socialCount === expectedSocial;
          return Boolean(colsReady && qrReady && socialReady);
        },
        {
          expectedCols: sc.cols,
          expectedQr: sc.qrCount,
          expectedSocial: sc.socialCount,
        },
      );
      await waitForSettled(page);

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await waitForSettled(page);
        await page.evaluate(() => {
          const footer = document.querySelector(".site-footer");
          if (footer) footer.scrollIntoView({ block: "end", behavior: "instant" });
        });
        await waitForSettled(page);

        const info = await page.evaluate(() => {
          const footerMain = document.querySelector(".site-footer-main");
          const brandCol = document.querySelector(".site-footer-brand-col");
          const tagline = document.querySelector("[data-footer-tagline]");
          const qrGroup = document.querySelector("[data-footer-qr-group]");
          const navGrid = document.querySelector("[data-footer-nav-grid]");
          const socialEl = document.querySelector("[data-footer-social]");

          const taglineRect = tagline?.getBoundingClientRect() ?? null;
          const navRect = navGrid?.getBoundingClientRect() ?? null;
          const qrRect = qrGroup && !qrGroup.hidden ? qrGroup.getBoundingClientRect() : null;
          const socialRect = socialEl && !socialEl.hidden ? socialEl.getBoundingClientRect() : null;

          const cols = Array.from(document.querySelectorAll(".site-footer-nav-grid .site-footer-col")).map((col) => {
            const r = col.getBoundingClientRect();
            return {
              top: Number(r.top.toFixed(2)),
              left: Number(r.left.toFixed(2)),
              right: Number(r.right.toFixed(2)),
              bottom: Number(r.bottom.toFixed(2)),
              width: Number(r.width.toFixed(2)),
              clippedX: col.scrollWidth > col.clientWidth + 1.5,
            };
          });

          const colTops = cols.map((c) => c.top);
          const maxColTopSpread =
            colTops.length > 1 ? Number((Math.max(...colTops) - Math.min(...colTops)).toFixed(2)) : 0;

          const gridColCount = navGrid
            ? getComputedStyle(navGrid).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length
            : 0;

          const socialLinks = Array.from(document.querySelectorAll("[data-footer-social] a.site-footer-social-link")).map(
            (a) => ({
              href: a.getAttribute("href") || "",
              target: a.getAttribute("target") || "",
              rel: a.getAttribute("rel") || "",
              ariaLabel: a.getAttribute("aria-label") || "",
              title: a.getAttribute("title") || "",
              platform: a.getAttribute("data-social-platform") || "",
              hasSvg: Boolean(a.querySelector("svg")),
            }),
          );

          let colOverlap = false;
          for (let i = 0; i < cols.length; i += 1) {
            for (let j = i + 1; j < cols.length; j += 1) {
              const a = cols[i];
              const b = cols[j];
              const overlapX = a.left < b.right - 1 && b.left < a.right - 1;
              const overlapY = a.top < b.bottom - 1 && b.top < a.bottom - 1;
              if (overlapX && overlapY) colOverlap = true;
            }
          }

          return {
            mainExists: Boolean(footerMain),
            taglineWidth: taglineRect ? Number(taglineRect.width.toFixed(2)) : 0,
            taglineLeft: taglineRect ? Number(taglineRect.left.toFixed(2)) : 0,
            taglineRight: taglineRect ? Number(taglineRect.right.toFixed(2)) : 0,
            taglineBottom: taglineRect ? Number(taglineRect.bottom.toFixed(2)) : 0,
            navLeft: navRect ? Number(navRect.left.toFixed(2)) : 0,
            qrVisible: Boolean(qrRect),
            qrBottom: qrRect ? Number(qrRect.bottom.toFixed(2)) : null,
            socialHidden: socialEl ? socialEl.hidden || getComputedStyle(socialEl).display === "none" : true,
            socialInsideBrandCol: Boolean(brandCol && socialEl && brandCol.contains(socialEl)),
            socialTop: socialRect ? Number(socialRect.top.toFixed(2)) : null,
            socialLeft: socialRect ? Number(socialRect.left.toFixed(2)) : null,
            socialRight: socialRect ? Number(socialRect.right.toFixed(2)) : null,
            socialLinks,
            gridColCount,
            dataFooterCols: navGrid?.getAttribute("data-footer-cols") || "",
            maxColTopSpread,
            colOverlap,
            anyColClipped: cols.some((c) => c.clippedX),
            docScrollWidth: document.documentElement.scrollWidth,
            winInnerWidth: window.innerWidth,
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });

        const tag = `${theme}/${sc.shotTag}/${vp.label}`;
        records.push({ theme, ...sc, viewport: vp.label, ...info });

        if (info.overflowX) {
          failures.push(`${tag}: 页面横向溢出 scrollWidth=${info.docScrollWidth} > innerWidth=${info.winInnerWidth}`);
        }
        if (info.colOverlap) {
          failures.push(`${tag}: 导航列存在重叠`);
        }
        if (info.anyColClipped) {
          failures.push(`${tag}: 导航列存在内部横向裁切`);
        }

        if (vp.width === 1440) {
          if (info.taglineWidth > 272) {
            failures.push(`${tag}: 桌面端副标语过宽 ${info.taglineWidth}px > 272px`);
          }
          if (info.taglineRight > info.navLeft - 24) {
            failures.push(
              `${tag}: 副标语与导航列间距不足 taglineRight=${info.taglineRight}, navLeft=${info.navLeft}`,
            );
          }
          if (info.gridColCount !== sc.cols) {
            failures.push(`${tag}: 1440px 网格列数应为 ${sc.cols}，实际 ${info.gridColCount}`);
          }
          if (info.maxColTopSpread > 2) {
            failures.push(`${tag}: 1440px 导航列未保持单行齐平 spread=${info.maxColTopSpread}px > 2px`);
          }
        } else if (vp.width === 1024 && sc.cols >= 4) {
          if (info.gridColCount !== 3) {
            failures.push(`${tag}: 1024px 下 ${sc.cols} 列应优雅降级为 3 列，实际 ${info.gridColCount}`);
          }
        }

        if (sc.socialCount === 0) {
          if (!info.socialHidden) {
            failures.push(`${tag}: 0 个社交链接时容器必须隐藏`);
          }
        } else {
          if (info.socialHidden) {
            failures.push(`${tag}: ${sc.socialCount} 个社交链接时容器不应隐藏`);
          }
          if (!info.socialInsideBrandCol) {
            failures.push(`${tag}: [data-footer-social] 不在 .site-footer-brand-col 内`);
          }
          if (info.socialLinks.length !== sc.socialCount) {
            failures.push(`${tag}: 预期渲染 ${sc.socialCount} 枚社交图标，实际 ${info.socialLinks.length}`);
          }
          const lowerBound = info.qrVisible && info.qrBottom !== null ? info.qrBottom : info.taglineBottom;
          if (info.socialTop === null || info.socialTop < lowerBound - 1) {
            failures.push(`${tag}: 社交图标未位于二维码/副标语下方 (socialTop=${info.socialTop}, lowerBound=${lowerBound})`);
          }
          if (info.socialLeft === null || Math.abs(info.socialLeft - info.taglineLeft) > 2) {
            failures.push(`${tag}: 社交图标未与副标语左对齐 (socialLeft=${info.socialLeft}, taglineLeft=${info.taglineLeft})`);
          }
          if (vp.width >= 900 && info.socialRight !== null && info.socialRight > info.navLeft + 1) {
            failures.push(`${tag}: 社交图标区域侵入右侧导航列 (socialRight=${info.socialRight}, navLeft=${info.navLeft})`);
          }
          for (const link of info.socialLinks) {
            if (!/^https?:\/\//i.test(link.href)) {
              failures.push(`${tag}: 非法协议未被过滤 href=${link.href}`);
            }
            if (link.target !== "_blank" || link.rel !== "noopener noreferrer") {
              failures.push(`${tag}: 外链属性不安全 target=${link.target} rel=${link.rel}`);
            }
            if (!link.ariaLabel || !link.title || !link.hasSvg) {
              failures.push(`${tag}: 社交图标无障碍属性或 SVG 缺失 (${JSON.stringify(link)})`);
            }
          }
        }

        if (opts.outDir) {
          const shouldShoot =
            (theme === "light" && vp.width === 1440 && (sc.shotTag === "c3-qr2-s4" || sc.shotTag === "c5-qr2-s6")) ||
            (theme === "dark" && vp.width === 1440 && sc.shotTag === "c5-qr2-s6") ||
            (theme === "light" && vp.width === 390 && sc.shotTag === "c5-qr2-s6");
          if (shouldShoot) {
            const shotName = `v154-footer-${sc.shotTag}-${vp.width}-${theme}.png`;
            await page.screenshot({ path: path.join(opts.outDir, shotName), fullPage: false });
          }
        }
      }

      await ctx.close();
    }
  }

  return { records, failures };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.outDir) {
    fs.mkdirSync(opts.outDir, { recursive: true });
  }

  let serverInfo = null;
  const baseUrl = opts.baseUrl || (serverInfo = await startStaticServer(WEB_DIST)).url;
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" && fs.existsSync(SYSTEM_CHROME)
      ? { executablePath: SYSTEM_CHROME }
      : {}),
  });

  try {
    const leads = await runLeadWidthSuite(browser, baseUrl, opts);
    const footer = await runFooterSocialSuite(browser, baseUrl, opts);
    const failures = [...leads.failures, ...footer.failures];

    const summary = {
      baseUrl,
      leadCases: leads.leadRecords.length,
      footerCases: footer.records.length,
      failureCount: failures.length,
    };
    console.log(JSON.stringify({ summary, leadRecords: leads.leadRecords, failures }, null, 2));

    assert.equal(
      failures.length,
      0,
      `v1.5.4 回归断言失败 (${failures.length} 项):\n- ${failures.slice(0, 30).join("\n- ")}`,
    );
  } finally {
    await browser.close();
    if (serverInfo?.server) {
      await new Promise((resolve) => serverInfo.server.close(resolve));
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
