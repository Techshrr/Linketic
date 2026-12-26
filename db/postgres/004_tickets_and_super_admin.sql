-- +goose Up
-- 增量迁移 004：双端工单流转系统、超级管理员直通（移除 DB 层 reviewed_by 自审硬 CHECK，改为服务层按角色拦截）、
-- 以及全部引用 staff(id) 的外键平滑改为 ON DELETE SET NULL / CASCADE，支持安全删除离职或测试员工。
-- 严禁修改历史迁移 001_core.sql / 002_plans.sql / 003_super_admin_and_captcha.sql。

-- 1. 动态移除 moderation_actions 上涉及 reviewed_by 的 CHECK 约束（幂等）
-- +goose StatementBegin
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'moderation_actions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%reviewed_by%'
  LOOP
    EXECUTE format('ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;
-- +goose StatementEnd

-- 2. 平滑重建引用 staff(id) 的外键：staff_sessions 用 ON DELETE CASCADE，其余审计/业务引用用 ON DELETE SET NULL
ALTER TABLE staff_sessions DROP CONSTRAINT IF EXISTS staff_sessions_staff_id_fkey;
ALTER TABLE staff_sessions
  ADD CONSTRAINT staff_sessions_staff_id_fkey
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_assigned_to_fkey;
ALTER TABLE reports
  ADD CONSTRAINT reports_assigned_to_fkey
  FOREIGN KEY (assigned_to) REFERENCES staff(id) ON DELETE SET NULL;

ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_agent_id_fkey;
ALTER TABLE moderation_actions
  ADD CONSTRAINT moderation_actions_agent_id_fkey
  FOREIGN KEY (agent_id) REFERENCES staff(id) ON DELETE SET NULL;

ALTER TABLE moderation_actions DROP CONSTRAINT IF EXISTS moderation_actions_reviewed_by_fkey;
ALTER TABLE moderation_actions
  ADD CONSTRAINT moderation_actions_reviewed_by_fkey
  FOREIGN KEY (reviewed_by) REFERENCES staff(id) ON DELETE SET NULL;

ALTER TABLE appeals DROP CONSTRAINT IF EXISTS appeals_reviewer_id_fkey;
ALTER TABLE appeals
  ADD CONSTRAINT appeals_reviewer_id_fkey
  FOREIGN KEY (reviewer_id) REFERENCES staff(id) ON DELETE SET NULL;

ALTER TABLE flags DROP CONSTRAINT IF EXISTS flags_updated_by_fkey;
ALTER TABLE flags
  ADD CONSTRAINT flags_updated_by_fkey
  FOREIGN KEY (updated_by) REFERENCES staff(id) ON DELETE SET NULL;

ALTER TABLE captcha_settings DROP CONSTRAINT IF EXISTS captcha_settings_updated_by_fkey;
ALTER TABLE captcha_settings
  ADD CONSTRAINT captcha_settings_updated_by_fkey
  FOREIGN KEY (updated_by) REFERENCES staff(id) ON DELETE SET NULL;

-- 3. 新建双端工单主表 tickets
CREATE TABLE IF NOT EXISTS tickets (
  id uuid PRIMARY KEY,
  ticket_no text UNIQUE NOT NULL,
  workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  category text NOT NULL CHECK (category IN ('support', 'approval', 'abuse', 'billing', 'domain', 'ops')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'pending_approval', 'approved', 'rejected', 'resolved', 'closed')),
  title text NOT NULL,
  description text NOT NULL,
  related_kind text,
  related_id uuid,
  created_by_kind text NOT NULL CHECK (created_by_kind IN ('user', 'staff')),
  created_by_id uuid NOT NULL,
  created_ip text NOT NULL DEFAULT '',
  assigned_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  submitted_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  approved_by_staff_id uuid REFERENCES staff(id) ON DELETE SET NULL,
  decision_note text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

-- 4. 新建工单评论/流转时间线表 ticket_comments
CREATE TABLE IF NOT EXISTS ticket_comments (
  id uuid PRIMARY KEY,
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_kind text NOT NULL CHECK (author_kind IN ('user', 'staff', 'system')),
  author_id uuid,
  author_label text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('comment', 'internal_note', 'status_change', 'assign', 'approval')),
  internal boolean NOT NULL DEFAULT false,
  body text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tickets_status_prio_idx
  ON tickets(status, priority, updated_at DESC);

CREATE INDEX IF NOT EXISTS tickets_user_idx
  ON tickets(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS tickets_assigned_idx
  ON tickets(assigned_staff_id, status);

CREATE INDEX IF NOT EXISTS ticket_comments_ticket_idx
  ON ticket_comments(ticket_id, created_at ASC, id ASC);

-- +goose Down
-- 前向增量迁移策略：不自动破坏已有工单与员工管理数据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 004. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
