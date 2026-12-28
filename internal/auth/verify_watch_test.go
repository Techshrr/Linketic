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
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/secrets"
)

func TestIsValidWatchToken(t *testing.T) {
	raw, _, err := crypto.RandomToken(32)
	if err != nil {
		t.Fatal(err)
	}
	if !isValidWatchToken(raw) {
		t.Fatalf("合法 32 字节随机令牌应通过校验: %q", raw)
	}
	for _, bad := range []string{
		"",
		"short",
		strings.Repeat("a", 31),
		strings.Repeat("a", 129),
		"abcDEF0123456789_abcDEF0123456789/bad",
		"abcDEF0123456789_abcDEF0123456789+bad",
		"abcDEF0123456789_abcDEF0123456789 bad",
	} {
		if isValidWatchToken(bad) {
			t.Fatalf("非法 watch_token=%q 不应通过校验", bad)
		}
	}
}

func TestHandleCheckEmailVerifyStatus_NoRedisAndStrictJSON(t *testing.T) {
	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", time.Now().UTC().Format(time.RFC3339), nil)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(nil, config.Config{
		AppEnv:             "test",
		Region:             "global",
		AppOrigin:          "https://app.linketic.test",
		FieldEncryptionKey: ds.FieldEncryptionKey,
		SessionSecret:      ds.SessionSecret,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 未知字段被严格 JSON 解码拒绝
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify-status", strings.NewReader(`{"watch_token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","extra":1}`))
	rec := httptest.NewRecorder()
	svc.HandleCheckEmailVerifyStatus(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("未知字段应返回 400，实际=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. 空 token / 无效格式返回 200 expired
	for _, body := range []string{`{}`, `{"watch_token":""}`, `{"watch_token":"too-short"}`} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify-status", strings.NewReader(body))
		rec := httptest.NewRecorder()
		svc.HandleCheckEmailVerifyStatus(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("body=%s 应返回 200，实际=%d", body, rec.Code)
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out["status"] != "expired" {
			t.Fatalf("body=%s 期望 status=expired，实际=%v", body, out)
		}
	}

	// 3. 绝不从 URL query 读取 watch_token
	validTok, _, _ := crypto.RandomToken(32)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify-status?watch_token="+url.QueryEscape(validTok), strings.NewReader(`{}`))
	rec = httptest.NewRecorder()
	svc.HandleCheckEmailVerifyStatus(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("query token 请求应返回 200，实际=%d", rec.Code)
	}
	var qOut map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &qOut)
	if qOut["status"] != "expired" {
		t.Fatalf("不应从 URL query 读取 watch_token，期望 expired，实际=%v", qOut)
	}

	// 4. Redis 为 nil 时返回 200 expired
	body, _ := json.Marshal(map[string]string{"watch_token": validTok})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify-status", bytes.NewReader(body))
	rec = httptest.NewRecorder()
	svc.HandleCheckEmailVerifyStatus(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("Redis 为 nil 应返回 200，实际=%d", rec.Code)
	}
	var rOut map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &rOut)
	if rOut["status"] != "expired" {
		t.Fatalf("Redis 为 nil 期望 expired，实际=%v", rOut)
	}
}

func TestVerifyWatch_CrossDeviceSyncAndAntiEnumeration(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	redisAddr := strings.TrimSpace(os.Getenv("REDIS_ADDR"))
	redisURL := strings.TrimSpace(os.Getenv("REDIS_URL"))
	if dsn == "" || (redisAddr == "" && redisURL == "") {
		t.Skip("跳过跨设备邮箱激活同步集成测试：需设置 POSTGRES_DSN（含 linketic_test）与 REDIS_URL/REDIS_ADDR")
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

	var rdb *goredis.Client
	if redisURL != "" {
		opt, parseErr := goredis.ParseURL(redisURL)
		if parseErr != nil {
			t.Fatalf("解析 REDIS_URL 失败: %v", parseErr)
		}
		rdb = goredis.NewClient(opt)
	} else {
		rdb = goredis.NewClient(&goredis.Options{Addr: redisAddr})
	}
	if err := rdb.Ping(ctx).Err(); err != nil {
		t.Fatalf("连接测试 Redis 失败: %v", err)
	}
	t.Cleanup(func() { _ = rdb.Close() })

	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", time.Now().UTC().Format(time.RFC3339), nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		AppOrigin:          "https://app.linketic.test",
		WebOrigin:          "https://www.linketic.test",
		BrandName:          "Linketic Test",
		FieldEncryptionKey: ds.FieldEncryptionKey,
		SessionSecret:      ds.SessionSecret,
		CookieSecure:       false,
	}
	svc, err := NewService(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}
	svc.Redis = rdb

	var termsID, privacyID uuid.UUID
	var createdLegalIDs []uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM legal_versions WHERE document='terms' ORDER BY effective_at DESC LIMIT 1`).Scan(&termsID); err != nil {
		termsID = uuid.New()
		if _, insErr := pool.Exec(ctx, `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, 'terms', 'test-v1', 'sha256:test-terms', 'legal/terms/test-v1.md', now())
		`, termsID); insErr != nil {
			t.Fatal(insErr)
		}
		createdLegalIDs = append(createdLegalIDs, termsID)
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM legal_versions WHERE document='privacy' ORDER BY effective_at DESC LIMIT 1`).Scan(&privacyID); err != nil {
		privacyID = uuid.New()
		if _, insErr := pool.Exec(ctx, `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, 'privacy', 'test-v1', 'sha256:test-privacy', 'legal/privacy/test-v1.md', now())
		`, privacyID); insErr != nil {
			t.Fatal(insErr)
		}
		createdLegalIDs = append(createdLegalIDs, privacyID)
	}

	email := "watch-sync-" + uuid.NewString()[:8] + "@linketic.test"
	var regUserID uuid.UUID
	var watchKeysToClean []string

	t.Cleanup(func() {
		bg := context.Background()
		for _, k := range watchKeysToClean {
			_ = rdb.Del(bg, k).Err()
		}
		if regUserID != uuid.Nil {
			_ = rdb.Del(bg, verifyWatchUserKeyPrefix+regUserID.String()).Err()
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id IN (SELECT id FROM workspaces WHERE personal_for = $1)`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic = 'mail.send' AND business_key LIKE 'verify:%'`)
			_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM members WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE personal_for = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM legal_events WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM action_tokens WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM credentials WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, regUserID)
			_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, regUserID)
		}
		for _, lid := range createdLegalIDs {
			_, _ = pool.Exec(bg, `DELETE FROM legal_versions WHERE id = $1`, lid)
		}
	})

	// 1. 原浏览器发起注册，拿到 watch_token
	regBody, _ := json.Marshal(map[string]any{
		"email":    email,
		"password": "Str0ng!Pass#2026",
		"legal": map[string]any{
			"terms_id":     termsID.String(),
			"privacy_id":   privacyID.String(),
			"accept_terms": true,
			"marketing":    false,
		},
	})
	regReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/register", bytes.NewReader(regBody))
	regReq.RemoteAddr = "127.0.0.1:40001"
	regRec := httptest.NewRecorder()
	svc.HandleRegister(regRec, regReq)
	if regRec.Code != http.StatusAccepted {
		t.Fatalf("HandleRegister 状态=%d 期望 202 body=%s", regRec.Code, regRec.Body.String())
	}
	var regResp struct {
		Next       string `json:"next"`
		WatchToken string `json:"watch_token"`
	}
	if err := json.Unmarshal(regRec.Body.Bytes(), &regResp); err != nil {
		t.Fatal(err)
	}
	if regResp.Next != "verify_email" || !isValidWatchToken(regResp.WatchToken) {
		t.Fatalf("注册响应异常: %+v", regResp)
	}
	watchDigestHex := crypto.SHA256Hex([]byte(regResp.WatchToken))
	watchKeysToClean = append(watchKeysToClean, verifyWatchKeyPrefix+watchDigestHex)

	if err := pool.QueryRow(ctx, `SELECT user_id FROM user_emails WHERE email_key = $1`, strings.ToLower(email)).Scan(&regUserID); err != nil {
		t.Fatalf("未查询到新建用户: %v", err)
	}

	// 2. 验证前查询 status → pending
	checkStatus := func(tok string) (*httptest.ResponseRecorder, map[string]any) {
		b, _ := json.Marshal(map[string]string{"watch_token": tok})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify-status", bytes.NewReader(b))
		req.RemoteAddr = "127.0.0.1:40002"
		rec := httptest.NewRecorder()
		svc.HandleCheckEmailVerifyStatus(rec, req)
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec, out
	}

	rec1, out1 := checkStatus(regResp.WatchToken)
	if rec1.Code != http.StatusOK || out1["status"] != "pending" {
		t.Fatalf("验证前期望 200 pending，实际 code=%d body=%v", rec1.Code, out1)
	}

	// 3. 从 outbox 获取验证邮件中的 rawToken，模拟另一设备完成激活
	var actionURL string
	if err := pool.QueryRow(ctx, `
		SELECT oe.payload->>'action_url'
		FROM outbox oe
		JOIN action_tokens at ON ('verify:' || at.id::text) = oe.business_key
		WHERE at.user_id = $1
		ORDER BY oe.created_at DESC LIMIT 1
	`, regUserID).Scan(&actionURL); err != nil {
		t.Fatalf("未找到验证邮件 outbox 记录: %v", err)
	}
	parsedURL, err := url.Parse(actionURL)
	if err != nil {
		t.Fatal(err)
	}
	rawVerifyTok := parsedURL.Query().Get("token")
	if rawVerifyTok == "" {
		t.Fatalf("验证邮件 URL 缺少 token: %q", actionURL)
	}

	verBody, _ := json.Marshal(map[string]string{"token": rawVerifyTok})
	verReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/email/verify", bytes.NewReader(verBody))
	verReq.RemoteAddr = "198.51.100.20:51000"
	verRec := httptest.NewRecorder()
	svc.HandleVerifyEmail(verRec, verReq)
	if verRec.Code != http.StatusOK {
		t.Fatalf("HandleVerifyEmail 状态=%d 期望 200 body=%s", verRec.Code, verRec.Body.String())
	}

	// 确认 Redis watch 项转为 verified 且 TTL <= 5m
	ttl, err := rdb.TTL(ctx, verifyWatchKeyPrefix+watchDigestHex).Result()
	if err != nil || ttl <= 0 || ttl > verifyWatchVerifiedTTL+time.Second {
		t.Fatalf("激活后 watch key TTL 异常: ttl=%v err=%v", ttl, err)
	}

	// 4. 原浏览器查询 status → verified + 下发有效 Session Cookie 与 workspaces
	rec2, out2 := checkStatus(regResp.WatchToken)
	if rec2.Code != http.StatusOK || out2["status"] != "verified" || out2["authenticated"] != true {
		t.Fatalf("激活后期望 200 verified + authenticated=true，实际 code=%d body=%v", rec2.Code, out2)
	}
	if csrf, ok := out2["csrf"].(string); !ok || len(csrf) < 16 {
		t.Fatalf("激活同步响应缺少有效 csrf: %v", out2["csrf"])
	}
	wsList, ok := out2["workspaces"].([]any)
	if !ok || len(wsList) == 0 {
		t.Fatalf("激活同步响应应返回至少 1 个个人工作空间: %v", out2["workspaces"])
	}
	var gotSessCookie, gotCSRFCookie *http.Cookie
	for _, c := range rec2.Result().Cookies() {
		if c.Name == httpapi.CustomerSessionDevCookieName {
			gotSessCookie = c
		}
		if c.Name == httpapi.CustomerCSRFDevCookieName {
			gotCSRFCookie = c
		}
	}
	if gotSessCookie == nil || !gotSessCookie.HttpOnly || gotSessCookie.Value == "" {
		t.Fatalf("激活同步未下发有效 HttpOnly Session Cookie: %+v", gotSessCookie)
	}
	if gotCSRFCookie == nil || gotCSRFCookie.Value == "" {
		t.Fatalf("激活同步未下发有效 CSRF Cookie: %+v", gotCSRFCookie)
	}
	probeReq := httptest.NewRequest(http.MethodGet, "/api/v1/me", nil)
	probeReq.AddCookie(gotSessCookie)
	if principal, ok := svc.ResolveSession(ctx, probeReq); !ok || principal.UserID != regUserID {
		t.Fatalf("同步签发的 Session Cookie 无法通过 ResolveSession: ok=%v principal=%+v", ok, principal)
	}

	// 5. 第二次重放同一 watch_token → expired（单次消费防重放）
	rec3, out3 := checkStatus(regResp.WatchToken)
	if rec3.Code != http.StatusOK || out3["status"] != "expired" {
		t.Fatalf("重放 watch_token 期望 200 expired，实际 code=%d body=%v", rec3.Code, out3)
	}

	// 6. 已存在活跃邮箱防枚举 decoy 路径：外形一致且恒返 pending
	decoyReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/register", bytes.NewReader(regBody))
	decoyReq.RemoteAddr = "127.0.0.1:40003"
	decoyRec := httptest.NewRecorder()
	svc.HandleRegister(decoyRec, decoyReq)
	if decoyRec.Code != http.StatusAccepted {
		t.Fatalf("已存在活跃邮箱注册应返回 202，实际=%d", decoyRec.Code)
	}
	var decoyResp struct {
		Next       string `json:"next"`
		WatchToken string `json:"watch_token"`
	}
	if err := json.Unmarshal(decoyRec.Body.Bytes(), &decoyResp); err != nil {
		t.Fatal(err)
	}
	if decoyResp.Next != "verify_email" || !isValidWatchToken(decoyResp.WatchToken) {
		t.Fatalf("decoy 响应外形应与正常注册完全一致: %+v", decoyResp)
	}
	decoyKey := verifyWatchKeyPrefix + crypto.SHA256Hex([]byte(decoyResp.WatchToken))
	watchKeysToClean = append(watchKeysToClean, decoyKey)

	decoyRaw, err := rdb.Get(ctx, decoyKey).Result()
	if err != nil {
		t.Fatalf("decoy watch key 应写入 Redis: %v", err)
	}
	var decoyPayload verifyWatchPayload
	if err := json.Unmarshal([]byte(decoyRaw), &decoyPayload); err != nil || !decoyPayload.Decoy || decoyPayload.State != "pending" {
		t.Fatalf("decoy payload 异常: %q err=%v", decoyRaw, err)
	}

	for i := 0; i < 2; i++ {
		dRec, dOut := checkStatus(decoyResp.WatchToken)
		if dRec.Code != http.StatusOK || dOut["status"] != "pending" {
			t.Fatalf("decoy watch_token 第 %d 次查询期望 200 pending，实际 code=%d body=%v", i+1, dRec.Code, dOut)
		}
		if len(dRec.Result().Cookies()) != 0 {
			t.Fatalf("decoy watch_token 绝不能下发任何 Cookie")
		}
	}
}
