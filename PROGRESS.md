# 实施进度

## 2027-01-03 · Batch 1：高级路由与转化归因（R01–R09）、Bio 21 套独立主题（B01–B09/T01–T21）、Webhook 生命周期（W01–W04）及新增 9 项 API（N001–N009）

基于 `main`（`65afc68dd3bebc0f7b786b4b88a153381d19eec8`），在分支 `feat/full-b1-r-b-w` 完成三路合并（`5744468` R → `cf916bf` B → `96b55b2` W）、共享契约生成、`ExpectedSchema = 17`（`Version` 保持 `"1.6.7"`，本批不打 `v1.7.0` Tag）与独立验证复核（`b1-verifier`，受测提交 `96b55b26de3ffcfb580b811f9dd5eb16fa14e815`，`VERDICT: GO`）。

- **变更与契约**：
  - 路由与接线：解决 `internal/httpapi/routers.go` 冲突（保留 `ConversionHandlers` 与 `WebhookLifecycleHandlers`）；在 `cmd/core-api/main.go` 显式接入 `resSvc.SetEnableSmartRouting(cfg.EnableSmartRouting)` 与 `resSvc.SetConversionHMACKey(...)`（与 `edge-router` 密钥派生一致）。
  - 数据库：`db/postgres/016_smart_routing_and_conversions.sql`、`db/postgres/017_webhook_replay_and_rotation.sql`、`db/clickhouse/003_analytics_routing_dimensions.sql`（历史迁移 `001–015` / CH `001–002` 与 `go.mod`/`go.sum`/`pnpm-lock.yaml` 零修改）。
  - 契约与客户端：合入 `docs/api-delta-{r,b,w}.md` 至 `contracts/openapi.yaml`、`contracts/operations.csv`（`255 → 264` 操作）、6 份独立 Schema（`Bio`/`CreateResource`/`Detail`/`PatchResource`/`Routing`/`StatsQuery`）并重新生成 `packages/api-client/src/schema.d.ts`；精简 `apps/dashboard/src/lib/{apiM5,apiM6}.ts` 临时断言；新增 9 项 API 登记于 `qa/scope/progress.json` `additions`（`N001–N009`）。
  - CI 与回归：`.github/workflows/ci.yml` `frontend` 作业接入 `examples/webhook-receiver/node/verify.test.mjs`；修复 `internal/edge/utm_test.go` `TestMaliciousFallbackURLBlockedByModeration` 用例 4 在默认 `ENABLE_SMART_ROUTING=false` 下未切 `smart` 套餐/未启开关的回归。
  - 证据与范围：`qa/scope/evidence/B1-R-B-W-verified.md` 归档独立验证报告（`R01–R09`、`B01–B09`、`T01–T21`、`W01–W04`、`N001–N009` 共 52 项置 `通过`，连同既有 `Q01`/`O*`/`D*` 58 项共 **110 通过 / 370 未结 / 480 总计**）。
- **命令与结果（均 EXIT=0）**：
  - 契约/安全/范围：`qa/validate.py`（264 ops, 19 schemas, 30 cases, 49 Chinese messages）、`route_parity_check.mjs`（264/264 PASS）、`m0_static_audit.mjs`（0 findings）、`qa/scope/check.py`（480 项，110 通过，370 未结）。
  - 数据库与构建：隔离 `linketic_test` 迁至 `v17`、`linketic_b1_fresh` 空库 `001–017` + `qa/db-smoke.sql` PASS、`linketic_b1_test` 双轮 `cmd/seed` 幂等 PASS（均已 DROP）、CH `003` 双轮幂等 PASS；`gofmt`/`go vet`/`go build` 全绿；`pnpm -r --if-present lint && typecheck && build` 5/5 PASS、TS 单测 69/69 PASS、`examples/webhook-receiver/node/verify.test.mjs` 4/4 PASS。
  - Linux `-race -count=1`（`b1-verifier`，`golang:1.24-alpine` + `CGO_ENABLED=1`）：`internal/resources`、`internal/edge`（含 5 项 UTM 补跑）、`internal/analyticsapi`、`internal/webhooks`、`internal/auth`、`examples/webhook-receiver/go` 全部 **0 FAIL / 0 SKIP / 0 DATA RACE**；`tests/e2e/full-b-bio-21-themes.mjs` **21/21 PASS**。
- **未联调边界**：
  - 隔离 `core-api` 启用了登录 CAPTCHA 安全门禁，未绕过完成控制台 4 页（`/bio`、`/developers`、`/analytics`、`/resources/{id}`）登录后人工点击 E2E，留待 Batch 5 `Q04/Q07/Q09/Q10` 本地测试夹具回归补验。
  - 真实公网 Webhook 投递、真实 GeoIP/MMDB 数据源及外部电商订单回调尚未联调；`tests/release/` 8 份 bash 沙箱回归留由 PR GitHub Actions Linux CI 全量验证。
- **下一批恢复入口**：
  - Batch 2（`C` + `I`）待合入分支：`feat/full-c-clients-compat`（`1b344711714598143d5a628f2b344b8f39d2e3`）、`feat/full-i-passwordless`（`a8cbb0026138b48076f2d9a64c3e191c52288414`）；继续执行 `.venv\Scripts\python.exe qa/scope/check.py --pending`。

## 2027-01-03 · Batch 0：全量规划基线落库（qa/scope）、Q01 原案与章节映射、入口终点更新及 R 修复前复现

基于 `main`（`b7456b4f2fe2f49a38c77d46bf4eda897c2fb5a8`，分支 `chore/full-scope-baseline-and-q01`），仅落库持续验收基线、审计文档、入口终点更新、发行排除加固与 R 批修复前失败证据（零业务代码、数据库迁移、`go.mod`/`pnpm-lock.yaml` 或历史 Tag 变更）。

- **隔离测试环境四件套（网络 `lk_full_test_net`，4/4 healthy，未触碰既有 4 个 `openforum-*` 容器）**：
  - `lk_full_test_pg`（`postgres:16-alpine`）：`127.0.0.1:54339->5432`，`goose up` 迁至 `v15`，连续两次 `go run ./cmd/seed` 幂等通过（`users=6, workspaces=3, staff=6, legal_versions=3`）。
  - `lk_full_test_redis`（`redis:7-alpine`）：`127.0.0.1:63789->6379`。
  - `lk_full_test_mailpit`（`axllent/mailpit:v1.21.8`）：SMTP `127.0.0.1:10259->1025`，Web/API `127.0.0.1:8025->8025`（`/api/v1/messages` HTTP 200）。
  - `lk_full_test_ch`（`clickhouse/clickhouse-server:24.12-alpine`）：HTTP `127.0.0.1:8129->8123`，Native `127.0.0.1:19009->9000`（宿主机 `9009` 属 Windows TCP 排除端口，未改宿主机设置）；顺序执行 `db/clickhouse/001_analytics.sql` 与 `002_analytics_status_geo.sql`（两次重跑幂等均 HTTP 200），已确认 `analytics_events` 共 27 列且含 `http_status` 与 `outcome`。
  - 缓存镜像核查：`cgr.dev/chainguard/minio`（`sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7`）本机已缓存，按计划暂未启动。
- **R01 / R04 修复前真实失败证据（`qa/scope/evidence/R-before-repro.txt`，纯 LF、脱敏零密钥）**：
  - 受测提交 `b7456b4f2fe2f49a38c77d46bf4eda897c2fb5a8`，在临时 detached worktree 复现 `go test -count=1 -v ./internal/resources -run '^TestRouteWeightContract$'`（`EXIT_CODE=1`）：
    - `total99` / `total101` / `duplicate` / `spaceDuplicate` 4 项反例真实失败（均 `valid=false, got err=<nil>`）；`valid` PASS。
- **全量基线 `qa/scope/` 与 `Q01` 首轮审计（471 项核对行，恢复入口）**：
  - 原样落库 `baseline.json`、`check.py` 与 `matrix/{features,api,acceptance,chapters,origins,themes}.csv`（LF 归一化后 SHA-256 严格一致）：`features.csv=70`（`待核=69 待复验=1`）、`api.csv=255`、`acceptance.csv=68`、`chapters.csv=26`、`origins.csv=31`、`themes.csv=21`，共 **471 项**（当前证据记录齐全 0 项，未结 471 项）。
  - `qa/scope/evidence/Q01-origins-chapters-audit.md`：逐节映射 `O1-01..O5-11`（31 行）与 `D01..D26`（26 行）至现行章节与功能编号，明确列出并防护全部 8 项淘汰默认值。
  - `qa/scope/progress.json`：`Q01`、`O1-01..O5-11`、`D01..D26` 共 **58 项**均暂标 `待复验`（待 `b0-verifier` 复核放行后再补齐 5 字段置 `通过`）。
  - 入口终点更新：`ANTIGRAVITY-START.txt`、`docs/01-charter.md`、`docs/02-delivery.md`、`docs/26-roadmap.md` 取消旧「M8 为终点 / V1.1 与 V2 独立排期」，改为以 `qa/scope/check.py --final` 收口；`README.md` 仅在「开发者索引」新增 `qa/scope/README.md` 与 `qa/scope/progress.json` 链接。
  - **恢复入口**：任何新会话或上下文中断后，先运行 `.venv\Scripts\python.exe qa/scope/check.py --pending`，再阅读本文件顶部最近批次条目，严禁重置 `qa/scope/progress.json`。
- **发行与 Docker 排除规则加固**：
  - `.dockerignore`：将 `*.patch`、`*.zip`、`*.tar.gz`、`*.tgz`、`*.log` 改为 `**/` 递归前缀，补 `**/qa/scope`，将 `dist` 改为 `/dist` 并修正注释明确「仅排除根目录 `/dist` 发行输出，保留 `apps/*/dist/`」。
  - `scripts/build-release.sh`：安全门禁 `find` 的 5 处 `-name` 改为 `-iname`，与 `scripts/build-release.ps1`、`scripts/build-docker-bundle.mjs`、`scripts/verify-release-artifacts.mjs` 的大小写不敏感校验对齐。
- **验证状态与未联调说明**：
  - 本提交本地实测通过（全部 `EXIT=0`）：`qa/scope/check.py`（471 项，证据齐全 0，未结 471）、`D:\Git\bin\bash.exe -n scripts/build-release.sh`、`qa/validate.py`（255 operations / 19 schemas / 30 cases / 49 邮件模板）、`route_parity_check.mjs`（255/255，`0 missing`，`0 V1.1`）、`m0_static_audit.mjs`（`findings: 0`, `warnings: 20` 既有人工复核项）、`scripts/rights-inventory.py`（清单一致）；`qa/scope/evidence/R-before-repro.txt` 校验为纯 LF、脱敏零密钥。
  - 待 `b0-verifier` 复核新提交 `.dockerignore` 与 `scripts/build-release.sh` 放行后补齐 `Q01`/`O1-01..O5-11`/`D01..D26` 的 5 字段置 `通过`。
  - 真实生产服务器、宝塔/1Panel Web 面板及第三方外部服务连通性尚未验证；Batch 0 完成后按顺序推进 R/B/W/C/I/E/P/X/F 各批次。

## 2027-01-02 · v1.6.7 独立复核补修：边缘 UTM 生效、Webhook 七事件异步投递闭环、五字段回填与游标分页（分支 `fix/v1.6.7-utm-webhook-review-remediation`，Schema `v15`）

基于 `main`（`74672bfb4b087f434ef237e0f2eb276120fb20ae`，`v1.6.6` 发布后更新日志同步提交），`VERSION=1.6.7`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 `go.mod`/`go.sum`/`package.json`/`pnpm-lock.yaml` 依赖；保留 `v1.6.0–v1.6.6 → v1.6.7` 无损平滑升级与回滚兼容性）。

- **修复前真实失败证据（基线 `74672bf`，隔离 PG `54339` / Redis `63789` / Mailpit `10269`，零跳过）**：
  - **UTM**（`utm-before-evidence.txt`，`go test -count=1 -v ./internal/edge -run '^TestReviewUTMLocation$'`，`exit=1`）：两次跳转均返回 `302 Location=https://example.org/sale?sku=77&keep=a%20b&utm_source=old&keep=z#buy`，`utm_source` 仍为 `["old"]`，`utm_medium`/`utm_campaign`/`utm_term`/`utm_content` 全为空。
  - **Webhook**（`webhook-before-evidence.txt`，`exit=1`）：在订阅全部 7 类事件的 active `webhook_endpoint` 下调用 `HandleCreate`（返回 `201`）并由真实编译 `worker`（`ENABLE_WEBHOOKS=true`）将资源转为 `active/approved` 后，实测 `outbox[topic=webhook.dispatch]=0`、`deliveries_total=0`、`deliveries_for_endpoint=0`、`receiver_requests=0`；源码核实 `DeliverWebhook` 无生产调用点且 `cmd/worker/main.go` 无 `webhook.dispatch` 消费分支。
- **三路并行修复与跨文件集成接线**：
  1. **`utm-fixer`（`757c080` → 合并 `c242b68`，9 文件）**：新建 `internal/resources/utm.go`（`MergeUTM`：五项非空显式合并、保留原查询编码/顺序与 `#fragment`、清除同名及百分号编码同名 UTM 键、跳过空段、不透传访客 query）与 `internal/edge/utm.go`；`internal/edge/service.go` 接入 `RoutingConfig.UTM`、`mergeUTM` 与 `currentRouteCacheVersion=2` 定向回源刷新旧 L2 缓存（零清空 Redis）；`internal/edge/unlock.go` 在限次跳转 `HandleClaim` 应用 `mergeUTM` 并修复密码保护+限次耗尽同 `claim_key` 幂等（`hasUnexpiredGrantTx`，无/伪造/改密旧 Cookie 严返 `403`，新 `claim_key` 严返 `410`）；`HandlePreview` 预览合并 UTM；`HandleCreate`/`HandlePatch`/`HandleRestoreVersion` 将主目标与全部备用/分流目标 URL 去重一并送审（仅改 UTM/`307` 不重审）；`moderation.Worker` 新增 `ExtraTargetURLs` 并实现 `blocked` 优先于 `error`（fail-closed）；补充 `internal/edge/utm_test.go` 与 `internal/resources/v167_utm_scan_test.go`。
  2. **`webhook-fixer`（`1ea62f3` → 合并 `3548865`，22 文件）**：`internal/platform/outbox` 新增 `ClaimBatchExcludingTopics`/`ClaimBatchForTopics`（`FOR UPDATE SKIP LOCKED`）隔离核心与 `webhook.dispatch` 队列；新建 `internal/webhooks/{events,enqueue,worker}.go` 实现 7 类事件白名单、`SanitizeData` 18 键脱敏（剔除 `target_url`/密钥/邮箱/token/正文）、同事务幂等入队（无匹配端点零入队，`ENABLE_WEBHOOKS=false` 写终结 `suppressed` 摘要不积压）、`MaxEventAge=24h` 防重开群发、每端点独立退避（`5s/30s/2m/10m` 最多 5 次）、停用停发、超时写 `http_status=NULL`、HMAC-SHA256 签名与防 SSRF/禁重定向 `NewSafeHTTPClient`；`internal/auth/m6_hooks.go` 返回 `delivery_enabled` 与 `last_delivery` 四态/空摘要；接通 `m4_handlers.go`/`m5_bio.go`/`csv_worker`/`batch_worker`/`bio_worker`/`domain_worker`/`file_worker`/`staff/m7_handlers.go` 与 `cmd/worker/main.go` 独立 `runWebhookDispatchLoop`；同步 `contracts/openapi.yaml` 与 `packages/api-client/src/schema.d.ts`。
  3. **`ui-fixer`（`42b2f5a` → 合并 `c92012a`，7 文件）**：新建 `apps/dashboard/src/lib/utmAndHooks.ts` 与 7 项纯函数单测；`CreateUrlDrawer.tsx` 补齐 `Term`/`Content`、仅填 `term`/`content` 创建与存模板、旧三字段模板清空新项、「清空参数」按钮及 UTM `useInfiniteQuery`（`limit: 50`、去重、「已加载 X 个模板」）；`ResourceDetailPage.tsx` 补齐五字段回填并通过 `mergeRoutingRulesUtm` 保留非 UTM 路由字段；`DevelopersPage.tsx` 区分全局投递状态提示、端点徽标、最近结果四态及 Webhook `useInfiniteQuery`（`limit: 50`、去重、「已加载 X 个」）；新增 `tests/e2e/v167-utm-webhook-pagination.mjs`。
  4. **`integrator`（`a65770b` + `6ec5166` + `641e0f4` + `d669ad5` + `206f648`）**：在 `cmd/core-api/main.go` 装配 `resSvc.SetEnableWebhooks` / `staffSvc.SetEnableWebhooks`，在 `cmd/worker/main.go` 装配 `modWorker.EnableWebhooks`，补接 `internal/resources/service.go`（URL `HandleCreate`/`HandlePatch`）、`internal/resources/m3_handlers.go`（`HandleDelete`/`HandleRestore`/`HandleChangeAddress`/`HandleRestoreVersion`）、`internal/moderation/worker.go` 与 `internal/staff/service.go`（`HandleDecideReport`）同事务入队，并新增 `internal/webhooks/v167_full_flow_test.go` 端到端覆盖 URL 全生命周期 + 7 类事件 + HMAC 验签 + 敏感零泄漏 + 回滚零事件 + 开关关闭写终结 `suppressed`；随后在 `6ec5166` 修复 `DevelopersPage.tsx` P1 Rules of Hooks（React Error #300）、`CreateUrlDrawer.tsx` 切空间状态重置、`apiM6.ts` 过时注释及 `v167-utm-webhook-pagination.mjs` 适配缺陷，在 `641e0f4` 修复 `seedUtmTemplatesTo` 二次补齐撞名，在 `d669ad5` 改为从 `POST /resources` 响应直取资源 ID 消除查询时序 flake，并在 `206f648` 修复 `seedHooksTo` 二次补齐 URL 撞名并补充 `slug` 断言。
- **版本、文档、手册与合规同步（`release-docs`，`3696ff1`）**：
  - `VERSION` 与 `internal/platform/version/version.go` 推进至 `1.6.7`（`ExpectedSchema=15` 不变）；更新 `product/changelog/candidate.json`（不提前写入 `releases.json`）、`README.md`、`docs/runtime-config-matrix.md`（标注 `ENABLE_WEBHOOKS` 已闭环与仍仅存档字段）、21 份 `docs/operator/*.md` 与 4 份 `dist/manual/` 离线 HTML（`[audit PASS]`）；
  - `rights-inventory.py` 清单一致（零依赖变更）；`qa/validate.py`（255 ops / 49 邮件）、`route_parity_check.mjs`（255/255）、`m0_static_audit.mjs`（0 findings）、`upgrade-drill.mjs`（`UPGRADE_DRILL=PASS`）、官网 36 页构建 + `validate-changelog.mjs --check-html apps/web/dist` 全 PASS；
  - 全部 **14/14 份** `tests/release/test_*.mjs` 0 FAIL / 0 SKIP（注：`test_docker_ctl_02_03_04.mjs` 首次并发时 `03b` 偶发容器启动竞态，无并发独跑 16/16 PASS）。
- **双路独立验收与复验结论（全部 `VERDICT: GO`）**：
  - **后端 / 安全 / Docker（`verifier-be-docker`，`3696ff1`，`VERDICT: GO`）**：静态安全审计零阻断（零硬编码密钥、零放宽 SSRF、零新增迁移/依赖）；Windows 全量 `go test -p 1 -count=1 -v ./...`（含临时 `10259` Mailpit）达成 **36 ok / 9 no test files / 365 PASS / 0 FAIL / 0 SKIP / 0 DATA RACE**；Linux `golang:1.24-alpine` `-race` 7 个核心包（`edge`/`resources`/`webhooks`/`platform/outbox`/`auth`/`moderation`/`staff`）达成 **237 PASS / 0 SKIP / 0 FAIL / 0 DATA RACE**；Docker 候选镜像 `linketic/linketic:1.6.7-rc` 合规校验通过（`/app/manifest.json` 正确、`/app/rights` **11/11**、`release-gate --deploy-mode docker --mode installable --json` `passed: true`、无 `--allow-test-hosts` 三轮 `render-site` 零残留）；隔离全新安装 **9/9 healthy**（`delivery_enabled: false`、Edge 302 5 字段 UTM）；隔离保留数据 `1.6.6 → 1.6.7 → 1.6.6` 升级回滚全通过（自动备份校验、哨兵完好、**零清空 Redis** 首访即定向覆写 `cache_version: 2` 返回 5 字段 UTM 且哨兵 key 保留）；临时容器/镜像/worktree 已清理。
  - **前端 / E2E（`verifier-fe-e2e`，`206f648`，`VERDICT: GO`）**：在独立库 `linketic_fe_e2e_test` + Redis DB `/2`（关闭隔离库 `captcha_settings`）原样实跑 `node tests/e2e/v167-utm-webhook-pagination.mjs` **`exit=0` 场景 1–6 全绿**（五字段创建与边缘跳转、仅填 `term`/`content`、旧三字段清空新项、`ResourceDetailPage` 保存保留其他路由规则、UTM 51/101 分页与末页删除及切空间隔离、Webhook 51/101 分页与状态区分及最近结果与切空间隔离）；`[HOOKS-SWITCH]` 切空间 `consoleErrors=0 pageErrors=0`；前序 `ENABLE_WEBHOOKS=true` 四态+空态、`1440×900` 浅/深色与 `390×844` 零溢出零尾随 `→`、`v162-onetap-auth.mjs` 6/6 PASS、`test_frontend_lint.mjs` + `test_html_hygiene.mjs` 12/12 PASS、`rights-inventory.py` 一致。
- **明确未验证与既有未接线项**：真实生产服务器、宝塔/1Panel Web 面板 UI、真实第三方 Webhook 接收端/OAuth/支付网关/外发邮件/S3 连通性未验证；既有未驱动运行期项维持现状并已在文档诚实标注（`mobile_deep_links`/`geo_targets`/`ab_testing`/`passthrough_keys`、`enable_smart_routing`、`system_settings('storage').enable_webhooks`）。

## 2027-01-02 · v1.6.6 全系统深度审查 116 项缺陷修复、新增 6 条 UTM/Webhook 接口与三端交互统一（分支 `fix/v1.6.6-global-audit-remediation`，Schema `v15`）

基于 `main`（`98fb668edb7739845f4dbb074e9de686fa06f64c`，`v1.6.5` 发布后更新日志同步提交），`VERSION=1.6.6`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 `go.mod`/`pnpm-lock.yaml` 依赖；保留 `v1.6.0–v1.6.5 → v1.6.6` 无损平滑升级与回滚兼容性）。

- **5 路并行修复与合入提交**：
  1. **`go-biz-ops-fixer`（`95e4277` → 合并 `3661733`，32 文件）**：AWS SNS/SES 回调完整验签与防 SSRF 订阅校验；Stripe/支付宝/微信计费回调对齐退款键、防重复开单与金额币种强校验（`needs_reconciliation/amount_mismatch`）、`TopupCreditInput` 支持 `workspace_id`、品牌白标标题与版本号 UA；`SanitizeAndValidateSVG` 升级 `encoding/xml` 词法级校验；运营后台挂起联动、游标分页、分币种净现金、工单岗位与升级路径安全校验；`status_probe` 客户端复用与体排空、`release_gate` 生产变量补检、`ops/native/Caddyfile.linketic.template` 同步 SPA 缓存/404、`scripts/build-docker-bundle.mjs` 无 `gzip` 流式 `pipeline` 回退压缩及 `ops/DEPLOYMENT.md`。
  2. **`go-core-fixer`（`6d03702` → 合并 `3c13c8d`，44 文件）**：核心安全修复（`/api/v1/mail/unsubscribe` CSRF 豁免、批量任务空间活跃态与归属校验、强认证 `step_up_at` 与 `social_reauth`、`routing_rules` 白名单与 HTTPS 校验）；**完整实现并挂载 OpenAPI 既有 6 条接口**（`GET/POST/DELETE /api/v1/workspaces/{wid}/utm` 与 `/hooks`，含 7 类事件白名单、AES-GCM 密钥加密、HMAC-SHA256 签名投递与连接级防 SSRF）；Edge 访客端 7 项修复（微信/QQ/飞书预览误判、流式下载超时、活跃空间校验、暗色 Logo、favicon、页脚与内联 Markdown）；同步 `contracts/openapi.yaml`、`contracts/operations.csv` 与 `packages/api-client/src/schema.d.ts`（后于 `c3d4a57` 将 6 条新接口升标 `x-phase: V1`）。
  3. **`ui-web-fixer`（`7bb14e2` → 合并 `c64f2d1`，25 文件）**：`CaptchaWidget` 移除多余灰底外框与冗余状态、统一「安全验证」标题与各引擎高度/红框错误态；移除 `sandbox-bezel`/`composer-frame` 双层框；修复 `Field`/`CodeBlock`/`Toast`/`Skeleton`/`DataTable`/`BrandMark` 共享组件；修复官网 `PricingCalculator` CSRF+幂等、`HomeGoogleOneTap` 事务消费、`AbuseForm`、`developers.astro`、`HomeFeatureShowcase`、`PromoLanding`、`ProductSandbox`、主题锁定防闪、`HelpSearch` 及清理 `site.css` 千行死样式。
  4. **`dash-fixer`（`f1f9c0b` → 合并 `efbeaeb`，34 文件）**：控制台壳层、认证/GitHub 回调/`NotFoundPage`/跨标签页 `BroadcastChannel("lk_customer_auth")` 与 `StepUpDialog` `social_reauth` 修复；全部 17 个业务页审查修复与多空间隔离；集成 `CreateUrlDrawer` UTM 模板与 `DevelopersPage` Webhook 管理（对齐 7 类事件白名单）。
  5. **`admin-fixer`（`2f2a5cc` → 合并 `b5a59d5`，21 文件）**：运营后台壳层、登录与未登录 404 隔离、401 自动清理与 `BroadcastChannel("lk_staff_auth")`；严格按后端 RBAC 过滤侧栏/设置齿轮/`SettingsNav`/`OverviewPage`；全部 15 类管理与设置页审查修复（含分币种净现金、举报/工单/客户游标分页、`CaptchaSettingsPage` 无外框测试验证区等）。
- **版本、文档、手册与合规同步（`release-sync`）**：
  - 推进 `VERSION`、`internal/platform/version/version.go` 为 `1.6.6`（`ExpectedSchema` 维持 `15`）；
  - 同步 `README.md`、`docs/operator/*.md`（21 份经 `build-operator-manual.mjs --sync-docs` 同步并手工补齐 `03`、`quickstart`、`cheatsheet` 与 `12` 中的 `v1.6.5` 历史起点行，保留 `v1.6.5` 性能无锁历史事实）；
  - 更新 `product/changelog/candidate.json` 为 `v1.6.6` 候选版本（不提前写入 `releases.json`）；
  - 重新生成 4 份离线站长手册 HTML（`V1.6.6 / Schema v15`，零外链/零外部字体/零敏感凭证/零 CRLF）；
  - 核对并同步 `compliance/inventory.json` 中因补充 `test` script 而变更的两项输入哈希（`apps/web/package.json`、`packages/ui/package.json`，依赖锁与镜像配置零变化）。
- **静态、契约与发布门禁验证结果（全部实测通过）**：
  - `.venv\Scripts\python.exe qa/validate.py`：**PASS**（`255 operations, 19 standalone schemas, 30 cases, examples and product JSON`；`49 Chinese messages, HTML/text interpolation, legal tokens, plan seed`）。
  - `node tests/contract/route_parity_check.mjs`：**PASS**（`c3d4a57` 将 6 条 UTM/Webhook 接口升标 `V1` 后达成 `ROUTE_PARITY=PASS`：`255 ops`、`255/255 V1 已匹配`、`0 missing`、`0 V1.1`）。
  - `node tests/security/m0_static_audit.mjs`：**PASS**（`findings: 0`，既有 `warnings: 20` 均系 `local_fixture` 门禁/类型引用人工复核项）。
  - `.venv\Scripts\python.exe scripts/rights-inventory.py`：**PASS**（`清单一致。未取样 134 未收集到独立文本 11`；临时 `--generate` 全量比对证实 `outputs` 4 份文件与计数 100% 不变，仅 `apps/web/package.json` 与 `packages/ui/package.json` 因新增 `test` script 更新输入哈希）。
  - `node scripts/build-operator-manual.mjs --sync-docs`：**PASS**（21/21 份 `docs/operator/*.md` 同步至 `V1.6.6 / Schema v15` 并生成 4 份离线手册 HTML，零外链/零外部字体/零敏感凭证/零 CRLF）。
  - `pnpm --filter @linketic/web build && node scripts/validate-changelog.mjs --check-html apps/web/dist`：**PASS**（36 页构建完成；`35 个版本（正式版 33，预发布 2，条目 130，最新正式版 v1.6.5，候选 v1.6.6）`）。
  - `node scripts/upgrade-drill.mjs`：**PASS**（21/21：11 项静态与隔离自检 + 10 项沙箱演练，零敏感泄漏）。
  - 全量 14 份 `tests/release/test_*.mjs`（`node --test`）：**103/103 PASS / 0 FAIL / 0 SKIP**（含 `test_changelog` 8/8、`test_docker_ctl_02_03_04` 1/1 [内部 16/16]、`test_docker_ctl_a1_a2_a3_b1` 10/10、`test_docker_ctl_pr17_r1_r6` 8/8、`test_docker_release_gate` 5/5、`test_frontend_lint` 8/8、`test_html_hygiene` 4/4、`test_operator_manual_01` 4/4、`test_operator_manual_b3_sync` 6/6、`test_v155_upgrade_scripts` 11/11、`test_v161_ops_fixes` 12/12、`test_v163_ops_and_domain_independence` 16/16、`test_v164_2c4g_and_gateway_cache` 5/5、`test_v165_unthrottled_resources` 5/5；其中首轮并行时 `test_changelog` 第 7 条因启动早于 `compliance/inventory.json` 刷新报 1 FAIL，刷新清单并重建 `apps/web` 后串行复跑 `test_changelog` 8/8 与 `test_html_hygiene` 4/4 全绿）。
- **契约升标与双路独立交叉验收（均达成 `VERDICT: GO`）**：
  - **`c3d4a57`（契约升标）**：将已完整实现并挂载的 6 条 UTM/Webhook 接口在 `contracts/openapi.yaml` 与 `contracts/operations.csv` 从 `V1.1` 升标为 `V1`，`route_parity_check.mjs` 达成 **`255/255 V1 已匹配 / 0 missing / 0 V1.1`**，`qa/validate.py` PASS。
  - **`qa-fe-visual`（独立前端视觉与端到端验收，`VERDICT: GO`）**：隔离编译 `core-api`/`edge-router`/`seed` + 独立 PG16（`001–015`）+ Redis7 + 三端最新 `dist`，Playwright 实机验证：人机验证 6 引擎 × 4 登录页 × 2 视口 × 2 主题 **96/96 PASS**（零 `.lk-captcha-surface` 外框、零灰框套灰框、零 `.adm-auth-frame` 双层框、统一标题「安全验证 *」、无冗余状态、`maxHeightDelta=0.00003px`、375px 零溢出）；官网 22 页 **88/88 PASS**（零 mock `/pricing` `plan-intents` 201、`/abuse` 纯中文「已受理 · 待核查」、零 `.sandbox-bezel`/`.composer-frame`）；零 mock `POST /api/v1/mail/unsubscribe`（JSON & RFC 8058 表单双 200）与 6 条 UTM/Webhook 接口全通；Edge 微信 UA `MicroMessenger/8.0.0` 正常跳转与 Markdown 含 `*` 链接无损坏；控制台 24 路由 **54/54 PASS**（含 Developers Webhook 创建/切空间清密钥、跨标签页登出同步、未登录 404 隐藏侧栏）；后台 31 路由 **67/67 PASS**（超管中文徽章、非超管 RBAC 菜单隔离、SEO 覆盖敲字不失焦、401 自动登出）；提出的 `CaptchaSettingsPage` 场景关闭状态文案 P3 已在 `6688594` 修复。
  - **`qa-be-docker`（2 轮独立安全审计、DB 全量集成与 Docker 9 容器演练，最终 `VERDICT: GO`）**：
    - 第 1 轮拦截 4 个 CI 用例、1 个 `HandleListAudit` 亚秒游标截断 P2、3 个 `gofmt` 文件及 `social_reauth` 跨会话 `binding_id` 等 P3 细节，经 `6688594` 全部根治（不削弱任何安全规则）；
    - 第 2 轮复审确认 `gofmt -l cmd internal` 为空、`go vet ./...` PASS，在隔离 PG16（`001–015`）+ Redis7 + Mailpit（`127.0.0.1:10259/8025`）+ `LINKETIC_DEPLOY_MODE=native` 下执行全量 `go test -count=1 -v ./...` 达成 **34/34 有测包 PASS｜546 PASS / 0 FAIL / 0 SKIP**；
    - 隔离 `bt` 路线 Docker 9 容器实测 `1.6.5 → 1.6.6 → 1.6.5` 升级回滚全绿（`init_exit=0`、9/9 healthy、自动备份、哨兵完好、`gateway` 零后端密钥、无 `--allow-test-hosts` 三轮 `render-site` 零残留、`resources` 无锁自适应正常）。
- **未验证范围**：真实生产服务器、宝塔/1Panel Web 面板 UI、真实 Google GIS/OAuth/支付网关/外发邮件/S3 连通性及 Windows 本机 Go `-race`（由 Linux CI 覆盖）。

## 2027-01-01 · v1.6.5 彻底移除默认容器性能硬锁、修复 Go 连接池隐式 4 连接上限、PostgreSQL 全硬件自适应与只读 `resources` 诊断（分支 `fix/v1.6.5-unthrottled-resources`，Schema `v15`）

基于 `main`（`1c651a42b22a403c207a872b9c5104f1f0057dfc`，`v1.6.4` 发布后更新日志同步提交），`VERSION=1.6.5`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 `go.mod`/`pnpm-lock.yaml` 依赖，保留 `v1.6.0–v1.6.4 → v1.6.5` 无损平滑升级与回滚兼容性）。

- **目标与核心修复**：
  - **解除 Go `pgxpool` 隐式 4 连接死锁（`internal/platform/db/db.go` + `db_test.go`）**：`pgxpool.ParseConfig(dsn)` 默认把 `MaxConns` 填为 `max(4, runtime.NumCPU())`（原 `if cfg.MaxConns == 0` 为死代码），小核服务器被隐式锁死在 4 条连接。现改为复用 `pgx.ParseConfig(dsn)` 精确检测显式 `pool_max_conns`（彻底避免手工解析与 `pgx/v5` 的 `://`/双引号分歧），默认按核数弹性放开至 `clamp(NumCPU×8, 32, 256)`，支持 `POSTGRES_POOL_MAX_CONNS`（`1-4096`）严格校验覆写。
  - **移除 Docker 11 个服务全部默认性能硬锁（`ops/docker/base/docker-compose.base.yml` + `ops/docker/entrypoint.sh`）**：全部 11 个服务默认 `mem_limit: ${*_MEM_LIMIT:-0}`（无硬上限，弹性共享宿主机全部物理内存与 Page Cache）；4 个挂载 `env_file` 的 Go 服务移除会覆盖 `env_file` 的空 `GOMEMLIMIT` 键，改由 `entrypoint.sh` 按角色读取 `*_GOMEMLIMIT`（留空自动 `unset GOMEMLIMIT`，保留 `gateway` 零 `env_file` / 零密钥隔离）；MinIO 默认空 `GOMEMLIMIT` 与空并发上限；Redis 改为 `set --` 安全构造参数（默认不传 `--maxmemory`，保留 `--appendonly yes --maxmemory-policy noeviction`，免疫含空格密码）；ClickHouse 默认仅关闭 6 张内核调试大表并清理旧 `linketic-lowmem.xml`（显式配置 `CLICKHOUSE_BACKGROUND_POOL_SIZE` 时保留 `merge_tree` 池阈值收敛保护）。
  - **PostgreSQL 内置容器开机原地全硬件自适应**：默认 `shm_size: 256m`，零外部依赖 POSIX shell 读取真实可用内存与核数（cgroup v2/v1 与 `/proc/meminfo`、`nproc` 取较小值，零固定档位、零 64G 封顶），连续计算 `shared_buffers`（`RAM/4`，保底 `128MB`）、`effective_cache_size`（`RAM*3/4`）、`work_mem`（`4~128MB`）、`maintenance_work_mem`（`32~4096MB`）、`max_connections`（`200~2000`）与并行参数；支持 `--version`/`-V`/`--help` 短路透传与严格注入/前导零/冲突参数拦截。
  - **只读资源诊断命令（`ops/docker/base/docker-ctl.sh resources`）**：展示宿主机 Docker 真实核数与内存、白名单资源覆写项（或默认无锁自适应状态）、仅本项目运行中容器 `docker stats`、以及 `default_transaction_read_only=on` + `psql -w </dev/null` 只读查询出的 PG 生效核心参数；严禁回显密钥或无关宿主机容器。
  - **文档、清单与 CI 同步**：更新 `VERSION`、`version.go`、`product/changelog/candidate.json`、`.github/workflows/ci.yml`（接入 `test_v165_unthrottled_resources.mjs`）、`ops/docker/base/.env.docker.example`（补充高配 `POSTGRES_SHM_SIZE` 与手工限核 `POSTGRES_POOL_MAX_CONNS` 提示）、`README.md`、21 份 `docs/operator/*.md`（修复 9 处 `stage-v164` → `stage-v165` 并更新 4 份离线站长手册）与 `compliance/inventory.json` 唯一变更项 SHA-256（`c79b59e9212a62399065b723fafaf160eedf949a50a709923bb75f2d9c593134`）。
- **独立严格审查（2 轮 · `2ffe433a-23a7-4590-9688-aecdd71f74f2`）**：
  - 第 1 轮 `NO-GO`，精准定位 3 处阻断项：B1（`grep -Eq` 多行 XML/PG 注入）、B2（`CLICKHOUSE_BACKGROUND_POOL_SIZE` 前导零 `08`/`010` 八进制算术崩溃/错算）、B3（`dsnHasExplicitPoolMaxConns` 与 `pgx/v5` 解析语义分歧），以及 cgroup CPU `case` 漏 `*:`、`psql -w </dev/null`、`stage-v164` 残留；并在规划审查中同步修复 `*:*)` 通配符笔误、`validate_pg_mem` 收紧至 PG 真实单位并显式拦 `[\r\n]`。
  - 第 2 轮复审全部确认根治且无新回归，给出 **`VERDICT: GO`**。
- **本地全量验证汇总**：
  - `gofmt -l cmd internal`、`go vet ./...`、`go build ./...`、`go test -v ./internal/platform/db/... ./internal/platform/version/...`：**PASS**（Windows 本机 32 位 gcc 不支持 `-race`，留由 Linux CI `go-and-db` 覆盖）。
  - `qa/validate.py`（255 ops / 49 邮件）、`route_parity_check.mjs`（249/249）、`m0_static_audit.mjs`（0 findings）、`upgrade-drill.mjs`（11+10）、`rights-inventory.py`（清单一致）：**PASS**。
  - `build-operator-manual.mjs`（4 份离线 HTML，`V1.6.5 / Schema v15`）、`pnpm --filter @linketic/web build`、`validate-changelog.mjs --check-html apps/web/dist`：`PASS`。
  - `node --test`：`TestParsePoolConfig` + `test_changelog` + `test_v161_ops_fixes` + `test_v164_2c4g_and_gateway_cache` + `test_v165_unthrottled_resources` **30/30 PASS**（含真实 PG `--memory=512m`/`2g`/无硬限、`2C2G~96C128G` 算式、Redis `0` 与含空格密码、ClickHouse 默认无锁 & 低并发覆写、B1 多行注入与 B2 前导零负例、MinIO 无锁、Caddy 缓存与缺失分片 404、`docker-ctl.sh resources` 脱敏）；`test_operator_manual_01`、`test_operator_manual_b3_sync`、`test_docker_release_gate`、`test_v155_upgrade_scripts`、`test_html_hygiene`、`test_frontend_lint` 全部 **PASS**。
  - **隔离 9 容器全栈真机冒烟（`lk_v165_smoke`，镜像 `linketic/linketic:1.6.5-smoke`，宿主机 16 核 / 7.70 GiB）**：`check` / `up` / `version`（`1.6.5`, Schema `v15`）/ `status`（9 healthy + 2 Exited 0）/ `resources` / `release-gate --mode installable --json`（`passed: true`）全部通过；9 个常驻容器实测 **`Memory=0`**（无硬笼子）；PG `ShmSize=268435456` 且自动调至 `shared_buffers=252416 8kB`（约 `1972 MiB`）、`effective_cache_size=757248 8kB`（约 `5916 MiB`）、`work_mem=30720 kB`、`maintenance_work_mem=504832 kB`、`max_connections=1600`、`max_parallel_workers=16`、`max_parallel_workers_per_gather=8`；Redis `maxmemory=0`、`noeviction`、`appendonly=yes`；冒烟后仅清理 `lk_v165_smoke`，`openforum-*` 4 容器持续健康。
- **未验证范围**：真实生产服务器、宝塔/1Panel Web 面板 UI、真实高并发压测、真实 PID 1 systemd 虚拟机、真实扣款与真实外发邮件未执行；Windows 宿主机未跑 Go `-race`（由 Linux CI 覆盖）；免费 GitHub Actions CI Runner 无预拉取 PG/Redis/MinIO 镜像，`test_v165` 中 3 条容器测试在 CI 中按预期跳过（本地已全绿实测）。

## 2027-01-01 · v1.6.4 根治后台首刷骨架屏死循环、Rolldown 循环依赖白屏、全站 1:1 骨架屏重做与 2C4G 低内存优化（分支 `fix/v1.6.4-admin-refresh-skeleton-and-2c4g`，Schema `v15`）

基于 `main`（`0067b0e5fba50ce22e7d554e4ade39ffef961348`，`v1.6.3` 发布后更新日志同步提交），`VERSION=1.6.4`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 `go.mod`/`pnpm-lock.yaml` 依赖，保留 `v1.6.0–v1.6.3 → v1.6.4` 无损升级与回滚兼容性）。

- **问题根因与修复摘要**：
  - **后台首刷永久卡死骨架屏（P0，`8a64452`）**：`AdminBrandBridge`（`apps/admin/src/main.tsx`）监听 `lk-admin-brand-updated` 并无条件 `setBootstrapMeta(detail)`，`useEffect` 又调用 `syncAdminBootstrapBrand(resolvedMeta)` 重新派发同名事件，形成每秒上万次的自激死循环（实测触发 `11,590` 次，`pendingLanes=12582912`，`callbackNode` 非空）。`v1.6.3` 引入路由级 `React.lazy` + `<Suspense>` 后，`DefaultLane` 死循环饿死 `RetryLane` 导致首刷永久卡死在「正在加载页面模块…」。现已新增 `isSameBrandBootstrapMeta` / `isSameBrandMeta` 结构等价短路、`syncAdminBootstrapBrand(..., { emitEvent?: boolean })` 选项与标量 `useMemo` 稳定引用；同时补齐 `lazyWithRetry`（26 路由）+ `vite:preloadError` 一次性自动重载、`staffClient` 超时保护（常规 20s / bootstrap 12s）、`staffAuth.bootstrapError` 可恢复面板与 `OverviewPage` KPI `fmtInt` 空值兜底。
  - **额外发现并根治的 Rolldown 分包循环依赖白屏（`c14190e`）**：TDD 回归抓出 Dashboard `vendor-charts` 反向导入业务分片 `AnalyticsInsightBoard`（`createSelector`）导致 `/w/<slug>/analytics` 抛 `TypeError: c is not a function` 白屏，以及 Admin `vendor-tanstack <-> AdminShell`、`vendor-qr -> DashboardShell` 依赖环。已补齐 `recharts` 传递依赖与 `use-sync-external-store` 归组并移出 `QrCodeSvg.tsx`，双端构建产物均达成 `0 VENDOR_TO_APP`、`0 CYCLES`。
  - **全站 1:1 真实结构骨架屏重做（`7148bbd` + `e6e403d`）**：彻底移除旧版假 7:5 双卡片 `.lk-ps-settings-split`；新增导出 `SplitSectionSkeleton`、`BrandAssetsGridSkeleton`（并支持 `showHeader` 复用于 `BrandAssetUploader.tsx`）、`AsideHeadingSkeleton`；`PageSkeleton` 支持 `pathname` 精确侧栏高亮（Admin 5 组 18 项 / Dashboard 3 组 14 项）、后台设置精确 `6/4/6` 子页签与分组名、Dashboard `4/2/0` 子页签，以及全部设置专页变体（`admin-settings-general|templates|plans|promos|upgrade|legal|captcha`、`admin-flags`）；清理 10+ 处 `.adm-split-aside` 窄栏误用的 `DetailPanelSkeleton`。
  - **2C4G 低内存安全默认值与 Caddy 缓存防陈旧分片（`8a4f286`）**：为 `docker-compose.base.yml` 全部 11 个容器补齐可覆盖 `mem_limit`、Postgres 低内存参数、Redis `--maxmemory 128mb`（保留 `noeviction`）、MinIO/Go 服务 `GOMEMLIMIT`；实测发现并修复 ClickHouse 24.12 在 `background_pool_size=4` 下的 `MergeTreeSettingsImpl::sanityCheck` 启动拒启问题（内联写入 `linketic-lowmem.xml` 动态收敛 `merge_tree` 三项阈值并关闭 6 张高内存诊断表）；`Caddyfile.internal.tmpl`/`Caddyfile.tls.tmpl` 新增 SPA `Cache-Control: no-cache, must-revalidate`、`/assets/*` 不可变长缓存及缺失分片 `404`（`no-store`）。
  - **版本、手册、CI 与权利清单同步（`22faa87`）**：同步 `VERSION`、`version.go`、`product/changelog/candidate.json`、`.github/workflows/ci.yml`（接入 `test_v164_2c4g_and_gateway_cache.mjs`）、`README.md`、`THIRD-PARTY-NOTICES.md`、21 份 `docs/operator/*.md`（含 2C4G 参数说明）与 `compliance/inventory.json` 唯一变更项哈希（`docker-compose.base.yml`）。
- **独立 QA 验收结果（`qa-v164`，镜像 `linketic/linketic:1.6.4-qa` ID `2ebc45b1b4bf`，HEAD `22faa87`，裁决：`VERDICT: GO`，P0/P1/P2: 0，P3: 1）**：
  - **真实 Docker 内存基准（9 常驻容器，Healthy 后静置 15s）**：
    - `v1.6.3`（旧编排无硬限）：合计 **376.09 MiB**（其中 `clickhouse` 217.70 MiB / CPU 37.31%）；
    - `v1.6.4-qa`（新 2C4G 编排，硬上限合计 **3,136 MiB / 3.06 GiB**）：合计 **284.94 MiB**（其中 `clickhouse` 128.40 MiB / CPU 7.73%，**-41.0%**），总内存直降 **-91.15 MiB (-24.2%)**；ClickHouse 建表读写、PG Schema `15`、Redis `maxmemory=128mb` + `noeviction`、MinIO 私有桶全部正常。
  - **Caddy 响应头实测**：6/6 PASS（`no-cache, must-revalidate`、`public, max-age=31536000, immutable`、缺失 `/assets/*` 返回 `404` + `no-store`）。
  - **Chromium 真实全栈零 mock 验收**：Admin 10 路由首访+刷新+4 次硬刷新+`/settings/general` 连续 3 次快速 F5 共 13 次全绿秒开（`pendingLanes=0`、`callbackNode=null`、零报错）；Dashboard 4 路由（含 `/analytics` 真实加载 `vendor-charts`）全绿。
  - **7 组截图人工复核**：`Admin /settings/general`（桌面浅/深 + 移动浅）、`/settings/mail`、`/settings/upgrade`、`Dashboard /account/profile`、`/w/<slug>/settings` 骨架与真实页 1:1 严格对齐；仅 1 项 P3（`/settings/upgrade` 首卡副标题 `Commit 22faa87 · 2027-01-01...` 轻度省略号截断）。
  - **三路线保数据升级与回滚实战演练**：`bt` / `linux` / `1panel` 均完成 `1.6.3 → 1.6.4 → verify-backup → rollback 1.6.3` 且哨兵数据 `1/1` 完好（`1panel` 仅 `gateway` 接入外部 `1panel-network`）；零 `lk-qa-v164*` 残留，4 个 `openforum-*` 持续健康。
- **本地全量验证汇总**：
  - `node tests/e2e/v164-admin-refresh-and-skeletons.mjs`：修复前 `0/5 PASS`（Admin 40/40 卡死）→ 修复后 **`5/5 PASS`**；
  - `node tests/e2e/v162-onetap-auth.mjs`：**PASS**；
  - `pnpm run typecheck`（5 TS 包 + 全部 Go 包）：**PASS**；`pnpm run lint`：**PASS**；三端构建（`admin`/`dashboard`/`web`）：**PASS**；
  - `node --test`：`test_v164_2c4g_and_gateway_cache` **5/5**、`test_v163_ops_and_domain_independence` **16/16**、`test_docker_ctl_02_03_04` **16/16**、`test_changelog` **8/8**、`test_operator_manual_01` **4/4**、`test_operator_manual_b3_sync` **6/6**、`test_docker_release_gate` **5/5**、`test_html_hygiene` **4/4**、`test_frontend_lint` **8/8**；`rights-inventory.py` / `build-operator-manual.mjs` / `validate-changelog.mjs --check-html` / `go test ./internal/platform/version/...`（2/2）全部 **PASS**。
- **未验证范围**：真实生产服务器、宝塔/1Panel Web 面板可视化界面、真实高并发压测、真实 Google FedCM 线上弹窗、真实 PID 1 systemd 虚拟机、真实扣款与真实外发邮件未执行；Windows 宿主机未跑 Go `-race`（由 Linux CI 覆盖）；QA 自动化登录期间仅在隔离 QA 库临时将 `captcha_settings.active_provider` 切为官方支持的 `none`。

## 2027-01-01 · v1.6.3 全局两轮深度审查、彻底解除域名绑定、升级兼容修复与无豁免全链路验证（分支 `fix/v1.6.3-global-audit-and-domain-independence`，Schema `v15`）

基于 `main`（`9a7be342850b3bc84609afc0fcdca913334f7dc9`，`v1.6.2` 发布后更新日志同步提交），`VERSION=1.6.3`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，保留 `v1.6.0 → v1.6.3` 无损升级与回退兼容性；零新增 `go.mod`/`pnpm-lock.yaml` 依赖变更）。

- **线上根因与目标**：
  - 阿里云宝塔 ECS 从 `linketic/linketic:1.6.0` 升级至 `1.6.2` 在 `wait_init_ok (exit=1)` 中止并自动回滚（数据无损）。根因为 `render-site` 扫描 JS 命中打包进生产产物的 Mailpit 开发提示（`http://127.0.0.1:8025`）及 `@tanstack/router-core` 裸 `` `http://localhost` `` 回退，且 Docker Compose v5 `wait init` 吞没了容器日志。
  - 按用户要求完成两轮全系统深度审查（后端/安全、前端/卫生门禁、运维/Docker/CI/域名解耦）并清零全部已发现的 P0–P3 缺陷，同时彻底解除对 `linketic.com` 的硬编码绑定，支持任意自定义域名、Apex 根域、全球多段公共后缀（`.com.cn`、`.co.za`、`.com.tr` 等）及热换域名 `A → B`。
- **两轮全局修复摘要**：
  - **Round 1（`b1f0345` / `1e360d1` / `b21708c` / `a14390e`）**：
    - Go 后端与 CLI：新建 `internal/platform/domainx`（`golang.org/x/net/publicsuffix`），`render_site.go` 同行多命中扫描与反引号兜底匹配，移除后端硬编码 `linketic.com` 与默认测试邮箱；对齐 `privacy/close.go` 阻塞枚举、举报双人复核、核心域名保护、`pg_advisory_xact_lock` 升级锁、SSRF dialer、fail-closed 密文解密、Google OAuth JWKS/nonce、RBAC 脱敏查询、两阶段退款及 `BrandName`/个人前缀热读取。
    - 三端前端：`astro.config.mjs` 停止将本地源烤入生产静态 HTML/sitemap，GitHub 回调对齐 `/auth/github/callback`，`import.meta.env.DEV` 隔离开发提示与测试夹具，统一 Cookie/PSL 工具并加 HTTPS `; Secure`，`HomeGoogleOneTap` nonce 重建，补充升级/退款/重置 `ConfirmDialog`，`apps/admin` 路由级 `React.lazy` 拆包（主包 `686 kB → 155 kB`），升级 `test_html_hygiene.mjs`。
    - 运维与 CI：`docker-compose.base.yml` 恢复非敏感安全默认值并隔离 `gateway`（零后端密钥），`docker-ctl.sh` 增补 Compose v5 `wait_init_ok` / `cmd_up` 脱敏日志 dump、引号/`\r` 解析与 Redis 空密码拦截；`.gitattributes` 强制 LF 与可执行位；`build-docker-bundle.mjs` / `build-release.ps1` 改用 Python `tarfile` 写入确定性 `0755`/`0644` POSIX 权限；CI 与验包脚本接入 3 轮无 `--allow-test-hosts` `render-site` 门禁。
  - **Round 2（`61600d3` / `68cd343` / `a6c5c62` / `8b28285`）**：
    - Go 后端与业务模块：两阶段退款安全闭环（`StripeAPIError` 未知状态保持 `pending` + `409`、原子冻结充值余额、Stage-3 `context.WithoutCancel`）、举报复核原子抢占与 `origAgent==nil` 超管限制、核心域名防挂起、全外部适配器接入 SSRF 安全客户端并封禁更多保留网段、动态 canonical 跟随、`refunds.data[].id` 去重与防覆盖 `paid`、`domains.HandleCreate` 阻止抢注 `provider='platform'`、新增 `linketic-cli registrable-domain` 子命令、16 遍 SVG 净化、Worker 防饥饿与孤儿分片清理、法律广播分批投递。
    - 前端：`/invoices` 退款 `ConfirmDialog`、`ErrorBoundary` chunk 错误重载与路由级 key、`UpgradeSettingsPage` 执行态弹窗保持与离线摘要、扩展 PSL 列表、补齐 `test_html_hygiene.mjs` 4 类盲区、全表单 `noValidate` 校验、`staffClient` 严格 CSRF 与 JSON 保护、统一剪贴板工具。
    - 运维与手册：`docker-compose.base.yml` 补全 6 项非敏感模式默认值，强化 `_redact_sensitive_output` 全场景脱敏，对齐 Compose v5 `$` 插值告警，`entrypoint.sh` 调用 `registrable-domain` 与 IPv6/外置 R2/EXIT 清理修复，Schema 降级预检 fail-closed 与 `--skip-schema-check`，`linketicctl --reload-caddy` 先检后切与原子回滚，同步 21 份纯 LF `docs/operator/*.md` 与 `compliance/inventory.json`（零依赖变更）。
  - **R1–R3 审验闭环修复（`e93f358` / `4339994` / `c154c2f`）**：
    - `e93f358`：净化 `candidate.json` 字面量、补齐反引号兜底匹配、同步 `inventory.json`、修复 `test_changelog.mjs` 与 `EXDEV` 跨盘重命名、加固 `waitPgReady`、`cmd_up` 补齐日志 dump。
    - `4339994`：`render_site.go` 豁免 JS `.js`/`.mjs` 中 `RegExp.prototype.test` / 非引号 `.prototype.test` 同时严拦同行真实 `.test` 域名；`docker-ctl.sh` 恢复 `--external-backup` 优先归档校验再查 Schema 降级；`A2.2` 测试超时放宽至 15s。
    - `c154c2f`：4 处外围 `scan_forbidden_common`（`build-docker-bundle.mjs`、`verify-release-artifacts.mjs`、`build-release.sh`、`ci.yml`）收紧为匹配 URL/端口回环形式，不再误杀 `isLocalHostname` 安全等值判断；`internal/platform/config/config.go` 在 `production` 且 `WEB_ORIGIN` 为合法非 `example.*` HTTPS 域名时，对旧版默认 `@example.com` 占位邮箱（含 RFC 5322 带显示名格式）按主域临时兼容派生并打印 stderr 告警（保留 `Validate()` 对非法域及 `WEB_ORIGIN=https://www.example.com` 的强检），`docker-ctl.sh cmd_check` 同步告警；`PR17 R1.2` 测试超时由 `4s` 放宽至 `15s`（bash `20s → 35s`）。
- **独立验收（`qa-v163` R4 最终裁决：`GO`，HEAD `c154c2f`，P0: 0 / P1: 0 / P2: 0 / P3: 0）**：
  - **全量回归与静态门禁**：R2 验证 `qa/validate.py`（255 ops / 49 邮件）、`route_parity_check.mjs`（249/249）、`m0_static_audit.mjs`（0 findings）、`pnpm -r lint/typecheck/build`、TS 单测 **51/51**、隔离 PG16/Redis7/63799/Mailpit Go 全量 **33/33 包（505 PASS / 0 FAIL / 0 SKIP）**；R4 在 `c154c2f` 复跑 `go test -count=1 ./internal/platform/config/... ./cmd/linketic-cli/...` **PASS**、8 份发布/运维测试 **77/77 PASS / 0 FAIL / 0 SKIP**（含 `test_v155_upgrade_scripts`、`test_v161_ops_fixes`、`test_v163_ops_and_domain_independence`、`test_docker_ctl_a1_a2_a3_b1`、`test_docker_ctl_pr17_r1_r6`、`test_changelog`、`test_frontend_lint`、`test_html_hygiene`）。
  - **候选构建与合规核验（零 `LINKETIC_ALLOW_TEST_HOSTS=1`）**：`build-release.ps1 -IncludeStatic -IncludeManual` 与 `build-docker-bundle.mjs --version 1.6.3 --build-image`（含内置 3 轮无 `--allow-test-hosts` `render-site` 冒烟、`ZERO_CRLF_OK`、Python `tarfile` `0755`/`0644`、`release-gate installable PASS`）全部 **EXIT=0**；原生包与镜像 `rights-inventory.py --archive` **11/11 PASS**、镜像 `/app/rights` **11/11 PASS**；原生包与镜像各自 3 轮无 `--allow-test-hosts` `render-site`（`acme-brand.cn` → `mycorp.com.cn` Apex → `linketic.com`）双双 `ALL_3ROUNDS_OK`。
  - **Docker 真实生产模式隔离演练（全程零 `LINKETIC_ALLOW_TEST_HOSTS=1`，4 个 `openforum-*` 持续健康）**：
    - **Drill A-R4（`bt` 原装 `v1.6.0` `.env` 未改 `@example.com` → `1.6.3` → `1.6.0`）**：**PASS**（`check` 输出 3 条兼容告警且退出 0、`upgrade` 自动备份/`init ExitCode=0`/9/9 healthy/日志打印 `[config][WARN]`/`/api/v1/meta` 派生为 `support@linketic.com` 与 `abuse@linketic.com` 且 `version=1.6.3`/`r4-v160` 哨兵完好；回滚 `1.6.0` 哨兵完好）。
    - **Drill B（R3 全新 `custom-site.cn` 独立域名）**：**PASS**（9/9 healthy、`gateway` 零后端密钥、33/33 端点 200 且零 `linketic.com` / 零 `127.0.0.1` URL）。
    - **Drill C（R3 原地热换域 `custom-site.cn → brand-two.com.cn` Apex + `.com.cn`）**：**PASS**（`apply-domain` 全容器 healthy、33/33 端点 200 且零旧域/零 `linketic.com`）。
    - **Drill D1（R4 `1panel` 真实容器运行）**：**PASS**（9/9 healthy、`version=1.6.3`、仅 `gateway` 入 `1panel-network`）。
    - **Drill D2（R4 极简 `v1.2.x` `.env` 带 `REDIS_URL`、缺 3 邮箱键/`APP_ENV`/6 项 `*_MODE`）**：**PASS**（9/9 healthy、`version=1.6.3`）。
  - **Playwright 浏览器验证（严格区分两类环境）**：
    - 生产模式容器（R3 `custom-site.cn`）：官网 7 页、控制台 `/login`/`/register`/`/forgot-password`、桌面 `1440×900` 浅/深与移动 `390×844` 零 `pageerror`、零溢出、零 `linketic.com` 文案；后台门户正常触发图形验证码与生产 CSRF Origin 保护。
    - 隔离合成后端夹具（R4 `apps/admin/dist` 已登录超管）：懒加载切页 `/`、`/invoices`、`/settings/appearance`（`ConfirmDialog` 弹出与取消生效）、`/settings/upgrade`（`1440×900` / `390×844`）均零报错、零溢出、零 `linketic.com` 文案。
  - **未验证项与非阻断观察**：`UpgradeSettingsPage.tsx:768` 直接访问 `data?.upgrade_config.source_mode`（真实后端必返该字段，仅缺字段夹具触发路由级 ErrorBoundary）；Windows 本机未跑 `-race`（由 Linux CI 覆盖）；真实生产服务器、宝塔/1Panel Web 面板、真实 Google FedCM 线上弹窗、真实 PID 1 systemd 虚拟机、真实扣款与真实外发邮件未执行。

## 2027-01-01 · v1.6.2 Google One Tap 重复回调修复、升级异常日志 `v1515` 修复、CI 补齐与 Docker 三路线专项回归（分支 `fix/v1.6.2-onetap-upgrade-ci`，Schema `v15`）

基于 `main`（`1fba5dd1c43ccbf1856ba04573b652fd0ddf979b`，`v1.6.1` 发布后更新日志同步提交），`VERSION=1.6.2`（纯 LF 6 字节），PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 Go/npm 依赖；保留既有 UI/UX、主题锁定、右侧展示区配置、注册限制与全部登录方式）。

- **修复前复现证据**：
  - `check-auth.cjs` 复现 `login 两次模拟回调，提交次数 2`（`AssertionError: 2 !== 1`）。
  - `ops/upgrade/linketic-upgrade.sh` 原表达式 `${highest_schema:+v${highest_schema}}${highest_schema:-unknown}` 在 `highest_schema=15` 时打印 `v1515`；Linux 模拟测试因 `psql --single-transaction` 未消费 stdin 且弱断言 `/v15/` 未能拦截 `v1515`。
  - `.github/workflows/ci.yml` 未单独校验 `bash -n ops/upgrade/linketic-upgrade.sh`，且漏跑 `test_v161_ops_fixes.mjs` 与 4 份新增前端单测。
- **核心修复与测试加固**：
  - **One Tap 原地同步认领（`d2ee448`）**：`apps/dashboard/src/lib/googleOneTap.ts` 中 `markOneTapTransactionConsumed` 改为原地标记 `cachedTx.consumed = true` 并返回 `boolean`；`AuthPages.tsx` 异步提交前检查认领返回值；补充 `googleOneTap.test.ts` 同引用失效断言，并新建 `tests/e2e/v162-onetap-auth.mjs`（覆盖 `login`/`register` 双回调仅提交 1 次、首次 503 失败后点击普通「Google 登录」按钮新建事务 `mocktx-retry` 手动重试、以及 `forgot-password`/关闭注册/深色锁定场景）。
  - **升级异常日志与 CI 补齐（`04ccf89`）**：`ops/upgrade/linketic-upgrade.sh` 仅在 `highest_schema` 匹配正整数 `^[1-9][0-9]*$` 时显示 `v${highest_schema}`，否则显示 `unknown`，保持 `set -euo pipefail`；`tests/release/test_v161_ops_fixes.mjs` 修复 `psql` stdin 消费并使用 `/最高已应用迁移版本=v15(?![0-9])/` 严格断言，新增 4 条异常路径回归（未知版本、未迁移阶段失败、备份失败、管道失败传播）；`.github/workflows/ci.yml` 拆分独立 `bash -n`，补入 `test_v161_ops_fixes.mjs` 与全量 8 份前端 TS 单测（保持免费 `ubuntu-latest` Runner）。
  - **版本、文档与第三方证据同步（`f468692`）**：推进 `VERSION`、`internal/platform/version/version.go`、`product/changelog/candidate.json`（候选 `v1.6.2`）、`README.md`、`THIRD-PARTY-NOTICES.md`（补记 `v1.6.1` `11/11` 与 `32/32` 实测证据）与 21 份纯 LF `docs/operator/*.md`。
- **独立验收（`qa-v162` 裁决：`GO`，HEAD `f468692`，P0: 0 / P1: 0 / P2: 0 / P3: 0）**：
  - **Q1 隔离 PG16/Redis7/Mailpit 与 Go**：`goose up v15`（77 表）、`db-smoke.sql`、双次幂等 seed、`gofmt`/`go vet`/`go build` 全绿；`go test -count=1 -p 1 ./...` **43 包（32 pass / 11 无测试 / 0 fail）、269 顶层 / 194 子测试（463 PASS / 0 FAIL / 1 SKIP）**（唯一跳过：`TestConsumerRetainsOnClickHouseFailure`）。
  - **Q2 运维、CI 与 Docker 脚本**：干净 Linux 容器（`deb5d6677935` + bash/jq/tar/coreutils）3 份 `bash -n` PASS、`test_v161_ops_fixes.mjs` 连续 3 轮 **12/12 PASS**、`upgrade-drill.mjs` **21/21 PASS**；8 份前端 TS 单测 **50/50 PASS**；`test_docker_ctl_02_03_04` **16/16**、`a1_a2_a3_b1` **10/10**、`pr17_r1_r6` **8/8**；`test_html_hygiene` / `test_changelog` / `test_frontend_lint` / `test_operator_manual_*` / `test_docker_release_gate` / `test_v155_upgrade_scripts` **45/45 PASS**。
  - **Q3 浏览器与业务复测**：外置 `check-auth.cjs`（`login=1, register=1, PASS`）、原生 `v162-onetap-auth.mjs`（场景 A/B/C 全 PASS）、`/changelog/`、浅/深主题锁定、注册关闭、`v153-pricing-footer`（64+3+12=0 fail）与 `v154-layout-footer-social`（12+40=0 fail）全部通过。
  - **Q4 Docker 镜像与 `bt` / `1panel` / `linux` 三路线隔离回归**：候选镜像 `linketic/linketic:1.6.2-qa` 启动、`/app/manifest.json`、`/app/static-src/web/changelog/index.html`、`/app/rights` **11/11** 与 `release-gate --deploy-mode docker --mode installable --json`（exit 0）全过；`bt`（`28091`）、`1panel`（`28092`）、`linux`（`28093`）三条路线 `v1.6.1 → v1.6.2 → v1.6.1` 升级/自动备份/哨兵保留/回滚全绿；`debian:12-slim` 分片 `tar --help` 校验 **3/3 PASS**；临时资源与候选镜像已清理，4 个 `openforum-*` 容器持续健康。
  - **未验证项**：`TestConsumerRetainsOnClickHouseFailure`（无 ClickHouse 镜像）、Windows `-race`（由 Linux CI 覆盖）、真实 Google FedCM 线上弹窗、真实 PID 1 systemd 虚拟机、宝塔/1Panel Web 面板及生产服务器未联调。

## 2027-01-01 · v1.6.1 全局深度审计、One Tap 自锁根治、主题顶栏精简、认证页骨架与右侧展示区后台可配（分支 `fix/v1.6.1-onetap-theme-auth-links`，Schema `v15`）

基于 `main`（`2cfb826c01026cc54324ee20b5fbe44bcb3d3a3a`，`v1.6.0` 发布后更新日志同步提交），`VERSION=1.6.1`（纯 LF 6 字节），PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 Go/npm 依赖；复用 `appearance` JSONB 扩展认证页右侧展示区 `auth_stage`）。

- **6 项用户核心反馈根治**：
  - 移除全站冗余「恢复站点默认 / 恢复跟随系统 / 重置」按钮（`ThemeToggle` 默认 `showReset=false`、`DashboardShell` 去重），保留外观锁与深浅主题切换。
  - 根治 Google One Tap 跨子域自锁：`cancel_on_tap_outside: false`、停止在 `isSkippedMoment` 写入跨子域 `.linketic.com` `dismiss` Cookie、启动时清理历史残留 `dismiss` Cookie 并加 `; Secure`、修复 `googleGis` nonce 死锁与 `!tx` 永久锁死、移除会误杀弹窗的 `onFocusCapture`/`onInputCapture`、修复 `LoginPage` hash 清理 `useEffect` 缺 `[]` 依赖。
  - 统一认证页 4 类链接字体颜色（「直接登录」「注册新账号」「返回登录」「前往登录」统一使用 `text-[var(--accent-ink)]`：浅色 `rgb(29, 78, 216)` 对比度 6.7:1，深色 `rgb(96, 165, 250)` 对比度 7.83:1）。
  - 认证页 1:1 骨架屏与零跳动（`AuthFormSkeleton` 4 变体、`StaffLoginPage` 骨架、`.lk-auth-form-skeleton`、桌面端顶对齐、并行预取 `meta`/`captcha/config` 且禁用验证码时不渲染假占位；动画落定后 `121px → 121px`，`delta=0px`）。
  - 认证页右侧展示区（`AuthProductStage`）后台可配：后端 `internal/settings/appearance.go` 新增 `auth_stage`，Admin `/settings/appearance` 提供 CRUD/隐藏/重置，默认预览域名动态读取 `short_host`（零 `go.acme.cn` / `s.brand.cn` 硬编码）。
  - 顶栏实体不透明底色：`.adm-topbar`、`.adm-auth-header`、`.dash-topbar`、`.dash-auth-header`、`.lk-auth-header` 滚动时均保持 `alpha === 1` 不透底。
- **Wave 1 全局深度审计与 P1/P2/P3 全量修复**：
  - 后端与契约（`60d9224`）：`bootstrap.js` 主题键优先级（`lk_theme_pref`/`linketic-theme-pref` 优先于旧 `lk_theme`）、代理 IP 与 Cookie 跨环境防回落、TOTP 重放与解绑竞态、重置密码 Argon2id 限流、上传完成/中止竞态、举报 `review_of` 与工单审批权限、Stripe 动态退款闭包/并发/回调幂等、`edge-router` 亮暗 Logo 匹配与缓存边界、`geoip` 防伪造、SNS 证书域名校验、Cloudflare `GET`-before-`POST`、中文错误映射、`openapi.yaml`/`operations.csv`/`schema.d.ts`（255 ops）同步。
  - 官网与 UI（`ef12b13`）：修复 8 处深浅色 WCAG AA 对比度、`SiteHeader`/`BrandAssetsContext` 覆盖缺陷、`BaseLayout` `theme-color`、`CaptchaWidget` `AbortController`、`LegalDocPage` 骨架 `role="status"`、`sitemap.xml` `noIndex`、过期文案。
  - 控制台与运营后台（`5159e38`）：`applyDocumentTheme(..., source)` 防自动主题误写用户偏好、`StaffAuthProvider` 登出清理 `queryClient`、`BioPage` 只读拦截、`StaffModulePage` 权限与退款模式、`BillingPage`/`OverviewPage` 报错态、申诉状态、StepUp 提交态与多页面健壮性加固。
  - 运维脚本与发行门禁（`099e0e0` + `7fa5519`）：加固 `linketicctl`/`linketic-upgrade.sh`/`docker-ctl.sh`（动态回滚兼容矩阵与 `MANAGED_BAK_TMP` 安全恢复）、清理 `docker-compose.base.yml`/`gateway.yml` 空覆盖、`install.sh`（`0600` `.env` + `.env.migrate` 分离）、systemd `ReadWritePaths`、`Caddyfile` 剥离 `CF-Connecting-IP` 与支付宝/微信回调、`verify-release-artifacts.mjs` `/app/rights` 哈希校验与 `images-manifest.json` 兼容；新增 `tests/release/test_v161_ops_fixes.mjs` 并同步 `compliance/inventory.json`、`README.md`、`THIRD-PARTY-NOTICES.md`、`candidate.json` 与 21 份 `docs/operator/*.md`（`8e0ca4d`）。
  - R1→R2 缺陷收口（`69b1eae`）：修复 D1（`internal/staff/v117_remediation_test.go` 重复 `sso_subject` → `p16-rev3-`）、D2（`tests/release/test_docker_release_gate.mjs` 补齐 `002_analytics_status_geo.sql`）、D3（`OverviewPage.tsx` 报错时隐藏空 `.lk-kpi-strip` 与误导性空态/0项）、D4（`BillingPage.tsx` 报错态隐藏「暂无账单记录」且刷新时不闪烁清表）、D5（`BioPage.tsx` 只读角色空态文案）。
- **`/login` 冷启动实测（`scratch\v161-login-metrics.json`）**：`jsCount: 5`、`rawTotalBytes: 563,284 B`、`gzipTotalBytes: 173,365 B`、`apiCounts: { meta: 1, captcha/config: 1, bootstrap: 1 }`，HTML 预加载零重型图表/QR/Markdown/拖拽/地图包。
- **独立验收（`qa-v161` R2 最终裁决：`GO`，HEAD `69b1eae`，P0: 0 / P1: 0 / P2: 0 / P3: 0）**：
  - 工程门禁：`pnpm -r lint/typecheck/build`（5/5，官网 36 页）、`qa/validate.py`（255 ops）、`route_parity_check.mjs`、`m0_static_audit.mjs`、TS 单测 **43/43**、`test_html_hygiene.mjs` **3/3**、手册测试 **10/10**、`validate-changelog.mjs --strict-candidate`、`test_changelog.mjs` **8/8**、`python scripts/rights-inventory.py` 清单一致。
  - Go 与隔离 DB（PG16/Redis7/Mailpit）：`goose up v15`（77 表）、`db-smoke.sql`、双次幂等 seed、`gofmt`/`go vet`/`go build` 全绿；R1 全量 + R2 `internal/staff`（**90/90 pass**）等效 **43 包（32 pass / 0 fail / 11 无测试）、463 pass / 0 fail / 1 skip**（唯一跳过：`TestConsumerRetainsOnClickHouseFailure`）。
  - 发行与 Docker 脚本：`test_docker_release_gate.mjs` **5/5**、`test_v161_ops_fixes` **8/8**、`test_v155_upgrade_scripts` **11/11**、`test_docker_ctl_02_03_04` **16/16**、`test_docker_ctl_a1_a2_a3_b1` **10/10**、`test_docker_ctl_pr17_r1_r6` **8/8**、`test_frontend_lint` **8/8**、`upgrade-drill.mjs` PASS。
  - Playwright 浏览器实测：R1 32 组合 + 后台零重置按钮、真实 `core-api` 下 `bootstrap.js` 暗色优先级、One Tap 全场景、4 链接 RGB 完全一致、骨架屏零跳动、Admin `auth_stage` CRUD/权限与实体顶栏、`v153-pricing-footer` 与 `v154-layout-footer-social` 全绿；R2 复验 D3/D4/D5 全绿并覆盖更新 3 张截图；零 `lk-v161-*` 残留，4 个 `openforum-*` 容器健康运行。
  - 未验证项：`TestConsumerRetainsOnClickHouseFailure` 跳过（本地未缓存 ClickHouse 镜像）；Windows `CGO_ENABLED=0` 未跑 `-race`（留 Linux CI）；真实 Google FedCM 弹窗、真实 PID 1 systemd 虚拟机、真实宝塔/1Panel Web 面板及生产服务器未联调。

## 2026-12-31 · v1.6.0 私仓复核与优化：缺陷修复、站点外观跨站主题同步、认证页精修、Google One Tap 分页门控、登录冷启动拆包与 Docker 专项补测（分支 `feat/v1.6.0-private-review-optimization`，Schema `v15`）

基于 `main`（`0d4c39304e51982515cf08234b7ea1f1daf0bdc7`，`v1.5.6` 发布后更新日志同步提交），`VERSION=1.6.0`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 Go/npm 依赖；复用现有 JSONB 持久化站点外观与 One Tap 分页面配置）。

- **已复现缺陷修复（工作流 1）**：
  - 注册双门控：`effectiveAllowRegistration` 同时受 `allow_registration` 与 `public_registration` 功能开关约束；`/api/v1/meta`、注册页与后端注册接口一致阻断关闭状态（实测 `403 registration_disabled`）。
  - 法律政策容错与恢复：新增 `apps/dashboard/src/lib/legal.ts` 与单测，统一处理协议响应异常与重试恢复（实测 `BillingPage` `503` 重试恢复 PASS）。
  - 升级预检磁盘保护与只读总览：`internal/staff/upgrade.go` 在 `os.Mkdir` 前校验父挂载点边界；只读/不可测环境返回 `-1` / `"unknown"`，前端 `UpgradeSettingsPage.tsx` 清晰展示未知状态。
- **后台「站点外观」与跨站主题同步（工作流 2）**：
  - 后端新增 `KeyAppearance="appearance"` 与 `/api/v1/staff/settings/appearance`（GET/PUT/RESET + 审计），并在 `/brand-assets/bootstrap.js` 注入 `site_appearance`。
  - 前端 `packages/ui/src/utils/theme.ts` 与 `ThemeToggle.tsx` 统一 `theme_default`（`system|light|dark`）与 `allow_user_theme_switch` 跨站策略（官网、认证页、控制台共用；运营后台独立 `linketic-admin-theme-pref`；Bio 访客页不受影响），锁定期间隐藏切换入口且不删除用户已存偏好，解锁且存在显式偏好时提供单一「恢复站点默认」（`<=639px` 窄屏缩写为「重置」，保留 `aria-label="恢复站点默认"`）。
- **认证页视觉精修（工作流 3）**：优化登录、注册、找回密码、重置、验证及 MFA 页面舞台背景与暗色层次（淡钴蓝光晕、克制点阵、细弧线与右下青蓝微光），兼容移动端与 `forced-colors`；同步修复 `6fc9c91` 移动端 `320px/390px` 顶栏按钮右裁切与双份重置按钮。
- **Google One Tap 分页面配置（工作流 4）**：支持 `home` / `login` / `register` 独立开关（兼容回落 `["home"]`），强制 `enable_google_onetap === true` 总开关校验、`auto_select: false`、单文档单次 `initialize`、冷却/登出抑制与异常优雅降级。
- **`/login` 冷启动拆包与请求去重（工作流 5）**：
  - Rolldown `codeSplitting` 与 22 处路由懒加载：`jsCount` **`8 → 5`**，原始 JS 体积 **`1,727,746 B → 557,627 B`（-67.7%）**，gzip 总体积 **`519,774 B → 171,851 B`（-66.9%）**，HTML 预加载彻底移除 `vendor-charts` / `vendor-qr` / `vendor-md` / `vendor-dnd` / `vendor-geo`。
  - 并发去重：`apiCounts` 由 `{ "/api/v1/meta": 2, "/api/v1/auth/bootstrap": 2, "/api/v1/auth/captcha/config": 1 }` 降至 **`{ "/api/v1/meta": 1, "/api/v1/auth/bootstrap": 1, "/api/v1/auth/captcha/config": 1 }`**。
- **README、部署文档与离线手册优化（工作流 6）**：任务导向重构 `README.md` 首屏，同步 21 份 `docs/operator/*.md`（纯 LF、`V1.6.0` / `v15`、私仓下载默认写法），增强 `scripts/build-operator-manual.mjs`（窄屏换行与锚点），补充 `help.astro` 3 条 FAQ、`product/changelog/candidate.json`（`v1.6.0` 候选）及 `THIRD-PARTY-NOTICES.md`（补记 `v1.5.6` `11/11` 与 `32/32` 实测证据）。
- **独立验收（`qa-v160` 最终裁决：`GO`，HEAD `6fc9c91`，P0: 0 / P1: 0 / P2: 0 / 非阻断 P3: 1）**：
  - 工程基线：`pnpm -r lint/typecheck/build`（5/5，官网 36 页）、`go vet/build`、`qa/validate.py`（251 ops）、`route_parity_check.mjs`（245/251，0 缺失）、`m0_static_audit.mjs`（0 findings，20 warnings）、TS 单测 42/42（含 `theme.test.ts` 6/6）、非 Docker 发行测试 29/29。
  - Q1 隔离 DB 与全量 Go（PG16/Redis/Mailpit）：32/32 包 ok，**269 顶层 / 194 子测试 PASS，0 FAIL，1 SKIP**（唯一跳过为本地未缓存 ClickHouse 的 `TestConsumerRetainsOnClickHouseFailure`）；全部 5 项 v1.6.0/v1.5.6 目标测试 PASS。
  - Q2 全量 Docker 与发行脚本补测（已加载历史镜像 `1.2.1–1.2.4`）：**79/79 PASS，0 FAIL，0 SKIP**（含此前跳过的 3 套 Docker 专项用例）。
  - Q3/R2/R3 浏览器验收：`v153-pricing-footer`（64+3+12 PASS）、`v154-layout-footer-social`（12+40 PASS）、`/login` 冷启动去重 PASS、`qa-v160-live.mjs` 3/3 PASS（含 `403 customer_session_rejected` 与 `403 registration_disabled`）、One Tap 总开关关闭拦截 PASS（`actualCount=0, initCount=0`）、`BillingPage` 503 重试恢复 PASS；R3 认证页顶栏 **18/18 PASS**（`320px`: `maxRight=308<=308`，`390px`: `maxRight=378<=378`，`1440px`: `maxRight=1412<=1428`，`reset` 严格为 1）。保留 1 项非阻断 P3 观察：后台页面滚动时粘性顶栏轻微透底。
  - 未验证项：`TestConsumerRetainsOnClickHouseFailure` 跳过；本地 Windows `CGO_ENABLED=0` 未跑 `-race`（留 Linux CI）；真实 Google OAuth/FedCM 线上弹窗未联调；`BillingPage` `v1→v2` 在 `staleTime=60s` 内未由窗口聚焦触发重拉；未接入真实 PID 1 systemd 虚拟机、真实宝塔/1Panel Web 面板及生产服务器。

## 2026-12-30 · v1.5.4 中文页面导语宽度优化、页脚自适应列数与品牌副标语边界、全站社交媒体链接（分支 `feat/v1.5.4-lead-width-footer-social`，Schema `v15`）

基于 `main`（`d711a856b46587a43cdbae3d8bbc1e7ef5e598b6`，`v1.5.3` Tag 指向 `82a371d088bcfa41f20ecda0cf96c956c6dade64`），`VERSION=1.5.4`，PostgreSQL `ExpectedSchema=15`（零新增数据库迁移，零新增 Go/npm 依赖，锁文件、`contracts/openapi.yaml` 与 `compliance/*` 字节不变）。

- **中文页面导语防窄栏截断感**：左对齐子页导语拓宽至 `max-width: min(100%, 56rem)` 并移除 `text-wrap: pretty`，居中主标题副文案拓宽至 `48rem`；同步收口 `qa-v154` 检出的三项 P2（`promo-status.css` 中 `.status-page-lead` `64ch → min(100%, 56rem)`、`.promo-editorial-subtitle` `58ch → min(100%, 46rem)`，以及 `site.css` / `changelog.css` 三处 `text-wrap: normal → wrap`）。
- **页脚品牌副标语边界与 1–5 列自适应导航**：左侧品牌区固定 `minmax(236px, 288px)`、`.site-footer-copy` 限定 `max-width: 268px` 避免长标语挤压导航；右侧 `.site-footer-nav-grid` 通过 `--footer-cols` / `data-footer-cols` 在桌面端动态适配 `1..5` 列（`<=1149px` 三列、`<=639px` 两列）。
- **社交媒体链接（零迁移，复用 `site_chrome` JSONB `FooterConfig`）**：
  - 后端（`internal/settings/site_chrome.go`、`service.go`、`product/mail/layout.html`、`internal/adapter/mail/mail.go`）：新增 `show_social_in_mail` 与 `social_links`（预置 12 平台，仅接受 `http(s)://`，页脚上限 6 项、邮件上限 5 项，文案上限 20 字）；邮件采用纯文字点分隔链接（零 `<svg>`、深色 `[data-ogsc]` 适配、HTML/纯文本严格转义与关闭即完全剥离），并统一注入实时投递与后台 49 份模板预览。
  - 前端与后台（`BaseLayout.astro`、`meta.ts`、`SettingsNavigationPage.tsx`）：页脚在二维码下方左对齐渲染纯 `document.createElementNS` 矢量图标（零 `innerHTML`，最多 6 枚）；后台 `/settings/navigation` 新增第 6 节「社交媒体链接」，支持全局邮件开关、单条启用/页脚/邮件开关、排序/删除与超限拦截，且对只读角色锁定编辑。
- **文档与版本同步**：更新 `VERSION`、`version.go`、`product/changelog/candidate.json`、`THIRD-PARTY-NOTICES.md`（补记 `v1.5.3` `11/11` 与 `32/32` 实测证据）、`README.md` 及 21 份 `docs/operator/*.md`。
- **独立验收（`qa-v154` 裁决：`GO`，2026-12-30，提交 `1896694`，P0: 0 / P1: 0 / P2: 3 已于本批收口）**：
  - **D1 工程回归**：隔离 PG16/Redis7/Mailpit `001..015` 迁移至 `v15`、`db-smoke.sql`、双次幂等 seed 全过；`CGO_ENABLED=0 go test -p 1 -count=1 -v ./...` 43 包（32 有测试包全过，0 失败），**248 顶层 / 407 含子测试 PASS、0 FAIL、1 SKIP**（唯一跳过为未缓存 ClickHouse 的 `TestConsumerRetainsOnClickHouseFailure`）；目标 6 项测例全 PASS；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check`（242/242）、`m0_static_audit`（0 findings）、TS 单测 19/19、`rights-inventory.py` 一致、6 套发行测试 **34/34 PASS**。
  - **D2 全栈与 Mailpit 实测（25/25 PASS）**：`ops` 写入 `403`、`javascript:`/7 项/6 邮件项 `400`、合法 4 列 + 长副标语 + 6 社交链接 `200`；`/api/v1/meta` 与 `/brand-assets/bootstrap.js` 同步；Mailpit 实收与预览均严格输出转义后 5 项、排除第 6 项、零 `<svg>` 与残留占位符，关闭开关完全剥离；后台 `/settings/navigation` 双主题与移动端读写持久化正常；Live SSR `/`, `/legal/terms`, `/docs`, `/status`, `/promo/spring-festival` 全绿。
  - **D3 官网矩阵**：`v154-layout-footer-social.mjs` **12 导语 + 40 页脚 PASS**、`v153-pricing-footer.mjs` **64 定价 + 3 缩放 200% + 12 页脚 PASS（0px 跳动）**、`v123-fe-remediation.mjs` **14/14 PASS**、`v127-patch.mjs --all` **36×2 PASS**。
  - **D4 合成发版演练**：负例门禁全阻断；合成 `v1.5.4` 打包原生/镜像 Go 模块并集各 `32/32`、版权文本 `11/11`、`verify-release-artifacts.mjs` **6/6 `ok: true`**，已还原候选态并销毁临时 `lk-v154-*` 资源。

## 2026-12-30 · v1.5.3 发版一致性强门禁、定价零跳动、第三方说明更新与页脚二维码重排（分支 `fix/v1.5.3-release-consistency-pricing-footer`，Schema `v15`）

基于 `main`（`97948bc12c4d66eca1f6cc63864f0a5986268d5b`，`v1.5.2` Tag 指向 `f57f8486f7d8b479e42eeec8a37a0ac00f54823c`），`VERSION=1.5.3`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，零新增 Go/npm 依赖，锁文件与 `compliance/*` 字节不变）。

- **复现问题 1（发布阻断）**：对已下载校验通过的 `v1.5.2` 原生包与镜像 `linketic/linketic:1.5.2` 执行 `sync-changelog-release.mjs --tag v1.5.2 --check-archive / --check-image` 均退出 `1`（缺 `id="v1.5.2"`、缺 `datetime="2026-12-30T10:23:28Z"`、最新正式版徽标未归属 `v1.5.2`），而 `main` 的 `apps/web/dist` 检查退出 `0`。
- **根治发版一致性与升级检查资产门禁**：
  - `scripts/changelog-utils.mjs` / `validate-changelog.mjs` / `sync-changelog-release.mjs`：新增 `--release-tag`、`--release-mode`、`--check-url`，重复 `<article id="v...">` 与计数严格拦截，`--check-archive`/`--check-image` 默认强制正式模式（拒绝候选预览残留、校验 `manifest.json` 版本），`--promote` 仅读取真实 Release 元数据。
  - `scripts/build-release.{ps1,sh}` / `scripts/build-docker-bundle.mjs`：新增 `-ReleaseMode`/`--release-mode` 与 `-ReleaseMetaJson`/`--release-meta-json` 构建前及打包后回读强门禁，候选构建显式标注 `[CANDIDATE-PREVIEW-BUILD]`。
  - 新建 `scripts/verify-release-artifacts.mjs`：不短路独立校验纯 LF `SHA256SUMS` 与 4 正式资产、`--verify-release`、`--check-archive`、`--check-image`（含 `/app/rights == 11`）、`--live-url`、`rights-inventory.py` 并输出关联证据 JSON。
  - `internal/staff/upgrade.go` & `v9_upgrade_test.go`：`HandleCheckUpgrade` 校验 5 项正式资产齐全（含 `SHA256SUMS` 与 `size > 0`），跳过草稿或资产未就绪版本并提示准备中状态；新增 `TestV153CheckUpgradeSkipsIncompleteReleaseAssets`。
- **定价页月/年付切换 0px 跳动修复**：`PricingCalculator.tsx` 与 `site.css` 为付费档 `.plan-price-meta` 与 `.plan-price-row-stack` 引入 CSS Grid 双周期 `aria-hidden` 叠层占位（无写死像素高度、无截断/缩字），消除切换时 28px 垂直跳动及 1101px 长促销价折行跳动；新增 `tests/e2e/v153-pricing-footer.mjs` 覆盖 8 视口 × CNY/USD × 普通/活动价 × 浅暗主题 + 200% 缩放。
- **官网页脚精简与二维码迁移**：移除左侧品牌区重复的「服务状态」按钮（保留右侧导航列 `/status` 入口），将二维码预留位迁至左侧品牌简介下方并固定页脚双列布局；`internal/settings/site_chrome.go` 默认 `ShowStatusBadge: false`；`SettingsNavigationPage.tsx` 与 `BrandAssetUploader.tsx` 同步清理旧开关与文案。
- **第三方说明与站长文档同步**：更新 `THIRD-PARTY-NOTICES.md`（区分构建期依赖与随包运行时依赖，记录 `v1.5.2` 实测 `11/11` 与 `32/32` 证据及诚实未核项）；推进 `VERSION`、`version.go`、`candidate.json`、`README.md` 与 21 份 `docs/operator/*.md` 至 `v1.5.3`。
- **独立验收（`qa-v153` 裁决：`GO`，2026-12-30，提交 `81a6d1e`，P0: 0 / P1: 0 / P2: 3 非阻塞）**：
  - **D1 工程回归**：隔离 PG16/Redis7/Mailpit `001..015` 迁移/UTC/db-smoke/双 seed 全过；Go 合并统计 43 包（32 有测试包全过），247 顶层 PASS / 0 FAIL / 1 SKIP（含子测试 **405 PASS / 0 FAIL / 1 SKIP**，唯一跳过为未缓存 ClickHouse 的 `TestConsumerRetainsOnClickHouseFailure`）；`TestV126CheckUpgradeGitHubReleases`、`TestV153CheckUpgradeSkipsIncompleteReleaseAssets`、`TestSiteChromeHandlersPermissionsAndDefaults`、`TestSiteChromeHandlersRoundTripDB`、`TestStaffMailHooksAndPolicyBroadcast` 全 PASS；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check`（242/242）、`m0_static_audit`（0 findings）、TS 单测 19/19、`rights-inventory.py` 一致（未取样 134 / 缺独立文本 11）；release suites：`test_changelog` 8/8、`test_html_hygiene` 3/3、`test_frontend_lint` 8/8、`test_docker_release_gate` 5/5、`operator_manual_01` 4/4、`operator_manual_b3_sync` 6/6（其余 3 套 docker-ctl 测试中 4 项依赖本地未缓存历史镜像 `1.2.1/1.2.2`，1 项并发 TLS 超时）。
  - **D2 一致性演练**：4 项负例全 exit 1；模拟正式发版全链路 exit 0，原生 5 二进制与 Docker 镜像 `go version -m` 并集各 `32/32` 匹配 `components.tsv`，双包 `rights-inventory.py --archive` `11/11`，`verify-release-artifacts.mjs` 6/6 `ok: true`；新鲜卷首装（`58088`）与 `v1.5.2 → v1.5.3` 原卷升级（`58089`）`--check-url` 均 exit 0，`/changelog#v1.5.3` 锚点、搜索、筛选与独占 `最新正式版` 徽标实测通过。
  - **D3/D4 浏览器矩阵与回归**：`v153-pricing-footer.mjs` 对升级容器实测 64 定价 + 3 缩放 200% + 12 页脚全 PASS（`maxAbsCtaDeltaYM=0px`、`maxAbsFeatDeltaYM=0px`、`maxRowCtaSpread=0px`、零溢出）；`v123-fe-remediation.mjs` 14/14 PASS、`v127-patch.mjs` PASS；收口 P2-1（`BrandAssetUploader.tsx` 二维码位副标题统一为「官网页脚品牌简介下方展示」）。所有临时 `lk-v153-*` 资源已销毁，4 个 `openforum-*` 持续 healthy。

## 2026-12-30 · v1.5.2 零闪烁登录态、SVG 预览修复、SEO/GEO 标注、增值电信许可证与内联脚本卫生（分支 `feat/v1.5.2-session-noflash-brand-seo-telecom`，Schema `v15`）

基于 `main`（`14e5dd4f9a0f4bb827f2791dfc5783da088f84f7`，已含 PR #29 Docker 一键升级命令修复），`VERSION=1.5.2`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，零新增 Go/npm 依赖；`v1.5.1 / v1.5.0 / v1.4.0 / v1.3.3 / v1.3.2 → v1.5.2` 可保留数据平滑升级）。

- **Docker 一键升级命令修复（随 PR #29 合入 `14e5dd4`）**：`internal/staff/upgrade.go` 修正资产名为 `linketic-v${VER}-docker-bundle.tar.gz` / `linketic-v${VER}-docker-images-amd64.tar.gz`、解压至 `--no-same-owner -C /opt/linketic-docker`、子 shell `( set -euo pipefail ... )` 包裹防断连、`.env` 备份加 `-p` 与 `chmod 600` 并附 `docker-ctl.sh release-gate --mode installable --json`。
- **0ms 零闪烁登录态与公开运行元数据注入**：`internal/auth` 新增动态父域无令牌 UI 提示 Cookie `lk_logged_in`（`sharedHintCookieDomain` + 统一 9 处会话 Cookie 读写 + `HandleGetSession` 自愈）；`internal/staff` 在 `/brand-assets/bootstrap.js` 与 SSR 同步注入紧凑无注释 `window.__LINKETIC_META__`（19 项公开安全字段）；前端 `meta.ts` / `session.ts` / `BaseLayout.astro` / `SiteHeader.tsx` / `HomeComposer.tsx` 实现第 0 帧零访客闪烁且零 React Hydration `#418`。
- **运营后台 SVG Logo 预览与 SEO/GEO 标注优化**：`BrandAssetUploader.tsx` 为 Logo `<img>` 补充显式 `h-8 w-auto` 解决纯 `viewBox` SVG 在 flex 棋盘格塌缩为 `0×0`，补 `useEffect` 重置与失败重试；`SettingsExtendedPages.tsx` 与 `SeoGeoPreviewCard.tsx` 清晰标注「内置默认封面」/「自定义封面」并支持一键定位上传与「线上打开」4 项动态生成文件。
- **增值电信业务经营许可证（零迁移）**：复用 `general` JSONB 新增 `telecom_license`，`FooterConfig` 新增 `telecom_license_url`；前后台表单、`/api/v1/meta`、页脚预览与官网 `[data-footer-beian]` 全链路贯通，留空自动隐藏。
- **HTML 内联脚本卫生清理、品牌资源前缀与 CI 门禁**：官网静态资源前缀由 `/_astro/` 切换为 `/linketic/`（`apps/web/astro.config.mjs` 及三套 Caddy 网关模板同步兼容 `/linketic/*`）；清理 `BaseLayout.astro`、`apps/dashboard/index.html`、`apps/admin/index.html` 全部开发注释及硬编码 `.linketic.com`；新增 `tests/release/test_html_hygiene.mjs` 并接入 `.github/workflows/ci.yml`。
- **独立验收（`qa-v152` 裁决：`GO`，2026-12-30，提交 `2cbf500`，P0: 0 / P1: 0 / P2: 1 非阻断）**：
  - **层 1（隔离 PG16 / Redis7 / Mailpit `lk-v152-*`）**：`001`–`015` 迁移至 `v15`、`qa/db-smoke.sql`、双次幂等 `cmd/seed` 全过；`CGO_ENABLED=0 go test -p 1 -count=1 ./...` **32/32 含测试包 PASS、246 顶层 PASS / 0 FAIL / 1 SKIP**（含子测试 404/404，唯一 SKIP 为未缓存 ClickHouse 的 `TestConsumerRetainsOnClickHouseFailure`），`TestStaffMailHooksAndPolicyBroadcast` 10 封 Mailpit 实投 PASS；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 findings）、`frontend-lint.mjs`（158 文件零错误）、6 份 release 测试 **32/32 PASS**、3 份 TS 单测 **19/19 PASS**、`rights-inventory.py --archive` 双包 `11/11`；`linketic/linketic:1.5.2` 容器 `release-gate --root /app --deploy-mode docker --mode installable --json` exit `0` 纯 JSON、`production` exit `1`、`/app/static-src/web/linketic/` 就绪且零 `/_astro/`。
  - **层 2（Live `core-api` + Playwright E2E，亮/暗 × 1440/390）：25/25 PASS**（外加 `v123-fe-remediation` **14/14**、`v127-patch --all` 36 页 × 390/1440 全绿）：人工延迟 `/api/v1/auth/session` `1200ms` 时 frame-0 零访客按钮闪烁、`s.v152qa.test` 与自定义导航项首帧直出、React `#418 = 0`、登出/陈旧 `lk_logged_in` 自愈全过；纯 `viewBox` SVG Logo 在 4 处棋盘格均按 `120×32` 正常呈现；SEO/GEO 默认/自定义封面切换与 4 项动态生成「线上打开」全过；`telecom_license`（`京B2-20260001`）与跳转链接前后台与页脚贯通、清空隐藏；Live SSR 与三端 `dist/index.html` 零内联脚本注释、零硬编码域名、零 `/_astro/`，`/linketic/*.css` (4) 与 `/linketic/*.js` (92) 全 HTTP `200`；`POST /api/v1/staff/system/upgrade/check` 实测返回修正后的 `linketic-v...` 与子 shell 命令。非阻断 P2：`HomeFeatureDemos.tsx`/`ProductHeroDemo.tsx`/`ProductSandbox.tsx` 仍仅在 `useEffect` 读取 `getRuntimeConfig().shortHost`，留待后续批次对齐。临时 `lk-v152-*` 容器与网络已全部销毁，4 个 `openforum-*` 容器持续 healthy。

## 2026-12-30 · v1.5.1 R2 工程门禁修复、官网精修与更新日志重构（分支 `fix/v1.5.1-r2-engineering-and-web-polish`，Schema `v15`）

基于 `main`（`eeeaad7753da1ff0e404fd97de15da0d34a0cd4d`，Tag `v1.5.0`），`VERSION=1.5.1`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，零新增 Go/npm 依赖；`v1.5.0 / v1.4.0 / v1.3.3 / v1.3.2 → v1.5.1` 可保留数据平滑升级）。

- **Docker 发布门禁修复（Item 1）**：`cmd/linketic-cli/release_gate.go` 新增 `--deploy-mode docker|native`（支持从 `manifest.json` 自动识别，保持 `--json` stdout 纯合法 JSON 与 stderr 错误分离）；`ops/docker/Dockerfile` 拷贝 `product/plans.json` 并生成真实 `/app/manifest.json`；`ops/docker/base/docker-ctl.sh` 与 `scripts/build-docker-bundle.mjs` 补齐宿主机/容器职责分离与镜像冒烟门禁；同步更新相关站长文档。
- **官网跨标签页会话同步（Item 2）**：`apps/web/src/lib/session.ts` 重构为按 `appOrigin` 统一状态机，新增 `force` 穿透缓存、`reqSeq` 单调防覆盖、5xx/网络异常不固化访客状态、`250ms` 合并 `visibilitychange`/`focus`/`pageshow`/跨页脉冲刷新；联动 `BaseLayout.astro`、`HomeGoogleOneTap.tsx` 与 `SiteHeader.tsx`。
- **MFA 提醒按账号隔离（Item 3）**：新增 `apps/dashboard/src/lib/mfaNudge.ts` 按稳定 `user.id` 隔离键 `lk_mfa_nudge_dismissed_until:v2:${userId}`，忽略旧全局键并提供内存 `Map` 回退；接入 `DashboardShell.tsx`。
- **真实零依赖前端 AST Lint（Item 4）**：新增 `scripts/frontend-lint.mjs`（复用既有 `typescript@5.9.3` 与 `@astrojs/compiler@2.13.1`），替换全部 5 个工作区占位 `lint` 脚本，接入突变回归测试 `tests/release/test_frontend_lint.mjs` 与 CI。
- **更新日志历史恢复、分类与发版核验（Item 5）**：建立 `product/changelog/{releases,candidate}.json`（完整恢复 `v1.1.1`–`v1.5.0` 全部 23 个真实版本 / 66 条记录，去除幽灵 `v1.2.8`/`v1.0.0`，无 GitHub 仓库外链），新增 `scripts/{changelog-utils,validate-changelog,sync-changelog-release}.mjs`（含 `--verify-release` 与 `--promote` 候选转正）及 `tests/release/test_changelog.mjs`，重写 `changelog.astro` / `changelog.css`（分类筛选、关键词搜索、SVG 里程碑、无 JS 完整可读），接入 CI 与原生/Docker 发行构建门禁。
- **官网七页精修与定价页年付对齐（Item 6 & Item 7）**：`site.css` 启用 CSS Subgrid 修复定价页人民币年付按钮 `8px` 高低差至 `0.00px` 误差；全部 16 处裸 `max-width: XXch` 替换为 `min(100%, XXrem)`；优化 `[data-lk-reveal]` 防止首屏/快速滚动出现 `opacity: 0` 空白带；修复 `DynamicLinkDemo` QR 固定编码演示短链；重构产品/方案/开发者/帮助/定价/首页首屏与交互演示（新增 `ProductHeroDemo.tsx`、`DeveloperApiShowcase.tsx`、`TeamHandoverDemo.tsx`、`HelpSearch.tsx`）。
- **手册、合规清单与独立验收（`qa-v151` 裁决：`GO`，2026-12-30，修复提交 `69ac732`，P0: 0 / P1: 0 / P2: 1 非阻断）**：
  - 21/21 份 `docs/operator/*.md` 已通过 `build-operator-manual.mjs --sync-docs` 同步至 `V1.5.1 / Schema v15`（手册测试 `10/10 PASS`）；因 `Dockerfile` 与 5 个工作区 `package.json` 变动已于 Windows x64 重生 `compliance/`（锁文件零变更，`go version -m` `32/32` 零差异，`rights-inventory --archive` 双包 `11/11`），同步更新 `THIRD-PARTY-NOTICES.md`。
  - **层 1（隔离 PG16 / Redis7 / Mailpit）**：`001`–`015` 迁移至 `v15`、`qa/db-smoke.sql`、双次幂等 `cmd/seed` 全过；`CGO_ENABLED=0 go test -p 1 -count=1 ./...` **32/32 pkg PASS、243/243 tests PASS、0 FAIL、0 SKIP**，`TestM0ProductionGuard` **6/6 PASS**（注：本机 `D:\gcc\bin\gcc.exe` 为 32 位 MinGW，`-race` 由 GitHub Linux CI 执行）；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 findings）、`m0_contract_check.mjs`、`frontend-lint.mjs`（158 文件零错误）、TS 单测（`planIntent` 7 / `mfaNudge` 5 / `session` 5）、发行回归（`test_docker_release_gate` 5 / `test_frontend_lint` 8 / `test_changelog` 6 含 `--promote` / 手册 10）、`v123-fe-remediation.mjs`（14/14）、`v127-patch.mjs --all`（36 页 × 390/1440）全绿。
  - **层 2（隔离 Docker `lkv151` 生命周期）**：`linketic/linketic:1.5.1` `release-gate --root /app --deploy-mode docker --mode installable --json` exit `0` 纯 JSON `passed: true`、`production` exit `1` 阻断；缺 `manifest.json`/`product/plans.json` 篡改与 `--deploy-mode native` 均精确阻断；`1.5.0 → 1.5.1` 升级（自动备份、哨兵保留、`/api/v1/meta=1.5.1`、`docker-ctl.sh release-gate --json` 纯 JSON 与退出码一致、容器内 `/changelog/` 23 版本零幽灵零 GitHub 链接）及 `1.5.1 → 1.5.0` 回滚全过（ClickHouse/MinIO 本机未缓存，仅验证 `builtin-postgres,builtin-redis`）。
  - **层 3（Playwright 多浏览器实测）**：首轮捕获并修复 `QA-V151-P1-01`（`69ac732`：首页 `.dub-showcase-grid` 等 3 处窄屏 `1fr → minmax(0, 1fr)` 修复 `320px` 右边缘约 `60px` 裁切）；复验后 Chromium 192 矩阵（8 视口 × 双主题 × 12 路由）**192/192 PASS**、320px 双主题 24/24 PASS、定价页 **64/64 PASS（`maxDiff=0px`）**、真实 `core-api` 双标签页跨源会话同步 **PASS**、真实 `core-api` 双账号 MFA 提醒隔离 **PASS**、`/changelog/` 筛选/搜索/锚点/无 JS **PASS**、6 项核心演示 **6/6 PASS**、Firefox **8/8 PASS**、WebKit **8/8 PASS**。非阻断 P2：原生包内 24 个非脚本静态/文本文件保留 CRLF（`ops/*` 脚本/SQL 与 Docker 包均零 CRLF）。所有临时 `lk-v151-*`/`lkv151` 容器与卷已清理，4 个 `openforum-*` 容器持续 healthy。

## 2026-12-30 · v1.5.0 全宽认证页眉、官网 Google One Tap、全站代码高亮、智能二次核验与十大节日/动效重塑（分支 `feat/v1.5.0-ux-motion-festivals-auth-overhaul`，Schema `v15`）

基于 `main`（`ef5f7f65aa19637deb4a04ed11d750c51bd6a916`，Tag `v1.4.0`），`VERSION=1.5.0`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，`v1.4.0 / v1.3.3 / v1.3.2 → v1.5.0` 可保留数据平滑升级）。

- **全宽认证页眉与官网首页 Google One Tap 一键登录闭环**：
  - 将 `.lk-auth-header` 提升为 `.lk-auth-shell` 直属 100% 全宽通栏页眉，覆盖登录、注册、找回/重置密码、邮箱验证及所有后续步骤视图；人机验证上方升级为统一 `.lk-field-label-row`（`安全验证 *` + 状态提示），Turnstile 启用 `size: "flexible"`，hCaptcha 居中柔槽，极验 v4 严格保持 `diffW === 0` 与 `product: "popup"`。
  - 扩展 `SessionSyncCORS` 严格白名单 Credentials CORS 至 `/api/v1/auth/{session,bootstrap,social/start,google/credential}`（保留 `OriginCheck` + `CSRF` + `PreCookie` 并补齐单测）；官网首页挂载 `HomeGoogleOneTap`（支持即时刷态与 `#onetap=` URL fragment 接力登录页后续状态），登录页移除自动弹出 One Tap；运营后台 Google 配置区同时提供官网来源与控制台来源两个一键复制项。
- **零依赖全站代码语法高亮**：
  - 新增 `packages/ui/src/utils/syntaxHighlight.ts` 与 `<CodeBlock>` 组件（支持 `bash`/`curl`、`json`、`http`、`text`，内嵌 JSON 递归高亮与严格 XSS 转义）。
  - 官网 `developers.astro`、`docs.astro`、`solutions/developers.astro` 构建期静态高亮，控制台 `DevelopersPage.tsx` 接入 `<CodeBlock>`，彻底告别纯黑代码块。
- **智能 Step-Up 安全身份核验弹窗与 TOTP MFA 安全提醒体系**：
  - 后端与前端全部去除「近期身份再验证」机翻腔，统一润色为「安全身份核验」（保留 `step_up_required` 错误码）；`StepUpDialog` 按账号真实能力 4 场景自适应（未开 MFA 隐藏 TOTP 选项并温和引导开启；已开 MFA 渲染分段双选且默认动态口令；无密码无 MFA 引导前往安全页）。
  - 新增克制单行 `MfaSecurityNudge`（7 天可静默）、侧边栏「账号与安全」6px 琥珀提示点，以及 `SecurityPage` 顶部单层「账号安全体检」条与 `#mfa` 锚点定位。
- **已登录态全站 CTA 联动、10 大震撼级节日大舞台与官网大厂动效升维**：
  - 官网 `BaseLayout.astro`、`SiteHeader`、`HomeComposer`、`PricingCalculator` 与全部 10 个活动页接入 `useAuthSession` + `lk-auth-session-updated` 事件广播，已登录态绝不显示「登录控制台」/「免费注册」而直达工作空间/账单结算页。
  - 10 大节日活动页升级为 Full-Bleed 沉浸式饱和大舞台、双层翻牌倒计时、`立省 ¥XXX / $XX` 标牌、专属动态矢量景深（新春宫灯、元旦星爆、618 能量脉冲、国庆晨曦金光、双十一水印扫光、黑五奢华聚光、Cyber Monday 电路矩阵、圣诞极光飘雪、周年星耀、限时电影聚光）及 1:1 同步骨架屏。
  - 官网首页升级独立合成层极光动态光场、80ms 错峰入场、顶部 2px 阅读进度条、关键指标滚数、Spotlight 1px 光边、滑动胶囊切换及三大实时交互微演示（完整支持 `prefers-reduced-motion`）。
- **独立四层实测验收（`qa-v150` 裁决：`GO`，2026-12-30，提交 `959e22b`，P0: 0 / P1: 0 / P2: 0）**：
  - **层 1（隔离 PG 16 / Redis 7 / Mailpit，12/12 PASS，0 FAIL，0 SKIP）**：`001`–`015` 迁移至 `v15`、`qa/db-smoke.sql`、双次幂等 `cmd/seed`；改动 `.go` 文件 `gofmt -d` 洁净、`go vet ./...`、`go build ./...`；7 组重点 Go 单测与集成（`httpapi` 含 `TestSessionSyncCORSOneTapEndpoints`、`auth`、`staff`、`settings`、`billing`、`adapter/mail`、`messaging`，含 `TestMailTemplateQueueEvidence`）全 PASS；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 findings）、`rights-inventory.py`、`v123-fe-remediation.mjs`（14/14）、`v127-patch.mjs --all` 全 PASS；21/21 份 `docs/operator/*.md` 同步至 `V1.5.0 / Schema v15`，手册回归 `10/10 PASS`。
  - **层 2（真实 `core-api` + Playwright 实测，43/43 PASS，0 FAIL，0 SKIP）**：
    - 全宽认证页眉 & 验证码（8/8）：`/login`、`/register`、`/forgot-password` 在 1440px/390px 下 `.lk-auth-header` 全宽等于 `window.innerWidth`，登录页无自动 One Tap 锚点，Turnstile（`size=flexible`, `diffW=0px`）与 GeeTest v4（`product=popup`, `diffW=0px`）对齐。
    - 官网 Google One Tap 跨子域闭环（4/4）：4 端点 `OPTIONS` 预检回 `204` + 精确 `Allow-Origin` + `Allow-Credentials: true` 并拦截恶意 Origin；`#lk-web-onetap-anchor` `top=72px`，`complete` 即时刷新 `SiteHeader` 并弹轻提示条；`consent` 接力 `/login#onetap=` 清 hash 进入条款确认；已登录态不触发。
    - 全站代码语法高亮（4/4）：`/developers`（106 toks/8 色）、`/docs`（65 toks/5 色）、`/solutions/developers`（44 toks/8 色）、控制台 `/w/team-a/developers`（77 toks/7 色）底色 `rgb(13, 17, 23)`，复制均切「已复制 ✓」。
    - 已登录态 CTA 联动（7/7）：全部主按钮零「登录控制台/免费注册」并精准导向 `/w/team-a` 或 `/billing?promo=...`。
    - 智能 Step-Up & MFA 提醒（4/4）：未开 MFA 隐藏 TOTP 选项并显示 `MfaSecurityNudge`（7 天静默持久）与琥珀点；开通 TOTP 后提醒消失、重触发 Step-Up 呈现分段双选（默认 `动态口令（推荐）`）并完成核验。
    - 10 大节日大舞台 + 骨架屏（11/11）：全部 10 活动页 1440 亮/暗 + 390 零溢出零报错、4 翻牌 + 3 项立省标牌，对比度 `4.70`–`10.07`（全 `>= 4.5:1`）。
    - 官网动效与后台（5/5）：`.hero-ambient-layer`、阅读进度条、`[data-lk-reveal]`、`[data-lk-count]`（`5 GB / 100,000 字 / 60 块 / 1,095 天 / 3 年`）、三大交互演示、`/status` 8 张 `.gatus-card` 正常，全程 `pageErrors=0, consoleErrors=0`。39 张高清截图已核验（临时 `lk-v150-*` 全销毁，4 个 `openforum-*` 保持 healthy）。

## 2026-12-30 · v1.4.0 全局大厂级 UI/UX 重塑、0ms 零闪烁品牌加载与十大节日专场重构（分支 `feat/v1.4.0-flagship-ui-ux-overhaul`，Schema `v15`）

基于 `main`（`7e39f226b68ae2f55db070058a6136bc48a77d84`，Tag `v1.3.3`），`VERSION=1.4.0`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，`v1.3.3 / v1.3.2 → v1.4.0` 可保留数据平滑升级）。

- **0ms 零闪烁自定义 Logo（全端统一引导协议）**：
  - 后端：`internal/staff/brand_assets_handlers.go` 的 `HandlePublicBrandAsset` 新增 `slot == "bootstrap.js"`（GET/HEAD），同步写入 `window.__LINKETIC_BRAND__`、`localStorage("lk_brand_meta")`、按主题匹配 `data-has-brand-logo="1"`、预加载与 favicon；`internal/staff/seo_geo_public.go` `InjectSEOIntoHTML` 幂等注入 `<style data-lk-brand-noflash>` 与 `<script data-lk-brand-ssr>`。
  - 前端：`packages/ui`（`BrandAssetsContext` / `BrandMark`）与 `apps/{web,dashboard,admin}` 各自内置 `public/brand-assets/bootstrap.js` 兜底及首帧同步脚本，默认链条 `.lk-brand-fallback` 由 `html[data-has-brand-logo="1"]` 第 0 帧隐藏（`onError` 无痕回退），解决首屏与跨页切换闪烁问题。
- **10 大节日氛围专场、1:1 骨架屏与无套娃 `/status` 开放台账**：
  - 全面重做 10 套节日专场（元旦、春节、618、国庆节、双十一、黑色星期五、网络星期一、圣诞节、周年庆、限时特惠）：`PromoFestivalArtwork` 专属节气 SVG 矢量背景、高对比节日主按钮（WCAG AA `>= 4.5:1`）、44px 建筑倒计时条、连体 3 档价格矩阵与开放式双栏详情；同步升级 `internal/settings/promos.go`、`apps/web/src/lib/promos.ts` 与 `apps/admin/src/pages/PromosSettingsPage.tsx` 预设。
  - `PromoPageSkeleton` 改为 1:1 真实间距 Hero/倒计时/3 列矩阵/双栏骨架屏；`/status` 重构为单层开放式 48 柱真实心跳采样台账（保留 `.gatus-card`、`5 / 5`、`正常`、`状态暂不可用` E2E 契约）。
- **全局 UI/UX 去 AI 化、去「容器套容器」与 49 封商务信纸精修**：
  - 设计系统 5.0（`packages/ui/src/styles/{tokens,components}.css`）与分屏认证舞台（`AuthPages.tsx`，保留极验 v4 `diffW === 0` 与 Google One Tap）；官网 36 页视觉与文案全面升级（清晰锐利首屏 `<h1>`、双层画框交互体验盒、4 列建筑能力导轨）；客户控制台与运营后台全面拆除 `.dash-panel` / `.adm-panel` 多层套娃，切换为开放式 `.dash-toolbar`/`.adm-toolbar`、左右分栏 `.dash-split-section`/`.adm-split-section`、细线台账 `.dash-ledger`/`.adm-ledger`；49 套邮件模板与 `product/mail/layout.{html,txt}` 去 AI 化精修。
  - 全仓扫描确认面向用户文案零「你」（统一敬称「您」）、零尾随 `→`、仅 `.lk-skeleton::after` 流光层含 `will-change: transform`（零文字行/卡片悬浮模糊）；未触碰任何历史迁移 `001`–`015`、`go.mod`/`go.sum`/`pnpm-lock.yaml`/`package.json`/`contracts/openapi.yaml`/`ops/docker/Dockerfile`。
- **独立四层实测验收（`qa-v140` 两轮裁决：`GO`，2026-12-30，修复提交 `f996744`）**：
  - **层 1（隔离 PG 16 / Redis 7 / Mailpit，14 PASS / 0 FAIL / 0 SKIP）**：`001`–`015` 迁移至 `v15`、`qa/db-smoke.sql`、双次幂等 `cmd/seed`；`gofmt -d`（8 个改动 `.go` 文件 0 差异）、`go vet ./...`、`go build ./...`；5 组重点 Go 单测（`mail`/`settings`/`staff`/`billing`/`auth`，含 `bootstrap.js`、`InjectSEOIntoHTML` 与 49/49 Mailpit 实收邮件）；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 阻断）、`rights-inventory.py`、`v123-fe-remediation.mjs`（14/14）、`v127-patch.mjs --all` 全过；21 份 `docs/operator/*.md` 已同步至 `V1.4.0 / Schema v15`，手册回归 `10/10 PASS`。
  - **层 2 首轮审查（44 PASS / 2 FAIL P1 / 0 SKIP）与修复提交 `f996744`（6 文件 `+45/-53`）**：
    1. **P1-1 React Hydration `#418`（上传自定义 Logo 时触发）**：在 `packages/ui/src/components/BrandAssetsContext.tsx` 新增 `deferBootstrapToEffect` + `useIsomorphicLayoutEffect`，`apps/web/src/components/SiteHeader.tsx` 启用并移除旧清理 effect；移除 `apps/web/src/layouts/BaseLayout.astro` 改动 island DOM 的内联脚本，改为 `<head>` CSS `--lk-boot-logo-url` 背景兜底，兼顾 0ms 零闪烁与零水合告警。
    2. **P1-2 运营后台暗色邮件预览页脚白底**：在 `apps/admin/src/pages/SettingsContentPages.tsx` 为 `.lk-footer-wrap` 补齐暗色 `background-color: #0d0d10 !important` 与亮色 `#fafafa !important`。
    3. **P2-1 无 S3 下 `/status` 误报琥珀告警**：在 `apps/web/src/components/StatusBoard.tsx` 仅将已配置服务计入健康总数、平均延迟与顶栏整体状态。
    4. **P2-2 品牌资产槽位短哈希右侧微裁切**：在 `apps/admin/src/components/BrandAssetUploader.tsx` 补齐 `min-w-0`、`overflow-hidden pr-0.5` 与 `shrink-0 tabular-nums`。
  - **层 2 R2 复验（9 PASS / 0 FAIL / 0 SKIP → `GO`）**：人工延迟引导 API 1500ms 后实测官网 `/`、`/pricing`、`/status`、`/promo/spring-festival` 及 MPA 跳转 `/` → `/pricing` 均为 `pageErrors=0`（React `#418` = 0）、`data-has-brand-logo="1"`、`visibleFallbacks=0`、真实 `<img>`（`naturalWidth=160`）0ms 直出；暗色邮件预览页脚 `rgb(13, 13, 16)`（链接对比度 `13.13:1`、辅助字 `7.57:1`）；无 S3 下 `/status` 绿色「全部核心服务运行正常」（`5 / 5`）；三槽位哈希 `#6d0ff9a2` / `#2582709c` / `#c41341e2` 零裁切。41 张高清截图已核验；临时 `lk-v140-*` 容器与网络全部销毁，宿主机 4 个 `openforum-*` 容器持续 healthy。

## 2026-12-29 · v1.3.3 全局 UI/UX 去 AI 化重修、极验 v4 根治与 49 套邮件信纸重写（分支 `fix/v1.3.3-global-ui-ux-deai-and-captcha`，Schema `v15`）

基于 `main`（`374188d17acf48703ab6100fe8f7b1a4867aea08`，Tag `v1.3.2`），`VERSION=1.3.3`，PostgreSQL `ExpectedSchema=15`（无新增数据库迁移，`v1.3.2 → v1.3.3` 可保留数据平滑升级）。

- **Stage 1 四路真机审查（203 张截图）**：完成 `audit-web`（49 张）、`audit-dash`（42 张）、`audit-admin`（83 张）、`audit-mail`（29 张）独立审查，定位极验 v4 加载态/限宽/左偏弹窗、Google One Tap 遮挡右上角按钮、暗色 OG 棋盘格对比度、双 Logo 重叠及暗色 Logo 隐身、四端 AI 味文案与冗余动效等根因。
- **Stage 2 四路并行重修（已合入当前分支，零越界、全仓零「你」残留）**：
  - `polish-ui-dash`（`4bd5c25`，34 文件 `+842/-345`）：根治极验 v4（`onReady`/`onSuccess`/`onError` 在 `appendTo` 前注册、44px 细边框加载态、移除 300px 限宽改为 `nativeButton: { width: "100%", height: "44px" }` + 严格子选择器不污染弹窗滑块、`product: "popup"` + 居中遮罩）、Google One Tap 挂载 `#lk-google-onetap-anchor` 下移避让「免费注册」、三/四阶中性表面层级、`InlineCopyLink`/`Select compact`/`danger-ghost`/`:active scale(0.97)`、`PasswordStrengthMeter`/`QuotaBar`/`useFeedback`/账单收据 A4 打印及分析/域名/个人主页/工单精修。
  - `polish-web`（`0ade1ee`，28 文件 `+1017/-1645`）：落实 `WEB-01..17`（停用 `AmbientCanvas` 与 620ms 流光/阅读进度条/光标聚光灯、`help.astro` 升级 `0fr→1fr` 展开、10 大活动页去 AI 味并统一中性底、定价页去丝带光环并千分位格式化、页眉透明度特异性修复与暗色纯中性 Zinc/Graphite、首页工作台/动态演示/更新日志/客户状态页/开发者文档/法律中心/页脚精修）。
  - `polish-admin`（`b5347e4`，21 文件 `+903/-628`）：落实 `ADMIN-03..24`（暗色 OG 棋盘格对比度修复、极验摘要错配修复、邮件预览跟随主题与 `49 套` 兜底、去 AI 腔文案、10 套活动预设同步、`SettingsNavigationPage` 扁平化、36px `.adm-filter-bar`、`FlagsPage` Switch + 弹窗选填原因、恢复 `.adm-legal-preview ul/ol` 列表符号、三阶表面与弹窗 `scale(0.96)` 入场）。
  - `polish-mail-be`（`077cb6f`，11 文件 `+442/-253`）：落实 `MAIL-01..15`（移除 3px 彩条与 inline `<svg>`、接入 `{{category_label}}` 与 `BrandLogoDarkURL` 双模式切换防重叠/隐身、主按钮亮 `#1649c6` / 暗 `#2563eb` 与完整 `[data-ogsc]`、移动端全宽 48px、两行防断词页脚、49 套中文模板全量重写且变量 100% 保留、`settings_handlers.go` 20+ 拟真示例变量），同步 `internal/settings/promos.go` 10 套默认活动预设与 `product/legal/terms.md` 称谓统一。
- **独立四层实测验收（`qa-v133` 两轮验收裁决：`GO`，2026-12-29，提交 `c1e16af`）**：
  - **层 1（隔离 PG 16 / Redis 7 / Mailpit）**：`001`–`015` 迁移至 `v15`、`qa/db-smoke.sql`、双次幂等 `cmd/seed` 全过；`gofmt -d`（7 个改动 `.go` 文件 0 差异）、`go vet ./...`、`go build ./...`；5 组重点 Go 单测 **86 PASS / 0 FAIL / 0 SKIP**（含 `TestMailTemplateQueueEvidence` `49/49` 实收 Mailpit、`TestStaffMailHooksAndPolicyBroadcast` 14 条、`TestBillingMailHooksAndMailpit` 6 条）；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 阻断）、`rights-inventory.py`、五端全量 `typecheck`/`build`（36 页）、`v123-fe-remediation.mjs`（14/14）、`v127-patch.mjs --all`（36 页 × 390/1440）全绿。
  - **层 2（真实 `core-api` + Playwright 硬断言与截图，182 PASS / 0 自动化 FAIL）**：GeeTest v4（23/23：44px 细边框加载态、四组等宽 `diffW=0/diffLeft=0/diffRight=0/btnH=44px`、`product="popup"`、回调顺序 `["onReady","onSuccess","onError","appendTo"]`、滑块手柄 `52×42px` 未被拉宽；注：使用完整仿真 `gt4.js` v4.2.1 官方 DOM 路由拦截）、Google One Tap（1440 `top=68px` / 390 `top=64px` 零重叠）、官网 9 核心页（`/pricing` `¥1,238.40` 千分位、`/promo/black-friday` 亮色浅灰底、`/abuse` 暗色对比度 `16.26:1`/`6.62:1`）、控制台全页（含暗色发票打印白底深字）、后台全页（`/settings/seo` 暗色 OG 棋盘格 `7.27:1`/`6.37:1`、`/settings/captcha` 摘要精确、`/flags` Switch）、49 封 Mailpit 实收邮件与自定义双 Logo 渲染（亮 CTA `7.49:1` / 暗 CTA `5.17:1` / 390 满宽 `324/324px` / 零「你」残留）。
  - **P1 阻断修复与复验（`c1e16af`，8/8 PASS → `GO`）**：首轮 `qa-v133` 捕获后台 `/settings/mail-templates` 预览器未同步双 Logo 暗色 CSS 与未订阅顶栏主题变更；补导出 `readDocumentTheme`/`subscribeDocumentTheme` 并同步 `SettingsContentPages.tsx` `themeOverrideCss` 后复验全部 8/8 通过（`#1649c6`/`#2563eb`、`.lk-logo-light`/`.lk-logo-dark`/`.lk-logo-light-only`、顶栏双向联动、`pageerror=0`/`console.error=0`）。临时 `lk-v133-*` 容器/网络全部销毁，8 个 `openforum-*` 容器持续完好。
  - **非阻断观察（P2，留待后续评估）**：`packages/ui/src/styles/tokens.css` 暗色 `--brand: #3b82f6` 作白字主按钮底色时对比度为 `3.68:1`（同时作暗色链接色，本批未调整）。

## 2026-12-29 · v1.3.2 极验滑块变形与全站 P0/P1/P2 35 项缺陷根治（分支 `fix/v1.3.2-audit-remediation`，Schema `v15`）

基于 `main`（`b33e62f4d6c0476fe1b88f9f877b93543e8f151b`，Tag `v1.3.1`），`VERSION=1.3.2`，PostgreSQL `ExpectedSchema=15`（新增前向增量迁移 `015_refund_destination_and_idempotency.sql`，绝不修改 `001`–`014` 历史迁移）。

- **安全验证与登录全打通**：
  - 彻底移除 `packages/ui/src/styles/components.css` 对 `.geetest_btn` 等极验内部弹层的 `width: 100% !important` 强拉覆盖，改为外层居中 + `nativeButton` 精确像素宽（240–300px）并监听 `onReady` 超时兜底。
  - `CaptchaWidget` 请求 `/captcha/config` 自动附加 `?scene=` 且不再被 `data.enabled === false` 短路（关闭登录验证不影响注册/找回密码）；脚本失败移除 `<script>` 修复重试卡死；完善 5 引擎主题/保鲜/窄屏/错误提示与 reCAPTCHA v3 `action` 校验及可信 IP 透传。
  - 修复运营后台退出登录后 CSRF 死锁（后端 `HandleLogout` 轮换下发新匿名 CSRF，前端 `ensureStaffCsrf` 异步兜底且登录页等 `loading === false`）。
- **资金账务与数据库契约根治（迁移 `015`）**：
  - `refunds` 新增 `destination` 与 `idempotency_key` 唯一索引，`billing_checkout_sessions` 新增 `invoice_id`；`HandleRefundInvoice` 修复 `user_credits → credit_accounts` 表名错误、改 `pending → superseded` 防已退翻倍、仅 Stripe 渠道调 `StripeRefund`、全额退款精准按 `source_key` 撤权、退回余额不附发原路退回邮件。
  - 修复支付回调状态机 3 处漏洞（防取消退余额后白嫖、防换单脱离原账单、防余额秒结/标付后双发权益）与无绑定套餐 `manual` 账单防误降级；统一 `benefits.mode = "prepaid"` 与 `plan_tier` 契约；补齐余额抵扣显式传参、部分抵扣实付差额、Step-Up 异常恢复、微信扫码自动轮询与暗色收据打印变量。
- **后台/开关/探针/官网对齐**：
  - 修复 `/settings/plans` 白名单保存（去 `version`/`updated_at`）、`/settings/promos` 预览/复制链接改读 `runtime.webOrigin` 与保留 `theme` 及保留反馈提示；补齐 5 项功能开关后端强制守卫与缓存失效；升级客户列表/360° 真实统计与账单/开关游标分页；修正 RBAC 显隐与审计标签。
  - Docker `worker` 透传 `STATUS_PROBE_API_URL`/`EDGE_URL`、探针公网脱敏与环境变量回退、后台健康卡读取真实目标计数；官网修复 10 个活动页 `plan.limits` 真实配额渲染、失败重试态、状态页有效平均延迟与黑五浅色对比度/副按钮悬停。
- **独立四层实测验收（`qa-v132` 裁决：`GO`，2026-12-29，提交 `cd8abd8`）**：
  - **层 1（隔离 PG 16 / Redis 7 / Mailpit）**：完成 `001`–`015` 迁移（核验 `refunds.destination` CHECK、`idempotency_key`、`uq_refunds_idempotency_key`、`billing_checkout_sessions.invoice_id`）、`qa/db-smoke.sql`、双次幂等 `cmd/seed`；34 个改动 `.go` 文件 `gofmt -d` 0 差异、`go vet ./...`、`go build ./...`、10 个后端包测试全通过（`billing`/`moderation` 首轮因 UUIDv7 前缀冲突复跑通过）；`qa/validate.py`（248 ops / 49 中文邮件）、`route_parity_check.mjs`（242/242）、`m0_static_audit.mjs`（0 阻断）、三端 `typecheck`/`build`（36 页）、`v123-fe-remediation.mjs`（14/14）、`v127-patch.mjs --all`（36 页 390/1440）全通过。
  - **层 2（真实 `core-api` + Playwright 17 项实测）**：GeeTest v4 四组（控制台/后台 × 1440/390）硬断言 `btnW=54px`、`widgetW=260px`、`overflowX=false`；关闭 `enable_login` 下 `/register` 与 `/forgot-password` 带 `?scene=` 正常渲染；脚本 abort 重试自动清理旧节点恢复；后台退出 → 不刷新重登（`logout=200/captchaAfter=200/relogin=200/csrf403s=0`）；`/settings/plans` 保存计费配置 `200`；`/settings/promos` 保存后 `theme` 非空且预览/复制指向官网域；`/users` 列表与 360° 真实统计及空间字段；`/invoices` `due_days` 上限 90；`/overview` 探针 `4 / 8` 与 Outbox 积压告警；控制台 `?promo=...&period=year&currency=USD` 预填、未勾抵扣显式传 `use_credit: false`、部分抵扣显实付差额；收据 `qty=3` 正确且暗色打印深字白底；黑五浅色 `.promo-save-pill` 对比度 `5.04`、专场配额 4 行非空、状态页未配置显 `—`。
  - **收口 3 项非阻断 P2**：更新 `compliance/inventory.json` 中 `docker-compose.base.yml` LF 哈希并通过 `rights-inventory.py`；两处测试邮箱后缀改为 UUID 后 16 位避免前缀冲突；移除后台登录页第三方验证码加载完成即预置红字提示。临时 `lk-v132-*` 容器/网络已清理，4 个 `openforum-*` 持续 `healthy`。

## 2026-12-29 · v1.3.1 单活动直达链接、10 大专属视觉活动页与 5 项重大账务安全修复（分支 `fix/v1.3.1-promo-direct-and-festive-design`，Schema `v14`）

基于 `main`（`e4f71d9708c67d62ca40803b1c8d8f0043deaff1`，Tag `v1.3.0`），`VERSION=1.3.1`，PostgreSQL `ExpectedSchema=14`（无新增数据库迁移，`v1.3.0 → v1.3.1` 无需停机迁库）。

- **单活动直达逻辑（移除公开看板 `/promo`）**：移除 `apps/web/src/pages/promo/index.astro`（`/promo` 返回 `404`），10 个 `/promo/<slug>` 设置 `noIndex={true}` 且面包屑改为「首页 → 当前活动」；`GET /api/v1/promos` 仅返回 `active == true` 的活动（全关时返空数组）；`GET /api/v1/promos/{slug}` 未开启时脱敏，不泄露折扣、价格覆盖与未公开文案；后台关闭活动保存时自动移除其在官网页眉中的直达链接并记录审计；未开启活动尝试加入页眉直达导航返回 `409 promo_not_enabled`。
- **10 大专属氛围活动页（9 节日 + 1 通用临时专场 `special`）**：覆盖元旦、春节、618、国庆节、双十一、黑色星期五、网络星期一、圣诞节、周年庆及预留的「限时专场」（`/promo/special`，珍珠香槟金与深邃皇家蓝双主题，同心星环几何 SVG 底纹）；后台「营销活动」升级为 5×2 整齐网格，修正 `/promo/<slug>` 直达链接说明并新增与按钮像素齐平的「页眉入口显示文案」输入框。
- **5 项重大资金与账务安全修复**：
  1. **退款去向与上限护栏（`HandleRefundInvoice` & `InvoicesAdminPage.tsx`）**：充值账单禁「退回账户余额」防重复入账，原路退回充值账单须校验余额充足并在锁内以 `admin_deduct` 同步扣回；全余额支付账单禁原路退回外部渠道；混合支付按 `credit_ledger` 精确区分外部实付可退上限与总上限；全额退款仅在 `invoice_type == 'plan'` 时收回付费权益。
  2. **后台账单动作幂等与状态联动（`HandleActInvoice`）**：`waive` 幂等释放 `credit_applied_minor`（`void_release`）并关闭待付会话；`mark_paid` 按 `max(0, amount - creditApplied)` 记录现金实付、幂等防重复充值入账并标记会话完成；`cancel` 幂等释放预扣余额并关闭会话。
  3. **并发余额抵扣防超扣（`HandlePayInvoice`）**：事务锁内校验 `curApplied + partialApply <= curAmt`，并为审计 `RequestID` 补齐非空回退。
  4. **迟到回调安全处理（`native_callbacks.go`）**：`waived` 状态跳过自动履行防止重复开权益；`cancelled` 账单收到真实迟到支付后晋升为 `paid` 并记录 `late_payment_after_cancel: true` 审计事实。
  5. **未开启活动禁止挂页眉（`HandleTogglePromoHeaderNav`）**：服务端拦截返回 `409 promo_not_enabled`，后台按钮同步禁用未开启活动的「一键加入官网页眉导航」。
- **本地验证**：改动 Go 文件 `gofmt -d` 0 差异、`go vet ./...`、`go build ./...`、`internal/settings`/`internal/billing`/`internal/staff` 单测全过；三端 `typecheck`/`build`（36 个静态页，`promo/index.html` 不存在、10 个 `/promo/<slug>/index.html` 全存在）；`node tests/e2e/v127-patch.mjs --all` 与契约/安全/手册/权利清单门禁全过；Playwright 补充 `/promo/special`（明/暗/移动）与 5×2 后台活动网格截图目视复核通过。

## 2026-12-29 · v1.3.0 WHMCS 商业计费闭环、客户 360°、9 大节日活动与客户视角状态页（已合并发版）

基于 `main`（`aee90ddc2b7a0a7d048afd467fb10c9eb54acf35`，Tag `v1.2.7`），本地分支 `feat/v1.3.0-whmcs-billing-promos-status`，`VERSION=1.3.0`，PostgreSQL `ExpectedSchema=14`（增量迁移 `014_whmcs_billing_credits_promos_probes.sql`，保留 `001`–`013` 历史不动）。

- **WHMCS 账单、收据与双币余额闭环**：下单先建 `unpaid` 账单（连续编号只增不减、可自定义前缀格式），支持用户级独立 `CNY`/`USD` 余额账本（充值、结账抵扣、作废幂等释放、退款退回余额）；修复单次预付方案误显示「期末取消续费」；新增可打印客户账单收据页 `/w/$slug/billing/invoices/$id`；修复后台 `parseInvoiceItems` 对 `billing.InvoiceItem` JSON（`tier`/`qty`/`unit_minor`）的兼容，确保管理员豁免/手动入账可正常开通或顺延客户结账套餐。
- **后台客户 360°、发票管理、计费配置与 9 大真实功能开关**：客户管理页升级 4 标签 360° 档案（支持余额调账、手动指派套餐、自定义空间 slug）；发票管理页支持手工开单、免单（仅 super_admin）、标记已付、作废、重发邮件及按元/美元退款（原路或退回余额）；套餐与定价支持 `CNY`/`USD` 汇率、动态年付折扣、账单前缀/起始号、个人空间前缀、外部状态页 URL；功能开关预置 9 个真实分组开关并接入服务端校验。
- **49 套简体中文邮件模板全部闭环（48 已触发 + 1 人工广播 `policy` + 0 未来功能）**：新增 `invoice_created`、`invoice_payment_reminder`、`invoice_overdue`、`invoice_cancelled`、`invoice_waived`、`credit_adjusted`、`plan_assigned` 全部接入真实业务与 `InvoiceLifecycleWorker` 巡检调用点，`qa/audit/mail-template-matrix.md` 与 `TestMailTemplateQueueEvidence` 同步升级。
- **9 大年度节日活动页（含补充「国庆节 `national-day`」）**：`new-year`、`spring-festival`、`618`、`national-day`、`double-11`、`black-friday`、`cyber-monday`、`christmas`、`anniversary`，全部默认关闭；统一前后端 `discount_pct` 语义（折后占比 10–100%，如 80 表示 8 折省 20%）、统一 `system_settings[promo_campaigns]` 读写双兼容数组/包装对象格式，由 `settings.DefaultPromoCampaigns()` 单一源派生，支持后台一键加入官网页眉导航。
- **Gatus 风格客户视角服务状态页与居中人机验证**：`StatusProbeWorker` 真实探测写入 `status_probe_samples`；公开 `/status` 展示客户视角核心服务与官方分发域名心跳柱状条（零内部 DB/Redis/MinIO/Outbox 泄露，零伪造绿柱/SLA），内部设施健康卡收口至运营后台总览；`CaptchaWidget` 与极验按钮居中适配桌面与移动端。
- **契约与手册同步**：`contracts/openapi.yaml` 扩至 248 operations（242/242 V1 匹配，0 `locale`）；21 份 `docs/operator/*.md` 及 4 份离线 HTML 手册同步至 `V1.3.0 / Schema v14`。
- **本地隔离验收（独立 QA `qa-v130` 第 2 轮裁决：`GO`，2026-12-29，提交 `c1cfd8d`）**：
  - 隔离 PG 16 / Redis 7 / Mailpit 完成 `001`–`014` 迁移、`qa/db-smoke.sql`、双次 `cmd/seed` 与 4 个 Go 二进制构建（全退出 0）。
  - `go test -count=1 -v ./internal/billing ./internal/staff ./internal/settings ./internal/messaging`：**68/68 PASS，0 FAIL，0 SKIP**（含 `TestMailTemplateQueueEvidence` 48+1+0 与 49 封 Mailpit 投递、`TestP0_03_And_P0_04_StripeCheckoutWebhookAndRefund`、`TestNativePaymentsIntegrationFlow`）；`-tags=integration` 5/5 PASS。
  - 首轮 6 项 P0/P1 修复全部经真实后端 + Playwright 复验通过（0 `pageerror` / 0 `console.error` / 0 横向溢出）：`/settings/promos` 真实 UI 保存 `national-day` 返 200 并持久化、`internal/billing` 结账/退款转绿、客户 360° 余额显示 `¥50.00 · $10.00`、官网 `/promo` 3×3 整齐网格（含「国庆黄金周」）、`/status` 域名状态徽标与心跳柱严格一致（零内部设施泄露）、后台 `/users` 与 `/invoices` 1440×900 全列可见零裁切。
  - 既有回归：`tests/e2e/v123-fe-remediation.mjs` **14/14 PASS**；`tests/e2e/v127-patch.mjs --all` **PASS**（390/1440 全 36 页 0 溢出 0 异常）。
  - 隔离临时容器 `lk-v130-*` 已全部清理，原有 4 个 `openforum-*` 容器保持 `healthy`。
- **已发布**：PR #21 已合并入 `main`（`e4f71d9708c67d62ca40803b1c8d8f0043deaff1`），PR CI `52384785866` 与 `main` CI `52385221044` 均 3/3 pass，Release `v1.3.0` 已发布，非 `main` 分支已清理。

## 2026-12-28 · v1.2.7 合并交付候选 R2

本地追加六份权利说明、逐版本依赖清单、仓库外保全与恢复核对工具，接入原生包和 Docker 编排及镜像构建。无业务代码或迁移追加改动。项目保持现有可见性。商标、登记及商业授权由站长处理。

- python scripts/rights-inventory.py 通过，重复生成后清单一致。初次检测发现 Dockerfile 已变化，复核新增随附文件后更新清单。32 个 Go 模块，601 个锁定 npm 包版本；其中 129 个未取样，13 个安装项未取到独立文本。仍须核对实际分发物、运行时与系统镜像。
- python scripts/rights-evidence.py 已在基线 c9128de 验证 Git 对象恢复与标签核对。完整快照为私有材料，不随包分发。见 docs/rights-workflow.md。发布后在站长设备再次执行。
- 待 Windows、真实 Docker 及远端发布流程复验。不得将清单通过解释为商业分发审批。

## 2026-12-28 · v1.2.7 本地补丁候选

基于 main 的 c9128de。未推送、未发布，未改数据库迁移或历史法律文件。更新部署时需同时更新官网、控制台、运营后台、后端与 product/legal。已有自定义文档请逐份对比，核实退款期限和条件，审定后另发新版本，禁止自动群发。

- 修正邮箱已验证但原注册页误报过期的问题。保持刷新函数稳定，会话临时不可读时重试，不重复消费成功的验证凭据。
- 法律预览与发布共用服务端变量和文档版本。允许保存含示例邮箱的草稿，拦截正式发布，标注旧快照问题。修订条款、数据处理、服务等级和退款模板。配置读取出错时中止发布和工单巡检。
- 状态汇总与明细按同一数据源显示，移除固定延迟和额外行。补齐更新日志、升级与回退说明。Schema 仍为 v13。
- 本地 Go 1.24.11，pnpm 10.7.1。隔离 PostgreSQL、Redis、Mailpit 同环境完成迁移、冒烟和重复种子导入。go vet ./...、go build ./...、go test -race -count=1 -v ./... 通过，32 包、209 个顶级测试、326 条通过记录（含子测试），零跳过。M0 生产配置保护及 M0–M2 指定集成共 24 条通过记录。
- qa/validate.py、路由 225/225、静态审查（0 阻断、20 条 FIXTURE_REF 人工复核）、升级沙箱、离线手册、Docker 编排包生成通过。三端 lint、类型检查、构建通过。Node 17 项、原前端回归 14 项通过。新增 node tests/e2e/v127-patch.mjs --all 使用本地构建及合成响应，覆盖激活重试、法律编辑器、状态页与两种宽度的官网页面。
- 初次独立连接临时数据库失败，已改在同一隔离环境重跑。首次退款变量清单校验失败已补齐。构建工具遥测请求被拦截，后续离线验证使用本地静态文件。后续构建设 ASTRO_TELEMETRY_DISABLED=1。
- 待正式流水线、Docker 实机及真实第三方联调。发布前依正式 main 重新制品并核验，禁止直接拿源码补丁覆盖站点。

> **历史记录（2026-12-28，v1.2.6 正式版发布流水线，分支 `feat/v1.2.6-upgrade-rbac-footer-qr`，`ExpectedSchema=13`）**：基于 `main`（`b370cf08289fe3f748a57a9794a468310a4910bf`，Tag `v1.2.5`）完成全部 6 项用户确认需求并经独立验证者 `qa-v126` 两轮实机 Playwright 验收裁决 **GO**（36 个 Go 文件 0 真实 `gofmt` 差异、0 `pageerror`、0 未解释 `console.error`、`admin-general-super-r2` `topDelta=0`、`admin-navigation-qr-r2` `img/btn/input topDelta=0`）：1）**Docker GitHub Release 新版本检测 + 一键保留数据升级命令**（不挂载 `docker.sock`，默认直连 `Techshrr/Linketic` Releases，宝塔/1Panel/Linux 三标签命令卡）；2）**超管可调分级后台会话离线时长 + RBAC 严格分离**（`60/30/8` 默认可配，收紧 `PUT /api/v1/staff/captcha` 仅超管可写并补前端 `canEdit`，`rbac_separation_test.go` 覆盖 5 类员工 × 15 个超管写接口全 `403`）；3）**页脚 0/1/2 自适应二维码预留位**（迁移 `012_footer_qr_brand_assets.sql`，后台上传/预览/移除，官网 0 隐藏零占位 / 1 单码均衡 / 2 双码并排 + 白底护扫码 + 坏图降级）；4）**工单客户未回复提醒 + 到期自动关闭 + 后台可配置 + 42 套邮件模板**（迁移 `013_ticket_auto_close_lifecycle.sql`，`TicketLifecycleWorker` 每分钟巡检，新增 `ticket_reply_reminder`/`ticket_auto_closed` 模板，隔离 PG 16 + Mailpit 129/129 全过）；5）**跨设备邮件激活自动同步 + 刷新不丢等待页**（`watch_token` + 防邮箱枚举 `decoy` + `POST /api/v1/auth/email/verify-status` 单次消费 + `sessionStorage` + `BroadcastChannel`）；6）**RFC 8058 一键退订邮件 + 页脚退订链接 + 公开退订确认页**（`POST /api/v1/mail/unsubscribe`，5 类可选偏好，挂载不自动退订防扫描器误触发，严格保护安全/核心账单邮件）。契约 231 ops / 225 V1 匹配 / 0 缺失；正在同步 `VERSION=1.2.6`、21 份站长手册并推进 PR → CI → 合并清理非 `main` 分支 → Release `v1.2.6`。

> **历史记录（2026-12-28，v1.2.5 正式版已发布，PR #18 / `main` @ `b370cf08289fe3f748a57a9794a468310a4910bf`）**：PR #18 CI（`52235897879`）与 `main` CI（`52236248334`）双 3/3 通过，已发布 Release `v1.2.5`（含原生包、Docker 三路线编排包、镜像归档、离线手册与统一 `SHA256SUMS`），非 `main` 分支已全量清理。

> **历史记录（2026-12-28，PR #17 `5b39bcb` 审阅补修 R1–R6 闭环，`fix/v1.2.3-review-remediation` 分支 / 候选 `v1.2.4` @ `80d9395`）**：已按《Linketic-PR17-5b39bcb-审阅与补修验收单》严格限定修复 **R1–R6** 并经独立验证者 `qa-pr17-r1-r6` 使用新打包三套部署包、新中文离线 HTML、新原生包与真实隔离 Docker + PG 验收 **8/8 PASS（GO，零阻断）**：1）**R1（`27104db`）**：`upgrade --external-backup` 目标解析 fail-closed，`builtin`/`external` 均强核对 `mode`/`database`/`source_host`/`source_port`（新增 `--allow-source <host:port>` / `ALLOW_BACKUP_SOURCE` 与 `ALLOW_BACKUP_SOURCE_MISMATCH=YES`）；2）**R2（`27104db`）**：`check_rollback_compatibility` 改为严格有方向判断（`0→10`/`9→10` 拒并提示 `upgrade`，`10→10`/`10→9` 放行，`11→10` 拒并提示人工恢复）；3）**R3（`27104db`）**：`restart` 永久禁改 `.env`（含 `ALLOW_GATEWAY_MODE_SWITCH=YES`），`up`/`apply-domain` 切换失败自动还原 `.env`；4）**R4（`27104db`/`f6b138c`）**：保留冲突保护并窄范围支持旧版运行态 TLS + `USE_GATEWAY=1` 对齐，手册补齐 5 步对齐指南；5）**R5（`f6b138c`）**：移除 `build-operator-manual.mjs` 无差别替换 `1.1.9` 的正则，第 5.3 节精确保留 `1.2.3`/`1.2.2`（`1.2.4`/`1.2.5`/`1.2.6`/`9.9.9` 全过）；6）**R6（`27104db`/`f6b138c`）**：新增 `docker-ctl.sh check-empty-db` 与 `restore --require-empty`，第 11 章拆明三路线显式 `-f` + `-p` 命令并实跑通过。全量复跑：Docker **19/19**（内部 16/16 + 10/10 + 8/8）、手册 **10/10**、`planIntent` **7/7**、前端 Playwright **14/14**、`route_parity`/`m0_static_audit` PASS；隔离 `1.2.2 → 1.2.4 → 1.2.2` TLS 闭环与 `backup → verify → check-empty-db → restore --require-empty` 全通过。详情见 [v123-review-remediation-report.md](qa/audit/v123-review-remediation-report.md) 第七节。

> **历史记录（2026-12-28，`v1.2.3` 复查整改 A1–A4、B1–B3 + 全站 1:1 骨架屏重做 + 长期分支规则固化，候选版 `1.2.4` / `fix/v1.2.3-review-remediation` 分支）**：基于 `main`（`d21700756f1b39d0a45f741b0b931e506877538f`，Tag `v1.2.3`）完成全部 7 项复查单问题、全站 1:1 Inset Panel 骨架屏重做及长期分支规则固化，并经独立验证者 `qa-release-v124` 使用新构建 `1.2.4` 候选包与真实隔离容器/Chromium 验收 **8/8 PASS（结论 GO，零阻断）**：1）**A1–A3 & B1 Docker 运维安全（`ed5a2e8`）**：`verify_backup_artifact` 统一强校验 `.meta.json` SHA-256/必填字段/库名/模式与无清单三分支（三路线真 PG 调包零写入）；`GATEWAY_MODE=tls` 持久化 `.env`（`0600`）与冲突拦截（清空 `USE_GATEWAY` 后 `apply-domain`/`upgrade`/`rollback` 自动保留 `80/443`）；`semver_lt` + `check_rollback_compatibility` + 旧版 `<1.2.3` TLS 4 项严格兼容探针（真镜像 `1.2.2 → 1.2.4 → 1.2.1 → 1.2.4 → 1.2.2` 与 `goose_db_version=12` 超窗阻断闭环，零 `-k`）；同目录 `mktemp` + 硬链接原子发布（真 PG 同秒连续/并行零破坏）；`test_docker_ctl_02_03_04.mjs`（16/16）+ `test_docker_ctl_a1_a2_a3_b1.mjs`（10/10）全绿（**11/11 pass**）；2）**A4、B2 与全站 1:1 骨架屏重做（`948792f`）**：`BillingPage` 拆分 `checkoutSession`/`portalLink`/`receiptLink`、实时报价卡、Step-Up 改参清理与乱序响应丢弃；统一 `resolvePostAuthDestination` 覆盖 `/login`/`/register`/回调/`/`；按真实 Inset Panel 重构 8 变体 `PageSkeleton` 与 `KpiStripSkeleton`（4/5 列）、`AnalyticsStageSkeleton`、`BillingPageSkeleton`；`planIntent.test.ts` **7/7 PASS**，`tests/e2e/v123-fe-remediation.mjs` **14/14 PASS**（含 390×844 禁存储与 8 张桌面/平板/移动明暗对比截图）；3）**B3、手册动态同步与长期分支规则（`4ef8e34` + `scripts/build-operator-manual.mjs` 第 173 行收紧）**：彻底拆分第 11 章原生 A / Docker 内置 B / Docker 外接 C 三路线，新增 `v1.2.3` 升级/回退专节，修复 `--schema 11/12` 误改历史起点 `v1.2.3` 范围正则，将长期分支规则写入 `AGENTS.md`/`docs/02-delivery.md`/`docs/25-release.md`/`docs/operator/go-live-checklist.md`；`test_operator_manual_01.mjs` + `test_operator_manual_b3_sync.mjs` **8/8 PASS**；4）**发行候选包与 CI 加固**：同步 `VERSION=1.2.4`、`ExpectedSchema=10`，补 `.gitattributes` `.env.*.example` LF 护栏与 CI 持续回归；原生包重打（`-IncludeStatic -IncludeManual`，173 条目，SHA256 `4300d86337f8ce66579375b054f12e45cf9c37cd95d1b270f7fa0174851a9956`）与 Docker 发行包/镜像 `linketic/linketic:1.2.4` 均经复验 PASS。详细证据见 [v123-review-remediation-report.md](qa/audit/v123-review-remediation-report.md)。

> **历史记录（2026-12-28，`v1.2.3` 正式版发布准备：基于 `v1.2.2` 复查整改 01–07 与实机反馈 U01–U04 闭环，PR #16 / `fix/v1.2.2-review-remediation` 分支）**：基于 `main`（`ca80777`，Tag `v1.2.2`）完成全部 7 项复查单问题与 4 项实机反馈修复，并经独立验证者 `qa-release-v123` 使用新构建候选包（`commit=cd8acaa`，Schema `v10`）全量验收通过（**0 FAIL**）：1）**增量迁移与契约（`9f89272`/`a82afc0`/`9a90bfb`）**：新增 `db/postgres/010_export_cleanup_and_plan_intents.sql`（`privacy_exports` 清理退避/租约字段与 `plan_intents` 表，外键指向 `plan_versions(id)`），`ExpectedSchema=10`，同步 `openapi.yaml`/`operations.csv`/`RegisterInput.json`/`schema.d.ts`（`route_parity_check` V1 218/218）；2）**01 正式手册单一真相源（`6aeca24`）**：新建 `scripts/release-manifest.mjs`，同步 21 份 `docs/operator/*.md` 至 `V1.2.2` / `Schema v10`（`.gitattributes` 锁定 LF），`test_operator_manual_01.mjs` **4/4 PASS**（含 3 路线空目录演练与 `--version 9.9.9 --schema 12` 动态生成）；3）**02/03/04 Docker 网关/数据库/超时（`da515c9`）**：`Caddyfile.tls.tmpl` 与 `docker-compose.gateway.yml` 探针、`docker-ctl.sh` `wait_stack_ready()` TLS SNI 严格校验（零 `18088` 回退）、`resolve_effective_db_target()` 双库共存/冲突脱敏/外部恢复拒绝、`wait_init_ok()` 截止时间守护，`test_docker_ctl_02_03_04.mjs` **16/16 PASS**（含双隔离临时 PG 容器 + 第 3 空白库恢复）；4）**05 跨站套餐引用（`27f333f`/`c0f323a`/`cd8acaa`）**：实现 `POST /api/v1/plan-intents`、`GET /api/v1/plan-intents/{token}`、注册验证邮件透传、官网真实失败提示与禁用存储容错（含修复独立 QA 捕获的 `planIntent.ts` 存储 getter `SecurityError` 崩溃），隔离 PG 与 Chromium 双存储禁用实测全 PASS；5）**06/07 导出清理（`f5afe43`）**：严格 `(storage_backend, storage_bucket)` 归属校验 + `FOR UPDATE OF e SKIP LOCKED` 退避认领防前 50 条卡死，隔离 PG 16 真库全 PASS；6）**U01–U04 前端修复（`0d3d88e`）**：修复 768px 平板侧栏单字截断、补 `/w/$slug` 工作空间概览路由、已登录 404 不显「前往登录」、顶栏「退出」防裁切、切页回访滚轮锁定根治（`.dash-panel-frame` `overflow-x: clip` + `ConfirmDialog` 引用计数 + `GlobeTrafficMap`/`DashboardShell` `visibilitychange` 清理），Chromium 截图复验全 PASS（本站 `consoleErrors=0`/`pageErrors=0`）。详细证据见 [v122-review-remediation-report.md](qa/audit/v122-review-remediation-report.md)。

> **历史记录（2026-12-28，`v1.2.2` 全站旗舰级视觉、纯中性石墨暗色、骨架屏、地球仪、公告横幅与邮件信纸整体重做，PR #15 / `feat/v1.2.2-full-ui-redesign` 分支）**：基于 `main`（`f143c23e04863b627e6875ccf57f924cc6fbd05f`，`v1.2.1`）完成全端视觉与交互重构并通过独立验收：1）**共享设计系统与邮件信纸（`packages/ui`、`product/mail`，`269b4ff`）**：全面切换纯中性石墨暗色（`#09090b / #111113 / #18181b`，零蓝紫底偏）与纸白浅色体系，新增高辨识度 `44px / 14px` `<AnnouncementBanner />`（品牌蓝靛与琥珀维护横幅）、修复 `CaptchaWidget` 关闭时仍渲染「安全校验」假骨架屏的缺陷、新增 `.lk-subtabs`/`.lk-table`/`.lk-fade-in`/光标聚光灯，并重做 `product/mail/layout.html` 与 `layout.txt`（明/暗色 WCAG AA >= 4.5:1，40/40 套中文邮件渲染通过）；2）**官网与定价页（`apps/web`，`723e8ee`/`656250c`/`752f067`）**：移除假 macOS 装饰点与旋转描边，引入建筑级纵横网格导轨、3 栏交互能力展示窗格、Hero 编排入场、滚动显影与 FAQ `0fr→1fr` 展开动画；彻底重做 `/pricing`（专业版焦点卡片、4 档 CTA 像素级齐平 `CTA_TOPS=[762,762,762,762]`、深色企业定制横幅、4 组吸顶对比矩阵）；3）**控制台与 3D 地球仪（`apps/dashboard`，`0787a13`）**：精简侧边栏至 14 项并收敛 4 组子页签（100% 保留原有 URL），接入 `<AnnouncementBanner />`，限制 3D 地球仪南北极拖动至 `[-42°, 42°]` 防止极点倒翻并修复「重置视角」被画布 pointer capture 吞掉点击的问题（带 500ms 平滑复位）；4）**运营后台（`apps/admin`，`e3696ea`）**：动态展示套餐数量副标题、基础设置页内置实时公告横幅预览、邮件模板实时 HTML 预览对齐新版信纸、运营工作台底部卡片等高对齐（`272px` vs `272px`）；5）**验收与版本**：四端前端 `typecheck`/`build`、Go 邮件模板测试、`m0_contract_check.mjs`、`m0_static_audit.mjs` 全绿，独立 Playwright 复验 13/13 通过（22 张截图，0 `console.error` / `pageerror` / 404）；`VERSION=1.2.2`、`ExpectedSchema=9`（无新增数据库迁移，`v1.1.9 / v1.2.0 / v1.2.1 → v1.2.2` 无需停机迁库）。准备合入 `main`、打 Tag `v1.2.2` 并发布全套正式发行制品。

> **历史记录（2026-12-27，`v1.2.1` 全量根治与验收单 18 项闭环，`fix/v1.2.1-full-remediation` 分支）**：基于 `main`（`b2665194ca92f5bc1ea2ccf4c814c5f2773aa128`，`v1.2.0`）完成四线并行彻底根治（102 个文件，零冲突合并）：1）**部署与升级（`ops-deploy-fix`，`be7ad3a`）**：完整修复 `N01`、`N02`、`N03`、`N08`、`O01`、`O02`、`O03`、`O06`、`O07`、`O08`、`O09`、`O10` 及站长文档与 ASCII 离线手册命名；2）**后端核心（`be-core-fix`，`aa5d368`）**：完整修复 `N05`、`N06`、`N07`、`O04`、`O05`、停用文件扫描 `scans` 刷屏、维护模式 503 拦截中间件与 `/api/v1/meta` 公告下发、`HandleListPlans` 完整价格契约、动态 SEO 保留内页标题、`/llms*.txt` `text/plain`、`status` 最小 `1 ms` 与法律文档变量/版本号；3）**官网（`web-polish-v121`，`5d6b916`）**：修复 `/pricing` 月付崩溃、全站零 `127.0.0.1:5173`、全站公告横幅与维护条展示、流动呼吸极光与零模糊斜向光泽/动态描边动效、拆除多层容器套容器、390px 移动端横滑裁切与抽屉、主题持久化、客户向更新日志；4）**控制台/认证页/后台（`dash-admin-fix`，`4e38f42`）**：彻底废弃 `cobe` 黑球改为 `d3-geo` 2x 高清 3D 矢量海洋地球仪（浅色海洋蓝白 / 深色曜石星际）、修复全部假骨架屏双渲染闪烁、全站公告与维护条、套餐与定价全部明标单位并改为 `MB/GB/TB` 可读选择器、`N04`/`N05`/`N07` 前端、注销弹窗文案、MFA 前置验证、后台侧边栏 0 遮挡、SEO 弹窗 Portal、邮件 HTML 预览告别黑屏及三端 P0/P1/P2 清零；5）**版本同步**：`VERSION=1.2.1`、`ExpectedSchema=9`。待全量本地门禁、独立打包验证与 Playwright 真机截图核验、PR 与 GitHub Actions CI 3/3 全绿（不自行合并/发版）。

> **历史记录（2026-12-27，`v1.2.1` 部署/升级/回滚/手册/打包专项修复线，`ops-deploy-fix` worktree）**：基于 `b2665194ca92f5bc1ea2ccf4c814c5f2773aa128`（`v1.2.0`）完成验收单全部 12 项（N01、N02、N03、N08、O01、O02、O03、O06、O07、O08、O09、O10）修复，未修改 `VERSION`：1）**N01**：`docker-compose.base.yml` 的 `core-api` 只读挂载 `staticdata:/var/lib/linketic/static:ro` 并设置 `WEB_DIST_DIR=/var/lib/linketic/static/web`（同步派生 `linux/`、`bt/`、`1panel/` 三套编排）；`entrypoint.sh` 改为同卷暂存目录原子渲染与失败清理退出（保留旧站）；`cmd/linketic-cli/render_site.go` 补充 `https://127.0.0.1:*`/`localhost:*`/`f.linketic.com` 占位替换并保留 `*.linketic.com` 放行，新增单测 `TestN01_RenderSiteBodyLinksAndIdempotentRerender`；2）**N02**：`cmd/linketic-cli/db_init.go` 新增 `ch-migrate` 子命令并校验 `analytics_events` 的 `http_status UInt16` 与 `outcome LowCardinality(String)` 列，新增单测 `TestN02_ClickHouseMigrateAndColumnVerification`；`ops/upgrade/linketic-upgrade.sh` 接入 ClickHouse 迁移与列校验，失败禁止报告升级成功；3）**N03 & O03**：原生 `Caddyfile.linketic.template` 对齐 Docker 网关（拦截 `/_seo*`、代理 SEO/GEO/品牌资产、HTML 走 `/_seo/web` 动态注入+静态回退），移除 `{{APP_HOST}}` 下误反代 Go 的 `handle /auth/*`，`linketic-core-api.service` 显式配置 `WEB_DIST_DIR={{INSTALL_ROOT}}/static/web`；4）**O01/O02/O08**：`linketicctl` 自动生成合法 UUIDv4 并预建 `upgrade_runs`（`ON CONFLICT DO NOTHING`）；`linketic-upgrade.sh` 强校验 UUID 与关键 `UPDATE` 命中行数，暂存目录预渲染三端静态站校验无占位后再原子切换 `bin/`、`product/`、`static/`、`db/`、`ops/` 与 `manifest.json`（含文件级原子 `sync_ops_atomic` 与严格 `SWAPPED` 回滚守卫）；5）**O06/O07/O09**：`docker-ctl.sh` 升级/回滚强等 `init ExitCode=0`、全部 5 容器 healthy、网关就绪与 `/api/v1/meta` 预期目标版本；支持外接 PG 备份（宿主机 `pg_dump` 或临时 `postgres:16-alpine` + `0600 PGPASSFILE`）及 `--external-backup <path>` 核验；`apply-domain` 强制重跑 `init` 并重建全部 5 个消费域名的业务服务；6）**O10**：`ops/install.sh` 自动注册 `/usr/local/bin/linketicctl` 软链并检测主 Caddyfile `import`，同步更新全套站长文档（区分 `v1.1.8` PG v8/缺 CH 002 与 `v1.1.9`/`v1.2.0` PG v9、补旧机过渡工具指引）；7）**N08**：离线手册输出改为稳定 ASCII 资产名 `Linketic-v${VERSION}-operator-manual-zh.html` 等（同步 `build-release.{ps1,sh}` 可选 `-IncludeManual`/`--include-manual`、`README.md` 与 `03-download-verify-upload.md`）。**验证**：`go test -v ./cmd/linketic-cli/...` 全 PASS；6 个 shell 脚本 `bash -n` 全过；`build-operator-manual.mjs`（4 份纯 ASCII 文件零外链审计通过）；`build-docker-bundle.mjs` 三路线派生与安全审计通过；Git Bash 替身演练覆盖 Docker 外接 PG 备份/假成功拦截/init 失败/空外部备份/`apply-domain`、原生 UUID/ClickHouse 失败保旧站/静态渲染失败保旧站/0 行 UPDATE/切后健康失败完整回滚/正常原子切换及 `entrypoint.sh` 原子渲染失败清理。**未在本机实测**：真实 Docker 守护进程、宝塔/1Panel 面板、Linux systemd 整机升级、真实 Caddy 链路、真实 PostgreSQL/ClickHouse 服务（待 CI/隔离实机复验）。

> **当前状态（2026-12-27，`v1.2.0` 旗舰视觉重塑、独立短链接菜单、真地球仪矢量地图与零悬停模糊，`feat/v1.2.0-flagship-redesign` 分支）**：基于 `main`（`3d97ecd`，Tag `v1.1.9`）完成：1）**官网浅/深色旗舰视觉重塑**：丝绸光感 Hero、双层画框工作台、彩色舞台实景微演示、12 列非对称 Bento 网格、深曜石 `#090b10` 架构对比带与收尾 CTA 大卡，严格保留既有 SEO/GEO 与业务功能；2）**根治 Windows 高 DPI 悬停/点击文字模糊**：清除全仓含文字控件的悬停位移/缩放与 `will-change: transform`；3）**文案与符号全面精简**：全仓清零尾随 `→` 箭头、装饰性 `<ArrowRight />` 及注册页/后台冗余工程化提示语；4）**控制台独立「短链接」一级菜单**：左侧「分发工作台」新增 `/w/$slug/links`，原 `/w/$slug/resources` 更名为「全部资源」并保留兼容；5）**数据分析可视化重写**：接入 `cobe` 真 3D WebGL 地球仪（浅色深海蓝宝石 / 深色曜石大气圈）与 `world-atlas` + `topojson-client` + `d3-geo` Natural Earth 110m 真矢量世界及中国省级地图，改用底部固定地区明细栏（零遮挡地图与气泡），移除虚构边缘节点名称并支持 `EDGE_NODE_LABEL`/`EDGE_NODE_LAT`/`EDGE_NODE_LNG` 环境变量覆盖；6）**Auth 与排版精修**：精修登录/注册页画框舞台与短链接工具栏/列宽及明细千分位格式；7）**版本同步**：`VERSION=1.2.0`、`ExpectedSchema=9`（与 `v1.1.9` 相同，升级无需停机迁库）。待本地门禁与 GitHub Actions Linux CI 3/3 全绿后合入 `main`、打 Tag `v1.2.0` 并发布全套发行制品。

> **历史记录（2026-12-27，`v1.1.9` 全局 UI/UX 2.0、全景访问统计、品牌上传与真 SEO/GEO，`feat/v1.1.9-ux-analytics-brand-seo` 分支）**：基于 `main`（`67a2621`，Tag `v1.1.8`）通过 Swarm 多智能体并行完成并独立验收闭环：1）**共享设计系统 `@linketic/ui` 2.0**：恢复克制高级光感、材质深度、顶光微渐变按钮（`active:scale-[0.97]`）、`1px` 架构细边与顶部内高光、`.lk-segmented`/`.lk-kpi-strip`/`.lk-icon-chip`、View Transitions 丝滑日夜间切换及 `BrandAssetsProvider` 动态 Logo/Favicon；2）**官网全 19 页 2.0 + 登录态打通**：全宽 60px 光学折射吸顶栏零漏字、静默探测 `GET /api/v1/auth/session`（精确单源 CORS）、深色低眩光护眼二维码、双色排版标题与 1440×900 完整首屏收口；3）**客户控制台 2.0 + 全景数据分析 + 缺陷根治**：Inset Panel 架构、连体 KPI 概览、彻底移除 Google GIS 白底 iframe 改为透明 4 色矢量 SVG 图标（后端 `VerifyGoogle` 支持 `id_token` 与 `access_token` 双校验）、纯 Canvas 60fps 3D 交互地球仪 + 全球/中国省级矢量热力图 + 访问状态健康度 + 单资源「访问统计」Tab（新增 ClickHouse `002_analytics_status_geo.sql` 与离线 GeoIP 零外网解析）、修复 `exhausted` 中文与徽标间距、站内信全部已读；4）**运营后台 2.0 + 品牌上传 + 真 SEO/GEO 直出**：Inset Panel 架构、单行下划线设置页签（删除双行 13 按钮堆叠盒）、精简工作台（删除重复 12 卡）、新增 `009_brand_assets.sql` 与浅/深双主题 Logo/Favicon/OG 封面上传及 SVG 纵深消毒、服务端动态直出 `/robots.txt`、`/sitemap.xml`、`/llms.txt`、`/llms-full.txt` 与 `/_seo/web/*` HTML 首包 Meta/JSON-LD（注入去重且 `$` 安全）、`Dockerfile` 配置 `WEB_DIST_DIR=/app/static-src/web`；5）**独立缺陷根治**：根治 `file_worker.go` 停用扫描每分钟死循环刷屏审计与通知；修复 `qa-v119` 查出的 3 个 P0（3D 地球仪 ResizeObserver 无限撑高清空、`/w/<slug>/analytics` `scope.tsx` 误杀请求、6 处 `share * 100`）与 4 个 P1（`sitemap` 死链、HTML 注入去重、中国标签重叠与趋势 X 轴、`扫描 live` 与审计中文标签），复验全部 `errs=0`、`overflow=false`、`P0/P1 清零`；6）**版本升级**：`VERSION=1.1.9`、`ExpectedSchema=9`。待 GitHub Actions Linux CI 3/3 实跑 `-race` 与真库集成测试后合入 `main` 并发布 `v1.1.9`。

> **历史记录（2026-12-27，`v1.1.8` 全局深度去 AI 化与版本同步，`feat/v1.1.8-de-ai-polish` 分支）**：基于 `47b4f87`（社交登录单行并排与全局悬浮 Toast 提示基线）并行推进三端视觉与文案去 AI 化打磨及版本同步：1）**平台运营后台（`apps/admin/`）**：清除 `index.css` 全部三色极光径向渐变与装饰性毛玻璃，改为干净中性画布与单层 1px 细边实体面板；清除全站 AI 腔黑话（「态势」「直通」等）与按钮/链接尾随箭头 `→`，瘦身全部 26 页副标题；将常驻 `RuntimeMetaBanner`（非 `env_locked`）及各页常驻提示条统一收束为安静单行 `MetaNote`（仅在 `env_locked`/容器模式/真实风险与报错时展示醒目 `<Alert>`）；拍平设置页嵌套子卡片与开关行，统一以分组标题 + `divide-y` 细线组织；审校全部设置保存与业务操作的 `setFeedback` 文案并修复 `StaffModulePage` 域名详情区误重复按钮及工单删除提示；2）**版本与运维交付**：同步升级 `VERSION` 为 `1.1.8`，更新 `ops/docker/Dockerfile`、`ops/docker/base/docker-ctl.sh`、`ops/DEPLOYMENT.md`、`scripts/build-operator-manual.mjs`、`README.md`、`docs/runtime-config-matrix.md` 及全套 `docs/operator/*.md`（含宝塔 / 1Panel / Linux Docker 保留数据升级示例），完整保留 LF 归一化、`ZERO_CRLF_OK`、`S3_PUBLIC_ENDPOINT` 与 PS 5.1 兼容防线；3）**其余三路（UI 基础层、官网、控制台）与全量集成验收**：待各路合流后统一补充构建、静态扫描与多视口 Playwright 验收结果。

> **历史记录（2026-12-27，`v1.1.7` 运维/网关/文档增量，`ops-release` 分支）**：基于 `main`（`028ba92`）完成 `v1.1.7` Docker 网关、反代模板、打包脚本、统一版本号与站长文档升级：1）`ops/docker/entrypoint.sh` 修复 S3 反代 SigV4 `Host` 透传（`header_up Host {host}`）、实现 `S3_PUBLIC_HOST`/`S3_PUBLIC_ENDPOINT`/内置 MinIO 自动派生 `s3.<主域>` 与精确匹配 `APP_ORIGIN` 的 `OPTIONS` 204 / `PUT`/`GET`/`HEAD` CORS（`header { defer }` + `header_down` 去重，`ETag` 暴露，私有桶不变）；2）`docker-compose.base.yml` 与 `docker-compose.gateway.yml` 透传 `S3_PUBLIC_ENDPOINT`/`S3_PUBLIC_HOST`/`S3_ENDPOINT`/`APP_ORIGIN`，`.env.docker.example` 与 `docker-ctl.sh` 补齐 `init-env` 自动生成与 `check` HTTPS Mixed Content 告警；3）`Caddyfile.{internal,tls}.tmpl`、`ops/native/Caddyfile.linketic.template` 与宝塔/1Panel `www.conf.tmpl` 显式放行 `/og-card.png` `Cross-Origin-Resource-Policy: cross-origin`，新增 `nginx-bt/s3.conf.tmpl` 与 `openresty-1panel/s3.conf.tmpl` 并接入 `build-docker-bundle.mjs`；4）统一升级 `VERSION` 为 `1.1.7` 并同步 `README.md`、`docs/operator/*.md`、`docs/runtime-config-matrix.md`、`ops/DEPLOYMENT.md`（含 `s3.<主域>` 反代、Turnstile 三子域白名单、Google OAuth JavaScript 来源及 `v1.1.6 → v1.1.7` 保留数据升级步骤）。验证：容器内 Linux `bash -n`（9 个脚本）全过、实测 Caddy 2.9 HTTP 代理（`OPTIONS` 204、`PUT`/`GET` `Host=s3.<主域>` 且唯一 CORS/ETag、非法 Origin 剥离 CORS、`/og-card.png` 返回 `Cross-Origin-Resource-Policy: cross-origin`）、`docker-ctl.sh init-env`/`check`（正常 + 3 项 Mixed Content 告警场景）实测通过、`build-docker-bundle.mjs` 三路线派生（含 `bt/nginx/s3.conf` 与 `1panel/openresty/s3.conf`）+ 4 组 `docker compose config -q` 及环境变量透传校验全过、`build-operator-manual.mjs` 4 份离线手册零外链审计通过、`ops/` 与 `VERSION` 零 CRLF、Python 复核 `README.md` 9 份法律占位符表与 `docs/*.md` 长度通过（本机缺 `pyyaml` 未跑完整 `qa/validate.py` OpenAPI 段，本增量未修改 `contracts/`）。

> **历史记录（2026-12-27，`v1.1.6` 宝塔实机安装根治版）**：基于 `main`（`6a29a3d` / Tag `v1.1.5`）在 `fix/v1.1.6-docker-prod-boot-and-docs` 根治阿里云宝塔实机装机暴露的全部 6 处真实缺陷：1）生产零假密钥安全启动（可选第三方凭证未配置时 fail-closed 正常启动）；2）`.gitattributes` + `Dockerfile` 强制 LF + 构建后容器冒烟与零 CRLF 门禁；3）`docker-bundle` 扁平打包免 `--strip-components=1`；4）`docker-ctl.sh` 新增 `init-env` 与增强 `check` 防坑；5）修正 `.env.docker.example`（`THREAT_MODE=webrisk`、含 `127.0.0.1/32`）与 `build-release.ps1` PS 5.1 引号兼容；6）同步全套 `docs/operator/*.md` 教程与离线手册至 `v1.1.6`（含宝塔弹窗必选 `.env`、`init`/`minio-init` 正常退出提示及 `bt/nginx/*.conf` 文件名）。

> **历史记录（2026-12-27，`v1.1.5` 补丁修复）**：基于 `main`（`a5fec46` / Tag `v1.1.4`）在 `fix/v1.1.5-render-site-and-previews` 修复两处问题：1）`cmd/linketic-cli/render_site.go` 彻底移除对 `*.linketic.com` 的硬编码残留封禁并限定仅扫描 `web`/`dashboard`/`admin` 静态子目录（绝不误扫 `bak-*` 备份目录），补单测 `TestRenderSiteOfficialLinketicDomainPasses`；2）将 10 张已确认脱敏预览图入库 `docs/assets/previews/`，修复 GitHub `README.md` 与 `docs/operator/*.md` 裂图。

---

> **历史记录（2026-12-27 `v1.1.4` 正式发版）**：PR #7 合入 `main`（`a5fec460de0aca43370af8fae65419fbda6a1aaf`），PR CI `51986162183` 与 `main` CI `51986455832` 双 3/3 `pass`，已发布正式 Release `v1.1.4` 并完成测试服升级验收。

## 2026-12-27 · v1.1.4（R2）核心开发、测试服 4 项安全处置与独立验收

- **分支与基线**：`release/v1.1.4`（自 `417c29ca5da5da95f520c83632fb237eed0323c2` 切出），根目录 `VERSION=1.1.4`，数据库迁移至 `008_privacy_exports.sql`（绝未改 `001`–`007`）。
- **测试服遗留 4 项已闭环（零泄密，详见 `scratch/staging-6-items-audit.md`）**：
  1. 项 01（测试库口令轮换）：核实 `linketic_staging` 独占角色与 `docker exec` 管理通道后生成 32 字节强随机新口令并原子更新 PG 与 `.env`，重启 4 服务，验证 `NEW_PW_ACCEPTED=True`、`OLD_PW_REJECTED=True`、`PG_DUMP_OK=True`（`PGPASSFILE`）、`18080–18084` 全 `200/200`（已附 Gmail SMTP 换密操作卡）。
  2. 项 03（残留管理员会话）：仅定向撤销唯一确认的脚本遗留会话 `01a2b328..`（`task-4486`）；严格保留站长本人会话 `01a2b320..` 及历史未知会话 `01a2b277..`。
  3. 项 05（邮件开关）：站长刚于 `2026-12-26T16:17Z–16:29Z` 通过真实 SMTP 收到 `verify`/`welcome`/`ticket_created` 3 封信（队列 0 积压），按 R2 保留测试服配置；默认模板与隔离环境全为 `ALLOW_REAL_EMAIL=false` + Mailpit。
  4. 项 06（新增数据）：只读确认为站长本人体验注册/验证/建短链（`3edf4g9d`）/传文件（`9keccje8`）/提工单自然产生，未触碰原样保留。
- **五大开发/文档交付（全部 `[done]`）**：
  - `be-export`：`008_privacy_exports.sql`、`internal/platform/version`（`Version="1.1.4"`, `ExpectedSchema=8`, 动态 `Stage()`/`DeployMode()`，零 `V1.1.2` 硬编码）、完整个人数据自助导出（白名单+UTF-8 ZIP+AES-256-GCM+冷却/重试/清理+`export` 邮件）、后台禁手工完成导出与 docker 禁在线执行升级、40/40 邮件矩阵（39+1）、OpenAPI 214 ops / 路由 208/208 全绿。
  - `ops-native`：`cmd/linketic-cli`、`ops/install.sh`（`--check`/`--plan`/`--install`）、`ops/linketicctl`、`ops/upgrade/linketic-upgrade.sh`（彻底改为 `0600 PGPASSFILE` 脱敏）、`ops/native/`、`ops/env.example`、`scripts/build-release.{ps1,sh}`（修复 Windows tar 丢 `+x` 权限，改用 Python `tarfile` 写 `0755`/`0644`）、`upgrade-drill.mjs` 10/10 含合成敏感标记零泄漏。
  - `ops-docker`：`ops/docker/` 多阶段镜像（`184MB`，非 root，零 `basic_auth`/零 `/_mailpit/`/零 `docker.sock`）、单一基线派生 `linux`/`bt`/`1panel` 编排与 `docker-ctl.sh`、`dist/docker/` 发行包与离线镜像归档（不含基础依赖镜像）；`verify_docker_routes.mjs --skip-build` **已达 `PASS=30, FAIL=0`**（员工登录 `200`/upgrade `200`/docker exec 拒 `409`；客户 `login=200 ws=201 dom=200 link=201 redir=302 pause=200 pausedEdge=410 exports=200 analytics=200`；原有 9 个容器零影响）。
  - `fe-compat`：冻结现有视觉，重生成 `packages/api-client/`，补齐隐私导出 UI、后台 `/privacy` 隔离、后台 `/settings/upgrade` docker 禁用、`/runtime-config.js`、`/docs` `/help` `/changelog`、Playwright 退出 CSRF 修复（`v114_staff_logout_cleanup.spec.ts`）与 `v114_privacy_export.spec.ts` 4/4 passed，5/5 包 `lint`/`typecheck`/`build` 全绿。
  - `docs-manual`：`docs/operator/` 21 份简体中文文档（12 章 + 4 份独立部署教程 + 5 份辅助件）、重整首页 `README.md`（保留 9 行法律占位符对照表通过 `qa/validate.py`）、`docs/runtime-config-matrix.md`、`dist/manual/` 4 个零外链离线 HTML。
- **独立验收（`qa-auditor` `[done]`，`artifacts/audit/v114-acceptance-ledger.csv`）**：
  - 抓到并闭环两处真 P1（`qa/validate.py:69` 法律占位符表缺失；Windows tar 丢失 `+x` 权限）。
  - 干净 `Debian 12` 容器免 `chmod` 照书复装复验 PASS（`2114ms`）；`dr-drill` / `rollback-drill` / `upgrade-drill` / `release-gate` / `m0_static_audit` 全 PASS。
  - PR 前统计：45 项中 **通过 31 / 未验 14 / 失败 0**（`#43` 已通过 `30/30` 实测）。
- **收尾流水线（执行中）**：推送 `release/v1.1.4` 建 PR → 免费 GitHub Actions CI（含 Linux `go test -race`）→ 合并 `main` → 基于最终 `main` SHA 封存正式产物并发布 `v1.1.4` Release + 回下载复验 → 备份并升级原测试服至 `v1.1.4`（含隔离库 `pg_restore` 演练与 Playwright 退出回归）→ 精确租约清理 4 条已合并分支（`feat/phase2-audit-remediation`、`fix/ci-postgres-utc`、`fix/v1.1.2-review-remediation`、`release/v1.1.4`）→ 输出 12 项最终报告。
- **本地候选包（仅供复验，正式发版需从最终 `main` SHA 重建）**：
  - `dist/releases/linketic-v1.1.4-linux-amd64.tar.gz`（SHA-256 `044d978e3261b1943198c4b772875ce38b847506a9b07462db6ba27c7cccfbc3`）
  - `dist/docker/linketic-v1.1.4-docker-bundle.tar.gz`（SHA-256 `e7ca1b1e61968fd7fbc4625d8334eb5321090418b0c372d4efc824bc02afb0ce`）
  - `dist/docker/linketic-v1.1.4-docker-images-amd64.tar.gz`（SHA-256 `2174021d27bbc934197c4360160ef78dd033e85445b582bbb84f2f0f6a8a8702`）

---

> 历史基线记录（`v1.1.2` / `v1.1.3`）保留如下：

当前代码基线为 **`v1.1.2`**（`main` `ad8c0cc` / Tag `v1.1.2`，数据库期望迁移版本 `7`；当前在分支 `fix/v1.1.2-review-remediation` 完成复查验收单第 1–6 项修复、**40 套邮件模板闭环（38 自动触发 + 1 显式人工广播 `policy` + 1 未来功能/人工办理 `export`）**、全平台功能复核、UI/UX 专项验收及并行测试稳定性加固，已通过独立复验 `v112-verifier`（0 P0 / 0 P1）并准备推送发起 PR 与运行免费 CI；暂不合并 `main`、不创建 Tag/Release、不部署服务器）。M0–M8 与 V4.5–V9.1 均已完成本地验收；正式收款、外部邮件、真实 OAuth、法务审签与正式在线升级默认按环境总开关受控关闭。最新校验见下方记录与 [docs/runtime-config-matrix.md](docs/runtime-config-matrix.md)、[qa/audit/mail-template-matrix.md](qa/audit/mail-template-matrix.md)。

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

## 2026-12-26 · PR #6（`13cd455`）两项补修：注销挂起恢复重试 + 同套餐预付顺延（仅本地提交，未推送）

- **分支与边界**：基于 `13cd455` 在 `fix/v1.1.2-review-remediation` 严格限定两项补修并经 `v112-verifier` 独立全面复验通过（**0 P0 / 0 P1**）。**仅本地提交，暂未推送、未合并、未打 Tag、未部署、未改 `db/postgres/001`–`007` 与 `.github/workflows/ci.yml`。**
- **已修复项（TDD 先红后绿）**：
  1. **注销挂起后的恢复、重试及后台状态一致性**（`internal/privacy/close.go`、`internal/staff/m7_handlers.go`、`internal/auth/m2_social_privacy.go`、`internal/staff/privacy_close_remediation_test.go`）：
     - 红态复现：`on_hold` 第 2 次 `HandleActPrivacy(complete)` 误返 `200 {"state":"completed"}` 并写完成审计。
     - 修复：`CloseOptions.AllowOnHold`、`CloseResult.{Rejected,State,DueAt}`；事务内锁 `privacy_requests` + `users`，精确区分 `completed`/`already_completed`/`on_hold`（`409 close_blocked`）/`not_due`（`409 close_not_due`）/`cancelled`（`409 privacy_request_cancelled`）/`rejected`（`409 privacy_request_rejected`）；后台新增明确 `retry` 动作，`reject` 终态保护 `409 privacy_request_finalized`；`HandleCancelClosure` 锁 `users FOR UPDATE`（非 `closing` 返 `410`）同步取消 `pending`/`on_hold` 与关联 jobs；并发双击恰 1 次 `completed` + 1 次 `already_completed`、1 条 `privacy.account_closed` 审计、1 封 Mailpit `closed` 邮件、热/冷 `edge.Service` 均拒发个人短链且团队保持 302。
  2. **同套餐预付提前续费顺延与退款/到期一致性**（`internal/billing/stripe_callback.go`、`internal/billing/service.go`、`internal/moderation/billing_reconcile.go`、`internal/billing/prepaid_extension_test.go`、`internal/moderation/billing_prepaid_and_retry_test.go`）：
     - 红态复现：原至 `2027-05-15` 在 `2027-05-10` 续 1 月误得 `2027-06-10`（重叠 5 天）。
     - 修复：`billing.Service` 与 `BillingReconciler` 增加可选 `Now func() time.Time`；`handleCheckoutSessionCompleted` 在工作空间行锁内按同 `tier` 未到期预付权益 `MAX(ends_at)` 顺延（月付 `05-15→06-15`、年付 `2027-06-15→2028-06-15`），同会话重复回调早退幂等，双并发各延 1 月（`+2 月`），过期/已退/跨套餐从 `eventTime` 起算；`recomputeWorkspacePlan` / `recomputeWorkspacePlanForModeration` / `reconcilePrepaidReminders` 严格带 `starts_at <= now`；新增 `activateStartedEntitlements`（退当前单回落 Free 不提前授予未来单，到达 `starts_at` 自动激活 Pro）；退未来单恢复旧提醒与 `end_at`；`GET /billing` 连续拼接同 `tier` 覆盖期无空隙误报；Mailpit `paid`/`manual_renew`/`downgrade` 日期一致。
- **独立验证结果（`v112-verifier`，隔离库 + Redis + Mailpit）**：
  - 全量并行 `go test -count=1 -v ./...`：**`exit=0`，`PKGS_OK=29`，`PKGS_FAIL=0`，`TESTS_PASS=204`（含子测试），`TESTS_FAIL=0`，`TESTS_SKIP=0`**。
  - `gofmt`（LF 归一化）：`dirty=0`；`go vet ./...`：`0`；`go build ./...`：`0`。
  - `qa/validate.py`、`route_parity_check.mjs`（V1 205/205）、`scripts/upgrade-drill.mjs`（9 静态 + 隔离自检 + 8 沙箱）：**全部 PASS**。
  - 卫生扫描：`FORBIDDEN_CHANGED=0`、`BAD_PATHS=0`、`SECRET_HITS=0`。
- **尚未验证项**：未执行远端 `git push` 及 GitHub Actions Linux `go test -race` 复跑；未接入真实 Stripe/SES/Cloudflare/生产环境；测试库旧口令轮换仍作为运维待办单列。

## 2026-12-26 · PR #6 合并前复核四项核心问题与同批补查修复（fix/v1.1.2-review-remediation）

- **分支与边界**：基于 `a4175db` 在原 PR #6 分支 `fix/v1.1.2-review-remediation` 完成全部四项核心问题与同批补查代码项、独立复验（`v112-verifier`，已拦截并修复 `v9_upgrade_test.go` Linux 脚本兼容 P0）及跨包并行稳定性加固。**未合并 `main`、未创建 Tag/Release、未部署服务器、未改动 `db/postgres/001`–`007` 与 `.github/workflows/ci.yml`。**
- **已修复项（TDD 先红后绿）**：
  1. **问题 1（统一自动与手工账号注销闭环 + 个人空间停服与边缘失效）**：新增 `internal/privacy/close.go`（`CheckCloseBlockers`、`ClosePersonalWorkspaceAndAssets`、`PublishEdgeInvalidations`、`FinalizeCloseRequest`），单事务锁 `privacy_requests` + `users`，核验到期/已撤销(`active -> cancelled`)/已关幂等及 6 类阻断（转 `on_hold`、不写 `finished_at`、0 封邮件）；无阻断仅关停个人空间绝不物理删资产、保留团队空间、吊销会话/API Key/邀请、递增资源与域名版本写 `edge_changes('invalidate')` 并提交后唤醒 Redis，统一规范业务键 `account_closed:<userID>`；`PrivacyCloser`（`cmd/worker/main.go` 注入 Redis）、`staff.HandleActPrivacy`（阻断返 `409 close_blocked`）、`staff.HandleActUser` `delete` 与 `auth.HandlePrivacyRequest`（保留团队 Owner `409 last_owner`）全部复用。新增 `internal/privacy/close_test.go` 实测双并发仅 1 封 Mailpit 及热缓存（`SyncChanges`）与冷启动 `edge.Service` 均拒发个人短链、团队短链保持 302。
  2. **问题 2（续费邮件价格准确）**：`internal/moderation/billing_reconcile.go` 以 `resolveRenewalAmount` 替代原优先选 CNY 月价逻辑，交叉核验结账会话、最新已付发票、周期跨度与 `plan_versions.prices[currency][period]`；仅无歧义一致时输出如 `USD 182.40`，否则输出 `以账单页核对为准的续费金额`；`cancel_at_end=true` 仅发 `downgrade`。
  3. **问题 3（真实一次性预付全生命周期，零手工 `subscriptions`）**：`billing_reconcile.go` 直接扫描预付 `entitlements` 发 7d/3d/1d `manual_renew`（提前续费或更晚活跃订阅自动跳过），并回收过期权益按 `enterprise>business>pro>lite>free` 重算最高有效套餐（仅无剩余时降回 Free 保留文件/域名）；`internal/billing/stripe_callback.go` 全额退款仅撤销匹配发票权益并重算；`internal/billing/service.go`（`buildBill`）无订阅时按活跃预付权益返 `mode="prepaid"`。移除 `internal/moderation/mail_hooks_test.go` 手工预付 `subscriptions`，新增 `internal/moderation/billing_prepaid_and_retry_test.go` 经真实 `HandleStripeCallback` 验证完整生命周期；同步强化 `stripe_basil_test.go` 场景 7 多权益隔离断言。
  4. **问题 4（升级提前退出终态、失联任务核对与 SQL 实测演练）**：`ops/upgrade/linketic-upgrade.sh`（严格 LF）新增 `BACKUP_COMPLETE`、`TERMINAL_WRITTEN`、`fail_early`、`on_exit` 及 `LINKETIC_RUN_STATE_DIR` 状态文件，全部提前退出路径写 `state='failed'` + `finished_at=now()`，备份未完成严禁回滚；`internal/staff/upgrade.go` 新增 `watchUpgradeHelper` 与 `ReconcileStaleUpgradeRuns`（SQL 严格限定 `finished_at IS NULL` 与非终态，绝不误判已完成/新鲜活跃任务）；`scripts/upgrade-drill.mjs` 全部 mock `psql` 记录 `psql.sql.log` 真实 SQL，追加演练 6/7/8（缺 `pg_dump`/包不存在/SHA 不符）。`internal/staff/v9_upgrade_test.go` 改为按 `runtime.GOOS` 生成 `.cmd`/`#!/bin/sh`（`0o755`, LF）并新增 `TestV9UpgradeEarlyExitRecoveryAndStaleReconcile`。
  5. **同批补查 1–3**：`outbox.EnqueueWithInserted` 与 `messaging.EnqueueEmailMailDetailed` 精准区分 `enqueued`/`deduplicated`/`suppressed`/`failed`，`HandleUpdateLegalDoc` 仅新增入队写 `legal_events`；`BillingReconciler` 与 `DomainCertChecker` 单事务 + advisory lock 实现通知与邮件原子重试；`contracts/openapi.yaml` 将 `issueKey` `'200'` 改为 `'201'` 并补充 `/me/privacy` `501` 导出说明，重生成 `packages/api-client/src/schema.d.ts`，同步更新 `docs.astro` 与 `help.astro` 并新增 `internal/auth/m6_keys_test.go`。
  6. **并行测试稳定性加固**：对读写全局单例表 `system_settings` 的 6 个测试文件加跨包 `pg_advisory_lock(781234901234567)`（LIFO 先注册解锁再注册 DELETE，`billing_remediation_test.go` 以 `sync.Map` 避免单测双调用自锁死）；修正 `internal/staff/mail_hooks_test.go` 并行跑测时全表扫描二次广播计数断言（校验同用户零重复 `legal_events` 且 `enqueued_users == 实际新增行数`）。
- **本地实测结果（隔离环境，零敏感信息）**：
  - 3 轮并行 `system_settings` 敏感包（`moderation`/`staff`/`messaging`/`settings`/`billing`）：`ROUND_1_EXIT=0`、`ROUND_2_EXIT=0`、`ROUND_3_EXIT=0`。
  - 全量并行 `go test -count=1 -v ./...`：**`29/29` 包通过、`112` 个顶层测试通过、`0` 失败、`0` 跳过**（另 `v112-verifier` 首次含子测试统计 201 PASS / 0 FAIL / 0 SKIP）。
  - `node scripts/upgrade-drill.mjs`：**PASS**（9 静态检查 + 隔离自检 + 8 项沙箱演练含真实 SQL 断言）；`qa/validate.py`、`route_parity_check.mjs`（V1 205/205）、`m0_static_audit.mjs --report`（`findings=0`）、`pnpm --dir packages/api-client run generate`、`pnpm -r lint/typecheck/build`（9 页法律静态 HTML `Draft=0`/`Braces=0`）：**全部 PASS**。
- **运维待办（代码外）**：单独通过授权运维流程轮换曾出现在旧命令错误输出中的测试库连接口令并检查留存日志（未进入 Git 历史，不在任何文档/PR/回复中粘贴值）。

## 2026-12-26 · v1.1.2 40 套邮件闭环、全平台复核、UI/UX 终验与 PR 准备（fix/v1.1.2-review-remediation）

- **分支与边界**：基于 `7f1d45f` 在分支 `fix/v1.1.2-review-remediation` 完成全部 4 条并行工作线（`guard-worker`、`stripe-mail`、`upgrade-ci`、`frontend-ui`）、并行测试竞态修复与独立验证 `v112-verifier` 复核（**0 P0 / 0 P1**）。准备推送远程并创建面向 `main` 的 PR 跑免费 `ubuntu-latest` CI；**暂不合并 `main`、不创建 Tag/Release、不部署服务器、未触碰 `001`–`007` 迁移与 `openforum-*` 容器。**
- **核心整改与交付**：
  1. **40 套邮件模板完整闭环（38 + 1 + 1）**：
     - 通用辅助：`internal/messaging/enqueue.go`（`ShouldSendOptional` / `EnqueueEmailMail` / `EnqueueUserMail` / `EnqueueWorkspaceOwnerMail`，已修复 `user_emails` `ORDER BY id ASC`）。
     - `quota` 修复：`internal/resources/quota.go:175` 空 `action_url` 修复为 `<AppOrigin>/w/<slug>/billing`（`cmd/core-api/main.go` 注入 `AppOrigin`）。
     - 认证/安全/团队/审核/定时任务：`device`（`auth/service.go:987`、`m2_security.go:129`）、`identity_removed`（`:729`）、`mfa_changed`（`:862/:896/:941`）、`closing`（`m2_social_privacy.go:842`，`HandleGetPreferences` 默认返回 `["resource_moderation","workspace_invite"]`）、`invite_cancelled`/`role_changed`/`removed`（`workspaces/m2_handlers.go:938/:553/:625`）、`scan_rejected`（`file_worker.go:268`）、`restricted`（`worker.go:200`）、`domain_ok`/`dns_error`/`detached`（`domain_worker.go:361/:363/:368/:628`）、新增 `domain_cert_checker.go`（`cert_expiring` 每小时 14d/7d/1d 桶幂等）、升级 `billing_reconcile.go`（`renewal`/`manual_renew`/`downgrade` 7d/3d/1d 桶幂等）、新增 `privacy_closer.go`（`closed` 每小时巡检）；`cmd/worker/main.go` 挂接全部循环。
     - 计费与运营后台：`paid`/`payment_failed`/`refunded`/`downgrade`（`billing/stripe_callback.go:435/:610/:651/:739/:793`，同步修复 `applyStripeEvent:271` 对缺 `subscription` 字段的 `sub_*` 回退 `obj.ID`）、`report_received`/`restricted`/`restored`/`appeal_result`/`refunded`/`closed`（`staff/service.go`、`staff/m7_handlers.go`）及 `policy`（`staff/settings_handlers.go:1020`，默认关闭、仅 `published=true && notify_users=true` 群发并写 `legal_events`）。
     - 诚实标注与实证：更新 [qa/audit/mail-template-matrix.md](qa/audit/mail-template-matrix.md)（**40 套 = 38 自动触发 + 1 显式人工广播 `policy` + 1 未来功能/人工办理 `export`**），`TestMailTemplateQueueEvidence` 实证 Mailpit 投递 **39/39**。
  2. **并行测试稳定性加固（收尾发现并根治）**：
     - `internal/auth/mail_hooks_test.go`：原查询未按测试自身 ID 过滤 `outbox`，跨包并行时误捞其他随机密钥加密的行触发 `recipient_decrypt_failed`；现严格按 `uID`、`factorID`、`closeJobID` 过滤并清理。
     - `internal/staff/settings_handlers.go:1030`：`HandleUpdateLegalDoc` 群发写入 `legal_events` 时原忽略错误会在并发删用户场景下触发 FK 报错中止整个 PG 事务（`25P02`）；现改为 pgx Savepoint + `INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM users WHERE id = $2)` 安全隔离。
  3. **全平台细节与 UI/UX 专项修复**：
     - `apps/dashboard/src/pages/AccountPages.tsx`（`PrivacyPage`）：移除返回 `501` 的自助导出死按钮，替换为诚实说明并导流 `/tickets` 人工办理。
     - `apps/admin/src/pages/SettingsContentPages.tsx`（`LegalSettingsPage`）：更正主体变量保存说明，新增默认关闭「发布后向活跃已验证用户发送『服务政策更新』通知邮件」勾选框（仅发布时可用）。
     - `packages/ui/src/styles/components.css` 与 `apps/admin/src/pages/SettingsCorePages.tsx`：修复 `CopyField` 导致 `Stripe Webhook Endpoint` 右侧边缘裁切问题（`1440px` 无裁切）。
     - `apps/dashboard/src/pages/AuthPages.tsx`：收口本地测试适配器提示至 `isLocalDev`；`apps/web/src/pages/docs.astro`：补齐 7 个 API Key scope 与 `lk_live_`/`lk_test_` 前缀规范。
     - `.github/workflows/ci.yml`：免费 `ubuntu-latest` 补齐 `REGION`/`SMTP_TEST_*`/`MAIL_MODE`/`WEB_ORIGIN`/`APP_ORIGIN`/`STAFF_ORIGIN`/`LINKETIC_MAILPIT_URL` 等环境变量以实跑全量邮件钩子测试。
- **独立验证与实测计数**：
  - `gofmt`（LF 归一化）：`GOFMT_DIRTY_COUNT=0`；`go vet ./...` Exit `0`；`go build ./...` Exit `0`。
  - 全量并行 Go 单测与 DB/Mailpit 集成测试（`go test -count=1 -v ./...`）：**`28/28` 包通过、`106` 个测试通过、`0` 失败、`0` 跳过**；额外连续复跑 7 个邮件钩子包并行测试 **`7/7` 通过、`0` 失败**。
  - 契约与静态审计：`qa/validate.py` PASS（211 ops / 40 mail / 9 legal）；`route_parity_check.mjs` PASS（V1 205/205, V1.1 6 项规划）；`m0_static_audit.mjs --report`（`findings=0`, `warnings=18`）；`ci.yml` YAML 校验 PASS。
  - 隔离运维演练：`upgrade-drill.mjs` PASS；`dr-drill.mjs` 次轮 PASS（首轮遇 `pg_isready` 启动竞态，快照 `2023.2 KiB`、RTO `8982ms`、69 表、goose `7`、10/10）；`rollback-drill.mjs` PASS（14/14、切换 `612ms`）；`release-gate.mjs --env-file ops/env.example` 按预期退出 `1`（**20 项阻断 + 3 项提示**）。
  - 三端构建与法律静态安全：`@linketic/dashboard`（最大 chunk `448.32 kB`）、`@linketic/admin`（最大 chunk `330.24 kB`，`v112-verifier` 复建）、`@linketic/web`（26 页，`PUBLIC_SITE_ORIGIN=https://www.linketic.com`，9 页法律静态 HTML 全为 `审阅草案=0`、`{{=0`）。
  - 浏览器 UI/UX 验收：`tests/e2e/full_platform_ux_audit.spec.ts` **`4 passed (52.9s)`**，12 张截图保存于 `artifacts/audit/v112-final-ux/`（桌面 `1440×900` / 平板 `768×1024` / 移动 `390×844`、浅/暗主题、键盘焦点与零横向溢出）。
- **低优先级非阻断记录 / 尚未真实联调 / 阻断项**：
  - 非阻断差异：`contracts/openapi.yaml:4788` `issueKey` 声明 `200` 而 `internal/auth/m6_keys.go:195` 返回 `201`；`scripts/dr-drill.mjs:77` 建议由 `pg_isready` 改为 `psql -c "SELECT 1"`；`export` 自助在线导出 Worker 暂未开放（已诚实标注并导流 `/tickets`）。
  - 未真实联调：真实公网 SMTP/AWS SES 外发、Cloudflare 写操作与公网 DNS、Web Risk/HTTP 外部扫描网关、Google OAuth 生产 Client ID、Stripe 真实收单与 Webhook、Linux systemd 升级回滚、20 项 `release-gate` 生产阻断项签批与配置（9 份法务文本、5 档套餐审批、正式品牌母版 Logo、生产密钥与正式域名）。

## 2026-12-26 · v1.1.2 复查与修复验收（fix/v1.1.2-review-remediation）

- **分支与边界**：基于 `main`（`ad8c0cc` / Tag `v1.1.2`）在本地独立分支 `fix/v1.1.2-review-remediation` 通过 Swarm 分工完成第 1–6 项修复与 3 项补查，并经独立验证者 `v112-verifier` 实测通过（**0 P0 / 0 P1**）。**未推送远程、未合入 `main`、未部署、未删库清卷、未触碰 `001`–`007` 迁移。**
- **已修复项（逐项对应验收单）**：
  1. **邮件总开关关闭/读失败/配置无效零外发**：`internal/adapter/mail/{mail,ses}.go` 新增 `ErrRealEmailDisabled`、`ErrMailConfigInvalid` 与 `BlockedSender`；`mail.NewSender` 在 `!AllowRealEmail` 且为 `smtp`/`ses` 时绝不构造真实客户端；`internal/settings/service.go` 的 `loadRow` 区分 `pgx.ErrNoRows` 与 DB 故障（新增 `Load*Strict`）并向上传播；`internal/messaging/worker.go` 与 `cmd/worker/main.go` 严禁在解析失败时回落启动 `w.Sender`，拦截标记 `suppressed`（`blocked:env_guard:<msgID>`）直接完结 outbox，DB/无效配置标记 `failed` 可重试；新增 `internal/messaging/mail_guard_test.go`。
  2. **域名/扫描运行期同步与存储真实性**：`internal/settings/runtime_resolve.go` 新增 `ErrExternalPublishDisabled`、`ResolveDomainProvider`、`ResolveThreatScanner`、`ResolveFileScanner`、`EffectiveStorageConfig`；`cmd/worker/main.go`、`domain_worker.go`（`HandleVerify` 与 `HandleDetach` 双路径）、`worker.go`、`bio_worker.go`、`file_worker.go` 全部接入热解析且失败不回落；`cmd/{core-api,worker,edge-router}/main.go` 启动接入 `EffectiveStorageConfig`（DB 优先、环境变量兜底）；`BuildModuleRuntimeMeta`、`docs/runtime-config-matrix.md` 与 `apps/admin/src/pages/SettingsExtendedPages.tsx` 逐字段统一标注 `realtime` / `restart_required` / `env_only`（`readOnly`）/ `stored_only`；新增 `internal/moderation/runtime_sync_test.go`。
  3. **HTTP 文件全量流式扫描**：`internal/adapter/filescan/live.go` 在 `OpenContent != nil` 时流式发送 `application/octet-stream` 与 `X-Linketic-*` 头，严格校验 `totalSent`、SHA-256 及服务端回传 `bytes_scanned == totalSent` 方标 `FullScan=true`（样本模式强制 `FullScan=false`）；扩充 `live_test.go` 与 `file_worker_test.go`，保留 ClamAV 200 KiB 回归。
  4. **升级回滚判定与诚实沙箱演练**：`ops/upgrade/linketic-upgrade.sh`（严格 LF）记录 `prev_version`、移除 `systemctl restart ... || true`、强制重启与 `wait_healthy`（含版本匹配与 `/api/v1/plans`）通过后才记 `rolled_back`；`manual_db_restore_required` 仅在健康与版本校验通过后输出 `MANUAL_DB_RESTORE_REQUIRED=true` 且零调用 `pg_restore`；`scripts/upgrade-drill.mjs` 采用白名单受控 `sandboxBin`（精确省略 `pg_dump`，非 exit 127 误通过）覆盖全部 5 项沙箱演练与哨兵校验。
  5. **共用 Google GIS 加载器与安全页直达绑定**：新增 `apps/dashboard/src/lib/googleGis.ts`（幂等加载、失败移除节点可重试），`AuthPages.tsx` 与 `AccountPages.tsx` 共用；`/account/security` 支持直达/刷新绑定、取消清理、脚本失败提示与「重试加载」；新增 `tests/e2e/v112_remediation.spec.ts`。
  6. **Stripe `2025-03-31.basil` 适配**：`internal/billing/stripe_client.go` 固定 `Stripe-Version: 2025-03-31.basil` 并以 `?expand[]=payments` 兼容 Basil `payments.data` 与旧顶层字段；`stripe_callback.go` 解析 `api_version`、`parent.subscription_details.{subscription,metadata}` 与 `lines.data[].period`；新增 `internal/billing/stripe_basil_test.go` 覆盖全部 7 场景（首单、续费、失败、重复/乱序/孤儿恢复、预付、部分退款、全额退款）。
  7. **补查 1（邮件矩阵实证）**：源码实证重核 `qa/audit/mail-template-matrix.md`（总计 **40 套**：**已触发 15 套**、**待接入/保留 25 套**；`device` 已纠偏归待接入，`transfer` 与 `catalog.json` 一致），新增 `internal/messaging/mail_matrix_evidence_test.go` 经本地 Mailpit 实测 15 套投递成功。（顺带记录范围外待办：`internal/resources/quota.go:177` 构造 `quota` 邮件传空 `action_url`。）
  8. **补查 2（法律静态首屏 HTML 零草案）**：`apps/web/src/components/LegalDocPage.astro` 在 `!isLocalBuild && hasUnresolvedPlaceholders` 时直接于静态 HTML（含 `<title>`、`description`、JSON-LD、Alert、正文）渲染「审签发布准备中」，无 JS/慢网/API 失败均零草案、零 `{{` 占位符。
  9. **补查 3（免费 CI 覆盖增强）**：`.github/workflows/ci.yml` 在免费 `ubuntu-latest` 接入 `route_parity_check.mjs`、`m0_static_audit.mjs --report`、`upgrade-drill.mjs` 及 `axllent/mailpit` 服务容器实跑 `TestM0HealthAndIsolation|TestM1CoreFlow|TestM2`（注释诚实标注边界，未触发远端 CI）。
- **独立验证结果（`v112-verifier`，隔离环境 / 本地替身，零 SKIP）**：
  - `go test -v -count=1 ./internal/adapter/mail/... ./internal/messaging/...`：**PASS**（`mail` `4.521s`、`messaging` `3.715s`，含 `TestMailGuard_DisabledReadFailInvalidAndMailpit` 与 `TestMailTemplateQueueEvidence`）
  - `go test -v -count=1 ./internal/settings/... ./internal/moderation/...`：**PASS**（`settings` `1.712s`、`moderation` `6.420s`，含 `TestRuntimeSync_DomainGuardsHotSwitchAndStorage`）
  - `go test -v -count=1 ./internal/adapter/filescan/...`：**PASS**（`4.505s`，含 HTTP 全量/截断/少读/SHA 不匹配/超时/重试与 ClamAV 200 KiB 回归）
  - `go test -v -count=1 ./internal/billing/...`：**PASS**（`1.986s`，含 `TestStripeBasilLifecycle` 7 场景）
  - `D:\Git\bin\bash.exe -n ops/upgrade/linketic-upgrade.sh` & `node scripts/upgrade-drill.mjs`：**PASS**（8 项静态 + 1 项隔离自检 + 5 项沙箱演练）
  - `@linketic/dashboard` / `@linketic/admin` typecheck+build：**PASS**（最大 chunk `448.32 kB` / `329.30 kB`）
  - `PUBLIC_SITE_ORIGIN=https://www.linketic.com pnpm --filter @linketic/web build`：**PASS**（9 页 `legal/*/index.html` 全为 `审阅草案=0`、`{{=0`、`product/legal/=0`）
  - Playwright `v112_remediation.spec.ts`（`desktop-1440`）：**4 passed (`13.3s`)**
  - `qa/validate.py`、`route_parity_check.mjs`（V1 205/205）、`m0_static_audit.mjs --report`（0 findings, 18 warnings）、`ci.yml` YAML 校验、LF `gofmt`（`DIRTY_COUNT=0`）、`go vet ./...`、`go build ./...`：**全部 PASS**。
- **尚未真实联调 / 范围外待办**：真实公网 SMTP/SES 外发、Cloudflare 外部写操作、Web Risk/HTTP 扫描网关、Google OAuth 生产 Client ID 回调、Stripe `2025-03-31.basil` 真实账号与 Webhook、Linux 宿主机 systemd 升级/回滚、GitHub Actions 远端 CI 运行（待推送后触发）、9 份法律审签/5 档定价审批/品牌母版，以及 `internal/resources/quota.go:177` 空 `action_url` 修复。

## 2026-12-26 · v1.1.1 仓库复核与整改（fix/v1.1.1-audit-remediation）

- **分支与边界**：基于 `main`（`376c50a` / Tag `v1.1.1`）创建本地独立分支 `fix/v1.1.1-audit-remediation`；未推送远程、未合入 `main`、未触碰测试服与生产环境。
- **已修复项（P0 → P1 → P2 + 复核期间发现的附带问题）**：
  - **数据库增量迁移 `007`**：新增 `db/postgres/007_billing_orders_and_legal_snapshots.sql`（`billing_checkout_sessions` 表、`invoices` 支付关联字段、`provider_events` 对账状态字段、`legal_versions` 不可变发布快照字段），`internal/platform/version/version.go` 对齐 `ExpectedSchema = 7`。
  - **P0-01 / P0-02（Google GIS Nonce 与 GitHub PKCE S256）**：`internal/adapter/oauth/live.go` 导出 `PKCEChallengeS256`；`internal/auth/m2_social_privacy.go` 修复 PKCE S256 挑战、live Google 返回空 `authorization_url` 与 `expires_in`、强制校验 `nonce`、绑定成功入队 `identity_linked` 邮件；`apps/dashboard/src/pages/{AuthPages,AccountPages}.tsx` 严格改为先调 `startSocialAuth` 再以同 `nonce` 初始化 GIS（含自动重建事务与内联绑定）。
  - **P0-03（统一运行期配置源与环境总开关）**：新增 `UPGRADE_ALLOW_LIVE_EXEC`（默认 `false`）与 `internal/settings/runtime_resolve.go`；`ALLOW_REAL_EMAIL=false` 拦截 `smtp`/`ses` 真实发信、`ALLOW_PAID_CHECKOUT=false` 锁定 `billing_effective_mode=disabled`；统一 `/api/v1/meta` 与设置页版本为 `version.Version`（`"1.1.1"`）；8 个后台设置 GET 接口全部返回 `runtime_meta` 并在 `apps/admin/src/pages/{SettingsCorePages,SettingsExtendedPages}.tsx` 全量挂载 `<RuntimeMetaBanner />`；热读取 DB OAuth 配置并校验开放注册开关；附带修复 `defaultGeneral()` 在 `IsDevOrTest() && local_fixture` 下默认启用模拟 Google/GitHub 登录（显式保存仍可覆盖）；新增 `docs/runtime-config-matrix.md`。
  - **P0-04（Stripe 结账关联、动态密钥与合规退款）**：`internal/billing/{stripe_client,stripe_callback,service}.go` 与 `internal/staff/m7_handlers.go` 补齐 `billing_checkout_sessions` 持久化与 `client_reference_id`/`subscription_data[metadata]`、`CreateRefund` 优先解析 `ch_*`/`pi_*`（严禁传 `in_*`）、动态读取 Webhook 密钥、孤儿业务事件标 `needs_reconciliation` 并返 HTTP `500`。
  - **P0-05（在线升级安全加固）**：`internal/staff/{upgrade,disk_unix,disk_windows}.go` 磁盘未知 fail-closed、`UPGRADE_ALLOW_LIVE_EXEC=false` 拒绝真实执行/回滚（演练可用）；`scripts/build-release.ps1` 对齐 `target_schema_version=7` 与组件元数据；加固 `ops/upgrade/linketic-upgrade.sh`（`pg_dump`/`pg_restore --list`、`backup-manifest.json`、单事务 SQL、健康与版本核验、拒绝自动覆盖 DB）；新增 `scripts/upgrade-drill.mjs`（探测 `D:\Git\bin\bash.exe`）。
  - **P0-06（全量流式文件扫描与失败重试）**：`internal/adapter/filescan/{filescan,live}.go` 与 `internal/moderation/file_worker.go` 改为 `OpenContent` 全量流式扫描，读取/扫描异常保持 `files.scan='pending'` 并返回可重试错误。
  - **P1 / P2 收口**：`legal_versions` 发布态不可变快照与未替换 `{{...}}` 拒绝（`400 unresolved_legal_tokens` / `409 version_immutable`）；`apps/web/src/components/LegalDocPage.astro` 非本地域名隐藏未发布草案占位符；新增 `qa/audit/mail-template-matrix.md`（40 套模板映射）、`tests/contract/route_parity_check.mjs`（205/205 V1 + 6 V1.1 规划）；`scripts/release-gate.mjs` 分组展示环境阻塞与人工签批项（零伪造审批）；`internal/httpapi/routers.go` 回退版本对齐 `1.1.1`；`apps/dashboard/src/pages/BillingPage.tsx` 支持 `billing_effective_mode` 与 `?checkout=success|cancelled`，**复核期间发现并修复两处问题**：将 `checkoutParam` `useEffect` 上移至提前 `return` 之前消除 React Hooks 顺序违例，并将副标题与「沙箱计费提示」改为按计费模式动态呈现。
- **验证命令与实测结果（本地隔离/协议替身）**：
  - 迁移与数据库：`pnpm db:migrate`（`linketic_dev`、`linketic_test` 均达 version `7`）、`qa/db-smoke.sql`、`cmd/seed` — **PASS**。
  - 契约与静态审计：`qa/validate.py`（`211 ops / 19 schemas / 30 cases / 40 mail / 9 legal`）、`node tests/contract/route_parity_check.mjs`（`205/205 V1, 0 missing, 6 V1.1`）、`node tests/security/m0_static_audit.mjs --report`（`findings: 0, warnings: 17`）— **PASS**。
  - 升级脚本演练：`node scripts/upgrade-drill.mjs`（`D:\Git\bin\bash.exe -n` + 6 项静态检查 + 2 次沙箱演练）— **PASS**。
  - Go 编译与单测：`go vet ./... && go build ./... && go test -count=1 ./...`（**28/28 包全 PASS，0 skip**）；新增定向回归：`TestP0_02_GitHubPKCE_S256_EndToEnd`、`TestP0_01_GoogleTransactionNonceAndLinkAudit`、`TestP0_03_RuntimeGuardsAndUnifiedVersion`、`TestP0_03_And_P0_04_StripeCheckoutWebhookAndRefund`、`TestP0_06_FileWorkerFullStreamAndRetryOnReadError`、`TestV9OverviewAndSystemSettings`、`TestV9OnlineUpgradeLifecycleAndSecurity` 均 **PASS**。
  - Go 集成测试（`tests/integration/...`，`-tags=integration`，连隔离 4 服务 + Mailpit）：`TestM0ProductionGuard`、`TestM0HealthAndIsolation`、`TestM1CoreFlow`、`TestM2PasswordRecoverySessionsAndMFA`、`TestM2SocialAndLastCredential`、`TestM2TeamInviteTransferAndClosure` — **6/6 PASS**（Mailpit 累计 `456` 封）。
  - 前端构建：`pnpm typecheck && pnpm build`（零 `>500 kB` chunk，`BillingPage.tsx` 与 `SettingsExtendedPages.tsx` 改动后已分别复跑 `@linketic/admin` 与 `@linketic/dashboard` 类型检查与构建）— **PASS**。
  - Playwright E2E（`--config tests/e2e/playwright.config.ts`，系统 Chrome `channel: 'chrome'`）：
    - `m0.smoke.spec.ts`（4 视口：`desktop-1440`/`tablet-768`/`mobile-390`/`mobile-320`，`web` 经 `astro dev` 代理验证 `/api/v1/seo=200` 与 `/api/v1/staff/me=404`；注：裸 `astro preview` 不挂载 Vite 代理故 `/api/v1/seo` 返回 404）— **12/12 PASS**。
    - `m1.flow.spec.ts`（`desktop-1440`）— **1/1 PASS**（15.8s）。
    - `v111_remediation.spec.ts`（`desktop-1440`，含 GIS nonce 时序、键盘焦点、亮暗主题、390px 无溢出、后台 500 失败态与环境锁横幅、`billing_effective_mode=disabled` + `?checkout=cancelled`）— **3/3 PASS**（零 `pageerror`，截图落盘 `artifacts/audit/v111-remediation/`，未入库）。
    - `m8.final.spec.ts`：**1 skipped**（未注入 `M8_E2E_EMAIL`/`M8_E2E_PASSWORD`/`M8_E2E_WS_SLUG`）。
- **未验证项 / 外部待办**：真实 Google OAuth / One Tap、GitHub OAuth、Stripe 正式/沙箱收单与退款、SES/SNS 投递与退信投诉、Cloudflare 自定义域与公网 DNS、Web Risk / ClamAV 真实服务联调；9 份法律文件正式法务审签、5 档套餐正式定价审批、最终矢量品牌母版；本分支的 Linux `go test -race` CI 复跑（待授权推送后触发）；另记录 1 处轻微视觉瑕疵：1440px 下后台支付设置右侧 `Stripe Webhook Endpoint` 输入框末尾字符 `e` 边缘略紧。

## 2026-12-26 · v1.1.1 发布收口（P2 弱口令提示去重、版本号对齐、公开仓库脱敏与 GitHub Release 准备）

- **P2 修复**：`packages/ui/src/components/PasswordStrengthMeter.tsx` 新增可选 `hideReason` 属性，并在 `invalid={true}` 时自动隐藏强度条下方的重复弱口令警告（未提交前由强度条实时提示 1 次，提交拦截后仅在输入框 `Field` 下方提示 1 次，修改输入清空报错后无缝恢复实时提示）。
- **版本与仓库 hygiene**：`internal/platform/version/version.go` 默认 `Version` 与 `scripts/build-release.ps1` 默认版本参数对齐为 **`1.1.1`**（保持 `ExpectedSchema = 6`）；`.gitignore` 追加 `.agents/` 防止本地代理记忆/规则文件入库。
- **公开仓库脱敏**：清理 `PROGRESS.md` 与 `qa/audit/ui-ux-report.md` 中的测试服公网 IP、主机 SSH 指纹、临时引导环境文件与受限凭据文件路径。
- **发布流程**：通过 `release/v1.1.1` 分支提交推送并经由 PR 跑通 GitHub Actions 全部 3 个作业（含 Linux `go test -race`），合并 `main` 后构建 `v1.1.1` Linux amd64 发行包与 `SHA256SUMS`，推送附注 Tag `v1.1.1` 并发布 `--prerelease` 候选版本。

## 2026-12-26 · V9.1 强密码规则升级、复选框像素对齐、空提交自动聚焦与「安全校验」统一（已上线测试服并验收通过）

- **核心交付与本地验收（未 commit/push）**：
  - 后端与前端默认密码最小长度统一为 **`8` 位**（支持范围 `8–32` 位，始终强制大写/小写/数字/特殊符号 **4 类混合**并拦截常见弱口令）；注册页上线 `<PasswordStrengthMeter />` 与 5 组弱密码硬拦截、修复 `onBlur` 布局抖动、两条条款复选框实测精确 **`16×16`、`leftDiff: 0px`**；全局文案统一为 **「安全校验」** 并清除开发版本号字样；客户登录/注册与后台登录空提交严格 **`0` 写请求** 并自动聚焦邮箱框（非 `BODY`）。
  - 本地回归：`qa/validate.py`（211 ops / 40 邮件）、`pnpm typecheck && pnpm test && pnpm build`、Playwright `m0.smoke` **12/12 PASS**、`m1.flow` **1/1 PASS（15.4s，`#426`）**；专项 UX 实测（`ux-auditor #428`）：**0 P0 / 0 P1**（1 处弱口令重复提示属非阻断 P2）。
- **测试服 V9.1 增量部署与外网强密码硬拦截验真（`ALL_V91_EXTERNAL_CHECKS=PASS`）**：
  - 备份路径：**`/opt/linketic/bak-v91`**（权限 `700`）；注入 `Version=1.1.1-v9.1`、`GitCommit=a6c8a86` 交叉编译 Linux `amd64` 4 个服务并重新构建 3 套 staging 静态站点（`20,270,313` B），原子替换重启后 5 个 systemd 服务全 **`active`**、`18080–18084` `livez`/`readyz` 全 **`200`**、`CADDY_ASK_UNVERIFIED = 403`、`TMP_CLEAN=OK`。
  - `system_settings('general')` 核查为 **`0 rows`**（无旧默认 `min_password_length: 15` 残留）；`GET https://app.linketic.com/api/v1/meta` 实返 **`min_password_length: 8`**；`GET https://app.linketic.com/register` 返回 **`200`**。
  - 外网强密码硬拦截实测（合法 `RegisterInput` 含线上 `legal_versions` UUID 与内置 SVG 校验码）：`12345678` → **`400`**（提示需含大写/小写/特殊符号）；`Abcdefg1` → **`400`**（提示需含特殊符号）；`USERS_BEFORE=0 USERS_AFTER=0`（零账号落库）。
  - 管理台超管登录核验 **`version=1.1.1-v9.1`**、**`db_schema_applied=6`**、**`helper_configured=true`**，退出后 **`live_staff_sessions=0`**。
- **未验证项**：弱口令拦截提示略微重复（`#428` P2）未在本轮改动；未创建 commit 或推送远程。

## 2026-12-26 · V9 宽屏重做 + 13 项系统设置中心 + 在线升级体系 + 页眉/IME 验证码修复（已上线测试服并验收通过）

- **交付与验收状态**：本地全部开发、构建、迁移 `v6`、契约校验、Go 测试、Playwright `m0.smoke` / `m1.flow` / `m8.final`、三视口严苛 UX 实测（0 P0 / 0 P1）及测试服部署与外网全链路验证均已完成（未 commit/push）。
- **核心交付范围**：
  1. **数据库迁移 `005` + `006`**：新建 `db/postgres/005_system_settings.sql`（`system_settings` / `mail_template_overrides` / `legal_doc_overrides`）与 `db/postgres/006_online_upgrade.sql`（`upgrade_runs`），本地 `linketic_dev`、`linketic_test` 与测试服 `linketic_staging` 均已升级至 **`version_id=6`**。
  2. **后端 13 项系统设置中心 + 在线升级与自动回滚体系（`go-backend #378/#386/#389`）**：
     - 统一 AES-256-GCM 加密存储敏感凭证（`has_*`/`clear_*`，绝不回传明文或入审计）。
     - `internal/settings/{service,extended}.go` + `internal/staff/{settings_handlers,settings_extended_handlers,upgrade}.go`：总览 KPI（`/api/v1/staff/overview`）、基础与品牌（含副标题/ICP/公告/维护模式/开放注册/OAuth/密码与注销策略）、SEO 与推广（含公开 `GET /api/v1/seo`）、法律主体与 9 文档发布（含公开 `GET /api/v1/legal/public/{slug}`）、存储与分发、域名与证书、邮件服务（含实时测试发信）、40 套邮件模板覆盖与亮/暗预览、5 档套餐配额与定价、支付渠道（Stripe/支付宝/微信）、安全与风控、人机验证、工单与数据留存（运行时已对接 `tickets.go`）；以及 **在线升级体系**（`internal/platform/version`、SSRF 防护检查更新、6 项预检、SHA-256 与防穿越包上传、dry-run 演练与解耦 helper、回滚、`ops/upgrade/linketic-upgrade.sh`、`scripts/build-release.ps1`）。
     - `pnpm generate`、`qa/validate.py`：**`PASS 211 operations, 19 standalone schemas, 30 cases, 40 Chinese messages, 9 legal docs`**；`go vet ./...` 与 `go test -count=1 ./internal/...`（**25 ok / 0 FAIL**，含 `TestV9OverviewAndSystemSettings`、`TestV9OnlineUpgradeLifecycleAndSecurity`）。
  3. **组件库 `packages/ui`（`ui-core #375`）**：彻底根治 `CaptchaWidget` 中文 IME 截断出上分号 `B'G'`（去 DOM `maxLength=4`、`compositionstart/update/end` 全角转半角与正则剥离），新增 `lk-shake` 抖动、红框校验态与 `.lk-btn-incomplete`。
  4. **官网 `apps/web`（`web-ui #376/#385`）**：移除首页顶部多余 `.hero-status-pill`；修复 `.site-header-bar` 全状态有限 `max-width` + GPU `transform` 彻底消除滚回顶部跳全栏横条；法律页接入 `/api/v1/legal/public/{slug}`；`BaseLayout.astro` 静默接入 `/api/v1/seo` 动态同步（严格保留显式 `noindex` 页）。
  5. **客户控制台 `apps/dashboard`（`app-console #380/#401/#409`）**：`.dash-content` 居中宽屏重做（`max-width: 1520px`）；重构数据驱动概览页 `/`（4 列 KPI 卡 + 配额条 + 最近资产，补齐 `creations`/`seats`/`rpm` 中文映射）；登录/注册/找回/重置页移除空值顶部 Alert 与可点击校验按钮上的 `aria-disabled`、未填满禁止发请求并触发 `.lk-shake` 红框行内提醒；非本地环境隐藏「本地测试模式」模拟文案。
  6. **运营后台 `apps/admin`（`admin-ui #383/#390/#392/#400/#408`）**：`.adm-content` 居中宽屏重做（`max-width: 1640px`）；主侧栏清爽收敛为 5 大中文分组；新增数据驱动工作台 `OverviewPage`；构建 **3 大类 · 13 项完整系统设置中心**（统一 `SettingsLayout` 二级导航、SEO SERP/OG 实时预览、40 套邮件模板三段隔离预览、测试发信、套餐定价编辑器、7:5 双栏人机验证、`UpgradeSettingsPage` 在线升级与回滚控制台并放宽步骤日志容器留白）；后台登录页同步接入防空抖动与 IME 验证码。
  7. **本地全量回归与三视口严苛 UX 验收（`qa-verifier #394/#403` & `ux-auditor #405`）**：
     - `pnpm typecheck && pnpm test && pnpm build` 全绿（零 `>500 kB` 警告，零 `/art/`）；`m0_static_audit` **`findings: 0`**。
     - Playwright E2E：`m0.smoke.spec.ts` **12/12 PASS**、`m8.final.spec.ts` **1/1 PASS**、`m1.flow.spec.ts` **1/1 PASS（15.5s，`#403`）**。
     - 三视口（`1920×1080` / `1440×900` / `390×844`）UX 实测：**0 P0 / 0 P1**（官网无胶囊且页眉回顶全程 `<=1200px`、登录/注册防空 0 写请求+抖动红框、中文 IME `b'g'h'a`→`BGHA`、13 项设置页 1920 宽屏 `98.3%` 零空白、SEO 预览联动、Mailpit 测试发信、在线升级预检与 Dry-run 演练至终态全过；P2 中 `creations` 英文键与步骤日志末行裁切已在 `#408/#409` 收口并构建上线）。
  8. **测试服 V9 部署与外网全链路验真（`ALL_V9_EXTERNAL_CHECKS=PASS`）**：
     - 备份路径：**`/opt/linketic/bak-v9`**（已备份原二进制、`product/{mail,legal}`、3 套静态站点与 `Caddyfile`，权限 `700`）。
     - 注入版本信息（`1.1.0-v9`, `a6c8a86`）交叉编译 Linux `amd64` `core-api`/`worker`/`edge-router`/`analytics-worker` 与 3 套正式域名静态产物；原子部署并升级 `linketic_staging` 至 **`version_id=6`**（`system_settings`/`mail_template_overrides`/`legal_doc_overrides`/`upgrade_runs` 均已创建）。
     - 已部署 `/opt/linketic/ops/linketic-upgrade.sh`（LF，`chmod 700`）与 `/opt/linketic/releases`（`chmod 700`），并在 `/opt/linketic/.env` 幂等追加 `UPGRADE_HELPER_CMD` 与 `UPGRADE_DIR`（未改动已有密钥与 Basic Auth）。
     - 5 个 systemd 服务全部 **`active`**；`18080–18084` `livez`/`readyz` 全 **`200`**；`CADDY_ASK_UNVERIFIED = 403`；`www` 站原有 `/api/v1/*` 反代完好无须改动 `Caddyfile`。
     - 外网 HTTPS 实测：无认证访问 `www/` 返回 `401`；带门禁访问 `www/`（`pill=False`, `old_pill_in_dom=False`）、`/api/v1/seo`、`/api/v1/legal/public/terms`、`app/login`、`app/tickets`、`app/api/v1/meta`（含 5 个 V9 动态字段）全 **`200`**；`admin` 超管登录 → `GET /api/v1/staff/overview` `200` → **全部 13 项系统设置接口全 `200`**（`version=1.1.0-v9`, `db_schema_applied=6`, `helper_configured=true`）→ `POST /api/v1/staff/system/upgrade/preflight` `200`（`checks=6`）→ 退出，核验 **`live_staff_sessions=0`**、`TMP_CLEAN=OK`。
- **未验证项**：真实外部第三方（公网 DNS/Cloudflare API、生产 SES/SNS、支付网关、搜索引擎真实抓取）联调、Linux `-race` 竞态检测，以及线上真实触发一次升级包替换/回滚；#408/#409 极小打磨与表单防空 `.focus()` 细节未另行重拍截图（另 `astro preview` 本地预览下 `/api/v1/seo` 404 不影响线上 Caddy 反代）。

## 2026-12-26 · V8 双端工单、超管直通、邮件美化、9 份法律审阅稿、SEO/GEO 与测试服上线

- **安全与合规审计报告**：详见 [v8-security-seo-audit.md](qa/audit/v8-security-seo-audit.md)（独立审查 **0 P0**；捕获的 **3 项 P1** 与 **4 项 P2** 已全部由 `go-backend #360` 修复并补齐回归单测）。
- **核心交付范围（未 commit/push）**：
  - **数据库增量迁移 `db/postgres/004_tickets_and_super_admin.sql`**：新建双端 `tickets` / `ticket_comments` 表；动态移除 `moderation_actions` 硬性 `reviewed_by` CHECK 约束改为服务层角色拦截；引用 `staff(id)` 外键平滑调整为 `ON DELETE SET NULL` / `ON DELETE CASCADE`。
  - **后端安全与业务**：新增 `internal/httpapi/client_ip.go` 可信代理 ClientIP 解析（规范化 IPv4-mapped IPv6、拒绝 CRLF/IPv6 zone）及安全响应头（`X-Frame-Options`、`X-Content-Type-Options`、`Referrer-Policy`、`Permissions-Policy`）；上线双端工单（防 IDOR、内部备注严格隔离、状态机前置校验、参数校验）、`super_admin` Root 直通（保留防锁死与非超管双人复核约束）、删用户级联关闭个人空间并吊销 `api_keys` / 待接受 `invitations`；`product/mail/{layout.html,layout.txt,catalog.json}` 升级为响应式暗色自适应 **40 条**中文邮件模板（含 `ticket_created`/`ticket_replied`/`ticket_resolved`）；重塑全部 **9 份**国际化 `product/legal/*.md` 审阅草案（保持 `noindex`）。
  - **三端前端与 SEO/GEO**：控制台新增 `/tickets`（展示提交 IP、4 步进度条）并修复双兜底域名表单宽度及左侧工单卡片 `lg:self-start`（#367）；管理台新增 `/tickets` 流转与超管直通审批/删除确认框、隐藏超管阻塞式 `review_of`、工作台补齐「工作空间」与「隐私请求」达成 **12 项 3×4 齐整满行**（#368）；官网新增 `robots.txt`、`sitemap.xml`（25 条）、`llms.txt`、`llms-full.txt`、`og-card.png`（1200×630）与 `/help` 工单引导。
- **本地全量验收结果（`qa-verifier #362` & `ux-auditor #364`，均 exit 0）**：
  - 本地 `linketic_dev` 与 `linketic_test` 均已迁移至 **`version_id=4`**。
  - `go vet ./...`、`go test -v -count=1 ./internal/...`（**26/26 包全 PASS**，含 `TestClientIPTrustBoundaryAndSecurityHeaders`、`TestAll40ChineseMailTemplates`、`TestV8TicketsAndSuperAdminRoot`）。
  - `qa/validate.py`：**`PASS 174 operations, 19 standalone schemas, 30 cases, examples and product JSON`** + **`PASS 40 Chinese messages...`**；`node tests/security/m0_static_audit.mjs --report`：**`findings: 0`（零阻断）**。
  - `pnpm typecheck && pnpm test && pnpm build`：全绿（零 `>500 kB` chunk 警告，零 `/art/` 残留）。
  - Playwright E2E：`m0.smoke.spec.ts` **12/12 PASS（严格 0 条 401）**、`m1.flow.spec.ts` **1/1 PASS**、`m8.final.spec.ts` **1/1 PASS**（已适配内置验证码与定制下拉组件）；深度 UX 实测 **0 P0 / 0 P1**（2 项 P2 已在 #367/#368 收口）。
- **测试服 V8 部署与外网全链路验证（已通过，零脏数据）**：
  - 备份路径：`/opt/linketic/bak-v8`（已备份原二进制、`product/{mail,legal}`、3 套静态站点与 `Caddyfile`）。
  - 数据库增量迁移：`linketic_staging` 已从 `v3` 安全升至 **`version_id=4`**，`tickets` & `ticket_comments` 已创建，`reviewed_by_check_count = 0`。
  - 交叉编译 Linux `amd64` `core-api`/`worker`/`edge-router` 与 staging 域名静态产物（`PUBLIC_SITE_ORIGIN=https://www.linketic.com` 等）已原子部署；`Caddyfile` 安全补齐 `Referrer-Policy: strict-origin-when-cross-origin` 并通过 `caddy validate` 平滑重载（保留 `DOMAIN_MODE=caddy`、`on_demand_tls` 与 Basic Auth 门禁）。
  - 服务状态：`caddy` / `linketic-core-api` / `linketic-edge-router` / `linketic-worker` / `linketic-analytics-worker` 全部 **`active`**；`18080–18084` `livez`/`readyz` 全 **`200`**；`CADDY_ASK_UNVERIFIED = 403`。
  - 外网 HTTPS 实测（`ALL_V8_EXTERNAL_CHECKS=PASS`）：无认证访问 `www/` 返回 `401`；带门禁访问 `/`、`/pricing`、`/developers`、`/help`（含工单 CTA）、`/status`、`/contact`、`/legal/privacy`（含结构化表格）全 **`200`** 且含 `nosniff` / `HSTS` / `Referrer-Policy`（API 端含 `Permissions-Policy`）；`/robots.txt`、`/sitemap.xml`（**25** 条，零 `127.0.0.1`）、`/llms.txt`、`/llms-full.txt`、`/og-card.png`（`200 image/png`）与 `app/tickets` 全 **`200`**；`admin` 超管登录 → `/api/v1/staff/me`（`role=super_admin`）→ `/api/v1/staff/tickets` → 创建内部审批工单 → 直通 `approve` → `DELETE` 清理 → 退出全部成功，核验 **`live_staff_sessions=0`**、**`test_tickets_remaining=0`**。
- **未验证项**：真实外部第三方（公网 DNS/Cloudflare API、生产 SES/SNS、支付网关、搜索引擎真实抓取）联调与 Linux `-race` 竞态检测（Windows 环境未运行）；正式上线前 9 份法律审阅稿仍须法务填齐占位符并审签；#367/#368 极小布局打磨已构建上线，未再单独重拍截图。

## 2026-12-25 · V4 全栈安全能力补齐 + 额度 ≤10% 规范暂停检查点（待切入 V4.5 3D 视觉资产与测试服上线）

- **暂停原因**：Gemini 5 小时剩余额度降至 **`9%`**（重置时间 **`2026-12-26 00:45:11 +08:00`**），按用户最高优先级指令**规范暂停**；全部 6 名在途 Worker 已安全 `[done]` 落盘，无半途写入文件，未启动 V4.5 3D 图片生成与测试服同步。
- **已落地并本地验证通过（Wave 1 + Wave 2 全绿，未 commit/push）**：
  1. **后端全栈（`go-backend #270`）**：
     - 增量迁移 `db/postgres/003_super_admin_and_captcha.sql`（扩展 `staff.role` 含 `'super_admin'`、新增邮箱/Argon2id 密码列；新建 `captcha_settings` 单例表默认 `'builtin'` 与 `captcha_challenges` 一次性挑战表）；本地 `linketic_dev` & `linketic_test` 均已升级至 **v3**。
     - 新建 `internal/captcha/{service,builtin,providers,captcha_test}.go`：支持内置 4 位无歧义一次性 SVG 图形验证码 + Cloudflare Turnstile / Google reCAPTCHA（v2+v3）/ hCaptcha / 极验 GeeTest v4 真实官方 HTTP 验签适配器（密钥 AEAD 加密存 `secrets_cipher`、乐观锁 `version`）。
     - `internal/staff/`：全环境挂载 `GET /staff/auth/bootstrap`（HTTP 200，绝不未登录返 401）、`POST /staff/auth/login`、`GET/POST /staff/auth/captcha/*`、`GET/PUT /api/v1/staff/captcha`、`POST /api/v1/staff/staff`（仅 `super_admin`）；保留 `dev-login` 仅 `IsDevOrTest()`；支持 `STAFF_BOOTSTRAP_*` 幂等引导。
     - `internal/auth/`：支持 `confirm_password` 校验与登录/注册/找回密码动态人机验证；同步更新 `contracts/openapi.yaml`（**160 ops / 37 中文消息**，`qa/validate.py` PASS）与 `packages/api-client/src/schema.d.ts`。
     - `go vet ./...`、`go test -count=1 ./internal/{captcha,auth,staff,httpapi,platform/config}/...` 及真实端到端 `W1A_LIVE_FULL_PASS` 全通过。
  2. **共享设计系统（`ui-core #266`）**：新建 `packages/ui/src/styles/typography.css`（8 级中文排版标尺与行高/字距）、去箭头与去除三色荧光渐变的克制 `Button`、中性细边 `6px` 语义圆点 `StatusBadge`、无虚线开放式 `EmptyState`、以及共享 `<CaptchaWidget />`（`pnpm --filter @linketic/ui typecheck` exit 0）。
  3. **官网（`web-ui #273`）**：新增 `HomeFeatureDemos.tsx` 3 个可点击实时产品微演示；扁平单层 `HomeComposer`；删除全站 `<polygon>` SVG、滥用箭头与塑料胶囊；`pnpm --filter @linketic/web typecheck && build` PASS（26 页，零报错）。
  4. **控制台（`app-console #275`）**：新增 `RequireAuth` 守卫（未登录强制跳 `/login?next=<安全路径>`，不闪侧栏）；`RegisterPage` 新增「确认密码」+ `<CaptchaWidget />`；`LoginPage`/`ForgotPasswordPage` 接入 `<CaptchaWidget />`；修复 `CreateUrlDrawer.tsx:83` `clearTimeout` 清理；去 AI 味（零箭头/渐变/嵌套/`<polygon>`）；`pnpm --filter @linketic/dashboard typecheck && build` PASS（零 `>500 kB` 警告）。
  5. **运营后台（`admin-ui #274`）**：新增 `RequireStaffAuth` 守卫 + 改调非 401 `GET /staff/auth/bootstrap`；`StaffLoginPage` 改为真实邮箱+密码+`<CaptchaWidget />`（`dev-login` 仅开发模式显示）；新建 `CaptchaSettingsPage.tsx`（`/security-captcha` 6 档切换与 4 场景开关）与 `StaffManagementPage.tsx`（超管建员工/改角色/重置密码）；`pnpm --filter @linketic/admin typecheck && build` PASS。
  6. **访客边缘页（`edge-worker #269`）**：删除全部四角 `<polygon>` SVG，同步极简排版与 `6px` 圆点标签，严格保持零 `<script>` CSP；`go test -v -count=1 ./internal/edge/...` PASS（3.162s）。
- **精确恢复入口（待额度恢复至 >10% 或用户切至 Claude 100% 额度后立即执行）**：
  1. **Step 2**：用 `image-generator` 生成 **6 张 Cinema4D / Octane 级真实 3D 磨砂玻璃雕塑视觉资产**（`hero-prism-{dark,light}`、`art-cube-frost`、`art-orbs-glass`、`art-prism-trust`、`art-layers-cta`）落入 `apps/web/public/art/`，彻底替代手画多边形与死板纯白/纯黑。
  2. **Step 3**：调整 `packages/ui/src/styles/tokens.css` 为通透有呼吸感的 **晨雾冰蓝日间（`#eef4ff`）** 与 **深海曜石夜间（`#0b0e1e`）**（**绝不回退 V4 去 AI 味纪律**：保留零箭头垃圾、零半底色塑料胶囊、零嵌套容器、8 级中文排版与全部新增安全功能！）；在 `apps/web` 集成 6 张 3D 图板 + 60fps `lerp` 阻尼视差 + 精致双彗星轨道流光 + 顺滑跑马灯；微调 `internal/edge` 与认证页柔和 CSS 光雾背景。
  3. **Step 4**：`ux-auditor` 抓拍 `artifacts/audit/ux-v45-after/`（含未登录跳登录、确认密码+验证码、超管配置页、3D 资产与动效），Coordinator 人工眼检；`qa-verifier` 跑全量 Go/前端/Playwright 回归。
  4. **Step 5**：构建 Linux `amd64` 4 服务 + staging 3 端静态产物 + `003` 迁移，安全增量部署至 `测试服（IP 已脱敏）`（保留 `.env`/DB/Gmail SMTP/Basic Auth，创建真实 staging `super_admin` 凭据仅存 `测试服受限凭据文件（路径已脱敏）`），完成外部 HTTPS 与真实超管登录验收。

## 2026-12-25 · V3 日夜双世界全系统 UI/UX 与真实动效彻底重构（2 轮严苛眼检收口）

- **改动范围（未 commit/push，既有 `MAIL_MODE=smtp` 与全部业务功能完好保留）**：
  - Wave 1（`ui-core`：`DESIGN.md`、`packages/ui/**`）：建立日间「天光晨雾 · 极光玻璃 · 暖杏纸感」（`--bg #eef4fc`）与夜间「曜石深海 · 晶体折射」（`--bg #080915`）双世界令牌（保留全部既有变量名向后兼容）；新增 `Skeleton` 骨架屏与 `ArrowRight`/`Sparkles`/`Layers`/`Sun`/`Moon` 图标导出；扩展 6 档高定按钮工艺（`primary` 立体渐变、`aurora` 三色流转、`bubble` 双层底部内发光、`outline-glow` `mask-composite` 渐变描边）+ 悬停箭头右移 `5px` + `:active scale(0.965)` + 松开波纹；升级 `ThemeToggle` 为 `420ms` 圆形 `clip-path` View Transition 扩散；修复 `base.css` `.lk-skip-link` 在 `prefers-reduced-motion: reduce` 下误露的共享样式 bug。
  - Wave 2A（`web-ui`：`apps/web/**`）：新增 `src/lib/motion.ts`（安全渐进式 `[data-lk-reveal]`、rAF 节流 `[data-lk-parallax]`、`[data-lk-spotlight]` 单卡光标聚光灯）；重做双世界液态玻璃吸顶导航 + 4 栏产品 Mega-Menu（悬停锁定与 `Esc` 关闭）；首页重做为完整 6 段（日夜双世界 Hero + 双彗星对向轨道工作台 + 6 卡无缝跑马灯 → 3 屏左右交错 3D 几何/微界面 SVG 图腾 → 6 卡光标聚光灯水平并排矩阵 → 双拼暖杏薄荷/曜石信任治理区 → 暖奶油纸感 FAQ 手风琴 → 三层悬浮玻璃菱形收口舞台）；`/pricing` 改为 4 列宽敞网格（专业版极光描边锚点）+ 全宽独立「企业定制版」横幅；同步升级全部 26 静态页。
  - Wave 2B（`app-console`：`apps/dashboard/**`）：彻底清除控制台首页「缓存按 wid 分区 / slug 解析 / 员工路径 404」等工程师调试废话，重做欢迎与快捷行动带 + 4 张真实业务摘要卡 + 空间卡网格 + 快速上手双栏；重做日夜双世界认证舞台、拖拽文件舞台、阅后即焚开关卡、Bio 手机/桌面联动双主题预览；全局接入 `Skeleton`；修复 `BioPage` 空态文案与主色按钮、`FilesPage` 主次按钮层级。
  - Wave 2C（`admin-ui`：`apps/admin/**`）：彻底删除 `WorkbenchPage` 内部代理地址调试提示；`IsolationBanner` 收敛为 32px 紧凑安全身份条；重做员工职责摘要卡、分组快捷网格、双世界认证舞台与主从双栏列表（`1440×900` 零列截断、`390×844` 零横向溢出）并接入 `Skeleton`。
  - Wave 2D（`edge-worker`：`internal/edge/{pages,bio_serve,text_serve}.go`）：100% 纯 CSS + 内联 SVG 重构（严格维持无脚本 CSP，零 `<script>`、零外部字体/CDN），覆盖公开 Bio `minimal_light`/`carbon_dark`、文本/Markdown/代码阅读器、阅后即焚确认页与密码/限次/OG/状态/404 页。
- **独立 2 轮视觉与动效验收（`ux-auditor`：`artifacts/audit/ux-v3-round1/` → `ux-v3-round2/`，121 组截图）**：
  - 日夜亮度差：日间 Hero `lum=0.880` vs 夜间 Hero `lum=0.011`（80 倍清晰反差）。
  - 真实动效断言全 PASS：双彗星 `cometCount=2`（`lk-orbit-travel`, `10s`, `running`）、跑马灯（`lk-marquee-scroll`, `42s`, `running`）、视差 `7/10` 真实位移变化、Mega-Menu 开/关 `true/true`、FAQ 展开 `false→true`、`ThemeToggle` `light→dark`。
  - 量化质量：`overflow=0`、`tinyText=0`、`pageErr=0`、`hiddenBelow90=0`（最小初始 `opacity: 0.92`）、`skipLinkVisibleAfterScroll=false`、`reduced-motion` 下 `.lk-skip-link` `hidden: true`。
  - `impeccable detect`：`/pricing`、`dashboard/login`、`admin/login` 全部 `[]`（0 告警）；`/` 由 13 条降至 7 条（6 条 `icon-tile-stack` 全部清零）。
- **全量回归实测（`qa-verifier`）**：
  - `go vet ./...` & `go test -count=1 ./internal/edge/... ./internal/adapter/mail/... ./internal/platform/config/...`（隔离 `linketic_test` + Redis `63799`）：**PASS（exit 0，0 FK 报错）**。
  - `node tests/security/m0_static_audit.mjs --report`：**0 阻断**。
  - `pnpm typecheck && pnpm test && pnpm build`：**PASS（exit 0，155 ops / 37 中文消息，26 静态页，零 `>500 kB` chunk 警告）**。
  - Playwright `tests/e2e/m0.smoke.spec.ts`：**12/12 PASS**；`tests/e2e/m1.flow.spec.ts`：**1/1 PASS（16.2s）**（同步修复 `m0.smoke.spec.ts` H1 strict mode 选择器与 `m1.flow.spec.ts` 焦点稳定等待）。
- **测试服务器 `测试服（IP 已脱敏）` 增量包状态**：
  - 已预构建 `linketic-ui-v3.tar.gz`（含 Linux `amd64` `edge-router` 与面向 staging 域名的 `web`/`dashboard`/`admin` 产物，`0` 处 `127.0.0.1` 链接泄露）。
  - 外部无 Basic Auth 门禁实测仍严格返回 `401`。
  - **待同步（未上传）**：本机无免密 SSH 私钥且子代理不持有服务器密码，同时 `known_hosts:23` 与当前主机 ED25519 指纹 `<staging-host-fingerprint>` 需人工确认；已保留既有测试服 `.env`/DB/SMTP/Basic Auth 完好未动。
- **附带非阻断观察**：`apps/dashboard/src/components/CreateUrlDrawer.tsx:83` 打开抽屉时 `window.setTimeout(..., 60)` 自动聚焦 `#create-url-target-input` 未返回 `clearTimeout`，极快操作时会拉回焦点；建议后续小修。

## 2026-12-25 · NameClub 灵感渐进式 UI/UX 审美升级（Round 1–5）

- **改动范围（5 轮，未 commit/push，既有 `MAIL_MODE=smtp` 改动完好保留）**：
  - Round 1（`DESIGN.md`、`packages/ui/**`）：建立「深海夜幕 · 冰雾蓝白 · 暖奶油阅读」设计世界、亮/暗双主题色板与对比度约束、`HarmonyOS Sans SC` 字体栈、多层偏移阴影、自定义 SVG 下拉箭头、`CopyField` 复制过渡、深靛→青碧渐变 `QuotaBar`、按钮 `white-space: nowrap` 单行不折行与减弱动效适配。
  - Round 2（`apps/web/**`）：深海夜幕 Hero + 吸顶磨砂玻璃顶栏、`HomeComposer` 滑动分段切换器与 `offset-path` 低速轨道流光描边（4 个示例场景胶囊）、冰雾非对称工作台能力区、暖奶油三栏治理与 `HomeFaq` 手风琴、深海夜幕收口 CTA；`/pricing` 对称滑动胶囊、单行副标题、`无固定上限*` 口径统一；移动端 390px H1 2 行且 2×2 示例胶囊完整露首屏；收尾将 `.composer-orbit-shell` 静态边调整为中性银蓝。
  - Round 3（`apps/dashboard/**`、`internal/edge/{pages,bio_serve}.go`）：修复 `Google 登录`/`GitHub 登录` 图标文字折行、认证页冰雾/深海渐变氛围与磨砂顶栏、抽屉 `--ease-drawer` 动画；访客边缘页与公开 Bio 主页同步亮/暗双色板高对比度与内联 SVG 外链图标。
  - Round 4（`apps/admin/**`）：磨砂顶栏、登录页渐变悬浮卡片与暗色提示文字提亮；优化桌面 `1440px` `/users` 分栏与列宽，「更新时间」列完整可见无内滚裁剪。
- **独立 UI/UX 实测评分对比（`ux-auditor` V0 → V1 → V2，`artifacts/audit/ux-v2-after/` 121 组截图）**：
  - `impeccable audit` 技术总分：`14/20 → 18/20 → 19/20（Excellent）`
  - Nielsen 十大启发式总分：`28/40 → 35/40 → 37/40（Excellent）`
  - 横向溢出 / `pageerror` / `<12px` 字号 / 实锤对比度违规：持续 `0 / 0 / 0 / 0`；非预期 HTTP ≥400 仅余 `admin/login` 预期 `staff/bootstrap` 401。
- **本轮全量回归实测（qa-verifier）**：
  - `go test -v -count=1 ./internal/edge/... ./internal/adapter/mail/... ./internal/platform/config/...`（真实 `linketic_test` Postgres + Redis `63799`）：**全部 PASS（0 FK 报错）**。
  - `node tests/security/m0_static_audit.mjs --report`：**阻断 `0`**、人工复核 warnings `8`（均为非 production 门禁与类型定义）。
  - `go vet ./... && pnpm typecheck && pnpm test && pnpm build`：**全部退出码 `0`**（`qa/validate.py` 155 ops / 37 中文消息 PASS；全部 5 个 Go 二进制构建成功；`apps/web` 26 静态页；前端构建零 `>500 kB` chunk 警告）。
  - **`pnpm lint` 注记（Windows 换行符，非代码错误）**：本机 `git config core.autocrlf = true` 导致未修改的 48 个 PR #2 Go 文件在 Windows 工作区检出为 CRLF，触发 `gofmt` 提示；本轮新增/修改的 Go 文件（如 `internal/adapter/mail/smtp.go`、`internal/edge/pages.go`）均为纯 LF 通过 `gofmt`（Linux CI 检出 LF 不受影响；建议后续增加 `.gitattributes` `*.go text eol=lf`）。
- **未提交与待确认事项**：工作区含上述 5 轮 UI/UX 升级与既有 `MAIL_MODE=smtp` 改动（均未提交/未推送），待用户确认是否提交推送及是否执行测试服务器部署。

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

## 2026-12-25 · V4.5 安全闭环、真 3D 磨砂玻璃 UI/UX 重构与测试服部署验收

- **范围**：超级管理员与员工邮箱密码登录、注册确认密码与多引擎人机验证（`none` / `builtin` / `turnstile` / `recaptcha` / `hcaptcha` / `geetest`）、未登录跳转守卫与零 `401` 控制台错误、8 级中文排版与去 AI 味重构、6 张真实 3D 磨砂玻璃视觉资产（`apps/web/public/art/*.jpg`）、60fps 阻尼 `lerp` 视差与边缘页无脚本磨砂玻璃动效、`CreateUrlDrawer.tsx:83` 定时器清理，以及测试服 `测试服（IP 已脱敏）` 部署与实测。
- **核心变更**：
  - 数据库迁移 `db/postgres/003_super_admin_and_captcha.sql`（已应用至本地 `linketic_dev`/`linketic_test` 及测试服 `linketic_staging`，DB 版本 **v3**）。
  - 后端新增 `internal/captcha/*`、`internal/staff/auth_captcha.go`、`internal/auth/captcha_handlers.go`，更新 `internal/httpapi/routers.go`、`internal/platform/config/config.go`、`cmd/core-api/main.go`、`cmd/seed/main.go`、`internal/edge/{pages,bio_serve,text_serve}.go`。
  - 契约与客户端更新：`contracts/{openapi.yaml,operations.csv,schemas/RegisterInput.json}`、`packages/api-client/src/schema.d.ts`（**160 ops / 37 中文消息**）。
  - 前端升级：`DESIGN.md`、`packages/ui`（`typography.css`、`CaptchaWidget.tsx`、`Skeleton.tsx` 及 `Button`/`StatusBadge`/`ThemeToggle` 精修）、`apps/web`（6 张 3D 美术资产、交互微演示、`lerp` 视差、双彗星、跑马灯）、`apps/dashboard`（`RequireAuth` 守卫、注册确认密码与验证码、`CreateUrlDrawer` `clearTimeout`）、`apps/admin`（`RequireStaffAuth` 守卫、真实登录页、`CaptchaSettingsPage.tsx`、`StaffManagementPage.tsx`）。
- **本地实测结果（全部 PASS，未提交本地 Git，未推送远程）**：
  - `go vet ./...` 与 7 个 Go 测试包（`captcha`、`auth`、`staff`、`edge`、`httpapi`、`adapter/mail`、`platform/config`）PASS。
  - `qa/validate.py` PASS（160 ops / 37 中文消息）；`m0_static_audit.mjs --report` 0 阻断。
  - `pnpm typecheck && pnpm test && pnpm build` PASS（零 `>500 kB` 警告，26 静态页均含 `/art/*.jpg`）。
  - Playwright `m0.smoke.spec.ts` **12/12 PASS（严格 0 条 401 控制台报错）**；`m1.flow.spec.ts` **1/1 PASS（42.7s，含确认密码不一致拦截与 SVG 验证码识别）**。
  - 独立视觉审计 `artifacts/audit/ux-v45-after/`：6 张 3D 资产均加载、`svg polygon = 0`、动效/交互全通过、`overflow = false`、`tiny = 0`、`pageErrors = []`。
- **测试服 `测试服（IP 已脱敏）` 部署与线上实测（全部 PASS）**：
  - 上传 V4.5 包、应用 `003_super_admin_and_captcha.sql`（v3）、切换 4 个 Linux `amd64` 二进制（备份于 `/opt/linketic/bin.bak-v45/`）与 3 端静态产物。
  - 修复超管引导缺陷：原随机密码含 `%` 导致 systemd `Environment=` 报 `Invalid slot` 忽略整行（`staff` 表为空）；改为通过临时 `EnvironmentFile=临时隔离环境文件`（`chmod 600`）注入 28 位无 `%`/`$` 随机密码（仅存服务器 `测试服受限凭据文件（路径已脱敏）`），入库后已立即清理临时 env 与 drop-in 并重启。
  - 5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`，`/tmp/linketic-v45*` 已清理。
  - 外网 HTTPS：`www` / `www/pricing` / 6 张 `/art/*.jpg` / `app` / `admin` 未鉴权 `401`、Basic Auth 鉴权后 `200`。
  - 外网超管 E2E（`ALL_EXTERNAL_STAFF_E2E=PASS`）：`bootstrap` (`200`, `dev_login=False`) → `challenge` (`200`, 4 位 SVG) → `login` (`200`, `role=super_admin`) → `GET /api/v1/staff/captcha` (`200`, `builtin`, `v1`) → `GET /api/v1/staff/staff` (`200`, `count=1`, 含 `super_admin`) → `logout` (`200`) → `bootstrap` (`200`, `auth=False`)，DB `live_staff_sessions = 0`。
- **尚未联调 / 非阻断事项**：
  - 第三方人机验证引擎（Turnstile / reCAPTCHA / hCaptcha / GeeTest v4）仅完成真实服务端核验代码与后台加密配置页面，尚未填入真实站点密钥进行线上联调。
  - Google / GitHub / Google One Tap 真实 OAuth 与 Stripe 真实扣款仍待填入生产凭证后联调。
  - 非阻断视觉微瑕：`v45-polish-trust-dark.png` 暗色信任区左侧（`mix-blend-mode: screen`）相比右侧 `#0b0e1e` 偏柔和中灰，后续可选微调。
- **下一步**：V4.5 全部可执行目标已完成，等待用户确认是否提交本地 Git / 推送远程 / 提供真实第三方人机验证密钥。

## 2026-12-25 · Linketic V5 彻底视觉与体验重做、全量回归与测试服部署验收（已完成）

- **背景**：针对用户上传 3 分 16 秒实录视频指出的全部问题（日夜切换鬼畜黑圆与跨子域不同步、AI 假 3D 贴图硬切与灰/黄补丁、日间底部黑块、首屏 `HomeComposer` 臃肿、页眉/Mega-Menu/页脚简陋、登录页顶栏「控制台」死循环、验证码加载高度猛跳、缺结构化骨架屏），组织 Swarm 完成 V5 全量重构与线上同步验收。
- **已完成并验证的 V5 成果（本地未提交 Git，未推送远程）**：
  - **Wave 1 (`@ui-core #300`)**：V5 双世界设计令牌（日间 Crisp Porcelain `#f8fafc` / 夜间 Deep Graphite Obsidian `#090a0f`）；彻底移除 `startViewTransition` 圆形 `clip-path` 与全部 `::view-transition-*`；新增跨子域 `lk_theme` Cookie 同步（`readSyncedTheme()` / `syncThemeCookie()`）与 `220ms` 精确属性过渡；升级 GPU 扫光骨架与复合骨架（`PageSkeleton` / `CardGridSkeleton` / `TableSkeleton` / 固定等高 `CaptchaSkeleton`）；`CaptchaWidget` 接入等高骨架防抖。
  - **Wave 2 四端并行**：
    - `@edge-worker #305`：`internal/edge/{pages,bio_serve,text_serve}.go` 同步 V5 双世界色板（保留无脚本 CSP 与零 `<polygon>` SVG）。
    - `@admin-ui #306`：`apps/admin/index.html` 优先读 `lk_theme` Cookie；登录舞台、`RequireStaffAuth`（`<PageSkeleton />`）及各列表页（`<TableSkeleton />` / `<CardGridSkeleton />`）升级。
    - `@app-console #307`：`apps/dashboard/index.html` 优先读 `lk_theme` Cookie；彻底修复未登录顶栏「控制台」死循环（改链官网，右侧「返回官网」+「免费注册」/「去登录」）；9 个页面接入结构化扫光骨架。
    - `@web-ui #308 & #312`：全部 6 张 AI 假 3D JPG 贴图已移入回收站（`dist/art` 不存在）；`SiteHeader` 升级 `64px` 悬浮居中磨砂胶囊条（`1120px`/`16px`）+ 双栏 Mega-Menu；`HomeComposer` 瘦身至 **`222px`** 高（高级选项与草稿提示默认折叠）；3 个产品实景玻璃窗口、2×2 光学玻璃架构治理区、日间晴空通透缎面玻璃收口 CTA、5 栏黄金比例页脚、定价页去刺眼警告条、开发者页深色代码终端（`white-space: pre; overflow-x: auto;` 修复 `curl` 断词）、级联入场动效（含 `800ms` 强制可见兜底）。
  - **Wave 3 独立专项审计 (`@ux-auditor #310 & #314` · `artifacts/audit/ux-v5-after/`)**：
    - 主题切换零黑圆、`lk_theme` Cookie 跨子域首帧一致：**PASS**
    - 零 `/art/` 贴图、`18/18` 页无溢出/无 `<12px`/无 `<polygon>`、日间收口 CTA 为浅色缎面玻璃：**PASS**
    - `HomeComposer` 高度 `222px`、悬浮胶囊顶栏 `1120px`/`16px`、Mega-Menu 开/关：**PASS**
    - 登录页无 `/` 死循环、`dashboard/login` 验证码加载前后高度 **`649px → 649px`（差值 `0px`）**、控制台 `401` 严格 `0`：**PASS**
    - `admin/login` 独立干净 Context 复验（确认 #310 P1 为本地 `127.0.0.1` 跨端口共享 `lk_csrf` 误报，未放松 `RejectCustomerCookies`）：`/staff/auth/{bootstrap,captcha/config,captcha/challenge}` 全 `200`、零红字报错、`dev-login` 可见、验证码加载前后亮/暗均 **`632px → 632px`（差值 `0px`）**、控制台 `401` 严格 `0`：**PASS**
  - **全量自动化回归 (`@qa-verifier #316`)**：
    - `pnpm typecheck && pnpm test && pnpm build` PASS（160 ops / 37 中文消息 / 50 ok Go 测试 / 零 `>500 kB` 警告 / `dist/art` 不存在且 `/art/` 匹配 `0`）。
    - `go vet ./...` 与 7 核心包 `go test -count=1` PASS；`m0_static_audit.mjs --report` 0 阻断。
    - Playwright `m0.smoke.spec.ts` **12/12 PASS（严格 0 条 401）**；`m1.flow.spec.ts` **1/1 PASS（33.4s）**。
    - 全部测试端口 `4321/5173/5174/18080–18084` 已释放，5 个 Docker 容器均 `healthy`。
  - **测试服 `测试服（IP 已脱敏）` 部署与外网 HTTPS 实测**：
    - 交叉编译 `edge-router`（`linux/amd64`）与三端静态产物（`linketic-v5-staging.tar.gz`, 9.38 MB），备份旧版至 `/opt/linketic/bak-v5/` 后原子切换，未触碰数据库、`.env`、受限凭据文件与 Basic Auth。
    - 5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`，旧 `/opt/linketic/web/art` 与 `/tmp/linketic-v5*` 已清理。
    - 外网 HTTPS（`ALL_V5_EXTERNAL_CHECKS=PASS`）：未鉴权 `www`/`app`/`admin` 均 `401`；鉴权后 `www`（`/`, `/pricing`, `/developers`, `/help`, `/status`）、`app`、`admin` 均 `200` 且全含 `lk_theme`、零 `/art/` 引用；`/art/hero-prism-light.jpg` 返回 `404`；边缘 404 页含 `#f8fafc` / `#090a0f` V5 双世界色板。
    - 外网超管闭环（`ALL_EXTERNAL_STAFF_E2E=PASS`）：`bootstrap(200)` → `challenge(200)` → `login(200, super_admin)` → `staff/captcha(200)` → `staff/staff(200)` → `logout(200)` → `live_staff_sessions = 0`。
    - 已恢复本地默认 `pnpm build`（使本地 `apps/*/dist` 保持本地预览配置）。
- **尚未联调 / 非阻断事项**：
  - 第三方人机验证（Turnstile / reCAPTCHA / hCaptcha / GeeTest v4）、Google / GitHub / One Tap 真实 OAuth 与 Stripe 真实扣款仍待填入生产凭证后联调。
  - Windows 本机无 64 位 gcc（`CGO_ENABLED=0`），未执行 `go test -race`（需在 Linux CI 执行）。
  - 代码改动保留在本地工作区（未 commit、未 push 远程）。
- **下一步**：V5 全部交付与线上验证已完成，等待用户浏览器实测反馈及是否提交本地 Git / 推送远程。

## 2026-12-26 · Linketic V6「极光琉璃 · 活态交互」全栈重构与测试服上线验收（已完成）

- **用户拍板方向**：极光钴蓝 `#2563EB` × 晶透青碧 `#06B6D4` × 星云靛紫 `#6366F1`（A1）+ 60fps 活态 Canvas 流体极光背景 & 左右双栏实时交付预览舞台（A2）。
- **核心交付（Wave 1–3，全部本地未 commit / 未 push 远程）**：
  - **Wave 1 (`@ui-core #319`)**：`Porcelain Lumina`（`#f2f5fc`）与 `Obsidian Aurora`（`#060913`）双世界令牌；护眼交叉溶解日夜切换（`startViewTransition` 纯 `opacity` + `brightness(0.94->1)` `420ms`，零黑圆 `clip-path` + `lk_theme` Cookie + `lk-theme-change` 事件）；新增导出 `<PasswordInput />` 小眼睛组件；原地重构 `<Select>` 为向下兼容定制磨砂玻璃下拉框（Portal + `Check` + 键盘导航）；立体微光渐变按钮（悬停扫光 + 按压回弹）、`44px` 聚焦蓝光环输入框与精致必填/选填标注。
  - **Wave 2 四端并行**：
    - `@edge-worker #324`：`internal/edge/{pages,bio_serve,text_serve}.go` 同步 V6 双世界色板（严守无脚本 CSP 与零 `<polygon>`）。
    - `@admin-ui #325`：`routes.tsx`、`StaffManagementPage.tsx`、`CaptchaSettingsPage.tsx` 共 5 处密码/密钥输入升级 `<PasswordInput />` + V6 极光视觉升级。
    - `@app-console #326`：5 文件 7 处密码输入全量升级 `<PasswordInput />`（零「显示/隐藏」文字）+ V6 极光视觉升级。
    - `@web-ui #327`：新增 `AmbientCanvas.tsx`（60fps 4 光球流体极光 + 600ms 主题色盘 `lerp` + 后台休眠）；`HomeComposer.tsx` 重构左右双栏活态预览舞台（实时 15×15 SVG 二维码与扫描光效 / 文件校验开关 / 阅后即焚消融 / 3D 倾斜反光手机主页）；**彻底修复 `motion.ts` 滚动动效 `800ms` 偷跑 Bug**。
  - **Wave 3 独立验收 (`@ux-auditor #329` · `artifacts/audit/ux-v6-after/`)**：
    - `AmbientCanvas` 绘制成功、`artImgs = 0`、`polygons = 0`；未滚动 `1500ms` 后 `pendingBelowFoldAfter1500ms = 17/17`，滚动后 `17/17 visible`。
    - 主题切换 `vt150/vt350` 零 `clip-path: circle(...)`、`lk_theme=dark` Cookie 同步。
    - 登录/注册/后台（独立干净 context）：`plainTextToggleBtnCount = 0`、小眼睛往返切换 PASS、验证码高度差 **`0px`**、控制台 `401` 严格 `0`；定制 `<Select>` 展开与 `Check` 图标清晰可读；边缘页全无脚本 CSP。
  - **全量回归 (`@qa-verifier #331`)**：
    - `pnpm typecheck && pnpm test && pnpm build` PASS（160 ops / 37 中文消息 / 25 ok Go 测试 / 零 `>500 kB` 警告 / `AmbientCanvas` 打入 / 无 `/art/`）；`go vet` 与 7 核心包 PASS；`m0_static_audit` 0 阻断；Playwright `m0.smoke` **12/12 PASS（严格 0 条 401）**、`m1.flow` **1/1 PASS（36.5s）**。
  - **测试服 `测试服（IP 已脱敏）` 部署与外网实测**：
    - V6 发布包（`linketic-v6-staging.tar.gz`, 9.40 MB）备份旧版至 `/opt/linketic/bak-v6/` 后原子切换，5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`。
    - `ALL_V6_EXTERNAL_CHECKS=PASS`（未鉴权 `401`、鉴权全 `200`、`www/` 含 `AmbientCanvas` 与 `lk_theme` 且零 `/art/`、边缘 404 含 `#f2f5fc` / `#060913`）+ `ALL_EXTERNAL_STAFF_E2E=PASS`（`live_staff_sessions = 0`）。
- **尚未联调 / 待确认**：第三方人机验证、Google/GitHub/One Tap 真实 OAuth 与 Stripe 真实扣款待生产凭证联调；Windows 本机 `CGO_ENABLED=0` 未执行 `go test -race`（需在 Linux CI 执行）；本地工作区改动未 commit / 未 push 远程。

## 2026-12-26 · Linketic V7 精品打磨、真二维码、自定义域名真实落地与测试服 Caddy On-Demand TLS 上线（已完成）

- **用户核心诉求**：消除页眉下滚 1px 黑/白残线、补齐首屏以下全部卡片悬停动效、假二维码换真码可扫、客户自定义域名真实落地、前后端全量体检整改。
- **核心交付（Wave 1–3，全部本地未 commit / 未 push 远程）**：
  - **Wave 1 (`@ui-core #335` + `@go-backend #336`)**：
    - `@linketic/ui` 新增导出 `<QrCodeSvg />`（`qrcode@1.5.4`，ISO/IEC 18004 + 4-module 静区，单一合并 `<path>`）并升级 `<DomainWizard />`（支持 `validUntil`、`routingHint` 与逐条 DNS 状态）。
    - 后端升级 `internal/domains/service.go`（动态派生保留域、真实 `provider`、`LEFT JOIN LATERAL` 精确返回 `problem` 与 `records.{verified,reason}`、`HandleEdit` 补齐 `If-Match` 并发校验）、`internal/adapter/domain/live.go`（TXT 引号拼接解析 + CNAME 精确或 A 记录/展平公网 IP 交集校验）、`internal/moderation/domain_worker.go`（修复 `issuing` 误标 `failed` 的 Bug）、`internal/staff/m7_handlers.go`（`retry` 载荷补齐字段）、`cmd/core-api/main.go`（派生根域注入）、`contracts/openapi.yaml` + `packages/api-client/src/schema.d.ts`。
  - **Wave 2 三端精修 (`@admin-ui #340` / `@app-console #341` / `@web-ui #342`)**：
    - `apps/web`：`.site-mobile-drawer` 关闭态透明无边框且桌面端 `display: none`；`HomeComposer` 与 `HomeFeatureDemos` 全量换装 `<QrCodeSvg />`；补齐 `.hero-status-pill`、`.micro-demo`、6 枚带图标 `.matrix-cell`、2×2 `.arch-card`、`.trust-item`、`.closing-card` 与各子页卡片悬停动效及追光；线上去除 `127.0.0.1` 与「本地开发预览版」。
    - `apps/dashboard`：`DomainsPage` 接入配额与升级引导、复查自动轮询、逐条记录 `verified`/`reason`、证书到期、修复双兜底跳转回显、新增「用此域名创建短链」；`Mailpit`/`127.0.0.1:8025` 提示仅 `isLocalHostname()` 可见；`.dash-panel` 悬停微过渡。
    - `apps/admin`：补充模块卡/面板悬停微动效；`/domains` 中文翻译服务商（`Caddy 自动签发` / `Cloudflare SaaS` / `平台托管`）与用途，区分释放/恢复操作。
  - **Wave 3 独立验收 (`@ux-auditor #345` · `artifacts/audit/ux-v7-after/`)**：
    - 页眉下滚 `400px` 零残线（亮/暗 `display: none`, `borderBottomWidth: 0px`）；首屏与中段 `<QrCodeSvg />` 经 **`jsqr` 真实解码 100% 匹配目标 URL**；8/8 组卡片悬停样式差值 PASS；控制台免费配额/Pro 绑定/复查轮询/逐条已通过/双兜底回显 PASS；`admin /domains`（`super_admin`）中文服务商核验 PASS；零 `401`、零 `pageerror`、零溢出、零 `<12px`。
  - **全量回归 (`@qa-verifier #347`)**：
    - `pnpm typecheck && pnpm test && pnpm build` PASS（零 `>500 kB` 警告 / 无 `/art/`）；`go vet ./...` 与 **10 核心 Go 包** PASS；`qa/validate.py`（160 ops / 37 中文消息）与 `m0_static_audit.mjs --report`（0 阻断）PASS；Playwright `m0.smoke` **12/12 PASS（严格 0 条 401）**、`m1.flow` **1/1 PASS（32.0s）**。
  - **测试服 `测试服（IP 已脱敏）` 部署与真实自定义域名 Caddy On-Demand TLS**：
    - 交叉编译 `core-api`/`worker`/`edge-router`（`linux/amd64`）与三端线上产物（29.58 MB），备份旧版至 `/opt/linketic/bak-v7/` 后原子切换；`.env` 切换 **`DOMAIN_MODE=caddy`**，`Caddyfile` 接入 `on_demand_tls { ask http://127.0.0.1:18081/_internal/caddy/ask }` 与 `:443` 自定义域反代块（`caddy validate` 返回 `Valid configuration`）。
    - 5 个 systemd 服务全部 `active`，`18080–18084` `/readyz = 200`，`CADDY_ASK_UNVERIFIED = 403`；`ALL_V7_EXTERNAL_CHECKS=PASS`（`www` 全 6 页零 `127.0.0.1`、零「本地开发预览版」、零 `/art/`）+ `ALL_EXTERNAL_STAFF_E2E=PASS`（`live_staff_sessions = 0`）。
    - 已恢复本地默认 `pnpm build`。
- **非阻断与未联调说明**：
  - 控制台「设置兜底跳转」展开后的双输入框在 `footerActions` 右对齐布局下略窄，后续可改为 `w-full` 独占整行。
  - 真实外部客户自有域名解析签发 Let's Encrypt 证书需由真实域名指向 `测试服（IP 已脱敏）` 并添加 `_linketic-verify` TXT 后端到端实测；第三方 OAuth/验证码/Stripe 仍待生产凭证联调；Windows `CGO_ENABLED=0` 未执行 `go test -race`。

## 2026-12-31 · Linketic v1.5.5 转私有前升级兼容补丁（修复 QA 检出项并进入复验）

- **目标**：在不改变 `main` 的仓库可见性（保持 `PUBLIC`）、不改数据库迁移（维持 Schema `v15`）、不改 `contracts/openapi.yaml` 与依赖锁文件的前提下，打通核心源码仓库转私有前/后全部升级路线（原生在线/离线、Docker 宝塔/1Panel/Linux 离线与私库只读 PAT、严格 `SHA256SUMS` 双项唯一匹配、预检与流程模拟明确区分、`v1.5.4` 首次过渡手册）。
- **本批核心提交（分支 `fix/v1.5.5-private-upgrade-compat`）**：
  - `476bfa5`：后端 `internal/staff/upgrade.go`、`upgrade_source.go`（4 种源模式、双令牌隔离、GitHub Release Assets API + 跨域重定向剥离 `Authorization`、`parseStrictSHA256SUMS`、8 类中文错误码不误报最新、`verify_package` 无切换真实预检与 `staff.upgrade_package_verified` 审计、Dry-run 明确模拟标识、三路严格 Docker 命令无 `--ignore-missing`）。
  - `c0e9ca5`：Admin `apps/admin/src/pages/UpgradeSettingsPage.tsx`、`lib/upgradeCommands.ts`（四模式切换、双令牌掩码、版本/资产/SHA/`待验包确认` 分离展示、预检 5 步面板、`canStartLiveOnlineUpgrade` 仅提交目标版本、移除失效 `docker compose pull` 与 `--ignore-missing`）。
  - `27500c2`：`VERSION=1.5.5`、`internal/platform/version/version.go`、`product/changelog/candidate.json`、`THIRD-PARTY-NOTICES.md`、`README.md` 与 21 份 `docs/operator/*.md`（同步严格校验与 `v1.5.4 -> v1.5.5` 转私有过渡步骤）。
  - `1a56dc6`：`ops/docker/base/docker-ctl.sh`（`strict_verify_checksum_pair`、`verify-release-files`、`upgrade-local`）、`ops/linketicctl`（`--checksum-file`、`--expected-version`/`--expected-arch`）、`ops/upgrade/linketic-upgrade.sh`（在线 HTTPS+SHA 强校验、pre-backup tar 与 manifest.json 校验、令牌脱敏）及 `tests/release/test_v155_upgrade_scripts.mjs`。
- **Wave 2 独立交叉验收（`qa-v155` #901）检出并已在本轮修复的问题**：
  - **P0-1~P0-4（Debian/Ubuntu 默认 `mawk 1.3.4` 不支持 `{n}` 正则量词）**：修复 `ops/linketicctl:469`、`ops/docker/base/docker-ctl.sh:2329`、`ops/upgrade/linketic-upgrade.sh:157` 与 `apps/admin/src/lib/upgradeCommands.ts:303`，统一改为零正则量词写法（`length(h)` + `[^0-9a-fA-F]`）。
  - **P0-5~P0-6（GNU `tar` 在 non-UTF-8 locale 下将中文文件名转义为八进制 `\\344\\270...`，误触发反斜杠路径拦截）**：`ops/docker/base/docker-ctl.sh` 与 `ops/upgrade/linketic-upgrade.sh` 自动探测 `--quoting-style=literal`（兼容 GNU tar 与 Alpine BusyBox tar），放行 `README-Docker三种部署入口.md` 与 `README-站长必读.txt` 等合法中文文件名，同时继续拦截真实反斜杠、绝对路径、`..` 与越界链接。
  - **P1-1**：修复 `internal/staff/v155_upgrade_private_test.go` 中 `TestV155DBHandlersEndToEnd` 先设置 `UpgradeHelperCmd` 再断言篡改 SHA 返回 `409 upgrade_input_mismatch`。
  - **P2-1**：为 `ops/docker/base/docker-ctl.sh` `cmd_version` 补齐 `MSYS_NO_PATHCONV=1`。
- **新增回归**：补齐 `debian:12-slim`（`mawk 1.3.4`）与 `alpine:3.21`（`busybox awk/tar`）兼容（自动探测 `--quoting-style=literal` 与 `--absolute-names`），以及含中文文件名真实归档放行、真实反斜杠与越界链接阻断、Unicode `\u4e2d\u6587` manifest 测试。
- **Wave 2 R2 针对性复验（`qa-v155` #906 · `@ 2861a65`）裁决：`GO`**：
  - 修复 `2861a65`（`TestV155DBHandlersEndToEnd` `audit_log` 列名 `facts::text`/`event`）后，`internal/staff` 全量 **0 FAIL**（`TestV155*` 9/9、`v9_upgrade_test` 5/5），全仓合并统计 **32/32 有测试包 PASS、0 FAIL、1 SKIP（无 ClickHouse）**。
  - `debian:12-slim`（`mawk 1.3.4` + `LC_ALL=C`）6/6 PASS、`alpine:3.21`（`busybox awk/tar` + `LC_ALL=C`）2/2 PASS；真实候选原生包 `linketic-v1.5.5-linux-amd64.tar.gz` 预检升级 PASS（非真实 systemd 宿主机）；真实候选 Docker bundle 三路 `verify-release-files` **3/3 PASS**；隔离栈 `lk-v155-upg` 真实 `upgrade-local`（`1.5.4 -> 1.5.5 -> 1.5.4`）PASS（`.env`/DB 哨兵保留、`backup_cnt=1`、零 `/_astro/`、`/linketic/` 200）。
  - 全部 6 处 P0 与 1 处 P1 均已关闭；遗留 2 项低优非阻塞 P2（Git Bash 绝对 MSYS `ENV_FILE` 路径转换、`scripts/rollback-drill.mjs` 硬编码 `63799` Redis）。
- **未验证/环境限制（诚实保留）**：本机 Windows 使用 `CGO_ENABLED=0`（`-race` 在 Linux CI 执行）；无 ClickHouse/MinIO 本地镜像（`TestConsumerRetainsOnClickHouseFailure` SKIP）；真实 GitHub 私有仓库下载待用户本人切换 Private 后终验；宝塔/1Panel 以目录与 compose 模拟演练（非真实面板 UI）；原生升级为隔离模拟环境（非真实 systemd 宿主机）；未连接/未部署生产服务器；`scripts/rollback-drill.mjs` 为历史硬编码 `127.0.0.1:63799` Redis 脚本（非 v1.5.5 回归）。

## 2026-12-31 · Linketic v1.5.6 R2 独立核验四项补修（验收 `GO`）

- **目标**：围绕《Linketic-v1.5.5-R2-独立核验与补修包》四项问题做最小精准补修，保持 `PUBLIC` 可见性、PostgreSQL Schema `v15`、OpenAPI 契约、依赖锁文件、页面视觉与业务逻辑不变。
- **核心提交（分支 `fix/v1.5.6-upgrade-checks-and-boundaries`）**：
  - `4f14dae`：后端 `internal/staff/upgrade.go`、`upgrade_source.go`（纯离线必须明确输入高于当前版本的目标 SemVer，严禁回退 `version.Version`/`"1.0.0"`，降级指引独立回滚，统一 `offline_local` 三路命令为隔离提取并备份覆盖 `docker-ctl.sh` + `upgrade-local`；新增 `defaultNativeExecProbe` 与 `evaluateNativeLiveExecReadiness`，原生受限 systemd 沙箱 fail-closed 拦截至 `ssh_cli_only` 并指引 `sudo /opt/linketic/ops/linketicctl upgrade / rollback`，`dry_run` 与 `verify_package` 保持可用）及 `v156_upgrade_boundaries_test.go`。
  - `0b322ed`：运营后台 `apps/admin/src/lib/upgradeCommands.ts`、`upgradeCommands.test.ts`（7/7）、`UpgradeSettingsPage.tsx`（纯离线目标版本输入、无有效目标隐藏命令并禁复制、切源清空旧结果、原生受限态展示「仅站长 SSH 命令行」并禁用真实升级/回滚），同步 `VERSION=1.5.6`、`version.go`、`product/changelog/candidate.json`、`THIRD-PARTY-NOTICES.md`、`scripts/build-operator-manual.mjs`、`README.md` 与 21 份 `docs/operator/*.md`。
  - `3098c72`：等效应用 `upgrade-checks.patch`（`ops/docker/base/docker-ctl.sh`、`ops/upgrade/linketic-upgrade.sh` 完整读取 `LC_ALL=C tar --help` 消除 `pipefail` 下 `grep -q` 截断误判，`tests/release/test_v155_upgrade_scripts.mjs` 删除测试子进程继承的 `POSTGRES_DSN`/`POSTGRES_MIGRATE_DSN`），补齐分段 `tar --help` 确定性测试与 `psql=0` 计数替身；收紧 `ops/install.sh` 与 `ops/env.example` 默认 `UPGRADE_HELPER_CMD=` 为空；在 `.github/workflows/ci.yml` 纳入 `test_v155_upgrade_scripts.mjs` 与 `upgradeCommands.test.ts`。
  - `31890ee`：修复 `TestV156DBUpgradeCheckAndBoundaryHandlers` 先 `json.Unmarshal` 解析 `code`/`detail` 再断言 `<BACKUP_DIR>`（消除 Go JSON `\u003c` 转义导致的断言必挂）。
- **独立交叉验收（`qa-v156` #921 / #923 · 最终裁决：`GO`）**：
  - 问题 1：`test_v155_upgrade_scripts.mjs` **11/11 PASS**；`debian:12-slim`（`mawk 1.3.4` + 150ms 分段 `tar --help` 替身 46 次调用）真实候选 `v1.5.6` 三路×2 locale **6/6 PASS**、负例 **30/30 BLOCKED**，原生包预检 **2/2 PASS**、负例 **8/8 BLOCKED**；`alpine:3.21`（BusyBox v1.37.0）三路×2 locale **6/6 PASS**、负例 **30/30 BLOCKED**。
  - 问题 2：`linketicctl upgrade --checksum-file` `psql=0` 隔离断言随 **11/11 PASS**；待远端 CI 实跑 `.github/workflows/ci.yml`。
  - 问题 3：`upgradeCommands.test.ts` **7/7 PASS**；Playwright Docker 模式空/`abc`/同版 `1.5.6`/降级 `1.5.5` 全阻断禁复制，`1.5.7` 三路校验双包与隔离提取备份，切源即清空，`github_private` 成功保持 `offline_local` + `1.5.7`、失败阻断不回退。
  - 问题 4：`debian:12-slim`（`--user 999:999 --security-opt=no-new-privileges:true`、`/opt/linketic:ro`、`INVOCATION_ID=test-systemd-unit`、`UPGRADE_ALLOW_LIVE_EXEC=true`）真实 `linux/amd64` `core-api` 实测 `overview`/`preflight`/`execute 409`/`rollback 409`/`dry_run 202` 全符合预期；Playwright Native 零 mock 实测 KPI 琥珀色警示「仅站长 SSH 命令行」，真实升级/回滚禁用，0 console/page error，390px 零溢出；`TestV156DBUpgradeCheckAndBoundaryHandlers` 复验 **PASS（1.30s）**，`v156` **5/5**、`v155` **9/9**、`v9` **3/3**。
  - 官网回归：`v153-pricing-footer.mjs`（64 定价 + 12 页脚）**0 fail**，`v154-layout-footer-social.mjs` **0 fail**；TS 单测 **26/26**，`pnpm -r lint/typecheck/build` **5/5**，`qa/validate.py`、`route_parity_check`（242/248）、`m0_static_audit`（0 findings）、`rights-inventory.py`、`upgrade-drill.mjs`（9/9）全绿。
- **诚实未验证/环境限制**：真实 Linux PID 1 systemd 宿主机安装与重启待目标宿主机验证；本机无 ClickHouse 镜像（`TestConsumerRetainsOnClickHouseFailure` SKIP）；Windows `CGO_ENABLED=0`（`-race` 与 `ci.yml` YAML 实解析由 Ubuntu CI 执行）；宝塔/1Panel 以衍生目录、compose 与脚本演练（非真实面板 UI）；真实 GitHub 私有仓库下载待站长切换 Private 后终验；全程未触碰生产服务器。




