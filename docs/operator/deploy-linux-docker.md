# 独立教程：无面板 Linux + Docker Compose 部署 Linketic v1.2.3

> **适用版本**：Linketic v1.2.3（`linux/amd64`）  
> **适用读者**：使用干净 Linux 服务器、不安装宝塔或 1Panel 的站长（**无需先读其他教程**）  
> **操作账号**：FinalShell SSH（`root` 或具 `sudo` 权限的用户）  
> **目标机器**：Debian 12 / 13 或 Ubuntu 22.04 / 24.04 LTS（`x86_64`）  
> **是否停机**：否（新空机安装）  
> **是否产生外部写入**：否（安装阶段所有真实外部总开关默认关闭）  
> **预计耗时**：15–25 分钟

---

## 1. 环境检查（需 Docker Engine 24+ 与 Compose v2）

```bash
uname -m && cat /etc/os-release && free -h && df -h /
docker version && docker compose version
```

   预期输出：`x86_64`、可用内存 ≥ 3.5Gi、可用磁盘 ≥ 15G，且 Docker 与 Compose v2 插件正常输出版本号。
   若未安装 Docker，请按 [Docker 官方安装文档](https://docs.docker.com/engine/install/) 安装 Docker Engine 与 `docker-compose-plugin` 后再继续。

---

## 2. 下载、校验并解压 Docker 发行包

1. **在 Windows 下载 Release 中的 3 个文件**（忽略 `Source code` 与原生安装版 `linux-amd64.tar.gz`）：
   - `linketic-v1.2.3-docker-bundle.tar.gz`
   - `linketic-v1.2.3-docker-images-amd64.tar.gz`
   - `SHA256SUMS`
2. **在 Windows PowerShell 校验**：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash -Algorithm SHA256 .\linketic-v1.2.3-docker-bundle.tar.gz, .\linketic-v1.2.3-docker-images-amd64.tar.gz
Get-Content .\SHA256SUMS
```

3. **在 FinalShell 创建目录、上传文件并复核解压**：

```bash
sudo mkdir -p /opt/linketic-docker && sudo chmod 750 /opt/linketic-docker
```

   用 FinalShell 底部 SFTP 将三个文件拖入 `/opt/linketic-docker/`，然后执行：

```bash
cd /opt/linketic-docker
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf linketic-v1.2.3-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
ls -la /opt/linketic-docker/linux
```

   预期输出：校验显示 `OK`，可见 `docker-compose.yml`、`docker-compose.gateway.yml`（可选自带 Caddy 网关）、`docker-ctl.sh` 与 `.env.example`。

---

## 3. 导入预编译应用镜像

```bash
docker load -i /opt/linketic-docker/linketic-v1.2.3-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：显示固定版本标签 `linketic/linketic:1.2.3`（架构 `linux/amd64`，**无 `latest`**）。注：当前离线镜像归档**仅包含应用镜像**，不包含基础依赖镜像（`postgres:16-alpine`、`redis:7-alpine`、`clickhouse/clickhouse-server:24.12-alpine` 与 MinIO），首次启动时由服务器拉取。

---

## 4. 一键生成并校验 `.env` 配置

```bash
cd /opt/linketic-docker/linux
# 方式 1：默认内网网关（GATEWAY_MODE=internal，适合宿主机已有反代占用 80/443）
bash ./docker-ctl.sh init-env --domain example.com
# 方式 2：若 80/443 空闲并启用自带 Caddy HTTPS 网关，可直接持久化 GATEWAY_MODE=tls
# bash ./docker-ctl.sh init-env --domain example.com --gateway tls
bash ./docker-ctl.sh check
```

   预期输出：自动生成 `0600` 权限的 `/opt/linketic-docker/linux/.env`（写入域名、7 组强随机密钥、`GATEWAY_MODE`、`S3_PUBLIC_HOST=s3.<主域>`、`S3_PUBLIC_ENDPOINT=https://s3.<主域>` 并同步全部数据库/Redis/ClickHouse/MinIO 连接串），且 `check` 打印「编排文件与环境变量静默校验通过（未回显任何密钥）」。
   - 把 `example.com` 换为你的主域名；国内单区加 `--region cn`。**完成后立刻离线备份 `.env`！**
   - 第 7、8 节的邮件 / Google / GitHub / WebRisk / ClamAV / Cloudflare / Stripe **首次安装可全部留空**，启动后登录运营后台按需配置。
   - 如需**外置** PostgreSQL/Redis/ClickHouse/S3，再手动调整 `.env` 对应 DSN/Endpoint 与 `COMPOSE_PROFILES`。
   - 保持默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。

---

## 5. 启动服务（可选自带 Caddy HTTPS 网关）

### 选项 A：干净服务器且 `80/443` 空闲（推荐，自动申请 HTTPS 证书并持久化 `GATEWAY_MODE=tls`）

```bash
cd /opt/linketic-docker/linux
ss -tulpn | grep -E ':(80|443)\s' || echo "80/443 空闲，可启动自带 Caddy 网关"
USE_GATEWAY=1 bash ./docker-ctl.sh up
```

   - 确保 `www`/`app`/`admin`/`s`/`f` 及内置 MinIO 直传域 `s3.example.com` 的 DNS A 记录均指向本服务器 IP，自带 Caddy 网关会自动申请 HTTPS 证书并处理 SigV4 `Host` 透传与浏览器直传 CORS。
   - **网关模式自动持久化（A2）**：使用 `USE_GATEWAY=1 bash ./docker-ctl.sh up`（或初始化时传 `init-env --domain example.com --gateway tls`）后，脚本会自动把 `GATEWAY_MODE=tls` 持久化写入 `.env`（保持 `0600` 权限）。后续在新 SSH 终端直接运行 `apply-domain`、`upgrade`、`rollback`、`status`、`restart` 时，**无需再手加 `USE_GATEWAY=1`**，脚本会自动保留 `80/443` 端口绑定与 Caddy 证书卷；若运行态与 `.env`/参数不一致将自动拒绝切换，确需刻意切换模式须显式传入 `ALLOW_GATEWAY_MODE_SWITCH=YES`。

### 选项 B：服务器已有 Nginx / Caddy 等网关占用 `80/443`（`GATEWAY_MODE=internal`）

```bash
cd /opt/linketic-docker/linux
bash ./docker-ctl.sh up
```

   （此时内网网关仅绑定 `127.0.0.1:18088`（`GATEWAY_HTTP_PORT`），请将本机已有网关的 5 个业务域名以及内置 MinIO 直传域 `s3.example.com` 转发至该回环端口并保留原始 `Host` 头与 `client_max_body_size 512m`，**绝不抢占 80/443**。）

等待约 20–45 秒后检查状态与版本：

```bash
bash ./docker-ctl.sh status
bash ./docker-ctl.sh version
```

   预期输出：`init` 容器已幂等完成 `001`–`010` 迁移并正常退出（exit 0），其余服务均为 `healthy` / `running`，且 `version` 返回 `1.2.3` 与 `deploy_mode: "docker"`。

---

## 6. 创建首位超级管理员

```bash
cd /opt/linketic-docker/linux
bash ./docker-ctl.sh admin-init
```

   按提示输入邮箱、显示名与两次隐藏密码。完成后打开 `https://admin.example.com/login` 登录后台。

---

## 7. 持久化具名卷与日常运维、备份、升级与回滚

| 卷名（带项目前缀） | 容器挂载点 | 用途 |
| --- | --- | --- |
| `<project>_pgdata` | `/var/lib/postgresql/data` | PostgreSQL 主业务库 |
| `<project>_redisdata` | `/data` | Redis 限流、缓存与分析队列 |
| `<project>_clickhousedata` | `/var/lib/clickhouse` | ClickHouse 统计分析数据 |
| `<project>_miniodata` | `/data` | 内置 MinIO 私有对象存储 |
| `<project>_staticdata` | `/var/lib/linketic/static` | 按 `.env` 域名渲染的三端静态资源与 `runtime-config.js` |
| `<project>_exportsdata` | `/var/lib/linketic/exports` | 个人数据导出加密工作目录 |
| `<project>_caddydata` / `caddyconfig` | `/data`、`/config` | 仅叠加自带 Caddy 网关时保存 TLS 证书 |

| 操作 | 命令（工作目录 `/opt/linketic-docker/linux`） |
| --- | --- |
| 静默校验 / 查看状态 / 版本 | `bash ./docker-ctl.sh check` / `status` / `version` |
| 查看脱敏日志（默认最近 100 行） | `bash ./docker-ctl.sh logs core-api`（可换 `edge-router`/`worker`/`analytics-worker`） |
| 刷新静态站域名并重建业务服务 | `bash ./docker-ctl.sh apply-domain`（自动沿用 `.env` 的 `GATEWAY_MODE=tls`，保留 `80/443` 与证书卷；重跑 `init` 并重建业务服务） |
| 备份 PostgreSQL 与配套清单 | `bash ./docker-ctl.sh backup`（自动识别内置或外接 PostgreSQL，原子输出 `./backups/linketic-pg-<UTC时间戳>.dump` 与 `.meta.json`） |
| 核验 `.dump` 归档与 `.meta.json` | `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump`（校验 `.meta.json` 与 SHA-256，摘要不符在写入前中止；无清单旧档传 `--sha256 <64位哈希>`；**不可传目录**） |
| 恢复备份到空白内置库 | `CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<时间戳>.dump`（**必须传 `.dump` 文件，不可传目录**；外接库默认拒绝自动覆盖，人工步骤见 [11 · 备份、恢复和迁机](11-backup-restore-migration.md)） |
| 保留数据升级（如 `v1.1.6` / `v1.1.7` → `v1.2.3`） | 先 `backup` + `verify-backup` → 解压新 bundle（勿覆盖 `.env`）并 `docker load` → 补齐 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT` → `bash ./docker-ctl.sh upgrade linketic/linketic:1.2.3`（已持久化 `GATEWAY_MODE=tls` 时自动保留 `80/443` 与证书卷；模式冲突时拦截，刻意切换需 `ALLOW_GATEWAY_MODE_SWITCH=YES`） |
| 回滚到上一稳定镜像 | `bash ./docker-ctl.sh rollback linketic/linketic:1.1.9`（历史回滚示例，非当前安装目标；自动做 Schema 兼容检查与 TLS 严格兼容探针，自动保留 `GATEWAY_MODE=tls`，**严禁加 `-v` 删卷！**） |
| 发布门禁校验 | `bash ./docker-ctl.sh release-gate` |

> **安全警示**：**绝不**执行 `docker compose down -v` 或 `docker system prune -a --volumes`——那会永久删除数据库和用户上传的文件！
