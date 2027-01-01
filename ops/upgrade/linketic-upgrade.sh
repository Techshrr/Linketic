#!/usr/bin/env bash
# Linketic 原子在线升级与失败自动回滚脚本（仅在 Linux 宿主机由 systemd/super_admin helper 或 linketicctl 触发）
# 安全红线：
# 1. 严禁触碰 .env 中的已有密钥、TLS 证书与用户数据卷。
# 2. 严禁把完整含密码 POSTGRES_DSN 作为命令行参数传给 psql / pg_dump / pg_restore；
#    统一改用 0600 临时 PGPASSFILE + PGHOST/PGPORT/PGUSER/PGDATABASE 环境变量，退出/失败必清理。
# 3. 所有日志、错误输出与状态文件均经过敏感凭据脱敏，故障路径零 DSN/口令回显。
set -euo pipefail

RUN_ID=""
SOURCE="upload"
PACKAGE_PATH=""
PACKAGE_URL=""
EXPECTED_SHA256=""
EXPECTED_VERSION=""
EXPECTED_ARCH=""
REQUIRE_SHA256=0
BACKUP_PATH=""
INSTALL_ROOT="${LINKETIC_ROOT:-/opt/linketic}"
BACKUP_ROOT="${LINKETIC_BACKUP_ROOT:-/opt/linketic/backups}"
DB_ENV_FILE="${LINKETIC_ENV_FILE:-/opt/linketic/.env}"
RUN_STATE_DIR="${LINKETIC_RUN_STATE_DIR:-}"
BACKUP_COMPLETE=0
DB_MIGRATED=0
DB_MAX_APPLIED_SCHEMA=""
BACKUP_MANIFEST_MODIFIED=0
SWAPPED=0
TERMINAL_WRITTEN=0
TEMP_PGPASS=""
PG_CONN_READY=0
WORKDIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --source) SOURCE="$2"; shift 2 ;;
    --package) PACKAGE_PATH="$2"; shift 2 ;;
    --url) PACKAGE_URL="$2"; shift 2 ;;
    --sha256)
      [[ $# -ge 2 ]] || { echo "缺少 --sha256 参数值" >&2; exit 2; }
      EXPECTED_SHA256="$2"; shift 2 ;;
    --sha256=*) EXPECTED_SHA256="${1#*=}"; shift ;;
    --expected-version)
      [[ $# -ge 2 ]] || { echo "缺少 --expected-version 参数值" >&2; exit 2; }
      EXPECTED_VERSION="$2"; shift 2 ;;
    --expected-version=*) EXPECTED_VERSION="${1#*=}"; shift ;;
    --expected-arch)
      [[ $# -ge 2 ]] || { echo "缺少 --expected-arch 参数值" >&2; exit 2; }
      EXPECTED_ARCH="$2"; shift 2 ;;
    --expected-arch=*) EXPECTED_ARCH="${1#*=}"; shift ;;
    --require-sha256) REQUIRE_SHA256=1; shift ;;
    --backup-path) BACKUP_PATH="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$RUN_ID" ]]; then
  echo "缺少 --run-id" >&2
  exit 2
fi
if ! [[ "$RUN_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "非法的 --run-id（必须为合法 UUID 格式）: $RUN_ID" >&2
  exit 2
fi

redact_sensitive() {
  local s="${1:-}"
  printf '%s' "$s" | sed -E \
    -e 's#((postgres(ql)?|redis(s)?|clickhouse|https?)://[^:/[:space:]@]+:)[^@[:space:]/]+@#\1***@#gi' \
    -e 's#([Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss]|[Pp][Ww][Dd]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Aa][Pp][Ii]_?[Kk][Ee][Yy])=[^[:space:]&;]+#\1=***#g' \
    -e 's#(Authorization:[[:space:]]*Bearer[[:space:]]+)[^[:space:]"'"'"';,&]+#\1***#gi' \
    -e 's#ghp_[A-Za-z0-9_]+#ghp_***#g' \
    -e 's#github_pat_[A-Za-z0-9_]+#github_pat_***#g' \
    -e 's#gh[ousr]_[A-Za-z0-9_]+#gh_***#g' \
    -e 's#glpat-[A-Za-z0-9._-]+#glpat-***#g'
}

is_valid_sha256_hex() {
  local v="${1:-}"
  [[ "$v" =~ ^[0-9a-fA-F]{64}$ ]]
}

normalize_version() {
  local v="${1:-}"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]*}"}"
  v="${v#v}"; v="${v#V}"
  printf '%s' "$v"
}

normalize_arch() {
  local raw="${1:-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]*}"}"
  raw="${raw,,}"
  [[ -n "$raw" ]] || { printf ''; return 0; }
  local os="linux" arch="$raw"
  if [[ "$raw" == */* ]]; then
    os="${raw%%/*}"
    arch="${raw#*/}"
  fi
  case "$arch" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l|armv7|arm/v7) arch="arm/v7" ;;
  esac
  printf '%s/%s' "$os" "$arch"
}

detect_host_arch() {
  local raw_arch="" raw_os="linux"
  if command -v uname >/dev/null 2>&1; then
    raw_arch="$(uname -m 2>/dev/null || true)"
    raw_os="$(uname -s 2>/dev/null || echo linux)"
    case "${raw_os,,}" in
      linux*) raw_os="linux" ;;
      darwin*) raw_os="darwin" ;;
      *) raw_os="linux" ;;
    esac
  elif [[ -n "${HOSTTYPE:-}" ]]; then
    raw_arch="${HOSTTYPE}"
  fi
  [[ -n "$raw_arch" ]] || { printf ''; return 0; }
  normalize_arch "${raw_os}/${raw_arch}"
}

# 纯 POSIX awk JSON 对象严格校验与顶层字段提取（无 python3/jq 依赖）
# 输出格式：三行分别为 version=... / arch=... / target_schema_version=...
parse_manifest_json() {
  local manifest_file="$1"
  awk '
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
      if (substr(buf, pos, 1) != "\"") { err = "expected string"; return "" }
      pos++
      s = ""
      while (pos <= len) {
        ch = substr(buf, pos, 1)
        if (ch == "\"") { pos++; return s }
        if (ch == "\\") {
          pos++
          if (pos > len) { err = "unterminated escape"; return "" }
          ch = substr(buf, pos, 1)
          if (ch == "\"" || ch == "\\" || ch == "/") s = s ch
          else if (ch == "b") s = s "\b"
          else if (ch == "f") s = s "\f"
          else if (ch == "n") s = s "\n"
          else if (ch == "r") s = s "\r"
          else if (ch == "t") s = s "\t"
          else if (ch == "u") {
            h = substr(buf, pos + 1, 4)
            if (length(h) != 4 || h ~ /[^0-9a-fA-F]/) { err = "bad unicode escape"; return "" }
            pos += 4
          } else { err = "bad escape"; return "" }
          pos++
        } else {
          if (ch == "\n" || ch == "\r") { err = "control char in string"; return "" }
          s = s ch
          pos++
        }
      }
      err = "unterminated string"
      return ""
    }
    function parse_number(    start, num_s, ch) {
      start = pos
      if (substr(buf, pos, 1) == "-") pos++
      if (pos > len) { err = "bad number"; return "" }
      ch = substr(buf, pos, 1)
      if (ch == "0") pos++
      else if (ch >= "1" && ch <= "9") {
        while (pos <= len && substr(buf, pos, 1) ~ /^[0-9]$/) pos++
      } else { err = "bad number"; return "" }
      if (pos <= len && substr(buf, pos, 1) == ".") {
        pos++
        if (pos > len || substr(buf, pos, 1) !~ /^[0-9]$/) { err = "bad fraction"; return "" }
        while (pos <= len && substr(buf, pos, 1) ~ /^[0-9]$/) pos++
      }
      if (pos <= len && (substr(buf, pos, 1) == "e" || substr(buf, pos, 1) == "E")) {
        pos++
        if (pos <= len && (substr(buf, pos, 1) == "+" || substr(buf, pos, 1) == "-")) pos++
        if (pos > len || substr(buf, pos, 1) !~ /^[0-9]$/) { err = "bad exponent"; return "" }
        while (pos <= len && substr(buf, pos, 1) ~ /^[0-9]$/) pos++
      }
      num_s = substr(buf, start, pos - start)
      return num_s
    }
    function parse_value(depth, top_key,    ch, v, first, k) {
      if (err != "") return ""
      if (depth > 32) { err = "nesting too deep"; return "" }
      skip_ws()
      if (pos > len) { err = "unexpected eof"; return "" }
      ch = substr(buf, pos, 1)
      if (ch == "{") {
        pos++; skip_ws()
        if (substr(buf, pos, 1) == "}") { pos++; return "obj" }
        first = 1
        while (pos <= len) {
          skip_ws()
          if (substr(buf, pos, 1) != "\"") { err = "expected object key"; return "" }
          k = parse_string()
          if (err != "") return ""
          skip_ws()
          if (substr(buf, pos, 1) != ":") { err = "expected colon"; return "" }
          pos++
          if (depth == 0) parse_value(depth + 1, k)
          else parse_value(depth + 1, "")
          if (err != "") return ""
          skip_ws()
          ch = substr(buf, pos, 1)
          if (ch == ",") { pos++; continue }
          if (ch == "}") { pos++; return "obj" }
          err = "expected comma or }"
          return ""
        }
        err = "unterminated object"
        return ""
      } else if (ch == "[") {
        pos++; skip_ws()
        if (substr(buf, pos, 1) == "]") { pos++; return "arr" }
        while (pos <= len) {
          parse_value(depth + 1, "")
          if (err != "") return ""
          skip_ws()
          ch = substr(buf, pos, 1)
          if (ch == ",") { pos++; continue }
          if (ch == "]") { pos++; return "arr" }
          err = "expected comma or ]"
          return ""
        }
        err = "unterminated array"
        return ""
      } else if (ch == "\"") {
        v = parse_string()
        if (err != "") return ""
        if (depth == 1 && top_key == "version") { ver_val = v; ver_type = "str" }
        if (depth == 1 && top_key == "arch") { arch_val = v; arch_type = "str" }
        if (depth == 1 && top_key == "platform") { plat_val = v; plat_type = "str" }
        if (depth == 1 && top_key == "target_schema_version") { schema_type = "str" }
        return "str"
      } else if (ch == "-" || (ch >= "0" && ch <= "9")) {
        v = parse_number()
        if (err != "") return ""
        if (depth == 1 && top_key == "target_schema_version") { schema_val = v; schema_type = "num" }
        return "num"
      } else if (substr(buf, pos, 4) == "true") {
        pos += 4; return "bool"
      } else if (substr(buf, pos, 5) == "false") {
        pos += 5; return "bool"
      } else if (substr(buf, pos, 4) == "null") {
        pos += 4; return "null"
      }
      err = "unexpected token at " pos
      return ""
    }
    END {
      pos = 1; len = length(buf); err = ""
      ver_val = ""; ver_type = ""
      arch_val = ""; arch_type = ""
      plat_val = ""; plat_type = ""
      schema_val = ""; schema_type = ""
      skip_ws()
      if (substr(buf, pos, 1) != "{") { print "manifest.json 顶层必须为 JSON 对象" > "/dev/stderr"; exit 1 }
      parse_value(0, "")
      skip_ws()
      if (err != "" || pos <= len) {
        print "manifest.json JSON 格式无效: " (err != "" ? err : "trailing content") > "/dev/stderr"
        exit 1
      }
      gsub(/[\r\n]/, "", ver_val)
      gsub(/[\r\n]/, "", arch_val)
      gsub(/[\r\n]/, "", plat_val)
      final_arch = (arch_val != "" ? arch_val : plat_val)
      if (schema_type != "num") schema_val = ""
      printf "VERSION=%s\n", ver_val
      printf "ARCH=%s\n", final_arch
      printf "TARGET_SCHEMA=%s\n", schema_val
    }
  ' "$manifest_file"
}

# 包级预检（必须在进入 backing_up / migrating / swapping 前完成）
preflight_verify_package() {
  local pkg="$1"
  local strict_mode=0
  if [[ "$SOURCE" == "online" || "$REQUIRE_SHA256" -eq 1 || -n "$EXPECTED_VERSION" || -n "$EXPECTED_ARCH" ]]; then
    strict_mode=1
  fi

  # GNU tar 在 C/POSIX locale 下会把 UTF-8 中文文件名转义为八进制 \344\270...，误触发反斜杠拦截；
  # 探测 --quoting-style=literal 与 --absolute-names(-P) 后显式启用（Alpine BusyBox tar 不支持两者，
  # 但保留原始 UTF-8 中文并在 stderr 输出 removing leading '/' 或 '../'，会被下方检查拦截）。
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

  local entries="" tar_tz_err="$WORKDIR/preflight-tz.err" tar_tv_err="$WORKDIR/preflight-tv.err"
  if ! entries="$(tar ${tar_list_opts[@]+"${tar_list_opts[@]}"} -tzf "$pkg" 2>"$tar_tz_err")"; then
    fail_early "preflight" "升级包不是有效的 tar.gz 归档或已损坏: $pkg"
  fi
  if grep -qi 'Removing leading' "$tar_tz_err" 2>/dev/null; then
    fail_early "preflight" "升级包路径安全预检失败（包含绝对路径或 .. 路径穿越）"
  fi

  # 1. 严格检查路径穿越（绝对路径 /、Windows 盘符、反斜杠、.. 段）与 manifest.json 存在性
  local manifest_entry=""
  manifest_entry="$(printf '%s\n' "$entries" | awk '
    BEGIN { bad = ""; mf = "" }
    {
      p = $0
      sub(/\r$/, "", p)
      if (p == "") next
      if (substr(p, 1, 1) == "/") { bad = "绝对路径: " p; exit 1 }
      if (p ~ /^[A-Za-z]:/) { bad = "盘符绝对路径: " p; exit 1 }
      if (index(p, "\\") > 0) { bad = "非法反斜杠路径: " p; exit 1 }
      norm = p
      sub(/^\.\//, "", norm)
      n = split(norm, segs, "/")
      for (i = 1; i <= n; i++) {
        if (segs[i] == "..") { bad = "路径穿越(..): " p; exit 1 }
      }
      if (norm == "manifest.json") mf = p
    }
    END {
      if (bad != "") { print bad > "/dev/stderr"; exit 1 }
      printf "%s", mf
    }
  ')" || fail_early "preflight" "升级包路径安全预检失败（包含绝对路径或 .. 路径穿越）"

  # 2. 使用 tar -tvzf（GNU tar 配合 -P，BusyBox tar 依赖 Removing leading 告警）拦截越界软链/硬链及设备节点
  local verbose_entries=""
  verbose_entries="$(tar ${tar_list_opts[@]+"${tar_list_opts[@]}"} -tvzf "$pkg" 2>"$tar_tv_err")" || fail_early "preflight" "升级包 tar -tvzf 预检失败"
  if grep -qi 'Removing leading' "$tar_tv_err" 2>/dev/null; then
    fail_early "preflight" "升级包链接安全预检失败（检测到前导 / 或 .. 的越界目标）"
  fi
  printf '%s\n' "$verbose_entries" | awk '
    BEGIN { bad = "" }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line == "") next
      t = substr(line, 1, 1)
      if (t == "c" || t == "b") { bad = "禁止包含设备节点: " line; exit 1 }
      if (t == "l") {
        idx = index(line, " -> ")
        if (idx == 0) { bad = "异常软链条目: " line; exit 1 }
        target = substr(line, idx + 4)
        if (substr(target, 1, 1) == "/" || target ~ /^[A-Za-z]:/ || index(target, "\\") > 0) {
          bad = "禁止越界软链(绝对路径): " target; exit 1
        }
        n = split(target, segs, "/")
        for (i = 1; i <= n; i++) {
          if (segs[i] == "..") { bad = "禁止越界软链(..): " target; exit 1 }
        }
        prefix = substr(line, 1, idx - 1)
        if (prefix ~ /[[:space:]](\.\/)?manifest\.json$/) {
          bad = "manifest.json 禁止为软链"; exit 1
        }
      } else if (t == "h") {
        idx = index(line, " link to ")
        if (idx == 0) { bad = "异常硬链条目: " line; exit 1 }
        target = substr(line, idx + 9)
        if (substr(target, 1, 1) == "/" || target ~ /^[A-Za-z]:/ || index(target, "\\") > 0) {
          bad = "禁止越界硬链(绝对路径): " target; exit 1
        }
        n = split(target, segs, "/")
        for (i = 1; i <= n; i++) {
          if (segs[i] == "..") { bad = "禁止越界硬链(..): " target; exit 1 }
        }
        prefix = substr(line, 1, idx - 1)
        if (prefix ~ /[[:space:]](\.\/)?manifest\.json$/) {
          bad = "manifest.json 禁止为硬链"; exit 1
        }
      }
    }
    END {
      if (bad != "") { print bad > "/dev/stderr"; exit 1 }
    }
  ' || fail_early "preflight" "升级包链接安全预检失败（检测到越界软链/硬链或非法条目）"

  # 3. 提取根目录 manifest.json 并严格校验 JSON 格式
  if [[ -z "$manifest_entry" ]]; then
    fail_early "preflight" "升级包缺少根目录 manifest.json"
  fi
  local tmp_manifest="$WORKDIR/preflight-manifest.json"
  if ! tar -xOzf "$pkg" "$manifest_entry" > "$tmp_manifest" 2>/dev/null; then
    fail_early "preflight" "提取升级包根目录 manifest.json 失败"
  fi
  if [[ ! -s "$tmp_manifest" ]]; then
    fail_early "preflight" "升级包根目录 manifest.json 为空"
  fi

  local parsed_meta=""
  if ! parsed_meta="$(parse_manifest_json "$tmp_manifest")"; then
    fail_early "preflight" "升级包 manifest.json 格式无效"
  fi

  local pkg_version="" pkg_arch="" pkg_schema=""
  while IFS= read -r mline; do
    case "$mline" in
      VERSION=*) pkg_version="${mline#VERSION=}" ;;
      ARCH=*) pkg_arch="${mline#ARCH=}" ;;
      TARGET_SCHEMA=*) pkg_schema="${mline#TARGET_SCHEMA=}" ;;
    esac
  done <<< "$parsed_meta"

  # 4. 若传入 --expected-version：归一化去 v/V 后精确比对
  if [[ -n "$EXPECTED_VERSION" ]]; then
    local norm_exp_ver norm_pkg_ver
    norm_exp_ver="$(normalize_version "$EXPECTED_VERSION")"
    norm_pkg_ver="$(normalize_version "$pkg_version")"
    if [[ -z "$norm_exp_ver" ]]; then
      fail_early "preflight" "--expected-version 不能为空"
    fi
    if [[ -z "$norm_pkg_ver" ]]; then
      fail_early "preflight" "升级包 manifest.json 缺少有效的 version 字段（expected=${norm_exp_ver}）"
    fi
    if [[ "$norm_pkg_ver" != "$norm_exp_ver" ]]; then
      fail_early "preflight" "升级包版本不匹配: package=${norm_pkg_ver} expected=${norm_exp_ver}"
    fi
  fi

  # 5. 若传入 --expected-arch 或 manifest.json 本身含 arch 字段：规范化并校验匹配
  if [[ -n "$EXPECTED_ARCH" ]]; then
    local norm_exp_arch norm_pkg_arch
    norm_exp_arch="$(normalize_arch "$EXPECTED_ARCH")"
    norm_pkg_arch="$(normalize_arch "$pkg_arch")"
    if [[ -z "$norm_pkg_arch" ]]; then
      fail_early "preflight" "升级包 manifest.json 缺少 arch 字段，无法匹配 --expected-arch=${norm_exp_arch}"
    fi
    if [[ "$norm_pkg_arch" != "$norm_exp_arch" ]]; then
      fail_early "preflight" "升级包架构不匹配: package=${norm_pkg_arch} expected=${norm_exp_arch}"
    fi
  elif [[ -n "$pkg_arch" ]]; then
    local norm_pkg_arch host_arch
    norm_pkg_arch="$(normalize_arch "$pkg_arch")"
    host_arch="$(detect_host_arch)"
    if [[ -n "$host_arch" && "$norm_pkg_arch" != "$host_arch" ]]; then
      fail_early "preflight" "升级包架构与当前主机不匹配: package=${norm_pkg_arch} host=${host_arch}"
    fi
  fi

  # 6. 若传入 --expected-version 或 --source online 或 --require-sha256：校验 target_schema_version 为正整数（>0）
  if [[ -n "$EXPECTED_VERSION" || "$SOURCE" == "online" || "$REQUIRE_SHA256" -eq 1 ]]; then
    if ! [[ "$pkg_schema" =~ ^[1-9][0-9]*$ ]]; then
      fail_early "preflight" "升级包 manifest.json 的 target_schema_version 无效（必须为正整数 > 0，actual=${pkg_schema:-empty}）"
    fi
  fi
}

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

cleanup_pgpass() {
  if [[ -n "${TEMP_PGPASS:-}" && -f "$TEMP_PGPASS" ]]; then
    rm -f "$TEMP_PGPASS" 2>/dev/null || true
  fi
  TEMP_PGPASS=""
  unset PGPASSFILE PGPASSWORD 2>/dev/null || true
  PG_CONN_READY=0
}

# 解析 POSTGRES_MIGRATE_DSN 或 POSTGRES_DSN 并生成 0600 临时 PGPASSFILE，绝不将密码暴露到进程参数
setup_pg_env() {
  local raw_dsn="${POSTGRES_MIGRATE_DSN:-${POSTGRES_DSN:-}}"
  if [[ -z "$raw_dsn" ]]; then
    PG_CONN_READY=0
    return 1
  fi
  # 若外部已显式提供受控 PGPASSFILE 且未带 URL 密码则直接沿用
  if [[ -n "${PGHOST:-}" && -n "${PGUSER:-}" && -n "${PGDATABASE:-}" && -n "${PGPASSFILE:-}" && -f "${PGPASSFILE:-}" ]]; then
    PG_CONN_READY=1
    return 0
  fi

  local pg_host="" pg_port="5432" pg_user="" pg_pass="" pg_db="" pg_ssl=""
  if [[ "$raw_dsn" =~ ^postgres(ql)?:// ]]; then
    local rest="${raw_dsn#*://}"
    local query=""
    if [[ "$rest" == *#* ]]; then
      rest="${rest%%#*}"
    fi
    if [[ "$rest" == *\?* ]]; then
      query="${rest#*\?}"
      rest="${rest%%\?*}"
    fi
    local authority="$rest"
    if [[ "$rest" == */* ]]; then
      authority="${rest%%/*}"
      pg_db="$(urldecode_safe "${rest#*/}")"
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
    hostport="${hostport//%5B/[}"
    hostport="${hostport//%5b/[}"
    hostport="${hostport//%5D/]}"
    hostport="${hostport//%5d/]}"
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
      local old_ifs="$IFS"
      IFS='&'
      for pair in $query; do
        if [[ "$pair" == sslmode=* ]]; then
          pg_ssl="${pair#sslmode=}"
        fi
      done
      IFS="$old_ifs"
    fi
  else
    # libpq key=value 解析器：支持单/双引号包裹值（含空格与转义引号）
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
    if [[ "$pg_host" == \[*\] ]]; then
      pg_host="${pg_host#\[}"
      pg_host="${pg_host%\]}"
    fi
  fi

  if [[ -z "$pg_host" || -z "$pg_db" ]]; then
    return 1
  fi
  pg_port="${pg_port:-5432}"
  pg_user="${pg_user:-postgres}"

  cleanup_pgpass
  local pgpass_file
  pgpass_file="$(mktemp -t lk-pgpass-XXXXXX)"
  chmod 0600 "$pgpass_file"
  printf '%s:%s:%s:%s:%s\n' \
    "$(escape_pgpass "$pg_host")" \
    "$(escape_pgpass "$pg_port")" \
    "$(escape_pgpass "$pg_db")" \
    "$(escape_pgpass "$pg_user")" \
    "$(escape_pgpass "$pg_pass")" > "$pgpass_file"

  TEMP_PGPASS="$pgpass_file"
  export PGHOST="$pg_host"
  export PGPORT="$pg_port"
  export PGUSER="$pg_user"
  export PGDATABASE="$pg_db"
  export PGPASSFILE="$pgpass_file"
  if [[ -n "$pg_ssl" ]]; then
    export PGSSLMODE="$pg_ssl"
  fi
  # 清空环境变量里的完整 DSN，减少子进程意外泄露面
  unset POSTGRES_DSN POSTGRES_MIGRATE_DSN PGPASSWORD
  PG_CONN_READY=1
  return 0
}

load_env_safe() {
  local env_file="$1"
  [[ -f "$env_file" ]] || return 0
  local raw line key val first_ch last_ch
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    line="${raw%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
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
    export "${key}=${val}"
  done < "$env_file"
}

json_escape() {
  local s="${1:-}"
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$s" | jq -Rsa '.'
    return 0
  fi
  local out='"' i ch ord
  local len=${#s}
  local LC_ALL=C
  for ((i = 0; i < len; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      '"') out+='\"' ;;
      '\') out+='\\' ;;
      $'\b') out+='\b' ;;
      $'\f') out+='\f' ;;
      $'\n') out+='\n' ;;
      $'\r') out+='\r' ;;
      $'\t') out+='\t' ;;
      *)
        printf -v ord '%d' "'$ch"
        if (( ord >= 0 && ord < 32 )); then
          printf -v ch '\\u%04x' "$ord"
        fi
        out+="$ch"
        ;;
    esac
  done
  out+='"'
  printf '%s' "$out"
}

load_env_safe "$DB_ENV_FILE"
if [[ -z "${POSTGRES_MIGRATE_DSN:-}" && -f "${DB_ENV_FILE}.migrate" && -r "${DB_ENV_FILE}.migrate" ]]; then
  load_env_safe "${DB_ENV_FILE}.migrate"
fi

if [[ -z "$RUN_STATE_DIR" && -n "${LINKETIC_RUN_STATE_DIR:-}" ]]; then
  RUN_STATE_DIR="$LINKETIC_RUN_STATE_DIR"
fi

# 立刻解析数据库连接为 0600 PGPASSFILE（失败不立即退出，留给备份前 fail_early 检查）
setup_pg_env || true

write_state_file() {
  local state="$1" step="$2" reason="$3" finished_at="${4:-}"
  if [[ -z "$RUN_STATE_DIR" ]]; then
    return 0
  fi
  mkdir -p "$RUN_STATE_DIR" 2>/dev/null || return 0
  local safe_reason
  safe_reason="$(redact_sensitive "$reason")"
  local state_json step_json reason_json finished_json
  state_json="$(json_escape "$state")"
  step_json="$(json_escape "$step")"
  reason_json="$(json_escape "$safe_reason")"
  finished_json="$(json_escape "$finished_at")"
  local tmp_file="${RUN_STATE_DIR}/${RUN_ID}.status.tmp.$$"
  local dst_file="${RUN_STATE_DIR}/${RUN_ID}.status"
  printf '{"state":%s,"step":%s,"reason":%s,"finished_at":%s,"pid":%d}\n' \
    "$state_json" "$step_json" "$reason_json" "$finished_json" "$$" > "$tmp_file" 2>/dev/null || return 0
  mv -f "$tmp_file" "$dst_file" 2>/dev/null || rm -f "$tmp_file" 2>/dev/null || true
}

log_step() {
  local state="$1" step="$2" status="$3" detail="$4" finished="${5:-false}"
  local now; now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local clean_detail; clean_detail="$(redact_sensitive "$detail")"
  local safe_sql_detail="${clean_detail//\'/\'\'}"
  local payload
  if command -v jq >/dev/null 2>&1; then
    payload="$(jq -cn --arg step "$step" --arg status "$status" --arg detail "$clean_detail" --arg at "$now" '[{step:$step,status:$status,detail:$detail,at:$at}]')"
  else
    payload="[{\"step\":$(json_escape "$step"),\"status\":$(json_escape "$status"),\"detail\":$(json_escape "$clean_detail"),\"at\":$(json_escape "$now")}]"
  fi
  local payload_sql="${payload//\'/\'\'}"
  if [[ "$PG_CONN_READY" -eq 1 ]] && command -v psql >/dev/null 2>&1; then
    local upd_hit=""
    if [[ "$finished" == "true" ]]; then
      upd_hit="$(psql -w -v ON_ERROR_STOP=1 -t -A -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload_sql}'::jsonb, finished_at=now(), error_message=CASE WHEN '${status}'='error' THEN '${safe_sql_detail}' ELSE error_message END WHERE id='${RUN_ID}' RETURNING id;" 2>/dev/null | tr -d '[:space:]' || true)"
    else
      upd_hit="$(psql -w -v ON_ERROR_STOP=1 -t -A -c \
        "UPDATE upgrade_runs SET state='${state}', step_logs=step_logs||'${payload_sql}'::jsonb WHERE id='${RUN_ID}' RETURNING id;" 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    if [[ "${upd_hit,,}" != "${RUN_ID,,}" ]]; then
      echo "[WARN] upgrade_runs 更新未命中任务记录（run_id=${RUN_ID}, state=${state}, step=${step}）" >&2
      if [[ "$state" == "succeeded" ]]; then
        TERMINAL_WRITTEN=0
        echo "终态 succeeded 写入 upgrade_runs 失败，拒绝报告升级成功" >&2
        return 1
      fi
    fi
  fi
  if [[ "$finished" == "true" ]]; then
    TERMINAL_WRITTEN=1
    write_state_file "$state" "$step" "$clean_detail" "$now"
  fi
  echo "[$now] [$state] [$step/$status] $clean_detail"
}

fail_early() {
  local step="$1" reason="$2"
  local clean_reason; clean_reason="$(redact_sensitive "$reason")"
  echo "$clean_reason" >&2
  log_step "failed" "$step" "error" "$clean_reason" true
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

swap_dir_atomic() {
  local src_dir="$1" dst_dir="$2"
  local parent base next_dir prev_dir
  parent="$(dirname "$dst_dir")"
  base="$(basename "$dst_dir")"
  next_dir="${parent}/.${base}.next-$$"
  prev_dir="${parent}/.${base}.prev-$$"
  rm -rf "$next_dir" "$prev_dir"
  cp -a "$src_dir" "$next_dir" || { rm -rf "$next_dir" 2>/dev/null || true; return 1; }
  if [[ -d "$dst_dir" ]]; then
    if ! mv "$dst_dir" "$prev_dir"; then
      rm -rf "$next_dir" 2>/dev/null || true
      return 1
    fi
  fi
  if mv "$next_dir" "$dst_dir"; then
    rm -rf "$prev_dir"
    return 0
  fi
  if [[ -d "$prev_dir" && ! -e "$dst_dir" ]]; then
    mv "$prev_dir" "$dst_dir" || true
  fi
  rm -rf "$next_dir" 2>/dev/null || true
  return 1
}

sync_ops_atomic() {
  local src_ops="$1" dst_ops="$2"
  mkdir -p "$dst_ops/upgrade" "$dst_ops/native" || return 1
  for sf in install.sh linketicctl; do
    if [[ -f "$src_ops/$sf" ]]; then
      install -m 0755 "$src_ops/$sf" "$dst_ops/${sf}.new" && mv -f "$dst_ops/${sf}.new" "$dst_ops/$sf" || return 1
    fi
  done
  if [[ -f "$src_ops/upgrade/linketic-upgrade.sh" ]]; then
    install -m 0755 "$src_ops/upgrade/linketic-upgrade.sh" "$dst_ops/upgrade/linketic-upgrade.sh.new" \
      && mv -f "$dst_ops/upgrade/linketic-upgrade.sh.new" "$dst_ops/upgrade/linketic-upgrade.sh" || return 1
  fi
  if [[ -f "$src_ops/env.example" ]]; then
    install -m 0644 "$src_ops/env.example" "$dst_ops/env.example.new" \
      && mv -f "$dst_ops/env.example.new" "$dst_ops/env.example" || return 1
  fi
  if [[ -d "$src_ops/native" ]]; then
    for nf in "$src_ops/native"/*; do
      [[ -f "$nf" ]] || continue
      local local_nf
      local_nf="$(basename "$nf")"
      install -m 0644 "$nf" "$dst_ops/native/${local_nf}.new" \
        && mv -f "$dst_ops/native/${local_nf}.new" "$dst_ops/native/${local_nf}" || return 1
    done
  fi
  return 0
}

restore_backup() {
  local target_bak="$1"
  if [[ -z "$target_bak" || ! -d "$target_bak" ]]; then
    log_step "failed" "rollback" "error" "未找到可用备份目录: $target_bak" true
    return 1
  fi
  log_step "backing_up" "rollback" "warn" "开始从备份快照自动回滚: $target_bak"
  for bin in core-api worker edge-router analytics-worker linketic-cli; do
    if [[ -f "$target_bak/bin/$bin" ]]; then
      if ! (install -m 0755 "$target_bak/bin/$bin" "$INSTALL_ROOT/bin/${bin}.rb-new" && mv -f "$INSTALL_ROOT/bin/${bin}.rb-new" "$INSTALL_ROOT/bin/$bin"); then
        log_step "failed" "rollback" "error" "恢复二进制失败: $bin" true
        return 1
      fi
    fi
  done
  if [[ -d "$target_bak/product" ]]; then
    if ! swap_dir_atomic "$target_bak/product" "$INSTALL_ROOT/product"; then
      log_step "failed" "rollback" "error" "恢复 product 资源失败" true
      return 1
    fi
  fi
  if [[ -d "$target_bak/static" ]]; then
    if ! swap_dir_atomic "$target_bak/static" "$INSTALL_ROOT/static"; then
      log_step "failed" "rollback" "error" "恢复 static 资源失败" true
      return 1
    fi
  fi
  if [[ -d "$target_bak/db" ]]; then
    if ! swap_dir_atomic "$target_bak/db" "$INSTALL_ROOT/db"; then
      log_step "failed" "rollback" "error" "恢复 db 迁移目录失败" true
      return 1
    fi
  fi
  if [[ -d "$target_bak/ops" ]]; then
    if ! sync_ops_atomic "$target_bak/ops" "$INSTALL_ROOT/ops"; then
      log_step "failed" "rollback" "error" "恢复 ops 受管脚本失败" true
      return 1
    fi
  fi
  if [[ -f "$target_bak/manifest.json" ]]; then
    if ! (install -m 0644 "$target_bak/manifest.json" "$INSTALL_ROOT/manifest.json.rb-new" && mv -f "$INSTALL_ROOT/manifest.json.rb-new" "$INSTALL_ROOT/manifest.json"); then
      log_step "failed" "rollback" "error" "恢复 manifest.json 失败" true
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

on_exit() {
  local rc=$?
  if [[ -n "${WORKDIR:-}" && -d "$WORKDIR" ]]; then
    rm -rf "$WORKDIR" 2>/dev/null || true
  fi
  if [[ "$rc" -ne 0 && "$TERMINAL_WRITTEN" -eq 0 ]]; then
    log_step "failed" "exit" "error" "升级脚本异常退出（exit=${rc}）" true
  fi
  cleanup_pgpass
}
trap on_exit EXIT

# 可选互斥锁，避免与 install.sh 或另一次 upgrade 并发执行
if command -v flock >/dev/null 2>&1; then
  LOCK_FILE="${LINKETIC_LOCK_FILE:-${INSTALL_ROOT}/.linketic-ops.lock}"
  mkdir -p "$(dirname "$LOCK_FILE")" 2>/dev/null || true
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    fail_early "lock" "检测到另一安装、升级或回滚任务正在运行，请等待结束后重试"
  fi
fi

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
  if [[ "$SWAPPED" -eq 1 && "$BACKUP_COMPLETE" -eq 1 && -d "$BACKUP_DIR" ]]; then
    if ! restore_backup "$BACKUP_DIR"; then
      exit "$exit_code"
    fi
  elif [[ "$BACKUP_COMPLETE" -eq 1 && "$DB_MIGRATED" -eq 1 ]]; then
    local highest_schema="${DB_MAX_APPLIED_SCHEMA:-}"
    if [[ -z "$highest_schema" && "$PG_CONN_READY" -eq 1 ]] && command -v psql >/dev/null 2>&1; then
      highest_schema="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied=true;" 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    local manifest_note=""
    if [[ "$BACKUP_MANIFEST_MODIFIED" -eq 1 ]]; then
      manifest_note="，且 backup-manifest.json 已更新为 manual_db_restore_required"
    fi
    local schema_display="unknown"
    if [[ "$highest_schema" =~ ^[1-9][0-9]*$ ]]; then
      schema_display="v${highest_schema}"
    fi
    local db_warn="告警：数据库已执行增量迁移（DB_MIGRATED=1，最高已应用迁移版本=${schema_display}${manifest_note}）且可能处于半升态；线上旧程序与静态站虽未替换，请立即人工核对数据库 Schema 与旧程序兼容性（完整备份保留于 ${BACKUP_DIR}）"
    echo "$db_warn" >&2
    log_step "failed" "error" "error" "$db_warn" true
  elif [[ "$BACKUP_COMPLETE" -eq 1 ]]; then
    local manifest_note=""
    if [[ "$BACKUP_MANIFEST_MODIFIED" -eq 1 ]]; then
      manifest_note="（注意：backup-manifest.json 已更新为 manual_db_restore_required）"
    fi
    log_step "failed" "error" "error" "切换前阶段失败，线上旧程序与静态站保持未改动${manifest_note}（完整备份保留于 ${BACKUP_DIR}）" true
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
  if ! [[ "$PACKAGE_URL" =~ ^https://[^[:space:]]+$ ]]; then
    fail_early "preflight" "在线升级 --url 必须为合法 HTTPS 地址: $PACKAGE_URL"
  fi
  if [[ -z "$EXPECTED_SHA256" ]]; then
    fail_early "preflight" "在线升级必须提供合法 64 位十六进制 --sha256 摘要，严禁跳过校验"
  fi
  if ! is_valid_sha256_hex "$EXPECTED_SHA256"; then
    fail_early "preflight" "非法的 --sha256 格式（必须为 64 位十六进制字符）: $EXPECTED_SHA256"
  fi
  PACKAGE_PATH="$WORKDIR/release.tar.gz"
  curl -fsSL --proto '=https' --tlsv1.2 "$PACKAGE_URL" -o "$PACKAGE_PATH"
fi
if [[ "$REQUIRE_SHA256" -eq 1 ]]; then
  if [[ -z "$EXPECTED_SHA256" ]]; then
    fail_early "preflight" "已启用 --require-sha256，必须提供合法 64 位十六进制 --sha256 摘要"
  fi
fi
if [[ -n "$EXPECTED_SHA256" ]] && ! is_valid_sha256_hex "$EXPECTED_SHA256"; then
  fail_early "preflight" "非法的 --sha256 格式（必须为 64 位十六进制字符）: $EXPECTED_SHA256"
fi
if [[ ! -f "$PACKAGE_PATH" ]]; then
  fail_early "preflight" "升级包不存在: $PACKAGE_PATH"
fi

ACTUAL_SHA="$(sha256sum "$PACKAGE_PATH" | awk '{print $1}')"
if [[ -n "$EXPECTED_SHA256" && "${ACTUAL_SHA,,}" != "${EXPECTED_SHA256,,}" ]]; then
  fail_early "preflight" "SHA-256 校验失败: actual=$ACTUAL_SHA expected=$EXPECTED_SHA256"
fi

preflight_verify_package "$PACKAGE_PATH"

log_step "backing_up" "backup" "ok" "强制完整备份数据库、二进制与静态资源到 $BACKUP_DIR"
mkdir -p "$BACKUP_DIR/bin"
if [[ "$PG_CONN_READY" -ne 1 ]] || ! command -v pg_dump >/dev/null 2>&1 || ! command -v pg_restore >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then
  fail_early "backup" "缺少 POSTGRES_DSN 或 pg_dump/pg_restore/psql 工具，严禁在无完整备份下执行升级"
fi
PREV_VERSION="${LINKETIC_CURRENT_VERSION:-}"
if [[ -z "$PREV_VERSION" ]] && command -v curl >/dev/null 2>&1; then
  PREV_VERSION="$(curl -fsS "http://127.0.0.1:18080/api/v1/meta" 2>/dev/null | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n1 | cut -d'"' -f4 || true)"
fi
PREV_VERSION="$(printf '%s' "$PREV_VERSION" | tr -d '"\r\n\\')"

# 仅通过 PGPASSFILE + PGHOST/PGPORT/PGUSER/PGDATABASE 认证，命令参数零密码
pg_dump -w --format=custom > "$BACKUP_DIR/db.dump"
pg_restore --list "$BACKUP_DIR/db.dump" >/dev/null
cp -a "$INSTALL_ROOT/bin/." "$BACKUP_DIR/bin/"
cp -a "$INSTALL_ROOT/product" "$BACKUP_DIR/product"
if [[ -d "$INSTALL_ROOT/static" ]]; then
  cp -a "$INSTALL_ROOT/static" "$BACKUP_DIR/static"
fi
if [[ -d "$INSTALL_ROOT/db" ]]; then
  cp -a "$INSTALL_ROOT/db" "$BACKUP_DIR/db"
fi
if [[ -d "$INSTALL_ROOT/ops" ]]; then
  cp -a "$INSTALL_ROOT/ops" "$BACKUP_DIR/ops"
fi
if [[ -f "$INSTALL_ROOT/manifest.json" ]]; then
  cp -a "$INSTALL_ROOT/manifest.json" "$BACKUP_DIR/manifest.json"
fi
if [[ -f /etc/caddy/Caddyfile ]]; then
  cp -a /etc/caddy/Caddyfile "$BACKUP_DIR/Caddyfile"
fi
DB_DUMP_SHA="$(sha256sum "$BACKUP_DIR/db.dump" | awk '{print $1}')"
printf '{"run_id":"%s","created_at":"%s","prev_version":"%s","db_dump_sha256":"%s","schema_compatibility":"backward_compatible"}\n' \
  "$RUN_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$PREV_VERSION" "$DB_DUMP_SHA" > "$BACKUP_DIR/backup-manifest.json"
# 仅在数据库转储、清单验证、文件复制与 backup-manifest.json 全部完成后才允许标记备份完成并记录 backup_path
BACKUP_COMPLETE=1
BACKUP_DIR_SQL="${BACKUP_DIR//\'/\'\'}"
BP_HIT="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "UPDATE upgrade_runs SET backup_path='${BACKUP_DIR_SQL}' WHERE id='${RUN_ID}' RETURNING id;" | tr -d '[:space:]')"
if [[ "${BP_HIT,,}" != "${RUN_ID,,}" ]]; then
  fail_early "backup" "更新 upgrade_runs.backup_path 未命中任务记录（run_id=${RUN_ID}），请确认已通过 linketicctl upgrade 或后台预建任务"
fi

log_step "migrating" "extract" "ok" "解压升级包并执行事务化增量 SQL 迁移"
EXTRACT="$WORKDIR/pkg"
mkdir -p "$EXTRACT"
tar -xzf "$PACKAGE_PATH" --no-same-owner -C "$EXTRACT"
TARGET_VERSION=""
if [[ -f "$EXTRACT/manifest.json" ]]; then
  TARGET_VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$EXTRACT/manifest.json" | head -n1 | cut -d'"' -f4 || true)"
  if grep -q '"schema_compatibility"[[:space:]]*:[[:space:]]*"manual_db_restore_required"' "$EXTRACT/manifest.json"; then
    sed -i 's/"backward_compatible"/"manual_db_restore_required"/' "$BACKUP_DIR/backup-manifest.json"
    BACKUP_MANIFEST_MODIFIED=1
  fi
fi

if [[ -d "$EXTRACT/db/postgres" ]]; then
  # 迁移前拦截 schema 降级包（fail-closed：查询失败或返回值异常均中止迁移，避免盲目覆盖）
  if [[ "$PG_CONN_READY" -eq 1 ]] && command -v psql >/dev/null 2>&1; then
    cur_db_schema_raw=""
    q_rc=0
    cur_db_schema_raw="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied=true;" 2>/dev/null)" || q_rc=$?
    cur_db_schema="$(printf '%s' "$cur_db_schema_raw" | tr -d '[:space:]')"
    if (( q_rc != 0 )) || ! [[ "$cur_db_schema" =~ ^[0-9]+$ ]]; then
      fail_early "migrating" "无法查询当前数据库 goose_db_version（exit=${q_rc}），已按 fail-closed 原则中止迁移以防降级覆盖"
    fi
    pkg_target_schema=""
    if [[ -f "$EXTRACT/manifest.json" ]]; then
      pkg_target_schema="$(parse_manifest_json "$EXTRACT/manifest.json" 2>/dev/null | sed -n 's/^TARGET_SCHEMA=//p' | head -n1 || true)"
    fi
    if [[ "$cur_db_schema" =~ ^[1-9][0-9]*$ && "$pkg_target_schema" =~ ^[1-9][0-9]*$ ]] && (( 10#$pkg_target_schema < 10#$cur_db_schema )); then
      fail_early "migrating" "检测到 schema 降级包（当前数据库 goose_db_version=v${cur_db_schema}，升级包 target_schema_version=v${pkg_target_schema}），严禁降级覆盖迁移；如需回滚请使用 rollback 流程"
    fi
  fi
  for f in "$EXTRACT/db/postgres"/*.sql; do
    [[ -f "$f" ]] || continue
    base="$(basename "$f")"
    ver="$(echo "$base" | grep -oE '^[0-9]+' | sed 's/^0*//')"
    [[ -z "$ver" ]] && continue
    applied="$(psql -w -v ON_ERROR_STOP=1 -t -A -c "SELECT COUNT(*) FROM goose_db_version WHERE version_id=${ver} AND is_applied=true;" | tr -d ' ')"
    if [[ "$applied" == "0" ]]; then
      {
        awk '/-- \+goose Down/{exit} {print}' "$f" | sed '/-- +goose Statement/d; /-- +goose Up/d'
        printf "\nINSERT INTO goose_db_version (version_id, is_applied) VALUES (%s, true);\n" "$ver"
      } | psql -w --single-transaction -v ON_ERROR_STOP=1
      DB_MIGRATED=1
      if [[ -z "$DB_MAX_APPLIED_SCHEMA" ]] || (( 10#$ver > 10#$DB_MAX_APPLIED_SCHEMA )); then
        DB_MAX_APPLIED_SCHEMA="$ver"
      fi
    fi
  done
fi

# ClickHouse 幂等增量迁移与列类型严格校验（已启用统计时缺列或失败严禁报告升级成功）
if [[ -n "${CLICKHOUSE_DSN:-}" || -n "${CLICKHOUSE_HTTP_URL:-}" ]]; then
  log_step "migrating" "migrate_clickhouse" "ok" "执行 ClickHouse 幂等增量迁移并校验 analytics_events 必需列（http_status/outcome）"
  if [[ ! -d "$EXTRACT/db/clickhouse" ]]; then
    echo "已启用 ClickHouse 统计，但升级包缺少 db/clickhouse 目录，严禁跳过迁移" >&2
    false
  fi
  if [[ ! -x "$EXTRACT/bin/linketic-cli" ]]; then
    echo "已启用 ClickHouse 统计，但升级包缺少可执行 bin/linketic-cli，无法执行 ClickHouse 迁移与列校验" >&2
    false
  fi
  "$EXTRACT/bin/linketic-cli" ch-migrate --env-file "$DB_ENV_FILE" --clickhouse-dir "$EXTRACT/db/clickhouse"
else
  log_step "migrating" "migrate_clickhouse" "ok" "未配置 CLICKHOUSE_DSN/CLICKHOUSE_HTTP_URL，跳过 ClickHouse 迁移"
fi

# 若升级包包含静态站点，先在暂存目录用目标 CLI 和既有 .env 预渲染并校验无本机占位泄露，通过后再切换
STATIC_STAGE=""
if [[ -d "$EXTRACT/static" ]]; then
  log_step "swapping" "render_static_stage" "ok" "在暂存目录使用目标 CLI 预渲染三端静态站点并校验零本机占位"
  STATIC_STAGE="$WORKDIR/static-stage"
  mkdir -p "$STATIC_STAGE"
  cp -a "$EXTRACT/static/." "$STATIC_STAGE/"
  if [[ ! -x "$EXTRACT/bin/linketic-cli" ]]; then
    echo "升级包缺少可执行 bin/linketic-cli，无法在暂存目录渲染静态站点" >&2
    false
  fi
  rs_args=(render-site --env-file "$DB_ENV_FILE" --static-dir "$STATIC_STAGE")
  if [[ "${LINKETIC_ALLOW_TEST_HOSTS:-0}" == "1" ]]; then
    rs_args+=(--allow-test-hosts)
  fi
  "$EXTRACT/bin/linketic-cli" "${rs_args[@]}"
fi

log_step "swapping" "swap" "ok" "原子替换二进制、静态站点、受管脚本、迁移文件与 manifest.json 并重启 systemd 服务"
SWAPPED=1
for bin in core-api worker edge-router analytics-worker linketic-cli; do
  if [[ -f "$EXTRACT/bin/$bin" ]]; then
    install -m 0755 "$EXTRACT/bin/$bin" "$INSTALL_ROOT/bin/${bin}.new"
    mv -f "$INSTALL_ROOT/bin/${bin}.new" "$INSTALL_ROOT/bin/$bin"
  fi
done
if [[ -d "$EXTRACT/product" ]]; then
  swap_dir_atomic "$EXTRACT/product" "$INSTALL_ROOT/product"
fi
if [[ -n "$STATIC_STAGE" && -d "$STATIC_STAGE" ]]; then
  swap_dir_atomic "$STATIC_STAGE" "$INSTALL_ROOT/static"
fi
if [[ -d "$EXTRACT/db" ]]; then
  swap_dir_atomic "$EXTRACT/db" "$INSTALL_ROOT/db"
fi
if [[ -d "$EXTRACT/ops" ]]; then
  sync_ops_atomic "$EXTRACT/ops" "$INSTALL_ROOT/ops"
  if [[ -d /usr/local/bin && -w /usr/local/bin ]]; then
    if [[ ! -e /usr/local/bin/linketicctl || -L /usr/local/bin/linketicctl ]]; then
      ln -sfn "$INSTALL_ROOT/ops/linketicctl" /usr/local/bin/linketicctl
    fi
  fi
  if [[ -d "$EXTRACT/ops/native" ]]; then
    echo "提示：已同步 ops/native/* 模板至 ${INSTALL_ROOT}/ops/native/；如新版调整了 systemd unit 定义，请对比更新 /etc/systemd/system/linketic-*.service 后执行 sudo systemctl daemon-reload 并重启对应服务。"
  fi
fi
if [[ -f "$EXTRACT/manifest.json" ]]; then
  install -m 0644 "$EXTRACT/manifest.json" "$INSTALL_ROOT/manifest.json.new"
  mv -f "$INSTALL_ROOT/manifest.json.new" "$INSTALL_ROOT/manifest.json"
fi
for svc in linketic-core-api linketic-edge-router linketic-worker linketic-analytics-worker; do
  systemctl restart "$svc"
done

log_step "verifying" "healthcheck" "ok" "等待 18080–18084 livez/readyz、版本与业务冒烟就绪（最长 ${LINKETIC_HEALTH_TIMEOUT_SEC:-35} 秒）"
wait_healthy "$TARGET_VERSION"
log_step "succeeded" "done" "ok" "升级成功并通过全服务 readyz、ClickHouse 校验、版本校验与业务冒烟" true
