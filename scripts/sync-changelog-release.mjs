#!/usr/bin/env node
/**
 * Linketic 更新日志发布元数据只读核验脚本（绝不修改历史标签或 GitHub Release）
 *
 * 用法示例：
 *   node scripts/sync-changelog-release.mjs --tag v1.5.0 --verify-release
 *   node scripts/sync-changelog-release.mjs --tag v1.5.0 --release-json release.json --verify-release
 *   node scripts/sync-changelog-release.mjs --tag v1.5.0 --check-html apps/web/dist
 *   node scripts/sync-changelog-release.mjs --tag v1.5.0 --check-image linketic/linketic:1.5.0
 *   node scripts/sync-changelog-release.mjs --tag v1.5.0 --check-archive linketic-v1.5.0-linux-amd64.tar.gz
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_CANDIDATE_PATH,
  DEFAULT_RELEASES_PATH,
  loadChangelogFiles,
  parseSemver,
  readJsonFile,
  resolveChangelogHtmlPath,
  toBeijingDate,
  validateChangelogHtml,
} from "./changelog-utils.mjs";

const DEFAULT_REPO = "Techshrr/Linketic";

function parseArgs(argv) {
  const opts = {
    tag: null,
    repo: DEFAULT_REPO,
    releasesPath: DEFAULT_RELEASES_PATH,
    candidatePath: DEFAULT_CANDIDATE_PATH,
    verifyRelease: false,
    releaseJsonPath: null,
    checkHtml: null,
    checkImage: null,
    checkArchive: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag" && argv[i + 1]) {
      opts.tag = argv[++i].trim();
    } else if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i].trim();
    } else if (arg === "--releases" && argv[i + 1]) {
      opts.releasesPath = path.resolve(argv[++i]);
    } else if (arg === "--candidate" && argv[i + 1]) {
      opts.candidatePath = path.resolve(argv[++i]);
    } else if (arg === "--verify-release") {
      opts.verifyRelease = true;
    } else if (arg === "--release-json" && argv[i + 1]) {
      opts.releaseJsonPath = path.resolve(argv[++i]);
    } else if (arg === "--check-html" && argv[i + 1]) {
      opts.checkHtml = argv[++i];
    } else if (arg === "--check-image" && argv[i + 1]) {
      opts.checkImage = argv[++i].trim();
    } else if (arg === "--check-archive" && argv[i + 1]) {
      opts.checkArchive = path.resolve(argv[++i]);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/sync-changelog-release.mjs --tag <vX.Y.Z> [--verify-release] [--release-json <file>] [--repo <owner/repo>] [--check-html <dir|file>] [--check-image <image:tag>] [--check-archive <tar.gz>] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`未知或缺少值的参数: ${arg}`);
    }
  }
  return opts;
}

function fetchReleaseMetadata(repo, tag, releaseJsonPath) {
  if (releaseJsonPath) {
    return readJsonFile(releaseJsonPath);
  }
  const output = execFileSync(
    "gh",
    ["api", `repos/${repo}/releases/tags/${tag}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(output);
}

function normalizeIsoSecond(iso) {
  if (typeof iso !== "string") return "";
  const ts = Date.parse(iso.trim());
  if (!Number.isFinite(ts)) return iso.trim();
  return new Date(Math.floor(ts / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

function verifyReleaseAgainstRecord(releaseMeta, entry, expectedTag, errors) {
  if (!releaseMeta || typeof releaseMeta !== "object") {
    errors.push("Release 元数据为空或不是有效 JSON 对象");
    return;
  }
  if (releaseMeta.draft === true) {
    errors.push(`GitHub Release ${expectedTag} 仍处于草稿状态 (draft=true)`);
  }
  const actualTag = String(releaseMeta.tag_name ?? releaseMeta.tagName ?? "").trim();
  if (actualTag !== expectedTag) {
    errors.push(`Release 标签不一致：预期 ${expectedTag}，实际 ${actualTag || "(空)"}`);
  }
  const actualPre = Boolean(releaseMeta.prerelease ?? releaseMeta.isPrerelease);
  if (actualPre !== entry.prerelease) {
    errors.push(`发布渠道不一致：releases.json prerelease=${entry.prerelease}，实际 Release prerelease=${actualPre}`);
  }
  const actualPublishedAt = String(releaseMeta.published_at ?? releaseMeta.publishedAt ?? "").trim();
  if (!actualPublishedAt) {
    errors.push(`Release ${expectedTag} 缺少 published_at`);
    return;
  }
  if (normalizeIsoSecond(actualPublishedAt) !== normalizeIsoSecond(entry.published_at)) {
    errors.push(
      `published_at 漂移：releases.json=${entry.published_at}，实际 Release=${actualPublishedAt}`,
    );
  }
  const actualBjtDate = toBeijingDate(actualPublishedAt);
  if (actualBjtDate !== entry.date) {
    errors.push(`北京时间日期漂移：releases.json=${entry.date}，按实际 Release 换算=${actualBjtDate}`);
  }
}

function readChangelogHtmlFromImage(imageTag) {
  const probeScript = [
    "for p in /app/static-src/web/changelog/index.html /app/static/web/changelog/index.html /app/web/changelog/index.html; do",
    "  if [ -f \"$p\" ]; then cat \"$p\"; exit 0; fi",
    "done",
    "echo '__LINKETIC_MISSING_CHANGELOG_HTML__' >&2; exit 2",
  ].join("\n");
  return execFileSync(
    "docker",
    ["run", "--rm", "--entrypoint", "sh", imageTag, "-c", probeScript],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
}

function readChangelogHtmlFromArchive(archivePath) {
  if (!fs.existsSync(archivePath)) {
    throw new Error(`未找到归档文件: ${archivePath}`);
  }
  const listing = execFileSync("tar", ["-tzf", archivePath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entries = listing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const target = entries.find((entry) =>
    /(?:^|\/)(?:static-src\/web|static\/web|web|dist)\/changelog\/index\.html$|^changelog\/index\.html$/i.test(
      entry.replace(/^\.\//, ""),
    ),
  );
  if (!target) {
    throw new Error(`归档内未找到更新日志静态页面 (changelog/index.html): ${archivePath}`);
  }
  return execFileSync("tar", ["-xOzf", archivePath, target], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { releasesDoc, candidateDoc } = loadChangelogFiles({
    releasesPath: opts.releasesPath,
    candidatePath: opts.candidatePath,
  });
  const releases = Array.isArray(releasesDoc?.releases) ? releasesDoc.releases : [];

  const errors = [];
  const checks = [];
  let entry = null;

  if (opts.tag) {
    if (!parseSemver(opts.tag)) {
      errors.push(`--tag 不是合法 SemVer 标签: ${opts.tag}`);
    } else {
      entry = releases.find((item) => item.version === opts.tag) ?? null;
      if (!entry) {
        const isCandidate = candidateDoc && candidateDoc.version === opts.tag;
        if (isCandidate && !opts.verifyRelease) {
          checks.push(`candidate:${opts.tag}`);
        } else {
          errors.push(
            isCandidate
              ? `版本 ${opts.tag} 仍位于 candidate.json，尚未按真实 Release 元数据移入 releases.json`
              : `releases.json 中未找到版本 ${opts.tag}`,
          );
        }
      }
    }
  }

  if (opts.verifyRelease) {
    if (!opts.tag) {
      errors.push("使用 --verify-release 时必须指定 --tag <vX.Y.Z>");
    } else if (entry) {
      try {
        const releaseMeta = fetchReleaseMetadata(opts.repo, opts.tag, opts.releaseJsonPath);
        verifyReleaseAgainstRecord(releaseMeta, entry, opts.tag, errors);
        checks.push("release-metadata");
      } catch (err) {
        errors.push(`读取 GitHub Release 元数据失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (opts.checkHtml) {
    const htmlPath = resolveChangelogHtmlPath(opts.checkHtml);
    if (!fs.existsSync(htmlPath)) {
      errors.push(`未找到更新日志静态 HTML: ${htmlPath}`);
    } else {
      const html = fs.readFileSync(htmlPath, "utf8");
      const res = validateChangelogHtml(html, releasesDoc, { expectedTag: opts.tag });
      errors.push(...res.errors.map((e) => `[html] ${e}`));
      checks.push(`html:${htmlPath}`);
    }
  }

  if (opts.checkImage) {
    try {
      const html = readChangelogHtmlFromImage(opts.checkImage);
      const res = validateChangelogHtml(html, releasesDoc, { expectedTag: opts.tag });
      errors.push(...res.errors.map((e) => `[image:${opts.checkImage}] ${e}`));
      checks.push(`image:${opts.checkImage}`);
    } catch (err) {
      errors.push(`读取容器镜像内更新日志失败 (${opts.checkImage})：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (opts.checkArchive) {
    try {
      const html = readChangelogHtmlFromArchive(opts.checkArchive);
      const res = validateChangelogHtml(html, releasesDoc, { expectedTag: opts.tag });
      errors.push(...res.errors.map((e) => `[archive] ${e}`));
      checks.push(`archive:${opts.checkArchive}`);
    } catch (err) {
      errors.push(`读取归档包内更新日志失败 (${opts.checkArchive})：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const report = {
    ok: errors.length === 0,
    tag: opts.tag,
    repo: opts.repo,
    checks,
    errors,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `更新日志只读核验通过：${opts.tag ?? "(全量)"}${checks.length > 0 ? ` [${checks.join(", ")}]` : ""}`,
    );
  } else {
    console.error("更新日志只读核验未通过：");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`更新日志核验异常：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
