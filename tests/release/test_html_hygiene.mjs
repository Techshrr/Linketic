import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const REQUIRED_HTML_FILES = [
  "apps/web/dist/index.html",
  "apps/dashboard/dist/index.html",
  "apps/admin/dist/index.html",
];

const OPTIONAL_HTML_FILES = [
  "apps/web/dist/pricing/index.html",
  "apps/web/dist/changelog/index.html",
];

const FORBIDDEN_DOMAIN_PATTERNS = [
  { label: "硬编码 Domain=.linketic.com", re: /domain\s*=\s*\.linketic\.com/i },
  { label: '硬编码 host === "linketic.com"', re: /host\s*===\s*['"]linketic\.com['"]/i },
  { label: '硬编码 endsWith(".linketic.com")', re: /endsWith\s*\(\s*['"]\.linketic\.com['"]\s*\)/i },
];

/**
 * 提取 HTML 中的内联 JS <script> 内容，跳过含 src 属性的外部脚本与 application/ld+json。
 */
function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] || "";
    const body = match[2] || "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const scriptType = (typeMatch?.[1] || typeMatch?.[2] || typeMatch?.[3] || "").trim().toLowerCase();
    if (scriptType === "application/ld+json") continue;
    if (body.trim()) scripts.push(body);
  }
  return scripts;
}

/**
 * 判断斜杠位置之前是否允许出现正则字面量（简易启发式，覆盖 JS 常见表达式边界）。
 */
function canStartRegex(prevSignificantChar, prevWord) {
  if (!prevSignificantChar) return true;
  if ("(,=:[!&|?{};~^%+-*/<>".includes(prevSignificantChar)) return true;
  if (
    prevWord === "return" ||
    prevWord === "throw" ||
    prevWord === "case" ||
    prevWord === "typeof" ||
    prevWord === "void" ||
    prevWord === "delete" ||
    prevWord === "in" ||
    prevWord === "of" ||
    prevWord === "new" ||
    prevWord === "else"
  ) {
    return true;
  }
  return false;
}

/**
 * 词法级扫描 JS 文本，忽略字符串、模板字面量与正则字面量，精准检出真实 // 与 /* 注释。
 */
function findJsComments(code) {
  const findings = [];
  const len = code.length;
  let i = 0;
  let mode = "code"; // code | sq | dq | tpl | regex
  let inRegexCharClass = false;
  let prevChar = "";
  let prevWord = "";
  let wordBuf = "";

  const flushWord = () => {
    if (wordBuf) {
      prevWord = wordBuf;
      wordBuf = "";
    }
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    if (mode === "sq" || mode === "dq") {
      const quote = mode === "sq" ? "'" : '"';
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) {
        mode = "code";
        prevChar = quote;
        prevWord = "";
      }
      i += 1;
      continue;
    }

    if (mode === "tpl") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        mode = "code";
        prevChar = "`";
        prevWord = "";
      }
      i += 1;
      continue;
    }

    if (mode === "regex") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "[") {
        inRegexCharClass = true;
      } else if (ch === "]") {
        inRegexCharClass = false;
      } else if (ch === "/" && !inRegexCharClass) {
        mode = "code";
        prevChar = "/";
        prevWord = "";
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i);
      const snippet = code.slice(i, end === -1 ? Math.min(len, i + 60) : Math.min(end, i + 60));
      findings.push({ kind: "//", snippet });
      i = end === -1 ? len : end + 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const snippet = code.slice(i, end === -1 ? Math.min(len, i + 60) : Math.min(end + 2, i + 60));
      findings.push({ kind: "/* */", snippet });
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (ch === "'") {
      flushWord();
      mode = "sq";
      i += 1;
      continue;
    }
    if (ch === '"') {
      flushWord();
      mode = "dq";
      i += 1;
      continue;
    }
    if (ch === "`") {
      flushWord();
      mode = "tpl";
      i += 1;
      continue;
    }
    if (ch === "/") {
      const activeWord = wordBuf || prevWord;
      if (canStartRegex(prevChar, activeWord)) {
        flushWord();
        mode = "regex";
        inRegexCharClass = false;
        i += 1;
        continue;
      }
    }

    if (/[a-zA-Z0-9_$]/.test(ch)) {
      wordBuf += ch;
      prevChar = ch;
    } else {
      flushWord();
      if (!/\s/.test(ch)) {
        prevChar = ch;
        if (!/[a-zA-Z0-9_$]/.test(ch)) {
          prevWord = "";
        }
      }
    }
    i += 1;
  }

  return findings;
}

test("构建产物 HTML 内联脚本不含开发者注释或硬编码域名", () => {
  const targets = [...REQUIRED_HTML_FILES];
  for (const rel of OPTIONAL_HTML_FILES) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      targets.push(rel);
    }
  }

  const violations = [];
  for (const rel of targets) {
    const abs = path.join(repoRoot, rel);
    assert.equal(fs.existsSync(abs), true, `缺少构建产物 ${rel}，请先运行前端 build`);
    const html = fs.readFileSync(abs, "utf8");
    const scripts = extractInlineScripts(html);
    scripts.forEach((script, idx) => {
      const comments = findJsComments(script);
      for (const c of comments) {
        violations.push(`${rel} [inline script #${idx + 1}] 包含 ${c.kind} 注释：${c.snippet}`);
      }
      for (const rule of FORBIDDEN_DOMAIN_PATTERNS) {
        if (rule.re.test(script)) {
          violations.push(`${rel} [inline script #${idx + 1}] 命中 ${rule.label}`);
        }
      }
    });
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("注释词法扫描器正确放行 URL 字符串与正则字面量", () => {
  assert.deepEqual(findJsComments('var u="https://example.com/a";var r=/^https?:\\/\\//i;'), []);
  assert.equal(findJsComments("var a=1; // bad comment\nvar b=2;").length, 1);
  assert.equal(findJsComments("var a=1; /* block */ var b=2;").length, 1);
});

test("官网构建产物使用 /linketic/ 品牌静态资源前缀且不含 /_astro/", () => {
  const webPages = ["apps/web/dist/index.html", ...OPTIONAL_HTML_FILES];
  for (const rel of webPages) {
    const abs = path.join(repoRoot, rel);
    if (rel !== "apps/web/dist/index.html" && !fs.existsSync(abs)) continue;
    assert.equal(fs.existsSync(abs), true, `缺少构建产物 ${rel}，请先运行前端 build`);
    const html = fs.readFileSync(abs, "utf8");
    assert.equal(
      html.includes("/_astro/"),
      false,
      `${rel} 不应再引用默认 /_astro/ 路径`,
    );
    assert.equal(
      /(?:href|src)="\/linketic\//.test(html),
      true,
      `${rel} 应使用 /linketic/ 品牌静态资源前缀`,
    );
  }
});
