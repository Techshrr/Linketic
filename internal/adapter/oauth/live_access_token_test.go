package oauth

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestVerifyGoogleAccessTokenDualChannel(t *testing.T) {
	const clientID = "test-google-client.apps.googleusercontent.com"

	var tiAud string
	var tiExp int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/tokeninfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"aud": tiAud,
				"exp": fmt.Sprintf("%d", tiExp),
				"sub": "10987654321",
			})
		case "/userinfo":
			if r.Header.Get("Authorization") != "Bearer ya29.valid-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sub":            "10987654321",
				"email":          "User@Gmail.com",
				"email_verified": true,
				"name":           "测试用户",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	p, err := NewLiveProvider(LiveConfig{
		GoogleClientID:     clientID,
		GoogleTokenInfoURL: srv.URL + "/tokeninfo",
		GoogleUserInfoURL:  srv.URL + "/userinfo",
		HTTPClient:         srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 正常 ya29. access_token 校验通过
	tiAud = clientID
	tiExp = time.Now().Add(30 * time.Minute).Unix()
	ident, err := p.VerifyGoogle(context.Background(), "ya29.valid-token", "")
	if err != nil {
		t.Fatalf("合法 access_token 应通过: %v", err)
	}
	if ident.Subject != "10987654321" || ident.Email != "user@gmail.com" || !ident.EmailVerified || !ident.AuthoritativeEmail {
		t.Fatalf("身份字段异常: %+v", ident)
	}

	// 2. access_token: 前缀同样生效
	ident2, err := p.VerifyGoogle(context.Background(), "access_token:ya29.valid-token", "")
	if err != nil || ident2.Subject != "10987654321" {
		t.Fatalf("access_token: 前缀应通过: %+v err=%v", ident2, err)
	}

	// 3. aud 不匹配必须拒绝
	tiAud = "evil-client.apps.googleusercontent.com"
	if _, err := p.VerifyGoogle(context.Background(), "ya29.valid-token", ""); err == nil {
		t.Fatal("aud 不匹配必须拒绝")
	}

	// 4. 过期 token 必须拒绝
	tiAud = clientID
	tiExp = time.Now().Add(-5 * time.Minute).Unix()
	if _, err := p.VerifyGoogle(context.Background(), "ya29.valid-token", ""); err == nil {
		t.Fatal("过期 access_token 必须拒绝")
	}
}
