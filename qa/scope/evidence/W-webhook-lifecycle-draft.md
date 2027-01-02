# W01–W04 出站 Webhook 生命周期全栈验证证据

> **集成状态**：已合入 `feat/full-b1-r-b-w`，当前为 **`待复验`**（原开发分支自测草稿，待 Batch 1 双路独立验证智能体复跑真实业务入口与 Playwright 后置为 `通过`）。

- 分支：`feat/full-w-webhook-lifecycle`
- 基线 commit：`b7456b4f2fe2f49a38c77d46bf4eda897c2fb5a8`
- 隔离测试依赖：
  - PostgreSQL：`127.0.0.1:54339` 独立临时库 `linketic_w_test`（`goose` 迁移 `001–015` + `017_webhook_replay_and_rotation.sql`，跳过 `016` 独立执行成功，共 17 条 `goose_db_version` 记录）
  - Redis：`redis://127.0.0.1:63789/5`（未触碰 `openforum-*` 容器）
  - 测试完成后已 `DROP DATABASE linketic_w_test` 并对 Redis DB `/5` 执行 `FLUSHDB`。

## 1. 逐项验收结论（均已实测通过）

### 迁移 `db/postgres/017_webhook_replay_and_rotation.sql`
- 跳过 `016` 独立执行 `goose -dir db/postgres postgres $dsn up`：`OK 017_webhook_replay_and_rotation.sql (103.89ms)`，`goose: successfully migrated database to version: 17`。
- `webhook_endpoints` 新增：`prev_secret_cipher bytea`、`prev_secret_expires_at timestamptz`、`rotated_at timestamptz`、`key_version int NOT NULL DEFAULT 1 CHECK (key_version >= 1)`。
- `deliveries` 保持原有主键 `(endpoint_id, event_id)`，新增：`last_error_code text`、`last_attempt_id uuid`、`replayed_from_event_id uuid`、`suppressed_reason text`、`dead_letter_at timestamptz`。
- 新建 `webhook_delivery_attempts` 表（`attempt_id uuid PK`、`endpoint_id`、`event_id`、`attempt_no >= 1`、`http_status`、`error_code <= 64`、`is_replay`、`replayed_by`、`replay_reason <= 500`、`attempted_at`）。

### W01（7 类业务事件回归与边界语义）
- `internal/webhooks`：`10/10 PASS`（`11.096s`）：
  - `TestValidateURLAndEvents` — PASS (`0.00s`)
  - `TestSanitizeDataStripsSensitiveFields` — PASS (`0.00s`)
  - `TestNewSafeHTTPClientBlocksLoopbackMetadataAndRedirects` — PASS (`0.02s`)
  - `TestDeliverSignedHeadersAndHMAC` — PASS (`0.01s`)
  - `TestWebhookEnqueueRoutingRollbackAndDisableSemantics` — PASS (`0.93s`)
  - `TestWebhookPerEndpointRetryIsolationAndStopOnDisable` — PASS (`2.51s`)
  - `TestWebhookAllWiredBusinessEntrypoints` — PASS (`4.37s`)
  - `TestV167FullURLAndAllSevenEventsDelivery` — PASS (`1.56s`)
- 覆盖：创建/更新/删除资源、域名验证/激活、文件扫描/拒绝全部 7 类业务事件、跨空间隔离、未订阅过滤、事务回滚零事件、并发租约恢复、全局关闭抑制、敏感字段与明文密钥零泄漏。

### W02（失败、死信与抑制不复活）
- `TestWebhookDeadLetterAttemptsAndSuppressionNoRevive` — PASS (`0.61s`)：
  - 验证 5xx 重试耗尽进入 `dead_letter`（`dead_letter_at != NULL`、`last_error_code = 'http_5xx'`、`last_attempt_id` 与实际发出 `X-Linketic-Attempt` 头严格匹配）；
  - `webhook_delivery_attempts` 完整记录 3 次独立 `attempt_id`，自动重试保持相同 `X-Linketic-Delivery`；
  - 死信终态与抑制任务再次 `drainWebhooks` 绝不自动复活（`0` 拾取）；
  - 重放排队后若端点取消订阅，消费端二次复核标记 `suppressed_reason = 'event_unsubscribed'` 并阻断外发；
  - 日志零明文密钥泄漏。
- `TestHandleListHooksDeliverySummaryStates` — PASS (`0.25s`)：既有 `failed`/`delivered`/`retrying`/`suppressed` 摘要向后兼容。
- `GET /api/v1/workspaces/{wid}/hooks/{id}/deliveries` 在 `TestWebhookLifecycleHandlers` 中验证：非 owner `403`、跨空间 `404`、状态筛选（`dead_letter`）与游标分页、`attempt_history` 脱敏、`can_replay` 与 `replay_blocked_reason` 准确。

### W03（人工显式重放与防双击）
- `TestWebhookLifecycleHandlers` — PASS (`0.97s`)：
  - 无 `step-up` 拒 `403`；
  - 缺少 `Idempotency-Key` 拒 `400`；
  - 全局 `EnableWebhooks=false` 拒 `409 webhook_delivery_disabled`；
  - 超 7 天保留期拒 `410 webhook_event_expired`；
  - 已取消订阅事件拒 `409 event_unsubscribed`；
  - 原事件仍在 `retrying` 拒 `409 delivery_in_progress`；
  - 停用端点拒 `409 endpoint_inactive`；
  - 合法重放返 `202` + 全新 `attempt_id` + `status=queued`；
  - 同键双击命中幂等中间件返 `202` + `X-Idempotency-Replay: true`；
  - 排队期间换键重放拒 `409 delivery_in_progress`；
  - 实际经单一 `webhook.dispatch` 队列投递至本地 TLS 模拟接收端：验证 `X-Linketic-Delivery == originalEventID`、`X-Linketic-Attempt == attemptID`、`X-Linketic-Key-Version == 2`、双签均验签通过、审计表记录 `webhook.delivery_replayed` 且零明文密钥。

### W04（密钥轮换双签、提前废止、冻结文档与零依赖示例）
- `TestWebhookDualSignatureRotationAndCleanup` — PASS (`0.44s`)：
  - 过渡期内输出 `t=<unix>,v1=<newHex>,v1=<oldHex>`（新旧各自验签通过、错签拒、超窗 ±300s 拒）；
  - 过渡期过期后仅输出单新签（旧签拒、新签通）；
  - `CleanupExpiredPreviousSecrets` 成功将过期 `prev_secret_cipher` 置 `NULL`。
- `TestWebhookLifecycleHandlers` 覆盖 `POST /rotate`（`grace_hours=169` 拒 `400`、`grace_hours=24` 返新明文并置 `has_previous_secret=true`、列表绝不回显明文）与 `POST /revoke-previous-secret`（立即废止并记录 `webhook.previous_secret_revoked`）。
- 冻结规范文档：`docs/developer/webhook-integration-v1.md`。
- 零依赖示例与测试：
  - `go test -count=1 -v ./examples/webhook-receiver/...`：`2/2 PASS`（`3.356s`），0 fail / 0 skip。
  - `node --test examples/webhook-receiver/node/verify.test.mjs`：`4/4 PASS`（`378.8898ms`），0 fail / 0 skip（过渡前/中/后、错签、重序列化原始字节、±300s 超窗、重复 `X-Linketic-Delivery` 去重、篡改 `401`、缺头 `400`）。

## 2. 其他编译、静态检查与前端验证

| 命令 | 结果 |
| --- | --- |
| `gofmt -l cmd internal examples/webhook-receiver` | 空（PASS） |
| `go test -count=1 ./internal/httpapi/...` | `ok` (`3.352s`) |
| `go build ./cmd/worker` & `go build ./cmd/core-api` | `EXIT=0`（产物已清理至临时目录外删除） |
| `pnpm --filter @linketic/dashboard lint` | 通过：已校验 60 个文件 |
| `pnpm --filter @linketic/dashboard typecheck` | 通过：0 错误 |
| `pnpm --filter @linketic/dashboard build` | 通过：`vite build` `2.94s` |
| `node --experimental-strip-types --test apps/dashboard/src/lib/*.test.ts` | `40/40 PASS`（`0 fail / 0 skip`，含 `webhookPro.test.ts`） |
| UI 与密钥卫生扫描（无 `→`、无 hover transform、无硬编码 `whsec_`） | PASS |

## 3. 未验证项说明
- 未对真实公网 HTTPS 第三方接收端做外网出站投递（遵循本机隔离测试约定，使用本地 TLS `httptest.NewTLSServer` 与自定义 `Transport` 模拟，连接级 SSRF 防护与禁重定向由 `TestNewSafeHTTPClientBlocksLoopbackMetadataAndRedirects` 实测通过）。
- 未在浏览器中启动完整控制台做人工点击 E2E 截图（待集成阶段统一联调 `contracts/openapi.yaml`、`schema.d.ts` 后执行完整浏览器验收）。
- `contracts/openapi.yaml`、`contracts/operations.csv`、`packages/api-client/src/schema.d.ts` 保持未改，接口增量已汇总至 `docs/api-delta-w.md`。
