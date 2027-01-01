import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const DIST_ROOTS = [
  { name: "web", rel: "apps/web/dist" },
  { name: "dashboard", rel: "apps/dashboard/dist" },
  { name: "admin", rel: "apps/admin/dist" },
];

const SCANNED_EXT_RE = /\.(?:html|js|mjs|css|xml|txt|json|svg|webmanifest)$/i;

const REQUIRED_HTML_FILES = [
  "apps/web/dist/index.html",
  "apps/dashboard/dist/index.html",
  "apps/admin/dist/index.html",
];

const OPTIONAL_HTML_FILES = [
  "apps/web/dist/pricing/index.html",
  "apps/web/dist/changelog/index.html",
];

/**
 * 全端严禁出现的模式（适配 Vite/Rollup 压缩变量名）。
 */
const GLOBAL_FORBIDDEN_PATTERNS = [
  { label: "默认 Astro 资源前缀 /_astro/", re: /\/_astro\//i },
  { label: "硬编码 Domain=.linketic.com", re: /domain\s*=\s*\.linketic\.com/i },
  { label: '硬编码 ==="linketic.com" / =="linketic.com"', re: /={2,3}\s*['"]linketic\.com['"]/i },
  { label: '硬编码 endsWith(".linketic.com")', re: /endsWith\s*\(\s*['"]\.linketic\.com['"]\s*\)/i },
  { label: "硬编码本地端口 localhost:PORT", re: /\blocalhost:\d+/i },
  { label: "硬编码本地环回地址/端口", re: /(?:https?:\/\/|\/\/)?127\.0\.0\.1(?::\d+|\/)/i },
  { label: "测试邮箱域名 @linketic.test", re: /@linketic\.test\b/i },
  { label: "测试凭据前缀 fixture-google:", re: /fixture-google:/i },
  { label: "示例测试域名 edge.linketic.example", re: /edge\.linketic\.example/i },
  {
    label: "硬编码平台子域 go/dl/edge/go2/s.linketic.com",
    re: /\b(?:go|dl|edge|go2|s)\.linketic\.com\b/i,
  },
  {
    label: "硬编码平台邮箱 support@/abuse@/no-reply@/billing@/legal@/privacy@/security@/admin@/demo@linketic.com",
    re: /\b(?:support|abuse|no-reply|billing|legal|privacy|security|admin|demo)@linketic\.com\b/i,
  },
];

/**
 * 检查裸 127.0.0.1：非 JS 静态资源严禁出现；JS 仅豁免用于安全拦截的 hostname === "127.0.0.1" 等值比较。
 */
function findUnsafeLoopbackLiterals(rel, content) {
  if (!/127\.0\.0\.1/.test(content)) return [];
  const isJs = /\.(?:js|mjs)$/i.test(rel);
  if (!isJs) {
    return [`${rel} 命中 [硬编码本地环回 127.0.0.1]`];
  }
  const findings = [];
  const re = /127\.0\.0\.1/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const start = m.index;
    const before = content.slice(Math.max(0, start - 8), start);
    const after = content.slice(start + m[0].length, start + m[0].length + 8);
    // 豁免运行期安全判断：==="127.0.0.1" / "127.0.0.1"=== / 正则中 127\.0\.0\.1（上面已匹配不到转义点）
    const isEqualityCheck =
      /(?:===|!==|==|!=)\s*['"]$/.test(before) || /^['"]\s*(?:===|!==|==|!=)/.test(after);
    if (!isEqualityCheck) {
      findings.push(
        `${rel} 命中 [非等值判断的 127.0.0.1]：${content.slice(Math.max(0, start - 20), start + 25)}`,
      );
    }
  }
  return findings;
}

/**
 * 非官网构建产物（dashboard / admin）严禁出现任何硬编码 linketic.com 规范源。
 * 官网静态构建允许在 HTML / sitemap / robots / llms / JS 中保留作为构建期占位的 https://www.linketic.com（部署期由 render-site 替换）。
 */
const NON_WEB_FORBIDDEN_PATTERNS = [
  { label: "非官网产物硬编码 www.linketic.com", re: /\bwww\.linketic\.com\b/i },
  {
    label: "非官网产物硬编码非 www 平台子域 *.linketic.com",
    re: /\b(?:app|api|admin|docs|cdn|file|status|mail|auth)\.linketic\.com\b/i,
  },
  {
    label: "非官网产物硬编码 linketic.com 域名或反引号模板",
    re: /(?:https?:\/\/|["'`]\.?|`[^`]{0,120}\b)linketic\.com\b/i,
  },
  {
    label: "非官网产物硬编码 @linketic.com 邮箱",
    re: /[a-z0-9._%+-]+@linketic\.com\b/i,
  },
];

/**
 * 递归枚举目录下所有匹配扩展名的文件（返回相对仓库根路径，统一正斜杠）。
 */
function collectDistFiles(relDir) {
  const absDir = path.join(repoRoot, relDir);
  assert.equal(fs.existsSync(absDir), true, `缺少构建产物目录 ${relDir}，请先运行前端 build`);
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (SCANNED_EXT_RE.test(entry.name)) {
        results.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(absDir);
  return results.sort();
}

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
 * 判断斜杠位置之前是否允许出现正则字面量（启发式覆盖常见 JS 表达式边界）。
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
 * 词法级扫描 JS 文本，正确处理字符串、正则字面量以及嵌套模板字面量 `${...}`，精准检出真实 // 与 /* 注释。
 */
function findJsComments(code) {
  const findings = [];
  const len = code.length;
  let i = 0;
  // 栈元素：{ type: "code" | "tplExpr", braceDepth: number } | { type: "tpl" }
  const stack = [{ type: "code", braceDepth: 0 }];
  let mode = "code"; // code | sq | dq | regex
  let inRegexCharClass = false;
  let prevChar = "";
  let prevWord = "";
  let wordBuf = "";

  const currentFrame = () => stack[stack.length - 1];
  const flushWord = () => {
    if (wordBuf) {
      prevWord = wordBuf;
      wordBuf = "";
    }
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];
    const frame = currentFrame();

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

    if (frame.type === "tpl") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        prevChar = "`";
        prevWord = "";
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        stack.push({ type: "tplExpr", braceDepth: 0 });
        prevChar = "{";
        prevWord = "";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // 以下为 code 或 tplExpr 状态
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

    if (ch === "{") {
      flushWord();
      if (frame.type === "tplExpr") frame.braceDepth += 1;
      prevChar = "{";
      prevWord = "";
      i += 1;
      continue;
    }

    if (ch === "}") {
      flushWord();
      if (frame.type === "tplExpr") {
        if (frame.braceDepth === 0) {
          stack.pop();
          prevChar = "}";
          prevWord = "";
          i += 1;
          continue;
        }
        frame.braceDepth -= 1;
      }
      prevChar = "}";
      prevWord = "";
      i += 1;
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
      stack.push({ type: "tpl" });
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
        prevWord = "";
      }
    }
    i += 1;
  }

  return findings;
}

test("构建产物 HTML 内联脚本不含开发者注释", () => {
  for (const rel of REQUIRED_HTML_FILES) {
    const abs = path.join(repoRoot, rel);
    assert.equal(fs.existsSync(abs), true, `缺少构建产物 ${rel}，请先运行前端 build`);
  }

  const targets = new Set();
  for (const root of DIST_ROOTS) {
    for (const rel of collectDistFiles(root.rel)) {
      if (/\.html$/i.test(rel)) {
        targets.add(rel);
      }
    }
  }

  const violations = [];
  for (const rel of [...targets].sort()) {
    const abs = path.join(repoRoot, rel);
    const html = fs.readFileSync(abs, "utf8");
    const scripts = extractInlineScripts(html);
    scripts.forEach((script, idx) => {
      const comments = findJsComments(script);
      for (const c of comments) {
        violations.push(`${rel} [inline script #${idx + 1}] 包含 ${c.kind} 注释：${c.snippet}`);
      }
    });
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("注释词法扫描器正确放行 URL/正则并识别嵌套模板字面量中的注释", () => {
  assert.deepEqual(findJsComments('var u="https://example.com/a";var r=/^https?:\\/\\//i;'), []);
  assert.deepEqual(findJsComments("const s = `a ${`b${1 + 2}`} c`;"), []);
  assert.deepEqual(findJsComments("const s = `// not a comment /* also safe */`;"), []);
  assert.equal(findJsComments("var a=1; // bad comment\nvar b=2;").length, 1);
  assert.equal(findJsComments("var a=1; /* block */ var b=2;").length, 1);
  assert.equal(findJsComments("const s = `prefix ${/* nested comment */ 1} suffix`;").length, 1);
  assert.equal(
    findJsComments("const s = `outer ${`${({a: 1}).a}`} end`; // tail").length,
    1,
  );
});

test("三端构建产物全量卫生扫描（Zero 残留、Zero 硬编码 Cookie/测试凭据/本地端口）", () => {
  const violations = [];
  for (const root of DIST_ROOTS) {
    const files = collectDistFiles(root.rel);
    assert.ok(files.length > 0, `${root.rel} 不应为空`);
    for (const rel of files) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      const baseName = path.basename(rel);
      const isVendorBundle = /^vendor-.*\.js$/i.test(baseName);

      for (const rule of GLOBAL_FORBIDDEN_PATTERNS) {
        const match = content.match(rule.re);
        if (match) {
          violations.push(`${rel} 命中 [${rule.label}]：${match[0]}`);
        }
      }
      violations.push(...findUnsafeLoopbackLiterals(rel, content));

      // 仅在非 vendor-*.js 中拦截裸 http://localhost
      if (!isVendorBundle) {
        const bareLocal = content.match(/https?:\/\/localhost(?![a-z0-9.-])/i);
        if (bareLocal) {
          violations.push(`${rel} 命中 [裸 http(s)://localhost]：${bareLocal[0]}`);
        }
      }

      if (root.name !== "web") {
        for (const rule of NON_WEB_FORBIDDEN_PATTERNS) {
          const match = content.match(rule.re);
          if (match) {
            violations.push(`${rel} 命中 [${rule.label}]：${match[0]}`);
          }
        }
      } else {
        // 官网构建仅白名单精确 https://www.linketic.com 作为构建期占位，严禁非 www 子域、@linketic.com 邮箱或其他协议/裸域引用
        const webEmailMatch = content.match(/[a-z0-9._%+-]+@linketic\.com\b/i);
        if (webEmailMatch) {
          violations.push(`${rel} 命中 [官网产物硬编码 @linketic.com 邮箱]：${webEmailMatch[0]}`);
        }
        const strippedWebCanonical = content.replace(/https:\/\/www\.linketic\.com\b/gi, "");
        const nonWhitelistedHost = strippedWebCanonical.match(
          /(?:https?:\/\/|\/\/)?(?:[a-z0-9-]+\.)*linketic\.com\b/i,
        );
        if (nonWhitelistedHost) {
          violations.push(
            `${rel} 命中 [官网产物非白名单 linketic.com 引用]：${nonWhitelistedHost[0]}`,
          );
        }
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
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
