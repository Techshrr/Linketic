// pnpm release:gate（AT-066）：生产发布前静态门禁检查，存在阻断项返回非 0 退出码
// 支持 --env-file <path>，结果写入 artifacts/qa/m8-release-gate.json
import fs from "node:fs";
import path from "node:path";
import { ROOT, parseEnvFile } from "./_env.mjs";

const envFileArgIdx = process.argv.indexOf("--env-file");
const envFilePath =
  envFileArgIdx >= 0 && process.argv[envFileArgIdx + 1]
    ? path.resolve(ROOT, process.argv[envFileArgIdx + 1])
    : null;

const sourceEnv = envFilePath ? { ...process.env, ...parseEnvFile(envFilePath) } : { ...process.env };
const get = (k) => String(sourceEnv[k] ?? "").trim();

const blockers = [];
const warnings = [];
const addBlocker = (code, category, detail) => blockers.push({ code, category, detail });
const addWarning = (code, category, detail) => warnings.push({ code, category, detail });

// 1. 环境与适配器模式检查（禁 fixture / mailpit / mock / fake）
const appEnv = get("APP_ENV") || "development";
if (appEnv !== "production") {
  addBlocker("APP_ENV_NOT_PRODUCTION", "runtime", `当前 APP_ENV=${appEnv}（生产发布必须为 production）`);
}
for (const key of ["AUTH_MODE", "THREAT_MODE", "BILLING_MODE", "DOMAIN_MODE", "MAIL_MODE", "FILESCAN_MODE"]) {
  const val = get(key).toLowerCase();
  if (!val) {
    addBlocker(`EMPTY_${key}`, "adapters", `缺少必需适配器配置 ${key}`);
    continue;
  }
  if (["fixture", "local_fixture", "mailpit", "mock", "fake"].includes(val)) {
    addBlocker(`UNSAFE_${key}`, "adapters", `生产环境严禁使用模拟适配器 ${key}=${val}`);
  }
}

// 与 internal/platform/crypto.DecodeKey 对齐：支持 64 位 hex、标准 base64 或 RawURL base64
function decodeKey(encoded) {
  if (encoded.length === 64 && /^[0-9a-fA-F]{64}$/.test(encoded)) {
    return Buffer.from(encoded, "hex");
  }
  if (encoded.length > 0 && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    const buf = Buffer.from(encoded, "base64");
    if (buf.length > 0 && buf.toString("base64") === encoded) {
      return buf;
    }
  }
  if (encoded.length > 0 && /^[A-Za-z0-9_-]+$/.test(encoded)) {
    const buf = Buffer.from(encoded, "base64url");
    if (buf.length > 0 && buf.toString("base64url") === encoded) {
      return buf;
    }
  }
  return null;
}

function fileExistsNonEmpty(fullPath) {
  try {
    const st = fs.statSync(fullPath);
    return !st.isDirectory() && st.size > 0;
  } catch {
    return false;
  }
}

const approvedFlag = process.argv.includes("--approved");
const productionApproved = approvedFlag || get("PRODUCTION_APPROVED").toLowerCase() === "true";

// 2. 依赖连接、密钥、Cookie 与 HTTPS Origin 检查（与 cmd/linketic-cli/release_gate.go 对齐）
for (const key of ["POSTGRES_DSN", "REDIS_URL"]) {
  if (!get(key)) {
    addBlocker(`MISSING_${key}`, "dependencies", `缺少必需依赖连接配置 ${key}`);
  }
}
if (get("DEV_SECRETS_PATH")) {
  addBlocker("DEV_SECRETS_PATH_SET", "secrets", "生产环境严禁设置 DEV_SECRETS_PATH");
}
for (const key of ["SESSION_SECRET", "ANALYTICS_DAILY_KEY"]) {
  const val = get(key);
  if (!val) {
    addBlocker(`MISSING_${key}`, "secrets", `生产环境缺少必需密钥 ${key}`);
  } else if (val.length < 32 || /changeme|example|test|dev|placeholder/i.test(val)) {
    addBlocker(`WEAK_${key}`, "secrets", `${key} 长度不足 32 或疑似弱密钥/占位值（须与 config.Validate 对齐）`);
  }
}
const fieldEncKey = get("FIELD_ENCRYPTION_KEY");
if (!fieldEncKey) {
  addBlocker("MISSING_FIELD_ENCRYPTION_KEY", "secrets", "生产环境缺少必需密钥 FIELD_ENCRYPTION_KEY");
} else {
  const keyBytes = decodeKey(fieldEncKey);
  if (!keyBytes || keyBytes.length !== 32) {
    addBlocker(
      "INVALID_FIELD_ENCRYPTION_KEY",
      "secrets",
      "FIELD_ENCRYPTION_KEY 必须解码为 32 字节（64 位 hex 或 32 字节 base64，须与 config.Validate 对齐）",
    );
  } else if (fieldEncKey.length < 32 || /changeme|example|test|dev|placeholder/i.test(fieldEncKey)) {
    addBlocker("WEAK_FIELD_ENCRYPTION_KEY", "secrets", "FIELD_ENCRYPTION_KEY 长度不足 32 或疑似弱密钥/占位值");
  }
}
if (get("COOKIE_SECURE").toLowerCase() !== "true") {
  addBlocker("INSECURE_COOKIE", "security", "生产环境必须设置 COOKIE_SECURE=true");
}

for (const key of ["WEB_ORIGIN", "APP_ORIGIN", "STAFF_ORIGIN"]) {
  const val = get(key);
  if (!val) {
    addBlocker(`MISSING_${key}`, "origins", `缺少必需 Origin 配置 ${key}`);
  } else {
    if (!/^https:\/\//i.test(val)) {
      addBlocker(`NON_HTTPS_${key}`, "origins", `${key}=${val} 必须使用 https://`);
    }
    if (/\.test(\/|$|:)/i.test(val) || /127\.0\.0\.1|localhost/i.test(val)) {
      addBlocker(`TEST_ORIGIN_${key}`, "origins", `${key}=${val} 仍使用本地/测试域名`);
    }
  }
}
if (!get("SHORT_HOST")) {
  addBlocker("MISSING_SHORT_HOST", "domains", "缺少必需域名配置 SHORT_HOST");
}

const localOrTestHostRe = /\.test(\/|$|:)|127\.0\.0\.1|localhost/i;
for (const key of ["SHORT_HOST", "FILE_HOST", "SAAS_TARGET"]) {
  const val = get(key);
  if (val && localOrTestHostRe.test(val)) {
    addBlocker(`TEST_HOST_${key}`, "domains", `${key}=${val} 仍使用本地/测试域名`);
  }
}

// 3. 法律草案占位符与完整性检查（product/legal/*.md，缺失显式阻断）
const legalDir = path.join(ROOT, "product", "legal");
const unresolvedLegal = [];
if (!fs.existsSync(legalDir)) {
  addBlocker("LEGAL_DIR_MISSING", "legal", "无法读取 product/legal/ 目录");
} else {
  let legalCount = 0;
  for (const name of fs.readdirSync(legalDir).sort()) {
    if (!name.endsWith(".md") || name === "README.md") continue;
    legalCount += 1;
    const text = fs.readFileSync(path.join(legalDir, name), "utf8");
    const tokens = [...new Set([...text.matchAll(/\{\{([a-z0-9_]+)\}\}/gi)].map((m) => m[1]))];
    if (tokens.length > 0) {
      unresolvedLegal.push({ file: `product/legal/${name}`, tokens });
    }
  }
  if (legalCount < 9) {
    addBlocker("MISSING_LEGAL_DOCS", "legal", `product/legal/ 法律文档不足 9 份（当前=${legalCount}）`);
  }
}
if (unresolvedLegal.length > 0) {
  addBlocker(
    "LEGAL_DRAFT_UNRESOLVED",
    "legal",
    `仍有 ${unresolvedLegal.length} 份法律文本含未确认占位符（{{...}}），未经法务审签不得公开发布`,
  );
}

// 4. 套餐草案批准状态检查（product/plans.json，缺失或非法显式阻断）
const plansPath = path.join(ROOT, "product", "plans.json");
if (!fs.existsSync(plansPath)) {
  addBlocker("PLANS_FILE_MISSING", "billing", "缺少 product/plans.json，无法校验套餐审批状态");
} else {
  let plans = null;
  try {
    plans = JSON.parse(fs.readFileSync(plansPath, "utf8"));
  } catch {
    plans = null;
  }
  if (!Array.isArray(plans) || plans.length === 0) {
    addBlocker("PLANS_FILE_INVALID", "billing", "product/plans.json 格式无效或为空");
  } else {
    const unpublished = plans.filter((p) => !p?.published_at && !p?.approved);
    if (unpublished.length > 0) {
      addBlocker(
        "PLANS_DRAFT_ONLY",
        "billing",
        `product/plans.json 中 ${unpublished.length} 档套餐仍为未批准草案（缺少 published_at/approved），正式收款前需审批`,
      );
    }
  }
}

// 5. 正式品牌母版资产检查（含 static/web 与 static-src/web）
const brandAssets = [
  "static/web/brand-logo.svg",
  "static/web/logo-master.svg",
  "static-src/web/brand-logo.svg",
  "static-src/web/logo-master.svg",
  "apps/web/public/brand-logo.svg",
  "apps/web/public/logo-master.svg",
  "product/ui/logo-master.svg",
];
if (!brandAssets.some((rel) => fileExistsNonEmpty(path.join(ROOT, rel)))) {
  addBlocker(
    "BRAND_MASTER_MISSING",
    "brand",
    "未检测到正式品牌母版 Logo 文件（当前仍使用 Linketic 临时文字标占位）",
  );
}

// 6. 正式生产开放批准检查
if (!productionApproved) {
  addBlocker(
    "PRODUCTION_NOT_APPROVED",
    "release_flags",
    "缺少正式生产开放批准（需设置 PRODUCTION_APPROVED=true 或传入 --approved）",
  );
}

// 6. 外部真实发布开关安全提示
for (const key of ["ALLOW_REAL_EMAIL", "ALLOW_EXTERNAL_PUBLISH", "ALLOW_PAID_CHECKOUT"]) {
  if (get(key).toLowerCase() !== "true") {
    addWarning(`FLAG_DISABLED_${key}`, "release_flags", `${key} 未开启（未获用户明确授权前应保持 false）`);
  }
}

const report = {
  checked_at: new Date().toISOString(),
  env_file: envFilePath ? path.relative(ROOT, envFilePath) : "process.env",
  app_env: appEnv,
  passed: blockers.length === 0,
  blocker_count: blockers.length,
  warning_count: warnings.length,
  blockers,
  warnings,
  unresolved_legal: unresolvedLegal,
};

const outDir = path.join(ROOT, "artifacts", "qa");
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, "m8-release-gate.json");
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");

console.log(`=== Linketic 生产发布门禁检查 (AT-066) ===`);
console.log(`检查来源: ${report.env_file} | APP_ENV=${appEnv}`);
const envBlockers = blockers.filter((b) => !["legal", "billing", "brand"].includes(b.category));
const signoffBlockers = blockers.filter((b) => ["legal", "billing", "brand"].includes(b.category));
console.log(`阻断项总计: ${blockers.length}（环境/适配器: ${envBlockers.length} | 法务/套餐/品牌待签: ${signoffBlockers.length}） | 提示项: ${warnings.length}`);
if (envBlockers.length > 0) {
  console.error("\n--- 环境与适配器门禁 ---");
  for (const b of envBlockers) console.error(`[BLOCK] ${b.code}: ${b.detail}`);
}
if (signoffBlockers.length > 0) {
  console.error("\n--- 运营/法务/品牌待签项（绝不伪造） ---");
  for (const b of signoffBlockers) console.error(`[SIGNOFF] ${b.code}: ${b.detail}`);
}
for (const w of warnings) {
  console.log(`[WARN]  ${w.code}: ${w.detail}`);
}
console.log(`报告已写入: ${path.relative(ROOT, outPath)}`);

if (blockers.length > 0) {
  console.error("\n结论：未满足生产放行条件，已按安全默认阻断发布。");
  process.exit(1);
}
console.log("\n结论：静态门禁检查通过。");
