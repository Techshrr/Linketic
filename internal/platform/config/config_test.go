package config

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestProductionGateRejectsFixturesAndEmptySecrets(t *testing.T) {
	cfg := Config{
		AppEnv:       "production",
		Region:       "global",
		WebOrigin:    "http://www.linketic.test",
		AppOrigin:    "http://app.linketic.test",
		StaffOrigin:  "http://admin.linketic.test",
		AuthMode:     "local_fixture",
		ThreatMode:   "fixture",
		BillingMode:  "fixture",
		DomainMode:   "fixture",
		MailMode:     "mailpit",
		CookieSecure: false,
	}
	err := cfg.Validate()
	if err == nil {
		t.Fatal("AT-004 失败：production 配置含 fixture/空密钥/不安全 Cookie 时必须拒绝")
	}
	msg := err.Error()
	for _, want := range []string{"AUTH_MODE", "THREAT_MODE", "BILLING_MODE", "DOMAIN_MODE", "MAIL_MODE", "FILESCAN_MODE", "SESSION_SECRET", "FIELD_ENCRYPTION_KEY", "ANALYTICS_DAILY_KEY", "COOKIE_SECURE", "https://"} {
		if !strings.Contains(msg, want) {
			t.Errorf("错误信息缺少 %s，实际=%s", want, msg)
		}
	}
}

func TestProductionGateRejectsShortSecretsAndFixtureFilescan(t *testing.T) {
	encKey := base64.StdEncoding.EncodeToString(make([]byte, 32))
	cfg := Config{
		AppEnv:             "production",
		Region:             "global",
		WebOrigin:          "https://www.linketic.example",
		AppOrigin:          "https://app.linketic.example",
		StaffOrigin:        "https://admin.linketic.example",
		AuthMode:           "oidc",
		ThreatMode:         "web_risk",
		BillingMode:        "stripe",
		DomainMode:         "cloudflare",
		MailMode:           "ses",
		FilescanMode:       "fixture",
		SessionSecret:      "short-secret",
		FieldEncryptionKey: encKey,
		AnalyticsDailyKey:  "short-daily-key",
		CookieSecure:       true,
	}
	err := cfg.Validate()
	if err == nil {
		t.Fatal("生产环境短密钥与 FILESCAN_MODE=fixture 必须被拒绝")
	}
	for _, want := range []string{"FILESCAN_MODE", "SESSION_SECRET", "ANALYTICS_DAILY_KEY"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("错误信息缺少 %s，实际=%s", want, err.Error())
		}
	}
}

func TestProductionGateAcceptsValidConfig(t *testing.T) {
	encKey := base64.StdEncoding.EncodeToString(make([]byte, 32))
	cfg := Config{
		AppEnv:             "production",
		Region:             "global",
		WebOrigin:          "https://www.linketic.example",
		AppOrigin:          "https://app.linketic.example",
		StaffOrigin:        "https://admin.linketic.example",
		AuthMode:           "oidc",
		ThreatMode:         "web_risk",
		BillingMode:        "stripe",
		DomainMode:         "cloudflare",
		MailMode:           "ses",
		FilescanMode:       "clamav",
		SessionSecret:      "unit-test-session-secret-placeholder-not-real",
		FieldEncryptionKey: encKey,
		AnalyticsDailyKey:  "unit-test-analytics-key-placeholder-not-real",
		CookieSecure:       true,
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("合法 production 配置应通过校验，实际=%v", err)
	}
}
