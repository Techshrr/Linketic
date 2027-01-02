-- +goose Up
-- 增量迁移 017：出站 Webhook 死信追溯、人工显式重放尝试表与密钥双签轮换。
-- 仅操作既有 webhook_endpoints、deliveries、outbox 并新增 webhook_delivery_attempts；不依赖迁移 016。
-- 严禁修改历史迁移 001–015；严禁在数据库存储明文密钥或敏感载荷。

-- 1. 扩展 webhook_endpoints：支持密钥轮换与双签过渡期（仅存密文）。
ALTER TABLE webhook_endpoints
  ADD COLUMN IF NOT EXISTS prev_secret_cipher bytea,
  ADD COLUMN IF NOT EXISTS prev_secret_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS rotated_at timestamptz,
  ADD COLUMN IF NOT EXISTS key_version int NOT NULL DEFAULT 1;

-- +goose StatementBegin
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'webhook_endpoints_key_version_check'
      AND conrelid = 'webhook_endpoints'::regclass
  ) THEN
    ALTER TABLE webhook_endpoints
      ADD CONSTRAINT webhook_endpoints_key_version_check CHECK (key_version >= 1);
  END IF;
END $$;
-- +goose StatementEnd

-- 2. 扩展 deliveries：保持原有主键 (endpoint_id, event_id) 完全向后兼容，追加脱敏状态与重放追溯字段。
ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS last_error_code text,
  ADD COLUMN IF NOT EXISTS last_attempt_id uuid,
  ADD COLUMN IF NOT EXISTS replayed_from_event_id uuid,
  ADD COLUMN IF NOT EXISTS suppressed_reason text,
  ADD COLUMN IF NOT EXISTS dead_letter_at timestamptz;

CREATE INDEX IF NOT EXISTS deliveries_by_endpoint_event_idx
  ON deliveries (endpoint_id, event_id DESC);

CREATE INDEX IF NOT EXISTS deliveries_replayed_from_idx
  ON deliveries (endpoint_id, replayed_from_event_id)
  WHERE replayed_from_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS deliveries_endpoint_dead_letter_idx
  ON deliveries (endpoint_id, dead_letter_at DESC)
  WHERE dead_letter_at IS NOT NULL;

-- 3. 新建尝试明细表：记录每次初始投递、自动重试与人工显式重放（严禁存敏感载荷或明文密钥）。
CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  attempt_id uuid PRIMARY KEY,
  endpoint_id uuid NOT NULL REFERENCES webhook_endpoints(id),
  event_id uuid NOT NULL REFERENCES outbox(id),
  attempt_no int NOT NULL CHECK (attempt_no >= 1),
  http_status int,
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 64),
  is_replay boolean NOT NULL DEFAULT false,
  replayed_by uuid REFERENCES users(id),
  replay_reason text CHECK (replay_reason IS NULL OR length(replay_reason) <= 500),
  attempted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_delivery_attempts_lookup_idx
  ON webhook_delivery_attempts (endpoint_id, event_id, attempted_at DESC, attempt_id DESC);

-- +goose Down
-- 前向增量迁移策略：不自动删除密钥轮换列与尝试明细审计证据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 017. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
