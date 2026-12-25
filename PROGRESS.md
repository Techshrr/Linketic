# 实施进度

当前交接点为规范包。未创建应用，尚无正式仓库、线上服务或验收账号。现有静态校验见 qa/VERIFICATION.md。第一项工作为 M0 的目录核验和本地环境初始化。

| 阶段 | 状态 | 测试与证据 | 下一步 |
|---|---|---|---|
| M0 工程 | 已通过（本地验收） | AT-001~004 独立复验通过；Playwright 12/12 与静态审查 0 阻断 | 进入 M1 第一条短链 |
| M1 第一条短链 | 已通过（本地验收） | AT-005~011 复验全部通过；账本缺陷已修且 SQL 守恒；Playwright 全链路 1/1 PASS | 进入 M2 身份与权限 |
| M2 身份与权限 | 已通过（本地验收/社交模拟） | AT-012~025 本地通过（社交为 local_fixture，真实 OAuth 未联调）；Playwright 1/1 PASS | 进入 M3 资源运营 |
| M3 资源运营 | 已通过（本地验收/域名模拟） | AT-026~034 本地通过（域名/证书为 fixture）；Playwright 1/1 PASS | 进入 M4 文件与文本 |
| M4 文件与文本 | 已通过（本地验收/MinIO 与扫描模拟） | AT-035~042 + M0–M2 回归全绿；Playwright 1/1 PASS | 冻结暂停 |
| M5 Bio 与体验 | 已通过（本地验收/域名与扫描模拟） | AT-043~048 全绿；官网 27 路由与 Playwright 1/1 PASS | 进入 M6 统计和开发者 |
| M6 统计和开发者 | 已通过（本地验收/ClickHouse 实库） | AT-049~053 全绿（含真实停启 ClickHouse）；Playwright 1/1 PASS | 进入 M7 商业化与后台 |
| M7 商业化与后台 | 已通过（本地验收/计费与邮件模拟） | AT-054~062 + M0–M7 回归全绿；2 项 P1 缺陷闭环复验；Playwright 1/1 PASS | 阶段性冻结暂停 |
| M8 发布验收 | 已通过（本地终验/外部联调未验证） | AT-063~067 实测通过、AT-068 诚实标缺外部凭证；68/68 全项归档；Playwright 1/1 PASS | 补外部凭证与法务审签后发版 |

每次在下方追加日期、提交或文件范围、通过的测试及环境、失败与根因、尚无权限或凭证的外部项、下一项可执行动作。保持上表最新。

## 2026-12-25 · 第二阶段 Wave 3/4A 全量回归、新版演练与历史勘误（qa-verifier）

- **分支与基线**：`feat/phase2-audit-remediation`（基于已合并 PR #1 的 `main` `720a090ba4dd7cb5e38a385e6997b0129db59052`，未 commit/push）。
- **捕获并闭环的阻断问题**：
  - `cmd/worker/main.go:270-271` 曾误引用 `fileW.S3` 导致编译失败（实际为 `fileW.Storage *storage.Client`）；已退回 `@edge-worker` 修复（#206 → #209，同时补齐 `internal/adapter/storage/s3.go` 纯标准库 SigV4 幂等 `DeleteObject` 与单测），复验全部 5 个 Go 二进制编译通过。
- **全量验证结果（全部退出码 0，无残留端口，5 个常驻 Docker 容器均 `healthy`）**：
  - `pnpm run doctor`：23/23 `[OK]`。
  - `.venv/Scripts/python.exe qa/validate.py`：PASS（155 ops / 19 schemas / 30 cases / 37 中文消息 / 9 法律草案 / 5 套餐）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 `0`、人工复核 warnings `8`（均为非 production 门禁与类型定义）。
  - `go vet ./internal/... ./cmd/{core-api,edge-router,analytics-worker}/...` + `go test -count=1 ./internal/...`（真实 `linketic_test` Postgres + Redis `63799`）：**26/26 测试包全 PASS，0 FK 清理报错**。
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿（全部 5 个 Go 二进制 `core-api`/`edge-router`/`worker`/`analytics-worker`/`seed` 构建成功；`apps/dashboard` `index` `290.33 kB`、`vendor-charts` `448.32 kB`，`apps/admin` `index` `353.34 kB`，**零 `>500 kB` chunk 警告**；`apps/web` 26 静态页）。
  - **M0–M2 Go 集成回归**：`go test -v -count=1 -tags=integration ./tests/integration -run "TestM0|TestM1CoreFlow|TestM2"` PASS（`22.495s`：`TestM0ProductionGuard` 6/6 含 `FILESCAN_MODE=""` 阻断、`TestM0HealthAndIsolation` 12/12、`AT-010` 暂停 `33.79ms` / 恢复 `30.74ms`、`TestM2*` 3/3）。
- **新版演练与门禁结果**：
  - **AT-063（`pnpm run drill:dr`）**：`PASS`（动态比对源/恢复库，`1697.3 KiB` / `dump=630ms` / **`RTO=5821ms`**，60 表/goose v2/5 套餐/31 域/189 空间/162 用户全一致，`deleted_grants_revoked=true`、`live_sessions=0`、`leaked_burn_cipher=0`、`pending_external_outbox=0`；`artifacts/qa/m8-dr-drill.json`）。
  - **AT-065（`pnpm run drill:rollback`）**：`PASS`（`working_tree_dirty: true`，`M8 -> 9a181eb[M7]` 切换 **`436ms`**，14/14 checks 全过，含真实 HTTP `/plans`、跨版本读回举报 `200`、旧版自身 `Idempotency-Key` 同键重放无重复与异体 `409` 冲突、`outbox` 防重；并如实记录 `expected_security_diff`：P0-01 将 `POST /api/v1/reports` 加入敏感不重放名单并将 `principal` 改为会话/匿名摘要隔离，导致跨版本匿名同键重放差异 `db_report_count_total=3`；`artifacts/qa/m8-rollback-drill.json`）。
  - **AT-066（`pnpm run release:gate`）**：按预期阻断，退出码 **`1`**（**17 个阻断项 / 3 个提示项**，已含 `EMPTY_FILESCAN_MODE` 阻断；`artifacts/qa/m8-release-gate.json`）。
- **历史勘误说明**：原 M8 记录（`2026-12-25 · M8 最终全量独立验收`）中 `m8-rollback-drill.json` 曾误将 `9a181eb`（实际为 **M7** 提交，真正 M8 为 `64154cd`）标为 M8 且跳过 M7 直接回滚至 `e2b4171`（M6），且仅测健康检查与裸 SQL；已于本轮 `scripts/rollback-drill.mjs` 彻底修正并如实保留勘误说明。
- **未验证外部项（AT-068）**：Google OAuth/One Tap、GitHub OAuth、AWS SES v2/SNS、Stripe、支付宝/微信支付、Cloudflare for SaaS/Caddy TLS、Google Web Risk、ClamAV/HTTP 扫描、AWS S3/R2、员工 OIDC SSO+MFA、真实 GeoIP/云托管 ClickHouse 及 2C4G Linux 生产压测均缺真实外部凭证或硬件，严格标注为「未验证」（上述 6 大适配器代码已通过本地 `httptest`/TCP 协议单测，详见 `qa/audit/third-party-readiness.md`）。

## 2026-12-25 · 第二阶段紧急冻结检查点（额度保护，Coordinator）

- **状态**：因配额保护（Gemini 剩余 18%）按用户最高优先级指令**强制紧急冻结**；已停止 Wave 3 剩余任务及后台监控轮询，禁止自动推进或进入 Wave 4。
- **当前分支与基线**：`feat/phase2-audit-remediation`（基于已合并 PR #1 的 `main` `720a090ba4dd7cb5e38a385e6997b0129db59052`）；**未 commit、未 push**，工作区全部已修改/新增文件、数据库及 Docker 数据卷完整保留。
- **已完成项**：
  - **Wave 1**：PR #1（`fix/ci-postgres-utc`）已修复 Linux `go test -race` 真实连 Postgres/Redis 零跳过执行（CI run `51661883942` 3/3 全绿）并合并至 `main`。
  - **Wave 2**：`eng-auditor` 完成 `qa/audit/{engineering-audit,api-149-matrix,pages-and-features}.md`（P0=6 / P1=18 / P2=13）；`ux-auditor` 完成 `qa/audit/ui-ux-report.md`、`tests/e2e/audit_ux.spec.ts` 与 `artifacts/audit/ux-before/` 120 组基线截图（P0=1 / P1=7 / P2=7）。
  - **Wave 3 已完成**：
    - `arch-db`：`internal/platform/config/*` 6 适配器配置扩展、`scripts/{rollback-drill,dr-drill,release-gate}.mjs`、`ops/{env.example,DEPLOYMENT.md}`（配置与 `TestM0ProductionGuard` 6/6 已测通过）。
    - `web-ui`：`packages/ui/**`、`apps/web/**` 全量整改与构建/Chrome 实测通过。
- **冻结时进行中（仅保留已写入修改，未跑最终构建/单测）**：
  - `app-console`（范围：`apps/dashboard/**`、`apps/admin/**`，含 `lib/meta.ts` 及多页面已写修改，待恢复后补完尾项并执行 `typecheck/build`）。
  - `edge-worker`（范围：`internal/adapter/{domain,filescan,mail,oauth,threat}/*`、`internal/edge/*`、`internal/messaging/sns_verify*`、`internal/analytics/event.go`、`cmd/worker/main.go`，核心文件多数已写入，待恢复后核对完整度并执行 `go vet/test/build`）。
  - `go-backend`（范围：`internal/{auth,domains,files,httpapi,resources,staff,workspaces}/*`、`internal/platform/{httpx,logx}/*` 等已有大量修改；尚待确认/补齐 `internal/billing/{service,stripe_client*}.go`、`internal/staff/m7_handlers.go`、`cmd/core-api/main.go` 及 Go 单测/集成验证）。
- **未开始项（后续恢复执行位置）**：
  1. 核对并收尾 `app-console`、`edge-worker`、`go-backend` 在 `feat/phase2-audit-remediation` 上的剩余修改与本地编译/单测验证；
  2. 进入 **Wave 4**：`@qa-verifier` 全量回归与新版 `drill:dr`/`drill:rollback`、更新 `PROGRESS.md` 与 `qa/acceptance.csv` -> `@ux-auditor` 补拍 `ux-after/` 并更新 `qa/audit/ui-ux-report.md` -> `@eng-auditor` 复验 P0/P1/P2 并填实全部 5 份 `qa/audit/*.md` -> `@arch-db` 检查无敏感信息后提交、推送并开 PR #2 待 CI 全绿合并 -> 输出 10 份最终中文交付报告。

## 2026-12-25 · M8 最终全量独立验收、收口修复与全项目本地结项（qa-verifier）

- **结论**：M0–M8 本地工程、功能、隔离、灾备/回滚演练、本机性能基准、发布门禁与全端 UI 收口**全部完成并通过独立交叉验收**；**严禁自动上线**——`pnpm run release:gate` 仍正确阻断（16 项），12 项真实第三方/硬件依赖因缺外部凭证或 Linux 环境严格标注「未验证」。
- **遗留非阻断项修复复验（全部目检通过）**：
  1. `packages/ui/src/components/QuotaBar.tsx` + `apps/dashboard/src/pages/BillingPage.tsx`：Free 套餐 `自定义域名=0` 现明确显示「未开放 / 当前套餐未开放」（`null` 显示「无固定上限」）；套餐、计费模式、订阅状态、发票状态全部规范简体中文（如「免费版 (Free)」「单次预付」「生效中」「部分退款」），暗色主题与 390px 均无溢出。
  2. `apps/admin/src/pages/StaffModulePage.tsx`：`/audit`「状态」「更新时间」列现完整渲染（中文「用户操作」+ `2026/12/25 03:56`）；`/flags` 空态修复为「当前筛选条件下暂无记录，有新记录时将自动展示。」
  3. `apps/web/src/components/PricingCalculator.tsx` + `apps/web/src/pages/changelog.astro`：`/pricing` 年付总额 `年付总额：¥374.40/年` 单行不折行；`/changelog` 已更新至 M0–M8 真实里程碑。
- **工程、契约与安全终验（全部退出码 0，无残留端口，5 个常驻容器均 `healthy`）**：
  - `pnpm run doctor`：23/23 `[OK]`。
  - `qa/validate.py`：PASS（155 operations / 19 standalone schemas / 30 cases / 37 中文消息 / 9 份法律草案 / 5 档套餐）；`contracts/operations.csv` 核验 `V1=149`、`V1.1=6`（V1.1 端点在 `routers.go`/`edge/router.go` 零挂载）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 `0`，warnings `8`（均位于非 production 门禁与沙箱提示文案）。
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿（`apps/dashboard` `index` 266.87 kB、`vendor-charts` 448.32 kB，`apps/admin` `index` 345.83 kB，**零 `>500 kB` chunk 警告**；`apps/web` 26 静态页）。
  - Go 集成回归：`TestM0ProductionGuard` (6/6)、`TestM0HealthAndIsolation` (12/12)、`TestM1CoreFlow`（暂停 `42.36ms`/恢复 `36.91ms`）、`TestM2*` (3/3) 全 PASS（23.04s）；`TestEdgeRegionIsolationAT067` PASS（0.42s）。
- **M8 专项验收（AT-063 ~ AT-068）实测结果**：
  - **AT-063（备份与恢复）**：独立运行 `pnpm run drill:dr` PASS（快照 1590.4 KiB / 386ms，无卷临时 Postgres 16 恢复 + 安全重放 **RTO=5017ms**，60 表/goose v2/5 套餐/31 域/177 空间/150 用户全一致，`live_sessions=0`、`leaked_burn_cipher=0`、`pending_external_outbox=0`，主库未改动；证据 `artifacts/qa/m8-dr-drill.json`）。
  - **AT-064（本机性能压测）**：核验 `artifacts/qa/m8-perf-bench.json`（Windows AMD Ryzen 7 2700 16T/15.9 GB、10,000 条短链、统计库关闭、RSS `36.77 MB`、全场景 `5xx=0`：`hot_c60` QPS `5151.4`/p95 `23.1ms`、`hot_c100` `4772.8`/p95 `36.75ms`、`mixed_90_10_c30` `3545.0`、`protected_403_c20` `2442.6`、`limited_confirm_c20` `2890.1`；明确声明不等价于 2C4G Linux 生产 10k QPS 目标值）。
  - **AT-065（版本回滚演练）**：独立运行 `pnpm run drill:rollback` PASS（`M8(9a181eb) -> M6(e2b4171)` 切换耗时 **432ms**，`/livez`/`/readyz`/staff `/readyz` 全 200，幂等与 outbox 防重完好；证据 `artifacts/qa/m8-rollback-drill.json`）。*【历史勘误：此处原报告误将 M7 提交 `9a181eb` 标为 M8 且跳过 M7 回滚至 M6；已于第二阶段 Wave 4A 修正为紧邻回滚并升级真实 HTTP 读写兼容检查，详见上方最新记录。】*
  - **AT-066（发布门槛阻断）**：独立运行 `pnpm run release:gate` 退出码 **`1`**（16 个阻断项、4 个提示项；证据 `artifacts/qa/m8-release-gate.json`）。
  - **AT-067（Global/CN 跨区隔离）**：真实 `core-api` + `edge-router` (`REGION=global`) 伪造 `CF-IPCountry: CN`/`X-Forwarded-For`/`Accept-Language`，`meta`/`_lk/status` 均为 `stage="M8"`，个人空间锁定 `global`，列表不含 `cn` 空间，跨区 `wid` 全 `404`（workspace/domains/resources/keys/billing/analytics），边缘 `cn` 域名返 `421`（证据 `artifacts/qa/m8-region-isolation.json`）。
  - **AT-068（真实外部联调清单）**：`artifacts/qa/m8-real-sandbox-status.json` 诚实标注全部 12 项外部/CI 依赖为「未验证（缺外部凭证）」，详见 `ops/DEPLOYMENT.md`。
- **Playwright 最终全端 E2E（`tests/e2e/m8.final.spec.ts`）**：1/1 PASS（12.8s），已目检 `artifacts/e2e/screenshots/m8-01..07*.png`（官网/控制台浅色+暗色+390px/运营后台 `/audit` 与 `/flags`，纯简体中文、无语言前缀/切换器、0 `pageerror`）。
- **上线前仍需外部完成的事项**：参见 `ops/DEPLOYMENT.md` 8 大批次清单——提供真实生产密钥与第三方凭证（OAuth/SES/Stripe/微信/支付宝/Cloudflare/Web Risk/ClamAV/S3/R2/OIDC SSO+MFA/GeoIP/ClickHouse）、完成 9 份法律草案法务审签、批准 `product/plans.json` 定价、替换正式品牌母版 Logo、在 Linux CI 补跑 `go test -race` 与 2C4G Linux 生产基准压测。

## 2026-12-25 · M7 商业化计费、邮件回调、9 大菜单后台验收与 M0–M7 阶段性冻结（qa-verifier）

- **暂停与冻结状态**：按用户指令（#151/#152），完成 M7 独立验收与 M0–M7 阶段性回归后**彻底暂停**，未创建或提前执行任何 M8 任务；未删文件、未清库、未清卷、未 push、未部署生产。5 个 Docker 本地依赖（`postgres`/`redis`/`mailpit`/`minio`/`clickhouse`）保持 `healthy` 运行，全部应用测试端口已释放。
- **M7 交付范围**：`internal/resources/quota.go`、`internal/billing/{service,stripe_callback,billing_test}.go`、`internal/staff/m7_handlers.go`、`internal/messaging/{ses_callback,templates_test}.go`、`internal/moderation/{billing_reconcile,m7_billing_reconcile_test}.go`、`cmd/{core-api,worker}`、`apps/dashboard`（`BillingPage.tsx`/`apiM7.ts`）、`apps/admin`（`StaffModulePage.tsx` 及完整 14 项导航覆盖 9 大业务菜单）、`tests/e2e/m7.flow.spec.ts`。
- **验收捕获并闭环的 2 项 P1 缺陷（均已退回 `@go-backend` 修复并复验通过）**：
  1. `M7-REFUND-IDEMP-01`（AT-059，`internal/staff/m7_handlers.go`）：初版对 `amount_minor=1000` 账单用同一 `request_id` 重复退款 `500` 时，`ON CONFLICT DO NOTHING` 未检 `RowsAffected`，误将 `invoices.status` 推进为 `refunded` 且虚增审计 `total_refunded=1000`。**修复复验**：前置查 `refunds.provider_ref` + `RowsAffected` 兜底，同号同额同发票幂等返 `200 partially_refunded`（DB `sum=500`、审计 `1` 条），同号异金额/异发票均返 `409 idempotency_conflict`。
  2. `M7-BILL-CANCEL-STATE-01`（AT-057，`internal/billing/service.go`）：初版 `cancel_at_end=true` 后 `GET /billing` 仍返 `status="active"`，与前端 `BillingPage.tsx` 判断 `status === "cancelling"` 显示「恢复续费」不一致。**修复复验**：`cancel` 后 `GET /billing` 返回 `status="cancelling"`、`resume` 后恢复 `status="active"`。
- **独立实测与 M0–M7 回归结果（全部退出码 0）**：
  - `pnpm run doctor`：23/23 `[OK]`（5 个 Docker 容器均 `running(healthy)`）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 `0`，warnings `8`（均为非 production 门禁或沙箱提示字面量）。
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿（`qa/validate.py` 155 operations / 19 schemas / 37 中文消息 PASS；`apps/dashboard` `index` 265.37 kB、最大分包 `vendor-charts` 448.32 kB，`apps/admin` `index` 343.37 kB，**零 `>500 kB` chunk 警告**；`apps/web` 26 静态页）。
  - Go 单测 DB 实跑（`linketic_test`）：`TestAll37ChineseMailTemplates`（37/37）、`TestSESCallbackSuppressionAndDedup`、`TestBillingReconcilerIdempotentGraceNotice`、`TestVerifyStripeSignature` 全 PASS。
  - **AT-054 ~ AT-062（`verify_m7_live.mjs`，`artifacts/qa/m7-live-check.json`）**：
    - AT-054（本地沙箱）：错签 `401`，`invoice.paid` 重放 10 次全 `200`，DB `invoices=1`、`entitlements=1`、`tier=pro`。
    - AT-055（本地沙箱）：`charge.refunded(t+20)` 早于旧 `invoice.paid(t+10)` → 保持 `refunded`/`free`，审计 `billing.stale_paid_ignored`。
    - AT-056：`alipay`/`wechat_pay` + `recurring` 均 `422 invalid_mode`，`prepaid` `200 Link`；前端选微信支付自动锁定并禁用 `prepaid`。
    - AT-057：`cancel` → `cancelling` → `resume` → `active` → `subscription.deleted` 降回 `free`，既有资源保持 `active` 不删档。
    - AT-058：Free `49/50` 并发 10 次创建 → 精确 `1` 个 `201`、`9` 个 `409 quota_exceeded`，桶 `50,0` 无负数，100% `quota` 通知 `1` 条。
    - AT-059：`finance` 分段退 `600`→超额 `500`(`409 refund_exceeds_invoice`)→尾款 `400`(`refunded`)；重复 `request_id` 幂等与冲突校验均 PASS。
    - AT-060（本地模拟/Mailpit）：真实 `POST /callbacks/ses` 错签 `401`、永久退信写 `suppressions(1)` 并抑制后续发送、重放 `duplicate=true`。
    - AT-061：客户 Cookie 访问 `18082` `403`；非 `finance` 角色退款全 `403`；`security` 自禁用 `403 self_action_forbidden`；`ops` `flags` UUIDv5 错版本 `409 version_conflict`、正常切换 `200`；`/audit` 仅 `security` `200`（`support` `403`）。
    - AT-062：唯一团队 Owner `POST /me/privacy(close)` 返 `409 last_owner` → 双步移交（Mailpit `?transfer=`）→ 注销放行 `202`，团队保持 `active` 且新 Owner 生效。
  - **Playwright `tests/e2e/m7.flow.spec.ts`**：1/1 PASS（9.7s），`/billing`（6 项 `QuotaBar` + 微信支付锁 `prepaid`）与 `admin` 独立上下文遍历全部菜单、`/audit` 正常、`/invoices` 403、`/flags` 桌面与 390px 无溢出；已目检 `artifacts/e2e/screenshots/m7-01..06*.png`。
  - **M0–M2 Go 集成回归**：`go test -v -count=1 -tags=integration ./tests/integration -run "TestM0|TestM1CoreFlow|TestM2"` 全 PASS（22.77s；含 `TestM0ProductionGuard` 6/6、`TestM0HealthAndIsolation` 12/12、`AT-010` 暂停 `38.05ms`/恢复 `30.59ms`）。
- **已知非阻断项（留待 M8 收口打磨）**：
  1. `apps/dashboard` `/billing`：Free 套餐 `自定义域名` 上限为 `0` 时，`QuotaBar` 显示「无固定上限」，建议后续微调为「未开放」。
  2. `apps/dashboard` `/billing`：发票状态徽章直接展示英文枚举（`partially_refunded` / `refunded`），建议映射为简体中文。
  3. `apps/admin` `/flags` 空态沿用通用文案「点击下方按钮创建第一条记录」（实际无创建按钮）；`/audit` 列表的「状态」与「更新时间」列映射为空白（ID 与脱敏摘要正常展示）。
- **未验证的外部项**：真实 Stripe/支付宝/微信支付网关、真实 AWS SES/SNS 证书链、真实 OAuth（Google/GitHub）、真实 ClamAV/商业 AV、真实 Cloudflare for SaaS / Caddy、真实 S3/R2、真实 GeoIP 库、云托管 ClickHouse、员工 OIDC SSO + 强制 MFA、自然时钟过期窗口、Linux CI `go test -race`（本机 Windows 32 位 `gcc` 限 `CGO_ENABLED=0`）。
- **M8 恢复入口**：待用户明确授权恢复后，以本地 `main` 分支 M7 冻结提交（由 `@arch-db` 完成本地 commit，不 push）为基线，从 **M8（AT-063 ~ AT-068：压测、故障注入与恢复演练、真实沙箱联调、非阻断项收口与放行评估）** 启动。

## 2026-12-25 · M6 异步分析管道、ClickHouse 统计、导出与 API 密钥独立验收（qa-verifier）

- **范围**：`docker-compose.yml`（ClickHouse 24.12，`127.0.0.1:8123` / `19000`）、`scripts/db-migrate.mjs`、`internal/analytics`、`internal/analyticsapi`、`internal/auth/m6_keys.go`、`internal/httpapi`、`cmd/{core-api,edge-router,analytics-worker}`、`apps/dashboard`（`AnalyticsPage`/`DevelopersPage` + `recharts@3.11.3` 分包）、`tests/e2e/m6.flow.spec.ts`。
- **实测结果（全部退出码 0，无残留端口，5 个 Docker 容器均 healthy）**：
  - `pnpm run doctor`：23/23 `[OK]`（含 `linketic-clickhouse=healthy`、`http://127.0.0.1:8123`）。
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿通过（`apps/dashboard` 分包零 >500 kB 警告）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均为 production 门禁处）。
  - **AT-049 ~ AT-053（`verify_m6_live.mjs`，真实 ClickHouse 24.12 + Redis + Postgres）**：
    - AT-049/051：重复 `event_id` 经 `FINAL` 精确去重（`clicks=4`），`visitor_day` 精确 32 字节；跨两天同访客 `daily_uv_sum=2`；`US(1)+CN(3)<10` 合并为「其他」=4。
    - AT-050：实停 `linketic-clickhouse` 期间 `edge-router` 302 不受影响、`analytics-worker /readyz` 返 `200 degraded`、`summary` 返 `503 analytics_delayed`；已重启恢复 healthy。
    - AT-052：Free 导出 403；Business 导出 `202`→下载 `200 text/csv`→降级 `viewer` 后立即 `403`。
    - AT-053：无 step-up 403、明文仅首次返（`listLeakedSecret=false`）、混用 Bearer+Cookie(`GET`) 400、只读写操作 403、Free `rpm=10` 触发 `429 + Retry-After:55`、撤销后立即 401。
  - **Playwright `m6.flow.spec.ts`**：1/1 PASS（7.2s），`/analytics` UTC 口径与双呈现、`/developers` 占位密钥示例与默认只读勾选、390px 无溢出。已目检 `m6-01/02/03` 截图。
- **未联调 / 未测项**：真实 GeoIP 库、云托管 ClickHouse、24h 自然导出 URL 过期与 Linux CI `go test -race`。
- **下一步**：建议进入 **M7（订阅、套餐、限额、对账、退款、后台全部菜单与审计、邮件事件联动）**。

## 2026-12-25 · M5 个人主页 Bio、官网全量页面、简体中文与无障碍独立验收（qa-verifier）

- **范围**：`cmd/seed`（`bio.team-a.test` 私有 Bio 域种子）、`internal/resources/m5_bio.go`、`internal/moderation/bio_worker.go`、`internal/edge/bio_serve.go`、`apps/web`（26 个静态页 + 9 份法律审阅草案 + `robots.txt`/`sitemap.xml` + 沙箱 `/pricing`）、`apps/dashboard`（`BioPage.tsx` dnd-kit 工作台 + `TextPage.tsx` 禁用远程 `img`/`svg` + 分包）、`tests/e2e/m5.flow.spec.ts`。
- **实测结果（全部退出码 0，无残留端口）**：
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build`：全绿（19+ Go 测试包与 `qa/validate.py` PASS；`apps/web` 26 个静态页构建完成；`apps/dashboard` 分包无 >500 kB 警告）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均位于 production 门禁处）。
  - **AT-043 ~ AT-046 & `/api/v1/plans`（`verify_m5_live.mjs`）**：
    - `GET /api/v1/plans` 返回 200，5 档套餐（`free`/`lite`/`pro`/`business`/`enterprise`）。
    - AT-045：`emerald_glow` 403、Free `hide_platform_branding=true` 403、伪造 `profile.verified_badge` 422；`edge-router` 强制显示「由 Linketic 强力驱动」，无 `<script>` 执行与自动 `<iframe>`。
    - AT-043/044：`saveBio` 缺 `If-Match` 428 / 错版本 412 / 合法 200 不改线上 `payload`；二次 `blocked.test` 发布经 worker 拦截后线上完整保留 v1 快照（`preservedV1AfterReject=true`）。
    - AT-046：公共短域 `root=true` 409、`root=true+slug` 400、私有 Bio 域根主页 `201 slug=""` 且 `edge-router` `Host GET /` 200 渲染 Bio、重复根主页 409。
  - **官网 27 路由 & Playwright `m5.flow.spec.ts`（AT-047/048，1/1 PASS，16.5s）**：
    - 27 路由全部 HTTP 200；9 份法律审阅草案均含 `noindex` 与「审阅草案」警示。
    - 强制 `en-US` locale + `Accept-Language` 下官网与控制台均保持 `lang="zh-CN"`、无语言前缀/切换器；`/pricing` 在 `1440×900`/`768×1024`/`390×844`/`320×720`/等效 200%(`640×400`) 下无横向溢出；注册页 Tab 焦点可见；`TextPage` Markdown 远程图片已被 DOMPurify 剥离；Bio 桌面与 390px 无溢出。
  - 端口 `4321/5173/5174/18080–18084` 均已释放。
- **未联调 / 非阻断说明**：真实 Threat Intel / Cloudflare 域名与 TLS 未联调；`/pricing` 窄卡年付总额末尾「年」略换行（非阻断）。
- **下一步**：建议进入 **M6（异步分析、ClickHouse/隐私化、导出、开放 API、开发者文档与邮件告警）**。

## 2026-12-25 · M4 文件与文本独立验收及 M0–M4 阶段性冻结（qa-verifier）

- **暂停与冻结状态**：按用户指令，完成 M4 独立验收与 M0–M4 回归后**彻底暂停**，未进入 M5–M8；未删文件、未清库、未清卷、未 push。Docker 本地依赖（`postgres`/`redis`/`mailpit`/`minio`）保持健康运行。
- **M4 实测范围**：`internal/adapter/{filescan,storage}`、`internal/files`、`internal/resources/m4_handlers.go`、`internal/moderation/{file_worker,csv_worker}.go`、`internal/edge/{file_serve,text_serve}.go`、`apps/dashboard`（`FilesPage`/`TextPage`/`CsvImportModal`/`vite.config.ts` 分包）。
- **独立实测结果（全部退出码 0，无残留测试端口）**：
  - `pnpm run doctor`：21/21 `[OK]`（含 `linketic-minio=running(healthy)`，匿名 GET `linketic-dev-private` 实测 **403**）。
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全绿；`apps/dashboard` 分包成功（`index` 310 kB、`vendor-react` 181 kB、`vendor-qr` 153 kB、`vendor-tanstack` 104 kB），**零 >500 kB chunk 警告**。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 7（均为 `config.go`/`oauth.go`/`domain.go`/`filescan.go`/`cmd/core-api/main.go` 生产门禁处，确认 `production` 禁 fixture）。
  - **AT-035 ~ AT-042（`verify_m4_live.mjs`，真实 MinIO + Postgres + Redis + `core-api`/`worker`/`edge-router`）**：全部 PASS：
    - AT-035/039：Multipart 预签名 PUT → `listParts` → `complete` SHA-256 → `scan=clean` → `bytes_stored(lifetime)=54|0`；`f.content.test` `HEAD` 200、`nosniff`、`CSP: default-src 'none'; sandbox`、净化 `Content-Disposition`、单段 `Range` 206（`Hello`）、多段 `Range` 416。
    - AT-036：租户 B 读/引用 A 的 `file_id` 全返回 404。
    - AT-037/038：连续两次 `abortUpload` 均 200 且账本守恒（`54|0`）；`5GiB+1` 与 `image/svg+xml` 均 400 拒绝。
    - AT-040：含 BOM CSV `dry_run=true` 返回 `202 succeeded`（`valid_rows=1/error_rows=1/row=3`）；正式异步导入 `succeeded`（`total=1/succeeded=1/failed=0`）。
    - AT-041：`burn=true` GET 确认页不泄露明文；**50 并发 `POST /_lk/consume` 精确 1 份明文(200)、49 个 410**；DB 已抹除 `cipher_b64` 且 `revisions=0`。
    - AT-042：非法 JSON 返回 400；Markdown `<script>`/`onerror`/`javascript:` 全阻断/转义。
  - **M0–M2 全量回归**：`go test -count=1 -tags=integration ./tests/integration -run "TestM0|TestM1CoreFlow|TestM2"` PASS（23.06s）。
  - **Playwright `m4.flow.spec.ts`**：1/1 PASS（6.3s），`/files`、`/text` 桌面与 390px 移动无溢出、零 `pageerror`。
- **非阻断观察与未联调外部项**：
  1. `apps/dashboard` Markdown 预览目前仅靠 DOMPurify 剥离脚本/事件属性，若需与 `edge-router` 同步阻断远程图片可在后续将 `img` 加入 `FORBID_TAGS`。
  2. `pnpm run doctor` 已解决 pnpm 10 内置 `doctor` 冲突，注意后续统一使用 `pnpm run doctor`。
  3. 未联调/仅模拟项：真实 ClamAV/商业 AV、真实 AWS S3/R2、Cloudflare for SaaS / Caddy、Google GIS One Tap、GitHub OAuth、SES、Stripe/支付宝/微信支付、ClickHouse、员工 OIDC SSO + 强制 MFA、Linux CI `go test -race`、20m 自然时钟过期。
- **M5–M8 后续开发计划与精确恢复入口**：
  - 恢复指令：用户授权恢复后，从 **M5（个人主页 Bio 草稿/模板/发布/回滚、官网完整页、定价、法律中心、暗色、无障碍）** 启动；随后依次 M6（异步分析/ClickHouse/导出/开放 API）、M7（商业化订阅/退款/完整后台）、M8（压测/恢复/真实沙箱联调/放行评估）。
  - 精确代码基线：本地 `main` 分支，M3 commit `bcb5ed6`，工作区含 M4 交付（待 arch-db/coordinator 按需提交 M4 本地 commit，禁止 push）。

## 2026-12-25 · M3 资源运营、二维码、自定义域名、免登录举报与员工处置独立验收（qa-verifier）

- **范围**：`internal/adapter/domain`、`internal/edge`、`internal/moderation/{batch_worker,domain_worker}.go`、`internal/resources/m3_handlers.go`、`internal/domains`、`internal/staff`、`apps/web/src/components/AbuseForm.tsx`、`packages/ui/src/components/DataTable.tsx`、`apps/dashboard`（DataTable/标签/文件夹/批量/回收站/访问策略/换址/版本/QrCodeModal/DomainsPage）、`apps/admin`（员工模拟登录、举报队列与详情处置）、`tests/e2e/m3.flow.spec.ts`。
- **缺陷捕获与闭环**：`pnpm lint` 捕获 `cmd/edge-router/main.go` 未通过 `gofmt`，已退回 `@edge-worker` 修复，复验 `pnpm lint && pnpm typecheck && pnpm test && pnpm build` 全绿（17 个 Go 测试包 + `qa/validate.py` PASS）。
- **实测结果（全部退出码 0，仅本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 6（均为 `config.go`/`oauth.go`/`domain.go`/`cmd/core-api/main.go` 生产门禁处，确认 `production` 禁用 fixture）；核验 `edge/router.go` 仅 `IsDevOrTest()` 挂载 `/_lk/debug/*`、`staff/service.go` 仅 `IsDevOrTest()` 挂载 `dev-login`。
  - **AT-026 ~ AT-034 全量实测（`verify_m3_live.mjs`）**：
    - AT-026：双端同 ETag `PATCH` → 第 1 次 200、第 2 次 **412**。
    - AT-027：保留字 `Admin` 返回 400；大写规范化小写；换址产生 `tombstone` 后抢占返回 **409**。
    - AT-029：`Twitterbot` UA / `HEAD` / 匿名 `GET` 受保护资源全 403 且无私密标题/Location/不扣次（`used_count=0`）；`POST /_lk/unlock` 签发隔离 Cookie 后 303→200；改密码后旧授权立即 403 失效。
    - AT-030：`max_clicks=3`，确认页防预取 200；**50 并发 `POST /_lk/claim` 精确放行 3 个 302、拒 47 个，DB `used_count=3`**。
    - AT-031/032（`仅模拟 fixture`）：`badtxt`/`caa`/`sslfail` 确定性 `failed`，`retry` 首败复查 `active`，`ok` `active`；解绑 `202 -> released` 后新租户重绑 `201` 生成全新 TXT（`freshTxtDifferent=true`）。
    - AT-033：预热 302 → `/_lk/debug/disconnect` 断线返回 **503 + `Retry-After: 3`** → 期间暂停 → `reconnect` 补齐 `edge_offsets` 返回 **410**（无 `Location`）。
    - AT-034：官网 `/abuse` 免登录举报返回仅一次随机回执；`18082` 拒客户 Cookie 403；`review` 详情不泄露举报人邮箱、`suspend` 200、自复核 **409**；`security` 双人复核 `restore` 200 且资源保持原 `paused` 态（`review=approved`）、公开进度 `restored`。
  - **Playwright `m3.flow.spec.ts`（1/1 PASS，14.0s）**：贯通控制台注册建链 → `DataTable` 与 `QrCodeModal`（`jsQR` 解码核验）→ 回收站/域名页 → 官网 `/abuse` 真举报与回执 → 运营后台独立上下文（避开本地 127.0.0.1 共享客户 Cookie 触发 403 隔离拦截）登录并核查举报详情不泄露邮箱 → 访客输密页 18081（桌面+390px）。已目检 `m3-02/06/07/08/09` 全部核心验收画面。
  - 测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **未联调 / 仅模拟说明**：真实 Cloudflare for SaaS / Caddy ask、员工 OIDC SSO + 强制 MFA、真实外部 Threat Intel / SES / OAuth、Linux CI `go test -race` 未联调/执行；本地域名校验与断线恢复为确定性测试适配。
- **下一步**：建议进入 **M4（分片上传与取消、扫描、引用、下载、图床、文本与单次读取、CSV 文件导入）**。

## 2026-12-25 · M2 身份、安全、社交登录与多租户团队独立验收（qa-verifier）

- **范围**：`internal/adapter/oauth`、`internal/auth/{totp,m2_security,m2_social_privacy,service}.go`、`internal/workspaces/m2_handlers.go`、`internal/httpapi`、`cmd/core-api`、`apps/web/src/pages/help.astro`、`packages/ui/src/components/{DomainWizard,DataTable}.tsx`、`apps/dashboard`（认证/社交/MFA/个人中心/团队治理/消息与申诉全量页面）、`tests/integration/m2_identity_team_test.go`、`tests/e2e/m2.flow.spec.ts`。
- **实测命令与结果（全部退出码 0，仅本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全绿通过（13 个 Go 测试包与 `qa/validate.py` PASS；5 个 Go 二进制及 3 个前端应用构建通过）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0，warnings 5（均为 `config.go`/`oauth.go`/`cmd/core-api/main.go` 生产门禁相关，人工复核安全）。
  - `TestM2*`（3/3 PASS，14.10s）：
    - `TestM2PasswordRecoverySessionsAndMFA`（4.58s）：AT-012 中性反馈、AT-013 重发旧链 410、AT-014 重置撤双旧会话 401 且保留 MFA、AT-023 恢复码单次核销/重放 401/同一步 TOTP 重放 401/轮换 10 新码。
    - `TestM2SocialAndLastCredential`（1.98s）：AT-015/016 Google `consent` 拒条款 400 不建号/确认建号/`onetap` 同身份、AT-019 同邮箱 `link_required` 不自动合并、AT-020 GitHub `noreply` 降级 `supply_email`、AT-021 重放事务 410 与主动绑定、AT-022 纯社交禁解绑最后主凭据。
    - `TestM2TeamInviteTransferAndClosure`（6.05s）：免费团队超席位 409、AT-024 唯一 Owner 禁退出/禁注销 409 `last_owner`、非成员审计 404、关闭团队后允许注销、通知与偏好 200。
  - Pro 团队邀请与双步移交实测（`verify_m2_live.mjs` `[PRO_TEAM_PASS]`）：错邮箱接邀 403、正确接邀 200、Admin 禁邀 Admin 403、错人接受移交 404、目标接受移交 200；DB 实证 `owner_count=1`（原 Owner 降 `admin`、新 Owner 升 `owner`）、写入 `workspace.ownership_transferred` 审计、移除旧 Owner 后访问立即 404。
  - Playwright `m2.flow.spec.ts`（1/1 PASS，14.9s）：`/help` 纯简体中文合规 → `/forgot-password` 中性反馈 → `/login` 显式标注「本地测试身份适配器」→ Google `local_fixture` `consent` 建号 → 遍历 `/account/{security,profile,notifications,privacy}`、`/inbox`、`/appeals`、`/w/$slug/{members,audit,settings}` 零 `pageerror` → 390px 安全设置无溢出 → AT-018 退出回 `/login` 不回弹。已目检 `m2-01/03/04/05` 截图。
  - 测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **非阻断 UX 观察（建议后续顺手优化）**：
  1. `apps/dashboard` 安全页「已绑定登录方式」中未绑定提供方目前也展示「解绑 GitHub」，建议按已绑定态切换为「绑定 / 解绑」。
  2. `GithubCallbackPage` 遇 `next !== "complete"`（如 `supply_email`/`consent`）时提示返回登录页，后续可原地承接补邮/确认表单。
- **未联调 / 仅模拟说明**：AT-015/016/019/020 使用 `local_fixture` 本地适配器（生产强制禁用）；真实 Google GIS One Tap、GitHub OAuth、SES、20m 自然时钟过期、Linux CI `go test -race` 仍未联调/执行；AT-024 离职后导出撤权待 M6 AT-052。
- **下一步**：建议进入 **M3（标签、文件夹、批量、历史、回收站、别名、二维码、有效期、自定义域名、审核与举报、边缘中断恢复）**。

## 2026-12-25 · M1 第一条短链全链路独立验收与缺陷复验（qa-verifier）

- **范围**：`internal/adapter/{mail,threat}`、`internal/{auth,workspaces,resources,messaging,moderation,edge}`、`internal/httpapi`、`cmd/{core-api,edge-router,worker}`、`apps/web`（handoff 交接与 `/api/v1/staff*` 拦截）、`apps/dashboard`（注册/防预取验证/登录/资源库/新建抽屉/详情暂停恢复）、`tests/integration/m1_core_flow_test.go`、`tests/e2e/m1.flow.spec.ts`。
- **实测命令与结果（全部退出码 0，仅使用本地隔离环境 Postgres/Redis/Mailpit 与合成数据）**：
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全部通过，**零 `DEP0190` 警告**（`qa/validate.py` 与 11 个 Go 测试包全 PASS；5 个 Go 二进制及 3 个前端应用构建通过）。
  - `node tests/security/m0_static_audit.mjs --report`：阻断 0、人工复核 warnings 2（均为 `config.go` 生产门禁相关）。
  - 真实四服务 + 三前端联调（`core-api` 18080/18082、`edge-router` 18081、`worker` 18083、`analytics-worker` 18084、`web` 4321 dev、`dashboard` 5173 preview、`admin` 5174 preview）：
    - `apps/web` `4321` 拦截 `/api/v1/staff/me` 返回 `404 application/problem+json`。
    - M0 回归（`-count=1`）：`TestM0ProductionGuard` 6/6 PASS、`TestM0HealthAndIsolation` 12/12 PASS。
    - `TestM1CoreFlow`（AT-005 ~ AT-011）：PASS（7.37s），实测 `AT-010` 暂停停发耗时 **28.07ms**（HTTP 410 无 `Location`）、恢复复通耗时 **24.82ms**（HTTP 302 原目标）；`If-Match` 缺 428 / 错 412；跨租户读/改 4 场景全 404；`blocked.test` 拦截释放预占、`timeout.test` 保持未发布、`delay.test` (v1) 不覆盖 v2。
    - Playwright `m1.flow.spec.ts`（`desktop-1440` + `390×844` 移动溢出检查）：1/1 PASS（11.9s），真实贯通 4321 官网预览零请求 → `handoff` 票据跳转（URL 不含原 URL）→ 5173 注册 → Mailpit 实取链接 → GET 不自动激活 → 主动确认 → 自动预填不自动发布 → 别名规范化 → 审核通过 → `edge-router` 302 → 详情暂停 410 → 恢复 302 → 390px 列表无溢出，零未预期控制台错误。
  - 全部测试进程已清理，4321/5173/5174/18080–18084 均无残留监听。
- **验收捕获并已闭环修复的缺陷**：
  - 初验查验 `usage_ledger` 发现：`delay.test` (v1) 在首审完成前被 `PATCH` 改为 v2 时，因 `resources/service.go` 固定传 `rescan: true` 且 `moderation/worker.go` 跳过 `!p.Rescan`，导致 `reserve:<resID>` 永久卡在 `reserved` 未结算为 `used`；顺带发现 `edge_changes.version` 编码在 `resources` 与 `moderation` 不一致。已退回 `@go-backend` 修复为按原始 `reserve` `period_key` 幂等 `finalizeReservation()` 并统一 `edge_changes.version = newPolicyVer`。复验 SQL 实证最新测试空间 `p-01a2a939da99`：`resources=4, used=2, reserved=1`（2 条 approved 均含 `reserve+settle`，1 条 blocked 含 `reserve+release`，1 条 timeout error 保留 `reserve`），账本严格守恒。
- **非阻断说明与未联调项**：
  - 本机无 64 位 gcc（`CGO_ENABLED=0`），无法执行 `go test -race`，已通过真实并发 HTTP 与数据库事务复验替代（Linux CI 待补 `-race`）。
  - 邮件（`mailpit`）与安全扫描（`fixture`）为本地适配器；真实 SES、Web Risk、Google/GitHub/One Tap、Stripe、Cloudflare、MinIO、ClickHouse 仍未联调。
  - `m1-01-web-preview.png` 为 `astro dev` 运行，页面底部带 Astro 开发工具条（静态构建产物不含）。
- **下一步**：M1 退出标准已满足，建议进入 **M2（找回密码、会话管理、邮箱改绑、MFA、Google/GitHub/One Tap、邀请、角色、注销、通知偏好、条款与申诉）**。

## 2026-12-25 · M0 工程初始化与独立交叉验收（qa-verifier）

- **范围**：全工作区 M0 产出（`arch-db`、`go-backend`、`web-ui`、`app-console`、`qa-verifier`），包含隔离 Go 1.24.13 工具链、Docker 本地基础设施（Postgres 16 / Redis 7 / Mailpit）、Goose 001/002 迁移与幂等种子、`internal/platform/*`、`packages/api-client`、`packages/ui`、`cmd/{core-api,edge-router,worker,analytics-worker,seed}`、`apps/{web,dashboard,admin}`、`tests/*`。
- **独立复验命令与结果（全部退出码 0，仅使用本地隔离环境与合成数据）**：
  - `pnpm run doctor`：20/20 `[OK]`（Node v24.22.1、pnpm 10.7.1、隔离 Go 1.24.13、goose/sqlc/oapi-codegen、Python 3.15.2 `.venv`、Docker linux 29.9.2、postgres/redis/mailpit 全部 healthy）。
  - `pnpm generate`：TS 类型声明 `packages/api-client/src/schema.d.ts` 生成通过（341.5ms）；`sqlc` 暂无 `.sql` 查询自动跳过；`oapi-codegen v2.4.1` 已知不原生支持 OpenAPI 3.1 `anyOf+null`，保持源契约只读未改并记录于 `contracts/generated/README.md`。
  - `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`：全部通过（Go vet/gofmt、`qa/validate.py` 155 operations / 19 schemas / 30 cases / 37 中文邮件模板 / 法律与套餐种子、5 个 Go 二进制及 3 个前端应用构建通过）。
  - AT-002 数据库校验：`linketic_dev` 与 `linketic_test` 均已应用 Goose 001/002（60 张领域表、5 个套餐种子）；`linketic_test` 重跑 `qa/db-smoke.sql`（`ON_ERROR_STOP=1`）全部通过并回滚（`users=0`、`plan_versions=5`）；`linketic_dev` 种子核验 `domains=2`、`workspaces=3`、`users=6`、`members=6`、`staff=5`（五角色各 1）、`legal_versions=3`、`legal_events=18`。
  - AT-003：`internal/platform/jsonx` 单测 4/4 PASS（三态 `OptionalNullable`、拒绝未知字段/重复键/尾随/超限）+ `node tests/contract/m0_contract_check.mjs` PASS。
  - AT-004：`go test -v -tags=integration ./tests/integration -run TestM0ProductionGuard`（6/6 PASS），`core-api` / `edge-router` / `worker` 在 `APP_ENV=production` 配空密钥或 fixture/mailpit 时均以退出码 1 拒绝启动且不泄露敏感值。
  - AT-001：启全量 4 个 Go 服务与 3 个前端服务实测：`TestM0HealthAndIsolation` 12/12 PASS（18080/18081/18082/18083/18084 健康端点与双端口/边缘隔离，`analytics-worker` 无 ClickHouse 返回 `200 degraded`）；代理隔离实测 `5173` 转发 `/api/v1/meta` 200 且拒 `/api/v1/staff/*`、`/staff/auth/*` 404，`5174` 转发 `/api/v1/staff/me` 401、`/staff/auth/status` 200 且拒客户 `/api/*` 404，`4321` `astro dev` 转发 `/api/v1/meta` 200；`pnpm test:e2e`（Playwright + 本机 Chrome，1440/768/390/320 四视口 × 三应用）12/12 PASS，零控制台错误，纯简体中文无语言切换器/前缀。验证结束已清理全部测试进程，端口 4321/5173/5174/18080–18084 均无残留监听。
  - 静态安全审查：`node tests/security/m0_static_audit.mjs --report`（已修复对 `scripts/lint.mjs` 提示文案的误报）阻断问题 0，人工复核 2 条 `config.go` fixture 引用确认受生产门禁保护。核心源契约与 001/002 迁移文件 `git diff` 为空。
- **非阻断观察（建议 M1/后续处理）**：
  1. `pnpm doctor` 与 pnpm 10.7.1 内置命令冲突（静默退出 0），项目脚本需以 `pnpm run doctor` 调用（建议文档说明或改脚本名）。
  2. `apps/web` 在 `output: "static"` 的 `astro preview` 下不代理 `/api/v1`（返回静态 404 HTML），`astro dev` 代理正常；预发/生产需反代转发，同时建议 `apps/web` 代理层补充 `/api/v1/staff*` 显式拦截并复核 `changeOrigin` 与同源 `OriginCheck` 的交互。
  3. Node 24 下部分 `scripts/*.mjs` 使用 `shell: true` 打印 `DEP0190` 警告（不影响结果）。
  4. `internal/httpapi/routers.go` 元信息端点返回 `"locale": "zh-CN"`（非参数或切换器），契约保持无 `locale` 字段。
- **尚未联调 / 未验证**：全新空白机器冷克隆启动、MinIO、ClickHouse、真实邮件/OAuth/One Tap/支付/域名 DNS 与证书/威胁扫描服务、真实品牌母版与位图资产均未启动或未联调。
- **下一步**：M0 退出标准已满足，建议立即进入 M1（首页真实输入草稿交接、注册与邮箱验证、个人空间、新建短链、模拟安全审核、网关 302 跳转、暂停/恢复与 Mailpit 测试收件箱）。

## CI 兼容性修正 · 2026-12-25

- 本地 libpq 的 PQconninfoParse 拒绝 URI 查询项 TimeZone，移除此项后解析成功。CI 用 PGTZ=UTC 指定 psql 时区，保留服务端 UTC 设置，执行 db-smoke 前校验 SHOW TimeZone。
- 原推送的三个作业没有执行步骤。本次 Linux 检查结果以修复分支的 PR 为准。竞态测试步骤未设置数据库连接，不能据此判定所有数据库集成场景通过。
