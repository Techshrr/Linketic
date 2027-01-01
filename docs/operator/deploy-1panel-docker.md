# 独立教程：1Panel 面板 + 容器编排部署 Linketic v1.6.4

> **适用版本**：Linketic v1.6.4（`linux/amd64`）\
> **适用读者**：已安装 **1Panel** 的 Linux 服务器站长（**无需先读宝塔 / Linux CLI / 原生教程**）  
> **实测状态说明**：本教程按 1Panel v2 容器编排与 OpenResty 反向代理架构撰写（与 `docker-compose.1panel.yml` 基线一致）；具体真机验收状态请以 Release 发布说明与验收台账为准（若无授权 1Panel 真机，将明确标注为「编排与反代模板已校验，待真机面板复验」）。  
> **操作账号**：1Panel 管理员 + FinalShell SSH（`root`/`sudo`）  
> **是否影响共存站点**：否（仅网关容器接入外部 `1panel-network`，后端服务与数据库全部隔离在内部网络，**不挂载 `docker.sock`**）  
> **预计耗时**：20–30 分钟

> **版本提示**：1Panel v1 与 v2 在「编排」菜单路径与表单细节上略有差异（v2 入口为左侧 **容器 → 编排**）；本教程以 1Panel v2 免费核心功能为准，**不依赖任何付费专业版插件**。

---

## 1. 准备条件与域名清单

1. 一台 `x86_64`（`amd64`）Linux 服务器（建议 Debian 12+ / Ubuntu 22.04+，4 GB 以上内存，15 GB 以上可用磁盘）。
2. 已安装 **1Panel** 且已启用 **OpenResty**（确认外部 Docker 网络 `1panel-network` 已存在）。
3. 6 个域名已在 DNS 控制台指向本服务器 IP（示例 `example.com`，请替换；若使用外置 R2/AWS S3 可不配 `s3.example.com`）：
   - `www.example.com`（官网）
   - `app.example.com`（用户控制台与 API）
   - `admin.example.com`（平台运营后台）
   - `s.example.com`（短链与 Bio 访客）
   - `f.example.com`（文件下载访客）
   - `s3.example.com`（**内置 MinIO 浏览器 HTTPS 文件直传域名**，仍保持私有桶）

---

## 2. 下载、校验并解压 Docker 发行包

1. **登录有权限访问本项目私有仓库的 GitHub 账号，在 Windows 下载以下 3 个 Release 文件**（**忽略** `Source code` 与原生安装版 `linux-amd64.tar.gz`）：
   - `linketic-v1.6.4-docker-bundle.tar.gz`
   - `linketic-v1.6.4-docker-images-amd64.tar.gz`
   - `SHA256SUMS`
2. **在 Windows PowerShell 校验**：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
$targets = @(
  "linketic-v1.6.4-docker-bundle.tar.gz",
  "linketic-v1.6.4-docker-images-amd64.tar.gz"
)
$sumLines = Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() -ne "" }
foreach ($f in $targets) {
  $hits = @($sumLines | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?(\./)?$([regex]::Escape($f))$" })
  if ($hits.Count -ne 1) { throw "SHA256SUMS 中 $f 匹配条数异常：$($hits.Count)（必须恰好 1 条）" }
  $expected = ($hits[0] -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath ".\$f").Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 不一致：$f`n预期：$expected`n实测：$actual" }
  Write-Host "$f: OK ($actual)"
}
```

3. **在 FinalShell 创建独立目录、上传并复核**：

```bash
sudo mkdir -p /opt/linketic-1panel && sudo chmod 750 /opt/linketic-1panel
```

   用 FinalShell SFTP 上传上述 3 个文件到 `/opt/linketic-1panel/` 后执行：

```bash
cd /opt/linketic-1panel
verify_one() {
  local target="$1" sums="SHA256SUMS" expected actual
  [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
  expected="$(awk -v t="$target" '
    { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
      if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
      h = tolower($1); if (length(h) != 64) { bad=1; next }
      rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
      if (rest == t) { c++; print h }
    } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
  actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
  [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
  echo "$target: OK"
}
verify_one linketic-v1.6.4-docker-bundle.tar.gz
verify_one linketic-v1.6.4-docker-images-amd64.tar.gz
tar -xzf linketic-v1.6.4-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-1panel
bash /opt/linketic-1panel/1panel/docker-ctl.sh verify-release-files --version 1.6.4 --dir /opt/linketic-1panel
docker network inspect 1panel-network >/dev/null 2>&1 && echo "1panel-network OK" || echo "缺少 1panel-network，请先在 1Panel 安装或启动 OpenResty"
```

   - **运行位置**：Linux 终端 `/opt/linketic-1panel`｜**成功特征**：全部 `OK` 且打印 `1panel-network OK`｜**失败处理**：校验失败重新上传，缺网络则先启动 OpenResty｜**数据风险**：无（不覆盖 `.env`）。
   预期输出：全部 `OK` 且打印 `1panel-network OK`。

---

## 3. 导入预编译应用镜像

```bash
docker load -i /opt/linketic-1panel/linketic-v1.6.4-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：可见固定标签 `linketic/linketic:1.6.4`（**无 `latest`**）。注：当前离线镜像归档**仅包含应用镜像**，不包含 PostgreSQL / Redis / ClickHouse / MinIO 基础依赖镜像，首次启动时需服务器可拉取依赖镜像。

---

## 4. 在 1Panel 目录一键生成 `.env`（含主密钥与域名）

```bash
cd /opt/linketic-1panel/1panel
bash ./docker-ctl.sh init-env --domain example.com
bash ./docker-ctl.sh check
```

   （把 `example.com` 换为你的主域名，国内单区加 `--region cn`；`init-env` 会自动填入 `S3_PUBLIC_HOST=s3.<主域>` 与 `S3_PUBLIC_ENDPOINT=https://s3.<主域>`；完成后立刻离线备份 `/opt/linketic-1panel/1panel/.env`！）
   - 第 7、8 节的邮件 / Google / GitHub / WebRisk / ClamAV / Cloudflare / Stripe **首次安装可全部留空**，启动后登录运营后台网页按需配置。
   - 如需精简 `TRUSTED_PROXY_CIDRS`，可用 `docker network inspect 1panel-network` 查看子网 CIDR。
   - 保持默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。
   - **2C4G 内存配额默认值（可选覆写，老 `.env` 升级无需手改）**：`docker-compose.1panel.yml` 已内置 `POSTGRES_MEM_LIMIT=512m`、`REDIS_MEM_LIMIT=192m`（`REDIS_MAXMEMORY=128mb`，保留 `noeviction`）、`CLICKHOUSE_MEM_LIMIT=512m`（关闭 6 张高内存诊断表并自动收敛 `merge_tree` 池阈值）、`MINIO_MEM_LIMIT=384m`（`MINIO_GOMEMLIMIT=256MiB`）、`CORE_API_MEM_LIMIT=512m`（`CORE_API_GOMEMLIMIT=384MiB`）及 `EDGE_ROUTER`/`WORKER`/`ANALYTICS_WORKER`/`GATEWAY` 各 `256m`（`GOMEMLIMIT=192MiB`）；高配服务器可参照 `.env.example` 末尾注释在 `.env` 按需覆写后在面板重建编排。

---

## 5. 在 1Panel「容器 → 编排」创建项目（确保面板可管理启停！）

> **关键提醒**：务必在 **1Panel 面板内**创建编排！如果直接在命令行用 `docker compose up -d` 创建外部项目，1Panel 面板中只会显示为“只读/外部管理”，无法完整控制编辑与更新。

1. **入口**：登录 1Panel 面板 → 左侧 **容器** → **编排** → **创建编排**。
2. **填写项目信息**：
   - **名称**：`linketic`（后续升级保持不变，确保数据卷持续复用）
   - **来源**：选择 **路径选择**（或「编辑」粘贴 `/opt/linketic-1panel/1panel/docker-compose.1panel.yml` 内容），并确保工作目录与挂载相对路径指向 `/opt/linketic-1panel/1panel`（含 `.env` 文件）。
   - **环境变量**：确认面板加载了同目录 `.env`（若面板提供独立「环境变量」输入框，可将非秘密路径变量核对一致，勿把密码贴进工单或截图）。
3. 点击 **确认** 启动。在编排列表中验证 1Panel 能正常点击「停止 / 启动 / 重启 / 查看日志」。
4. 核对健康与网络隔离：
   - 仅 `gateway`（内网网关）接入 `1panel-network`；
   - PostgreSQL、Redis、ClickHouse、MinIO、`core-api`、`worker` 仅在内部私有网络 `linketic-internal` 互通，不向公网开放也不暴露在 `1panel-network`。

---

## 6. 创建首位超级管理员

```bash
cd /opt/linketic-1panel/1panel
docker compose -p linketic exec -it core-api linketic-cli admin init
```

   按提示输入邮箱、显示名与隐藏密码，完成后即可在后台登录（无默认密码，二次执行自动拒绝）。

---

## 7. 配置 OpenResty 反向代理与 SSL 证书

> **网络模式要点**：OpenResty 运行在 1Panel 的 `1panel-network` 容器网络内，**不要照搬宿主机 `127.0.0.1` 作为反向代理上游地址！** 应使用 `docker-compose.1panel.yml` 中接入 `1panel-network` 的网关服务名/别名与内网端口（详见 `/opt/linketic-1panel/1panel/` 内的 OpenResty 模板）。

1. **入口**：1Panel → **网站** → **创建网站** → **反向代理**。
2. 逐个为 `www.example.com`、`app.example.com`、`admin.example.com`、`s.example.com`、`f.example.com` 以及（使用内置 MinIO 时）**`s3.example.com`** 创建反向代理站点：
   - 代理地址统一填 `/opt/linketic-1panel/1panel/openresty/` 模板中对应的 `1panel-network` 网关别名 **`linketic-gateway`** 与内网端口（`http://linketic-gateway:8080`，共 5 份模板：`www.conf`、`app.conf`、`admin.conf`、`edge.conf`、`s3.conf`）；
   - 开启 **HTTPS** 并通过 1Panel 免费申请 Let's Encrypt 证书；
   - 在每个站点的 OpenResty 配置核对透传 `Host`、`X-Forwarded-Proto https`、`X-Real-IP`、`X-Forwarded-For`；
   - `www.example.com` 切勿附加 `Cross-Origin-Resource-Policy: same-origin`（避免拦截运营后台 `/settings/seo` 预览 `/og-card.png`）；
   - **`s3.example.com` 关键要求**（参考 `openresty/s3.conf`）：**必须保留 `proxy_set_header Host $host;`**（严禁改写为 `linketic-gateway` 或 `minio:9000`，否则 AWS SigV4 签名报 `SignatureDoesNotMatch`）、配置 `client_max_body_size 512m;` 与 `proxy_request_buffering off;`、`proxy_buffering off;`、严禁加 `basic_auth` 或重复 CORS 头，且**绝不**把 `minio` 容器加入 `1panel-network`；
   - 为 `f.example.com` 关闭响应缓冲确保 Range 下载顺畅。
3. **自定义域名限制说明**：OpenResty 固定站点证书仅覆盖手工添加的 6 个域名；如需客户任意自定义域名自动发证，请在第 08 章接入 **Cloudflare for SaaS**。

---

## 8. 验证、备份、从 `v1.1.6` / `v1.1.7` 无痛升级与回滚

1. **验收验证**：访问 `www`/`app`/`admin` 确认 HTTPS 绿色正常且无 502；登录后台核对 `version` 为 `1.6.4`、`deploy_mode` 显示为 `docker`；创建空间、短链、测试暂停与文件直传（验证 `https://s3.<主域>` 200 无 Mixed Content / 无 `SignatureDoesNotMatch`）；重启服务器或编排确认数据不丢。
2. **仓库转为 Private 后的首次过渡升级（如 `v1.5.4` 历史起点 → `v1.6.4`）**：请在仓库转私有前提前离线留存当前可回滚版本与目标版本的全套资产与 `SHA256SUMS`；**避免要求旧 `docker-ctl.sh` 先校验新版包**，请严格按「站长本机验包 → 服务器 `verify_one` → 隔离目录提取已校验的新版 `1panel/docker-ctl.sh` → **先备份旧脚本**再覆盖安装 → 用新版脚本执行 `verify-release-files --dir /opt/linketic-1panel` 与 `upgrade-local --dir /opt/linketic-1panel`」操作，详见 [12 · 升级与回滚](12-upgrade-and-rollback.md) 第 7 节。纯离线模式下必须明确输入高于当前运行版本的目标版本号，降级请走独立回滚流程（`docker-ctl.sh rollback <旧镜像标签>`）。
3. **从 `v1.1.6` / `v1.1.7` 保留数据无痛升级到 `v1.6.4`**：
   - 先运行 `bash ./docker-ctl.sh backup` 备份数据库并离线确认 `.env` 已备份；
   - 上传并按第 2 节严格校验目标版本的 `docker-bundle` 与 `docker-images-amd64`（先按过渡顺序隔离提取并备份旧脚本，再运行 `bash ./docker-ctl.sh verify-release-files --version 1.6.4 --dir /opt/linketic-1panel` 与 `upgrade-local`），`docker load` 导入 `linketic/linketic:1.6.4`，解压新 bundle 更新 `1panel/docker-compose.1panel.yml`、`1panel/docker-ctl.sh` 与 `1panel/openresty/`（**不要覆盖 `.env`**）；
   - 更新 `.env` 的 `LINKETIC_IMAGE=linketic/linketic:1.6.4` 并补齐 `S3_PUBLIC_HOST=s3.<主域>` 与 `S3_PUBLIC_ENDPOINT=https://s3.<主域>`（执行 `bash ./docker-ctl.sh check` 核验）；
   - 按第 7 节为 `s3.<主域>` 创建 OpenResty HTTPS 反代站点（粘贴 `openresty/s3.conf`）；
   - 在 1Panel **容器 → 编排 → `linketic` → 编辑**，同步新版编排内容并点击「确认 / 重建」（**保持项目名 `linketic` 不变，严禁勾选删除数据卷**）。
4. **回滚**：在 1Panel 编辑编排或 `.env` 把 `LINKETIC_IMAGE` 改回升级前记录的历史镜像标签（`<升级前记录的历史镜像标签>`；例如明确回退到 `v1.2.3` 时改回 `linketic/linketic:1.2.3`，明确回退到 `v1.2.2` 时改回 `linketic/linketic:1.2.2`，均为历史回滚示例，非当前安装目标）重新部署即可（**绝不清卷**）。仅允许同 Schema 或已验证有方向兼容窗口（`v10 → v9`）；若涉及超出兼容窗口的 Schema 变更，先停写再按 [11 · 备份、恢复和迁机](11-backup-restore-migration.md) 用备份 `.dump` 归档人工恢复。
