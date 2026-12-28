-- +goose Up
-- 增量迁移 014：WHMCS 账单流水扩展、账单连续编号序列与默认触发器、账号余额账户与流水、
-- 真实状态探测采样表以及 9 条预置功能开关。
-- 严禁修改历史迁移 001–013；产品仅简体中文（zh-CN），严禁引入 locale 字段。

-- 1. 扩展 invoices 表
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS invoice_no text;

WITH numbered AS (
  SELECT id,
         'INV-' || to_char(created_at AT TIME ZONE 'UTC', 'YYYYMM') || '-' ||
         lpad(ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC)::text, 5, '0') AS generated_no
  FROM invoices
  WHERE invoice_no IS NULL OR btrim(invoice_no) = ''
)
UPDATE invoices i
SET invoice_no = n.generated_no
FROM numbered n
WHERE i.id = n.id;

ALTER TABLE invoices
  ALTER COLUMN invoice_no SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_invoice_no
  ON invoices (invoice_no);

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS invoice_type text NOT NULL DEFAULT 'plan'
    CHECK (invoice_type IN ('plan', 'topup', 'manual')),
  ADD COLUMN IF NOT EXISTS items jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS subtotal_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS credit_applied_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS promo_slug text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS due_at timestamptz,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS waived_by uuid REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS waive_reason text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reminder_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS overdue_sent_at timestamptz;

UPDATE invoices
SET subtotal_minor = amount_minor,
    paid_minor = CASE
      WHEN status IN ('paid', 'partially_refunded', 'refunded') THEN amount_minor
      ELSE 0
    END,
    paid_at = CASE
      WHEN status IN ('paid', 'partially_refunded', 'refunded') THEN created_at
      ELSE NULL
    END
WHERE subtotal_minor = 0 AND amount_minor > 0;

CREATE INDEX IF NOT EXISTS idx_invoices_ws_created
  ON invoices (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_invoices_status_due
  ON invoices (status, due_at);

-- 2. 账单编号序列（全局单行自增，起始 10001，避免与历史 00001.. 编号冲突）
CREATE TABLE IF NOT EXISTS invoice_sequences (
  id int PRIMARY KEY CHECK (id = 1),
  next_number bigint NOT NULL DEFAULT 10001 CHECK (next_number >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO invoice_sequences (id, next_number)
VALUES (1, GREATEST(10001, (SELECT COUNT(*) + 10001 FROM invoices)))
ON CONFLICT (id) DO NOTHING;

-- 3. 兼容未显式传入 invoice_no 的历史插入语句与测试：BEFORE INSERT 自动分配连续编号
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION assign_invoice_no_default()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_seq bigint;
BEGIN
  IF NEW.invoice_no IS NULL OR btrim(NEW.invoice_no) = '' THEN
    UPDATE invoice_sequences
    SET next_number = next_number + 1,
        updated_at = now()
    WHERE id = 1
    RETURNING next_number - 1 INTO v_seq;

    IF v_seq IS NULL THEN
      INSERT INTO invoice_sequences (id, next_number, updated_at)
      VALUES (1, 10002, now())
      ON CONFLICT (id) DO UPDATE
      SET next_number = invoice_sequences.next_number + 1,
          updated_at = now()
      RETURNING next_number - 1 INTO v_seq;
    END IF;

    NEW.invoice_no := 'INV-' ||
      to_char(COALESCE(NEW.created_at, now()) AT TIME ZONE 'UTC', 'YYYYMM') || '-' ||
      lpad(v_seq::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS trg_invoices_assign_invoice_no ON invoices;
CREATE TRIGGER trg_invoices_assign_invoice_no
  BEFORE INSERT ON invoices
  FOR EACH ROW
  EXECUTE FUNCTION assign_invoice_no_default();

-- 4. 用户预存余额账户
CREATE TABLE IF NOT EXISTS credit_accounts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency char(3) NOT NULL CHECK (currency IN ('CNY', 'USD')),
  balance_minor bigint NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, currency)
);

-- 5. 用户预存余额不可变账务流水
CREATE TABLE IF NOT EXISTS credit_ledger (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  currency char(3) NOT NULL CHECK (currency IN ('CNY', 'USD')),
  delta_minor bigint NOT NULL,
  balance_after_minor bigint NOT NULL CHECK (balance_after_minor >= 0),
  kind text NOT NULL CHECK (kind IN ('topup', 'admin_add', 'admin_deduct', 'invoice_apply', 'invoice_refund', 'void_release')),
  reason text NOT NULL DEFAULT '',
  actor_kind text NOT NULL DEFAULT 'system',
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_user_created
  ON credit_ledger (user_id, created_at DESC, id DESC);

-- 6. 状态页真实探测采样记录
CREATE TABLE IF NOT EXISTS status_probe_samples (
  id bigserial PRIMARY KEY,
  target_key text NOT NULL,
  target_group text NOT NULL CHECK (target_group IN ('infra', 'domain')),
  label text NOT NULL,
  status text NOT NULL CHECK (status IN ('operational', 'degraded', 'down', 'maintenance', 'unconfigured')),
  latency_ms int NOT NULL DEFAULT 0,
  http_status int NOT NULL DEFAULT 0,
  detail text NOT NULL DEFAULT '',
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_status_probe_target_time
  ON status_probe_samples (target_key, checked_at DESC);

-- 7. 预置 9 条真实生效的功能开关（flags 表）
INSERT INTO flags (key, enabled, reason, version, updated_at)
VALUES
  ('public_registration', true, '开放公众自主注册新账号', 1, now()),
  ('credit_topup_enabled', true, '允许用户向账号余额充值预存款', 1, now()),
  ('credit_auto_apply', false, '生成新账单时自动使用账号余额抵扣', 1, now()),
  ('invoice_auto_cancel_overdue', true, '自动作废长期逾期未支付的待付账单', 1, now()),
  ('custom_domains_enabled', true, '允许工作空间绑定自定义短链与主页域名', 1, now()),
  ('file_sharing_enabled', true, '允许上传并生成文件分享链接', 1, now()),
  ('bio_pages_enabled', true, '允许创建与发布个人与品牌主页', 1, now()),
  ('api_keys_enabled', true, '允许创建与调用开放 API 密钥', 1, now()),
  ('promo_campaigns_enabled', true, '启用促销活动页与折扣推广功能', 1, now())
ON CONFLICT (key) DO NOTHING;

-- +goose Down
-- 前向增量迁移策略：不自动删除账单、余额流水、探测采样与功能开关数据以免丢失账务审计证据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 014. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
