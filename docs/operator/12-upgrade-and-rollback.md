# 12 · 升级与回滚

> **适用版本**：Linketic v1.1.3（原生）→ v1.1.4，以及 v1.1.4 后续版本更新  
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

| 当前版本 | 目标版本 | Schema 变化 | 推荐升级方式 | 能否自动回滚 |
| --- | --- | --- | --- | --- |
| 原生 `v1.1.3` | 原生 `v1.1.4` | `v7` → **`v8`**（新增 `008_privacy_exports.sql`，向后兼容） | 命令行 `linketicctl upgrade` | 程序自动回滚；不兼容标记则提示人工恢复 DB |
| Docker `v1.1.4` | 后续 Docker 版本 | 按新包 `manifest.json` 核对 | 宝塔 / 1Panel / `docker-ctl.sh upgrade` | 切回旧镜像标签；**绝不清卷** |

---

## 2. 后台「系统升级」页的能力边界（必读！）

打开运营后台「系统设置 → 系统升级」（`/settings/upgrade`）：

![v1.1.4 运营后台系统升级页（Docker 容器部署模式提示与禁用宿主机执行）](../../artifacts/audit/v114-fe-verify/admin-upgrade-docker-1440-light.png)

- **在线执行默认关闭**（`UPGRADE_ALLOW_LIVE_EXEC=false`）：此时页面**仅开放只读检查、上传校验与 Dry-run 演练**，点击演练不会替换任何真实二进制或重启服务，**不能把“点一下按钮就在线升级”误解为默认开启**！
- **Docker 部署模式**（v1.1.4 新增 `deploy_mode: "docker"`）：后台明确识别当前为容器部署，**严禁调用宿主机 `systemctl` 升级助手**，并提示改用宝塔 / 1Panel / Docker Compose CLI 更新。
- **原生部署受控助手**：仅当站长明确在宿主机 `.env` 开启 `UPGRADE_ALLOW_LIVE_EXEC=true` 并正确配置 `UPGRADE_HELPER_CMD` 后，后台才允许触发真实受控升级脚本 `ops/upgrade/linketic-upgrade.sh`（v1.1.4 已彻底脱敏为 `0600` 临时 `PGPASSFILE`，故障路径零 DSN/口令回显）。

---

## 3. 原生安装：从 v1.1.3 命令行升级到 v1.1.4（推荐）

### 步骤 1：核对当前运行版本并预检

1. **目标与当前画面**：记录升级前的确切版本和 Schema，作为回滚核对基准。
2. **操作入口**：FinalShell 远端 Linux 终端（身份 `root`/`sudo`）。
3. **独立可复制命令**：

```bash
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo linketicctl status
```

   预期输出：JSON 中显示当前 `"version":"1.1.3"`、`expected_schema` / `schema_version` 为 `7`，四个 systemd 服务均 `active`。预计耗时：2 秒。

### 步骤 2：上传并校验 v1.1.4 安装包

按 [03 · 下载、验包与上传](03-download-verify-upload.md) 把 `linketic-v1.1.4-linux-amd64.tar.gz` 与 `SHA256SUMS` 放入 `/opt/linketic-pkg/` 并确认 `sha256sum -c` 显示 `OK`。

### 步骤 3：执行原子升级（自动强制先备份）

1. **目标与当前画面**：升级脚本会先执行完整 `pg_dump` + 程序/静态/Caddyfile 快照与 `backup-manifest.json`，再应用增量 SQL `008_privacy_exports.sql`、原子替换 4 个二进制与静态文件、重启 4 个服务并校验 `18080–18084` 健康探针与目标版本号。
2. **操作入口**：FinalShell 远端 Linux 终端。
3. **替换值说明**：`<SHA256>` 替换为 `SHA256SUMS` 中该包的完整 64 位哈希。
4. **独立可复制命令**：

```bash
sudo linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.1.4-linux-amd64.tar.gz --sha256 <SHA256>
```

   预期输出：依次打印 `preflight` → `backing_up` → `migrating` → `swapping` → `verifying` → `succeeded`，**全过程日志不含数据库口令或完整 DSN**。预计耗时：30–90 秒。
5. **失败排查与自动回滚**：
   - 若 SHA-256 不匹配或缺少 `pg_dump`：立即在 `preflight`/`backup` 阶段中止，线上旧版本**零改动**，修复后可安全重试。
   - 若迁移/重启/健康探针失败且备份已完成：脚本自动将旧二进制与静态文件回滚并重启校验 `prev_version`。
   - **重要**：若目标包标注 `schema_compatibility: "manual_db_restore_required"`，回滚程序后**绝不会自动用旧 `db.dump` 覆盖新数据库**，终端会打印 `MANUAL_DB_RESTORE_REQUIRED=true`——此时**必须停下来人工核对恢复数据库**！

### 步骤 4：升级后核验与浏览器缓存刷新

```bash
curl -fsS http://127.0.0.1:18080/api/v1/meta
sudo linketicctl status
sudo linketicctl logs core-api
```

   预期输出：`"version":"1.1.4"`、`"deploy_mode":"native"`、Schema `v8 / v8`；打开浏览器按 **`Ctrl+Shift+R`** 强制刷新控制台与运营后台，确认隐私导出入口与系统升级页显示正常。

---

## 4. Docker 安装：保留数据升级与回滚

1. **先备份**：`bash ./docker-ctl.sh backup` 并记下备份目录路径。
2. **导入新版本镜像**（按固定版本标签，**不要用 `latest`**）：上传新版本 `docker-bundle` 与 `docker-images-amd64.tar.gz`，执行 `docker load -i <新镜像包>`。
3. **更新镜像标签并重建容器**（保持项目名与卷名不变，仅更新应用服务，**切勿加 `-v` 删除卷**）：
   - **宝塔 / 1Panel**：在原编排项目中修改镜像版本标签后点击「更新/重新部署」。
   - **Linux CLI**：运行 `bash ./docker-ctl.sh upgrade linketic/linketic:<新版本>`（内部保持原 `.env` 与数据卷，先备份后切换 `LINKETIC_IMAGE` 重建并做健康检查）。
4. **失败回滚**：`bash ./docker-ctl.sh rollback linketic/linketic:1.1.4`（切回旧镜像标签重建，**绝不清卷**）；若涉及不兼容 Schema 变更，必须先停写再人工用备份 `db.dump` 恢复。

---

## 5. 手工回滚原生版本到上一个快照

```bash
# 查看可用备份目录
ls -lt /opt/linketic/backups/
# 把 <BAK_DIR> 替换为要回滚的备份快照目录
sudo linketicctl rollback <BAK_DIR>
```

   回滚结束后再次核对 `/api/v1/meta`、短链跳转与后台登录是否恢复正常。
