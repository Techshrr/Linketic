-- +goose Up
-- 增量迁移 003：超级管理员角色、员工真实邮箱密码登录、多引擎人机验证配置与一次性图形验证码挑战。
-- 严禁修改历史迁移 001_core.sql / 002_plans.sql。

ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_role_check;
ALTER TABLE staff ADD CONSTRAINT staff_role_check
  CHECK (role IN ('support', 'review', 'finance', 'ops', 'security', 'super_admin'));

ALTER TABLE staff
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS email_key text,
  ADD COLUMN IF NOT EXISTS display_name text,
  ADD COLUMN IF NOT EXISTS password_hash text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS staff_email_key_uq
  ON staff(email_key)
  WHERE email_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS captcha_settings (
  id smallint PRIMARY KEY CHECK (id = 1),
  active_provider text NOT NULL DEFAULT 'builtin'
    CHECK (active_provider IN ('none', 'builtin', 'turnstile', 'recaptcha', 'hcaptcha', 'geetest')),
  enable_login boolean NOT NULL DEFAULT true,
  enable_register boolean NOT NULL DEFAULT true,
  enable_forgot_password boolean NOT NULL DEFAULT true,
  enable_staff_login boolean NOT NULL DEFAULT true,
  providers jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_cipher bytea,
  version int NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES staff(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO captcha_settings (id, active_provider, enable_login, enable_register, enable_forgot_password, enable_staff_login, providers, version)
VALUES (1, 'builtin', true, true, true, true, '{}'::jsonb, 1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS captcha_challenges (
  id uuid PRIMARY KEY,
  scene text NOT NULL,
  answer_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS captcha_challenges_expires_idx
  ON captcha_challenges(expires_at)
  WHERE consumed_at IS NULL;

-- +goose Down
-- 前向增量迁移策略：不自动破坏已有超级管理员与验证码配置数据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 003. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
