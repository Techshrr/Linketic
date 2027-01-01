# 独立教程：宝塔面板 + Docker 容器编排部署 Linketic v1.6.4

> **适用版本**：Linketic v1.6.4（`linux/amd64`）\
> **适用读者**：已安装**宝塔面板**的 Linux 服务器站长（**无需先读 1Panel / Linux CLI / 原生教程**）  
> **实测状态说明**：本教程按宝塔面板 Docker 容器编排标准流程与本项目 `docker-compose.bt.yml` 单文件编排基线撰写；具体真机验收状态请以 Release 发布说明与验收台账为准（本轮若无授权宝塔真机环境，将明确标注为「编排与反代模板已校验，待真机面板复验」）。  
> **操作账号**：宝塔面板管理员 + FinalShell SSH（`root`/`sudo`）  
> **是否影响共存站点**：否（**仅绑 `127.0.0.1` 高位端口，保留宝塔现有 Nginx 与证书，绝不抢占 80/443**）  
> **预计耗时**：20–30 分钟

> **安全红线**：**不要**在宝塔界面随意点击「清理镜像/清理卷/删除并清除数据」！**不要**把安装包放到 `/www/wwwroot/` 等公网可读网站目录内！

---

## 1. 准备条件与域名清单

在开始前，请确认你已有：
1. 一台 `x86_64`（`amd64`）Linux 服务器（建议 Debian 12+ / Ubuntu 22.04+，4 GB 以上内存，15 GB 以上可用磁盘）。
2. 已安装并可登录的 **宝塔面板**（已安装 **Nginx** 与 **Docker** 插件）。
3. 以下 6 个域名已在 DNS 控制台指向本服务器 IP（示例用 `example.com`，请替换为你的域名；若改用外置 Cloudflare R2/AWS S3，可不配置 `s3.example.com`）：
   - `www.example.com`（官网）
   - `app.example.com`（用户控制台与 API）
   - `admin.example.com`（平台运营后台）
   - `s.example.com`（短链与 Bio 访客）
   - `f.example.com`（文件下载访客）
   - `s3.example.com`（**内置 MinIO 浏览器 HTTPS 文件直传域名**，由网关反代至 `minio:9000`，仍保持私有桶）

---

## 2. 下载、校验并上传 Docker 发行包

### 步骤 1：在 Windows 下载并校验文件

1. **目标**：从 Release 下载固定版本 `v1.6.4` 的 Docker 资产并校验未损坏。
2. **入口**：登录有权限访问本项目私有仓库的 GitHub 账号，打开 Release 页，下载以下 3 个文件（**忽略** `Source code (zip/tar.gz)`，也**不要**下载原生安装版 `linketic-v1.6.4-linux-amd64.tar.gz`）：
   - `linketic-v1.6.4-docker-bundle.tar.gz`（仅约 20 KB，包含 `bt/` 编排文件与 5 份 Nginx 反代模板）
   - `linketic-v1.6.4-docker-images-amd64.tar.gz`（预编译应用镜像）
   - `SHA256SUMS`（校验清单）
3. **入口**：打开 Windows PowerShell，在下载目录执行校验：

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

   预期输出：两个文件均打印 `<文件名>: OK (<64 位哈希>)` 且无任何异常抛出。不一致或条数非 1 时严禁继续！

### 步骤 2：在宝塔「文件」或 FinalShell 上传到独立私有目录

1. **目标**：将文件放到 `/opt/linketic-docker/`（位于 `/www/wwwroot` 之外，防公网下载）。
2. **入口**：FinalShell 远端 Linux 终端创建目录：

```bash
sudo mkdir -p /opt/linketic-docker && sudo chmod 750 /opt/linketic-docker
```

3. 用 FinalShell 底部 SFTP 将三个下载文件上传到 `/opt/linketic-docker/`，然后复核校验并解压：

```bash
cd /opt/linketic-docker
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
tar -xzf linketic-v1.6.4-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
bash /opt/linketic-docker/bt/docker-ctl.sh verify-release-files --version 1.6.4 --dir /opt/linketic-docker
ls -la /opt/linketic-docker/bt
```

   - **运行位置**：Linux 终端 `/opt/linketic-docker`｜**成功特征**：双文件校验 `OK` 并列出 `bt/` 编排与模板｜**失败处理**：删除损坏包重新上传｜**数据风险**：无（不覆盖 `.env`）。
   预期输出：校验全部显示 `OK`（务必看到 `linketic-v1.6.4-docker-bundle.tar.gz: OK` 和 `linketic-v1.6.4-docker-images-amd64.tar.gz: OK`），且 `/opt/linketic-docker/bt` 目录下直接可见 `docker-compose.bt.yml`、`.env.example`、`docker-ctl.sh` 与 `nginx/`（含 `www.conf`、`app.conf`、`admin.conf`、`edge.conf`、`s3.conf`，扁平打包不会再多出一层目录）。

---

## 3. 初始化 Docker 并导入预编译应用镜像

1. **目标**：无需在服务器现场编译 Go 或前端，直接导入官方预编译 `linux/amd64` 应用镜像。
2. **入口**：宝塔面板左侧「Docker」确认 Docker 服务运行中（未安装则按提示安装 Docker Engine 与 Compose 插件）。
3. **命令**（在 FinalShell 终端执行）：

```bash
docker version && docker compose version
docker load -i /opt/linketic-docker/linketic-v1.6.4-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：看到固定版本标签 `linketic/linketic:1.6.4`（**无 `latest`**）。预计耗时：30–90 秒。
4. **基础依赖镜像说明**：`linketic-v1.6.4-docker-images-amd64.tar.gz` **仅包含应用镜像** `linketic/linketic:1.6.4`，不包含 PostgreSQL（`postgres:16-alpine`）、Redis（`redis:7-alpine`）、ClickHouse（`clickhouse/clickhouse-server:24.12-alpine`）与 MinIO 基础依赖镜像；首次启动时由服务器自动拉取（如拉取慢，可在宝塔「Docker → 设置」配置合法镜像加速）。

---

## 4. 一键初始化 `.env` 环境变量（推荐，防漏填、防连接串报错）

1. **目标**：自动生成 7 组强随机密钥与数据库/Redis/ClickHouse/MinIO 密码，同步写入全部连接串并配置域名（权限 `0600`）。
2. **入口**：宝塔终端或 FinalShell 远端 Linux 终端（工作目录 `/opt/linketic-docker/bt`）。
3. **命令**（把 `example.com` 替换为你的真实主域名；中国内地单区加 `--region cn`）：

```bash
cd /opt/linketic-docker/bt
bash ./docker-ctl.sh init-env --domain example.com
bash ./docker-ctl.sh check
```

   预期输出：提示已生成 `/opt/linketic-docker/bt/.env`（已自动写入 `S3_PUBLIC_HOST=s3.<主域>` 与 `S3_PUBLIC_ENDPOINT=https://s3.<主域>`）并打印「编排文件与环境变量静默校验通过（未回显任何密钥）」。
4. **需要手改第 7、8 节的第三方配置吗？**
   - **不需要！** 邮件（SMTP/SES）、Google/GitHub 登录、WebRisk、ClamAV、Cloudflare、Stripe **首次安装均可全部留空**。`v1.6.4` 会以“未配置安全关闭”状态正常启动全部服务，启动后直接登录运营后台网页按需填写即可。
5. **重要备份提醒**：打开宝塔 →「文件」→ 进入 `/opt/linketic-docker/bt`，将 `.env` 下载到本地离线备份（里面的 `FIELD_ENCRYPTION_KEY` 丢失后历史加密数据将无法解密）。
6. 如需查看或调整单行配置，`TRUSTED_PROXY_CIDRS` 与 `CADDY_ASK_ALLOWED_CIDRS` 默认已包含 `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`；真实外部开关默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。
7. **2C4G 内存配额默认值（可选覆写，老 `.env` 升级无需手改）**：`docker-compose.bt.yml` 已内置 `POSTGRES_MEM_LIMIT=512m`、`REDIS_MEM_LIMIT=192m`（`REDIS_MAXMEMORY=128mb`，保留 `noeviction`）、`CLICKHOUSE_MEM_LIMIT=512m`（关闭 6 张高内存诊断表并自动收敛 `merge_tree` 池阈值）、`MINIO_MEM_LIMIT=384m`（`MINIO_GOMEMLIMIT=256MiB`）、`CORE_API_MEM_LIMIT=512m`（`CORE_API_GOMEMLIMIT=384MiB`）及 `EDGE_ROUTER`/`WORKER`/`ANALYTICS_WORKER`/`GATEWAY` 各 `256m`（`GOMEMLIMIT=192MiB`）；高配服务器如需调大，可参照 `.env.example` 末尾注释在 `.env` 按需覆写后重新部署。

---

## 5. 在宝塔「Docker → 容器编排」创建项目

1. **目标**：让宝塔面板完整纳管 Linketic 容器编排项目（关闭网页会话不影响后台运行）。
2. **入口**：宝塔面板左侧 → **Docker** → **容器编排**（Compose）→ **添加容器编排**。
3. **填写项（非常重要）**：
   - **编排名称**：填 `linketic`（后续升级**务必保持项目名不变**，否则会产生新的空数据卷！）。
   - **来源**：选择「文件」，选中 `/opt/linketic-docker/bt/docker-compose.bt.yml`（单文件自包含，无 profiles、无多文件合并依赖）。
   - **`.env` 文件**：**必须点击文件夹图标选中 `/opt/linketic-docker/bt/.env`！** 确认下方「`.env` 内容」框已加载出配置后，再点击右下角 **确定** 启动。
4. **查看容器状态与健康检查**：
   - 共 11 个容器：**9 个常驻容器**（`postgres`、`redis`、`clickhouse`、`minio`、`core-api`、`edge-router`、`worker`、`analytics-worker`、`gateway`）变为绿色 **运行中 / healthy**；
   - **2 个一次性初始化容器**（`linketic-init-1`、`linketic-minio-init-1`）在完成数据库幂等迁移（`001`–`015`）与 MinIO 私有桶创建后正常退出（`Exited (0)`），**宝塔界面显示为「已停止」属于完全正常的现象！**
   - 在终端验证内部回环端口健康：

```bash
curl -fsS -H "Host: app.example.com" http://127.0.0.1:18088/api/v1/meta
```

   预期输出：默认网关发布在 `127.0.0.1:18088`（由 `.env` 中 `GATEWAY_HTTP_PORT` 控制），返回 `"version":"1.6.4"` 与 `"deploy_mode":"docker"`（内部 `18080–18084` 不向宿主机直接发布）。
5. **排查**：若报 `address already in use`（端口冲突），在 `/opt/linketic-docker/bt/.env` 调整对应的宿主机发布端口后在宝塔重新部署。若报 `db not ready`，查看 PostgreSQL 容器日志与密码一致性。

---

## 6. 创建首位超级管理员

1. **入口**：FinalShell 远端 Linux 终端。
2. **命令**（互动隐藏输入密码，无默认密码、不回显明文）：

```bash
cd /opt/linketic-docker/bt
docker compose -p linketic exec -it core-api linketic-cli admin init
```

   预期输出：提示输入邮箱、名称与两次密码，完成后提示创建成功。二次执行将被拒绝。

---

## 7. 在宝塔「网站」配置反向代理与 SSL 证书

> **证书说明**：宝塔面板 SSL 仅覆盖你在「网站」中手工添加的这 6 个固定域名。若后续要向客户开放「任意自定义域名自动签发证书」，需额外接入 **Cloudflare for SaaS**（见第 08 章）。

请依次在宝塔左侧 → **网站** → **添加站点**（**纯静态**，无需 PHP/数据库，不影响已有其他网站！），分别为 6 个域名申请 Let's Encrypt SSL 证书并开启强制 HTTPS，然后在每个站点的「**反向代理**」或「**配置文件**」中参考 `/opt/linketic-docker/bt/nginx/` 下提供的 5 份 Nginx 模板（`www.conf`、`app.conf`、`admin.conf`、`edge.conf`、`s3.conf`）粘贴对应规则（默认上游 `http://127.0.0.1:18088`）：

| 宝塔站点域名 | 反代模板（上游 `http://127.0.0.1:18088`） | 关键要求 |
| --- | --- | --- |
| `www.example.com` | `bt/nginx/www.conf` | 透传 `Host` / `X-Forwarded-Proto https` / `X-Real-IP`；**切勿**加 `Cross-Origin-Resource-Policy: same-origin`（避免拦截后台 `/settings/seo` 预览 `/og-card.png`） |
| `app.example.com` | `bt/nginx/app.conf` | 保留 SPA 刷新、导出下载与超时配置 |
| `admin.example.com` | `bt/nginx/admin.conf` | 独立员工域，**严禁把客户 `/api/v1` 代理给员工口** |
| `s.example.com` | `bt/nginx/edge.conf` | 保留原始 `Host` 与禁用缓存（302 重定向即时生效） |
| `f.example.com` | `bt/nginx/edge.conf` | 支持 `Range` 断点下载、关闭代理缓冲避免爆磁盘 |
| `s3.example.com` | `bt/nginx/s3.conf`（内置 MinIO 必配） | **必须保留 `proxy_set_header Host $host;`**（严禁改写为 `127.0.0.1` 或 `minio:9000`，否则 AWS SigV4 签发报 `SignatureDoesNotMatch`）；配置 `client_max_body_size 512m;` 与 `proxy_request_buffering off;`；不拦截 `OPTIONS` 预检、不重复添加 CORS 头 |

> **关键核对**：所有反代规则**绝不**包含 `basic_auth`，也**绝不**暴露 `/_mailpit/` 或数据库端口；MinIO 私有桶**严禁**设为匿名公开读。配置完后在宝塔核查已有其他网站与证书仍正常访问。

---

## 8. 保留数据升级（含 `v1.1.6` / `v1.1.7` → `v1.6.4`）、备份与回滚

- **验证重建不丢数据**：在宝塔编排列表点击「重启」或更新配置重新部署，刷新网页确认账号、空间与短链全部保留。
- **仓库转为 Private 后的首次过渡升级（如 `v1.5.4` 历史起点 → `v1.6.4`）**：请在仓库转私有前提前离线留存当前可回滚版本与目标版本的全套资产与 `SHA256SUMS`；**避免要求旧 `docker-ctl.sh` 先校验新版包**，请严格按「站长本机验包 → 服务器 `verify_one` → 隔离目录提取已校验的新版 `bt/docker-ctl.sh` → **先备份旧脚本**再覆盖安装 → 用新版脚本执行 `verify-release-files` / `upgrade-local`」操作，详见 [12 · 升级与回滚](12-upgrade-and-rollback.md) 第 7 节。纯离线模式下必须明确输入高于当前运行版本的目标版本号，降级请走独立回滚流程（`docker-ctl.sh rollback <旧镜像标签>`）。
- **从 `v1.1.6` / `v1.1.7` 无痛升级到 `v1.6.4`（保留全部数据）**：
  1. **先备份**：在 `/opt/linketic-docker/bt` 执行 `bash ./docker-ctl.sh backup`，并确认已离线备份 `.env`。
  2. **上传并严格校验新包**：上传 `linketic-v1.6.4-docker-bundle.tar.gz`、`linketic-v1.6.4-docker-images-amd64.tar.gz` 与 `SHA256SUMS` 到 `/opt/linketic-docker/`，运行 `verify-release-files`（或按第 2 节严格单条匹配校验）确认双文件均 `OK`；也可直接使用 `bash ./docker-ctl.sh upgrade-local --version 1.6.4 --dir /opt/linketic-docker` 一键完成验包、备份、同步编排、导入镜像与切换，或手工执行 `docker load -i /opt/linketic-docker/linketic-v1.6.4-docker-images-amd64.tar.gz` 并解压新 bundle 覆盖 `bt/docker-compose.bt.yml`、`bt/docker-ctl.sh` 与 `bt/nginx/`（**绝不覆盖已有 `.env`！**）；若启用动态 SEO/GEO 直出与品牌 Logo 上传（`v1.1.9+`），请同步将新版 `bt/nginx/www.conf` 中 `location ~ ^/(robots\.txt|sitemap\.xml|llms\.txt|llms-full\.txt|brand-assets/)` 及屏蔽 `/_seo` 规则合并进宝塔官网站点配置并重载 Nginx。
  3. **更新镜像标签并补齐 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT`**（保留全部原有密钥）：
     ```bash
     cd /opt/linketic-docker/bt
     sed -i -E 's|^LINKETIC_IMAGE=.*|LINKETIC_IMAGE=linketic/linketic:1.6.4|' .env
     # 若老 .env 尚未设置 S3_PUBLIC_ENDPOINT，按 WEB_ORIGIN 自动补齐（仅内置 MinIO 需要）
     DOMAIN="$(grep -E '^WEB_ORIGIN=' .env | tail -n1 | sed -E 's|^WEB_ORIGIN=https?://(www\.)?([^/]+).*|\2|')"
     grep -qE '^S3_PUBLIC_HOST=.+' .env || sed -i -E "s|^S3_PUBLIC_HOST=.*|S3_PUBLIC_HOST=s3.${DOMAIN}|" .env
     grep -q '^S3_PUBLIC_ENDPOINT=' .env && sed -i -E "s|^S3_PUBLIC_ENDPOINT=.*|S3_PUBLIC_ENDPOINT=https://s3.${DOMAIN}|" .env || printf 'S3_PUBLIC_ENDPOINT=https://s3.%s\n' "${DOMAIN}" >> .env
     bash ./docker-ctl.sh check
     ```
  4. **为 `s3.<主域>` 配置宝塔反代与 SSL**：按第 7 节为 `s3.<主域>` 添加站点、签发 HTTPS 证书并粘贴 `bt/nginx/s3.conf`。
  5. **重新部署**：在宝塔「Docker → 容器编排」进入原 `linketic` 项目（**项目名务必保持 `linketic` 不变！**），更新编排内容后点击「重新部署」，随后在控制台测试上传文件验证直传 `https://s3.<主域>` 成功。
- **回滚**：将 `.env` 中 `LINKETIC_IMAGE` 改回升级前记录的历史镜像标签（`<升级前记录的历史镜像标签>`；例如明确回退到 `v1.2.3` 时改回 `linketic/linketic:1.2.3`，明确回退到 `v1.2.2` 时改回 `linketic/linketic:1.2.2`，均为历史回滚示例，非当前安装目标）并在宝塔重新部署即可（**绝不清卷**）。仅允许同 Schema 或已验证有方向兼容窗口（`v10 → v9`）；若涉及超出兼容窗口的数据库变更，须先停写再用备份人工恢复。
- **高危按钮警示**：宝塔 Docker 页面中的「**删除容器编排并同时删除数据卷**」或「**强制清理未使用卷**」会**永久抹除**数据库和上传文件，绝对不要点击！
