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
  REPO_ROOT,
  compareReleaseOrderDesc,
  loadChangelogFiles,
  parseSemver,
  readJsonFile,
  resolveChangelogHtmlPath,
  toBeijingDate,
  validateChangelogData,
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
    releaseMode: false,
    promote: false,
    releaseJsonPath: null,
    checkHtml: null,
    checkImage: null,
    checkArchive: null,
    checkUrl: null,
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
    } else if (arg === "--release-mode") {
      opts.releaseMode = true;
    } else if (arg === "--promote") {
      opts.promote = true;
    } else if (arg === "--release-json" && argv[i + 1]) {
      opts.releaseJsonPath = path.resolve(argv[++i]);
    } else if (arg === "--check-html" && argv[i + 1]) {
      opts.checkHtml = argv[++i];
    } else if (arg === "--check-image" && argv[i + 1]) {
      opts.checkImage = argv[++i].trim();
    } else if (arg === "--check-archive" && argv[i + 1]) {
      opts.checkArchive = path.resolve(argv[++i]);
    } else if (arg === "--check-url" && argv[i + 1]) {
      opts.checkUrl = argv[++i].trim();
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/sync-changelog-release.mjs --tag <vX.Y.Z> [--verify-release|--promote] [--release-mode] [--release-json <file>] [--repo <owner/repo>] [--check-html <dir|file>] [--check-image <image:tag>] [--check-archive <tar.gz>] [--check-url <http(s)://...>] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`未知或缺少值的参数: ${arg}`);
    }
  }
  return opts;
}

function resolveGhBin() {
  return process.env.GH_BIN || (process.platform === "win32" ? "gh.exe" : "gh");
}

function fetchReleaseMetadata(repo, tag, releaseJsonPath) {
  if (releaseJsonPath) {
    return readJsonFile(releaseJsonPath);
  }
  const ghBin = resolveGhBin();
  const output = execFileSync(
    ghBin,
    ["api", `repos/${repo}/releases/tags/${tag}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(output);
}

function resolveTagCommit(tag, releaseMeta) {
  try {
    const out = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", `${tag}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(out)) return out;
  } catch {
    // 离线测试或尚未拉取标签时回退到 release 元数据中的提交哈希
  }
  const commitish = String(releaseMeta?.target_commitish ?? "").trim();
  if (/^[0-9a-f]{7,40}$/i.test(commitish)) return commitish;
  return undefined;
}

function writeJsonLF(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function promoteCandidateToRelease({ opts, releasesDoc, candidateDoc }) {
  const errors = [];
  if (!opts.tag || !parseSemver(opts.tag)) {
    errors.push(`使用 --promote 时必须传入合法 SemVer --tag: ${opts.tag ?? "(空)"}`);
    return { ok: false, errors, promoted: null };
  }
  if (!candidateDoc || candidateDoc.status !== "candidate" || candidateDoc.version !== opts.tag) {
    errors.push(
      `candidate.json 中未找到匹配的待发布候选版本 ${opts.tag}（当前 status=${String(candidateDoc?.status)}, version=${String(candidateDoc?.version)}）`,
    );
    return { ok: false, errors, promoted: null };
  }
  let releaseMeta;
  try {
    releaseMeta = fetchReleaseMetadata(opts.repo, opts.tag, opts.releaseJsonPath);
  } catch (err) {
    errors.push(`读取 GitHub Release 元数据失败：${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, errors, promoted: null };
  }
  if (!releaseMeta || typeof releaseMeta !== "object") {
    errors.push("Release 元数据为空或不是有效 JSON 对象");
    return { ok: false, errors, promoted: null };
  }
  if (releaseMeta.draft === true) {
    errors.push(`GitHub Release ${opts.tag} 仍处于草稿状态 (draft=true)，禁止写入正式历史`);
    return { ok: false, errors, promoted: null };
  }
  const actualTag = String(releaseMeta.tag_name ?? releaseMeta.tagName ?? "").trim();
  if (actualTag !== opts.tag) {
    errors.push(`Release 标签不一致：预期 ${opts.tag}，实际 ${actualTag || "(空)"}`);
    return { ok: false, errors, promoted: null };
  }
  const rawPublishedAt = String(releaseMeta.published_at ?? releaseMeta.publishedAt ?? "").trim();
  const normalizedPublishedAt = normalizeIsoSecond(rawPublishedAt);
  if (!rawPublishedAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(normalizedPublishedAt)) {
    errors.push(`Release ${opts.tag} 缺少合法的 published_at: ${rawPublishedAt || "(空)"}`);
    return { ok: false, errors, promoted: null };
  }
  const isPrerelease = Boolean(releaseMeta.prerelease ?? releaseMeta.isPrerelease);
  const channel = isPrerelease ? "预发布" : "正式版";
  const bjtDate = toBeijingDate(normalizedPublishedAt);
  const tagCommit = resolveTagCommit(opts.tag, releaseMeta);

  const promotedEntry = {
    version: opts.tag,
    published_at: normalizedPublishedAt,
    date: bjtDate,
    channel,
    prerelease: isPrerelease,
    title: candidateDoc.title,
    changes: candidateDoc.changes,
    source_ref: `/changelog/#${opts.tag}`,
    ...(tagCommit ? { tag_commit: tagCommit } : {}),
  };

  const nextReleases = [...(Array.isArray(releasesDoc?.releases) ? releasesDoc.releases : []), promotedEntry]
    .sort(compareReleaseOrderDesc);
  const nextReleasesDoc = {
    ...releasesDoc,
    releases: nextReleases,
  };
  const idleCandidateDoc = {
    schema_version: 1,
    status: "idle",
    version: null,
  };

  const validation = validateChangelogData({
    releasesDoc: nextReleasesDoc,
    candidateDoc: idleCandidateDoc,
    requireBaseline: true,
    requireCandidate: false,
  });
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, promoted: null };
  }

  writeJsonLF(opts.releasesPath, nextReleasesDoc);
  writeJsonLF(opts.candidatePath, idleCandidateDoc);
  return { ok: true, errors: [], promoted: promotedEntry };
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

function readManifestFromImage(imageTag) {
  return execFileSync(
    "docker",
    ["run", "--rm", "--entrypoint", "cat", imageTag, "/app/manifest.json"],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
}

function readArchiveBundle(archivePath) {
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
  const html = execFileSync("tar", ["-xOzf", archivePath, target], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const manifestEntry = entries.find((entry) => /^manifest\.json$/i.test(entry.replace(/^\.\//, "")));
  const manifestRaw = manifestEntry
    ? execFileSync("tar", ["-xOzf", archivePath, manifestEntry], {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
    : null;
  return { html, manifestRaw };
}

function verifyManifestVersion(manifestRaw, tag, label, errors) {
  if (!tag) return;
  const expectedVer = tag.replace(/^v/, "");
  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    errors.push(`[${label}] manifest.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const actualVer = String(manifest?.version ?? "").trim();
  if (actualVer !== expectedVer) {
    errors.push(`[${label}] manifest.json version 不一致：预期 ${expectedVer}，实际 ${actualVer || "(空)"}`);
  }
}

async function fetchChangelogHtmlFromUrl(urlStr, timeoutMs = 15000) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`无效的校验 URL: ${urlStr}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http:// 或 https:// 协议: ${urlStr}`);
  }
  const resp = await fetch(parsed.toString(), {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "text/html,*/*;q=0.8" },
  });
  if (!resp.ok) {
    throw new Error(`请求线上更新日志失败（HTTP ${resp.status}）: ${urlStr}`);
  }
  return await resp.text();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { releasesDoc, candidateDoc } = loadChangelogFiles({
    releasesPath: opts.releasesPath,
    candidatePath: opts.candidatePath,
  });

  if (opts.promote) {
    const promotedRes = promoteCandidateToRelease({ opts, releasesDoc, candidateDoc });
    const report = {
      ok: promotedRes.ok,
      tag: opts.tag,
      repo: opts.repo,
      mode: "promote",
      promoted: promotedRes.promoted,
      errors: promotedRes.errors,
    };
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log(
        `已将候选版本 ${opts.tag} 正式归档至 releases.json（published_at=${promotedRes.promoted.published_at}, 北京日期=${promotedRes.promoted.date}, 渠道=${promotedRes.promoted.channel}），candidate.json 已置为 idle。`,
      );
    } else {
      console.error("更新日志候选转正失败：");
      for (const err of promotedRes.errors) console.error(`  - ${err}`);
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  const releases = Array.isArray(releasesDoc?.releases) ? releasesDoc.releases : [];
  const strictReleaseMode =
    opts.releaseMode || Boolean(opts.checkArchive || opts.checkImage || opts.checkUrl);
  const requireInReleases = opts.verifyRelease || strictReleaseMode;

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
        if (isCandidate && !requireInReleases) {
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

  if (opts.verifyRelease || opts.releaseJsonPath) {
    if (!opts.tag) {
      errors.push("使用 --verify-release 或 --release-json 时必须指定 --tag <vX.Y.Z>");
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
      const res = validateChangelogHtml(html, releasesDoc, {
        expectedTag: opts.tag,
        requireReleaseMode: opts.releaseMode,
      });
      errors.push(...res.errors.map((e) => `[html] ${e}`));
      checks.push(`html:${htmlPath}`);
    }
  }

  if (opts.checkImage) {
    try {
      const html = readChangelogHtmlFromImage(opts.checkImage);
      const res = validateChangelogHtml(html, releasesDoc, {
        expectedTag: opts.tag,
        requireReleaseMode: true,
      });
      errors.push(...res.errors.map((e) => `[image:${opts.checkImage}] ${e}`));
      const manifestRaw = readManifestFromImage(opts.checkImage);
      verifyManifestVersion(manifestRaw, opts.tag, `image:${opts.checkImage}`, errors);
      checks.push(`image:${opts.checkImage}`);
    } catch (err) {
      errors.push(`读取容器镜像内更新日志失败 (${opts.checkImage})：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (opts.checkArchive) {
    try {
      const { html, manifestRaw } = readArchiveBundle(opts.checkArchive);
      const res = validateChangelogHtml(html, releasesDoc, {
        expectedTag: opts.tag,
        requireReleaseMode: true,
      });
      errors.push(...res.errors.map((e) => `[archive] ${e}`));
      if (manifestRaw !== null) {
        verifyManifestVersion(manifestRaw, opts.tag, "archive", errors);
      }
      checks.push(`archive:${opts.checkArchive}`);
    } catch (err) {
      errors.push(`读取归档包内更新日志失败 (${opts.checkArchive})：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (opts.checkUrl) {
    try {
      const html = await fetchChangelogHtmlFromUrl(opts.checkUrl, 15000);
      const res = validateChangelogHtml(html, releasesDoc, {
        expectedTag: opts.tag,
        requireReleaseMode: true,
      });
      errors.push(...res.errors.map((e) => `[url:${opts.checkUrl}] ${e}`));
      checks.push(`url:${opts.checkUrl}`);
    } catch (err) {
      errors.push(`读取线上更新日志失败 (${opts.checkUrl})：${err instanceof Error ? err.message : String(err)}`);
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

main().catch((err) => {
  console.error(`更新日志核验异常：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
