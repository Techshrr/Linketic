#!/usr/bin/env node
/**
 * Linketic 离线中文站长使用手册打包脚本（零外部依赖、零 CDN、零外部字体）
 * 读取 docs/operator/*.md 与脱敏截图，内联为单文件可双击离线阅读的 HTML。
 *
 * 输出（稳定 ASCII 文件名，防止 GitHub Release 剥离中文字符导致 SHA256SUMS 校验失败）：
 *   dist/manual/Linketic-v<VERSION>-operator-manual-zh.html
 *   dist/manual/Linketic-v<VERSION>-quickstart-zh.html
 *   dist/manual/Linketic-v<VERSION>-cheatsheet-zh.html
 *   dist/manual/Linketic-v<VERSION>-config-worksheet-zh.html
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OPERATOR_DIR = path.join(ROOT, "docs", "operator");
const OUT_DIR = path.join(ROOT, "dist", "manual");

const VERSION_FILE = path.join(ROOT, "VERSION");
const VERSION = fs.existsSync(VERSION_FILE)
  ? fs.readFileSync(VERSION_FILE, "utf8").trim()
  : "1.2.0";

if (!/^\d+\.\d+\.\d+/.test(VERSION)) {
  console.error(`[build-operator-manual] 无效的 VERSION 值: "${VERSION}"`);
  process.exit(1);
}

const SECTIONS = [
  { group: "快速上手", id: "quickstart", file: "quickstart.md", title: "快速安装指南" },
  { group: "十二章主手册", id: "ch01", file: "01-overview-and-server.md", title: "01 · 认识系统与选服务器" },
  { group: "十二章主手册", id: "ch02", file: "02-domains-and-ports.md", title: "02 · 上线前填写表与域名" },
  { group: "十二章主手册", id: "ch03", file: "03-download-verify-upload.md", title: "03 · 下载、验包与上传" },
  { group: "十二章主手册", id: "ch04", file: "04-fresh-install.md", title: "04 · 全新安装总览" },
  { group: "四种独立部署教程", id: "deploy-bt", file: "deploy-baota-docker.md", title: "宝塔面板 + Docker 教程" },
  { group: "四种独立部署教程", id: "deploy-1p", file: "deploy-1panel-docker.md", title: "1Panel + Docker 教程" },
  { group: "四种独立部署教程", id: "deploy-ld", file: "deploy-linux-docker.md", title: "无面板 Linux + Docker 教程" },
  { group: "四种独立部署教程", id: "deploy-ln", file: "deploy-linux-native.md", title: "无面板 Linux 原生 systemd 教程" },
  { group: "十二章主手册", id: "ch05", file: "05-config-and-admin-takeover.md", title: "05 · 配置参考与首次接管" },
  { group: "十二章主手册", id: "ch06", file: "06-admin-operations.md", title: "06 · 运营后台与日常管理" },
  { group: "十二章主手册", id: "ch07", file: "07-user-guide.md", title: "07 · 用户怎么使用控制台" },
  { group: "十二章主手册", id: "ch08", file: "08-third-party-integrations.md", title: "08 · 真实第三方服务接入" },
  { group: "十二章主手册", id: "ch09", file: "09-acceptance-and-go-live.md", title: "09 · 小范围验收与正式开放" },
  { group: "十二章主手册", id: "ch10", file: "10-maintenance-and-cheatsheet.md", title: "10 · 日常维护与故障速查" },
  { group: "十二章主手册", id: "ch11", file: "11-backup-restore-migration.md", title: "11 · 备份、恢复和迁机" },
  { group: "十二章主手册", id: "ch12", file: "12-upgrade-and-rollback.md", title: "12 · 升级与回滚" },
  { group: "工具与排障", id: "cheatsheet", file: "cheatsheet.md", title: "日常运维速查表" },
  { group: "工具与排障", id: "worksheet", file: "config-worksheet.md", title: "生产环境配置填写表" },
  { group: "工具与排障", id: "checklist", file: "go-live-checklist.md", title: "上线验收三栏清单" },
  { group: "工具与排障", id: "troubleshooting", file: "troubleshooting.md", title: "常见问题与故障排查（18 项）" },
];

const FILE_TO_ID = new Map(SECTIONS.map((s) => [s.file, s.id]));

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function inlineImageToDataUri(src, fromDir) {
  if (/^https?:\/\//i.test(src)) {
    throw new Error(`禁止在离线手册中引用外部图片 URL: ${src}`);
  }
  const abs = path.resolve(fromDir, src);
  if (!fs.existsSync(abs)) {
    throw new Error(`引用的本地截图不存在: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  const mime =
    ext === ".png"
      ? "image/png"
      : ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".svg"
            ? "image/svg+xml"
            : "application/octet-stream";
  const b64 = fs.readFileSync(abs).toString("base64");
  return `data:${mime};base64,${b64}`;
}

function renderInline(text, fromDir, singlePageMode) {
  let out = "";
  const tokens = [];
  // 先保护行内代码
  const replaced = text.replace(/`([^`]+)`/g, (_, code) => {
    const idx = tokens.length;
    tokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${idx}\u0000`;
  });
  // 处理图片 ![alt](src)
  const withImgs = replaced.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => {
    const idx = tokens.length;
    const dataUri = inlineImageToDataUri(src.trim(), fromDir);
    tokens.push(
      `<figure class="shot"><img src="${dataUri}" alt="${escapeHtml(alt)}" loading="lazy"><figcaption>${escapeHtml(alt)}</figcaption></figure>`,
    );
    return `\u0000${idx}\u0000`;
  });
  // 处理链接 [text](href)
  const withLinks = withImgs.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const idx = tokens.length;
    const rawHref = href.trim();
    const safeLabel = escapeHtml(label);
    if (!singlePageMode && FILE_TO_ID.has(rawHref)) {
      const targetId = FILE_TO_ID.get(rawHref);
      tokens.push(`<a href="#sec-${targetId}" data-jump="${targetId}">${safeLabel}</a>`);
    } else if (/^https?:\/\//i.test(rawHref)) {
      tokens.push(
        `<a href="${escapeHtml(rawHref)}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`,
      );
    } else {
      tokens.push(`<span class="doc-ref" title="${escapeHtml(rawHref)}">${safeLabel}</span>`);
    }
    return `\u0000${idx}\u0000`;
  });

  // 转义剩余纯文本并处理粗体 / 删除线
  let esc = escapeHtml(withLinks);
  esc = esc.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  esc = esc.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  out = esc.replace(/\u0000(\d+)\u0000/g, (_, idx) => tokens[Number(idx)]);
  return out;
}

function renderMarkdown(md, fromDir, singlePageMode) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let i = 0;

  const isTableSep = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  const splitRow = (line) =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i];

    // 空行
    if (line.trim() === "") {
      i++;
      continue;
    }

    // 围栏代码块
    const fence = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "text";
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过结束 ```
      const rawCode = buf.join("\n");
      if (lang === "mermaid") {
        html.push(
          `<div class="arch-note"><div class="arch-note-title">系统架构关系图（离线文本源）</div><pre class="arch-pre">${escapeHtml(rawCode)}</pre></div>`,
        );
      } else {
        html.push(
          `<div class="code-box"><div class="code-bar"><span class="code-lang">${escapeHtml(lang)}</span><button type="button" class="copy-btn" onclick="lkCopy(this)">复制命令</button></div><pre><code>${escapeHtml(rawCode)}</code></pre></div>`,
        );
      }
      continue;
    }

    // 分割线
    if (/^---+\s*$/.test(line)) {
      html.push("<hr>");
      i++;
      continue;
    }

    // 标题
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      html.push(`<h${level}>${renderInline(text, fromDir, singlePageMode)}</h${level}>`);
      i++;
      continue;
    }

    // 引用块
    if (line.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      const joined = qLines.filter((l) => l.trim() !== "").map((l) => `<p>${renderInline(l, fromDir, singlePageMode)}</p>`).join("");
      const isWarn = /警示|严禁|高危|红线|灾难性|不要/.test(qLines.join(" "));
      html.push(`<blockquote class="${isWarn ? "callout-warn" : "callout-info"}">${joined}</blockquote>`);
      continue;
    }

    // 表格
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const thead = headers.map((h) => `<th>${renderInline(h, fromDir, singlePageMode)}</th>`).join("");
      const tbody = rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c, fromDir, singlePageMode)}</td>`).join("")}</tr>`)
        .join("");
      html.push(`<div class="table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }

    // 无序列表
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*]\s+/, ""), fromDir, singlePageMode)}</li>`);
        i++;
      }
      html.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""), fromDir, singlePageMode)}</li>`);
        i++;
      }
      html.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // 独立图片行
    if (/^!\[[^\]]*\]\([^)]+\)\s*$/.test(line.trim())) {
      html.push(renderInline(line.trim(), fromDir, singlePageMode));
      i++;
      continue;
    }

    // 普通段落
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^```/.test(lines[i]) &&
      !/^>/.test(lines[i]) &&
      !/^---+\s*$/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    html.push(`<p>${renderInline(pLines.join(" "), fromDir, singlePageMode)}</p>`);
  }

  return html.join("\n");
}

const SHARED_CSS = `
:root {
  --bg: #f6f8fb;
  --surface: #ffffff;
  --surface-sub: #f1f5f9;
  --fg: #0f172a;
  --muted: #475569;
  --border: #e2e8f0;
  --primary: #2563eb;
  --primary-soft: #eff6ff;
  --warn-bg: #fffbeb;
  --warn-bd: #f59e0b;
  --warn-fg: #92400e;
  --code-bg: #0f172a;
  --code-fg: #e2e8f0;
  --radius: 10px;
}
[data-theme="dark"] {
  --bg: #0b1220;
  --surface: #111827;
  --surface-sub: #1e293b;
  --fg: #f1f5f9;
  --muted: #94a3b8;
  --border: #1e293b;
  --primary: #60a5fa;
  --primary-soft: #172554;
  --warn-bg: #2e2007;
  --warn-bd: #d97706;
  --warn-fg: #fcd34d;
  --code-bg: #020617;
  --code-fg: #e2e8f0;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; font-size: 15px; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  line-height: 1.72;
}
.shell { display: flex; min-height: 100vh; }
.sidebar {
  width: 280px;
  flex-shrink: 0;
  background: var(--surface);
  border-right: 1px solid var(--border);
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
  padding: 18px 14px 32px;
}
.brand { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 6px 14px; border-bottom: 1px solid var(--border); }
.brand-title { font-weight: 700; font-size: 16px; color: var(--fg); }
.brand-ver { font-size: 12px; color: var(--primary); background: var(--primary-soft); padding: 2px 8px; border-radius: 999px; font-weight: 600; }
.search-box { margin: 14px 4px 10px; }
.search-box input {
  width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface-sub); color: var(--fg); font-size: 13px;
}
.search-box input:focus { outline: 2px solid var(--primary); border-color: transparent; }
.nav-group { margin: 14px 0 4px; padding: 0 8px; font-size: 11px; font-weight: 700; color: var(--muted); letter-spacing: 0.04em; }
.nav-link {
  display: block; padding: 6px 10px; border-radius: 7px; text-decoration: none;
  color: var(--muted); font-size: 13px; line-height: 1.45; margin-bottom: 2px;
}
.nav-link:hover, .nav-link.active { background: var(--primary-soft); color: var(--primary); font-weight: 600; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.topbar {
  position: sticky; top: 0; z-index: 20; background: var(--surface); border-bottom: 1px solid var(--border);
  padding: 10px 24px; display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.btn {
  border: 1px solid var(--border); background: var(--surface-sub); color: var(--fg);
  padding: 6px 12px; border-radius: 8px; font-size: 13px; cursor: pointer; font-weight: 500;
}
.btn:hover { border-color: var(--primary); color: var(--primary); }
.menu-btn { display: none; }
.content { max-width: 960px; width: 100%; margin: 0 auto; padding: 28px 28px 80px; }
.section-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
  padding: 28px 32px; margin-bottom: 28px; box-shadow: 0 1px 2px rgba(15,23,42,0.03);
}
.section-card.hidden { display: none; }
h1 { font-size: 24px; margin: 0 0 14px; line-height: 1.35; border-bottom: 2px solid var(--primary-soft); padding-bottom: 10px; }
h2 { font-size: 18px; margin: 26px 0 10px; color: var(--fg); }
h3 { font-size: 15.5px; margin: 20px 0 8px; color: var(--fg); }
h4 { font-size: 14.5px; margin: 16px 0 6px; }
p { margin: 8px 0; }
ul, ol { margin: 8px 0; padding-left: 22px; }
li { margin: 4px 0; }
hr { border: none; border-top: 1px solid var(--border); margin: 20px 0; }
a { color: var(--primary); }
code {
  background: var(--surface-sub); color: var(--fg); padding: 1px 5px; border-radius: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; font-size: 0.88em;
}
.doc-ref { border-bottom: 1px dashed var(--muted); cursor: help; }
blockquote { margin: 14px 0; padding: 12px 16px; border-radius: 8px; border-left: 4px solid var(--primary); background: var(--primary-soft); font-size: 14px; }
blockquote.callout-warn { border-left-color: var(--warn-bd); background: var(--warn-bg); color: var(--warn-fg); }
blockquote p { margin: 3px 0; }
.code-box { margin: 12px 0; border-radius: var(--radius); overflow: hidden; border: 1px solid #1e293b; background: var(--code-bg); }
.code-bar { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; background: #1e293b; color: #cbd5e1; font-size: 12px; }
.copy-btn { background: #334155; color: #f8fafc; border: none; border-radius: 6px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
.copy-btn:hover { background: #475569; }
.code-box pre { margin: 0; padding: 14px 16px; overflow-x: auto; color: var(--code-fg); font-size: 13px; line-height: 1.55; }
.code-box pre code { background: transparent; color: inherit; padding: 0; }
.arch-note { margin: 14px 0; padding: 12px 14px; background: var(--surface-sub); border: 1px dashed var(--border); border-radius: 8px; }
.arch-note-title { font-size: 12px; font-weight: 700; color: var(--muted); margin-bottom: 6px; }
.arch-pre { margin: 0; font-size: 12px; overflow-x: auto; color: var(--muted); font-family: ui-monospace, monospace; }
.table-wrap { width: 100%; overflow-x: auto; margin: 12px 0; border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th, td { padding: 9px 12px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; }
th { background: var(--surface-sub); font-weight: 600; white-space: nowrap; }
tr:last-child td { border-bottom: none; }
figure.shot { margin: 16px 0; padding: 8px; background: var(--surface-sub); border: 1px solid var(--border); border-radius: 10px; }
figure.shot img { display: block; max-width: 100%; height: auto; border-radius: 6px; margin: 0 auto; }
figure.shot figcaption { text-align: center; font-size: 12.5px; color: var(--muted); margin-top: 8px; }
.search-stat { font-size: 12px; color: var(--muted); padding: 0 6px 8px; min-height: 18px; }
.offline-badge { font-size: 12px; color: var(--muted); }
@media (max-width: 900px) {
  .sidebar { position: fixed; left: -300px; top: 0; z-index: 40; transition: left 0.2s ease; box-shadow: 0 8px 30px rgba(0,0,0,0.2); }
  .sidebar.open { left: 0; }
  .menu-btn { display: inline-block; }
  .content { padding: 18px 14px 60px; }
  .section-card { padding: 20px 16px; }
  .topbar { padding: 10px 14px; }
}
@media print {
  .sidebar, .topbar, .copy-btn { display: none !important; }
  .content { max-width: 100%; padding: 0; }
  .section-card { border: none; box-shadow: none; padding: 0 0 18px; page-break-inside: avoid; }
  body { background: #fff; color: #000; }
}
`;

const SHARED_JS = `
function lkCopy(btn) {
  const pre = btn.closest('.code-box').querySelector('pre code');
  const text = pre ? pre.textContent : '';
  const done = () => {
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1600);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => lkFallbackCopy(text, done));
  } else {
    lkFallbackCopy(text, done);
  }
}
function lkFallbackCopy(text, cb) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
  cb();
}
function lkToggleTheme() {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
}
function lkToggleMenu() {
  const sb = document.getElementById('sidebar');
  if (sb) sb.classList.toggle('open');
}
function lkFilter(q) {
  const kw = (q || '').trim().toLowerCase();
  const cards = document.querySelectorAll('.section-card');
  const links = document.querySelectorAll('.nav-link');
  let shown = 0;
  cards.forEach((card) => {
    const match = !kw || card.textContent.toLowerCase().includes(kw);
    card.classList.toggle('hidden', !match);
    if (match) shown++;
  });
  links.forEach((a) => {
    const id = a.getAttribute('data-nav');
    const card = document.getElementById('sec-' + id);
    if (card) a.style.display = card.classList.contains('hidden') ? 'none' : 'block';
  });
  const stat = document.getElementById('search-stat');
  if (stat) stat.textContent = kw ? ('匹配 ' + shown + ' 章节') : ('共 ' + cards.length + ' 章节 · 可离线全文搜索');
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-jump]');
  if (!a) return;
  const id = a.getAttribute('data-jump');
  const sb = document.getElementById('sidebar');
  if (sb) sb.classList.remove('open');
  const input = document.getElementById('search-input');
  if (input && input.value) { input.value = ''; lkFilter(''); }
  const target = document.getElementById('sec-' + id);
  if (target) { e.preventDefault(); target.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
});
`;

function buildFullManual() {
  const navHtml = [];
  let lastGroup = "";
  const bodyHtml = [];

  for (const s of SECTIONS) {
    if (s.group !== lastGroup) {
      navHtml.push(`<div class="nav-group">${escapeHtml(s.group)}</div>`);
      lastGroup = s.group;
    }
    navHtml.push(
      `<a class="nav-link" href="#sec-${s.id}" data-nav="${s.id}" data-jump="${s.id}">${escapeHtml(s.title)}</a>`,
    );
    const mdPath = path.join(OPERATOR_DIR, s.file);
    const md = fs.readFileSync(mdPath, "utf8");
    const rendered = renderMarkdown(md, OPERATOR_DIR, false);
    bodyHtml.push(`<article class="section-card" id="sec-${s.id}">${rendered}</article>`);
  }

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Linketic v${escapeHtml(VERSION)} · 简体中文站长使用手册（离线单文件版）</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="shell">
  <aside class="sidebar" id="sidebar" aria-label="手册目录导航">
    <div class="brand">
      <span class="brand-title">Linketic 站长手册</span>
      <span class="brand-ver">v${escapeHtml(VERSION)}</span>
    </div>
    <div class="search-box">
      <input id="search-input" type="search" placeholder="搜索章节、命令或故障..." oninput="lkFilter(this.value)" aria-label="搜索手册内容">
    </div>
    <div class="search-stat" id="search-stat">共 ${SECTIONS.length} 章节 · 可离线全文搜索</div>
    <nav>${navHtml.join("\n")}</nav>
  </aside>
  <div class="main">
    <header class="topbar">
      <div style="display:flex;align-items:center;gap:10px;">
        <button type="button" class="btn menu-btn" onclick="lkToggleMenu()">目录</button>
        <span class="offline-badge">完全离线版 · 零外链 / 零外部字体 · 简体中文（zh-CN）</span>
      </div>
      <div class="topbar-actions">
        <button type="button" class="btn" onclick="lkToggleTheme()">明暗主题</button>
        <button type="button" class="btn" onclick="window.print()">打印 / 存 PDF</button>
      </div>
    </header>
    <main class="content">
      ${bodyHtml.join("\n")}
    </main>
  </div>
</div>
<script>${SHARED_JS}</script>
</body>
</html>`;
}

function buildStandalonePage(mdFile, docTitle) {
  const md = fs.readFileSync(path.join(OPERATOR_DIR, mdFile), "utf8");
  const rendered = renderMarkdown(md, OPERATOR_DIR, true);
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Linketic v${escapeHtml(VERSION)} · ${escapeHtml(docTitle)}</title>
<style>${SHARED_CSS} .content { max-width: 900px; }</style>
</head>
<body>
<header class="topbar">
  <span class="brand-title">Linketic v${escapeHtml(VERSION)} · ${escapeHtml(docTitle)}</span>
  <div class="topbar-actions">
    <button type="button" class="btn" onclick="lkToggleTheme()">明暗主题</button>
    <button type="button" class="btn" onclick="window.print()">打印 / 存 PDF</button>
  </div>
</header>
<main class="content">
  <article class="section-card">${rendered}</article>
</main>
<script>${SHARED_JS}</script>
</body>
</html>`;
}

function auditHtml(name, html) {
  const issues = [];
  // 零外部静态资源引用（允许普通 <a> 超链接，严禁 script/link/img/css url/@import 加载外链）
  const forbiddenPatterns = [
    { label: "外部 script src", re: /<script[^>]+src\s*=\s*["']?https?:\/\//i },
    { label: "外部 link href", re: /<link[^>]+href\s*=\s*["']?https?:\/\//i },
    { label: "外部 img src", re: /<img[^>]+src\s*=\s*["']?https?:\/\//i },
    { label: "CSS @import 外链", re: /@import\s+["']?url?\(?["']?https?:\/\//i },
    { label: "CSS url() 外链", re: /url\(\s*["']?https?:\/\//i },
    { label: "疑似真实 Stripe 私钥", re: /sk_live_[A-Za-z0-9]{10,}/ },
    { label: "疑似私钥头", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { label: "疑似 AWS Access Key", re: /AKIA[0-9A-Z]{16}/ },
    { label: "疑似内嵌真实 DSN 口令", re: /postgres:\/\/[^:\s"']+:[^@\s"'*<]{8,}@(?!(?:127\.0\.0\.1|localhost|db|postgres))/i },
  ];
  for (const p of forbiddenPatterns) {
    if (p.re.test(html)) {
      issues.push(`${name}: 命中禁止项 [${p.label}]`);
    }
  }
  return issues;
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const outputs = [
  { file: `Linketic-v${VERSION}-operator-manual-zh.html`, content: buildFullManual() },
  { file: `Linketic-v${VERSION}-quickstart-zh.html`, content: buildStandalonePage("quickstart.md", "快速安装指南") },
  { file: `Linketic-v${VERSION}-cheatsheet-zh.html`, content: buildStandalonePage("cheatsheet.md", "日常运维速查表") },
  { file: `Linketic-v${VERSION}-config-worksheet-zh.html`, content: buildStandalonePage("config-worksheet.md", "生产环境配置填写表") },
];

let allIssues = [];
for (const out of outputs) {
  const fullPath = path.join(OUT_DIR, out.file);
  fs.writeFileSync(fullPath, out.content, "utf8");
  const sizeKB = (Buffer.byteLength(out.content, "utf8") / 1024).toFixed(1);
  console.log(`[ok] ${path.relative(ROOT, fullPath)} (${sizeKB} KB)`);
  allIssues = allIssues.concat(auditHtml(out.file, out.content));
}

if (allIssues.length > 0) {
  console.error("[audit FAILED]");
  for (const msg of allIssues) console.error("  - " + msg);
  process.exit(1);
}

console.log(`[audit PASS] 共生成 ${outputs.length} 个离线 HTML，零外链 / 零外部字体 / 零敏感凭证。`);
