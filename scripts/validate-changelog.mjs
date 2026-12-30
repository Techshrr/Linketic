#!/usr/bin/env node
/**
 * 离线校验 Linketic 更新日志结构化数据与静态构建 HTML（零外部依赖，无网络请求）
 *
 * 用法：
 *   node scripts/validate-changelog.mjs
 *   node scripts/validate-changelog.mjs --check-html apps/web/dist
 *   node scripts/validate-changelog.mjs --releases <path> --candidate <path> --skip-git-tags --json
 */
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CANDIDATE_PATH,
  DEFAULT_RELEASES_PATH,
  REPO_ROOT,
  listGitVersionTags,
  loadChangelogFiles,
  parseSemver,
  resolveChangelogHtmlPath,
  validateChangelogData,
  validateChangelogHtml,
} from "./changelog-utils.mjs";

function parseArgs(argv) {
  const opts = {
    releasesPath: DEFAULT_RELEASES_PATH,
    candidatePath: DEFAULT_CANDIDATE_PATH,
    checkHtml: null,
    releaseTag: null,
    skipGitTags: false,
    strictCandidate: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--releases" && argv[i + 1]) {
      opts.releasesPath = path.resolve(argv[++i]);
    } else if (arg === "--candidate" && argv[i + 1]) {
      opts.candidatePath = path.resolve(argv[++i]);
    } else if (arg === "--check-html" && argv[i + 1]) {
      opts.checkHtml = argv[++i];
    } else if (arg === "--release-tag" && argv[i + 1]) {
      opts.releaseTag = argv[++i].trim();
    } else if (arg === "--skip-git-tags") {
      opts.skipGitTags = true;
    } else if (arg === "--strict-candidate") {
      opts.strictCandidate = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/validate-changelog.mjs [--releases <file>] [--candidate <file>] [--release-tag <vX.Y.Z>] [--check-html <dir|file>] [--skip-git-tags] [--strict-candidate] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`未知或缺少值的参数: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { releasesDoc, candidateDoc } = loadChangelogFiles({
    releasesPath: opts.releasesPath,
    candidatePath: opts.candidatePath,
  });

  const expectedTags = opts.skipGitTags ? null : listGitVersionTags(REPO_ROOT);
  const dataResult = validateChangelogData({
    releasesDoc,
    candidateDoc,
    expectedTags,
    requireBaseline: true,
    requireCandidate: opts.strictCandidate,
  });

  const allErrors = [...dataResult.errors];
  if (opts.releaseTag !== null) {
    if (!parseSemver(opts.releaseTag)) {
      allErrors.push(`--release-tag 不是合法 SemVer 标签: "${opts.releaseTag}"`);
    } else {
      const releases = Array.isArray(releasesDoc?.releases) ? releasesDoc.releases : [];
      if (!releases.some((item) => item.version === opts.releaseTag)) {
        allErrors.push(`releases.json 中未找到正式发布目标版本 ${opts.releaseTag}`);
      }
    }
    if (!candidateDoc || typeof candidateDoc !== "object") {
      allErrors.push("正式发布模式要求存在 candidate.json 且 status=\"idle\"、version=null");
    } else if (
      candidateDoc.status !== "idle" ||
      (candidateDoc.version !== null && candidateDoc.version !== undefined)
    ) {
      allErrors.push(
        `正式发布模式要求 candidate.json 必须为 status="idle" 且 version=null，当前 status="${String(candidateDoc.status)}"、version=${JSON.stringify(candidateDoc.version ?? null)}`,
      );
    }
  }

  let htmlCheckedPath = null;
  if (opts.checkHtml) {
    htmlCheckedPath = resolveChangelogHtmlPath(opts.checkHtml);
    if (!fs.existsSync(htmlCheckedPath)) {
      allErrors.push(`未找到待校验的更新日志 HTML: ${htmlCheckedPath}`);
    } else {
      const html = fs.readFileSync(htmlCheckedPath, "utf8");
      const htmlResult = validateChangelogHtml(html, releasesDoc, {
        expectedTag: opts.releaseTag,
        requireReleaseMode: opts.releaseTag !== null,
      });
      allErrors.push(...htmlResult.errors);
    }
  }

  const report = {
    ok: allErrors.length === 0,
    releaseTag: opts.releaseTag,
    stats: dataResult.stats,
    gitTagsChecked: Array.isArray(expectedTags) ? expectedTags.length : null,
    htmlCheckedPath,
    errors: allErrors,
    warnings: dataResult.warnings,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    const s = report.stats;
    console.log(
      `更新日志校验通过：共 ${s.total} 个版本（正式版 ${s.stable}，预发布 ${s.prerelease}，条目 ${s.items}，最新正式版 ${s.latestStable}${s.candidateVersion ? `，候选 ${s.candidateVersion}` : ""}）${opts.releaseTag ? `，已满足正式发布目标 ${opts.releaseTag}` : ""}`,
    );
    if (htmlCheckedPath) {
      console.log(`静态 HTML 校验通过：${htmlCheckedPath}`);
    }
  } else {
    console.error("更新日志校验失败：");
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`更新日志校验异常：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
