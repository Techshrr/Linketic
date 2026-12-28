-- +goose Up
-- 增量迁移 011：为 billing_checkout_sessions 补充权威实付金额（amount_minor）与原生扫码链接（code_url）。
-- 严禁修改历史迁移 001–010；产品仅简体中文（zh-CN），严禁引入 locale 字段。

ALTER TABLE billing_checkout_sessions ADD COLUMN IF NOT EXISTS amount_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE billing_checkout_sessions ADD COLUMN IF NOT EXISTS code_url text NOT NULL DEFAULT '';

-- +goose Down
-- 前向增量迁移策略：不自动破坏已有结账订单金额与扫码链接记录。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 011. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
