# Webhook 生命周期 API 增量变更说明（Batch 1 / W01–W04）

本文档汇总分支 `feat/full-w-webhook-lifecycle` 对 HTTP 接口的增量变更，供集成器统一同步 `contracts/openapi.yaml`、`contracts/operations.csv` 与 `packages/api-client/src/schema.d.ts`。

> 本批次严格不直接修改 `contracts/openapi.yaml`、`contracts/operations.csv` 或 `packages/api-client/src/schema.d.ts`。所有新增端点均通过 `internal/httpapi` 的可选接口 `WebhookLifecycleHandlers` 挂载于客户 API（`127.0.0.1:18080`），对现有 `AuthHandlers` 桩实现零破坏。

## 1. 既有端点向后兼容扩展

### `GET /api/v1/workspaces/{wid}/hooks`
- 权限：浏览器登录会话 + 工作空间 `owner`（不变）。
- `Hook` 项新增只读元数据字段（绝不回显密钥或密文）：
  - `key_version`: `integer`（当前主签名密钥版本，自 `1` 递增）
  - `rotated_at`: `string (date-time) | null`（最近一次轮换时间）
  - `prev_secret_expires_at`: `string (date-time) | null`（仅当仍处于双签过渡期内时返回到期时间）
  - `has_previous_secret`: `boolean`（是否处于有效双签过渡期）
- `HookDeliverySummary` 增量：
  - `status` 枚举扩展支持 `"dead_letter"`（既有记录 `dead_letter_at IS NULL` 仍保持 `"failed"`，完全向后兼容）
  - `last_error_code`（可选 `string | null`）：脱敏短码
  - `suppressed_reason`（可选 `string | null`）：抑制原因短码

### `POST /api/v1/workspaces/{wid}/hooks`
- 权限：浏览器登录会话 + `owner` + 工作空间 `active` + `step-up`（不变）。
- 响应 `200 OK` 新增字段 `key_version: 1`（既有 `id`、`secret` 保持不变，明文仅创建时返回一次）。

## 2. 新增端点清单（4 个）

| 方法 | 路径 | 权限与前置校验 | 幂等/防重放 | 正常响应 |
| --- | --- | --- | --- | --- |
| `GET` | `/api/v1/workspaces/{wid}/hooks/{id}/deliveries` | 会话 + `owner` | 只读 | `200 OK` |
| `POST` | `/api/v1/workspaces/{wid}/hooks/{id}/deliveries/{eventId}/replay` | 会话 + `owner` + 空间 `active` + `step-up` | **必填** `Idempotency-Key` + DB 事务建议锁 | `202 Accepted` |
| `POST` | `/api/v1/workspaces/{wid}/hooks/{id}/rotate` | 会话 + `owner` + 空间 `active` + `step-up` | 可选 `Idempotency-Key` | `200 OK` |
| `POST` | `/api/v1/workspaces/{wid}/hooks/{id}/revoke-previous-secret` | 会话 + `owner` + 空间 `active` + `step-up` | 可选 `Idempotency-Key`（语义幂等） | `200 OK` |

### 2.1 `GET /api/v1/workspaces/{wid}/hooks/{id}/deliveries`
查询指定端点的投递记录、死信与脱敏尝试明细（停用端点仍允许 `owner` 只读追溯历史）。

- Query 参数：
  - `limit`: `integer`（可选，默认 `20`，范围 `1–100`）
  - `status`: `string`（可选，默认 `all`；支持 `all` / `delivered` / `retrying` / `failed` / `dead_letter` / `suppressed`；筛选 `failed` 同时匹配 `failed` 与 `dead_letter`）
  - `cursor`: `string`（可选，Base64URL 编码的 `<unixNano>|<eventUUID>`）
- 响应 `200 OK`：
  ```json
  {
    "items": [
      {
        "event_id": "uuid",
        "original_event_id": "uuid",
        "event": "resource.created",
        "status": "dead_letter",
        "http_status": 500,
        "attempts": 5,
        "last_error_code": "http_5xx",
        "last_attempt_id": "uuid",
        "suppressed_reason": null,
        "replayed_from_event_id": null,
        "is_replay": false,
        "next_at": null,
        "finished_at": "2027-01-02T12:00:00Z",
        "dead_letter_at": "2027-01-02T12:00:00Z",
        "created_at": "2027-01-02T11:45:00Z",
        "can_replay": true,
        "replay_blocked_reason": null,
        "attempt_history": [
          {
            "attempt_id": "uuid",
            "attempt_no": 5,
            "http_status": 500,
            "error_code": "http_5xx",
            "is_replay": false,
            "replayed_by": null,
            "replay_reason": null,
            "attempted_at": "2027-01-02T11:59:50Z"
          }
        ]
      }
    ],
    "next_cursor": "string | null",
    "delivery_enabled": true,
    "endpoint_active": true,
    "retention_days": 7
  }
  ```
- 错误码：
  - `400 bad_request`：`limit` / `status` / `cursor` 非法
  - `401 unauthorized`：未登录
  - `403 forbidden`：非空间 `owner`
  - `404 not_found`：空间或端点不存在、或跨空间越权

### 2.2 `POST /api/v1/workspaces/{wid}/hooks/{id}/deliveries/{eventId}/replay`
人工显式重放历史事件（复用单一 `webhook.dispatch` 队列，保留原 `X-Linketic-Delivery` 与载荷顶层 `id`，生成全新 `X-Linketic-Attempt`）。

- 请求头：**必填** `Idempotency-Key`（8–128 位 `[A-Za-z0-9._:-]`）。
- 请求体（可选，空体视为 `{}`）：
  ```json
  { "reason": "接收端恢复后补发（可选，最多 240 字符）" }
  ```
- 响应 `202 Accepted`：
  ```json
  {
    "event_id": "原事件 UUID",
    "replay_event_id": "重放队列事件 UUID",
    "attempt_id": "新尝试 UUIDv7",
    "status": "queued"
  }
  ```
- 错误码：
  - `400 bad_request`：缺少 `Idempotency-Key`、JSON 非法或 `reason` 超 240 字符
  - `401 unauthorized`：未登录
  - `403 forbidden` / `403 workspace_unavailable` / `403 step_up_required`
  - `404 not_found`：空间、端点或原投递记录不存在
  - `409 webhook_delivery_disabled`：全局 `ENABLE_WEBHOOKS=false`
  - `409 endpoint_inactive`：端点已停用
  - `409 event_unsubscribed`：端点当前已取消订阅该事件
  - `409 delivery_in_progress`：原事件或既往重放仍有未终结任务
  - `409 invalid_event_payload`：历史事件载荷无效或事件不受支持
  - `409 idempotency_conflict` / `409 idempotency_in_flight`：幂等键冲突或并发处理中
  - `410 webhook_event_expired`：原事件超出 7 天重放保留期
- 审计事件：`webhook.delivery_replayed`（记录 `original_event_id`、`replay_event_id`、`attempt_id`、`event_name`、`reason`，零载荷与密钥）。

### 2.3 `POST /api/v1/workspaces/{wid}/hooks/{id}/rotate`
轮换端点 HMAC 签名密钥并可选开启双签过渡期。

- 请求体（可选，空体默认 `grace_hours=24`）：
  ```json
  { "grace_hours": 24 }
  ```
  `grace_hours` 范围 `0–168`（整数小时）；为 `0` 时立即切换且旧密钥即刻失效。
- 响应 `200 OK`（明文 `secret` 仅本次返回一次）：
  ```json
  {
    "id": "端点 UUID",
    "secret": "whsec_...",
    "key_version": 2,
    "rotated_at": "2027-01-02T12:00:00Z",
    "prev_secret_expires_at": "2027-01-03T12:00:00Z"
  }
  ```
- 错误码：`400 bad_request`（`grace_hours` 越界或 JSON 无效）、`401`、`403`（含 `step_up_required` / `workspace_unavailable`）、`404 not_found`（含已停用端点）、`503 encryption_unavailable`。
- 审计事件：`webhook.secret_rotated`（记录 `key_version`、`grace_hours`、`prev_secret_expires_at`，零密钥）。

### 2.4 `POST /api/v1/workspaces/{wid}/hooks/{id}/revoke-previous-secret`
立即提前废止处于双签过渡期的旧签名密钥（幂等）。

- 请求体：可选空体或 `{}`。
- 响应 `200 OK`：
  ```json
  { "ok": true, "revoked": true }
  ```
  若本无有效旧密钥，幂等返回 `{ "ok": true, "revoked": false }`。
- 错误码：`401`、`403`（含 `step_up_required` / `workspace_unavailable`）、`404 not_found`。
- 审计事件：仅在确实废止有效旧密钥时记录 `webhook.previous_secret_revoked`（记录 `key_version`，零密钥）。

## 3. 出站 Webhook 请求头增量（v1 冻结）

在原有头之外固定输出：
- `X-Linketic-Attempt: <uuid>`（每次尝试与人工重放全新生成；`X-Linketic-Delivery` 保持原事件 ID 不变）
- `X-Linketic-Signature-Version: v1`
- `X-Linketic-Key-Version: <n>`（自 `1` 递增）
- `X-Linketic-Signature`: 过渡期内双签 `t=<unix>,v1=<newHex>,v1=<oldHex>`，常规/到期/废止后单签 `t=<unix>,v1=<hex>`

## 4. 数据库迁移增量

新增 `db/postgres/017_webhook_replay_and_rotation.sql`（不依赖迁移 `016`，零破坏 `001–015`）：
- `webhook_endpoints`: 新增 `prev_secret_cipher bytea`、`prev_secret_expires_at timestamptz`、`rotated_at timestamptz`、`key_version int NOT NULL DEFAULT 1 CHECK (key_version >= 1)`
- `deliveries`: 新增 `last_error_code text`、`last_attempt_id uuid`、`replayed_from_event_id uuid`、`suppressed_reason text`、`dead_letter_at timestamptz`
- 新建 `webhook_delivery_attempts` 表（记录每次尝试与重放追溯，零载荷/零密钥）
