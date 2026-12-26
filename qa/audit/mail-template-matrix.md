# Linketic 40 套简体中文邮件模板触发与投递对照表

> 更新日期：2026-12-26（分支 `fix/v1.1.2-review-remediation`）。本表以 `product/mail/catalog.json`（全部 40 个模板键）与 `internal/` 非测试源码实际 `outbox.Enqueue(topic="mail.send")` 调用点为唯一事实依据。
>
> **状态口径**：
> - **已触发（15 套）**：业务代码中存在真实 `outbox (topic="mail.send")` 入队调用，且下方附精确 `file:line`。
> - **待接入/保留（25 套）**：`product/mail/catalog.json` 已定义模板并支持渲染、变量校验与后台预览覆盖，但当前 `internal/` 源码尚未调用 `mail.send` 入队（部分事件仅写站内 `notifications` 或审计日志）。
>
> **历史勘误说明**：旧版对照表误用不存在于 `catalog.json` 的键名（`owner_transfer`、`owner_done`、`export_ready`、`batch_done`、`export_personal`、`close_scheduled`、`close_cancelled`），真实键名为 `transfer`、`export`、`closing`、`closed`；且 `device` 仅作为会话列表 JSON 字段（`internal/auth/m2_security.go:423`）返回，并未入队发信。

| # | 模板键 (`template_key`) | 分类 | 触发状态 | 业务代码入口 / 核查说明 | 退信抑制 |
| --- | --- | --- | --- | --- | --- |
| 1 | `verify` | account | **已触发** | `internal/auth/service.go:503`, `internal/auth/service.go:867`, `internal/auth/m2_social_privacy.go:560` | 必要事务，记失败状态 |
| 2 | `welcome` | account | **已触发** | `internal/auth/service.go:712`, `internal/auth/m2_social_privacy.go:573`（后台测试发送：`internal/staff/settings_handlers.go:458`） | 抑制列表保护 |
| 3 | `reset` | security | **已触发** | `internal/auth/m2_security.go:219` | 必要事务，记失败状态 |
| 4 | `social_help` | security | **已触发** | `internal/auth/m2_security.go:190` | 抑制列表保护 |
| 5 | `password_changed` | security | **已触发** | `internal/auth/m2_security.go:298`, `internal/auth/m2_security.go:652` | 必要事务 |
| 6 | `email_verify` | security | **已触发** | `internal/auth/m2_security.go:587` | 必要事务 |
| 7 | `email_changed` | security | **已触发** | `internal/auth/service.go:644` | 必要事务 |
| 8 | `device` | security | **待接入/保留** | 未调用 `mail.send`；`"device"` 仅用于会话列表字段（`internal/auth/m2_security.go:423`） | 抑制列表保护 |
| 9 | `identity_linked` | security | **已触发** | `internal/auth/m2_social_privacy.go:311` | 抑制列表保护 |
| 10 | `identity_removed` | security | **待接入/保留** | 未调用 `mail.send`（解绑身份保留键，供后续接入） | 抑制列表保护 |
| 11 | `mfa_changed` | security | **待接入/保留** | 未调用 `mail.send`（MFA 启停/轮换保留键，供后续接入） | 抑制列表保护 |
| 12 | `invite` | team | **已触发** | `internal/workspaces/m2_handlers.go:747`, `internal/workspaces/m2_handlers.go:838` | 抑制列表保护 |
| 13 | `invite_cancelled` | team | **待接入/保留** | 未调用 `mail.send`（撤回邀请保留键，供后续接入） | 可选偏好 |
| 14 | `role_changed` | team | **待接入/保留** | 未调用 `mail.send`（角色变更保留键，供后续接入） | 可选偏好 |
| 15 | `removed` | team | **待接入/保留** | 未调用 `mail.send`（移除成员保留键，供后续接入） | 可选偏好 |
| 16 | `transfer` | team | **已触发** | `internal/workspaces/m2_handlers.go:1022`（与 `catalog.json` 键名一致，非 `owner_transfer`） | 必要事务 |
| 17 | `scan_rejected` | safety | **待接入/保留** | 未调用 `mail.send`（`internal/moderation/file_worker.go:271` 当前仅写站内 `notifications`） | 可选偏好 |
| 18 | `report_received` | safety | **待接入/保留** | 未调用 `mail.send`（免登录举报当前以页面一次性回执返回） | 抑制列表保护 |
| 19 | `restricted` | safety | **待接入/保留** | 未调用 `mail.send`（资源限制通知保留键） | 抑制列表保护 |
| 20 | `appeal_result` | safety | **待接入/保留** | 未调用 `mail.send`（申诉裁决保留键） | 抑制列表保护 |
| 21 | `restored` | safety | **待接入/保留** | 未调用 `mail.send`（解除限制保留键） | 可选偏好 |
| 22 | `domain_ok` | domain | **待接入/保留** | 未调用 `mail.send`（域名验证激活保留键） | 可选偏好 |
| 23 | `dns_error` | domain | **待接入/保留** | 未调用 `mail.send`（DNS 验证失败保留键） | 可选偏好 |
| 24 | `cert_expiring` | domain | **待接入/保留** | 未调用 `mail.send`（需外部证书到期巡检任务接入） | 可选偏好 |
| 25 | `detached` | domain | **待接入/保留** | 未调用 `mail.send`（解绑自定义域名保留键） | 可选偏好 |
| 26 | `paid` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/billing/stripe_callback.go` 当前写发票、权益与审计，尚未入队付款确认邮件） | 必要履约 |
| 27 | `renewal` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/moderation/billing_reconcile.go:109` 当前仅写站内 `notifications`） | 必要履约 |
| 28 | `manual_renew` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/moderation/billing_reconcile.go:109` 当前仅写站内 `notifications`） | 必要履约 |
| 29 | `payment_failed` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/billing/stripe_callback.go` 当前写 `past_due` 与审计） | 必要履约 |
| 30 | `downgrade` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/billing/stripe_callback.go` 当前写降级与保留资产审计） | 必要履约 |
| 31 | `cancelled` | billing | **已触发** | `internal/billing/service.go:647` | 必要履约 |
| 32 | `refunded` | billing | **待接入/保留** | 未调用 `mail.send`（`internal/billing/stripe_callback.go` 与 `service.go` 当前写退款记录与审计，尚未入队退款邮件） | 必要履约 |
| 33 | `quota` | billing | **已触发** | `internal/resources/quota.go:175`（已知待修复：`action_url` 当前传空串 `""`，实发渲染会因链接校验失败，见本文备注） | 必要履约 |
| 34 | `policy` | privacy | **待接入/保留** | 未调用 `mail.send`（重大条款更新须人工审签广播） | 必要事务 |
| 35 | `export` | privacy | **待接入/保留** | 未调用 `mail.send`（数据导出就绪保留键，原误写为 `export_ready` / `export_personal`） | 必要事务 |
| 36 | `closing` | privacy | **待接入/保留** | 未调用 `mail.send`（注销冷静期开始保留键，原误写为 `close_scheduled`） | 必要事务 |
| 37 | `closed` | privacy | **待接入/保留** | 未调用 `mail.send`（账号已关闭保留键） | 必要事务 |
| 38 | `ticket_created` | account | **已触发** | `internal/staff/tickets.go:562` | 抑制列表保护 |
| 39 | `ticket_replied` | account | **已触发** | `internal/staff/tickets.go:1488` | 抑制列表保护 |
| 40 | `ticket_resolved` | account | **已触发** | `internal/staff/tickets.go:1390` | 抑制列表保护 |

- **源码实证统计**：合计 **40 套**（与 `product/mail/catalog.json` 键集合完全一致）；其中 **15 套**已在业务链路中真实入队 `outbox (topic="mail.send")`，**25 套**为 **待接入/保留**。
- **已知缺陷标注（待后续排期修复）**：`internal/resources/quota.go:177` 构造 `quota` 邮件载荷时传入 `"action_url": ""`，会被 `internal/adapter/mail/mail.go` 的 `validateActionURL`（“邮件操作链接不能为空”）拒绝渲染。补齐账单页 URL 后方可真实投递成功。
- **测试证据**：
  - `internal/messaging/templates_test.go`（`TestAll40ChineseMailTemplates`、`TestSESCallbackSuppressionAndDedup`）
  - `internal/messaging/mail_matrix_evidence_test.go`（`TestMailTemplateQueueEvidence`：解析本表并校验全部 40 键覆盖、15 套 `已触发` 源码引用存在性、`outbox` 入队 → `messaging.Worker` → 本地 Mailpit/内存 Sender 投递闭环）
