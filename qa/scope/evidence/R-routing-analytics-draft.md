# R01–R09 高级路由与投放分析 验证证据

> **集成状态**：已合入 `feat/full-b1-r-b-w`，当前为 **`待复验`**（原开发分支自测草稿，待 Batch 1 双路独立验证智能体复跑真实业务入口与 Playwright 后置为 `通过`）。

- **批次与编号**：`R01`、`R02`、`R03`、`R04`、`R05`、`R06`、`R07`、`R08`、`R09`
- **基线提交**：`b7456b4f2fe2f49a38c77d46bf4eda897c2fb5a8`（`main`）
- **开发分支**：`feat/full-r-routing-analytics`
- **隔离依赖**（测完已 DROP 临时库并清空 Redis DB `/3`，零触碰共享基线与 `openforum-*`）：
  - PostgreSQL 16：`linketic_r_test`（`goose up` → `v16`，含 `016_smart_routing_and_conversions.sql`）
  - Redis 7：独立 DB `/3`
  - ClickHouse 24.12：`linketic_analytics_r_test`（顺序执行 `001` → `002` → `003`，双轮幂等通过）
- **脱敏说明**：本报告不含任何真实密钥、令牌、口令或真实访客 IP；所有测试数据均为合成数据。

## 一、补丁前 / 后对照证据（`route-selection.patch`）

- **补丁前**（仅复制 `route_validation_test.go.example` 执行 `go test -count=1 -v ./internal/resources -run '^TestRouteWeightContract$'`）：`BEFORE_EXIT=1`
  - `total99`：FAIL（`valid=false, got err=<nil>`）
  - `total101`：FAIL（`valid=false, got err=<nil>`）
  - `duplicate`：FAIL（`valid=false, got err=<nil>`）
  - `spaceDuplicate`：FAIL（`valid=false, got err=<nil>`）
  - `valid`：PASS
- **补丁后**（`git apply --check` + `git apply` 后执行 `go test -count=1 -v ./internal/resources -run '^(TestRouteWeightContract|TestRouteSelectionPrecedence)$'`）：`AFTER_EXIT=0`
  - `TestRouteSelectionPrecedence`：PASS
  - `TestRouteWeightContract/{total99,total101,duplicate,spaceDuplicate,valid}`：5/5 PASS

## 二、后端端到端与回归验证（已实测通过，0 FAIL / 0 SKIP）

1. **数据库增量迁移**：
   - `db/postgres/016_smart_routing_and_conversions.sql`：`goose: successfully migrated database to version: 16`（198.9ms），`cmd/seed` 幂等通过；
   - `db/clickhouse/003_analytics_routing_dimensions.sql`：两轮重跑 HTTP 200 幂等通过，确认存在列 `route_kind LowCardinality(String)`、`rule_version UInt64`、`variant String`、`utm_source String`。
2. **`internal/resources`（R01 / R07 / R09）**：
   - `TestRouteSelectionPrecedence`：PASS
   - `TestRouteWeightContract`（5 子测试）：PASS
   - `TestR01FiveBranchWeightsAndLegacyCompatibility`：PASS（5 分支与 0–99 全 100 桶核验）
   - `TestR07PassthroughAndSensitiveKeyBlocking`：PASS（默认不透传、显式 UTM 优先、敏感键拦截、中文编码、重复键取首个非空、保留原编码与 `#fragment`）
   - `TestR01R09RoutingAndConversionsIntegration`（6 预览子测试，真实 PG `v16`）：PASS（`free` 套餐拒绝 `403 feature_disabled`、存量仅存档规则不改投且提示 `legacy_archived_rules`、显式启用递增 `rule_version` 并触发重审、预览解释与 `viewer` 脱敏、无回传 `has_data=false`、敏感元数据拦 400、同订单两次回传去重只计 1 次、超窗 422、低样本 `<5` 合并、撤销后回空态）
   - `TestMergeUTMEdgeCases` & `TestV167Routing301RejectedAndAllTargetsExtracted` & `TestV167HandleCreatePatchOutboxAndPreview`（共享 `linketic_test` 精确清理，含禁用开关拒 `403 feature_disabled`）：PASS
3. **`internal/edge`（R02 / R03 / R04 / R05 / R06 / R07 / R08 / R09）**：
   - `TestR02DetectRoutingDeviceNeverMapsUnknownToDesktop`：PASS（iOS/Android/desktop；iPad/tablet/空/未知均返回 `""`）
   - `TestR04RandomSamplingDistribution`：PASS（`crypto/rand` 2000 次 30/70 独立抽样落入 `[23%, 37%]`）
   - `TestR02ToR08FullStackEndToEnd`（真实 PG `v16` + Redis DB `/3` + ClickHouse `003`）：PASS（v2→v3 平滑升级且保留 Redis 哨兵键、设备/地域优先级与跨国家同名地区隔离、无偏好同意拒写黏性 Cookie 与 `conversion_clicks`、有偏好同意写入与撤回清理、HEAD/预览机器人不扣配额、限次 `claim_key` 幂等重放保持同一分支、ClickHouse 写入 `route_kind='device' AND rule_version=1`、PG 降级触发 `edge_changes(entity='workspace')` 定向失效回落默认、分析停机时短链跳转仍 100% 正常）
   - `TestReviewUTMLocation`（隔离 `linketic_test` + Redis DB `/3`）：PASS（5 字段 UTM 注入无回归）
   - `TestReviewUTMMergePreservesUntouchedParts`：PASS
4. **`internal/analyticsapi`（R08）**：
   - `TestR08RoutingLowSampleMergeAndExportParity`：PASS（`<5` 合并至「其他」）
   - `TestR08ClickHouseEndToEndPipeline`（真实 PG `v16` + ClickHouse `003`）：PASS（`FINAL` 重复 `event_id` 去重、机器人过滤、`ab:a(2<5)` 合并至「其他」且 `low_sample_merged=true`、`Insights` 转化空态、CSV 导出同口径、撤权/`viewer` 下载返回 `403`）
5. **静态与格式校验**：
   - `gofmt -l cmd internal`：为空（PASS）
   - `go vet ./internal/resources/... ./internal/edge/... ./internal/analytics/... ./internal/analyticsapi/... ./internal/httpapi/... ./cmd/analytics-worker/...`：PASS
   - `go build ./...`：PASS

## 三、前端单测、静态检查与构建

- `node --experimental-strip-types --test apps/dashboard/src/lib/apiRouting.test.ts apps/dashboard/src/lib/utmAndHooks.test.ts`：11/11 PASS（0 FAIL / 0 SKIP）
- `pnpm --filter @linketic/dashboard lint`：62 文件通过
- `pnpm --filter @linketic/dashboard typecheck`：`tsc --noEmit -p tsconfig.json` PASS（0 错误）
- `pnpm --filter @linketic/dashboard build`：`vite build` PASS（1.48s，3108 modules transformed）

## 四、严格边界核查

- 未修改任何禁改文件：`contracts/openapi.yaml`、`contracts/operations.csv`、`packages/api-client/src/schema.d.ts`、`internal/platform/version/version.go`、`db/postgres/001–015`、`db/clickhouse/001–002`、`qa/scope/*`、`internal/webhooks/*`、`internal/auth/m6_hooks*`、`internal/resources/m5_bio*`、`internal/edge/bio_serve.go`、`apps/dashboard/src/pages/{BioPage,DevelopersPage}.tsx`、`README.md`、`docs/{01,02,26}-*.md`、`go.mod`/`go.sum`/`pnpm-lock.yaml`。
- 契约增量已完整登记至 `docs/api-delta-r.md`，供集成器统一合入 OpenAPI 与 TS/Go 客户端。

## 五、未验证项

- 真实浏览器 Playwright E2E 交互截图（`CreateUrlDrawer`、`ResourceDetailPage`、`AnalyticsPage`）待集成器合并契约与启动联调实例后补充实测。
- Linux `-race` 竞态检测（本机为 Windows，留由 Linux CI / 集成器执行）。
- `internal/moderation` 完整账单计费测试套件非本批范围，未传 `POSTGRES_DSN` 重跑该包。
- 真实生产流量、真实反向代理 GeoIP/MMDB 数据源及外部电商订单回调链路尚未接入联调。
