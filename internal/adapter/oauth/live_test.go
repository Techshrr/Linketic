package oauth

import (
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
	"strings"
	"testing"
	"time"
)

func signTestJWT(t *testing.T, priv *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdr, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": kid})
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

func TestLiveProviderGoogleVerifyAndGitHubExchange(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	const kid = "test-kid-1"
	const googleClientID = "test-google-client.apps.googleusercontent.com"

	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]string{{
				"kty": "RSA",
				"kid": kid,
				"use": "sig",
				"alg": "RS256",
				"n":   base64.RawURLEncoding.EncodeToString(priv.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.E)).Bytes()),
			}},
		})
	}))
	defer jwksSrv.Close()

	var ghEmailMode string
	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login/oauth/access_token":
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "gho_test_token"})
		case "/user":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 123456, "login": "octocat", "name": "Octo"})
		case "/user/emails":
			if ghEmailMode == "noreply" {
				_ = json.NewEncoder(w).Encode([]map[string]any{
					{"email": "123456+octocat@users.noreply.github.com", "primary": true, "verified": true},
				})
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"email": "octo@example.org", "primary": true, "verified": true},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ghSrv.Close()

	lp, err := NewLiveProvider(LiveConfig{
		GoogleClientID:     googleClientID,
		GoogleJWKSURL:      jwksSrv.URL,
		GitHubClientID:     "gh-client-id",
		GitHubClientSecret: "gh-secret",
		GitHubRedirectURL:  "https://app.example.org/auth/github/callback",
		GitHubTokenURL:     ghSrv.URL + "/login/oauth/access_token",
		GitHubAPIBaseURL:   ghSrv.URL,
		HTTPClient:         ghSrv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if lp.Mode() != "live" {
		t.Fatalf("期望 Mode=live，实际 %q", lp.Mode())
	}

	// BuildAuthURL + PKCE S256 挑战值校验
	verifier := "pkce-verifier-sample-1234567890"
	challenge := PKCEChallengeS256(verifier)
	if challenge == verifier || len(challenge) != 43 {
		t.Fatalf("PKCEChallengeS256 输出异常: %q", challenge)
	}
	authURL, err := lp.BuildAuthURL("github", "st123", "", challenge)
	if err != nil || !strings.Contains(authURL, "client_id=gh-client-id") || !strings.Contains(authURL, "code_challenge="+challenge) || !strings.Contains(authURL, "code_challenge_method=S256") {
		t.Fatalf("BuildAuthURL 异常: url=%q err=%v", authURL, err)
	}

	ctx := context.Background()
	now := time.Now().UTC()

	// 1. 合法 gmail JWT
	tok := signTestJWT(t, priv, kid, map[string]any{
		"iss":            "https://accounts.google.com",
		"aud":            googleClientID,
		"sub":            "g-sub-1",
		"email":          "alice@gmail.com",
		"email_verified": true,
		"nonce":          "nonce-ok",
		"name":           "Alice",
		"exp":            now.Add(10 * time.Minute).Unix(),
		"nbf":            now.Add(-1 * time.Minute).Unix(),
	})
	id, err := lp.VerifyGoogle(ctx, tok, "nonce-ok")
	if err != nil || id.Subject != "g-sub-1" || !id.AuthoritativeEmail {
		t.Fatalf("合法 Google JWT 验证失败: id=%+v err=%v", id, err)
	}

	// 2. 非 gmail 托管域 AuthoritativeEmail=false
	tokCorp := signTestJWT(t, priv, kid, map[string]any{
		"iss": "accounts.google.com", "aud": googleClientID, "sub": "g-sub-2",
		"email": "bob@corp.example", "email_verified": true, "exp": now.Add(5 * time.Minute).Unix(),
	})
	idCorp, err := lp.VerifyGoogle(ctx, tokCorp, "")
	if err != nil || idCorp.AuthoritativeEmail {
		t.Fatalf("非 gmail 域名应置 AuthoritativeEmail=false: id=%+v err=%v", idCorp, err)
	}

	// 3. 错误 nonce / 错误 aud / 过期 均必须拒绝
	if _, err := lp.VerifyGoogle(ctx, tok, "wrong-nonce"); err == nil {
		t.Fatal("错误 nonce 必须拒绝")
	}
	tokBadAud := signTestJWT(t, priv, kid, map[string]any{
		"iss": "https://accounts.google.com", "aud": "other-client", "sub": "g-sub-3",
		"exp": now.Add(5 * time.Minute).Unix(),
	})
	if _, err := lp.VerifyGoogle(ctx, tokBadAud, ""); err == nil {
		t.Fatal("错误 aud 必须拒绝")
	}
	tokExp := signTestJWT(t, priv, kid, map[string]any{
		"iss": "https://accounts.google.com", "aud": googleClientID, "sub": "g-sub-4",
		"exp": now.Add(-5 * time.Minute).Unix(),
	})
	if _, err := lp.VerifyGoogle(ctx, tokExp, ""); err == nil {
		t.Fatal("过期 JWT 必须拒绝")
	}

	// 4. GitHub 正常邮箱
	ghID, err := lp.ExchangeGitHub(ctx, "code-1", "verifier-1")
	if err != nil || ghID.Subject != "123456" || ghID.Email != "octo@example.org" || !ghID.AuthoritativeEmail {
		t.Fatalf("GitHub 正常交换失败: id=%+v err=%v", ghID, err)
	}

	// 5. GitHub noreply -> supply_email (Email="", AuthoritativeEmail=false)
	ghEmailMode = "noreply"
	ghNo, err := lp.ExchangeGitHub(ctx, "code-2", "verifier-2")
	if err != nil || ghNo.Email != "" || ghNo.AuthoritativeEmail {
		t.Fatalf("GitHub noreply 必须触发 supply_email: id=%+v err=%v", ghNo, err)
	}
}
