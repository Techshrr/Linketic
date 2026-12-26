package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestHandleIssueKeyReturns201Created(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("未设置 POSTGRES_DSN，跳过 HandleIssueKey 集成测试")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许连接 linketic_test 库，当前 %q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	userID := id.NewV7()
	sessionID := id.NewV7()
	wsID := id.NewV7()
	planID := "00000000-0000-4000-8000-000000000051"
	slug := "key201-" + strings.ReplaceAll(wsID.String(), "-", "")[22:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM api_keys WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE id = $1`, sessionID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'API201测试', 'active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO sessions (id, user_id, digest, epoch, device_label, step_up_at, expires_at)
		VALUES ($1, $2, $3, 1, 'ci-test', now(), now() + interval '1 hour')
	`, sessionID, userID, crypto.SHA256Bytes([]byte("tok-"+sessionID.String()))); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, region, personal_for, plan_id, state)
		VALUES ($1, 'API 201 测试空间', $2, 'global', $3, $4, 'active')
	`, wsID, slug, userID, planID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}

	svc := &Service{
		Pool:   pool,
		Config: config.Config{AppEnv: "test", Region: "global"},
	}

	body, _ := json.Marshal(IssueKeyInput{
		Label:     "ci-201-check",
		Scopes:    []string{"resources.read"},
		ExpiresAt: time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339),
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/keys", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wsID.String())
	ctxWithAuth := context.WithValue(req.Context(), chi.RouteCtxKey, rctx)
	ctxWithAuth = httpapi.WithAuthPrincipal(ctxWithAuth, httpapi.AuthPrincipal{
		UserID:    userID,
		State:     "active",
		Epoch:     1,
		SessionID: sessionID,
	})
	req = req.WithContext(ctxWithAuth)

	rec := httptest.NewRecorder()
	svc.HandleIssueKey(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("HandleIssueKey 期望返回 201 Created，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		ID     string `json:"id"`
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.ID == "" || !strings.HasPrefix(out.Secret, "lk_test_") {
		t.Fatalf("HandleIssueKey 响应体异常: err=%v body=%s", err, rec.Body.String())
	}
}
