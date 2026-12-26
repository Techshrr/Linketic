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
RUN_STATE_DIR="${LINKETIC_RUN_STATE_DIR:-}"
BACKUP_COMPLETE=0
TERMINAL_WRITTEN=0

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

# 支持在 .env 中覆写 LINKETIC_RUN_STATE_DIR
if [[ -z "$RUN_STATE_DIR" && -n "${LINKETIC_RUN_STATE_DIR:-}" ]]; then
  RUN_STATE_DIR="$LINKETIC_RUN_STATE_DIR"
fi

write_state_file() {
  local state="$1" step="$2" reason="$3" finished_at="${4:-}"
  if [[ -z "$RUN_STATE_DIR" ]]; then
    return 0
  fi
  mkdir -p "$RUN_STATE_DIR" 2>/dev/null || return 0
  local safe_reason="${reason//\\/\\\\}"
  safe_reason="${safe_reason//\"/\'}"
  safe_reason="${safe_reason//$'\r'/}"
  safe_reason="${safe_reason//$'\n'/ }"
  local tmp_file="${RUN_STATE_DIR}/${RUN_ID}.status.tmp.$$"
  local dst_file="${RUN_STATE_DIR}/${RUN_ID}.status"
  printf '{"state":"%s","step":"%s","reason":"%s","finished_at":"%s","pid":%d}\n' \
    "$state" "$step" "$safe_reason" "$finished_at" "$$" > "$tmp_file" 2>/dev/null || return 0
  mv -f "$tmp_file" "$dst_file" 2>/dev/null || rm -f "$tmp_file" 2>/dev/null || true
}

log_step() {
  local state="$1" step="$2" status="$3" detail="$4" finished="${5:-false}"
  local now; now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local safe_detail="${detail//\"/\'}"
  local safe_sql_detail="${safe_detail//\'/\'\'}"
  local payload; payload="$(printf '[{"step":"%s","status":"%s","detail":"%s","at":"%s"}]' "$step" "$status" "$safe_detail" "$now")"
  local payload_sql="${payload//\'/\'\'}"
  if [[ -n "${POSTGRES_DSN:-}" ]] && command -v psql >/dev/null 2>&1; then
    if [[ "$finished" == "true" ]]; then
      psql "$POSTGRES_DSN" -v ON_ERROR_STOP=0 -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload_sql}'::jsonb, finished_at=now(), error_message=CASE WHEN '${status}'='error' THEN '${safe_sql_detail}' ELSE error_message END WHERE id='${RUN_ID}';" >/dev/null || true
    else
      psql "$POSTGRES_DSN" -v ON_ERROR_STOP=0 -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload_sql}'::jsonb WHERE id='${RUN_ID}';" >/dev/null || true
    fi
  fi
  if [[ "$finished" == "true" ]]; then
    TERMINAL_WRITTEN=1
    write_state_file "$state" "$step" "$detail" "$now"
  fi
  echo "[$now] [$state] [$step/$status] $detail"
}

fail_early() {
  local step="$1" reason="$2"
  echo "$reason" >&2
  log_step "failed" "$step" "error" "$reason" true
  exit 1
}

wait_healthy() {
  local expected_ver="${1:-}"
  local timeout_sec="${LINKETIC_HEALTH_TIMEOUT_SEC:-35}"
  if ! [[ "$timeout_sec" =~ ^[0-9]+$ ]] || [[ "$timeout_sec" -le 0 ]]; then
    timeout_sec=35
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "缺少 curl 工具，无法执行健康与版本校验" >&2
    return 1
  fi
  local escaped_ver=""
  if [[ -n "$expected_ver" ]]; then
    escaped_ver="$(printf '%s' "$expected_ver" | sed 's/[.[*^$+?()|{}]/\\&/g')"
  fi
  local deadline=$((SECONDS + timeout_sec))
  while [[ $SECONDS -lt $deadline ]]; do
    local ok=1
    for port in 18080 18081 18082 18083 18084; do
      if ! curl -fsS "http://127.0.0.1:${port}/livez" >/dev/null 2>&1 || ! curl -fsS "http://127.0.0.1:${port}/readyz" >/dev/null 2>&1; then
        ok=0; break
      fi
    done
    if [[ $ok -eq 1 ]]; then
      if [[ -n "$expected_ver" ]]; then
        if ! curl -fsS "http://127.0.0.1:18080/api/v1/meta" 2>/dev/null | grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"${escaped_ver}\""; then
          sleep 1; continue
        fi
      fi
      if ! curl -fsS "http://127.0.0.1:18080/api/v1/plans" >/dev/null 2>&1; then
        sleep 1; continue
      fi
      return 0
    fi
    sleep 1
  done
  return 1
}

restore_backup() {
  local target_bak="$1"
  if [[ -z "$target_bak" || ! -d "$target_bak" ]]; then
    log_step "failed" "rollback" "error" "未找到可用备份目录: $target_bak" true
    return 1
  fi
  log_step "backing_up" "rollback" "warn" "开始从备份快照自动回滚: $target_bak"
  for bin in core-api worker edge-router analytics-worker; do
    if [[ -f "$target_bak/bin/$bin" ]]; then
      if ! install -m 0755 "$target_bak/bin/$bin" "$INSTALL_ROOT/bin/$bin"; then
        log_step "failed" "rollback" "error" "恢复二进制失败: $bin" true
        return 1
      fi
    fi
  done
  if [[ -d "$target_bak/product" ]]; then
    if ! (rm -rf "$INSTALL_ROOT/product" && cp -a "$target_bak/product" "$INSTALL_ROOT/product"); then
      log_step "failed" "rollback" "error" "恢复 product 资源失败" true
      return 1
    fi
  fi
  if [[ -d "$target_bak/static" ]]; then
    if ! (rm -rf "$INSTALL_ROOT/static" && cp -a "$target_bak/static" "$INSTALL_ROOT/static"); then
      log_step "failed" "rollback" "error" "恢复 static 资源失败" true
      return 1
    fi
  fi
  # 严禁忽略 systemctl restart 失败：逐个重启 4 个服务，任一失败立即记 failed 并返回非 0
  for svc in linketic-core-api linketic-edge-router linketic-worker linketic-analytics-worker; do
    if ! systemctl restart "$svc"; then
      log_step "failed" "rollback" "error" "回滚重启服务失败: $svc" true
      return 1
    fi
  done

  local expected_ver=""
  local manual_db_restore="false"
  if [[ -f "$target_bak/backup-manifest.json" ]]; then
    expected_ver="$(grep -oE '"prev_version"[[:space:]]*:[[:space:]]*"[^"]*"' "$target_bak/backup-manifest.json" | head -n1 | cut -d'"' -f4 || true)"
    if grep -qE '"schema_compatibility"[[:space:]]*:[[:space:]]*"manual_db_restore_required"' "$target_bak/backup-manifest.json"; then
      manual_db_restore="true"
    fi
  fi

  # 强制验证重启后全部健康探针、prev_version 与业务冒烟，通过前严禁写入 rolled_back 或 exit 0
  if ! wait_healthy "$expected_ver"; then
    log_step "failed" "verify_rollback" "error" "回滚后健康探针未就绪或版本不匹配（expected_version=${expected_ver:-none}）" true
    return 1
  fi

  if [[ "$manual_db_restore" == "true" ]]; then
    # 绝不调用 pg_restore 覆盖数据库；upgrade_runs.state 受 CHECK 约束保持 rolled_back，step 记为 rollback_manual_db_required / warn
    echo "MANUAL_DB_RESTORE_REQUIRED=true"
    log_step "rolled_back" "rollback_manual_db_required" "warn" "MANUAL_DB_RESTORE_REQUIRED=true：检测到不兼容迁移标记，已回滚程序与静态资源并通过健康与版本校验；禁止自动用旧 db.dump 覆盖新数据，请按备份清单人工核对恢复数据库" true
    return 0
  fi

  log_step "rolled_back" "rollback" "ok" "已自动回滚至升级前程序快照，重启服务并通过健康与版本校验（未覆盖数据库数据）" true
  return 0
}

WORKDIR=""
on_exit() {
  local rc=$?
  if [[ -n "$WORKDIR" && -d "$WORKDIR" ]]; then
    rm -rf "$WORKDIR"
  fi
  if [[ "$rc" -ne 0 && "$TERMINAL_WRITTEN" -eq 0 ]]; then
    log_step "failed" "exit" "error" "升级脚本异常退出（exit=${rc}）" true
  fi
}
trap on_exit EXIT

if [[ "$SOURCE" == "rollback" ]]; then
  if restore_backup "$BACKUP_PATH"; then
    exit 0
  fi
  exit 1
fi

TS="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${BACKUP_ROOT}/bak-${TS}-${RUN_ID:0:8}"
WORKDIR="$(mktemp -d -t lk-upgrade-XXXXXX)"

on_err() {
  local code=$?
  trap - ERR
  local exit_code="$code"
  if [[ "$exit_code" -eq 0 ]]; then
    exit_code=1
  fi
  log_step "failed" "error" "error" "升级步骤失败（exit=${exit_code}），检查是否允许自动回滚"
  if [[ "$BACKUP_COMPLETE" -eq 1 && -d "$BACKUP_DIR" ]]; then
    if ! restore_backup "$BACKUP_DIR"; then
      exit "$exit_code"
    fi
  else
    log_step "failed" "error" "error" "备份未完成，禁止从不完整目录回滚" true
  fi
  exit "$exit_code"
}
trap on_err ERR

log_step "preflight" "preflight" "ok" "校验升级源与工作环境"
if [[ "$SOURCE" == "online" ]]; then
  if [[ -z "$PACKAGE_URL" ]]; then
    fail_early "preflight" "缺少 --url"
  fi
  PACKAGE_PATH="$WORKDIR/release.tar.gz"
  curl -fsSL --proto '=https' --tlsv1.2 "$PACKAGE_URL" -o "$PACKAGE_PATH"
fi
if [[ ! -f "$PACKAGE_PATH" ]]; then
  fail_early "preflight" "升级包不存在: $PACKAGE_PATH"
fi

ACTUAL_SHA="$(sha256sum "$PACKAGE_PATH" | awk '{print $1}')"
if [[ -n "$EXPECTED_SHA256" && "${ACTUAL_SHA,,}" != "${EXPECTED_SHA256,,}" ]]; then
  fail_early "preflight" "SHA-256 校验失败: actual=$ACTUAL_SHA expected=$EXPECTED_SHA256"
fi

log_step "backing_up" "backup" "ok" "强制完整备份数据库、二进制与静态资源到 $BACKUP_DIR"
mkdir -p "$BACKUP_DIR/bin"
if [[ -z "${POSTGRES_DSN:-}" ]] || ! command -v pg_dump >/dev/null 2>&1 || ! command -v pg_restore >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then
  fail_early "backup" "缺少 POSTGRES_DSN 或 pg_dump/pg_restore/psql 工具，严禁在无完整备份下执行升级"
fi
PREV_VERSION="${LINKETIC_CURRENT_VERSION:-}"
if [[ -z "$PREV_VERSION" ]] && command -v curl >/dev/null 2>&1; then
  PREV_VERSION="$(curl -fsS "http://127.0.0.1:18080/api/v1/meta" 2>/dev/null | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n1 | cut -d'"' -f4 || true)"
fi
PREV_VERSION="$(printf '%s' "$PREV_VERSION" | tr -d '"\r\n\\')"

pg_dump --format=custom "$POSTGRES_DSN" > "$BACKUP_DIR/db.dump"
pg_restore --list "$BACKUP_DIR/db.dump" >/dev/null
cp -a "$INSTALL_ROOT/bin/." "$BACKUP_DIR/bin/"
cp -a "$INSTALL_ROOT/product" "$BACKUP_DIR/product"
if [[ -d "$INSTALL_ROOT/static" ]]; then
  cp -a "$INSTALL_ROOT/static" "$BACKUP_DIR/static"
fi
if [[ -f /etc/caddy/Caddyfile ]]; then
  cp -a /etc/caddy/Caddyfile "$BACKUP_DIR/Caddyfile"
fi
DB_DUMP_SHA="$(sha256sum "$BACKUP_DIR/db.dump" | awk '{print $1}')"
printf '{"run_id":"%s","created_at":"%s","prev_version":"%s","db_dump_sha256":"%s","schema_compatibility":"backward_compatible"}\n' \
  "$RUN_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$PREV_VERSION" "$DB_DUMP_SHA" > "$BACKUP_DIR/backup-manifest.json"
# 仅在数据库转储、清单验证、文件复制与 backup-manifest.json 全部完成后才允许标记备份完成并记录 backup_path
BACKUP_COMPLETE=1
psql "$POSTGRES_DSN" -v ON_ERROR_STOP=1 -c "UPDATE upgrade_runs SET backup_path='${BACKUP_DIR}' WHERE id='${RUN_ID}';" >/dev/null

log_step "migrating" "extract" "ok" "解压升级包并执行事务化增量 SQL 迁移"
EXTRACT="$WORKDIR/pkg"
mkdir -p "$EXTRACT"
tar -xzf "$PACKAGE_PATH" --no-same-owner -C "$EXTRACT"
TARGET_VERSION=""
if [[ -f "$EXTRACT/manifest.json" ]]; then
  TARGET_VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$EXTRACT/manifest.json" | head -n1 | cut -d'"' -f4 || true)"
  if grep -q '"schema_compatibility"[[:space:]]*:[[:space:]]*"manual_db_restore_required"' "$EXTRACT/manifest.json"; then
    sed -i 's/"backward_compatible"/"manual_db_restore_required"/' "$BACKUP_DIR/backup-manifest.json" || true
  fi
fi

if [[ -d "$EXTRACT/db/postgres" ]]; then
  for f in $(ls "$EXTRACT/db/postgres"/*.sql | sort); do
    base="$(basename "$f")"
    ver="$(echo "$base" | grep -oE '^[0-9]+' | sed 's/^0*//')"
    [[ -z "$ver" ]] && continue
    applied="$(psql "$POSTGRES_DSN" -v ON_ERROR_STOP=1 -t -A -c "SELECT COUNT(*) FROM goose_db_version WHERE version_id=${ver} AND is_applied=true;" | tr -d ' ')"
    if [[ "$applied" == "0" ]]; then
      {
        awk '/-- \+goose Down/{exit} {print}' "$f" | sed '/-- +goose Statement/d'
        printf "\nINSERT INTO goose_db_version (version_id, is_applied) VALUES (%s, true);\n" "$ver"
      } | psql "$POSTGRES_DSN" --single-transaction -v ON_ERROR_STOP=1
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

log_step "verifying" "healthcheck" "ok" "等待 18080–18084 livez/readyz、版本与业务冒烟就绪（最长 ${LINKETIC_HEALTH_TIMEOUT_SEC:-35} 秒）"
wait_healthy "$TARGET_VERSION"
log_step "succeeded" "done" "ok" "升级成功并通过全服务 readyz、版本校验与业务冒烟" true
