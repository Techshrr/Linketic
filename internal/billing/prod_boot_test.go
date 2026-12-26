package billing

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestProductionBootWithoutOptionalStripeSecretsFailsClosed(t *testing.T) {
	keyBytes := make([]byte, 32)
	if _, err := rand.Read(keyBytes); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:             "production",
		Region:             "global",
		WebOrigin:          "https://www.example.com",
		AppOrigin:          "https://app.example.com",
		StaffOrigin:        "https://admin.example.com",
		AuthMode:           "live",
		ThreatMode:         "webrisk",
		BillingMode:        "stripe",
		DomainMode:         "caddy",
		MailMode:           "smtp",
		FilescanMode:       "clamav",
		SessionSecret:      "unit-test-session-secret-0123456789abcdef",
		FieldEncryptionKey: hex.EncodeToString(keyBytes),
		AnalyticsDailyKey:  "unit-test-analytics-key-0123456789abcdef",
		CookieSecure:       true,
		// 故意留空所有可选第三方凭证
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("合法 production 基础配置应通过门禁校验: %v", err)
	}
	svc, err := NewService(nil, cfg)
	if err != nil {
		t.Fatalf("未填写可选 Stripe 凭证时 NewService 应安全启动（fail-closed）: %v", err)
	}
	if svc.Stripe != nil || svc.WebhookSecret != "" {
		t.Fatalf("未配置凭证时 Stripe 必须为 nil 且 WebhookSecret 为空")
	}

	req := httptest.NewRequest(http.MethodPost, "/callbacks/stripe", nil)
	req.Header.Set("Stripe-Signature", "t=1700000000,v1=deadbeef")
	rec := httptest.NewRecorder()
	svc.HandleStripeCallback(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("空 WebhookSecret 时 /callbacks/stripe 必须返 401 fail-closed，实际 %d", rec.Code)
	}
}
