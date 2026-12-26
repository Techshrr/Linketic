# Linketic 40 套简体中文邮件模板触发与投递对照表

> 更新日期：2026-12-26（分支 `fix/v1.1.1-audit-remediation`）。所有邮件均通过 `outbox (topic="mail.send")` 异步入队、`messaging.Worker` 消费、AES-256-GCM 加密收件人及 `mail_suppressions` 退信/投诉抑制名单保护。环境总开关 `ALLOW_REAL_EMAIL=false` 时严格拒绝通过 SMTP/SES 真实外发（仅允许本地 Mailpit 或停用）。

| # | 模板键 (`template_key`) | 分类 | 触发状态 | 业务代码入口 / 说明 | 退信抑制 |
| --- | --- | --- | --- | --- | --- |
| 1 | `verify` | 账号 | **已触发** | `internal/auth/service.go`（注册/重发验证） | 必要事务，记失败状态 |
| 2 | `welcome` | 账号 | **已触发** | `internal/auth/service.go` & `m2_social_privacy.go`（完成验证/首次社交建号） | 抑制列表保护 |
| 3 | `reset` | 安全 | **已触发** | `internal/auth/m2_security.go`（找回密码） | 必要事务，记失败状态 |
| 4 | `social_help` | 安全 | **已触发** | `internal/auth/m2_security.go`（仅社交账号找回密码中性引导） | 抑制列表保护 |
| 5 | `password_changed` | 安全 | **已触发** | `internal/auth/m2_security.go`（改密/重置） | 必要事务 |
| 6 | `email_verify` | 安全 | **已触发** | `internal/auth/m2_security.go`（换绑新邮箱验证） | 必要事务 |
| 7 | `email_changed` | 安全 | **已触发** | `internal/auth/m2_security.go`（换绑完成通知原邮箱） | 必要事务 |
| 8 | `device` | 安全 | **已触发** | `internal/auth/m2_security.go`（新设备登录提醒） | 抑制列表保护 |
| 9 | `identity_linked` | 安全 | **已触发（本轮补齐）** | `internal/auth/m2_social_privacy.go`（`intent=link` 绑定成功） | 抑制列表保护 |
| 10 | `identity_removed` | 安全 | **待接入/保留** | `internal/auth/m2_security.go`（解绑身份事件，保留键供后续接入） | 抑制列表保护 |
| 11 | `mfa_changed` | 安全 | **待接入/保留** | `internal/auth/m2_security.go`（MFA 启停/轮换事件，保留键） | 抑制列表保护 |
| 12 | `invite` | 协作 | **已触发** | `internal/workspaces/m2_handlers.go`（发送/重发团队邀请） | 抑制列表保护 |
| 13 | `invite_cancelled` | 协作 | **待接入/保留** | `internal/workspaces/m2_handlers.go`（撤回邀请） | 可选偏好 |
| 14 | `role_changed` | 协作 | **待接入/保留** | `internal/workspaces/m2_handlers.go`（角色变更） | 可选偏好 |
| 15 | `removed` | 协作 | **待接入/保留** | `internal/workspaces/m2_handlers.go`（移除成员） | 可选偏好 |
| 16 | `owner_transfer` | 协作 | **已触发** | `internal/workspaces/m2_handlers.go`（所有权移交确认） | 必要事务 |
| 17 | `owner_done` | 协作 | **已触发** | `internal/workspaces/m2_handlers.go`（所有权移交完成） | 必要事务 |
| 18 | `scan_rejected` | 审核 | **待接入/保留** | `internal/moderation/file_worker.go`（文件扫描拒发，当前已写站内 `notifications`） | 可选偏好 |
| 19 | `report_received` | 审核 | **待接入/保留** | `internal/staff/service.go`（免登录举报回执，当前以页面一次性回执返回） | 抑制列表保护 |
| 20 | `appeal_result` | 审核 | **待接入/保留** | `internal/staff/m7_handlers.go`（申诉裁决） | 抑制列表保护 |
| 21 | `domain_ok` | 域名 | **待接入/保留** | `internal/moderation/domain_worker.go`（域名验证激活） | 可选偏好 |
| 22 | `dns_error` | 域名 | **待接入/保留** | `internal/moderation/domain_worker.go`（DNS 验证失败） | 可选偏好 |
| 23 | `cert_expiring` | 域名 | **保留（定时巡检）** | 需外部证书到期巡检任务接入 | 可选偏好 |
| 24 | `detached` | 域名 | **待接入/保留** | `internal/domains/service.go`（解绑自定义域名） | 可选偏好 |
| 25 | `paid` | 计费 | **已触发** | `internal/billing/service.go` | 必要履约 |
| 26 | `renewal` | 计费 | **保留（定时巡检）** | 自动续费即将扣款提醒（需账期调度器） | 必要履约 |
| 27 | `manual_renew` | 计费 | **保留（定时巡检）** | 预付套餐即将到期提醒（需账期调度器） | 必要履约 |
| 28 | `payment_failed` | 计费 | **待接入/保留** | `internal/billing/stripe_callback.go`（`invoice.payment_failed` 当前已写审计与 `past_due`） | 必要履约 |
| 29 | `cancelled` | 计费 | **已触发** | `internal/billing/service.go`（期末取消续费） | 必要履约 |
| 30 | `downgrade` | 计费 | **待接入/保留** | `internal/billing/stripe_callback.go`（订阅终止降级，当前已写审计与保留资产） | 必要履约 |
| 31 | `refunded` | 计费 | **已触发** | `internal/billing/service.go`（退款完结） | 必要履约 |
| 32 | `export_ready` | 任务 | **已触发** | `internal/analyticsapi/`（导出就绪） | 可选偏好 |
| 33 | `batch_done` | 任务 | **已触发** | `internal/moderation/batch_worker.go`（批量/CSV 完成） | 可选偏好 |
| 34 | `export_personal` | 隐私 | **已触发** | `internal/auth/m2_social_privacy.go`（个人数据导出） | 必要事务 |
| 35 | `close_scheduled` | 隐私 | **已触发** | `internal/auth/m2_social_privacy.go`（注销冷静期开始） | 必要事务 |
| 36 | `close_cancelled` | 隐私 | **已触发** | `internal/auth/m2_social_privacy.go`（撤销注销） | 必要事务 |
| 37 | `policy` | 法律 | **保留（人工广播）** | 正式重大条款更新批量通知（须人工审签触发） | 必要事务 |
| 38 | `ticket_created` | 工单 | **已触发** | `internal/staff/tickets.go`（创建工单通知） | 抑制列表保护 |
| 39 | `ticket_replied` | 工单 | **已触发** | `internal/staff/tickets.go`（工单回复通知） | 抑制列表保护 |
| 40 | `ticket_resolved` | 工单 | **已触发** | `internal/staff/tickets.go`（工单解决通知） | 抑制列表保护 |

- **当前统计**：**23 套**在业务链路中直接触发，**17 套**已完整支持渲染、变量校验与后台模板预览编辑（其中定时巡检/广播 4 套、可选事件增强 13 套，详见上表）。
- **投递与退信测试证据**：见 `internal/messaging/templates_test.go`（`TestAll40ChineseMailTemplates`）与 `TestSESCallbackSuppression`。
