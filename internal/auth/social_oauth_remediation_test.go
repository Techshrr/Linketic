package auth

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	lkcrypto "github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/secrets"
)

func openAuthTestService(t *testing.T, provider oauth.Provider) (*Service, *pgxpool.Pool) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 OAuth 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev-secrets.json", "test", time.Now().UTC().Format(time.RFC3339), nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		BrandName:          "Linketic",
		WebOrigin:          "http://127.0.0.1:4321",
		AppOrigin:          "http://127.0.0.1:5173",
		StaffOrigin:        "http://127.0.0.1:5174",
		ShortHost:          "s.gojet.test",
		FileHost:           "f.content.test",
		AuthMode:           "live",
		SessionSecret:      ds.SessionSecret,
		FieldEncryptionKey: ds.FieldEncryptionKey,
		AnalyticsDailyKey:  ds.AnalyticsDailyKey,
	}
	svc, err := NewService(pool, cfg, provider)
	if err != nil {
		t.Fatal(err)
	}
	return svc, pool
}

func makeSignedGoogleJWT(t *testing.T, priv *rsa.PrivateKey, kid, aud, sub, email, nonce string, exp time.Time) string {
	t.Helper()
	hdr, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": kid})
	claims := map[string]any{
		"iss":            "https://accounts.google.com",
		"aud":            aud,
		"sub":            sub,
		"email":          email,
		"email_verified": true,
		"name":           "OAuth测试用户",
		"exp":            exp.Unix(),
		"nbf":            time.Now().UTC().Add(-1 * time.Minute).Unix(),
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	pld, _ := json.Marshal(claims)
	h := base64.RawURLEncoding.EncodeToString(hdr)
	p := base64.RawURLEncoding.EncodeToString(pld)
	sum := sha256.Sum256([]byte(h + "." + p))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return h + "." + p + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func doJSONReq(t *testing.T, handler http.HandlerFunc, method, path string, body any, cookies []*http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	handler(rec, req)
	return rec
}

func TestP0_02_GitHubPKCE_S256_EndToEnd(t *testing.T) {
	var capturedChallenge, capturedMethod, capturedState string
	var tokenExchangeOK bool
	sfx := strings.ReplaceAll(id.NewV7().String(), "-", "")[20:]
	ghEmail := "pkce-" + sfx + "@example.org"
	ghSub := "778899"

	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login/oauth/access_token":
			_ = r.ParseForm()
			verifier := r.PostForm.Get("code_verifier")
			if verifier == "" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "missing_code_verifier"})
				return
			}
			// 严格校验 PKCE S256 关系：challenge 必须等于 BASE64URL(SHA256(verifier)) 且不得等于明文 verifier
			sum := sha256.Sum256([]byte(verifier))
			wantChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			if capturedMethod != "S256" || capturedChallenge == verifier || capturedChallenge != wantChallenge {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]string{
					"error":             "invalid_pkce_challenge",
					"captured_method":   capturedMethod,
					"captured_equals_v": map[bool]string{true: "true", false: "false"}[capturedChallenge == verifier],
				})
				return
			}
			tokenExchangeOK = true
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "tok_pkce_ok"})
		case "/user":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 778899, "login": "pkceuser", "name": "PKCE 测试"})
		case "/user/emails":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"email": ghEmail, "primary": true, "verified": true},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ghSrv.Close()

	lp, err := oauth.NewLiveProvider(oauth.LiveConfig{
		GitHubClientID:     "gh-cid-test",
		GitHubClientSecret: "gh-sec-test",
		GitHubRedirectURL:  "http://127.0.0.1:5173/auth/github/callback",
		GitHubTokenURL:     ghSrv.URL + "/login/oauth/access_token",
		GitHubAPIBaseURL:   ghSrv.URL,
		HTTPClient:         ghSrv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	svc, pool := openAuthTestService(t, lp)
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM auth_transactions WHERE provider='github'`)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic='mail.send' AND payload->>'vars' LIKE $1`, "%"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN (SELECT user_id FROM identities WHERE provider='github' AND subject=$1)`, ghSub)
	})

	// 1. 发起 GitHub 事务
	recStart := doJSONReq(t, svc.HandleStartSocial, http.MethodPost, "/api/v1/auth/social/start", map[string]any{
		"provider":    "github",
		"intent":      "login",
		"return_path": "/account/security",
	}, nil)
	if recStart.Code != http.StatusOK {
		t.Fatalf("StartSocial 失败: %d %s", recStart.Code, recStart.Body.String())
	}
	preCookies := recStart.Result().Cookies()
	var startResp struct {
		Transaction string `json:"transaction"`
		Nonce       string `json:"nonce"`
		AuthURL     string `json:"authorization_url"`
	}
	_ = json.Unmarshal(recStart.Body.Bytes(), &startResp)
	parsedURL, err := url.Parse(startResp.AuthURL)
	if err != nil {
		t.Fatalf("授权地址无效: %q %v", startResp.AuthURL, err)
	}
	capturedChallenge = parsedURL.Query().Get("code_challenge")
	capturedMethod = parsedURL.Query().Get("code_challenge_method")
	capturedState = parsedURL.Query().Get("state")
	if capturedMethod != "S256" || capturedChallenge == "" {
		t.Fatalf("授权地址缺少 S256 PKCE 参数: %s", startResp.AuthURL)
	}

	// 2. 回调换令牌：替身严格校验 S256 challenge == BASE64URL(SHA256(verifier))
	recEx := doJSONReq(t, svc.HandleGithubExchange, http.MethodPost, "/api/v1/auth/github/exchange", map[string]any{
		"code":  "code-abc",
		"state": capturedState,
	}, preCookies)
	if recEx.Code != http.StatusOK || !tokenExchangeOK {
		t.Fatalf("GitHub PKCE S256 交换失败: code=%d ok=%v body=%s", recEx.Code, tokenExchangeOK, recEx.Body.String())
	}
	// 3. 重放 state 必须被拒绝 (410)
	recReplay := doJSONReq(t, svc.HandleGithubExchange, http.MethodPost, "/api/v1/auth/github/exchange", map[string]any{
		"code":  "code-abc",
		"state": capturedState,
	}, preCookies)
	if recReplay.Code != http.StatusGone {
		t.Fatalf("重放 GitHub state 应返 410，实际 %d", recReplay.Code)
	}
}

func TestP0_01_GoogleTransactionNonceAndLinkAudit(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	const kid = "g-kid-remed"
	const gClientID = "remed-client.apps.googleusercontent.com"
	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]string{{
				"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
				"n": base64.RawURLEncoding.EncodeToString(priv.N.Bytes()),
				"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.E)).Bytes()),
			}},
		})
	}))
	defer jwksSrv.Close()

	lp, err := oauth.NewLiveProvider(oauth.LiveConfig{
		GoogleClientID: gClientID,
		GoogleJWKSURL:  jwksSrv.URL,
		HTTPClient:     jwksSrv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	svc, pool := openAuthTestService(t, lp)
	sfx := strings.ReplaceAll(id.NewV7().String(), "-", "")[20:]
	gSub := "g-remed-" + sfx
	gEmail := "g-" + sfx + "@gmail.com"
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM auth_transactions WHERE provider='google'`)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN (SELECT user_id FROM identities WHERE provider='google' AND subject=$1)`, gSub)
	})

	// 1. 发起 Google 登录事务，拿到 nonce 与 transaction；live 下不应返回误导性 authorization_url
	recStart := doJSONReq(t, svc.HandleStartSocial, http.MethodPost, "/api/v1/auth/social/start", map[string]any{
		"provider":    "google",
		"intent":      "login",
		"return_path": "/",
	}, nil)
	if recStart.Code != http.StatusOK {
		t.Fatalf("Google StartSocial 失败: %d %s", recStart.Code, recStart.Body.String())
	}
	preCookies := recStart.Result().Cookies()
	var s1 struct {
		Transaction string `json:"transaction"`
		Nonce       string `json:"nonce"`
		AuthURL     string `json:"authorization_url"`
		ExpiresIn   int    `json:"expires_in"`
	}
	_ = json.Unmarshal(recStart.Body.Bytes(), &s1)
	if s1.Transaction == "" || s1.Nonce == "" {
		t.Fatalf("缺少 transaction/nonce: %+v", s1)
	}
	if s1.AuthURL != "" {
		t.Fatalf("live 模式下 Google GIS 事务不应返回授权码 authorization_url，实际 %q", s1.AuthURL)
	}
	if s1.ExpiresIn <= 0 {
		t.Fatalf("Google StartSocial 应返回正整数 expires_in，实际 %d", s1.ExpiresIn)
	}

	// 2. 无 nonce 或错误 nonce 的 JWT 必须拒绝 (401)
	badJWT := makeSignedGoogleJWT(t, priv, kid, gClientID, gSub, gEmail, "", time.Now().UTC().Add(5*time.Minute))
	recBad := doJSONReq(t, svc.HandleGoogleCredential, http.MethodPost, "/api/v1/auth/google/credential", map[string]any{
		"transaction": s1.Transaction,
		"credential":  badJWT,
		"entry":       "button",
	}, preCookies)
	if recBad.Code != http.StatusUnauthorized {
		t.Fatalf("缺 nonce 的 Google JWT 必须返 401，实际 %d %s", recBad.Code, recBad.Body.String())
	}

	// 3. 新建事务 + 匹配 nonce 的 JWT -> 返回 consent 挑战
	recStart2 := doJSONReq(t, svc.HandleStartSocial, http.MethodPost, "/api/v1/auth/social/start", map[string]any{
		"provider":    "google",
		"intent":      "login",
		"return_path": "/",
	}, preCookies)
	var s2 struct {
		Transaction string `json:"transaction"`
		Nonce       string `json:"nonce"`
	}
	_ = json.Unmarshal(recStart2.Body.Bytes(), &s2)
	okJWT := makeSignedGoogleJWT(t, priv, kid, gClientID, gSub, gEmail, s2.Nonce, time.Now().UTC().Add(5*time.Minute))
	recOK := doJSONReq(t, svc.HandleGoogleCredential, http.MethodPost, "/api/v1/auth/google/credential", map[string]any{
		"transaction": s2.Transaction,
		"credential":  okJWT,
		"entry":       "onetap",
	}, preCookies)
	if recOK.Code != http.StatusOK || !strings.Contains(recOK.Body.String(), `"next":"consent"`) {
		t.Fatalf("匹配 nonce 的 Google One Tap 应返 consent: %d %s", recOK.Code, recOK.Body.String())
	}
	// 4. 重复提交同一 transaction -> 410
	recDup := doJSONReq(t, svc.HandleGoogleCredential, http.MethodPost, "/api/v1/auth/google/credential", map[string]any{
		"transaction": s2.Transaction,
		"credential":  okJWT,
		"entry":       "onetap",
	}, preCookies)
	if recDup.Code != http.StatusGone {
		t.Fatalf("重放 Google transaction 应返 410，实际 %d", recDup.Code)
	}
}

func TestSocialReauthCrossSessionRejected(t *testing.T) {
	svc, pool := openAuthTestService(t, nil)
	ctx := context.Background()
	uID, sessA, sessB := id.NewV7(), id.NewV7(), id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM action_tokens WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state, auth_epoch) VALUES ($1, '社交再验证用户', 'active', 1)`, uID); err != nil {
		t.Fatal(err)
	}
	_, digA, err := lkcrypto.RandomToken(32)
	if err != nil {
		t.Fatal(err)
	}
	_, digB, err := lkcrypto.RandomToken(32)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at)
		VALUES ($1, $3, $4, 1, 'SessA', now() + interval '1 hour'),
		       ($2, $3, $5, 1, 'SessB', now() + interval '1 hour')
	`, sessA, sessB, uID, digA, digB); err != nil {
		t.Fatal(err)
	}
	rawProof, proofDigest, err := lkcrypto.RandomToken(32)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
		VALUES ($1, 'social_reauth', $2, $3, $4, now() + interval '5 minutes')
	`, id.NewV7(), proofDigest, uID, sessA); err != nil {
		t.Fatal(err)
	}

	callStepUp := func(sessID uuid.UUID) *httptest.ResponseRecorder {
		body, _ := json.Marshal(StepUpInput{Method: "social", Proof: rawProof})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/step-up", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uID, SessionID: sessID}))
		rec := httptest.NewRecorder()
		svc.HandleStepUp(rec, req)
		return rec
	}

	// 同用户会话 B 不得消费会话 A 签发的 social_reauth proof
	if recB := callStepUp(sessB); recB.Code != http.StatusUnauthorized {
		t.Fatalf("跨会话消费 social_reauth proof 应返 401，实际 %d %s", recB.Code, recB.Body.String())
	}
	// 会话 A 仍可正常消费一次，重放须返 401
	if recA := callStepUp(sessA); recA.Code != http.StatusOK {
		t.Fatalf("原签发会话 A 消费 social_reauth proof 应返 200，实际 %d %s", recA.Code, recA.Body.String())
	}
	if recDup := callStepUp(sessA); recDup.Code != http.StatusUnauthorized {
		t.Fatalf("重放 social_reauth proof 应返 401，实际 %d %s", recDup.Code, recDup.Body.String())
	}
}
