#!/usr/bin/env bash
set -euo pipefail

# Linketic Docker 日常运维脚本（无面板 Linux 路线推荐；宝塔与 1Panel 亦可复用备份/恢复/管理员初始化命令）
# 安全红线：
# - 绝不向日志或终端回显完整含密码 POSTGRES_DSN / 密钥
# - 绝不清卷（down -v）、绝不停止无关容器
# - 数据库操作统一使用 0600 临时 PGPASSFILE 并在 EXIT 时清理
# - 严禁对 HTTPS 探针使用 curl -k / --insecure

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
BACKUP_DIR="${BACKUP_DIR:-${SCRIPT_DIR}/backups}"
PG_TOOL_IMAGE="${PG_TOOL_IMAGE:-postgres:16-alpine}"

USE_GATEWAY_EXPLICIT=0
USE_GATEWAY_RAW=""
if [[ -n "${USE_GATEWAY+x}" && -n "${USE_GATEWAY}" ]]; then
  USE_GATEWAY_EXPLICIT=1
  USE_GATEWAY_RAW="${USE_GATEWAY}"
fi
USE_GATEWAY="${USE_GATEWAY:-0}"
EFFECTIVE_GATEWAY_MODE="internal"
GATEWAY_MODE_NEEDS_PERSIST=0
GATEWAY_MODE_IS_SWITCH=0
GATEWAY_MODE_LEGACY_ALIGN=0

read_env_val() {
  local key="$1"
  local default_val="${2:-}"
  if [[ ! -f "${ENV_FILE}" || ! -r "${ENV_FILE}" ]]; then
    printf '%s' "${default_val}"
    return 0
  fi
  local raw line k val first_ch found="" has_found=0
  local i len ch next_ch out quote closed prev_ws
  while IFS= read -r raw || [[ -n "${raw}" ]]; do
    line="${raw%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    if [[ "${line}" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "${line}" == *=* ]] || continue
    k="${line%%=*}"
    val="${line#*=}"
    k="${k%"${k##*[![:space:]]}"}"
    [[ "${k}" == "${key}" ]] || continue
    # 对齐 Docker Compose v5：剥离前导空白、单趟引号反转义并忽略引号后尾空白/注释、剥离无引号行内 # 注释
    val="${val#"${val%%[![:space:]]*}"}"
    if [[ -n "${val}" ]]; then
      first_ch="${val:0:1}"
      if [[ "${first_ch}" == "'" || "${first_ch}" == '"' ]]; then
        quote="${first_ch}"
        len="${#val}"
        i=1
        out=""
        closed=0
        while (( i < len )); do
          ch="${val:i:1}"
          if [[ "${quote}" == '"' && "${ch}" == "\\" ]] && (( i + 1 < len )); then
            next_ch="${val:i+1:1}"
            case "${next_ch}" in
              '"') out+='"' ;;
              '\') out+='\' ;;
              '$') out+='$' ;;
              '`') out+='`' ;;
              *) out+="\\${next_ch}" ;;
            esac
            i=$((i + 2))
            continue
          fi
          if [[ "${ch}" == "${quote}" ]]; then
            closed=1
            break
          fi
          out+="${ch}"
          i=$((i + 1))
        done
        if (( closed == 1 )); then
          val="${out}"
        fi
      else
        len="${#val}"
        out=""
        prev_ws=0
        for (( i = 0; i < len; i++ )); do
          ch="${val:i:1}"
          if [[ "${ch}" == "#" && ( "${i}" == "0" || "${prev_ws}" == "1" ) ]]; then
            break
          fi
          out+="${ch}"
          if [[ "${ch}" == " " || "${ch}" == $'\t' ]]; then
            prev_ws=1
          else
            prev_ws=0
          fi
        done
        val="${out%"${out##*[![:space:]]}"}"
      fi
    fi
    found="${val}"
    has_found=1
  done < "${ENV_FILE}"
  if (( has_found == 1 )); then
    printf '%s' "${found}"
  else
    printf '%s' "${default_val}"
  fi
}

warn_env_dollar_interpolation() {
  [[ -f "${ENV_FILE}" && -r "${ENV_FILE}" ]] || return 0
  local raw line k val first_ch i len ch next_ch inner has_unescaped prev_ws stripped_unq closed
  while IFS= read -r raw || [[ -n "${raw}" ]]; do
    line="${raw%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    if [[ "${line}" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "${line}" == *=* ]] || continue
    k="${line%%=*}"
    val="${line#*=}"
    k="${k%"${k##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    [[ -n "${val}" ]] || continue
    first_ch="${val:0:1}"
    has_unescaped=0
    if [[ "${first_ch}" == "'" ]]; then
      # 单引号在 Compose v5 中为纯字面量，不触发环境变量插值
      continue
    elif [[ "${first_ch}" == '"' ]]; then
      len="${#val}"
      i=1
      inner=""
      closed=0
      while (( i < len )); do
        ch="${val:i:1}"
        if [[ "${ch}" == "\\" ]] && (( i + 1 < len )); then
          next_ch="${val:i+1:1}"
          # 先保护 \\ 与 \$（及 $$），防止 a\\$b 误判为已转义
          if [[ "${next_ch}" == "\\" || "${next_ch}" == "$" ]]; then
            inner+="  "
            i=$((i + 2))
            continue
          fi
          inner+="${ch}${next_ch}"
          i=$((i + 2))
          continue
        fi
        if [[ "${ch}" == '"' ]]; then
          closed=1
          break
        fi
        inner+="${ch}"
        i=$((i + 1))
      done
      if (( closed == 1 )); then
        len="${#inner}"
        for (( i = 0; i < len; i++ )); do
          ch="${inner:i:1}"
          if [[ "${ch}" == "$" ]]; then
            if (( i + 1 < len )) && [[ "${inner:i+1:1}" == "$" ]]; then
              i=$((i + 1))
              continue
            fi
            has_unescaped=1
            break
          fi
        done
        if (( has_unescaped == 1 )); then
          warn "${ENV_FILE} 中配置项 ${k} 使用了双引号且包含未转义的 \$（含 \\\\\$ 场景）；Docker Compose v5 会对其做环境变量插值导致值被静默截断，建议改用单引号包裹或将 \$ 写成 \$\$（未回显配置值）"
        fi
      fi
    else
      # 无引号值：先剥离行内 # 注释，再单趟扫描（Compose v5 中无引号仅 $$ 为字面 $，\$ 与 \\$ 同样会被插值截断）
      len="${#val}"
      stripped_unq=""
      prev_ws=0
      for (( i = 0; i < len; i++ )); do
        ch="${val:i:1}"
        if [[ "${ch}" == "#" && ( "${i}" == "0" || "${prev_ws}" == "1" ) ]]; then
          break
        fi
        stripped_unq+="${ch}"
        if [[ "${ch}" == " " || "${ch}" == $'\t' ]]; then
          prev_ws=1
        else
          prev_ws=0
        fi
      done
      len="${#stripped_unq}"
      for (( i = 0; i < len; i++ )); do
        ch="${stripped_unq:i:1}"
        if [[ "${ch}" == "$" ]]; then
          if (( i + 1 < len )) && [[ "${stripped_unq:i+1:1}" == "$" ]]; then
            i=$((i + 1))
            continue
          fi
          has_unescaped=1
          break
        fi
      done
      if (( has_unescaped == 1 )); then
        warn "${ENV_FILE} 中配置项 ${k} 为无引号值且包含未转义的 \$（Compose v5 中无引号下 \\\$ 与 \\\\\$ 同样会触发插值截断），建议改用单引号包裹或将 \$ 写成 \$\$（未回显配置值）"
      fi
    fi
  done < "${ENV_FILE}"
}

rebuild_dc_args() {
  dc_args=(-f "${COMPOSE_FILE}")
  if [[ "${EFFECTIVE_GATEWAY_MODE}" == "tls" && -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
    dc_args+=(-f "${SCRIPT_DIR}/docker-compose.gateway.yml")
  fi
  if [[ -f "${ENV_FILE}" ]]; then
    dc_args+=(--env-file "${ENV_FILE}")
  fi
}

# 初始默认编排参数（命令行入口会在各受保护动作前调用 resolve_gateway_mode 精确裁决）
if [[ "${USE_GATEWAY_EXPLICIT}" == "1" ]]; then
  if [[ "${USE_GATEWAY_RAW}" == "1" && -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
    EFFECTIVE_GATEWAY_MODE="tls"
  else
    EFFECTIVE_GATEWAY_MODE="internal"
  fi
else
  _init_env_gw_mode="$(read_env_val GATEWAY_MODE internal | tr '[:upper:]' '[:lower:]')"
  if [[ "${_init_env_gw_mode}" == "tls" && -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
    EFFECTIVE_GATEWAY_MODE="tls"
    USE_GATEWAY="1"
  else
    EFFECTIVE_GATEWAY_MODE="internal"
    USE_GATEWAY="0"
  fi
  unset _init_env_gw_mode
fi
rebuild_dc_args

dc() {
  local _proj
  _proj="$(read_env_val COMPOSE_PROJECT_NAME)"
  _proj="${_proj#"${_proj%%[![:space:]]*}"}"
  _proj="${_proj%"${_proj##*[![:space:]]}"}"
  if [[ -n "${_proj}" ]]; then
    COMPOSE_PROJECT_NAME="${_proj}" ENV_FILE="${ENV_FILE}" docker compose "${dc_args[@]}" "$@"
  else
    ENV_FILE="${ENV_FILE}" docker compose "${dc_args[@]}" "$@"
  fi
}

die() {
  printf '[docker-ctl][ERROR] %s\n' "$*" >&2
  exit 1
}

info() {
  printf '[docker-ctl] %s\n' "$*"
}

warn() {
  printf '[docker-ctl][WARN] %s\n' "$*" >&2
}

check_env() {
  if [[ ! -f "${ENV_FILE}" ]]; then
    die "未找到配置文件 ${ENV_FILE}，请先复制 .env.example 为 .env 并填写必要参数"
  fi
}

APP_SERVICES=(core-api edge-router worker analytics-worker gateway)
TEMP_PGPASS=""
BACKUP_TMP_DUMP=""
BACKUP_TMP_META=""
PROBE_TMP_HDR=""
LAST_BACKUP_FILE=""
LOCAL_EXTRACT_TMP=""
MANAGED_BAK_TMP=""

cleanup_temp_pgpass() {
  if [[ -n "${TEMP_PGPASS:-}" && -f "${TEMP_PGPASS}" ]]; then
    rm -f "${TEMP_PGPASS}" 2>/dev/null || true
  fi
  TEMP_PGPASS=""
  unset PGPASSFILE PGPASSWORD 2>/dev/null || true
}

cleanup_backup_temps() {
  if [[ -n "${BACKUP_TMP_DUMP:-}" && -f "${BACKUP_TMP_DUMP}" ]]; then
    rm -f "${BACKUP_TMP_DUMP}" 2>/dev/null || true
  fi
  if [[ -n "${BACKUP_TMP_META:-}" && -f "${BACKUP_TMP_META}" ]]; then
    rm -f "${BACKUP_TMP_META}" 2>/dev/null || true
  fi
  BACKUP_TMP_DUMP=""
  BACKUP_TMP_META=""
}

cleanup_probe_temps() {
  if [[ -n "${PROBE_TMP_HDR:-}" && -f "${PROBE_TMP_HDR}" ]]; then
    rm -f "${PROBE_TMP_HDR}" 2>/dev/null || true
  fi
  PROBE_TMP_HDR=""
}

cleanup_local_upgrade_temps() {
  if [[ -n "${LOCAL_EXTRACT_TMP:-}" && -d "${LOCAL_EXTRACT_TMP}" ]]; then
    rm -rf "${LOCAL_EXTRACT_TMP}" 2>/dev/null || true
  fi
  if [[ -n "${MANAGED_BAK_TMP:-}" && -d "${MANAGED_BAK_TMP}" ]]; then
    rm -rf "${MANAGED_BAK_TMP}" 2>/dev/null || true
  fi
  LOCAL_EXTRACT_TMP=""
  MANAGED_BAK_TMP=""
}

cleanup_on_exit() {
  cleanup_temp_pgpass
  cleanup_backup_temps
  cleanup_probe_temps
  cleanup_local_upgrade_temps
}
trap cleanup_on_exit EXIT

urldecode_safe() {
  local s="${1:-}" out="" i=0 len ch hex decoded
  [[ -n "$s" ]] || return 0
  len="${#s}"
  while (( i < len )); do
    ch="${s:i:1}"
    if [[ "$ch" == "%" ]] && (( i + 2 < len )); then
      hex="${s:i+1:2}"
      if [[ "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
        printf -v decoded '\\x%s' "$hex"
        printf -v ch '%b' "$decoded"
        out+="$ch"
        i=$((i + 3))
        continue
      fi
    fi
    out+="$ch"
    i=$((i + 1))
  done
  printf '%s' "$out"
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

calc_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print tolower($1)}'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print tolower($1)}'
    return 0
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "${file}" | awk '{print tolower($NF)}'
    return 0
  fi
  die "缺少 sha256sum / shasum / openssl，无法计算文件 SHA-256 摘要"
}

is_valid_sha256_hex() {
  local val="${1:-}"
  [[ "${val}" =~ ^[0-9a-fA-F]{64}$ ]]
}

update_env_key() {
  local key="$1" val="$2"
  local env_dir tmp_env
  env_dir="$(dirname "${ENV_FILE}")"
  mkdir -p "${env_dir}"
  tmp_env="$(mktemp "${env_dir}/.env.update.XXXXXX")"
  if [[ -f "${ENV_FILE}" ]]; then
    LK_K="${key}" LK_V="${val}" awk '
      BEGIN {
        k = ENVIRON["LK_K"]
        v = ENVIRON["LK_V"]
        prefix = k "="
        plen = length(prefix)
        updated = 0
      }
      substr($0, 1, plen) == prefix {
        if (!updated) {
          print prefix v
          updated = 1
        }
        next
      }
      { print }
      END {
        if (!updated) {
          print prefix v
        }
      }
    ' "${ENV_FILE}" > "${tmp_env}"
  else
    printf '%s=%s\n' "${key}" "${val}" > "${tmp_env}"
  fi
  chmod 600 "${tmp_env}"
  mv -f "${tmp_env}" "${ENV_FILE}"
}

update_env_image() {
  local new_image="$1"
  update_env_key "LINKETIC_IMAGE" "${new_image}"
}

create_env_backup() {
  local tag="${1:-op}"
  local bak="${ENV_FILE}.pre-${tag}.$$"
  ( umask 077; cp -p "${ENV_FILE}" "${bak}" )
  chmod 600 "${bak}"
  printf '%s' "${bak}"
}

restore_env_backup() {
  local bak="${1:-}"
  if [[ -n "${bak}" && -f "${bak}" ]]; then
    cp -p "${bak}" "${ENV_FILE}"
    chmod 600 "${ENV_FILE}"
    rm -f "${bak}"
  fi
}

normalize_pg_host() {
  local h="${1:-}"
  if [[ "${h}" == \[*\] ]]; then
    h="${h#\[}"
    h="${h%\]}"
  fi
  printf '%s' "${h,,}"
}

parse_allow_backup_source() {
  local raw="${1:-}"
  ALLOWED_SOURCE_HOST=""
  ALLOWED_SOURCE_PORT=""
  [[ -n "${raw}" ]] || return 1

  local h="" p=""
  local re_v6='^\[([^][[:space:]]+)\]:([0-9]+)$'
  local re_host='^([^][[:space:]:/@]+):([0-9]+)$'
  local re_v6_chars='^[0-9A-Fa-f:.]+$'
  local re_host_chars='^[A-Za-z0-9][A-Za-z0-9._-]*$'
  local re_port='^[1-9][0-9]*$'

  if [[ "${raw}" =~ ${re_v6} ]]; then
    h="${BASH_REMATCH[1]}"
    p="${BASH_REMATCH[2]}"
    [[ "${h}" == *:* && "${h}" =~ ${re_v6_chars} ]] || return 1
  elif [[ "${raw}" =~ ${re_host} ]]; then
    h="${BASH_REMATCH[1]}"
    p="${BASH_REMATCH[2]}"
    [[ "${h}" =~ ${re_host_chars} && "${h}" != *".."* ]] || return 1
  else
    return 1
  fi

  if ! [[ "${p}" =~ ${re_port} ]] || (( ${#p} > 5 )) || (( 10#${p} < 1 || 10#${p} > 65535 )); then
    return 1
  fi
  ALLOWED_SOURCE_HOST="${h,,}"
  ALLOWED_SOURCE_PORT="${p}"
  return 0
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
      elif [[ -n "$after_bracket" ]]; then
        return 1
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
  [[ "$pg_port" =~ ^[0-9]+$ ]] && (( 10#${pg_port} >= 1 && 10#${pg_port} <= 65535 )) || return 1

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

has_builtin_postgres_running() {
  [[ -f "${ENV_FILE}" ]] || return 1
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

# 静态解析 .env 中的目标库信息（不强制要求内置容器正在运行，供 verify-backup 与 upgrade --external-backup 核对元数据）
try_resolve_env_db_target() {
  ENV_DB_RESOLVED=0
  ENV_DB_MODE=""
  ENV_DB_HOST=""
  ENV_DB_PORT=""
  ENV_DB_NAME=""
  ENV_DB_ERR=""

  if [[ ! -f "${ENV_FILE}" ]]; then
    ENV_DB_ERR="未找到配置文件 ${ENV_FILE}"
    return 1
  fi
  local app_dsn mig_dsn configured_db
  app_dsn="$(read_env_val POSTGRES_DSN)"
  mig_dsn="$(read_env_val POSTGRES_MIGRATE_DSN)"
  configured_db="$(read_env_val POSTGRES_DB linketic_prod)"

  if [[ -z "${app_dsn}" && -z "${mig_dsn}" ]]; then
    ENV_DB_ERR="${ENV_FILE} 未配置 POSTGRES_DSN 或 POSTGRES_MIGRATE_DSN，无法确定目标数据库"
    return 1
  fi

  local h1="" p1="" d1="" h2="" p2="" d2=""
  if [[ -n "${app_dsn}" ]]; then
    if parse_pg_dsn_parts "${app_dsn}"; then
      h1="$PARSED_PG_HOST"; p1="$PARSED_PG_PORT"; d1="$PARSED_PG_DB"
    else
      ENV_DB_ERR="无法解析 ${ENV_FILE} 中的 POSTGRES_DSN（已脱敏，未回显连接串）"
      return 1
    fi
  fi
  if [[ -n "${mig_dsn}" ]]; then
    if parse_pg_dsn_parts "${mig_dsn}"; then
      h2="$PARSED_PG_HOST"; p2="$PARSED_PG_PORT"; d2="$PARSED_PG_DB"
    else
      ENV_DB_ERR="无法解析 ${ENV_FILE} 中的 POSTGRES_MIGRATE_DSN（已脱敏，未回显连接串）"
      return 1
    fi
  fi
  if [[ -n "${app_dsn}" && -n "${mig_dsn}" ]]; then
    if [[ "${h1}" != "${h2}" || "${p1}" != "${p2}" || "${d1}" != "${d2}" ]]; then
      ENV_DB_ERR="POSTGRES_DSN 与 POSTGRES_MIGRATE_DSN 目标不一致（脱敏摘要：POSTGRES_DSN=${h1}:${p1}/${d1}，POSTGRES_MIGRATE_DSN=${h2}:${p2}/${d2}），请核对后重试"
      die "${ENV_DB_ERR}"
    fi
  fi

  if [[ -n "${mig_dsn}" ]]; then
    ENV_DB_HOST="${h2}"; ENV_DB_PORT="${p2}"; ENV_DB_NAME="${d2}"
  else
    ENV_DB_HOST="${h1}"; ENV_DB_PORT="${p1}"; ENV_DB_NAME="${d1}"
  fi

  if [[ ( "${ENV_DB_HOST}" == "postgres" || "${ENV_DB_HOST}" == "db" ) && "${ENV_DB_PORT}" == "5432" ]]; then
    if [[ "${ENV_DB_NAME}" != "${configured_db}" ]]; then
      ENV_DB_ERR="生效 DSN 指向内置主机 ${ENV_DB_HOST}:5432，但库名（${ENV_DB_NAME}）与 POSTGRES_DB（${configured_db}）不一致"
      return 1
    fi
    ENV_DB_MODE="builtin"
  else
    ENV_DB_MODE="external"
  fi
  ENV_DB_RESOLVED=1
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
      warn "检测到生效连接指向外接数据库（${DB_TARGET_HOST}:${DB_TARGET_PORT}/${DB_TARGET_DB}），但旧内置 postgres 容器仍在运行；本次操作将严格面向外接库执行，不会误操作内置库。"
    fi
  fi
  return 0
}

extract_host() {
  local raw="${1:-}"
  raw="${raw%$'\r'}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  raw="$(printf '%s' "${raw}" | tr '[:upper:]' '[:lower:]')"
  raw="${raw#http://}"
  raw="${raw#https://}"
  raw="${raw%%/*}"
  raw="${raw%%\?*}"
  raw="${raw%%#*}"
  if [[ "${raw}" == *@* ]]; then
    raw="${raw##*@}"
  fi
  if [[ "${raw}" == \[*\]* ]]; then
    raw="${raw#\[}"
    raw="${raw%%\]*}"
  else
    raw="${raw%%:*}"
  fi
  while [[ "${raw}" == *. ]]; do
    raw="${raw%.}"
  done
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
  tag="${tag#V}"
  if [[ "${tag}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
    printf '%s' "${tag}"
    return 0
  fi
  printf ''
}

# 语义化版本比较：a < b 返回 0，否则返回 1（非法格式保守返回 1）
semver_lt() {
  local a="${1:-}" b="${2:-}"
  a="${a#v}"; a="${a#V}"
  b="${b#v}"; b="${b#V}"
  local re='^([0-9]+)\.([0-9]+)\.([0-9]+)(-([0-9A-Za-z.-]+))?$'
  [[ "${a}" =~ ${re} ]] || return 1
  local a_maj="${BASH_REMATCH[1]}" a_min="${BASH_REMATCH[2]}" a_pat="${BASH_REMATCH[3]}" a_pre="${BASH_REMATCH[5]:-}"
  [[ "${b}" =~ ${re} ]] || return 1
  local b_maj="${BASH_REMATCH[1]}" b_min="${BASH_REMATCH[2]}" b_pat="${BASH_REMATCH[3]}" b_pre="${BASH_REMATCH[5]:-}"

  if (( 10#${a_maj} != 10#${b_maj} )); then
    (( 10#${a_maj} < 10#${b_maj} )) && return 0 || return 1
  fi
  if (( 10#${a_min} != 10#${b_min} )); then
    (( 10#${a_min} < 10#${b_min} )) && return 0 || return 1
  fi
  if (( 10#${a_pat} != 10#${b_pat} )); then
    (( 10#${a_pat} < 10#${b_pat} )) && return 0 || return 1
  fi
  # 主/次/补丁相同：带预发布后缀低于正式版
  if [[ -n "${a_pre}" && -z "${b_pre}" ]]; then
    return 0
  fi
  if [[ -z "${a_pre}" && -n "${b_pre}" ]]; then
    return 1
  fi
  if [[ -n "${a_pre}" && -n "${b_pre}" ]]; then
    [[ "${a_pre}" < "${b_pre}" ]] && return 0 || return 1
  fi
  return 1
}

# 检测运行中 gateway 容器的模式（输出 tls | internal | none）
_inspect_running_gateway() {
  RUNNING_GW_MODE="none"
  RUNNING_GW_DETAIL=""
  command -v docker >/dev/null 2>&1 || return 0

  local base_args=(-f "${COMPOSE_FILE}")
  if [[ -f "${ENV_FILE}" ]]; then
    base_args+=(--env-file "${ENV_FILE}")
  fi

  local _proj
  _proj="$(read_env_val COMPOSE_PROJECT_NAME)"
  _proj="${_proj#"${_proj%%[![:space:]]*}"}"
  _proj="${_proj%"${_proj##*[![:space:]]}"}"

  local cid=""
  if [[ -n "${_proj}" ]]; then
    cid="$(COMPOSE_PROJECT_NAME="${_proj}" ENV_FILE="${ENV_FILE}" docker compose "${base_args[@]}" ps --status running -q gateway 2>/dev/null | head -n1 || true)"
    if [[ -z "${cid}" ]]; then
      cid="$(COMPOSE_PROJECT_NAME="${_proj}" ENV_FILE="${ENV_FILE}" docker compose "${base_args[@]}" ps -q gateway 2>/dev/null | head -n1 || true)"
    fi
  else
    cid="$(ENV_FILE="${ENV_FILE}" docker compose "${base_args[@]}" ps --status running -q gateway 2>/dev/null | head -n1 || true)"
    if [[ -z "${cid}" ]]; then
      cid="$(ENV_FILE="${ENV_FILE}" docker compose "${base_args[@]}" ps -q gateway 2>/dev/null | head -n1 || true)"
    fi
  fi
  [[ -n "${cid}" ]] || return 0

  # 安全模板：仅提取 GATEWAY_MODE=tls/internal，严禁输出任何敏感环境变量
  local fmt='{{.State.Status}}|{{range .Config.Env}}{{if eq . "GATEWAY_MODE=tls"}}GATEWAY_MODE=tls{{else if eq . "GATEWAY_MODE=internal"}}GATEWAY_MODE=internal{{end}}{{end}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}|{{range $k, $v := .NetworkSettings.Ports}}{{if $v}}{{range $v}}{{$k}}->{{.HostIp}}:{{.HostPort}};{{end}}{{end}}{{end}}'
  local raw=""
  raw="$(docker inspect --format "${fmt}" "${cid}" 2>/dev/null | head -n1 || true)"
  [[ -n "${raw}" ]] || return 0

  local st rest gw_env cfg_files ports
  st="${raw%%|*}"; rest="${raw#*|}"
  gw_env="${rest%%|*}"; rest="${rest#*|}"
  cfg_files="${rest%%|*}"
  ports="${rest#*|}"

  if [[ "${st}" != "running" ]]; then
    return 0
  fi

  if [[ "${gw_env}" == *"GATEWAY_MODE=tls"* \
     || "${cfg_files}" == *"docker-compose.gateway.yml"* \
     || "${ports}" == *"8443/tcp"* \
     || "${ports}" == *":80;"* \
     || "${ports}" == *":443;"* ]]; then
    RUNNING_GW_MODE="tls"
  else
    RUNNING_GW_MODE="internal"
  fi
  RUNNING_GW_DETAIL="env=${gw_env:-unset}, config_files=${cfg_files:-none}, ports=${ports:-none}"
  return 0
}

detect_running_gateway_mode() {
  _inspect_running_gateway
  printf '%s' "${RUNNING_GW_MODE}"
}

resolve_gateway_mode() {
  local action="${1:-up}"
  GATEWAY_MODE_NEEDS_PERSIST=0
  GATEWAY_MODE_IS_SWITCH=0
  GATEWAY_MODE_LEGACY_ALIGN=0

  local has_gw_overlay=0
  if [[ -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
    has_gw_overlay=1
  fi

  local env_mode_raw env_mode="internal"
  env_mode_raw="$(read_env_val GATEWAY_MODE "")"
  env_mode_raw="$(printf '%s' "${env_mode_raw}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ -n "${env_mode_raw}" ]]; then
    if [[ "${env_mode_raw}" != "internal" && "${env_mode_raw}" != "tls" ]]; then
      die "${ENV_FILE} 中的 GATEWAY_MODE=${env_mode_raw} 无效（仅允许 internal 或 tls）"
    fi
    env_mode="${env_mode_raw}"
  fi

  local cli_mode=""
  local cli_mode_display="未设置"
  if [[ "${USE_GATEWAY_EXPLICIT}" == "1" ]]; then
    case "${USE_GATEWAY_RAW}" in
      1) cli_mode="tls" ;;
      0) cli_mode="internal" ;;
      *) die "无效的环境变量 USE_GATEWAY=${USE_GATEWAY_RAW}（仅允许 0 或 1）" ;;
    esac
    cli_mode_display="${USE_GATEWAY_RAW} (${cli_mode})"
  fi

  if [[ ( "${cli_mode}" == "tls" || "${env_mode}" == "tls" ) && "${has_gw_overlay}" == "0" ]]; then
    die "当前部署目录（${SCRIPT_DIR}）缺少 docker-compose.gateway.yml，不支持自带 Caddy TLS 网关模式（GATEWAY_MODE=tls / USE_GATEWAY=1）；宝塔与 1Panel 路线请保持 GATEWAY_MODE=internal，由面板 Nginx/OpenResty 提供 HTTPS"
  fi

  _inspect_running_gateway
  local running_mode="${RUNNING_GW_MODE}"
  local running_detail="${RUNNING_GW_DETAIL}"

  local desired_mode=""
  local conflict=0
  local conflict_reason=""
  local legacy_tls_align=0

  if [[ -n "${cli_mode}" ]]; then
    desired_mode="${cli_mode}"
    if [[ "${running_mode}" == "tls" && "${cli_mode}" == "tls" && "${env_mode}" == "internal" && "${has_gw_overlay}" == "1" ]]; then
      # 窄范围旧版 TLS 配置对齐（非切换冲突）：运行态为 tls 且显式 USE_GATEWAY=1 且 .env 仍为旧默认 internal
      legacy_tls_align=1
    elif [[ "${running_mode}" != "none" && "${running_mode}" != "${desired_mode}" ]]; then
      conflict=1
      conflict_reason="运行中 gateway 容器模式为 ${running_mode}，与显式传入 USE_GATEWAY=${USE_GATEWAY_RAW}（${desired_mode}）不一致"
    elif [[ "${running_mode}" == "none" ]]; then
      if [[ "${action}" == "up" && "${cli_mode}" == "tls" && "${env_mode}" == "internal" ]]; then
        # 首次无运行中容器时，允许通过 USE_GATEWAY=1 up 启用 TLS 并自动持久化写回 .env
        GATEWAY_MODE_NEEDS_PERSIST=1
      elif [[ "${cli_mode}" != "${env_mode}" ]]; then
        conflict=1
        conflict_reason="${ENV_FILE} 中 GATEWAY_MODE=${env_mode}，与显式传入 USE_GATEWAY=${USE_GATEWAY_RAW}（${desired_mode}）不一致"
      fi
    elif [[ "${cli_mode}" != "${env_mode}" ]]; then
      conflict=1
      conflict_reason="${ENV_FILE} 中 GATEWAY_MODE=${env_mode}，与显式传入 USE_GATEWAY=${USE_GATEWAY_RAW}（${desired_mode}）不一致"
    fi
  else
    desired_mode="${env_mode}"
    if [[ "${running_mode}" != "none" && "${running_mode}" != "${desired_mode}" ]]; then
      conflict=1
      conflict_reason="运行中 gateway 容器模式为 ${running_mode}，但 ${ENV_FILE} 中 GATEWAY_MODE=${env_mode}（未设置 USE_GATEWAY）"
    fi
  fi

  if (( legacy_tls_align == 1 )); then
    case "${action}" in
      up|apply-domain|upgrade|rollback)
        GATEWAY_MODE_NEEDS_PERSIST=1
        GATEWAY_MODE_LEGACY_ALIGN=1
        info "检测到旧版 TLS 配置对齐（非切换冲突）：运行中 gateway 为 tls 且显式传入 USE_GATEWAY=1，但 ${ENV_FILE} 仍为旧默认 GATEWAY_MODE=internal；将在创建 0600 备份后自动写入 GATEWAY_MODE=tls（若后续配置校验或重建失败将自动还原 ${ENV_FILE}）。"
        ;;
      check|status)
        warn "检测到旧版 TLS 配置尚未对齐：运行中 gateway 为 tls 且显式传入 USE_GATEWAY=1，但 ${ENV_FILE} 仍为旧默认 GATEWAY_MODE=internal。${action} 仅只读检查，绝不修改 ${ENV_FILE}；请执行 USE_GATEWAY=1 bash ./docker-ctl.sh up（或 upgrade）自动对齐，或先手动将 ${ENV_FILE} 改为 GATEWAY_MODE=tls。"
        ;;
      restart)
        cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝执行 restart：检测到旧版 TLS 配置尚未对齐，restart 绝不修改 ${ENV_FILE}，也不会应用新的端口/挂载/环境变量配置！
  - 运行中 gateway：mode=tls（${running_detail:-none}）
  - ${ENV_FILE} 配置：GATEWAY_MODE=${env_mode}
  - 环境变量 USE_GATEWAY：${cli_mode_display}
处理方式（二选一）：
  1. 先将 ${ENV_FILE} 的 GATEWAY_MODE 对齐为 tls，再执行 ./docker-ctl.sh restart。
  2. 执行自动对齐与受控启动/升级：
     USE_GATEWAY=1 bash ./docker-ctl.sh up
     或 USE_GATEWAY=1 bash ./docker-ctl.sh upgrade <新镜像标签>
EOF
        exit 1
        ;;
    esac
  fi

  if (( conflict == 1 )); then
    if [[ "${action}" == "status" ]]; then
      warn "检测到网关模式不一致（${conflict_reason}；运行态详情：${running_detail:-none}）。status 仅只读展示，请尽快核对 ${ENV_FILE} 中的 GATEWAY_MODE。"
      if [[ "${running_mode}" == "tls" && "${has_gw_overlay}" == "1" ]]; then
        desired_mode="tls"
      fi
    elif [[ "${action}" == "restart" ]]; then
      local target_use_gw="0"
      [[ "${desired_mode}" == "tls" ]] && target_use_gw="1"
      cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝执行 restart：检测到网关模式/端口冲突，即使传入 ALLOW_GATEWAY_MODE_SWITCH=YES 也严禁通过 restart 切换网关模式或修改 ${ENV_FILE}！
  - 冲突原因：${conflict_reason}
  - 运行中 gateway：mode=${running_mode}（${running_detail:-none}）
  - ${ENV_FILE} 配置：GATEWAY_MODE=${env_mode}
  - 环境变量 USE_GATEWAY：${cli_mode_display}
说明：docker compose restart 不会应用新的 80/443 或 18088 端口映射、证书卷挂载或环境变量变更，严禁静默改写 ${ENV_FILE} 导致配置与运行态分离。
处理方式（二选一）：
  1. 保持当前运行模式（推荐）：将 ${ENV_FILE} 的 GATEWAY_MODE 对齐为 ${running_mode}（且不传入冲突的 USE_GATEWAY），再执行 restart。
  2. 确需切换网关模式并重建容器，请使用受控重建入口：
     ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=${target_use_gw} bash ./docker-ctl.sh up
     或 ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=${target_use_gw} bash ./docker-ctl.sh apply-domain
EOF
      exit 1
    elif [[ "${ALLOW_GATEWAY_MODE_SWITCH:-}" == "YES" ]]; then
      if [[ "${desired_mode}" == "tls" && "${has_gw_overlay}" == "0" ]]; then
        die "当前目录缺少 docker-compose.gateway.yml，拒绝切换到 tls 模式"
      fi
      warn "已通过 ALLOW_GATEWAY_MODE_SWITCH=YES 授权切换网关模式：运行中=${running_mode}，.env=${env_mode} -> 目标=${desired_mode}（运行态详情：${running_detail:-none}）"
      if [[ "${action}" != "check" ]]; then
        GATEWAY_MODE_NEEDS_PERSIST=1
        GATEWAY_MODE_IS_SWITCH=1
      fi
    else
      cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝执行 ${action}：检测到网关模式/端口冲突，已中止以防意外切换 80/443 与 18088 端口或丢失证书卷！
  - 冲突原因：${conflict_reason}
  - 运行中 gateway：mode=${running_mode}（${running_detail:-none}）
  - ${ENV_FILE} 配置：GATEWAY_MODE=${env_mode}
  - 环境变量 USE_GATEWAY：${cli_mode_display}
处理方式（二选一）：
  1. 保持当前运行模式（推荐）：将 ${ENV_FILE} 的 GATEWAY_MODE 对齐为 ${running_mode}（且不传入冲突的 USE_GATEWAY），再重试。
  2. 确需切换网关模式：显式传入 ALLOW_GATEWAY_MODE_SWITCH=YES 重新执行（将先创建 0600 备份再同步更新 ${ENV_FILE} 的 GATEWAY_MODE=${desired_mode}，失败自动还原）。
EOF
      exit 1
    fi
  fi

  EFFECTIVE_GATEWAY_MODE="${desired_mode}"
  if [[ "${EFFECTIVE_GATEWAY_MODE}" == "tls" ]]; then
    USE_GATEWAY="1"
  else
    USE_GATEWAY="0"
  fi
  rebuild_dc_args
  return 0
}

verify_archive_file() {
  local file="$1"
  [[ -n "${file}" ]] || die "请指定有效的 .dump 备份文件路径（不可为空）"
  if [[ -d "${file}" ]]; then
    die "拒绝处理目录路径：${file}。Docker 路线备份归档为普通 .dump 文件，请传入具体文件路径（例如 ./backups/linketic-pg-<时间戳>.dump），而非备份目录"
  fi
  [[ -f "${file}" && -s "${file}" && -r "${file}" ]] || die "备份文件不存在、为空或不可读：${file}"

  local toc_out="" rc=0
  if has_builtin_postgres_running; then
    toc_out="$(dc exec -T postgres pg_restore --list < "${file}" 2>/dev/null)" || rc=$?
  elif command -v pg_restore >/dev/null 2>&1; then
    toc_out="$(pg_restore --list "${file}" 2>/dev/null)" || rc=$?
  elif command -v docker >/dev/null 2>&1; then
    toc_out="$(docker run --rm -i "${PG_TOOL_IMAGE}" pg_restore --list < "${file}" 2>/dev/null)" || rc=$?
  else
    die "缺少可用的 pg_restore 或 Docker 工具，无法校验备份归档完整性：${file}"
  fi

  if (( rc != 0 )); then
    die "备份归档损坏或不是有效的 PostgreSQL 自定义格式归档（pg_restore --list 失败，exit=${rc}）：${file}"
  fi
  local non_empty_lines
  non_empty_lines="$(printf '%s\n' "${toc_out}" | awk 'NF > 0 { c++ } END { print c + 0 }')"
  if (( non_empty_lines == 0 )); then
    die "备份归档 TOC 目录为空（pg_restore --list 无有效输出）：${file}"
  fi
  return 0
}

extract_meta_json_field() {
  local file="$1" field="$2"
  [[ -f "${file}" && -r "${file}" ]] || return 1
  awk -v key="${field}" '
    BEGIN { buf = "" }
    { buf = buf $0 "\n" }
    function skip_ws() {
      while (pos <= len) {
        c = substr(buf, pos, 1)
        if (c == " " || c == "\t" || c == "\r" || c == "\n") pos++
        else break
      }
    }
    function parse_string(    s, ch, h) {
      if (substr(buf, pos, 1) != "\"") { err = 1; return "" }
      pos++
      s = ""
      while (pos <= len) {
        ch = substr(buf, pos, 1)
        if (ch == "\"") { pos++; return s }
        if (ch == "\\") {
          pos++
          if (pos > len) { err = 1; return "" }
          ch = substr(buf, pos, 1)
          if (ch == "\"" || ch == "\\" || ch == "/") s = s ch
          else if (ch == "b") s = s "\b"
          else if (ch == "f") s = s "\f"
          else if (ch == "n") s = s "\n"
          else if (ch == "r") s = s "\r"
          else if (ch == "t") s = s "\t"
          else if (ch == "u") {
            h = substr(buf, pos + 1, 4)
            if (length(h) != 4 || h ~ /[^0-9a-fA-F]/) { err = 1; return "" }
            pos += 4
          } else { err = 1; return "" }
          pos++
        } else {
          s = s ch
          pos++
        }
      }
      err = 1
      return ""
    }
    function parse_val(depth, top_key,    ch, k, v) {
      if (err) return
      if (depth > 32) { err = 1; return }
      skip_ws()
      if (pos > len) { err = 1; return }
      ch = substr(buf, pos, 1)
      if (ch == "{") {
        pos++; skip_ws()
        if (substr(buf, pos, 1) == "}") { pos++; return }
        while (pos <= len) {
          skip_ws()
          if (substr(buf, pos, 1) != "\"") { err = 1; return }
          k = parse_string(); if (err) return
          skip_ws()
          if (substr(buf, pos, 1) != ":") { err = 1; return }
          pos++
          if (depth == 0) parse_val(depth + 1, k)
          else parse_val(depth + 1, "")
          if (err) return
          skip_ws()
          ch = substr(buf, pos, 1)
          if (ch == ",") { pos++; continue }
          if (ch == "}") { pos++; return }
          err = 1; return
        }
        err = 1; return
      } else if (ch == "[") {
        pos++; skip_ws()
        if (substr(buf, pos, 1) == "]") { pos++; return }
        while (pos <= len) {
          parse_val(depth + 1, "")
          if (err) return
          skip_ws()
          ch = substr(buf, pos, 1)
          if (ch == ",") { pos++; continue }
          if (ch == "]") { pos++; return }
          err = 1; return
        }
        err = 1; return
      } else if (ch == "\"") {
        v = parse_string(); if (err) return
        if (depth == 1 && top_key == key) { found = 1; val = v }
        return
      } else if (ch == "-" || (ch >= "0" && ch <= "9")) {
        while (pos <= len && substr(buf, pos, 1) ~ /^[0-9eE.+-]$/) pos++
        return
      } else if (substr(buf, pos, 4) == "true") { pos += 4; return }
      else if (substr(buf, pos, 5) == "false") { pos += 5; return }
      else if (substr(buf, pos, 4) == "null") { pos += 4; return }
      err = 1
    }
    END {
      pos = 1; len = length(buf); err = 0; found = 0; val = ""
      skip_ws()
      if (substr(buf, pos, 1) != "{") exit 2
      parse_val(0, "")
      skip_ws()
      if (err || pos <= len) exit 2
      if (!found) exit 1
      printf "%s", val
    }
  ' "${file}"
}

# 统一备份归档与 .meta.json 强校验（供 verify-backup / restore / upgrade --external-backup 统一调用）
# 用法：verify_backup_artifact <file> <purpose:verify|restore|upgrade> [expected_sha256] [allow_source]
verify_backup_artifact() {
  local file="${1:-}"
  local purpose="${2:-verify}"
  local expected_sha="${3:-${EXPECTED_SHA256:-}}"
  local allow_source="${4:-${ALLOW_BACKUP_SOURCE:-}}"
  local standalone="${VERIFY_STANDALONE:-0}"

  VERIFIED_ARTIFACT_SHA256=""
  VERIFIED_ARTIFACT_META_FILE=""
  VERIFIED_ARTIFACT_MODE=""

  case "${purpose}" in
    verify|restore|upgrade) ;;
    *) die "verify_backup_artifact 内部参数错误：不支持的 purpose=${purpose}" ;;
  esac

  # (a) 拒绝目录路径与异常文件，计算实测 SHA-256，校验 pg_restore --list 有效且非空
  if [[ -z "${file}" ]]; then
    die "请指定有效的 .dump 备份文件路径（不可为空或传目录）"
  fi
  if [[ -d "${file}" ]]; then
    die "拒绝处理目录路径：${file}。Docker 路线备份归档为普通 .dump 文件，请传入具体 .dump 文件路径（例如 ./backups/linketic-pg-<时间戳>.dump），而非备份目录"
  fi
  if [[ ! -e "${file}" ]]; then
    die "备份文件不存在：${file}"
  fi
  if [[ ! -f "${file}" ]]; then
    die "路径不是普通文件：${file}（请传入有效的 .dump 普通文件）"
  fi
  if [[ ! -r "${file}" ]]; then
    die "备份文件不可读：${file}"
  fi
  if [[ ! -s "${file}" ]]; then
    die "备份文件为空：${file}"
  fi

  if [[ -n "${expected_sha}" ]]; then
    if ! is_valid_sha256_hex "${expected_sha}"; then
      die "无效的 SHA-256 摘要格式（必须为 64 位十六进制字符）：${expected_sha}"
    fi
  fi

  local allow_src_host="" allow_src_port=""
  if [[ -n "${allow_source}" ]]; then
    if ! parse_allow_backup_source "${allow_source}"; then
      die "无效的备份来源参数（--allow-source / ALLOW_BACKUP_SOURCE=${allow_source}）：必须为合法的 <host:port> 或 IPv6 <[host]:port>（端口 1-65535）"
    fi
    allow_src_host="${ALLOWED_SOURCE_HOST}"
    allow_src_port="${ALLOWED_SOURCE_PORT}"
  fi

  local actual_sha
  actual_sha="$(calc_sha256 "${file}")"
  if ! is_valid_sha256_hex "${actual_sha}"; then
    die "计算备份文件 SHA-256 摘要失败：${file}"
  fi
  verify_archive_file "${file}"
  VERIFIED_ARTIFACT_SHA256="${actual_sha}"

  # (b) 若指定 --sha256 / EXPECTED_SHA256，严格匹配实测摘要（不区分大小写）
  if [[ -n "${expected_sha}" ]]; then
    local exp_lower="${expected_sha,,}"
    if [[ "${actual_sha}" != "${exp_lower}" ]]; then
      die "备份归档 SHA-256 校验失败！预期摘要前缀=${exp_lower:0:16}...，文件实际摘要前缀=${actual_sha:0:16}...（文件=${file}）；已中止 ${purpose}，未对目标库执行任何写入"
    fi
  fi

  # 解析目标库上下文（restore 必用 DB_TARGET_*；upgrade 必须 fail-closed 解析；verify 非 standalone 时核对目标库名）
  local target_resolved=0 target_mode="" target_host="" target_port="" target_db=""
  if [[ "${purpose}" == "restore" ]]; then
    if [[ -z "${DB_TARGET_MODE:-}" || -z "${DB_TARGET_DB:-}" ]]; then
      resolve_effective_db_target
    fi
    target_resolved=1
    target_mode="${DB_TARGET_MODE}"
    target_host="${DB_TARGET_HOST}"
    target_port="${DB_TARGET_PORT}"
    target_db="${DB_TARGET_DB}"
  elif [[ "${purpose}" == "upgrade" ]]; then
    if ! try_resolve_env_db_target; then
      die "拒绝 upgrade：无法解析 ${ENV_FILE} 中的目标数据库（${ENV_DB_ERR:-配置缺失或 DSN 无效}）；已在改写 .env 与启动 init 前中止，请核对 POSTGRES_DSN / POSTGRES_MIGRATE_DSN / POSTGRES_DB 后重试"
    fi
    target_resolved=1
    target_mode="${ENV_DB_MODE}"
    target_host="${ENV_DB_HOST}"
    target_port="${ENV_DB_PORT}"
    target_db="${ENV_DB_NAME}"
  elif [[ "${purpose}" == "verify" && "${standalone}" != "1" ]]; then
    if try_resolve_env_db_target; then
      target_resolved=1
      target_mode="${ENV_DB_MODE}"
      target_host="${ENV_DB_HOST}"
      target_port="${ENV_DB_PORT}"
      target_db="${ENV_DB_NAME}"
    fi
  fi

  # (c) 查找并强校验配套 .meta.json
  local meta_file=""
  if [[ "${file}" == *.dump && -f "${file%.dump}.meta.json" ]]; then
    meta_file="${file%.dump}.meta.json"
  elif [[ -f "${file}.meta.json" ]]; then
    meta_file="${file}.meta.json"
  fi

  if [[ -n "${meta_file}" ]]; then
    [[ -r "${meta_file}" && -s "${meta_file}" ]] || die "配套备份清单不可读或为空：${meta_file}"

    local meta_mode meta_host meta_port meta_db meta_created meta_sha meta_file_field
    meta_mode="$(extract_meta_json_field "${meta_file}" "mode" 2>/dev/null || true)"
    meta_host="$(extract_meta_json_field "${meta_file}" "source_host" 2>/dev/null || true)"
    meta_port="$(extract_meta_json_field "${meta_file}" "source_port" 2>/dev/null || true)"
    meta_db="$(extract_meta_json_field "${meta_file}" "database" 2>/dev/null || true)"
    meta_created="$(extract_meta_json_field "${meta_file}" "created_at" 2>/dev/null || true)"
    meta_sha="$(extract_meta_json_field "${meta_file}" "sha256" 2>/dev/null || true)"
    meta_file_field="$(extract_meta_json_field "${meta_file}" "file" 2>/dev/null || true)"

    if [[ "${meta_mode}" != "builtin" && "${meta_mode}" != "external" ]]; then
      die "备份清单 ${meta_file} 的 mode 字段无效（actual=${meta_mode:-empty}，仅允许 builtin 或 external），已中止 ${purpose}"
    fi
    [[ -n "${meta_host}" ]] || die "备份清单 ${meta_file} 缺少必填字段 source_host，已中止 ${purpose}"
    if ! [[ "${meta_port}" =~ ^[0-9]+$ ]] || (( 10#${meta_port} < 1 || 10#${meta_port} > 65535 )); then
      die "备份清单 ${meta_file} 的 source_port 字段无效（actual=${meta_port:-empty}，必须为有效端口号），已中止 ${purpose}"
    fi
    [[ -n "${meta_db}" ]] || die "备份清单 ${meta_file} 缺少必填字段 database，已中止 ${purpose}"
    [[ -n "${meta_created}" ]] || die "备份清单 ${meta_file} 缺少必填字段 created_at，已中止 ${purpose}"
    if ! is_valid_sha256_hex "${meta_sha}"; then
      die "备份清单 ${meta_file} 的 sha256 字段无效（必须为 64 位十六进制字符），已中止 ${purpose}"
    fi
    [[ -n "${meta_file_field}" ]] || die "备份清单 ${meta_file} 缺少必填字段 file，已中止 ${purpose}"

    local actual_basename
    actual_basename="$(basename "${file}")"
    if [[ "${actual_basename}" != "${meta_file_field}" ]]; then
      die "备份文件名与清单 ${meta_file} 不一致（实际文件名=${actual_basename}，清单记录 file=${meta_file_field}）；已中止 ${purpose}，未对目标库执行任何写入"
    fi

    local meta_sha_lower="${meta_sha,,}"
    if [[ "${actual_sha}" != "${meta_sha_lower}" ]]; then
      die "备份归档 SHA-256 与配套清单 ${meta_file} 不一致（文件可能已被替换、篡改或损坏）！清单摘要前缀=${meta_sha_lower:0:16}...，文件实际摘要前缀=${actual_sha:0:16}...；已中止 ${purpose}，未对目标库执行任何写入"
    fi

    if (( target_resolved == 1 )); then
      if [[ "${purpose}" == "restore" || "${purpose}" == "upgrade" ]]; then
        if [[ "${meta_mode}" != "${target_mode}" ]]; then
          die "拒绝 ${purpose}：备份清单 ${meta_file} 的 mode=${meta_mode}，与当前目标模式 ${target_mode} 不一致，已在改写 .env 与写入目标库前中止"
        fi
        if [[ "${meta_db}" != "${target_db}" ]]; then
          die "拒绝 ${purpose}：备份清单 ${meta_file} 的 database=${meta_db}，与当前目标库 ${target_db} 不一致，已在改写 .env 与写入目标库前中止"
        fi

        local meta_host_norm target_host_norm suggest_source
        meta_host_norm="$(normalize_pg_host "${meta_host}")"
        target_host_norm="$(normalize_pg_host "${target_host}")"
        if [[ "${meta_host_norm}" == *:* ]]; then
          suggest_source="[${meta_host_norm}]:${meta_port}"
        else
          suggest_source="${meta_host_norm}:${meta_port}"
        fi

        if [[ -n "${allow_src_host}" ]]; then
          if [[ "${meta_host_norm}" != "${allow_src_host}" || "${meta_port}" != "${allow_src_port}" ]]; then
            die "拒绝 ${purpose}：备份清单 ${meta_file} 的来源（${meta_host}:${meta_port}）与 --allow-source / ALLOW_BACKUP_SOURCE 声明来源（${allow_source}）不一致，已在改写 .env 与启动 init / 写入目标库前中止"
          fi
          if [[ "${meta_host_norm}" != "${target_host_norm}" || "${meta_port}" != "${target_port}" ]]; then
            warn "已按 --allow-source / ALLOW_BACKUP_SOURCE=${allow_source} 接受代理别名/迁机来源映射（清单来源=${meta_host}:${meta_port} -> 当前目标=${target_host}:${target_port}；仍已强制核验 mode=${meta_mode}、database=${meta_db}、file 与 sha256）"
          fi
        elif [[ "${meta_host_norm}" != "${target_host_norm}" || "${meta_port}" != "${target_port}" ]]; then
          if [[ "${ALLOW_BACKUP_SOURCE_MISMATCH:-}" == "YES" ]]; then
            warn "【高风险人工覆盖】已通过 ALLOW_BACKUP_SOURCE_MISMATCH=YES 放行备份来源主机/端口差异（清单来源=${meta_host}:${meta_port}，当前目标=${target_host}:${target_port}；仍已强制核验 mode=${meta_mode}、database=${meta_db}、file 与 sha256）"
          else
            cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝 ${purpose}：备份清单 ${meta_file} 的来源（${meta_host}:${meta_port}）与当前 ${target_mode} 目标（${target_host}:${target_port}/${target_db}）不一致！
  - 同名异主机或同主机异端口归档不可默认用于 ${purpose}，已在改写 .env、启动 init 与写入目标库前中止。
  - 若属于代理别名或迁机场景，请按以下任一人工核验路径显式声明：
    1. 精确声明归档来源（推荐）：传入 --allow-source ${suggest_source}（或设置 ALLOW_BACKUP_SOURCE=${suggest_source}，兼容 IPv6 [<host>]:<port>）。
    2. 已人工确认来源差异并核验无误：显式设置 ALLOW_BACKUP_SOURCE_MISMATCH=YES 重试（仍强制核验 mode/database/file/sha256）。
EOF
            exit 1
          fi
        fi
      elif [[ "${purpose}" == "verify" ]]; then
        if [[ "${meta_db}" != "${target_db}" ]]; then
          die "备份清单 ${meta_file} 的 database=${meta_db} 与当前 ${ENV_FILE} 目标库 ${target_db} 不一致（如需跨库离线检查请传 --standalone）"
        fi
      fi
    fi

    VERIFIED_ARTIFACT_META_FILE="${meta_file}"
    VERIFIED_ARTIFACT_MODE="${meta_mode}"
    info "归档与配套清单强校验通过（purpose=${purpose}，mode=${meta_mode}，source=${meta_host}:${meta_port}，db=${meta_db}，SHA256=${actual_sha}）：${file}"
    return 0
  fi

  # (d) 无配套 .meta.json 分支
  if [[ -n "${expected_sha}" ]]; then
    info "归档可读且独立 SHA-256 校验通过（无配套 .meta.json 清单，未校验来源/库名元数据）：${file}（SHA256=${actual_sha}）"
    return 0
  fi

  if [[ "${purpose}" == "verify" ]]; then
    warn "仅完成归档可读性检查（pg_restore --list），未核对来源清单，如需强校验请传 --sha256 <64位十六进制摘要>（文件=${file}，SHA256=${actual_sha}）"
    return 0
  fi

  if [[ "${ALLOW_UNVERIFIED_ARCHIVE:-}" == "YES" ]]; then
    warn "已通过 ALLOW_UNVERIFIED_ARCHIVE=YES 放行无配套 .meta.json 且未提供 --sha256 的归档（仅完成 pg_restore --list 可读性检查，文件=${file}，SHA256=${actual_sha}）"
    return 0
  fi

  cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝执行 ${purpose}：备份归档缺少配套 .meta.json 清单且未提供 --sha256 / EXPECTED_SHA256 摘要（文件=${file}）！
为防止误用错库、篡改或来历不明的归档，已中止操作且未对目标库执行任何写入。请按以下人工核验路径操作：
  1. 计算并独立核对归档 SHA-256 摘要：
     sha256sum "${file}"
  2. 核对归档表结构与 TOC 内容：
     pg_restore --list "${file}" | head -n 40
  3. 确认摘要无误后，传入 --sha256 <64位摘要>（或设置 EXPECTED_SHA256=<64位摘要>）重新执行。
  4. 若已人工完成全部来源与库名核验且确无清单，可显式设置 ALLOW_UNVERIFIED_ARCHIVE=YES 后重试。
EOF
  exit 1
}

_redact_sensitive_output() {
  sed -E \
    -e 's#((postgres(ql)?|redis(s)?|clickhouse|https?)://[^:/[:space:]@]*:)[^[:space:]/'"'"'"?,;}]+@#\1***REDACTED***@#gi' \
    -e 's#(Authorization:[[:space:]]*(Basic|Bearer|Token)[[:space:]]+)[^[:space:]"'"'"',;}]+#\1***REDACTED***#gi' \
    -e 's#(Bearer[[:space:]]+)[A-Za-z0-9._~+/=-]+#\1***REDACTED***#gi' \
    -e 's#("(Set-)?Cookie"[[:space:]]*:[[:space:]]*")([^"\\]|\\.)*(")#\1***REDACTED***\4#gi' \
    -e 's#((Set-)?Cookie:[[:space:]]*)[^"}]+#\1***REDACTED***#gi' \
    -e 's#(sk_(live|test)_[A-Za-z0-9]+)#sk_\2_***REDACTED***#g' \
    -e 's#(whsec_[A-Za-z0-9]+)#whsec_***REDACTED***#g' \
    -e 's#(AKIA[0-9A-Z]{16})#AKIA***REDACTED***#g' \
    -e 's#(X-Amz-(Signature|Credential|Security-Token)=)[^[:space:]&;"'"'"',}]+#\1***REDACTED***#gi' \
    -e 's#("[A-Za-z0-9_-]*(PASSWORD|PASS|PWD|SECRET|TOKEN|KEY|COOKIE|CREDENTIAL)[A-Za-z0-9_-]*"[[:space:]]*:[[:space:]]*")([^"\\]|\\.)*(")#\1***REDACTED***\4#gi' \
    -e 's#([A-Za-z0-9_]*(PASSWORD|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL)[[:space:]]*[=:][[:space:]]*")([^"\\]|\\.)*(")#\1***REDACTED***\4#gi' \
    -e 's#([A-Za-z0-9_]*(PASSWORD|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL)[[:space:]]*[=:][[:space:]]*'"'"')([^'"'"'\\]|\\.)*('"'"')#\1***REDACTED***\4#gi' \
    -e 's#((POSTGRES_PASSWORD|REDIS_PASSWORD|CLICKHOUSE_PASSWORD|MINIO_ROOT_PASSWORD|SESSION_SECRET|FIELD_ENCRYPTION_KEY|ANALYTICS_DAILY_KEY|S3_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)[=:][[:space:]]*)[^[:space:]",}]+#\1***REDACTED***#g' \
    -e 's#([A-Za-z0-9_]*(PASSWORD|PASS|PWD|SECRET|TOKEN|KEY)[[:space:]]*[=:][[:space:]]*)[^[:space:]&;",}]+#\1***REDACTED***#gi'
}

_dump_init_failure_logs() {
  local raw_logs=""
  raw_logs="$(dc logs --no-color --tail=80 init 2>&1 || true)"
  if [[ -n "${raw_logs}" ]]; then
    printf '[docker-ctl][ERROR] === init 容器近期日志（最多 80 行，已脱敏）===\n' >&2
    printf '%s\n' "${raw_logs}" | _redact_sensitive_output >&2
    printf '[docker-ctl][ERROR] === init 日志结束 ===\n' >&2
  else
    printf '[docker-ctl][ERROR] 未获取到 init 容器日志输出\n' >&2
  fi
}

_dump_unhealthy_container_logs() {
  local ps_out=""
  ps_out="$(dc ps -a 2>&1 || true)"
  if [[ -n "${ps_out}" ]]; then
    printf '[docker-ctl][ERROR] === 当前容器状态摘要 ===\n' >&2
    printf '%s\n' "${ps_out}" | _redact_sensitive_output >&2
    printf '[docker-ctl][ERROR] === 容器状态摘要结束 ===\n' >&2
  fi
  local svc cid state logs
  for svc in postgres redis clickhouse minio core-api edge-router worker analytics-worker gateway; do
    cid="$(dc ps -a -q "${svc}" 2>/dev/null | head -n1 || true)"
    [[ -n "${cid}" ]] || continue
    state="$(docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}' "${cid}" 2>/dev/null || true)"
    case "${state}" in
      running\|healthy\|*|running\|none\|0|exited\|none\|0) continue ;;
    esac
    logs="$(dc logs --no-color --tail=40 "${svc}" 2>&1 || true)"
    if [[ -n "${logs}" ]]; then
      printf '[docker-ctl][ERROR] === 异常容器 %s（状态=%s）近期日志（最多 40 行，已脱敏）===\n' "${svc}" "${state:-unknown}" >&2
      printf '%s\n' "${logs}" | _redact_sensitive_output >&2
      printf '[docker-ctl][ERROR] === %s 日志结束 ===\n' "${svc}" >&2
    fi
  done
}

wait_init_ok() {
  local timeout_sec="${DOCKER_INIT_TIMEOUT_SEC:-180}"
  if ! [[ "${timeout_sec}" =~ ^[0-9]+$ ]] || [[ "${timeout_sec}" -le 0 ]]; then
    timeout_sec=180
  fi

  local out_file err_file wait_pid=""
  out_file="$(mktemp -t lk-wait-init-out-XXXXXX)"
  err_file="$(mktemp -t lk-wait-init-err-XXXXXX)"
  dc wait init >"${out_file}" 2>"${err_file}" &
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
    rm -f "${out_file}" "${err_file}"
    _dump_init_failure_logs
    die "阶段 wait_init_ok 超时（${timeout_sec}s），已终止等待进程；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi

  if wait "${wait_pid}"; then
    wait_rc=0
  else
    wait_rc=$?
  fi
  local wait_out="" wait_err=""
  if [[ -f "${out_file}" ]]; then
    wait_out="$(head -c 512 "${out_file}" | tr '\n' ' ' | _redact_sensitive_output)"
    rm -f "${out_file}"
  fi
  if [[ -f "${err_file}" ]]; then
    wait_err="$(head -c 512 "${err_file}" | tr '\n' ' ' | _redact_sensitive_output)"
    rm -f "${err_file}"
  fi

  # 兼容 Docker Compose v5：wait 可能返回容器退出码且 stderr 为空，先用 docker inspect 核实真实状态与退出码
  local cid="" status="" exit_code=""
  cid="$(dc ps -a -q init | head -n1 || true)"
  if [[ -n "${cid}" ]]; then
    status="$(docker inspect --format '{{.State.Status}}|{{.State.ExitCode}}' "${cid}" 2>/dev/null || true)"
    exit_code="${status##*|}"
    if [[ "${status%%|*}" == "exited" && "${exit_code}" == "0" ]]; then
      info "init 容器已完成（ExitCode=0）"
      return 0
    fi
    _dump_init_failure_logs
    if (( wait_rc != 0 )); then
      die "阶段 wait_init_ok 检测到 init 容器未成功退出（状态=${status:-unknown}，wait_exit=${wait_rc}${wait_err:+，stderr=${wait_err}}${wait_out:+，stdout=${wait_out}}，超时限制=${timeout_sec}s）；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
    fi
    die "阶段 wait_init_ok 检测到 init 容器未成功退出（状态=${status:-unknown}，超时限制=${timeout_sec}s）；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi

  _dump_init_failure_logs
  if (( wait_rc != 0 )); then
    die "阶段 wait_init_ok 执行 wait 命令失败（exit=${wait_rc}${wait_err:+，原因=${wait_err}}${wait_out:+，stdout=${wait_out}}）；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
  fi
  die "阶段 wait_init_ok 未找到 init 容器，无法确认数据库初始化与静态站渲染是否成功；已保留现有数据卷，中止后续切换。排查命令：./docker-ctl.sh logs init && ./docker-ctl.sh status"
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

# 已验证的数据库向后兼容回滚窗口清单（每项格式：from:to:说明）。
# 仅收录经人工核验为纯增量/可空或带默认值且旧版本无破坏性读写的迁移；
# 可通过环境变量 ROLLBACK_COMPAT_WINDOWS="16:15,15:13" 或同目录 rollback-compat.list 扩展。
# 注：011/012 暂不纳入默认自动窗口以保持历史 PR#17 R2 越窗拦截回归一致；核验后可按需显式扩展。
DEFAULT_ROLLBACK_COMPAT_WINDOWS=(
  "10:9:010 仅新增可空/默认值列与独立表 plan_intents"
  "13:12:013 仅在 tickets 新增可空生命周期列与部分索引"
  "14:13:014 新增扩展列/独立表与 trg_invoices_assign_invoice_no 默认触发器"
  "15:14:015 仅在 refunds/billing_checkout_sessions 新增默认值或可空列"
)

_lookup_rollback_compat_window() {
  local cur_schema="$1" img_schema="$2"
  ROLLBACK_COMPAT_REASON=""
  ROLLBACK_COMPAT_WINDOWS_SUMMARY=""

  local -a entries=()
  local item pair reason from_v to_v
  for item in "${DEFAULT_ROLLBACK_COMPAT_WINDOWS[@]}"; do
    pair="${item%%:*}:$(printf '%s' "${item#*:}" | cut -d: -f1)"
    reason="$(printf '%s' "${item}" | cut -d: -f3-)"
    entries+=("${pair}:${reason}")
  done

  local compat_file="${ROLLBACK_COMPAT_FILE:-${SCRIPT_DIR}/rollback-compat.list}"
  if [[ -f "${compat_file}" ]]; then
    local raw line spec note
    while IFS= read -r raw || [[ -n "${raw}" ]]; do
      line="${raw%$'\r'}"
      line="${line#"${line%%[![:space:]]*}"}"
      [[ -z "${line}" || "${line}" == \#* ]] && continue
      spec="${line%%#*}"
      note=""
      if [[ "${line}" == *#* ]]; then
        note="${line#*#}"
        note="${note#"${note%%[![:space:]]*}"}"
        note="${note%"${note##*[![:space:]]}"}"
      fi
      spec="${spec%"${spec##*[![:space:]]}"}"
      spec="${spec//->/:}"
      if ! [[ "${spec}" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]; then
        die "rollback-compat.list 含非法窗口格式：${raw}（要求 from:to 或 from->to）"
      fi
      from_v="${spec%%:*}"; to_v="${spec#*:}"
      if (( 10#${from_v} <= 10#${to_v} )); then
        die "rollback-compat.list 窗口方向非法：${spec}（要求 from > to）"
      fi
      entries+=("${from_v}:${to_v}:${note:-自定义兼容窗口配置（rollback-compat.list）}")
    done < "${compat_file}"
  fi

  if [[ -n "${ROLLBACK_COMPAT_WINDOWS:-}" ]]; then
    local normalized="${ROLLBACK_COMPAT_WINDOWS//,/ }" tok
    for tok in ${normalized}; do
      spec="${tok//->/:}"
      if ! [[ "${spec}" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]; then
        die "ROLLBACK_COMPAT_WINDOWS 含非法窗口格式：${tok}（要求 from:to 或 from->to，逗号或空格分隔）"
      fi
      from_v="${spec%%:*}"; to_v="${spec#*:}"
      if (( 10#${from_v} <= 10#${to_v} )); then
        die "ROLLBACK_COMPAT_WINDOWS 窗口方向非法：${spec}（要求 from > to）"
      fi
      entries+=("${from_v}:${to_v}:显式环境变量 ROLLBACK_COMPAT_WINDOWS 授权")
    done
  fi

  local matched=1
  for item in "${entries[@]}"; do
    from_v="${item%%:*}"
    to_v="$(printf '%s' "${item#*:}" | cut -d: -f1)"
    reason="$(printf '%s' "${item}" | cut -d: -f3-)"
    if [[ -n "${ROLLBACK_COMPAT_WINDOWS_SUMMARY}" ]]; then
      ROLLBACK_COMPAT_WINDOWS_SUMMARY+="、"
    fi
    ROLLBACK_COMPAT_WINDOWS_SUMMARY+="v${from_v} -> v${to_v}"
    if (( 10#${cur_schema} == 10#${from_v} && 10#${img_schema} == 10#${to_v} )); then
      ROLLBACK_COMPAT_REASON="${reason}"
      matched=0
    fi
  done
  return "${matched}"
}

# 回滚前置兼容性检查（切换任何配置/容器前执行）：
# 1. 目标镜像已加载且可读取真实版本与期望 Schema
# 2. 查询当前数据库实际 goose_db_version
# 3. 核验是否同版本或命中已验证/显式配置的向后兼容窗口
check_rollback_compatibility() {
  local old_image="${1:-}"
  [[ -n "${old_image}" ]] || die "请指定要回滚的历史镜像标签"

  ROLLBACK_TARGET_VERSION=""
  ROLLBACK_TARGET_SCHEMA=""

  if ! docker image inspect "${old_image}" >/dev/null 2>&1; then
    die "回滚目标镜像尚未在本地 Docker 加载：${old_image}（请先通过 docker load 导入历史镜像后再执行回滚）"
  fi

  local ver_out=""
  ver_out="$(MSYS_NO_PATHCONV=1 docker run --rm "${old_image}" cli version 2>/dev/null || true)"
  if [[ -z "${ver_out}" ]]; then
    ver_out="$(MSYS_NO_PATHCONV=1 docker run --rm --entrypoint /app/bin/linketic-cli "${old_image}" version 2>/dev/null || true)"
  fi
  if [[ -z "${ver_out}" ]]; then
    die "无法从目标镜像 ${old_image} 读取版本与期望 Schema（linketic-cli version 执行失败），已中止回滚"
  fi

  local img_ver img_schema
  img_ver="$(printf '%s\n' "${ver_out}" | sed -nE 's/^Linketic[[:space:]]+v?([0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?).*/\1/p' | head -n1)"
  img_schema="$(printf '%s\n' "${ver_out}" | sed -nE 's/^.*Schema:[[:space:]]*v?([0-9]+).*$/\1/p' | head -n1)"

  if [[ -z "${img_ver}" ]]; then
    die "无法解析目标镜像 ${old_image} 的语义化版本号，已中止回滚"
  fi
  if ! [[ "${img_schema}" =~ ^[0-9]+$ ]]; then
    die "无法解析目标镜像 ${old_image} 的期望 Schema 版本号，已中止回滚"
  fi
  ROLLBACK_TARGET_VERSION="${img_ver}"
  ROLLBACK_TARGET_SCHEMA="${img_schema}"

  resolve_effective_db_target
  local cur_schema_raw="" q_rc=0
  local query_sql="SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = true;"
  if [[ "${DB_TARGET_MODE}" == "builtin" ]]; then
    local db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
    cur_schema_raw="$(dc exec -T postgres psql -U "${db_user}" -d "${DB_TARGET_DB}" -v ON_ERROR_STOP=1 -t -A -c "${query_sql}" 2>/dev/null)" || q_rc=$?
  else
    if ! setup_pg_env_from_dsn "${DB_TARGET_DSN}"; then
      die "无法解析外接数据库连接信息以核验 goose_db_version（已脱敏），已中止回滚"
    fi
    if command -v psql >/dev/null 2>&1; then
      cur_schema_raw="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "${query_sql}" 2>/dev/null)" || q_rc=$?
    elif command -v docker >/dev/null 2>&1; then
      local pgpass_mount="${TEMP_PGPASS}"
      if command -v cygpath >/dev/null 2>&1; then
        pgpass_mount="$(cygpath -m "${TEMP_PGPASS}")"
      fi
      cur_schema_raw="$(MSYS_NO_PATHCONV=1 docker run --rm --network "${DOCKER_BACKUP_NETWORK:-host}" \
        -v "${pgpass_mount}:/tmp/pgpass.ro:ro" \
        -e "PGHOST=${PGHOST}" -e "PGPORT=${PGPORT}" -e "PGUSER=${PGUSER}" -e "PGDATABASE=${PGDATABASE}" \
        -e "PGPASSFILE=/tmp/pgpass" ${PGSSLMODE:+-e "PGSSLMODE=${PGSSLMODE}"} \
        "${PG_TOOL_IMAGE}" sh -eu -c 'umask 077; cp /tmp/pgpass.ro /tmp/pgpass; chmod 0600 /tmp/pgpass; exec psql -w -v ON_ERROR_STOP=1 -t -A -c "$1"' sh "${query_sql}" 2>/dev/null)" || q_rc=$?
    else
      cleanup_temp_pgpass
      die "缺少 psql 与 docker，无法查询外接库 goose_db_version，已中止回滚"
    fi
    cleanup_temp_pgpass
  fi

  local cur_schema
  cur_schema="$(printf '%s' "${cur_schema_raw}" | tr -d '[:space:]')"
  if (( q_rc != 0 )) || ! [[ "${cur_schema}" =~ ^[0-9]+$ ]]; then
    die "无法读取当前数据库实际 goose_db_version（target=${DB_TARGET_HOST}:${DB_TARGET_PORT}/${DB_TARGET_DB}，exit=${q_rc}），回滚前兼容性检查未通过，已中止切换"
  fi

  if (( 10#${cur_schema} == 10#${img_schema} )); then
    info "回滚兼容性检查通过：目标镜像=${old_image}（version=${img_ver}，期望 Schema=v${img_schema}），当前数据库 goose_db_version=v${cur_schema}"
    return 0
  fi

  # 动态核验已验证或显式配置的向后兼容窗口（避免硬编码单一 v10 -> v9）
  if _lookup_rollback_compat_window "${cur_schema}" "${img_schema}"; then
    info "回滚兼容性检查通过（命中已验证向后兼容窗口 v${cur_schema} -> v${img_schema}）：目标镜像=${old_image}（version=${img_ver}，期望 Schema=v${img_schema}），当前 DB=v${cur_schema}（${ROLLBACK_COMPAT_REASON}），允许无损回退且不执行破坏性 DDL"
    return 0
  fi

  if (( 10#${cur_schema} < 10#${img_schema} )); then
    cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝回滚：当前数据库 Schema（goose_db_version=v${cur_schema}）低于目标镜像 ${old_image}（version=${img_ver}，期望 Schema=v${img_schema}）！
  - rollback 不会运行 init 执行增量数据库迁移，直接切换至要求更高 Schema 的镜像会导致缺表/缺列或服务启动失败。
  - 已在改写 ${ENV_FILE} 与重建任何容器前中止操作；请先执行迁移/升级流程：
    ./docker-ctl.sh upgrade ${old_image}
EOF
    exit 1
  fi

  cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝回滚：当前数据库 Schema（goose_db_version=v${cur_schema}）超出目标镜像 ${old_image}（version=${img_ver}，期望 Schema=v${img_schema}）的安全向后兼容窗口！
  - 当前已验证安全向后兼容窗口覆盖：${ROLLBACK_COMPAT_WINDOWS_SUMMARY:-无}
  - 当前数据库 v${cur_schema} -> v${img_schema} 存在未知或未核验的 Schema 差异，直接回切应用镜像可能导致运行错误或数据损坏
  - 已在任何配置修改与容器切换前中止操作；如需降级，请先暂停写入、使用升级前经 verify-backup 核验的归档人工恢复数据库，再执行镜像切换（若已核验无破坏性 DDL，也可通过 ROLLBACK_COMPAT_WINDOWS="${cur_schema}:${img_schema}" 显式授权）
EOF
  exit 1
}

wait_stack_ready() {
  local expected_ver="${1:-}"
  local timeout_sec="${DOCKER_HEALTH_TIMEOUT_SEC:-120}"
  if ! [[ "${timeout_sec}" =~ ^[0-9]+$ ]] || [[ "${timeout_sec}" -le 0 ]]; then
    timeout_sec=120
  fi
  local app_origin app_origin_norm app_host short_host
  app_origin="$(read_env_val APP_ORIGIN)"
  app_origin_norm="${app_origin%/}"
  app_host="$(extract_host "${app_origin}")"
  short_host="$(extract_host "$(read_env_val SHORT_HOST)")"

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
  if [[ "${EFFECTIVE_GATEWAY_MODE:-}" == "tls" || "${USE_GATEWAY}" == "1" ]]; then
    tls_mode=1
  elif [[ -n "${pub_8443}" && "${pub_8080}" != "18088" ]]; then
    tls_mode=1
  fi

  local legacy_tls_eligible=0
  if (( tls_mode == 1 )) && [[ -n "${expected_ver}" ]] && semver_lt "${expected_ver}" "1.2.3"; then
    legacy_tls_eligible=1
  fi

  local probe_mode="proxy"
  local https_port="" connect_ip="" pub_port=""
  local -a tls_curl_opts=()
  if (( tls_mode == 1 )); then
    probe_mode="tls"
    https_port="${pub_8443:-}"
    if [[ -z "${https_port}" ]]; then
      https_port="${GATEWAY_HTTPS_PORT:-$(read_env_val GATEWAY_HTTPS_PORT 443)}"
    fi
    connect_ip="${GATEWAY_PROBE_CONNECT_IP:-$(read_env_val GATEWAY_PROBE_CONNECT_IP 127.0.0.1)}"

    local probe_cacert="${GATEWAY_PROBE_CACERT:-$(read_env_val GATEWAY_PROBE_CACERT)}"
    if [[ -n "${probe_cacert}" ]]; then
      if [[ ! -f "${probe_cacert}" || ! -r "${probe_cacert}" ]]; then
        printf '[docker-ctl][ERROR] GATEWAY_PROBE_CACERT 指定的 CA 证书文件不存在或不可读：%s\n' "${probe_cacert}" >&2
        return 1
      fi
      local cacert_arg="${probe_cacert}"
      if command -v cygpath >/dev/null 2>&1; then
        cacert_arg="$(cygpath -m "${probe_cacert}")"
      fi
      # 严格使用 --cacert 校验自定义 CA，严禁使用 -k / --insecure
      tls_curl_opts+=(--cacert "${cacert_arg}")
      # Windows Schannel curl 对无 CRL 的本地自签 CA 默认报吊销查询未知；证书链与主机名仍严格校验
      if curl --version 2>/dev/null | grep -qi 'Schannel'; then
        tls_curl_opts+=(--ssl-no-revoke)
      fi
    fi
  else
    pub_port="${pub_8080:-}"
    if [[ -z "${pub_port}" ]]; then
      pub_port="${GATEWAY_HTTP_PORT:-$(read_env_val GATEWAY_HTTP_PORT 18088)}"
    fi
  fi

  info "等待全部应用容器健康、网关就绪与目标版本校验（模式=${probe_mode}，预期版本=${expected_ver:-不校验}，最长 ${timeout_sec}s）..."
  local deadline=$((SECONDS + timeout_sec))
  local last_reason="等待容器启动"
  local verified_probe_mode="${probe_mode}"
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

    local use_legacy_tls_checks=0
    if (( all_ok == 1 )); then
      local gw_resp="" gw_rc=0 gw_code="" gw_body=""
      if (( tls_mode == 1 )); then
        gw_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          "${tls_curl_opts[@]}" \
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
        if [[ "${gw_code}" == "200" && "${gw_body}" == "ok" ]]; then
          verified_probe_mode="${probe_mode}"
        elif (( legacy_tls_eligible == 1 )) && [[ "${gw_code}" != 5* ]]; then
          # 目标版本 < 1.2.3 且处于 TLS 模式：绝不把 /_gw/healthz 的 SPA HTML 200 当作成功，
          # 而是切换为旧版专用 4 项严格 TLS 核验（/api/v1/meta JSON+deploy_mode、/runtime-config.js、short_host、业务容器健康）。
          use_legacy_tls_checks=1
          verified_probe_mode="tls-legacy"
        elif [[ "${gw_code}" != "200" ]]; then
          last_reason="网关 /_gw/healthz 返回非 200（HTTP ${gw_code}）"
          all_ok=0
        else
          last_reason="网关 /_gw/healthz 响应正文非精确 ok"
          all_ok=0
        fi
      fi
    fi

    if (( all_ok == 1 && use_legacy_tls_checks == 1 )); then
      # 旧版 (<1.2.3) 专用严格 TLS 核验 1：/api/v1/meta -> 200 + application/json + 精确 version + deploy_mode:docker
      cleanup_probe_temps
      PROBE_TMP_HDR="$(mktemp -t lk-probe-hdr-XXXXXX)"
      local lmeta_resp="" lmeta_rc=0 lmeta_code="" lmeta_body="" lmeta_ct=""
      lmeta_resp="$(curl --noproxy '*' -sS --max-time 3 -D "${PROBE_TMP_HDR}" -w $'\n%{http_code}' \
        "${tls_curl_opts[@]}" \
        --resolve "${app_host}:${https_port}:${connect_ip}" \
        "https://${app_host}:${https_port}/api/v1/meta" 2>/dev/null)" || lmeta_rc=$?
      if (( lmeta_rc != 0 )); then
        last_reason="旧版 TLS 探针读取 /api/v1/meta 失败（curl_rc=${lmeta_rc}）"
        all_ok=0
      elif [[ "${lmeta_resp}" != *$'\n'* ]]; then
        last_reason="旧版 TLS 探针 /api/v1/meta 响应格式异常"
        all_ok=0
      else
        lmeta_code="${lmeta_resp##*$'\n'}"
        lmeta_body="${lmeta_resp%$'\n'*}"
        lmeta_ct="$(grep -i '^content-type:' "${PROBE_TMP_HDR}" | tail -n1 | tr -d '\r' || true)"
        if [[ "${lmeta_code}" != "200" ]]; then
          last_reason="旧版 TLS 探针 /api/v1/meta 返回非 200（HTTP ${lmeta_code}）"
          all_ok=0
        elif ! printf '%s' "${lmeta_ct}" | grep -qi 'application/json'; then
          last_reason="旧版 TLS 探针 /api/v1/meta 响应 Content-Type 非 application/json（实际=${lmeta_ct:-none}）"
          all_ok=0
        elif ! printf '%s' "${lmeta_body}" | grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"${escaped_ver}\""; then
          local actual_ver
          actual_ver="$(printf '%s' "${lmeta_body}" | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n1 | cut -d'"' -f4 || echo 'unknown')"
          last_reason="旧版 TLS 探针 /api/v1/meta 版本不匹配（actual=${actual_ver}, expected=${expected_ver}）"
          all_ok=0
        elif ! printf '%s' "${lmeta_body}" | grep -qE '"deploy_mode"[[:space:]]*:[[:space:]]*"docker"'; then
          last_reason="旧版 TLS 探针 /api/v1/meta 缺少精确 deploy_mode=docker"
          all_ok=0
        fi
      fi
      cleanup_probe_temps

      # 旧版 (<1.2.3) 专用严格 TLS 核验 2：/runtime-config.js -> 200 + window.__LINKETIC_CONFIG__ + 预期 appOrigin
      if (( all_ok == 1 )); then
        local rc_resp="" rc_rc=0 rc_code="" rc_body=""
        rc_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          "${tls_curl_opts[@]}" \
          --resolve "${app_host}:${https_port}:${connect_ip}" \
          "https://${app_host}:${https_port}/runtime-config.js" 2>/dev/null)" || rc_rc=$?
        if (( rc_rc != 0 )); then
          last_reason="旧版 TLS 探针读取 /runtime-config.js 失败（curl_rc=${rc_rc}）"
          all_ok=0
        elif [[ "${rc_resp}" != *$'\n'* ]]; then
          last_reason="旧版 TLS 探针 /runtime-config.js 响应格式异常"
          all_ok=0
        else
          rc_code="${rc_resp##*$'\n'}"
          rc_body="${rc_resp%$'\n'*}"
          if [[ "${rc_code}" != "200" ]]; then
            last_reason="旧版 TLS 探针 /runtime-config.js 返回非 200（HTTP ${rc_code}）"
            all_ok=0
          elif [[ "${rc_body}" != *"window.__LINKETIC_CONFIG__"* ]]; then
            last_reason="旧版 TLS 探针 /runtime-config.js 缺少 window.__LINKETIC_CONFIG__"
            all_ok=0
          elif [[ -n "${app_origin_norm}" && "${rc_body}" != *"${app_origin_norm}"* ]]; then
            last_reason="旧版 TLS 探针 /runtime-config.js 未包含预期 appOrigin（${app_origin_norm}）"
            all_ok=0
          fi
        fi
      fi

      # 旧版 (<1.2.3) 专用严格 TLS 核验 3：short_host/_probe_not_found_linketic -> 非 5xx（如 404，验证边缘路由经 Caddy 正常）
      if (( all_ok == 1 )); then
        if [[ -z "${short_host}" ]]; then
          last_reason="旧版 TLS 探针缺少 SHORT_HOST 配置，无法验证边缘路由"
          all_ok=0
        else
          local edge_code="" edge_rc=0
          edge_code="$(curl --noproxy '*' -sS --max-time 3 -o /dev/null -w '%{http_code}' \
            "${tls_curl_opts[@]}" \
            --resolve "${short_host}:${https_port}:${connect_ip}" \
            "https://${short_host}:${https_port}/_probe_not_found_linketic" 2>/dev/null)" || edge_rc=$?
          if (( edge_rc != 0 )); then
            last_reason="旧版 TLS 探针访问边缘短链域失败（https://${short_host}:${https_port}/_probe_not_found_linketic，curl_rc=${edge_rc}）"
            all_ok=0
          elif ! [[ "${edge_code}" =~ ^[0-9]{3}$ ]] || (( 10#${edge_code} < 200 || 10#${edge_code} >= 500 )); then
            last_reason="旧版 TLS 探针访问边缘短链域返回异常状态码（HTTP ${edge_code:-000}，预期非 5xx 如 404）"
            all_ok=0
          fi
        fi
      fi
    elif (( all_ok == 1 )); then
      local meta_resp="" meta_rc=0 meta_code="" meta_body=""
      if (( tls_mode == 1 )); then
        meta_resp="$(curl --noproxy '*' -sS --max-time 3 -w $'\n%{http_code}' \
          "${tls_curl_opts[@]}" \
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
      info "全部服务健康、网关就绪且版本核验通过（mode=${verified_probe_mode}，version=${expected_ver:-ok}）"
      return 0
    fi
    sleep 2
  done

  printf '[docker-ctl][ERROR] 等待服务就绪超时（%ss，mode=%s）：%s\n' "${timeout_sec}" "${verified_probe_mode}" "${last_reason}" >&2
  return 1
}

cmd_help() {
  cat <<'EOF'
Linketic Docker 运维工具 (docker-ctl.sh)

用法：./docker-ctl.sh <命令> [参数]

常用命令：
  check                 检查 Docker、Compose 版本、.env 防坑项、网关模式一致性与编排语法（静默不回显密钥）
  init-env [选项]       一键生成 0600 .env（自动填域名、7 组强随机密钥并同步全部连接串）
                        选项：--domain <主域名>  --region <global|cn>  --gateway <internal|tls>  --force
  gen-secrets           输出随机密钥片段（需人工写入 .env）
  up                    启动全部服务（自动遵循或持久化 GATEWAY_MODE，先执行幂等 init，再拉起应用与网关）
  stop                  停止服务（保留全部数据卷）
  restart [服务名]      重启全部或指定服务
  status                查看服务运行状态与健康检查
  resources             只读诊断宿主机硬件规格、当前容器实时占用、生效的 PG 参数与资源覆写项（不回显密钥）
  logs [服务名]         查看最近 100 行日志（自动脱敏常见 DSN/密码片段）
  version               查看当前运行镜像的版本信息
  admin-init            交互式创建首位超级管理员账户（无默认密码，二次拒绝）
  admin-recover         受审计恢复超级管理员访问
  apply-domain          重新渲染三端静态站点并重建全部消费域名的业务服务（不重置数据，自动保持网关模式）
  backup [输出目录]     备份 PostgreSQL（自动识别内置/外接库，原子临时文件无覆盖发布并校验 SHA-256）
  check-empty-db        核验内置 PostgreSQL 目标库的 public 表数严格为 0（外接库拒绝并打印手工 SQL 指引）
  verify-backup <文件> [--sha256 <64位hex>] [--standalone]
                        强校验 .dump 备份归档、配套 .meta.json、SHA-256 与目标库名（不可传目录）
  restore <文件> [--sha256 <64位hex>] [--allow-source <host:port>] [--require-empty]
                        先强校验归档与来源再恢复到内置库（需 CONFIRM_RESTORE=YES；--require-empty 要求目标库表数为 0；外接库强制拒绝并输出 0600 PGPASSFILE 步骤）
  verify-release-files --version <ver> (--dir <dir> | --bundle <f> --images <f> --checksums <f>)
                        严格核验双发布归档（bundle + images）的唯一 SHA256SUMS 条目、实测摘要与 bundle 安全（零改动运行态）
  upgrade <新镜像标签> [--external-backup <已核验备份文件>] [--sha256 <64位hex>] [--allow-source <host:port>] [--skip-schema-check]
                        先预检 Schema 防降级再备份（或强校验外部备份与来源），随后切换镜像、等待 init 与健康/版本校验
  upgrade-local --version <ver> (--dir <dir> | --bundle <f> --images <f> --checksums <f>) [--external-backup <dump>] [--sha256 <hex>] [--allow-source <host:port>] [--skip-schema-check]
                        离线发布包全流程升级：先双文件严格校验，再备份 .env 与 DB、安全同步受管文件、加载镜像、校验版本与 Schema 防降级并平滑切换
  rollback <旧镜像标签> 先做镜像与 DB Schema 有方向兼容性前置检查（仅同版或 v10->v9），再回切并等待严格健康与版本校验（不删卷）
  release-gate          执行发布门禁校验（区分工程可安装/测试服可用/生产开放）

环境变量：
  ENV_FILE=/path/to/.env           指定配置文件（默认同目录 .env）
  COMPOSE_FILE=/path/to/yml        指定编排文件（默认同目录 docker-compose.yml）
  USE_GATEWAY=1                    显式指定自带 Caddy 80/443 HTTPS（仅无面板 Linux；首次 up 或旧版 TLS 对齐自动备份并写回 GATEWAY_MODE=tls）
  ALLOW_GATEWAY_MODE_SWITCH=YES    显式授权通过 up/apply-domain 切换网关模式并同步更新 .env（restart 严禁切换）
  GATEWAY_PROBE_CACERT=/path/ca.crt 指定 TLS 探针信任的自签 CA 证书（严格校验证书，绝不使用 -k）
  EXPECTED_SHA256=<64位hex>        供无配套 .meta.json 归档进行独立 SHA-256 核验
  ALLOW_BACKUP_SOURCE=<host:port>  代理别名/迁机场景精确声明归档来源（兼容 IPv6 <[host]:port>，仍强检 mode/database/file/sha256）
  ALLOW_BACKUP_SOURCE_MISMATCH=YES 人工核验后放行备份来源主机/端口差异（打印警告，仍强检 mode/database/file/sha256）
  ALLOW_UNVERIFIED_ARCHIVE=YES     已人工核验无清单归档后显式放行 restore/upgrade（默认拒绝）
  BACKUP_DIR=/path/to/backups      指定备份目录（默认 ./backups）
  DOCKER_HEALTH_TIMEOUT_SEC=120    升级/回滚健康与版本校验超时时间（秒）
  DOCKER_BACKUP_NETWORK=host       外接库使用临时容器执行 pg_dump/psql 时的 Docker 网络
EOF
}

cmd_init_env() {
  local domain=""
  local region="global"
  local gateway_mode="internal"
  local force=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain) domain="${2:-}"; shift 2 ;;
      --domain=*) domain="${1#*=}"; shift ;;
      --region) region="${2:-}"; shift 2 ;;
      --region=*) region="${1#*=}"; shift ;;
      --gateway) gateway_mode="${2:-}"; shift 2 ;;
      --gateway=*) gateway_mode="${1#*=}"; shift ;;
      --force) force=1; shift ;;
      *) die "未知参数：$1（用法：./docker-ctl.sh init-env --domain example.com [--region global|cn] [--gateway internal|tls] [--force]）" ;;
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
  # 严格归一化：先去空白与转小写，再剥协议、path/query/frag、userinfo@、端口、尾点与前导 www.
  domain="${domain%$'\r'}"
  domain="${domain#"${domain%%[![:space:]]*}"}"
  domain="${domain%"${domain##*[![:space:]]}"}"
  domain="$(printf '%s' "${domain}" | tr '[:upper:]' '[:lower:]')"
  domain="${domain#https://}"
  domain="${domain#http://}"
  domain="${domain%%/*}"
  domain="${domain%%\?*}"
  domain="${domain%%#*}"
  if [[ "${domain}" == *@* ]]; then
    domain="${domain##*@}"
  fi
  if [[ "${domain}" == \[*\]* ]]; then
    die "域名格式无效：${domain}（不支持 IPv6 字面量，示例：example.com）"
  fi
  domain="${domain%%:*}"
  while [[ "${domain}" == *. ]]; do
    domain="${domain%.}"
  done
  domain="${domain#www.}"
  gateway_mode="$(printf '%s' "${gateway_mode}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  [[ -n "${domain}" && "${domain}" == *.* && "${domain}" != *".."* && "${domain}" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "域名格式无效：${domain}（示例：example.com）"
  if [[ "${domain}" == "localhost" || "${domain}" == *.localhost || "${domain}" == "0.0.0.0" || "${domain}" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    die "主域名不可使用 localhost 或纯 IP 地址：${domain}（请传入真实公网域名，示例：example.com）"
  fi
  [[ "${region}" == "global" || "${region}" == "cn" ]] || die "不支持的 --region=${region}（仅允许 global 或 cn）"
  [[ "${gateway_mode}" == "internal" || "${gateway_mode}" == "tls" ]] || die "不支持的 --gateway=${gateway_mode}（仅允许 internal 或 tls）"
  if [[ "${gateway_mode}" == "tls" && ! -f "${SCRIPT_DIR}/docker-compose.gateway.yml" ]]; then
    die "当前部署目录（${SCRIPT_DIR}）缺少 docker-compose.gateway.yml，不支持 --gateway tls（仅无面板 Linux 路线支持自带 Caddy TLS 网关）"
  fi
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
  pg_user="$(tr -d '\r' < "${tmpl}" | grep -E '^POSTGRES_USER=' | tail -n 1 | cut -d= -f2- || echo linketic)"
  pg_db="$(tr -d '\r' < "${tmpl}" | grep -E '^POSTGRES_DB=' | tail -n 1 | cut -d= -f2- || echo linketic_prod)"
  ch_user="$(tr -d '\r' < "${tmpl}" | grep -E '^CLICKHOUSE_USER=' | tail -n 1 | cut -d= -f2- || echo linketic)"
  ch_db="$(tr -d '\r' < "${tmpl}" | grep -E '^CLICKHOUSE_DB=' | tail -n 1 | cut -d= -f2- || echo linketic_analytics)"
  mn_user="$(tr -d '\r' < "${tmpl}" | grep -E '^MINIO_ROOT_USER=' | tail -n 1 | cut -d= -f2- || echo linketic_s3_admin)"

  # 跨平台 awk + ENVIRON 替换（兼容 GNU/BSD，完全免疫 &、|、\ 特殊字符，同步替换 MAIL_FROM/SUPPORT_EMAIL/ABUSE_EMAIL）
  local tmp_env="${ENV_FILE}.tmp.$$"
  LK_DOMAIN="${domain}" \
  LK_REGION="${region}" \
  LK_GW="${gateway_mode}" \
  LK_SS="${ss}" LK_FEK="${fek}" LK_ADK="${adk}" \
  LK_PG_USER="${pg_user}" LK_PG_DB="${pg_db}" LK_PG_PW="${pg_pw}" \
  LK_RD_PW="${rd_pw}" \
  LK_CH_USER="${ch_user}" LK_CH_DB="${ch_db}" LK_CH_PW="${ch_pw}" \
  LK_MN_USER="${mn_user}" LK_MN_PW="${mn_pw}" \
  awk '
    BEGIN {
      has_gw = 0
      d = ENVIRON["LK_DOMAIN"]
    }
    {
      sub(/\r$/, "")
      if ($0 ~ /^GATEWAY_MODE=/) { print "GATEWAY_MODE=" ENVIRON["LK_GW"]; has_gw = 1; next }
      if ($0 ~ /^REGION=/) { print "REGION=" ENVIRON["LK_REGION"]; next }
      if ($0 ~ /^WEB_ORIGIN=/) { print "WEB_ORIGIN=https://www." d; next }
      if ($0 ~ /^APP_ORIGIN=/) { print "APP_ORIGIN=https://app." d; next }
      if ($0 ~ /^STAFF_ORIGIN=/) { print "STAFF_ORIGIN=https://admin." d; next }
      if ($0 ~ /^SHORT_HOST=/) { print "SHORT_HOST=s." d; next }
      if ($0 ~ /^FILE_HOST=/) { print "FILE_HOST=f." d; next }
      if ($0 ~ /^SAAS_TARGET=/) { print "SAAS_TARGET=s." d; next }
      if ($0 ~ /^S3_PUBLIC_HOST=/) { print "S3_PUBLIC_HOST=s3." d; next }
      if ($0 ~ /^S3_PUBLIC_ENDPOINT=/) { print "S3_PUBLIC_ENDPOINT=https://s3." d; next }
      if ($0 ~ /^TRUSTED_PROXY_CIDRS=/) { print "TRUSTED_PROXY_CIDRS=127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"; next }
      if ($0 ~ /^CADDY_ASK_ALLOWED_CIDRS=/) { print "CADDY_ASK_ALLOWED_CIDRS=127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"; next }
      if ($0 ~ /^MAIL_FROM=.*@example\.com$/) { print substr($0, 1, length($0) - 12) "@" d; next }
      if ($0 ~ /^SUPPORT_EMAIL=.*@example\.com$/) { print substr($0, 1, length($0) - 12) "@" d; next }
      if ($0 ~ /^ABUSE_EMAIL=.*@example\.com$/) { print substr($0, 1, length($0) - 12) "@" d; next }
      if ($0 ~ /^SESSION_SECRET=/) { print "SESSION_SECRET=" ENVIRON["LK_SS"]; next }
      if ($0 ~ /^FIELD_ENCRYPTION_KEY=/) { print "FIELD_ENCRYPTION_KEY=" ENVIRON["LK_FEK"]; next }
      if ($0 ~ /^ANALYTICS_DAILY_KEY=/) { print "ANALYTICS_DAILY_KEY=" ENVIRON["LK_ADK"]; next }
      if ($0 ~ /^POSTGRES_PASSWORD=/) { print "POSTGRES_PASSWORD=" ENVIRON["LK_PG_PW"]; next }
      if ($0 ~ /^POSTGRES_DSN=/) { print "POSTGRES_DSN=postgres://" ENVIRON["LK_PG_USER"] ":" ENVIRON["LK_PG_PW"] "@postgres:5432/" ENVIRON["LK_PG_DB"] "?sslmode=disable"; next }
      if ($0 ~ /^REDIS_PASSWORD=/) { print "REDIS_PASSWORD=" ENVIRON["LK_RD_PW"]; next }
      if ($0 ~ /^REDIS_URL=/) { print "REDIS_URL=redis://:" ENVIRON["LK_RD_PW"] "@redis:6379/0"; next }
      if ($0 ~ /^CLICKHOUSE_PASSWORD=/) { print "CLICKHOUSE_PASSWORD=" ENVIRON["LK_CH_PW"]; next }
      if ($0 ~ /^CLICKHOUSE_DSN=/) { print "CLICKHOUSE_DSN=http://" ENVIRON["LK_CH_USER"] ":" ENVIRON["LK_CH_PW"] "@clickhouse:8123/" ENVIRON["LK_CH_DB"]; next }
      if ($0 ~ /^MINIO_ROOT_PASSWORD=/) { print "MINIO_ROOT_PASSWORD=" ENVIRON["LK_MN_PW"]; next }
      if ($0 ~ /^S3_ACCESS_KEY_ID=/) { print "S3_ACCESS_KEY_ID=" ENVIRON["LK_MN_USER"]; next }
      if ($0 ~ /^S3_SECRET_ACCESS_KEY=/) { print "S3_SECRET_ACCESS_KEY=" ENVIRON["LK_MN_PW"]; next }
      print
    }
    END {
      if (!has_gw) {
        print "GATEWAY_MODE=" ENVIRON["LK_GW"]
      }
    }
  ' "${tmpl}" > "${tmp_env}"
  chmod 600 "${tmp_env}"
  mv -f "${tmp_env}" "${ENV_FILE}"
  info "已生成 ${ENV_FILE}（权限 0600，主域名=${domain}，区域=${region}，网关模式=${gateway_mode}，未回显任何密钥）"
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
  resolve_gateway_mode "check"
  # 静默防坑校验（绝不回显任何敏感值）
  if LC_ALL=C grep -q $'\r' "${ENV_FILE}"; then
    die "${ENV_FILE} 含 Windows 换行符 (CRLF)，请执行 sed -i 's/\\r$//' ${ENV_FILE} 修复"
  fi
  warn_env_dollar_interpolation
  local profiles_raw req_pg_pw=1 req_mn_pw=1
  profiles_raw="$(read_env_val COMPOSE_PROFILES)"
  # bt / 1panel 单文件编排不含 COMPOSE_PROFILES，按内置组件校验；linux 若显式配置了 COMPOSE_PROFILES 则按实际启用组件校验
  if [[ -n "${profiles_raw}" ]]; then
    if [[ ",${profiles_raw}," != *",builtin-postgres,"* ]]; then
      req_pg_pw=0
    fi
    if [[ ",${profiles_raw}," != *",builtin-storage,"* ]]; then
      req_mn_pw=0
    fi
  fi
  local -a required_keys=(SESSION_SECRET FIELD_ENCRYPTION_KEY ANALYTICS_DAILY_KEY)
  (( req_pg_pw == 1 )) && required_keys+=(POSTGRES_PASSWORD)
  (( req_mn_pw == 1 )) && required_keys+=(MINIO_ROOT_PASSWORD)
  for k in "${required_keys[@]}"; do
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
  if [[ -n "${rd_pw}" ]]; then
    local rd_has_pw=0 rd_ui=""
    if [[ "${rd_url}" =~ ^[Rr][Ee][Dd][Ii][Ss][Ss]?://([^@/]+)@ ]]; then
      rd_ui="${BASH_REMATCH[1]}"
      if [[ "${rd_ui}" == *:* ]]; then
        [[ -n "${rd_ui#*:}" ]] && rd_has_pw=1
      elif [[ -n "${rd_ui}" ]]; then
        rd_has_pw=1
      fi
    fi
    if (( rd_has_pw == 0 )); then
      die "${ENV_FILE} 已设置 REDIS_PASSWORD，但 REDIS_URL 未携带非空密码认证！请改为 redis://:<密码>@redis:6379/0（否则 core-api/worker 会报 redis_connect_failed）"
    fi
  fi
  local ek ev ev_lower
  for ek in MAIL_FROM SUPPORT_EMAIL ABUSE_EMAIL; do
    ev="$(read_env_val "${ek}")"
    ev_lower="$(printf '%s' "${ev}" | tr '[:upper:]' '[:lower:]')"
    if [[ "${ev_lower}" == *"@example.com" || "${ev_lower}" == *"@example.com>" ]]; then
      warn "检测到 ${ENV_FILE} 中 ${ek} 仍为旧版默认占位域 @example.com；运行期将按 WEB_ORIGIN 主域临时兼容派生，建议尽快在 .env 中改为真实可用邮箱。"
    fi
  done
  local app_origin s3_ep s3_ep_lower s3_pub_ep s3_pub_host
  app_origin="$(read_env_val APP_ORIGIN)"
  s3_ep="$(read_env_val S3_ENDPOINT)"
  s3_ep_lower="$(printf '%s' "${s3_ep}" | tr '[:upper:]' '[:lower:]')"
  s3_pub_ep="$(read_env_val S3_PUBLIC_ENDPOINT)"
  s3_pub_host="$(read_env_val S3_PUBLIC_HOST)"
  if [[ "${app_origin}" == https://* && "${s3_ep_lower}" == http://*minio* ]]; then
    if [[ -z "${s3_pub_ep}" ]]; then
      if [[ -n "${s3_pub_host}" ]]; then
        warn "检测到 APP_ORIGIN 为 HTTPS 且使用内置 MinIO（${s3_ep}），当前未显式设置 S3_PUBLIC_ENDPOINT（系统将按 S3_PUBLIC_HOST=${s3_pub_host} 派生 https://${s3_pub_host}）；建议在 ${ENV_FILE} 中显式补充 S3_PUBLIC_ENDPOINT=https://${s3_pub_host}，并为 ${s3_pub_host} 配置 DNS 与 HTTPS 反向代理。"
      else
        warn "检测到 APP_ORIGIN 为 HTTPS 且使用内置 MinIO（${s3_ep}），但未配置 S3_PUBLIC_ENDPOINT（且 S3_PUBLIC_HOST 为空）！浏览器 HTTPS 页面直传内网 HTTP 地址将触发 Mixed Content 导致文件无法上传；请在 ${ENV_FILE} 补充 S3_PUBLIC_HOST=s3.<主域> 与 S3_PUBLIC_ENDPOINT=https://s3.<主域>，并在 DNS 与面板中为 s3.<主域> 配置 HTTPS 反代。"
      fi
    elif [[ "${s3_pub_ep}" != https://* ]]; then
      warn "检测到 APP_ORIGIN 为 HTTPS，但 S3_PUBLIC_ENDPOINT=${s3_pub_ep} 不是 https:// 地址！浏览器直传文件将被拦截（Mixed Content），请改为 https://s3.<主域>。"
    fi
  fi
  # 静默校验，严禁将展开后含秘密的配置打印到终端或日志
  dc config -q
  info "编排文件与环境变量静默校验通过（网关模式=${EFFECTIVE_GATEWAY_MODE}，未回显任何密钥）"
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
  resolve_gateway_mode "up"
  local env_bak=""
  if (( GATEWAY_MODE_NEEDS_PERSIST == 1 )); then
    env_bak="$(create_env_backup "up")"
    update_env_key "GATEWAY_MODE" "${EFFECTIVE_GATEWAY_MODE}"
    info "已保存 0600 备份 ${env_bak} 并将 GATEWAY_MODE=${EFFECTIVE_GATEWAY_MODE} 写入 ${ENV_FILE}（权限 0600）"
    GATEWAY_MODE_NEEDS_PERSIST=0
  fi

  if ! dc config -q; then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "编排配置校验失败（dc config -q），已自动还原 ${ENV_FILE}（GATEWAY_MODE 未变更）"
    fi
    die "编排配置校验失败（dc config -q）"
  fi

  info "正在启动 Linketic 服务（网关模式=${EFFECTIVE_GATEWAY_MODE}）..."
  if ! dc up -d --remove-orphans; then
    _dump_init_failure_logs
    _dump_unhealthy_container_logs
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "启动服务失败（dc up -d），已自动还原 ${ENV_FILE}（避免配置与运行态分离）"
    fi
    die "启动服务失败（dc up -d）"
  fi

  if (( GATEWAY_MODE_IS_SWITCH == 1 )); then
    info "检测到网关模式切换（目标=${EFFECTIVE_GATEWAY_MODE}），正在强制重建 gateway 容器以应用端口与挂载变更..."
    if ! dc up -d --force-recreate --no-deps gateway; then
      if [[ -n "${env_bak}" ]]; then
        restore_env_backup "${env_bak}"
        die "网关模式切换后重建 gateway 失败，已自动还原 ${ENV_FILE}（避免配置与运行态分离）"
      fi
      die "网关模式切换后重建 gateway 失败"
    fi
  fi

  if [[ -n "${env_bak}" ]]; then
    rm -f "${env_bak}"
  fi
  info "已触发启动；请运行 ./docker-ctl.sh status 查看健康状态"
}

cmd_stop() {
  check_env
  info "正在停止服务（保留全部数据卷）..."
  dc stop
}

cmd_restart() {
  check_env
  resolve_gateway_mode "restart"
  dc restart "$@"
}

cmd_status() {
  check_env
  resolve_gateway_mode "status"
  dc ps -a
}

cmd_resources() {
  check_env
  resolve_gateway_mode "status"

  local info_raw host_cpus host_mem_bytes host_mem_gib host_mem_mib
  info_raw="$(docker info --format '{{.NCPU}}|{{.MemTotal}}' 2>/dev/null || true)"
  host_cpus="${info_raw%%|*}"
  host_mem_bytes="${info_raw#*|}"
  if [[ "${host_cpus}" =~ ^[0-9]+$ && "${host_mem_bytes}" =~ ^[0-9]+$ && "${host_mem_bytes}" -gt 0 ]]; then
    host_mem_mib=$((host_mem_bytes / 1048576))
    host_mem_gib="$(awk -v b="${host_mem_bytes}" 'BEGIN { printf "%.2f", b / 1073741824 }')"
    info "宿主机 Docker 真实硬件规格：${host_cpus} 核 / ${host_mem_gib} GiB (${host_mem_mib} MiB)"
  else
    info "宿主机 Docker 真实硬件规格：暂不可读"
  fi

  local -a override_keys=(
    POSTGRES_MEM_LIMIT POSTGRES_SHM_SIZE
    POSTGRES_SHARED_BUFFERS POSTGRES_WORK_MEM POSTGRES_MAINTENANCE_WORK_MEM
    POSTGRES_EFFECTIVE_CACHE_SIZE POSTGRES_MAX_CONNECTIONS
    POSTGRES_MAX_WORKER_PROCESSES POSTGRES_MAX_PARALLEL_WORKERS
    POSTGRES_MAX_PARALLEL_WORKERS_PER_GATHER POSTGRES_POOL_MAX_CONNS
    REDIS_MEM_LIMIT REDIS_MAXMEMORY
    CLICKHOUSE_MEM_LIMIT CLICKHOUSE_MAX_SERVER_MEMORY_USAGE
    CLICKHOUSE_MAX_SERVER_MEMORY_USAGE_TO_RAM_RATIO
    CLICKHOUSE_MARK_CACHE_SIZE CLICKHOUSE_UNCOMPRESSED_CACHE_SIZE
    CLICKHOUSE_MAX_CONCURRENT_QUERIES CLICKHOUSE_BACKGROUND_POOL_SIZE
    MINIO_MEM_LIMIT MINIO_GOMEMLIMIT MINIO_API_REQUESTS_MAX INIT_MEM_LIMIT
    CORE_API_MEM_LIMIT CORE_API_GOMEMLIMIT
    EDGE_ROUTER_MEM_LIMIT EDGE_ROUTER_GOMEMLIMIT
    WORKER_MEM_LIMIT WORKER_GOMEMLIMIT
    ANALYTICS_WORKER_MEM_LIMIT ANALYTICS_WORKER_GOMEMLIMIT
    GATEWAY_MEM_LIMIT GATEWAY_GOMEMLIMIT
  )
  local -a overrides=()
  local k v
  for k in "${override_keys[@]}"; do
    v="$(read_env_val "${k}")"
    if [[ -n "${v}" ]]; then
      overrides+=("${k}=${v}")
    fi
  done
  if (( ${#overrides[@]} == 0 )); then
    info "资源策略：当前未设置人为硬限，全部服务处于默认无锁满血自适应模式"
  else
    info "资源覆写项（仅白名单资源键，未回显任何密钥）："
    for v in "${overrides[@]}"; do
      printf '  %s\n' "${v}"
    done
  fi

  local cids=()
  local cid
  while IFS= read -r cid; do
    [[ -n "${cid}" ]] && cids+=("${cid}")
  done < <(dc ps -q --status running 2>/dev/null || true)
  if (( ${#cids[@]} > 0 )); then
    info "本项目运行中容器实时资源占用（docker stats --no-stream）："
    docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.PIDs}}' "${cids[@]}" 2>/dev/null || \
      info "暂无法读取容器实时统计"
  else
    info "本项目当前无运行中容器"
  fi

  local pg_cid pg_user pg_db
  pg_cid="$(dc ps -q --status running postgres 2>/dev/null | head -n1 || true)"
  if [[ -n "${pg_cid}" ]]; then
    pg_user="$(read_env_val POSTGRES_USER "linketic")"
    pg_db="$(read_env_val POSTGRES_DB "linketic_prod")"
    info "内置 PostgreSQL 当前生效核心性能参数："
    dc exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres psql -w -U "${pg_user}" -d "${pg_db}" -Atc \
      "SELECT name || '=' || setting || COALESCE(' ' || unit, '') FROM pg_settings WHERE name IN ('shared_buffers','work_mem','maintenance_work_mem','effective_cache_size','max_connections','max_worker_processes','max_parallel_workers','max_parallel_workers_per_gather') ORDER BY name;" \
      </dev/null 2>/dev/null | sed 's/^/  /' || info "暂无法读取 PostgreSQL 运行参数（数据库可能尚未就绪）"
  fi
}

cmd_logs() {
  check_env
  # 对常见密码/DSN/Bearer 凭证与敏感键名进行统一脱敏
  dc logs --tail=100 "$@" 2>&1 | _redact_sensitive_output
}

cmd_version() {
  check_env
  MSYS_NO_PATHCONV=1 dc exec -T core-api /app/bin/linketic-cli version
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
  resolve_gateway_mode "apply-domain"
  local env_bak=""
  if (( GATEWAY_MODE_NEEDS_PERSIST == 1 )); then
    env_bak="$(create_env_backup "apply-domain")"
    update_env_key "GATEWAY_MODE" "${EFFECTIVE_GATEWAY_MODE}"
    info "已保存 0600 备份 ${env_bak} 并将 GATEWAY_MODE=${EFFECTIVE_GATEWAY_MODE} 写入 ${ENV_FILE}（权限 0600）"
    GATEWAY_MODE_NEEDS_PERSIST=0
  fi

  if ! dc config -q; then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "apply-domain 编排配置校验失败（dc config -q），已自动还原 ${ENV_FILE}"
    fi
    die "apply-domain 编排配置校验失败（dc config -q）"
  fi

  info "正在按最新 .env 域名重新渲染三端静态站点（init）并重建全部消费域名的业务服务（网关模式=${EFFECTIVE_GATEWAY_MODE}，不重置密钥、账户或数据）..."
  if ! dc up -d --force-recreate --no-deps init; then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "启动 init 刷新静态站点失败，已自动还原 ${ENV_FILE}"
    fi
    die "启动 init 刷新静态站点失败"
  fi
  if ! ( wait_init_ok ); then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "apply-domain 等待 init 完成失败，已自动还原 ${ENV_FILE}"
    fi
    die "apply-domain 等待 init 完成失败"
  fi
  if ! dc up -d --force-recreate --no-deps core-api edge-router worker analytics-worker gateway; then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "重建消费域名的业务服务失败，已自动还原 ${ENV_FILE}（避免配置与运行态分离）"
    fi
    die "重建消费域名的业务服务失败"
  fi
  local cur_ver
  cur_ver="$(extract_expected_version "$(read_env_val LINKETIC_IMAGE)")"
  if ! wait_stack_ready "${cur_ver}"; then
    if [[ -n "${env_bak}" ]]; then
      restore_env_backup "${env_bak}"
      die "apply-domain 后服务未就绪，已自动还原 ${ENV_FILE}；请立即运行 ./docker-ctl.sh status 与 logs 排查"
    fi
    die "apply-domain 后服务未就绪，请立即运行 ./docker-ctl.sh status 与 logs 排查"
  fi
  if [[ -n "${env_bak}" ]]; then
    rm -f "${env_bak}"
  fi
  info "三端静态站点与全部业务服务已按新域名重建并验证就绪"
}

cmd_backup() {
  check_env
  resolve_effective_db_target
  LAST_BACKUP_FILE=""
  local out_dir="${1:-${BACKUP_DIR}}"
  mkdir -p "${out_dir}"
  chmod 700 "${out_dir}"

  local ts db_user db_name backup_mode img app_ver
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
  db_name="${DB_TARGET_DB}"
  backup_mode="${DB_TARGET_MODE}"
  img="$(read_env_val LINKETIC_IMAGE)"
  app_ver="$(extract_expected_version "${img}")"

  local tmp_dump tmp_meta
  tmp_dump="$(mktemp "${out_dir}/.linketic-pg-${ts}.XXXXXX.dump.tmp" 2>/dev/null || mktemp "${out_dir}/.linketic-pg-${ts}.dump.tmp.XXXXXX")"
  tmp_meta="$(mktemp "${out_dir}/.linketic-pg-${ts}.XXXXXX.meta.tmp" 2>/dev/null || mktemp "${out_dir}/.linketic-pg-${ts}.meta.tmp.XXXXXX")"
  chmod 600 "${tmp_dump}" "${tmp_meta}"
  BACKUP_TMP_DUMP="${tmp_dump}"
  BACKUP_TMP_META="${tmp_meta}"

  if [[ "${backup_mode}" == "builtin" ]]; then
    info "正在备份内置 PostgreSQL 数据库（${DB_TARGET_HOST}:${DB_TARGET_PORT}/${db_name}）..."
    if ! dc exec -T postgres pg_dump -U "${db_user}" -d "${db_name}" -Fc > "${tmp_dump}"; then
      cleanup_backup_temps
      die "内置 PostgreSQL 备份失败（未修改任何既有备份文件）"
    fi
  else
    if ! setup_pg_env_from_dsn "${DB_TARGET_DSN}"; then
      cleanup_backup_temps
      die "无法从 ${ENV_FILE} 解析外接 PostgreSQL 连接信息（已脱敏；请检查 POSTGRES_DSN/POSTGRES_MIGRATE_DSN 或升级时显式传入 --external-backup <已核验备份路径>）"
    fi
    db_name="${PGDATABASE}"
    info "检测到外接 PostgreSQL（${PGHOST}:${PGPORT}/${db_name}），正在使用 0600 临时 PGPASSFILE 执行备份..."
    if command -v pg_dump >/dev/null 2>&1; then
      if ! pg_dump -w -Fc > "${tmp_dump}"; then
        cleanup_temp_pgpass
        cleanup_backup_temps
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
        "${PG_TOOL_IMAGE}" sh -eu -c 'umask 077; cp /tmp/pgpass.ro /tmp/pgpass; chmod 0600 /tmp/pgpass; exec pg_dump -w -Fc' > "${tmp_dump}"; then
        cleanup_temp_pgpass
        cleanup_backup_temps
        die "使用临时 ${PG_TOOL_IMAGE} 容器备份外接 PostgreSQL 失败（若需接入指定网络请设 DOCKER_BACKUP_NETWORK，或升级时传入 --external-backup <文件>）"
      fi
    else
      cleanup_temp_pgpass
      cleanup_backup_temps
      die "未找到宿主机 pg_dump 且无可用 docker，无法备份外接 PostgreSQL"
    fi
    cleanup_temp_pgpass
  fi

  chmod 600 "${tmp_dump}"
  if [[ ! -s "${tmp_dump}" ]]; then
    cleanup_backup_temps
    die "备份输出为空（未发布，未修改任何既有备份文件）"
  fi
  verify_archive_file "${tmp_dump}"
  local sha
  sha="$(calc_sha256 "${tmp_dump}")"

  # 原子无覆盖发布备份文件：优先 POSIX 硬链接，文件系统不支持硬链接时降级为 noclobber 原子创建并保留 0600 权限
  _publish_file_noclobber() {
    local src="$1" dst="$2"
    if ln "${src}" "${dst}" 2>/dev/null; then
      return 0
    fi
    if [[ ! -e "${dst}" ]]; then
      if ( umask 077; set -C; cat "${src}" > "${dst}" ) 2>/dev/null; then
        chmod 600 "${dst}" 2>/dev/null || true
        return 0
      fi
    fi
    return 1
  }

  local final_dump="" final_meta="" candidate="${out_dir}/linketic-pg-${ts}.dump"
  if _publish_file_noclobber "${tmp_dump}" "${candidate}"; then
    final_dump="${candidate}"
  else
    local seq=1 seq_str
    while (( seq <= 999 )); do
      seq_str="$(printf '%02d' "${seq}")"
      candidate="${out_dir}/linketic-pg-${ts}-${seq_str}-$$.dump"
      if _publish_file_noclobber "${tmp_dump}" "${candidate}"; then
        final_dump="${candidate}"
        break
      fi
      seq=$((seq + 1))
    done
  fi
  if [[ -z "${final_dump}" ]]; then
    cleanup_backup_temps
    die "无法通过原子无覆盖方式发布备份文件（目录=${out_dir}，时间戳=${ts}）"
  fi
  final_meta="${final_dump%.dump}.meta.json"

  printf '{"mode":"%s","source_host":"%s","source_port":"%s","database":"%s","app_version":"%s","image":"%s","created_at":"%s","sha256":"%s","file":"%s"}\n' \
    "$(json_escape "${backup_mode}")" \
    "$(json_escape "${DB_TARGET_HOST}")" \
    "$(json_escape "${DB_TARGET_PORT}")" \
    "$(json_escape "${db_name}")" \
    "$(json_escape "${app_ver}")" \
    "$(json_escape "${img}")" \
    "$(json_escape "${ts}")" \
    "$(json_escape "${sha}")" \
    "$(json_escape "$(basename "${final_dump}")")" > "${tmp_meta}"
  chmod 600 "${tmp_meta}"
  if ! _publish_file_noclobber "${tmp_meta}" "${final_meta}"; then
    cleanup_backup_temps
    die "无法通过原子无覆盖方式发布备份清单（${final_meta} 已存在）"
  fi

  cleanup_backup_temps
  LAST_BACKUP_FILE="${final_dump}"
  info "备份并归档校验完成（mode=${backup_mode}，target=${DB_TARGET_HOST}:${DB_TARGET_PORT}/${db_name}）：${final_dump}（SHA256: ${sha}）"
  info "提示：请同步将 .env（含 FIELD_ENCRYPTION_KEY）与对象存储数据异机安全备份！"
}

cmd_verify_backup() {
  local file="" expected_sha="" standalone=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sha256) expected_sha="${2:-}"; shift 2 ;;
      --sha256=*) expected_sha="${1#*=}"; shift ;;
      --standalone) standalone=1; shift ;;
      -*) die "未知 verify-backup 参数：$1（用法：./docker-ctl.sh verify-backup <文件> [--sha256 <64位hex>] [--standalone]）" ;;
      *)
        if [[ -z "${file}" ]]; then
          file="$1"; shift
        else
          die "多余的参数：$1"
        fi
        ;;
    esac
  done
  [[ -n "${file}" ]] || die "请指定有效的 .dump 备份文件路径（不可为空或传目录）"
  if [[ -d "${file}" ]]; then
    die "拒绝处理目录路径：${file}。Docker 路线备份归档为普通 .dump 文件，请传入具体 .dump 文件路径（例如 ./backups/linketic-pg-<时间戳>.dump），而非备份目录"
  fi
  if (( standalone == 0 )); then
    check_env
  fi
  info "正在强校验备份归档：${file}"
  VERIFY_STANDALONE="${standalone}" verify_backup_artifact "${file}" "verify" "${expected_sha}"
}

verify_builtin_db_empty() {
  local db_user proj_name proj_display count_sql raw_out cleaned q_rc=0
  db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
  proj_name="$(read_env_val COMPOSE_PROJECT_NAME)"
  proj_name="${proj_name#"${proj_name%%[![:space:]]*}"}"
  proj_name="${proj_name%"${proj_name##*[![:space:]]}"}"
  proj_display="${proj_name:-${COMPOSE_PROJECT_NAME:-$(basename "$(dirname "${COMPOSE_FILE}")")}}"
  count_sql="SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"

  raw_out="$(dc exec -T postgres psql -U "${db_user}" -d "${DB_TARGET_DB}" -v ON_ERROR_STOP=1 -t -A -c "${count_sql}" 2>/dev/null)" || q_rc=$?
  cleaned="$(printf '%s' "${raw_out}" | tr -d '\r')"
  if (( q_rc != 0 )) || [[ "${cleaned}" == *$'\n'* ]] || ! [[ "${cleaned}" =~ ^[[:space:]]*([0-9]+)[[:space:]]*$ ]]; then
    die "内置空库核验失败：无法读取有效 public 表数（project=${proj_display}，compose=${COMPOSE_FILE}，database=${DB_TARGET_DB}，exit=${q_rc}，output=${cleaned:-empty}）；已停止恢复，请先排查内置 postgres 容器与连接状态"
  fi
  local table_count="${BASH_REMATCH[1]}"
  if (( 10#${table_count} > 0 )); then
    die "内置空库核验未通过：目标内置库 ${DB_TARGET_DB} 的 public schema 非空，当前共有 ${table_count} 张表（project=${proj_display}，compose=${COMPOSE_FILE}）；已停止恢复以防覆盖既有数据"
  fi
  info "内置空库核验通过：public 表数为 0（project=${proj_display}，compose=${COMPOSE_FILE}，database=${DB_TARGET_DB}）"
  return 0
}

cmd_check_empty_db() {
  if [[ $# -gt 0 ]]; then
    die "未知 check-empty-db 参数：$1（用法：./docker-ctl.sh check-empty-db）"
  fi
  check_env
  resolve_effective_db_target
  if [[ "${DB_TARGET_MODE}" == "external" ]]; then
    cat >&2 <<EOF
[docker-ctl][ERROR] 当前配置指向外接数据库（external：${DB_TARGET_HOST}:${DB_TARGET_PORT}/${DB_TARGET_DB}），check-empty-db 仅直接核验内置 PostgreSQL 容器！
请人工按以下步骤核验外接目标库为空白库（表数必须严格为 0；若查询失败或非 0 请立即停止恢复）：
  1. 创建 0600 临时 PGPASSFILE（请自行替换 <DB_USER> 与 <DB_PASSWORD>，严禁写入命令历史或日志）：
     umask 077 && cat > /tmp/lk-empty-check.pgpass <<'PASS'
     ${DB_TARGET_HOST}:${DB_TARGET_PORT}:${DB_TARGET_DB}:<DB_USER>:<DB_PASSWORD>
     PASS
     chmod 600 /tmp/lk-empty-check.pgpass
  2. 执行空库核验 SQL（输出必须为纯整数 0）：
     PGPASSFILE=/tmp/lk-empty-check.pgpass psql -h ${DB_TARGET_HOST} -p ${DB_TARGET_PORT} -U <DB_USER> -d ${DB_TARGET_DB} -v ON_ERROR_STOP=1 -t -A -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
  3. 核验完毕后立即删除临时密码文件：rm -f /tmp/lk-empty-check.pgpass
EOF
    exit 1
  fi
  verify_builtin_db_empty
}

cmd_restore() {
  local file="" expected_sha="" allow_source="" require_empty=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sha256)
        [[ $# -ge 2 ]] || die "--sha256 需要指定 64 位十六进制摘要"
        expected_sha="${2:-}"; shift 2 ;;
      --sha256=*) expected_sha="${1#*=}"; shift ;;
      --allow-source)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        allow_source="${2:-}"; shift 2 ;;
      --allow-source=*)
        allow_source="${1#*=}"
        [[ -n "${allow_source}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        shift ;;
      --require-empty) require_empty=1; shift ;;
      -*) die "未知 restore 参数：$1（用法：./docker-ctl.sh restore <文件> [--sha256 <64位hex>] [--allow-source <host:port>] [--require-empty]）" ;;
      *)
        if [[ -z "${file}" ]]; then
          file="$1"; shift
        else
          die "多余的参数：$1"
        fi
        ;;
    esac
  done
  [[ -n "${file}" ]] || die "请指定有效的 .dump 备份文件路径（不可为空或传目录）"
  if [[ -d "${file}" ]]; then
    die "拒绝处理目录路径：${file}。Docker 路线备份归档为普通 .dump 文件，请传入具体 .dump 文件路径（例如 ./backups/linketic-pg-<时间戳>.dump），而非备份目录"
  fi
  check_env
  resolve_effective_db_target

  # 任何目标库写入（含外接库手工指引）前先执行统一强校验
  verify_backup_artifact "${file}" "restore" "${expected_sha}" "${allow_source}"

  if [[ "${DB_TARGET_MODE}" == "external" ]]; then
    cat >&2 <<EOF
[docker-ctl][ERROR] 拒绝自动恢复外接数据库（external：${DB_TARGET_HOST}:${DB_TARGET_PORT}/${DB_TARGET_DB}）！
为防止误覆盖共享或生产外部库，请人工复核后按以下步骤执行：
  1. 先对目标库做独立快照备份，并确认恢复目标为空白库
  2. 创建 0600 权限的临时 PGPASSFILE（请自行替换 <DB_USER> 与 <DB_PASSWORD>，严禁写入命令历史或日志）：
     umask 077 && cat > /tmp/lk-restore.pgpass <<'PASS'
     ${DB_TARGET_HOST}:${DB_TARGET_PORT}:${DB_TARGET_DB}:<DB_USER>:<DB_PASSWORD>
     PASS
     chmod 0600 /tmp/lk-restore.pgpass
  3. 先核对摘要与归档列表再执行恢复：
     sha256sum "${file}"
     pg_restore --list "${file}" >/dev/null
     PGPASSFILE=/tmp/lk-restore.pgpass pg_restore -h ${DB_TARGET_HOST} -p ${DB_TARGET_PORT} -U <DB_USER> -d ${DB_TARGET_DB} --clean --if-exists --no-owner --no-privileges "${file}"
  4. 恢复完成后立即删除临时密码文件：rm -f /tmp/lk-restore.pgpass
EOF
    exit 1
  fi

  if (( require_empty == 1 )); then
    verify_builtin_db_empty
  fi

  local db_user db_name
  db_user="${DB_TARGET_USER:-$(read_env_val POSTGRES_USER linketic)}"
  db_name="${DB_TARGET_DB}"
  if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
    die "恢复会覆盖目标库 ${db_name}！请先完成新库快照，并显式传入 CONFIRM_RESTORE=YES 执行。"
  fi
  info "正在从已核验归档 ${file} 恢复内置数据库 ${db_name}..."
  dc exec -T postgres pg_restore -U "${db_user}" -d "${db_name}" --clean --if-exists --no-owner --no-privileges < "${file}"
  info "数据库恢复完成，建议执行 ./docker-ctl.sh restart 重启应用并核验健康检查"
}

# 严格双文件 SHA256SUMS 校验 + bundle 安全性检查（逐项要求恰好 1 条，绝不忽略缺失条目）
strict_verify_checksum_pair() {
  local raw_ver="${1:-}" bundle_path="${2:-}" images_path="${3:-}" checksums_file="${4:-}"
  local norm_ver="${raw_ver#v}"
  norm_ver="${norm_ver#V}"
  if ! [[ "${norm_ver}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
    die "无效的版本号：${raw_ver}（示例：1.5.5）"
  fi
  VERIFIED_RELEASE_VER="${norm_ver}"
  VERIFIED_BUNDLE_SHA=""
  VERIFIED_IMAGES_SHA=""

  local expected_bundle="linketic-v${norm_ver}-docker-bundle.tar.gz"
  local expected_images="linketic-v${norm_ver}-docker-images-amd64.tar.gz"

  [[ -f "${bundle_path}" && -r "${bundle_path}" && -s "${bundle_path}" ]] || die "bundle 归档不存在、为空或不可读：${bundle_path}"
  [[ -f "${images_path}" && -r "${images_path}" && -s "${images_path}" ]] || die "images 归档不存在、为空或不可读：${images_path}"
  [[ -f "${checksums_file}" && -r "${checksums_file}" && -s "${checksums_file}" ]] || die "SHA256SUMS 校验清单不存在、为空或不可读：${checksums_file}"

  local actual_bundle_name actual_images_name
  actual_bundle_name="$(basename "${bundle_path}")"
  actual_images_name="$(basename "${images_path}")"
  if [[ "${actual_bundle_name}" != "${expected_bundle}" ]]; then
    die "bundle 文件名与目标版本不匹配：actual=${actual_bundle_name}，expected=${expected_bundle}"
  fi
  if [[ "${actual_images_name}" != "${expected_images}" ]]; then
    die "images 文件名与目标版本不匹配：actual=${actual_images_name}，expected=${expected_images}"
  fi

  local parsed_pair=""
  if ! parsed_pair="$(awk -v exp_bundle="${expected_bundle}" -v exp_images="${expected_images}" '
    BEGIN {
      b_count = 0; i_count = 0; b_hash = ""; i_hash = ""; bad = ""
    }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line ~ /^[[:space:]]*$/) next
      hash = substr(line, 1, 64)
      sep = substr(line, 65, 1)
      if (length(hash) != 64 || hash ~ /[^0-9a-fA-F]/ || (sep != " " && sep != "\t")) {
        bad = sprintf("SHA256SUMS 第 %d 行格式畸形", NR)
        exit 1
      }
      hash = tolower(hash)
      rest = substr(line, 65)
      sub(/^[[:space:]]+/, "", rest)
      if (substr(rest, 1, 1) == "*") rest = substr(rest, 2)
      sub(/[[:space:]]+$/, "", rest)
      if (rest == "") {
        bad = sprintf("SHA256SUMS 第 %d 行文件名为空", NR)
        exit 1
      }
      sub(/^\.\//, "", rest)
      if (rest == "" || substr(rest, 1, 1) == "/" || rest ~ /^[A-Za-z]:/ || index(rest, "\\") > 0) {
        bad = sprintf("SHA256SUMS 第 %d 行文件路径非法：%s", NR, rest)
        exit 1
      }
      n = split(rest, segs, "/")
      for (k = 1; k <= n; k++) {
        if (segs[k] == "..") {
          bad = sprintf("SHA256SUMS 第 %d 行含路径穿越(..)：%s", NR, rest)
          exit 1
        }
      }
      base = segs[n]
      if (base == "" || base == "." || base == "..") {
        bad = sprintf("SHA256SUMS 第 %d 行文件名为空或非法", NR)
        exit 1
      }
      if (base == exp_bundle) {
        b_count++
        if (b_count > 1) {
          bad = sprintf("SHA256SUMS 中 %s 出现重复/冲突条目（第 %d 行）", exp_bundle, NR)
          exit 1
        }
        b_hash = hash
      } else if (base == exp_images) {
        i_count++
        if (i_count > 1) {
          bad = sprintf("SHA256SUMS 中 %s 出现重复/冲突条目（第 %d 行）", exp_images, NR)
          exit 1
        }
        i_hash = hash
      }
    }
    END {
      if (bad != "") { print bad > "/dev/stderr"; exit 1 }
      if (b_count == 0) {
        printf "SHA256SUMS 缺失必需条目：%s\n", exp_bundle > "/dev/stderr"
        exit 1
      }
      if (i_count == 0) {
        printf "SHA256SUMS 缺失必需条目：%s\n", exp_images > "/dev/stderr"
        exit 1
      }
      printf "BUNDLE_SHA=%s\n", b_hash
      printf "IMAGES_SHA=%s\n", i_hash
    }
  ' "${checksums_file}")"; then
    die "SHA256SUMS 严格校验失败（清单=${checksums_file}，必须同时且各自唯一包含 ${expected_bundle} 与 ${expected_images}）"
  fi

  local exp_bundle_sha="" exp_images_sha="" line
  while IFS= read -r line; do
    case "${line}" in
      BUNDLE_SHA=*) exp_bundle_sha="${line#BUNDLE_SHA=}" ;;
      IMAGES_SHA=*) exp_images_sha="${line#IMAGES_SHA=}" ;;
    esac
  done <<< "${parsed_pair}"

  local actual_bundle_sha actual_images_sha
  actual_bundle_sha="$(calc_sha256 "${bundle_path}")"
  actual_images_sha="$(calc_sha256 "${images_path}")"
  if [[ "${actual_bundle_sha}" != "${exp_bundle_sha}" ]]; then
    die "bundle SHA-256 校验失败（${expected_bundle}）：expected=${exp_bundle_sha}，actual=${actual_bundle_sha}"
  fi
  if [[ "${actual_images_sha}" != "${exp_images_sha}" ]]; then
    die "images SHA-256 校验失败（${expected_images}）：expected=${exp_images_sha}，actual=${actual_images_sha}"
  fi

  # 校验 bundle tar.gz 无绝对路径、无 .. 路径穿越、不含任何 .env 文件（允许 .env.example）
  # 注意：GNU tar 在 C/POSIX locale 下会把 UTF-8 中文文件名转义为八进制 \344\270...，误触发反斜杠拦截；
  # 若 tar 支持 --quoting-style=literal 与 --absolute-names(-P) 则显式启用（Alpine BusyBox tar 不支持两者，
  # 但本身保留原始 UTF-8 中文并在 stderr 输出 removing leading '/' 或 '../'，会被下方检查拦截）。
  local -a tar_list_opts=()
  # 完整读取帮助，避免 grep -q 提前退出使 pipefail 把支持的选项误判为不可用。
  local tar_help=""
  tar_help="$(LC_ALL=C tar --help 2>&1)" || tar_help=""
  if [[ "$tar_help" == *"--quoting-style"* ]]; then
    tar_list_opts+=(--quoting-style=literal)
  fi
  if [[ "$tar_help" == *"--absolute-names"* ]]; then
    tar_list_opts+=(-P)
  fi

  local tar_entries="" tar_tz_err="" tar_tv_err=""
  tar_tz_err="$(mktemp -t lk-tar-tz-XXXXXX)"
  if ! tar_entries="$(tar ${tar_list_opts[@]+"${tar_list_opts[@]}"} -tzf "${bundle_path}" 2>"${tar_tz_err}")"; then
    rm -f "${tar_tz_err}" 2>/dev/null || true
    die "bundle 归档损坏或不是合法的 tar.gz：${bundle_path}"
  fi
  if grep -qi 'Removing leading' "${tar_tz_err}" 2>/dev/null; then
    rm -f "${tar_tz_err}" 2>/dev/null || true
    die "bundle 安全校验失败（检测到绝对路径或 .. 路径穿越）：${bundle_path}"
  fi
  rm -f "${tar_tz_err}" 2>/dev/null || true
  if ! printf '%s\n' "${tar_entries}" | awk '
    BEGIN { bad = "" }
    {
      p = $0
      sub(/\r$/, "", p)
      if (p == "") next
      if (substr(p, 1, 1) == "/") { bad = "bundle 含绝对路径：" p; exit 1 }
      if (p ~ /^[A-Za-z]:/) { bad = "bundle 含盘符绝对路径：" p; exit 1 }
      if (index(p, "\\") > 0) { bad = "bundle 含非法反斜杠路径：" p; exit 1 }
      norm = p
      sub(/^\.\//, "", norm)
      sub(/\/+$/, "", norm)
      if (norm == "") next
      n = split(norm, segs, "/")
      for (k = 1; k <= n; k++) {
        if (segs[k] == "..") { bad = "bundle 含路径穿越(..)：" p; exit 1 }
      }
      base = segs[n]
      if (base == ".env" || (index(base, ".env.") == 1 && base != ".env.example")) {
        bad = "bundle 严禁包含 .env 文件：" p
        exit 1
      }
    }
    END {
      if (bad != "") { print bad > "/dev/stderr"; exit 1 }
    }
  '; then
    die "bundle 安全校验失败（检测到路径穿越、非法路径或禁止的 .env 文件）：${bundle_path}"
  fi

  # 同时使用 tar -tvzf（GNU tar 配合 -P，BusyBox tar 依赖 Removing leading 告警）拦截越界软链/硬链与设备节点
  local tar_verbose=""
  tar_tv_err="$(mktemp -t lk-tar-tv-XXXXXX)"
  if ! tar_verbose="$(tar ${tar_list_opts[@]+"${tar_list_opts[@]}"} -tvzf "${bundle_path}" 2>"${tar_tv_err}")"; then
    rm -f "${tar_tv_err}" 2>/dev/null || true
    die "bundle 归档 tar -tvzPf 检查失败：${bundle_path}"
  fi
  if grep -qi 'Removing leading' "${tar_tv_err}" 2>/dev/null; then
    rm -f "${tar_tv_err}" 2>/dev/null || true
    die "bundle 链接安全校验失败（检测到前导 / 或 .. 的越界目标）：${bundle_path}"
  fi
  rm -f "${tar_tv_err}" 2>/dev/null || true
  if ! printf '%s\n' "${tar_verbose}" | awk '
    BEGIN { bad = "" }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line == "") next
      t = substr(line, 1, 1)
      if (t == "c" || t == "b") { bad = "bundle 禁止包含设备节点：" line; exit 1 }
      if (t == "l") {
        idx = index(line, " -> ")
        if (idx == 0) { bad = "bundle 异常软链条目：" line; exit 1 }
        target = substr(line, idx + 4)
        if (substr(target, 1, 1) == "/" || target ~ /^[A-Za-z]:/ || index(target, "\\") > 0) {
          bad = "bundle 禁止越界软链(绝对路径)：" target; exit 1
        }
        n = split(target, segs, "/")
        for (k = 1; k <= n; k++) {
          if (segs[k] == "..") { bad = "bundle 禁止越界软链(..)：" target; exit 1 }
        }
      } else if (t == "h") {
        idx = index(line, " link to ")
        if (idx == 0) { bad = "bundle 异常硬链条目：" line; exit 1 }
        target = substr(line, idx + 9)
        if (substr(target, 1, 1) == "/" || target ~ /^[A-Za-z]:/ || index(target, "\\") > 0) {
          bad = "bundle 禁止越界硬链(绝对路径)：" target; exit 1
        }
        n = split(target, segs, "/")
        for (k = 1; k <= n; k++) {
          if (segs[k] == "..") { bad = "bundle 禁止越界硬链(..)：" target; exit 1 }
        }
      }
    }
    END {
      if (bad != "") { print bad > "/dev/stderr"; exit 1 }
    }
  '; then
    die "bundle 链接安全校验失败（检测到越界软链/硬链或设备节点）：${bundle_path}"
  fi

  VERIFIED_BUNDLE_SHA="${actual_bundle_sha}"
  VERIFIED_IMAGES_SHA="${actual_images_sha}"
  return 0
}

resolve_release_inputs() {
  local raw_ver="$1" rel_dir="$2" bundle_arg="$3" images_arg="$4" checksums_arg="$5"
  [[ -n "${raw_ver}" ]] || die "缺少 --version <ver>"
  local norm_ver="${raw_ver#v}"
  norm_ver="${norm_ver#V}"
  if ! [[ "${norm_ver}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
    die "无效的 --version：${raw_ver}（示例：1.5.5）"
  fi
  if [[ -n "${rel_dir}" ]]; then
    if [[ -n "${bundle_arg}" || -n "${images_arg}" || -n "${checksums_arg}" ]]; then
      die "--dir 与 --bundle/--images/--checksums 不能同时指定"
    fi
    [[ -d "${rel_dir}" ]] || die "发布包目录不存在：${rel_dir}"
    RESOLVED_BUNDLE_PATH="${rel_dir}/linketic-v${norm_ver}-docker-bundle.tar.gz"
    RESOLVED_IMAGES_PATH="${rel_dir}/linketic-v${norm_ver}-docker-images-amd64.tar.gz"
    RESOLVED_CHECKSUMS_PATH="${rel_dir}/SHA256SUMS"
  else
    [[ -n "${bundle_arg}" && -n "${images_arg}" && -n "${checksums_arg}" ]] || die "请指定 --dir <dir> 或同时提供 --bundle <f> --images <f> --checksums <f>"
    RESOLVED_BUNDLE_PATH="${bundle_arg}"
    RESOLVED_IMAGES_PATH="${images_arg}"
    RESOLVED_CHECKSUMS_PATH="${checksums_arg}"
  fi
  RESOLVED_RELEASE_VER="${norm_ver}"
}

cmd_verify_release_files() {
  local raw_ver="" rel_dir="" bundle_arg="" images_arg="" checksums_arg=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "--version 需要指定版本号"
        raw_ver="$2"; shift 2 ;;
      --version=*) raw_ver="${1#*=}"; shift ;;
      --dir)
        [[ $# -ge 2 ]] || die "--dir 需要指定目录路径"
        rel_dir="$2"; shift 2 ;;
      --dir=*) rel_dir="${1#*=}"; shift ;;
      --bundle)
        [[ $# -ge 2 ]] || die "--bundle 需要指定文件路径"
        bundle_arg="$2"; shift 2 ;;
      --bundle=*) bundle_arg="${1#*=}"; shift ;;
      --images)
        [[ $# -ge 2 ]] || die "--images 需要指定文件路径"
        images_arg="$2"; shift 2 ;;
      --images=*) images_arg="${1#*=}"; shift ;;
      --checksums)
        [[ $# -ge 2 ]] || die "--checksums 需要指定 SHA256SUMS 文件路径"
        checksums_arg="$2"; shift 2 ;;
      --checksums=*) checksums_arg="${1#*=}"; shift ;;
      *) die "未知 verify-release-files 参数：$1（用法：./docker-ctl.sh verify-release-files --version <ver> (--dir <dir> | --bundle <f> --images <f> --checksums <f>)）" ;;
    esac
  done
  resolve_release_inputs "${raw_ver}" "${rel_dir}" "${bundle_arg}" "${images_arg}" "${checksums_arg}"
  strict_verify_checksum_pair "${RESOLVED_RELEASE_VER}" "${RESOLVED_BUNDLE_PATH}" "${RESOLVED_IMAGES_PATH}" "${RESOLVED_CHECKSUMS_PATH}"
  info "发布文件双项严格校验通过（version=${VERIFIED_RELEASE_VER}）"
  info "  bundle SHA-256: ${VERIFIED_BUNDLE_SHA} (${RESOLVED_BUNDLE_PATH})"
  info "  images SHA-256: ${VERIFIED_IMAGES_SHA} (${RESOLVED_IMAGES_PATH})"
}

_backup_managed_files() {
  local bak_dir="$1"
  mkdir -p "${bak_dir}"
  local f d
  for f in "${SCRIPT_DIR}"/docker-compose*.yml "${SCRIPT_DIR}/docker-ctl.sh" "${SCRIPT_DIR}/.env.example"; do
    [[ -f "${f}" ]] || continue
    cp -p "${f}" "${bak_dir}/$(basename "${f}")"
  done
  for d in nginx openresty; do
    if [[ -d "${SCRIPT_DIR}/${d}" ]]; then
      cp -a "${SCRIPT_DIR}/${d}" "${bak_dir}/${d}"
    fi
  done
}

_restore_managed_files() {
  local bak_dir="$1"
  [[ -n "${bak_dir}" && -d "${bak_dir}" ]] || return 0
  local f base d
  for f in "${bak_dir}"/docker-compose*.yml "${bak_dir}/.env.example"; do
    [[ -f "${f}" ]] || continue
    base="$(basename "${f}")"
    install -m 0644 "${f}" "${SCRIPT_DIR}/${base}.rb-new" && mv -f "${SCRIPT_DIR}/${base}.rb-new" "${SCRIPT_DIR}/${base}" || true
  done
  if [[ -f "${bak_dir}/docker-ctl.sh" ]]; then
    install -m 0755 "${bak_dir}/docker-ctl.sh" "${SCRIPT_DIR}/docker-ctl.sh.rb-new" && mv -f "${SCRIPT_DIR}/docker-ctl.sh.rb-new" "${SCRIPT_DIR}/docker-ctl.sh" || true
  fi
  for d in nginx openresty; do
    if [[ -d "${bak_dir}/${d}" ]]; then
      rm -rf "${SCRIPT_DIR}/${d}" 2>/dev/null || true
      cp -a "${bak_dir}/${d}" "${SCRIPT_DIR}/${d}" || true
    fi
  done
}

_sync_proxy_dir_safe() {
  local src_dir="$1" dst_dir="$2"
  mkdir -p "${dst_dir}" || return 1
  local item name rel_dst
  for item in "${src_dir}"/*; do
    [[ -e "${item}" ]] || continue
    [[ -L "${item}" ]] && continue
    name="$(basename "${item}")"
    if [[ "${name}" == ".env" || ( "${name}" == .env.* && "${name}" != ".env.example" ) ]]; then
      continue
    fi
    rel_dst="${dst_dir}/${name}"
    if [[ -d "${item}" ]]; then
      _sync_proxy_dir_safe "${item}" "${rel_dst}" || return 1
    elif [[ -f "${item}" ]]; then
      install -m 0644 "${item}" "${rel_dst}.new" && mv -f "${rel_dst}.new" "${rel_dst}" || return 1
    fi
  done
}

_sync_route_managed_files() {
  local src_route="$1"
  [[ -d "${src_route}" ]] || return 1
  local f base d
  for f in "${src_route}"/docker-compose*.yml; do
    [[ -f "${f}" && ! -L "${f}" ]] || continue
    base="$(basename "${f}")"
    install -m 0644 "${f}" "${SCRIPT_DIR}/${base}.new" && mv -f "${SCRIPT_DIR}/${base}.new" "${SCRIPT_DIR}/${base}" || return 1
  done
  if [[ -f "${src_route}/docker-ctl.sh" && ! -L "${src_route}/docker-ctl.sh" ]]; then
    install -m 0755 "${src_route}/docker-ctl.sh" "${SCRIPT_DIR}/docker-ctl.sh.new" && mv -f "${SCRIPT_DIR}/docker-ctl.sh.new" "${SCRIPT_DIR}/docker-ctl.sh" || return 1
  fi
  if [[ -f "${src_route}/.env.example" && ! -L "${src_route}/.env.example" ]]; then
    install -m 0644 "${src_route}/.env.example" "${SCRIPT_DIR}/.env.example.new" && mv -f "${SCRIPT_DIR}/.env.example.new" "${SCRIPT_DIR}/.env.example" || return 1
  fi
  for d in nginx openresty; do
    if [[ -d "${src_route}/${d}" && ! -L "${src_route}/${d}" ]]; then
      _sync_proxy_dir_safe "${src_route}/${d}" "${SCRIPT_DIR}/${d}" || return 1
    fi
  done
  return 0
}

_print_local_recovery_hint() {
  local prev_image="$1" env_parent_bak="$2" db_backup_ref="$3"
  cat >&2 <<EOF
[docker-ctl][ERROR] 恢复与回滚指引（已自动还原受管文件与 ${ENV_FILE}）：
  - 原镜像：${prev_image:-未记录}
  - .env 持久备份（0600）：${env_parent_bak:-未生成}
  - 数据库备份：${db_backup_ref:-未记录}
  - 手动恢复 .env：cp -p "${env_parent_bak}" "${ENV_FILE}" && chmod 600 "${ENV_FILE}"
  - 回滚应用镜像：./docker-ctl.sh rollback ${prev_image:-<原镜像标签>}
EOF
}

_rollback_local_apply_failure() {
  local env_bak="$1" managed_bak_dir="${2:-}"
  if [[ -n "${managed_bak_dir}" && -d "${managed_bak_dir}" ]]; then
    _restore_managed_files "${managed_bak_dir}"
  fi
  restore_env_backup "${env_bak}"
  cleanup_local_upgrade_temps
}

_cmd_upgrade_apply() {
  local new_image="$1" prev_image="$2" env_bak="$3"
  local restore_on_ready_fail="${4:-0}" env_parent_bak="${5:-}" db_backup_ref="${6:-}" explicit_target_ver="${7:-}" managed_bak_dir="${8:-}"
  local target_ver="${explicit_target_ver}"
  if [[ -z "${target_ver}" ]]; then
    target_ver="$(extract_expected_version "${new_image}")"
  fi

  if (( GATEWAY_MODE_NEEDS_PERSIST == 1 )); then
    update_env_key "GATEWAY_MODE" "${EFFECTIVE_GATEWAY_MODE}"
    info "已将 GATEWAY_MODE=${EFFECTIVE_GATEWAY_MODE} 同步写入 ${ENV_FILE}（权限 0600）"
    GATEWAY_MODE_NEEDS_PERSIST=0
  fi

  info "更新 .env 中的 LINKETIC_IMAGE=${new_image}（已保留可恢复配置副本：${env_bak}，网关模式=${EFFECTIVE_GATEWAY_MODE}）"
  update_env_image "${new_image}"
  if ! dc config -q; then
    _rollback_local_apply_failure "${env_bak}" "${managed_bak_dir}"
    if (( restore_on_ready_fail == 1 )); then
      _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    fi
    die "新编排配置校验失败，已自动恢复原受管文件与 .env"
  fi

  info "执行幂等初始化并平滑重建应用容器（保留所有数据卷）..."
  if ! dc up -d init; then
    _rollback_local_apply_failure "${env_bak}" "${managed_bak_dir}"
    printf '[docker-ctl][ERROR] 启动 init 失败；已自动还原原受管文件与 %s（原镜像：%s），请排查后重试。\n' "${ENV_FILE}" "${prev_image}" >&2
    if (( restore_on_ready_fail == 1 )); then
      _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    fi
    exit 1
  fi
  if ! ( wait_init_ok ); then
    _rollback_local_apply_failure "${env_bak}" "${managed_bak_dir}"
    printf '[docker-ctl][ERROR] init 未成功退出；已自动还原原受管文件与 %s（原镜像：%s），请勿视为升级成功。\n' "${ENV_FILE}" "${prev_image}" >&2
    if (( restore_on_ready_fail == 1 )); then
      _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    fi
    exit 1
  fi
  if ! dc up -d --no-deps core-api edge-router worker analytics-worker gateway; then
    _rollback_local_apply_failure "${env_bak}" "${managed_bak_dir}"
    printf '[docker-ctl][ERROR] 启动业务容器失败；已自动还原原受管文件与 %s（原镜像：%s），必要时可执行 ./docker-ctl.sh rollback %s\n' "${ENV_FILE}" "${prev_image}" "${prev_image}" >&2
    if (( restore_on_ready_fail == 1 )); then
      _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    fi
    exit 1
  fi
  if ! wait_stack_ready "${target_ver}"; then
    _rollback_local_apply_failure "${env_bak}" "${managed_bak_dir}"
    printf '[docker-ctl][ERROR] 升级后健康检查或目标版本校验未通过；已自动还原原受管文件与 %s（原镜像：%s）\n' "${ENV_FILE}" "${prev_image}" >&2
    if (( restore_on_ready_fail == 1 )); then
      _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    else
      printf '[docker-ctl][ERROR] 提示：若新镜像尚未引入更高 Schema，通常无需执行 rollback，可直接运行 docker compose up -d --no-deps core-api edge-router worker analytics-worker gateway 使容器对齐还原后的 %s；若 init 已完成更高 Schema 迁移或需切回其他历史镜像，请先核对兼容窗口后再执行：./docker-ctl.sh rollback %s\n' "${ENV_FILE}" "${prev_image}" >&2
    fi
    exit 1
  fi
  rm -f "${env_bak}"
  cleanup_local_upgrade_temps
  info "升级成功并已通过全部健康与版本校验！如需回退可执行：./docker-ctl.sh rollback ${prev_image}"
}

_check_upgrade_schema_not_downgrade() {
  local new_image="${1:-}"
  local skip_check="${2:-0}"
  local fail_mode="${3:-die}"
  _schema_chk_fail() {
    if [[ "${fail_mode}" == "return" ]]; then
      printf '[docker-ctl][ERROR] %s\n' "$*" >&2
      return 1
    fi
    die "$*"
  }
  if [[ "${skip_check}" == "1" || "${SKIP_SCHEMA_CHECK:-0}" == "1" ]]; then
    warn "已显式启用 --skip-schema-check，跳过升级前 Schema 降级检查（仅限应急使用）"
    return 0
  fi
  [[ -n "${new_image}" ]] || return 0
  command -v docker >/dev/null 2>&1 || return 0
  if ! docker image inspect "${new_image}" >/dev/null 2>&1; then
    warn "本地尚无目标镜像 ${new_image}，无法在备份前预检镜像 Schema（待镜像就绪后可再次核验）"
    return 0
  fi

  local ver_out="" img_schema=""
  ver_out="$(MSYS_NO_PATHCONV=1 docker run --rm "${new_image}" cli version 2>/dev/null || true)"
  img_schema="$(printf '%s\n' "${ver_out}" | sed -nE 's/^.*Schema:[[:space:]]*v?([0-9]+).*$/\1/p' | head -n1)"
  [[ "${img_schema}" =~ ^[1-9][0-9]*$ ]] || return 0

  if ! try_resolve_env_db_target; then
    _schema_chk_fail "拒绝升级：无法解析当前数据库目标以执行 Schema 防降级检查（${ENV_DB_ERR:-未知错误}）；如确认应急跳过请显式传 --skip-schema-check"
    return 1
  fi
  local cur_schema_raw="" q_rc=0
  local query_sql="SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = true;"
  if [[ "${ENV_DB_MODE}" == "builtin" ]]; then
    if ! has_builtin_postgres_running; then
      _schema_chk_fail "拒绝升级：内置 postgres 容器未运行，无法执行 Schema 防降级检查；如确认应急跳过请显式传 --skip-schema-check"
      return 1
    fi
    local db_user="${POSTGRES_USER:-$(read_env_val POSTGRES_USER linketic)}"
    cur_schema_raw="$(dc exec -T postgres psql -U "${db_user}" -d "${ENV_DB_NAME}" -v ON_ERROR_STOP=1 -t -A -c "${query_sql}" 2>/dev/null)" || q_rc=$?
  elif [[ "${ENV_DB_MODE}" == "external" ]]; then
    local dsn="$(read_env_val POSTGRES_MIGRATE_DSN)"
    [[ -n "${dsn}" ]] || dsn="$(read_env_val POSTGRES_DSN)"
    if ! setup_pg_env_from_dsn "${dsn}"; then
      _schema_chk_fail "拒绝升级：无法解析外接数据库连接串以执行 Schema 防降级检查（已脱敏）；如确认应急跳过请显式传 --skip-schema-check"
      return 1
    fi
    if command -v psql >/dev/null 2>&1; then
      cur_schema_raw="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "${query_sql}" 2>/dev/null)" || q_rc=$?
    elif command -v docker >/dev/null 2>&1; then
      local pgpass_mount="${TEMP_PGPASS}"
      if command -v cygpath >/dev/null 2>&1; then
        pgpass_mount="$(cygpath -m "${TEMP_PGPASS}")"
      fi
      cur_schema_raw="$(MSYS_NO_PATHCONV=1 docker run --rm --network "${DOCKER_BACKUP_NETWORK:-host}" \
        -v "${pgpass_mount}:/tmp/pgpass.ro:ro" \
        -e "PGHOST=${PGHOST}" -e "PGPORT=${PGPORT}" -e "PGUSER=${PGUSER}" -e "PGDATABASE=${PGDATABASE}" \
        -e "PGPASSFILE=/tmp/pgpass" ${PGSSLMODE:+-e "PGSSLMODE=${PGSSLMODE}"} \
        "${PG_TOOL_IMAGE}" sh -eu -c 'umask 077; cp /tmp/pgpass.ro /tmp/pgpass; chmod 0600 /tmp/pgpass; exec psql -w -v ON_ERROR_STOP=1 -t -A -c "$1"' sh "${query_sql}" 2>/dev/null)" || q_rc=$?
    else
      cleanup_temp_pgpass
      _schema_chk_fail "拒绝升级：缺少 psql 与 docker，无法查询外接库 goose_db_version 执行防降级检查；如确认应急跳过请显式传 --skip-schema-check"
      return 1
    fi
    cleanup_temp_pgpass
  else
    _schema_chk_fail "拒绝升级：未知数据库模式（${ENV_DB_MODE:-empty}），无法执行 Schema 防降级检查；如确认应急跳过请显式传 --skip-schema-check"
    return 1
  fi

  local cur_schema
  cur_schema="$(printf '%s' "${cur_schema_raw}" | tr -d '[:space:]')"
  if (( q_rc != 0 )) || ! [[ "${cur_schema}" =~ ^[0-9]+$ ]]; then
    _schema_chk_fail "拒绝升级：查询当前数据库 goose_db_version 失败或返回值无效（target=${ENV_DB_HOST}:${ENV_DB_PORT}/${ENV_DB_NAME}，exit=${q_rc}），已按 fail-closed 原则中止；请排查数据库连通性或应急时显式传 --skip-schema-check"
    return 1
  fi
  if [[ "${cur_schema}" =~ ^[1-9][0-9]*$ ]] && (( 10#${img_schema} < 10#${cur_schema} )); then
    _schema_chk_fail "拒绝升级：检测到 Schema 降级！当前数据库 goose_db_version=v${cur_schema}，目标镜像 ${new_image} 期望 Schema=v${img_schema}。如需回退请改用 ./docker-ctl.sh rollback ${new_image}"
    return 1
  fi
}

cmd_upgrade() {
  local new_image="" external_backup="" expected_sha="" allow_source="" skip_schema_check=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --external-backup)
        [[ $# -ge 2 ]] || die "--external-backup 需要指定已核验的 .dump 备份文件路径"
        external_backup="${2:-}"; shift 2 ;;
      --external-backup=*) external_backup="${1#*=}"; shift ;;
      --sha256)
        [[ $# -ge 2 ]] || die "--sha256 需要指定 64 位十六进制摘要"
        expected_sha="${2:-}"; shift 2 ;;
      --sha256=*) expected_sha="${1#*=}"; shift ;;
      --allow-source)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        allow_source="${2:-}"; shift 2 ;;
      --allow-source=*)
        allow_source="${1#*=}"
        [[ -n "${allow_source}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        shift ;;
      --skip-schema-check) skip_schema_check=1; shift ;;
      -*) die "未知 upgrade 参数：$1（用法：./docker-ctl.sh upgrade <新镜像标签> [--external-backup <已核验备份文件>] [--sha256 <64位hex>] [--allow-source <host:port>] [--skip-schema-check]）" ;;
      *)
        if [[ -z "${new_image}" ]]; then
          new_image="$1"; shift
        else
          die "多余的参数：$1"
        fi
        ;;
    esac
  done
  [[ -n "${new_image}" ]] || die "请指定新版本镜像（例如：linketic/linketic:1.2.7）"
  check_env
  resolve_gateway_mode "upgrade"

  local prev_image env_bak
  prev_image="$(read_env_val LINKETIC_IMAGE)"

  if [[ -n "${external_backup}" ]]; then
    info "强校验外部数据库备份归档：${external_backup}..."
    verify_backup_artifact "${external_backup}" "upgrade" "${expected_sha}" "${allow_source}"
    _check_upgrade_schema_not_downgrade "${new_image}" "${skip_schema_check}"
  else
    # 备份前先做 Schema 防降级预检（避免降级包或异常库浪费一次备份）
    _check_upgrade_schema_not_downgrade "${new_image}" "${skip_schema_check}"
    info "升级前先执行数据库备份（当前镜像：${prev_image} -> 目标镜像：${new_image}）..."
    cmd_backup
  fi

  env_bak="$(create_env_backup "upgrade")"
  _cmd_upgrade_apply "${new_image}" "${prev_image}" "${env_bak}" "0"
}

cmd_upgrade_local() {
  local raw_ver="" rel_dir="" bundle_arg="" images_arg="" checksums_arg=""
  local external_backup="" expected_sha="" allow_source="" skip_schema_check=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "--version 需要指定版本号"
        raw_ver="$2"; shift 2 ;;
      --version=*) raw_ver="${1#*=}"; shift ;;
      --dir)
        [[ $# -ge 2 ]] || die "--dir 需要指定目录路径"
        rel_dir="$2"; shift 2 ;;
      --dir=*) rel_dir="${1#*=}"; shift ;;
      --bundle)
        [[ $# -ge 2 ]] || die "--bundle 需要指定文件路径"
        bundle_arg="$2"; shift 2 ;;
      --bundle=*) bundle_arg="${1#*=}"; shift ;;
      --images)
        [[ $# -ge 2 ]] || die "--images 需要指定文件路径"
        images_arg="$2"; shift 2 ;;
      --images=*) images_arg="${1#*=}"; shift ;;
      --checksums)
        [[ $# -ge 2 ]] || die "--checksums 需要指定 SHA256SUMS 文件路径"
        checksums_arg="$2"; shift 2 ;;
      --checksums=*) checksums_arg="${1#*=}"; shift ;;
      --external-backup)
        [[ $# -ge 2 ]] || die "--external-backup 需要指定已核验的 .dump 备份文件路径"
        external_backup="${2:-}"; shift 2 ;;
      --external-backup=*) external_backup="${1#*=}"; shift ;;
      --sha256)
        [[ $# -ge 2 ]] || die "--sha256 需要指定 64 位十六进制摘要"
        expected_sha="${2:-}"; shift 2 ;;
      --sha256=*) expected_sha="${1#*=}"; shift ;;
      --allow-source)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        allow_source="${2:-}"; shift 2 ;;
      --allow-source=*)
        allow_source="${1#*=}"
        [[ -n "${allow_source}" ]] || die "--allow-source 需要指定合法的 <host:port> 或 IPv6 <[host]:port>"
        shift ;;
      --skip-schema-check) skip_schema_check=1; shift ;;
      *) die "未知 upgrade-local 参数：$1（用法：./docker-ctl.sh upgrade-local --version <ver> (--dir <dir> | --bundle <f> --images <f> --checksums <f>) [--external-backup <dump>] [--sha256 <hex>] [--allow-source <host:port>] [--skip-schema-check]）" ;;
    esac
  done

  # 1. 最先执行发布双文件严格校验（任何失败立即退出，绝不触碰 .env / 编排 / 镜像 / 容器）
  resolve_release_inputs "${raw_ver}" "${rel_dir}" "${bundle_arg}" "${images_arg}" "${checksums_arg}"
  strict_verify_checksum_pair "${RESOLVED_RELEASE_VER}" "${RESOLVED_BUNDLE_PATH}" "${RESOLVED_IMAGES_PATH}" "${RESOLVED_CHECKSUMS_PATH}"
  local norm_ver="${VERIFIED_RELEASE_VER}"
  local new_image="linketic/linketic:${norm_ver}"

  # 2. 检查环境、网关模式并严格匹配当前 Compose 路线（避免自定义文件名含 bt/1panel 子串误判）
  check_env
  resolve_gateway_mode "upgrade"
  local compose_base route_dir
  compose_base="$(basename "${COMPOSE_FILE}")"
  case "${compose_base}" in
    docker-compose.bt.yml) route_dir="bt" ;;
    docker-compose.1panel.yml) route_dir="1panel" ;;
    docker-compose.yml) route_dir="linux" ;;
    *)
      die "无法从编排文件名 ${compose_base} 精确识别部署路线（仅支持 docker-compose.yml、docker-compose.bt.yml、docker-compose.1panel.yml）"
      ;;
  esac
  info "发布双文件校验通过（version=${norm_ver}，路线=${route_dir}，编排=${compose_base}）"

  # 3. 确认当前部署目录上级存在或创建 0600 .env 持久备份
  local parent_dir env_parent_bak ts env_bak prev_image
  prev_image="$(read_env_val LINKETIC_IMAGE)"
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  parent_dir="$(dirname "${SCRIPT_DIR}")"
  if [[ -d "${parent_dir}" && -w "${parent_dir}" ]]; then
    env_parent_bak="${parent_dir}/.env.pre-upgrade-${norm_ver}-${ts}.bak"
  else
    mkdir -p "${BACKUP_DIR}"
    chmod 700 "${BACKUP_DIR}"
    env_parent_bak="${BACKUP_DIR}/.env.pre-upgrade-${norm_ver}-${ts}.bak"
  fi
  ( umask 077; cp -p "${ENV_FILE}" "${env_parent_bak}" )
  chmod 600 "${env_parent_bak}"
  env_bak="$(create_env_backup "upgrade")"
  info "已创建 0600 .env 备份：${env_parent_bak}"

  # 4. 数据库备份（仅执行一次，绝不重复备份）
  local db_backup_ref=""
  if [[ -n "${external_backup}" ]]; then
    info "强校验外部数据库备份归档：${external_backup}..."
    verify_backup_artifact "${external_backup}" "upgrade" "${expected_sha}" "${allow_source}"
    db_backup_ref="${external_backup}"
  else
    info "升级前执行数据库备份（当前镜像：${prev_image} -> 目标镜像：${new_image}）..."
    cmd_backup
    db_backup_ref="${LAST_BACKUP_FILE:-${BACKUP_DIR}}"
  fi

  # 5. 安全解压 bundle 至临时目录并仅同步对应路线的受管文件（绝对不覆盖 .env 与 backups/）
  LOCAL_EXTRACT_TMP="$(mktemp -d -t lk-local-bundle-XXXXXX)"
  MANAGED_BAK_TMP="$(mktemp -d -t lk-managed-bak-XXXXXX)"
  if ! tar -xzf "${RESOLVED_BUNDLE_PATH}" --no-same-owner -C "${LOCAL_EXTRACT_TMP}"; then
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    die "解压 docker-bundle 失败：${RESOLVED_BUNDLE_PATH}"
  fi
  local src_route="${LOCAL_EXTRACT_TMP}/${route_dir}"
  if [[ ! -d "${src_route}" ]]; then
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    die "docker-bundle 中缺少路线目录 ${route_dir}/"
  fi
  _backup_managed_files "${MANAGED_BAK_TMP}"
  if ! _sync_route_managed_files "${src_route}"; then
    _restore_managed_files "${MANAGED_BAK_TMP}"
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    die "同步路线 ${route_dir}/ 受管文件失败，已还原原受管文件与 .env"
  fi
  info "已同步路线 ${route_dir}/ 受管文件（已保护现有 .env 与 backups/）"

  # 6. 加载离线镜像并验证目标镜像 cli version 精确等于目标版本
  info "正在加载离线镜像归档：${RESOLVED_IMAGES_PATH}..."
  if ! docker load -i "${RESOLVED_IMAGES_PATH}"; then
    _restore_managed_files "${MANAGED_BAK_TMP}"
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    die "docker load 失败，已还原原受管文件与 .env"
  fi
  local ver_out="" parsed_ver=""
  ver_out="$(MSYS_NO_PATHCONV=1 docker run --rm "${new_image}" cli version 2>/dev/null || true)"
  parsed_ver="$(printf '%s\n' "${ver_out}" | sed -nE 's/^Linketic[[:space:]]+v?([0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?).*/\1/p' | head -n1)"
  if [[ -z "${parsed_ver}" ]]; then
    parsed_ver="$(printf '%s\n' "${ver_out}" | sed -nE 's/^v?([0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?)[[:space:]]*$/\1/p' | head -n1)"
  fi
  if [[ "${parsed_ver}" != "${norm_ver}" ]]; then
    _restore_managed_files "${MANAGED_BAK_TMP}"
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    die "目标镜像 ${new_image} 版本核验失败（expected=${norm_ver}，actual=${parsed_ver:-empty}），已还原原受管文件与 .env"
  fi
  info "镜像加载与版本核验通过：${new_image}（version=${parsed_ver}）"

  # 6.5 镜像加载后执行 Schema 防降级检查（失败时还原受管文件与 .env 并中止切换）
  if ! _check_upgrade_schema_not_downgrade "${new_image}" "${skip_schema_check}" "return"; then
    _restore_managed_files "${MANAGED_BAK_TMP}"
    restore_env_backup "${env_bak}"
    _print_local_recovery_hint "${prev_image}" "${env_parent_bak}" "${db_backup_ref}"
    cleanup_local_upgrade_temps
    exit 1
  fi

  # 7. 复用升级切换阶段（仅释放解压临时目录，保留 MANAGED_BAK_TMP 至 _cmd_upgrade_apply 结束，失败时同步还原受管文件与 .env）
  if [[ -n "${LOCAL_EXTRACT_TMP:-}" && -d "${LOCAL_EXTRACT_TMP}" ]]; then
    rm -rf "${LOCAL_EXTRACT_TMP}" 2>/dev/null || true
  fi
  LOCAL_EXTRACT_TMP=""
  _cmd_upgrade_apply "${new_image}" "${prev_image}" "${env_bak}" "1" "${env_parent_bak}" "${db_backup_ref}" "${norm_ver}" "${MANAGED_BAK_TMP}"
}

cmd_rollback() {
  local old_image="${1:-}"
  [[ -n "${old_image}" ]] || die "请指定要回滚的历史镜像标签（例如：linketic/linketic:1.2.2）"
  check_env
  resolve_gateway_mode "rollback"
  check_rollback_compatibility "${old_image}"

  local prev_image target_ver env_bak
  prev_image="$(read_env_val LINKETIC_IMAGE)"
  target_ver="$(extract_expected_version "${old_image}")"
  if [[ -z "${target_ver}" ]]; then
    target_ver="${ROLLBACK_TARGET_VERSION:-}"
  fi
  env_bak="$(create_env_backup "rollback")"

  if (( GATEWAY_MODE_NEEDS_PERSIST == 1 )); then
    update_env_key "GATEWAY_MODE" "${EFFECTIVE_GATEWAY_MODE}"
    info "已将 GATEWAY_MODE=${EFFECTIVE_GATEWAY_MODE} 同步写入 ${ENV_FILE}（权限 0600）"
    GATEWAY_MODE_NEEDS_PERSIST=0
  fi

  info "正在回滚至镜像：${old_image}（保留所有数据卷，不执行破坏性 DDL；网关模式=${EFFECTIVE_GATEWAY_MODE}；已保存可恢复副本 ${env_bak}）..."
  update_env_image "${old_image}"
  if ! dc config -q; then
    restore_env_backup "${env_bak}"
    die "回滚编排配置校验失败，已自动恢复原 .env"
  fi
  if ! dc up -d --no-deps core-api edge-router worker analytics-worker gateway; then
    restore_env_backup "${env_bak}"
    printf '[docker-ctl][ERROR] 回滚启动容器失败；已自动还原原 %s（回滚前镜像：%s）\n' "${ENV_FILE}" "${prev_image}" >&2
    exit 1
  fi
  if ! wait_stack_ready "${target_ver}"; then
    restore_env_backup "${env_bak}"
    printf '[docker-ctl][ERROR] 回滚后健康检查或目标版本校验未通过；已自动还原原 %s（回滚前镜像：%s），请立即运行 ./docker-ctl.sh status 与 logs 排查\n' "${ENV_FILE}" "${prev_image}" >&2
    exit 1
  fi
  rm -f "${env_bak}"
  info "回滚成功并已通过全部健康与目标版本校验（${old_image}）"
}

cmd_release_gate() {
  # 宿主机侧 bundle/env 校验（严禁向 stdout 打印提示，确保 --json 模式输出严格纯 JSON）
  check_env
  if [[ ! -s "${COMPOSE_FILE}" ]]; then
    die "缺少或空的编排文件：${COMPOSE_FILE}"
  fi
  if LC_ALL=C grep -q $'\r' "${ENV_FILE}"; then
    die "${ENV_FILE} 含 Windows 换行符 (CRLF)，请执行 sed -i 's/\\r$//' ${ENV_FILE} 修复"
  fi
  if ! dc config -q 1>&2; then
    die "宿主机编排配置校验失败（dc config -q）"
  fi

  local has_root=0
  local has_deploy_mode=0
  local arg
  for arg in "$@"; do
    case "${arg}" in
      --root|--root=*|-root|-root=*) has_root=1 ;;
      --deploy-mode|--deploy-mode=*|-deploy-mode|-deploy-mode=*) has_deploy_mode=1 ;;
    esac
  done

  local rg_args=()
  if (( has_root == 0 )); then
    rg_args+=(--root /app)
  fi
  if (( has_deploy_mode == 0 )); then
    rg_args+=(--deploy-mode docker)
  fi

  local rc=0
  dc exec -T core-api /app/bin/linketic-cli release-gate "${rg_args[@]}" "$@" || rc=$?
  return "${rc}"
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
  resources) cmd_resources ;;
  logs) cmd_logs "$@" ;;
  version) cmd_version ;;
  admin-init) cmd_admin_init "$@" ;;
  admin-recover) cmd_admin_recover "$@" ;;
  apply-domain) cmd_apply_domain ;;
  backup) cmd_backup "$@" ;;
  check-empty-db) cmd_check_empty_db "$@" ;;
  verify-backup) cmd_verify_backup "$@" ;;
  verify-release-files) cmd_verify_release_files "$@" ;;
  restore) cmd_restore "$@" ;;
  upgrade) cmd_upgrade "$@" ;;
  upgrade-local) cmd_upgrade_local "$@" ;;
  rollback) cmd_rollback "$@" ;;
  release-gate) cmd_release_gate "$@" ;;
  *) die "未知命令：${ACTION}（运行 ./docker-ctl.sh help 查看全部命令）" ;;
esac
