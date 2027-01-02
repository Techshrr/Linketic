# API 变更清单（R01–R09 · 高级路由与投放分析）

> 说明：本文件供集成器统一合并至 `contracts/openapi.yaml`、`contracts/operations.csv` 并重新生成 `packages/api-client/src/schema.d.ts`。本分支未直接修改上述共享契约文件。

## 一、新增接口

### 1. 查询工作空间智能分流能力
- **路径**：`GET /api/v1/workspaces/{wid}/routing/capabilities`
- **认证与权限**：浏览器登录会话（工作空间成员 `viewer` 及以上）
- **响应 `200 OK`**：
  ```json
  {
    "smart_routing_enabled": true,
    "env_enabled": true,
    "platform_enabled": true,
    "plan_allows_smart": true,
    "default_attribution_window_days": 30,
    "max_passthrough_keys": 20,
    "reason": ""
  }
  ```
- **错误码**：`401`（未登录）、`404`（跨租户或不存在）

### 2. 回传转化事件（R09，幂等去重）
- **路径**：`POST /api/v1/workspaces/{wid}/conversions`
- **认证与权限**：浏览器登录会话（`member`/`admin`/`owner`）或 `Authorization: Bearer <api_key>`（scope: `resources.write`；若后续扩展专用 scope，可升级为 `conversions.write`）
- **请求体（严格 JSON，拒未知字段）**：
  - `click_id`（可选 UUID）或 `attribution_token`（可选字符串，服务端 HMAC-SHA256 校验 `conversion_clicks.token_digest`）
  - `resource_id`（可选 UUID；与归因点击同时传入时校验一致性）
  - `external_event_id`（必填，1–128 字符，空间内幂等去重键）
  - `event_name`（必填，1–64 字符，`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`）
  - `value_minor`（可选，>= 0 整数，默认 `0`）
  - `currency`（可选，3 位大写 ISO 币种，默认 `"CNY"`）
  - `occurred_at`（可选 RFC 3339 UTC，默认当前时间）
  - `metadata`（可选对象，<= 20 键，<= 2048 字节，禁止 `ip`/`email`/`phone`/`token`/`password`/`secret`/`cookie`/`ua` 等 PII 与敏感键）
- **响应**：
  - 首次记录：`201 Created`，`{ "deduplicated": false, "event": ConversionEventDTO }`
  - 幂等重复：`200 OK`，`{ "deduplicated": true, "event": ConversionEventDTO }`（一次点击两次回传只计一次）
- **错误码**：`400`（参数无效/敏感元数据/未知归因点击）、`403`（权限不足/空间不可写）、`422 attribution_window_expired`（超出归因窗口，默认 30 天可配）、`422 attribution_revoked`（归因点击已撤销）、`503 conversion_key_unavailable`

### 3. 撤销转化事件（R09）
- **路径**：`DELETE /api/v1/workspaces/{wid}/conversions/{id}`
- **认证与权限**：浏览器登录会话（`owner`/`admin`）或 Bearer API Key（scope: `resources.write`）
- **响应 `200 OK`**：`{ "ok": true }`

### 4. 查询转化事件列表（R09）
- **路径**：`GET /api/v1/workspaces/{wid}/conversions`
- **认证与权限**：浏览器登录会话（工作空间成员）或 Bearer API Key（scope: `analytics.read`）
- **查询参数**：`resource_id`（可选 UUID）、`limit`（1–100，默认 50）、`cursor`（Base64URL UUID）
- **响应 `200 OK`**：`{ "items": ConversionEventDTO[], "next_cursor": string | null }`（不含 `token_digest`/IP/PII）

### 5. 查询转化归因汇总（R09）
- **路径**：`GET /api/v1/workspaces/{wid}/conversions/summary`
- **认证与权限**：浏览器登录会话（工作空间成员）或 Bearer API Key（scope: `analytics.read`）
- **查询参数**：`from`（可选 RFC3339）、`to`（可选 RFC3339）、`resource_id`（可选 UUID）、`event_name`（可选）
- **响应 `200 OK`**：
  ```json
  {
    "has_data": false,
    "total_count": 0,
    "unique_clicks": 0,
    "low_sample_merged": false,
    "by_currency": [],
    "by_event": [],
    "by_route": []
  }
  ```
- **口径**：仅统计 `revoked_at IS NULL` 的真实回传记录，无回传严禁伪造；分支样本 `< 5` 合并至「其他」并置 `low_sample_merged: true`。

## 二、既有接口字段扩展

### 1. `Routing`（`routing_rules`）
- 新增字段：
  - `smart_enabled?: boolean` — 显式启用开关；存量未带 `smart_enabled: true` 的规则视为存档，不自动改投真实流量。
  - `rule_version?: integer` — 服务端维护的分流策略版本号（客户端传入值被覆写）。
  - `attribution_window_days?: integer` — 可选，1–365，默认 30。
- 校验增强：
  - `ab_testing.variants`：2–5 项、键去空白后唯一、单项 1–100 整数、总和严格等于 100。
  - `geo_targets[].regions`：可选，<= 50 项、单项 1–32 字符，严格按规则顺序只取首条匹配。
  - `passthrough_keys`：默认空不透传，<= 20 项，禁止敏感键（`token`/`password`/`secret`/`session`/`cookie`/`key`/`code`/`auth`/`sig`/`signature` 等）。
  - 禁用 `ENABLE_SMART_ROUTING`、后台关闭 `system_settings('storage').enable_smart_routing` 或无套餐 `limits.smart` / `entitlements.benefits.smart` 权益时，创建、修改或回滚启用高级规则统一返回 **`403 feature_disabled`**。

### 2. `POST /api/v1/workspaces/{wid}/resources/{id}/preview`（R01）
- 请求体新增可选字段：`region?: string`、`bucket?: integer (0–99)`、`query?: Record<string, string[]>`
- 响应新增字段（保留 `outcome`、`rule`、`url` 兼容既有客户端）：
  - `kind`: `"device" | "geo" | "ab" | "default"`
  - `geo_index`: `integer`（未命中地域为 `-1`）
  - `variant?`: `string`
  - `target_url?`: `string`（权限受限 `viewer`/非创建者 `member` 仍严格省略）
  - `rule_version`: `integer`
  - `smart_active`: `boolean`
  - `reason`: `string`（简体中文命中解释）

### 3. `POST /api/v1/workspaces/{wid}/analytics/summary` 与 `/export`（R08）
- `group_by` 新增枚举：`"route_kind"`、`"route_branch"`。
- 响应新增字段：`low_sample_merged: boolean`（`route_kind`/`route_branch`/`ab_variant` 小于 5 个事件合并至「其他」；`country`/`city` 维持既有 `< 10` 隐私阈值不变）。

### 4. `POST /api/v1/workspaces/{wid}/analytics/insights`（R08/R09）
- 响应新增字段：
  - `route_breakdown: Array<{ route_kind, variant, label, count, share }>`
  - `low_sample_merged: boolean`
  - `conversion_summary: ConversionSummaryDTO`

## 三、数据库与边缘缓存变更
- PostgreSQL：`db/postgres/016_smart_routing_and_conversions.sql`（`conversion_clicks`、`conversion_events` 及 `workspaces`/`entitlements` 触发 `edge_changes(entity='workspace')` 定向失效）。
- ClickHouse：`db/clickhouse/003_analytics_routing_dimensions.sql`（`analytics_events` 新增 `route_kind`、`rule_version`）。
- 边缘缓存：`currentRouteCacheVersion = 3`（v2 缓存平滑回源升级，无需清空 Redis）。
- 接线说明：`internal/httpapi/routers.go` 通过可选 `RouterDeps.Conversions` 字段或类型断言 `deps.Resources.(ConversionHandlers)` 自动挂载全部 5 条新增路由，无需改动 `cmd/core-api/main.go`。
- 可选后续优化：`cmd/core-api/main.go` 可显式调用 `resSvc.SetEnableSmartRouting(cfg.EnableSmartRouting)`、`resSvc.SetConversionHMACKey(cfg.SessionSecret)`（当前 `resources.Service` 已自动兜底读取环境变量 `ENABLE_SMART_ROUTING`、`SESSION_SECRET`/`FIELD_ENCRYPTION_KEY`）。
