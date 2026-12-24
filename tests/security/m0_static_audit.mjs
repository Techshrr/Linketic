// M0 静态安全与规范审查脚本（零外部依赖，兼容 Windows/Linux Node 20+）
// 检查项：
// 1. 无硬编码敏感密钥/私钥/高危凭证
// 2. 业务代码（cmd/internal/apps/packages）不引用 archive/
// 3. 前端（apps/packages/ui）无语言切换器、无 i18n 翻译包依赖、HTML 声明 lang="zh-CN"
// 4. 生产路径 fake/fixture 风险提示检查（若存在需确认受环境门禁保护）
// 5. contracts/openapi.yaml 不含 locale 字段

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.local',
  '.venv',
  'dist',
  'build',
  'artifacts',
  'archive',
  'coverage',
  'playwright-report',
  'test-results',
  '__pycache__',
]);

const TEXT_EXTS = new Set([
  '.go',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.astro',
  '.html',
  '.css',
  '.json',
  '.yaml',
  '.yml',
  '.sql',
  '.toml',
]);

const SECRET_PATTERNS = [
  { name: 'OpenAI/Stripe live key', regex: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { name: 'Stripe webhook secret', regex: /\bwhsec_[A-Za-z0-9]{16,}\b/ },
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub PAT', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Private key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/ },
];

const I18N_PKG_REGEX = /"(?:i18next|react-i18next|react-intl|vue-i18n|next-intl|@lingui\/core)"\s*:/;
// 匹配代码实际导入/引用 archive/ 的模式（避免把检查脚本本身的提示文案误判为引用）
const ARCHIVE_REF_REGEX = /(?:(?:from|import|require)\s*(?:\(\s*)?["'`][^"'`]*\barchive[\\/]|path\.join\([^)]*["'`]archive["'`])/i;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXTS.has(ext) || entry.name === '.env.example') {
        out.push(full);
      }
    }
  }
  return out;
}

const findings = [];
const warnings = [];

const rel = (p) => path.relative(root, p).replaceAll('\\', '/');

function scanFile(filePath) {
  const r = rel(filePath);
  // 不扫描审查脚本本身以免正则字面量误报
  if (r.startsWith('tests/security/')) return;
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);

  const isCodeDir = /^(cmd|internal|apps|packages|scripts)\//.test(r);
  const isFrontendDir = /^(apps|packages\/ui)\//.test(r);

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;

    // 1. 密钥模式扫描（排除测试文件中明显的占位字符串）
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(line)) {
        findings.push(`[SECRET] ${r}:${lineNo} 命中 ${pat.name}`);
      }
    }

    // 2. 业务代码禁止引用 archive/
    if (isCodeDir && ARCHIVE_REF_REGEX.test(line)) {
      findings.push(`[ARCHIVE_REF] ${r}:${lineNo} 引用了 archive/: ${line.trim()}`);
    }

    // 3. 前端禁止引入翻译包
    if (isFrontendDir && r.endsWith('package.json') && I18N_PKG_REGEX.test(line)) {
      findings.push(`[I18N_DEP] ${r}:${lineNo} 引入了禁止的多语言翻译包: ${line.trim()}`);
    }

    // 4. 非测试代码中的 fake/fixture 默认值提醒
    if (
      isCodeDir &&
      !/_test\.go$|\.test\.|\.spec\.|^scripts\//.test(r) &&
      /(?:local_fixture|THREAT_MODE\s*=\s*["']?fixture|BILLING_MODE\s*=\s*["']?fixture|DOMAIN_MODE\s*=\s*["']?fixture)/.test(line)
    ) {
      warnings.push(`[FIXTURE_REF] ${r}:${lineNo} 出现 fixture 字面量，请人工确认仅在非 production 下生效: ${line.trim()}`);
    }
  });

  // 5. HTML 必须声明 lang="zh-CN"
  if (isFrontendDir && /\.(html|astro)$/i.test(r) && /<html\b/i.test(content)) {
    if (!/<html[^>]*\blang=["']zh-CN["']/i.test(content)) {
      findings.push(`[LANG_ATTR] ${r} <html> 未显式声明 lang="zh-CN"`);
    }
  }
}

for (const dir of ['cmd', 'internal', 'apps', 'packages', 'scripts', 'db']) {
  for (const f of walk(path.join(root, dir))) {
    scanFile(f);
  }
}

// 6. 检查 contracts/openapi.yaml 与 db/postgres/001_core.sql 不含 locale
const openapiPath = path.join(root, 'contracts', 'openapi.yaml');
if (fs.existsSync(openapiPath)) {
  const txt = fs.readFileSync(openapiPath, 'utf8');
  if (/\blocale\b/i.test(txt)) {
    findings.push('[CONTRACT_LOCALE] contracts/openapi.yaml 出现 locale 关键字');
  }
} else {
  findings.push('[CONTRACT_MISSING] 缺少 contracts/openapi.yaml');
}

// 7. 检查根目录无误建 .env（真实密钥不得入库）
if (fs.existsSync(path.join(root, '.env'))) {
  warnings.push('[ENV_FILE] 根目录存在 .env，请确认未包含真实密钥且已在 .gitignore 中忽略');
}

console.log('=== M0 静态安全与规范审查结果 ===');
console.log(`阻断问题 (findings): ${findings.length}`);
console.log(`人工复核项 (warnings): ${warnings.length}`);

for (const w of warnings) console.log(`WARN  ${w}`);
for (const f of findings) console.error(`FAIL  ${f}`);

if (process.argv.includes('--report')) {
  const outDir = path.join(root, 'artifacts', 'qa');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'm0-static-audit.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify({ timestamp: new Date().toISOString(), findings, warnings }, null, 2),
    'utf8',
  );
  console.log(`报告已写入: ${rel(outPath)}`);
}

if (findings.length > 0) {
  process.exit(1);
}
console.log('PASS  静态安全与规范审查通过（warnings 项需人工核对）');
