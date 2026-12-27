# Linketic v1.2.2 复查与修复验收报告（01–07 + 实机反馈 U01–U04）

- **修复分支**：`fix/v1.2.2-review-remediation`
- **基线提交**：`ca80777e9e8e509abda6b096d702dc9f16ce8143`（`main` / Tag `v1.2.2`）
- **核心代码提交（候选包构建 SHA）**：`cd8acaa`（Schema `v10`，新增 `db/postgres/010_export_cleanup_and_plan_intents.sql`，保留 `001`–`009` 历史迁移不动）
- **历史 Tag / Release**：未改动、未覆盖 `v1.2.2`

## 一、逐项修复与验证证据

| 编号 | 问题摘要 | 修复前失败证据 | 主要修改文件 | 修复后通过证据 |
| --- | --- | --- | --- | --- |
| **01** | 正式手册引导安装旧版本 `1.2.0` | 21 份 `docs/operator/*.md` 含 `1.2.0` 共 100 处、`1.2.2` 为 0 处；测试初跑 0 pass / 4 fail | `scripts/release-manifest.mjs`、`scripts/build-operator-manual.mjs`、`docs/operator/*.md`（21 份）、`.gitattributes`、`tests/release/test_operator_manual_01.mjs` | `node --test tests/release/test_operator_manual_01.mjs` **4/4 PASS**（含空目录 5 资产 3 路线模拟与 `--version 9.9.9 --schema 12` 模拟验证）；新构建 `Linketic-v1.2.2-operator-manual-zh.html` 核验零误导旧版命令、纯 LF |
| **02** | Linux 自带 HTTPS 网关被判未就绪 | `docker-compose.gateway.yml` 仅暴露 80/443，但 `wait_stack_ready()` 仍探 `127.0.0.1:18088` 并允许无状态码通过；测试初跑 FAIL | `ops/docker/gateway/Caddyfile.tls.tmpl`、`ops/docker/base/docker-compose.gateway.yml`、`ops/docker/base/docker-ctl.sh`、`tests/release/test_docker_ctl_02_03_04.mjs` | `caddy validate`（镜像内 Caddy 2.9）PASS；`test_docker_ctl_02_03_04.mjs` 覆正常反代、正常 TLS SNI、自动识别 8443、证书未就绪、HTTP 500、版本不符、18088 被其他应用占用（零绕过 `core-api`）全 PASS |
| **03** | 业务连外部库后仍可能备份内置库，恢复无归属保护 | `backup` 优先按旧容器状态判定；`restore` 固定打内置 `postgres`；初跑缺 `resolve_effective_db_target()` | `ops/docker/base/docker-ctl.sh`、`tests/release/test_docker_ctl_02_03_04.mjs` | 双隔离临时 `postgres:16-alpine` 容器实测：内置备份、双库共存指向外置时仍备份外置 + `WARN`、DSN 冲突脱敏阻断、外置恢复拒绝并打印 `0600 PGPASSFILE` 人工步骤、meta 不一致拒绝、外置备份恢复至空白第 3 库核验 `FROM_EXTERNAL` 且原两库不变、零密码泄漏 |
| **04** | `wait_init_ok` 超时参数未实际生效 | `DOCKER_INIT_TIMEOUT_SEC` 仅用于报错文案，实际 `dc wait init` 阻塞无截止时间；`bt`/`1panel`/`linux` 3 套初跑全 FAIL | `ops/docker/base/docker-ctl.sh`、`tests/release/test_docker_ctl_02_03_04.mjs` | 前台截止时间守护 + 超时终止子进程 + 明确阶段/排查命令/保留数据卷说明；3 套派生脚本 × 5 场景 + 非法超时值回退 **16/16 PASS** |
| **05** | 跨站选购套餐丢失、写入失败仍提示已暂存 | `www` 写 `sessionStorage` 而 `app` 无消费逻辑；写入异常吞掉仍显示「已暂存」；另在首轮独立 QA 捕获禁存储 getter 抛 `SecurityError` 导致登录页白屏 | `db/postgres/010_export_cleanup_and_plan_intents.sql`、`contracts/openapi.yaml`、`contracts/operations.csv`、`contracts/schemas/RegisterInput.json`、`packages/api-client/src/schema.d.ts`、`internal/billing/plan_intent.go`、`internal/httpapi/routers.go`、`internal/auth/service.go`、`apps/web/src/components/PricingCalculator.tsx`、`apps/dashboard/src/lib/planIntent.ts`、`apps/dashboard/src/lib/api.ts`、`apps/dashboard/src/lib/apiM7.ts`、`apps/dashboard/src/pages/AuthPages.tsx`、`apps/dashboard/src/pages/BillingPage.tsx` | 隔离 PG `internal/billing` & `internal/auth` 测试全 PASS；Chromium 实测新构建发布包：月/年付 + CNY/USD 切换、POST 500 提示「未能保存套餐选择」、同时禁用 `sessionStorage` & `localStorage` getter 抛 `SecurityError` 仍跨站保留并预填报价（`checkoutCalls=0`）、多空间切换保留 `plan_intent`、410 失效提示与重选入口、`CONSOLE_ERRORS=0`、`PAGE_ERRORS=0` |
| **06** | 切换导出存储后可能误记原对象已删除 | 红态实测：`S3转本地`/`本地转S3` 下载误返 `privacy_export_integrity_failed`（预期 `ErrExportUnavailable`）；换桶返回 `ErrExportExpired`；清理查询不读 `storage_backend` | `internal/privacy/export.go`、`internal/privacy/export_worker.go`、`internal/privacy/export_remediation_test.go` | 隔离 PG 16 真库 `go test -v ./internal/privacy/...` 全 PASS：S3↔Local、换桶、空桶、原后端恢复、对象不存在、重复执行全部通过，不匹配绝不调用 `Delete`、不写 `deleted_at`、不写完成审计 |
| **07** | 最早 50 条清理持续失败时后续到期对象饿死 | 红态实测：前 50 条失败后未进入退避（`backoffCount=0`） | `db/postgres/010_export_cleanup_and_plan_intents.sql`、`internal/privacy/export_worker.go`、`internal/privacy/export_remediation_test.go` | 隔离 PG 16 真库实测：事务内 `FOR UPDATE OF e SKIP LOCKED` + `cleanup_next_retry_at` 退避（`1m/5m/15m/30m/60m`）；第 1 轮前 50 条退避，第 2 轮第 51 条立即清除；双 worker 并发恢复清理无重复删除、审计精确 1 条 |
| **U01** | 平板 `768×1024` 侧边栏单字截断 | Tailwind `flex`（`@layer utilities`）压过 `@media (max-width: 1023px)` 的 `.dash-nav-label { display: none; }` | `apps/dashboard/src/index.css`、`apps/dashboard/src/components/DashboardShell.tsx`、`apps/admin/src/index.css` | Chromium `768×1024` 实测：`totalLabels=14, visibleLabels=0`，`scrollWidth=768 <= clientWidth=768`，纯图标居中无截字 |
| **U02** | `/w/<slug>` 报「页面不存在」、已登录 404 显「前往登录」、顶栏「退出」裁切 | 缺少 `/w/$slug` 路由；`NotFoundPage` 无登录态判断；顶栏右侧缺少收缩限制 | `apps/dashboard/src/routes.tsx`、`apps/dashboard/src/components/DashboardShell.tsx`、`apps/dashboard/src/index.css` | Chromium `1440×900` 实测：`/w/demo-ws` 正常渲染「控制台概览」；已登录 `/does-not-exist` 仅显示「返回控制台首页」「返回上一页」；「退出」按钮 `left=1353, right=1405` 完整在面板框（`244..1430`）内 |
| **U03** | 离开页面回来无法滚轮滚动，需点击才恢复 | `.dash-panel-frame` 垂直轴 `overflow: clip`；`ConfirmDialog` 无引用计数；地球仪未在 `blur`/`visibilitychange`/`pointercancel` 释放捕获 | `apps/dashboard/src/index.css`、`packages/ui/src/components/ConfirmDialog.tsx`、`apps/dashboard/src/components/GlobeTrafficMap.tsx`、`apps/dashboard/src/components/DashboardShell.tsx` | Chromium 实测：开弹窗 `overflow="hidden"` → 关弹窗 `""` → `visibilitychange`（hidden→visible）→ `page.mouse.wheel(0,600)` 后 `scrollY=335 > 0`，`.dash-panel-frame` 计算样式为 `overflowX="clip", overflowY="visible"` |
| **U04** | F2 控制台报错核查 | 图 1 中 `Unchecked runtime.lastError: The message port closed before a response was received. (analytics:1)`、`TronLink initiated`、`Immersive Translate` 来自浏览器扩展与外部统计脚本 | 无（属外部扩展噪声） | 独立 Playwright 复验本站正常流程 `consoleErrors=0`、`pageErrors=0` |

## 二、新构建候选发布包实测（`commit=cd8acaa`, Schema `v10`）

- `dist/manual/Linketic-v1.2.2-operator-manual-zh.html`：`[audit PASS]`，零外链 / 零外部字体 / 零敏感凭证 / 零 CRLF
- `dist/releases/linketic-v1.2.2-linux-amd64.tar.gz`：`version=1.2.2`、`commit=cd8acaa`、`target_schema_version=10`、零敏感文件、含 `010_export_cleanup_and_plan_intents.sql`（SHA-256: `0257d678c5f4539a50cbc8f5968f9e24aa041b5990bc1291bfea8627c91f6de`）
- `dist/docker/linketic-v1.2.2-docker-bundle.tar.gz`：扁平顶层含 `bt/`、`1panel/`、`linux/`、`README-Docker三种部署入口.md`，纯 LF
- `linketic/linketic:1.2.2`（离线镜像归档）：`Linketic 1.2.2 (V1.2.2)`、`提交哈希: cd8acaa`、`期望 Schema: v10`、`ZERO_CRLF_OK`

## 三、未验证范围（真实环境边界）

- 未连接或修改任何真实测试/生产服务器（宝塔、1Panel、Linux `systemd` 主机实机升级未执行）。
- 未申请真实公网 ACME 证书，自带 HTTPS 网关模式通过镜像内 `caddy validate` 与本地自签 CA/TLS SNI 替身实测。
- 未调用真实 S3/R2、真实 OAuth（Google/GitHub）、真实 SMTP/SES、真实 Stripe 扣款或真实 Web Risk/ClamAV/Turnstile。
- 本地缺 Python `pyyaml` 模块，`qa/validate.py` 完整 OpenAPI 段交由 GitHub Actions Linux CI 实跑。
- 复查单提到的 4 个历史已合并远端分支本轮仅记录未清理。
