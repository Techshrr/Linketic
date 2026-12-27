# 12 · 升级与回滚

> **适用版本**：Linketic v1.1.3（原生）→ v1.2.3，以及 Docker v1.1.4 / v1.1.6 / v1.1.7 / v1.1.8 / v1.1.9 → v1.2.3 保留数据升级  
> **前提条件**：已完成至少一次可校验的完整备份  
> **操作账号**：SSH `root`/`sudo`（或面板管理员）  
> **目标机器**：现有 Linketic 服务器  
> **是否停机**：原生替换二进制重启服务约 5–15 秒；Docker 滚动重建容器约 15–45 秒  
> **是否产生外部写入**：否  
> **预计耗时**：10–20 分钟（含备份与核验）

> **重要提醒**：
> - **绝对禁止**把「重跑全新安装」「清空数据卷」「`docker system prune --volumes`」当作升级步骤！
> - 原生 **v1.1.3** 升级到 **v1.1.4** 走原生升级路径；Docker 路线为 v1.1.4 新增，如需将旧原生测试服迁入容器，必须先在**隔离副本**验证，严禁直接在原生产/测试服上装面板抢占 `80/443`。

---

## 1. 版本兼容与升级方式对照

| 当前版本 | 目标版本 | PostgreSQL Schema 变化 | ClickHouse 状态 | 推荐升级方式 | 能否自动回滚 |
| --- | --- | --- | --- | --- | --- |
| 原生 `v1.1.3`–`v1.1.7`（历史起点） | `Linketic v1.2.3` | 幂等升至 **`v10`**（`001`–`010`） | 缺 `002`（升级器自动幂等补齐 `http_status`/`outcome` 并校验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 程序/站点/清单/`ops`/`db` 自动回滚；不兼容标记则人工恢复 DB |
| 原生 `v1.1.8`（历史起点） | `Linketic v1.2.3` | **`v8` → `v10`**（含 `009`–`010` 迁移） | 仅 `001`（**缺 `002_analytics_status_geo.sql`**，升级器自动补齐并严格校验） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| 原生 `v1.1.9` / `v1.2.0`（历史起点） | `Linketic v1.2.3` | **`v9` → `v10`**（含 `010` 迁移） | 已执行 `002`（升级器幂等复验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| Docker `v1.1.8`（历史起点） | `Linketic v1.2.3` | **`v8` → `v10`**（含 `009`–`010` 迁移） | 缺 `002`（`init` 自动执行并校验列类型） | `docker-ctl.sh upgrade`（外接 PG 可加 `--external-backup`） | 切回旧镜像标签并校验健康与版本；**绝不清卷** |
| Docker `v1.1.9` / `v1.2.0`（历史起点） | `Linketic v1.2.3` | **`v9` → `v10`**（含 `010` 迁移） | 已执行 `002`（`init` 幂等复验） | 宝塔 / 1Panel / `docker-ctl.sh upgrade` | 同上 |

> **关键区分**：历史起点 `v1.1.8` 为 **PG Schema `v8` + ClickHouse 缺 `002`（`http_status`/`outcome` 两列）**；历史起点 `v1.1.9` 与 `v1.2.0` 为 **PG Schema `v9` + ClickHouse 已含 `002`**；当前目标版本为 **PG Schema `v10`（`001`–`010`）**。升级时不能只看目标版本号，务必确认 PostgreSQL `goose_db_version` 与 ClickHouse `analytics_events` 两列状态均达标。

---

## 2. 后台「系统升级」页的能力边界（必读！）

打开运营后台「系统设置 → 系统升级」（`/settings/upgrade`）：

![v1.1.4 运营后台系统升级页（Docker 容器部署模式提示与禁用宿主机执行）](../assets/previews/admin-upgrade-docker-1440-light.png)

- **在线执行默认关闭**（`UPGRADE_ALLOW_LIVE_EXEC=false`）：此时页面**仅开放只读检查、上传校验与 Dry-run 演练**，点击演练不会替换任何真实二进制或重启服务，**不能把“点一下按钮就在线升级”误解为默认开启**！
- **Docker 部署模式**（v1.1.4 新增 `deploy_mode: "docker"`）：后台明确识别当前为容器部署，**严禁调用宿主机 `systemctl` 升级助手**，并提示改用宝塔 / 1Panel / Docker Compose CLI 更新。
- **原生部署受控助手**：仅当站长明确在宿主机 `.env` 开启 `UPGRADE_ALLOW_LIVE_EXEC=true` 并正确配置 `UPGRADE_HELPER_CMD` 后，后台才允许触发真实受控升级脚本 `ops/upgrade/linketic-upgrade.sh`（v1.1.4 已彻底脱敏为 `0600` 临时 `PGPASSFILE`，故障路径零 DSN/口令回显）。

---

## 3. 原生安装：旧站（v1.1.3 / v1.1.8 / v1.1.9 / v1.2.0）安全升级到修复版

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

   预期输出：JSON 中显示当前运行版本与 Schema（例如 `v1.1.8` 为 `v8`，`v1.1.9`/`v1.2.0` 为 `v9`），四个 systemd 服务均 `active`。预计耗时：2 秒。

### 步骤 2：上传并校验目标发行包

按 [03 · 下载、验包与上传](03-download-verify-upload.md) 把目标原生发行包与 `SHA256SUMS` 放入 `/opt/linketic-pkg/` 并确认 `sha256sum -c SHA256SUMS` 显示 `OK`。

### 步骤 3：执行原子升级（自动合法 UUID + ClickHouse 002 + 暂存预渲染 + 一致切换）

1. **目标与当前画面**：修复版 `linketicctl` 会自动生成合法 UUIDv4 并在 `upgrade_runs` 预建记录；升级脚本强制先完整备份（含 `db.dump`、`bin/`、`product/`、`static/`、`db/`、`ops/`、`manifest.json` 与 `Caddyfile`），执行 PostgreSQL 增量迁移，调用目标 `linketic-cli ch-migrate` 幂等补齐 ClickHouse `002` 并校验 `http_status`/`outcome` 列类型，再于暂存目录用目标 `linketic-cli` 和既有 `.env` 预渲染三端静态站并校验零本机占位泄露；全部通过后才原子切换二进制、静态站点、受管脚本、`db/` 迁移与 `manifest.json`，重启 4 个服务并校验 `18080–18084` 健康探针与目标版本号。
2. **操作入口**：FinalShell 远端 Linux 终端。
3. **替换值说明**：`<TARGET_PKG>` 替换为目标原生包文件名，`<SHA256>` 替换为 `SHA256SUMS` 中该包的完整 64 位哈希。
4. **独立可复制命令**：

```bash
sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/<TARGET_PKG> --sha256 <SHA256>
```

   预期输出：依次打印 `preflight` → `backing_up` → `migrating`（含 `migrate_clickhouse`）→ `swapping`（含 `render_static_stage`）→ `verifying` → `succeeded`，**无需手动传 `--run-id`，全过程日志不含数据库口令或完整 DSN**。预计耗时：30–90 秒。
5. **失败排查与自动回滚**：
   - 若 SHA-256 不匹配、UUID 非法或缺少 `pg_dump`：立即中止，线上旧版本**零改动**，修复后可安全重试。
   - 若 ClickHouse 迁移/列校验（已启用 `CLICKHOUSE_DSN` 时）或暂存静态渲染失败：严禁报告升级成功，线上旧静态站与程序自动保留/回滚。
   - 若迁移/重启/健康探针失败且备份已完成：脚本自动回滚 `bin/`、`product/`、`static/`、`db/`、`ops/` 与 `manifest.json` 并重启校验 `prev_version`。
   - **重要**：若目标包标注 `schema_compatibility: "manual_db_restore_required"`，回滚程序后**绝不会自动用旧 `db.dump` 覆盖新数据库**，终端会打印 `MANUAL_DB_RESTORE_REQUIRED=true`——此时**必须停下来人工核对恢复数据库**！

### 步骤 4：核对 Caddy 模板、服务状态与浏览器缓存

- 若服务器使用原生 Caddy，请核对 `/etc/caddy/Caddyfile` 已包含 `import /etc/caddy/sites-enabled/*.caddy`，并对照新 `/opt/linketic/ops/native/Caddyfile.linketic.template` 同步更新 `/etc/caddy/sites-enabled/linketic.caddy`（接入官网动态 SEO `/_seo/web` 与收录文件、移除 `/auth/*` 误反代以修复 GitHub OAuth 回调），然后执行 `caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`。
- 若 `/etc/systemd/system/linketic-core-api.service` 是旧版生成，请补充 `Environment=WEB_DIST_DIR=/opt/linketic/static/web` 后执行 `sudo systemctl daemon-reload && sudo systemctl restart linketic-core-api`。

```bash
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo /opt/linketic/ops/linketicctl status
sudo /opt/linketic/ops/linketicctl logs core-api
```

   预期输出：目标版本号、`"deploy_mode":"native"`、Schema `v10 / v10`；打开浏览器按 **`Ctrl+Shift+R`** 强制刷新官网、控制台与运营后台。

---

## 4. Docker 安装：从 `v1.1.9`（及 `v1.1.6`–`v1.1.8`）保留数据无痛升级到 `v1.2.3`（及回滚）

> **升级要点**：升级到 `v1.2.3` 时**保留所有数据卷与原有 `.env` 密钥**。从历史起点 `v1.1.9` / `v1.2.0` 升级时，`init` 会自动幂等执行 `010` 迁移（PG Schema 从 `v9` 升至 `v10`，如需自定义数据分析地图边缘节点名称，可在 `.env` 可选配置 `EDGE_NODE_LABEL` / `EDGE_NODE_LAT` / `EDGE_NODE_LNG`）。若从 `v1.1.6` 及更早版本升级，请同步新版编排、补齐 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT` 并为 `s3.<主域>` 配好 HTTPS 反代。

1. **先备份**：进入原部署目录（如 `/opt/linketic-docker/linux`、`bt` 或 `1panel`）执行 `bash ./docker-ctl.sh backup`（自动识别内置或外接 PostgreSQL 并校验非空与 SHA-256），记下备份路径并确认 `.env` 已离线备份。若外接库由云平台备份，升级时可显式传入 `--external-backup <已核验归档路径>`。
2. **上传并导入目标版本资产**（按固定版本标签，**不要用 `latest`**）：
   - 上传 `docker-bundle`、`docker-images-amd64` 与 `SHA256SUMS` 到 `/opt/linketic-docker/`（1Panel 为 `/opt/linketic-1panel/`），执行 `sha256sum -c SHA256SUMS`（仅下部分资产时加 `--ignore-missing`）确认全部 `OK`。
   - 导入新镜像：`docker load -i linketic-v1.2.3-docker-images-amd64.tar.gz`。
   - 解压新 bundle 同步新版 `docker-compose*.yml`、`docker-ctl.sh` 与 `s3.conf` 反代模板（解压包内只有 `.env.example`，**不会覆盖**你现有的 `.env`）。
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
5. **平滑重建应用容器**（保持项目名 `linketic` 与卷名不变，**切勿加 `-v` 删除卷**）：
   - **宝塔 / 1Panel**：将 `.env` 中 `LINKETIC_IMAGE` 改为 `linketic/linketic:1.2.3`，在原编排项目同步新版 Compose 内容后点击「重新部署 / 更新」。
   - **Linux CLI**：运行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.2.3`（自带 Caddy 网关前加 `USE_GATEWAY=1`；脚本内部会先备份再切换 `LINKETIC_IMAGE` 平滑重建并等待健康检查）。
6. **升级后核验**：运行 `bash ./docker-ctl.sh status && bash ./docker-ctl.sh version` 确认返回 `1.2.3`；打开控制台测试上传小文件，确认预签名直传 `https://s3.<主域>` 返回 200 且浏览器零 Mixed Content / 零 `SignatureDoesNotMatch`。
7. **失败回滚**：`bash ./docker-ctl.sh rollback linketic/linketic:1.1.9`（历史回滚示例，非当前安装目标；切回旧镜像标签重建，**绝不清卷**）；若涉及不兼容 Schema 变更，必须先停写再人工用备份 `db.dump` 恢复。

---

## 5. 手工回滚原生版本到上一个快照

```bash
# 查看可用备份目录
ls -lt /opt/linketic/backups/
# 把 <BAK_DIR> 替换为要回滚的备份快照目录
sudo /opt/linketic/ops/linketicctl rollback <BAK_DIR>
```

   回滚结束后再次核对 `/api/v1/meta`、短链跳转与后台登录是否恢复正常。
