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
  apply-domain          重新渲染静态站点域名配置并平滑重启网关（不重置数据）
  backup [输出目录]     备份 PostgreSQL（custom 格式）与配置元信息清单（不含明文日志）
  verify-backup <文件>  校验 pg_dump 备份归档完整性
  restore <文件>        从备份归档恢复到当前库（需二次确认，严禁误覆盖生产）
  upgrade <新镜像标签>  先备份，再切换 LINKETIC_IMAGE 并平滑重建应用（保留数据卷）
  rollback <旧镜像标签> 回切至指定历史镜像标签并验证健康检查（不删卷）
  release-gate          执行发布门禁校验（区分工程可安装/测试服可用/生产开放）

环境变量：
  ENV_FILE=/path/to/.env        指定配置文件（默认同目录 .env）
  COMPOSE_FILE=/path/to/yml     指定编排文件（默认同目录 docker-compose.yml）
  USE_GATEWAY=1                 叠加 docker-compose.gateway.yml（自带 Caddy 80/443 HTTPS）
  BACKUP_DIR=/path/to/backups   指定备份目录（默认 ./backups）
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
  info "正在按最新 .env 域名重新渲染静态站点并重建网关容器（不重置密钥、账户或数据）..."
  dc up -d --force-recreate --no-deps gateway
  info "网关已刷新"
}

cmd_backup() {
  check_env
  local out_dir="${1:-${BACKUP_DIR}}"
  mkdir -p "${out_dir}"
  chmod 700 "${out_dir}"
  local ts db_user db_name out_file meta_file
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  db_user="$(read_env_val POSTGRES_USER linketic)"
  db_name="$(read_env_val POSTGRES_DB linketic_prod)"
  out_file="${out_dir}/linketic-pg-${ts}.dump"
  meta_file="${out_dir}/linketic-pg-${ts}.meta.json"

  info "正在备份内置 PostgreSQL 数据库（${db_name}）到 ${out_file}..."
  if dc exec -T postgres pg_dump -U "${db_user}" -d "${db_name}" -Fc > "${out_file}"; then
    chmod 600 "${out_file}"
    local sha
    sha="$(sha256sum "${out_file}" | awk '{print $1}')"
    printf '{"created_at":"%s","database":"%s","image":"%s","sha256":"%s","file":"%s"}\n' \
      "${ts}" "${db_name}" "$(read_env_val LINKETIC_IMAGE)" "${sha}" "$(basename "${out_file}")" > "${meta_file}"
    chmod 600 "${meta_file}"
    info "备份完成：${out_file}（SHA256: ${sha}）"
    info "提示：请同步将 .env（含 FIELD_ENCRYPTION_KEY）与对象存储数据异机安全备份！"
  else
    rm -f "${out_file}"
    die "备份失败（若使用外接数据库，请改用 pg_dump 配合 0600 ~/.pgpass 备份外接库）"
  fi
}

cmd_verify_backup() {
  local file="${1:-}"
  [[ -n "${file}" && -f "${file}" ]] || die "请指定有效的备份文件路径"
  check_env
  info "正在校验备份归档目录：${file}"
  dc exec -T postgres pg_restore --list < "${file}" >/dev/null
  info "备份归档校验通过：${file}"
}

cmd_restore() {
  local file="${1:-}"
  [[ -n "${file}" && -f "${file}" ]] || die "请指定有效的备份文件路径"
  check_env
  local db_user db_name
  db_user="$(read_env_val POSTGRES_USER linketic)"
  db_name="$(read_env_val POSTGRES_DB linketic_prod)"
  if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
    die "恢复会覆盖目标库 ${db_name}！请先完成新库快照，并显式传入 CONFIRM_RESTORE=YES 执行。"
  fi
  info "正在从 ${file} 恢复数据库 ${db_name}..."
  dc exec -T postgres pg_restore -U "${db_user}" -d "${db_name}" --clean --if-exists --no-owner --no-privileges < "${file}"
  info "数据库恢复完成，建议执行 ./docker-ctl.sh restart 重启应用并核验健康检查"
}

cmd_upgrade() {
  local new_image="${1:-}"
  [[ -n "${new_image}" ]] || die "请指定新版本镜像（例如：linketic/linketic:1.1.8）"
  check_env
  local prev_image
  prev_image="$(read_env_val LINKETIC_IMAGE)"
  info "升级前先执行数据库备份（当前镜像：${prev_image} -> 目标镜像：${new_image}）..."
  cmd_backup
  info "更新 .env 中的 LINKETIC_IMAGE=${new_image}"
  sed -i -E "s|^LINKETIC_IMAGE=.*|LINKETIC_IMAGE=${new_image}|" "${ENV_FILE}"
  dc config -q
  info "执行幂等初始化并平滑重建应用容器（保留所有数据卷）..."
  dc up -d init
  dc wait init
  dc up -d --no-deps core-api edge-router worker analytics-worker gateway
  info "升级完成！如遇异常可执行：./docker-ctl.sh rollback ${prev_image}"
}

cmd_rollback() {
  local old_image="${1:-}"
  [[ -n "${old_image}" ]] || die "请指定要回滚的历史镜像标签（例如：linketic/linketic:1.1.7）"
  check_env
  info "正在回滚至镜像：${old_image}（保留所有数据卷，不执行破坏性 DDL）..."
  sed -i -E "s|^LINKETIC_IMAGE=.*|LINKETIC_IMAGE=${old_image}|" "${ENV_FILE}"
  dc config -q
  dc up -d --no-deps core-api edge-router worker analytics-worker gateway
  info "回滚完成！请立即运行 ./docker-ctl.sh status 与 ./docker-ctl.sh version 核验"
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
