#!/usr/bin/env node
/**
 * Linketic 零新增依赖前端 AST 语法与模板静态检查器
 * 复用 node_modules/.pnpm 中既有的 typescript 与 @astrojs/compiler：
 * - 扫描 .ts / .tsx / .astro / .js / .mjs
 * - 跳过 dist、.astro、node_modules、.git、coverage 与生成文件 schema.d.ts
 * - 对 .ts/.tsx/.js/.mjs 执行 TypeScript AST 解析并校验 parseDiagnostics
 * - 对 .astro 执行 @astrojs/compiler parse() 诊断校验，并进一步解析 frontmatter 与内联 <script> AST
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_WORKSPACES = [
  "apps/web",
  "apps/dashboard",
  "apps/admin",
  "packages/api-client",
  "packages/ui",
];

const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".astro", ".js", ".mjs"]);
const SKIP_DIRS = new Set(["dist", ".astro", "node_modules", ".git", "coverage"]);
const SKIP_FILES = new Set(["schema.d.ts"]);

function findInPnpmStore(pnpmDir, dirPrefix, innerRelPath) {
  if (!fs.existsSync(pnpmDir)) return null;
  const matches = fs
    .readdirSync(pnpmDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(dirPrefix))
    .map((d) => path.join(pnpmDir, d.name, innerRelPath))
    .filter((p) => fs.existsSync(p))
    .sort();
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

function loadTypeScript() {
  const bases = [
    path.join(REPO_ROOT, "package.json"),
    ...DEFAULT_WORKSPACES.map((ws) => path.join(REPO_ROOT, ws, "package.json")),
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    try {
      const req = createRequire(base);
      return req("typescript");
    } catch {
      // 继续尝试下一个解析锚点
    }
  }
  const fallback = findInPnpmStore(
    path.join(REPO_ROOT, "node_modules", ".pnpm"),
    "typescript@",
    path.join("node_modules", "typescript", "lib", "typescript.js"),
  );
  if (fallback) {
    const req = createRequire(import.meta.url);
    return req(fallback);
  }
  throw new Error(
    "无法解析 typescript（请先在仓库根目录执行 pnpm install --frozen-lockfile）",
  );
}

async function loadAstroCompiler() {
  const bases = [
    path.join(REPO_ROOT, "apps", "web", "package.json"),
    path.join(REPO_ROOT, "package.json"),
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    try {
      const req = createRequire(base);
      const astroPkgPath = req.resolve("astro/package.json");
      const astroReq = createRequire(astroPkgPath);
      const compilerPkgPath = astroReq.resolve("@astrojs/compiler/package.json");
      const compilerEntry = path.join(
        path.dirname(compilerPkgPath),
        "dist",
        "node",
        "index.js",
      );
      if (fs.existsSync(compilerEntry)) {
        return await import(pathToFileURL(compilerEntry).href);
      }
    } catch {
      // 继续尝试回退路径
    }
  }
  const fallback = findInPnpmStore(
    path.join(REPO_ROOT, "node_modules", ".pnpm"),
    "@astrojs+compiler@",
    path.join("node_modules", "@astrojs", "compiler", "dist", "node", "index.js"),
  );
  if (fallback) {
    return await import(pathToFileURL(fallback).href);
  }
  throw new Error(
    "无法解析 @astrojs/compiler（请先在仓库根目录执行 pnpm install --frozen-lockfile）",
  );
}

function collectFiles(targetDir) {
  const results = [];
  if (!fs.existsSync(targetDir)) {
    throw new Error(`扫描目标不存在：${targetDir}`);
  }
  const stat = fs.statSync(targetDir);
  if (stat.isFile()) {
    const ext = path.extname(targetDir).toLowerCase();
    if (SUPPORTED_EXTS.has(ext) && !SKIP_FILES.has(path.basename(targetDir))) {
      results.push(targetDir);
    }
    return results;
  }

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      if (SKIP_FILES.has(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) continue;
      results.push(path.join(dir, ent.name));
    }
  }
  walk(targetDir);
  return results;
}

function scriptKindForExt(ts, ext) {
  switch (ext) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".ts":
      return ts.ScriptKind.TS;
    case ".jsx":
      return ts.ScriptKind.JSX;
    default:
      return ts.ScriptKind.JS;
  }
}

function checkTypeScriptSyntax(ts, filePath, code, scriptKind, lineOffset = 0, sourceLabel = "ts-ast") {
  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, scriptKind);
  const parseDiags = Array.isArray(sf.parseDiagnostics) ? sf.parseDiagnostics : [];
  const findings = [];
  for (const diag of parseDiags) {
    let line = 1 + lineOffset;
    let col = 1;
    if (typeof diag.start === "number") {
      const pos = sf.getLineAndCharacterOfPosition(diag.start);
      line = pos.line + 1 + lineOffset;
      col = pos.character + 1;
    }
    const message = ts.flattenDiagnosticMessageText(diag.messageText, " ");
    findings.push({
      filePath,
      line,
      col,
      source: sourceLabel,
      code: `TS${diag.code}`,
      message,
    });
  }
  return findings;
}

function getAttrValue(node, attrName) {
  const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
  const hit = attrs.find((a) => a && a.name === attrName);
  if (!hit) return undefined;
  return typeof hit.value === "string" ? hit.value : "";
}

function hasAttr(node, attrName) {
  const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
  return attrs.some((a) => a && a.name === attrName);
}

function collectAstroSubChecks(ts, filePath, ast, findings) {
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "frontmatter" && typeof node.value === "string") {
      const startLine = Number.isInteger(node.position?.start?.line)
        ? Math.max(0, node.position.start.line - 1)
        : 0;
      findings.push(
        ...checkTypeScriptSyntax(
          ts,
          filePath,
          node.value,
          ts.ScriptKind.TS,
          startLine,
          "astro-frontmatter",
        ),
      );
      return;
    }
    if (node.type === "element" && node.name === "script") {
      const rawText = (Array.isArray(node.children) ? node.children : [])
        .filter((c) => c && c.type === "text" && typeof c.value === "string")
        .map((c) => c.value)
        .join("");
      if (rawText.trim() !== "") {
        const scriptType = (getAttrValue(node, "type") || "").toLowerCase().trim();
        const startLine = Number.isInteger(node.position?.start?.line)
          ? Math.max(0, node.position.start.line - 1)
          : 0;
        if (scriptType === "application/ld+json" || scriptType === "application/json") {
          try {
            JSON.parse(rawText);
          } catch (err) {
            findings.push({
              filePath,
              line: startLine + 1,
              col: 1,
              source: "astro-script-json",
              code: "JSON_SYNTAX",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        } else if (
          scriptType === "" ||
          scriptType === "module" ||
          scriptType === "text/javascript" ||
          scriptType === "application/javascript" ||
          scriptType === "text/typescript"
        ) {
          const isInline = hasAttr(node, "is:inline");
          const kind =
            scriptType === "text/typescript" || (!isInline && scriptType !== "text/javascript")
              ? ts.ScriptKind.TS
              : ts.ScriptKind.JS;
          findings.push(
            ...checkTypeScriptSyntax(
              ts,
              filePath,
              rawText,
              kind,
              startLine,
              "astro-script",
            ),
          );
        }
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }
  visit(ast);
}

async function checkAstroFile(ts, astroCompiler, filePath, code) {
  const findings = [];
  let parsed;
  try {
    parsed = await astroCompiler.parse(code, { position: true });
  } catch (err) {
    findings.push({
      filePath,
      line: 1,
      col: 1,
      source: "astro-compiler",
      code: "ASTRO_PARSE_THROW",
      message: err instanceof Error ? err.message : String(err),
    });
    return findings;
  }

  const diags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  for (const diag of diags) {
    // 仅将 severity === 1 (Error) 视为阻断错误，避免编译器提示性警告误报阻断
    if (diag?.severity !== 1) continue;
    findings.push({
      filePath,
      line: diag?.location?.line || 1,
      col: diag?.location?.column || 1,
      source: "astro-compiler",
      code: `ASTRO${diag?.code ?? ""}`,
      message: diag?.text || "Astro 模板语法错误",
    });
  }

  if (parsed?.ast) {
    collectAstroSubChecks(ts, filePath, parsed.ast, findings);
  }
  return findings;
}

function parseTargets(argv) {
  const targets = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--workspace" && i + 1 < argv.length) {
      targets.push(path.resolve(process.cwd(), argv[++i]));
    } else if (arg.startsWith("--workspace=")) {
      targets.push(path.resolve(process.cwd(), arg.slice("--workspace=".length)));
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/frontend-lint.mjs [目标目录或文件...] [--workspace <dir>]\n默认扫描全部 5 个前端工作区。",
      );
      process.exit(0);
    } else {
      targets.push(path.resolve(process.cwd(), arg));
    }
  }
  if (targets.length === 0) {
    return DEFAULT_WORKSPACES.map((ws) => path.join(REPO_ROOT, ws));
  }
  return targets;
}

function displayPath(filePath) {
  const rel = path.relative(REPO_ROOT, filePath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return filePath.replace(/\\/g, "/");
}

async function main() {
  const targets = parseTargets(process.argv.slice(2));
  const files = [];
  const seen = new Set();
  for (const target of targets) {
    for (const file of collectFiles(target)) {
      const normalized = path.normalize(file);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      files.push(normalized);
    }
  }

  const ts = loadTypeScript();
  const needsAstro = files.some((f) => path.extname(f).toLowerCase() === ".astro");
  const astroCompiler = needsAstro ? await loadAstroCompiler() : null;

  const allFindings = [];
  try {
    for (const filePath of files) {
      const ext = path.extname(filePath).toLowerCase();
      const content = fs.readFileSync(filePath, "utf8");
      if (ext === ".astro") {
        const res = await checkAstroFile(ts, astroCompiler, filePath, content);
        allFindings.push(...res);
      } else {
        const kind = scriptKindForExt(ts, ext);
        allFindings.push(...checkTypeScriptSyntax(ts, filePath, content, kind));
      }
    }
  } finally {
    if (astroCompiler && typeof astroCompiler.teardown === "function") {
      try {
        astroCompiler.teardown();
      } catch {
        // 忽略清理异常
      }
    }
  }

  if (allFindings.length > 0) {
    for (const f of allFindings) {
      console.error(
        `${displayPath(f.filePath)}:${f.line}:${f.col} [${f.source}/${f.code}] ${f.message}`,
      );
    }
    console.error(
      `frontend-lint 失败：共扫描 ${files.length} 个文件，发现 ${allFindings.length} 个语法/解析错误。`,
    );
    process.exit(1);
  }

  const scopeLabels = targets.map((t) => displayPath(t)).join(", ");
  console.log(
    `frontend-lint 通过：已校验 ${files.length} 个文件（${scopeLabels}）。`,
  );
}

main().catch((err) => {
  console.error(`frontend-lint 执行异常：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
