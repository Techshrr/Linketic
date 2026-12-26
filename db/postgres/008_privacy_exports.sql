-- +goose Up
-- 增量迁移 008：个人数据自助导出任务表 privacy_exports
-- 严格保留历史迁移 001–007 不变。

CREATE TABLE IF NOT EXISTS privacy_exports (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    privacy_request_id uuid REFERENCES privacy_requests(id) ON DELETE SET NULL,
    job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
    state text NOT NULL CHECK (state IN ('queued', 'running', 'ready', 'failed', 'expired', 'deleted', 'cancelled')),
    storage_backend text NOT NULL DEFAULT 's3' CHECK (storage_backend IN ('s3', 'local')),
    storage_bucket text NOT NULL DEFAULT '',
    object_key text NOT NULL DEFAULT '',
    sha256 text NOT NULL DEFAULT '' CHECK (sha256 = '' OR sha256 ~ '^[0-9a-f]{64}$'),
    size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    uncompressed_bytes bigint NOT NULL DEFAULT 0 CHECK (uncompressed_bytes >= 0),
    content_type text NOT NULL DEFAULT 'application/zip',
    filename text NOT NULL DEFAULT '',
    encryption_alg text NOT NULL DEFAULT 'AES-256-GCM',
    encryption_aad text NOT NULL DEFAULT '',
    attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts int NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
    lease_until timestamptz,
    next_retry_at timestamptz,
    error_code text NOT NULL DEFAULT '',
    error_detail text NOT NULL DEFAULT '',
    notified_at timestamptz,
    ready_at timestamptz,
    expires_at timestamptz,
    deleted_at timestamptz,
    downloaded_count int NOT NULL DEFAULT 0 CHECK (downloaded_count >= 0),
    last_downloaded_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 同一用户同一时间仅允许 1 条活跃导出任务（queued / running），防止并发重复提交。
CREATE UNIQUE INDEX IF NOT EXISTS privacy_exports_one_active_per_user
    ON privacy_exports (user_id)
    WHERE state IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS privacy_exports_user_created_idx
    ON privacy_exports (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS privacy_exports_claim_idx
    ON privacy_exports (state, next_retry_at, lease_until, created_at)
    WHERE state IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS privacy_exports_expire_idx
    ON privacy_exports (state, expires_at)
    WHERE state IN ('ready', 'failed') AND deleted_at IS NULL;

-- +goose Down
-- 安全前向回退（仅移除 008 新增表与索引；生产库若已有导出记录应先备份再评估）。
DROP INDEX IF EXISTS privacy_exports_expire_idx;
DROP INDEX IF EXISTS privacy_exports_claim_idx;
DROP INDEX IF EXISTS privacy_exports_user_created_idx;
DROP INDEX IF EXISTS privacy_exports_one_active_per_user;
DROP TABLE IF EXISTS privacy_exports;
