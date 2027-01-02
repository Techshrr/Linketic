#!/usr/bin/env bash
# Linketic Linux amd64 发布包一键构建脚本（Linux/macOS）
# 从根目录 VERSION 读取版本（缺失 VERSION 或 GitCommit 立即报错），
# 自动核对 db/postgres/*.sql 最高编号与 internal/platform/version.ExpectedSchema 一致。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

VERSION=""
CHANNEL="stable"
CHANGELOG="版本升级与独立安装发布包"
INCLUDE_STATIC=0
INCLUDE_MANUAL=0
RELEASE_MODE=0
RELEASE_META_JSON=""
SCHEMA_COMPAT="backward_compatible"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --changelog) CHANGELOG="$2"; shift 2 ;;
    --include-static) INCLUDE_STATIC=1; shift ;;
    --include-manual) INCLUDE_MANUAL=1; shift ;;
    --release-mode) RELEASE_MODE=1; shift ;;
    --release-meta-json) RELEASE_META_JSON="$2"; shift 2 ;;
    --schema-compatibility) SCHEMA_COMPAT="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  if [[ ! -f "$ROOT/VERSION" ]]; then
    echo "错误：缺少根目录 VERSION 文件，禁止构建发布包" >&2
    exit 1
  fi
  VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
fi
if [[ -z "$VERSION" ]]; then
  echo "错误：VERSION 不能为空" >&2
  exit 1
fi

COMMIT="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || true)"
if [[ -z "$COMMIT" ]]; then
  echo "错误：无法获取有效的 Git 提交哈希（GitCommit），禁止构建发布包" >&2
  exit 1
fi

if [[ "$SCHEMA_COMPAT" != "backward_compatible" && "$SCHEMA_COMPAT" != "manual_db_restore_required" ]]; then
  echo "错误：--schema-compatibility 仅支持 backward_compatible 或 manual_db_restore_required" >&2
  exit 2
fi

MAX_SCHEMA=0
for f in "$ROOT"/db/postgres/*.sql; do
  [[ -e "$f" ]] || continue
  base="$(basename "$f")"
  if [[ "$base" =~ ^([0-9]+)_ ]]; then
    n=$((10#${BASH_REMATCH[1]}))
    (( n > MAX_SCHEMA )) && MAX_SCHEMA="$n"
  fi
done
if (( MAX_SCHEMA <= 0 )); then
  echo "错误：db/postgres/ 未找到任何迁移 SQL 文件" >&2
  exit 1
fi

EXPECTED_SCHEMA="$(grep -oE 'ExpectedSchema[[:space:]]*=[[:space:]]*[0-9]+' "$ROOT/internal/platform/version/version.go" | grep -oE '[0-9]+' | head -n1 || true)"
if [[ -z "$EXPECTED_SCHEMA" ]]; then
  echo "错误：无法从 internal/platform/version/version.go 读取 ExpectedSchema" >&2
  exit 1
fi
if [[ "$MAX_SCHEMA" != "$EXPECTED_SCHEMA" ]]; then
  echo "错误：迁移编号不一致：db/postgres 最高编号=${MAX_SCHEMA}，version.ExpectedSchema=${EXPECTED_SCHEMA}" >&2
  exit 1
fi

RELEASE_TAG="v${VERSION}"
if [[ "$RELEASE_MODE" -eq 1 ]]; then
  node "$ROOT/scripts/validate-changelog.mjs" --release-tag "$RELEASE_TAG" --check-html "$ROOT/apps/web/dist"
  if [[ -n "$RELEASE_META_JSON" ]]; then
    node "$ROOT/scripts/sync-changelog-release.mjs" --tag "$RELEASE_TAG" --verify-release --release-json "$RELEASE_META_JSON"
  fi
else
  echo "[CANDIDATE-PREVIEW-BUILD] 当前为候选预览构建，不得直接作为正式 Release 资产上传"
  CL_ARGS=("$ROOT/scripts/validate-changelog.mjs")
  if [[ "$INCLUDE_STATIC" -eq 1 ]]; then
    CL_ARGS+=("--check-html" "$ROOT/apps/web/dist")
  fi
  node "${CL_ARGS[@]}"
fi

OUT_DIR="$ROOT/dist/releases"
STAGE="$OUT_DIR/stage-v${VERSION}"
if [[ -e "$STAGE" ]]; then
  echo "错误：暂存目录已存在，请先手动清理: $STAGE" >&2
  exit 1
fi
mkdir -p "$STAGE/bin" "$STAGE/db/postgres" "$STAGE/db/clickhouse" "$STAGE/product" "$STAGE/ops/upgrade" "$STAGE/ops/native"

GO_BIN="${ROOT}/.local/go/bin/go"
if [[ ! -x "$GO_BIN" ]]; then
  GO_BIN="$(command -v go || true)"
fi
if [[ -z "$GO_BIN" ]]; then
  echo "错误：未找到 Go 工具链" >&2
  exit 1
fi

BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LDFLAGS="-s -w -X github.com/linketic/linketic/internal/platform/version.Version=${VERSION} -X github.com/linketic/linketic/internal/platform/version.GitCommit=${COMMIT} -X github.com/linketic/linketic/internal/platform/version.BuildTime=${BUILD_TIME}"

COMPONENTS='"core-api","worker","edge-router","analytics-worker","linketic-cli","db_postgres","db_clickhouse","product_mail","product_legal","product_plans","ops_native"'
for svc in core-api worker edge-router analytics-worker linketic-cli; do
  echo "编译 ${svc} (linux/amd64)..."
  (cd "$ROOT" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 "$GO_BIN" build -trimpath -ldflags "$LDFLAGS" -o "$STAGE/bin/$svc" "./cmd/$svc")
done

cp "$ROOT"/db/postgres/*.sql "$STAGE/db/postgres/"
cp "$ROOT"/db/clickhouse/*.sql "$STAGE/db/clickhouse/"
cp -a "$ROOT/product/mail" "$STAGE/product/mail"
cp -a "$ROOT/product/legal" "$STAGE/product/legal"
for item in LICENSE COPYRIGHT NOTICE THIRD-PARTY-NOTICES.md TRADEMARK-POLICY.md COMMERCIAL-LICENSE.md; do
  test -s "$ROOT/$item" || { echo "权利说明缺失 $item" >&2; exit 1; }
  cp "$ROOT/$item" "$STAGE/"
done
mkdir -p "$STAGE/compliance"
cp "$ROOT"/compliance/{components.tsv,inventory.json,texts-*.txt} "$STAGE/compliance/"
cp "$ROOT/product/plans.json" "$STAGE/product/plans.json"
if [[ -f "$ROOT/product/ui/logo-master.svg" ]]; then
  mkdir -p "$STAGE/product/ui"
  cp "$ROOT/product/ui/logo-master.svg" "$STAGE/product/ui/logo-master.svg"
fi

cp "$ROOT/ops/install.sh" "$STAGE/ops/install.sh"
cp "$ROOT/ops/linketicctl" "$STAGE/ops/linketicctl"
cp "$ROOT/ops/upgrade/linketic-upgrade.sh" "$STAGE/ops/upgrade/linketic-upgrade.sh"
cp "$ROOT/ops/env.example" "$STAGE/ops/env.example"
cp -a "$ROOT/ops/native/." "$STAGE/ops/native/"
cp "$ROOT/ops/native/README-站长必读.txt" "$STAGE/README-站长必读.txt"
# 显式清除 Windows CRLF，确保在任何工作树下产出的 systemd unit / Caddyfile / logrotate / 运维脚本均为纯 LF
find "$STAGE/ops" -type f -exec sh -c 'for f do tr -d "\r" < "$f" > "$f.lf-tmp" && mv -f "$f.lf-tmp" "$f"; done' sh {} +
tr -d '\r' < "$STAGE/README-站长必读.txt" > "$STAGE/README-站长必读.txt.lf-tmp" && mv -f "$STAGE/README-站长必读.txt.lf-tmp" "$STAGE/README-站长必读.txt"
chmod 0755 "$STAGE/ops/install.sh" "$STAGE/ops/linketicctl" "$STAGE/ops/upgrade/linketic-upgrade.sh"

FRONTEND_VER="external"
if [[ "$INCLUDE_STATIC" -eq 1 ]]; then
  for app in web dashboard admin; do
    DIST_DIR="$ROOT/apps/$app/dist"
    if [[ ! -d "$DIST_DIR" ]]; then
      echo "错误：缺少前端构建产物 ${DIST_DIR}，请先运行 pnpm build" >&2
      exit 1
    fi
    mkdir -p "$STAGE/static/$app"
    cp -a "$DIST_DIR/." "$STAGE/static/$app/"
    COMPONENTS="${COMPONENTS},\"static_${app}\""
  done
  FRONTEND_VER="$VERSION"
fi

MANIFEST_VERSION="$VERSION" \
MANIFEST_FRONTEND_VER="$FRONTEND_VER" \
MANIFEST_CHANNEL="$CHANNEL" \
MANIFEST_MAX_SCHEMA="$MAX_SCHEMA" \
MANIFEST_SCHEMA_COMPAT="$SCHEMA_COMPAT" \
MANIFEST_COMPONENTS="[${COMPONENTS}]" \
MANIFEST_CHANGELOG="$CHANGELOG" \
MANIFEST_BUILD_TIME="$BUILD_TIME" \
MANIFEST_COMMIT="$COMMIT" \
node -e '
  const manifest = {
    version: process.env.MANIFEST_VERSION,
    stage: "V" + process.env.MANIFEST_VERSION,
    frontend_version: process.env.MANIFEST_FRONTEND_VER,
    channel: process.env.MANIFEST_CHANNEL,
    target_schema_version: Number(process.env.MANIFEST_MAX_SCHEMA),
    schema_compatibility: process.env.MANIFEST_SCHEMA_COMPAT,
    components: JSON.parse(process.env.MANIFEST_COMPONENTS),
    changelog_md: process.env.MANIFEST_CHANGELOG,
    released_at: process.env.MANIFEST_BUILD_TIME,
    commit: process.env.MANIFEST_COMMIT,
    arch: "linux/amd64",
  };
  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
' > "$STAGE/manifest.json"

if [[ "$INCLUDE_STATIC" -eq 1 && "$(uname -s)" == "Linux" ]]; then
  HOST_ARCH="$(uname -m)"
  if [[ "$HOST_ARCH" == "x86_64" || "$HOST_ARCH" == "amd64" ]]; then
    "$STAGE/bin/linketic-cli" release-gate --root "$STAGE" --mode installable
    if [[ "${SKIP_RENDER_SITE_SMOKE:-0}" != "1" ]]; then
      RS_WORK="$(mktemp -d /tmp/lk-build-rs-XXXXXX)"
      trap 'rm -rf "$RS_WORK"' EXIT
      scan_forbidden_build() {
        local dir="$1"; shift
        for needle in "$@"; do
          local hit
          hit="$(find "$dir" -type f ! -name '.linketic-rendered.json' \
            \( -name '*.html' -o -name '*.htm' -o -name '*.js' -o -name '*.mjs' \
               -o -name '*.css' -o -name '*.xml' -o -name '*.txt' -o -name '*.json' \
               -o -name '*.webmanifest' \) \
            -exec grep -i -l -F -- "$needle" {} + 2>/dev/null | head -n 5 || true)"
          if [[ -n "$hit" ]]; then
            echo "错误：build-release render-site 冒烟检测到残留 '${needle}': ${hit}" >&2
            exit 1
          fi
        done
      }
      scan_forbidden_build_common() {
        local dir="$1"
        scan_forbidden_build "$dir" "localhost:" "0.0.0.0" "fixture-google" "gojet.test"
        local hit_re hit_lh
        hit_re="$(find "$dir" -type f ! -name '.linketic-rendered.json' \
          \( -name '*.html' -o -name '*.htm' -o -name '*.js' -o -name '*.mjs' \
             -o -name '*.css' -o -name '*.xml' -o -name '*.txt' -o -name '*.json' \
             -o -name '*.webmanifest' \) \
          -exec grep -i -l -E -- 'https?://127\.0\.0\.1([^0-9]|$)|127\.0\.0\.1:[0-9]+|https?://\[::1\]([^0-9A-Fa-f:]|$)|\[::1\]:[0-9]+|https?://[A-Za-z0-9.-]+\.test([^A-Za-z0-9_-]|$)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.test([^A-Za-z0-9_-]|$)|\b(linketic|gojet|content|edge|cname\.edge)\.test\b' {} + 2>/dev/null | head -n 5 || true)"
        if [[ -n "$hit_re" ]]; then
          echo "错误：build-release render-site 冒烟检测到回环/测试域名残留: ${hit_re}" >&2
          exit 1
        fi
        hit_lh="$(find "$dir" -type f ! -name '.linketic-rendered.json' ! -name 'vendor-*' \
          \( -name '*.html' -o -name '*.htm' -o -name '*.js' -o -name '*.mjs' \
             -o -name '*.css' -o -name '*.xml' -o -name '*.txt' -o -name '*.json' \
             -o -name '*.webmanifest' \) \
          -exec grep -i -l -E -- 'https?://localhost([^A-Za-z0-9.-]|$)|localhost:[0-9]+' {} + 2>/dev/null | head -n 5 || true)"
        if [[ -n "$hit_lh" ]]; then
          echo "错误：build-release render-site 冒烟在非 vendor 文件检测到 localhost URL 残留: ${hit_lh}" >&2
          exit 1
        fi
      }
      cp -a "$STAGE/static/." "$RS_WORK/"
      "$STAGE/bin/linketic-cli" render-site --static-dir "$RS_WORK" \
        --web-origin https://www.acme-brand.cn \
        --app-origin https://app.acme-brand.cn \
        --api-origin https://api.acme-brand.cn \
        --staff-origin https://admin.acme-brand.cn \
        --short-host s.acme-brand.cn \
        --file-host f.acme-brand.cn \
        --saas-target cname.acme-brand.cn \
        --brand-name AcmeBrand
      scan_forbidden_build_common "$RS_WORK"
      scan_forbidden_build "$RS_WORK" "linketic.com"
      "$STAGE/bin/linketic-cli" render-site --static-dir "$RS_WORK" \
        --web-origin https://mycorp.com.cn \
        --app-origin https://console.mycorp.com.cn \
        --api-origin https://api.mycorp.com.cn \
        --staff-origin https://ops.mycorp.com.cn \
        --short-host go.mycorp.com.cn \
        --file-host dl.mycorp.com.cn \
        --saas-target edge.mycorp.com.cn \
        --brand-name MyCorp
      scan_forbidden_build_common "$RS_WORK"
      scan_forbidden_build "$RS_WORK" "acme-brand.cn" "AcmeBrand" "api.acme-brand.cn" "cname.acme-brand.cn" "linketic.com"
      rm -rf "$RS_WORK"/*
      cp -a "$STAGE/static/." "$RS_WORK/"
      "$STAGE/bin/linketic-cli" render-site --static-dir "$RS_WORK" \
        --web-origin https://www.linketic.com \
        --app-origin https://app.linketic.com \
        --api-origin https://app.linketic.com \
        --staff-origin https://admin.linketic.com \
        --short-host s.linketic.com \
        --file-host f.linketic.com \
        --saas-target cname.linketic.com \
        --brand-name Linketic
      scan_forbidden_build_common "$RS_WORK"
      scan_forbidden_build "$RS_WORK" "mycorp.com.cn" "MyCorp" "acme-brand.cn" "AcmeBrand"
      rm -rf "$RS_WORK"
      trap - EXIT
      echo "原生发行包无 --allow-test-hosts 三轮 render-site 冒烟通过"
    fi
  fi
fi

# 安全门禁：禁止 qa/scope、补丁、压缩包或临时日志混入原生发行包暂存区
FORBIDDEN_HITS="$(find "$STAGE" \( -path '*/qa/scope' -o -path '*/qa/scope/*' -o -iname '*.patch' -o -iname '*.zip' -o -iname '*.tar.gz' -o -iname '*.tgz' -o -iname '*.log' \) -print | head -n 20 || true)"
if [[ -n "$FORBIDDEN_HITS" ]]; then
  echo "错误：安全阻断，发行包暂存区包含禁止条目（qa/scope、补丁、压缩包或日志）：" >&2
  echo "$FORBIDDEN_HITS" >&2
  exit 1
fi

ARCHIVE="$OUT_DIR/linketic-v${VERSION}-linux-amd64.tar.gz"
tar -czf "$ARCHIVE" -C "$STAGE" .
if [[ "$RELEASE_MODE" -eq 1 && "$INCLUDE_STATIC" -eq 1 ]]; then
  CHECK_ARCHIVE_ARGS=("$ROOT/scripts/sync-changelog-release.mjs" "--tag" "$RELEASE_TAG" "--check-archive" "$ARCHIVE")
  if [[ -n "$RELEASE_META_JSON" ]]; then
    CHECK_ARCHIVE_ARGS+=("--release-json" "$RELEASE_META_JSON")
  fi
  node "${CHECK_ARCHIVE_ARGS[@]}"
fi
HASH="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
printf '%s  %s\n' "$HASH" "$(basename "$ARCHIVE")" > "$OUT_DIR/SHA256SUMS"
if [[ "$INCLUDE_MANUAL" -eq 1 ]]; then
  MANUAL_NAME="Linketic-v${VERSION}-operator-manual-zh.html"
  MANUAL_SRC="$ROOT/dist/manual/${MANUAL_NAME}"
  if [[ ! -f "$MANUAL_SRC" ]]; then
    echo "错误：缺少离线手册产物 ${MANUAL_SRC}，请先运行 node scripts/build-operator-manual.mjs" >&2
    exit 1
  fi
  cp "$MANUAL_SRC" "$OUT_DIR/${MANUAL_NAME}"
  MANUAL_HASH="$(sha256sum "$OUT_DIR/${MANUAL_NAME}" | awk '{print $1}')"
  printf '%s  %s\n' "$MANUAL_HASH" "$MANUAL_NAME" >> "$OUT_DIR/SHA256SUMS"
fi
echo "构建完成: $ARCHIVE"
echo "版本: ${VERSION} (commit=${COMMIT}, schema=v${MAX_SCHEMA})"
echo "SHA256: $HASH"
