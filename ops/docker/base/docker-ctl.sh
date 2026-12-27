#!/usr/bin/env bash
set -euo pipefail

# Linketic Docker 日常运维脚本（无面板 Linux 路线推荐；宝塔与 1Panel 亦可复用备份/恢复/管理员初始化命令）
# 安全红线：
# - 绝不向日志或终端回显完整含密码 POSTGRES_DSN / 密钥
# - 绝不清卷（down -v）、绝不停止无关容器
# - 数据库操作统一使用 0600 临时 PGPASSFILE 并在 EXIT 时清理

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
BACKUP_DIR="${BACKUP_DIR:-${SCRIPT_DIR}/backups}"
USE_GATEWAY="${USE_GATEWAY:-0}"

dc_args=(-f "${COMPOSE_FILE}")
if [[ "${USE_GATEWAY}" == "1" && -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
  dc_args+=(-f "${SCRIPT_DIR}/docker-compose.gateway.yml")
fi
if [[ -f "${ENV_FILE}" ]]; then
  dc_args+=(--env-file "${ENV_FILE}")
fi

dc() {
  ENV_FILE="${ENV_FILE}" docker compose "${dc_args[@]}" "$@"
}

read_env_val() {
  local key="$1"
  local default_val="${2:-}"
  if [[ ! -f "${ENV_FILE}" ]]; then
    printf '%s' "${default_val}"
    return 0
  fi
  local line
  line="$(grep -E "^${key}=" "${ENV_FILE}" | tail -n 1 || true)"
  if [[ -z "${line}" ]]; then
    printf '%s' "${default_val}"
    return 0
  fi
  printf '%s' "${line#*=}"
}

die() {
  printf '[docker-ctl][ERROR] %s\n' "$*" >&2
  exit 1
}

info() {
  printf '[docker-ctl] %s\n' "$*"
}

check_env() {
  if [[ ! -f "${ENV_FILE}" ]]; then
    die "未找到配置文件 ${ENV_FILE}，请先复制 .env.example 为 .env 并填写必要参数"
  fi
}

APP_SERVICES=(core-api edge-router worker analytics-worker gateway)
TEMP_PGPASS=""

cleanup_temp_pgpass() {
  if [[ -n "${TEMP_PGPASS:-}" && -f "${TEMP_PGPASS}" ]]; then
    rm -f "${TEMP_PGPASS}" 2>/dev/null || true
  fi
  TEMP_PGPASS=""
  unset PGPASSFILE PGPASSWORD 2>/dev/null || true
}
trap cleanup_temp_pgpass EXIT

urldecode_safe() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//+/ }"
  s="${s//%/\\x}"
  printf '%b' "$s"
}

escape_pgpass() {
  local v="${1:-}"
  v="${v//\\/\\\\}"
  v="${v//:/\\:}"
  printf '%s' "$v"
}

json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

parse_pg_dsn_parts() {
  local raw_dsn="${1:-}"
  PARSED_PG_HOST=""
  PARSED_PG_PORT=""
  PARSED_PG_USER=""
  PARSED_PG_PASS=""
  PARSED_PG_DB=""
  PARSED_PG_SSL=""
  [[ -z "$raw_dsn" ]] && return 1

  local pg_host="" pg_port="5432" pg_user="" pg_pass="" pg_db="" pg_ssl=""
  if [[ "$raw_dsn" =~ ^postgres(ql)?:// ]]; then
    local rest="${raw_dsn#*://}" query=""
    if [[ "$rest" == *\?* ]]; then query="${rest#*\?}"; rest="${rest%%\?*}"; fi
    local authority="$rest"
    if [[ "$rest" == */* ]]; then
      authority="${rest%%/*}"
      pg_db="$(urldecode_safe "${rest#*/}")"
    else
      return 1
    fi
    local hostport="$authority"
    if [[ "$authority" == *@* ]]; then
      local userinfo="${authority%@*}"
      hostport="${authority##*@}"
      if [[ "$userinfo" == *:* ]]; then
        pg_user="$(urldecode_safe "${userinfo%%:*}")"
        pg_pass="$(urldecode_safe "${userinfo#*:}")"
      else
        pg_user="$(urldecode_safe "$userinfo")"
      fi
    fi
    if [[ "$hostport" == \[*\]* ]]; then
      local bracket_host="${hostport#\[}"
      pg_host="${bracket_host%%\]*}"
      local after_bracket="${bracket_host#*\]}"
      if [[ "$after_bracket" == :* ]]; then
        pg_port="${after_bracket#:}"
      fi
    elif [[ "$hostport" == *:* ]]; then
      pg_host="${hostport%%:*}"
      pg_port="${hostport##*:}"
    else
      pg_host="$hostport"
    fi
    if [[ -n "$query" ]]; then
      local old_ifs="$IFS"; IFS='&'
      for pair in $query; do
        [[ "$pair" == sslmode=* ]] && pg_ssl="${pair#sslmode=}"
      done
      IFS="$old_ifs"
    fi
  else
    # key=value 解析器：支持单/双引号包裹值（含空格与转义引号）
    local s="$raw_dsn" len="${#raw_dsn}" i=0 ch k v quote
    while (( i < len )); do
      while (( i < len )); do
        ch="${s:i:1}"
        [[ "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' ]] || break
        i=$((i + 1))
      done
      (( i >= len )) && break
      k=""
      while (( i < len )); do
        ch="${s:i:1}"
        [[ "$ch" == "=" || "$ch" == " " || "$ch" == $'\t' ]] && break
        k+="$ch"
        i=$((i + 1))
      done
      if (( i >= len )) || [[ "${s:i:1}" != "=" ]]; then
        return 1
      fi
      i=$((i + 1))
      v=""
      if (( i < len )) && [[ "${s:i:1}" == "'" || "${s:i:1}" == '"' ]]; then
        quote="${s:i:1}"
        i=$((i + 1))
        while (( i < len )); do
          ch="${s:i:1}"
          if [[ "$ch" == "\\" ]] && (( i + 1 < len )); then
            v+="${s:i+1:1}"
            i=$((i + 2))
            continue
          fi
          if [[ "$ch" == "$quote" ]]; then
            i=$((i + 1))
            break
          fi
          v+="$ch"
          i=$((i + 1))
        done
      else
        while (( i < len )); do
          ch="${s:i:1}"
          [[ "$ch" == " " || "$ch" == $'\t' || "$ch" == $'\r' || "$ch" == $'\n' ]] && break
          v+="$ch"
          i=$((i + 1))
        done
      fi
      case "${k,,}" in
        host) pg_host="$v" ;;
        port) pg_port="$v" ;;
        user) pg_user="$v" ;;
        password) pg_pass="$v" ;;
        dbname|database) pg_db="$v" ;;
        sslmode) pg_ssl="$v" ;;
      esac
    done
  fi

  pg_port="${pg_port:-5432}"
  pg_host="${pg_host,,}"
  [[ -n "$pg_host" && -n "$pg_db" ]] || return 1
  [[ "$pg_port" =~ ^[0-9]+$ ]] || return 1

  PARSED_PG_HOST="$pg_host"
  PARSED_PG_PORT="$pg_port"
  PARSED_PG_USER="$pg_user"
  PARSED_PG_PASS="$pg_pass"
  PARSED_PG_DB="$pg_db"
  PARSED_PG_SSL="$pg_ssl"
  return 0
}

setup_pg_env_from_dsn() {
  local raw_dsn="${1:-}"
  parse_pg_dsn_parts "$raw_dsn" || return 1
  local pg_host="$PARSED_PG_HOST"
  local pg_port="$PARSED_PG_PORT"
  local pg_user="${PARSED_PG_USER:-postgres}"
  local pg_pass="$PARSED_PG_PASS"
  local pg_db="$PARSED_PG_DB"
  local pg_ssl="$PARSED_PG_SSL"
  cleanup_temp_pgpass
  TEMP_PGPASS="$(mktemp -t lk-docker-pgpass-XXXXXX)"
  chmod 0600 "${TEMP_PGPASS}"
  printf '%s:%s:%s:%s:%s\n' \
    "$(escape_pgpass "$pg_host")" \
    "$(escape_pgpass "$pg_port")" \
    "$(escape_pgpass "$pg_db")" \
    "$(escape_pgpass "$pg_user")" \
    "$(escape_pgpass "$pg_pass")" > "${TEMP_PGPASS}"
  export PGHOST="$pg_host" PGPORT="$pg_port" PGUSER="$pg_user" PGDATABASE="$pg_db" PGPASSFILE="$TEMP_PGPASS"
  [[ -n "$pg_ssl" ]] && export PGSSLMODE="$pg_ssl"
  unset PGPASSWORD
  return 0
}

resolve_effective_db_target() {
  DB_TARGET_MODE=""
  DB_TARGET_HOST=""
  DB_TARGET_PORT=""
  DB_TARGET_DB=""
  DB_TARGET_USER=""
  DB_TARGET_DSN=""

  local app_dsn mig_dsn configured_db
  app_dsn="$(read_env_val POSTGRES_DSN)"
  mig_dsn="$(read_env_val POSTGRES_MIGRATE_DSN)"
  configured_db="$(read_env_val POSTGRES_DB linketic_prod)"

  if [[ -z "${app_dsn}" && -z "${mig_dsn}" ]]; then
    die "${ENV_FILE} 未配置 POSTGRES_DSN 或 POSTGRES_MIGRATE_DSN，无法确定目标数据库"
  fi

  local h1="" p1="" d1="" u1=""
  local h2="" p2="" d2="" u2=""
  if [[ -n "${app_dsn}" ]]; then
    if ! parse_pg_dsn_parts "${app_dsn}"; then
      die "无法解析 ${ENV_FILE} 中的 POSTGRES_DSN（已脱敏，未回显连接串）"
    fi
    h1="$PARSED_PG_HOST"; p1="$PARSED_PG_PORT"; d1="$PARSED_PG_DB"; u1="$PARSED_PG_USER"
  fi
  if [[ -n "${mig_dsn}" ]]; then
    if ! parse_pg_dsn_parts "${mig_dsn}"; then
      die "无法解析 ${ENV_FILE} 中的 POSTGRES_MIGRATE_DSN（已脱敏，未回显连接串）"
    fi
    h2="$PARSED_PG_HOST"; p2="$PARSED_PG_PORT"; d2="$PARSED_PG_DB"; u2="$PARSED_PG_USER"
  fi

  if [[ -n "${app_dsn}" && -n "${mig_dsn}" ]]; then
    if [[ "${h1}" != "${h2}" || "${p1}" != "${p2}" || "${d1}" != "${d2}" ]]; then
      die "POSTGRES_DSN 与 POSTGRES_MIGRATE_DSN 目标不一致（脱敏摘要：POSTGRES_DSN=${h1}:${p1}/${d1}，POSTGRES_MIGRATE_DSN=${h2}:${p2}/${d2}），请核对后重试"
    fi
  fi

  if [[ -n "${mig_dsn}" ]]; then
    DB_TARGET_DSN="${mig_dsn}"
    DB_TARGET_HOST="${h2}"; DB_TARGET_PORT="${p2}"; DB_TARGET_DB="${d2}"; DB_TARGET_USER="${u2}"
  else
    DB_TARGET_DSN="${app_dsn}"
    DB_TARGET_HOST="${h1}"; DB_TARGET_PORT="${p1}"; DB_TARGET_DB="${d1}"; DB_TARGET_USER="${u1}"
  fi
  [[ -n "${DB_TARGET_USER}" ]] || DB_TARGET_USER="$(read_env_val POSTGRES_USER linketic)"

  local builtin_running=0
  if has_builtin_postgres_running; then
    builtin_running=1
  fi

  local is_builtin_host=0
  if [[ "${DB_TARGET_HOST}" == "postgres" || "${DB_TARGET_HOST}" == "db" ]]; then
    is_builtin_host=1
  fi

  if (( is_builtin_host == 1 )) && [[ "${DB_TARGET_PORT}" == "5432" ]]; then
    if [[ "${DB_TARGET_DB}" != "${configured_db}" ]]; then
      die "生效 DSN 指向内置主机 ${DB_TARGET_HOST}:5432，但库名（${DB_TARGET_DB}）与 POSTGRES_DB（${configured_db}）不一致，已拒绝继续以免误操作"
    fi
    if (( builtin_running == 0 )); then
      die "生效 DSN 指向内置主机 ${DB_TARGET_HOST}:5432/${DB_TARGET_DB}，但内置 postgres 容器未运行，已拒绝盲猜备份/恢复目标"
    fi
    DB_TARGET_MODE="builtin"
  else
    DB_TARGET_MODE="external"
    local old_builtin_running=0
    if (( builtin_running == 1 )); then
      old_builtin_running=1
    elif dc ps --status running --services 2>/dev/null | grep -qx 'postgres'; then
      old_builtin_running=1
    fi
    if (( old_builtin_running == 1 )); then
      printf '[docker-ctl][WARN] 检测到生效连接指向外接数据库（%s:%s/%s），但旧内置 postgres 容器仍在运行；本次操作将严格面向外接库执行，不会误操作内置库。\n' \
        "${DB_TARGET_HOST}" "${DB_TARGET_PORT}" "${DB_TARGET_DB}" >&2
    fi
  fi
  return 0
}

extract_host() {
  local raw="${1:-}"
  raw="${raw#http://}"
  raw="${raw#https://}"
  raw="${raw%%/*}"
  raw="${raw%%\?*}"
  raw="${raw%%#*}"
  raw="${raw%%:*}"
  printf '%s' "${raw}"
}

extract_expected_version() {
  local img="${1:-}"
  if [[ -n "${EXPECTED_VERSION:-}" ]]; then
    printf '%s' "${EXPECTED_VERSION}"
    return 0
  fi
  # 移除 @digest（如有），提取最后一个 ':' 后的标签
  local no_digest="${img%%@*}"
  local tag=""
  if [[ "${no_digest}" == *:* ]]; then
    local after_colon="${no_digest##*:}"
    # 排除端口情况（如 localhost:5000/repo 没有标签）
    if [[ "${after_colon}" != */* ]]; then
      tag="${after_colon}"
    fi
  fi
  tag="${tag#v}"
  if [[ "${tag}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
    printf '%s' "${tag}"
    return 0
  fi
  printf ''
}

update_env_image() {
  local new_image="$1"
  if grep -qE '^LINKETIC_IMAGE=' "${ENV_FILE}"; then
    sed -i -E "s|^LINKETIC_IMAGE=.*|LINKETIC_IMAGE=${new_image}|" "${ENV_FILE}"
  else
    printf '\nLINKETIC_IMAGE=%s\n' "${new_image}" >> "${ENV_FILE}"
  fi
}

has_builtin_postgres_running() {
  local profiles
  profiles="$(read_env_val COMPOSE_PROFILES)"
  if [[ -n "${profiles}" && "${profiles}" != *"builtin-postgres"* ]]; then
    return 1
  fi
  if dc ps --status running --services 2>/dev/null | grep -qx 'postgres'; then
    return 0
  fi
  return 1
}

verify_archive_file() {
  local file="$1"
  [[ -f "${file}" && -s "${file}" && -r "${file}" ]] || die "备份文件不存在、为空或不可读：${file}"
  if has_builtin_postgres_running; then
    dc exec -T postgres pg_restore --list < "${file}" >/dev/null
    return 0
  fi
  if command -v pg_restore >/dev/null 2>&1; then
    pg_restore --list "${file}" >/dev/null
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    docker run --rm -i postgres:16-alpine pg_restore --list < "${file}" >/dev/null
    return 0
  fi
  die "缺少可用的 pg_restore 或 Docker 工具，无法校验备份归档完整性：${file}"
}

wait_init_ok() {
  local timeout_sec="${DOCKER_INIT_TIMEOUT_SEC:-180}"
  if ! [[ "${timeout_sec}" =~ ^[0-9]+$ ]] || [[ "${timeout_sec}" -le 0 ]]; then
    timeout_sec=180
  fi

  local err_file wait_pid=""
  err_file="$(mktemp -t lk-wait-init-XXXXXX)"
  dc wait init >/dev/null 2>"${err_file}" &
  wait_pid=$!

  local deadline=$((SECONDS + timeout_sec))
  local timed_out=0
  local wait_rc=0
  while kill -0 "${wait_pid}" 2>/dev/null; do
    if (( SECONDS >= deadline )); then
      timed_out=1
      kill "${wait_pid}" 2>/dev/null || true
      if command -v pkill >/dev/null 2>&1; then
        pkill -P "${wait_pid}" 2>/dev/null || true
      fi
      sleep 0.2
      kill -9 "${wait_pid}" 2>/dev/null || true
      if command -v pkill >/dev/null 2>&1; then
        pkill -9 -P "${wait_pid}" 2>/dev/null || true
      fi
      wait "${wait_pid}" 2>/dev/null || true
      break
    fi
    sleep 0.2
  done

  if (( timed_out == 1 )); then
    rm -f "${err_file}"
    die "阶段 wait_init_ok 超时（${timeout_sec}s），已终止等待进程；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi

  if wait "${wait_pid}"; then
    wait_rc=0
  else
    wait_rc=$?
  fi
  local wait_err=""
  if [[ -f "${err_file}" ]]; then
    wait_err="$(head -c 512 "${err_file}" | tr '\n' ' ' | sed -E 's|(postgres(ql)?://[^:]+:)[^@]+(@)|\1***REDACTED***\3|g')"
    rm -f "${err_file}"
  fi
  if (( wait_rc != 0 )); then
    die "阶段 wait_init_ok 执行 wait 命令失败（exit=${wait_rc}${wait_err:+，原因=${wait_err}}）；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi

  local cid exit_code status
  cid="$(dc ps -a -q init | head -n1 || true)"
  if [[ -z "${cid}" ]]; then
    die "阶段 wait_init_ok 未找到 init 容器，无法确认数据库初始化与静态站渲染是否成功；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi
  status="$(docker inspect --format '{{.State.Status}}|{{.State.ExitCode}}' "${cid}" 2>/dev/null || true)"
  exit_code="${status##*|}"
  if [[ "${status%%|*}" != "exited" || "${exit_code}" != "0" ]]; then
    die "阶段 wait_init_ok 检测到 init 容器未成功退出（状态=${status:-unknown}，超时限制=${timeout_sec}s）；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi
  info "init 容器已完成（ExitCode=0）"
}

parse_published_port() {
  local raw="${1:-}"
  raw="$(printf '%s\n' "${raw}" | head -n1 | tr -d '[:space:]')"
  [[ -n "${raw}" ]] || return 1
  local p="${raw##*:}"
  if [[ "${p}" =~ ^[0-9]+$ ]]; then
    printf '%s' "${p}"
    return 0
  fi
  return 1
}

wait_stack_ready() {
  local expected_ver="${1:-}"
  local timeout_sec="${DOCKER_HEALTH_TIMEOUT_SEC:-120}"
  if ! [[ "${timeout_sec}" =~ ^[0-9]+$ ]] || [[ "${timeout_sec}" -le 0 ]]; then
    timeout_sec=120
  fi
  local app_host
  app_host="$(extract_host "$(read_env_val APP_ORIGIN)")"
  local escaped_ver=""
  if [[ -n "${expected_ver}" ]]; then
    escaped_ver="$(printf '%s' "${expected_ver}" | sed 's/[.[*^$+?()|{}]/\\&/g')"
  fi

  local raw_8443 raw_8080 pub_8443="" pub_8080=""
  raw_8443="$(dc port gateway 8443 2>/dev/null || true)"
  raw_8080="$(dc port gateway 8080 2>/dev/null || true)"
  pub_8443="$(parse_published_port "${raw_8443}" || true)"
  pub_8080="$(parse_published_port "${raw_8080}" || true)"

  local tls_mode=0
  if [[ "${USE_GATEWAY}" == "1" ]]; then
    tls_mode=1
  elif [[ -n "${pub_8443}" && "${pub_8080}" != "18088" ]]; then
    tls_mode=1
  fi

  local probe_mode="proxy"
  local https_port="" connect_ip="" pub_port=""
  if (( tls_mode == 1 )); then
    probe_mode="tls"
    https_port="${pub_8443:-}"
    if [[ -z "${https_port}" ]]; then
      https_port="${GATEWAY_HTTPS_PORT:-$(read_env_val GATEWAY_HTTPS_PORT 443)}"
    fi
    connect_ip="${GATEWAY_PROBE_CONNECT_IP:-$(read_env_val GATEWAY_PROBE_CONNECT_IP 127.0.0.1)}"
  else
    pub_port="${pub_8080:-}"
    if [[ -z "${pub_port}" ]]; then
      pub_port="${GATEWAY_HTTP_PORT:-$(read_env_val GATEWAY_HTTP_PORT 18088)}"
    fi
  fi

  info "等待全部应用容器健康、网关就绪与目标版本校验（模式=${probe_mode}，预期版本=${expected_ver:-不校验}，最长 ${timeout_sec}s）..."
  local deadline=$((SECONDS + timeout_sec))
  local last_reason="等待容器启动"
  while (( SECONDS < deadline )); do
    local all_ok=1
    local svc cid st health
    for svc in "${APP_SERVICES[@]}"; do
      cid="$(dc ps -a -q "${svc}" 2>/dev/null | head -n1 || true)"
      if [[ -z "${cid}" ]]; then
        last_reason="缺少容器 ${svc}"
        all_ok=0; break
      fi
      local insp
      insp="$(docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${cid}" 2>/dev/null || echo 'unknown|none')"
      st="${insp%%|*}"
      health="${insp##*|}"
      if [[ "${st}" == "exited" || "${st}" == "dead" ]]; then
        last_reason="容器 ${svc} 已退出（status=${st}）"
        printf '[docker-ctl][ERROR] %s\n' "${last_reason}" >&2
        return 1
      fi
      if [[ "${st}" != "running" ]]; then
        last_reason="容器 ${svc} 状态=${st}"
        all_ok=0; break
      fi
      if [[ "${health}" != "healthy" && "${health}" != "none" ]]; then
        last_reason="容器 ${svc} 健康检查=${health}"
        all_ok=0; break
      fi
    done

    if (( all_ok == 1 )); then
      if ! command -v curl >/dev/null 2>&1; then
        last_reason="缺少 curl 工具，无法执行网关就绪探针"
        all_ok=0
      elif [[ -z "${app_host}" ]]; then
        last_reason="缺少 APP_ORIGIN 主机名，无法执行网关与版本探针"
        all_ok=0
      fi
    fi

    if (( all_ok == 1 )); then
      local gw_resp="" gw_rc=0 gw_code="" gw_body=""
      if (( tls_mode == 1 )); then
        gw_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          --resolve "${app_host}:${https_port}:${connect_ip}" \
          "https://${app_host}:${https_port}/_gw/healthz" 2>/dev/null)" || gw_rc=$?
      else
        gw_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          "http://127.0.0.1:${pub_port}/_gw/healthz" 2>/dev/null)" || gw_rc=$?
      fi

      if (( gw_rc != 0 )); then
        if (( tls_mode == 1 )); then
          last_reason="TLS 网关探针失败（https://${app_host}:${https_port}/_gw/healthz via ${connect_ip}，curl_rc=${gw_rc}）"
        else
          last_reason="网关探针失败（http://127.0.0.1:${pub_port}/_gw/healthz，curl_rc=${gw_rc}）"
        fi
        all_ok=0
      elif [[ "${gw_resp}" != *$'\n'* ]]; then
        last_reason="网关探针响应格式异常"
        all_ok=0
      else
        gw_code="${gw_resp##*$'\n'}"
        gw_body="${gw_resp%$'\n'*}"
        if [[ "${gw_code}" != "200" ]]; then
          last_reason="网关 /_gw/healthz 返回非 200（HTTP ${gw_code}）"
          all_ok=0
        elif [[ "${gw_body}" != "ok" ]]; then
          last_reason="网关 /_gw/healthz 响应正文非精确 ok"
          all_ok=0
        fi
      fi
    fi

    if (( all_ok == 1 )); then
      local meta_resp="" meta_rc=0 meta_code="" meta_body=""
      if (( tls_mode == 1 )); then
        meta_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          --resolve "${app_host}:${https_port}:${connect_ip}" \
          "https://${app_host}:${https_port}/api/v1/meta" 2>/dev/null)" || meta_rc=$?
      else
        meta_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          -H "Host: ${app_host}" \
          "http://127.0.0.1:${pub_port}/api/v1/meta" 2>/dev/null)" || meta_rc=$?
      fi

      if (( meta_rc != 0 )); then
        last_reason="经网关读取 /api/v1/meta 失败（curl_rc=${meta_rc}）"
        all_ok=0
      elif [[ "${meta_resp}" != *$'\n'* ]]; then
        last_reason="经网关读取 /api/v1/meta 响应格式异常"
        all_ok=0
      else
        meta_code="${meta_resp##*$'\n'}"
        meta_body="${meta_resp%$'\n'*}"
        if [[ "${meta_code}" != "200" ]]; then
          last_reason="经网关读取 /api/v1/meta 返回非 200（HTTP ${meta_code}）"
          all_ok=0
        elif [[ -z "${meta_body}" ]]; then
          last_reason="经网关读取 /api/v1/meta 返回空正文"
          all_ok=0
        elif [[ -n "${expected_ver}" ]]; then
          if ! printf '%s' "${meta_body}" | grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"${escaped_ver}\""; then
            local actual_ver
            actual_ver="$(printf '%s' "${meta_body}" | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n1 | cut -d'"' -f4 || echo 'unknown')"
            last_reason="/api/v1/meta 返回版本不匹配（actual=${actual_ver}, expected=${expected_ver}）"
            all_ok=0
          fi
        fi
      fi
    fi

    if (( all_ok == 1 )); then
      info "全部服务健康、网关就绪且版本核验通过（mode=${probe_mode}，version=${expected_ver:-ok}）"
      return 0
    fi
    sleep 2
  done

  printf '[docker-ctl][ERROR] 等待服务就绪超时（%ss，mode=%s）：%s\n' "${timeout_sec}" "${probe_mode}" "${last_reason}" >&2
  return 1
}

cmd_help() {
  cat <<'EOF'
Linketic Docker 运维工具 (docker-ctl.sh)

用法：./docker-ctl.sh <命令> [参数]

常用命令：
  check                 检查 Docker、Compose 版本、.env 防坑项与编排语法（静默不回显密钥）
  init-env [选项]       一键生成 0600 .env（自动填域名、7 组强随机密钥并同步全部连接串）
                        选项：--domain <主域名>  --region <global|cn>  --force
  gen-secrets           输出随机密钥片段（需人工写入 .env）
  up                    启动全部服务（先执行幂等 init，再拉起应用与网关）
  stop                  停止服务（保留全部数据卷）
  restart [服务名]      重启全部或指定服务
  status                查看服务运行状态与健康检查
  logs [服务名]         查看最近 100 行日志（自动脱敏常见 DSN/密码片段）
  version               查看当前运行镜像的版本信息
  admin-init            交互式创建首位超级管理员账户（无默认密码，二次拒绝）
  admin-recover         受审计恢复超级管理员访问
  apply-domain          重新渲染三端静态站点并重建全部消费域名的业务服务（不重置数据）
  backup [输出目录]     备份 PostgreSQL（自动识别内置/外接库，校验非空与 SHA-256）
  verify-backup <文件>  校验 pg_dump 备份归档完整性
  restore <文件>        从备份归档恢复到当前库（需二次确认，严禁误覆盖生产）
  upgrade <新镜像标签> [--external-backup <已核验备份文件>]
                        先备份（或核验外部备份），再切换镜像、等待 init 与健康/版本校验
  rollback <旧镜像标签> 回切至指定历史镜像标签并强制等待健康与目标版本校验（不删卷）
  release-gate          执行发布门禁校验（区分工程可安装/测试服可用/生产开放）

环境变量：
  ENV_FILE=/path/to/.env        指定配置文件（默认同目录 .env）
  COMPOSE_FILE=/path/to/yml     指定编排文件（默认同目录 docker-compose.yml）
  USE_GATEWAY=1                 叠加 docker-compose.gateway.yml（自带 Caddy 80/443 HTTPS）
  BACKUP_DIR=/path/to/backups   指定备份目录（默认 ./backups）
  DOCKER_HEALTH_TIMEOUT_SEC=120 升级/回滚健康与版本校验超时时间（秒）
  DOCKER_BACKUP_NETWORK=host    外接库使用临时容器执行 pg_dump 时的 Docker 网络
EOF
}

cmd_init_env() {
  local domain=""
  local region="global"
  local force=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain) domain="${2:-}"; shift 2 ;;
      --region) region="${2:-}"; shift 2 ;;
      --force) force=1; shift ;;
      *) die "未知参数：$1（用法：./docker-ctl.sh init-env --domain example.com [--region global|cn] [--force]）" ;;
    esac
  done
  local tmpl="${SCRIPT_DIR}/.env.example"
  [[ -f "${tmpl}" ]] || die "未找到模板文件 ${tmpl}"
  if [[ -f "${ENV_FILE}" && "${force}" != "1" ]]; then
    die "已存在 ${ENV_FILE}！为防止覆盖历史密钥导致旧数据无法解密，默认拒绝覆盖；确认全新初始化请加 --force"
  fi
  if [[ -z "${domain}" ]]; then
    if [[ -t 0 ]]; then
      read -r -p "请输入你的主域名（例如 example.com，不要带 https:// 或 www.）: " domain
    else
      die "非交互环境请通过 --domain <主域名> 指定域名"
    fi
  fi
  domain="${domain#https://}"
  domain="${domain#http://}"
  domain="${domain%%/*}"
  domain="${domain#www.}"
  domain="$(printf '%s' "${domain}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  [[ -n "${domain}" && "${domain}" == *.* ]] || die "域名格式无效：${domain}（示例：example.com）"
  [[ "${region}" == "global" || "${region}" == "cn" ]] || die "不支持的 --region=${region}（仅允许 global 或 cn）"
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl，请先安装 openssl"

  local ss fek adk pg_pw rd_pw ch_pw mn_pw
  ss="$(openssl rand -hex 32)"
  fek="$(openssl rand -hex 32)"
  adk="$(openssl rand -hex 32)"
  pg_pw="$(openssl rand -hex 24)"
  rd_pw="$(openssl rand -hex 24)"
  ch_pw="$(openssl rand -hex 24)"
  mn_pw="$(openssl rand -hex 24)"

  local pg_user ch_user pg_db ch_db mn_user
  pg_user="$(grep -E '^POSTGRES_USER=' "${tmpl}" | tail -n 1 | cut -d= -f2- || echo linketic)"
  pg_db="$(grep -E '^POSTGRES_DB=' "${tmpl}" | tail -n 1 | cut -d= -f2- || echo linketic_prod)"
  ch_user="$(grep -E '^CLICKHOUSE_USER=' "${tmpl}" | tail -n 1 | cut -d= -f2- || echo linketic)"
  ch_db="$(grep -E '^CLICKHOUSE_DB=' "${tmpl}" | tail -n 1 | cut -d= -f2- || echo linketic_analytics)"
  mn_user="$(grep -E '^MINIO_ROOT_USER=' "${tmpl}" | tail -n 1 | cut -d= -f2- || echo linketic_s3_admin)"

  tr -d '\r' < "${tmpl}" > "${ENV_FILE}.tmp"
  sed -i \
    -e "s|^REGION=.*|REGION=${region}|" \
    -e "s|^WEB_ORIGIN=.*|WEB_ORIGIN=https://www.${domain}|" \
    -e "s|^APP_ORIGIN=.*|APP_ORIGIN=https://app.${domain}|" \
    -e "s|^STAFF_ORIGIN=.*|STAFF_ORIGIN=https://admin.${domain}|" \
    -e "s|^SHORT_HOST=.*|SHORT_HOST=s.${domain}|" \
    -e "s|^FILE_HOST=.*|FILE_HOST=f.${domain}|" \
    -e "s|^SAAS_TARGET=.*|SAAS_TARGET=s.${domain}|" \
    -e "s|^S3_PUBLIC_HOST=.*|S3_PUBLIC_HOST=s3.${domain}|" \
    -e "s|^S3_PUBLIC_ENDPOINT=.*|S3_PUBLIC_ENDPOINT=https://s3.${domain}|" \
    -e "s|^TRUSTED_PROXY_CIDRS=.*|TRUSTED_PROXY_CIDRS=127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16|" \
    -e "s|^CADDY_ASK_ALLOWED_CIDRS=.*|CADDY_ASK_ALLOWED_CIDRS=127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16|" \
    -e "s|^SESSION_SECRET=.*|SESSION_SECRET=${ss}|" \
    -e "s|^FIELD_ENCRYPTION_KEY=.*|FIELD_ENCRYPTION_KEY=${fek}|" \
    -e "s|^ANALYTICS_DAILY_KEY=.*|ANALYTICS_DAILY_KEY=${adk}|" \
    -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${pg_pw}|" \
    -e "s|^POSTGRES_DSN=.*|POSTGRES_DSN=postgres://${pg_user}:${pg_pw}@postgres:5432/${pg_db}?sslmode=disable|" \
    -e "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=${rd_pw}|" \
    -e "s|^REDIS_URL=.*|REDIS_URL=redis://:${rd_pw}@redis:6379/0|" \
    -e "s|^CLICKHOUSE_PASSWORD=.*|CLICKHOUSE_PASSWORD=${ch_pw}|" \
    -e "s|^CLICKHOUSE_DSN=.*|CLICKHOUSE_DSN=http://${ch_user}:${ch_pw}@clickhouse:8123/${ch_db}|" \
    -e "s|^MINIO_ROOT_PASSWORD=.*|MINIO_ROOT_PASSWORD=${mn_pw}|" \
    -e "s|^S3_ACCESS_KEY_ID=.*|S3_ACCESS_KEY_ID=${mn_user}|" \
    -e "s|^S3_SECRET_ACCESS_KEY=.*|S3_SECRET_ACCESS_KEY=${mn_pw}|" \
    "${ENV_FILE}.tmp"
  chmod 600 "${ENV_FILE}.tmp"
  mv "${ENV_FILE}.tmp" "${ENV_FILE}"
  info "已生成 ${ENV_FILE}（权限 0600，主域名=${domain}，区域=${region}，未回显任何密钥）"
  info "已自动填充 7 组强随机密钥/密码并同步 PostgreSQL/Redis/ClickHouse/MinIO 连接串"
  info "已配置对象存储公网直传端点：S3_PUBLIC_HOST=s3.${domain} / S3_PUBLIC_ENDPOINT=https://s3.${domain}（使用内置 MinIO 时请为 s3.${domain} 配置 DNS 与 HTTPS 反代）"
  info "第 7、8 节第三方配置（邮件/OAuth/风控/扫描/支付）可留空，启动后在运营后台按需填写"
  info "重要：请立即将 ${ENV_FILE} 离线安全备份（丢失 FIELD_ENCRYPTION_KEY 将无法解密历史密文）"
}

cmd_check() {
  command -v docker >/dev/null 2>&1 || die "未安装 Docker Engine"
  docker compose version >/dev/null 2>&1 || die "未安装 Docker Compose 插件"
  info "Docker: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '未知')"
  info "Compose: $(docker compose version --short 2>/dev/null || echo '未知')"
  check_env
  # 静默防坑校验（绝不回显任何敏感值）
  if LC_ALL=C grep -q $'\r' "${ENV_FILE}"; then
    die "${ENV_FILE} 含 Windows 换行符 (CRLF)，请执行 sed -i 's/\\r$//' ${ENV_FILE} 修复"
  fi
  for k in SESSION_SECRET FIELD_ENCRYPTION_KEY ANALYTICS_DAILY_KEY POSTGRES_PASSWORD MINIO_ROOT_PASSWORD; do
    if [[ -z "$(read_env_val "${k}")" ]]; then
      die "${ENV_FILE} 缺少必填项 ${k}（可执行 ./docker-ctl.sh init-env --domain 你的域名 一键生成）"
    fi
  done
  local pg_dsn ch_dsn rd_pw rd_url
  pg_dsn="$(read_env_val POSTGRES_DSN)"
  ch_dsn="$(read_env_val CLICKHOUSE_DSN)"
  rd_pw="$(read_env_val REDIS_PASSWORD)"
  rd_url="$(read_env_val REDIS_URL)"
  if [[ -z "${pg_dsn}" || "${pg_dsn}" == *"请替换"* ]]; then
    die "${ENV_FILE} 的 POSTGRES_DSN 未填写或仍含中文占位符「请替换」，请填入真实连接串（特殊字符需 URL 编码）"
  fi
  if [[ -n "${ch_dsn}" && "${ch_dsn}" == *"请替换"* ]]; then
    die "${ENV_FILE} 的 CLICKHOUSE_DSN 仍含中文占位符「请替换」，请替换为实际密码"
  fi
  if [[ -n "${rd_pw}" && "${rd_url}" != *"@"* ]]; then
    die "${ENV_FILE} 已设置 REDIS_PASSWORD，但 REDIS_URL 未携带密码认证！请改为 redis://:<密码>@redis:6379/0（否则 core-api/worker 会报 redis_connect_failed）"
  fi
  local app_origin s3_ep s3_ep_lower s3_pub_ep s3_pub_host
  app_origin="$(read_env_val APP_ORIGIN)"
  s3_ep="$(read_env_val S3_ENDPOINT)"
  s3_ep_lower="$(printf '%s' "${s3_ep}" | tr '[:upper:]' '[:lower:]')"
  s3_pub_ep="$(read_env_val S3_PUBLIC_ENDPOINT)"
  s3_pub_host="$(read_env_val S3_PUBLIC_HOST)"
  if [[ "${app_origin}" == https://* && "${s3_ep_lower}" == http://*minio* ]]; then
    if [[ -z "${s3_pub_ep}" ]]; then
      if [[ -n "${s3_pub_host}" ]]; then
        printf '[docker-ctl][WARN] 检测到 APP_ORIGIN 为 HTTPS 且使用内置 MinIO（%s），当前未显式设置 S3_PUBLIC_ENDPOINT（系统将按 S3_PUBLIC_HOST=%s 派生 https://%s）；建议在 %s 中显式补充 S3_PUBLIC_ENDPOINT=https://%s，并为 %s 配置 DNS 与 HTTPS 反向代理。\n' \
          "${s3_ep}" "${s3_pub_host}" "${s3_pub_host}" "${ENV_FILE}" "${s3_pub_host}" "${s3_pub_host}" >&2
      else
        printf '[docker-ctl][WARN] 检测到 APP_ORIGIN 为 HTTPS 且使用内置 MinIO（%s），但未配置 S3_PUBLIC_ENDPOINT（且 S3_PUBLIC_HOST 为空）！浏览器 HTTPS 页面直传内网 HTTP 地址将触发 Mixed Content 导致文件无法上传；请在 %s 补充 S3_PUBLIC_HOST=s3.<主域> 与 S3_PUBLIC_ENDPOINT=https://s3.<主域>，并在 DNS 与面板中为 s3.<主域> 配置 HTTPS 反代。\n' \
          "${s3_ep}" "${ENV_FILE}" >&2
      fi
    elif [[ "${s3_pub_ep}" != https://* ]]; then
      printf '[docker-ctl][WARN] 检测到 APP_ORIGIN 为 HTTPS，但 S3_PUBLIC_ENDPOINT=%s 不是 https:// 地址！浏览器直传文件将被拦截（Mixed Content），请改为 https://s3.<主域>。\n' \
        "${s3_pub_ep}" >&2
    fi
  fi
  # 静默校验，严禁将展开后含秘密的配置打印到终端或日志
  dc config -q
  info "编排文件与环境变量静默校验通过（未回显任何密钥）"
}

cmd_gen_secrets() {
  if ! command -v openssl >/dev/null 2>&1; then
    die "缺少 openssl，请先安装 openssl 后再生成随机密钥"
  fi
  cat <<EOF
# 请将下列随机值粘贴至 .env 对应行（切勿提交到版本库或公开分享）：
SESSION_SECRET=$(openssl rand -hex 32)
FIELD_ENCRYPTION_KEY=$(openssl rand -hex 32)
ANALYTICS_DAILY_KEY=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
CLICKHOUSE_PASSWORD=$(openssl rand -hex 24)
MINIO_ROOT_PASSWORD=$(openssl rand -hex 24)
EOF
}

cmd_up() {
  check_env
  dc config -q
  info "正在启动 Linketic 服务..."
  dc up -d --remove-orphans
  info "已触发启动；请运行 ./docker-ctl.sh status 查看健康状态"
}

cmd_stop() {
  check_env
  info "正在停止服务（保留全部数据卷）..."
  dc stop
}

cmd_restart() {
  check_env
  dc restart "$@"
}

cmd_status() {
  check_env
  dc ps -a
}

cmd_logs() {
  check_env
  # 对常见密码/DSN/Bearer 凭证与敏感键名进行基础脱敏
  dc logs --tail=100 "$@" 2>&1 | sed -E \
    -e 's|(postgres(ql)?://[^:]+:)[^@]+(@)|\1***REDACTED***\3|g' \
    -e 's|(redis://[^:]*:)[^@]+(@)|\1***REDACTED***\2|g' \
    -e 's|(http://[^:]+:)[^@]+(@)|\1***REDACTED***\2|g' \
    -e 's|(Bearer[[:space:]]+)[A-Za-z0-9._-]+|\1***REDACTED***|g' \
    -e 's|((POSTGRES_PASSWORD|REDIS_PASSWORD|CLICKHOUSE_PASSWORD|MINIO_ROOT_PASSWORD|SESSION_SECRET|FIELD_ENCRYPTION_KEY|ANALYTICS_DAILY_KEY|S3_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)[=:][[:space:]]*)[^[:space:]",}]+|\1***REDACTED***|g'
}

cmd_version() {
  check_env
  dc exec -T core-api /app/bin/linketic-cli version
}

cmd_admin_init() {
  check_env
  dc exec core-api /app/bin/linketic-cli admin init "$@"
}

cmd_admin_recover() {
  check_env
  dc exec core-api /app/bin/linketic-cli admin recover "$@"
}

cmd_apply_domain() {
  check_env
  dc config -q
  info "正在按最新 .env 域名重新渲染三端静态站点（init）并重建全部消费域名的业务服务（不重置密钥、账户或数据）..."
  dc up -d --force-recreate --no-deps init || die "启动 init 刷新静态站点失败"
  wait_init_ok
  dc up -d --force-recreate --no-deps core-api edge-router worker analytics-worker gateway || die "重建消费域名的业务服务失败"
  local cur_ver
  cur_ver="$(extract_expected_version "$(read_env_val LINKETIC_IMAGE)")"
  wait_stack_ready "${cur_ver}" || die "apply-domain 后服务未就绪，请立即运行 ./docker-ctl.sh status 与 logs 排查"
  info "三端静态站点与全部业务服务已按新域名重建并验证就绪"
}

extract_meta_json_field() {
  local file="$1" field="$2"
  [[ -f "${file}" ]] || return 1
  grep -oE "\"${field}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "${file}" | head -n1 | sed -E 's/^"[^"]+"[[:space:]]*:[[:space:]]*"([^"]*)"$/\1/'
}

cmd_backup() {
  check_env
  resolve_effective_db_target
  local out_dir="${1:-${BACKUP_DIR}}"
  mkdir -p "${out_dir}"
  chmod 700 "${out_dir}"
  local ts db_user db_name out_file meta_file backup_mode img app_ver
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
  db_name="${DB_TARGET_DB}"
  backup_mode="${DB_TARGET_MODE}"
  img="$(read_env_val LINKETIC_IMAGE)"
  app_ver="$(extract_expected_version "${img}")"
  out_file="${out_dir}/linketic-pg-${ts}.dump"
  meta_file="${out_dir}/linketic-pg-${ts}.meta.json"

  if [[ "${backup_mode}" == "builtin" ]]; then
    info "正在备份内置 PostgreSQL 数据库（${DB_TARGET_HOST}:${DB_TARGET_PORT}/${db_name}）到 ${out_file}..."
    if ! dc exec -T postgres pg_dump -U "${db_user}" -d "${db_name}" -Fc > "${out_file}"; then
      rm -f "${out_file}"
      die "内置 PostgreSQL 备份失败"
    fi
  else
    if ! setup_pg_env_from_dsn "${DB_TARGET_DSN}"; then
      die "无法从 ${ENV_FILE} 解析外接 PostgreSQL 连接信息（已脱敏；请检查 POSTGRES_DSN/POSTGRES_MIGRATE_DSN 或升级时显式传入 --external-backup <已核验备份路径>）"
    fi
    db_name="${PGDATABASE}"
    info "检测到外接 PostgreSQL（${PGHOST}:${PGPORT}/${db_name}），正在使用 0600 临时 PGPASSFILE 执行备份到 ${out_file}..."
    if command -v pg_dump >/dev/null 2>&1; then
      if ! pg_dump -w -Fc > "${out_file}"; then
        cleanup_temp_pgpass
        rm -f "${out_file}"
        die "使用宿主机 pg_dump 备份外接 PostgreSQL 失败（可排查网络/权限，或升级时传入已核验的 --external-backup <文件>）"
      fi
    elif command -v docker >/dev/null 2>&1; then
      local pgpass_mount="${TEMP_PGPASS}"
      if command -v cygpath >/dev/null 2>&1; then
        pgpass_mount="$(cygpath -m "${TEMP_PGPASS}")"
      fi
      if ! MSYS_NO_PATHCONV=1 docker run --rm --network "${DOCKER_BACKUP_NETWORK:-host}" \
        -v "${pgpass_mount}:/tmp/pgpass.ro:ro" \
        -e "PGHOST=${PGHOST}" -e "PGPORT=${PGPORT}" -e "PGUSER=${PGUSER}" -e "PGDATABASE=${PGDATABASE}" \
        -e "PGPASSFILE=/tmp/pgpass" ${PGSSLMODE:+-e "PGSSLMODE=${PGSSLMODE}"} \
        postgres:16-alpine sh -eu -c 'umask 077; cp /tmp/pgpass.ro /tmp/pgpass; chmod 0600 /tmp/pgpass; exec pg_dump -w -Fc' > "${out_file}"; then
        cleanup_temp_pgpass
        rm -f "${out_file}"
        die "使用临时 postgres:16-alpine 容器备份外接 PostgreSQL 失败（若需接入指定网络请设 DOCKER_BACKUP_NETWORK，或升级时传入 --external-backup <文件>）"
      fi
    else
      cleanup_temp_pgpass
      die "未找到宿主机 pg_dump 且无可用 docker，无法备份外接 PostgreSQL"
    fi
    cleanup_temp_pgpass
  fi

  if [[ ! -s "${out_file}" ]]; then
    rm -f "${out_file}"
    die "备份文件为空：${out_file}"
  fi
  chmod 600 "${out_file}"
  verify_archive_file "${out_file}"
  local sha
  sha="$(sha256sum "${out_file}" | awk '{print $1}')"
  printf '{"mode":"%s","source_host":"%s","source_port":"%s","database":"%s","app_version":"%s","image":"%s","created_at":"%s","sha256":"%s","file":"%s"}\n' \
    "$(json_escape "${backup_mode}")" \
    "$(json_escape "${DB_TARGET_HOST}")" \
    "$(json_escape "${DB_TARGET_PORT}")" \
    "$(json_escape "${db_name}")" \
    "$(json_escape "${app_ver}")" \
    "$(json_escape "${img}")" \
    "$(json_escape "${ts}")" \
    "$(json_escape "${sha}")" \
    "$(json_escape "$(basename "${out_file}")")" > "${meta_file}"
  chmod 600 "${meta_file}"
  info "备份并归档校验完成（mode=${backup_mode}，target=${DB_TARGET_HOST}:${DB_TARGET_PORT}/${db_name}）：${out_file}（SHA256: ${sha}）"
  info "提示：请同步将 .env（含 FIELD_ENCRYPTION_KEY）与对象存储数据异机安全备份！"
}

cmd_verify_backup() {
  local file="${1:-}"
  [[ -n "${file}" && -f "${file}" ]] || die "请指定有效的备份文件路径"
  check_env
  info "正在校验备份归档目录：${file}"
  verify_archive_file "${file}"
  local sha
  sha="$(sha256sum "${file}" | awk '{print $1}')"
  info "备份归档校验通过：${file}（SHA256: ${sha}）"
}

cmd_restore() {
  local file="${1:-}"
  [[ -n "${file}" && -f "${file}" ]] || die "请指定有效的备份文件路径"
  check_env
  resolve_effective_db_target

  if [[ "${DB_TARGET_MODE}" == "external" ]]; then
    cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝自动恢复外接数据库（external：${DB_TARGET_HOST}:${DB_TARGET_PORT}/${DB_TARGET_DB}）！
为防止误覆盖共享或生产外部库，请人工复核后按以下步骤执行：
  1. 先对目标库做独立快照备份
  2. 创建 0600 权限的临时 PGPASSFILE（请自行替换 <DB_USER> 与 <DB_PASSWORD>，严禁写入命令历史或日志）：
     umask 077 && cat > /tmp/lk-restore.pgpass <<'PASS'
     ${DB_TARGET_HOST}:${DB_TARGET_PORT}:${DB_TARGET_DB}:<DB_USER>:<DB_PASSWORD>
     PASS
     chmod 0600 /tmp/lk-restore.pgpass
  3. 先核对归档列表再执行恢复：
     pg_restore --list "${file}" >/dev/null
     PGPASSFILE=/tmp/lk-restore.pgpass pg_restore -h ${DB_TARGET_HOST} -p ${DB_TARGET_PORT} -U <DB_USER> -d ${DB_TARGET_DB} --clean --if-exists --no-owner --no-privileges "${file}"
  4. 恢复完成后立即删除临时密码文件：rm -f /tmp/lk-restore.pgpass
EOF
    exit 1
  fi

  local meta_file=""
  if [[ "${file}" == *.dump && -f "${file%.dump}.meta.json" ]]; then
    meta_file="${file%.dump}.meta.json"
  elif [[ -f "${file}.meta.json" ]]; then
    meta_file="${file}.meta.json"
  fi
  if [[ -n "${meta_file}" ]]; then
    local meta_mode meta_db
    meta_mode="$(extract_meta_json_field "${meta_file}" "mode" || true)"
    meta_db="$(extract_meta_json_field "${meta_file}" "database" || true)"
    if [[ -n "${meta_mode}" && "${meta_mode}" != "builtin" ]]; then
      die "拒绝恢复：备份元数据 ${meta_file} 的 mode=${meta_mode}，与当前目标模式 builtin 不一致"
    fi
    if [[ -n "${meta_db}" && "${meta_db}" != "${DB_TARGET_DB}" ]]; then
      die "拒绝恢复：备份元数据 ${meta_file} 的 database=${meta_db}，与当前目标库 ${DB_TARGET_DB} 不一致"
    fi
  fi

  local db_user db_name
  db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
  db_name="${DB_TARGET_DB}"
  if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
    die "恢复会覆盖目标库 ${db_name}！请先完成新库快照，并显式传入 CONFIRM_RESTORE=YES 执行。"
  fi
  info "正在从 ${file} 恢复数据库 ${db_name}..."
  dc exec -T postgres pg_restore -U "${db_user}" -d "${db_name}" --clean --if-exists --no-owner --no-privileges < "${file}"
  info "数据库恢复完成，建议执行 ./docker-ctl.sh restart 重启应用并核验健康检查"
}

cmd_upgrade() {
  local new_image="" external_backup=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --external-backup) external_backup="${2:-}"; shift 2 ;;
      --external-backup=*) external_backup="${1#*=}"; shift ;;
      -*) die "未知 upgrade 参数：$1（用法：./docker-ctl.sh upgrade <新镜像标签> [--external-backup <已核验备份文件>]）" ;;
      *)
        if [[ -z "${new_image}" ]]; then
          new_image="$1"; shift
        else
          die "多余的参数：$1"
        fi
        ;;
    esac
  done
  [[ -n "${new_image}" ]] || die "请指定新版本镜像（例如：linketic/linketic:1.2.1）"
  check_env
  local prev_image target_ver env_bak
  prev_image="$(read_env_val LINKETIC_IMAGE)"
  target_ver="$(extract_expected_version "${new_image}")"

  if [[ -n "${external_backup}" ]]; then
    info "核验外部数据库备份归档：${external_backup}..."
    verify_archive_file "${external_backup}"
    local ext_sha
    ext_sha="$(sha256sum "${external_backup}" | awk '{print $1}')"
    info "外部备份核验通过（非空、可读且归档有效，SHA256: ${ext_sha}）"
  else
    info "升级前先执行数据库备份（当前镜像：${prev_image} -> 目标镜像：${new_image}）..."
    cmd_backup
  fi

  env_bak="${ENV_FILE}.pre-upgrade.$$"
  cp -p "${ENV_FILE}" "${env_bak}"
  chmod 600 "${env_bak}"

  info "更新 .env 中的 LINKETIC_IMAGE=${new_image}（已保留可恢复配置副本：${env_bak}）"
  update_env_image "${new_image}"
  if ! dc config -q; then
    cp -p "${env_bak}" "${ENV_FILE}"
    rm -f "${env_bak}"
    die "新编排配置校验失败，已自动恢复原 .env"
  fi

  info "执行幂等初始化并平滑重建应用容器（保留所有数据卷）..."
  if ! dc up -d init; then
    printf '[docker-ctl][ERROR] 启动 init 失败；原配置已保留于 %s（原镜像：%s），请排查后执行回滚。\n' "${env_bak}" "${prev_image}" >&2
    exit 1
  fi
  if ! ( wait_init_ok ); then
    printf '[docker-ctl][ERROR] init 未成功退出；原配置已保留于 %s（原镜像：%s），请勿视为升级成功。\n' "${env_bak}" "${prev_image}" >&2
    exit 1
  fi
  if ! dc up -d --no-deps core-api edge-router worker analytics-worker gateway; then
    printf '[docker-ctl][ERROR] 启动业务容器失败；原配置已保留于 %s（原镜像：%s），可执行 ./docker-ctl.sh rollback %s\n' "${env_bak}" "${prev_image}" "${prev_image}" >&2
    exit 1
  fi
  if ! wait_stack_ready "${target_ver}"; then
    printf '[docker-ctl][ERROR] 升级后健康检查或目标版本校验未通过；原配置已保留于 %s（原镜像：%s），可执行 ./docker-ctl.sh rollback %s\n' "${env_bak}" "${prev_image}" "${prev_image}" >&2
    exit 1
  fi
  rm -f "${env_bak}"
  info "升级成功并已通过全部健康与版本校验！如需回退可执行：./docker-ctl.sh rollback ${prev_image}"
}

cmd_rollback() {
  local old_image="${1:-}"
  [[ -n "${old_image}" ]] || die "请指定要回滚的历史镜像标签（例如：linketic/linketic:1.1.9）"
  check_env
  local prev_image target_ver env_bak
  prev_image="$(read_env_val LINKETIC_IMAGE)"
  target_ver="$(extract_expected_version "${old_image}")"
  env_bak="${ENV_FILE}.pre-rollback.$$"
  cp -p "${ENV_FILE}" "${env_bak}"
  chmod 600 "${env_bak}"

  info "正在回滚至镜像：${old_image}（保留所有数据卷，不执行破坏性 DDL；已保存可恢复副本 ${env_bak}）..."
  update_env_image "${old_image}"
  if ! dc config -q; then
    cp -p "${env_bak}" "${ENV_FILE}"
    rm -f "${env_bak}"
    die "回滚编排配置校验失败，已自动恢复原 .env"
  fi
  if ! dc up -d --no-deps core-api edge-router worker analytics-worker gateway; then
    printf '[docker-ctl][ERROR] 回滚启动容器失败；原配置已保留于 %s（回滚前镜像：%s）\n' "${env_bak}" "${prev_image}" >&2
    exit 1
  fi
  if ! wait_stack_ready "${target_ver}"; then
    printf '[docker-ctl][ERROR] 回滚后健康检查或目标版本校验未通过；原配置已保留于 %s（回滚前镜像：%s）\n' "${env_bak}" "${prev_image}" >&2
    exit 1
  fi
  rm -f "${env_bak}"
  info "回滚成功并已通过全部健康与目标版本校验（${old_image}）"
}

cmd_release_gate() {
  check_env
  dc exec -T core-api /app/bin/linketic-cli release-gate "$@"
}

ACTION="${1:-help}"
if [[ $# -gt 0 ]]; then
  shift
fi

case "${ACTION}" in
  help|-h|--help) cmd_help ;;
  check) cmd_check ;;
  init-env) cmd_init_env "$@" ;;
  gen-secrets) cmd_gen_secrets ;;
  up) cmd_up ;;
  stop) cmd_stop ;;
  restart) cmd_restart "$@" ;;
  status) cmd_status ;;
  logs) cmd_logs "$@" ;;
  version) cmd_version ;;
  admin-init) cmd_admin_init "$@" ;;
  admin-recover) cmd_admin_recover "$@" ;;
  apply-domain) cmd_apply_domain ;;
  backup) cmd_backup "$@" ;;
  verify-backup) cmd_verify_backup "$@" ;;
  restore) cmd_restore "$@" ;;
  upgrade) cmd_upgrade "$@" ;;
  rollback) cmd_rollback "$@" ;;
  release-gate) cmd_release_gate "$@" ;;
  *) die "未知命令：${ACTION}（运行 ./docker-ctl.sh help 查看全部命令）" ;;
esac
