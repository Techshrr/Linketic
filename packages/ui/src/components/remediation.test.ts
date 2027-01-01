import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const COMPONENTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_ROOT = path.resolve(COMPONENTS_DIR, "../..");
const SRC_ROOT = path.resolve(COMPONENTS_DIR, "..");

// 使用仓库既有 typescript 在 Node 测试中即时转译本地 .ts / .tsx，零新增依赖
registerHooks({
  resolve(specifier, context, nextResolve) {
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

const readUiFile = (rel: string): string =>
  fs.readFileSync(path.join(UI_ROOT, rel), "utf8");

const fieldMod = (await import(new URL("./Field.tsx", import.meta.url).href)) as typeof import("./Field");
const codeBlockMod = (await import(new URL("./CodeBlock.tsx", import.meta.url).href)) as typeof import("./CodeBlock");
const dataTableMod = (await import(new URL("./DataTable.tsx", import.meta.url).href)) as typeof import("./DataTable");
const brandMarkMod = (await import(new URL("./BrandMark.tsx", import.meta.url).href)) as typeof import("./BrandMark");
const skeletonMod = (await import(new URL("./Skeleton.tsx", import.meta.url).href)) as typeof import("./Skeleton");

test("Field 直接传入子节点且含 error 时外层附加 lk-field-invalid", () => {
  const html = renderToStaticMarkup(
    React.createElement(fieldMod.Field, {
      label: "邮箱",
      error: "格式不正确",
      children: React.createElement("input", { type: "email" }),
    }),
  );
  assert.match(html, /class="lk-field lk-field-invalid"/);
  assert.match(html, /格式不正确/);
});

test("CodeBlock 复制成功文案不含多余 Unicode 勾号", () => {
  const src = readUiFile("src/components/CodeBlock.tsx");
  assert.equal(src.includes("已复制 ✓"), false);
  assert.match(src, /<span>已复制<\/span>/);
  const html = renderToStaticMarkup(
    React.createElement(codeBlockMod.CodeBlock, { code: "echo hi", language: "bash" }),
  );
  assert.match(html, /lk-codeblock-copy/);
});

test("DataTable loading 态渲染 TableSkeleton 骨架行而非单行 spinner", () => {
  const html = renderToStaticMarkup(
    React.createElement(dataTableMod.DataTable<{ id: string; name: string }>, {
      caption: "测试表",
      rows: [],
      columns: [
        { key: "name", header: "名称", render: (r) => r.name },
        { key: "id", header: "编号", render: (r) => r.id },
      ],
      loading: true,
    }),
  );
  assert.match(html, /lk-table-skeleton/);
  assert.equal(html.includes("lk-table-loading"), false);
});

test("BrandMark 初始 SSR 固定浅色主题且样式豁免 lk-brand-fallback--forced", () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      getAttribute(name: string) {
        return name === "data-theme" ? "dark" : null;
      },
    },
  };
  try {
    const html = renderToStaticMarkup(
      React.createElement(brandMarkMod.BrandMark, {
        brandName: "Linketic",
        logoLightUrl: "https://cdn.example.com/light.svg",
        logoDarkUrl: "https://cdn.example.com/dark.svg",
      }),
    );
    // SSR 初始主题固定 light，避免与深色客户端水合不一致
    assert.match(html, /src="https:\/\/cdn\.example\.com\/light\.svg"/);
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }

  const brandSrc = readUiFile("src/components/BrandMark.tsx");
  assert.match(brandSrc, /lk-brand-fallback--forced/);
  const ctxSrc = readUiFile("src/components/BrandAssetsContext.tsx");
  assert.match(ctxSrc, /useState<BrandThemeMode>\("light"\)/);
  const css = readUiFile("src/styles/components.css");
  assert.match(css, /html\[data-has-brand-logo="1"\] \.lk-brand-fallback:not\(\.lk-brand-fallback--forced\)/);
});

test("CaptchaWidget 移除灰底外框、统一标题与高度、容器宽度 compact 与待聚焦 ref", () => {
  const tsx = readUiFile("src/components/CaptchaWidget.tsx");
  const css = readUiFile("src/styles/components.css");

  assert.equal(tsx.includes("lk-captcha-surface"), false);
  assert.equal(css.includes(".lk-captcha-surface"), false);
  assert.equal(tsx.includes("providerStatusText"), false);
  assert.equal(tsx.includes("lk-captcha-status"), false);
  assert.equal(css.includes(".lk-captcha-status"), false);
  assert.equal(tsx.includes("安全校验"), false);

  assert.match(tsx, /lk-captcha-mount-wrap--hcaptcha/);
  assert.match(tsx, /lk-captcha-mount-wrap--recaptcha/);
  assert.match(tsx, /pendingFocusAfterRefreshRef/);
  assert.match(tsx, /container\?\.clientWidth/);
  assert.match(tsx, /<\s*310/);
  assert.match(tsx, /window\.innerWidth < 400/);

  assert.match(css, /\.lk-captcha-mount-wrap--hcaptcha,\s*\.lk-captcha-mount-wrap--recaptcha\s*\{\s*min-height:\s*78px;/);
  assert.match(css, /\.lk-captcha-mount-wrap--geetest\s*\{[\s\S]*?min-height:\s*44px;/);
  assert.match(css, /\.lk-captcha-mount-wrap--turnstile\s*\{[\s\S]*?min-height:\s*65px;/);
  assert.match(css, /\.lk-captcha-mount-wrap--geetest \.lk-captcha-loading-bar\s*\{\s*height:\s*44px;/);
  assert.match(css, /\.lk-captcha-mount-wrap--turnstile \.lk-captcha-loading-bar\s*\{\s*height:\s*65px;/);
  assert.match(css, /\.lk-captcha-mount-wrap--hcaptcha \.lk-captcha-loading-bar,\s*\.lk-captcha-mount-wrap--recaptcha \.lk-captcha-loading-bar\s*\{\s*height:\s*78px;/);
  assert.match(css, /\.lk-captcha\.lk-field-invalid \.lk-captcha-mount-wrap\s*\{[\s\S]*?border:\s*1px solid var\(--danger\);/);
});

test("Toast 改用 tokens.css 语义变量，消除硬编码 Slate 色值", () => {
  const css = readUiFile("src/styles/components.css");
  const start = css.indexOf(".lk-toaster {");
  const end = css.indexOf("@media (max-width: 639px) {\n  .lk-toaster {");
  const toastCss = css.slice(start, end > start ? end : start + 3000);
  assert.ok(toastCss.length > 100);
  assert.equal(toastCss.includes("rgba(15, 23, 42"), false);
  assert.equal(toastCss.includes("#f1f5f9"), false);
  assert.equal(toastCss.includes("#cbd5e1"), false);
  assert.equal(toastCss.includes("#18181b"), false);
  assert.match(toastCss, /var\(--surface-elevated\)/);
  assert.match(toastCss, /var\(--fg\)/);
  assert.match(toastCss, /var\(--muted\)/);
});

test("PageSkeleton dashboard 变体采用无框开放式台账，CaptchaSkeleton 输入框高 44px", () => {
  const dashHtml = renderToStaticMarkup(
    React.createElement(skeletonMod.PageSkeleton, { variant: "dashboard" }),
  );
  assert.match(dashHtml, /lk-ps-dash-split/);
  assert.match(dashHtml, /lk-ps-dash-ledger/);
  assert.match(dashHtml, /lk-ps-dash-aside/);
  assert.equal(dashHtml.includes("lk-ps-grid-8-4"), false);

  const captchaHtml = renderToStaticMarkup(
    React.createElement(skeletonMod.CaptchaSkeleton, {}),
  );
  assert.match(captchaHtml, /height:44px/);
});
