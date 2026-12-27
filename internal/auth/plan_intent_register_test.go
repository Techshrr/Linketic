package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/secrets"
)

func TestBuildVerifyURLWithPlanIntent(t *testing.T) {
	base := "https://app.linketic.test"
	rawTok := "abc123verifytoken"
	validIntent := "01950000-0000-7000-8000-000000000001.SecRet_Tok-123456"

	got := buildVerifyEmailURL(base, rawTok, validIntent)
	want := base + "/verify-email?token=" + rawTok + "&plan_intent=" + url.QueryEscape(validIntent)
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}

	for _, bad := range []string{"", "short", "bad value with space 123456", "bad/slash/1234567890", strings.Repeat("a", 257)} {
		gotBad := buildVerifyEmailURL(base, rawTok, bad)
		wantBad := base + "/verify-email?token=" + rawTok
		if gotBad != wantBad {
			t.Fatalf("非法 plan_intent=%q 不应附加到 verifyURL: got %q", bad, gotBad)
		}
	}
}

func TestHandleRegisterPassesPlanIntentToVerifyEmail(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过注册透传 plan_intent 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", time.Now().UTC().Format(time.RFC3339), nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		AppOrigin:          "https://app.linketic.test",
		FieldEncryptionKey: ds.FieldEncryptionKey,
		SessionSecret:      ds.SessionSecret,
	}
	svc, err := NewService(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}

	var termsID, privacyID uuid.UUID
	var createdLegalIDs []uuid.UUID
	if err := pool.QueryRow(context.Background(), `SELECT id FROM legal_versions WHERE document='terms' ORDER BY effective_at DESC LIMIT 1`).Scan(&termsID); err != nil {
		termsID = uuid.New()
		if _, insErr := pool.Exec(context.Background(), `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, 'terms', 'test-v1', 'sha256:test-terms', 'legal/terms/test-v1.md', now())
		`, termsID); insErr != nil {
			t.Fatal(insErr)
		}
		createdLegalIDs = append(createdLegalIDs, termsID)
	}
	if err := pool.QueryRow(context.Background(), `SELECT id FROM legal_versions WHERE document='privacy' ORDER BY effective_at DESC LIMIT 1`).Scan(&privacyID); err != nil {
		privacyID = uuid.New()
		if _, insErr := pool.Exec(context.Background(), `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, 'privacy', 'test-v1', 'sha256:test-privacy', 'legal/privacy/test-v1.md', now())
		`, privacyID); insErr != nil {
			t.Fatal(insErr)
		}
		createdLegalIDs = append(createdLegalIDs, privacyID)
	}

	email := "plan-intent-" + uuid.NewString()[:8] + "@linketic.test"
	intentTok := "01950000-0000-7000-8000-000000000001.ValidSecret_Token-123456"

	t.Cleanup(func() {
		bg := context.Background()
		var uid uuid.UUID
		if err := pool.QueryRow(bg, `SELECT user_id FROM user_emails WHERE email_key = $1`, strings.ToLower(email)).Scan(&uid); err == nil {
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic = 'mail.send' AND payload->>'action_url' LIKE $1`, "%"+intentTok+"%")
			_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM legal_events WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM action_tokens WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM credentials WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uid)
		}
		for _, lid := range createdLegalIDs {
			_, _ = pool.Exec(bg, `DELETE FROM legal_versions WHERE id = $1`, lid)
		}
	})

	payload, _ := json.Marshal(map[string]any{
		"email":       email,
		"password":    "Str0ng!Pass#2026",
		"plan_intent": intentTok,
		"legal": map[string]any{
			"terms_id":     termsID.String(),
			"privacy_id":   privacyID.String(),
			"accept_terms": true,
			"marketing":    false,
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/register", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	svc.HandleRegister(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("HandleRegister 状态=%d，期望 202，响应=%s", rec.Code, rec.Body.String())
	}

	var actionURL string
	if err := pool.QueryRow(context.Background(), `
		SELECT oe.payload->>'action_url'
		FROM outbox oe
		JOIN action_tokens at ON ('verify:' || at.id::text) = oe.business_key
		JOIN user_emails ue ON ue.user_id = at.user_id
		WHERE ue.email_key = $1
		ORDER BY oe.created_at DESC LIMIT 1
	`, strings.ToLower(email)).Scan(&actionURL); err != nil {
		t.Fatalf("未找到验证邮件 outbox 记录: %v", err)
	}
	wantSuffix := "&plan_intent=" + url.QueryEscape(intentTok)
	if !strings.HasSuffix(actionURL, wantSuffix) {
		t.Fatalf("验证邮件 action_url 未透传 plan_intent: got=%q wantSuffix=%q", actionURL, wantSuffix)
	}
}
