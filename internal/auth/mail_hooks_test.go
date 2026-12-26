package auth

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
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/password"
)

func TestAuthMailHooksAndMailpitDelivery(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 auth 邮件钩子测试：未设置 POSTGRES_DSN")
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
		key[i] = byte(i + 31)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	svc := &Service{
		Pool:   pool,
		Cipher: cip,
		Config: config.Config{
			AppEnv:       "test",
			BrandName:    "Linketic",
			WebOrigin:    "http://127.0.0.1:4321",
			AppOrigin:    "http://127.0.0.1:5173",
			CookieSecure: false,
		},
	}

	uID := id.NewV7()
	sfx := strings.ReplaceAll(uID.String(), "-", "")[20:]
	email := "authmail-" + sfx + "@linketic.test"
	plainPwd := "Linketic!2026"
	pwHash, err := password.Hash(plainPwd)
	if err != nil {
		t.Fatal(err)
	}
	var factorID uuid.UUID
	var closeJobID uuid.UUID
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE recipient_digest = $1`, crypto.SHA256Bytes([]byte(email)))
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic = 'mail.send' AND (business_key IN (SELECT 'device:' || id::text FROM sessions WHERE user_id = $1) OR business_key LIKE 'identity_removed:' || $1::text || ':%' OR business_key = 'mfa_changed:confirm:' || $2::text OR business_key LIKE 'mfa_changed:rotate:' || $2::text || ':%' OR business_key LIKE 'mfa_changed:disable:' || $1::text || ':%' OR business_key = 'closing:' || $3::text)`, uID, factorID, closeJobID)
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM recovery_codes WHERE factor_id IN (SELECT id FROM mfa_factors WHERE user_id = $1)`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM mfa_factors WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM identities WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM credentials WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state, auth_epoch) VALUES ($1,'邮件钩子用户','active',1)`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, email, email); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO credentials (user_id, password_hash) VALUES ($1,$2)`, uID, pwHash); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO identities (id, user_id, provider, subject) VALUES ($1,$2,'github',$3)`, id.NewV7(), uID, "gh-"+sfx); err != nil {
		t.Fatal(err)
	}
	// 1. 首次登录（无历史会话）-> 不应触发 device 邮件
	doLogin := func(ua string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"email": email, "password": plainPwd})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(body))
		req.Header.Set("User-Agent", ua)
		rec := httptest.NewRecorder()
		svc.HandleLogin(rec, req)
		return rec
	}
	if r := doLogin("LinketicBrowser/1.0"); r.Code != http.StatusOK {
		t.Fatalf("首次登录失败: code=%d body=%s", r.Code, r.Body.String())
	}
	// 2. 同设备二次登录 -> 不应触发 device 邮件
	if r := doLogin("linketicbrowser/1.0"); r.Code != http.StatusOK {
		t.Fatalf("同设备登录失败: code=%d body=%s", r.Code, r.Body.String())
	}
	var cntDevice int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox o JOIN sessions s ON o.business_key = 'device:' || s.id::text WHERE s.user_id = $1 AND o.topic = 'mail.send'`, uID).Scan(&cntDevice)
	if cntDevice != 0 {
		t.Fatalf("首登与同设备不应触发 device 邮件，实际 %d", cntDevice)
	}
	// 3. 新设备登录 -> 应触发 device 邮件
	if r := doLogin("NewPhoneSafari/2.0"); r.Code != http.StatusOK {
		t.Fatalf("新设备登录失败: code=%d body=%s", r.Code, r.Body.String())
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox o JOIN sessions s ON o.business_key = 'device:' || s.id::text WHERE s.user_id = $1 AND o.topic = 'mail.send'`, uID).Scan(&cntDevice)
	if cntDevice != 1 {
		t.Fatalf("新设备登录必须精确触发 1 封 device 邮件，实际 %d", cntDevice)
	}

	// 准备已提权会话 principal 用于解绑、MFA、注销
	var sessID = id.NewV7()
	_, sessDig, _ := crypto.RandomToken(32)
	if _, err := pool.Exec(ctx, `INSERT INTO sessions (id, user_id, digest, epoch, device_label, step_up_at, expires_at) VALUES ($1,$2,$3,1,'TestDevice',now(),now()+interval '1 hour')`, sessID, uID, sessDig); err != nil {
		t.Fatal(err)
	}
	withAuth := func(req *http.Request) *http.Request {
		p := httpapi.AuthPrincipal{UserID: uID, SessionID: sessID, Email: email, State: "active", Epoch: 1}
		return req.WithContext(httpapi.WithAuthPrincipal(req.Context(), p))
	}

	// 4. 默认偏好接口无自定义行时返回 resource_moderation / workspace_invite
	prefRec := httptest.NewRecorder()
	svc.HandleGetPreferences(prefRec, withAuth(httptest.NewRequest(http.MethodGet, "/api/v1/me/preferences", nil)))
	if prefRec.Code != http.StatusOK || !strings.Contains(prefRec.Body.String(), "resource_moderation") || !strings.Contains(prefRec.Body.String(), "workspace_invite") {
		t.Fatalf("默认偏好返回值错误: code=%d body=%s", prefRec.Code, prefRec.Body.String())
	}

	// 5. identity_removed
	ulRec := httptest.NewRecorder()
	ulReq := withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/identities/unlink", bytes.NewReader([]byte(`{"provider":"github"}`))))
	svc.HandleUnlinkIdentity(ulRec, ulReq)
	if ulRec.Code != http.StatusOK {
		t.Fatalf("解绑 GitHub 失败: code=%d body=%s", ulRec.Code, ulRec.Body.String())
	}

	// 6. mfa_changed (confirm -> rotate -> disable)
	stRec := httptest.NewRecorder()
	svc.HandleStartMFA(stRec, withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/mfa/start", nil)))
	if stRec.Code != http.StatusOK {
		t.Fatalf("StartMFA 失败: %d %s", stRec.Code, stRec.Body.String())
	}
	var stBody struct {
		Enrollment string `json:"enrollment"`
		SetupURI   string `json:"setup_uri"`
	}
	_ = json.Unmarshal(stRec.Body.Bytes(), &stBody)
	idx := strings.Index(stBody.SetupURI, "secret=")
	secret := strings.Split(stBody.SetupURI[idx+7:], "&")[0]
	code, err := ComputeTOTP(secret, time.Now().UTC().Unix()/30)
	if err != nil {
		t.Fatal(err)
	}
	cfBody, _ := json.Marshal(map[string]string{"enrollment": stBody.Enrollment, "code": code})
	cfRec := httptest.NewRecorder()
	svc.HandleConfirmMFA(cfRec, withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/mfa/confirm", bytes.NewReader(cfBody))))
	if cfRec.Code != http.StatusOK {
		t.Fatalf("ConfirmMFA 失败: %d %s", cfRec.Code, cfRec.Body.String())
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM mfa_factors WHERE user_id = $1 LIMIT 1`, uID).Scan(&factorID); err != nil {
		t.Fatalf("查询新建 mfa_factor 失败: %v", err)
	}
	rtRec := httptest.NewRecorder()
	svc.HandleRotateRecoveryCodes(rtRec, withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/mfa/recovery", nil)))
	if rtRec.Code != http.StatusOK {
		t.Fatalf("RotateRecoveryCodes 失败: %d %s", rtRec.Code, rtRec.Body.String())
	}
	disRec := httptest.NewRecorder()
	svc.HandleDisableMFA(disRec, withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/mfa/disable", nil)))
	if disRec.Code != http.StatusOK {
		t.Fatalf("DisableMFA 失败: %d %s", disRec.Code, disRec.Body.String())
	}

	// 7. closing
	clRec := httptest.NewRecorder()
	svc.HandlePrivacyRequest(clRec, withAuth(httptest.NewRequest(http.MethodPost, "/api/v1/me/privacy", bytes.NewReader([]byte(`{"kind":"close"}`)))))
	if clRec.Code != http.StatusAccepted {
		t.Fatalf("HandlePrivacyRequest(close) 失败: %d %s", clRec.Code, clRec.Body.String())
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, uID).Scan(&closeJobID); err != nil {
		t.Fatalf("查询 closing job 失败: %v", err)
	}

	// 全部入队邮件通过 Mailpit 真实投递校验
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	mpSender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	mw := &messaging.Worker{Pool: pool, Sender: mpSender, Cipher: cip}
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload
		FROM outbox
		WHERE topic = 'mail.send'
		  AND finished_at IS NULL
		  AND (
		    business_key IN (SELECT 'device:' || id::text FROM sessions WHERE user_id = $1)
		    OR business_key LIKE 'identity_removed:' || $1::text || ':%'
		    OR business_key = 'mfa_changed:confirm:' || $2::text
		    OR business_key LIKE 'mfa_changed:rotate:' || $2::text || ':%'
		    OR business_key LIKE 'mfa_changed:disable:' || $1::text || ':%'
		    OR business_key = 'closing:' || $3::text
		  )
	`, uID, factorID, closeJobID)
	if err != nil {
		t.Fatal(err)
	}
	type evRow struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var events []evRow
	for rows.Next() {
		var er evRow
		if rows.Scan(&er.id, &er.bk, &er.raw) == nil {
			events = append(events, er)
		}
	}
	rows.Close()

	seenTpl := map[string]int{}
	for _, ev := range events {
		var mp messaging.MailPayload
		_ = json.Unmarshal(ev.raw, &mp)
		if err := mw.HandleOutbox(ctx, outbox.Record{ID: ev.id, Topic: "mail.send", BusinessKey: ev.bk, Payload: ev.raw}); err != nil {
			t.Fatalf("投递 %s 失败: %v", mp.TemplateKey, err)
		}
		seenTpl[mp.TemplateKey]++
		_ = outbox.MarkFinished(ctx, pool, ev.id)
		_, _ = pool.Exec(ctx, `DELETE FROM outbox WHERE id=$1`, ev.id)
	}
	for _, want := range []string{"device", "identity_removed", "mfa_changed", "closing"} {
		if seenTpl[want] == 0 {
			t.Fatalf("缺失预期邮件模板投递: %s (seen=%v)", want, seenTpl)
		}
	}
	if seenTpl["mfa_changed"] < 3 {
		t.Fatalf("mfa_changed 期望至少 3 次（confirm/rotate/disable），实际 %d", seenTpl["mfa_changed"])
	}
}
