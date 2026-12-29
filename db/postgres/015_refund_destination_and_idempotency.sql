-- +goose Up
-- 增量迁移 015：退款去向（destination）、退款幂等键（idempotency_key）与结账会话账单关联（invoice_id）。
-- 严禁修改历史迁移 001–014；产品仅简体中文（zh-CN），严禁引入 locale 字段。

-- 1. 扩展 refunds 表：记录退款去向与独立幂等键（避免外部网关返回 re_xxx 覆盖 provider_ref 导致幂等失效）
ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS destination text NOT NULL DEFAULT 'original'
    CHECK (destination IN ('original', 'credit'));

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_idempotency_key
  ON refunds (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 安全回填历史退回账号余额的退款记录（仅在账单存在匹配 credit_ledger(kind='invoice_refund') 时标记）
UPDATE refunds r
SET destination = 'credit'
WHERE r.destination = 'original'
  AND r.status = 'succeeded'
  AND (
    EXISTS (
      SELECT 1 FROM credit_ledger cl
      WHERE cl.invoice_id = r.invoice_id
        AND cl.kind = 'invoice_refund'
        AND cl.delta_minor = r.amount_minor
        AND (
          cl.reason = r.reason
          OR (
            SELECT COUNT(*) FROM refunds r2
            WHERE r2.invoice_id = r.invoice_id AND r2.status = 'succeeded'
          ) = 1
        )
    )
    OR (
      COALESCE((
        SELECT SUM(cl.delta_minor) FROM credit_ledger cl
        WHERE cl.invoice_id = r.invoice_id AND cl.kind = 'invoice_refund' AND cl.delta_minor > 0
      ), 0) >= COALESCE((
        SELECT SUM(r3.amount_minor) FROM refunds r3
        WHERE r3.invoice_id = r.invoice_id AND r3.status = 'succeeded'
      ), 0)
      AND COALESCE((
        SELECT SUM(cl.delta_minor) FROM credit_ledger cl
        WHERE cl.invoice_id = r.invoice_id AND cl.kind = 'invoice_refund' AND cl.delta_minor > 0
      ), 0) > 0
    )
  );

-- 回填历史后台退款 provider_ref = 'staff_re_<uuid>' 对应的 idempotency_key
UPDATE refunds
SET idempotency_key = substring(provider_ref FROM 10)
WHERE idempotency_key IS NULL
  AND provider_ref LIKE 'staff_re_%'
  AND length(provider_ref) > 9;

-- 2. 扩展 billing_checkout_sessions 表：关联原账单 invoice_id（避免切换支付渠道后回调丢失原账单上下文）
ALTER TABLE billing_checkout_sessions
  ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_invoice_id
  ON billing_checkout_sessions (invoice_id)
  WHERE invoice_id IS NOT NULL;

-- +goose Down
-- 前向增量迁移策略：不自动删除退款去向、幂等键与结账会话账单关联，避免丢失账务幂等与审计证据。
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 015. Restore from a verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
