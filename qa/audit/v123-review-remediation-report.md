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
  - Docker：`bash ./docker-ctl.sh rollback linketic/linketic:1.2.3`（或 `1.2.2`；脚本会先核验 Schema 兼容窗口并按目标版本执行严格 TLS 探针，**绝不清卷**）。
  - 原生：`sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>`（如遇不兼容 Schema 标注，须停写并按第 11 章人工核对恢复数据库）。
