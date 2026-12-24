-- +goose Up
-- New, isolated regional database only. All application instants are UTC.
CREATE TABLE users (
 id uuid PRIMARY KEY, display_name varchar(80) NOT NULL,
 time_zone text NOT NULL DEFAULT 'UTC', avatar_key text, created_at timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL CHECK(state IN ('pending','active','suspended','closing','closed')),
 auth_epoch int NOT NULL DEFAULT 1, closed_at timestamptz
);
CREATE TABLE user_emails (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, address text NOT NULL, email_key text NOT NULL,
 verified_at timestamptz, is_primary boolean NOT NULL DEFAULT false, retired_at timestamptz,
 CHECK(NOT is_primary OR (verified_at IS NOT NULL AND retired_at IS NULL))
);
CREATE UNIQUE INDEX live_email ON user_emails(email_key) WHERE retired_at IS NULL AND verified_at IS NOT NULL;
CREATE UNIQUE INDEX primary_email ON user_emails(user_id) WHERE is_primary;
CREATE INDEX emails_by_user ON user_emails(user_id);
CREATE TABLE credentials (
 user_id uuid PRIMARY KEY REFERENCES users, password_hash text NOT NULL, changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE identities (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, provider text NOT NULL,
 subject text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(provider,subject), UNIQUE(user_id,provider)
);
CREATE TABLE auth_transactions (
 id uuid PRIMARY KEY, intent text NOT NULL, provider text NOT NULL, user_id uuid REFERENCES users,
 browser_digest bytea NOT NULL, state_digest bytea UNIQUE, nonce_digest bytea, pkce_cipher bytea,
 context_cipher bytea, return_path text NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE action_tokens (
 id uuid PRIMARY KEY, purpose text NOT NULL, digest bytea UNIQUE NOT NULL, user_id uuid REFERENCES users,
 binding_id uuid, expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX token_subject ON action_tokens(user_id,purpose,expires_at);
CREATE TABLE sessions (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, digest bytea UNIQUE NOT NULL,
 epoch int NOT NULL, device_label text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 seen_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, step_up_at timestamptz, revoked_at timestamptz
);
CREATE INDEX sessions_owner ON sessions(user_id,expires_at);
CREATE TABLE mfa_factors (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, kind text NOT NULL, secret_cipher bytea NOT NULL,
 confirmed_at timestamptz, last_step bigint, disabled_at timestamptz
);
CREATE TABLE recovery_codes (
 id uuid PRIMARY KEY, factor_id uuid NOT NULL REFERENCES mfa_factors, digest bytea UNIQUE NOT NULL, used_at timestamptz
);
CREATE TABLE staff (
 id uuid PRIMARY KEY, sso_subject text UNIQUE NOT NULL, role text NOT NULL CHECK(role IN ('support','review','finance','ops','security')),
 active boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE staff_sessions (
 id uuid PRIMARY KEY, staff_id uuid NOT NULL REFERENCES staff, digest bytea UNIQUE NOT NULL, mfa_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE plan_versions (
 id uuid PRIMARY KEY, tier text NOT NULL, revision int NOT NULL, limits jsonb NOT NULL, prices jsonb NOT NULL,
 published_at timestamptz, UNIQUE(tier,revision)
);
CREATE TABLE workspaces (
 id uuid PRIMARY KEY, name varchar(100) NOT NULL, slug varchar(64) UNIQUE NOT NULL, personal_for uuid UNIQUE REFERENCES users,
 plan_id uuid NOT NULL REFERENCES plan_versions, region text NOT NULL CHECK(region IN ('global','cn')),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','suspended','closing','closed')),
 billing_email text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE members (
 workspace_id uuid REFERENCES workspaces, user_id uuid REFERENCES users, role text NOT NULL CHECK(role IN ('owner','admin','member','viewer')),
 joined_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id,user_id)
);
CREATE UNIQUE INDEX one_owner ON members(workspace_id) WHERE role='owner';
CREATE INDEX memberships ON members(user_id,workspace_id);
CREATE TABLE invitations (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, invited_by uuid NOT NULL REFERENCES users,
 email_key text NOT NULL, role text NOT NULL CHECK(role IN ('admin','member','viewer')),
 expires_at timestamptz NOT NULL, accepted_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pending_invite ON invitations(workspace_id,email_key) WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE TABLE handoffs (
 id uuid PRIMARY KEY, browser_digest bytea NOT NULL, payload_cipher bytea NOT NULL, expires_at timestamptz NOT NULL, consumed_at timestamptz
);
CREATE TABLE domains (
 id uuid PRIMARY KEY, workspace_id uuid REFERENCES workspaces, hostname text NOT NULL UNIQUE,
 purpose text NOT NULL CHECK(purpose IN ('short','file','bio')), region text NOT NULL CHECK(region IN ('global','cn')),
 provider text NOT NULL CHECK(provider IN ('platform','cloudflare','caddy')),
 state text NOT NULL CHECK(state IN ('pending','verified','issuing','active','failed','suspended','detaching','released')),
 ownership_record text, provider_ref text, verified_at timestamptz, valid_until timestamptz,
 default_url text, not_found_url text, version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(hostname=lower(hostname) AND length(hostname) BETWEEN 3 AND 253),
 CHECK((workspace_id IS NULL)=(provider='platform')), UNIQUE(id,workspace_id)
);
CREATE TABLE domain_checks (
 id uuid PRIMARY KEY, domain_id uuid NOT NULL REFERENCES domains, kind text NOT NULL, result text NOT NULL,
 details jsonb NOT NULL, checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE uploads (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, created_by uuid NOT NULL REFERENCES users,
 filename text NOT NULL, object_key text UNIQUE NOT NULL, provider_upload text, declared_bytes bigint NOT NULL CHECK(declared_bytes>0),
 expected_sha256 text CHECK(expected_sha256 ~ '^[0-9a-f]{64}$'), content_type text NOT NULL, state text NOT NULL,
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,workspace_id)
);
CREATE TABLE files (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, upload_id uuid UNIQUE NOT NULL,
 provider text NOT NULL, bucket text NOT NULL, object_key text NOT NULL, sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 filename text NOT NULL, media_type text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0),
 scan text NOT NULL CHECK(scan IN ('pending','clean','rejected','error')), created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 FOREIGN KEY(upload_id,workspace_id) REFERENCES uploads(id,workspace_id), UNIQUE(id,workspace_id), UNIQUE(provider,bucket,object_key)
);
CREATE INDEX file_lookup ON files(workspace_id,sha256);
CREATE TABLE resources (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, created_by uuid NOT NULL REFERENCES users,
 kind text NOT NULL CHECK(kind IN ('url','file','text','bio')), title varchar(160) NOT NULL DEFAULT '',
 target_url text, file_id uuid, payload jsonb, routing jsonb NOT NULL DEFAULT '{}',
 access_hash text, active_from timestamptz, expires_at timestamptz, max_clicks bigint CHECK(max_clicks>0),
 used_count bigint NOT NULL DEFAULT 0 CHECK(used_count>=0), burn boolean NOT NULL DEFAULT false, consumed_at timestamptz,
 state text NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','active','paused','deleted')),
 review text NOT NULL DEFAULT 'pending' CHECK(review IN ('pending','approved','blocked','error')),
 version bigint NOT NULL DEFAULT 1, policy_version bigint NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 FOREIGN KEY(file_id,workspace_id) REFERENCES files(id,workspace_id), UNIQUE(id,workspace_id),
 CHECK(active_from IS NULL OR expires_at IS NULL OR active_from<expires_at),
 CHECK((state='deleted')=(deleted_at IS NOT NULL)),
 CHECK(NOT burn OR (kind='text' AND max_clicks IS NOT DISTINCT FROM 1)),
 CHECK((kind='url' AND target_url IS NOT NULL AND target_url ~ '^https?://' AND file_id IS NULL AND payload IS NULL)
 OR (kind='file' AND file_id IS NOT NULL AND target_url IS NULL AND payload IS NOT NULL)
 OR (kind IN ('bio','text') AND target_url IS NULL AND file_id IS NULL AND payload IS NOT NULL))
);
CREATE INDEX library_cursor ON resources(workspace_id,updated_at DESC,id DESC) WHERE deleted_at IS NULL;
CREATE TABLE addresses (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, resource_id uuid NOT NULL, domain_id uuid NOT NULL REFERENCES domains,
 slug varchar(128) NOT NULL CHECK(slug='' OR slug ~ '^[a-z0-9][a-z0-9_-]{1,127}$'),
 status text NOT NULL CHECK(status IN ('primary','alias','tombstone')), created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(resource_id,workspace_id) REFERENCES resources(id,workspace_id), UNIQUE(domain_id,slug)
);
CREATE UNIQUE INDEX primary_address ON addresses(resource_id) WHERE status='primary';
-- +goose StatementBegin
CREATE FUNCTION verify_address() RETURNS trigger LANGUAGE plpgsql AS $lk$
DECLARE d domains%ROWTYPE; k text; rg text;
BEGIN
 SELECT * INTO STRICT d FROM domains WHERE id=NEW.domain_id FOR SHARE;
 SELECT r.kind,w.region INTO STRICT k,rg FROM resources r JOIN workspaces w ON w.id=r.workspace_id
 WHERE r.id=NEW.resource_id AND r.workspace_id=NEW.workspace_id;
 IF (d.workspace_id IS NOT NULL AND d.workspace_id<>NEW.workspace_id) OR rg<>d.region
 OR (d.purpose='file' AND k<>'file') OR (d.purpose='bio' AND k<>'bio')
 OR (NEW.slug='' AND (d.purpose<>'bio' OR d.workspace_id IS NULL OR d.default_url IS NOT NULL))
 OR (NEW.status<>'tombstone' AND d.state<>'active')
 THEN RAISE EXCEPTION 'address policy denied' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END
$lk$;
-- +goose StatementEnd
CREATE TRIGGER address_policy BEFORE INSERT OR UPDATE ON addresses FOR EACH ROW EXECUTE FUNCTION verify_address();
CREATE TABLE revisions (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources, version bigint NOT NULL,
 snapshot jsonb NOT NULL, author_id uuid REFERENCES users, review text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(resource_id,version)
);
CREATE TABLE bio_drafts (
 resource_id uuid PRIMARY KEY REFERENCES resources, draft jsonb NOT NULL, version bigint NOT NULL, edited_by uuid NOT NULL REFERENCES users,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE tags (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, name varchar(48) NOT NULL,
 UNIQUE(workspace_id,name), UNIQUE(id,workspace_id)
);
CREATE TABLE resource_tags (
 workspace_id uuid NOT NULL, resource_id uuid NOT NULL, tag_id uuid NOT NULL, PRIMARY KEY(resource_id,tag_id),
 FOREIGN KEY(resource_id,workspace_id) REFERENCES resources(id,workspace_id), FOREIGN KEY(tag_id,workspace_id) REFERENCES tags(id,workspace_id)
);
CREATE TABLE folders (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, name text NOT NULL, parent_id uuid, UNIQUE(id,workspace_id),
 FOREIGN KEY(parent_id,workspace_id) REFERENCES folders(id,workspace_id), CHECK(parent_id IS DISTINCT FROM id)
);
ALTER TABLE resources ADD COLUMN folder_id uuid, ADD FOREIGN KEY(folder_id,workspace_id) REFERENCES folders(id,workspace_id);
CREATE TABLE access_grants (
 id uuid PRIMARY KEY, resource_id uuid NOT NULL REFERENCES resources, policy_version bigint NOT NULL,
 digest bytea NOT NULL UNIQUE, purpose text NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE access_claims (
 resource_id uuid REFERENCES resources, claim_key uuid, policy_version bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(resource_id,claim_key)
);
CREATE TABLE utm_templates (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, name text NOT NULL, fields jsonb NOT NULL, UNIQUE(workspace_id,name)
);

CREATE TABLE subscriptions (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, plan_id uuid NOT NULL REFERENCES plan_versions,
 provider text NOT NULL, external_id text NOT NULL, customer_ref text NOT NULL, status text NOT NULL, mode text NOT NULL,
 period_start timestamptz NOT NULL, period_end timestamptz NOT NULL, cancel_at_end boolean NOT NULL DEFAULT false,
 UNIQUE(provider,external_id), CHECK(period_start<period_end)
);
CREATE TABLE invoices (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, subscription_id uuid REFERENCES subscriptions,
 provider_ref text UNIQUE NOT NULL, amount_minor bigint NOT NULL CHECK(amount_minor>=0), currency char(3) NOT NULL,
 status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE refunds (
 id uuid PRIMARY KEY, invoice_id uuid NOT NULL REFERENCES invoices, amount_minor bigint NOT NULL CHECK(amount_minor>0),
 provider_ref text UNIQUE, reason text NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE provider_events (
 provider text, event_id text, kind text NOT NULL, object_ref text NOT NULL, minimal_payload jsonb NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, PRIMARY KEY(provider,event_id)
);
CREATE TABLE entitlements (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, source_key text NOT NULL,
 benefits jsonb NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz, UNIQUE(workspace_id,source_key)
);
CREATE TABLE usage_buckets (
 workspace_id uuid REFERENCES workspaces, metric text, period_key text,
 used bigint NOT NULL DEFAULT 0 CHECK(used>=0), reserved bigint NOT NULL DEFAULT 0 CHECK(reserved>=0),
 PRIMARY KEY(workspace_id,metric,period_key)
);
CREATE TABLE usage_ledger (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, metric text NOT NULL, period_key text NOT NULL, event_key text NOT NULL,
 delta bigint NOT NULL, reserved_delta bigint NOT NULL, at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(workspace_id,metric,period_key) REFERENCES usage_buckets, UNIQUE(workspace_id,metric,event_key)
);
CREATE TABLE reservations (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, metric text NOT NULL, period_key text NOT NULL,
 amount bigint NOT NULL CHECK(amount>0), state text NOT NULL, expires_at timestamptz NOT NULL,
 FOREIGN KEY(workspace_id,metric,period_key) REFERENCES usage_buckets
);
CREATE TABLE api_keys (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, created_by uuid NOT NULL REFERENCES users,
 label text NOT NULL, prefix text NOT NULL, digest bytea UNIQUE NOT NULL, scopes text[] NOT NULL,
 expires_at timestamptz NOT NULL, last_used_at timestamptz, revoked_at timestamptz
);
CREATE TABLE webhook_endpoints (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces, url text NOT NULL,
 secret_cipher bytea NOT NULL, events text[] NOT NULL, active boolean NOT NULL DEFAULT false
);
CREATE TABLE outbox (
 id uuid PRIMARY KEY, workspace_id uuid REFERENCES workspaces, topic text NOT NULL, business_key text NOT NULL, payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), available_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, attempts int NOT NULL DEFAULT 0, finished_at timestamptz, last_error_code text, UNIQUE(topic,business_key)
);
CREATE INDEX pending_outbox ON outbox(available_at,id) WHERE finished_at IS NULL;
CREATE TABLE deliveries (
 endpoint_id uuid REFERENCES webhook_endpoints, event_id uuid REFERENCES outbox, attempts int NOT NULL DEFAULT 0,
 http_status int, next_at timestamptz, finished_at timestamptz, PRIMARY KEY(endpoint_id,event_id)
);
CREATE TABLE jobs (
 id uuid PRIMARY KEY, workspace_id uuid REFERENCES workspaces, user_id uuid REFERENCES users, kind text NOT NULL, state text NOT NULL,
 progress int NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100), result_key text, error_code text, expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE idempotency (
 principal text, operation text, request_key text, body_digest bytea NOT NULL, result_ref text, response_code int,
 expires_at timestamptz NOT NULL, PRIMARY KEY(principal,operation,request_key)
);
CREATE TABLE mail_messages (
 id uuid PRIMARY KEY, template_key text NOT NULL, recipient_cipher bytea NOT NULL, recipient_digest bytea NOT NULL,
 dedupe_key text UNIQUE NOT NULL, provider_ref text UNIQUE, state text NOT NULL, secret_payload_cipher bytea,
 expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mail_events (
 id uuid PRIMARY KEY, message_id uuid REFERENCES mail_messages, provider_event text NOT NULL UNIQUE, kind text NOT NULL,
 reason_code text, occurred_at timestamptz NOT NULL
);
CREATE TABLE suppressions (
 recipient_digest bytea PRIMARY KEY, category text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE notifications (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, template_key text NOT NULL, params jsonb NOT NULL,
 read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE notification_preferences (
 user_id uuid PRIMARY KEY REFERENCES users, optional_categories text[] NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE legal_versions (
 id uuid PRIMARY KEY, document text NOT NULL, version text NOT NULL, digest text NOT NULL,
 content_key text NOT NULL, effective_at timestamptz NOT NULL, UNIQUE(document,version)
);
CREATE TABLE legal_events (
 id uuid PRIMARY KEY, user_id uuid REFERENCES users, version_id uuid NOT NULL REFERENCES legal_versions, source text NOT NULL,
 action text NOT NULL CHECK(action IN ('notice','accept','consent','withdraw','decline')), purpose text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE privacy_requests (
 id uuid PRIMARY KEY, user_id uuid REFERENCES users, kind text NOT NULL, state text NOT NULL, job_id uuid REFERENCES jobs,
 requested_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz, finished_at timestamptz
);
CREATE TABLE scans (
 id uuid PRIMARY KEY, resource_id uuid REFERENCES resources, file_id uuid REFERENCES files, version bigint NOT NULL,
 target_digest bytea NOT NULL, provider text NOT NULL, verdict text NOT NULL, checked_at timestamptz NOT NULL DEFAULT now(),
 CHECK(resource_id IS NOT NULL OR file_id IS NOT NULL)
);
CREATE TABLE reports (
 id uuid PRIMARY KEY, resource_id uuid REFERENCES resources, url_cipher bytea NOT NULL, category text NOT NULL, body_cipher bytea NOT NULL,
 reporter_cipher bytea, receipt_digest bytea UNIQUE NOT NULL, state text NOT NULL, assigned_to uuid REFERENCES staff,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE moderation_actions (
 id uuid PRIMARY KEY, report_id uuid REFERENCES reports, object_kind text NOT NULL, object_id uuid NOT NULL, action text NOT NULL,
 reason text NOT NULL, evidence_ref text, agent_id uuid REFERENCES staff, reviewed_by uuid REFERENCES staff,
 created_at timestamptz NOT NULL DEFAULT now(), CHECK(reviewed_by IS NULL OR reviewed_by<>agent_id)
);
CREATE TABLE appeals (
 id uuid PRIMARY KEY, action_id uuid NOT NULL REFERENCES moderation_actions, user_id uuid NOT NULL REFERENCES users,
 body_cipher bytea NOT NULL, state text NOT NULL, reviewer_id uuid REFERENCES staff, resolution text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
 id uuid PRIMARY KEY, workspace_id uuid REFERENCES workspaces, actor_kind text NOT NULL, actor_id uuid, event text NOT NULL,
 object_kind text NOT NULL, object_id uuid, request_id text NOT NULL, facts jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_trail ON audit_log(workspace_id,created_at DESC,id DESC);
CREATE TABLE edge_changes (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, entity text NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
 effect text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(entity,entity_id,version)
);
CREATE TABLE edge_offsets (
 consumer text PRIMARY KEY, last_seq bigint NOT NULL, seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE flags (
 key text PRIMARY KEY, enabled boolean NOT NULL DEFAULT false, reason text NOT NULL, version bigint NOT NULL DEFAULT 1,
 updated_by uuid REFERENCES staff, updated_at timestamptz NOT NULL DEFAULT now()
);
-- +goose Down
-- Deliberately stop destructive downgrade. A new installation has no previous schema to restore.
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'Forward-only baseline. Use an isolated empty DB for development or restore a verified pre-migration backup.'; END $$;
-- +goose StatementEnd
