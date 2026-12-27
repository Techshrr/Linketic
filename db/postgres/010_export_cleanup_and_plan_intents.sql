-- +goose Up
-- 增量迁移 010：个人数据导出清理退避与并发认领字段 + 短时跨站套餐选择引用表 plan_intents
-- 严格保留历史迁移 001–009 不变。

ALTER TABLE privacy_exports
    ADD COLUMN IF NOT EXISTS cleanup_attempts int NOT NULL DEFAULT 0 CHECK (cleanup_attempts >= 0),
    ADD COLUMN IF NOT EXISTS cleanup_next_retry_at timestamptz,
    ADD COLUMN IF NOT EXISTS cleanup_lease_until timestamptz,
    ADD COLUMN IF NOT EXISTS cleanup_last_error text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS privacy_exports_cleanup_due_idx
    ON privacy_exports (cleanup_next_retry_at, created_at, id)
    WHERE deleted_at IS NULL AND state IN ('ready', 'expired', 'queued', 'running', 'failed');

CREATE TABLE IF NOT EXISTS plan_intents (
    id uuid PRIMARY KEY,
    token_digest bytea NOT NULL UNIQUE,
    plan_id uuid NOT NULL REFERENCES plan_versions(id) ON DELETE CASCADE,
    tier text NOT NULL CHECK (tier IN ('free', 'lite', 'pro', 'business', 'enterprise')),
    cycle text NOT NULL CHECK (cycle IN ('month', 'year')),
    currency text NOT NULL CHECK (currency IN ('CNY', 'USD')),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS plan_intents_expires_idx
    ON plan_intents (expires_at);

-- +goose Down
DROP INDEX IF EXISTS plan_intents_expires_idx;
DROP TABLE IF EXISTS plan_intents;
DROP INDEX IF EXISTS privacy_exports_cleanup_due_idx;
ALTER TABLE privacy_exports
    DROP COLUMN IF EXISTS cleanup_last_error,
    DROP COLUMN IF EXISTS cleanup_lease_until,
    DROP COLUMN IF EXISTS cleanup_next_retry_at,
    DROP COLUMN IF EXISTS cleanup_attempts;
