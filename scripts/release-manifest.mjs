#!/usr/bin/env node
/**
 * Linketic 单一版本与发布资产清单真相源（零外部依赖）
 *
 * 默认自动读取根目录 VERSION 与 db/postgres/*.sql 最高迁移编号。
 * 供离线站长手册打包、文档同步与发版校验脚本统一引用，避免多处硬编码版本导致遗漏。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_RELEASE_REPO = "Techshrr/Linketic";
// 历史回滚版本语义说明（R5：不再用于构建脚本强行改写文档中的回退命令，仅保留兼容导出）
export const DEFAULT_PREV_STABLE_EXAMPLE = "1.1.9";
// 文档中明确标注的历史起点与回滚参考版本（自动同步当前目标版本时必须保留）
export const HISTORICAL_ORIGINS = ["1.1.3", "1.1.8", "1.1.9", "1.2.0", "1.2.2", "1.2.3"];

export function validateVersion(version) {
  const value = String(version ?? "").trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) {
    throw new Error(`无效的版本号: "${version}"（期望形如 1.2.2）`);
  }
  return value;
}

export function validateSchemaVersion(schemaVersion) {
  const n = Number(schemaVersion);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`无效的 Schema 版本号: "${schemaVersion}"（期望正整数）`);
  }
  return n;
}

export function readRepoVersion(rootDir = REPO_ROOT) {
  const versionFile = path.join(rootDir, "VERSION");
  if (!fs.existsSync(versionFile)) {
    throw new Error(`未找到 VERSION 文件: ${versionFile}`);
  }
  return validateVersion(fs.readFileSync(versionFile, "utf8").trim());
}

export function readRepoSchemaVersion(rootDir = REPO_ROOT) {
  const sqlDir = path.join(rootDir, "db", "postgres");
  if (!fs.existsSync(sqlDir)) {
    throw new Error(`未找到迁移目录: ${sqlDir}`);
  }
  let max = 0;
  for (const name of fs.readdirSync(sqlDir)) {
    const m = name.match(/^(\d+)_.*\.sql$/);
    if (!m) continue;
    const num = Number.parseInt(m[1], 10);
    if (num > max) max = num;
  }
  if (max <= 0) {
    throw new Error(`迁移目录中未找到有效编号的 SQL 文件: ${sqlDir}`);
  }
  return max;
}

export function formatSchemaPad(schemaVersion) {
  const n = validateSchemaVersion(schemaVersion);
  return String(n).padStart(3, "0");
}

export function buildReleaseManifest(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT;
  const repo = String(options.repo ?? DEFAULT_RELEASE_REPO).trim();
  const version = options.version != null
    ? validateVersion(options.version)
    : readRepoVersion(rootDir);
  const schemaVersion = options.schemaVersion != null
    ? validateSchemaVersion(options.schemaVersion)
    : readRepoSchemaVersion(rootDir);
  const defaultPrev = version === DEFAULT_PREV_STABLE_EXAMPLE ? "1.1.8" : DEFAULT_PREV_STABLE_EXAMPLE;
  const prevStableExample = options.prevStableExample != null
    ? validateVersion(options.prevStableExample)
    : defaultPrev;

  const schemaPad = formatSchemaPad(schemaVersion);
  const schemaTag = `v${schemaVersion}`;
  const nativeTarball = `linketic-v${version}-linux-amd64.tar.gz`;
  const dockerBundleTarball = `linketic-v${version}-docker-bundle.tar.gz`;
  const dockerImagesTarball = `linketic-v${version}-docker-images-amd64.tar.gz`;
  const manualHtml = `Linketic-v${version}-operator-manual-zh.html`;
  const quickstartHtml = `Linketic-v${version}-quickstart-zh.html`;
  const cheatsheetHtml = `Linketic-v${version}-cheatsheet-zh.html`;
  const worksheetHtml = `Linketic-v${version}-config-worksheet-zh.html`;

  return {
    version,
    tag: `v${version}`,
    stage: `V${version}`,
    schemaVersion,
    schemaPad,
    schemaTag,
    schemaRange: `001–${schemaPad}`,
    nativeTarball,
    dockerBundleTarball,
    dockerImagesTarball,
    manualHtml,
    quickstartHtml,
    cheatsheetHtml,
    worksheetHtml,
    dockerImage: `linketic/linketic:${version}`,
    releaseBaseExample: `https://github.com/${repo}/releases/download/v${version}`,
    prevStableExample,
    prevStableImageExample: `linketic/linketic:${prevStableExample}`,
    prevStableNote: "历史回滚示例，非当前安装目标",
    historicalOrigins: [...HISTORICAL_ORIGINS],
    coreAssets: [
      nativeTarball,
      dockerBundleTarball,
      dockerImagesTarball,
      manualHtml,
      "SHA256SUMS",
    ],
  };
}
