-- +goose Up
-- R09 转化归因事件与归因点击表（严禁保存明文 IP、原始 UA、原始令牌或 PII）
CREATE TABLE IF NOT EXISTS conversion_clicks (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  resource_id uuid NOT NULL REFERENCES resources(id),
  domain_id uuid REFERENCES domains(id),
  token_digest bytea NOT NULL UNIQUE,
  route_kind text NOT NULL DEFAULT 'default',
  variant text NOT NULL DEFAULT '',
  rule_version bigint NOT NULL DEFAULT 0,
  attribution_window_days int NOT NULL DEFAULT 30 CHECK (attribution_window_days BETWEEN 1 AND 365),
  clicked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS conversion_clicks_ws_res_idx
  ON conversion_clicks (workspace_id, resource_id, clicked_at DESC);
CREATE INDEX IF NOT EXISTS conversion_clicks_expires_idx
  ON conversion_clicks (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS conversion_events (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  resource_id uuid REFERENCES resources(id),
  click_id uuid REFERENCES conversion_clicks(id),
  external_event_id varchar(128) NOT NULL,
  event_name varchar(64) NOT NULL,
  value_minor bigint NOT NULL DEFAULT 0 CHECK (value_minor >= 0),
  currency char(3) NOT NULL DEFAULT 'CNY',
  route_kind text NOT NULL DEFAULT '',
  variant text NOT NULL DEFAULT '',
  rule_version bigint NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (workspace_id, external_event_id)
);
CREATE INDEX IF NOT EXISTS conversion_events_ws_occ_idx
  ON conversion_events (workspace_id, occurred_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS conversion_events_ws_res_idx
  ON conversion_events (workspace_id, resource_id, occurred_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS conversion_events_click_idx
  ON conversion_events (click_id) WHERE revoked_at IS NULL;

-- R06 套餐/权益/空间状态变更时触发 edge_changes 定向失效，避免降级或撤销权益后继续走陈旧智能分流策略
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION notify_edge_workspace_change() RETURNS trigger LANGUAGE plpgsql AS $lk$
DECLARE
  wid uuid;
  ver bigint;
BEGIN
  IF TG_TABLE_NAME = 'workspaces' THEN
    IF TG_OP = 'UPDATE' AND (NEW.plan_id IS NOT DISTINCT FROM OLD.plan_id AND NEW.state IS NOT DISTINCT FROM OLD.state) THEN
      RETURN NEW;
    END IF;
    wid := NEW.id;
  ELSE
    IF TG_OP = 'DELETE' THEN
      wid := OLD.workspace_id;
    ELSE
      wid := NEW.workspace_id;
    END IF;
  END IF;
  ver := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
  INSERT INTO edge_changes (entity, entity_id, version, effect)
  VALUES ('workspace', wid, ver, 'invalidate')
  ON CONFLICT (entity, entity_id, version) DO NOTHING;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$lk$;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS workspace_edge_invalidate ON workspaces;
CREATE TRIGGER workspace_edge_invalidate
  AFTER UPDATE OF plan_id, state ON workspaces
  FOR EACH ROW EXECUTE FUNCTION notify_edge_workspace_change();

DROP TRIGGER IF EXISTS entitlement_edge_invalidate ON entitlements;
CREATE TRIGGER entitlement_edge_invalidate
  AFTER INSERT OR UPDATE OR DELETE ON entitlements
  FOR EACH ROW EXECUTE FUNCTION notify_edge_workspace_change();

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only migration 016. Restore from verified pre-migration backup if rollback is required.'; END $$;
-- +goose StatementEnd
