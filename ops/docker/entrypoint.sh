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
CLI_BIN="${LINKETIC_CLI_BIN:-/app/bin/linketic-cli}"
_LK_STAGE_CLEANUP=""
_LK_RENDER_LOG_CLEANUP=""

cleanup_render_temps() {
  if [[ -n "${_LK_STAGE_CLEANUP:-}" ]]; then
    rm -rf "${_LK_STAGE_CLEANUP}" 2>/dev/null || true
    _LK_STAGE_CLEANUP=""
  fi
  if [[ -n "${_LK_RENDER_LOG_CLEANUP:-}" ]]; then
    rm -f "${_LK_RENDER_LOG_CLEANUP}" 2>/dev/null || true
    _LK_RENDER_LOG_CLEANUP=""
  fi
}
trap cleanup_render_temps EXIT

trim_and_strip_slashes() {
  local s="${1:-}"
  s="${s%$'\r'}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  while [[ "${s}" == */ ]]; do
    s="${s%/}"
  done
  printf '%s' "${s}"
}

log() {
  printf '[linketic-entrypoint][%s] %s\n' "${ROLE}" "$*"
}

die() {
  printf '[linketic-entrypoint][%s][ERROR] %s\n' "${ROLE}" "$*" >&2
  exit 1
}

# 从 URL/Origin 提取纯主机名（不含协议、路径、端口、尾点，兼容 IPv6 字面量）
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
  # 剥离可选 userinfo@
  if [[ "${raw}" == *@* ]]; then
    raw="${raw##*@}"
  fi
  if [[ "${raw}" == \[*\]* ]]; then
    raw="${raw#\[}"
    raw="${raw%%\]*}"
  else
    raw="${raw%%:*}"
  fi
  raw="${raw%.}"
  printf '%s' "${raw}"
}

# 优先调用 linketic-cli registrable-domain（复用 domainx）；旧镜像或子命令不可用时回退至常见多段公共后缀表
registrable_domain() {
  local h
  h="$(extract_host "${1:-}")"
  [[ -n "${h}" ]] || return 1
  if ! is_public_domain "${h}"; then
    printf '%s' "${h}"
    return 0
  fi
  local cli_out=""
  if [[ -x "${CLI_BIN}" ]]; then
    if cli_out="$("${CLI_BIN}" registrable-domain "${h}" 2>/dev/null | tr -d '\r' | head -n1)"; then
      cli_out="${cli_out#"${cli_out%%[![:space:]]*}"}"
      cli_out="${cli_out%"${cli_out##*[![:space:]]}"}"
      if [[ -n "${cli_out}" && "${cli_out}" != *[[:space:]]* && "${cli_out}" == *.* ]]; then
        printf '%s' "${cli_out,,}"
        return 0
      fi
    fi
  fi
  local -a parts=()
  IFS='.' read -r -a parts <<< "${h}"
  local n="${#parts[@]}"
  if (( n <= 2 )); then
    printf '%s' "${h}"
    return 0
  fi
  local last2="${parts[n-2]}.${parts[n-1]}"
  case "${last2}" in
    com.cn|net.cn|org.cn|gov.cn|edu.cn|ac.cn|sh.cn|bj.cn|gd.cn|zj.cn|js.cn|\
    co.uk|org.uk|gov.uk|ac.uk|me.uk|ltd.uk|plc.uk|net.uk|\
    com.au|net.au|org.au|edu.au|gov.au|\
    co.jp|or.jp|ne.jp|ac.jp|go.jp|ed.jp|\
    com.hk|net.hk|org.hk|gov.hk|edu.hk|\
    com.tw|net.tw|org.tw|gov.tw|edu.tw|\
    com.sg|net.sg|org.sg|edu.sg|gov.sg|\
    co.kr|or.kr|ne.kr|\
    co.nz|net.nz|org.nz|\
    com.br|net.br|org.br|\
    com.mx|org.mx|\
    co.in|net.in|org.in|\
    co.za|net.za|org.za|\
    com.tr|org.tr|\
    co.id|or.id|web.id|\
    com.my|net.my|org.my|\
    com.vn|net.vn|org.vn|\
    co.il|org.il|ac.il|\
    co.th|in.th|or.th|\
    com.ph|com.ar|com.co|com.pe|com.eg|com.sa|com.ua|org.ua|com.ru|\
    github.io|gitlab.io|pages.dev|workers.dev|vercel.app|netlify.app|onrender.com|herokuapp.com|cloudfront.net|amazonaws.com|r2.dev|azurewebsites.net|appspot.com|web.app|firebaseapp.com|fly.dev|railway.app|eu.org)
      if (( n >= 3 )); then
        printf '%s.%s.%s' "${parts[n-3]}" "${parts[n-2]}" "${parts[n-1]}"
        return 0
      fi
      ;;
  esac
  printf '%s.%s' "${parts[n-2]}" "${parts[n-1]}"
}

# 使用 awk + ENVIRON 纯字面量替换占位符（免疫 &、|、\ 等 sed/awk -v 特殊字符）
replace_literal() {
  local src_file="$1" dst_file="$2" placeholder="$3" replacement="$4"
  LK_PH="${placeholder}" LK_VAL="${replacement}" awk '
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
  ' "${src_file}" > "${dst_file}"
}

# 从 URL 提取协议（http/https）
extract_scheme() {
  local raw="${1:-https://}"
  raw="$(printf '%s' "${raw}" | tr '[:upper:]' '[:lower:]')"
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

  local host="" port="5432"
  if [[ "${dsn}" =~ ^[a-zA-Z0-9+]+:// ]]; then
    local rest="${dsn#*://}"
    rest="${rest%%/*}"
    rest="${rest%%\?*}"
    rest="${rest%%#*}"
    if [[ "${rest}" == *@* ]]; then
      rest="${rest##*@}"
    fi
    if [[ "${rest}" == \[*\]* ]]; then
      local bh="${rest#\[}"
      host="${bh%%\]*}"
      local after="${bh#*\]}"
      if [[ "${after}" == :* ]]; then
        port="${after#:}"
      fi
    elif [[ "${rest}" == *:* ]]; then
      host="${rest%%:*}"
      port="${rest##*:}"
    else
      host="${rest}"
    fi
  else
    # 兼容 libpq key=value 格式（支持引号包裹值且绝不打印 DSN）
    local s="${dsn}" len="${#dsn}" i=0 ch k v quote
    while (( i < len )); do
      while (( i < len )); do
        ch="${s:i:1}"
        [[ "${ch}" == " " || "${ch}" == $'\t' || "${ch}" == $'\r' || "${ch}" == $'\n' ]] || break
        i=$((i + 1))
      done
      (( i >= len )) && break
      k=""
      while (( i < len )); do
        ch="${s:i:1}"
        [[ "${ch}" == "=" || "${ch}" == " " || "${ch}" == $'\t' ]] && break
        k+="${ch}"
        i=$((i + 1))
      done
      if (( i >= len )) || [[ "${s:i:1}" != "=" ]]; then
        break
      fi
      i=$((i + 1))
      v=""
      if (( i < len )) && [[ "${s:i:1}" == "'" || "${s:i:1}" == '"' ]]; then
        quote="${s:i:1}"
        i=$((i + 1))
        while (( i < len )); do
          ch="${s:i:1}"
          if [[ "${ch}" == "\\" ]] && (( i + 1 < len )); then
            v+="${s:i+1:1}"
            i=$((i + 2))
            continue
          fi
          if [[ "${ch}" == "${quote}" ]]; then
            i=$((i + 1))
            break
          fi
          v+="${ch}"
          i=$((i + 1))
        done
      else
        while (( i < len )); do
          ch="${s:i:1}"
          [[ "${ch}" == " " || "${ch}" == $'\t' || "${ch}" == $'\r' || "${ch}" == $'\n' ]] && break
          v+="${ch}"
          i=$((i + 1))
        done
      fi
      case "$(printf '%s' "${k}" | tr '[:upper:]' '[:lower:]')" in
        host) host="${v}" ;;
        port) port="${v}" ;;
      esac
    done
    if [[ "${host}" == \[*\] ]]; then
      host="${host#\[}"
      host="${host%\]}"
    fi
  fi
  port="${port:-5432}"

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

static_site_is_current() {
  local meta_file="${STATIC_OUT}/.linketic-rendered.json"
  [[ -f "${meta_file}" ]] || return 1
  for app in web dashboard admin; do
    [[ -s "${STATIC_OUT}/${app}/index.html" && -s "${STATIC_OUT}/${app}/runtime-config.js" ]] || return 1
  done
  local web_origin="${WEB_ORIGIN:-}"
  local app_origin="${APP_ORIGIN:-}"
  local api_origin="${API_ORIGIN:-${app_origin}}"
  local staff_origin="${STAFF_ORIGIN:-}"
  local short_host="${SHORT_HOST:-}"
  local file_host="${FILE_HOST:-${short_host}}"
  local saas_target="${SAAS_TARGET:-${short_host}}"
  local brand_name="${BRAND_NAME:-Linketic}"
  local expected_ver="${LINKETIC_VERSION:-}"

  local web_norm app_norm api_norm staff_norm short_norm file_norm saas_norm brand_norm allow_test_norm edge_norm
  web_norm="$(trim_and_strip_slashes "${web_origin}")"
  app_norm="$(trim_and_strip_slashes "${app_origin}")"
  api_norm="$(trim_and_strip_slashes "${api_origin}")"
  staff_norm="$(trim_and_strip_slashes "${staff_origin}")"
  short_norm="$(trim_and_strip_slashes "${short_host}")"
  file_norm="$(trim_and_strip_slashes "${file_host}")"
  saas_norm="$(trim_and_strip_slashes "${saas_target}")"
  brand_norm="${brand_name%$'\r'}"
  brand_norm="${brand_norm#"${brand_norm%%[![:space:]]*}"}"
  brand_norm="${brand_norm%"${brand_norm##*[![:space:]]}"}"
  allow_test_norm="0"
  if [[ "${LINKETIC_ALLOW_TEST_HOSTS:-0}" == "1" ]]; then
    allow_test_norm="1"
  fi
  edge_norm=""
  if [[ -n "${short_norm}" ]]; then
    edge_norm="$(extract_scheme "${web_norm}")://${short_norm,,}"
  fi

  jq -e \
    --arg brand "${brand_norm}" \
    --arg web "${web_norm}" \
    --arg app "${app_norm}" \
    --arg api "${api_norm}" \
    --arg staff "${staff_norm}" \
    --arg edge "${edge_norm}" \
    --arg short "${short_norm,,}" \
    --arg file "${file_norm,,}" \
    --arg saas "${saas_norm,,}" \
    --arg allow_test "${allow_test_norm}" \
    --arg ver "${expected_ver}" \
    '(.brand_name == $brand)
      and (.web_origin == $web)
      and (.app_origin == $app)
      and (.api_origin == $api)
      and (.staff_origin == $staff)
      and (.edge_origin == $edge)
      and (.short_host == $short)
      and (.file_host == $file)
      and (.saas_target == $saas)
      and ((.allow_test_hosts // "0") | tostring == $allow_test)
      and ($ver == "" or .version == $ver)' \
    "${meta_file}" >/dev/null 2>&1
}

render_static_site() {
  local web_origin="${WEB_ORIGIN:-}"
  local app_origin="${APP_ORIGIN:-}"
  local api_origin="${API_ORIGIN:-}"
  local staff_origin="${STAFF_ORIGIN:-}"
  local short_host="${SHORT_HOST:-}"
  local file_host="${FILE_HOST:-}"
  local saas_target="${SAAS_TARGET:-}"
  local brand_name="${BRAND_NAME:-Linketic}"

  if [[ -z "${web_origin}" || -z "${app_origin}" || -z "${staff_origin}" ]]; then
    die "渲染静态站点需要配置 WEB_ORIGIN、APP_ORIGIN、STAFF_ORIGIN"
  fi

  local eff_api_origin="${api_origin:-${app_origin}}"
  local eff_file_host="${file_host:-${short_host}}"
  local eff_saas_target="${saas_target:-${short_host}}"

  mkdir -p "${STATIC_OUT}"
  local stage_dir="${STATIC_OUT}/.staging-$$"
  local render_log="/tmp/linketic-render-$$.log"
  rm -rf "${stage_dir}"
  rm -f "${render_log}"
  mkdir -p "${stage_dir}/web" "${stage_dir}/dashboard" "${stage_dir}/admin"
  # 登记至脚本 EXIT 级清理变量，确保 die / set -e / 异常退出均不遗留临时目录与日志
  _LK_STAGE_CLEANUP="${stage_dir}"
  _LK_RENDER_LOG_CLEANUP="${render_log}"

  # 每次从镜像内只读模板复制到同卷暂存目录，完成渲染与无占位校验后再原子切换至运行目录
  # 避免 core-api / gateway 在渲染途中读到半成品；渲染失败保留既有站点并立即非零退出
  cp -a "${STATIC_SRC}/web/." "${stage_dir}/web/"
  cp -a "${STATIC_SRC}/dashboard/." "${stage_dir}/dashboard/"
  cp -a "${STATIC_SRC}/admin/." "${stage_dir}/admin/"

  # 与 cmd/linketic-cli/render_site.go 口径一致：edge/file scheme 取 WEB_ORIGIN scheme
  local edge_scheme
  edge_scheme="$(extract_scheme "${web_origin}")"
  local edge_origin=""
  if [[ -n "${short_host}" ]]; then
    edge_origin="${edge_scheme}://${short_host}"
  fi
  local file_origin=""
  if [[ -n "${eff_file_host}" ]]; then
    file_origin="${edge_scheme}://${eff_file_host}"
  fi

  local render_args=(
    render-site
    --static-dir "${stage_dir}"
    --web-origin "${web_origin}"
    --app-origin "${app_origin}"
    --staff-origin "${staff_origin}"
    --short-host "${short_host}"
    --file-host "${eff_file_host}"
    --brand-name "${brand_name}"
  )
  if [[ -n "${api_origin}" ]]; then
    render_args+=(--api-origin "${api_origin}")
  fi
  if [[ -n "${saas_target}" ]]; then
    render_args+=(--saas-target "${saas_target}")
  fi
  if [[ "${LINKETIC_ALLOW_TEST_HOSTS:-0}" == "1" ]]; then
    render_args+=(--allow-test-hosts)
  fi

  log "正在暂存目录刷新三端静态站点与 runtime-config.js（品牌=${brand_name}）..."
  if "${CLI_BIN}" "${render_args[@]}" >"${render_log}" 2>&1; then
    rm -f "${render_log}"
    _LK_RENDER_LOG_CLEANUP=""
    log "静态站点暂存渲染与残留校验通过"
  else
    cat "${render_log}" >&2 || true
    cleanup_render_temps
    die "linketic-cli render-site 执行失败（已保留现有静态站点）"
  fi

  # 兜底确保三端均存在 runtime-config.js（仅公开域名配置，绝不含任何密钥；字段与 render_site.go 一致）
  local stage_label=""
  if [[ -n "${LINKETIC_VERSION:-}" ]]; then
    stage_label="V${LINKETIC_VERSION}"
  fi
  local rendered_at
  rendered_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local rc_json
  rc_json="$(jq -n \
    --arg webOrigin "${web_origin%/}" \
    --arg appOrigin "${app_origin%/}" \
    --arg apiOrigin "${eff_api_origin%/}" \
    --arg staffOrigin "${staff_origin%/}" \
    --arg edgeOrigin "${edge_origin}" \
    --arg fileOrigin "${file_origin}" \
    --arg shortHost "${short_host,,}" \
    --arg fileHost "${eff_file_host,,}" \
    --arg saasTarget "${eff_saas_target,,}" \
    --arg brandName "${brand_name}" \
    --arg version "${LINKETIC_VERSION:-}" \
    --arg stage "${stage_label}" \
    --arg deployMode "docker" \
    --arg renderedAt "${rendered_at}" \
    '{
      brandName: $brandName,
      webOrigin: $webOrigin,
      appOrigin: $appOrigin,
      apiOrigin: $apiOrigin,
      staffOrigin: $staffOrigin,
      edgeOrigin: $edgeOrigin,
      fileOrigin: $fileOrigin,
      shortHost: $shortHost,
      fileHost: $fileHost,
      saasTarget: $saasTarget,
      version: $version,
      stage: $stage,
      deployMode: $deployMode,
      renderedAt: $renderedAt
    }')"
  for app in web dashboard admin; do
    if [[ ! -f "${stage_dir}/${app}/runtime-config.js" ]]; then
      printf 'window.__LINKETIC_CONFIG__ = Object.freeze(%s);\n' "${rc_json}" > "${stage_dir}/${app}/runtime-config.js"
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
    local allow_test_val="0"
    if [[ "${LINKETIC_ALLOW_TEST_HOSTS:-0}" == "1" ]]; then
      allow_test_val="1"
    fi
    if command -v jq >/dev/null 2>&1; then
      local meta_tmp="${stage_dir}/.linketic-rendered.json.tmp"
      if jq --arg ath "${allow_test_val}" '.allow_test_hosts = $ath' "${stage_dir}/.linketic-rendered.json" > "${meta_tmp}"; then
        mv -f "${meta_tmp}" "${stage_dir}/.linketic-rendered.json"
      else
        rm -f "${meta_tmp}" 2>/dev/null || true
      fi
    fi
    mv -f "${stage_dir}/.linketic-rendered.json" "${STATIC_OUT}/.linketic-rendered.json"
  fi
  cleanup_render_temps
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

  # 校验 5 个主机名互不重复（防止 Caddy 站点块冲突或路由串扰）
  local -a host_pairs=(
    "WEB_ORIGIN:${web_host}"
    "APP_ORIGIN:${app_host}"
    "STAFF_ORIGIN:${admin_host}"
    "SHORT_HOST:${short_host}"
    "FILE_HOST:${file_host}"
  )
  local i j left_k left_v right_k right_v
  for (( i = 0; i < ${#host_pairs[@]}; i++ )); do
    left_k="${host_pairs[i]%%:*}"
    left_v="${host_pairs[i]#*:}"
    for (( j = i + 1; j < ${#host_pairs[@]}; j++ )); do
      right_k="${host_pairs[j]%%:*}"
      right_v="${host_pairs[j]#*:}"
      if [[ "${left_v}" == "${right_v}" ]]; then
        die "网关域名配置冲突：${left_k} 与 ${right_k} 解析出相同主机名（${left_v}），请配置互不重复的 5 个域名"
      fi
    done
  done

  local app_origin="${APP_ORIGIN:-}"
  app_origin="${app_origin%/}"
  if [[ "${app_origin}" != http://* && "${app_origin}" != https://* ]]; then
    app_origin="$(extract_scheme "${WEB_ORIGIN:-https://}")://${app_host}"
  fi

  local base_domain
  base_domain="$(registrable_domain "${web_host}" || printf '%s' "${web_host#www.}")"

  local s3_ep_lower s3_ep_host s3_pub_ep_host
  s3_ep_lower="$(printf '%s' "${S3_ENDPOINT:-}" | tr '[:upper:]' '[:lower:]')"
  s3_ep_host="$(extract_host "${S3_ENDPOINT:-}")"
  s3_pub_ep_host="$(extract_host "${S3_PUBLIC_ENDPOINT:-}")"

  s3_host="$(extract_host "${S3_PUBLIC_HOST:-}")"
  if [[ -z "${s3_host}" && -n "${s3_pub_ep_host}" ]]; then
    # 仅在未指定外置 S3_ENDPOINT 或指向内置 MinIO 时，才将 S3_PUBLIC_ENDPOINT 反代到内置 minio:9000（避免误拦外置 R2/CDN）
    if [[ -z "${s3_ep_host}" || "${s3_ep_lower}" == *minio* ]]; then
      s3_host="${s3_pub_ep_host}"
    fi
  fi
  if [[ -z "${s3_host}" && "${s3_ep_lower}" == *minio* ]] && is_public_domain "${web_host}"; then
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
  local acme_email="${ACME_EMAIL:-admin@${base_domain}}"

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
  local tmp_a="${CADDY_WORK_DIR}/.Caddyfile.a.$$"
  local tmp_b="${CADDY_WORK_DIR}/.Caddyfile.b.$$"
  cp "${tmpl}" "${tmp_a}"
  local -a r_pairs=(
    "__WEB_HOST__" "${web_host}"
    "__APP_HOST__" "${app_host}"
    "__ADMIN_HOST__" "${admin_host}"
    "__SHORT_HOST__" "${short_host}"
    "__FILE_HOST__" "${file_host}"
    "__CORE_UPSTREAM__" "${core_upstream}"
    "__STAFF_UPSTREAM__" "${staff_upstream}"
    "__EDGE_UPSTREAM__" "${edge_upstream}"
    "__HTTP_PORT__" "${http_port}"
    "__HTTPS_PORT__" "${https_port}"
    "__STATIC_DIR__" "${STATIC_OUT}"
    "__ACME_EMAIL__" "${acme_email}"
  )
  local ri
  for (( ri = 0; ri < ${#r_pairs[@]}; ri += 2 )); do
    replace_literal "${tmp_a}" "${tmp_b}" "${r_pairs[ri]}" "${r_pairs[ri+1]}"
    mv -f "${tmp_b}" "${tmp_a}"
  done
  mv -f "${tmp_a}" "${out}"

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
  local ch_ping_url=""
  if [[ -n "${CLICKHOUSE_HTTP_URL:-}" ]]; then
    ch_ping_url="${CLICKHOUSE_HTTP_URL%/}/ping"
  elif [[ -n "${CLICKHOUSE_DSN:-}" ]]; then
    local ch_lower ch_scheme ch_rest ch_host="" ch_port=""
    ch_lower="$(printf '%s' "${CLICKHOUSE_DSN}" | tr '[:upper:]' '[:lower:]')"
    ch_scheme="${ch_lower%%://*}"
    ch_rest="${CLICKHOUSE_DSN#*://}"
    ch_rest="${ch_rest%%/*}"
    ch_rest="${ch_rest%%\?*}"
    ch_rest="${ch_rest%%#*}"
    if [[ "${ch_rest}" == *@* ]]; then
      ch_rest="${ch_rest##*@}"
    fi
    if [[ "${ch_rest}" == \[*\]* ]]; then
      local bh="${ch_rest#\[}"
      ch_host="[${bh%%\]*}]"
      local after="${bh#*\]}"
      [[ "${after}" == :* ]] && ch_port="${after#:}"
    elif [[ "${ch_rest}" == *:* ]]; then
      ch_host="${ch_rest%%:*}"
      ch_port="${ch_rest##*:}"
    else
      ch_host="${ch_rest}"
    fi
    # 仅对 HTTP/HTTPS 协议或非 9000 原生 TCP 端口执行 HTTP /ping（避免对 clickhouse://host:9000 误发 curl）
    if [[ "${ch_scheme}" == "clickhouse" && ( -z "${ch_port}" || "${ch_port}" == "9000" || "${ch_port}" == "9440" ) ]]; then
      log "提示：检测到 ClickHouse 原生 TCP DSN（端口 ${ch_port:-9000}），未配置 CLICKHOUSE_HTTP_URL，跳过 HTTP /ping 等待"
    elif [[ -n "${ch_host}" ]]; then
      local ping_scheme="http"
      [[ "${ch_scheme}" == "https" || "${ch_port}" == "8443" ]] && ping_scheme="https"
      ch_port="${ch_port:-8123}"
      ch_ping_url="${ping_scheme}://${ch_host}:${ch_port}/ping"
    fi
  fi
  if [[ -n "${ch_ping_url}" ]]; then
    local ch_elapsed=0
    log "等待 ClickHouse 就绪（${ch_ping_url}，最长 ${max_ch_wait}s）..."
    while ! curl -fsS --max-time 2 "${ch_ping_url}" >/dev/null 2>&1; do
      ch_elapsed=$((ch_elapsed + 2))
      if (( ch_elapsed >= max_ch_wait )); then
        log "警告：ClickHouse 暂未响应，跳过等待（统计服务支持优雅降级，不阻断核心部署）"
        break
      fi
      sleep 2
    done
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

apply_role_gomemlimit() {
  local role_val="$1"
  local role_mem=""
  case "${role_val}" in
    core-api) role_mem="${CORE_API_GOMEMLIMIT:-}" ;;
    edge-router) role_mem="${EDGE_ROUTER_GOMEMLIMIT:-}" ;;
    worker) role_mem="${WORKER_GOMEMLIMIT:-}" ;;
    analytics-worker) role_mem="${ANALYTICS_WORKER_GOMEMLIMIT:-}" ;;
    gateway) role_mem="${GATEWAY_GOMEMLIMIT:-}" ;;
  esac
  if [[ -n "${role_mem}" ]]; then
    export GOMEMLIMIT="${role_mem}"
  elif [[ -z "${GOMEMLIMIT:-}" ]]; then
    unset GOMEMLIMIT
  fi
}

case "${ROLE}" in
  core-api)
    apply_role_gomemlimit "${ROLE}"
    exec /app/bin/core-api "$@"
    ;;
  edge-router)
    apply_role_gomemlimit "${ROLE}"
    exec /app/bin/edge-router "$@"
    ;;
  worker)
    apply_role_gomemlimit "${ROLE}"
    exec /app/bin/worker "$@"
    ;;
  analytics-worker)
    apply_role_gomemlimit "${ROLE}"
    exec /app/bin/analytics-worker "$@"
    ;;
  init)
    apply_role_gomemlimit "${ROLE}"
    run_init "$@"
    ;;
  gateway)
    apply_role_gomemlimit "${ROLE}"
    if static_site_is_current; then
      log "检测到共享静态目录已与当前域名及版本一致，跳过重复渲染"
    else
      render_static_site
    fi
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
