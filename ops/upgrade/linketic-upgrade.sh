#!/usr/bin/env bash
# Linketic 原子在线升级与失败自动回滚脚本（仅在 Linux 宿主机由 systemd/super_admin helper 触发）
# 严禁触碰 /opt/linketic/.env 中的已有密钥、TLS 证书与 Docker 数据卷。
set -euo pipefail

RUN_ID=""
SOURCE="upload"
PACKAGE_PATH=""
PACKAGE_URL=""
EXPECTED_SHA256=""
BACKUP_PATH=""
INSTALL_ROOT="${LINKETIC_ROOT:-/opt/linketic}"
BACKUP_ROOT="${LINKETIC_BACKUP_ROOT:-/opt/linketic/backups}"
DB_ENV_FILE="${LINKETIC_ENV_FILE:-/opt/linketic/.env}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --source) SOURCE="$2"; shift 2 ;;
    --package) PACKAGE_PATH="$2"; shift 2 ;;
    --url) PACKAGE_URL="$2"; shift 2 ;;
    --sha256) EXPECTED_SHA256="$2"; shift 2 ;;
    --backup-path) BACKUP_PATH="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$RUN_ID" ]]; then
  echo "缺少 --run-id" >&2
  exit 2
fi

if [[ -f "$DB_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$DB_ENV_FILE"
  set +a
fi

log_step() {
  local state="$1" step="$2" status="$3" detail="$4" finished="${5:-false}"
  local now; now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local payload; payload="$(printf '[{"step":"%s","status":"%s","detail":"%s","at":"%s"}]' "$step" "$status" "${detail//\"/\'}" "$now")"
  if [[ -n "${POSTGRES_DSN:-}" ]] && command -v psql >/dev/null 2>&1; then
    if [[ "$finished" == "true" ]]; then
      psql "$POSTGRES_DSN" -v ON_ERROR_STOP=0 -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload}'::jsonb, finished_at=now(), error_message=CASE WHEN '${status}'='error' THEN '${detail//\'/}' ELSE error_message END WHERE id='${RUN_ID}';" >/dev/null || true
    else
      psql "$POSTGRES_DSN" -v ON_ERROR_STOP=0 -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload}'::jsonb WHERE id='${RUN_ID}';" >/dev/null || true
    fi
  fi
  echo "[$now] [$state] [$step/$status] $detail"
}

restore_backup() {
  local target_bak="$1"
  if [[ -z "$target_bak" || ! -d "$target_bak" ]]; then
    log_step "failed" "rollback" "error" "未找到可用备份目录: $target_bak" true
    exit 1
  fi
  log_step "backing_up" "rollback" "warn" "开始从备份快照自动回滚: $target_bak"
  for bin in core-api worker edge-router analytics-worker; do
    if [[ -f "$target_bak/bin/$bin" ]]; then
      install -m 0755 "$target_bak/bin/$bin" "$INSTALL_ROOT/bin/$bin"
    fi
  done
  if [[ -d "$target_bak/product" ]]; then
    rm -rf "$INSTALL_ROOT/product" && cp -a "$target_bak/product" "$INSTALL_ROOT/product"
  fi
  if [[ -d "$target_bak/static" ]]; then
    rm -rf "$INSTALL_ROOT/static" && cp -a "$target_bak/static" "$INSTALL_ROOT/static"
  fi
  for svc in linketic-core-api linketic-edge-router linketic-worker linketic-analytics-worker; do
    systemctl restart "$svc" || true
  done
  log_step "rolled_back" "rollback" "warn" "已自动回滚至升级前快照并重启服务" true
}

wait_healthy() {
  local deadline=$((SECONDS + 30))
  while [[ $SECONDS -lt $deadline ]]; do
    local ok=1
    for port in 18080 18081 18082 18083 18084; do
      if ! curl -fsS "http://127.0.0.1:${port}/livez" >/dev/null 2>&1; then
        ok=0; break
      fi
    done
    if [[ $ok -eq 1 ]]; then return 0; fi
    sleep 1
  done
  return 1
}

if [[ "$SOURCE" == "rollback" ]]; then
  restore_backup "$BACKUP_PATH"
  if wait_healthy; then
    exit 0
  fi
  log_step "failed" "verify_rollback" "error" "回滚后健康探针未全部就绪" true
  exit 1
fi

TS="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${BACKUP_ROOT}/bak-${TS}-${RUN_ID:0:8}"
WORKDIR="$(mktemp -d -t lk-upgrade-XXXXXX)"
trap 'rm -rf "$WORKDIR"' EXIT

on_err() {
  local code=$?
  log_step "failed" "error" "error" "升级步骤失败（exit=${code}），触发自动回滚"
  if [[ -d "$BACKUP_DIR" ]]; then
    restore_backup "$BACKUP_DIR"
  fi
  exit "$code"
}
trap on_err ERR

log_step "preflight" "preflight" "ok" "校验升级源与工作环境"
if [[ "$SOURCE" == "online" ]]; then
  [[ -n "$PACKAGE_URL" ]] || { echo "缺少 --url"; exit 1; }
  PACKAGE_PATH="$WORKDIR/release.tar.gz"
  curl -fsSL --proto '=https' --tlsv1.2 "$PACKAGE_URL" -o "$PACKAGE_PATH"
fi
[[ -f "$PACKAGE_PATH" ]] || { echo "升级包不存在: $PACKAGE_PATH"; exit 1; }

ACTUAL_SHA="$(sha256sum "$PACKAGE_PATH" | awk '{print $1}')"
if [[ -n "$EXPECTED_SHA256" && "${ACTUAL_SHA,,}" != "${EXPECTED_SHA256,,}" ]]; then
  echo "SHA-256 校验失败: actual=$ACTUAL_SHA expected=$EXPECTED_SHA256" >&2
  exit 1
fi

log_step "backing_up" "backup" "ok" "备份数据库、二进制与静态资源到 $BACKUP_DIR"
mkdir -p "$BACKUP_DIR/bin"
if [[ -n "${POSTGRES_DSN:-}" ]] && command -v pg_dump >/dev/null 2>&1; then
  pg_dump --format=custom "$POSTGRES_DSN" > "$BACKUP_DIR/db.dump"
fi
if [[ -n "${POSTGRES_DSN:-}" ]] && command -v psql >/dev/null 2>&1; then
  psql "$POSTGRES_DSN" -c "UPDATE upgrade_runs SET backup_path='${BACKUP_DIR}' WHERE id='${RUN_ID}';" >/dev/null || true
fi
cp -a "$INSTALL_ROOT/bin/." "$BACKUP_DIR/bin/" 2>/dev/null || true
cp -a "$INSTALL_ROOT/product" "$BACKUP_DIR/product" 2>/dev/null || true
cp -a "$INSTALL_ROOT/static" "$BACKUP_DIR/static" 2>/dev/null || true
cp -a /etc/caddy/Caddyfile "$BACKUP_DIR/Caddyfile" 2>/dev/null || true

log_step "migrating" "extract" "ok" "解压升级包并执行增量 SQL 迁移"
EXTRACT="$WORKDIR/pkg"
mkdir -p "$EXTRACT"
tar -xzf "$PACKAGE_PATH" --no-same-owner -C "$EXTRACT"

if [[ -d "$EXTRACT/db/postgres" && -n "${POSTGRES_DSN:-}" ]]; then
  for f in $(ls "$EXTRACT/db/postgres"/*.sql | sort); do
    base="$(basename "$f")"
    ver="$(echo "$base" | grep -oE '^[0-9]+' | sed 's/^0*//')"
    [[ -z "$ver" ]] && continue
    applied="$(psql "$POSTGRES_DSN" -t -A -c "SELECT COUNT(*) FROM goose_db_version WHERE version_id=${ver} AND is_applied=true;" | tr -d ' ')"
    if [[ "$applied" == "0" ]]; then
      awk '/-- \+goose Down/{exit} {print}' "$f" | sed '/-- +goose Statement/d' | psql "$POSTGRES_DSN" -v ON_ERROR_STOP=1
      psql "$POSTGRES_DSN" -v ON_ERROR_STOP=1 -c "INSERT INTO goose_db_version (version_id, is_applied) VALUES (${ver}, true);"
    fi
  done
fi

log_step "swapping" "swap" "ok" "原子替换二进制与静态站点并重启 systemd 服务"
for bin in core-api worker edge-router analytics-worker; do
  if [[ -f "$EXTRACT/bin/$bin" ]]; then
    install -m 0755 "$EXTRACT/bin/$bin" "$INSTALL_ROOT/bin/${bin}.new"
    mv -f "$INSTALL_ROOT/bin/${bin}.new" "$INSTALL_ROOT/bin/$bin"
  fi
done
if [[ -d "$EXTRACT/product" ]]; then
  cp -a "$EXTRACT/product/." "$INSTALL_ROOT/product/"
fi
if [[ -d "$EXTRACT/static" ]]; then
  cp -a "$EXTRACT/static/." "$INSTALL_ROOT/static/"
fi
for svc in linketic-core-api linketic-edge-router linketic-worker linketic-analytics-worker; do
  systemctl restart "$svc"
done

log_step "verifying" "healthcheck" "ok" "等待 18080–18084 健康探针就绪（最长 30 秒）"
wait_healthy
log_step "succeeded" "done" "ok" "升级成功并通过全服务健康检查" true
