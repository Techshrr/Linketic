# Linketic 49 套简体中文邮件模板触发与投递对照表

> 更新日期：2026-12-28（分支 `feat/v1.3.0-whmcs-billing-promos-status`）。本表以 `product/mail/catalog.json`（全部 49 个模板键）与 `internal/` 非测试源码实际 `outbox.Enqueue(topic="mail.send")` 调用点为唯一事实依据。
>
> **状态口径**：
> - **已触发（48 套）**：业务链路或 Worker 定时任务中存在真实 `outbox (topic="mail.send")` 入队调用（含可选通知偏好校验与幂等业务键），下方附精确 `file:line`。
> - **人工广播（1 套）**：`policy` 默认关闭，**仅当**超级管理员在保存法律文档时同时勾选「正式发布」与「通知活跃已验证用户」（`published=true && notify_users=true`）才触发群发。
> - **未来功能（0 套）**：v1.3.0 新增的 7 套 WHMCS 账单、余额与套餐指派通知模板已全部完成业务触发点与定时巡检接入。
>
> **本轮已完成闭环**：`quota` 空 `action_url` 缺陷已修复（现为 `<AppOrigin>/w/<slug>/billing`）；全站可选分类默认偏好已统一为 `resource_moderation`/`workspace_invite` 默认开启、`product_updates` 默认关闭。

| # | 模板键 (`template_key`) | 分类 | 触发状态 | 业务代码入口 / 核查说明 | 退信抑制 / 偏好 |
| --- | --- | --- | --- | --- | --- |
| 1 | `verify` | account | **已触发** | `internal/auth/service.go:503`, `internal/auth/service.go:867`, `internal/auth/m2_social_privacy.go:564` | 必要事务 |
| 2 | `welcome` | account | **已触发** | `internal/auth/service.go:712`, `internal/auth/m2_social_privacy.go:577`（后台测试发送：`internal/staff/settings_handlers.go:459`） | 抑制列表保护 |
| 3 | `reset` | security | **已触发** | `internal/auth/m2_security.go:219` | 必要事务 |
| 4 | `social_help` | security | **已触发** | `internal/auth/m2_security.go:190` | 抑制列表保护 |
| 5 | `password_changed` | security | **已触发** | `internal/auth/m2_security.go:298`, `internal/auth/m2_security.go:652` | 必要事务 |
| 6 | `email_verify` | security | **已触发** | `internal/auth/m2_security.go:587` | 必要事务 |
| 7 | `email_changed` | security | **已触发** | `internal/auth/service.go:644` | 必要事务 |
| 8 | `device` | security | **已触发** | `internal/auth/service.go:987`, `internal/auth/m2_security.go:129`（仅历史会话后首次出现的新设备触发） | 必要安全提醒 |
| 9 | `identity_linked` | security | **已触发** | `internal/auth/m2_social_privacy.go:315` | 抑制列表保护 |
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
| 35 | `export` | privacy | **已触发** | `internal/privacy/export_worker.go:762`（个人数据自助导出完成后单次通知，仅含登录后站内入口与有效期，无附件/直链） | 必要事务 |
| 36 | `closing` | privacy | **已触发** | `internal/auth/m2_social_privacy.go:867`（`HandlePrivacyRequest` `kind=close` 同事务入队） | 必要事务 |
| 37 | `closed` | privacy | **已触发** | `internal/moderation/privacy_closer.go:102`, `internal/staff/m7_handlers.go:724` | 必要事务 |
| 38 | `ticket_created` | account | **已触发** | `internal/staff/tickets.go:562` | 抑制列表保护 |
| 39 | `ticket_replied` | account | **已触发** | `internal/staff/tickets.go:1511` | 抑制列表保护 |
| 40 | `ticket_resolved` | account | **已触发** | `internal/staff/tickets.go:1400` | 抑制列表保护 |
| 41 | `ticket_reply_reminder` | account | **已触发** | `internal/moderation/ticket_lifecycle.go:429`（Worker 每分钟巡检，等待客户回复超时单次提醒） | 抑制列表保护 |
| 42 | `ticket_auto_closed` | account | **已触发** | `internal/moderation/ticket_lifecycle.go:265`（Worker 每分钟巡检，超期自动关闭工单通知） | 抑制列表保护 |
| 43 | `invoice_created` | billing | **已触发** | `internal/billing/service.go:712`, `internal/billing/credits.go:424`, `internal/staff/invoices_admin.go:525`, `internal/staff/invoices_admin.go:816` | 必要履约 |
| 44 | `invoice_payment_reminder` | billing | **已触发** | `internal/moderation/invoice_lifecycle.go:173`（Worker 定时巡检，待付账单到期前单次提醒） | 可选 `billing_reminders` |
| 45 | `invoice_overdue` | billing | **已触发** | `internal/moderation/invoice_lifecycle.go:270`, `internal/staff/invoices_admin.go:804` | 可选 `billing_reminders` |
| 46 | `invoice_cancelled` | billing | **已触发** | `internal/billing/invoices.go:855`, `internal/moderation/invoice_lifecycle.go:370`, `internal/staff/invoices_admin.go:776`, `internal/staff/invoices_admin.go:813` | 可选 `billing_reminders` |
| 47 | `invoice_waived` | billing | **已触发** | `internal/staff/invoices_admin.go:675`, `internal/staff/invoices_admin.go:810` | 必要履约 |
| 48 | `credit_adjusted` | billing | **已触发** | `internal/staff/customers_360.go:132`, `internal/billing/service.go:586`, `internal/billing/service.go:719`, `internal/billing/invoices.go:627`, `internal/billing/invoices.go:751`, `internal/billing/native_callbacks.go:146` | 必要履约 |
| 49 | `plan_assigned` | billing | **已触发** | `internal/staff/customers_360.go:632` | 必要履约 |

- **源码实证统计**：合计 **49 套**（与 `product/mail/catalog.json` 键集合完全一致）；其中 **48 套**业务/定时自动触发，**1 套**超管显式人工广播（`policy`，默认关闭），**0 套**未来功能。
- **测试证据**：
  - `internal/messaging/templates_test.go`（`TestAll40ChineseMailTemplates`、`TestSESCallbackSuppressionAndDedup`）
  - `internal/messaging/mail_matrix_evidence_test.go`（`TestMailTemplateQueueEvidence`：校验 49 键覆盖、48+1+0 口径、49 套已接入源码引用真实性、49 套中文渲染及 `outbox` → `messaging.Worker` → 本地 Mailpit 投递）
  - `internal/moderation/ticket_lifecycle_test.go`（工单未回复提醒与自动关闭全链路集成测试）
  - `internal/messaging/mail_guard_test.go`（邮件关闭/异常/重启/重试/DB 读失败 0 外发、恢复开关不重放旧件）
  - `internal/privacy/export_test.go`（导出全链路触发单次 `export` 邮件）
  - `internal/billing/mail_hooks_test.go`（`TestBillingMailHooksAndMailpit`）
  - `internal/staff/mail_hooks_test.go`（`TestStaffMailHooksAndPolicyBroadcast`）
  - `internal/resources/quota_mail_test.go`（`TestQuotaMailActionURLAndMailpitDelivery`）
  - `internal/auth/mail_hooks_test.go`（`TestAuthMailHooksAndMailpitDelivery`）
  - `internal/workspaces/mail_hooks_test.go`（`TestWorkspaceMailHooksAndPreferenceSuppression`）
  - `internal/moderation/mail_hooks_test.go`（`TestModerationAndScheduledMailHooks`）
