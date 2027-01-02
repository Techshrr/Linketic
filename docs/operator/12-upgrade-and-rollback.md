# 12 · 升级与回滚

> **适用版本**：Linketic v1.1.3（原生）→ v1.6.7，以及 Docker v1.1.4 / v1.1.6 / v1.1.7 / v1.1.8 / v1.1.9 / v1.2.0 / v1.2.2 → v1.6.7 保留数据升级（含 `v1.2.3` 站长升级至目标修复版及安全回退方案）\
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
| 原生 `v1.1.3`–`v1.1.7`（历史起点） | `Linketic v1.6.7` | 幂等升至 **`v15`**（`001`–`013`） | 缺 `002`（升级器自动幂等补齐 `http_status`/`outcome` 并校验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 程序/站点/清单/`ops`/`db` 自动回滚；不兼容标记则人工恢复 DB |
| 原生 `v1.1.8`（历史起点） | `Linketic v1.6.7` | **`v8` → `v15`**（含 `009`–`015` 迁移） | 仅 `001`（**缺 `002_analytics_status_geo.sql`**，升级器自动补齐并严格校验） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| 原生 `v1.1.9` / `v1.2.0` / `v1.2.2`（历史起点） | `Linketic v1.6.7` | **`v9` → `v15`**（含 `010`–`015` 迁移） | 已执行 `002`（升级器幂等复验列类型） | 先更新过渡工具，再跑 `sudo /opt/linketic/ops/linketicctl upgrade` | 同上 |
| 原生 `v1.2.3`（历史起点） | `Linketic v1.6.7` | **`v10` → `v15`**（无新增迁移时幂等跳过；有新迁移自动补齐） | 已执行 `002`（升级器幂等复验列类型） | 备份并 `verify-backup` → `sudo /opt/linketic/ops/linketicctl upgrade` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.6.6`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 建议升级：补齐短链边缘 UTM 注入与旧缓存定向失效、Webhook 7 类业务事件独立异步投递闭环（默认 `ENABLE_WEBHOOKS=false` 防积压防重开群发）、备用目标 URL 审核闭环及控制台五字段/游标分页；按第 7 节隔离提取备份旧脚本后执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.6.5`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | **强烈建议升级**：全系统审查修复 116 项缺陷并新增 6 条 UTM/Webhook 接口；按第 7 节隔离提取备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` 并执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.6.4`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | **强烈建议升级**：修复 Go `pgxpool` 隐式 4 连接上限；按第 7 节隔离提取备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` 并执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.6.3`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | **强烈建议升级**：本机验包 → 服务器 `verify_one` → 隔离提取并备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` → 站长 SSH 执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.6.0`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 本机验包 → 服务器 `verify_one` → 隔离提取并备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` → 站长 SSH 执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.5.6`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 本机验包 → 服务器 `verify_one` → 隔离提取并备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` → 站长 SSH 执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.5.5`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 本机验包 → 服务器 `verify_one` → 隔离提取并备份旧脚本后更新 `linketicctl` / `linketic-upgrade.sh` → 站长 SSH 执行 `linketicctl upgrade --checksum-file ...` | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.5.4`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 若准备转私有仓库，请按第 7 节离线验包过渡（`linketicctl upgrade --checksum-file ...`） | 同上；快照目录执行 `linketicctl rollback <BACKUP_DIR>` |
| 原生 `v1.5.3`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（升级器幂等复验列类型） | 备份并 `verify-backup` → 按第 7 节或第 3 节升级 | 同上 |
| Docker `v1.6.6`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 建议升级：老 `.env` 无需手改，补齐边缘 UTM 注入与旧缓存定向失效、Webhook 7 类业务事件独立异步投递闭环（默认 `ENABLE_WEBHOOKS=false` 防积压防重开群发）、备用目标 URL 审核及控制台五字段/游标分页；按第 7 节隔离提取备份旧脚本后执行 `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.6.6`）；**绝不加 `-v` 删卷** |
| Docker `v1.6.5`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | **强烈建议升级**：老 `.env` 无需手改，全系统审查修复 116 项缺陷并新增 6 条 UTM/Webhook 接口、加固原生 Caddy 模板与流式镜像 gzip 打包；按第 7 节隔离提取备份旧脚本后执行 `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.6.5`）；**绝不加 `-v` 删卷** |
| Docker `v1.6.4`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | **强烈建议升级**：老 `.env` 无需手改，升级后自动解除 `v1.6.4` 默认性能硬锁并启用 PG 全硬件自适应与 `docker-ctl.sh resources`；按第 7 节隔离提取备份旧脚本后执行 `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.6.4`）；**绝不加 `-v` 删卷** |
| Docker `v1.6.3`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | **强烈建议升级**：老 `.env` 无需手改，自动启用无锁满血自适应与 Caddy SPA 缓存/缺失分片 `404`；按第 7 节隔离提取备份旧脚本后执行 `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.6.3`）；**绝不加 `-v` 删卷** |
| Docker `v1.6.0`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 按第 7 节执行本机验包 → 服务器 `verify_one` → 隔离提取备份旧脚本后安装新版 `docker-ctl.sh` → `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.6.0`）；**绝不加 `-v` 删卷** |
| Docker `v1.5.6`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 按第 7 节执行本机验包 → 服务器 `verify_one` → 隔离提取备份旧脚本后安装新版 `docker-ctl.sh` → `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.5.6`）；**绝不加 `-v` 删卷** |
| Docker `v1.5.5`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 按第 7 节执行本机验包 → 服务器 `verify_one` → 隔离提取备份旧脚本后安装新版 `docker-ctl.sh` → `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.5.5`）；**绝不加 `-v` 删卷** |
| Docker `v1.5.4`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 若准备转私有仓库，请按第 7 节运行 `verify-release-files` 与 `upgrade-local` | 切回升级前记录的历史镜像标签（历史回滚示例：`linketic/linketic:1.5.4`）；**绝不加 `-v` 删卷** |
| Docker `v1.5.3`（历史起点） | `Linketic v1.6.7` | 无新增迁移（Schema 维持 **`v15`**，幂等跳过） | 已执行 `002`（`init` 幂等复验） | 同上或 `docker-ctl.sh upgrade` | 同上 |
| Docker `v1.1.8`（历史起点） | `Linketic v1.6.7` | **`v8` → `v15`**（含 `009`–`015` 迁移） | 缺 `002`（`init` 自动执行并校验列类型） | `docker-ctl.sh upgrade`（外接 PG 可加 `--external-backup`） | 切回旧镜像标签并校验健康与版本；**绝不清卷** |
| Docker `v1.1.9` / `v1.2.0` / `v1.2.2`（历史起点） | `Linketic v1.6.7` | **`v9` → `v15`**（含 `010`–`015` 迁移） | 已执行 `002`（`init` 幂等复验） | 宝塔 / 1Panel / `docker-ctl.sh upgrade` | 同上（支持 TLS 严格兼容回退至 `v1.2.2`） |
| Docker `v1.2.3`（历史起点） | `Linketic v1.6.7` | **`v10` → `v15`**（无新增迁移时幂等跳过；有新迁移自动补齐） | 已执行 `002`（`init` 幂等复验） | 宝塔 / 1Panel / `docker-ctl.sh upgrade`（自动沿用 `.env` 的 `GATEWAY_MODE=tls`） | 切回旧镜像标签并执行 Schema 与健康校验；**绝不加 `-v` 删卷** |

> **转私有仓库（Private）提醒**：计划把 GitHub 仓库转为 Private 前，请务必先阅读本文 **[第 7 节：仓库转为 Private 前准备与 `v1.5.4`（历史起点）首次过渡指南](#7-仓库转为-private-前准备与-v154历史起点首次过渡指南)**，提前离线留存「当前可回滚版本」与 `v1.6.7` 的全套 5 份资产与 `SHA256SUMS`。
>
> **历史版本汇总与本次升级范围（从 `README.md` 收拢）**：从 `v1.6.6` / `v1.6.5` / `v1.6.4` / `v1.6.3` / `v1.6.2` / `v1.6.1` / `v1.6.0` / `v1.5.6` / `v1.5.5` / `v1.5.4` / `v1.5.3` / `v1.5.2` / `v1.5.1` / `v1.5.0` / `v1.4.0` / `v1.3.3` / `v1.3.2` 升至目标版均**无新增数据库迁移**（PostgreSQL Schema 维持 **`v15`**，可保留数据平滑升级）；**建议正在使用 `v1.6.6`（或 `v1.6.1`–`v1.6.5`）的站长升级至 `v1.6.7`**（补齐短链边缘 UTM 五字段注入与旧缓存定向失效、Webhook 七类业务事件独立异步投递闭环、路由预览与备用目标 URL 审核闭环及控制台五字段配置回填与游标分页，同时完整保留 `v1.6.6` 全系统审查 116 项缺陷修复、`v1.6.5` 无锁满血自适应与 `docker-ctl.sh resources` 只读诊断，以及 `v1.6.4` 的后台首刷骨架屏死循环修复、分包循环依赖修复与 Caddy SPA `no-cache` + 缺失 `/assets/*` 返回 `404`）。`v1.3.1` / `v1.3.0` 自动幂等执行 `015_refund_destination_and_idempotency.sql`（`v14 → v15`）；`v1.2.7` 自动按序执行 `014`–`015`（`v13 → v15`）；`v1.2.6`–`v1.1.8` 及更早版本自动补齐 `009`–`015` 与 ClickHouse `002`。升级前请备份数据库、配置、旧运维脚本与当前镜像标签，回退优先使用同 Schema 的升级前镜像；以下 v10、v9 命令仅用于相应旧库，禁止对 v15 直接照抄。若升级自 `v1.6.0` 且浏览器残留旧版 Google One Tap 冷却 Cookie（`lk_onetap_suppress=dismiss`），`v1.6.1` 会自动清理；清一次站点 Cookie 或打开无痕窗口即可立即验证弹窗。
>
> **Docker 默认无锁满血自适应兼容性（老 `.env` 升级无需手改）**：自 `v1.6.5` 起，新版编排默认不设任何容器 `mem_limit`、Go/MinIO `GOMEMLIMIT` 与并发上限或 Redis `--maxmemory`（保留 `appendonly` 与 `noeviction`）；ClickHouse 默认仅关闭 6 张高内存诊断表（显式覆写 `CLICKHOUSE_BACKGROUND_POOL_SIZE` 时自动收敛 `merge_tree` 三项阈值避免拒启）；PostgreSQL 开机实时读取 cgroup 与 `/proc/meminfo` 的真实可用内存和核数自动释放最大性能（无 64G 封顶，默认 `shm_size=256m`），Go 连接池自动按核数放开至 `clamp(NumCPU×8, 32, 256)`。从 `v1.6.4` 升级无需手改老 `.env`；仅在同机混跑多业务需要人工限流时，再参照 `.env.example` 末尾注释显式填写。升级后可运行 `bash ./docker-ctl.sh resources` 只读查看宿主机规格、容器实时占用与 PG 生效参数。

### 1.1 四条升级路径与安全边界对比表

| 升级路径 | 适用平台与默认目录 | 安全边界与后台能力（不放宽权限） | 已验证范围（诚实标注） | 切换命令 | 回滚步骤 |
| --- | --- | --- | --- | --- | --- |
| **原生 SSH（systemd）** | Debian 12/13、Ubuntu 22/24；`/opt/linketic` | 非特权 systemd 服务受 `ProtectSystem=strict` 与 `NoNewPrivileges=true` 保护：**不改为 `root`、不关闭 `ProtectSystem=strict`、不授通用 `sudo`**；默认 `UPGRADE_HELPER_CMD=` 留空且 `UPGRADE_ALLOW_LIVE_EXEC=false`，运营后台显示「仅站长 SSH 命令行」，仅开放查新、验包预检与流程模拟 | 脚本语法、隔离目录模拟与 `tar --help` 分段探测已通过；**真实 systemd 宿主机 VM 在线切换待目标宿主机确认** | 本机验包 → `verify_one` → 隔离提取新版工具并备份旧脚本 → `sudo /opt/linketic/ops/linketicctl upgrade --package ... --checksum-file ... --expected-version 1.6.7 --expected-arch linux/amd64` | `sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>`（若标记 `manual_db_restore_required` 则人工恢复 DB） |
| **宝塔 Docker** | 宝塔面板 + Nginx + Docker；`/opt/linketic-docker/bt` | `deploy_mode: "docker"`，禁用宿主机 `systemctl` 原地升级；仅绑 `127.0.0.1`，不挂载 `docker.sock`；纯离线模式须明确输入高于当前版本的目标版本号 | Compose 编排、反代模板与 `bt` 路径离线命令已校验；**真实宝塔面板 UI 重建待宿主机确认** | 本机验包 → `verify_one` → 隔离提取并备份旧 `bt/docker-ctl.sh` → `bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-docker` | `bash ./docker-ctl.sh rollback <旧镜像标签>`（或在宝塔改回 `LINKETIC_IMAGE` 重部署，**绝不加 `-v` 删卷**） |
| **1Panel Docker** | 1Panel v2 + OpenResty；`/opt/linketic-1panel/1panel`（或 `/opt/linketic-docker/1panel`） | 同上；仅网关接入 `1panel-network`，不挂载 `docker.sock`；纯离线模式须明确输入高于当前版本的目标版本号 | Compose 编排、OpenResty 模板与 `1panel` 路径离线命令已校验；**真实 1Panel 面板 UI 重建待宿主机确认** | 本机验包 → `verify_one` → 隔离提取并备份旧 `1panel/docker-ctl.sh` → `bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-1panel` | `bash ./docker-ctl.sh rollback <旧镜像标签>`（或在 1Panel 改回 `LINKETIC_IMAGE` 重部署，**绝不加 `-v` 删卷**） |
| **无面板 Linux Docker** | Debian/Ubuntu + Docker Engine 24+；`/opt/linketic-docker/linux` | 同上；自动持久化 `GATEWAY_MODE=tls`，`restart` 绝不切换或持久化网关模式；纯离线模式须明确输入高于当前版本的目标版本号 | 隔离 Docker 栈 `verify-release-files` / `upgrade-local` / `rollback` 演练与 `mawk` 兼容已校验（真实公网域名证书签发视环境确认） | 本机验包 → `verify_one` → 隔离提取并备份旧 `linux/docker-ctl.sh` → `bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-docker` | `bash ./docker-ctl.sh rollback <旧镜像标签>`（含 Schema 有方向兼容窗口校验，**绝不加 `-v` 删卷**） |
>
> **发行制品回读校验**：正式打包与发版核验阶段使用 `scripts/verify-release-artifacts.mjs` 以及 `scripts/sync-changelog-release.mjs`（支持 `--check-archive`、`--check-image`、`--check-url`）回读校验归档包、Docker 镜像与官网更新日志一致性；只有全部资产与 `SHA256SUMS` 均已就绪后，系统升级检查才会将其标记为可升级版本。

> **法律文件** 程序更新不会改写历史快照。若需修订，先备份自定义正文，在「法律与合规」保存主体信息，载入并比对最新模板。确认退款期限、折算规则与联系信息，审签通过后以新文档版本发布。

> **关键区分**：历史起点 `v1.1.8` 为 **PG Schema `v8` + ClickHouse 缺 `002`（`http_status`/`outcome` 两列）**；历史起点 `v1.1.9` / `v1.2.0` / `v1.2.2` 为 **PG Schema `v9` + ClickHouse 已含 `002`**；历史起点 `v1.2.3` 为 **PG Schema `v10`（`001`–`010`）**；当前目标版本为 **PG Schema `v15`（`001`–`015`）**。升级时不能只看目标版本号，务必确认 PostgreSQL `goose_db_version` 与 ClickHouse `analytics_events` 两列状态均达标。

---

## 2. 后台「系统升级」页的能力边界（必读！）

打开运营后台「系统设置 → 系统升级」（`/settings/upgrade`）：

![v1.1.4 运营后台系统升级页（Docker 容器部署模式提示与禁用宿主机执行）](../assets/previews/admin-upgrade-docker-1440-light.png)

- **在线执行默认关闭与原生 systemd 沙箱边界**：默认安装保持 `UPGRADE_ALLOW_LIVE_EXEC=false` 且 **`UPGRADE_HELPER_CMD=` 留空**（不改为 `root`、不关闭 `ProtectSystem=strict` / `NoNewPrivileges=true`、不授通用 `sudo`）。后台会真实探测服务运行身份、沙箱与挂载可写性；原生环境默认显示**「仅站长 SSH 命令行」**并禁用真实升级与回滚按钮，**仅开放只读检查、下载并验包预检（不切换）、上传校验与流程模拟（Dry-run）演练**；流程模拟不会验证真实下载/验包，也不会替换任何真实二进制或重启服务，真实升级与回滚请通过站长 SSH 执行 `sudo /opt/linketic/ops/linketicctl upgrade` / `rollback`。
- **4 种升级源模式与纯离线目标版本要求**：后台支持 `github_public`（公开 GitHub Releases）、`github_private`（私有 GitHub Releases，仅服务端配置只读 `Contents: Read` 令牌，绝不回显给浏览器或写入任何命令/日志）、`custom_feed`（自定义 HTTPS 发布源，独立令牌与 GitHub 令牌彻底隔离）及 `offline`（仅离线升级，不联网检查且绝不误报“已是最新”）。**纯 `offline` 模式下必须明确输入严格高于当前运行版本的目标 SemVer 版本号，严禁回退当前版本或生成占位符；切换来源、仓库或自定义源地址时会立即清空过期检查结果；若目标版本低于当前版本（降级），严禁走升级命令，必须改走独立回滚流程**。
- **Docker 部署模式**（v1.1.4 新增 `deploy_mode: "docker"`）：后台明确识别当前为容器部署，**严禁调用宿主机 `systemctl` 升级助手**，并提示改用宝塔 / 1Panel / Docker Compose CLI（按过渡顺序提取并备份新版 `docker-ctl.sh` 后执行 `verify-release-files` 与 `upgrade-local`）更新。
- **只读概览与首次预检磁盘挂载根保护**：升级概览接口严格保持只读，**绝不创建任何目录**；若升级目录尚未初始化或磁盘余量不可读，页面中性显示「**未知（待预检）**」（`disk_free_bytes: -1`、`disk_free_status: "unknown"`，绝不误显 `0 GB` 或绿色正常）。点击「一键体检」执行预检时，若目标叶子目录缺失，后端会**先检查预期父目录（挂载根）是否存在且可访问**——若父目录缺失则禁止自动 `mkdir` 落盘到系统分区，直接将 `disk` 记为 `fail` 并附中文说明；仅父目录存在时才创建叶子目录（`0700`）并探测剩余空间（门槛 512 MB）。
- **自定义外部执行器边界**：仅当站长自行部署并验证了独立受控执行器（非当前非特权 Web 服务同 cgroup 自执行 `linketic-upgrade.sh`）且显式配置 `UPGRADE_HELPER_CMD`、`UPGRADE_ALLOW_LIVE_EXEC=true` 时，后端才按条件放行后台执行；直接指向 `ops/upgrade/linketic-upgrade.sh` 在受沙箱保护的 systemd 服务内一律 fail-closed 拦截。

---

## 3. 原生安装：旧站（v1.1.3 / v1.1.8 / v1.1.9 / v1.2.0 / v1.2.2）安全升级到修复版

### 步骤 0（旧机必做！）：取得修复后的升级器与 `linketicctl`

`v1.1.3` 旧机可能缺少 `linketicctl`，而 `v1.1.8`–`v1.2.0` 自带的旧升级器存在 `cli-时间戳` 非 UUID、遗漏 ClickHouse `002`、直接覆盖静态目录还原 `127.0.0.1` 及未同步 `manifest.json` 等缺陷。**在执行首次升级前，避免要求旧脚本先校验新版包：请先完成本机验包与服务器 `verify_one`，再从已校验 `SHA256SUMS` 的目标发行包隔离提取新版运维工具，先备份旧脚本再覆盖安装：**

```bash
cd /opt/linketic-pkg
mkdir -p /opt/linketic-pkg/stage-tools
tar -xzf <目标原生发行包.tar.gz> --no-same-owner -C /opt/linketic-pkg/stage-tools \
  ops/linketicctl ops/upgrade/linketic-upgrade.sh
[ -f /opt/linketic/ops/linketicctl ] && sudo cp -p /opt/linketic/ops/linketicctl /opt/linketic/ops/linketicctl.bak
[ -f /opt/linketic/ops/upgrade/linketic-upgrade.sh ] && sudo cp -p /opt/linketic/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh.bak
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
3. **替换值说明**：`<TARGET_PKG>` 替换为目标原生包文件名（例如 `linketic-v1.6.7-linux-amd64.tar.gz`），`<SHA256>` 替换为 `SHA256SUMS` 中该包的完整 64 位哈希。
4. **独立可复制命令**：

```bash
# 推荐：直接传入 SHA256SUMS 做严格单条匹配校验，并锁定目标版本与架构（同时兼容 --sha256 <SHA256>）
sudo /opt/linketic/ops/linketicctl upgrade \
  --package /opt/linketic-pkg/<TARGET_PKG> \
  --checksum-file /opt/linketic-pkg/SHA256SUMS \
  --expected-version 1.6.7 \
  --expected-arch linux/amd64
```

   - **运行位置**：Linux 原生服务器 SSH｜**成功特征**：依次打印 `preflight` → `backing_up` → `migrating` → `swapping` → `verifying` → `succeeded`｜**失败处理**：校验或 `pg_dump` 失败即中止不改线上；触发 `MANUAL_DB_RESTORE_REQUIRED=true` 则按第 11 章人工恢复 DB｜**数据风险**：升级前强制完整备份，严禁手动清空数据目录。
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

## 4. Docker 安装：从 `v1.1.9` / `v1.2.0` / `v1.2.2`（及 `v1.1.6`–`v1.1.8`）保留数据无痛升级到 `v1.6.7`（及回滚）

> **升级要点**：升级到 `v1.6.7` 时**保留所有数据卷与原有 `.env` 密钥**。从历史起点 `v1.1.9` / `v1.2.0` / `v1.2.2` 升级时，`init` 会自动幂等执行 `010`–`015` 迁移（PG Schema 从 `v9` 升至 `v15`，如需自定义数据分析地图边缘节点名称，可在 `.env` 可选配置 `EDGE_NODE_LABEL` / `EDGE_NODE_LAT` / `EDGE_NODE_LNG`）。若从 `v1.1.6` 及更早版本升级，请同步新版编排、补齐 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT` 并为 `s3.<主域>` 配好 HTTPS 反代。

1. **先备份并用 `verify-backup` 强校验（A1 / R1 门禁）**：
   - 进入原部署目录（如 `/opt/linketic-docker/linux`、`bt` 或 `1panel`）执行 `bash ./docker-ctl.sh backup`（自动识别内置或外接 PostgreSQL，原子发布 `.dump` 与 `.meta.json`），随后运行 `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump` 核验 `.meta.json` 与 SHA-256（摘要不符会在任何目标写入前立即中止）。
   - **升级外接备份来源强校验（R1）**：使用 `--external-backup <已核验.dump>` 时，脚本在改写 `.env` 与启动 `init` 前默认同时核对 `.meta.json` 中的 `mode`、`database`、`source_host`（大小写无关）与 `source_port`（若无法解析 `.env` 目标库则 fail-closed 直接中止，绝不跳过核对）；如因数据库代理别名或迁机导致主机/端口变化，须显式传入 `--allow-source <host:port>`（或环境变量 `ALLOW_BACKUP_SOURCE=<host:port>`）做精确来源映射，或人工复核后显式传入 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`（仍强制核对 `mode`/`database`/`file`/`sha256`）。若外接库由云平台备份且无配套 `.meta.json`，升级时传 `--external-backup <已核验.dump> --sha256 <64位哈希>` 完成独立摘要核验。
   - 确认 `.env`（含 `FIELD_ENCRYPTION_KEY`）已离线加密保存。
2. **上传并导入目标版本资产**（按固定版本标签，**不要用 `latest`**）：
   - 上传 `linketic-v1.6.7-docker-bundle.tar.gz`、`linketic-v1.6.7-docker-images-amd64.tar.gz` 与 `SHA256SUMS` 到 `/opt/linketic-docker/`（1Panel 为 `/opt/linketic-1panel/`），按 [03 · 下载、验包与上传](03-download-verify-upload.md) 运行严格单条匹配校验确认双文件均 `OK`（严禁使用跳过缺失条目的校验参数）；解压新 bundle（**勿覆盖 `.env`**）后亦可直接运行 `bash ./docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-docker` 做完整性与安全复核。
   - 导入新镜像：`docker load -i linketic-v1.6.7-docker-images-amd64.tar.gz`。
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
     5. 再执行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.6.7`。
   - **脚本窄范围自动对齐保护（R4）**：仅当运行态为 `tls` **且** 显式传入 `USE_GATEWAY=1` **且** `.env` 为旧默认 `GATEWAY_MODE=internal`（且同目录存在 `docker-compose.gateway.yml`）时，`up` / `apply-domain` / `upgrade` / `rollback` 才会在先创建 `0600` `.env` 备份后自动将 `GATEWAY_MODE` 对齐为 `tls`（若配置校验或重建失败会自动还原 `.env` 备份）；其他任何模式不一致（例如运行 `tls` 未传 `USE_GATEWAY=1` 或误传 `USE_GATEWAY=0`、运行 `internal` 却传 `USE_GATEWAY=1`）一律拦截拒绝！
   - **`restart` 绝不切换网关模式与受控重建入口（R3）**：`bash ./docker-ctl.sh restart` **绝不切换或持久化网关模式**（即使传入 `ALLOW_GATEWAY_MODE_SWITCH=YES` 也会拒绝）；确需刻意切换 `internal` / `tls` 网关模式时，必须执行受控重建 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=<0|1> bash ./docker-ctl.sh up` 或 `apply-domain`（重建失败自动还原 `.env` 备份，杜绝配置与运行态分离）。
6. **平滑重建应用容器**（保持项目名 `linketic` 与卷名不变，**切勿加 `-v` 删除卷**）：
   - **宝塔 / 1Panel**：将 `.env` 中 `LINKETIC_IMAGE` 改为 `linketic/linketic:1.6.7`，在原编排项目同步新版 Compose 内容后点击「重新部署 / 更新」。
   - **Linux CLI**：运行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.6.7`（脚本内部先备份并强校验，再更新 `LINKETIC_IMAGE`、等待 `init` 与健康/版本校验）。
7. **升级后核验**：运行 `bash ./docker-ctl.sh status && bash ./docker-ctl.sh version` 确认返回 `1.6.7`；打开控制台测试上传小文件，确认预签名直传 `https://s3.<主域>` 返回 200 且浏览器零 Mixed Content / 零 `SignatureDoesNotMatch`。
8. **失败回滚**：优先切回升级前记录的精确历史镜像标签 `bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>`（例如升级前为 `v1.2.3` 则改回 `linketic/linketic:1.2.3`，升级前为 `v1.2.2` 则改回 `linketic/linketic:1.2.2`，均为历史回滚示例，**绝不清卷**）；`rollback` 仅允许同 Schema 或已验证有方向兼容窗口（`v10 → v9`），若数据库 Schema 低于目标镜像（如 `v9 → v10`、`v0 → v10`）会在切换前拒绝并提示先走 `upgrade` 迁移流程；若涉及超出兼容窗口的高版本 Schema 变更，必须先停写再按第 11 章人工恢复数据库。

---

## 5. `v1.2.3` 站长安全升级至目标修复版与安全回退方案（原生与 Docker 三路线）

> **适用对象**：当前已经在生产或测试服务器稳定运行 **`v1.2.3`（历史起点）** 的站长（覆盖原生 `linketicctl`、Docker 无面板 Linux CLI、宝塔 Docker、1Panel Docker），需要平滑升级到后续目标修复版 `Linketic v1.6.7`（发版至新版本时自动同步为对应版本号），或在异常时安全回退到 **`v1.2.3`** 或 **`v1.2.2`**。

### 5.1 升级前四条铁律

1. **绝不覆盖旧 Release 与旧镜像**：保持历史 Release（`v1.2.3`、`v1.2.2`）和本地旧版镜像不动，仅下载新版本的固定资产与固定镜像标签（目标镜像 `linketic/linketic:1.6.7`，禁用 `latest`）。
2. **先备份并用 `verify-backup` 强校验**：未通过 `verify-backup` 摘要校验的备份不得作为升级保底；同时确认 `.env`（含 `FIELD_ENCRYPTION_KEY`）已离线加密留存。
3. **解压新 bundle 绝不覆盖 `.env`**：Docker 编排包内只含 `.env.example`，严禁把模板覆盖到生产 `.env` 或重新生成密钥。
4. **绝不加 `-v` 删卷**：升级与回退全过程禁止执行 `docker compose down -v` 或清理数据卷。

### 5.2 按三条路线安全升级（保留全部数据与 TLS 证书）

#### 路线 1：Linux 原生（`linketicctl`）

```bash
# 1. 先备份并校验备份目录
sudo /opt/linketic/ops/linketicctl backup
sudo /opt/linketic/ops/linketicctl verify-backup <BACKUP_DIR>

# 2. 上传并严格单条匹配校验目标原生包与 SHA256SUMS（严禁使用跳过缺失条目的校验参数）
cd /opt/linketic-pkg
verify_one() {
  local target="$1" sums="SHA256SUMS" expected actual
  [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
  expected="$(awk -v t="$target" '
    { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
      if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
      h = tolower($1); if (length(h) != 64) { bad=1; next }
      rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
      if (rest == t) { c++; print h }
    } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
  actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
  [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
  echo "$target: OK"
}
verify_one linketic-v1.6.7-linux-amd64.tar.gz

# 3. 提取新版运维脚本（确保升级器同步最新能力）后执行原子升级
mkdir -p /opt/linketic-pkg/stage-tools
tar -xzf linketic-v1.6.7-linux-amd64.tar.gz --no-same-owner -C /opt/linketic-pkg/stage-tools \
  ops/linketicctl ops/upgrade/linketic-upgrade.sh
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/linketicctl /opt/linketic/ops/linketicctl
sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh
sudo /opt/linketic/ops/linketicctl upgrade \
  --package /opt/linketic-pkg/linketic-v1.6.7-linux-amd64.tar.gz \
  --checksum-file /opt/linketic-pkg/SHA256SUMS \
  --expected-version 1.6.7 \
  --expected-arch linux/amd64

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

# 2. 上传新版资产至 /opt/linketic-docker/，严格校验双文件（严禁使用跳过缺失条目的校验参数），解压新 bundle（勿覆盖 .env！）并导入新镜像
cd /opt/linketic-docker
verify_one() {
  local target="$1" sums="SHA256SUMS" expected actual
  [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
  expected="$(awk -v t="$target" '
    { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
      if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
      h = tolower($1); if (length(h) != 64) { bad=1; next }
      rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
      if (rest == t) { c++; print h }
    } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
  actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
  [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
  echo "$target: OK"
}
verify_one linketic-v1.6.7-docker-bundle.tar.gz
verify_one linketic-v1.6.7-docker-images-amd64.tar.gz
tar -xzf linketic-v1.6.7-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker
bash /opt/linketic-docker/linux/docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-docker
docker load -i /opt/linketic-docker/linketic-v1.6.7-docker-images-amd64.tar.gz

# 3. 若当前以旧版自带 Caddy TLS 运行但 .env 仍为旧默认 GATEWAY_MODE=internal，先显式对齐再校验：
cd /opt/linketic-docker/linux
docker ps --filter name=gateway   # 或 docker inspect 核实已发布 80/443（运行态为 tls）
cp -p .env .env.bak-gw && chmod 600 .env.bak-gw
# 仅在确认运行态为 tls 后，将 .env 中的 GATEWAY_MODE 对齐为 GATEWAY_MODE=tls（若已为 tls 则跳过修改）

# 4. 校验无冲突后执行升级（若 .env 已持久化 GATEWAY_MODE=tls，新终端直接运行即自动保留 80/443 与 Caddy 证书卷）
bash ./docker-ctl.sh check
bash ./docker-ctl.sh upgrade linketic/linketic:1.6.7

# 5. 升级后核验
bash ./docker-ctl.sh status && bash ./docker-ctl.sh version
```

> **旧版 TLS 自动对齐保护（R4）**：仅当运行态为 `tls` **且** 显式传入 `USE_GATEWAY=1` **且** `.env` 为旧默认 `GATEWAY_MODE=internal` 时，`up` / `apply-domain` / `upgrade` / `rollback` 才会在备份 `.env` 后自动对齐 `GATEWAY_MODE=tls`（失败自动还原）；其他模式不一致一律拦截，且 `restart` 绝不切换或持久化网关模式。
>
> **外接 PostgreSQL 提示（R1）**：如使用云数据库归档替代内置导出，可传入 `--external-backup ./backups/<已核验归档>.dump`（无 `.meta.json` 补 `--sha256 <64位哈希>`）；脚本默认同时核对 `.meta.json` 中的 `mode` / `database` / `source_host` / `source_port` 与 `sha256`（代理别名或迁机须显式传 `--allow-source <host:port>` 或 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`），核验失败将在修改任何配置前中止。

#### 路线 3：Docker 宝塔面板 / 1Panel 面板

1. 在 `/opt/linketic-docker/bt`（宝塔）或 `/opt/linketic-1panel/1panel`（1Panel）执行 `bash ./docker-ctl.sh backup` 与 `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump`。
2. 上传并校验目标版 `linketic-v1.6.7-docker-bundle.tar.gz`、`linketic-v1.6.7-docker-images-amd64.tar.gz` 与 `SHA256SUMS`，执行 `docker load -i ...` 导入目标镜像 `linketic/linketic:1.6.7`，再解压新 bundle 同步编排、反代模板与 `docker-ctl.sh`（**勿覆盖 `.env`**）。
3. 将 `.env` 中的 `LINKETIC_IMAGE` 更新为 `linketic/linketic:1.6.7` 并运行 `bash ./docker-ctl.sh check`。
4. 在宝塔「Docker → 容器编排」或 1Panel「容器 → 编排」进入原 `linketic` 项目（**项目名保持 `linketic` 不变，绝不勾选删除数据卷**），同步新版 Compose 后点击「重新部署 / 更新」，完成后校验 `/api/v1/meta` 返回 `"version":"1.6.7"`。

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

---

## 7. 仓库转为 Private 前准备与 `v1.5.4`（历史起点）首次过渡指南

> **适用对象**：计划将 GitHub 仓库转为 **Private（私有）** 的管理员，以及当前运行 **`v1.5.4`（历史起点）** 或更早旧版、需要安全过渡到 `Linketic v1.6.7` 的四类部署路线站长。**本节所有命令均禁止使用跳过缺失条目的校验参数，也绝不输出任何明文令牌。**

### 7.1 为什么转私有前必须提前离线留存两套全量资产

在将 GitHub 仓库可见性由 Public 切换为 Private **之前**，务必提前在受控离线介质（加密备份盘或私有对象存储）完整留存以下两套版本的全部 **5 份正式资产**（切勿下载 `Source code (zip/tar.gz)`）：

1. **当前正在运行的可回滚版本**（例如 `v1.5.4`，用于异常时无网络依赖地回退或重建镜像）；
2. **目标过渡版本 `v1.6.7`**（包含 `linketic-v1.6.7-linux-amd64.tar.gz`、`linketic-v1.6.7-docker-bundle.tar.gz`、`linketic-v1.6.7-docker-images-amd64.tar.gz`、`Linketic-v1.6.7-operator-manual-zh.html` 与 `SHA256SUMS`）。

> **关键原因**：转私有后，服务器上的匿名下载请求、未配置令牌的后台检查以及未保存本地镜像的新机器都会立刻失效；提前离线留存双版本全套资产与 `SHA256SUMS`，可确保过渡期间既能严格验包升级，也能随时无损回滚。

### 7.2 为什么 `v1.5.4` 及更早旧版无法在转私有后在线自修

1. **旧版下载命令固定匿名公网地址**：`v1.5.4` 及更早版本生成的 Docker 升级命令依赖匿名 `curl` 访问公开 GitHub Releases URL，仓库转为 Private 后会直接返回 `404`，无法在服务端自行拉取资产。
2. **旧版原生检查缺少资产下载 URL 与可信摘要绑定**：`v1.5.4` 及更早原生后台的 GitHub Release 检查未绑定资产 API 下载地址与来自 `SHA256SUMS` 的可信 64 位摘要，也不支持跨主机重定向时剥离认证头，无法安全完成私有仓库在线下载验包。
3. **旧版文档曾包含跳过缺失条目的校验参数**：在仅下载双文件场景下，该参数会掩盖遗漏下载某个包的风险。`v1.5.5` 已全面改为严格单条匹配校验、`verify-release-files` / `upgrade-local` 及 `linketicctl upgrade --checksum-file`。

因此，从 `v1.5.4`（历史起点）过渡至 `v1.6.7` **必须由站长本机登录 GitHub 手动下载正式资产、严格验包并上传服务器离线执行**（并遵循“本机验包 → 服务器 `verify_one` → 隔离目录提取新版运维工具 → 先备份旧脚本再覆盖安装 → 运行新版脚本”顺序，避免要求旧脚本先校验新版包），升级完成后方可按需在后台启用私有仓库或离线升级源模式。

### 7.3 转私有后后台在线升级的 4 种源模式

完成 `v1.6.7` 过渡升级后，运营后台「系统设置 → 系统升级」提供以下 4 种升级源模式：

| 源模式标识 | 页面名称 | 鉴权与安全边界 | Docker 升级命令行为 |
| --- | --- | --- | --- |
| `github_public` | 公开 GitHub Releases | 无需令牌（仅适用于仓库保持 Public 期间） | 返回公开固定地址下载 + 严格双文件校验命令（`online_public`） |
| `github_private` | 私有 GitHub Releases | **仅限服务端**加密保存最小权限只读令牌（`Contents: Read`）；**绝不回显给浏览器、客户、可复制命令或日志**；跨主机重定向时强制剥离 `Authorization` 头 | 返回仅基于本地已上传文件的离线升级命令（`offline_local`，推荐 `upgrade-local`） |
| `custom_feed` | 自定义 HTTPS 发布源 | 使用独立的自定义源访问令牌（与 GitHub 令牌彻底隔离，仅发往发布源同主机） | 无认证且清单提供明确 HTTPS 下载地址时返回 `custom_feed`；需认证或缺少地址时一律回退 `offline_local` |
| `offline` | 仅离线升级（不联网） | 不发起任何外网请求，**明确提示未联网检查且绝不误报“已是最新”**；**必须明确输入严格高于当前版本的目标版本号，严禁回退当前版本，降级走独立回滚** | 仅当目标版本校验通过时返回 `offline_local` 隔离提取备份新版脚本 + `upgrade-local` 命令；否则禁用复制并展示阻断原因 |

> **重要**：后台真实在线执行仍默认受 `UPGRADE_ALLOW_LIVE_EXEC=false` 保护；「下载并验包预检（不切换）」与「流程模拟（Dry-run）」严格分离，在线真实执行由服务端重新下载并校验 `SHA256SUMS` 与包内 `manifest.json`，绝不信任浏览器端传入的 URL 或摘要。

### 7.4 四条部署路线从 `v1.5.4`（历史起点）首次过渡至 `v1.6.7` 逐步指南

> **通用第 1 步（所有路线相同，在站长本机浏览器完成）**：
> 登录 GitHub → 打开仓库 Releases 页面 → 明确选择固定正式版本 **`v1.6.7`**（**忽略** `Source code (zip)` 与 `Source code (tar.gz)`）→ 下载对应资产：
> - **原生路线**：下载 `linketic-v1.6.7-linux-amd64.tar.gz`、`SHA256SUMS`（建议同时留存 `Linketic-v1.6.7-operator-manual-zh.html`）；
> - **Docker 三路线**：下载 `linketic-v1.6.7-docker-bundle.tar.gz`、`linketic-v1.6.7-docker-images-amd64.tar.gz`、`SHA256SUMS`（建议同时留存 `Linketic-v1.6.7-operator-manual-zh.html`）。

#### 路线 1：Linux 原生 systemd 过渡步骤

1. **Windows 本机严格验包（PowerShell）**：
   ```powershell
   Set-Location "$env:USERPROFILE\Downloads"
   $f = "linketic-v1.6.7-linux-amd64.tar.gz"
   $sumLines = Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() -ne "" }
   $hits = @($sumLines | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?(\./)?$([regex]::Escape($f))$" })
   if ($hits.Count -ne 1) { throw "SHA256SUMS 中 $f 匹配条数异常：$($hits.Count)（必须恰好 1 条）" }
   $expected = ($hits[0] -split '\s+')[0].ToLowerInvariant()
   $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath ".\$f").Hash.ToLowerInvariant()
   if ($actual -ne $expected) { throw "SHA-256 不一致：$f" }
   Write-Host "$f: OK ($actual)"
   ```
2. **上传至独立私有目录 `/opt/linketic-pkg` 并在 Linux 严格复核**：
   ```bash
   sudo mkdir -p /opt/linketic-pkg && sudo chmod 750 /opt/linketic-pkg
   # （此处通过 FinalShell SFTP 上传安装包与 SHA256SUMS 至 /opt/linketic-pkg/）
   cd /opt/linketic-pkg
   verify_one() {
     local target="$1" sums="SHA256SUMS" expected actual
     [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
     expected="$(awk -v t="$target" '
       { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
         if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
         h = tolower($1); if (length(h) != 64) { bad=1; next }
         rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
         if (rest == t) { c++; print h }
       } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
     actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
     [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
     echo "$target: OK"
   }
   verify_one linketic-v1.6.7-linux-amd64.tar.gz
   ```
3. **备份并校验备份目录**：
   ```bash
   sudo /opt/linketic/ops/linketicctl backup
   ls -lt /opt/linketic/backups/ | head -n 5
   sudo /opt/linketic/ops/linketicctl verify-backup <BACKUP_DIR>
   ```
4. **提取新版运维工具并执行严格校验升级**：
   ```bash
   cd /opt/linketic-pkg
   mkdir -p /opt/linketic-pkg/stage-tools
   tar -xzf linketic-v1.6.7-linux-amd64.tar.gz --no-same-owner -C /opt/linketic-pkg/stage-tools \
     ops/linketicctl ops/upgrade/linketic-upgrade.sh
   [ -f /opt/linketic/ops/linketicctl ] && sudo cp -p /opt/linketic/ops/linketicctl /opt/linketic/ops/linketicctl.bak
   [ -f /opt/linketic/ops/upgrade/linketic-upgrade.sh ] && sudo cp -p /opt/linketic/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh.bak
   sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/linketicctl /opt/linketic/ops/linketicctl
   sudo install -m 0755 /opt/linketic-pkg/stage-tools/ops/upgrade/linketic-upgrade.sh /opt/linketic/ops/upgrade/linketic-upgrade.sh
   sudo ln -sfn /opt/linketic/ops/linketicctl /usr/local/bin/linketicctl
   sudo /opt/linketic/ops/linketicctl upgrade \
     --package /opt/linketic-pkg/linketic-v1.6.7-linux-amd64.tar.gz \
     --checksum-file /opt/linketic-pkg/SHA256SUMS \
     --expected-version 1.6.7 \
     --expected-arch linux/amd64
   ```
5. **核验版本、状态与门禁**：
   ```bash
   curl -fsS http://127.0.0.1:18080/api/v1/meta
   sudo /opt/linketic/ops/linketicctl status
   sudo /opt/linketic/ops/linketicctl release-gate --mode installable
   ```
   预期输出：`"version":"1.6.7"`、`"deploy_mode":"native"`、Schema `v15 / v15`，4 个服务均为 `active`。
6. **失败恢复与回滚**：
   ```bash
   # 回滚至升级前已通过 verify-backup 校验的快照目录
   sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>
   ```

#### 路线 2：宝塔面板 + Docker 过渡步骤

1. **Windows 本机严格双文件验包（PowerShell）**：
   ```powershell
   Set-Location "$env:USERPROFILE\Downloads"
   $targets = @(
     "linketic-v1.6.7-docker-bundle.tar.gz",
     "linketic-v1.6.7-docker-images-amd64.tar.gz"
   )
   $sumLines = Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() -ne "" }
   foreach ($f in $targets) {
     $hits = @($sumLines | Where-Object { $_ -match "^([0-9a-fA-F]{64})\s+\*?(\./)?$([regex]::Escape($f))$" })
     if ($hits.Count -ne 1) { throw "SHA256SUMS 中 $f 匹配条数异常：$($hits.Count)（必须恰好 1 条）" }
     $expected = ($hits[0] -split '\s+')[0].ToLowerInvariant()
     $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath ".\$f").Hash.ToLowerInvariant()
     if ($actual -ne $expected) { throw "SHA-256 不一致：$f" }
     Write-Host "$f: OK ($actual)"
   }
   ```
2. **上传至 `/opt/linketic-docker` 并严格复核 + 备份当前库与 `.env`**：
   ```bash
   sudo mkdir -p /opt/linketic-docker && sudo chmod 750 /opt/linketic-docker
   # （通过 FinalShell SFTP 上传双压缩包与 SHA256SUMS 至 /opt/linketic-docker/）
   cd /opt/linketic-docker/bt
   docker images | grep linketic   # 记录升级前精确镜像标签（如 linketic/linketic:1.5.4）
   bash ./docker-ctl.sh backup
   bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump
   cp -p .env .env.bak-v167 && chmod 600 .env.bak-v167
   ```
3. **先验证并安全提取新版 `docker-ctl.sh`（绝不覆盖 `.env`），再执行 `verify-release-files` 与 `upgrade-local`**：
   ```bash
   cd /opt/linketic-docker
   verify_one() {
     local target="$1" sums="SHA256SUMS" expected actual
     [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
     expected="$(awk -v t="$target" '
       { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
         if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
         h = tolower($1); if (length(h) != 64) { bad=1; next }
         rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
         if (rest == t) { c++; print h }
       } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
     actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
     [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
     echo "$target: OK"
   }
   verify_one linketic-v1.6.7-docker-bundle.tar.gz
   verify_one linketic-v1.6.7-docker-images-amd64.tar.gz
   mkdir -p /opt/linketic-docker/stage-v167
   tar -xzf linketic-v1.6.7-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker/stage-v167 bt/docker-ctl.sh
   [ -f /opt/linketic-docker/bt/docker-ctl.sh ] && cp -p /opt/linketic-docker/bt/docker-ctl.sh /opt/linketic-docker/bt/docker-ctl.sh.bak
   install -m 0755 /opt/linketic-docker/stage-v167/bt/docker-ctl.sh /opt/linketic-docker/bt/docker-ctl.sh
   cd /opt/linketic-docker/bt
   bash ./docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-docker
   bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-docker
   ```
   完成后在宝塔「Docker → 容器编排 → `linketic`」刷新确认编排状态正常（**切勿点击删除数据卷**）。
4. **核验版本、状态与门禁**：
   ```bash
   cd /opt/linketic-docker/bt
   bash ./docker-ctl.sh version && bash ./docker-ctl.sh status
   bash ./docker-ctl.sh release-gate --mode installable
   ```
5. **失败恢复与回滚（历史回滚示例，绝不加 `-v` 删卷）**：
   ```bash
   cd /opt/linketic-docker/bt
   bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>
   # 历史回滚示例（仅用于从同 Schema v15 回退至升级前保留的旧镜像）：
   bash ./docker-ctl.sh rollback linketic/linketic:1.5.4
   ```

#### 路线 3：1Panel 面板 + Docker 过渡步骤

1. **Windows 本机严格双文件验包**：同宝塔路线步骤 1。
2. **上传至 `/opt/linketic-1panel`、记录当前镜像、备份并校验**：
   ```bash
   sudo mkdir -p /opt/linketic-1panel && sudo chmod 750 /opt/linketic-1panel
   # （通过 FinalShell SFTP 上传双压缩包与 SHA256SUMS 至 /opt/linketic-1panel/）
   cd /opt/linketic-1panel/1panel
   docker images | grep linketic
   bash ./docker-ctl.sh backup
   bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump
   cp -p .env .env.bak-v167 && chmod 600 .env.bak-v167
   ```
3. **严格复核双文件、更新 `docker-ctl.sh`（绝不覆盖 `.env`），执行 `verify-release-files` 与 `upgrade-local`**：
   ```bash
   cd /opt/linketic-1panel
   verify_one() {
     local target="$1" sums="SHA256SUMS" expected actual
     [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
     expected="$(awk -v t="$target" '
       { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
         if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
         h = tolower($1); if (length(h) != 64) { bad=1; next }
         rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
         if (rest == t) { c++; print h }
       } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
     actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
     [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
     echo "$target: OK"
   }
   verify_one linketic-v1.6.7-docker-bundle.tar.gz
   verify_one linketic-v1.6.7-docker-images-amd64.tar.gz
   mkdir -p /opt/linketic-1panel/stage-v167
   tar -xzf linketic-v1.6.7-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-1panel/stage-v167 1panel/docker-ctl.sh
   [ -f /opt/linketic-1panel/1panel/docker-ctl.sh ] && cp -p /opt/linketic-1panel/1panel/docker-ctl.sh /opt/linketic-1panel/1panel/docker-ctl.sh.bak
   install -m 0755 /opt/linketic-1panel/stage-v167/1panel/docker-ctl.sh /opt/linketic-1panel/1panel/docker-ctl.sh
   cd /opt/linketic-1panel/1panel
   bash ./docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-1panel
   bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-1panel
   ```
   完成后在 1Panel「容器 → 编排 → `linketic`」刷新确认状态正常（保持项目名 `linketic` 不变，严禁勾选删除数据卷）。
4. **核验版本、状态与门禁**：
   ```bash
   cd /opt/linketic-1panel/1panel
   bash ./docker-ctl.sh version && bash ./docker-ctl.sh status
   bash ./docker-ctl.sh release-gate --mode installable
   ```
5. **失败恢复与回滚（历史回滚示例，绝不加 `-v` 删卷）**：
   ```bash
   cd /opt/linketic-1panel/1panel
   bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>
   # 历史回滚示例（仅用于从同 Schema v15 回退至升级前保留的旧镜像）：
   bash ./docker-ctl.sh rollback linketic/linketic:1.5.4
   ```

#### 路线 4：无面板 Linux + Docker Compose 过渡步骤

1. **Windows 本机严格双文件验包**：同宝塔路线步骤 1。
2. **上传至 `/opt/linketic-docker`、记录当前镜像、备份并校验**：
   ```bash
   sudo mkdir -p /opt/linketic-docker && sudo chmod 750 /opt/linketic-docker
   # （通过 FinalShell SFTP 上传双压缩包与 SHA256SUMS 至 /opt/linketic-docker/）
   cd /opt/linketic-docker/linux
   docker images | grep linketic
   bash ./docker-ctl.sh backup
   bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<UTC时间戳>.dump
   cp -p .env .env.bak-v167 && chmod 600 .env.bak-v167
   ```
3. **严格复核双文件、更新 `docker-ctl.sh`（绝不覆盖 `.env`），执行 `verify-release-files` 与 `upgrade-local`**：
   ```bash
   cd /opt/linketic-docker
   verify_one() {
     local target="$1" sums="SHA256SUMS" expected actual
     [ -f "$target" ] && [ -f "$sums" ] || { echo "缺少文件：$target 或 $sums" >&2; return 1; }
     expected="$(awk -v t="$target" '
       { sub(/\r$/, ""); if ($0 ~ /^[[:space:]]*$/) next
         if ($0 !~ /^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?[^[:space:]]+$/) { bad=1; next }
         h = tolower($1); if (length(h) != 64) { bad=1; next }
         rest = $0; sub(/^[0-9a-fA-F]+[[:space:]]+\*?(\.\/)?/, "", rest)
         if (rest == t) { c++; print h }
       } END { if (bad) exit 2; if (c != 1) exit 3 }' "$sums")" || { echo "SHA256SUMS 校验失败（存在畸形行或 $target 非恰好 1 条）" >&2; return 1; }
     actual="$(sha256sum "$target" | awk '{print tolower($1)}')"
     [ "$actual" = "$expected" ] || { echo "SHA-256 不匹配：$target" >&2; return 1; }
     echo "$target: OK"
   }
   verify_one linketic-v1.6.7-docker-bundle.tar.gz
   verify_one linketic-v1.6.7-docker-images-amd64.tar.gz
   mkdir -p /opt/linketic-docker/stage-v167
   tar -xzf linketic-v1.6.7-docker-bundle.tar.gz --no-same-owner -C /opt/linketic-docker/stage-v167 linux/docker-ctl.sh
   [ -f /opt/linketic-docker/linux/docker-ctl.sh ] && cp -p /opt/linketic-docker/linux/docker-ctl.sh /opt/linketic-docker/linux/docker-ctl.sh.bak
   install -m 0755 /opt/linketic-docker/stage-v167/linux/docker-ctl.sh /opt/linketic-docker/linux/docker-ctl.sh
   cd /opt/linketic-docker/linux
   bash ./docker-ctl.sh verify-release-files --version 1.6.7 --dir /opt/linketic-docker
   bash ./docker-ctl.sh upgrade-local --version 1.6.7 --dir /opt/linketic-docker
   ```
   > 提示：若 `.env` 已持久化 `GATEWAY_MODE=tls`，`upgrade-local` 会自动保留 `80/443` 端口绑定与 Caddy 证书卷；若使用外接数据库归档，可附加 `--external-backup <已核验.dump>`（无清单旧档补 `--sha256 <64位哈希>`，代理别名或迁机补 `--allow-source <host:port>`）。
4. **核验版本、状态与门禁**：
   ```bash
   cd /opt/linketic-docker/linux
   bash ./docker-ctl.sh version && bash ./docker-ctl.sh status
   bash ./docker-ctl.sh release-gate --mode installable
   ```
5. **失败恢复与回滚（历史回滚示例，绝不加 `-v` 删卷）**：
   ```bash
   cd /opt/linketic-docker/linux
   bash ./docker-ctl.sh rollback <升级前记录的历史镜像标签>
   # 历史回滚示例（仅用于从同 Schema v15 回退至升级前保留的旧镜像）：
   bash ./docker-ctl.sh rollback linketic/linketic:1.5.4
   ```
