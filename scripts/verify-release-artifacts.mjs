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
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
const ROOT_RIGHTS_FILES = [
  "LICENSE",
  "COPYRIGHT",
  "NOTICE",
  "THIRD-PARTY-NOTICES.md",
  "TRADEMARK-POLICY.md",
  "COMMERCIAL-LICENSE.md",
];
const OPTIONAL_SHA_ALLOWLIST = new Set(["images-manifest.json"]);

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
    if (!expectedSet.has(name) && !OPTIONAL_SHA_ALLOWLIST.has(name)) {
      errors.push(`SHA256SUMS 包含非目标版本或未预期条目: ${name}`);
    }
  }

  const filesToHash = [
    ...expectedNames,
    ...[...listed.keys()].filter((name) => OPTIONAL_SHA_ALLOWLIST.has(name)),
  ];
  for (const name of filesToHash) {
    const fullPath = path.join(assetsDir, name);
    if (!fs.existsSync(fullPath)) {
      errors.push(
        OPTIONAL_SHA_ALLOWLIST.has(name)
          ? `SHA256SUMS 列出的可选元数据文件不存在: ${name}`
          : `缺少正式发布资产文件: ${name}`,
      );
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

function sha256NormalizedLF(filePath) {
  const raw = fs.readFileSync(filePath);
  const stripped = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== 0x0d) stripped.push(raw[i]);
  }
  return crypto.createHash("sha256").update(Buffer.from(stripped)).digest("hex");
}

function buildExpectedImageRightsMap() {
  const map = new Map();
  for (const name of ROOT_RIGHTS_FILES) {
    const full = path.join(REPO_ROOT, name);
    if (!fs.existsSync(full)) {
      throw new Error(`仓库缺少权利说明源文件: ${name}`);
    }
    map.set(name, sha256NormalizedLF(full));
  }
  const compDir = path.join(REPO_ROOT, "compliance");
  if (!fs.existsSync(compDir)) {
    throw new Error("仓库缺少 compliance 目录");
  }
  const compFiles = fs
    .readdirSync(compDir)
    .filter((f) => f === "components.tsv" || f === "inventory.json" || /^texts-\d+\.txt$/.test(f))
    .sort();
  if (!compFiles.includes("components.tsv") || !compFiles.includes("inventory.json") || !compFiles.some((f) => /^texts-\d+\.txt$/.test(f))) {
    throw new Error("仓库 compliance 目录缺少必需权利清单文件");
  }
  for (const name of compFiles) {
    map.set(`compliance/${name}`, sha256NormalizedLF(path.join(compDir, name)));
  }
  return map;
}

function buildRightsProbeScript(rightsRoot = "/app/rights") {
  return [
    "set -eu",
    `symlinks="$(find "${rightsRoot}" -type l)"`,
    'if [ -n "$symlinks" ]; then echo "SYMLINKS_FOUND:$symlinks" >&2; exit 2; fi',
    `find "${rightsRoot}" -type f | LC_ALL=C sort | while IFS= read -r f; do`,
    `  rel="\${f#${rightsRoot}/}"`,
    '  h="$(tr -d \'\\r\' < "$f" | sha256sum | awk \'{print tolower($1)}\')"',
    '  printf \'%s  %s\\n\' "$h" "$rel"',
    "done",
  ].join("\n");
}

function compareImageRightsOutput(imageTag, stdout, expectedMap) {
  const actualMap = new Map();
  const errors = [];
  const lines = String(stdout || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!m) {
      errors.push(`容器镜像 /app/rights 输出格式异常 (${imageTag})：${line}`);
      continue;
    }
    const digest = m[1];
    const rel = m[2];
    if (actualMap.has(rel)) {
      errors.push(`容器镜像 /app/rights 存在重复路径 (${imageTag})：${rel}`);
    } else {
      actualMap.set(rel, digest);
    }
  }

  for (const [rel, expectedSha] of expectedMap.entries()) {
    if (!actualMap.has(rel)) {
      errors.push(`容器镜像 /app/rights 缺少权利文件 (${imageTag})：${rel}`);
      continue;
    }
    const actualSha = actualMap.get(rel);
    if (actualSha !== expectedSha) {
      errors.push(
        `容器镜像 /app/rights 文件内容 SHA-256 不匹配 (${imageTag}, ${rel})：预期 ${expectedSha}，实际 ${actualSha}`,
      );
    }
  }
  for (const rel of actualMap.keys()) {
    if (!expectedMap.has(rel)) {
      errors.push(`容器镜像 /app/rights 包含未预期文件 (${imageTag})：${rel}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function checkImageRightsIntegrity(imageTag) {
  let expectedMap;
  try {
    expectedMap = buildExpectedImageRightsMap();
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }

  const res = spawnSync(
    "docker",
    ["run", "--rm", "--entrypoint", "sh", imageTag, "-c", buildRightsProbeScript("/app/rights")],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
    return { ok: false, errors: [`校验容器镜像 /app/rights 清单与 SHA-256 失败 (${imageTag})：${msg}`] };
  }
  return compareImageRightsOutput(imageTag, res.stdout, expectedMap);
}

function buildRenderSiteProdProbeScript(cliBin, srcDir) {
  return [
    "set -eu",
    `CLI="${cliBin}"`,
    `SRC="${srcDir}"`,
    'WORK="$(mktemp -d /tmp/lk-rs-verify-XXXXXX)"',
    'trap \'rm -rf "$WORK"\' EXIT',
    'scan_forbidden() {',
    '  dir="$1"; shift',
    '  for needle in "$@"; do',
    '    hit="$(find "$dir" -type f ! -name ".linketic-rendered.json" \\( -name "*.html" -o -name "*.htm" -o -name "*.js" -o -name "*.mjs" -o -name "*.css" -o -name "*.xml" -o -name "*.txt" -o -name "*.json" -o -name "*.webmanifest" \\) -exec grep -i -l -F -- "$needle" {} + 2>/dev/null | head -n 5 || true)"',
    '    if [ -n "$hit" ]; then',
    '      echo "RESIDUAL_DETECTED needle=$needle files=$hit" >&2',
    '      exit 1',
    '    fi',
    '  done',
    '}',
    'scan_forbidden_common() {',
    '  dir="$1"',
    '  scan_forbidden "$dir" "localhost:" "0.0.0.0" "fixture-google" "gojet.test"',
    '  hit_re="$(find "$dir" -type f ! -name ".linketic-rendered.json" \\( -name "*.html" -o -name "*.htm" -o -name "*.js" -o -name "*.mjs" -o -name "*.css" -o -name "*.xml" -o -name "*.txt" -o -name "*.json" -o -name "*.webmanifest" \\) -exec grep -i -l -E -- \'https?://127\\.0\\.0\\.1([^0-9]|$)|127\\.0\\.0\\.1:[0-9]+|https?://\\[::1\\]([^0-9A-Fa-f:]|$)|\\[::1\\]:[0-9]+|https?://[A-Za-z0-9.-]+\\.test([^A-Za-z0-9_-]|$)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.test([^A-Za-z0-9_-]|$)|\\b(linketic|gojet|content|edge|cname\\.edge)\\.test\\b\' {} + 2>/dev/null | head -n 5 || true)"',
    '  if [ -n "$hit_re" ]; then',
    '    echo "RESIDUAL_DETECTED pattern=test-or-loopback files=$hit_re" >&2',
    '    exit 1',
    '  fi',
    '  hit_lh="$(find "$dir" -type f ! -name ".linketic-rendered.json" ! -name "vendor-*" \\( -name "*.html" -o -name "*.htm" -o -name "*.js" -o -name "*.mjs" -o -name "*.css" -o -name "*.xml" -o -name "*.txt" -o -name "*.json" -o -name "*.webmanifest" \\) -exec grep -i -l -E -- \'https?://localhost([^A-Za-z0-9.-]|$)|localhost:[0-9]+\' {} + 2>/dev/null | head -n 5 || true)"',
    '  if [ -n "$hit_lh" ]; then',
    '    echo "RESIDUAL_DETECTED needle=localhost-url(non-vendor) files=$hit_lh" >&2',
    '    exit 1',
    '  fi',
    '}',
    'cp -a "$SRC/." "$WORK/"',
    '"$CLI" render-site --static-dir "$WORK" --web-origin https://www.acme-brand.cn --app-origin https://app.acme-brand.cn --api-origin https://api.acme-brand.cn --staff-origin https://admin.acme-brand.cn --short-host s.acme-brand.cn --file-host f.acme-brand.cn --saas-target cname.acme-brand.cn --brand-name AcmeBrand',
    'scan_forbidden_common "$WORK"',
    'scan_forbidden "$WORK" "linketic.com"',
    '"$CLI" render-site --static-dir "$WORK" --web-origin https://mycorp.com.cn --app-origin https://console.mycorp.com.cn --api-origin https://api.mycorp.com.cn --staff-origin https://ops.mycorp.com.cn --short-host go.mycorp.com.cn --file-host dl.mycorp.com.cn --saas-target edge.mycorp.com.cn --brand-name MyCorp',
    'scan_forbidden_common "$WORK"',
    'scan_forbidden "$WORK" "acme-brand.cn" "AcmeBrand" "api.acme-brand.cn" "cname.acme-brand.cn" "linketic.com"',
    'rm -rf "$WORK"/*',
    'cp -a "$SRC/." "$WORK/"',
    '"$CLI" render-site --static-dir "$WORK" --web-origin https://www.linketic.com --app-origin https://app.linketic.com --api-origin https://app.linketic.com --staff-origin https://admin.linketic.com --short-host s.linketic.com --file-host f.linketic.com --saas-target cname.linketic.com --brand-name Linketic',
    'scan_forbidden_common "$WORK"',
    'scan_forbidden "$WORK" "mycorp.com.cn" "MyCorp" "acme-brand.cn" "AcmeBrand"',
    'echo "RENDER_SITE_PROD_3ROUNDS_OK"',
  ].join("\n");
}

function checkImageRenderSiteProd(imageTag) {
  const res = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      imageTag,
      "-c",
      buildRenderSiteProdProbeScript("/app/bin/linketic-cli", "/app/static-src"),
    ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  if (res.status !== 0 || !(res.stdout || "").includes("RENDER_SITE_PROD_3ROUNDS_OK")) {
    const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
    return {
      ok: false,
      errors: [`镜像无 --allow-test-hosts 三轮 render-site 校验失败 (${imageTag})：${msg}`],
    };
  }
  return { ok: true, errors: [] };
}

function checkArchiveRenderSiteProd(nativeTar, targetImage = "") {
  if (!fs.existsSync(nativeTar)) {
    return { ok: false, errors: [`缺少原生发行包，无法执行 archive-render-site-prod：${nativeTar}`] };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-arch-rs-"));
  try {
    const listing = spawnSync("tar", ["-tzf", nativeTar], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (listing.status !== 0) {
      return {
        ok: false,
        errors: [`读取原生包目录清单失败：${(listing.stderr || listing.stdout || "").trim()}`],
      };
    }
    const entries = String(listing.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const prefix = entries.some((e) => e.startsWith("./bin/")) ? "./" : "";
    const extract = spawnSync(
      "tar",
      ["-xzf", nativeTar, "-C", tmpDir, `${prefix}bin/linketic-cli`, `${prefix}static`],
      { encoding: "utf8" },
    );
    if (extract.status !== 0) {
      return {
        ok: false,
        errors: [`解压原生包 bin/linketic-cli 与 static/ 失败：${(extract.stderr || extract.stdout || "").trim()}`],
      };
    }
    const cliHostPath = path.join(tmpDir, "bin", "linketic-cli");
    const staticHostPath = path.join(tmpDir, "static");
    if (!fs.existsSync(cliHostPath) || !fs.existsSync(staticHostPath)) {
      return { ok: false, errors: ["原生包缺少 bin/linketic-cli 或 static/ 目录"] };
    }
    if (process.platform === "linux" && (process.arch === "x64" || process.arch === "amd64")) {
      fs.chmodSync(cliHostPath, 0o755);
      const res = spawnSync("sh", ["-c", buildRenderSiteProdProbeScript(cliHostPath, staticHostPath)], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      });
      if (res.status !== 0 || !(res.stdout || "").includes("RENDER_SITE_PROD_3ROUNDS_OK")) {
        const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
        return { ok: false, errors: [`原生包无 --allow-test-hosts 三轮 render-site 校验失败：${msg}`] };
      }
      return { ok: true, errors: [] };
    }
    let shellArgs = ["run", "--rm", "-v", `${tmpDir}:/pkg:ro`, "alpine:3.21", "sh", "-c"];
    if (targetImage) {
      const inspectRes = spawnSync("docker", ["image", "inspect", targetImage], { encoding: "utf8" });
      if (inspectRes.status === 0) {
        // 优先复用本地已存在的应用镜像作为容器壳（零外网拉取依赖）
        shellArgs = ["run", "--rm", "--entrypoint", "sh", "-v", `${tmpDir}:/pkg:ro`, targetImage, "-c"];
      }
    }
    const res = spawnSync(
      "docker",
      [
        ...shellArgs,
        `chmod +x /tmp/lk-cli 2>/dev/null || true; cp /pkg/bin/linketic-cli /tmp/lk-cli && chmod 0755 /tmp/lk-cli && ${buildRenderSiteProdProbeScript("/tmp/lk-cli", "/pkg/static")}`,
      ],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    if (res.status !== 0 || !(res.stdout || "").includes("RENDER_SITE_PROD_3ROUNDS_OK")) {
      const msg = (res.stderr || res.stdout || res.error?.message || `退出码 ${res.status}`).trim();
      return { ok: false, errors: [`原生包（容器挂载）无 --allow-test-hosts 三轮 render-site 校验失败：${msg}`] };
    }
    return { ok: true, errors: [] };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function checkArchiveExcludedContent(archivePath, label) {
  if (!fs.existsSync(archivePath)) {
    return { ok: false, errors: [`缺少发行归档，无法核验排除规则：${archivePath}`] };
  }
  const listing = spawnSync("tar", ["-tzf", archivePath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (listing.status !== 0) {
    return {
      ok: false,
      errors: [`读取归档清单失败 (${label})：${(listing.stderr || listing.stdout || "").trim()}`],
    };
  }
  const forbiddenRe = /(?:^|\/)qa\/scope(?:\/|$)|\.(?:patch|zip|tar\.gz|tgz|log)$/i;
  const hits = String(listing.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\.\//, ""))
    .filter((entry) => entry && forbiddenRe.test(entry));
  if (hits.length > 0) {
    return {
      ok: false,
      errors: [`发行归档包含禁止条目 (${label})：${hits.slice(0, 10).join(", ")}`],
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

  // 4. 容器镜像内更新日志、/app/manifest.json 与 /app/rights 文件清单及 SHA-256 核验
  const imageArgs = [...commonSyncArgs, "--check-image", targetImage];
  if (opts.releaseJsonPath) imageArgs.push("--release-json", opts.releaseJsonPath);
  const imgRes = runSyncCheck(imageArgs);
  record("check-image", imgRes.ok, imgRes.errors, targetImage);

  const imgRightsRes = checkImageRightsIntegrity(targetImage);
  record("image-rights-count", imgRightsRes.ok, imgRightsRes.errors, `${targetImage}:/app/rights`);

  const imgRenderRes = checkImageRenderSiteProd(targetImage);
  record("image-render-site-prod", imgRenderRes.ok, imgRenderRes.errors, `${targetImage}:render-site(3 rounds)`);

  const archRenderRes = checkArchiveRenderSiteProd(nativeTar, targetImage);
  record("archive-render-site-prod", archRenderRes.ok, archRenderRes.errors, `${path.basename(nativeTar)}:render-site(3 rounds)`);

  const nativeExclRes = checkArchiveExcludedContent(nativeTar, path.basename(nativeTar));
  record("native-archive-exclusions", nativeExclRes.ok, nativeExclRes.errors, `${path.basename(nativeTar)}:exclude(qa/scope,patch,archive,log)`);

  const bundleExclRes = checkArchiveExcludedContent(dockerBundleTar, path.basename(dockerBundleTar));
  record("docker-bundle-exclusions", bundleExclRes.ok, bundleExclRes.errors, `${path.basename(dockerBundleTar)}:exclude(qa/scope,patch,archive,log)`);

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

export {
  buildExpectedImageRightsMap,
  buildRenderSiteProdProbeScript,
  buildRightsProbeScript,
  checkArchiveExcludedContent,
  checkArchiveRenderSiteProd,
  checkImageRenderSiteProd,
  compareImageRightsOutput,
  verifySha256Sums,
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`发布产物核验异常：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
