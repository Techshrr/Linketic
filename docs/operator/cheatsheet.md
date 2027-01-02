# Linketic v1.6.7 · 日常运维速查表（可打印单页）

> 建议打印或收藏本页。所有命令均来自真实工具链，**不含任何明文密钥或危险清卷命令**。

## 1. 服务状态、版本与脱敏日志

| 操作 | 原生 systemd（`/opt/linketic/ops/linketicctl`） | Docker Compose（`docker-ctl.sh`） |
| --- | --- | --- |
| **查看服务状态** | `sudo /opt/linketic/ops/linketicctl status` | `bash ./docker-ctl.sh status` |
| **环境与依赖体检** | `sudo /opt/linketic/ops/linketicctl doctor` | `bash ./docker-ctl.sh check` |
| **查看运行版本** | `sudo /opt/linketic/ops/linketicctl version --json` | `bash ./docker-ctl.sh version` |
| **查看脱敏日志** | `sudo /opt/linketic/ops/linketicctl logs core-api --lines 100` | `bash ./docker-ctl.sh logs core-api` |
| **静默校验配置** | `sudo /opt/linketic/ops/linketicctl config-check` | `bash ./docker-ctl.sh check` |
| **查看元信息 API** | `curl -fsS http://127.0.0.1:18080/api/v1/meta` | `curl -fsS -H "Host: app.example.com" http://127.0.0.1:18088/api/v1/meta` |

> 提示：新版安装器与升级器会自动注册软链 `/usr/local/bin/linketicctl -> /opt/linketic/ops/linketicctl`；老机器未注册时请直接使用完整路径 `/opt/linketic/ops/linketicctl`。

## 2. 启停、重启与重载

| 操作 | 原生 systemd | Docker Compose |
| --- | --- | --- |
| **启动服务** | `sudo /opt/linketic/ops/linketicctl start all` | `bash ./docker-ctl.sh up`（自带 HTTPS 首次用 `USE_GATEWAY=1` 或 `init-env --gateway tls`，自动持久化 `GATEWAY_MODE=tls` 到 `.env`） |
| **重启单个服务** | `sudo /opt/linketic/ops/linketicctl restart edge-router` | `bash ./docker-ctl.sh restart edge-router`（`restart` 绝不切换或持久化网关模式；需要切换必须用 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0\|1> bash ./docker-ctl.sh up` 或 `apply-domain` 受控重建，失败自动还原 `.env`） |
| **重载配置（含业务服务）** | `sudo /opt/linketic/ops/linketicctl reload` | `bash ./docker-ctl.sh apply-domain`（自动沿用 `.env` 中的 `GATEWAY_MODE=tls` 保留 `80/443` 与证书卷；模式冲突时报错，确需切换加 `ALLOW_GATEWAY_MODE_SWITCH=YES`） |
| **刷新静态站域名** | `sudo /opt/linketic/ops/linketicctl apply-domain --env-file /opt/linketic/.env` | `bash ./docker-ctl.sh apply-domain` |
| **校验 Caddy 语法** | `caddy validate --config /etc/caddy/Caddyfile` | `docker exec <gateway> caddy validate --config /etc/caddy/Caddyfile` |

## 3. 账号、备份、恢复与升级

| 操作 | 原生 systemd | Docker Compose |
| --- | --- | --- |
| **创建首位超管** | `sudo /opt/linketic/ops/linketicctl admin init` | `bash ./docker-ctl.sh admin-init` |
| **忘记超管密码恢复** | `sudo /opt/linketic/ops/linketicctl admin recover` | `bash ./docker-ctl.sh admin-recover` |
| **创建完整备份** | `sudo /opt/linketic/ops/linketicctl backup`（输出目录 `<BACKUP_DIR>` 含 `db.dump` + `backup-manifest.json`） | `bash ./docker-ctl.sh backup`（自动识别内置或外接库，原子输出 `./backups/linketic-pg-<时间戳>.dump` + `.meta.json`） |
| **核验备份完整性** | `sudo /opt/linketic/ops/linketicctl verify-backup <BACKUP_DIR>` | `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump`（校验 `.meta.json` 与 SHA-256，摘要不符在写入前中止；无清单加 `--sha256 <64位哈希>`；**不可传目录**） |
| **空库核验（恢复前）** | 使用 `0600` 临时 `PGPASSFILE` 执行第 11 章空库 SQL（须返回 `0`） | `bash ./docker-ctl.sh check-empty-db`（三路线通用；查询失败或表数非 `0` 直接退出 1 停止恢复） |
| **恢复至新空库** | `sudo /opt/linketic/ops/linketicctl restore <BACKUP_DIR> --confirm` | 内置库：`CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<时间戳>.dump --require-empty`（**必传 `.dump` 文件**；默认核对 `mode`/`database`/`source_host`/`source_port`，迁机或代理别名传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`）；外接库拒绝自动覆盖，按第 11 章人工受控步骤 |
| **校验发行包 / 离线升级** | `sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.6.7-linux-amd64.tar.gz --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version 1.6.7 --expected-arch linux/amd64` | `bash ./docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-docker` 与 `bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-docker` |
| **保留数据升级** | `sudo /opt/linketic/ops/linketicctl upgrade --package <包> --checksum-file /opt/linketic-pkg/SHA256SUMS --expected-version 1.6.7 --expected-arch linux/amd64`（兼容 `--sha256 <HASH>`） | `bash ./docker-ctl.sh upgrade linketic/linketic:<版本>`（自动保留 `GATEWAY_MODE=tls`；外接库传 `--external-backup <已核验.dump>` 默认同时核对 `mode`/`database`/`source_host`/`source_port`，代理别名或迁机显式传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`，无清单旧档补 `--sha256 <64位哈希>`） |
| **回滚至旧快照** | `sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>` | `bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>`（仅允许同 Schema 或已验证有方向兼容窗口 `v10 → v9`；数据库 Schema 低于目标镜像如 `v9 → v10`/`v0 → v10` 会在切换前拒绝并提示先走 `upgrade` 迁移；含 TLS 严格兼容校验，**绝不加 `-v` 删卷**） |
| **上线三栏门禁** | `sudo /opt/linketic/ops/linketicctl release-gate --mode all` | `bash ./docker-ctl.sh release-gate --mode all`（自动附加 `--root /app --deploy-mode docker`，加 `--json` 时 stdout 为纯 JSON） |

## 4. 服务器资源与队列快速检查

- **运行位置**：目标 Linux 服务器 SSH｜**成功特征**：可用空间 ≥ 20%、NTP 同步为 `yes`、内部端口仅监听 `127.0.0.1`｜**失败处理**：空间不足先清理过期旧包，严禁删卷｜**数据风险**：无（只读查询）。

```bash
df -h / /opt                # 检查磁盘余量（建议保持 ≥ 20% 可用）
free -h                     # 检查内存与 Swap
timedatectl status          # 核对 NTP 时间同步为 yes
ss -tulpn | grep -E ':(80|443|18080|18081|18082)\s'
```

## 5. 新版常用功能速查（`v1.6.5`–`v1.6.7`）

- **UTM 边缘注入与 Webhook 异步投递闭环（`v1.6.7` 复核补修）**：短链边缘跳转与限次/密码解锁确认（`HandleClaim`）统一合并五字段 UTM 参数并定向失效旧版无 UTM 缓存；路由预览与异步审核覆盖备用目标 URL；`ENABLE_WEBHOOKS`（默认 `false`）已接入独立 `webhook.dispatch` 异步队列投递 7 类业务事件（关闭不积压、超过 24h 陈旧事件丢弃防重开群发、每端点独立重试退避；真实公网接收端待联调）；控制台补齐 UTM 五字段配置/回填及 UTM/Webhook 游标分页与「已加载」计数文案。

- **UTM 模板与 Webhook 出站通知（`v1.6.6` 新增）**：控制台新增工作空间 UTM 模板管理（`/workspaces/{wid}/utm` `GET`/`POST`/`DELETE`）与 Webhook 端点管理（`/workspaces/{wid}/hooks` `GET`/`POST`/`DELETE`，写操作强校验 step-up），同步补齐全站安全验证、认证会话、支付/SNS 回调与运营后台 RBAC 导航等修复。

- **默认无锁满血自适应、`resources` 诊断与 SPA 缓存加固**：Docker 编排默认不设容器 `mem_limit`、Go/MinIO `GOMEMLIMIT` 与并发限制或 Redis `--maxmemory`（保留 `noeviction`），ClickHouse 仅关闭 6 张内核调试大表，PostgreSQL 开机按真实硬件自动释放缓冲与并行参数（Go 连接池弹性放开至 `clamp(NumCPU×8, 32, 256)`）；运行 `bash ./docker-ctl.sh resources` 可只读诊断宿主机规格、容器占用与 PG 生效参数（不回显密钥）；Caddy 网关对 SPA `index.html` 输出 `no-cache, must-revalidate`、对缺失 `/assets/*` 返回 `404`。

- **公开注册双开关**：实际开放状态 = 后台「基础与品牌」保存值 `allow_registration` 与「功能开关」`public_registration` 叠加；任一关闭时注册入口隐藏，已有账号登录与找回密码不受影响。
- **站点外观、认证页右侧展示区与主题同步**：后台「站点外观」（`/settings/appearance`）控制官网与控制台默认主题、是否允许用户切换，以及登录/注册页右侧展示区文案/域名/卖点（关闭后单栏居中）；顶栏已移除「恢复站点默认」按钮，运营后台主题独立保存。
- **Google One Tap 分页面控制**：后台勾选 `home`/`login`/`register`；开启首页时须同时在 Google 控制台添加 `https://www.<主域>` 与 `https://app.<主域>` 授权来源。`v1.6.1` 已取消关闭弹窗写入冷却锁并自动清理旧版 `dismiss` Cookie；升级自 `v1.6.0` 如需立即看到弹窗，清一次站点 Cookie 或开无痕窗口即可。
- **升级预检磁盘空间**：概览页严格只读不创建目录（未就绪时显示「未知（待预检）」）；点击体检时先检查预期父挂载根，父目录缺失会直接 fail 并禁止落盘系统分区。

## 6. 绝对禁止的危险命令

- 严禁执行 `docker compose down -v`（会删除数据库与文件卷！）
- 严禁执行 `docker system prune -a --volumes`
- 严禁在已有实例上重跑 `ops/install.sh` 覆盖 `.env` 或重新生成 `FIELD_ENCRYPTION_KEY`
- 严禁把完整含密码的 `POSTGRES_DSN` 或 `.env` 截图、贴进日志或提交到 Git
