# Linketic v1.2.3 复查集中修复、全站 1:1 骨架屏重做与候选版 `v1.2.4` 验收报告

- **报告日期**：2026-12-28
- **基线提交**：`main` / Tag `v1.2.3`（`d21700756f1b39d0a45f741b0b931e506877538f`）
- **修复分支**：`fix/v1.2.3-review-remediation`（合并后按长期分支规则全量清理非 `main` 分支）
- **候选版本**：`1.2.4`（PostgreSQL Schema `v10`，无新增数据库迁移，不改写 `001`–`010` 历史迁移）
- **独立验证结论**：**GO（8/8 PASS，零阻断、零遗留问题）**

> **边界说明**：本轮仅止于推送修复分支、创建面向 `main` 的 PR 并等待标准免费 GitHub Actions CI 全部通过；**未合并 `main`、未创建 Tag/Release、未覆盖历史 Release `v1.2.3`、未部署测试或生产服务器、未真实发信或扣款**。

---

## 一、逐项修复与前后证据矩阵

| 编号 | 级别 | 问题摘要 | 复现前失败证据（TDD 红态） | 修复文件 | 修复后验证证据 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **A1** | P1 | 归档与 `.meta.json` 摘要不匹配仍通过 `verify-backup` 与 `restore` | `test_docker_ctl_a1_a2_a3_b1.mjs` 基线首跑：`verify_backup_artifact` 缺失，调包归档（`SECOND` 替换 `FIRST` 保留原 `.meta.json`）返回 exit 0 放行 | `ops/docker/base/docker-ctl.sh` | 抽取统一 `verify_backup_artifact`；覆盖 `linux`/`bt`/`1panel` 三套派生包实测：调包在 `verify-backup`/`restore`/`upgrade --external-backup` 均中止且空库零写入；损坏/目录/错库名/无清单拒绝；外接库拒自动恢复 | **PASS** |
| **A2** | P1 | 自带 HTTPS 机器新终端换域名可能丢失 `80/443` | 基线 `init-env` 报 `未知参数：--gateway`，缺 `detect_running_gateway_mode`/`resolve_gateway_mode` | `ops/docker/base/docker-ctl.sh`、`ops/docker/base/.env.docker.example` | 持久化 `GATEWAY_MODE=tls` 至 `.env`（`0600`）；新终端清空 `USE_GATEWAY` 后执行 `apply-domain`/`upgrade`/`rollback` 自动叠加 `docker-compose.gateway.yml` 并保留 `80/443` + `caddydata`/`caddyconfig`；冲突拦截并要求 `ALLOW_GATEWAY_MODE_SWITCH=YES`；`bt`/`1panel` 拒 `tls` | **PASS** |
| **A3** | P1 | TLS 模式回退至 `v1.2.2` 时探针协议不兼容 | 基线缺 `semver_lt`/`check_rollback_compatibility`，`wait_stack_ready` 遇自签 CA 报 `curl_rc=60` 且不识别旧版 HTML 200 | `ops/docker/base/docker-ctl.sh`、`ops/docker/base/docker-compose.gateway.yml` | 独立 QA 实跑真镜像闭环（本地 CA + `GATEWAY_PROBE_CACERT`，禁 `-k`）：`1.2.2`（正式 tag 无 `/_gw/healthz` 模板）→ `1.2.4`（`200 ok`）→ `goose_db_version=12` 超窗阻断 → `1.2.1`（`v10→v9` 窗口 + `tls-legacy` 4 项探针）→ `1.2.4` → `1.2.2`；短链 `/qa302` 302、数据卷与 `caddydata` 完好保留 | **PASS** |
| **A4** | P1 | 改成月付或 503 失败后仍可打开旧年付结账链接 | `v123-fe-remediation.mjs` 首跑 A4-1~A4-4 全 FAIL（缺初始/实时报价分离、缺链接分治、缺 Step-Up 改参清理） | `apps/dashboard/src/pages/BillingPage.tsx` | 拆分 `checkoutSession`/`portalLink`/`receiptLink`；定义 `currentSelectionKey`/`checkoutReqSeqRef`；`useLayoutEffect` 改参立即清空旧链接与 `pendingAction`；异步乱序丢弃与 503 零残留；新增实时 `current-checkout-quote`；Playwright A4 4/4 PASS | **PASS** |
| **B1** | P2 | 同秒备份失败会移除上一份有效备份 | 基线同秒第 2 次备份覆盖第 1 份 `.dump`，第 1 份 SHA-256 被破坏（`3ff47b5a...` → `ae758b6a...`） | `ops/docker/base/docker-ctl.sh` | 同目录 `mktemp` 临时文件 + POSIX 硬链接 `ln` 原子无覆盖发布（冲突附加 `-01-$$`）+ 仅清本次 `.tmp`；三套脚本在真 PG 固定同秒连续/并行「成功+成功」「成功+失败」实测第 1 份 SHA-256 100% 不变且零 `.tmp` | **PASS** |
| **B2** | P2 | 已登录用户从「免费注册并继续」进入会丢掉 `plan_intent` | `planIntent.test.ts` 首跑缺 `resolvePostAuthDestination`；`v123-fe-remediation.mjs` B2-1~B2-6 全 FAIL（`/register` 直落 `/` 丢引用） | `apps/dashboard/src/lib/planIntent.ts`、`apps/dashboard/src/pages/AuthPages.tsx`、`apps/dashboard/src/routes.tsx` | 统一纯函数 `resolvePostAuthDestination` 覆盖 `/login`/`/register`/回调/`/`；390×844 禁用双存储下 6 场景（单空间/多空间优先 owner/非 owner/无空间/410 过期/换账号）全 PASS，零自动下单 | **PASS** |
| **B3** | P2 | Docker 迁机手册错误指示 `docker-ctl.sh restore <BACKUP_DIR>` | `test_operator_manual_b3_sync.mjs` 首跑 0 pass / 4 fail，直接从 `v1.2.3` 生成 HTML `sec-ch11` 抓出 `<BACKUP_DIR>` 错误与混写清单 | `docs/operator/11-backup-restore-migration.md`、`docs/operator/12-upgrade-and-rollback.md`、`docs/operator/deploy-linux-docker.md`、`docs/operator/10-maintenance-and-cheatsheet.md`、`docs/operator/cheatsheet.md`、`docs/operator/troubleshooting.md`、`docs/operator/deploy-1panel-docker.md`、`scripts/release-manifest.mjs`、`scripts/build-operator-manual.mjs` | 彻底拆分路线 A（原生）/B（Docker 内置 `.dump` + `.meta.json`）/C（Docker 外接人工 `0600 PGPASSFILE`）；HTML 解析隔离实跑通过（`EXT_DATA_OK`）；新增 `v1.2.3` 升级/回退专节；修复 `build-operator-manual.mjs:173` 全局替换缺陷，抽测 `1.2.5`/`1.2.6` 准确保持历史 `v1.2.3` 为 `v10（001–010）` | **PASS** |
| **骨架屏** | UX | Dashboard/Admin 初始与内页使用旧版假 5 条侧栏+4卡片+4×5表格骨架 | SK-1~SK-4 首跑全 FAIL；对比用户 4 张实拍截图存在严重布局错位 | `packages/ui/src/components/Skeleton.tsx`、`packages/ui/src/styles/components.css`、`packages/ui/src/index.ts`、`apps/dashboard/src/routes.tsx`、`apps/dashboard/src/pages/AnalyticsPage.tsx`、`apps/dashboard/src/components/AnalyticsInsightBoard.tsx`、`apps/dashboard/src/pages/BillingPage.tsx`、`apps/admin/src/routes.tsx`、`apps/admin/src/pages/OverviewPage.tsx`、`apps/admin/src/pages/UpgradeSettingsPage.tsx` | 重做 1:1 Inset Panel `PageSkeleton`（8 变体）+ `KpiStripSkeleton`（4/5 列）+ `AnalyticsStageSkeleton` + `BillingPageSkeleton`；桌面 1440×900 明暗、平板 768×1024（68px 图标侧栏）、移动 390×844（零横向溢出）共 8 张对比截图全部实机验收 PASS | **PASS** |
| **分支规则** | 治理 | 固化长期分支规则（唯一长期分支 `main`、每批合并后清零非 `main` 分支） | `test_operator_manual_b3_sync.mjs` 首跑捕获 `AGENTS.md` 缺少规则 | `AGENTS.md`、`docs/02-delivery.md`、`docs/25-release.md`、`docs/operator/go-live-checklist.md` | 4 份文档全部完整落地 4 条长期分支规则并通过自动化校验 | **PASS** |

---

## 二、执行命令与自动化结果汇总

| 检查项 | 执行命令 | 通过 / 失败 / 跳过 | 备注 |
| --- | --- | --- | --- |
| 套餐意图单测 | `node --experimental-strip-types --test apps/dashboard/src/lib/planIntent.test.ts` | **7 / 0 / 0** | 已加入 CI `frontend` 作业 |
| 手册与分支规则回归 | `node --test tests/release/test_operator_manual_01.mjs tests/release/test_operator_manual_b3_sync.mjs` | **8 / 0 / 0** | 已加入 CI `contracts-and-docs` 作业 |
| Docker 运维脚本回归 | `node --test tests/release/test_docker_ctl_02_03_04.mjs tests/release/test_docker_ctl_a1_a2_a3_b1.mjs` | **11 / 0 / 0** | 内部 `test_docker_ctl_02_03_04` 16/16 + `a1_a2_a3_b1` 10/10 |
| 前端 A4/B2/骨架屏 Playwright | `node tests/e2e/v123-fe-remediation.mjs` | **14 / 0 / 0** | A4 4/4、B2 6/6（390×844 禁存储）、骨架屏 4/4 |
| 契约与静态安全审计 | `node tests/contract/route_parity_check.mjs` / `node tests/security/m0_static_audit.mjs` | **PASS（0 阻断）** | V1 218/218 匹配；20 项既有 warnings 人工核对 |
| 类型检查、Lint 与全量构建 | `pnpm -r --if-present lint && pnpm typecheck && pnpm build` | **PASS** | 5 前端工作区 + Astro 26 页 + 6 Go 二进制 |
| Go 单测（本机无 DB） | `go test ./...` | 非 DB 包全过 / 4 DB 包需 `POSTGRES_DSN` | `messaging`/`moderation`/`privacy`/`staff` 按零 SKIP 策略在 CI 真库跑 `-race` |
| 原生包体检（`qa-release-v124` 复验） | `build-release.ps1 -Version 1.2.4 -IncludeStatic -IncludeManual` | **PASS** | 173 条目，SHA256 `4300d86337f8ce66579375b054f12e45cf9c37cd95d1b270f7fa0174851a9956`，含三端静态资源与手册 |
| 离线手册动态 Schema 复验 | `--version 1.2.5 --schema 11` / `--version 1.2.6 --schema 12` | **PASS** | 历史起点 `v1.2.3` 保持 `v10（001–010）`，目标准确升至 `v11`/`v12` |

> **独立验收拦截并闭环的 2 处真实问题**：
> 1. **P0 打包漏参**：首轮 `build-release.ps1 -Version 1.2.4` 漏传 `-IncludeStatic -IncludeManual` 导致原生包缺少 `static/` 与手册；已重打并更新 `dist/releases/SHA256SUMS`（含 tarball 与手册两行），经 `qa-release-v124` 复验 **PASS**。
> 2. **Minor 正则覆盖**：`scripts/build-operator-manual.mjs:173` 全局替换 `` `001`–`\d{3}` `` 在 `--schema 11/12` 时误改历史起点 `v1.2.3` 说明；已限定 `file !== "12-upgrade-and-rollback.md"`，经 `qa-release-v124` 复验 **PASS**。

---

## 三、候选发行产物摘要（本地隔离构建，未上传覆盖 Release）

| 资产文件 | 校验值 / 状态 |
| --- | --- |
| `dist/releases/linketic-v1.2.4-linux-amd64.tar.gz` | SHA-256 `4300d86337f8ce66579375b054f12e45cf9c37cd95d1b270f7fa0174851a9956`（173 条目，Schema `v10`） |
| `dist/releases/Linketic-v1.2.4-operator-manual-zh.html` | SHA-256 `0f621b6ca4371c1b82cfa17c6eedc9914fd1454f00fa440324997d59373f38aa` |
| `dist/docker/linketic-v1.2.4-docker-bundle.tar.gz` | 经 `dist/docker/SHA256SUMS` 校验一致（扁平解压含 `linux/`、`bt/`、`1panel/`） |
| `dist/docker/linketic-v1.2.4-docker-images-amd64.tar.gz` | 镜像 `linketic/linketic:1.2.4`（冒烟 + `ZERO_CRLF_OK`） |

---

## 四、实机骨架屏对比截图目录

独立验证者保存的 8 张 Chromium 实机截图（均已人工审阅确认 1:1 贴合、零横向溢出、暗色无泛白）：
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\skeleton-dashboard-1440-light.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\skeleton-dashboard-1440-dark.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\skeleton-admin-1440-light.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\skeleton-admin-1440-dark.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\dashboard-tablet-768-skeleton-light.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\dashboard-tablet-768-loaded-light.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\dashboard-mobile-390-skeleton-light.png`
- `C:\Users\17927\.gemini\antigravity\brain\c7ea1bab-ec86-4d2a-b7ba-3303ed28253c\screenshots\dashboard-mobile-390-loaded-light.png`

---

## 五、未验证范围（如实标注）

1. 公网 `80/443` 真实 Let's Encrypt ACME 自动签发与真实 DNS 解析。
2. 远程 Linux 真机 `systemd` + `linketicctl upgrade` 端到端替换与真机宝塔 / 1Panel 面板 UI 导入。
3. 真实 SMTP/AWS SES 发信、Google/GitHub 生产 OAuth、Stripe 实卡扣款/退款及 Cloudflare 自定义域接口（受隔离测试红线限制）。
4. 本机未设置 `POSTGRES_DSN` 的 4 个 Go DB 集成包由本次 PR 的 GitHub Actions Linux `go-and-db` 作业实跑 `-race` 覆盖。

---

## 六、站长从 `v1.2.3` 安全升级至 `v1.2.4` 与回退指南

> 完整步骤见 [12-upgrade-and-rollback.md](../../docs/operator/12-upgrade-and-rollback.md) 与 [11-backup-restore-migration.md](../../docs/operator/11-backup-restore-migration.md)。**严禁覆盖旧 Release `v1.2.3`，严禁执行 `docker compose down -v` 或清卷。**

- **Docker（无面板 Linux / 宝塔 / 1Panel）升级**：
  1. 进入部署目录执行 `bash ./docker-ctl.sh backup`，再运行 `bash ./docker-ctl.sh verify-backup ./backups/linketic-pg-<时间戳>.dump` 确认 `.meta.json` 与 SHA-256 一致；离线另存 `.env`（含 `FIELD_ENCRYPTION_KEY`）。
  2. 下载固定版本 `v1.2.4` 的 `docker-bundle`、`docker-images-amd64` 与 `SHA256SUMS` 并核验 `sha256sum -c --ignore-missing SHA256SUMS`。
  3. 解压新 bundle（勿覆盖 `.env`），`docker load -i linketic-v1.2.4-docker-images-amd64.tar.gz`。
  4. 无面板 Linux 直接执行 `bash ./docker-ctl.sh upgrade linketic/linketic:1.2.4`（若曾以 `USE_GATEWAY=1` 启动且 `.env` 已写入 `GATEWAY_MODE=tls`，新终端会自动保留 `80/443` 与证书卷；外接库云快照可加 `--external-backup <文件> --sha256 <64位哈希>`）；宝塔 / 1Panel 更新 `LINKETIC_IMAGE=linketic/linketic:1.2.4` 后重新部署。
- **Linux 原生部署升级**：
  1. 备份并校验：`sudo /opt/linketic/ops/linketicctl backup` → `sudo /opt/linketic/ops/linketicctl verify-backup <BACKUP_DIR>`。
  2. 下载并校验 `linketic-v1.2.4-linux-amd64.tar.gz` 后执行 `sudo /opt/linketic/ops/linketicctl upgrade --package /opt/linketic-pkg/linketic-v1.2.4-linux-amd64.tar.gz --sha256 <64位哈希>`。
- **安全回退（`v1.2.4 → v1.2.3` 或 `v1.2.2`）**：
  - Docker：`bash ./docker-ctl.sh rollback linketic/linketic:1.2.3`（或 `1.2.2`；脚本会先核验有方向 Schema 兼容窗口并按目标版本执行严格 TLS 探针，**绝不清卷**）。
  - 原生：`sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>`（如遇不兼容 Schema 标注，须停写并按第 11 章人工核对恢复数据库）。

---

## 七、PR #17（`5b39bcb`）审阅补修 R1–R6 闭环记录（2026-12-28）

基于 `5b39bcbd5a9a30c77db0dda6e9837d9324a29e52` 沿用 PR #17 原分支 `fix/v1.2.3-review-remediation` 严格限定修复 **R1–R6**（保留全部既有页面、骨架屏、业务逻辑、测试及历史迁移 `001`–`010`），经独立验证者 `qa-pr17-r1-r6` 使用新打包成品（`commit=80d9395`）完成 **8/8 PASS（结论 GO）**。

| 编号 | 级别 | 修复前失败证据（TDD 红态） | 修复摘要与文件 | 修复后实测与独立 QA 证据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R1** | P1 | `test_docker_ctl_pr17_r1_r6.mjs` 首跑：坏 DSN 未 fail-closed 跳过来源核对并改写 `.env` 为 `1.2.4`；外接同名异主机归档默认放行（exit 0） | `ops/docker/base/docker-ctl.sh`：`verify_backup_artifact` 在 `upgrade` 下目标解析严格 fail-closed；`builtin` 与 `external` 均默认强核对 `mode`/`database`/`source_host`/`source_port`；新增 `--allow-source <host:port>` / `ALLOW_BACKUP_SOURCE`（支持 IPv6）与 `ALLOW_BACKUP_SOURCE_MISMATCH=YES` | 干净解包 `linux`/`bt`/`1panel` 三套 + 真实隔离 PG 实测：异主机/异端口/缺 DSN/坏 DSN/错 `--allow-source` 均中止（`.env` 原样、零 `init`）；同源与精确 `--allow-source` 真实升级至 `1.2.4` 通过；`verify-backup --standalone` 可用 | **PASS** |
| **R2** | P1 | 基线 `DB v0 → 1.2.3 (v10)` 命中旧 `cur_schema <= img_schema` 放行并改写 `.env` | `ops/docker/base/docker-ctl.sh`：`check_rollback_compatibility` 改为严格有方向判断（仅 `cur==img` 与 `10→9` 放行；`cur<img` 提示走 `upgrade` 迁移；`cur>img` 窗口外提示人工恢复） | 真实 PG + 真实镜像实测 `0→10`、`9→10`、`11→10` 均切换前中止（`.env` 原样、零容器重建）；`10→10`（`1.2.2`）与 `10→9`（`1.2.1`）放行 | **PASS** |
| **R3** | P2 | 基线 `ALLOW_GATEWAY_MODE_SWITCH=YES USE_GATEWAY=0 restart` 放行（exit 0）并持久化改写 `.env` | `ops/docker/base/docker-ctl.sh`：`restart` 永久禁改 `.env`（冲突必拒并提示 `up`/`apply-domain`）；`up`/`apply-domain` 切换持久化前建 `0600` `.env` 备份，失败自动还原 | 双向 `restart` 冲突（含 `ALLOW_GATEWAY_MODE_SWITCH=YES`）均 exit 1 且 `.env` 原样；`restart worker` 正常；真实端口占用触发 `up` 切换失败后 `.env` 逐字节自动还原为 `GATEWAY_MODE=tls` | **PASS** |
| **R4** | P2 | 基线运行 `tls` + `USE_GATEWAY=1` + 旧默认 `.env=internal` 时 `check` 硬报错（exit 1）；第 12 章缺先核实运行模式步骤 | `ops/docker/base/docker-ctl.sh` + `docs/operator/12-upgrade-and-rollback.md`：保留全部真实冲突拦截；窄范围仅对「运行 `tls` + 显式 `USE_GATEWAY=1` + `.env=internal` + 存在 overlay」允许对齐（`up`/`upgrade`/`apply-domain`/`rollback` 备份写入，`check` 只读警告，`restart` 拒改） | 实测 `check` 只读警告、`restart` 拒绝、`up`/`upgrade` 对齐写回 `GATEWAY_MODE=tls` 并过严格 TLS 探针；初次启动持久化通过；未传/传 `0` 真实冲突仍拦截 | **PASS** |
| **R5** | P2 | 基线 `test_operator_manual_b3_sync.mjs`：`1.2.4` 第 5.3 节仍出现错指 `linketic/linketic:1.1.9` | `scripts/build-operator-manual.mjs` 移除统一覆盖回滚命令的 3 段破坏性正则；`scripts/release-manifest.mjs` 保留导出语义说明；同步全部 `docs/operator/*.md` 保留精确 `1.2.3`/`1.2.2` 标签 | 新生成 `Linketic-v1.2.4-operator-manual-zh.html` 全文 9 处 `rollback` 与 3 处 `LINKETIC_IMAGE` 回退均与正文一致、零错指 `1.1.9`；抽测 `1.2.5`/`1.2.6`/`9.9.9` 均保留 `1.2.3`/`1.2.2` 且零污染历史起点 Schema | **PASS** |
| **R6** | P2 | 基线 `check-empty-db` 与 `--require-empty` 不存在；第 11 章含未指定 `-f` 的裸 `docker compose --env-file .env exec -T postgres` | `ops/docker/base/docker-ctl.sh` 新增 `check-empty-db` 与 `restore --require-empty`；`docs/operator/11-backup-restore-migration.md` 首推 `check-empty-db` 并分别列出 Linux/宝塔/1Panel 显式 `-f` + `-p` 命令 | 手册第 11 章裸命令计数 `0`；干净解包 `linux`/`bt`/`1panel` 逐套实跑空库 exit 0、非空库 exit 1、`restore --require-empty` 非空拒覆盖/清空还原成功、认证失败与停机均 fail-closed | **PASS** |

### 补修后全量回归与新发行候选包（`commit=80d9395`）

- `node --test tests/release/test_docker_ctl_pr17_r1_r6.mjs tests/release/test_docker_ctl_02_03_04.mjs tests/release/test_docker_ctl_a1_a2_a3_b1.mjs`：**19 pass / 0 fail / 0 skipped**（内部 `02_03_04` 16/16 + `a1_a2_a3_b1` 10/10 + `pr17_r1_r6` 8/8）
- `node --test tests/release/test_operator_manual_01.mjs tests/release/test_operator_manual_b3_sync.mjs`：**10 pass / 0 fail / 0 skipped**
- `node --experimental-strip-types --test apps/dashboard/src/lib/planIntent.test.ts`：**7 pass / 0 fail / 0 skipped**
- `node tests/e2e/v123-fe-remediation.mjs`：**14 pass / 0 fail / 0 skipped**（A4 4/4、B2 6/6、骨架屏 4/4）
- `node tests/contract/route_parity_check.mjs` & `node tests/security/m0_static_audit.mjs`：**PASS（0 阻断）**
- **完整隔离升级/回退/恢复闭环（`qa-pr17-r1-r6`）**：随机隔离网络 + 临时 PG + tag `v1.2.2` 无 `/_gw/healthz` 模板 + 本地自签 CA（禁 `-k`），完成 `1.2.2 → 1.2.4`（`mode=tls`、`200 ok`、`/runtime-config.js`、短链 `302`）→ `1.2.4 → 1.2.2`（`mode=tls-legacy`、卷保留、短链 `302`）→ `backup → verify-backup → check-empty-db → restore --require-empty`（数据标记与短链 `302` 全恢复），清理后零残留容器/网络/卷。
- **新候选产物哈希（`commit=80d9395`）**：
  - `dist/releases/linketic-v1.2.4-linux-amd64.tar.gz`：`c4a5335c35e5f317861ac5d5cf8960dc3f16ac3b2562e7bfd03a7183aa95b03f`
  - `dist/releases/Linketic-v1.2.4-operator-manual-zh.html`：`588fab81ac179f5d5a8c8f81c6948a5277f50849fa78be93184cbf7e5f161c7b`
  - `dist/docker/SHA256SUMS`（3/3 OK）与 `dist/releases/SHA256SUMS`（2/2 OK）均已复验一致。
- **仍未覆盖范围**：公网 `80/443` 真实 ACME、真机宝塔/1Panel UI、远程 `systemd` + `linketicctl upgrade` 实机替换、真实 SMTP/SES 发信、真实 OAuth 与 Stripe 实卡扣款。
