package workspaces

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestWorkspaceMailHooksAndPreferenceSuppression(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 workspaces 邮件钩子测试：未设置 POSTGRES_DSN")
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

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 41)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(pool, "global")
	svc.SetSecurityDeps(cip, "http://127.0.0.1:5173")
	svc.WebOrigin = "http://127.0.0.1:4321"

	ownerID, memID, wsID, invID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	ownerEmail := "ws-owner-" + sfx + "@linketic.test"
	memEmail := "ws-mem-" + sfx + "@linketic.test"
	invEmail := "ws-inv-" + sfx + "@linketic.test"

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key LIKE 'invite_cancelled:' || $1 || '%' OR dedupe_key LIKE 'role_changed:' || $2 || '%' OR dedupe_key LIKE 'removed:' || $2 || '%'`, invID.String(), wsID.String())
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM notification_preferences WHERE user_id = $1`, memID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invitations WHERE id = $1`, invID)
		_, _ = pool.Exec(bg, `DELETE FROM api_keys WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = ANY($1)`, []uuid.UUID{ownerID, memID})
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = ANY($1)`, []uuid.UUID{ownerID, memID})
	})

	for _, u := range []struct {
		id    uuid.UUID
		name  string
		email string
	}{
		{ownerID, "空间所有者", ownerEmail},
		{memID, "协作空间成员", memEmail},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,$2,'active')`, u.id, u.name); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), u.id, u.email, u.email); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'邮件协作空间',$2,$3,'global')`, wsID, "ws-mail-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'member')`, wsID, ownerID, memID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO invitations (id, workspace_id, invited_by, email_key, role, expires_at) VALUES ($1,$2,$3,$4,'viewer',now()+interval '7 days')`, invID, wsID, ownerID, invEmail); err != nil {
		t.Fatal(err)
	}

	makeReq := func(method, path string, body []byte, params map[string]string) *http.Request {
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		rctx := chi.NewRouteContext()
		for k, v := range params {
			rctx.URLParams.Add(k, v)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		p := httpapi.AuthPrincipal{UserID: ownerID, Email: ownerEmail, State: "active", Epoch: 1}
		return req.WithContext(httpapi.WithAuthPrincipal(req.Context(), p))
	}

	// 1. 撤销邀请 -> 入队 invite_cancelled
	recInv := httptest.NewRecorder()
	svc.HandleRevokeInvitation(recInv, makeReq(http.MethodDelete, "/api/v1/workspaces/"+wsID.String()+"/invitations/"+invID.String(), nil, map[string]string{"wid": wsID.String(), "id": invID.String()}))
	if recInv.Code != http.StatusOK {
		t.Fatalf("撤销邀请失败: %d %s", recInv.Code, recInv.Body.String())
	}

	// 2. 默认开启 workspace_invite -> 修改角色入队 role_changed
	recRole := httptest.NewRecorder()
	svc.HandleEditMember(recRole, makeReq(http.MethodPatch, "/api/v1/workspaces/"+wsID.String()+"/members/"+memID.String(), []byte(`{"role":"viewer"}`), map[string]string{"wid": wsID.String(), "id": memID.String()}))
	if recRole.Code != http.StatusOK {
		t.Fatalf("修改成员角色失败: %d %s", recRole.Code, recRole.Body.String())
	}

	// 3. 用户关闭 workspace_invite 偏好 -> 再次修改角色与移除成员均被抑制
	if _, err := pool.Exec(ctx, `INSERT INTO notification_preferences (user_id, optional_categories) VALUES ($1, '{}')`, memID); err != nil {
		t.Fatal(err)
	}
	recRoleSup := httptest.NewRecorder()
	svc.HandleEditMember(recRoleSup, makeReq(http.MethodPatch, "/api/v1/workspaces/"+wsID.String()+"/members/"+memID.String(), []byte(`{"role":"admin"}`), map[string]string{"wid": wsID.String(), "id": memID.String()}))
	if recRoleSup.Code != http.StatusOK {
		t.Fatalf("偏好抑制下修改角色失败: %d %s", recRoleSup.Code, recRoleSup.Body.String())
	}
	recRemSup := httptest.NewRecorder()
	svc.HandleRemoveMember(recRemSup, makeReq(http.MethodDelete, "/api/v1/workspaces/"+wsID.String()+"/members/"+memID.String(), nil, map[string]string{"wid": wsID.String(), "id": memID.String()}))
	if recRemSup.Code != http.StatusOK {
		t.Fatalf("偏好抑制下移除成员失败: %d %s", recRemSup.Code, recRemSup.Body.String())
	}

	var cntInv, cntRole, cntRem int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='invite_cancelled'`, wsID).Scan(&cntInv)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='role_changed'`, wsID).Scan(&cntRole)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='removed'`, wsID).Scan(&cntRem)
	if cntInv != 1 || cntRole != 1 || cntRem != 0 {
		t.Fatalf("期望 invite_cancelled=1 role_changed=1 removed=0（受偏好抑制），实际 inv=%d role=%d rem=%d", cntInv, cntRole, cntRem)
	}

	// 4. 开启偏好后重新加入并移除 -> 精确入队 removed
	_, _ = pool.Exec(ctx, `UPDATE notification_preferences SET optional_categories = ARRAY['workspace_invite'] WHERE user_id = $1`, memID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'member')`, wsID, memID)
	recRem := httptest.NewRecorder()
	svc.HandleRemoveMember(recRem, makeReq(http.MethodDelete, "/api/v1/workspaces/"+wsID.String()+"/members/"+memID.String(), nil, map[string]string{"wid": wsID.String(), "id": memID.String()}))
	if recRem.Code != http.StatusOK {
		t.Fatalf("开启偏好后移除成员失败: %d %s", recRem.Code, recRem.Body.String())
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='removed'`, wsID).Scan(&cntRem)
	if cntRem != 1 {
		t.Fatalf("开启偏好后期望 removed=1，实际 %d", cntRem)
	}

	// 5. 全部 3 封通过 Mailpit 投递成功
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	mw := &messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}
	rows, err := pool.Query(ctx, `SELECT id, business_key, payload FROM outbox WHERE workspace_id=$1 AND topic='mail.send'`, wsID)
	if err != nil {
		t.Fatal(err)
	}
	type ev struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var list []ev
	for rows.Next() {
		var e ev
		if rows.Scan(&e.id, &e.bk, &e.raw) == nil {
			list = append(list, e)
		}
	}
	rows.Close()
	for _, e := range list {
		if err := mw.HandleOutbox(ctx, outbox.Record{ID: e.id, Topic: "mail.send", BusinessKey: e.bk, Payload: e.raw}); err != nil {
			var mp messaging.MailPayload
			_ = json.Unmarshal(e.raw, &mp)
			t.Fatalf("投递 %s 失败: %v", mp.TemplateKey, err)
		}
	}
}
