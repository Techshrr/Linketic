# Linketic 出站 Webhook 接入规范（v1 冻结版）

本文档定义 Linketic 出站 Webhook v1 的事件白名单、请求头协议、HMAC-SHA256 签名与双签过渡期轮换、防重放时间戳容差、幂等去重、重试退避、死信与人工显式重放规范。

## 1. 支持的事件白名单

Linketic 仅发送以下 7 类经严格脱敏的白名单业务事件（载荷绝不含明文密码、API 密钥、Webhook 签名密钥、原始目标跳转 URL `target_url`、用户邮箱、正文内容或个人隐私）：

| 事件名 | 说明 |
| --- | --- |
| `resource.created` | 新建短链、文件、文本或个人主页时触发 |
| `resource.updated` | 修改资源元数据、目标地址、状态或版本回退时触发 |
| `resource.deleted` | 资源移入回收站或清理时触发 |
| `domain.verified` | 自定义域名 DNS 所有权校验通过时触发 |
| `domain.active` | 自定义域名证书签发完成并启用分发时触发 |
| `file.scanned` | 上传文件安全扫描洁净可分享时触发 |
| `file.rejected` | 上传文件命中安全策略被拒绝时触发 |

## 2. 请求方法、超时与载荷格式

- 请求方法：`POST`
- 协议要求：**仅允许公网 HTTPS 地址**（禁止 HTTP、带用户名/密码 URL、本地回环、私有网段及云元数据地址）。
- 重定向策略：平台出站客户端**禁止跟随 3xx 重定向**；任何 3xx 均视为未成功。
- 超时时间：单次投递默认超时 `5` 秒。
- 成功判定：仅 HTTP `2xx`（如 `200` / `202` / `204`）视为投递成功。接收端应**先验签并持久化入队，再尽快返回 `2xx`**，耗时业务异步处理。
- 载荷顶层信封格式（JSON UTF-8）：

```json
{
  "id": "01960000-0000-7000-8000-000000000001",
  "event": "resource.created",
  "occurred_at": "2027-01-02T12:00:00Z",
  "workspace_id": "01960000-0000-7000-8000-000000000010",
  "data": {
    "resource_id": "01960000-0000-7000-8000-000000000099",
    "status": "active",
    "occurred_at": "2027-01-02T12:00:00Z"
  }
}
```

## 3. 标准请求头

| 请求头 | 说明 |
| --- | --- |
| `Content-Type` | 固定为 `application/json; charset=utf-8` |
| `User-Agent` | 固定为 `Linketic-Webhook/1.0` |
| `X-Linketic-Event` | 事件名，与 JSON 顶层 `event` 一致 |
| `X-Linketic-Delivery` | 原始事件 ID（UUID），与 JSON 顶层 `id` 一致；**自动重试与人工显式重放均保持不变**，用于接收端幂等去重 |
| `X-Linketic-Attempt` | 单次投递尝试 ID（UUIDv7）；**每次自动重试与人工显式重放均全新生成**，用于链路排障与审计对齐 |
| `X-Linketic-Timestamp` | 本次投递签发时的 Unix 秒级时间戳（十进制整数字符串） |
| `X-Linketic-Signature-Version` | 固定为 `v1` |
| `X-Linketic-Key-Version` | 当前主签名密钥版本号（自 `1` 递增） |
| `X-Linketic-Signature` | HMAC-SHA256 签名串，格式见第 4 节 |

## 4. HMAC-SHA256 签名规范（原始字节）

### 4.1 签名消息构造

签名必须严格针对 **HTTP 请求体原始字节（raw bytes）** 计算，**严禁**先 `JSON.parse()` 再 `JSON.stringify()` 重序列化（空格、键顺序、Unicode 转义变化都会导致验签失败）。

```text
signed_payload = <timestamp> + "." + <raw_request_body_bytes>
v1_hex = lower(hex(HMAC_SHA256(secret_utf8_bytes, signed_payload)))
```

单签格式（常规及过渡期结束/废止后）：

```text
X-Linketic-Signature: t=1770000000,v1=<current_hex>
```

双签格式（密钥轮换过渡期内，`prev_secret_expires_at` 到期前）：

```text
X-Linketic-Signature: t=1770000000,v1=<new_hex>,v1=<old_hex>
```

### 4.2 接收端验签步骤

1. 读取原始请求体字节 `rawBody` 与请求头 `X-Linketic-Signature`（以及可选的 `X-Linketic-Timestamp`）。
2. 按 `,` 分割 `X-Linketic-Signature`：提取唯一的 `t=<unix_seconds>` 与**全部** `v1=<hex>` 候选值（忽略未知未来字段，拒绝重复 `t` 或空 `v1` 列表）。若同时存在 `X-Linketic-Timestamp`，推荐校核其与 `t` 一致。
3. **时间戳容差（防重放）**：校核 `|now_unix - t| <= 300` 秒（±5 分钟）；超窗直接拒绝并返回 `401`。
4. **恒定时间比对（防时序侧信道）**：使用当前配置的有效密钥列表（轮换期间可同时配置新密钥与旧密钥）逐一计算期望的 `v1_hex` 二进制摘要，并与请求头中的每个 `v1` 候选值通过恒定时间函数比对（Node.js `crypto.timingSafeEqual`、Go `hmac.Equal`）。任一匹配即通过。
5. 若无匹配，拒绝处理并返回 `401`（不要在错误响应中回显预期签名、密钥或内部错误堆栈）。

## 5. 密钥轮换与双签无停机过渡

1. 在控制台「开发者 API 与密钥」或调用 `POST /api/v1/workspaces/{wid}/hooks/{id}/rotate` 发起轮换（`owner + step-up`）。
2. 可选 `grace_hours`（默认 `24` 小时，范围 `0–168` 小时）：
   - 当 `grace_hours > 0`：平台将原主密钥加密留存为 `prev_secret_cipher`，并在 `prev_secret_expires_at` 到期前，对每次出站投递输出双签 `t=<unix>,v1=<newHex>,v1=<oldHex>`。
   - 当 `grace_hours = 0`：立即切换为仅输出新签，不保留旧密钥。
3. 接收端无停机切换步骤：
   - 过渡前：仅配置旧密钥验签，接收单签（旧）。
   - 轮换后过渡中：更新配置加入新密钥（可暂留旧密钥），双签请求无论使用新或旧均可验签通过。
   - 所有接收实例切换完毕后：可在控制台点击「立即废止旧密钥」或调用 `POST /api/v1/workspaces/{wid}/hooks/{id}/revoke-previous-secret` 立即退出过渡期；或等待到期后平台自动停止输出旧签并清理旧密钥密文。
   - 过渡期结束或提前废止后：平台仅输出新签，旧密钥立即失效。
4. 密钥明文**仅在创建与轮换响应中返回一次**，服务端仅使用 AES-256-GCM 密文存储；日志、队列、审计表均零明文密钥。

## 6. 幂等去重与排障建议

- 接收端应以 `X-Linketic-Delivery`（即 JSON 顶层 `id`）作为唯一事件幂等键持久化去重（建议至少保留 7 天，覆盖平台人工显式重放保留窗口）。
- 收到已处理过的 `X-Linketic-Delivery` 时，**直接返回 `200`/`204` 并跳过重复业务副作用**。
- 将 `X-Linketic-Attempt` 记入访问日志，以便与控制台「投递记录 / 死信」中的尝试明细一一对齐。

## 7. 重试退避、死信与人工显式重放协议

### 7.1 自动重试与退避

每端点独立维护重试状态，单个端点故障绝不阻塞同事件的其他端点或核心业务队列。默认最多尝试 `5` 次，退避间隔依次为：

1. 第 1 次失败后等待 `5` 秒
2. 第 2 次失败后等待 `30` 秒
3. 第 3 次失败后等待 `2` 分钟
4. 第 4 次失败后等待 `10` 分钟
5. 第 5 次失败后进入**死信（`dead_letter`）**，不再自动重试

### 7.2 抑制终态与绝不自动复活

以下情况直接进入抑制终态（`suppressed`），**系统绝不会自动复活或群发历史事件**：

- 全局投递开关关闭（`webhook_delivery_disabled`）
- 端点已停用（`endpoint_inactive`）
- 重放排队期间端点取消订阅该事件（`event_unsubscribed`）
- 队列事件超出最大允许龄期 24 小时（`webhook_event_expired`）
- 事件载荷非法或不受支持（`webhook_invalid_payload` / `webhook_invalid_event` / `webhook_invalid_workspace`）

### 7.3 人工显式重放

空间所有者可在控制台或调用 `POST /api/v1/workspaces/{wid}/hooks/{id}/deliveries/{eventId}/replay` 显式重放最近 **7 天内** 的事件（需 `owner + step-up + Idempotency-Key`）：

- 服务端重放前严格复核：全局投递开启、工作空间 `active`、端点 `active=true`、端点当前仍订阅该事件、未超 7 天保留期、原事件及历史重放均无 `retrying` 进行中任务。
- 重放复用既有 `webhook.dispatch` 队列，保留原 `X-Linketic-Delivery` 与载荷顶层 `id` 供接收方去重，并签发全新 `X-Linketic-Attempt` 供链路追溯与审计。
- 常见脱敏错误短码枚举：`http_3xx`、`http_4xx`、`http_5xx`、`request_timeout`、`unsafe_url`、`delivery_error`、`decrypt_failed`、`webhook_delivery_disabled`、`webhook_event_expired`、`endpoint_inactive`、`event_unsubscribed`。

## 8. 零依赖参考示例

仓库提供可直接运行并带自动化测试的零外部依赖验签示例：

- Node.js：`examples/webhook-receiver/node/verify.mjs`（测试：`node --test examples/webhook-receiver/node/verify.test.mjs`）
- Go：`examples/webhook-receiver/go/verify.go`（测试：`go test -count=1 -v ./examples/webhook-receiver/...`）
