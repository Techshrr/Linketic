#!/usr/bin/env node
/**
 * Linketic Docker 三路线生产发行包构建器
 * 从单一基线 ops/docker/base/docker-compose.base.yml 自动生成：
 *   1) linux/  ：无面板 Linux Compose + 可选自带 Caddy HTTPS 网关 + docker-ctl.sh + .env.example
 *   2) bt/     ：宝塔面板可直接导入的自包含单文件 docker-compose.bt.yml（无 profiles/无多文件依赖）+ Nginx 反代模板
 *   3) 1panel/ ：1Panel 可直接导入的自包含单文件 docker-compose.1panel.yml（仅 gateway 接入 1panel-network）+ OpenResty 反代模板
 *
 * 产物（dist/docker/）：
 *   - linketic-v<Ver>-docker-bundle.tar.gz
 *   - linketic-v<Ver>-docker-images-amd64.tar.gz（当传入 --build-image 或 --export-images 时生成）
 *   - images-manifest.json（明确标注包含的应用镜像、架构、digest 及是否含基础依赖镜像）
 *   - SHA256SUMS
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
function getFlag(name, fallback = "") {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}
function hasFlag(name) {
  return args.includes(name);
}

const versionFile = path.join(ROOT, "VERSION");
const defaultVersion = fs.existsSync(versionFile)
  ? fs.readFileSync(versionFile, "utf8").trim()
  : "";
const VERSION = (getFlag("--version", defaultVersion) || "").trim();
if (!VERSION || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(VERSION)) {
  console.error(`错误：无效或缺失的版本号 "${VERSION}"（请确保根目录 VERSION 有效或传入 --version x.y.z）`);
  process.exit(1);
}

let GIT_COMMIT = getFlag("--commit", "");
if (!GIT_COMMIT) {
  try {
    GIT_COMMIT = execFileSync("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch {
    GIT_COMMIT = "";
  }
}
if (!GIT_COMMIT) {
  console.error("错误：无法获取 GIT_COMMIT（请传入 --commit <sha>）");
  process.exit(1);
}

const BUILD_TIME = getFlag("--build-time", new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
const BUILD_IMAGE = hasFlag("--build-image");
const EXPORT_IMAGES = hasFlag("--export-images") || BUILD_IMAGE;
const INCLUDE_BASE_IMAGES = hasFlag("--include-base-images");
const RELEASE_MODE = hasFlag("--release-mode");
const RELEASE_META_JSON = getFlag("--release-meta-json", "").trim();
const IMAGE_REPO = getFlag("--image-repo", "linketic/linketic");
const APP_IMAGE = `${IMAGE_REPO}:${VERSION}`;

const BASE_DEPS_IMAGES = [
  "postgres:16-alpine",
  "redis:7-alpine",
  "clickhouse/clickhouse-server:24.12-alpine",
  "cgr.dev/chainguard/minio@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7",
];

const OUT_DIR = path.join(ROOT, "dist", "docker");
const BUNDLE_NAME = `linketic-v${VERSION}-docker-bundle`;
const STAGE_DIR = path.join(OUT_DIR, BUNDLE_NAME);
const BUNDLE_TAR = path.join(OUT_DIR, `${BUNDLE_NAME}.tar.gz`);
const IMAGES_TAR = path.join(OUT_DIR, `linketic-v${VERSION}-docker-images-amd64.tar.gz`);
const MANIFEST_JSON = path.join(OUT_DIR, "images-manifest.json");
const SHA256_FILE = path.join(OUT_DIR, "SHA256SUMS");

function ensureCleanDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
}

function toLF(str) {
  return str.replace(/\r\n/g, "\n");
}

function writeLF(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, toLF(content), { encoding: "utf8" });
}

function resolvePythonBin() {
  const candidates = [
    path.join(ROOT, ".venv", "Scripts", "python.exe"),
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

// 确定性 POSIX tar.gz 打包（避免 Windows 原生 tar.exe 写出 0666 丢失 docker-ctl.sh 可执行位）：
// 目录 0755、*/docker-ctl.sh 0755、其余普通文件 0644。
function packBundleTarGzDeterministic(stageDir, archivePath, topEntries) {
  const pyBin = resolvePythonBin();
  if (!pyBin) {
    throw new Error("未找到 Python 解释器（用于写入精确 POSIX tar 权限位，禁止输出 0666 损坏发行包）");
  }
  const packPy = `
import os, sys, tarfile

stage = sys.argv[1]
archive = sys.argv[2]
tops = sys.argv[3:]

def norm_mode(rel, is_dir):
    if is_dir:
        return 0o755
    parts = rel.split("/")
    if len(parts) == 2 and parts[1] == "docker-ctl.sh":
        return 0o755
    return 0o644

def add_dir(tf, full_dir, rel_dir):
    ti = tarfile.TarInfo(name=rel_dir)
    ti.type = tarfile.DIRTYPE
    ti.mode = 0o755
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.mtime = int(os.path.getmtime(full_dir))
    tf.addfile(ti)

def add_file(tf, full_path, rel_path):
    st = os.stat(full_path)
    ti = tarfile.TarInfo(name=rel_path)
    ti.size = st.st_size
    ti.mode = norm_mode(rel_path, False)
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.mtime = int(st.st_mtime)
    with open(full_path, "rb") as f:
        tf.addfile(ti, f)

with tarfile.open(archive, "w:gz") as tf:
    for entry in tops:
        entry_full = os.path.join(stage, entry)
        if not os.path.exists(entry_full):
            raise FileNotFoundError(f"缺少打包项: {entry_full}")
        if os.path.isdir(entry_full):
            add_dir(tf, entry_full, entry)
            for root, dirs, files in os.walk(entry_full):
                dirs.sort()
                files.sort()
                rel_root = os.path.relpath(root, stage).replace("\\\\", "/")
                if rel_root != entry:
                    add_dir(tf, root, rel_root)
                for fn in files:
                    full = os.path.join(root, fn)
                    rel = f"{rel_root}/{fn}"
                    add_file(tf, full, rel)
        else:
            add_file(tf, entry_full, entry)
`;
  const res = spawnSync(pyBin, ["-c", packPy, stageDir, archivePath, ...topEntries], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`Python tarfile 打包失败（exit=${res.status}）：${(res.stderr || res.stdout || "").trim()}`);
  }
}

function buildRenderSiteProdSmokeScript(cliBin, srcDir) {
  return [
    "set -eu",
    `CLI="${cliBin}"`,
    `SRC="${srcDir}"`,
    'WORK="$(mktemp -d /tmp/lk-rs-prod-XXXXXX)"',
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

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * 从单一基线 YAML 派生自包含单文件 Compose：
 * - stripProfilesAndOptionalDeps: 移除 profiles 与 required: false（供宝塔 / 1Panel 单文件直接导入）
 * - inject1PanelNetwork: 仅让 gateway 加入外部 1panel-network（别名 linketic-gateway），严禁后端/数据库加入
 */
function deriveCompose(baseYaml, { stripProfiles = false, route = "linux" } = {}) {
  let out = toLF(baseYaml).replaceAll("__VERSION__", VERSION);

  if (stripProfiles) {
    let inEnvFile = false;
    const outLines = [];
    for (const line of out.split("\n")) {
      if (/^\s*env_file:\s*$/.test(line)) {
        inEnvFile = true;
        outLines.push(line);
        continue;
      }
      if (inEnvFile && /^\s{2}[a-zA-Z0-9_-]+:/.test(line)) {
        inEnvFile = false;
      }
      if (/^\s*profiles:\s*\[.*\]\s*$/.test(line)) continue;
      if (!inEnvFile && /^\s*required:\s*false\s*$/.test(line)) continue;
      outLines.push(line);
    }
    out = outLines.join("\n");
  }

  if (route === "bt") {
    const header = [
      `# Linketic v${VERSION} — 宝塔面板专用自包含单文件编排（由 ops/docker/base/docker-compose.base.yml 自动生成）`,
      "# 特点：无 profiles、无多文件合并依赖；所有宿主机端口仅绑定 127.0.0.1（不抢占 80/443）；零 docker.sock。",
      "# 使用：在宝塔「Docker → 容器编排」导入本文件，并将 .env.example 复制为同目录 .env 后填写。",
      "",
    ].join("\n");
    out = header + out;
  } else if (route === "1panel") {
    const header = [
      `# Linketic v${VERSION} — 1Panel 专用自包含单文件编排（由 ops/docker/base/docker-compose.base.yml 自动生成）`,
      "# 特点：无 profiles、无多文件合并依赖；仅 gateway 接入外部 1panel-network（别名 linketic-gateway）；后端/数据库严格隔离在内网；零 docker.sock。",
      "# 使用：确认 1Panel 已创建外部网络 1panel-network，在「容器 → 编排」导入本文件并配置环境变量。",
      "",
    ].join("\n");

    // 仅向 gateway 服务追加 1panel-network（保持其他服务仅在 linketic-internal）
    const gwNetAnchor = [
      "    depends_on:",
      "      core-api:",
      "        condition: service_healthy",
      "      edge-router:",
      "        condition: service_healthy",
    ].join("\n");
    if (!out.includes(gwNetAnchor)) {
      throw new Error("未能在基线 Compose 中定位 gateway depends_on 锚点以注入 1panel-network");
    }
    const gwNetReplacement = [
      gwNetAnchor,
      "    networks:",
      "      linketic-internal: {}",
      "      1panel-network:",
      "        aliases:",
      "          - linketic-gateway",
    ].join("\n");
    out = out.replace(gwNetAnchor, gwNetReplacement);

    // 声明外部网络 1panel-network
    const netTail = [
      "networks:",
      "  linketic-internal:",
      "    driver: bridge",
    ].join("\n");
    if (!out.includes(netTail)) {
      throw new Error("未能在基线 Compose 中定位 networks 段以声明 1panel-network");
    }
    out = out.replace(
      netTail,
      [
        "networks:",
        "  linketic-internal:",
        "    driver: bridge",
        "  1panel-network:",
        "    external: true",
      ].join("\n"),
    );
    out = header + out;
  } else {
    const header = [
      `# Linketic v${VERSION} — 无面板 Linux 生产编排（由 ops/docker/base/docker-compose.base.yml 自动生成）`,
      "# 默认仅监听 127.0.0.1:18088（不抢占 80/443）；需自带 Caddy HTTPS 网关请叠加 -f docker-compose.gateway.yml。",
      "# 外接 DB/Redis/ClickHouse/S3 时，请在 .env 的 COMPOSE_PROFILES 中移除对应 builtin-* 项。",
      "",
    ].join("\n");
    out = header + out;
  }

  return out;
}

function renderProxyTemplates(srcDir, dstDir, replacements) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (!entry.endsWith(".tmpl")) continue;
    const raw = fs.readFileSync(path.join(srcDir, entry), "utf8");
    let rendered = toLF(raw);
    for (const [k, v] of Object.entries(replacements)) {
      rendered = rendered.replaceAll(k, v);
    }
    writeLF(path.join(dstDir, entry.replace(/\.tmpl$/, "")), rendered);
  }
}

function generateEnvExample(route) {
  const baseEnv = toLF(
    fs.readFileSync(path.join(ROOT, "ops", "docker", "base", ".env.docker.example"), "utf8"),
  ).replaceAll("__VERSION__", VERSION);
  if (route === "bt" || route === "1panel") {
    return baseEnv
      .split("\n")
      .filter((line) => !line.startsWith("COMPOSE_PROFILES="))
      .join("\n");
  }
  return baseEnv;
}

function generateRouteCtl(routeComposeName) {
  const ctl = toLF(
    fs.readFileSync(path.join(ROOT, "ops", "docker", "base", "docker-ctl.sh"), "utf8"),
  );
  return ctl.replace(
    'COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"',
    `COMPOSE_FILE="\${COMPOSE_FILE:-\${SCRIPT_DIR}/${routeComposeName}}"`,
  );
}

function assertSafeBundle(dir) {
  const badPatterns = [
    /\/\.env$/,
    /\.pem$/i,
    /\.key$/i,
    /\.pfx$/i,
    /backup_codes/i,
    /\/qa\/scope(?:\/|$)/i,
    /\.patch$/i,
    /\.zip$/i,
    /\.tar\.gz$/i,
    /\.tgz$/i,
    /\.log$/i,
  ];
  const secretLeakPatterns = [
    /sk_live_[A-Za-z0-9]{10,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN [A-Z ]+PRIVATE KEY-----/,
  ];

  const textExtForCrlf = /\.(?:sh|yml|yaml|conf|tmpl)$/i;

  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const rel = "/" + path.relative(dir, full).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      for (const bp of badPatterns) {
        if (bp.test(rel)) {
          throw new Error(`安全阻断：发行包内禁止包含敏感文件 ${rel}`);
        }
      }
      const txt = fs.readFileSync(full, "utf8");
      if ((textExtForCrlf.test(rel) || rel.endsWith("/.env.example")) && txt.includes("\r")) {
        throw new Error(`换行符阻断：发行包文件 ${rel} 含 Windows CRLF（\\r），必须保持纯 LF`);
      }
      const activeLines = txt
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
      if ((activeLines.includes("/var/run/docker.sock") || activeLines.includes("docker.sock:")) && !rel.endsWith(".md")) {
        throw new Error(`安全阻断：发行包 ${rel} 严禁挂载 docker.sock`);
      }
      if (/\bbasic_auth\b|\bauth_basic\b/.test(activeLines) && !rel.endsWith(".md")) {
        throw new Error(`安全阻断：发行包 ${rel} 严禁包含 basic_auth`);
      }
      for (const sp of secretLeakPatterns) {
        if (sp.test(txt)) {
          throw new Error(`安全阻断：发行包 ${rel} 疑似包含真实密钥片段`);
        }
      }
    }
  }
  walk(dir);
}

function buildTopReadme() {
  const baseFlag = INCLUDE_BASE_IMAGES
    ? "已包含（postgres、redis、clickhouse、minio）"
    : "未包含（仅含 Linketic 生产应用镜像；无公网环境请另行准备基础依赖镜像或使用 --include-base-images 构建）";
  return `# Linketic v${VERSION} · Docker 三种部署方式发行包

本发行包包含 **同一份单一基线派生** 的三条独立部署路径。**请只选择其中一条，不要在同一台服务器混装两套面板或同时运行 Docker 版与原生 systemd 版。**

| 你的环境 | 推荐目录 | 编排文件 | 公网入口与 HTTPS |
|---|---|---|---|
| **无面板 Linux（SSH）** | \`linux/\` | \`docker-compose.yml\`（可选叠加 \`docker-compose.gateway.yml\`） | 自带 Caddy 自动 HTTPS，或复用已有反代 |
| **宝塔面板** | \`bt/\` | \`docker-compose.bt.yml\`（自包含单文件，无 profiles） | 保留宝塔 Nginx 与站点 SSL（模板见 \`bt/nginx/\`） |
| **1Panel** | \`1panel/\` | \`docker-compose.1panel.yml\`（自包含单文件，仅网关入 \`1panel-network\`） | 保留 1Panel OpenResty 与站点 SSL（模板见 \`1panel/openresty/\`） |

## 离线镜像说明

- 应用镜像：\`${APP_IMAGE}\`（架构：\`linux/amd64\`，内置 4 个 Go 服务 + \`linketic-cli\` + 三端静态产物 + 邮件/法律文件 + SQL 迁移 + 内网 Caddy 网关）
- 镜像归档：\`linketic-v${VERSION}-docker-images-amd64.tar.gz\`
- 基础依赖镜像：${baseFlag}
- **严禁将本包内的 \`.env.example\` 误认为已配好密钥**：请复制为 \`.env\` 后再填写强随机密钥与正式域名。

## 持久化具名卷清单

| 卷名（带项目前缀） | 容器挂载点 | 用途 |
|---|---|---|
| \`<project>_pgdata\` | \`/var/lib/postgresql/data\` | PostgreSQL 主业务库 |
| \`<project>_redisdata\` | \`/data\` | Redis 限流、缓存与分析队列 |
| \`<project>_clickhousedata\` | \`/var/lib/clickhouse\` | ClickHouse 统计分析数据 |
| \`<project>_miniodata\` | \`/data\` | 内置 MinIO 私有对象存储 |
| \`<project>_staticdata\` | \`/var/lib/linketic/static\` | 按 \`.env\` 域名渲染的三端静态资源与 \`runtime-config.js\` |
| \`<project>_exportsdata\` | \`/var/lib/linketic/exports\` | 临时导出工作目录 |
| \`<project>_caddydata\` / \`caddyconfig\` | \`/data\`、\`/config\` | 仅 \`linux/\` 叠加自带 Caddy HTTPS 网关时用于保存证书 |

## 安全红线提醒

- 任何路线均 **不挂载** \`/var/run/docker.sock\`。
- 数据库、Redis、ClickHouse、MinIO 控制台与内部管理端口（18080/18081/18082/18083/18084）默认均 **不向公网发布**。
- 网关零 \`basic_auth\`，不含 \`/_mailpit/\` 公开路由。
- 升级前务必运行备份；**严禁** 使用 \`docker compose down -v\` 或面板“删除数据卷”按钮作为升级步骤。
`;
}

async function main() {
  const releaseTag = `v${VERSION}`;
  const webDist = path.join(ROOT, "apps", "web", "dist");
  if (RELEASE_MODE) {
    execFileSync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "validate-changelog.mjs"),
        "--release-tag",
        releaseTag,
        "--check-html",
        webDist,
      ],
      { stdio: "inherit" },
    );
    if (RELEASE_META_JSON) {
      execFileSync(
        process.execPath,
        [
          path.join(ROOT, "scripts", "sync-changelog-release.mjs"),
          "--tag",
          releaseTag,
          "--verify-release",
          "--release-json",
          path.resolve(RELEASE_META_JSON),
        ],
        { stdio: "inherit" },
      );
    }
  } else {
    console.log("[CANDIDATE-PREVIEW-BUILD] 当前为候选预览构建，不得直接作为正式 Release 资产上传");
    const clArgs = [path.join(ROOT, "scripts", "validate-changelog.mjs")];
    if (fs.existsSync(path.join(webDist, "changelog", "index.html"))) {
      clArgs.push("--check-html", webDist);
    }
    execFileSync(process.execPath, clArgs, { stdio: "inherit" });
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  ensureCleanDir(STAGE_DIR);

  const baseYaml = fs.readFileSync(
    path.join(ROOT, "ops", "docker", "base", "docker-compose.base.yml"),
    "utf8",
  );
  const gatewayOverlay = fs.readFileSync(
    path.join(ROOT, "ops", "docker", "base", "docker-compose.gateway.yml"),
    "utf8",
  );

  // 1) linux/
  writeLF(
    path.join(STAGE_DIR, "linux", "docker-compose.yml"),
    deriveCompose(baseYaml, { stripProfiles: false, route: "linux" }),
  );
  writeLF(path.join(STAGE_DIR, "linux", "docker-compose.gateway.yml"), gatewayOverlay);
  writeLF(path.join(STAGE_DIR, "linux", ".env.example"), generateEnvExample("linux"));
  writeLF(path.join(STAGE_DIR, "linux", "docker-ctl.sh"), generateRouteCtl("docker-compose.yml"));

  // 2) bt/
  writeLF(
    path.join(STAGE_DIR, "bt", "docker-compose.bt.yml"),
    deriveCompose(baseYaml, { stripProfiles: true, route: "bt" }),
  );
  writeLF(path.join(STAGE_DIR, "bt", ".env.example"), generateEnvExample("bt"));
  writeLF(path.join(STAGE_DIR, "bt", "docker-ctl.sh"), generateRouteCtl("docker-compose.bt.yml"));
  renderProxyTemplates(
    path.join(ROOT, "ops", "docker", "gateway", "nginx-bt"),
    path.join(STAGE_DIR, "bt", "nginx"),
    {
      __WEB_HOST__: "www.example.com",
      __APP_HOST__: "app.example.com",
      __ADMIN_HOST__: "admin.example.com",
      __SHORT_HOST__: "s.example.com",
      __FILE_HOST__: "f.example.com",
      __S3_HOST__: "s3.example.com",
      __GATEWAY_PORT__: "18088",
    },
  );

  // 3) 1panel/
  writeLF(
    path.join(STAGE_DIR, "1panel", "docker-compose.1panel.yml"),
    deriveCompose(baseYaml, { stripProfiles: true, route: "1panel" }),
  );
  writeLF(path.join(STAGE_DIR, "1panel", ".env.example"), generateEnvExample("1panel"));
  writeLF(
    path.join(STAGE_DIR, "1panel", "docker-ctl.sh"),
    generateRouteCtl("docker-compose.1panel.yml"),
  );
  renderProxyTemplates(
    path.join(ROOT, "ops", "docker", "gateway", "openresty-1panel"),
    path.join(STAGE_DIR, "1panel", "openresty"),
    {
      __WEB_HOST__: "www.example.com",
      __APP_HOST__: "app.example.com",
      __ADMIN_HOST__: "admin.example.com",
      __SHORT_HOST__: "s.example.com",
      __FILE_HOST__: "f.example.com",
      __S3_HOST__: "s3.example.com",
    },
  );

  writeLF(path.join(STAGE_DIR, "README-Docker三种部署入口.md"), buildTopReadme());

  // 安全审计：阻止任何 .env、私钥、docker.sock、basic_auth 进入发行包
  const notices = "LICENSE COPYRIGHT NOTICE THIRD-PARTY-NOTICES.md TRADEMARK-POLICY.md COMMERCIAL-LICENSE.md".split(" ");
  for (const file of notices) {
    fs.copyFileSync(path.join(ROOT, file), path.join(STAGE_DIR, file));
  }
  const src = path.join(ROOT, "compliance");
  const textFiles = fs.readdirSync(src).filter(f => /^texts-\d+\.txt$/.test(f));
  if (!textFiles.length) throw new Error("缺少第三方声明正文");
  fs.mkdirSync(path.join(STAGE_DIR, "compliance"), { recursive: true });
  for (const name of ["components.tsv", "inventory.json", ...textFiles]) {
    fs.copyFileSync(path.join(src,name), path.join(STAGE_DIR, "compliance", name));
  }
  assertSafeBundle(STAGE_DIR);

  // 冒烟校验三路线 docker-ctl.sh 均包含 Docker 发布门禁调用且纯 LF
  for (const route of ["linux", "bt", "1panel"]) {
    const ctlPath = path.join(STAGE_DIR, route, "docker-ctl.sh");
    const ctlTxt = fs.readFileSync(ctlPath, "utf8");
    if (ctlTxt.includes("\r")) {
      throw new Error(`换行符阻断：${route}/docker-ctl.sh 含 CRLF`);
    }
    if (!ctlTxt.includes("cmd_release_gate") || !ctlTxt.includes("--deploy-mode docker")) {
      throw new Error(`门禁阻断：${route}/docker-ctl.sh 缺少 Docker release-gate 校验逻辑`);
    }
  }

  // 扁平打包 bundle tar.gz：解压至 /opt/linketic-docker 后直接可见 bt/、linux/、1panel/，无需 --strip-components=1
  if (fs.existsSync(BUNDLE_TAR)) fs.rmSync(BUNDLE_TAR, { force: true });
  packBundleTarGzDeterministic(STAGE_DIR, BUNDLE_TAR, [
    "bt",
    "linux",
    "1panel",
    "README-Docker三种部署入口.md",
    ...notices,
    "compliance",
  ]);

  let imageDigest = "";
  let imageArch = "linux/amd64";
  const includedImages = [];

  if (BUILD_IMAGE) {
    console.log(`构建生产镜像 ${APP_IMAGE} (linux/amd64, commit=${GIT_COMMIT}, time=${BUILD_TIME})...`);
    execFileSync(
      "docker",
      [
        "build",
        "--platform",
        "linux/amd64",
        "-f",
        path.join(ROOT, "ops", "docker", "Dockerfile"),
        "--build-arg",
        `VERSION=${VERSION}`,
        "--build-arg",
        `GIT_COMMIT=${GIT_COMMIT}`,
        "--build-arg",
        `BUILD_TIME=${BUILD_TIME}`,
        "-t",
        APP_IMAGE,
        ROOT,
      ],
      { stdio: "inherit" },
    );

    // 强门禁冒烟检查：确保容器入口可执行、版本号正确、关键脚本/SQL/模板/元数据零 CRLF，且 release-gate installable 纯 JSON 通过
    console.log(`执行镜像 ${APP_IMAGE} 启动冒烟、零 CRLF 与 release-gate 门禁校验...`);
    const cliVerOut = execFileSync("docker", ["run", "--rm", APP_IMAGE, "cli", "version"], {
      encoding: "utf8",
    });
    if (!cliVerOut.includes(VERSION)) {
      throw new Error(`镜像冒烟失败：cli version 输出未包含版本号 ${VERSION}：${cliVerOut.trim()}`);
    }
    const crlfOut = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        APP_IMAGE,
        "-c",
        'hits=""; for f in $(find /app/entrypoint.sh /app/gateway /app/db /app/product /app/manifest.json /app/VERSION -type f; find /app/static-src/web -maxdepth 1 -type f -name "*.txt" 2>/dev/null || true); do awk "/\\r$/{print FILENAME; exit}" "$f" | grep -q . && hits="$hits $f"; done; if [ -n "$hits" ]; then echo "CRLF_DETECTED:$hits" >&2; exit 1; fi; test -s /app/product/plans.json && test -s /app/manifest.json || { echo "MISSING_DOCKER_METADATA" >&2; exit 1; }; echo "ZERO_CRLF_OK"',
      ],
      { encoding: "utf8" },
    );
    if (!crlfOut.includes("ZERO_CRLF_OK")) {
      throw new Error(`镜像 CRLF 门禁未通过：${crlfOut}`);
    }
    const manifestRaw = execFileSync(
      "docker",
      ["run", "--rm", "--entrypoint", "cat", APP_IMAGE, "/app/manifest.json"],
      { encoding: "utf8" },
    );
    let imgManifest;
    try {
      imgManifest = JSON.parse(manifestRaw);
    } catch (err) {
      throw new Error(`镜像 /app/manifest.json 非法 JSON：${err.message}`);
    }
    if (
      imgManifest.version !== VERSION ||
      imgManifest.commit !== GIT_COMMIT ||
      imgManifest.deploy_mode !== "docker" ||
      !(imgManifest.expected_schema > 0) ||
      imgManifest.target_schema_version !== imgManifest.expected_schema
    ) {
      throw new Error(`镜像 /app/manifest.json 字段校验失败：${JSON.stringify(imgManifest)}`);
    }
    const rgRes = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "/app/bin/linketic-cli",
        APP_IMAGE,
        "release-gate",
        "--root",
        "/app",
        "--deploy-mode",
        "docker",
        "--mode",
        "installable",
        "--json",
      ],
      { encoding: "utf8" },
    );
    if (rgRes.status !== 0) {
      throw new Error(
        `镜像 release-gate installable 冒烟失败（exit=${rgRes.status}）：stderr=${(rgRes.stderr || "").trim()} stdout=${(rgRes.stdout || "").trim()}`,
      );
    }
    let rgJson;
    try {
      rgJson = JSON.parse(rgRes.stdout || "");
    } catch (err) {
      throw new Error(`镜像 release-gate --json stdout 非纯合法 JSON：${err.message}\nstdout=${rgRes.stdout}`);
    }
    if (!rgJson.passed || !rgJson.installable?.passed || rgJson.deploy_mode !== "docker") {
      throw new Error(`镜像 release-gate installable 结论异常：${JSON.stringify(rgJson)}`);
    }
    const rsProdRes = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        APP_IMAGE,
        "-c",
        buildRenderSiteProdSmokeScript("/app/bin/linketic-cli", "/app/static-src"),
      ],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    if (rsProdRes.status !== 0 || !(rsProdRes.stdout || "").includes("RENDER_SITE_PROD_3ROUNDS_OK")) {
      throw new Error(
        `镜像无 --allow-test-hosts 三轮 render-site 冒烟失败（exit=${rsProdRes.status}）：stderr=${(rsProdRes.stderr || "").trim()} stdout=${(rsProdRes.stdout || "").trim()}`,
      );
    }
    console.log(`镜像冒烟通过：${APP_IMAGE}（cli version OK，ZERO_CRLF_OK，manifest OK，release-gate installable PASS，render-site 3 轮无残留 PASS）`);
    if (RELEASE_MODE) {
      const checkImageArgs = [
        path.join(ROOT, "scripts", "sync-changelog-release.mjs"),
        "--tag",
        releaseTag,
        "--check-image",
        APP_IMAGE,
      ];
      if (RELEASE_META_JSON) {
        checkImageArgs.push("--release-json", path.resolve(RELEASE_META_JSON));
      }
      execFileSync(process.execPath, checkImageArgs, { stdio: "inherit" });
    }
  }

  if (EXPORT_IMAGES) {
    const inspectOut = execFileSync(
      "docker",
      ["image", "inspect", APP_IMAGE, "--format", "{{.Id}}|{{.Os}}/{{.Architecture}}"],
      { encoding: "utf8" },
    ).trim();
    const [id, arch] = inspectOut.split("|");
    imageDigest = id || "";
    imageArch = arch || "linux/amd64";
    includedImages.push(APP_IMAGE);
    if (INCLUDE_BASE_IMAGES) {
      includedImages.push(...BASE_DEPS_IMAGES);
    }

    const rawTar = path.join(OUT_DIR, `linketic-v${VERSION}-docker-images-amd64.tar`);
    console.log(`导出离线镜像归档（包含 ${includedImages.length} 个镜像）...`);
    execFileSync("docker", ["save", "-o", rawTar, ...includedImages], { stdio: "inherit" });

    // gzip 压缩
    const gz = spawnSync("gzip", ["-f", rawTar], { stdio: "inherit" });
    if (gz.status !== 0) {
      // Windows 无 gzip 时使用 Node zlib 流式压缩，避免大镜像整包读入内存触发 2GiB OOM
      await awaitFallbackGzip(rawTar, IMAGES_TAR);
    }
  }

  const manifest = {
    version: VERSION,
    commit: GIT_COMMIT,
    built_at: BUILD_TIME,
    app_image: APP_IMAGE,
    app_image_id: imageDigest,
    architecture: imageArch,
    images_archive_generated: EXPORT_IMAGES,
    images_archive: EXPORT_IMAGES ? path.basename(IMAGES_TAR) : null,
    includes_base_dependency_images: EXPORT_IMAGES ? INCLUDE_BASE_IMAGES : false,
    included_images: includedImages,
    base_dependency_images_required: BASE_DEPS_IMAGES,
    routes: {
      linux: "linux/docker-compose.yml (+ optional linux/docker-compose.gateway.yml)",
      bt: "bt/docker-compose.bt.yml",
      "1panel": "1panel/docker-compose.1panel.yml",
    },
  };
  writeLF(MANIFEST_JSON, JSON.stringify(manifest, null, 2) + "\n");

  const shaLines = [];
  for (const f of [BUNDLE_TAR, MANIFEST_JSON, ...(EXPORT_IMAGES && fs.existsSync(IMAGES_TAR) ? [IMAGES_TAR] : [])]) {
    shaLines.push(`${sha256File(f)}  ${path.basename(f)}`);
  }
  writeLF(SHA256_FILE, shaLines.join("\n") + "\n");

  console.log(`发行包生成完成：${BUNDLE_TAR}`);
  if (EXPORT_IMAGES) {
    console.log(`离线镜像归档：${IMAGES_TAR}（含基础依赖镜像=${INCLUDE_BASE_IMAGES}）`);
  }
  console.log(`校验文件：${SHA256_FILE}`);
}

async function awaitFallbackGzip(src, dst) {
  await pipeline(
    fs.createReadStream(src),
    zlib.createGzip({ level: 6 }),
    fs.createWriteStream(dst),
  );
  fs.rmSync(src, { force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
