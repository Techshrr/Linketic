# 12 · 升级与回滚

> **适用版本**：Linketic v1.1.3（原生）→ v1.5.4，以及 Docker v1.1.4 / v1.1.6 / v1.1.7 / v1.1.8 / v1.1.9 / v1.2.0 / v1.2.2 → v1.5.4 保留数据升级（含 `v1.2.3` 站长升级至目标修复版及安全回退方案）\
> **前提条件**：已完成至少一次通过 `verify-backup` 校验的完整备份  
> **操作账号**：SSH `root`/`sudo`（或面板管理员）  
> **目标机器**：现有 Linketic 服务器  
> **是否停机**：原生替换二进制重启服务约 5–15 秒；Docker 滚动重建容器约 15–45 秒  
> **是否产生外部写入**：否  
> **预计耗时**：10–20 分钟（含备份与核验）

> **重要提醒**：
> - **绝对禁止**把「重跑全新安装」「清空数据卷」「`docker compose down -v`」「`docker system prune --volumes`」当作升级或回退步骤！
> - **绝对禁止**覆盖或删除历史 Release（如 `v1.2.2`、`v1.2.3`）与本地留存的旧版本镜像标签；每次修复升级一律使用新版本号的固定资产与镜像标签。
> - 原生 **v1.1.3** 升级走原生升级路径；Docker 路线为 v1.1.4 新增，如需将旧原生测试服迁入容器，必须先在**隔离副本**验证，严禁直接在原生产/测试服上装面板抢占 `80/443`。

---

## 1. 版本兼容与升级方式对照

| 当前版本 | 目标版本 | PostgreSQL Schema 变化 | ClickHouse 状态 | 推荐升级方式 | 能否自动回滚 |
| --- | --- | --- | --- | --- | --- |
| 原生 `v1.1.3`–`v1.1.7`（历史起点） | `Linketic v1.5.4` | 幂等升至 **`v15`**（`001`–`013`） | 缺 `002`（升级器自动幂等补齐 `http_status`/`outcome` 并校验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 程序/站点/清单/`ops`/`db` 自动回滚；不兼容标记则人工恢复 DB |
| 原生 `v1.1.8`（历史起点） | `Linketic v1.5.4` | **`v8` → `v15`**（含 `009`–`015` 迁移） | 仅 `001`（**缺 `002_analytics_status_geo.sql`**，升级器自动补齐并严格校验） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| 原生 `v1.1.9` / `v1.2.0` / `v1.2.2`（历史起点） | `Linketic v1.5.4` | **`v9` → `v15`**（含 `010`–`015` 迁移） | 已执行 `002`（升级器幂等复验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| 原生 `v1.2.3`（历史起点） | `Linketic v1.5.4` | **`v10` → `v15`**（无新增迁移时幂等跳过；有新迁移自动补齐） | 已执行 `002`（升级器幂等复验列类型） | 备份并 `verify-backup` → `sudo /opt/linketic/ops/linketicctl upgrade` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| Docker `v1.1.8`（历史起点） | `Linketic v1.5.4` | **`v8` → `v15`**（含 `009`–`015` 迁移） | 缺 `002`（`init` 自动执行并校验列类型） | `docker-ctl.sh upgrade`（外接 PG 可加 `--external-backup`） | 切回旧镜像标签并校验健康与版本；**绝不清卷** |
| Docker `v1.1.9` / `v1.2.0` / `v1.2.2`（历史起点） | `Linketic v1.5.4` | **`v9` → `v15`**（含 `010`–`015` 迁移） | 已执行 `002`（`init` 幂等复验） | 宝塔 / 1Panel / `docker-ctl.sh upgrade` | 同上（支持 TLS 严格兼容回退至 `v1.2.2`） |
| Docker `v1.2.3`（历史起点） | `Linketic v1.5.4` | **`v10` → `v15`**（无新增迁移时幂等跳过；有新迁移自动补齐） | 已执行 `002`（`init` 幂等复验） | 宝塔 / 1Panel / `docker-ctl.sh upgrade`（自动沿用 `.env` 的 `GATEWAY_MODE=tls`） | 切回旧镜像标签并执行 Schema 与健康校验；**绝不加 `-v` 删卷** |

> **本次补丁** 从 v1.2.6 升级时 PostgreSQL 保持 Schema v13，不新增迁移。升级前备份数据库、配置与当前镜像标签。需要回退时优先使用同 Schema 的升级前镜像。以下 v10、v9 命令仅用于相应旧库，禁止对 v13 直接照抄。
>
> **发行制品回读校验**：正式打包与发版核验阶段使用 `scripts/verify-release-artifacts.mjs` 以及 `scripts/sync-changelog-release.mjs`（支持 `--check-archive`、`--check-image`、`--check-url`）回读校验归档包、Docker 镜像与官网更新日志一致性；只有全部资产与 `SHA256SUMS` 均已就绪后，系统升级检查才会将其标记为可升级版本。

> **法律文件** 程序更新不会改写历史快照。若需修订，先备份自定义正文，在「法律与合规」保存主体信息，载入并比对最新模板。确认退款期限、折算规则与联系信息，审签通过后以新文档版本发布。

> **关键区分**：历史起点 `v1.1.8` 为 **PG Schema `v8` + ClickHouse 缺 `002`（`http_status`/`outcome` 两列）**；历史起点 `v1.1.9` / `v1.2.0` / `v1.2.2` 为 **PG Schema `v9` + ClickHouse 已含 `002`**；历史起点 `v1.2.3` 为 **PG Schema `v10`（`001`–`010`）**；当前目标版本为 **PG Schema `v15`（`001`–`015`）**。升级时不能只看目标版本号，务必确认 PostgreSQL `goose_db_version` 与 ClickHouse `analytics_events` 两列状态均达标。

---

## 2. 后台「系统升级」页的能力边界（必读！）

打开运营后台「系统设置 → 系统升级」（`/settings/upgrade`）：

![v1.1.4 运营后台系统升级页（Docker 容器部署模式提示与禁用宿主机执行）](../assets/previews/admin-upgrade-docker-1440-light.png)

- **在线执行默认关闭**（`UPGRADE_ALLOW_LIVE_EXEC=false`）：此时页面**仅开放只读检查、上传校验与 Dry-run 演练**，点击演练不会替换任何真实二进制或重启服务，**不能把“点一下按钮就在线升级”误解为默认开启**！
- **Docker 部署模式**（v1.1.4 新增 `deploy_mode: "docker"`）：后台明确识别当前为容器部署，**严禁调用宿主机 `systemctl` 升级助手**，并提示改用宝塔 / 1Panel / Docker Compose CLI 更新。
- **原生部署受控助手**：仅当站长明确在宿主机 `.env` 开启 `UPGRADE_ALLOW_LIVE_EXEC=true` 并正确配置 `UPGRADE_HELPER_CMD` 后，后台才允许触发真实受控升级脚本 `ops/upgrade/linketic-upgrade.sh`（v1.1.4 已彻底脱敏为 `0600` 临时 `PGPASSFILE`，故障路径零 DSN/口令回显）。

---

## 3. 原生安装：旧站（v1.1.3 / v1.1.8 / v1.1.9 / v1.2.0 / v1.2.2）安全升级到修复版

### 步骤 0（旧机必做！）：取得修复后的升级器与 `linketicctl`

`v1.1.3` 旧机可能缺少 `linketicctl`，而 `v1.1.8`–`v1.2.0` 自带的旧升级器存在 `cli-时间戳` 非 UUID、遗漏 ClickHouse `002`、直接覆盖静态目录还原 `127.0.0.1` 及未同步 `manifest.json` 等缺陷。**在执行首次升级前，请先从已校验 `SHA256SUMS` 的目标发行包中只提取新版运维工具：**

```bash
cd /opt/linketic-pkg
mkdir -p /opt/linketic-pkg/stage-tools
tar -xzf <目标原生发行包.tar.gz> --no-same-owner -C /opt/linketic-pkg/stage-tools \
  ops/linketicctl ops/upgrade/linketic-upgrade.sh
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/linketicctl /opt/linketic/ops/linketicctl
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh
sudo ln -sfn /opt/linketic/ops/linketicctl /usr/local/bin/linketicctl
```

### 步骤 1：核对当前运行版本并预检

1. **目标与当前画面**：记录升级前的确切版本和 Schema，作为回滚核对基准。
2. **操作入口**：FinalShell 远端 Linux 终端（身份 `root`/`sudo`）。
3. **独立可复制命令**：

```bash
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo /opt/linketic/ops/linketicctl status
```

   预期输出：JSON 中显示当前运行版本与 Schema（例如 `v1.1.8` 为 `v8`，`v1.1.9`/`v1.2.0`/`v1.2.2` 为 `v9`，`v1.2.3` 为 `v10`），四个 systemd 服务均 `active`。预计耗时：2 秒。

### 步骤 2：上传并校验目标发行包

按 [03 · 下载、验包与上传](03-download-verify-upload.md) 把目标原生发行包与 `SHA256SUMS` 放入 `/opt/linketic-pkg/` 并确认 `sha256sum -c SHA256SUMS` 显示 `OK`。

### 步骤 3：执行原子升级（自动合法 UUID + ClickHouse 002 + 暂存预渲染 + 一致切换）

1. **目标与当前画面**：修复版 `linketicctl` 会自动生成合法 UUIDv4 并在 `upgrade_runs` 预建记录；升级脚本强制先完整备份（含 `db.dump`、`bin/`、`product/`、`static/`、`db/`、`ops/`、`manifest.json` 与 `Caddyfile`），执行 PostgreSQL 增量迁移，调用目标 `linketic-cli ch-migrate` 幂等补齐 ClickHouse `002` 并校验 `http_status`/`outcome` 列类型，再于暂存目录用目标 `linketic-cli` 和既有 `.env` 预渲染三端静态站并校验零本机占位泄露；全部通过后才原子切换二进制、静态站点、受管脚本、`db/` 迁移与 `manifest.json`，重启 4 个服务并校验 `18080–18084` 健康探针与目标版本号。
2. **操作入口**：FinalShell 远端 Linux 终端。
3. **替换值说明**：`<TARGET_PKG>` 替换为目标原生包文件名（例如 `linketic-v1.5.4-linux-amd64.tar.gz`），`<SHA256>` 替换为 `SHA256SUMS` 中该包的完整 64 位哈希。
4. **独立可复制命令**：

```bash
sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/<TARGET_PKG> --sha256 <SHA256>
```

   预期输出：依次打印 `preflight` → `backing_up` → `migrating`（含 `migrate_clickhouse`）→ `swapping`（含 `render_static_stage`）→ `verifying` → `succeeded`，**无需手动传 `--run-id`，全过程日志不含数据库口令或完整 DSN**。预计耗时：30–90 秒。
5. **失败排查与自动回滚**：
   - 若 SHA-256 不匹配、UUID 非法或缺少 `pg_dump`：立即中止，线上旧版本**零改动**，修复后可安全重试。
   - 若 ClickHouse 迁移/列校验（已启用 `CLICKHOUSE_DSN` 时）或暂存静态渲染失败：严禁报告升级成功，线上旧静态站与程序自动保留/回滚。
   - 若迁移/重启/健康探针失败且备份已完成：脚本自动回滚 `bin/`、`product/`、`static/`、`db/`、`ops/` 与 `manifest.json` 并重启校验 `prev_version`。
   - **重要**：若目标包标注 `schema_compatibility: "manual_db_restore_required"`，回滚程序后**绝不会自动用旧 `db.dump` 覆盖新数据库**，终端会打印 `MANUAL_DB_RESTORE_REQUIRED=true`——此时**必须停下来按第 11 章人工核对恢复数据库**！

### 步骤 4：核对 Caddy 模板、服务状态与浏览器缓存

- 若服务器使用原生 Caddy，请核对 `/etc/caddy/Caddyfile` 已包含 `import /etc/caddy/sites-enabled/*.caddy`，并对照新 `/opt/linketic/ops/native/Caddyfile.linketic.template` 同步更新 `/etc/caddy/sites-enabled/linketic.caddy`（接入官网动态 SEO `/_seo/web` 与收录文件、移除 `/auth/*` 误反代以修复 GitHub OAuth 回调），然后执行 `caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`。
- 若 `/etc/systemd/system/linketic-core-api.service` 是旧版生成，请补充 `Environment=WEB_DIST_DIR=/opt/linketic/static/web` 后执行 `sudo systemctl daemon-reload && sudo systemctl restart linketic-core-api`。

```bash
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo /opt/linketic/ops/linketicctl status
sudo /opt/linketic/ops/linketicctl logs core-api
```

   预期输出：目标版本号、`"deploy_mode":"native"`、Schema `v15 / v15`；打开浏览器按 **`Ctrl+Shift+R`** 强制刷新官网、控制台与运营后台。

---

## 4. Docker 安装：从 `v1.1.9` / `v1.2.0` / `v1.2.2`（及 `v1.1.6`–`v1.1.8`）保留数据无痛升级到 `v1.5.4`（及回滚）

> **升级要点**：升级到 `v1.5.4` 时**保留所有数据卷与原有 `.env` 密钥**。从历史起点 `v1.1.9` / `v1.2.0` / `v1.2.2` 升级时，`init` 会自动幂等执行 `010`–`015` 迁移（PG Schema 从 `v9` 升至 `v15`，如需自定义数据分析地图边缘节点名称，可在 `.env` 可选配置 `EDGE_NODE_LABEL` / `EDGE_NODE_LAT` / `EDGE_NODE_LNG`）。若从 `v1.1.6` 及更早版本升级，请同步新版编排、补齐 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT` 并为 `s3.<主域>` 配好 HTTPS 反代。

1. **先备份并用 `verify-backup` 强校验（A1 / R1 门禁）**：
   - 进入原部署目录（如 `/opt/linketic-docker/linux`、`bt` 或 `1panel`）执行 `bash ./docker-ctl.sh backup`（自动识别内置或外接 PostgreSQL，原子发布 `.dump` 与 `.meta.json`），随后运行 `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump` 核验 `.meta.json` 与 SHA-256（摘要不符会在任何目标写入前立即中止）。
   - **升级外接备份来源强校验（R1）**：使用 `--external-backup <已核验.dump>` 时，脚本在改写 `.env` 与启动 `init` 前默认同时核对 `.meta.json` 中的 `mode`、`database`、`source_host`（大小写无关）与 `source_port`（若无法解析 `.env` 目标库则 fail-closed 直接中止，绝不跳过核对）；如因数据库代理别名或迁机导致主机/端口变化，须显式传入 `--allow-source <host:port>`（或环境变量 `ALLOW_BACKUP_SOURCE=<host:port>`）做精确来源映射，或人工复核后显式传入 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`（仍强制核对 `mode`/`database`/`file`/`sha256`）。若外接库由云平台备份且无配套 `.meta.json`，升级时传 `--external-backup <已核验.dump> --sha256 <64位哈希>` 完成独立摘要核验。
   - 确认 `.env`（含 `FIELD_ENCRYPTION_KEY`）已离线加密保存。
2. **上传并导入目标版本资产**（按固定版本标签，**不要用 `latest`**）：
   - 上传 `linketic-v1.5.4-docker-bundle.tar.gz`、`linketic-v1.5.4-docker-images-amd64.tar.gz` 与 `SHA256SUMS` 到 `/opt/linketic-docker/`（1Panel 为 `/opt/linketic-1panel/`），执行 `sha256sum -c --ignore-missing SHA256SUMS` 确认全部 `OK`。
   - 导入新镜像：`docker load -i linketic-v1.5.4-docker-images-amd64.tar.gz`。
   - 解压新 bundle 同步新版 `docker-compose*.yml`、`docker-ctl.sh` 与 `s3.conf` 反代模板（解压包内只有 `.env.example`，**勿覆盖 `.env`**）。
3. **保留密钥并自动补齐 `S3_PUBLIC_HOST` / `S3_PUBLIC_ENDPOINT`**（仅使用内置 MinIO 时执行；外置 R2/AWS S3 跳过）：
   ```bash
   # 在你的部署子目录（linux / bt / 1panel）执行，绝不修改历史密钥：
   DOMAIN="$(grep -E '^WEB_ORIGIN=' .env | tail -n1 | sed -E 's|^WEB_ORIGIN=https?://(www\.)?([^/]+).*|\2|')"
   grep -qE '^S3_PUBLIC_HOST=.+' .env || {
     grep -q '^S3_PUBLIC_HOST=' .env && sed -i -E "s|^S3_PUBLIC_HOST=.*|S3_PUBLIC_HOST=s3.${DOMAIN}|" .env || printf 'S3_PUBLIC_HOST=s3.%s\n' "${DOMAIN}" >> .env
   }
   grep -qE '^S3_PUBLIC_ENDPOINT=.+' .env || {
     grep -q '^S3_PUBLIC_ENDPOINT=' .env && sed -i -E "s|^S3_PUBLIC_ENDPOINT=.*|S3_PUBLIC_ENDPOINT=https://s3.${DOMAIN}|" .env || printf 'S3_PUBLIC_ENDPOINT=https://s3.%s\n' "${DOMAIN}" >> .env
   }
   bash ./docker-ctl.sh check
   ```
4. **绑定 `s3.<主域>` DNS 与 HTTPS 反代**：
   - 在 DNS 为 `s3.<主域>` 添加指向本机的 A 记录；
   - **宝塔 / 1Panel**：按新版 `bt/nginx/s3.conf` 或 `1panel/openresty/s3.conf` 为 `s3.<主域>` 添加反代站点并申请 HTTPS 证书（确保保留 `Host $host` 与 `client_max_body_size 512m`）；
   - **无面板自带 Caddy 网关**：确认 DNS 生效即可由 Caddy 自动签发证书。
5. **网关模式持久化、旧版 TLS 配置对齐与防误切保护（A2 / R3 / R4 必读）**：
   - 首次以 `USE_GATEWAY=1 bash ./docker-ctl.sh up` 或 `bash ./docker-ctl.sh init-env --domain example.com --gateway tls` 启动后，脚本会自动把 `GATEWAY_MODE=tls` 持久化写入 `.env`（保持 `0600` 权限）；后续在新 SSH 终端直接运行 `bash ./docker-ctl.sh apply-domain`、`upgrade`、`rollback` 时，**自动读取 `.env` 中的 `GATEWAY_MODE=tls` 并叠加 `docker-compose.gateway.yml`，保留 `80/443` 端口与 Caddy 证书卷**。
   - **旧版 TLS 配置对齐标准步骤（R4）**：若你的旧版本当前已以自带 Caddy TLS 网关运行（占 `80/443`），但 `.env` 中尚未写入 `GATEWAY_MODE=tls`（仍为旧默认 `GATEWAY_MODE=internal`），请按以下五步先完成显式对齐再升级：
     1. 核实当前运行容器模式：执行 `docker ps --filter name=gateway` 或 `docker inspect <gateway容器>` 确认当前运行态确实已发布 `80/443`（即 `tls` 模式）；
     2. 备份 `.env`：`cp -p .env .env.bak-gw && chmod 600 .env.bak-gw`；
     3. 仅将 `.env` 中的 `GATEWAY_MODE` 对齐为 `GATEWAY_MODE=tls`（绝不改动其他密钥）；
     4. 运行 `bash ./docker-ctl.sh check`（只读校验，绝不自动改写 `.env`）确认零冲突；
     5. 再执行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.5.4`。
   - **脚本窄范围自动对齐保护（R4）**：仅当运行态为 `tls` **且** 显式传入 `USE_GATEWAY=1` **且** `.env` 为旧默认 `GATEWAY_MODE=internal`（且同目录存在 `docker-compose.gateway.yml`）时，`up` / `apply-domain` / `upgrade` / `rollback` 才会在先创建 `0600` `.env` 备份后自动将 `GATEWAY_MODE` 对齐为 `tls`（若配置校验或重建失败会自动还原 `.env` 备份）；其他任何模式不一致（例如运行 `tls` 未传 `USE_GATEWAY=1` 或误传 `USE_GATEWAY=0`、运行 `internal` 却传 `USE_GATEWAY=1`）一律拦截拒绝！
   - **`restart` 绝不切换网关模式与受控重建入口（R3）**：`bash ./docker-ctl.sh restart` **绝不切换或持久化网关模式**（即使传入 `ALLOW_GATEWAY_MODE_SWITCH=YES` 也会拒绝）；确需刻意切换 `internal` / `tls` 网关模式时，必须执行受控重建 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up` 或 `apply-domain`（重建失败自动还原 `.env` 备份，杜绝配置与运行态分离）。
6. **平滑重建应用容器**（保持项目名 `linketic` 与卷名不变，**切勿加 `-v` 删除卷**）：
   - **宝塔 / 1Panel**：将 `.env` 中 `LINKETIC_IMAGE` 改为 `linketic/linketic:1.5.4`，在原编排项目同步新版 Compose 内容后点击「重新部署 / 更新」。
   - **Linux CLI**：运行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.5.4`（脚本内部先备份并强校验，再更新 `LINKETIC_IMAGE`、等待 `init` 与健康/版本校验）。
7. **升级后核验**：运行 `bash ./docker-ctl.sh status && bash ./docker-ctl.sh version` 确认返回 `1.5.4`；打开控制台测试上传小文件，确认预签名直传 `https://s3.<主域>` 返回 200 且浏览器零 Mixed Content / 零 `SignatureDoesNotMatch`。
8. **失败回滚**：优先切回升级前记录的精确历史镜像标签 `bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>`（例如升级前为 `v1.2.3` 则改回 `linketic/linketic:1.2.3`，升级前为 `v1.2.2` 则改回 `linketic/linketic:1.2.2`，均为历史回滚示例，**绝不清卷**）；`rollback` 仅允许同 Schema 或已验证有方向兼容窗口（`v10 → v9`），若数据库 Schema 低于目标镜像（如 `v9 → v10`、`v0 → v10`）会在切换前拒绝并提示先走 `upgrade` 迁移流程；若涉及超出兼容窗口的高版本 Schema 变更，必须先停写再按第 11 章人工恢复数据库。

---

## 5. `v1.2.3` 站长安全升级至目标修复版与安全回退方案（原生与 Docker 三路线）

> **适用对象**：当前已经在生产或测试服务器稳定运行 **`v1.2.3`（历史起点）** 的站长（覆盖原生 `linketicctl`、Docker 无面板 Linux CLI、宝塔 Docker、1Panel Docker），需要平滑升级到后续目标修复版 `Linketic v1.5.4`（发版至新版本时自动同步为对应版本号），或在异常时安全回退到 **`v1.2.3`** 或 **`v1.2.2`**。

### 5.1 升级前四条铁律

1. **绝不覆盖旧 Release 与旧镜像**：保持历史 Release（`v1.2.3`、`v1.2.2`）和本地旧版镜像不动，仅下载新版本的固定资产与固定镜像标签（目标镜像 `linketic/linketic:1.5.4`，禁用 `latest`）。
2. **先备份并用 `verify-backup` 强校验**：未通过 `verify-backup` 摘要校验的备份不得作为升级保底；同时确认 `.env`（含 `FIELD_ENCRYPTION_KEY`）已离线加密留存。
3. **解压新 bundle 绝不覆盖 `.env`**：Docker 编排包内只含 `.env.example`，严禁把模板覆盖到生产 `.env` 或重新生成密钥。
4. **绝不加 `-v` 删卷**：升级与回退全过程禁止执行 `docker compose down -v` 或清理数据卷。

### 5.2 按三条路线安全升级（保留全部数据与 TLS 证书）

#### 路线 1：Linux 原生（`linketicctl`）

```bash
# 1. 先备份并校验备份目录
sudo /opt/linketic/ops/linketicctl backup
sudo /opt/linketic/ops/linketicctl verify-backup <BACKUP_DIR>

# 2. 上传并校验目标原生包与 SHA256SUMS
cd /opt/linketic-pkg
sha256sum -c --ignore-missing SHA256SUMS

# 3. 提取新版运维脚本（确保升级器同步最新能力）后执行原子升级
mkdir -p /opt/linketic-pkg/stage-tools
tar -xzf linketic-v1.5.4-linux-amd64.tar.gz --no-same-owner -C /opt/linketic-pkg/stage-tools \
  ops/linketicctl ops/upgrade/linketic-upgrade.sh
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/linketicctl /opt/linketic/ops/linketicctl
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh
sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.5.4-linux-amd64.tar.gz --sha256 <SHA256>

# 4. 升级后核验
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo /opt/linketic/ops/linketicctl status
```

#### 路线 2：Docker 无面板 Linux CLI（含自带 Caddy TLS 网关）

```bash
# 1. 先在运行目录备份并用 verify-backup 校验 .meta.json 与 SHA-256
cd /opt/linketic-docker/linux
bash ./docker-ctl.sh backup
bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump

# 2. 上传新版资产至 /opt/linketic-docker/，核对 SHA256SUMS，解压新 bundle（勿覆盖 .env！）并导入新镜像
cd /opt/linketic-docker
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf linketic-v1.5.4-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
docker load -i /opt/linketic-docker/linketic-v1.5.4-docker-images-amd64.tar.gz

# 3. 若当前以旧版自带 Caddy TLS 运行但 .env 仍为旧默认 GATEWAY_MODE=internal，先显式对齐再校验：
cd /opt/linketic-docker/linux
docker ps --filter name=gateway   # 或 docker inspect 核实已发布 80/443（运行态为 tls）
cp -p .env .env.bak-gw && chmod 600 .env.bak-gw
# 仅在确认运行态为 tls 后，将 .env 中的 GATEWAY_MODE 对齐为 GATEWAY_MODE=tls（若已为 tls 则跳过修改）

# 4. 校验无冲突后执行升级（若 .env 已持久化 GATEWAY_MODE=tls，新终端直接运行即自动保留 80/443 与 Caddy 证书卷）
bash ./docker-ctl.sh check
bash ./docker-ctl.sh upgrade linketic/linketic:1.5.4

# 5. 升级后核验
bash ./docker-ctl.sh status && bash ./docker-ctl.sh version
```

> **旧版 TLS 自动对齐保护（R4）**：仅当运行态为 `tls` **且** 显式传入 `USE_GATEWAY=1` **且** `.env` 为旧默认 `GATEWAY_MODE=internal` 时，`up` / `apply-domain` / `upgrade` / `rollback` 才会在备份 `.env` 后自动对齐 `GATEWAY_MODE=tls`（失败自动还原）；其他模式不一致一律拦截，且 `restart` 绝不切换或持久化网关模式。
>
> **外接 PostgreSQL 提示（R1）**：如使用云数据库归档替代内置导出，可传入 `--external-backup ./backups/<已核验归档>.dump`（无 `.meta.json` 补 `--sha256 <64位哈希>`）；脚本默认同时核对 `.meta.json` 中的 `mode` / `database` / `source_host` / `source_port` 与 `sha256`（代理别名或迁机须显式传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`），核验失败将在修改任何配置前中止。

#### 路线 3：Docker 宝塔面板 / 1Panel 面板

1. 在 `/opt/linketic-docker/bt`（宝塔）或 `/opt/linketic-1panel/1panel`（1Panel）执行 `bash ./docker-ctl.sh backup` 与 `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump`。
2. 上传并校验目标版 `linketic-v1.5.4-docker-bundle.tar.gz`、`linketic-v1.5.4-docker-images-amd64.tar.gz` 与 `SHA256SUMS`，执行 `docker load -i ...` 导入目标镜像 `linketic/linketic:1.5.4`，再解压新 bundle 同步编排、反代模板与 `docker-ctl.sh`（**勿覆盖 `.env`**）。
3. 将 `.env` 中的 `LINKETIC_IMAGE` 更新为 `linketic/linketic:1.5.4` 并运行 `bash ./docker-ctl.sh check`。
4. 在宝塔「Docker → 容器编排」或 1Panel「容器 → 编排」进入原 `linketic` 项目（**项目名保持 `linketic` 不变，绝不勾选删除数据卷**），同步新版 Compose 后点击「重新部署 / 更新」，完成后校验 `/api/v1/meta` 返回 `"version":"1.5.4"`。

### 5.3 安全回退到 `v1.2.3` 或 `v1.2.2`（含 R2 有方向 Schema 边界、A3 TLS 严格兼容校验与精确回退命令）

1. **有方向 Schema 兼容性边界（R2，切换前自动检查）**：
   - **允许直接回退（同 Schema 或已验证有方向兼容窗口）**：
     * 同 Schema 修复版互退（例如未来 `v10` 修复版回退到 **`v1.2.3`** 的 Schema `v10`）；
     * **`v10 → v9`**（即从 `v10` 回退到 **`v1.2.2`** 的 Schema `v9`）：属于已验证的安全有方向向后兼容窗口（`010_export_cleanup_and_plan_intents.sql` 仅新增可空/默认值列与独立表 `plan_intents`，不破坏 `v1.2.2` 查询）。
   - **数据库 Schema 低于目标镜像（如 `v9 → v10`、`v0 → v10`）— 切换前直接拒绝**：
     * `docker-ctl.sh rollback` 不会运行 `init` 执行增量迁移；若当前数据库 Schema 低于目标镜像要求，脚本会在改写 `.env` 与重建任何容器前直接中止，并提示先走 `bash ./docker-ctl.sh upgrade <目标镜像>` 迁移流程。
   - **数据库 Schema 高于兼容窗口（如 `v11 → v10`、`v12 → v9`）— 禁止盲目强退，必须先人工恢复数据库**：
     * 若未来版本引入破坏性 DDL 或超出兼容窗口的高版本 Schema，`docker-ctl.sh rollback` 在切换前会自动比对当前 `goose_db_version` 与目标镜像期望 Schema 并直接拒绝中止；原生升级包若标注 `schema_compatibility: "manual_db_restore_required"` 亦会拒绝自动回灌 DB。
     * 遇到此类阻断时，**必须先暂停写入**，再按 [11 · 备份、恢复和迁机](11-backup-restore-migration.md) 对应路线从升级前已校验备份人工恢复数据库，再切回旧版程序。
2. **A3 · TLS 模式下的严格版本兼容探针**：
   - **回退到 `>= v1.2.3`（含 `v1.2.3`）**：TLS 模式继续执行严格探针——校验 `https://<APP_HOST>/_gw/healthz` 返回精确 `200` + `ok` 与 `https://<APP_HOST>/api/v1/meta` 精确目标版本（使用本地自签 CA 时可通过环境变量 `GATEWAY_PROBE_CACERT=/path/to/ca.crt` 校验证书，**严禁使用 `curl -k` / `--insecure` 跳过证书验证**）。
   - **回退到 `< v1.2.3`（例如 `v1.2.2`，其旧版网关无 `/_gw/healthz` 精确 `ok` 且会返回 308/HTML）**：`docker-ctl.sh rollback` **绝不把 HTML 200 误判为成功**，而是自动启用旧版专用严格 TLS 核验：
     1. 严格 TLS 校验证书访问 `https://<APP_HOST>/api/v1/meta` → 必返 `200`、`application/json`、精确 `"version"` 与 `"deploy_mode":"docker"`；
     2. 严格 TLS 访问 `https://<APP_HOST>/runtime-config.js` → 必返 `200` 且包含 `window.__LINKETIC_CONFIG__` 与预期 `appOrigin`；
     3. 严格 TLS 访问 `https://<SHORT_HOST>/_probe_not_found_linketic` → 非 5xx（确认边缘路由经 Caddy 正常）；
     4. 核对 `core-api` / `edge-router` / `worker` / `analytics-worker` 全部处于 `running` / `healthy`。
3. **网关模式保留、受控切换与绝不删卷**：
   - TLS 站长在新终端直接执行回退命令时，脚本自动读取 `.env` 中的 `GATEWAY_MODE=tls`，保留 `80/443` 端口绑定与 Caddy 证书卷；若运行态与 `.env`/参数冲突会被拦截，`restart` 绝不切换或持久化网关模式，确需刻意切换必须执行 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up` 或 `apply-domain` 受控重建（失败自动还原 `.env` 备份）。
   - **全过程绝不加 `-v` 删卷！**
4. **回退执行命令（优先使用升级前记录的精确镜像标签；示范命令与目标版本 100% 一致）**：
   - **Docker 无面板 Linux CLI**：先确认本机已留存升级前的精确镜像（`docker images | grep linketic`），优先使用升级前记录的精确历史镜像标签；当明确示范回退到 **`v1.2.3`**（`linketic/linketic:1.2.3`，历史回滚示例）或 **`v1.2.2`**（`linketic/linketic:1.2.2`，历史回滚示例）时，分别执行对应精确命令：
     ```bash
     # 优先使用升级前记录的精确历史镜像标签（绝不加 -v 删卷）
     bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>

     # 历史回滚示例（按目标版本精确复制对应命令，绝不加 -v 删卷）：
     # - 回退至 Schema v10 对应历史版本：
     bash ./docker-ctl.sh rollback linketic/linketic:1.2.3
     # - 回退至已验证向后兼容窗口（v10 → v9）的 Schema v9 对应历史版本：
     bash ./docker-ctl.sh rollback linketic/linketic:1.2.2
     ```
   - **Docker 宝塔 / 1Panel**：将 `.env` 中 `LINKETIC_IMAGE` 改回升级前记录的历史镜像标签（`<升级前记录的历史镜像标签>`）——当明确示范回退到 **`v1.2.3`** 时改回 `linketic/linketic:1.2.3`（历史回滚示例，非当前安装目标），当明确示范回退到 **`v1.2.2`** 时改回 `linketic/linketic:1.2.2`（历史回滚示例，非当前安装目标），然后在原 `linketic` 编排项目重新部署（**绝不清卷**）。
   - **Linux 原生**：按第 6 节执行 `sudo /opt/linketic/ops/linketicctl rollback <升级前BACKUP_DIR>`。

---

## 6. 手工回滚原生版本到上一个快照

```bash
# 查看可用备份目录
ls -lt /opt/linketic/backups/
# 把 <BAK_DIR> 替换为要回滚的备份快照目录
sudo /opt/linketic/ops/linketicctl rollback <BAK_DIR>
```

   回滚结束后再次核对 `/api/v1/meta`、短链跳转与后台登录是否恢复正常。
