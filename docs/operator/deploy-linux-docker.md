# 独立教程：无面板 Linux + Docker Compose 部署 Linketic v1.1.4

> **适用版本**：Linketic v1.1.4（`linux/amd64`）  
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

1. **在 Windows 下载 Release 中的 3 个文件**（忽略 `Source code`）：
   - `linketic-v1.1.4-docker-bundle.tar.gz`
   - `linketic-v1.1.4-docker-images-amd64.tar.gz`
   - `SHA256SUMS`
2. **在 Windows PowerShell 校验**：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash -Algorithm SHA256 .\linketic-v1.1.4-docker-bundle.tar.gz, .\linketic-v1.1.4-docker-images-amd64.tar.gz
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
tar -xzf linketic-v1.1.4-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
ls -la /opt/linketic-docker/linux
```

   预期输出：校验显示 `OK`，可见 `docker-compose.yml`、`docker-compose.gateway.yml`（可选自带 Caddy 网关）、`docker-ctl.sh` 与 `.env.example`。

---

## 3. 导入预编译应用镜像

```bash
docker load -i /opt/linketic-docker/linketic-v1.1.4-docker-images-amd64.tar.gz
docker images | grep linketic
```

   预期输出：显示固定版本标签 `linketic/linketic:1.1.4`（架构 `linux/amd64`，**无 `latest`**）。注：当前离线镜像归档**仅包含应用镜像**，不包含基础依赖镜像（`postgres:16-alpine`、`redis:7-alpine`、`clickhouse/clickhouse-server:24.12-alpine` 与 MinIO），首次启动时由服务器拉取。

---

## 4. 生成并填写 `.env` 配置

```bash
cd /opt/linketic-docker/linux
cp .env.example .env
chmod 600 .env
for k in SESSION_SECRET FIELD_ENCRYPTION_KEY ANALYTICS_DAILY_KEY; do echo "$k=$(openssl rand -base64 32)"; done
```

编辑 `/opt/linketic-docker/linux/.env`（可用 `nano .env` 或 FinalShell 文件编辑器），**将 `example.com` 替换为你的域名**：
- `APP_ENV=production`、`REGION=global`（国内填 `cn`）、`COOKIE_SECURE=true`
- `WEB_ORIGIN=https://www.example.com`
- `APP_ORIGIN=https://app.example.com`
- `STAFF_ORIGIN=https://admin.example.com`
- `SHORT_HOST=s.example.com`、`FILE_HOST=f.example.com`、`SAAS_TARGET=origin.example.com`
- 将刚才生成的 3 行随机主密钥填入 `.env`（**完成后立刻加密离线备份 `.env`！**）。
- 设置强随机 `POSTGRES_PASSWORD`、`REDIS_PASSWORD`、`MINIO_ROOT_PASSWORD`。
- 如需**外置** PostgreSQL/Redis/ClickHouse/S3，填对应 DSN/Endpoint 并在 Compose profile 中关闭重复的内置容器。
- 保持默认关闭：`ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。

**生成强随机密钥与静默校验配置**（不会把秘密打印到终端或日志！）：

```bash
cd /opt/linketic-docker/linux
bash ./docker-ctl.sh gen-secrets
bash ./docker-ctl.sh check
```

   预期输出：`gen-secrets` 打印 7 组随机密钥供粘贴到 `.env`；`check` 执行 `docker compose config -q` 并提示「编排文件与环境变量静默校验通过（未回显任何密钥）」。

---

## 5. 启动服务（可选自带 Caddy HTTPS 网关）

### 选项 A：干净服务器且 `80/443` 空闲（推荐，自动申请 HTTPS 证书）

```bash
cd /opt/linketic-docker/linux
ss -tulpn | grep -E ':(80|443)\s' || echo "80/443 空闲，可启动自带 Caddy 网关"
USE_GATEWAY=1 bash ./docker-ctl.sh up
```

### 选项 B：服务器已有 Nginx / Caddy 等网关占用 `80/443`

```bash
cd /opt/linketic-docker/linux
bash ./docker-ctl.sh up
```

   （此时内网网关仅绑定 `127.0.0.1:18088`（`GATEWAY_HTTP_PORT`），请将本机已有网关的 5 个域名转发至该回环端口，**绝不抢占 80/443**。）

等待约 20–45 秒后检查状态与版本：

```bash
bash ./docker-ctl.sh status
bash ./docker-ctl.sh version
```

   预期输出：`init` 容器已幂等完成 `001`–`008` 迁移并正常退出（exit 0），其余服务均为 `healthy` / `running`，且 `version` 返回 `1.1.4` 与 `deploy_mode: "docker"`。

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
| 刷新静态站域名并平滑重启网关 | `bash ./docker-ctl.sh apply-domain` |
| 备份 PostgreSQL 与配置元信息 | `bash ./docker-ctl.sh backup` |
| 核验备份归档完整性 | `bash ./docker-ctl.sh verify-backup <备份文件>` |
| 恢复备份到当前空库 | `bash ./docker-ctl.sh restore <备份文件>` |
| 保留数据升级版本 | 先 `backup` → `docker load -i <新镜像>` → `bash ./docker-ctl.sh upgrade linketic/linketic:<新版本>` |
| 回滚到上一稳定镜像 | `bash ./docker-ctl.sh rollback linketic/linketic:1.1.4`（**严禁加 `-v` 删卷！**） |
| 发布门禁校验 | `bash ./docker-ctl.sh release-gate` |

> **安全警示**：**绝不**执行 `docker compose down -v` 或 `docker system prune -a --volumes`——那会永久删除数据库和用户上传的文件！
