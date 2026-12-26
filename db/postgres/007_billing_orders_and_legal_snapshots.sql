-- +goose Up
-- Linketic 007：计费结账会话持久关联、回调对账状态与法律已发布不可变快照

CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES workspaces(id),
    plan_id uuid NOT NULL REFERENCES plan_versions(id),
    provider text NOT NULL DEFAULT 'stripe',
    session_ref text NOT NULL UNIQUE,
    customer_ref text NOT NULL DEFAULT '',
    subscription_ref text NOT NULL DEFAULT '',
    payment_intent_ref text NOT NULL DEFAULT '',
    charge_ref text NOT NULL DEFAULT '',
    invoice_ref text NOT NULL DEFAULT '',
    mode text NOT NULL,
    period text NOT NULL,
    currency char(3) NOT NULL,
    method text NOT NULL,
    status text NOT NULL DEFAULT 'open',
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_billing_checkout_ws_created
    ON billing_checkout_sessions (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_checkout_sub_ref
    ON billing_checkout_sessions (subscription_ref)
    WHERE subscription_ref <> '';
CREATE INDEX IF NOT EXISTS idx_billing_checkout_pi_ref
    ON billing_checkout_sessions (payment_intent_ref)
    WHERE payment_intent_ref <> '';

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS payment_intent_ref text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS charge_ref text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS checkout_session_ref text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_invoices_pi_ref
    ON invoices (payment_intent_ref)
    WHERE payment_intent_ref <> '';
CREATE INDEX IF NOT EXISTS idx_invoices_charge_ref
    ON invoices (charge_ref)
    WHERE charge_ref <> '';

ALTER TABLE provider_events
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'processed',
    ADD COLUMN IF NOT EXISTS error_detail text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS retry_count int NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_provider_events_status
    ON provider_events (provider, status);

ALTER TABLE legal_versions
    ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS rendered_markdown text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS published_by uuid REFERENCES staff(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS is_immutable boolean NOT NULL DEFAULT true;

-- +goose Down
-- 安全前向回退（仅撤销 007 新增列与表；严禁在已承载真实订单/法务快照的生产库执行）
ALTER TABLE legal_versions
    DROP COLUMN IF EXISTS is_immutable,
    DROP COLUMN IF EXISTS published_by,
    DROP COLUMN IF EXISTS rendered_markdown,
    DROP COLUMN IF EXISTS title;

DROP INDEX IF EXISTS idx_provider_events_status;
ALTER TABLE provider_events
    DROP COLUMN IF EXISTS retry_count,
    DROP COLUMN IF EXISTS error_detail,
    DROP COLUMN IF EXISTS status;

DROP INDEX IF EXISTS idx_invoices_charge_ref;
DROP INDEX IF EXISTS idx_invoices_pi_ref;
ALTER TABLE invoices
    DROP COLUMN IF EXISTS checkout_session_ref,
    DROP COLUMN IF EXISTS charge_ref,
    DROP COLUMN IF EXISTS payment_intent_ref;

DROP TABLE IF EXISTS billing_checkout_sessions;
