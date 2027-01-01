package oauth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestGoogleAccessTokenRejectedWhenNonceRequired(t *testing.T) {
	p, err := NewLiveProvider(LiveConfig{
		GoogleClientID: "cid.apps.googleusercontent.com",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.VerifyGoogle(context.Background(), "ya29.fake-token", "expected-nonce"); err == nil {
		t.Fatal("带 expectedNonce 时应拒绝无 nonce access_token")
	}
	if _, err := p.VerifyGoogle(context.Background(), "access_token:fake-token", "expected-nonce"); err == nil {
		t.Fatal("带 expectedNonce 时应拒绝 access_token: 前缀")
	}
}

func TestGoogleJWKSValidationAndRefreshCooldown(t *testing.T) {
	var hits atomic.Int32
	weakKey, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	strongKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "max-age=3600")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]string{
				{
					"kty": "RSA", "kid": "weak", "use": "sig", "alg": "RS256",
					"n": base64.RawURLEncoding.EncodeToString(weakKey.N.Bytes()),
					"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(weakKey.E)).Bytes()),
				},
				{
					"kty": "RSA", "kid": "enc-only", "use": "enc", "alg": "RS256",
					"n": base64.RawURLEncoding.EncodeToString(strongKey.N.Bytes()),
					"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(strongKey.E)).Bytes()),
				},
				{
					"kty": "RSA", "kid": "bad-alg", "use": "sig", "alg": "RS384",
					"n": base64.RawURLEncoding.EncodeToString(strongKey.N.Bytes()),
					"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(strongKey.E)).Bytes()),
				},
				{
					"kty": "RSA", "kid": "good", "use": "sig", "alg": "RS256",
					"n": base64.RawURLEncoding.EncodeToString(strongKey.N.Bytes()),
					"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(strongKey.E)).Bytes()),
				},
			},
		})
	}))
	defer srv.Close()

	p, err := NewLiveProvider(LiveConfig{
		GoogleClientID: "cid.apps.googleusercontent.com",
		GoogleJWKSURL:  srv.URL,
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.getGooglePublicKey(context.Background(), "good"); err != nil {
		t.Fatalf("合法 2048-bit RS256 sig 公钥应可用: %v", err)
	}
	for _, rejected := range []string{"weak", "enc-only", "bad-alg", "unknown-1", "unknown-2"} {
		_, err := p.getGooglePublicKey(context.Background(), rejected)
		if err == nil {
			t.Errorf("kid=%s 应被拒绝", rejected)
		}
		if strings.HasPrefix(rejected, "unknown-") && !strings.Contains(err.Error(), "冷却") {
			t.Errorf("未知 kid=%s 应命中冷却保护，实际=%v", rejected, err)
		}
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("冷却期内仅应请求 JWKS 1 次，实际=%d", got)
	}
}
