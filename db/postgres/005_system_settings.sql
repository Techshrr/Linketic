-- +goose Up
-- 增量迁移 005：运行时系统设置表（AES-256-GCM 密文存储敏感凭证）、邮件模板覆盖表与法律文档发布覆盖表。
-- 严禁修改历史迁移 001–004；产品仅简体中文（zh-CN），严禁引入 locale 字段。

CREATE TABLE IF NOT EXISTS system_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_cipher bytea,
  version int NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES staff(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail_template_overrides (
  template_key text PRIMARY KEY,
  subject text NOT NULL,
  body text NOT NULL,
  cta text NOT NULL,
  updated_by uuid REFERENCES staff(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS legal_doc_overrides (
  slug text PRIMARY KEY,
  title text NOT NULL,
  markdown text NOT NULL,
  version text NOT NULL DEFAULT 'v1.0',
  published boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES staff(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
-- 前向增量迁移策略：不自动破坏已有系统设置、邮件模板与法律文档发布记录。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 005. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
