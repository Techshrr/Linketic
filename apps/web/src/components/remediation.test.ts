import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const COMPONENTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(COMPONENTS_DIR, "../..");
const SRC_ROOT = path.resolve(COMPONENTS_DIR, "..");

// 即时转译本地 TSX 与占位外部依赖，直接验证 HomeGoogleOneTap / AbuseForm 导出的真实逻辑函数
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@linketic/ui") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const Alert=()=>null;export const Button=()=>null;export const CopyField=()=>null;export const Field=()=>null;export const Icon=()=>null;export const Select=()=>null;export const StatusBadge=()=>null;export const TextArea=()=>null;export const TextInput=()=>null;export const X=()=>null;export const isGoogleOneTapPageEnabled=()=>false;export const isOneTapSuppressed=()=>false;export const setOneTapSuppressCookie=()=>{};",
      };
    }
    if (specifier === "react-dom") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const createPortal=(node)=>node;",
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      const base = path.resolve(path.dirname(parentPath), specifier);
      if (base.startsWith(SRC_ROOT) && !path.extname(base)) {
        for (const ext of [".ts", ".tsx"]) {
          const candidate = `${base}${ext}`;
          if (fs.existsSync(candidate)) {
            return { shortCircuit: true, url: pathToFileURL(candidate).href };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && (url.endsWith(".tsx") || url.endsWith(".ts"))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(SRC_ROOT)) {
        const raw = fs.readFileSync(filePath, "utf8");
        const out = ts.transpileModule(raw, {
          fileName: filePath,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
            verbatimModuleSyntax: true,
          },
        });
        return { shortCircuit: true, format: "module", source: out.outputText };
      }
    }
    return nextLoad(url, context);
  },
});

const readWebFile = (rel: string): string =>
  fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

const oneTapMod = (await import("./HomeGoogleOneTap.tsx")) as typeof import("./HomeGoogleOneTap");
const abuseMod = (await import("./AbuseForm.tsx")) as typeof import("./AbuseForm");

test("HomeGoogleOneTap credential_returned 不清空活动事务，user_cancel/skipped 正常清空", () => {
  assert.equal(
    oneTapMod.shouldClearOneTapTransaction({
      isDismissedMoment: () => true,
      getDismissedReason: () => "credential_returned",
    }),
    false,
  );
  assert.equal(
    oneTapMod.shouldClearOneTapTransaction({
      isDismissedMoment: () => true,
      getDismissedReason: () => "user_cancel",
    }),
    true,
  );
  assert.equal(
    oneTapMod.shouldClearOneTapTransaction({
      isDismissedMoment: () => true,
    }),
    true,
  );
  assert.equal(
    oneTapMod.shouldClearOneTapTransaction({
      isSkippedMoment: () => true,
    }),
    true,
  );
  assert.equal(oneTapMod.shouldClearOneTapTransaction({}), false);

  const src = readWebFile("src/components/HomeGoogleOneTap.tsx");
  assert.match(src, /createPortal\(/);
  assert.match(src, /document\.body/);
  assert.match(src, /tx\.consumed/);
});

test("AbuseForm 状态映射补齐 received / investigating / closed 且未知状态不拼接英文", () => {
  assert.deepEqual(abuseMod.mapReportState("received"), {
    label: "已受理 · 待核查",
    tone: "warn",
    icon: "pending",
  });
  assert.deepEqual(abuseMod.mapReportState("investigating"), {
    label: "审核处理中",
    tone: "brand",
    icon: "info",
  });
  assert.deepEqual(abuseMod.mapReportState("closed"), {
    label: "已办结",
    tone: "neutral",
    icon: "info",
  });
  assert.deepEqual(abuseMod.mapReportState("dismissed"), {
    label: "已办结（未见违规）",
    tone: "neutral",
    icon: "info",
  });
  assert.deepEqual(abuseMod.mapReportState("unexpected_raw_state"), {
    label: "处理中",
    tone: "neutral",
    icon: "pending",
  });

  const src = readWebFile("src/components/AbuseForm.tsx");
  assert.equal(src.includes("CaptchaWidget"), false);
  assert.equal(src.includes("sandbox-bezel"), false);
});

test("PricingCalculator 提交 plan-intents 前拉取 bootstrap CSRF 并使用 layoutEffect 防闪烁", () => {
  const src = readWebFile("src/components/PricingCalculator.tsx");
  assert.match(src, /\/api\/v1\/auth\/bootstrap/);
  assert.match(src, /credentials:\s*"include"/);
  assert.match(src, /"X-CSRF-Token":\s*csrf/);
  assert.match(src, /"Idempotency-Key":\s*generateIdempotencyKey\(\)/);
  assert.match(src, /useIsomorphicLayoutEffect/);
  assert.match(src, /session\.authenticated \|\| \(hinted && !loaded\)/);
});

test("官网双层边框清除、死样式清理、示例契约与交互细节校验", () => {
  const sandboxSrc = readWebFile("src/components/ProductSandbox.tsx");
  assert.equal(sandboxSrc.includes("sandbox-bezel"), false);
  assert.match(sandboxSrc, /TEXT_FORMAT_LABELS\[textFormat\]/);

  const composerSrc = readWebFile("src/components/HomeComposer.tsx");
  assert.equal(composerSrc.includes("composer-frame"), false);
  assert.match(composerSrc, /hasBioChange/);

  const devAstro = readWebFile("src/pages/solutions/developers.astro");
  assert.match(
    devAstro,
    /\{"domain_id":"<DOMAIN_ID>","resource_type":"url","target_url":"https:\/\/example\.com\/release"\}/,
  );

  const showcaseSrc = readWebFile("src/components/HomeFeatureShowcase.tsx");
  // 确认 <button role="tab"> 内不再嵌套 <a>
  const buttonMatches = showcaseSrc.match(/<button[\s\S]*?<\/button>/g) ?? [];
  assert.ok(buttonMatches.length > 0);
  for (const btn of buttonMatches) {
    assert.equal(btn.includes("<a"), false);
  }

  const promoSrc = readWebFile("src/components/PromoLanding.tsx");
  assert.match(promoSrc, /className="promo-countdown-band" aria-live="off"/);
  assert.match(promoSrc, /const endedLocally = Boolean\(promo\?\.ends_at && nowMs >= Date\.parse\(promo\.ends_at\)\)/);

  const promoStatusCss = readWebFile("src/styles/promo-status.css");
  const subRule = promoStatusCss.match(/\.status-row-sub\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(subRule, /overflow-wrap:\s*anywhere/);
  assert.equal(subRule.includes("text-overflow: ellipsis"), false);
  assert.equal(subRule.includes("white-space: nowrap"), false);

  const baseLayout = readWebFile("src/layouts/BaseLayout.astro");
  assert.match(baseLayout, /data-theme-locked/);
  assert.match(baseLayout, /lk-theme-lock-noflash/);
  assert.match(baseLayout, /lk-brand-fallback--forced/);
  assert.match(baseLayout, /link\.setAttribute\("href", "\/favicon\.svg"\)/);
  assert.match(baseLayout, /link\.setAttribute\("type", "image\/svg\+xml"\)/);
  assert.match(baseLayout, /DEFAULT_FOOTER_TAGLINE/);
  assert.match(baseLayout, /applyFooterQrCodes\(\)/);

  const headerSrc = readWebFile("src/components/SiteHeader.tsx");
  assert.match(headerSrc, /meta\?\.site_chrome\?\.header_nav \?\? meta\?\.header_nav/);
  assert.match(headerSrc, /authoritative \? \{ \.\.\.nextAssets \} : \{ \.\.\.prevAssets, \.\.\.nextAssets \}/);
  assert.match(headerSrc, /syncThemeLockAttr/);

  const helpSrc = readWebFile("src/components/HelpSearch.tsx");
  assert.match(helpSrc, /prefers-reduced-motion: reduce/);
  assert.match(helpSrc, /section\.hidden = false/);

  const siteCss = readWebFile("src/styles/site.css");
  assert.equal(siteCss.includes(".sandbox-bezel"), false);
  assert.equal(siteCss.includes(".composer-frame"), false);
  assert.equal(siteCss.includes(".changelog-item"), false);
  assert.equal(siteCss.includes(".promo-hero-card"), false);
  assert.equal(siteCss.includes(".gatus-grid"), false);
  assert.match(siteCss, /\.gatus-card\s*\{/);
});
