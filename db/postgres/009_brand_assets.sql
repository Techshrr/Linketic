-- +goose Up
-- 品牌视觉资产存储（支持 logo_light / logo_dark / favicon / og_image 四个固定槽位）
CREATE TABLE IF NOT EXISTS brand_assets (
    slot       TEXT PRIMARY KEY CHECK (slot IN ('logo_light', 'logo_dark', 'favicon', 'og_image')),
    mime_type  TEXT NOT NULL,
    bytes      BYTEA NOT NULL,
    byte_size  INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
    sha256     TEXT NOT NULL,
    updated_by UUID NULL REFERENCES staff_users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE IF EXISTS brand_assets;
