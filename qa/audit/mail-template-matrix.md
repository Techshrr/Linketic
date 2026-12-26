# Linketic 40 套简体中文邮件模板触发与投递对照表

> 更新日期：2026-12-26（分支 `fix/v1.1.2-review-remediation`）。本表以 `product/mail/catalog.json`（全部 40 个模板键）与 `internal/` 非测试源码实际 `outbox.Enqueue(topic="mail.send")` 调用点为唯一事实依据。
>
> **状态口径**：
> - **已触发（38 套）**：业务链路或 Worker 定时任务中存在真实 `outbox (topic="mail.send")` 入队调用（含可选通知偏好校验与幂等业务键），下方附精确 `file:line`。
> - **人工广播（1 套）**：`policy` 默认关闭，**仅当**超级管理员在保存法律文档时同时勾选「正式发布」与「通知活跃已验证用户」（`published=true && notify_users=true`）才触发群发。
> - **未来功能/人工办理（1 套）**：`export` 对应的自助在线导出 Worker 暂未开放（`POST /api/v1/me/privacy` `kind=export` 当前返回 `501`，控制台隐私页已诚实引导通过工单中心人工办理）。
>
> **本轮已完成闭环**：`quota` 空 `action_url` 缺陷已修复（现为 `<AppOrigin>/w/<slug>/billing`）；全站可选分类默认偏好已统一为 `resource_moderation`/`workspace_invite` 默认开启、`product_updates` 默认关闭。

| # | 模板键 (`template_key`) | 分类 | 触发状态 | 业务代码入口 / 核查说明 | 退信抑制 / 偏好 |
| --- | --- | --- | --- | --- | --- |
| 1 | `verify` | account | **已触发** | `internal/auth/service.go:503`, `internal/auth/service.go:867`, `internal/auth/m2_social_privacy.go:560` | 必要事务 |
| 2 | `welcome` | account | **已触发** | `internal/auth/service.go:712`, `internal/auth/m2_social_privacy.go:573`（后台测试发送：`internal/staff/settings_handlers.go:459`） | 抑制列表保护 |
| 3 | `reset` | security | **已触发** | `internal/auth/m2_security.go:219` | 必要事务 |
| 4 | `social_help` | security | **已触发** | `internal/auth/m2_security.go:190` | 抑制列表保护 |
| 5 | `password_changed` | security | **已触发** | `internal/auth/m2_security.go:298`, `internal/auth/m2_security.go:652` | 必要事务 |
| 6 | `email_verify` | security | **已触发** | `internal/auth/m2_security.go:587` | 必要事务 |
| 7 | `email_changed` | security | **已触发** | `internal/auth/service.go:644` | 必要事务 |
| 8 | `device` | security | **已触发** | `internal/auth/service.go:987`, `internal/auth/m2_security.go:129`（仅历史会话后首次出现的新设备触发） | 必要安全提醒 |
| 9 | `identity_linked` | security | **已触发** | `internal/auth/m2_social_privacy.go:311` | 抑制列表保护 |
| 10 | `identity_removed` | security | **已触发** | `internal/auth/m2_security.go:729`（`HandleUnlinkIdentity`） | 必要安全提醒 |
| 11 | `mfa_changed` | security | **已触发** | `internal/auth/m2_security.go:862`, `internal/auth/m2_security.go:896`, `internal/auth/m2_security.go:941` | 必要安全提醒 |
| 12 | `invite` | team | **已触发** | `internal/workspaces/m2_handlers.go:747`, `internal/workspaces/m2_handlers.go:838` | 抑制列表保护 |
| 13 | `invite_cancelled` | team | **已触发** | `internal/workspaces/m2_handlers.go:938`（`HandleRevokeInvitation`） | 抑制列表保护 |
| 14 | `role_changed` | team | **已触发** | `internal/workspaces/m2_handlers.go:553`（`HandleEditMember`） | 可选 `workspace_invite` |
| 15 | `removed` | team | **已触发** | `internal/workspaces/m2_handlers.go:625`（`HandleRemoveMember`） | 可选 `workspace_invite` |
| 16 | `transfer` | team | **已触发** | `internal/workspaces/m2_handlers.go:1022`（与 `catalog.json` 键名一致） | 必要事务 |
| 17 | `scan_rejected` | safety | **已触发** | `internal/moderation/file_worker.go:268`（`FileWorker` `VerdictRejected`） | 可选 `resource_moderation` |
| 18 | `report_received` | safety | **已触发** | `internal/staff/service.go:212`（`HandleCreateReport` 提供举报邮箱时发送） | 抑制列表保护 |
| 19 | `restricted` | safety | **已触发** | `internal/moderation/worker.go:200`, `internal/staff/service.go:657`, `internal/staff/m7_handlers.go:1135` | 可选 `resource_moderation`（人工封禁必要） |
| 20 | `appeal_result` | safety | **已触发** | `internal/staff/m7_handlers.go:241`, `internal/staff/m7_handlers.go:255`（`HandleDecideAppeal`） | 必要事务 |
| 21 | `restored` | safety | **已触发** | `internal/staff/service.go:663`, `internal/staff/m7_handlers.go:246`, `internal/staff/m7_handlers.go:1141` | 必要事务 |
| 22 | `domain_ok` | domain | **已触发** | `internal/moderation/domain_worker.go:361`（`HandleVerify` 验证通过） | 可选 `resource_moderation` |
| 23 | `dns_error` | domain | **已触发** | `internal/moderation/domain_worker.go:363`, `internal/moderation/domain_worker.go:368`（`HandleVerify` 失败） | 可选 `resource_moderation` |
| 24 | `cert_expiring` | domain | **已触发** | `internal/moderation/domain_cert_checker.go:142`（Worker 每小时巡检，14d/7d/1d 桶幂等） | 可选 `resource_moderation` |
| 25 | `detached` | domain | **已触发** | `internal/moderation/domain_worker.go:628`（`HandleDetach` 解绑完成） | 可选 `resource_moderation` |
| 26 | `paid` | billing | **已触发** | `internal/billing/stripe_callback.go:435`, `internal/billing/stripe_callback.go:610`（订阅首续单与单次预付） | 必要履约 |
| 27 | `renewal` | billing | **已触发** | `internal/moderation/billing_reconcile.go:96`（Worker 账期巡检，7d/3d/1d 桶幂等） | 必要履约 |
| 28 | `manual_renew` | billing | **已触发** | `internal/moderation/billing_reconcile.go:101`（预付到期提醒，7d/3d/1d 桶幂等） | 必要履约 |
| 29 | `payment_failed` | billing | **已触发** | `internal/billing/stripe_callback.go:651`（`invoice.payment_failed`） | 必要履约 |
| 30 | `downgrade` | billing | **已触发** | `internal/billing/stripe_callback.go:793`, `internal/moderation/billing_reconcile.go:99` | 必要履约 |
| 31 | `cancelled` | billing | **已触发** | `internal/billing/service.go:647`（`HandleCancelPlan` 期末取消续费） | 必要履约 |
| 32 | `refunded` | billing | **已触发** | `internal/billing/stripe_callback.go:739`, `internal/staff/m7_handlers.go:446`（Webhook 与财务退款） | 必要履约 |
| 33 | `quota` | billing | **已触发** | `internal/resources/quota.go:175`（已修复 `action_url` 为账单页地址） | 必要履约 |
| 34 | `policy` | privacy | **人工广播** | `internal/staff/settings_handlers.go:1020`（默认关闭，仅 `published=true && notify_users=true` 触发） | 必要事务（写 `legal_events`） |
| 35 | `export` | privacy | **未来功能/人工办理** | 自助导出 Worker 暂未开放（`POST /api/v1/me/privacy` `kind=export` 返 `501`，引导工单中心人工办理） | 必要事务 |
| 36 | `closing` | privacy | **已触发** | `internal/auth/m2_social_privacy.go:842`（`HandlePrivacyRequest` `kind=close` 同事务入队） | 必要事务 |
| 37 | `closed` | privacy | **已触发** | `internal/moderation/privacy_closer.go:102`, `internal/staff/m7_handlers.go:762`, `internal/staff/m7_handlers.go:2023` | 必要事务 |
| 38 | `ticket_created` | account | **已触发** | `internal/staff/tickets.go:562` | 抑制列表保护 |
| 39 | `ticket_replied` | account | **已触发** | `internal/staff/tickets.go:1488` | 抑制列表保护 |
| 40 | `ticket_resolved` | account | **已触发** | `internal/staff/tickets.go:1390` | 抑制列表保护 |

- **源码实证统计**：合计 **40 套**（与 `product/mail/catalog.json` 键集合完全一致）；其中 **38 套**业务/定时自动触发，**1 套**超管显式人工广播（`policy`，默认关闭），**1 套**诚实标注未来功能/人工办理（`export`）。
- **测试证据**：
  - `internal/messaging/templates_test.go`（`TestAll40ChineseMailTemplates`、`TestSESCallbackSuppressionAndDedup`）
  - `internal/messaging/mail_matrix_evidence_test.go`（`TestMailTemplateQueueEvidence`：校验 40 键覆盖、38+1+1 口径、39 套引用源码真实性、中文渲染及 `outbox` → `messaging.Worker` → 本地 Mailpit 投递）
  - `internal/billing/mail_hooks_test.go`（`TestBillingMailHooksAndMailpit`）
  - `internal/staff/mail_hooks_test.go`（`TestStaffMailHooksAndPolicyBroadcast`）
  - `internal/resources/quota_mail_test.go`（`TestQuotaMailActionURLAndMailpitDelivery`）
  - `internal/auth/mail_hooks_test.go`（`TestAuthMailHooksAndMailpitDelivery`）
  - `internal/workspaces/mail_hooks_test.go`（`TestWorkspaceMailHooksAndPreferenceSuppression`）
  - `internal/moderation/mail_hooks_test.go`（`TestModerationAndScheduledMailHooks`）
