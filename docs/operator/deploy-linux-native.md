# 独立教程：无面板 Linux 原生 systemd 部署 Linketic v1.1.6

> **适用版本**：Linketic v1.1.6（`linux/amd64`）  
> **适用读者**：希望轻量化直装（无面板）或维持现有原生 systemd + Caddy 架构的站长（**无需先读 Docker 教程**）  
> **操作账号**：FinalShell SSH（`root` 或具 `sudo` 权限的用户）  
> **目标机器**：Debian 12 / 13 或 Ubuntu 22.04 / 24.04 LTS（`x86_64`）  
> **是否停机**：否（全新空机安装；**已安装 v1.1.3 请跳到 [12 · 升级与回滚](12-upgrade-and-rollback.md)**）  
> **是否产生外部写入**：否（安装阶段所有真实外部总开关默认关闭）  
> **预计耗时**：15–25 分钟

---

## 1. 准备条件

1. `x86_64`（`amd64`）Linux 服务器，建议 2 核 / 4 GB 内存以上、15 GB 以上可用磁盘、已启用 NTP 时间同步。
2. 5 个域名已在 DNS 控制台指向本服务器 IP（示例 `example.com`）：
   `www.example.com`、`app.example.com`、`admin.example.com`、`s.example.com`、`f.example.com`。
3. 需可访问 PostgreSQL 16、Redis 7、ClickHouse 24.12 与 S3/R2/MinIO 私有桶（可在本机安装，也可外置托管）。

---

## 2. 下载、校验并解压原生发行包

1. **在 Windows 下载以下 2 个 Release 文件**（忽略 `Source code`）：
   - `linketic-v1.1.6-linux-amd64.tar.gz`
   - `SHA256SUMS`
2. **在 Windows PowerShell 校验**：

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash -Algorithm SHA256 .\linketic-v1.1.6-linux-amd64.tar.gz
Get-Content .\SHA256SUMS
```

3. **在 FinalShell 创建独立目录、上传文件并复核解压**：

```bash
sudo mkdir -p /opt/linketic-pkg && sudo chmod 750 /opt/linketic-pkg
```

   通过 FinalShell SFTP 上传两个文件到 `/opt/linketic-pkg/` 后执行：

```bash
cd /opt/linketic-pkg
sha256sum -c --ignore-missing SHA256SUMS
mkdir -p /opt/linketic-pkg/extracted
tar -xzf linketic-v1.1.6-linux-amd64.tar.gz --no-same-owner -C /opt/linketic-pkg/extracted
ls -la /opt/linketic-pkg/extracted
```

   预期输出：校验 `OK`，可见 `bin/`、`db/`、`ops/`、`product/`、`static/`、`manifest.json` 与 `README-站长必读.txt`。

---

## 3. 运行只读环境体检与安装计划

1. **目标**：在不修改系统任何文件的前提下，检查端口、依赖、已有面板（宝塔/1Panel/Nginx/Caddy/Docker）与磁盘余量。
2. **命令**：

```bash
cd /opt/linketic-pkg/extracted
sudo bash ops/install.sh --check
sudo bash ops/install.sh --plan
```

   预期输出：逐项列出检查结果（通过 / 警示 / 阻断），并在 `--plan` 中给出将创建的目录、systemd 单元与 Caddy 配置片段清单。预计耗时：3–5 秒。
3. **排查**：若提示已有 `80/443` 被 Nginx/面板占用，请按提示选择共存模式（生成独立片段由现有反代接入），或改走对应的 Docker 教程。

---

## 4. 执行交互式安装（支持中断续装与二次运行保护）

```bash
cd /opt/linketic-pkg/extracted
sudo bash ops/install.sh --install
```

安装器会以**简体中文**逐步引导你完成：
1. 选择域名（`WEB_ORIGIN`、`APP_ORIGIN`、`STAFF_ORIGIN`、`SHORT_HOST`、`FILE_HOST`、`SAAS_TARGET`）与区域（`global` / `cn`）。
2. 输入 PostgreSQL（区分迁移角色与运行角色）、Redis、ClickHouse 与 S3/R2 私有桶连接信息（**敏感输入自动隐藏，不回显不记日志**）。
3. 自动生成三大核心主密钥写入 `/opt/linketic/.env`（权限 `0600`；若已有 `.env` 会严格保护不覆盖）。
4. 调用 `linketic-cli render-site` 无编译刷新三端静态文件 `runtime-config.js` 与 HTML 域名。
5. 调用 `linketic-cli db-init` 幂等执行 `001`–`008` 与 ClickHouse `001_analytics.sql`（**绝不导入测试用户或演示订单**）。
6. 安装 `linketic-core-api`、`linketic-edge-router`、`linketic-worker`、`linketic-analytics-worker` 四个 systemd 服务、`logrotate` 日志轮转规则与 Caddy 配置片段。

> **中断续装**：中途断线只需重新运行 `sudo bash ops/install.sh --install`，安装器会从已完成步骤继续，**不会覆盖已有密钥与数据**。

---

## 5. 验证 Caddy 配置并生效（保护共存站点）

```bash
caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

   预期输出：`Valid configuration`，随后重载 Caddy 并在几秒内自动申请 HTTPS 证书。若校验失败，切勿重载，检查提示的冲突域名行。

---

## 6. 创建首位超级管理员并验收

```bash
sudo linketicctl admin init
sudo linketicctl status
sudo linketicctl doctor
curl -fsS http://127.0.0.1:18080/api/v1/meta
```

   预期输出：交互式创建首位 `super_admin` 成功（无默认密码），4 个服务均为 `active`，`/api/v1/meta` 返回 `"version":"1.1.6"`、`"deploy_mode":"native"`、Schema `v8`。

   **立刻离线备份 `/opt/linketic/.env`！** 丢失 `FIELD_ENCRYPTION_KEY` 将导致数据库内所有加密字段永久无法解密。

---

## 7. 原生路线常用命令、升级与回滚

| 操作 | 命令 |
| --- | --- |
| 服务状态 / 体检 / 版本 | `sudo linketicctl status` / `doctor` / `version --json` |
| 查看脱敏日志 | `sudo linketicctl logs core-api --lines 100` |
| 校验配置 / 重载 | `sudo linketicctl config-check` / `reload` |
| 切换域名并刷新静态站 | `sudo linketicctl apply-domain --env-file /opt/linketic/.env` |
| 完整备份 / 校验 | `sudo linketicctl backup` / `verify-backup <备份目录>` |
| 恢复备份到新空库 | `sudo linketicctl restore <备份目录> --confirm` |
| 原子升级（先自动备份） | `sudo linketicctl upgrade --package <包> --sha256 <哈希>` |
| 回滚到指定快照 | `sudo linketicctl rollback <备份目录>` |
| 上线三栏门禁检查 | `sudo linketicctl release-gate --mode all` |
