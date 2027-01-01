#!/usr/bin/env bash
# Linketic Linux 原生首次安装入口（建议全新 Debian 13 x86_64 专用机 + systemd + Caddy）
# 支持模式：
#   --check     只读检测平台、资源、时间、端口、已有面板/反代/Docker/实例与外部依赖
#   --plan      中文问答配置预览（隐藏敏感输入，列出待变更/缺项/影响，绝不写入生产）
#   --install   受锁分步安装（支持中断续装、二次运行保护已有密钥与数据、区分迁移/运行角色）
# 安全红线：
#   - 严禁接管或覆盖已有宝塔、1Panel、Nginx、Caddy 站点配置
#   - 严禁打印明文密码、DSN 或加密密钥
#   - 严禁在生产路径启用 fixture / mailpit / dev-login
set -euo pipefail

MODE=""
PKG_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_ROOT="${LINKETIC_ROOT:-/opt/linketic}"
DATA_DIR="${LINKETIC_DATA_DIR:-/var/lib/linketic}"
LOG_DIR="${LINKETIC_LOG_DIR:-/var/log/linketic}"
BACKUP_DIR="${LINKETIC_BACKUP_ROOT:-/opt/linketic/backups}"
STATE_DIR="${LINKETIC_INSTALL_STATE_DIR:-/var/lib/linketic/install-state}"
ENV_FILE="${LINKETIC_ENV_FILE:-/opt/linketic/.env}"
RUN_USER="${LINKETIC_RUN_USER:-linketic}"
RUN_GROUP="${LINKETIC_RUN_GROUP:-linketic}"
INPUT_ENV_FILE=""
ASSUME_YES=0
NON_INTERACTIVE=0
ALLOW_TEST_HOSTS=0
SKIP_START=0
SKIP_CLICKHOUSE=0

usage() {
  cat <<'EOF'
Linketic 原生安装器 (ops/install.sh)

用法:
  bash ops/install.sh --check   [--install-root /opt/linketic] [--env-file PATH]
  bash ops/install.sh --plan    [--env-file PATH] [--non-interactive]
  bash ops/install.sh --install [--env-file PATH] [--yes] [--non-interactive] [--skip-start]

选项:
  --check             只读环境与冲突检测（可重复执行）
  --plan              配置预览（不写入任何目标系统目录或数据库）
  --install           执行首次安装（分步落状态，失败可续，二次运行保护已有密钥与数据）
  --install-root DIR  安装根目录（默认 /opt/linketic）
  --env-file PATH     预设环境配置模板文件（不覆盖已有目标 .env 密钥）
  --yes               跳过交互式最终确认（用于自动化验收）
  --non-interactive   非交互模式（缺少必填项直接报错）
  --allow-test-hosts  允许本地/测试域名（仅隔离演练使用，生产严禁开启）
  --skip-start        仅安装文件与渲染配置，暂不启用/启动 systemd 服务
  --skip-clickhouse   暂不初始化 ClickHouse 分析表
  -h, --help          显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --plan) MODE="plan"; shift ;;
    --install) MODE="install"; shift ;;
    --install-root) INSTALL_ROOT="$2"; BACKUP_DIR="${INSTALL_ROOT}/backups"; ENV_FILE="${INSTALL_ROOT}/.env"; shift 2 ;;
    --env-file) INPUT_ENV_FILE="$2"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    --allow-test-hosts) ALLOW_TEST_HOSTS=1; shift ;;
    --skip-start) SKIP_START=1; shift ;;
    --skip-clickhouse) SKIP_CLICKHOUSE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$MODE" ]]; then
  echo "请指定运行模式：--check、--plan 或 --install" >&2
  usage >&2
  exit 2
fi

redact() {
  printf '%s' "${1:-}" | sed -E \
    -e 's#((postgres(ql)?|redis(s)?|clickhouse|https?)://[^:/[:space:]@]+:)[^@[:space:]/]+@#\1***@#gi' \
    -e 's#([Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn])=[^[:space:]&;]+#\1=***#g'
}

read_env_key() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  local raw line k val first_ch last_ch found=""
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    line="${raw%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "$line" == *=* ]] || continue
    k="${line%%=*}"
    val="${line#*=}"
    k="${k%"${k##*[![:space:]]}"}"
    [[ "$k" == "$key" ]] || continue
    if [[ ${#val} -ge 2 ]]; then
      first_ch="${val:0:1}"
      last_ch="${val: -1}"
      if [[ "$first_ch" == "'" && "$last_ch" == "'" ]]; then
        val="${val:1:${#val}-2}"
      elif [[ "$first_ch" == '"' && "$last_ch" == '"' ]]; then
        val="${val:1:${#val}-2}"
        val="${val//\\\"/\"}"
        val="${val//\\\$/\$}"
        val="${val//\\\`/\`}"
        val="${val//\\\\/\\}"
      fi
    fi
    found="$val"
  done < "$file"
  printf '%s' "$found"
}

port_in_use() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -qE ":${p}[[:space:]]"
    return $?
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | grep -qE ":${p}[[:space:]]"
    return $?
  fi
  return 1
}

host_from_origin() {
  local raw="${1:-}"
  raw="${raw%$'\r'}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  raw="${raw,,}"
  raw="${raw#http://}"
  raw="${raw#https://}"
  raw="${raw%%/*}"
  raw="${raw%%\?*}"
  raw="${raw%%#*}"
  if [[ "$raw" == *@* ]]; then
    raw="${raw##*@}"
  fi
  if [[ "$raw" == \[*\]* ]]; then
    raw="${raw#\[}"
    raw="${raw%%\]*}"
  else
    raw="${raw%%:*}"
  fi
  raw="${raw%.}"
  printf '%s' "$raw"
}

gen_rand_b64() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 | tr -d '\r\n'
  else
    head -c 32 /dev/urandom | base64 | tr -d '\r\n'
  fi
}

gen_rand_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 | tr -d '\r\n'
  else
    od -An -N32 -tx1 /dev/urandom | tr -d ' \r\n'
  fi
}

# ============================================================================
# 只读环境与冲突检测
# ============================================================================
run_check() {
  local issues=0
  local warns=0
  echo "=== Linketic 原生部署只读环境检查 ==="

  # 1. 发行版与架构
  local os_pretty="未知" os_id="unknown" os_ver=""
  if [[ -f /etc/os-release ]]; then
    # shellcheck disable=SC1091
    source /etc/os-release
    os_pretty="${PRETTY_NAME:-$NAME}"
    os_id="${ID:-unknown}"
    os_ver="${VERSION_ID:-}"
  fi
  local arch; arch="$(uname -m)"
  echo "[平台] 系统=${os_pretty} | 架构=${arch}"
  if [[ "$arch" != "x86_64" && "$arch" != "amd64" ]]; then
    echo "  [阻断] 当前架构 ${arch} 非推荐 x86_64/amd64（请确认发行包匹配架构）"
    issues=$((issues + 1))
  fi
  if [[ "$os_id" == "debian" && "$os_ver" == "13" ]]; then
    echo "  [通过] 首选受支持发行版 Debian 13"
  else
    echo "  [提示] 首选验证路线为 Debian 13 x86_64；其他发行版请在隔离机复验后再上线"
    warns=$((warns + 1))
  fi

  # 2. CPU / 内存 / 磁盘 / 时区时间
  local cpus="?" mem_mb="?" disk_gb="?"
  cpus="$(nproc 2>/dev/null || echo "?")"
  if [[ -r /proc/meminfo ]]; then
    mem_mb="$(awk '/MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo)"
  fi
  local probe_dir="$INSTALL_ROOT"
  [[ -d "$probe_dir" ]] || probe_dir="/"
  disk_gb="$(df -BG "$probe_dir" 2>/dev/null | awk 'NR==2 {gsub(/G/,"",$4); print $4}' || echo "?")"
  echo "[资源] CPU=${cpus} 核 | 内存=${mem_mb} MB | 可用磁盘(${probe_dir})=${disk_gb} GB | UTC=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [[ "$mem_mb" =~ ^[0-9]+$ && "$mem_mb" -lt 1800 ]]; then
    echo "  [提示] 内存低于 2GB（当前 ${mem_mb}MB），建议至少 2核2GB（含本地数据库建议 >= 4GB）"
    warns=$((warns + 1))
  fi
  if [[ "$disk_gb" =~ ^[0-9]+$ && "$disk_gb" -lt 10 ]]; then
    echo "  [阻断] 可用磁盘不足 10GB（当前 ${disk_gb}GB）"
    issues=$((issues + 1))
  fi

  # 3. 已有面板、反代与容器检测（绝不接管现有站点）
  echo "[共存检测]"
  local has_conflict=0
  if [[ -d /www/server/panel ]]; then
    echo "  [发现] 检测到宝塔面板（/www/server/panel）：建议改用 Docker 宝塔路线或独立专用机，绝不覆盖现有站点！"
    has_conflict=1; warns=$((warns + 1))
  fi
  if [[ -d /opt/1panel ]] || command -v 1pctl >/dev/null 2>&1; then
    echo "  [发现] 检测到 1Panel 面板：建议改用 Docker 1Panel 路线或独立专用机，绝不接管 OpenResty！"
    has_conflict=1; warns=$((warns + 1))
  fi
  if command -v nginx >/dev/null 2>&1; then
    echo "  [发现] 检测到 Nginx：如需共存，请仅反代至 127.0.0.1:18080-18082，勿抢占 80/443"
    has_conflict=1; warns=$((warns + 1))
  fi
  if command -v caddy >/dev/null 2>&1; then
    echo "  [发现] 检测到 Caddy：安装器将仅生成独立片段 linketic.caddy，不覆盖已有 /etc/caddy/Caddyfile"
  else
    echo "  [提示] 未检测到 Caddy（HTTPS 入口需自行安装 Caddy 或配置外置反代）"
    warns=$((warns + 1))
  fi
  if command -v docker >/dev/null 2>&1; then
    echo "  [发现] 检测到 Docker：若计划与现有容器共存，请核对端口与卷隔离"
  fi
  if [[ "$has_conflict" -eq 0 ]]; then
    echo "  [通过] 未发现宝塔/1Panel/Nginx 面板冲突"
  fi

  # 4. 端口占用检查
  echo "[端口检测]"
  for p in 80 443 18080 18081 18082 18083 18084; do
    if port_in_use "$p"; then
      if [[ "$p" -eq 80 || "$p" -eq 443 ]]; then
        echo "  [提示] 端口 ${p} 已被占用（若为已有反代请采用共存配置，不要重复抢占）"
        warns=$((warns + 1))
      else
        echo "  [提示] 内部端口 ${p} 已被占用（如为 Linketic 已在运行则属于预期；否则请排查冲突）"
        warns=$((warns + 1))
      fi
    fi
  done

  # 5. 依赖与工具
  echo "[工具与外部依赖]"
  for tool in tar sha256sum curl psql pg_dump pg_restore systemctl flock; do
    if command -v "$tool" >/dev/null 2>&1; then
      echo "  [通过] $tool"
    else
      echo "  [提示] 缺少 $tool（正式安装与在线备份需要）"
      warns=$((warns + 1))
    fi
  done

  # 6. 已有安装与包完整性检查
  if [[ -f "${ENV_FILE}" ]]; then
    echo "[已有实例] 检测到 ${ENV_FILE}（二次运行将严格保护现有密钥与数据，绝不覆盖重置）"
  fi
  if [[ -x "${PKG_ROOT}/bin/linketic-cli" ]]; then
    echo "[发行包门禁]"
    "${PKG_ROOT}/bin/linketic-cli" release-gate --root "${PKG_ROOT}" --mode installable || {
      echo "  [阻断] 当前发行包未通过「工程可安装」门禁"
      issues=$((issues + 1))
    }
  fi

  echo "----------------------------------------------------------------"
  echo "检查汇总：阻断项=${issues}，提示项=${warns}"
  if [[ "$issues" -gt 0 ]]; then
    echo "结论：存在阻断项，请修复后再运行 --plan / --install。"
    return 1
  fi
  echo "结论：基础检查通过，可继续运行 bash ops/install.sh --plan。"
  return 0
}

# ============================================================================
# 交互/模板配置收集（不回显敏感信息）
# ============================================================================
CFG_APP_ENV="staging"
CFG_REGION="global"
CFG_BRAND="Linketic"
CFG_WEB_ORIGIN=""
CFG_APP_ORIGIN=""
CFG_STAFF_ORIGIN=""
CFG_SHORT_HOST=""
CFG_FILE_HOST=""
CFG_SAAS_TARGET=""
CFG_PG_MIGRATE_DSN=""
CFG_PG_DSN=""
CFG_PG_RUNTIME_ROLE=""
CFG_REDIS_URL=""
CFG_CLICKHOUSE_DSN=""
CFG_S3_ENDPOINT=""
CFG_S3_BUCKET=""
CFG_S3_REGION=""
CFG_S3_AK=""
CFG_S3_SK=""

prompt_value() {
  local var_name="$1" label="$2" default_val="$3" is_secret="${4:-0}"
  local current="${!var_name}"
  if [[ -n "$current" ]]; then
    return 0
  fi
  if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
    if [[ -n "$default_val" ]]; then
      printf -v "$var_name" '%s' "$default_val"
    fi
    return 0
  fi
  local input=""
  if [[ "$is_secret" -eq 1 ]]; then
    read -r -s -p "${label}（输入不回显）: " input || true
    echo ""
  else
    if [[ -n "$default_val" ]]; then
      read -r -p "${label} [默认 ${default_val}]: " input || true
    else
      read -r -p "${label}: " input || true
    fi
  fi
  if [[ -z "$input" ]]; then
    input="$default_val"
  fi
  printf -v "$var_name" '%s' "$input"
}

load_config_inputs() {
  local src="${INPUT_ENV_FILE:-}"
  if [[ -z "$src" && -f "$ENV_FILE" ]]; then
    src="$ENV_FILE"
  fi
  if [[ -n "$src" && -f "$src" ]]; then
    CFG_APP_ENV="$(read_env_key "$src" APP_ENV)"; CFG_APP_ENV="${CFG_APP_ENV:-staging}"
    CFG_REGION="$(read_env_key "$src" REGION)"; CFG_REGION="${CFG_REGION:-global}"
    CFG_BRAND="$(read_env_key "$src" BRAND_NAME)"; CFG_BRAND="${CFG_BRAND:-Linketic}"
    CFG_WEB_ORIGIN="$(read_env_key "$src" WEB_ORIGIN)"
    CFG_APP_ORIGIN="$(read_env_key "$src" APP_ORIGIN)"
    CFG_STAFF_ORIGIN="$(read_env_key "$src" STAFF_ORIGIN)"
    CFG_SHORT_HOST="$(read_env_key "$src" SHORT_HOST)"
    CFG_FILE_HOST="$(read_env_key "$src" FILE_HOST)"
    CFG_SAAS_TARGET="$(read_env_key "$src" SAAS_TARGET)"
    CFG_PG_MIGRATE_DSN="$(read_env_key "$src" POSTGRES_MIGRATE_DSN)"
    CFG_PG_DSN="$(read_env_key "$src" POSTGRES_DSN)"
    CFG_PG_RUNTIME_ROLE="$(read_env_key "$src" POSTGRES_RUNTIME_ROLE)"
    CFG_REDIS_URL="$(read_env_key "$src" REDIS_URL)"
    CFG_CLICKHOUSE_DSN="$(read_env_key "$src" CLICKHOUSE_DSN)"
    CFG_S3_ENDPOINT="$(read_env_key "$src" S3_ENDPOINT)"
    CFG_S3_BUCKET="$(read_env_key "$src" S3_PRIVATE_BUCKET)"
    CFG_S3_REGION="$(read_env_key "$src" S3_REGION)"
    CFG_S3_AK="$(read_env_key "$src" S3_ACCESS_KEY_ID)"
    CFG_S3_SK="$(read_env_key "$src" S3_SECRET_ACCESS_KEY)"
  fi

  prompt_value CFG_APP_ENV "运行环境（staging/production）" "staging" 0
  prompt_value CFG_REGION "部署区域（global/cn）" "global" 0
  prompt_value CFG_BRAND "站点品牌名称" "Linketic" 0
  prompt_value CFG_WEB_ORIGIN "官网地址（如 https://www.example.com）" "" 0
  prompt_value CFG_APP_ORIGIN "用户控制台地址（如 https://app.example.com）" "" 0
  prompt_value CFG_STAFF_ORIGIN "运营后台地址（如 https://admin.example.com）" "" 0
  prompt_value CFG_SHORT_HOST "短链公共域名（如 s.example.com）" "" 0
  prompt_value CFG_FILE_HOST "文件分发域名（如 f.example.com）" "" 0
  prompt_value CFG_SAAS_TARGET "自定义域名 CNAME 目标" "$CFG_SHORT_HOST" 0
  prompt_value CFG_PG_DSN "运行角色 PostgreSQL 连接串（POSTGRES_DSN）" "" 1
  prompt_value CFG_PG_MIGRATE_DSN "迁移角色 PostgreSQL 连接串（可选，留空则复用运行连接串）" "" 1
  prompt_value CFG_PG_RUNTIME_ROLE "运行专用数据库角色名（可选，最小权限授权）" "" 0
  prompt_value CFG_REDIS_URL "Redis 连接串（REDIS_URL）" "" 1
  prompt_value CFG_CLICKHOUSE_DSN "ClickHouse 连接串（可选）" "" 1
  prompt_value CFG_S3_ENDPOINT "私有 S3/R2 Endpoint（可选）" "" 0
  prompt_value CFG_S3_BUCKET "私有 S3/R2 桶名（可选）" "" 0
  prompt_value CFG_S3_REGION "私有 S3/R2 区域（可选）" "auto" 0
  prompt_value CFG_S3_AK "私有 S3/R2 AccessKey ID（可选）" "" 1
  prompt_value CFG_S3_SK "私有 S3/R2 SecretKey（可选）" "" 1
}

validate_required_config() {
  local miss=0
  for pair in \
    "WEB_ORIGIN:$CFG_WEB_ORIGIN" \
    "APP_ORIGIN:$CFG_APP_ORIGIN" \
    "STAFF_ORIGIN:$CFG_STAFF_ORIGIN" \
    "SHORT_HOST:$CFG_SHORT_HOST" \
    "POSTGRES_DSN:$CFG_PG_DSN" \
    "REDIS_URL:$CFG_REDIS_URL"; do
    local k="${pair%%:*}" v="${pair#*:}"
    if [[ -z "$v" ]]; then
      echo "缺少必填配置: ${k}" >&2
      miss=$((miss + 1))
    fi
  done
  if [[ "$miss" -gt 0 ]]; then
    return 1
  fi
  return 0
}

print_plan() {
  echo "=== Linketic 安装计划预览（未写入任何生产文件或数据库） ==="
  echo "  安装根目录 : ${INSTALL_ROOT}"
  echo "  数据目录   : ${DATA_DIR}"
  echo "  日志目录   : ${LOG_DIR}"
  echo "  备份目录   : ${BACKUP_DIR}"
  echo "  环境文件   : ${ENV_FILE} ($( [[ -f "$ENV_FILE" ]] && echo "已存在 -> 保留现有密钥" || echo "将新建 0600" ))"
  echo "  运行用户   : ${RUN_USER}:${RUN_GROUP}"
  echo "  部署模式   : native (systemd + 独立 Caddy 片段)"
  echo "  环境/区域  : ${CFG_APP_ENV} / ${CFG_REGION}"
  echo "  官网/控制台/后台 : ${CFG_WEB_ORIGIN} | ${CFG_APP_ORIGIN} | ${CFG_STAFF_ORIGIN}"
  echo "  短链/文件/CNAME  : ${CFG_SHORT_HOST} | ${CFG_FILE_HOST:-$CFG_SHORT_HOST} | ${CFG_SAAS_TARGET:-$CFG_SHORT_HOST}"
  echo "  数据库连接 : $(redact "$CFG_PG_DSN")"
  if [[ -n "$CFG_PG_MIGRATE_DSN" ]]; then
    echo "  迁移连接   : $(redact "$CFG_PG_MIGRATE_DSN") (与运行角色分离)"
  fi
  echo "  Redis 连接 : $(redact "$CFG_REDIS_URL")"
  echo "  将执行步骤 :"
  echo "    1. 创建系统用户与独立目录（bin/static/product/db/ops/backups/logs/data）"
  echo "    2. 复制发行包文件（保留已有 .env 密钥与数据目录）"
  echo "    3. 若 ${ENV_FILE} 不存在，生成 0600 配置文件并随机生成独立 SESSION/FIELD/ANALYTICS 密钥"
  echo "    4. 执行 linketic-cli db-init 幂等初始化数据库（不导入测试用户或演示订单）"
  echo "    5. 执行 linketic-cli render-site 刷新三端静态站点与 runtime-config.js"
  echo "    6. 渲染 systemd 4 服务 unit、独立 Caddy 片段与 logrotate（不覆盖已有整份 Caddyfile）"
  echo "    7. 启动并验证 18080–18084 /livez 与 /readyz"
  echo "  后续必须动作："
  echo "    - 执行 ${INSTALL_ROOT}/ops/linketicctl admin init --email <你的邮箱> 创建首位超级管理员"
  echo "    - 正式开放前完成真实 SMTP/SES、扫描服务、法律签审、套餐审批与品牌 Logo 替换"
}

step_done() {
  local s="$1"
  [[ -f "${STATE_DIR}/install.state" ]] && grep -qx "$s" "${STATE_DIR}/install.state"
}

mark_step() {
  local s="$1"
  mkdir -p "$STATE_DIR"
  echo "$s" >> "${STATE_DIR}/install.state"
}

replace_literal_kv() {
  local src="$1" dst="$2" placeholder="$3" replacement="$4"
  LK_PH="$placeholder" LK_VAL="$replacement" awk '
    BEGIN { ph = ENVIRON["LK_PH"]; val = ENVIRON["LK_VAL"]; plen = length(ph) }
    {
      line = $0
      out = ""
      while ((idx = index(line, ph)) > 0) {
        out = out substr(line, 1, idx - 1) val
        line = substr(line, idx + plen)
      }
      print out line
    }
  ' "$src" > "$dst"
}

render_template() {
  local src="$1" dst="$2"
  local web_host app_host staff_host tmp_a tmp_b
  web_host="$(host_from_origin "$CFG_WEB_ORIGIN")"
  app_host="$(host_from_origin "$CFG_APP_ORIGIN")"
  staff_host="$(host_from_origin "$CFG_STAFF_ORIGIN")"
  tmp_a="${dst}.tmp-a.$$"
  tmp_b="${dst}.tmp-b.$$"
  cp "$src" "$tmp_a"
  local -a pairs=(
    "{{INSTALL_ROOT}}" "$INSTALL_ROOT"
    "{{DATA_DIR}}" "$DATA_DIR"
    "{{LOG_DIR}}" "$LOG_DIR"
    "{{BACKUP_DIR}}" "$BACKUP_DIR"
    "{{ENV_FILE}}" "$ENV_FILE"
    "{{RUN_USER}}" "$RUN_USER"
    "{{RUN_GROUP}}" "$RUN_GROUP"
    "{{WEB_HOST}}" "$web_host"
    "{{APP_HOST}}" "$app_host"
    "{{STAFF_HOST}}" "$staff_host"
    "{{SHORT_HOST}}" "$(host_from_origin "$CFG_SHORT_HOST")"
    "{{FILE_HOST}}" "$(host_from_origin "${CFG_FILE_HOST:-$CFG_SHORT_HOST}")"
  )
  local i
  for (( i = 0; i < ${#pairs[@]}; i += 2 )); do
    replace_literal_kv "$tmp_a" "$tmp_b" "${pairs[i]}" "${pairs[i+1]}"
    mv -f "$tmp_b" "$tmp_a"
  done
  mv -f "$tmp_a" "$dst"
}

write_initial_env() {
  if [[ -f "$ENV_FILE" ]]; then
    echo "[保护] 检测到已有 ${ENV_FILE}，跳过重写，严格保留现有密钥与配置。"
    chmod 0600 "$ENV_FILE" 2>/dev/null || true
    return 0
  fi
  local src="${INPUT_ENV_FILE:-}"
  local migrate_env_file="${ENV_FILE}.migrate"
  local session_secret="" field_key="" analytics_key="" cookie_secure="true"
  local mail_mode="" auth_mode="" threat_mode="" filescan_mode="" billing_mode="" domain_mode=""
  local s3_public_endpoint="" s3_public_host="" trusted_proxy_cidrs="" clickhouse_http_url=""
  local allow_real_email="" allow_external_publish="" allow_paid_checkout=""
  local upgrade_dir="" upgrade_helper_cmd="" upgrade_allow_live_exec=""
  local input_cookie_secure=""
  if [[ -n "$src" && -f "$src" ]]; then
    session_secret="$(read_env_key "$src" SESSION_SECRET)"
    field_key="$(read_env_key "$src" FIELD_ENCRYPTION_KEY)"
    analytics_key="$(read_env_key "$src" ANALYTICS_DAILY_KEY)"
    input_cookie_secure="$(read_env_key "$src" COOKIE_SECURE)"
    mail_mode="$(read_env_key "$src" MAIL_MODE)"
    auth_mode="$(read_env_key "$src" AUTH_MODE)"
    threat_mode="$(read_env_key "$src" THREAT_MODE)"
    filescan_mode="$(read_env_key "$src" FILESCAN_MODE)"
    billing_mode="$(read_env_key "$src" BILLING_MODE)"
    domain_mode="$(read_env_key "$src" DOMAIN_MODE)"
    s3_public_endpoint="$(read_env_key "$src" S3_PUBLIC_ENDPOINT)"
    s3_public_host="$(read_env_key "$src" S3_PUBLIC_HOST)"
    trusted_proxy_cidrs="$(read_env_key "$src" TRUSTED_PROXY_CIDRS)"
    clickhouse_http_url="$(read_env_key "$src" CLICKHOUSE_HTTP_URL)"
    allow_real_email="$(read_env_key "$src" ALLOW_REAL_EMAIL)"
    allow_external_publish="$(read_env_key "$src" ALLOW_EXTERNAL_PUBLISH)"
    allow_paid_checkout="$(read_env_key "$src" ALLOW_PAID_CHECKOUT)"
    upgrade_dir="$(read_env_key "$src" UPGRADE_DIR)"
    upgrade_helper_cmd="$(read_env_key "$src" UPGRADE_HELPER_CMD)"
    upgrade_allow_live_exec="$(read_env_key "$src" UPGRADE_ALLOW_LIVE_EXEC)"
  fi
  [[ -z "$session_secret" ]] && session_secret="$(gen_rand_hex)"
  [[ -z "$field_key" ]] && field_key="$(gen_rand_b64)"
  [[ -z "$analytics_key" ]] && analytics_key="$(gen_rand_hex)"
  if [[ -n "$input_cookie_secure" ]]; then
    cookie_secure="$input_cookie_secure"
  elif [[ "$ALLOW_TEST_HOSTS" -eq 1 && "$CFG_APP_ENV" != "production" && "${CFG_WEB_ORIGIN,,}" == http://* ]]; then
    cookie_secure="false"
  fi
  mail_mode="${mail_mode:-smtp}"
  auth_mode="${auth_mode:-live}"
  threat_mode="${threat_mode:-webrisk}"
  filescan_mode="${filescan_mode:-clamav}"
  billing_mode="${billing_mode:-stripe}"
  domain_mode="${domain_mode:-caddy}"
  trusted_proxy_cidrs="${trusted_proxy_cidrs:-127.0.0.1/32}"
  allow_real_email="${allow_real_email:-false}"
  allow_external_publish="${allow_external_publish:-false}"
  allow_paid_checkout="${allow_paid_checkout:-false}"
  upgrade_dir="${upgrade_dir:-${DATA_DIR}/upgrade}"
  upgrade_allow_live_exec="${upgrade_allow_live_exec:-false}"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Linketic 原生部署配置（0600，严禁提交至 Git 或粘贴至工单/截图）
APP_ENV=${CFG_APP_ENV}
LINKETIC_DEPLOY_MODE=native
REGION=${CFG_REGION}
BRAND_NAME=${CFG_BRAND}
WEB_ORIGIN=${CFG_WEB_ORIGIN}
APP_ORIGIN=${CFG_APP_ORIGIN}
STAFF_ORIGIN=${CFG_STAFF_ORIGIN}
SHORT_HOST=${CFG_SHORT_HOST}
FILE_HOST=${CFG_FILE_HOST:-$CFG_SHORT_HOST}
SAAS_TARGET=${CFG_SAAS_TARGET:-$CFG_SHORT_HOST}
COOKIE_SECURE=${cookie_secure}
TRUSTED_PROXY_CIDRS=${trusted_proxy_cidrs}

POSTGRES_DSN=${CFG_PG_DSN}
POSTGRES_RUNTIME_ROLE=${CFG_PG_RUNTIME_ROLE}
REDIS_URL=${CFG_REDIS_URL}
CLICKHOUSE_DSN=${CFG_CLICKHOUSE_DSN}
CLICKHOUSE_HTTP_URL=${clickhouse_http_url}

S3_ENDPOINT=${CFG_S3_ENDPOINT}
S3_PUBLIC_ENDPOINT=${s3_public_endpoint}
S3_PUBLIC_HOST=${s3_public_host}
S3_PRIVATE_BUCKET=${CFG_S3_BUCKET}
S3_REGION=${CFG_S3_REGION}
S3_ACCESS_KEY_ID=${CFG_S3_AK}
S3_SECRET_ACCESS_KEY=${CFG_S3_SK}

SESSION_SECRET=${session_secret}
FIELD_ENCRYPTION_KEY=${field_key}
ANALYTICS_DAILY_KEY=${analytics_key}

# 适配器模式默认值（production 禁止 fixture/local_fixture/mailpit/mock/fake）；默认安全关闭真实外发/支付/发布
MAIL_MODE=${mail_mode}
AUTH_MODE=${auth_mode}
THREAT_MODE=${threat_mode}
FILESCAN_MODE=${filescan_mode}
BILLING_MODE=${billing_mode}
DOMAIN_MODE=${domain_mode}
ALLOW_REAL_EMAIL=${allow_real_email}
ALLOW_EXTERNAL_PUBLISH=${allow_external_publish}
ALLOW_PAID_CHECKOUT=${allow_paid_checkout}
UPGRADE_DIR=${upgrade_dir}
# 非特权 systemd 服务受 ProtectSystem=strict 与 NoNewPrivileges=true 保护，默认不配置直接执行脚本的 UPGRADE_HELPER_CMD；
# 请站长在 SSH 命令行执行 sudo ${INSTALL_ROOT}/ops/linketicctl upgrade / rollback；仅当部署并验证了独立受控执行器后才按需配置。
UPGRADE_HELPER_CMD=${upgrade_helper_cmd}
UPGRADE_ALLOW_LIVE_EXEC=${upgrade_allow_live_exec}
LINKETIC_ROOT=${INSTALL_ROOT}
LINKETIC_BACKUP_ROOT=${BACKUP_DIR}
LINKETIC_ENV_FILE=${ENV_FILE}
EOF
  if [[ -n "$src" && -f "$src" ]]; then
    local extra_lines
    extra_lines="$(awk '
      BEGIN {
        skip_list = " APP_ENV LINKETIC_DEPLOY_MODE REGION BRAND_NAME WEB_ORIGIN APP_ORIGIN STAFF_ORIGIN SHORT_HOST FILE_HOST SAAS_TARGET COOKIE_SECURE TRUSTED_PROXY_CIDRS POSTGRES_DSN POSTGRES_MIGRATE_DSN POSTGRES_RUNTIME_ROLE REDIS_URL CLICKHOUSE_DSN CLICKHOUSE_HTTP_URL S3_ENDPOINT S3_PUBLIC_ENDPOINT S3_PUBLIC_HOST S3_PRIVATE_BUCKET S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY SESSION_SECRET FIELD_ENCRYPTION_KEY ANALYTICS_DAILY_KEY MAIL_MODE AUTH_MODE THREAT_MODE FILESCAN_MODE BILLING_MODE DOMAIN_MODE ALLOW_REAL_EMAIL ALLOW_EXTERNAL_PUBLISH ALLOW_PAID_CHECKOUT UPGRADE_DIR UPGRADE_HELPER_CMD UPGRADE_ALLOW_LIVE_EXEC LINKETIC_ROOT LINKETIC_BACKUP_ROOT LINKETIC_ENV_FILE "
        n = 0
      }
      {
        line = $0
        sub(/\r$/, "", line)
        trimmed = line
        sub(/^[[:space:]]+/, "", trimmed)
        if (trimmed == "" || substr(trimmed, 1, 1) == "#") next
        if (trimmed ~ /^export[[:space:]]+/) {
          sub(/^export[[:space:]]+/, "", trimmed)
        }
        eq = index(trimmed, "=")
        if (eq <= 1) next
        key = substr(trimmed, 1, eq - 1)
        sub(/[[:space:]]+$/, "", key)
        if (key !~ /^[A-Za-z_][A-Za-z0-9_]*$/) next
        if (index(skip_list, " " key " ") > 0) next
        val = substr(trimmed, eq + 1)
        if (!(key in seen)) {
          order[++n] = key
          seen[key] = 1
        }
        vals[key] = val
      }
      END {
        for (i = 1; i <= n; i++) {
          k = order[i]
          printf "%s=%s\n", k, vals[k]
        }
      }
    ' "$src")"
    if [[ -n "$extra_lines" ]]; then
      {
        printf '\n# 从输入 --env-file 透传的附加配置（未丢弃字段）\n'
        printf '%s\n' "$extra_lines"
      } >> "$ENV_FILE"
    fi
  fi
  chmod 0600 "$ENV_FILE"
  if [[ -n "$CFG_PG_MIGRATE_DSN" ]]; then
    printf 'POSTGRES_MIGRATE_DSN=%s\n' "$CFG_PG_MIGRATE_DSN" > "$migrate_env_file"
    chmod 0600 "$migrate_env_file"
    echo "[生成] 已将迁移专用连接拆分写入 ${migrate_env_file}（权限 0600，未写入运行服务共享 .env）。"
  fi
  echo "[生成] 已创建受保护环境文件 ${ENV_FILE}（权限 0600，仅生成缺失随机密钥并完整透传输入字段）。"
}

run_install() {
  load_config_inputs
  validate_required_config
  print_plan

  if [[ "$ASSUME_YES" -ne 1 && "$NON_INTERACTIVE" -ne 1 ]]; then
    local confirm=""
    read -r -p "确认开始安装到 ${INSTALL_ROOT}？请输入 yes 继续: " confirm || true
    if [[ "$confirm" != "yes" ]]; then
      echo "已取消安装，未做任何更改。"
      return 1
    fi
  fi

  # 并发互斥锁，禁止安装与升级/回滚同时运行
  if command -v flock >/dev/null 2>&1; then
    mkdir -p "$INSTALL_ROOT"
    exec 9>"${INSTALL_ROOT}/.linketic-ops.lock"
    if ! flock -n 9; then
      echo "错误：检测到另一安装/升级/回滚任务正在运行，请稍后重试。" >&2
      return 1
    fi
  fi

  # 步骤 1：系统用户与目录
  if ! step_done "dirs"; then
    echo "[1/7] 创建系统用户与独立目录..."
    if command -v useradd >/dev/null 2>&1 && ! id "$RUN_USER" >/dev/null 2>&1; then
      useradd --system --no-create-home --shell /usr/sbin/nologin "$RUN_USER" || true
    fi
    mkdir -p "$INSTALL_ROOT/bin" "$INSTALL_ROOT/static" "$INSTALL_ROOT/product" "$INSTALL_ROOT/db" "$INSTALL_ROOT/ops" \
      "$BACKUP_DIR" "$DATA_DIR/upgrade" "$LOG_DIR" "$STATE_DIR"
    chmod 0750 "$BACKUP_DIR" "$DATA_DIR" "$LOG_DIR" "$STATE_DIR" || true
    mark_step "dirs"
  else
    echo "[1/7] 跳过已完成步骤: dirs"
  fi

  # 步骤 2：拷贝发行包文件
  if ! step_done "files"; then
    echo "[2/7] 复制二进制、静态资源、迁移文件与运维脚本..."
    cp -a "${PKG_ROOT}/bin/." "${INSTALL_ROOT}/bin/"
    chmod 0755 "${INSTALL_ROOT}/bin/"*
    if [[ -d "${PKG_ROOT}/static" ]]; then cp -a "${PKG_ROOT}/static/." "${INSTALL_ROOT}/static/"; fi
    if [[ -d "${PKG_ROOT}/product" ]]; then cp -a "${PKG_ROOT}/product/." "${INSTALL_ROOT}/product/"; fi
    if [[ -d "${PKG_ROOT}/db" ]]; then cp -a "${PKG_ROOT}/db/." "${INSTALL_ROOT}/db/"; fi
    if [[ -d "${PKG_ROOT}/ops" ]]; then cp -a "${PKG_ROOT}/ops/." "${INSTALL_ROOT}/ops/"; fi
    [[ -f "${PKG_ROOT}/manifest.json" ]] && cp -a "${PKG_ROOT}/manifest.json" "${INSTALL_ROOT}/manifest.json"
    [[ -f "${PKG_ROOT}/README-站长必读.txt" ]] && cp -a "${PKG_ROOT}/README-站长必读.txt" "${INSTALL_ROOT}/README-站长必读.txt"
    chmod 0755 "${INSTALL_ROOT}/ops/install.sh" "${INSTALL_ROOT}/ops/linketicctl" "${INSTALL_ROOT}/ops/upgrade/linketic-upgrade.sh" 2>/dev/null || true
    # 注册 /usr/local/bin/linketicctl 软链，确保 sudo linketicctl 直接可用
    if [[ -d /usr/local/bin && -w /usr/local/bin ]]; then
      if [[ ! -e /usr/local/bin/linketicctl || -L /usr/local/bin/linketicctl ]]; then
        ln -sfn "${INSTALL_ROOT}/ops/linketicctl" /usr/local/bin/linketicctl
        echo "  已注册命令软链: /usr/local/bin/linketicctl -> ${INSTALL_ROOT}/ops/linketicctl"
      else
        echo "  [提示] /usr/local/bin/linketicctl 已存在且非软链，未覆盖；请继续使用 ${INSTALL_ROOT}/ops/linketicctl"
      fi
    fi
    mark_step "files"
  else
    echo "[2/7] 跳过已完成步骤: files"
  fi

  # 步骤 3：生成或保护 .env
  echo "[3/7] 校验/生成受保护环境文件..."
  write_initial_env

  # 步骤 4：幂等初始化数据库（不导入测试数据）
  if ! step_done "db_init"; then
    echo "[4/7] 幂等初始化 PostgreSQL 与 ClickHouse..."
    local db_args=(db-init --env-file "$ENV_FILE" --migrations-dir "${INSTALL_ROOT}/db/postgres" --clickhouse-dir "${INSTALL_ROOT}/db/clickhouse" --legal-dir "${INSTALL_ROOT}/product/legal")
    [[ "$SKIP_CLICKHOUSE" -eq 1 ]] && db_args+=(--skip-clickhouse)
    local eff_migrate_dsn="$CFG_PG_MIGRATE_DSN"
    if [[ -z "$eff_migrate_dsn" && -f "${ENV_FILE}.migrate" ]]; then
      eff_migrate_dsn="$(read_env_key "${ENV_FILE}.migrate" POSTGRES_MIGRATE_DSN)"
    fi
    if [[ -n "$eff_migrate_dsn" ]]; then
      POSTGRES_MIGRATE_DSN="$eff_migrate_dsn" "${INSTALL_ROOT}/bin/linketic-cli" "${db_args[@]}"
    else
      "${INSTALL_ROOT}/bin/linketic-cli" "${db_args[@]}"
    fi
    mark_step "db_init"
  else
    echo "[4/7] 跳过已完成步骤: db_init"
  fi

  # 步骤 5：刷新三端静态站点域名与 runtime-config.js
  echo "[5/7] 刷新三端静态站点与 runtime-config.js..."
  local rs_args=(render-site --env-file "$ENV_FILE" --static-dir "${INSTALL_ROOT}/static")
  [[ "$ALLOW_TEST_HOSTS" -eq 1 ]] && rs_args+=(--allow-test-hosts)
  "${INSTALL_ROOT}/bin/linketic-cli" "${rs_args[@]}"

  # 步骤 6：渲染 systemd unit、独立 Caddy 片段与 logrotate
  echo "[6/7] 渲染 systemd 服务、独立 Caddy 片段与 logrotate..."
  if [[ -d /etc/systemd/system ]]; then
    for unit in linketic-core-api.service linketic-edge-router.service linketic-worker.service linketic-analytics-worker.service; do
      render_template "${INSTALL_ROOT}/ops/native/${unit}" "/etc/systemd/system/${unit}"
    done
    if command -v systemctl >/dev/null 2>&1; then
      systemctl daemon-reload
    fi
  fi
  mkdir -p /etc/caddy/sites-enabled 2>/dev/null || true
  if [[ -d /etc/caddy/sites-enabled ]]; then
    render_template "${INSTALL_ROOT}/ops/native/Caddyfile.linketic.template" "/etc/caddy/sites-enabled/linketic.caddy"
    echo "  已生成独立 Caddy 片段: /etc/caddy/sites-enabled/linketic.caddy（未覆盖已有主 Caddyfile）"
    if [[ -f /etc/caddy/Caddyfile ]]; then
      if grep -Eq '^[[:space:]]*import[[:space:]]+(/etc/caddy/)?sites-enabled/\*(\.caddy)?' /etc/caddy/Caddyfile; then
        echo "  [通过] 已在 /etc/caddy/Caddyfile 检测到 sites-enabled import 规则"
      else
        echo "  [警示] 未在 /etc/caddy/Caddyfile 检测到 import /etc/caddy/sites-enabled/*.caddy！"
        echo "         请人工在 /etc/caddy/Caddyfile 末尾追加：import /etc/caddy/sites-enabled/*.caddy"
        echo "         然后执行 caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy"
      fi
    else
      echo "  [提示] 未发现 /etc/caddy/Caddyfile，请确认 Caddy 主配置会 import /etc/caddy/sites-enabled/*.caddy"
    fi
  fi
  if [[ -d /etc/logrotate.d ]]; then
    render_template "${INSTALL_ROOT}/ops/native/logrotate-linketic.template" "/etc/logrotate.d/linketic"
  fi
  if id "$RUN_USER" >/dev/null 2>&1; then
    chown -R "${RUN_USER}:${RUN_GROUP}" "$DATA_DIR" "$LOG_DIR" "$BACKUP_DIR" 2>/dev/null || true
    chown "root:root" "$ENV_FILE" 2>/dev/null || true
    chmod 0600 "$ENV_FILE" 2>/dev/null || true
    if [[ -f "${ENV_FILE}.migrate" ]]; then
      chown "root:root" "${ENV_FILE}.migrate" 2>/dev/null || true
      chmod 0600 "${ENV_FILE}.migrate" 2>/dev/null || true
    fi
  fi

  # 步骤 7：启动并健康验证
  if [[ "$SKIP_START" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
    echo "[7/7] 启用并启动 4 个 Linketic 服务..."
    for svc in linketic-core-api linketic-edge-router linketic-worker linketic-analytics-worker; do
      systemctl enable --now "$svc"
    done
    local health_timeout="${LINKETIC_HEALTH_TIMEOUT_SEC:-35}"
    if ! [[ "$health_timeout" =~ ^[0-9]+$ ]] || [[ "$health_timeout" -le 0 ]]; then
      health_timeout=35
    fi
    local deadline=$((SECONDS + health_timeout))
    local ready=0
    while [[ $SECONDS -lt $deadline ]]; do
      ready=1
      if command -v curl >/dev/null 2>&1; then
        for port in 18080 18081 18082 18083 18084; do
          if ! curl -fsS "http://127.0.0.1:${port}/livez" >/dev/null 2>&1 || ! curl -fsS "http://127.0.0.1:${port}/readyz" >/dev/null 2>&1; then
            ready=0; break
          fi
        done
      else
        ready=0
      fi
      [[ "$ready" -eq 1 ]] && break
      sleep 1
    done
    "${INSTALL_ROOT}/ops/linketicctl" status || true
    if [[ "$ready" -ne 1 ]]; then
      echo "错误：启动后 18080–18084 /livez 与 /readyz 未在 ${health_timeout}s 内全部就绪，请检查 systemctl status 与日志。" >&2
      return 1
    fi
  else
    echo "[7/7] 已按 --skip-start 跳过自动启动 systemd 服务。"
  fi

  echo "================================================================"
  echo "Linketic 安装完成！请立即执行以下收尾步骤："
  echo "  1. 创建首位超级管理员（仅一次，口令不回显）："
  echo "     sudo ${INSTALL_ROOT}/ops/linketicctl admin init --email admin@你的域名"
  echo "     （已注册 /usr/local/bin/linketicctl 时亦可直接运行 sudo linketicctl admin init）"
  echo "  2. 如使用 Caddy，请确认 /etc/caddy/Caddyfile 已包含 import /etc/caddy/sites-enabled/*.caddy 并执行："
  echo "     caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy"
  echo "  3. 运行健康诊断："
  echo "     sudo ${INSTALL_ROOT}/ops/linketicctl doctor"
  echo "================================================================"
}

case "$MODE" in
  check) run_check ;;
  plan)
    load_config_inputs
    print_plan
    ;;
  install) run_install ;;
esac
