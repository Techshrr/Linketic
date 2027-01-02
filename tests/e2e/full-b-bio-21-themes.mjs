import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

const THEMES = [
  "minimal_light",
  "carbon_dark",
  "emerald_glow",
  "glass_frost",
  "editorial_serif",
  "bento_grid",
  "neo_brutal",
  "sunset_mesh",
  "paper_note",
  "gallery_frame",
  "business_card",
  "podcast_show",
  "product_catalog",
  "photo_book",
  "reading_list",
  "event_schedule",
  "resume_sheet",
  "music_album",
  "works_index",
  "club_notice",
  "travel_journal",
];

const SNAPSHOT_DIR = process.env.BIO_SNAPSHOT_OUT_DIR;
const SCREENSHOT_DIR = process.env.BIO_SCREENSHOT_DIR || path.resolve(process.cwd(), "scratch/bio-screenshots");
const REPORT_PATH = process.env.BIO_REPORT_JSON || path.join(SCREENSHOT_DIR, "report.json");

if (!SNAPSHOT_DIR || !fs.existsSync(SNAPSHOT_DIR)) {
  console.error("请通过 BIO_SNAPSHOT_OUT_DIR 指定由 Go 测试导出的 21 套 SSR HTML 目录。");
  process.exit(1);
}

function loadPlaywright() {
  const candidates = [
    path.resolve(process.cwd(), "package.json"),
    "D:\\Project\\www.linketic.com\\package.json",
  ];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    try {
      const req = createRequire(base);
      return req("@playwright/test");
    } catch {
      // 尝试下一个解析锚点
    }
  }
  throw new Error("未能定位 @playwright/test，请确认已安装依赖。");
}

async function main() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const { chromium } = loadPlaywright();

  const server = http.createServer((req, res) => {
    const reqUrl = (req.url || "/").split("?")[0];
    if (reqUrl === "/_lk/report") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("举报入口占位");
      return;
    }
    const themeId = reqUrl.replace(/^\/+|\/+$/g, "");
    const htmlPath = path.join(SNAPSHOT_DIR, `${themeId}.html`);
    if (!THEMES.includes(themeId) || !fs.existsSync(htmlPath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const html = fs.readFileSync(htmlPath, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ headless: true });
  const results = [];
  const signatures = new Map();

  try {
    for (const themeId of THEMES) {
      const entry = {
        theme: themeId,
        desktop: {},
        mobile: {},
        reducedMotionAnims: 0,
        consoleErrors: [],
        pageErrors: [],
        externalRequests: [],
        pass: true,
      };

      // 1. 桌面 1440x900
      const dCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const dPage = await dCtx.newPage();
      dPage.on("console", (msg) => {
        if (msg.type() === "error") entry.consoleErrors.push(msg.text());
      });
      dPage.on("pageerror", (err) => entry.pageErrors.push(String(err)));
      dPage.on("request", (req) => {
        const u = req.url();
        if (!u.startsWith(baseUrl) && !u.startsWith("data:")) {
          entry.externalRequests.push(u);
        }
      });

      await dPage.goto(`${baseUrl}/${themeId}`, { waitUntil: "domcontentloaded" });
      await dPage.waitForTimeout(80);

      // 键盘 Tab 聚焦检测
      await dPage.keyboard.press("Tab");
      const focusInfo = await dPage.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return { focused: false, outline: "none" };
        const st = getComputedStyle(el);
        return {
          focused: true,
          tag: el.tagName,
          outlineStyle: st.outlineStyle,
          outlineWidth: st.outlineWidth,
        };
      });

      const dMetrics = await dPage.evaluate(() => {
        const bodyStyle = getComputedStyle(document.body);
        const wrap = document.querySelector(".wrap");
        const wrapStyle = wrap ? getComputedStyle(wrap) : null;
        const header = document.querySelector("header");
        const headerStyle = header ? getComputedStyle(header) : null;
        const grid = document.querySelector(".grid");
        const gridStyle = grid ? getComputedStyle(grid) : null;
        const firstCard = document.querySelector(".card");
        const cardStyle = firstCard ? getComputedStyle(firstCard) : null;
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          hasH1: Boolean(document.querySelector("h1")?.textContent?.trim()),
          linkCount: document.querySelectorAll("a.card").length,
          cardCount: document.querySelectorAll(".card").length,
          hasScript: document.querySelectorAll("script").length > 0,
          hasIframe: document.querySelectorAll("iframe").length > 0,
          hasTrailingArrow: document.body.innerText.includes("→"),
          signature: [
            bodyStyle.backgroundColor,
            bodyStyle.backgroundImage.slice(0, 60),
            bodyStyle.fontFamily.split(",")[0],
            wrapStyle?.maxWidth,
            wrapStyle?.paddingLeft,
            wrapStyle?.borderLeftWidth,
            header?.className,
            headerStyle?.backgroundColor,
            headerStyle?.borderBottomWidth,
            headerStyle?.display,
            gridStyle?.gridTemplateColumns,
            gridStyle?.paddingLeft,
            cardStyle?.borderRadius,
            cardStyle?.borderWidth,
            cardStyle?.boxShadow,
            cardStyle?.flexDirection,
            cardStyle?.display,
          ].join("|"),
        };
      });

      entry.desktop = { ...dMetrics, focusInfo };
      await dPage.screenshot({
        path: path.join(SCREENSHOT_DIR, `${themeId}-desktop.png`),
        fullPage: true,
      });
      await dCtx.close();

      // 2. 移动 390x844
      const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const mPage = await mCtx.newPage();
      await mPage.goto(`${baseUrl}/${themeId}`, { waitUntil: "domcontentloaded" });
      await mPage.waitForTimeout(80);
      const mMetrics = await mPage.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        gridColumns: getComputedStyle(document.querySelector(".grid")).gridTemplateColumns,
      }));
      entry.mobile = mMetrics;
      await mPage.screenshot({
        path: path.join(SCREENSHOT_DIR, `${themeId}-mobile.png`),
        fullPage: true,
      });
      await mCtx.close();

      // 3. reduced-motion 检查
      const rCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        reducedMotion: "reduce",
      });
      const rPage = await rCtx.newPage();
      await rPage.goto(`${baseUrl}/${themeId}`, { waitUntil: "domcontentloaded" });
      await rPage.waitForTimeout(50);
      entry.reducedMotionAnims = await rPage.evaluate(
        () => document.getAnimations().filter((a) => a.playState === "running").length,
      );
      await rCtx.close();

      const dup = signatures.get(dMetrics.signature);
      if (dup) {
        entry.duplicateSignatureWith = dup;
        entry.pass = false;
      } else {
        signatures.set(dMetrics.signature, themeId);
      }
      if (
        dMetrics.overflowX ||
        mMetrics.overflowX ||
        dMetrics.hasScript ||
        dMetrics.hasIframe ||
        dMetrics.hasTrailingArrow ||
        !dMetrics.hasH1 ||
        entry.consoleErrors.length > 0 ||
        entry.pageErrors.length > 0 ||
        entry.externalRequests.length > 0 ||
        entry.reducedMotionAnims > 0 ||
        !focusInfo.focused ||
        focusInfo.outlineStyle === "none" ||
        focusInfo.outlineWidth === "0px"
      ) {
        entry.pass = false;
      }
      results.push(entry);
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  const report = {
    generatedAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    results,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");

  for (const r of results) {
    console.log(
      `${r.pass ? "PASS" : "FAIL"} ${r.theme} | desktopOverflow=${r.desktop.overflowX} mobileOverflow=${r.mobile.overflowX} focus=${r.desktop.focusInfo.outlineWidth}/${r.desktop.focusInfo.outlineStyle} anims=${r.reducedMotionAnims} extReq=${r.externalRequests.length}${r.duplicateSignatureWith ? ` DUP=${r.duplicateSignatureWith}` : ""}`,
    );
  }
  console.log(`汇总：${report.passed}/${report.total} 通过，报告已写入 ${REPORT_PATH}`);
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
