-- +goose Up
-- 增量迁移 012：扩展 brand_assets.slot CHECK 约束，支持页脚二维码槽位 footer_qr_1 / footer_qr_2。
-- 严禁修改历史迁移 001–011；产品仅简体中文（zh-CN），严禁引入 locale 字段。
-- +goose StatementBegin
DO $$
DECLARE
    con_name TEXT;
BEGIN
    FOR con_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'brand_assets'
          AND c.contype = 'c'
          AND EXISTS (
              SELECT 1
              FROM unnest(c.conkey) AS cols(attnum)
              JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = cols.attnum
              WHERE a.attname = 'slot'
          )
    LOOP
        EXECUTE format('ALTER TABLE brand_assets DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    ALTER TABLE brand_assets
        ADD CONSTRAINT brand_assets_slot_check
        CHECK (slot IN ('logo_light', 'logo_dark', 'favicon', 'og_image', 'footer_qr_1', 'footer_qr_2'));
END $$;
-- +goose StatementEnd

-- +goose Down
-- 前向增量迁移策略：不自动收缩品牌资产槽位约束以免破坏已上传页脚二维码数据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 012. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
