# 11 · 备份、恢复和迁机

> **适用版本**：Linketic v1.2.5  
> **前提条件**：已完成部署并有至少一处离机备份存储（如云端私有桶或下载到本地加密保存）  
> **操作账号**：SSH `root`/`sudo`  
> **目标机器**：源服务器 → 新目标服务器（或隔离演练服务器）  
> **是否停机**：常规备份不停机；正式迁机切换需短暂停写窗口（5–15 分钟）  
> **是否产生外部写入**：备份可传至你自己的离机存储；隔离演练前必须先关闭外部写入总开关  
> **预计耗时**：日常备份 2–5 分钟；异机恢复演练 20–40 分钟

> **核心警示**：**备份中可能包含历史密钥与隐私数据，严禁上传到公开网盘或提交 Git！** 同时切记：**没有 `.env` 中的 `FIELD_ENCRYPTION_KEY`，即使拥有完整 PostgreSQL 归档，也无法解密任何已加密的第三方密钥、MFA 种子与导出包！**

---

## 1. 哪些数据需要备份、多久备一次

| 数据类型 | 具体位置（原生 / Docker） | 推荐频率 | 保留期 | 加密与离机 |
| --- | --- | --- | --- | --- |
| **配置与主密钥** | 原生 `/opt/linketic/.env`；Docker 部署目录 `.env` | 首次安装及每次变更后 | 长期 | **必须加密离机多份另存**（尤其是 `FIELD_ENCRYPTION_KEY`、`SESSION_SECRET`、`ANALYTICS_DAILY_KEY`，设 `chmod 600`） |
| **程序与镜像** | 原生 `/opt/linketic/bin`；Docker 固定版本镜像归档 | 每次发版前 | 最近 3 个版本 | 与官方 Release 与 `SHA256SUMS` 核对 |
| **PostgreSQL 主库** | 路线 A：`<BACKUP_DIR>/db.dump` + `backup-manifest.json`；路线 B/C：`./backups/linketic-pg-<UTC时间戳>.dump` + `.meta.json` | 每日自动 + 升级前强制 | 日备 14–30 天 | 加密离机存放；未通过 `verify-backup` 不算有效备份 |
| **对象存储数据** | 内置 MinIO 数据卷（`<project>_miniodata`）或外置 S3/R2 私有桶 | 每日增量 / 开启桶版本控制 | 30 天+ | 仅私有存储，严禁匿名公开读 |
| **ClickHouse 统计** | `linketic_analytics` 数据卷 / 备份 | 每周 | 90 天 | 缺失仅影响历史报表，不影响主业务运行 |
| **Redis 缓存/队列** | 内存 + 持久化卷 | 随迁机排空处理 | 短期 | 主要为限流缓存与待消费 Streams，切换前先排空 |

---

## 2. 三条独立备份与恢复路线总览（严禁混用命令与产物！）

不同部署方式生成的备份形态与恢复命令**完全不同**，请先确认你的部署路线再执行对应小节：

| 路线 | 适用部署方式 | 备份产物形态 | 校验命令 | 恢复入口与恢复确认条件 |
| --- | --- | --- | --- | --- |
| **路线 A** | **Linux 原生部署**（`linketicctl`） | 备份目录 `<BACKUP_DIR>`（内含 `db.dump` + `backup-manifest.json` + `bin/` + `static/` + `env.backup`） | `sudo linketicctl verify-backup <BACKUP_DIR>` | 空白目标库执行 `sudo linketicctl restore <BACKUP_DIR> --confirm`（必过 `verify-backup` + 显式 `--confirm`） |
| **路线 B** | **Docker 内置 PostgreSQL**（`docker-ctl.sh`） | 普通归档文件 `./backups/linketic-pg-<UTC时间戳>.dump` + 配套 `.meta.json`（无 `backup-manifest.json`） | `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump`（无清单旧档加 `--sha256 <64位哈希>`） | 先执行 `bash ./docker-ctl.sh check-empty-db` 核验空库，再执行 `CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<UTC时间戳>.dump --require-empty`（**必须传 `.dump` 文件，不可传目录**；默认核对 `.meta.json`/SHA-256 与 `mode`/`database`/`source_host`/`source_port`，迁机或代理别名可显式传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`） |
| **路线 C** | **Docker 外接 PostgreSQL**（人工受控流程） | 普通归档文件 `./backups/linketic-pg-<UTC时间戳>.dump` + 配套 `.meta.json`（`"mode":"external"`） | `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump`（无清单加 `--sha256 <64位哈希>`） | `docker-ctl.sh restore` **强制拒绝自动覆盖外接库**；必须按本节人工受控流程（空库核验 SQL + `0600 PGPASSFILE` + `sha256sum` + `pg_restore` + 立即 `rm -f`） |

---

## 3. 路线 A：Linux 原生部署（`linketicctl`）

适用对象：使用 `/opt/linketic/ops/linketicctl`（软链 `/usr/local/bin/linketicctl`）管理的无面板 Linux 原生 systemd 部署。

### 步骤 A1：创建完整备份目录并另存密钥与对象存储

```bash
sudo linketicctl backup
```

- **预期输出**：在 `/opt/linketic/backups/manual-<UTC时间戳>` 生成完整备份目录 `<BACKUP_DIR>`，内含 `db.dump`、`backup-manifest.json`（记录 `db_dump_sha256` 与 `prev_version`）、`bin/`、`product/`、`static/` 与 `env.backup`。
- **同步另存**：将 `<BACKUP_DIR>` 与 `/opt/linketic/.env`（含 `FIELD_ENCRYPTION_KEY`）加密传输至离机私有存储；同步备份对象存储数据（外置 S3/R2 私有桶或本机 MinIO 数据目录）。
- **失败排查**：报磁盘不足 → `df -h` 清理过期本地备份后重试；报缺少 `pg_dump` → 安装 `postgresql-client`。

### 步骤 A2：校验备份目录完整性

```bash
# 将 <BACKUP_DIR> 替换为步骤 A1 输出的实际目录路径
sudo linketicctl verify-backup <BACKUP_DIR>
```

- **预期输出**：确认 `backup-manifest.json` 存在、`db.dump` 实测 SHA-256 与清单一致且 `pg_restore --list` 正常解析归档对象数。

### 步骤 A3：在空白目标库执行恢复（含暂停写入、空库核验与确认条件）

1. 正式迁机前先在源站暂停写入并排空队列（停 `linketic-worker` 与入口写流量，确认 `outbox` 与 Redis Streams 待处理任务已排空）。
2. 在目标机恢复 `/opt/linketic/.env`（`chmod 600 /opt/linketic/.env`）；若做隔离演练，先将 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false` 锁死。
3. 使用 `0600` 临时 `PGPASSFILE` 对目标空白库执行空库核验 SQL（见第 6 节，确认 `public` 表数为 `0`）。
4. 满足恢复确认条件（`verify-backup` 通过 + 明确确认目标为空白库 + 显式传入 `--confirm`）后执行恢复：

```bash
# 恢复到 .env 指向的空白目标库（如恢复至指定演练库可加 --db-dsn "<目标空白库DSN>"）
sudo linketicctl restore <BACKUP_DIR> --confirm
```

- **恢复后**：按第 6 节确认对象存储数据就位、重启 4 个 systemd 服务并核对 `/api/v1/meta` 与后台数据。

---

## 4. 路线 B：Docker 内置 PostgreSQL（`docker-ctl.sh`）

适用对象：使用 Docker Compose（无面板 Linux CLI / 宝塔 / 1Panel）且生效 `POSTGRES_DSN` 指向内置 `postgres:5432` 容器的站点。

> **高危红线警示**：**Docker 路线的 `docker-ctl.sh verify-backup` 与 `docker-ctl.sh restore` 必须传入 `.dump` 普通归档文件路径（例如 `./backups/linketic-pg-<UTC时间戳>.dump`），绝对不可传目录（严禁传入 `<BACKUP_DIR>`）！** 传入目录会被脚本直接拒绝。同时**严禁使用 `docker compose down -v`** 删除数据卷！

### 步骤 B1：创建内置 PostgreSQL 归档与配套 `.meta.json`

```bash
# 进入你的 Docker 部署目录（例如 /opt/linketic-docker/linux、bt 或 1panel）
bash ./docker-ctl.sh backup
```

- **预期输出**：
  - 使用原子临时文件发布（同秒连续或并发执行不会覆盖已有归档），生成普通归档文件 `./backups/linketic-pg-<UTC时间戳>.dump` 与配套元数据 `./backups/linketic-pg-<UTC时间戳>.meta.json`（均 `0600` 权限，记录 `mode:"builtin"`、`source_host`、`source_port`、`database`、`app_version`、`image`、`created_at`、`sha256`、`file`）；
  - 备份完成后脚本会自动校验文件非空与 `pg_restore --list`，并打印 64 位 SHA-256。
- **同步另存**：务必同步将部署目录的 `.env`（含 `FIELD_ENCRYPTION_KEY`）与对象存储数据（内置 MinIO 数据卷 `<project>_miniodata` 或外置 S3/R2 私有桶）加密离线保存！

### 步骤 B2：强校验 `.dump` 归档与 `.meta.json`（A1 / R1 来源与摘要门禁）

```bash
# 场景 1：带配套 .meta.json 的标准归档（默认同时核对 mode/database/source_host/source_port、文件名、实测 SHA-256 与 pg_restore --list；跨库离线核验可加 --standalone）
bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump

# 场景 2：无配套 .meta.json 的旧档或第三方归档（必须显式传入 64 位 SHA-256 哈希独立核验）
bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump --sha256 <64位哈希>
```

- **安全拦截机制**：
  - 只要 `.dump` 实测 SHA-256 与 `.meta.json` 或 `--sha256` 不一致，脚本立即打印清单摘要前缀与文件实际摘要前缀并中止，**绝不进入任何目标写入**；
  - `restore` 与 `upgrade --external-backup`（以及 `builtin` / `external` 两种模式下的来源核验）默认同时严格核对 `.meta.json` 中的 `mode`、`database`、`source_host`（大小写无关）与 `source_port`，同名异主机或同主机异端口会在修改配置/写入前直接中止；如因数据库代理别名或迁机导致主机/端口变化，须显式传入 `--allow-source <host:port>`（或环境变量 `ALLOW_BACKUP_SOURCE=<host:port>`）做精确来源映射，或在人工复核后显式传入 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`（仍强制核对 `mode`、`database`、`file` 与 `sha256`）；
  - 若归档既无配套 `.meta.json` 又未传 `--sha256`：`verify-backup` 仅打印「仅完成归档可读性检查，未核对来源清单」警告，而后续 `restore` 与 `upgrade --external-backup` 默认直接拒绝！

### 步骤 B3：核验内置目标库为空并执行受控恢复

1. 源站暂停写入并排空队列（正式迁机时停止源站 `worker` 与写流量，确认 `outbox` 与 Redis Streams 排空）。
2. 在目标机恢复 `.env`（`chmod 600 .env`）；若做隔离演练，先将 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false` 锁死。
3. **核验内置目标库为空**（首推三路线通用的 `check-empty-db` 子命令；如需手工执行，必须按所在路线显式指定对应 Compose 文件与项目名）：

```bash
# 首推（无面板 Linux / 宝塔 / 1Panel 三路线通用）：
# 自动使用当前路线对应的 docker-compose*.yml、--env-file .env 与 COMPOSE_PROJECT_NAME；
# 只要查询失败、输出非整数或 public 表数 > 0，直接以 exit 1 停止恢复
bash ./docker-ctl.sh check-empty-db
```

若需独立手工核验，请**严格按你的部署路线**复制对应命令（空库应精确返回 `0`）：

- **无面板 Linux（`/opt/linketic-docker/linux`）**：

```bash
COMPOSE_PROJECT_NAME="$(grep -E '^COMPOSE_PROJECT_NAME=' .env | tail -n1 | cut -d= -f2-)"
DB_USER="$(grep -E '^POSTGRES_USER=' .env | tail -n1 | cut -d= -f2-)"
DB_NAME="$(grep -E '^POSTGRES_DB=' .env | tail -n1 | cut -d= -f2-)"
docker compose -f docker-compose.yml --env-file .env -p "${COMPOSE_PROJECT_NAME:-linketic}" exec -T postgres \
  psql -U "${DB_USER:-linketic}" -d "${DB_NAME:-linketic_prod}" -Atc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

- **宝塔面板（`/opt/linketic-docker/bt`）**：

```bash
COMPOSE_PROJECT_NAME="$(grep -E '^COMPOSE_PROJECT_NAME=' .env | tail -n1 | cut -d= -f2-)"
DB_USER="$(grep -E '^POSTGRES_USER=' .env | tail -n1 | cut -d= -f2-)"
DB_NAME="$(grep -E '^POSTGRES_DB=' .env | tail -n1 | cut -d= -f2-)"
docker compose -f docker-compose.bt.yml --env-file .env -p "${COMPOSE_PROJECT_NAME:-linketic}" exec -T postgres \
  psql -U "${DB_USER:-linketic}" -d "${DB_NAME:-linketic_prod}" -Atc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

- **1Panel 面板（`/opt/linketic-1panel/1panel`）**：

```bash
COMPOSE_PROJECT_NAME="$(grep -E '^COMPOSE_PROJECT_NAME=' .env | tail -n1 | cut -d= -f2-)"
DB_USER="$(grep -E '^POSTGRES_USER=' .env | tail -n1 | cut -d= -f2-)"
DB_NAME="$(grep -E '^POSTGRES_DB=' .env | tail -n1 | cut -d= -f2-)"
docker compose -f docker-compose.1panel.yml --env-file .env -p "${COMPOSE_PROJECT_NAME:-linketic}" exec -T postgres \
  psql -U "${DB_USER:-linketic}" -d "${DB_NAME:-linketic_prod}" -Atc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

> **高危红线警示**：手工核验内置 PostgreSQL 时**绝不依赖无 `-f` 的默认 Compose 查找**，必须显式传入 `-f <对应yml>`、`--env-file .env` 与 `-p "${COMPOSE_PROJECT_NAME:-linketic}"`；**查询失败（命令报错、连接失败或空输出）或返回值非 `0` 时必须立即停止恢复**，严禁盲目覆盖！

4. 满足**恢复确认条件**（归档通过 `.meta.json`/SHA-256 强校验、`mode`/`database`/`source_host`/`source_port` 匹配或已显式声明 `--allow-source <host:port>` / `ALLOW_BACKUP_SOURCE_MISMATCH=YES`、目标库已确认并显式传入 `CONFIRM_RESTORE=YES`）后执行恢复（恢复到新空库建议追加可选参数 `--require-empty`，由脚本在写入前强制二次确认目标库表数为 `0`）：

```bash
# 推荐（新空库恢复，追加 --require-empty 由脚本在恢复前强制二次核验为空库）
CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<UTC时间戳>.dump --require-empty

# 标准覆盖恢复（自动核验配套 .meta.json、来源与 SHA-256，不通过则在写入前立即中止）
CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<UTC时间戳>.dump

# 若为异机迁机或代理别名导致 source_host/source_port 变化，可显式指定预期来源（或传入 ALLOW_BACKUP_SOURCE_MISMATCH=YES）
CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<UTC时间戳>.dump --require-empty --allow-source <原主机:原端口>

# 若恢复无配套 .meta.json 的历史归档，显式补充 --sha256 完成独立摘要核验
CONFIRM_RESTORE=YES bash ./docker-ctl.sh restore ./backups/linketic-pg-<UTC时间戳>.dump --sha256 <64位哈希>

# 恢复后重启应用并核验状态
bash ./docker-ctl.sh restart
bash ./docker-ctl.sh status
```

- **网关模式提醒（R3）**：`bash ./docker-ctl.sh restart` **绝不切换或持久化网关模式**；若恢复或迁机后需要切换 `internal` / `tls` 网关模式，必须执行受控重建：`ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up` 或 `apply-domain`（重建失败自动还原 `.env` 备份）。
- **对象存储同步**：若使用内置 MinIO，需将源机 `<project>_miniodata` 卷数据同步至目标机同名卷；若使用外置 S3/R2 私有桶，确认 `.env` 中桶名与密钥一致即可。

---

## 5. 路线 C：Docker 外接 PostgreSQL（人工受控流程）

适用对象：使用 Docker 部署应用，但 `.env` 中 `POSTGRES_DSN` / `POSTGRES_MIGRATE_DSN` 指向云数据库（RDS / Neon / Supabase / 自建独立 PostgreSQL）而非内置 `postgres` 容器的站点。

### 步骤 C1：自动识别外接库执行备份与校验

```bash
# docker-ctl.sh backup 自动识别外接 PostgreSQL，使用 0600 临时 PGPASSFILE（命令参数零密码）生成 .dump 与 .meta.json
bash ./docker-ctl.sh backup

# 校验 .dump 与配套 .meta.json（mode="external"）及 SHA-256
bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump
```

- **同步另存**：将生成的 `.dump`、`.meta.json`、`.env`（含 `FIELD_ENCRYPTION_KEY`）与对象存储数据（外置 S3/R2 桶或 MinIO 数据卷）加密离机保存。

### 步骤 C2：为什么 `docker-ctl.sh restore` 拒绝自动覆盖外接库

当生效 DSN 指向外接 PostgreSQL（`mode=external`）时，运行 `docker-ctl.sh restore` 会**强制拒绝自动覆盖外接库**，避免误操作共享实例或线上生产云库，并在终端给出人工受控操作指引。

### 步骤 C3：外接 PostgreSQL 完整人工受控恢复步骤（逐步可复制）

1. **暂停写入、排空队列并留存快照**：在源站停止写入与 `worker` 消费，排空 `outbox` 与 Redis Streams；在云平台或目标外接库先做一次独立快照备份；若为隔离演练，先在目标 `.env` 中关闭 `ALLOW_REAL_EMAIL=false`、`ALLOW_PAID_CHECKOUT=false`、`ALLOW_EXTERNAL_PUBLISH=false`。
2. **创建 `0600` 临时 `PGPASSFILE` 并设置异常自动清理**（绝不把明文密码写入命令历史、脚本或日志）：

```bash
# 请先将下方尖括号占位符替换为目标外接库的真实主机、端口、空白库名、用户名与密码
umask 077
PGPASS_TMP="/tmp/lk-restore-$$.pgpass"
trap 'rm -f "${PGPASS_TMP}"' EXIT
cat > "${PGPASS_TMP}" <<'PASS'
<DB_HOST>:<DB_PORT>:<DB_NAME>:<DB_USER>:<DB_PASSWORD>
PASS
chmod 0600 "${PGPASS_TMP}"
```

3. **执行空库核验 SQL**（确认目标外接库为空白库，返回值必须为 `0`；非空请立即中止排查）：

```bash
PGPASSFILE="${PGPASS_TMP}" psql -w -h <DB_HOST> -p <DB_PORT> -U <DB_USER> -d <DB_NAME> -Atc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

4. **核对归档 SHA-256 与可读清单**（必须与 `.meta.json` 或离机记录的 64 位摘要逐字一致）：

```bash
DUMP_FILE="./backups/linketic-pg-<UTC时间戳>.dump"
sha256sum "${DUMP_FILE}"
grep -oE '"sha256"[[:space:]]*:[[:space:]]*"[^"]+"' "${DUMP_FILE%.dump}.meta.json"
pg_restore --list "${DUMP_FILE}" >/dev/null && echo "归档结构校验通过"
```

5. **执行受控恢复并立即删除临时密码文件**：

```bash
PGPASSFILE="${PGPASS_TMP}" pg_restore -w \
  -h <DB_HOST> -p <DB_PORT> -U <DB_USER> -d <DB_NAME> \
  --clean --if-exists --no-owner --no-privileges \
  "${DUMP_FILE}"

# 恢复完成（或任何中断）后必须立即彻底删除临时密码文件
rm -f "${PGPASS_TMP}"
```

6. **重启应用并验证**：确认对象存储数据（S3/R2 桶或 MinIO 卷）与 `.env`（含 `FIELD_ENCRYPTION_KEY`）已就位后，运行 `bash ./docker-ctl.sh up && bash ./docker-ctl.sh status`。

---

## 6. 通用迁机与隔离恢复演练核验清单

### 1. 通用空库核验 SQL（三条路线恢复前通用）

恢复到新目标库或隔离演练库前，务必先确认目标库中不存在未清理的旧业务表：

```sql
-- 预期返回 0（空白目标库）
SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';
```

### 2. 恢复确认条件汇总

| 路线 | 必须同时满足的恢复确认条件 |
| --- | --- |
| **路线 A（原生 `linketicctl`）** | `verify-backup <BACKUP_DIR>` 通过（`backup-manifest.json` + `db.dump` SHA-256 + `pg_restore --list`）+ 目标库已核验为空 + 显式传 `--confirm` |
| **路线 B（Docker 内置 PG）** | 传入 `.dump` 普通文件（非目录）+ `.meta.json` 字段/文件名/SHA-256（或 `--sha256 <64位哈希>`）强校验通过 + `mode`/`database`/`source_host`/`source_port` 匹配（迁机或代理别名传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`）+ `check-empty-db` 或显式 `-f`/`-p` 核验为空（可追加 `--require-empty`）+ 显式传 `CONFIRM_RESTORE=YES` |
| **路线 C（Docker 外接 PG）** | 自动恢复默认拒绝；人工完成空库核验 SQL + `0600` 临时 `PGPASSFILE` + `sha256sum` 与 `pg_restore --list` 核验 + 受控 `pg_restore` + 立即 `rm -f` 临时密码文件 |

### 3. 完整迁机与隔离演练步骤核对

1. **新机准备同版本包**：按 [03 · 下载、验包与上传](03-download-verify-upload.md) 安装同版本发行包，**先不要对外切 DNS**。
2. **另存并安全导入 `.env`**：恢复原 `.env`（含 `FIELD_ENCRYPTION_KEY`）并设权限 `chmod 600 .env`。
3. **隔离演练安全锁**：若在测试机/演练环境验证恢复，必须先将以下三个开关全部设为 `false` 并重启，防止演练触发真实发信、重复扣款或外部发布：
   - `ALLOW_REAL_EMAIL=false`
   - `ALLOW_PAID_CHECKOUT=false`
   - `ALLOW_EXTERNAL_PUBLISH=false`
4. **源站暂停写入与排空队列**（正式迁机时）：先暂停源站写流量并停源站 `worker`，确认 `outbox` 与 Redis Streams 待处理任务已排空；**严禁源机与新机两套 `worker` 同时消费同一外部业务！**
5. **同步对象存储数据**：
   - 使用内置 MinIO：停写后同步源机 `<project>_miniodata` 卷数据到新机同名卷；
   - 使用外置 S3/R2 私有桶：确认桶版本控制已开启且新机 `.env` 指向同一私有桶与有效访问密钥（演练环境请使用独立隔离桶）。
6. **启动后一致性核对**：
   - 校验 `/livez`、`/readyz` 与 `/api/v1/meta`（确认 `"version":"1.2.5"` 与目标 Schema `v11` 一致）；
   - 登录后台核对：用户数、工作空间数、有效资源数、最近审计流水与已存文件能否正常解密和下载；
   - 核对旧备份中如有**已作废的旧第三方凭据，不得重新启用**。
7. **切换 DNS 与冷备保留**：将域名切向新机 → 确认 HTTPS 证书、短链 302 与登录正常 → 按需恢复生产外部开关；保留旧机至少 72 小时作为冷回退备援（确认旧机 `worker` 保持停止防重跑）。
