# 独立教程：宝塔面板 + Docker 容器编排部署 Linketic v1.1.4

> **适用版本**：Linketic v1.1.4（`linux/amd64`）  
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

1. **目标**：从 Release 下载固定版本 `v1.1.4` 的 Docker 资产并校验未损坏。
2. **入口**：浏览器打开官方 Release 页，下载以下 3 个文件（**忽略** `Source code (zip/tar.gz)`）：
   - `linketic-v1.1.4-docker-bundle.tar.gz`（编排文件与反代模板）
   - `linketic-v1.1.4-docker-images-amd64.tar.gz`（预编译应用镜像）
   - `SHA256SUMS`（校验清单）
3. **入口**：打开 Windows PowerShell，在下载目录执行校验：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash -Algorithm SHA256 .\linketic-v1.1.4-docker-bundle.tar.gz, .\linketic-v1.1.4-docker-images-amd64.tar.gz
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
tar -xzf linketic-v1.1.4-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
ls -la /opt/linketic-docker/bt
```

   预期输出：校验全部显示 `OK`，且 `/opt/linketic-docker/bt` 目录下可见自包含单文件 `docker-compose.bt.yml`、`.env.example` 与宝塔 Nginx 反代模板。

---

## 3. 初始化 Docker 并导入预编译应用镜像

1. **目标**：无需在服务器现场编译 Go 或前端，直接导入官方预编译 `linux/amd64` 应用镜像。
2. **入口**：宝塔面板左侧「Docker」确认 Docker 服务运行中（未安装则按提示安装 Docker Engine 与 Compose 插件）。
3. **命令**（在 FinalShell 终端执行）：

```bash
docker version && docker compose version
docker load -i /opt/linketic-docker/linketic-v1.1.4-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：看到固定版本标签 `linketic/linketic:1.1.4`（**无 `latest`**）。预计耗时：30–90 秒。
4. **基础依赖镜像说明**：`linketic-v1.1.4-docker-images-amd64.tar.gz` **仅包含应用镜像** `linketic/linketic:1.1.4`，不包含 PostgreSQL（`postgres:16-alpine`）、Redis（`redis:7-alpine`）、ClickHouse（`clickhouse/clickhouse-server:24.12-alpine`）与 MinIO 基础依赖镜像；首次启动时由服务器自动拉取（如拉取慢，可在宝塔「Docker → 设置」配置合法镜像加速）。

---

## 4. 填写 `.env` 环境变量（关键：不要留空主密钥）

1. **目标**：复制无密钥样例并生成独立强密钥，配置你的域名。
2. **入口**：FinalShell 远端 Linux 终端（工作目录 `/opt/linketic-docker/bt`）。
3. **命令**：

```bash
cd /opt/linketic-docker/bt
cp .env.example .env
chmod 600 .env
openssl rand -base64 32
openssl rand -base64 32
openssl rand -base64 32
```

4. **入口**：宝塔面板 →「文件」→ 进入 `/opt/linketic-docker/bt` → 双击编辑 `.env`（**务必确保编辑的就是与 `docker-compose.bt.yml` 同目录的这个 `.env`！**）。
5. **必填修改项**（保留引号与格式，统一将 `example.com` 换为你的真实域名）：
   - `APP_ENV=production`
   - `REGION=global`（国内单区填 `cn`）
   - `COOKIE_SECURE=true`
   - `WEB_ORIGIN=https://www.example.com`（**带 `https://`，无末尾斜杠**）
   - `APP_ORIGIN=https://app.example.com`
   - `STAFF_ORIGIN=https://admin.example.com`
   - `SHORT_HOST=s.example.com`（**不带 `https://`**）
   - `FILE_HOST=f.example.com`
   - `SAAS_TARGET=origin.example.com`
   - `TRUSTED_PROXY_CIDRS=127.0.0.1/32`
   - 将上面生成的 3 串随机值**分别**填入 `SESSION_SECRET`、`FIELD_ENCRYPTION_KEY`、`ANALYTICS_DAILY_KEY`（**切勿重复，也务必离线备份 `.env`！**）。
   - 修改 `POSTGRES_PASSWORD`、`REDIS_PASSWORD`、`MINIO_ROOT_PASSWORD` 为强随机密码（**严禁使用弱口令**）。
   - 保持安全默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。

---

## 5. 在宝塔「Docker → 容器编排」创建项目

1. **目标**：让宝塔面板完整纳管 Linketic 容器编排项目（关闭网页会话不影响后台运行）。
2. **入口**：宝塔面板左侧 → **Docker** → **容器编排**（Compose）→ **添加容器编排**。
3. **填写项**：
   - **来源**：选择「路径导入」或粘贴 `/opt/linketic-docker/bt/docker-compose.bt.yml` 全文（单文件自包含，无 profiles、无多文件合并依赖，且已设置 `env_file: .env`）。
   - **项目路径 / 名称**：项目名称填 `linketic`（后续升级**务必保持项目名不变**，否则会产生新的空数据卷！），路径指向 `/opt/linketic-docker/bt`。
   - 点击 **确认创建 / 启动**。
4. **查看日志与健康检查**：
   - 在编排列表中等待所有服务变为「运行中 / healthy」。
   - 打开 `init` 容器日志，确认输出幂等迁移完成且无报错（数据库 `001`–`008` 与 ClickHouse `001_analytics.sql` 初始化一次；再次重启不会重置数据）。
   - 在 FinalShell 验证内部回环端口均健康：

```bash
curl -fsS http://127.0.0.1:18088/healthz || curl -fsS -H "Host: app.example.com" http://127.0.0.1:18088/api/v1/meta
```

   预期输出：默认网关发布在 `127.0.0.1:18088`（由 `.env` 中 `GATEWAY_HTTP_PORT` 控制），返回 `"version":"1.1.4"` 与 `"deploy_mode":"docker"`（内部 `18080–18084` 不向宿主机直接发布）。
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

请依次在宝塔左侧 → **网站** → **添加站点**（**纯静态**，无需 PHP/数据库，不影响已有其他网站！），分别为 5 个域名申请 Let's Encrypt SSL 证书并开启强制 HTTPS，然后在每个站点的「**反向代理**」或「**配置文件**」中参考 `/opt/linketic-docker/bt/nginx/` 下提供的 4 份 Nginx 模板（`www.conf.tmpl`、`app.conf.tmpl`、`admin.conf.tmpl`、`edge.conf.tmpl`）粘贴对应规则（默认上游 `http://127.0.0.1:18088`）：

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
- **更新版本**：先备份 → 导入新版本镜像包（如 `v1.1.5`）→ 在 `/opt/linketic-docker/bt/docker-compose.bt.yml` 或 `.env` 更新镜像版本标签 → 在宝塔编排中点击「重新部署 / 更新」（**项目名保持 `linketic` 不变！**）。
- **回滚**：将镜像版本标签改回上一稳定版本（`v1.1.4`）重新部署即可。若新版包含不兼容数据库变更，须先停写再用备份人工恢复。
- **高危按钮警示**：宝塔 Docker 页面中的「**删除容器编排并同时删除数据卷**」或「**强制清理未使用卷**」会**永久抹除**数据库和上传文件，绝对不要点击！
