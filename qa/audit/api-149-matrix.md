# Linketic 1.0.1 · 149 个 V1 API 全量代码审计矩阵（Wave 4 复核定稿）

- **审计基线**：`feat/phase2-audit-remediation`（基于 `main` @ `720a090ba4dd7cb5e38a385e6997b0129db59052`，含 Wave 3 全部整改）
- **契约来源**：`contracts/operations.csv`（总计 **155** 条操作：**V1 = 149**，**V1.1 = 6**）
- **审计方法**：基于真实 handler 源码、Wave 3 `git diff` 与单测/集成测试逐条复核；**绝不把协议级 `httptest`/本地 TCP 单测或模拟适配器写成真实第三方联调通过**。
- **审计性质**：严格只读独立审计，未修改任何业务源码。

## 一、5 级分类统计对比（Wave 2 基线 → Wave 4 复核后）

| 5 级分类 | Wave 2 基线 | Wave 4 复核后 | 变化 | 说明 |
|---|---:|---:|---:|---|
| `已完整实现并通过测试` | 22 (14.8%) | **38 (25.5%)** | +16 | 补齐 `Idempotency` 隔离、MFA/closing 防绕过、限流、权限/校验/审计、`staff/m7_handlers_test.go`、`stripe_client_test.go` 等 |
| `已实现但尚未真实联调` | 59 (39.6%) | **80 (53.7%)** | +21 | 含已补齐真实协议适配器与 `httptest`/本地 TCP 单测但缺真实云端凭证的 4 社交 + 2 域名 + 3 计费，以及 `editDomain`、`restoreVersion`、`preview`、`saveBio`/`publishBio`、`purgeFile`、`cancelPlan`/`resumePlan` 等 |
| `仅完成模拟实现` | 9 (6.0%) | **0 (0.0%)** | -9 | 全部 9 条均已实现真实协议适配器代码并通过本地协议单测（生产路径禁 fixture）；**但真实第三方均未联调** |
| `部分实现` | 59 (39.6%) | **31 (20.8%)** | -28 | 保留存在未修透缺口（`HandleActJob`/`HandleActPrivacy`/`flags`/支付宝微信/真游标分页/缺通知或部分状态校验）的接口 |
| `尚未实现` | 0 (0.0%) | **0 (0.0%)** | 0 | V1 全部已挂载 |
| **V1 合计** | **149** | **149** | — | — |
| *另附：V1.1（UTM / Webhooks）* | *6（尚未实现）* | *6（尚未实现）* | 0 | 均未实现、未挂载 |

---

## 二、逐模块统计（Wave 4 复核后 · 149 V1 API）

| 业务模块 | V1 条数 | 已完整实现并通过测试 | 已实现但尚未真实联调 | 仅完成模拟实现 | 部分实现 | 尚未实现 |
|---|---:|---:|---:|---:|---:|---:|
| Auth 认证与会话 | 16 | 8 | 7 | 0 | 1 | 0 |
| Me 个人中心与隐私 | 18 | 10 | 6 | 0 | 2 | 0 |
| Public / Reports / Appeals | 8 | 4 | 3 | 0 | 1 | 0 |
| Workspaces 空间与成员 | 17 | 7 | 8 | 0 | 2 | 0 |
| Resources / Bio / Tags / Folders | 23 | 4 | 13 | 0 | 6 | 0 |
| Files & Uploads 分片与文件 | 9 | 0 | 8 | 0 | 1 | 0 |
| Domains 自定义域名 | 6 | 0 | 6 | 0 | 0 | 0 |
| Analytics 统计与导出 | 2 | 0 | 1 | 0 | 1 | 0 |
| API Keys 开放密钥 | 3 | 0 | 3 | 0 | 0 | 0 |
| Billing 订阅与计费 | 8 | 0 | 7 | 0 | 1 | 0 |
| Staff Admin 基础/举报/申诉/退款/审计 | 10 | 2 | 4 | 0 | 4 | 0 |
| Staff Admin 10 大业务模块 | 29 | 3 | 14 | 0 | 12 | 0 |
| **V1 合计** | **149** | **38** | **80** | **0** | **31** | **0** |

> **关键阻断提醒**：`files/service.go` 改用 `file.purge` outbox 后，`cmd/worker/main.go:270` 存在 `fileW.S3` 编译报错（应为 `fileW.Storage`），在修复前 `purgeFile` 异步清 S3 分支暂不可编译运行；另 `staffBootstrap`/`staffMe`/`staffLogout` 仍依赖 `dev-login`（真实员工 OIDC SSO 未实现）。

---

## 三、Wave 3 整改涉及的关键 API 状态变更明细（仅列变动态与核心核查，未变行同 Wave 2 基线）

| operationId | 方法 + 路径 | Wave 2 分类 | Wave 4 分类 | Wave 3 实际整改与剩余说明 |
|---|---|---|---|---|
| `login` | `POST /auth/login` | 部分实现 | **已完整实现并通过测试** | 修复 P0-2（先查 `hasMFA` 再签 `closure_challenge`）；补 Redis 限流（`auth/service.go:875,899-917`） |
| `verifyEmail` | `POST /auth/email/verify` | 部分实现 | **已完整实现并通过测试** | 不再硬编码 `Methods`/`MFA`；真实 SES 待联调 |
| `forgotPassword` | `POST /auth/password/forgot` | 部分实现 | **已实现但尚未真实联调** | 补 Redis 限流（真实 SES 待联调） |
| `startSocial` | `POST /auth/social/start` | 仅完成模拟实现 | **已实现但尚未真实联调** | 接通 `oauth.NewLiveProvider` + `BuildAuthURL`；缺真实 OAuth 凭证 |
| `googleCredential` | `POST /auth/google/credential` | 仅完成模拟实现 | **已实现但尚未真实联调** | `oauth/live.go` 实现 RS256 JWKS+`iss/aud/exp/nbf/nonce` 校验（单测过）；缺真实凭证 |
| `githubExchange` | `POST /auth/github/exchange` | 仅完成模拟实现 | **已实现但尚未真实联调** | `oauth/live.go` 实现 PKCE 交换与权威邮箱过滤（单测过）；缺真实凭证 |
| `finishSignup` | `POST /auth/social/finish` | 仅完成模拟实现 | **已实现但尚未真实联调** | 校验 `browser_digest`、不吞 `legal_events` 错误并记录 `marketing`（`m2_social_privacy.go:391-492`） |
| `verifyMfa` | `POST /auth/mfa/verify` | 部分实现 | **已完整实现并通过测试** | 单事务 `FOR UPDATE` + 核销后识别 `closing` + 5m/5次限流（`m2_security.go:875-930`） |
| `stepUp` | `POST /auth/step-up` | 部分实现 | **已完整实现并通过测试** | 补 Redis 限流与错误检查 |
| `cancelClosure` | `POST /auth/closure/cancel` | 部分实现 | **已完整实现并通过测试** | `FOR UPDATE` + `used_at IS NULL` 防重放，且经由 MFA 挑战后签发（`m2_social_privacy.go:824-858`） |
| `changePassword` | `POST /me/password` | 部分实现 | **已完整实现并通过测试** | 递增 `auth_epoch` 撤销其他会话 |
| `privacyRequest` | `POST /me/privacy` | 部分实现 | **部分实现** | `export` 已诚实返 `501 feature_unavailable`；`correct` 已写通知记录；但导出功能本身仍未实现 |
| `createReport` | `POST /reports` | 部分实现 | **已完整实现并通过测试** | 加入 `isSensitiveReplayOperation`（防 P0-1 回执泄露）+ 匿名举报 Redis 限流 |
| `appeal` | `POST /me/appeals` | 部分实现 | **已实现但尚未真实联调** | 补 `moderation_actions` 归属校验防 IDOR（`m2_social_privacy.go:912`） |
| `closeWorkspace` | `POST /workspaces/{wid}/close` | 部分实现 | **已完整实现并通过测试** | 强校验 `confirmation` 匹配 slug/name，事务撤销 `api_keys`/邀请并写 `edge_changes`（`m2_handlers.go:335-375`） |
| `resendInvite` | `POST /workspaces/{wid}/invitations/{id}/resend` | 部分实现 | **已完整实现并通过测试** | 补 `expires_at > now()`、`w.state='active'` 与席位上限校验（`m2_handlers.go:804-815`） |
| `restoreVersion` | `POST /workspaces/{wid}/resources/{id}/restore-version` | 部分实现 | **已完整实现并通过测试** | 补 `ws.state='active'`、`If-Match`、`member` 创建者校验、`deleted_at IS NULL`（`m3_handlers.go:838-880`） |
| `preview` | `POST /workspaces/{wid}/resources/{id}/preview` | 部分实现 | **已完整实现并通过测试** | 对 `viewer`/非创建者脱敏 `target_url`（`m3_handlers.go:1009-1013`）；仍忽略 `country`/`device` |
| `saveBio` | `PUT /workspaces/{wid}/resources/{id}/bio` | 部分实现 | **已实现但尚未真实联调** | 限制 512 KiB、校验 `member` 创建者及同空间 `file_card` 归属（`m5_bio.go:658-703`） |
| `publishBio` | `POST /workspaces/{wid}/resources/{id}/bio/publish` | 部分实现 | **已实现但尚未真实联调** | 补权限与归属校验 |
| `purgeFile` | `DELETE /workspaces/{wid}/files/{id}` | 部分实现 | **部分实现** | 后端已改事务锁行查 `bio`/`bio_drafts` 引用并入队 `file.purge`；**因 `cmd/worker/main.go:270` `fileW.S3` 编译报错，待修复验证** |
| `domain` | `GET /workspaces/{wid}/domains/{id}` | 部分实现 | **已实现但尚未真实联调** | 统一 TXT 前缀 `_linketic-verify.` 与兼容读取 `reason_code`/`message`/`reason` |
| `editDomain` | `PATCH /workspaces/{wid}/domains/{id}` | 部分实现 | **已实现但尚未真实联调** | 补 `edge_changes`、`audit.Record` 与 Redis 唤醒（`domains/service.go:436-455`） |
| `verifyDomain` | `POST /workspaces/{wid}/domains/{id}/verify` | 仅完成模拟实现 | **已实现但尚未真实联调** | `adapter/domain/live.go` 实现 DNS TXT/CNAME + Cloudflare SaaS / Caddy；缺真实凭证 |
| `detachDomain` | `DELETE /workspaces/{wid}/domains/{id}` | 仅完成模拟实现 | **已实现但尚未真实联调** | 同上（支持 Cloudflare / Caddy 解绑） |
| `receipt` | `GET /workspaces/{wid}/billing/invoices/{id}` | 仅完成模拟实现 | **已实现但尚未真实联调** | 加 `BillingMode` 门禁，支持 Stripe `GetInvoiceHostedURL`（`billing/service.go:317-333`） |
| `checkout` | `POST /workspaces/{wid}/billing/checkout` | 仅完成模拟实现 | **已实现但尚未真实联调** | `stripe_client.go` 接通真实 `checkout/sessions`；支付宝/微信真实网关未实现 |
| `portal` | `POST /workspaces/{wid}/billing/portal` | 仅完成模拟实现 | **已实现但尚未真实联调** | `stripe_client.go` 接通真实 `billing_portal/sessions` |
| `cancelPlan` | `POST /workspaces/{wid}/billing/cancel` | 部分实现 | **已实现但尚未真实联调** | 接通 Stripe `SetCancelAtPeriodEnd`；修复取消邮件 `action_url`（`billing/service.go:725`） |
| `resumePlan` | `POST /workspaces/{wid}/billing/resume` | 部分实现 | **已实现但尚未真实联调** | 接通 Stripe `SetCancelAtPeriodEnd(false)` |
| `refund` | `POST /staff/invoices/{id}/refund` | 部分实现 | **已实现但尚未真实联调** | 接通 `StripeRefund`、全额收回权益、完结关联 `refunds(pending)` 与 `jobs`（`m7_handlers.go:322-380`） |
| `staffActWorkspaces` | `POST /staff/workspaces/{id}/actions` | 部分实现 | **已完整实现并通过测试** | 事务批量写 `edge_changes` 并唤醒 Redis（`m7_handlers.go:678-715`） |
| `staffActDomains` | `POST /staff/domains/{id}/actions` | 部分实现 | **已完整实现并通过测试** | 修复 `release -> released`、写 `edge_changes`/唤醒、`retry` 入 `domain.verify` outbox（`m7_handlers.go:924-980`） |
| `staffActMail` | `POST /staff/mail/{id}/actions` | 部分实现 | **已实现但尚未真实联调** | 无可重放 outbox 载荷时诚实返 `501 replay_unavailable`（`m7_handlers.go:1146`） |
| `staffActJobs` | `POST /staff/jobs/{id}/actions` | 部分实现 | **部分实现（未闭环）** | `m7_handlers.go:1225-1266` 仍仅改 `jobs.state='queued'`，不重入 outbox |
| `staffActFlags` | `POST /staff/flags/{id}/actions` | 部分实现 | **部分实现（未闭环）** | 乐观锁与 UUIDv5 单测通过，但全仓仍无业务运行时消费者 |
| `staffActPrivacy` | `POST /staff/privacy/{id}/actions` | 部分实现 | **部分实现（未闭环）** | `m7_handlers.go:1479-1518` 仍仅改 `privacy_requests.state` |

---

## 四、另附：全部 149 个 V1 API 未变行基线索引 & 6 个 V1.1 核验

- 未在第三节列出的其余 **112 个 V1 API** 维持 Wave 2 基线逐行核查结论（完整 149 行文件/行号审计证据见 [eng-be-core.md](file:///d:/Project/www.linketic.com/artifacts/audit/eng-be-core.md) 与 [eng-be-biz.md](file:///d:/Project/www.linketic.com/artifacts/audit/eng-be-biz.md)）。
- **注（V1 关键共性变化）**：`DefaultIdempotencyPrincipal` 修复了 P0-1，全部带 `Idempotency-Key` 的写请求不再全局共享 `"anonymous"`；但 `staff` 全部列表接口仍硬编码 `next_cursor: nil` 无后端游标分页与检索参数；`staff` 登录仍无真实 OIDC SSO。
- **6 个 V1.1 端点**（`utms`/`createUtm`/`deleteUtm`/`hooks`/`issueHook`/`revokeHook`）：经核验全部仍为 **`尚未实现`（未挂载）**。

## 五、非 OpenAPI 路由更新

- `GET /_internal/caddy/ask?domain=...`（新增）：`internal/edge/caddy_ask.go`，仅允许回环或 `CADDY_ASK_ALLOWED_CIDRS` 调用，用于 Caddy On-Demand TLS 按需签发白名单校验。
- `GET /api/v1/meta`：新增非敏感字段 `auth_mode`/`google_client_id`（仅 live）/`enable_google_onetap`/`billing_mode`/`edge_origin`/`web_origin`。
- `NewEdgeRouter`（原 `internal/httpapi/routers.go:553` 死代码）：已移除。
