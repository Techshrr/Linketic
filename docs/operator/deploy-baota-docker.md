# 独立教程：宝塔面板 + Docker 容器编排部署 Linketic v1.1.6

> **适用版本**：Linketic v1.1.6（`linux/amd64`）  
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
3. 以下 5 个域名已在 DNS 控制台指向本服务器 IP（示例用 `example.com`，请替换为你的域名）：
   - `www.example.com`（官网）
   - `app.example.com`（用户控制台与 API）
   - `admin.example.com`（平台运营后台）
   - `s.example.com`（短链与 Bio 访客）
   - `f.example.com`（文件下载访客）

---

## 2. 下载、校验并上传 Docker 发行包

### 步骤 1：在 Windows 下载并校验文件

1. **目标**：从 Release 下载固定版本 `v1.1.6` 的 Docker 资产并校验未损坏。
2. **入口**：浏览器打开官方 Release 页，下载以下 3 个文件（**忽略** `Source code (zip/tar.gz)`，也**不要**下载原生安装版 `linketic-v1.1.6-linux-amd64.tar.gz`）：
   - `linketic-v1.1.6-docker-bundle.tar.gz`（仅约 20 KB，包含 `bt/` 编排文件与反代模板）
   - `linketic-v1.1.6-docker-images-amd64.tar.gz`（预编译应用镜像）
   - `SHA256SUMS`（校验清单）
3. **入口**：打开 Windows PowerShell，在下载目录执行校验：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash -Algorithm SHA256 .\linketic-v1.1.6-docker-bundle.tar.gz, .\linketic-v1.1.6-docker-images-amd64.tar.gz
Get-Content .\SHA256SUMS
```

   预期输出：每个文件的哈希与 `SHA256SUMS` 中对应行**逐字一致**。不一致时严禁继续！

### 步骤 2：在宝塔「文件」或 FinalShell 上传到独立私有目录

1. **目标**：将文件放到 `/opt/linketic-docker/`（位于 `/www/wwwroot` 之外，防公网下载）。
2. **入口**：FinalShell 远端 Linux 终端创建目录：

```bash
sudo mkdir -p /opt/linketic-docker && sudo chmod 750 /opt/linketic-docker
```

3. 用 FinalShell 底部 SFTP 将三个下载文件上传到 `/opt/linketic-docker/`，然后复核校验并解压：

```bash
cd /opt/linketic-docker
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf linketic-v1.1.6-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
ls -la /opt/linketic-docker/bt
```

   预期输出：校验全部显示 `OK`（务必看到 `linketic-v1.1.6-docker-bundle.tar.gz: OK` 和 `linketic-v1.1.6-docker-images-amd64.tar.gz: OK`），且 `/opt/linketic-docker/bt` 目录下直接可见 `docker-compose.bt.yml`、`.env.example`、`docker-ctl.sh` 与 `nginx/`（v1.1.6 起已改为扁平打包，不会再多出一层目录）。

---

## 3. 初始化 Docker 并导入预编译应用镜像

1. **目标**：无需在服务器现场编译 Go 或前端，直接导入官方预编译 `linux/amd64` 应用镜像。
2. **入口**：宝塔面板左侧「Docker」确认 Docker 服务运行中（未安装则按提示安装 Docker Engine 与 Compose 插件）。
3. **命令**（在 FinalShell 终端执行）：

```bash
docker version && docker compose version
docker load -i /opt/linketic-docker/linketic-v1.1.6-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：看到固定版本标签 `linketic/linketic:1.1.6`（**无 `latest`**）。预计耗时：30–90 秒。
4. **基础依赖镜像说明**：`linketic-v1.1.6-docker-images-amd64.tar.gz` **仅包含应用镜像** `linketic/linketic:1.1.6`，不包含 PostgreSQL（`postgres:16-alpine`）、Redis（`redis:7-alpine`）、ClickHouse（`clickhouse/clickhouse-server:24.12-alpine`）与 MinIO 基础依赖镜像；首次启动时由服务器自动拉取（如拉取慢，可在宝塔「Docker → 设置」配置合法镜像加速）。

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

   预期输出：提示已生成 `/opt/linketic-docker/bt/.env` 并打印「编排文件与环境变量静默校验通过（未回显任何密钥）」。
4. **需要手改第 7、8 节的第三方配置吗？**
   - **不需要！** 邮件（SMTP/SES）、Google/GitHub 登录、WebRisk、ClamAV、Cloudflare、Stripe **首次安装均可全部留空**。`v1.1.6` 会以“未配置安全关闭”状态正常启动全部服务，启动后直接登录运营后台网页按需填写即可。
5. **重要备份提醒**：打开宝塔 →「文件」→ 进入 `/opt/linketic-docker/bt`，将 `.env` 下载到本地离线备份（里面的 `FIELD_ENCRYPTION_KEY` 丢失后历史加密数据将无法解密）。
6. 如需查看或调整单行配置，`TRUSTED_PROXY_CIDRS` 与 `CADDY_ASK_ALLOWED_CIDRS` 默认已包含 `127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`；真实外部开关默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。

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
   - **2 个一次性初始化容器**（`linketic-init-1`、`linketic-minio-init-1`）在完成数据库幂等迁移（`001`–`008`）与 MinIO 私有桶创建后正常退出（`Exited (0)`），**宝塔界面显示为「已停止」属于完全正常的现象！**
   - 在终端验证内部回环端口健康：

```bash
curl -fsS -H "Host: app.example.com" http://127.0.0.1:18088/api/v1/meta
```

   预期输出：默认网关发布在 `127.0.0.1:18088`（由 `.env` 中 `GATEWAY_HTTP_PORT` 控制），返回 `"version":"1.1.6"` 与 `"deploy_mode":"docker"`（内部 `18080–18084` 不向宿主机直接发布）。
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

> **证书说明**：宝塔面板 SSL 仅覆盖你在「网站」中手工添加的这 5 个固定域名。若后续要向客户开放「任意自定义域名自动签发证书」，需额外接入 **Cloudflare for SaaS**（见第 08 章）。

请依次在宝塔左侧 → **网站** → **添加站点**（**纯静态**，无需 PHP/数据库，不影响已有其他网站！），分别为 5 个域名申请 Let's Encrypt SSL 证书并开启强制 HTTPS，然后在每个站点的「**反向代理**」或「**配置文件**」中参考 `/opt/linketic-docker/bt/nginx/` 下提供的 4 份 Nginx 模板（`www.conf`、`app.conf`、`admin.conf`、`edge.conf`）粘贴对应规则（默认上游 `http://127.0.0.1:18088`）：

| 宝塔站点域名 | 反代目标（宿主机 `127.0.0.1` 网关端口） | 关键要求 |
| --- | --- | --- |
| `www.example.com` | 指向 `bt` 模板中的网关端口 | 透传 `Host` / `X-Forwarded-Proto https` / `X-Real-IP` |
| `app.example.com` | 指向 `bt` 模板中的网关端口 | 保留 SPA 刷新、大文件上传超时与客户端大小限制（如 `client_max_body_size 500m;`） |
| `admin.example.com` | 指向 `bt` 模板中的网关端口 | 独立员工域，**严禁把客户 `/api/v1` 代理给员工口** |
| `s.example.com` | 指向 `bt` 模板中的网关端口 | 保留原始 `Host` 与禁用缓存（302 重定向即时生效） |
| `f.example.com` | 指向 `bt` 模板中的网关端口 | 支持 `Range` 断点下载、关闭代理缓冲避免爆磁盘 |

> **关键核对**：所有反代规则**绝不**包含 `basic_auth`，也**绝不**暴露 `/_mailpit/` 或数据库端口。配置完后在宝塔核查已有其他网站与证书仍正常访问。

---

## 8. 保留数据重建、备份、更新与回滚

- **验证重建不丢数据**：在宝塔编排列表点击「重启」或更新配置重新部署，刷新网页确认账号、空间与短链全部保留。
- **备份数据库**（在 FinalShell 执行，严禁清卷）：
  参考 `/opt/linketic-docker/bt/` 或项目脚本执行逻辑备份并离线保存 `.env`。
- **更新版本**：先备份 → 导入新版本镜像包（如 `v1.1.7`）→ 在 `/opt/linketic-docker/bt/.env` 更新 `LINKETIC_IMAGE` → 在宝塔编排中点击「重新部署 / 更新」（**项目名保持 `linketic` 不变！**）。
- **回滚**：将镜像版本标签改回上一稳定版本（如 `v1.1.6`）重新部署即可。若新版包含不兼容数据库变更，须先停写再用备份人工恢复。
- **高危按钮警示**：宝塔 Docker 页面中的「**删除容器编排并同时删除数据卷**」或「**强制清理未使用卷**」会**永久抹除**数据库和上传文件，绝对不要点击！
