# Linketic v1.2.3 · 日常运维速查表（可打印单页）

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
| **重启单个服务** | `sudo /opt/linketic/ops/linketicctl restart edge-router` | `bash ./docker-ctl.sh restart edge-router` |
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
| **恢复至新空库** | `sudo /opt/linketic/ops/linketicctl restore <BACKUP_DIR> --confirm` | 内置库：`CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<时间戳>.dump`（**必传 `.dump` 文件**）；外接库拒绝自动覆盖，按第 11 章人工受控步骤 |
| **保留数据升级** | `sudo /opt/linketic/ops/linketicctl upgrade --package <包> --sha256 <HASH>` | `bash ./docker-ctl.sh upgrade linketic/linketic:<版本>`（自动保留 `GATEWAY_MODE=tls`；外接库可加 `--external-backup <已核验.dump> --sha256 <64位哈希>`） |
| **回滚至旧快照** | `sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>` | `bash ./docker-ctl.sh rollback linketic/linketic:1.1.9`（历史回滚示例，非当前安装目标；含前置 Schema 兼容检查与 TLS 严格兼容校验，**绝不加 `-v` 删卷**） |
| **上线三栏门禁** | `sudo /opt/linketic/ops/linketicctl release-gate --mode all` | `bash ./docker-ctl.sh release-gate` |

## 4. 服务器资源与队列快速检查

```bash
df -h / /opt                # 检查磁盘余量（建议保持 ≥ 20% 可用）
free -h                     # 检查内存与 Swap
timedatectl status          # 核对 NTP 时间同步为 yes
ss -tulpn | grep -E ':(80|443|18080|18081|18082)\s'
```

## 5. 绝对禁止的危险命令

- 严禁执行 `docker compose down -v`（会删除数据库与文件卷！）
- 严禁执行 `docker system prune -a --volumes`
- 严禁在已有实例上重跑 `ops/install.sh` 覆盖 `.env` 或重新生成 `FIELD_ENCRYPTION_KEY`
- 严禁把完整含密码的 `POSTGRES_DSN` 或 `.env` 截图、贴进日志或提交到 Git
