#!/usr/bin/env node
/**
 * Linketic v1.5.3 定价页月/年付切换零跳动 + 官网页脚布局回归测试
 *
 * 运行方式：
 *   node tests/e2e/v153-pricing-footer.mjs
 *   node tests/e2e/v153-pricing-footer.mjs --base-url http://127.0.0.1:4321 --out-dir ./artifacts
 *   node tests/e2e/v153-pricing-footer.mjs --report-only --pricing-only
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

function parseArgs(argv) {
  const opts = {
    baseUrl: null,
    outDir: null,
    reportOnly: false,
    pricingOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report-only") {
      opts.reportOnly = true;
    } else if (arg === "--pricing-only") {
      opts.pricingOnly = true;
    } else if (arg.startsWith("--base-url=")) {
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
  <rect x="76" y="20" width="12" height="12" fill="#111113"/>
  <rect x="92" y="36" width="12" height="12" fill="#111113"/>
  <rect x="76" y="52" width="28" height="12" fill="${accent}"/>
  <rect x="20" y="76" width="16" height="16" fill="#111113"/>
  <rect x="44" y="76" width="20" height="12" fill="#111113"/>
  <rect x="76" y="76" width="24" height="24" fill="#111113"/>
  <rect x="108" y="76" width="16" height="16" fill="${accent}"/>
  <rect x="132" y="76" width="28" height="12" fill="#111113"/>
  <rect x="76" y="112" width="16" height="16" fill="#111113"/>
  <rect x="100" y="120" width="24" height="16" fill="#111113"/>
  <rect x="132" y="108" width="24" height="24" fill="#111113"/>
  <rect x="76" y="140" width="32" height="16" fill="${accent}"/>
  <rect x="120" y="144" width="40" height="16" fill="#111113"/>
  <text x="88" y="170" text-anchor="middle" font-size="9" font-family="sans-serif" fill="#52525b">${label}</text>
</svg>`;
}

const PROMO_PLANS = [
  {
    id: "plan_free",
    tier: "free",
    revision: 2,
    prices: { CNY: { month: 0, year: 0 }, USD: { month: 0, year: 0 } },
    limits: {},
  },
  {
    id: "plan_lite",
    tier: "lite",
    revision: 2,
    // 零折扣档位：年付仅 1 行，月付 1 行，用于覆盖无划线价分支
    prices: { CNY: { month: 2900, year: 34800 }, USD: { month: 490, year: 5880 } },
    limits: {},
  },
  {
    id: "plan_pro",
    tier: "pro",
    revision: 2,
    // 多位数优惠金额
    prices: { CNY: { month: 39900, year: 358800 }, USD: { month: 5900, year: 53100 } },
    limits: {},
  },
  {
    id: "plan_business",
    tier: "business",
    revision: 2,
    // 超长活动金额与多位数立省文案
    prices: {
      CNY: { month: 19999900, year: 189999000 },
      USD: { month: 2999900, year: 28499000 },
    },
    limits: {},
  },
  {
    id: "plan_enterprise",
    tier: "enterprise",
    revision: 2,
    limits: {},
  },
];

const VIEWPORTS = [
  { width: 1440, height: 900, label: "1440x900" },
  { width: 1363, height: 900, label: "1363x900" },
  { width: 1280, height: 900, label: "1280x900" },
  { width: 1101, height: 900, label: "1101x900" },
  { width: 1100, height: 900, label: "1100x900" },
  { width: 768, height: 900, label: "768x900" },
  { width: 390, height: 844, label: "390x844" },
  { width: 320, height: 844, label: "320x844" },
];

const CURRENCIES = ["CNY", "USD"];
const PRICE_MODES = ["normal", "promo"];
const THEMES = ["light", "dark"];

function jsonReply(route, status, body) {
  return route.fulfill({
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(body),
  });
}

async function setupRoutes(page, { priceMode = "normal", qrCount = 0 } = {}) {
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
    if (p === "/api/v1/plans") {
      if (priceMode === "promo") {
        return jsonReply(route, 200, { items: PROMO_PLANS });
      }
      return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    }
    if (p === "/api/v1/meta") {
      return jsonReply(route, 200, {
        brand_name: "Linketic",
        subtitle: "一个链接，分享网址、文件、文本和主页。",
        site_mode: "live",
        brand_assets: brandAssets,
        site_chrome: {
          footer: {
            tagline: "一个链接，分享网址、文件、文本和主页。",
            show_status_badge: false,
            copyright_text: "© Linketic",
            qr_codes: qrItems,
          },
        },
      });
    }
    if (p === "/api/v1/seo") {
      return jsonReply(route, 200, {});
    }
    if (p === "/api/v1/auth/bootstrap") {
      return jsonReply(route, 200, { authenticated: false });
    }
    return jsonReply(route, 200, { items: [] });
  });
}

async function applyTheme(context, theme) {
  await context.addInitScript((nextTheme) => {
    try {
      localStorage.setItem("linketic-theme", nextTheme);
    } catch {
      // 忽略存储限制
    }
    document.cookie = `lk_theme=${nextTheme}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }, theme);
}

async function waitForSettled(page) {
  await page.waitForTimeout(260);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
}

async function measurePricing(page) {
  return page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll(".pricing-grid > .plan-card"));
    const measurements = cards.map((card, idx) => {
      const cardRect = card.getBoundingClientRect();
      const meta = card.querySelector(".plan-price-meta");
      const activeLayer = card.querySelector(".plan-price-meta-layer.is-active") || meta;
      const ctaWrap = card.querySelector(".plan-cta-wrap");
      const ctaBtn = card.querySelector(".plan-cta-wrap button");
      const featuresWrap = card.querySelector(".plan-features-wrap");
      const priceEl = card.querySelector(".plan-price");
      const priceRow = card.querySelector(".plan-price-row");
      const tierName = card.querySelector(".plan-name")?.textContent?.trim() || `#${idx}`;

      const metaRect = meta?.getBoundingClientRect();
      const ctaWrapRect = ctaWrap?.getBoundingClientRect();
      const ctaBtnRect = ctaBtn?.getBoundingClientRect();
      const featuresRect = featuresWrap?.getBoundingClientRect();
      const priceFontSize = priceEl ? parseFloat(getComputedStyle(priceEl).fontSize) : 0;

      const metaBottomRel = metaRect ? metaRect.bottom - cardRect.top : 0;
      const ctaWrapTopRel = ctaWrapRect ? ctaWrapRect.top - cardRect.top : 0;
      const ctaWrapBottomRel = ctaWrapRect ? ctaWrapRect.bottom - cardRect.top : 0;
      const ctaBtnTopRel = ctaBtnRect ? ctaBtnRect.top - cardRect.top : 0;
      const featuresTopRel = featuresRect ? featuresRect.top - cardRect.top : 0;

      return {
        idx,
        tier: tierName,
        priceText: priceEl?.textContent?.trim() || "",
        priceFontSize: Number(priceFontSize.toFixed(2)),
        metaHeight: metaRect ? Number(metaRect.height.toFixed(2)) : 0,
        metaBottomRel: Number(metaBottomRel.toFixed(2)),
        ctaWrapTopRel: Number(ctaWrapTopRel.toFixed(2)),
        ctaWrapBottomRel: Number(ctaWrapBottomRel.toFixed(2)),
        ctaBtnTopRel: Number(ctaBtnTopRel.toFixed(2)),
        featuresTopRel: Number(featuresTopRel.toFixed(2)),
        metaClippedY: meta ? meta.scrollHeight > meta.clientHeight + 1.5 : false,
        metaClippedX: meta ? meta.scrollWidth > meta.clientWidth + 1.5 : false,
        activeLayerClippedX: activeLayer
          ? activeLayer.scrollWidth > activeLayer.clientWidth + 1.5
          : false,
        priceRowClippedX: priceRow ? priceRow.scrollWidth > priceRow.clientWidth + 1.5 : false,
        cardClippedX: card.scrollWidth > card.clientWidth + 1.5,
        overlapMetaCta: metaRect && ctaWrapRect ? metaRect.bottom > ctaWrapRect.top + 0.5 : false,
        overlapCtaFeatures:
          ctaWrapRect && featuresRect ? ctaWrapRect.bottom > featuresRect.top + 0.5 : false,
      };
    });

    const zoomVal = parseFloat(getComputedStyle(document.documentElement).zoom || "1") || 1;
    const docScrollWidth = document.documentElement.scrollWidth;
    const winInnerWidth = window.innerWidth;
    return {
      cards: measurements,
      docScrollWidth: Number(docScrollWidth.toFixed(2)),
      winInnerWidth: Number(winInnerWidth.toFixed(2)),
      zoom: zoomVal,
      pageOverflowX: docScrollWidth > winInnerWidth + 1,
    };
  });
}

function maxSpread(values) {
  if (values.length <= 1) return 0;
  return Number((Math.max(...values) - Math.min(...values)).toFixed(2));
}

function evaluatePricingState({
  label,
  viewportWidth,
  stateName,
  snap,
  failures,
  checkFontSize = false,
}) {
  if (snap.cards.length !== 4) {
    failures.push(`${label} [${stateName}]: 预期 4 张套餐卡，实际 ${snap.cards.length}`);
    return;
  }

  if (snap.pageOverflowX) {
    failures.push(
      `${label} [${stateName}]: 出现横向溢出 scrollWidth=${snap.docScrollWidth} > innerWidth=${snap.winInnerWidth}`,
    );
  }

  // 同行对齐误差 <= 1 CSS px
  const rowGroups =
    viewportWidth >= 1101
      ? [[0, 1, 2, 3]]
      : viewportWidth >= 640
        ? [
            [0, 1],
            [2, 3],
          ]
        : [];
  for (const group of rowGroups) {
    const ctaSpread = maxSpread(group.map((i) => snap.cards[i].ctaBtnTopRel));
    const featSpread = maxSpread(group.map((i) => snap.cards[i].featuresTopRel));
    if (ctaSpread > 1) {
      failures.push(
        `${label} [${stateName}]: 行 [${group.join(",")}] 按钮顶边对齐偏差 ${ctaSpread}px > 1px`,
      );
    }
    if (featSpread > 1) {
      failures.push(
        `${label} [${stateName}]: 行 [${group.join(",")}] 权益列表顶边对齐偏差 ${featSpread}px > 1px`,
      );
    }
  }

  for (const c of snap.cards) {
    if (c.overlapMetaCta) {
      failures.push(
        `${label} [${stateName}] ${c.tier}: price-meta 底(${c.metaBottomRel}) 与 cta-wrap 顶(${c.ctaWrapTopRel}) 重叠`,
      );
    }
    if (c.overlapCtaFeatures) {
      failures.push(
        `${label} [${stateName}] ${c.tier}: cta-wrap 底(${c.ctaWrapBottomRel}) 与 features-wrap 顶(${c.featuresTopRel}) 重叠`,
      );
    }
    if (c.metaClippedY) {
      failures.push(`${label} [${stateName}] ${c.tier}: price-meta 发生纵向裁切`);
    }
    if (c.metaClippedX || c.activeLayerClippedX || c.priceRowClippedX || c.cardClippedX) {
      failures.push(
        `${label} [${stateName}] ${c.tier}: 卡片内部出现横向裁切/溢出 (metaX=${c.metaClippedX}, layerX=${c.activeLayerClippedX}, rowX=${c.priceRowClippedX}, cardX=${c.cardClippedX})`,
      );
    }
    if (checkFontSize && Math.abs(c.priceFontSize - 32) > 0.5) {
      failures.push(
        `${label} [${stateName}] ${c.tier}: 标准 1440px 下价格字号 ${c.priceFontSize}px != 32px`,
      );
    }
  }
}

async function clickToggle(page, name) {
  const btn = page.getByRole("button", { name: new RegExp(`^${name}`) }).first();
  await btn.click();
  await waitForSettled(page);
}

async function ensureCycle(page, targetName) {
  const btn = page.getByRole("button", { name: new RegExp(`^${targetName}`) }).first();
  const pressed = await btn.getAttribute("aria-pressed");
  if (pressed !== "true") {
    await btn.click();
    await waitForSettled(page);
  }
}

async function ensureCurrency(page, currency) {
  const label = currency === "CNY" ? "人民币 CNY" : "美元 USD";
  const btn = page.getByRole("button", { name: label }).first();
  const pressed = await btn.getAttribute("aria-pressed");
  if (pressed !== "true") {
    await btn.click();
    await waitForSettled(page);
  }
}

async function capturePricingShot(page, outDir, fileName) {
  if (!outDir) return;
  await page.evaluate(() => {
    const el = document.querySelector(".pricing-controls") || document.querySelector(".pricing-grid");
    if (el) el.scrollIntoView({ block: "start", behavior: "instant" });
    window.scrollBy(0, -84);
  });
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(outDir, fileName), fullPage: false });
}

async function runPricingSuite(browser, baseUrl, opts) {
  const records = [];
  const failures = [];
  const shotsTaken = new Set();

  for (const theme of THEMES) {
    for (const priceMode of PRICE_MODES) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await applyTheme(ctx, theme);
      const page = await ctx.newPage();
      await setupRoutes(page, { priceMode, qrCount: 0 });
      await page.goto(`${baseUrl}/pricing`, { waitUntil: "networkidle" });
      await page.waitForSelector(".pricing-grid > .plan-card");
      if (priceMode === "promo") {
        await page.waitForFunction(() =>
          document.body.textContent?.includes("199,999"),
        );
      }
      await waitForSettled(page);

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await waitForSettled(page);

        for (const currency of CURRENCIES) {
          const label = `${theme}/${priceMode}/${vp.label}/${currency}`;
          await ensureCurrency(page, currency);
          await ensureCycle(page, "年付");

          const beforeYear = await measurePricing(page);
          await clickToggle(page, "月付");
          const afterMonth = await measurePricing(page);
          await clickToggle(page, "年付");
          const backYear = await measurePricing(page);

          const isStd1440 = vp.width === 1440 && priceMode === "normal" && currency === "CNY";
          evaluatePricingState({
            label,
            viewportWidth: vp.width,
            stateName: "year",
            snap: beforeYear,
            failures,
            checkFontSize: isStd1440,
          });
          evaluatePricingState({
            label,
            viewportWidth: vp.width,
            stateName: "month",
            snap: afterMonth,
            failures,
            checkFontSize: isStd1440,
          });
          evaluatePricingState({
            label,
            viewportWidth: vp.width,
            stateName: "backYear",
            snap: backYear,
            failures,
          });

          const cardDeltas = beforeYear.cards.map((yCard, idx) => {
            const mCard = afterMonth.cards[idx];
            const bCard = backYear.cards[idx];
            const ctaDeltaYM = mCard ? Number((mCard.ctaBtnTopRel - yCard.ctaBtnTopRel).toFixed(2)) : 0;
            const featDeltaYM = mCard
              ? Number((mCard.featuresTopRel - yCard.featuresTopRel).toFixed(2))
              : 0;
            const ctaDeltaYB = bCard ? Number((bCard.ctaBtnTopRel - yCard.ctaBtnTopRel).toFixed(2)) : 0;
            const featDeltaYB = bCard
              ? Number((bCard.featuresTopRel - yCard.featuresTopRel).toFixed(2))
              : 0;

            if (Math.abs(ctaDeltaYM) > 1 || Math.abs(featDeltaYM) > 1) {
              failures.push(
                `${label} ${yCard.tier}: 年->月 跳动 cta=${ctaDeltaYM}px, features=${featDeltaYM}px`,
              );
            }
            if (Math.abs(ctaDeltaYB) > 1 || Math.abs(featDeltaYB) > 1) {
              failures.push(
                `${label} ${yCard.tier}: 年->月->年 回位偏差 cta=${ctaDeltaYB}px, features=${featDeltaYB}px`,
              );
            }
            return {
              tier: yCard.tier,
              yearCtaTop: yCard.ctaBtnTopRel,
              monthCtaTop: mCard?.ctaBtnTopRel ?? null,
              ctaDeltaYM,
              yearFeatTop: yCard.featuresTopRel,
              monthFeatTop: mCard?.featuresTopRel ?? null,
              featDeltaYM,
              ctaDeltaYB,
              featDeltaYB,
              metaH: yCard.metaHeight,
            };
          });

          const rowGroups =
            vp.width >= 1101
              ? [[0, 1, 2, 3]]
              : vp.width >= 640
                ? [
                    [0, 1],
                    [2, 3],
                  ]
                : [];
          const maxRowCtaSpreadYear = Math.max(
            0,
            ...rowGroups.map((g) => maxSpread(g.map((i) => beforeYear.cards[i].ctaBtnTopRel))),
          );
          const maxRowCtaSpreadMonth = Math.max(
            0,
            ...rowGroups.map((g) => maxSpread(g.map((i) => afterMonth.cards[i].ctaBtnTopRel))),
          );

          records.push({
            theme,
            priceMode,
            viewport: vp.label,
            currency,
            maxAbsCtaDeltaYM: Number(
              Math.max(...cardDeltas.map((d) => Math.abs(d.ctaDeltaYM))).toFixed(2),
            ),
            maxAbsFeatDeltaYM: Number(
              Math.max(...cardDeltas.map((d) => Math.abs(d.featDeltaYM))).toFixed(2),
            ),
            maxRowCtaSpreadYear,
            maxRowCtaSpreadMonth,
            overflowX:
              beforeYear.pageOverflowX || afterMonth.pageOverflowX || backYear.pageOverflowX,
            cards: cardDeltas,
          });

          // 关键截图采集（标准价格，CNY）
          if (opts.outDir && priceMode === "normal" && currency === "CNY") {
            if (vp.width === 1440 && (theme === "light" || theme === "dark")) {
              const yearShot = `pricing-1440-${theme}-year.png`;
              if (!shotsTaken.has(yearShot)) {
                await ensureCycle(page, "年付");
                await capturePricingShot(page, opts.outDir, yearShot);
                shotsTaken.add(yearShot);
              }
              const monthShot = `pricing-1440-${theme}-month.png`;
              if (!shotsTaken.has(monthShot)) {
                await ensureCycle(page, "月付");
                await capturePricingShot(page, opts.outDir, monthShot);
                shotsTaken.add(monthShot);
              }
            } else if (vp.width === 390 && theme === "light") {
              const mobileShot = "pricing-390-light-year.png";
              if (!shotsTaken.has(mobileShot)) {
                await ensureCycle(page, "年付");
                await capturePricingShot(page, opts.outDir, mobileShot);
                shotsTaken.add(mobileShot);
              }
            }
          }
        }
      }

      await ctx.close();
    }
  }

  // 200% 缩放仿真测试（长活动文案）：
  // 1) 模拟浏览器真实 200% 缩放后的 CSS 视口（1280x900@200% -> 640x450, dsf=2；1440x900@200% -> 720x450, dsf=2）
  // 2) 同时覆盖根字号 200%（1440x900 下 html { font-size: 200% }）
  const zoomRecords = [];
  const zoomScenarios = [
    { width: 640, height: 450, dsf: 2, fontScale: null, label: "1280x900-zoom200-effective640" },
    { width: 720, height: 450, dsf: 2, fontScale: null, label: "1440x900-zoom200-effective720" },
    { width: 1440, height: 900, dsf: 1, fontScale: "200%", label: "1440x900-rootfont200" },
  ];
  for (const vp of zoomScenarios) {
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.dsf,
    });
    await applyTheme(ctx, "light");
    const page = await ctx.newPage();
    await setupRoutes(page, { priceMode: "promo", qrCount: 0 });
    await page.goto(`${baseUrl}/pricing`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.body.textContent?.includes("199,999"));
    if (vp.fontScale) {
      await page.evaluate((fs) => {
        document.documentElement.style.fontSize = fs;
      }, vp.fontScale);
    }
    await waitForSettled(page);

    const effectiveWidth = vp.width;
    const beforeYear = await measurePricing(page);
    await clickToggle(page, "月付");
    const afterMonth = await measurePricing(page);
    await clickToggle(page, "年付");
    const backYear = await measurePricing(page);

    evaluatePricingState({
      label: `zoom/${vp.label}`,
      viewportWidth: effectiveWidth,
      stateName: "year",
      snap: beforeYear,
      failures,
    });
    evaluatePricingState({
      label: `zoom/${vp.label}`,
      viewportWidth: effectiveWidth,
      stateName: "month",
      snap: afterMonth,
      failures,
    });

    const maxDelta = Math.max(
      ...beforeYear.cards.map((y, idx) =>
        Math.max(
          Math.abs((afterMonth.cards[idx]?.ctaBtnTopRel ?? y.ctaBtnTopRel) - y.ctaBtnTopRel),
          Math.abs((afterMonth.cards[idx]?.featuresTopRel ?? y.featuresTopRel) - y.featuresTopRel),
          Math.abs((backYear.cards[idx]?.ctaBtnTopRel ?? y.ctaBtnTopRel) - y.ctaBtnTopRel),
        ),
      ),
    );
    if (maxDelta > 1) {
      failures.push(`zoom/${vp.label}: 切换跳动 ${maxDelta.toFixed(2)}px > 1px`);
    }
    zoomRecords.push({
      viewport: vp.label,
      effectiveWidth,
      maxDelta: Number(maxDelta.toFixed(2)),
      overflowX: beforeYear.pageOverflowX || afterMonth.pageOverflowX,
    });
    await ctx.close();
  }

  return { records, zoomRecords, failures };
}

async function runFooterSuite(browser, baseUrl, opts) {
  const failures = [];
  const footerRecords = [];
  const viewports = [
    { width: 1440, height: 900, label: "1440x900" },
    { width: 768, height: 900, label: "768x900" },
    { width: 390, height: 844, label: "390x844" },
    { width: 320, height: 844, label: "320x844" },
  ];

  for (const qrCount of [0, 1, 2]) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await applyTheme(ctx, "light");
    const page = await ctx.newPage();
    await setupRoutes(page, { priceMode: "normal", qrCount });
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
    await page.waitForTimeout(350);

    if (qrCount > 0) {
      // 页脚二维码图片设置了 loading="lazy"，须先滚动至页脚视口触发加载
      await page.evaluate(() => {
        const footer = document.querySelector(".site-footer");
        if (footer) footer.scrollIntoView({ block: "end", behavior: "instant" });
      });
      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll(".site-footer-qr-card").length === expected &&
          Array.from(document.querySelectorAll(".site-footer-qr-img")).every(
            (img) => img.complete && img.naturalWidth > 0,
          ),
        qrCount,
      );
    }

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await waitForSettled(page);

      const info = await page.evaluate(() => {
        const footerMain = document.querySelector(".site-footer-main");
        const brandCol = document.querySelector(".site-footer-brand-col");
        const tagline = document.querySelector("[data-footer-tagline]");
        const qrGroup = document.querySelector("[data-footer-qr-group]");
        const statusDupCount = document.querySelectorAll(
          ".site-footer-status, [data-footer-status]",
        ).length;
        const navStatusLink = document.querySelector('.site-footer-nav-grid a[href="/status"]');
        const navStatusVisible = Boolean(
          navStatusLink && navStatusLink.getBoundingClientRect().height > 0,
        );
        const navGrid = document.querySelector(".site-footer-nav-grid");
        const mainCols = footerMain
          ? getComputedStyle(footerMain).gridTemplateColumns.trim().split(/\s+/).filter(Boolean)
              .length
          : 0;
        const qrCards = Array.from(document.querySelectorAll(".site-footer-qr-card")).map((el) => {
          const r = el.getBoundingClientRect();
          const img = el.querySelector("img");
          return {
            top: Number(r.top.toFixed(2)),
            left: Number(r.left.toFixed(2)),
            right: Number(r.right.toFixed(2)),
            bottom: Number(r.bottom.toFixed(2)),
            naturalWidth: img?.naturalWidth ?? 0,
          };
        });
        const qrRect = qrGroup ? qrGroup.getBoundingClientRect() : null;
        const taglineRect = tagline ? tagline.getBoundingClientRect() : null;
        const navRect = navGrid ? navGrid.getBoundingClientRect() : null;
        return {
          statusDupCount,
          navStatusVisible,
          navStatusText: navStatusLink?.textContent?.trim() || "",
          mainCols,
          qrHidden: qrGroup ? qrGroup.hidden || getComputedStyle(qrGroup).display === "none" : true,
          qrInsideBrandCol: Boolean(brandCol && qrGroup && brandCol.contains(qrGroup)),
          qrTop: qrRect ? Number(qrRect.top.toFixed(2)) : null,
          qrLeft: qrRect ? Number(qrRect.left.toFixed(2)) : null,
          taglineBottom: taglineRect ? Number(taglineRect.bottom.toFixed(2)) : null,
          taglineLeft: taglineRect ? Number(taglineRect.left.toFixed(2)) : null,
          qrRight: qrRect ? Number(qrRect.right.toFixed(2)) : null,
          navLeft: navRect ? Number(navRect.left.toFixed(2)) : null,
          qrCards,
          docScrollWidth: document.documentElement.scrollWidth,
          winInnerWidth: window.innerWidth,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });

      footerRecords.push({ qrCount, viewport: vp.label, ...info });

      const tag = `footer/qr=${qrCount}/${vp.label}`;
      if (info.statusDupCount !== 0) {
        failures.push(`${tag}: 左侧重复服务状态按钮仍存在 (${info.statusDupCount})`);
      }
      if (!info.navStatusVisible) {
        failures.push(`${tag}: 右侧导航列 .site-footer-nav-grid a[href="/status"] 缺失或不可见`);
      }
      if (info.overflowX) {
        failures.push(
          `${tag}: 页面横向溢出 scrollWidth=${info.docScrollWidth} > innerWidth=${info.winInnerWidth}`,
        );
      }
      if (vp.width >= 900 && info.mainCols !== 2) {
        failures.push(`${tag}: 桌面端页脚主网格列数应为 2，实际为 ${info.mainCols}`);
      }
      if (!info.qrInsideBrandCol) {
        failures.push(`${tag}: [data-footer-qr-group] 不在 .site-footer-brand-col 内`);
      }
      if (qrCount === 0) {
        if (!info.qrHidden) failures.push(`${tag}: 0 张二维码时二维码容器应隐藏`);
      } else {
        if (info.qrHidden) failures.push(`${tag}: ${qrCount} 张二维码时容器不应隐藏`);
        if (info.qrCards.length !== qrCount) {
          failures.push(`${tag}: 预期渲染 ${qrCount} 张二维码，实际 ${info.qrCards.length}`);
        }
        if (info.qrTop === null || info.taglineBottom === null || info.qrTop < info.taglineBottom - 1) {
          failures.push(
            `${tag}: 二维码未位于副标语下方 (qrTop=${info.qrTop}, taglineBottom=${info.taglineBottom})`,
          );
        }
        if (
          info.qrLeft === null ||
          info.taglineLeft === null ||
          Math.abs(info.qrLeft - info.taglineLeft) > 2
        ) {
          failures.push(
            `${tag}: 二维码未与副标语左对齐 (qrLeft=${info.qrLeft}, taglineLeft=${info.taglineLeft})`,
          );
        }
        if (info.qrCards.some((c) => c.naturalWidth <= 0)) {
          failures.push(`${tag}: 存在未成功加载的二维码图片`);
        }
        if (qrCount === 2 && info.qrCards.length === 2) {
          const [c1, c2] = info.qrCards;
          if (Math.abs(c2.top - c1.top) > 2 || c2.left < c1.right - 1) {
            failures.push(`${tag}: 2 张二维码未并排显示 (c1=${JSON.stringify(c1)}, c2=${JSON.stringify(c2)})`);
          }
        }
        if (vp.width >= 900 && info.qrRight !== null && info.navLeft !== null && info.qrRight > info.navLeft + 1) {
          failures.push(`${tag}: 二维码区域侵入右侧导航列 (qrRight=${info.qrRight}, navLeft=${info.navLeft})`);
        }
      }

      if (opts.outDir) {
        const shouldShoot =
          vp.width === 1440 || (vp.width === 390 && qrCount === 2);
        if (shouldShoot) {
          await page.evaluate(() => {
            const footer = document.querySelector(".site-footer");
            if (footer) footer.scrollIntoView({ block: "end", behavior: "instant" });
          });
          await page.waitForTimeout(120);
          const shotName = `footer-${vp.width}-light-qr${qrCount}.png`;
          await page.screenshot({ path: path.join(opts.outDir, shotName), fullPage: false });
        }
      }
    }

    await ctx.close();
  }

  return { footerRecords, failures };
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
    const pricing = await runPricingSuite(browser, baseUrl, opts);
    const footer = opts.pricingOnly
      ? { footerRecords: [], failures: [] }
      : await runFooterSuite(browser, baseUrl, opts);

    const summary = {
      baseUrl,
      totalPricingCases: pricing.records.length,
      maxAbsCtaDeltaYM: Number(
        Math.max(0, ...pricing.records.map((r) => r.maxAbsCtaDeltaYM)).toFixed(2),
      ),
      maxAbsFeatDeltaYM: Number(
        Math.max(0, ...pricing.records.map((r) => r.maxAbsFeatDeltaYM)).toFixed(2),
      ),
      maxRowCtaSpreadYear: Number(
        Math.max(0, ...pricing.records.map((r) => r.maxRowCtaSpreadYear)).toFixed(2),
      ),
      maxRowCtaSpreadMonth: Number(
        Math.max(0, ...pricing.records.map((r) => r.maxRowCtaSpreadMonth)).toFixed(2),
      ),
      zoomChecks: pricing.zoomRecords,
      footerCases: footer.footerRecords.length,
      failureCount: pricing.failures.length + footer.failures.length,
    };

    const output = {
      summary,
      sampleDesktopNormal: pricing.records.filter(
        (r) =>
          r.theme === "light" &&
          r.priceMode === "normal" &&
          r.currency === "CNY" &&
          (r.viewport === "1440x900" || r.viewport === "1101x900" || r.viewport === "1100x900" || r.viewport === "390x844" || r.viewport === "320x844"),
      ),
      pricingRecords: pricing.records,
      footerRecords: footer.footerRecords,
      failures: [...pricing.failures, ...footer.failures],
    };

    console.log(JSON.stringify(output, null, 2));

    if (!opts.reportOnly) {
      assert.equal(
        output.failures.length,
        0,
        `回归断言失败 (${output.failures.length} 项):\n- ${output.failures.slice(0, 30).join("\n- ")}`,
      );
    }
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
