# Batch 1 独立验证报告（`feat/full-b1-r-b-w`）

- **结论**：`VERDICT: GO`（代码与安全审计通过、契约/路由/静态/范围全绿、Linux `-race` 6 包 **0 FAIL / 0 SKIP / 0 DATA RACE**、Bio 21 套主题 Playwright **21/21 PASS**、前端单测 **47/47 PASS**；临时资源已全部清理且主工作区干净）
- **验证智能体**：`b1-verifier`（只读审查与真实业务入口实测，零修改仓库代码）
- **被测分支**：`feat/full-b1-r-b-w`
- **受测提交 SHA**：`96b55b26de3ffcfb580b811f9dd5eb16fa14e815`
- **基线 `main` SHA**：`65afc68dd3bebc0f7b786b4b88a153381d19eec8`
- **覆盖编号**：
  - 高级路由与投放分析：`R01`、`R02`、`R03`、`R04`、`R05`、`R06`、`R07`、`R08`、`R09`
  - 个人主页编辑器与 21 套主题：`B01`、`B02`、`B03`、`B04`、`B05`、`B06`、`B07`、`B08`、`B09`
  - 21 套主题清单：`T01`、`T02`、`T03`、`T04`、`T05`、`T06`、`T07`、`T08`、`T09`、`T10`、`T11`、`T12`、`T13`、`T14`、`T15`、`T16`、`T17`、`T18`、`T19`、`T20`、`T21`
  - 出站 Webhook 生命周期：`W01`、`W02`、`W03`、`W04`
  - 新增 API 操作：`N001`、`N002`、`N003`、`N004`、`N005`、`N006`、`N007`、`N008`、`N009`
- **脱敏说明**：本报告不含任何真实密钥、令牌、口令、签名原文或真实访客 IP；全部验证基于隔离容器与合成测试数据。

## 一、代码、迁移与安全审计（全部通过）

1. **差异规模**：`git diff --stat main..feat/full-b1-r-b-w` 显示变更 `82` 个文件（`+16982 / -1540`）。
2. **受保护文件零修改**：`git diff --name-only main..feat/full-b1-r-b-w` 核对以下路径均为空输出：
   - 历史迁移：`db/postgres/001*`–`015*`、`db/clickhouse/001*`–`002*`；
   - 范围基线：`qa/scope/matrix/*`、`qa/scope/baseline.json`；
   - 依赖锁文件：`go.mod`、`go.sum`、`pnpm-lock.yaml`（零新增依赖）。
3. **版本期望值**：`internal/platform/version/version.go` 中 `const ExpectedSchema = 17`。
4. **增量迁移幂等核验**：
   - PG `016_smart_routing_and_conversions.sql` 与 `017_webhook_replay_and_rotation.sql` 在全新隔离空库 `linketic_r_test` / `linketic_b_test` / `linketic_b1v_w_test` 上均成功迁至 `version: 17`（18 条应用记录含 version 0），且 `cmd/seed` 幂等通过；`cmd/seed` 安全拦截（仅允许回环地址及 `linketic_*_dev`/`linketic_*_test`）生效正常。
   - ClickHouse `001` → `002` → `003_analytics_routing_dimensions.sql` 执行成功，重复重跑 `003` 幂等返回成功；确认存在列 `route_kind LowCardinality(String)`、`rule_version UInt64`、`variant String`、`utm_source String`。
5. **安全红线抽查**：
   - 新增行关键词扫描（`internal/`、`db/`、`cmd/`、`examples/`、`apps/`）：零硬编码密钥、零明文 secret 打日志、零原始 IP 进 ClickHouse（分析仅增 `route_kind`/`rule_version`；敏感键阻断表显式包含 `ip`、`client_ip`、`remote_addr`、`x_forwarded_for`）。
   - `internal/auth/m6_hooks.go` 审计记录仅写入 `events`、`key_version`、`original_event_id`、`replay_event_id` 等非敏感元数据，零明文密钥或密文。
   - `internal/webhooks/worker.go` 保留连接级 SSRF 防护与禁重定向（`TestNewSafeHTTPClientBlocksLoopbackMetadataAndRedirects` `-race` PASS），到期旧密钥通过 `CleanupExpiredPreviousSecrets` 置 `NULL`。
   - `internal/edge/bio_themes_css.go` 零 `url(`、零 `@import`、零外链字体、零 `<script>`、零 `javascript:`、零 `expression(`。
   - `internal/httpapi/routers.go` 新增 9 个接口均挂载在 `authed`、`RequireSession` 或 `RequireScope("resources.write" / "analytics.read")` 下。
   - 存量规则默认安全：`internal/edge/routing.go` 严格要求 `entry.Review == "approved" && entry.State == "active" && entry.Routing.SmartEnabled && entry.SmartAllowed && s.isSmartRoutingEnabled(...)` 才执行智能分流；`internal/resources/routing_rules.go` 对未显式启用的存量规则回落默认地址并标记 `legacy_archived_rules`。
   - 前端新增页面与组件（`BioPage.tsx`、`DevelopersPage.tsx`、`AnalyticsPage.tsx`、`ResourceDetailPage.tsx`、`BioPreview.tsx`、`ThemePicker.tsx`、`AnalyticsInsightBoard.tsx`）扫描零尾随 `→`、零硬编码 `whsec_`、零条件 Hook 可疑调用。

## 二、契约、静态安全、范围与前端单测（全部 EXIT=0）

| 命令 | 结果 |
| --- | --- |
| `.venv\Scripts\python.exe qa/validate.py` | `EXIT=0`：`PASS 264 operations, 19 standalone schemas, 30 cases, examples and product JSON`；`PASS 49 Chinese messages, HTML/text interpolation, legal tokens, plan seed` |
| `node tests/contract/route_parity_check.mjs` | `EXIT=0`：`operations.csv=264`、`V1 已匹配路由=264`、`缺失=0`、`ROUTE_PARITY=PASS` |
| `node tests/security/m0_static_audit.mjs` | `EXIT=0`：`findings: 0`、`warnings: 20`（均为既有 `local_fixture` 非生产守卫人工复核项） |
| `.venv\Scripts\python.exe qa/scope/check.py` | `EXIT=0`：共 `480` 项，证据记录齐全 `58` 项，未结 `422` 项（含 `待复验`: features=22、themes=21、新增=9） |
| `node --test examples/webhook-receiver/node/verify.test.mjs` | `EXIT=0`：`4/4 PASS`、`0 fail / 0 skipped` |
| `node --experimental-strip-types --test apps/dashboard/src/lib/*.test.ts` | `EXIT=0`：`47/47 PASS`、`0 fail / 0 skipped`（含 `apiRouting.test.ts`、`bioThemes.test.ts`、`webhookPro.test.ts`） |
| `go build ./cmd/core-api` & `go build ./cmd/edge-router`（输出至临时目录） | `BUILD_EXIT=0` |

## 三、Linux `-race -count=1` 核心包竞态测试（0 FAIL / 0 SKIP / 0 DATA RACE）

运行环境：`golang:1.24-alpine`（`go1.24.13 linux/amd64`，`CGO_ENABLED=1`，挂载只读仓库与模块缓存），连接隔离容器网络 `lk_full_test_net` 下的 `lk_full_test_pg`（`linketic_r_test` / `linketic_b_test` / `linketic_b1v_w_test`）、`lk_full_test_redis`（DB `/3`、`/4`、`/9`）与 `lk_full_test_ch`（`linketic_analytics_r_test`）；`internal/edge` 5 个既有 `utm_test.go` 集成用例补跑于 `linketic_test` + Redis DB `/8`（彻底消除 SKIP）。

| 包 | 用例覆盖 | 结果 |
| --- | --- | --- |
| `internal/resources` | `TestAll21BioThemesMetadataAndGroups`、`TestBioThemesEntitlementMatrix`、`TestValidateAll21ThemesAndZeroFieldLoss`、`TestCheckBioThemesEntitlementDB`、`TestValidateBioDocumentRules`、`TestRouteSelectionPrecedence`、`TestRouteWeightContract`（5 子测试）、`TestR01FiveBranchWeightsAndLegacyCompatibility`、`TestR07PassthroughAndSensitiveKeyBlocking`、`TestR01R09RoutingAndConversionsIntegration`（6 预览子测试）、`TestValidateBioDocumentDraftMode`、`TestMergeUTMEdgeCases`（3 子测试）、`TestV167Routing301RejectedAndAllTargetsExtracted` | **PASS**（`1.584s`，0 FAIL / 0 SKIP / 0 RACE） |
| `internal/edge`（主轮） | `TestAll21ThemesDistinctSSRAndSafety`、`TestExtendedThemeEdgeCasesAndSnapshotExport`（导出 21 套 SSR HTML）、`TestEdgeBioThemesEntitlementDB`、`TestRenderBioHTMLSecurityAndThemes`、`TestR02DetectRoutingDeviceNeverMapsUnknownToDesktop`、`TestR04RandomSamplingDistribution`、`TestR02ToR08FullStackEndToEnd`、`TestReviewUTMMergePreservesUntouchedParts` | **PASS**（`2.228s`，0 FAIL / 0 RACE） |
| `internal/edge`（UTM 补跑） | `TestReviewUTMLocation`、`TestUTMFullAPIToEdgeLifecycle`、`TestUTMLegacyCacheTargetedInvalidation`、`TestUTMLimitedClaimAndPasswordProtection`（2 子测试）、`TestUTMNotAppliedToNonRedirectOrFallbackPaths` | **PASS**（`3.336s`，0 FAIL / 0 SKIP / 0 RACE） |
| `internal/analyticsapi` | 全部 `8` 项（含 `TestR08RoutingLowSampleMergeAndExportParity`、`TestR08ClickHouseEndToEndPipeline`） | **PASS**（`1.434s`，0 FAIL / 0 SKIP / 0 RACE） |
| `internal/webhooks` | 全部 `10` 项（含 `TestNewSafeHTTPClientBlocksLoopbackMetadataAndRedirects`、`TestWebhookDeadLetterAttemptsAndSuppressionNoRevive`、`TestWebhookDualSignatureRotationAndCleanup`、`TestV167FullURLAndAllSevenEventsDelivery`） | **PASS**（`5.095s`，0 FAIL / 0 SKIP / 0 RACE） |
| `internal/auth` | `TestValidateWebhookURL`、`TestValidateWebhookEvents`、`TestWebhookDeliveryGateAndSignature`、`TestHandleListHooksDeliverySummaryStates`、`TestWebhookLifecycleHandlers` | **PASS**（`1.470s`，0 FAIL / 0 SKIP / 0 RACE） |
| `examples/webhook-receiver/go` | `TestVerifySignatureRotationLifecycle`、`TestHandlerDeduplicatesAndRejectsTampered` | **PASS**（`1.039s`，0 FAIL / 0 SKIP / 0 RACE） |

## 四、真实业务入口与 Playwright 实机验证

1. **Bio 21 套主题 Playwright 实机回归（`tests/e2e/full-b-bio-21-themes.mjs`）**：
   - 使用上述 `internal/edge` `-race` 实时导出的 21 套 SSR HTML 快照在 Chromium 桌面 `1440×900`、移动 `390×844` 及 `reducedMotion: reduce` 下实测。
   - 结果：`BIO_E2E_EXIT=0`，`total=21 passed=21 failed=0`；全部 21 套主题（`T01` `minimal_light`、`T02` `carbon_dark`、`T03` `emerald_glow`、`T04` `glass_frost`、`T05` `editorial_serif`、`T06` `bento_grid`、`T07` `neo_brutal`、`T08` `sunset_mesh`、`T09` `paper_note`、`T10` `gallery_frame`、`T11` `business_card`、`T12` `podcast_show`、`T13` `product_catalog`、`T14` `photo_book`、`T15` `reading_list`、`T16` `event_schedule`、`T17` `resume_sheet`、`T18` `music_album`、`T19` `works_index`、`T20` `club_notice`、`T21` `travel_journal`）均满足：`desktopOverflow=false`、`mobileOverflow=false`、`focus=2px/solid`、`anims=0`、`extReq=0`、`consoleErrors=0`、`pageErrors=0`。
2. **新增 API（`N001`–`N009`）与门禁核验**：
   - `N001` `routingCapabilities`、`N002` `recordConversion`（两次同键幂等去重仅计 1）、`N003` `revokeConversion`、`N004` `listConversions`、`N005` `conversionSummary`：在 `TestR01R09RoutingAndConversionsIntegration`（真实 PG v17）`-race` PASS，覆盖 `free` 拒 `403 feature_disabled`、存量仅存档不改投、预览脱敏、低样本合并、超窗 `422`、撤销回空态。
   - `N006` `listHookDeliveries`、`N007` `replayHookDelivery`、`N008` `rotateHook`（双签）、`N009` `revokePreviousHookSecret`（退出双签）：在 `TestWebhookLifecycleHandlers`（真实 HTTP handler + PG v17 + Redis + 本地 TLS 接收端）与 `TestWebhookDualSignatureRotationAndCleanup` `-race` PASS，覆盖无 `step-up` `403`、缺幂等键 `400`、双击幂等 `X-Idempotency-Replay: true`、超 7 天 `410`、取消订阅 `409`、死信不复活、双签过渡与提前废止、审计无明文密钥。
   - Bio 21 套主题套餐门禁：`free` 拒扩展主题、`lite`/Pro 放行、权益过期回收、21 套往返切换零丢块（`TestCheckBioThemesEntitlementDB` + `TestEdgeBioThemesEntitlementDB` + `bioThemes.test.ts`）。
3. **隔离 `core-api.exe` 实机启动与基础安全门禁**：
   - 临时编译的 `core-api.exe` 连接 `linketic_r_test`（v17）+ Redis DB `/8` + ClickHouse `linketic_analytics_r_test` + Mailpit 启动成功（监听 `127.0.0.1:18089` 与 `127.0.0.1:18082`）。
   - 实测：`GET /api/v1/meta`、`GET /api/v1/auth/bootstrap` 正常；无 CSRF 写请求被拒 `403 csrf_invalid`；错密登录被拒 `401 invalid_credentials`；登录接口强制要求 CAPTCHA 安全校验（`400 captcha: 请先完成安全校验后再提交`），严格遵守不绕过 CAPTCHA 原则未强行穿透。

## 五、编号覆盖对照表

- `R01`–`R09`：均由 `internal/resources`、`internal/edge`、`internal/analyticsapi` `-race` 实测通过及 `apiRouting.test.ts` 覆盖（`R01`–`R09` 全绿）。
- `B01`–`B09` 与 `T01`–`T21`：均由 `internal/resources`、`internal/edge` `-race` 实测、`bioThemes.test.ts` 及 `full-b-bio-21-themes.mjs` 21/21 Playwright 实机验证通过。
- `W01`–`W04`：均由 `internal/webhooks`、`internal/auth`、`examples/webhook-receiver/go` `-race` 实测、`examples/webhook-receiver/node/verify.test.mjs`（4/4）及 `webhookPro.test.ts` 通过。
- `N001`–`N009`：均由 `validate.py`（264 ops）、`route_parity_check.mjs`（264/264）及真实 HTTP handler + PG v17/Redis/CH `-race` 集成测试通过。

## 六、未验证项与边界说明

- **带验证码登录后的控制台 4 页人工/交互点击 E2E**：因隔离 `core-api` 登录端点启用了 CAPTCHA 安全校验（严格遵守不绕过原则），本轮未穿透登录完成 `/w/<slug>/bio`、`/w/<slug>/developers`、`/w/<slug>/analytics`、`/w/<slug>/resources/<id>` 登录后浏览器点击 E2E，留待人工在浏览器完成验证码后或测试专用会话夹具阶段补验。
- **真实外部第三方服务**：公网 Webhook 投递、真实 GeoIP/MMDB 库与外部订单转化回调未接入真实生产环境，均在本地隔离环境中以合成数据与 TLS 模拟器验证。

## 七、清理与环境健康确认

- 已停止并取消临时 `core-api.exe` 后台进程。
- 已 `DROP` 全部临时库：PostgreSQL 仅保留 `linketic_test`、`postgres`；ClickHouse 仅保留 `linketic_analytics_test`、`default`、`system`、`information_schema`、`INFORMATION_SCHEMA`；Redis DB `/3`、`/4`、`/8`、`/9` 均已 `FLUSHDB`。
- `lk_full_test_*`（4/4 healthy）与 `openforum-*`（4/4 healthy）全部正常运行。
- 主工作区 `git status --short` 为空（零仓库改动）。
