/**
 * Linketic 更新日志公共工具与校验规则（零外部依赖）
 * 供 validate-changelog.mjs、sync-changelog-release.mjs 与发布回归测试统一复用。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_RELEASES_PATH = path.join(REPO_ROOT, "product", "changelog", "releases.json");
export const DEFAULT_CANDIDATE_PATH = path.join(REPO_ROOT, "product", "changelog", "candidate.json");
export const DEFAULT_TIMEZONE = "Asia/Shanghai";
export const ALLOWED_CATEGORIES = Object.freeze(["新增", "优化", "修复"]);
export const ALLOWED_CHANNELS = Object.freeze(["正式版", "预发布"]);
export const GHOST_VERSIONS = Object.freeze(["v1.0.0", "v1.2.8"]);

/** 已知不可缺失的早期历史版本锚点集合（仅作防误删下限，不限制未来新增版本） */
export const HISTORICAL_BASELINE_TAGS = Object.freeze([
  "v1.1.1",
  "v1.1.2",
  "v1.1.3",
  "v1.1.4",
  "v1.1.5",
  "v1.1.6",
  "v1.1.7",
  "v1.1.8",
  "v1.1.9",
  "v1.2.0",
  "v1.2.1",
  "v1.2.2",
  "v1.2.3",
  "v1.2.4",
  "v1.2.5",
  "v1.2.6",
  "v1.2.7",
  "v1.3.0",
  "v1.3.1",
  "v1.3.2",
  "v1.3.3",
  "v1.4.0",
  "v1.5.0",
]);

const SEMVER_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|XXX)\b|待补充|占位文案|占位符/i;
const TOKEN_LEAK_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/;
const GITHUB_URL_RE = /(?:https?:\/\/)?(?:www\.)?(?:github\.com|api\.github\.com|raw\.githubusercontent\.com|gist\.github\.com)\/[^\s"'<>)]+/gi;
const REPO_SLUG_RE = /\bTechshrr\/Linketic\b/gi;

export function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = version.trim().match(SEMVER_RE);
  if (!match) return null;
  return {
    raw: version.trim(),
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** 按 SemVer 倒序比较（v1.2.10 在 v1.2.9 之前；同号正式版在预发布之前） */
export function compareSemverDesc(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return -1;
  if (bPre.length === 0) return 1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return 1;
    if (bi === undefined) return -1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(bi, 10) - Number.parseInt(ai, 10);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? 1 : -1;
    } else if (ai !== bi) {
      return ai < bi ? 1 : -1;
    }
  }
  return 0;
}

export function isValidUtcIso(value) {
  if (typeof value !== "string" || !UTC_ISO_RE.test(value.trim())) return false;
  const ts = Date.parse(value.trim());
  return Number.isFinite(ts);
}

/** 将 UTC ISO 时间换算为北京时间（UTC+8）YYYY-MM-DD */
export function toBeijingDate(utcIso) {
  if (!isValidUtcIso(utcIso)) {
    throw new Error(`无效的 UTC 时间戳: ${String(utcIso)}`);
  }
  const shifted = new Date(Date.parse(utcIso.trim()) + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export function compareReleaseOrderDesc(a, b) {
  const ta = Date.parse(a.published_at);
  const tb = Date.parse(b.published_at);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  return compareSemverDesc(a.version, b.version);
}

export function sortReleasesDesc(releases) {
  return [...releases].sort(compareReleaseOrderDesc);
}

/** 仅从正式版中选出最新正式版，预发布版绝不抢占「最新正式版」标识 */
export function findLatestStableVersion(releases) {
  const stable = releases.filter((item) => item.channel === "正式版" && item.prerelease === false);
  if (stable.length === 0) return null;
  const sorted = sortReleasesDesc(stable);
  return sorted[0]?.version ?? null;
}

export function groupChangesByCategory(changes) {
  const groups = [];
  for (const category of ALLOWED_CATEGORIES) {
    const items = changes.filter((item) => item.type === category).map((item) => item.text);
    if (items.length > 0) {
      groups.push({ type: category, items });
    }
  }
  return groups;
}

export function findForbiddenGitHubUrls(text) {
  if (typeof text !== "string" || !text) return [];
  const matches = [];
  for (const m of text.matchAll(GITHUB_URL_RE)) {
    matches.push(m[0]);
  }
  for (const m of text.matchAll(REPO_SLUG_RE)) {
    matches.push(m[0]);
  }
  return Array.from(new Set(matches));
}

export function listGitVersionTags(rootDir = REPO_ROOT) {
  try {
    const output = execFileSync(
      "git",
      ["for-each-ref", "--format=%(refname:short)", "refs/tags/"],
      { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((tag) => parseSemver(tag) !== null);
  } catch {
    return null;
  }
}

export function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function loadChangelogFiles({
  releasesPath = DEFAULT_RELEASES_PATH,
  candidatePath = DEFAULT_CANDIDATE_PATH,
} = {}) {
  const releasesDoc = readJsonFile(releasesPath);
  const candidateDoc = candidatePath && fs.existsSync(candidatePath) ? readJsonFile(candidatePath) : null;
  return { releasesDoc, candidateDoc };
}

function validateChangesList(changes, label, errors) {
  if (!Array.isArray(changes) || changes.length === 0) {
    errors.push(`${label} 的 changes 必须为非空数组`);
    return 0;
  }
  const seenTexts = new Set();
  for (let i = 0; i < changes.length; i += 1) {
    const item = changes[i];
    const itemLabel = `${label}.changes[${i}]`;
    if (!item || typeof item !== "object") {
      errors.push(`${itemLabel} 必须为对象`);
      continue;
    }
    if (!ALLOWED_CATEGORIES.includes(item.type)) {
      errors.push(`${itemLabel}.type 非法: "${String(item.type)}"（仅允许 ${ALLOWED_CATEGORIES.join(" / ")}）`);
    }
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) {
      errors.push(`${itemLabel}.text 不能为空`);
      continue;
    }
    if (seenTexts.has(text)) {
      errors.push(`${itemLabel}.text 与同版本其他条目重复: "${text}"`);
    }
    seenTexts.add(text);
    if (PLACEHOLDER_RE.test(text)) {
      errors.push(`${itemLabel}.text 存在占位文案: "${text}"`);
    }
    if (TOKEN_LEAK_RE.test(text)) {
      errors.push(`${itemLabel}.text 疑似包含敏感令牌`);
    }
    const ghHits = findForbiddenGitHubUrls(text);
    if (ghHits.length > 0) {
      errors.push(`${itemLabel}.text 包含禁止的公开 GitHub 链接: ${ghHits.join(", ")}`);
    }
  }
  return changes.length;
}

export function validateChangelogData({
  releasesDoc,
  candidateDoc = null,
  expectedTags = null,
  requireBaseline = true,
  requireCandidate = false,
} = {}) {
  const errors = [];
  const warnings = [];
  const seenVersions = new Set();
  let totalItems = 0;
  let stableCount = 0;
  let prereleaseCount = 0;

  if (!releasesDoc || typeof releasesDoc !== "object") {
    errors.push("releases.json 根节点必须为对象");
    return {
      ok: false,
      errors,
      warnings,
      stats: { total: 0, stable: 0, prerelease: 0, items: 0, latestStable: null, candidateVersion: null },
    };
  }

  if (releasesDoc.schema_version !== 1) {
    errors.push(`releases.json schema_version 必须为 1，实际为 ${String(releasesDoc.schema_version)}`);
  }
  if (releasesDoc.timezone !== DEFAULT_TIMEZONE) {
    errors.push(`releases.json timezone 必须为 ${DEFAULT_TIMEZONE}，实际为 ${String(releasesDoc.timezone)}`);
  }
  if (!Array.isArray(releasesDoc.releases) || releasesDoc.releases.length === 0) {
    errors.push("releases.json releases 必须为非空数组");
    return {
      ok: false,
      errors,
      warnings,
      stats: { total: 0, stable: 0, prerelease: 0, items: 0, latestStable: null, candidateVersion: null },
    };
  }

  const releases = releasesDoc.releases;
  for (let i = 0; i < releases.length; i += 1) {
    const rel = releases[i];
    const label = `releases[${i}]`;
    if (!rel || typeof rel !== "object") {
      errors.push(`${label} 必须为对象`);
      continue;
    }

    const version = typeof rel.version === "string" ? rel.version.trim() : "";
    const entryLabel = version ? `${label}(${version})` : label;

    if (!parseSemver(version)) {
      errors.push(`${entryLabel}.version 不是合法 SemVer 标签: "${version}"`);
    } else if (seenVersions.has(version)) {
      errors.push(`存在重复版本: ${version}`);
    } else {
      seenVersions.add(version);
    }

    if (GHOST_VERSIONS.includes(version)) {
      errors.push(`禁止将无对应发布记录的幽灵版本写入正式历史: ${version}`);
    }

    if (!isValidUtcIso(rel.published_at)) {
      errors.push(`${entryLabel}.published_at 必须是合法的 UTC ISO-8601 时间（以 Z 结尾）: "${String(rel.published_at)}"`);
    } else {
      const expectedDate = toBeijingDate(rel.published_at);
      if (rel.date !== expectedDate) {
        errors.push(`${entryLabel}.date 应为北京时间 ${expectedDate}（由 ${rel.published_at} 换算），实际为 "${String(rel.date)}"`);
      }
    }

    if (!ALLOWED_CHANNELS.includes(rel.channel)) {
      errors.push(`${entryLabel}.channel 非法: "${String(rel.channel)}"（仅允许 正式版 / 预发布）`);
    } else {
      const expectedPrerelease = rel.channel === "预发布";
      if (typeof rel.prerelease !== "boolean" || rel.prerelease !== expectedPrerelease) {
        errors.push(`${entryLabel}.prerelease 必须为 ${expectedPrerelease} 以匹配 channel="${rel.channel}"`);
      }
      if (expectedPrerelease) prereleaseCount += 1;
      else stableCount += 1;
    }

    const title = typeof rel.title === "string" ? rel.title.trim() : "";
    if (!title) {
      errors.push(`${entryLabel}.title 不能为空`);
    } else {
      if (PLACEHOLDER_RE.test(title)) {
        errors.push(`${entryLabel}.title 存在占位文案: "${title}"`);
      }
      if (TOKEN_LEAK_RE.test(title)) {
        errors.push(`${entryLabel}.title 疑似包含敏感令牌`);
      }
      const ghHits = findForbiddenGitHubUrls(title);
      if (ghHits.length > 0) {
        errors.push(`${entryLabel}.title 包含禁止的公开 GitHub 链接: ${ghHits.join(", ")}`);
      }
    }

    const sourceRef = typeof rel.source_ref === "string" ? rel.source_ref.trim() : "";
    if (!sourceRef) {
      errors.push(`${entryLabel}.source_ref 不能为空`);
    } else {
      const ghHits = findForbiddenGitHubUrls(sourceRef);
      if (ghHits.length > 0) {
        errors.push(`${entryLabel}.source_ref 包含禁止的公开 GitHub 链接: ${ghHits.join(", ")}`);
      }
    }

    totalItems += validateChangesList(rel.changes, entryLabel, errors);

    if (i > 0) {
      const prev = releases[i - 1];
      if (prev && isValidUtcIso(prev.published_at) && isValidUtcIso(rel.published_at)) {
        const order = compareReleaseOrderDesc(prev, rel);
        if (order > 0) {
          errors.push(
            `版本排序错误：${prev.version} (${prev.published_at}) 不得排在 ${rel.version} (${rel.published_at}) 之前`,
          );
        }
      }
    }
  }

  if (requireBaseline) {
    for (const baseTag of HISTORICAL_BASELINE_TAGS) {
      if (!seenVersions.has(baseTag)) {
        errors.push(`缺失已知历史版本记录: ${baseTag}`);
      }
    }
  }

  if (Array.isArray(expectedTags)) {
    for (const tag of expectedTags) {
      if (!parseSemver(tag) || GHOST_VERSIONS.includes(tag)) continue;
      if (!seenVersions.has(tag)) {
        errors.push(`缺失仓库已有发布标签对应的更新日志: ${tag}`);
      }
    }
  }

  let candidateVersion = null;
  if (candidateDoc === null || candidateDoc === undefined) {
    if (requireCandidate) {
      errors.push("缺少 candidate.json 候选版本文件");
    }
  } else if (typeof candidateDoc !== "object") {
    errors.push("candidate.json 根节点必须为对象");
  } else if (candidateDoc.status === "idle") {
    if (candidateDoc.schema_version !== 1) {
      errors.push(`candidate.json schema_version 必须为 1，实际为 ${String(candidateDoc.schema_version)}`);
    }
    if (candidateDoc.version !== null && candidateDoc.version !== undefined) {
      errors.push(`candidate.json 处于 idle 状态时 version 必须为 null，实际为 "${String(candidateDoc.version)}"`);
    }
    if (requireCandidate) {
      errors.push("当前 candidate.json 为 idle 状态，缺少待发布候选版本");
    }
  } else {
    if (candidateDoc.schema_version !== 1) {
      errors.push(`candidate.json schema_version 必须为 1，实际为 ${String(candidateDoc.schema_version)}`);
    }
    if (candidateDoc.status !== "candidate") {
      errors.push(`candidate.json status 必须为 "candidate"，实际为 "${String(candidateDoc.status)}"`);
    }
    const ver = typeof candidateDoc.version === "string" ? candidateDoc.version.trim() : "";
    if (!parseSemver(ver)) {
      errors.push(`candidate.json version 不是合法 SemVer 标签: "${ver}"`);
    } else {
      candidateVersion = ver;
      if (seenVersions.has(ver)) {
        errors.push(`candidate.json version (${ver}) 已存在于 releases.json，请清空或推进候选版本`);
      }
      if (GHOST_VERSIONS.includes(ver)) {
        errors.push(`candidate.json 禁止使用幽灵版本: ${ver}`);
      }
    }
    if (!ALLOWED_CHANNELS.includes(candidateDoc.channel)) {
      errors.push(`candidate.json channel 非法: "${String(candidateDoc.channel)}"`);
    } else {
      const expectedPre = candidateDoc.channel === "预发布";
      if (typeof candidateDoc.prerelease !== "boolean" || candidateDoc.prerelease !== expectedPre) {
        errors.push(`candidate.json prerelease 必须为 ${expectedPre}`);
      }
    }
    if (candidateDoc.published_at !== null && candidateDoc.published_at !== undefined) {
      errors.push("candidate.json 尚未正式发布，published_at 必须为 null");
    }
    if (candidateDoc.date !== null && candidateDoc.date !== undefined) {
      errors.push("candidate.json 尚未正式发布，date 必须为 null");
    }
    const title = typeof candidateDoc.title === "string" ? candidateDoc.title.trim() : "";
    if (!title) errors.push("candidate.json title 不能为空");
    else if (PLACEHOLDER_RE.test(title)) errors.push(`candidate.json title 存在占位文案: "${title}"`);
    const summary = typeof candidateDoc.summary === "string" ? candidateDoc.summary.trim() : "";
    if (!summary) errors.push("candidate.json summary 不能为空");
    else if (PLACEHOLDER_RE.test(summary)) errors.push(`candidate.json summary 存在占位文案: "${summary}"`);
    const ghTitleHits = findForbiddenGitHubUrls(`${title}\n${summary}`);
    if (ghTitleHits.length > 0) {
      errors.push(`candidate.json 包含禁止的公开 GitHub 链接: ${ghTitleHits.join(", ")}`);
    }
    validateChangesList(candidateDoc.changes, `candidate(${ver || "unknown"})`, errors);
  }

  const latestStable = findLatestStableVersion(releases);
  if (stableCount > 0 && !latestStable) {
    errors.push("无法计算最新正式版");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      total: releases.length,
      stable: stableCount,
      prerelease: prereleaseCount,
      items: totalItems,
      latestStable,
      candidateVersion,
    },
  };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function decodeHtmlEntities(str) {
  return String(str)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}

/** 校验静态构建出的 /changelog HTML 文件内容是否与结构化真相源一致且无泄漏 */
export function validateChangelogHtml(
  html,
  releasesDoc,
  { expectedTag = null, requireReleaseMode = false } = {},
) {
  const errors = [];
  if (typeof html !== "string" || html.trim().length === 0) {
    return { ok: false, errors: ["更新日志 HTML 内容为空"] };
  }

  const ghHits = findForbiddenGitHubUrls(html);
  if (ghHits.length > 0) {
    errors.push(`公开更新日志 HTML 包含禁止的 GitHub 仓库或 API 链接: ${ghHits.join(", ")}`);
  }

  if (TOKEN_LEAK_RE.test(html)) {
    errors.push("公开更新日志 HTML 疑似包含未脱敏令牌");
  }

  for (const ghost of GHOST_VERSIONS) {
    const re = new RegExp(`\\b${escapeRegExp(ghost)}\\b`);
    if (re.test(html)) {
      errors.push(`公开更新日志 HTML 包含禁止出现的幽灵版本: ${ghost}`);
    }
  }

  if (PLACEHOLDER_RE.test(html.replace(/<script[\s\S]*?<\/script>/gi, ""))) {
    errors.push("公开更新日志 HTML 存在占位文案");
  }

  // 检查重复版本 <article id="v..."> 锚点（防止双计或重复渲染）
  const articleCounts = new Map();
  const articleAnchorRe = /<article\b[^>]*\bid="(v[^"]+)"/gi;
  for (const match of html.matchAll(articleAnchorRe)) {
    const id = match[1];
    articleCounts.set(id, (articleCounts.get(id) ?? 0) + 1);
  }
  for (const [id, count] of articleCounts.entries()) {
    if (count > 1) {
      errors.push(`更新日志 HTML 存在重复版本锚点 id="${id}"（出现 ${count} 次）`);
    }
  }

  const releases = Array.isArray(releasesDoc?.releases) ? releasesDoc.releases : [];
  const stableCount = releases.filter((r) => r.channel === "正式版" && r.prerelease === false).length;
  const prereleaseCount = releases.filter((r) => r.channel === "预发布" || r.prerelease === true).length;

  // 严格校验 hero 统计与筛选栏计数（防止双计或与真相源脱节）
  const heroStableMatch = html.match(/<strong>\s*(\d+)\s*<\/strong>\s*个正式版/);
  if (!heroStableMatch) {
    errors.push(`更新日志 HTML 缺少 hero 正式版计数（预期 <strong>${stableCount}</strong> 个正式版）`);
  } else if (Number.parseInt(heroStableMatch[1], 10) !== stableCount) {
    errors.push(
      `更新日志 HTML hero 正式版计数不一致：预期 ${stableCount}，实际 ${heroStableMatch[1]}`,
    );
  }

  const heroPreMatch = html.match(/<strong>\s*(\d+)\s*<\/strong>\s*个预发布/);
  if (!heroPreMatch) {
    errors.push(`更新日志 HTML 缺少 hero 预发布计数（预期 <strong>${prereleaseCount}</strong> 个预发布）`);
  } else if (Number.parseInt(heroPreMatch[1], 10) !== prereleaseCount) {
    errors.push(
      `更新日志 HTML hero 预发布计数不一致：预期 ${prereleaseCount}，实际 ${heroPreMatch[1]}`,
    );
  }

  const clCountMatch = html.match(/<output\b[^>]*\bid="cl-count"[^>]*>\s*([^<]*?)\s*<\/output>/i);
  const expectedClCount = `${stableCount} 个正式版`;
  if (!clCountMatch) {
    errors.push(`更新日志 HTML 缺少计数输出节点 id="cl-count"（预期 "${expectedClCount}"）`);
  } else if (clCountMatch[1].trim() !== expectedClCount) {
    errors.push(
      `更新日志 HTML 计数输出节点 id="cl-count" 不一致：预期 "${expectedClCount}"，实际 "${clCountMatch[1].trim()}"`,
    );
  }

  for (const rel of releases) {
    if (!html.includes(`id="${rel.version}"`)) {
      errors.push(`更新日志 HTML 缺少版本锚点 id="${rel.version}"`);
    }
    if (!html.includes(`datetime="${rel.published_at}"`)) {
      errors.push(`更新日志 HTML 缺少 ${rel.version} 的语义化时间戳 datetime="${rel.published_at}"`);
    }
    if (!html.includes(rel.date)) {
      errors.push(`更新日志 HTML 缺少 ${rel.version} 的北京时间日期 ${rel.date}`);
    }
  }

  if (requireReleaseMode) {
    if (html.includes("候选预览 · 尚未发布")) {
      errors.push("正式发布模式禁止更新日志 HTML 包含“候选预览 · 尚未发布”文案");
    }
    if (html.includes('class="cl-candidate"')) {
      errors.push('正式发布模式禁止更新日志 HTML 包含候选区块 class="cl-candidate"');
    }
    if (html.includes('id="candidate-')) {
      errors.push('正式发布模式禁止更新日志 HTML 包含候选锚点 id="candidate-..."');
    }
  }

  if (expectedTag) {
    const escapedExpected = escapeRegExp(expectedTag);
    const expectedArticleRe = new RegExp(
      `<article\\b[^>]*\\bid="${escapedExpected}"[^>]*>[\\s\\S]*?<\\/article>`,
    );
    const expectedArticleMatch = html.match(expectedArticleRe);
    if (!html.includes(`id="${expectedTag}"`)) {
      errors.push(`更新日志 HTML 未包含目标版本锚点 id="${expectedTag}"`);
    }

    if (requireReleaseMode) {
      const expectedEntry = releases.find((r) => r.version === expectedTag) ?? null;
      if (!expectedEntry) {
        errors.push(`releases.json 中未找到目标正式发布版本 ${expectedTag}`);
      } else if (!expectedArticleMatch) {
        errors.push(`更新日志 HTML 缺少目标版本完整的 <article id="${expectedTag}"> 区块`);
      } else {
        const articleHtml = expectedArticleMatch[0];
        if (!articleHtml.includes(`datetime="${expectedEntry.published_at}"`)) {
          errors.push(
            `目标版本区块 ${expectedTag} 缺少语义化时间戳 datetime="${expectedEntry.published_at}"`,
          );
        }
        if (!articleHtml.includes(expectedEntry.date)) {
          errors.push(`目标版本区块 ${expectedTag} 缺少北京时间日期 ${expectedEntry.date}`);
        }
        if (!articleHtml.includes(`data-channel="${expectedEntry.channel}"`)) {
          errors.push(
            `目标版本区块 ${expectedTag} 缺少渠道属性 data-channel="${expectedEntry.channel}"`,
          );
        }
        const rawTitle = typeof expectedEntry.title === "string" ? expectedEntry.title : "";
        if (
          rawTitle &&
          !articleHtml.includes(rawTitle) &&
          !articleHtml.includes(escapeHtml(rawTitle)) &&
          !decodeHtmlEntities(articleHtml).includes(rawTitle)
        ) {
          errors.push(`目标版本区块 ${expectedTag} 缺少匹配标题 "${rawTitle}"`);
        }
      }
    }
  }

  const latestStable = findLatestStableVersion(releases);
  if (latestStable) {
    const badgeMatches = html.match(/class="cl-badge cl-badge-latest"[^>]*>最新正式版</g) ?? [];
    if (badgeMatches.length !== 1) {
      errors.push(`最新正式版徽标数量必须严格为 1，实际为 ${badgeMatches.length}`);
    }
    const latestArticleRe = new RegExp(
      `<article\\b[^>]*\\bid="${escapeRegExp(latestStable)}"[^>]*>[\\s\\S]*?<\\/article>`,
    );
    const latestArticle = html.match(latestArticleRe);
    if (!latestArticle || !latestArticle[0].includes("最新正式版")) {
      errors.push(`最新正式版徽标未归属于 ${latestStable}`);
    }
    if (requireReleaseMode && expectedTag) {
      const expectedEntry = releases.find((r) => r.version === expectedTag) ?? null;
      if (expectedEntry && !expectedEntry.prerelease && expectedTag === latestStable) {
        if (badgeMatches.length !== 1 || !latestArticle || !latestArticle[0].includes("最新正式版")) {
          errors.push(`正式发布目标版本 ${expectedTag} 必须独占唯一的“最新正式版”徽标`);
        }
      }
    }
  }

  // 确认预发布版本未抢占最新正式版徽标
  for (const rel of releases.filter((r) => r.prerelease)) {
    const preArticleRe = new RegExp(
      `<article\\b[^>]*\\bid="${escapeRegExp(rel.version)}"[^>]*>[\\s\\S]*?<\\/article>`,
    );
    const preArticle = html.match(preArticleRe);
    if (preArticle && preArticle[0].includes("最新正式版")) {
      errors.push(`预发布版本 ${rel.version} 不得显示“最新正式版”徽标`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function resolveChangelogHtmlPath(inputPath) {
  const resolved = path.resolve(inputPath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    return resolved;
  }
  const candidates = [
    path.join(resolved, "changelog", "index.html"),
    path.join(resolved, "changelog.html"),
    path.join(resolved, "web", "changelog", "index.html"),
    path.join(resolved, "static-src", "web", "changelog", "index.html"),
    path.join(resolved, "static", "web", "changelog", "index.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return path.join(resolved, "changelog", "index.html");
}
