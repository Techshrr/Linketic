-- +goose Up
-- 增量迁移 013：工单等待客户回复计时、未回复提醒标记与到期自动关闭索引及存量回填。
-- 严禁修改历史迁移 001–012；产品仅简体中文（zh-CN），严禁引入 locale 字段。

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS waiting_customer_since timestamptz;

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS reply_reminder_sent_at timestamptz;

CREATE INDEX IF NOT EXISTS tickets_waiting_customer_idx
  ON tickets (waiting_customer_since)
  WHERE waiting_customer_since IS NOT NULL
    AND status IN ('open', 'in_progress', 'resolved');

-- 1. 幂等回填存量已解决的客户工单（取 updated_at 作为等待客户确认起点）
UPDATE tickets
SET waiting_customer_since = updated_at
WHERE user_id IS NOT NULL
  AND created_by_kind = 'user'
  AND status = 'resolved'
  AND waiting_customer_since IS NULL;

-- 2. 幂等回填存量 open / in_progress 且最新一条公开评论属于客服的客户工单
WITH latest_public_comment AS (
  SELECT DISTINCT ON (tc.ticket_id)
    tc.ticket_id,
    tc.author_kind,
    tc.created_at
  FROM ticket_comments tc
  WHERE tc.internal = false
    AND tc.event_type = 'comment'
  ORDER BY tc.ticket_id, tc.created_at DESC, tc.id DESC
)
UPDATE tickets t
SET waiting_customer_since = lpc.created_at
FROM latest_public_comment lpc
WHERE t.id = lpc.ticket_id
  AND t.user_id IS NOT NULL
  AND t.created_by_kind = 'user'
  AND t.status IN ('open', 'in_progress')
  AND t.waiting_customer_since IS NULL
  AND lpc.author_kind = 'staff';

-- +goose Down
-- 前向增量迁移策略：不自动删除工单生命周期字段以免丢失提醒与关闭计时状态。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 013. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
