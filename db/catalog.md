# PostgreSQL 字段目录

空库应用 Up 后从 information_schema 提取，共 60 张表，444 个字段。类型为基础类型，长度、枚举、外键、检查、索引和生成列以 SQL 为准。

## users　用户主体

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| display_name | character varying | 否 | — |
| time_zone | text | 否 | 'UTC'::text |
| avatar_key | text | 是 | — |
| created_at | timestamp with time zone | 否 | now() |
| state | text | 否 | — |
| auth_epoch | integer | 否 | 1 |
| closed_at | timestamp with time zone | 是 | — |

## user_emails　邮箱验证与主地址

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| address | text | 否 | — |
| email_key | text | 否 | — |
| verified_at | timestamp with time zone | 是 | — |
| is_primary | boolean | 否 | false |
| retired_at | timestamp with time zone | 是 | — |

## credentials　本地口令摘要

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| user_id | uuid | 否 | — |
| password_hash | text | 否 | — |
| changed_at | timestamp with time zone | 否 | now() |

## identities　第三方身份

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| provider | text | 否 | — |
| subject | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## auth_transactions　授权事务

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| intent | text | 否 | — |
| provider | text | 否 | — |
| user_id | uuid | 是 | — |
| browser_digest | bytea | 否 | — |
| state_digest | bytea | 是 | — |
| nonce_digest | bytea | 是 | — |
| pkce_cipher | bytea | 是 | — |
| context_cipher | bytea | 是 | — |
| return_path | text | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| used_at | timestamp with time zone | 是 | — |

## action_tokens　一次性凭据

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| purpose | text | 否 | — |
| digest | bytea | 否 | — |
| user_id | uuid | 是 | — |
| binding_id | uuid | 是 | — |
| expires_at | timestamp with time zone | 否 | — |
| used_at | timestamp with time zone | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## sessions　客户会话

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| digest | bytea | 否 | — |
| epoch | integer | 否 | — |
| device_label | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |
| seen_at | timestamp with time zone | 否 | now() |
| expires_at | timestamp with time zone | 否 | — |
| step_up_at | timestamp with time zone | 是 | — |
| revoked_at | timestamp with time zone | 是 | — |

## mfa_factors　多因素凭据

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| kind | text | 否 | — |
| secret_cipher | bytea | 否 | — |
| confirmed_at | timestamp with time zone | 是 | — |
| last_step | bigint | 是 | — |
| disabled_at | timestamp with time zone | 是 | — |

## recovery_codes　单次恢复码

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| factor_id | uuid | 否 | — |
| digest | bytea | 否 | — |
| used_at | timestamp with time zone | 是 | — |

## staff　员工独立主体

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| sso_subject | text | 否 | — |
| role | text | 否 | — |
| active | boolean | 否 | false |
| created_at | timestamp with time zone | 否 | now() |

## staff_sessions　管理会话

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| staff_id | uuid | 否 | — |
| digest | bytea | 否 | — |
| mfa_at | timestamp with time zone | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| revoked_at | timestamp with time zone | 是 | — |

## plan_versions　不可变套餐版本

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| tier | text | 否 | — |
| revision | integer | 否 | — |
| limits | jsonb | 否 | — |
| prices | jsonb | 否 | — |
| published_at | timestamp with time zone | 是 | — |

## workspaces　计费与资源空间

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| name | character varying | 否 | — |
| slug | character varying | 否 | — |
| personal_for | uuid | 是 | — |
| plan_id | uuid | 否 | — |
| region | text | 否 | — |
| state | text | 否 | 'active'::text |
| billing_email | text | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## members　空间成员

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| workspace_id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| role | text | 否 | — |
| joined_at | timestamp with time zone | 否 | now() |

## invitations　团队邀请

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| invited_by | uuid | 否 | — |
| email_key | text | 否 | — |
| role | text | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| accepted_at | timestamp with time zone | 是 | — |
| revoked_at | timestamp with time zone | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## handoffs　试用交接

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| browser_digest | bytea | 否 | — |
| payload_cipher | bytea | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| consumed_at | timestamp with time zone | 是 | — |

## domains　域名注册和状态

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 是 | — |
| hostname | text | 否 | — |
| purpose | text | 否 | — |
| region | text | 否 | — |
| provider | text | 否 | — |
| state | text | 否 | — |
| ownership_record | text | 是 | — |
| provider_ref | text | 是 | — |
| verified_at | timestamp with time zone | 是 | — |
| valid_until | timestamp with time zone | 是 | — |
| default_url | text | 是 | — |
| not_found_url | text | 是 | — |
| version | bigint | 否 | 1 |
| created_at | timestamp with time zone | 否 | now() |

## domain_checks　检查记录

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| domain_id | uuid | 否 | — |
| kind | text | 否 | — |
| result | text | 否 | — |
| details | jsonb | 否 | — |
| checked_at | timestamp with time zone | 否 | now() |

## uploads　分片任务

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| created_by | uuid | 否 | — |
| filename | text | 否 | — |
| object_key | text | 否 | — |
| provider_upload | text | 是 | — |
| declared_bytes | bigint | 否 | — |
| expected_sha256 | text | 是 | — |
| content_type | text | 否 | — |
| state | text | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## files　私有物理文件

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| upload_id | uuid | 否 | — |
| provider | text | 否 | — |
| bucket | text | 否 | — |
| object_key | text | 否 | — |
| sha256 | text | 否 | — |
| filename | text | 否 | — |
| media_type | text | 否 | — |
| size_bytes | bigint | 否 | — |
| scan | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |
| deleted_at | timestamp with time zone | 是 | — |

## resources　四类资源

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| created_by | uuid | 否 | — |
| kind | text | 否 | — |
| title | character varying | 否 | ''::character varying |
| target_url | text | 是 | — |
| file_id | uuid | 是 | — |
| payload | jsonb | 是 | — |
| routing | jsonb | 否 | '{}'::jsonb |
| access_hash | text | 是 | — |
| active_from | timestamp with time zone | 是 | — |
| expires_at | timestamp with time zone | 是 | — |
| max_clicks | bigint | 是 | — |
| used_count | bigint | 否 | 0 |
| burn | boolean | 否 | false |
| consumed_at | timestamp with time zone | 是 | — |
| state | text | 否 | 'draft'::text |
| review | text | 否 | 'pending'::text |
| version | bigint | 否 | 1 |
| policy_version | bigint | 否 | 1 |
| created_at | timestamp with time zone | 否 | now() |
| updated_at | timestamp with time zone | 否 | now() |
| deleted_at | timestamp with time zone | 是 | — |
| folder_id | uuid | 是 | — |

## addresses　路由映射及墓碑

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| resource_id | uuid | 否 | — |
| domain_id | uuid | 否 | — |
| slug | character varying | 否 | — |
| status | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## revisions　资源历史

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| resource_id | uuid | 否 | — |
| version | bigint | 否 | — |
| snapshot | jsonb | 否 | — |
| author_id | uuid | 是 | — |
| review | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## bio_drafts　主页草稿

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| resource_id | uuid | 否 | — |
| draft | jsonb | 否 | — |
| version | bigint | 否 | — |
| edited_by | uuid | 否 | — |
| updated_at | timestamp with time zone | 否 | now() |

## tags　空间标签

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| name | character varying | 否 | — |

## resource_tags　标签关联

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| workspace_id | uuid | 否 | — |
| resource_id | uuid | 否 | — |
| tag_id | uuid | 否 | — |

## folders　资源目录

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| name | text | 否 | — |
| parent_id | uuid | 是 | — |

## access_grants　短期访客授权

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| resource_id | uuid | 否 | — |
| policy_version | bigint | 否 | — |
| digest | bytea | 否 | — |
| purpose | text | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| revoked_at | timestamp with time zone | 是 | — |

## access_claims　访问核销

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| resource_id | uuid | 否 | — |
| claim_key | uuid | 否 | — |
| policy_version | bigint | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## utm_templates　营销模板

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| name | text | 否 | — |
| fields | jsonb | 否 | — |

## subscriptions　订阅

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| plan_id | uuid | 否 | — |
| provider | text | 否 | — |
| external_id | text | 否 | — |
| customer_ref | text | 否 | — |
| status | text | 否 | — |
| mode | text | 否 | — |
| period_start | timestamp with time zone | 否 | — |
| period_end | timestamp with time zone | 否 | — |
| cancel_at_end | boolean | 否 | false |

## invoices　发票

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| subscription_id | uuid | 是 | — |
| provider_ref | text | 否 | — |
| amount_minor | bigint | 否 | — |
| currency | character | 否 | — |
| status | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## refunds　退款

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| invoice_id | uuid | 否 | — |
| amount_minor | bigint | 否 | — |
| provider_ref | text | 是 | — |
| reason | text | 否 | — |
| status | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## provider_events　收款事件幂等

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| provider | text | 否 | — |
| event_id | text | 否 | — |
| kind | text | 否 | — |
| object_ref | text | 否 | — |
| minimal_payload | jsonb | 否 | — |
| received_at | timestamp with time zone | 否 | now() |
| processed_at | timestamp with time zone | 是 | — |

## entitlements　扩展权益

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| source_key | text | 否 | — |
| benefits | jsonb | 否 | — |
| starts_at | timestamp with time zone | 否 | — |
| ends_at | timestamp with time zone | 是 | — |

## usage_buckets　用量与预占

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| workspace_id | uuid | 否 | — |
| metric | text | 否 | — |
| period_key | text | 否 | — |
| used | bigint | 否 | 0 |
| reserved | bigint | 否 | 0 |

## usage_ledger　用量流水

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| metric | text | 否 | — |
| period_key | text | 否 | — |
| event_key | text | 否 | — |
| delta | bigint | 否 | — |
| reserved_delta | bigint | 否 | — |
| at | timestamp with time zone | 否 | now() |

## reservations　额度预留

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| metric | text | 否 | — |
| period_key | text | 否 | — |
| amount | bigint | 否 | — |
| state | text | 否 | — |
| expires_at | timestamp with time zone | 否 | — |

## api_keys　开发者密钥

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| created_by | uuid | 否 | — |
| label | text | 否 | — |
| prefix | text | 否 | — |
| digest | bytea | 否 | — |
| scopes | ARRAY | 否 | — |
| expires_at | timestamp with time zone | 否 | — |
| last_used_at | timestamp with time zone | 是 | — |
| revoked_at | timestamp with time zone | 是 | — |

## webhook_endpoints　客户通知端点

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 否 | — |
| url | text | 否 | — |
| secret_cipher | bytea | 否 | — |
| events | ARRAY | 否 | — |
| active | boolean | 否 | false |

## outbox　业务事件发件箱

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 是 | — |
| topic | text | 否 | — |
| business_key | text | 否 | — |
| payload | jsonb | 否 | — |
| created_at | timestamp with time zone | 否 | now() |
| available_at | timestamp with time zone | 否 | now() |
| lease_until | timestamp with time zone | 是 | — |
| attempts | integer | 否 | 0 |
| finished_at | timestamp with time zone | 是 | — |
| last_error_code | text | 是 | — |

## deliveries　出站事件投递

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| endpoint_id | uuid | 否 | — |
| event_id | uuid | 否 | — |
| attempts | integer | 否 | 0 |
| http_status | integer | 是 | — |
| next_at | timestamp with time zone | 是 | — |
| finished_at | timestamp with time zone | 是 | — |

## jobs　异步任务

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 是 | — |
| user_id | uuid | 是 | — |
| kind | text | 否 | — |
| state | text | 否 | — |
| progress | integer | 否 | 0 |
| result_key | text | 是 | — |
| error_code | text | 是 | — |
| expires_at | timestamp with time zone | 是 | — |
| created_at | timestamp with time zone | 否 | now() |
| updated_at | timestamp with time zone | 否 | now() |

## idempotency　请求重放控制

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| principal | text | 否 | — |
| operation | text | 否 | — |
| request_key | text | 否 | — |
| body_digest | bytea | 否 | — |
| result_ref | text | 是 | — |
| response_code | integer | 是 | — |
| expires_at | timestamp with time zone | 否 | — |

## mail_messages　发信队列

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| template_key | text | 否 | — |
| recipient_cipher | bytea | 否 | — |
| recipient_digest | bytea | 否 | — |
| dedupe_key | text | 否 | — |
| provider_ref | text | 是 | — |
| state | text | 否 | — |
| secret_payload_cipher | bytea | 是 | — |
| expires_at | timestamp with time zone | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## mail_events　投递事件

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| message_id | uuid | 是 | — |
| provider_event | text | 否 | — |
| kind | text | 否 | — |
| reason_code | text | 是 | — |
| occurred_at | timestamp with time zone | 否 | — |

## suppressions　邮箱抑制

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| recipient_digest | bytea | 否 | — |
| category | text | 否 | — |
| reason | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## notifications　站内消息

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| template_key | text | 否 | — |
| params | jsonb | 否 | — |
| read_at | timestamp with time zone | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## notification_preferences　订阅偏好

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| user_id | uuid | 否 | — |
| optional_categories | ARRAY | 否 | '{}'::text[] |
| updated_at | timestamp with time zone | 否 | now() |

## legal_versions　政策历史

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| document | text | 否 | — |
| version | text | 否 | — |
| digest | text | 否 | — |
| content_key | text | 否 | — |
| effective_at | timestamp with time zone | 否 | — |

## legal_events　政策及同意记录

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 是 | — |
| version_id | uuid | 否 | — |
| source | text | 否 | — |
| action | text | 否 | — |
| purpose | text | 否 | — |
| recorded_at | timestamp with time zone | 否 | now() |

## privacy_requests　权利申请

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| user_id | uuid | 是 | — |
| kind | text | 否 | — |
| state | text | 否 | — |
| job_id | uuid | 是 | — |
| requested_at | timestamp with time zone | 否 | now() |
| due_at | timestamp with time zone | 是 | — |
| finished_at | timestamp with time zone | 是 | — |

## scans　内容扫描

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| resource_id | uuid | 是 | — |
| file_id | uuid | 是 | — |
| version | bigint | 否 | — |
| target_digest | bytea | 否 | — |
| provider | text | 否 | — |
| verdict | text | 否 | — |
| checked_at | timestamp with time zone | 否 | now() |

## reports　举报案件

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| resource_id | uuid | 是 | — |
| url_cipher | bytea | 否 | — |
| category | text | 否 | — |
| body_cipher | bytea | 否 | — |
| reporter_cipher | bytea | 是 | — |
| receipt_digest | bytea | 否 | — |
| state | text | 否 | — |
| assigned_to | uuid | 是 | — |
| created_at | timestamp with time zone | 否 | now() |
| updated_at | timestamp with time zone | 否 | now() |

## moderation_actions　审核动作

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| report_id | uuid | 是 | — |
| object_kind | text | 否 | — |
| object_id | uuid | 否 | — |
| action | text | 否 | — |
| reason | text | 否 | — |
| evidence_ref | text | 是 | — |
| agent_id | uuid | 是 | — |
| reviewed_by | uuid | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## appeals　申诉

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| action_id | uuid | 否 | — |
| user_id | uuid | 否 | — |
| body_cipher | bytea | 否 | — |
| state | text | 否 | — |
| reviewer_id | uuid | 是 | — |
| resolution | text | 是 | — |
| created_at | timestamp with time zone | 否 | now() |

## audit_log　操作审计

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| id | uuid | 否 | — |
| workspace_id | uuid | 是 | — |
| actor_kind | text | 否 | — |
| actor_id | uuid | 是 | — |
| event | text | 否 | — |
| object_kind | text | 否 | — |
| object_id | uuid | 是 | — |
| request_id | text | 否 | — |
| facts | jsonb | 否 | '{}'::jsonb |
| created_at | timestamp with time zone | 否 | now() |

## edge_changes　持久路由变更

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| seq | bigint | 否 | — |
| entity | text | 否 | — |
| entity_id | uuid | 否 | — |
| version | bigint | 否 | — |
| effect | text | 否 | — |
| created_at | timestamp with time zone | 否 | now() |

## edge_offsets　各区应用水位

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| consumer | text | 否 | — |
| last_seq | bigint | 否 | — |
| seen_at | timestamp with time zone | 否 | now() |

## flags　功能开关

| 列 | 类型 | 可空 | 默认表达式 |
|---|---|---|---|
| key | text | 否 | — |
| enabled | boolean | 否 | false |
| reason | text | 否 | — |
| version | bigint | 否 | 1 |
| updated_by | uuid | 是 | — |
| updated_at | timestamp with time zone | 否 | now() |
