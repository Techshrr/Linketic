package auth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/password"
)

func TestP1_2_LoginInvalidCredentialsCodeAndP0_4_LoginFallbackWorkspace(t *testing.T) {
	encKey := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		WebOrigin:          "https://www.linketic.com",
		AppOrigin:          "https://app.linketic.com",
		StaffOrigin:        "https://admin.linketic.com",
		FieldEncryptionKey: encKey,
	}

	// 1. 纯单测：空密码 / 非法邮箱直接返回 401 invalid_credentials（绝不是 session_expired）
	unitSvc, err := NewService(nil, cfg)
	if err != nil {
		t.Fatal(err)
	}
	bodyBadFmt, _ := json.Marshal(map[string]string{"email": "bad-email", "password": "wrong"})
	recBadFmt := httptest.NewRecorder()
	unitSvc.HandleLogin(recBadFmt, httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(bodyBadFmt)))
	if recBadFmt.Code != http.StatusUnauthorized {
		t.Fatalf("非法邮箱登录期望 401，实际 %d", recBadFmt.Code)
	}
	var probFmt httpx.Problem
	if err := json.Unmarshal(recBadFmt.Body.Bytes(), &probFmt); err != nil {
		t.Fatal(err)
	}
	if probFmt.Code != "invalid_credentials" || probFmt.Title != "邮箱或密码不正确" {
		t.Fatalf("登录失败错误码期望 invalid_credentials/邮箱或密码不正确，实际=%+v", probFmt)
	}

	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过登录集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	svc, err := NewService(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}

	uActive, uPending := id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(uActive.String(), "-", "")[20:]
	activeEmail := "login-ok-" + sfx + "@example.com"
	pendingEmail := "login-pending-" + sfx + "@example.com"
	pwPlain := "Correct#Pass123"
	pwHash, err := password.Hash(pwPlain)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE user_id IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE personal_for IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM credentials WHERE user_id IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id IN ($1, $2)`, uActive, uPending)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1, $2)`, uActive, uPending)
	})

	// 创建已验证 active 用户（故意不建个人空间，验证登录兜底 P0-4）与未验证 pending 用户
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '活跃用户', 'active'), ($2, '待验证用户', 'pending')`, uActive, uPending); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1, $2, $3, $3, now(), true), ($4, $5, $6, $6, NULL, false)`,
		id.NewV7(), uActive, activeEmail, id.NewV7(), uPending, pendingEmail); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO credentials (user_id, password_hash) VALUES ($1, $3), ($2, $3)`, uActive, uPending, pwHash); err != nil {
		t.Fatal(err)
	}

	// 2. 密码错误 / 未验证账号 -> 均返回 401 invalid_credentials（绝不是 session_expired）
	for _, tc := range []struct {
		name  string
		email string
		pass  string
	}{
		{"wrong_password", activeEmail, "Wrong#Pass999"},
		{"unverified_pending", pendingEmail, pwPlain},
		{"unknown_email", "nobody-" + sfx + "@example.com", pwPlain},
	} {
		raw, _ := json.Marshal(map[string]string{"email": tc.email, "password": tc.pass})
		rec := httptest.NewRecorder()
		svc.HandleLogin(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(raw)))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s 期望 401，实际 %d %s", tc.name, rec.Code, rec.Body.String())
		}
		var prob httpx.Problem
		if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
			t.Fatal(err)
		}
		if prob.Code != "invalid_credentials" || prob.Title != "邮箱或密码不正确" {
			t.Fatalf("%s 期望 invalid_credentials，实际=%+v", tc.name, prob)
		}
	}

	// 3. 正确登录 -> 200 且自动兜底补建唯一默认个人工作空间（P0-4）
	rawOK, _ := json.Marshal(map[string]string{"email": activeEmail, "password": pwPlain})
	recOK := httptest.NewRecorder()
	svc.HandleLogin(recOK, httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(rawOK)))
	if recOK.Code != http.StatusOK {
		t.Fatalf("合法登录期望 200，实际 %d %s", recOK.Code, recOK.Body.String())
	}
	var wsID uuid.UUID
	var wsName, wsState string
	if err := pool.QueryRow(ctx, `SELECT id, name, state FROM workspaces WHERE personal_for = $1`, uActive).Scan(&wsID, &wsName, &wsState); err != nil {
		t.Fatalf("历史缺失个人空间的 active 用户登录时应自动补建个人空间，实际 err=%v", err)
	}
	if wsName != "个人空间" || wsState != "active" {
		t.Fatalf("补建个人空间属性异常: name=%q state=%q", wsName, wsState)
	}
}
