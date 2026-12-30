#!/usr/bin/env node
/**
 * Linketic 发布产物全量独立核验门禁（零外部依赖）
 * 所有检查独立执行，绝不在首个失败处短路；任一检查失败均汇总报告并返回退出码 1。
 *
 * 用法：
 *   node scripts/verify-release-artifacts.mjs --tag v1.5.3 --dir dist/release-assets \
 *     [--release-json <file> | --repo Techshrr/Linketic] \
 *     [--image linketic/linketic:1.5.3] [--live-url https://example.com/changelog] \
 *     [--skip-rights] [--out-evidence <jsonPath>] [--json]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  DEFAULT_CANDIDATE_PATH,
  DEFAULT_RELEASES_PATH,
  REPO_ROOT,
  parseSemver,
  readJsonFile,
} from "./changelog-utils.mjs";

const DEFAULT_REPO = "Techshrr/Linketic";
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts", "sync-changelog-release.mjs");
const RIGHTS_SCRIPT = path.join(REPO_ROOT, "scripts", "rights-inventory.py");
const EXPECTED_RIGHTS_FILE_COUNT = 11;

function parseArgs(argv) {
  const opts = {
    tag: null,
    dir: null,
    releaseJsonPath: null,
    repo: DEFAULT_REPO,
    releasesPath: DEFAULT_RELEASES_PATH,
    candidatePath: DEFAULT_CANDIDATE_PATH,
    image: null,
    liveUrl: null,
    skipRights: false,
    outEvidence: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag" && argv[i + 1]) {
      opts.tag = argv[++i].trim();
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i]);
    } else if (arg === "--release-json" && argv[i + 1]) {
      opts.releaseJsonPath = path.resolve(argv[++i]);
    } else if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i].trim();
    } else if (arg === "--releases" && argv[i + 1]) {
      opts.releasesPath = path.resolve(argv[++i]);
    } else if (arg === "--candidate" && argv[i + 1]) {
      opts.candidatePath = path.resolve(argv[++i]);
    } else if (arg === "--image" && argv[i + 1]) {
      opts.image = argv[++i].trim();
    } else if (arg === "--live-url" && argv[i + 1]) {
      opts.liveUrl = argv[++i].trim();
    } else if (arg === "--skip-rights") {
      opts.skipRights = true;
    } else if (arg === "--out-evidence" && argv[i + 1]) {
      opts.outEvidence = path.resolve(argv[++i]);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/verify-release-artifacts.mjs --tag <vX.Y.Z> --dir <assetsDir> [--release-json <file> | --repo <owner/repo>] [--image <image:tag>] [--live-url <url>] [--skip-rights] [--out-evidence <jsonPath>] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`未知或缺少值的参数: ${arg}`);
    }
  }
  return opts;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function requiredAssetNames(ver) {
  return [
    `linketic-v${ver}-linux-amd64.tar.gz`,
    `linketic-v${ver}-docker-bundle.tar.gz`,
    `linketic-v${ver}-docker-images-amd64.tar.gz`,
    `Linketic-v${ver}-operator-manual-zh.html`,
  ];
}

function resolvePythonBin() {
  const candidates = [
    path.join(REPO_ROOT, ".venv", "Scripts", "python.exe"),
    "python3",
    "python",
  ];
  for (const bin of candidates) {
    if (bin.includes(path.sep) && !fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return bin;
  }
  return null;
}

function resolveTagCommit(tag, releaseMeta, releasesDoc) {
  try {
    const out = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", `${tag}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(out)) return out;
  } catch {
    // 离线环境或标签尚未拉取时尝试从元数据读取
  }
  const commitish = String(releaseMeta?.target_commitish ?? "").trim();
  if (/^[0-9a-f]{7,40}$/i.test(commitish)) return commitish;
  const entry = Array.isArray(releasesDoc?.releases)
    ? releasesDoc.releases.find((r) => r.version === tag)
    : null;
  if (entry?.tag_commit && /^[0-9a-f]{7,40}$/i.test(String(entry.tag_commit))) {
    return String(entry.tag_commit);
  }
  return null;
}

function readGhReleaseMeta(repo, tag) {
  const ghBin = process.env.GH_BIN || (process.platform === "win32" ? "gh.exe" : "gh");
  const res = spawnSync(ghBin, ["api", `repos/${repo}/releases/tags/${tag}`], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout || "");
  } catch {
    return null;
  }
}

function runSyncCheck(args) {
  const res = spawnSync(process.execPath, [SYNC_SCRIPT, ...args, "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout || "");
  } catch {
    parsed = null;
  }
  if (res.status === 0 && parsed?.ok) {
    return { ok: true, errors: [] };
  }
  if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    return { ok: false, errors: parsed.errors };
  }
  const fallback = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
  return { ok: false, errors: [fallback || `子进程异常退出（退出码 ${res.status}）`] };
}

async function verifySha256Sums(assetsDir, expectedNames) {
  const errors = [];
  const actualHashes = {};
  const sumsPath = path.join(assetsDir, "SHA256SUMS");
  if (!fs.existsSync(sumsPath)) {
    errors.push(`缺少校验文件: ${sumsPath}`);
    return { ok: false, errors, assetsSha256: actualHashes };
  }
  const rawBuf = fs.readFileSync(sumsPath);
  const rawText = rawBuf.toString("utf8");
  if (rawText.includes("\r")) {
    errors.push("SHA256SUMS 含 Windows CRLF（\\r），必须保持纯 LF");
  }

  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const listed = new Map();
  for (const line of lines) {
    const m = line.match(/^([0-9a-fA-F]{64}) [ *](.+)$/);
    if (!m) {
      errors.push(`SHA256SUMS 存在非法行格式: "${line}"`);
      continue;
    }
    const name = m[2].trim();
    const digest = m[1].toLowerCase();
    if (listed.has(name)) {
      errors.push(`SHA256SUMS 存在重复条目: ${name}`);
    } else {
      listed.set(name, digest);
    }
  }

  const expectedSet = new Set(expectedNames);
  for (const name of expectedNames) {
    if (!listed.has(name)) {
      errors.push(`SHA256SUMS 缺少目标版本正式资产: ${name}`);
    }
  }
  for (const name of listed.keys()) {
    if (!expectedSet.has(name)) {
      errors.push(`SHA256SUMS 包含非目标版本或未预期条目: ${name}`);
    }
  }

  for (const name of expectedNames) {
    const fullPath = path.join(assetsDir, name);
    if (!fs.existsSync(fullPath)) {
      errors.push(`缺少正式发布资产文件: ${name}`);
      continue;
    }
    try {
      const actual = await sha256File(fullPath);
      actualHashes[name] = actual;
      const expected = listed.get(name);
      if (expected && actual !== expected) {
        errors.push(`资产 SHA-256 不匹配 (${name})：预期 ${expected}，实际 ${actual}`);
      }
    } catch (err) {
      errors.push(`计算资产 SHA-256 失败 (${name})：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ok: errors.length === 0, errors, assetsSha256: actualHashes };
}

function checkImageRightsCount(imageTag) {
  const res = spawnSync(
    "docker",
    ["run", "--rm", "--entrypoint", "sh", imageTag, "-c", "find /app/rights -type f | wc -l"],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
    return { ok: false, errors: [`校验容器镜像 /app/rights 文件数量失败 (${imageTag})：${msg}`] };
  }
  const rawCount = (res.stdout || "").trim();
  const parsed = Number.parseInt(rawCount, 10);
  if (!/^\d+$/.test(rawCount) || parsed !== EXPECTED_RIGHTS_FILE_COUNT) {
    return {
      ok: false,
      errors: [
        `容器镜像 /app/rights 文件数量异常 (${imageTag})：预期 ${EXPECTED_RIGHTS_FILE_COUNT}，实际 "${rawCount}"`,
      ],
    };
  }
  return { ok: true, errors: [] };
}

function checkRightsInventory(nativeTar, dockerBundleTar) {
  const pyBin = resolvePythonBin();
  if (!pyBin) {
    return { ok: false, errors: ["未找到 Python 解释器，无法执行 scripts/rights-inventory.py 权利核验"] };
  }
  const args = [RIGHTS_SCRIPT, "--archive", nativeTar, "--archive", dockerBundleTar];
  const res = spawnSync(pyBin, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
    return { ok: false, errors: [`权利与合规清单核验未通过：${msg}`] };
  }
  return { ok: true, errors: [] };
}

function writeJsonLF(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.tag || !parseSemver(opts.tag)) {
    throw new Error(`必须指定合法 SemVer --tag <vX.Y.Z>，当前: ${opts.tag ?? "(空)"}`);
  }
  if (!opts.dir) {
    throw new Error("必须指定发布资产目录 --dir <assetsDir>");
  }

  const ver = opts.tag.replace(/^v/, "");
  const expectedAssets = requiredAssetNames(ver);
  const nativeTar = path.join(opts.dir, expectedAssets[0]);
  const dockerBundleTar = path.join(opts.dir, expectedAssets[1]);
  const targetImage = opts.image || `linketic/linketic:${ver}`;

  const commonSyncArgs = ["--tag", opts.tag, "--releases", opts.releasesPath, "--candidate", opts.candidatePath];
  const metaForwardArgs = opts.releaseJsonPath
    ? ["--release-json", opts.releaseJsonPath]
    : ["--repo", opts.repo];

  let releasesDoc = null;
  try {
    releasesDoc = readJsonFile(opts.releasesPath);
  } catch {
    releasesDoc = null;
  }

  let releaseMeta = null;
  if (opts.releaseJsonPath) {
    try {
      releaseMeta = readJsonFile(opts.releaseJsonPath);
    } catch {
      releaseMeta = null;
    }
  } else {
    releaseMeta = readGhReleaseMeta(opts.repo, opts.tag);
  }

  const checks = [];
  const allErrors = [];
  const record = (name, ok, errors, detail = "") => {
    checks.push({ name, ok, ...(detail ? { detail } : {}), errors });
    for (const err of errors) {
      allErrors.push(`[${name}] ${err}`);
    }
  };

  // 1. SHA256SUMS 与 4 项正式资产逐字节校验
  const shaRes = await verifySha256Sums(opts.dir, expectedAssets);
  record("sha256sums", shaRes.ok, shaRes.errors, `${opts.dir}/SHA256SUMS`);

  // 2. GitHub Release 元数据核验
  const relRes = runSyncCheck([...commonSyncArgs, "--verify-release", ...metaForwardArgs]);
  record("verify-release", relRes.ok, relRes.errors, opts.releaseJsonPath || opts.repo);

  // 3. 原生发行包内更新日志与 manifest.json 回读核验
  const archiveArgs = [...commonSyncArgs, "--check-archive", nativeTar];
  if (opts.releaseJsonPath) archiveArgs.push("--release-json", opts.releaseJsonPath);
  const archRes = runSyncCheck(archiveArgs);
  record("check-archive", archRes.ok, archRes.errors, path.basename(nativeTar));

  // 4. 容器镜像内更新日志、/app/manifest.json 与 /app/rights 文件数量核验
  const imageArgs = [...commonSyncArgs, "--check-image", targetImage];
  if (opts.releaseJsonPath) imageArgs.push("--release-json", opts.releaseJsonPath);
  const imgRes = runSyncCheck(imageArgs);
  record("check-image", imgRes.ok, imgRes.errors, targetImage);

  const imgRightsRes = checkImageRightsCount(targetImage);
  record("image-rights-count", imgRightsRes.ok, imgRightsRes.errors, `${targetImage}:/app/rights`);

  // 5. 线上部署 URL 核验（可选）
  if (opts.liveUrl) {
    const urlRes = runSyncCheck([...commonSyncArgs, "--check-url", opts.liveUrl]);
    record("check-url", urlRes.ok, urlRes.errors, opts.liveUrl);
  }

  // 6. 权利与合规清单核验（除非 --skip-rights）
  if (!opts.skipRights) {
    const rightsRes = checkRightsInventory(nativeTar, dockerBundleTar);
    record("rights-inventory", rightsRes.ok, rightsRes.errors, "rights-inventory.py");
  }

  const rawPublishedAt = releaseMeta?.published_at ?? releaseMeta?.publishedAt ?? null;
  const hasPreFlag =
    releaseMeta &&
    (typeof releaseMeta.prerelease === "boolean" || typeof releaseMeta.isPrerelease === "boolean");
  const releaseChannel = hasPreFlag
    ? Boolean(releaseMeta.prerelease ?? releaseMeta.isPrerelease)
      ? "预发布"
      : "正式版"
    : null;

  const evidence = {
    tag: opts.tag,
    source_tag_commit: resolveTagCommit(opts.tag, releaseMeta, releasesDoc),
    release_published_at: rawPublishedAt ? String(rawPublishedAt).trim() : null,
    release_channel: releaseChannel,
    assets_sha256: shaRes.assetsSha256,
    checks,
    errors: allErrors,
    ok: allErrors.length === 0,
    verified_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };

  if (opts.outEvidence) {
    writeJsonLF(opts.outEvidence, evidence);
  }

  if (opts.json) {
    console.log(JSON.stringify(evidence, null, 2));
  } else if (evidence.ok) {
    console.log(`发布产物全量核验通过：${opts.tag}（共 ${checks.length} 项检查全部通过）`);
    if (opts.outEvidence) {
      console.log(`已写入核验证据：${opts.outEvidence}`);
    }
  } else {
    console.error(`发布产物全量核验未通过（${opts.tag}，共 ${allErrors.length} 处错误）：`);
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    if (opts.outEvidence) {
      console.error(`已写入失败证据：${opts.outEvidence}`);
    }
  }

  process.exitCode = evidence.ok ? 0 : 1;
}

main().catch((err) => {
  console.error(`发布产物核验异常：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
