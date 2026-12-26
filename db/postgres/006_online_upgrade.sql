-- +goose Up
-- 增量迁移 006：在线升级与自动回滚执行记录表 upgrade_runs。
-- 严禁修改历史迁移 001–005；产品仅简体中文（zh-CN），严禁引入 locale 字段。

CREATE TABLE IF NOT EXISTS upgrade_runs (
  id uuid PRIMARY KEY,
  from_version text NOT NULL,
  to_version text NOT NULL,
  from_schema int NOT NULL DEFAULT 0,
  to_schema int NOT NULL DEFAULT 0,
  channel text NOT NULL DEFAULT 'stable',
  source text NOT NULL CHECK (source IN ('online', 'upload', 'rollback')),
  package_url text,
  package_sha256 text NOT NULL DEFAULT '',
  backup_path text NOT NULL DEFAULT '',
  state text NOT NULL CHECK (state IN (
    'pending', 'preflight', 'backing_up', 'migrating',
    'swapping', 'verifying', 'succeeded', 'rolled_back', 'failed'
  )),
  step_logs jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text NOT NULL DEFAULT '',
  started_by uuid REFERENCES staff(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS upgrade_runs_started_idx
  ON upgrade_runs(started_at DESC);

-- +goose Down
-- 前向增量迁移策略：不自动破坏已有升级审计与回滚记录。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 006. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
