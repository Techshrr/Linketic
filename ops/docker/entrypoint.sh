#!/usr/bin/env bash
set -euo pipefail

# Linketic 统一容器入口脚本（支持角色：core-api|edge-router|worker|analytics-worker|init|gateway|cli）
export LINKETIC_DEPLOY_MODE="docker"

ROLE="${1:-core-api}"
if [[ $# -gt 0 ]]; then
  shift
fi

STATIC_SRC="${LINKETIC_STATIC_SRC:-/app/static-src}"
STATIC_OUT="${LINKETIC_STATIC_DIR:-/var/lib/linketic/static}"
CADDY_WORK_DIR="${LINKETIC_CADDY_WORK_DIR:-/tmp/linketic-caddy}"

log() {
  printf '[linketic-entrypoint][%s] %s\n' "${ROLE}" "$*"
}

die() {
  printf '[linketic-entrypoint][%s][ERROR] %s\n' "${ROLE}" "$*" >&2
  exit 1
}

# 从 URL/Origin 提取纯主机名（不含协议、路径、端口）
extract_host() {
  local raw="${1:-}"
  raw="${raw#http://}"
  raw="${raw#https://}"
  raw="${raw%%/*}"
  raw="${raw%%\?*}"
  raw="${raw%%#*}"
  # 剥离端口号（保留 IPv6 暂不做复杂处理，域名均不含冒号）
  raw="${raw%%:*}"
  printf '%s' "${raw}"
}

# 从 URL 提取协议（http/https）
extract_scheme() {
  local raw="${1:-https://}"
  if [[ "${raw}" == http://* ]]; then
    printf 'http'
  else
    printf 'https'
  fi
}

# 判断主机名是否为合法公网域名（排除空值、localhost、IPv4/IPv6）
is_public_domain() {
  local h="${1:-}"
  h="$(printf '%s' "${h}" | tr '[:upper:]' '[:lower:]')"
  [[ -n "${h}" ]] || return 1
  [[ "${h}" == *.* ]] || return 1
  [[ "${h}" != "localhost" && "${h}" != *.localhost ]] || return 1
  [[ "${h}" != *:* && "${h}" != *"["* && "${h}" != *"]"* ]] || return 1
  if [[ "${h}" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    return 1
  fi
  return 0
}

# 安全解析 POSTGRES_DSN 的主机和端口并等待 TCP 就绪（不把含密码 DSN 传入命令行或日志）
wait_for_postgres() {
  local dsn="${POSTGRES_DSN:-}"
  local max_wait="${DB_WAIT_TIMEOUT_SECONDS:-90}"
  local elapsed=0

  if [[ -z "${dsn}" ]]; then
    die "缺少环境变量 POSTGRES_DSN"
  fi

  local host_port host port
  # 仅解析 @host:port/ 片段（不打印 DSN）
  host_port="$(printf '%s' "${dsn}" | sed -E 's#^[a-zA-Z0-9+]+://([^@]*@)?([^/?]+).*$#\2#')"
  if [[ "${host_port}" == *:* ]]; then
    host="${host_port%%:*}"
    port="${host_port##*:}"
  else
    host="${host_port}"
    port="5432"
  fi

  if [[ -z "${host}" ]]; then
    die "无法从 POSTGRES_DSN 解析数据库主机地址"
  fi

  log "等待 PostgreSQL 就绪（${host}:${port}，最长 ${max_wait}s）..."
  while ! pg_isready -h "${host}" -p "${port}" -t 3 >/dev/null 2>&1; do
    elapsed=$((elapsed + 2))
    if (( elapsed >= max_wait )); then
      die "等待 PostgreSQL 超时（${host}:${port}），请检查数据库容器状态或外接库网络连通性"
    fi
    sleep 2
  done
  log "PostgreSQL 已就绪（${host}:${port}）"
}

render_static_site() {
  local web_origin="${WEB_ORIGIN:-}"
  local app_origin="${APP_ORIGIN:-}"
  local staff_origin="${STAFF_ORIGIN:-}"
  local short_host="${SHORT_HOST:-}"
  local file_host="${FILE_HOST:-}"
  local brand_name="${BRAND_NAME:-Linketic}"

  if [[ -z "${web_origin}" || -z "${app_origin}" || -z "${staff_origin}" ]]; then
    die "渲染静态站点需要配置 WEB_ORIGIN、APP_ORIGIN、STAFF_ORIGIN"
  fi

  mkdir -p "${STATIC_OUT}"
  local stage_dir="${STATIC_OUT}/.staging-$$"
  rm -rf "${stage_dir}"
  mkdir -p "${stage_dir}/web" "${stage_dir}/dashboard" "${stage_dir}/admin"
  cleanup_stage() {
    rm -rf "${stage_dir}" 2>/dev/null || true
  }
  trap cleanup_stage RETURN

  # 每次从镜像内只读模板复制到同卷暂存目录，完成渲染与无占位校验后再原子切换至运行目录
  # 避免 core-api / gateway 在渲染途中读到半成品；渲染失败保留既有站点并立即非零退出
  cp -a "${STATIC_SRC}/web/." "${stage_dir}/web/"
  cp -a "${STATIC_SRC}/dashboard/." "${stage_dir}/dashboard/"
  cp -a "${STATIC_SRC}/admin/." "${stage_dir}/admin/"

  local edge_scheme
  edge_scheme="$(extract_scheme "${app_origin}")"
  local edge_origin=""
  if [[ -n "${short_host}" ]]; then
    edge_origin="${edge_scheme}://${short_host}"
  fi
  local file_origin=""
  if [[ -n "${file_host}" ]]; then
    file_origin="${edge_scheme}://${file_host}"
  fi

  local render_args=(
    render-site
    --static-dir "${stage_dir}"
    --web-origin "${web_origin}"
    --app-origin "${app_origin}"
    --staff-origin "${staff_origin}"
    --short-host "${short_host}"
    --file-host "${file_host}"
    --brand-name "${brand_name}"
  )
  if [[ "${LINKETIC_ALLOW_TEST_HOSTS:-0}" == "1" ]]; then
    render_args+=(--allow-test-hosts)
  fi

  log "正在暂存目录刷新三端静态站点与 runtime-config.js（品牌=${brand_name}）..."
  local render_log="/tmp/linketic-render-$$.log"
  if /app/bin/linketic-cli "${render_args[@]}" >"${render_log}" 2>&1; then
    rm -f "${render_log}"
    log "静态站点暂存渲染与残留校验通过"
  else
    cat "${render_log}" >&2 || true
    rm -f "${render_log}"
    cleanup_stage
    die "linketic-cli render-site 执行失败（已保留现有静态站点）"
  fi

  # 兜底确保三端均存在 runtime-config.js（仅公开域名配置，绝不含任何密钥）
  local rc_json
  rc_json="$(jq -n \
    --arg webOrigin "${web_origin}" \
    --arg appOrigin "${app_origin}" \
    --arg staffOrigin "${staff_origin}" \
    --arg edgeOrigin "${edge_origin}" \
    --arg fileOrigin "${file_origin}" \
    --arg shortHost "${short_host}" \
    --arg fileHost "${file_host}" \
    --arg brandName "${brand_name}" \
    --arg version "${LINKETIC_VERSION:-}" \
    --arg deployMode "docker" \
    '{
      webOrigin: $webOrigin,
      appOrigin: $appOrigin,
      staffOrigin: $staffOrigin,
      edgeOrigin: $edgeOrigin,
      fileOrigin: $fileOrigin,
      shortHost: $shortHost,
      fileHost: $fileHost,
      brandName: $brandName,
      version: $version,
      deployMode: $deployMode
    }')"
  for app in web dashboard admin; do
    if [[ ! -f "${stage_dir}/${app}/runtime-config.js" ]]; then
      printf 'window.__LINKETIC_CONFIG__ = %s;\n' "${rc_json}" > "${stage_dir}/${app}/runtime-config.js"
    fi
  done

  # 同卷目录级原子切换：逐端切换，失败立即移回旧目录
  for app in web dashboard admin; do
    local target_dir="${STATIC_OUT}/${app}"
    local prev_dir="${STATIC_OUT}/.${app}.prev-$$"
    rm -rf "${prev_dir}"
    if [[ -d "${target_dir}" ]]; then
      mv "${target_dir}" "${prev_dir}"
    fi
    if mv "${stage_dir}/${app}" "${target_dir}"; then
      rm -rf "${prev_dir}"
    else
      if [[ -d "${prev_dir}" && ! -e "${target_dir}" ]]; then
        mv "${prev_dir}" "${target_dir}" || true
      fi
      die "原子切换静态目录失败：${target_dir}"
    fi
  done

  if [[ -f "${stage_dir}/.linketic-rendered.json" ]]; then
    mv -f "${stage_dir}/.linketic-rendered.json" "${STATIC_OUT}/.linketic-rendered.json"
  fi
  rm -rf "${stage_dir}"
  trap - RETURN
  log "静态站点已原子切换至 ${STATIC_OUT}"
}

render_caddyfile() {
  local mode="${GATEWAY_MODE:-internal}"
  local tmpl="/app/gateway/Caddyfile.internal.tmpl"
  if [[ "${mode}" == "tls" ]]; then
    tmpl="/app/gateway/Caddyfile.tls.tmpl"
  fi
  if [[ ! -f "${tmpl}" ]]; then
    die "未找到网关配置模板：${tmpl}"
  fi

  local web_host app_host admin_host short_host file_host s3_host
  web_host="$(extract_host "${WEB_ORIGIN:-}")"
  app_host="$(extract_host "${APP_ORIGIN:-}")"
  admin_host="$(extract_host "${STAFF_ORIGIN:-}")"
  short_host="$(extract_host "${SHORT_HOST:-}")"
  file_host="$(extract_host "${FILE_HOST:-}")"

  if [[ -z "${web_host}" || -z "${app_host}" || -z "${admin_host}" || -z "${short_host}" || -z "${file_host}" ]]; then
    die "网关启动缺少必要域名变量（WEB_ORIGIN / APP_ORIGIN / STAFF_ORIGIN / SHORT_HOST / FILE_HOST）"
  fi

  local app_origin="${APP_ORIGIN:-}"
  app_origin="${app_origin%/}"
  if [[ "${app_origin}" != http://* && "${app_origin}" != https://* ]]; then
    app_origin="$(extract_scheme "${WEB_ORIGIN:-https://}")://${app_host}"
  fi

  local s3_ep_lower s3_ep_host s3_pub_ep_host
  s3_ep_lower="$(printf '%s' "${S3_ENDPOINT:-}" | tr '[:upper:]' '[:lower:]')"
  s3_ep_host="$(extract_host "${S3_ENDPOINT:-}")"
  s3_pub_ep_host="$(extract_host "${S3_PUBLIC_ENDPOINT:-}")"

  s3_host="$(extract_host "${S3_PUBLIC_HOST:-}")"
  if [[ -z "${s3_host}" && -n "${s3_pub_ep_host}" ]]; then
    # 仅在内置 MinIO（或未指定 S3_ENDPOINT）或公网端点主机与内网 S3 主机不同时，由本机网关反代
    if [[ -z "${s3_ep_host}" || "${s3_ep_lower}" == *minio* || "${s3_pub_ep_host}" != "${s3_ep_host}" ]]; then
      s3_host="${s3_pub_ep_host}"
    fi
  fi
  if [[ -z "${s3_host}" && "${s3_ep_lower}" == *minio* ]] && is_public_domain "${web_host}"; then
    local base_domain="${web_host#www.}"
    if is_public_domain "${base_domain}"; then
      s3_host="s3.${base_domain}"
      log "未显式配置 S3_PUBLIC_HOST/S3_PUBLIC_ENDPOINT，已按内置 MinIO 自动派生公网反代域名：${s3_host}"
    fi
  fi
  if [[ -n "${s3_host}" ]]; then
    case "${s3_host}" in
      "${web_host}"|"${app_host}"|"${admin_host}"|"${short_host}"|"${file_host}")
        log "警告：S3 反代域名 ${s3_host} 与既有站点域名冲突，跳过附加独立 S3 网关块"
        s3_host=""
        ;;
    esac
  fi

  local core_upstream="${CORE_API_UPSTREAM:-core-api:18080}"
  local staff_upstream="${STAFF_API_UPSTREAM:-core-api:18082}"
  local edge_upstream="${EDGE_ROUTER_UPSTREAM:-edge-router:18081}"
  local s3_upstream="${S3_UPSTREAM:-minio:9000}"
  local http_port="${GATEWAY_INTERNAL_HTTP_PORT:-8080}"
  local https_port="${GATEWAY_INTERNAL_HTTPS_PORT:-8443}"
  local acme_email="${ACME_EMAIL:-admin@${web_host#www.}}"

  local s3_block=""
  if [[ -n "${s3_host}" ]]; then
    local s3_site_addr s3_real_ip s3_proto
    if [[ "${mode}" == "tls" ]]; then
      s3_site_addr="${s3_host}"
      s3_real_ip="{remote_host}"
      s3_proto="{scheme}"
    else
      s3_site_addr="http://${s3_host}:${http_port}"
      s3_real_ip="{http.request.header.X-Real-IP}"
      s3_proto="{http.request.header.X-Forwarded-Proto}"
    fi

    s3_block="$(cat <<EOF
${s3_site_addr} {
  request_body {
    max_size 512MB
  }

  @cors_preflight {
    method OPTIONS
    header Origin "${app_origin}"
  }
  handle @cors_preflight {
    header Access-Control-Allow-Origin "${app_origin}"
    header Access-Control-Allow-Methods "PUT, GET, HEAD, OPTIONS"
    header Access-Control-Allow-Headers "Content-Type, Content-MD5, Authorization, x-amz-content-sha256, x-amz-date, x-amz-security-token, x-amz-user-agent, x-amz-checksum-crc32"
    header Access-Control-Expose-Headers "ETag"
    header Access-Control-Max-Age "3600"
    header Vary "Origin"
    respond "" 204
  }

  @cors_origin {
    header Origin "${app_origin}"
  }
  handle @cors_origin {
    header {
      Access-Control-Allow-Origin "${app_origin}"
      Access-Control-Expose-Headers "ETag"
      Vary "Origin"
      defer
    }
    reverse_proxy ${s3_upstream} {
      header_up Host {host}
      header_up X-Real-IP ${s3_real_ip}
      header_up X-Forwarded-Proto ${s3_proto}
      header_down -Access-Control-Allow-Origin
      header_down -Access-Control-Allow-Methods
      header_down -Access-Control-Allow-Headers
      header_down -Access-Control-Expose-Headers
      header_down -Access-Control-Max-Age
      header_down -Access-Control-Allow-Credentials
      header_down -Vary
      flush_interval -1
    }
  }

  handle {
    reverse_proxy ${s3_upstream} {
      header_up Host {host}
      header_up X-Real-IP ${s3_real_ip}
      header_up X-Forwarded-Proto ${s3_proto}
      header_down -Access-Control-Allow-Origin
      header_down -Access-Control-Allow-Methods
      header_down -Access-Control-Allow-Headers
      header_down -Access-Control-Expose-Headers
      header_down -Access-Control-Max-Age
      header_down -Access-Control-Allow-Credentials
      flush_interval -1
    }
  }
}
EOF
)"
    log "已启用对象存储公网反代：${s3_site_addr} -> ${s3_upstream}（SigV4 Host 透传，CORS Origin=${app_origin}）"
  fi

  mkdir -p "${CADDY_WORK_DIR}"
  local out="${CADDY_WORK_DIR}/Caddyfile"
  sed \
    -e "s|__WEB_HOST__|${web_host}|g" \
    -e "s|__APP_HOST__|${app_host}|g" \
    -e "s|__ADMIN_HOST__|${admin_host}|g" \
    -e "s|__SHORT_HOST__|${short_host}|g" \
    -e "s|__FILE_HOST__|${file_host}|g" \
    -e "s|__CORE_UPSTREAM__|${core_upstream}|g" \
    -e "s|__STAFF_UPSTREAM__|${staff_upstream}|g" \
    -e "s|__EDGE_UPSTREAM__|${edge_upstream}|g" \
    -e "s|__HTTP_PORT__|${http_port}|g" \
    -e "s|__HTTPS_PORT__|${https_port}|g" \
    -e "s|__STATIC_DIR__|${STATIC_OUT}|g" \
    -e "s|__ACME_EMAIL__|${acme_email}|g" \
    "${tmpl}" > "${out}"

  if [[ -n "${s3_block}" ]]; then
    printf '\n%s\n' "${s3_block}" >> "${out}"
  fi

  # 校验网关配置合法性
  /usr/local/bin/caddy validate --config "${out}" --adapter caddyfile >/dev/null
  log "网关配置校验通过（mode=${mode}，http_port=${http_port}）"
}

run_init() {
  wait_for_postgres

  local max_ch_wait=20
  if [[ -n "${CLICKHOUSE_DSN:-}" ]]; then
    local ch_host_port ch_host ch_port ch_elapsed=0
    ch_host_port="$(printf '%s' "${CLICKHOUSE_DSN}" | sed -E 's#^[a-zA-Z0-9+]+://([^@]*@)?([^/?]+).*$#\2#')"
    ch_host="${ch_host_port%%:*}"
    ch_port="${ch_host_port##*:}"
    if [[ "${ch_host_port}" != *:* ]]; then
      ch_port="8123"
    fi
    if [[ -n "${ch_host}" ]]; then
      log "等待 ClickHouse 就绪（${ch_host}:${ch_port}，最长 ${max_ch_wait}s）..."
      while ! curl -fsS --max-time 2 "http://${ch_host}:${ch_port}/ping" >/dev/null 2>&1; do
        ch_elapsed=$((ch_elapsed + 2))
        if (( ch_elapsed >= max_ch_wait )); then
          log "警告：ClickHouse 暂未响应，跳过等待（统计服务支持优雅降级，不阻断核心部署）"
          break
        fi
        sleep 2
      done
    fi
  fi

  # 幂等初始化数据库：绝不导入测试用户/演示订单，绝不重置已有密钥/账户/文件
  log "正在执行幂等数据库初始化（linketic-cli db-init）..."
  local init_args=(--migrations-dir /app/db/postgres --clickhouse-dir /app/db/clickhouse --legal-dir /app/product/legal)
  if [[ -n "${POSTGRES_MIGRATE_DSN:-}" ]]; then
    /app/bin/linketic-cli db-init "${init_args[@]}"
  elif [[ -n "${MIGRATION_POSTGRES_DSN:-}" ]]; then
    POSTGRES_MIGRATE_DSN="${MIGRATION_POSTGRES_DSN}" /app/bin/linketic-cli db-init "${init_args[@]}"
  else
    /app/bin/linketic-cli db-init "${init_args[@]}"
  fi
  log "数据库初始化完成"

  # 必须先完成共享静态目录原子渲染再允许 init 退出 0（避免 core-api 启动读到镜像构建占位模板）
  mkdir -p "${STATIC_OUT}"
  if [[ -w "${STATIC_OUT}" ]]; then
    render_static_site
  else
    die "静态目录 ${STATIC_OUT} 不可写，无法完成首次静态站点渲染"
  fi
}

case "${ROLE}" in
  core-api)
    exec /app/bin/core-api "$@"
    ;;
  edge-router)
    exec /app/bin/edge-router "$@"
    ;;
  worker)
    exec /app/bin/worker "$@"
    ;;
  analytics-worker)
    exec /app/bin/analytics-worker "$@"
    ;;
  init)
    run_init "$@"
    ;;
  gateway)
    render_static_site
    render_caddyfile
    exec /usr/local/bin/caddy run --config "${CADDY_WORK_DIR}/Caddyfile" --adapter caddyfile
    ;;
  cli)
    exec /app/bin/linketic-cli "$@"
    ;;
  *)
    die "未知容器角色：${ROLE}（支持：core-api|edge-router|worker|analytics-worker|init|gateway|cli）"
    ;;
esac
