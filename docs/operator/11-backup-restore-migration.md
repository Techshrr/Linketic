# 11 · 备份、恢复和迁机

> **适用版本**：Linketic v1.1.9  
> **前提条件**：已完成部署并有至少一处离机备份存储（如云端私有桶或下载到本地加密保存）  
> **操作账号**：SSH `root`/`sudo`  
> **目标机器**：源服务器 → 新目标服务器  
> **是否停机**：常规备份不停机；正式迁机切换需短暂停写窗口（5–15 分钟）  
> **是否产生外部写入**：备份可传至你自己的离机存储  
> **预计耗时**：日常备份 2–5 分钟；异机恢复演练 20–40 分钟

> **核心警示**：**备份中可能包含历史密钥与隐私数据，严禁上传到公开网盘或提交 Git！** 同时切记：**没有 `FIELD_ENCRYPTION_KEY`，即使拥有完整数据库 `db.dump`，也无法解密任何已加密的第三方密钥、MFA 种子与导出包！**

---

## 1. 哪些数据需要备份、多久备一次

| 数据类型 | 具体位置（原生 / Docker） | 推荐频率 | 保留期 | 加密与离机 |
| --- | --- | --- | --- | --- |
| **配置与主密钥** | `/opt/linketic/.env`（或 Docker 项目 `.env`） | 首次安装及每次变更后 | 长期 | **必须加密离机多份备份**（尤其是 `FIELD_ENCRYPTION_KEY`） |
| **程序与镜像** | `/opt/linketic/bin`、升级快照或镜像归档 | 每次发版前 | 最近 3 个版本 | 可与 Release 核对 |
| **PostgreSQL 主库** | `pg_dump --format=custom` 导出 `db.dump` | 每日自动 + 升级前强制 | 日备 14–30 天 | 加密离机存放 |
| **对象存储文件** | S3/R2 私有桶或 MinIO 数据卷 | 每日增量 / 开启桶版本控制 | 30 天+ | 仅私有存储，严禁公开 |
| **ClickHouse 统计** | `linketic_analytics` 数据卷/备份 | 每周 | 90 天 | 缺失仅影响历史报表，不影响业务核心 |
| **Redis 缓存/队列** | 内存+持久化卷 | 随迁移处理 | 短期 | 主要为缓存与待消费 Streams，切换前先清空消费 |

---

## 2. 执行备份与校验（独立可复制命令）

### 步骤 1：创建完整一致性备份

1. **目标与当前画面**：生成含数据库转储、校验清单与配置的完整快照目录。
2. **操作入口**：FinalShell 远端 Linux 终端。
3. **独立可复制命令**：

原生部署：
```bash
sudo linketicctl backup
```

Docker 部署：
```bash
bash ./docker-ctl.sh backup
```

   预期输出：输出新创建的备份目录路径（如 `/opt/linketic/backups/bak-YYYYMMDDTHHMMSSZ-...`）及 `backup-manifest.json` 校验摘要。预计耗时：10–60 秒（视库大小）。
4. **失败排查**：报磁盘空间不足 → `df -h` 清理过期本地备份后重试；报缺少 `pg_dump` → 安装 `postgresql-client`（原生路线）。

### 步骤 2：验证备份可读（未验证的备份不算备份！）

```bash
# 把 <BACKUP_DIR> 替换为上一步输出的具体目录
sudo linketicctl verify-backup <BACKUP_DIR>
```

   预期输出：确认 `db.dump` 的 SHA-256 与 `backup-manifest.json` 一致且 `pg_restore --list` 解析正常。

---

## 3. 从零迁机恢复完整流程（新机器恢复到原状态）

1. **在新机器准备相同版本的安装包与环境**：按 [03 验包](03-download-verify-upload.md) 上传同版本包，**先不要对外切 DNS**。
2. **安全导入配置与主密钥**：把加密保存的原 `.env` 恢复到新机器并设权限 `chmod 600 .env`。**安全检查**：确认若要在隔离环境演练，先把 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false` 临时锁死，避免恢复后双发邮件或重复扣款！
3. **源站禁写窗口（正式迁机时）**：先暂停源站写流量（开启维护模式或暂停 `worker` / `core-api` 入口），确认源站 `outbox` 与 Redis Streams 待处理任务已尽量排空，**严禁两套 `worker` 同时消费同一外部业务！**
4. **执行最终增量备份并加密传输到新机器**。
5. **在新机器恢复数据库与对象文件**：
   - 使用 `linketicctl restore <BACKUP_DIR> --confirm`（原生）或 `docker-ctl.sh restore <BACKUP_DIR>`（Docker）恢复到空白目标库。
   - 如使用内置 MinIO，同步对象数据卷；如使用外置 R2/S3，确认新机配置相同桶与密钥即可。
6. **新机器启动与一致性核对**：
   - 检查 `/livez`、`/readyz` 与 `/api/v1/meta`（版本与 Schema 一致）。
   - 登录后台核对：用户数、空间数、有效资源数、最近审计流水与已存文件是否能正常下载。
   - 核对旧备份中如有**已作废的旧第三方凭据，不得重新启用**。
7. **切换 DNS 与恢复总开关**：将域名指向新机器 → 等待 HTTPS 证书就绪 → 核对短链 302 与登录正常 → 再按需恢复总开关；保留旧机器至少 72 小时作为冷回退备援（确认关闭旧 `worker` 防重跑）。
