package config

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"
)

func testHexKey32(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func TestDockerMinimalEnvDefaultsPassLoad(t *testing.T) {
	t.Setenv("LINKETIC_DEPLOY_MODE", "docker")
	t.Setenv("APP_ENV", "")
	t.Setenv("REGION", "global")
	t.Setenv("BRAND_NAME", "Acme")
	t.Setenv("WEB_ORIGIN", "https://www.acme-links.com")
	t.Setenv("APP_ORIGIN", "https://app.acme-links.com")
	t.Setenv("STAFF_ORIGIN", "https://admin.acme-links.com")
	t.Setenv("SHORT_HOST", "s.acme-links.com")
	t.Setenv("FILE_HOST", "f.acme-links.com")
	t.Setenv("SAAS_TARGET", "")
	t.Setenv("MAIL_MODE", "")
	t.Setenv("AUTH_MODE", "")
	t.Setenv("THREAT_MODE", "")
	t.Setenv("FILESCAN_MODE", "")
	t.Setenv("BILLING_MODE", "")
	t.Setenv("DOMAIN_MODE", "")
	t.Setenv("MAIL_FROM", "")
	t.Setenv("SUPPORT_EMAIL", "")
	t.Setenv("ABUSE_EMAIL", "")
	t.Setenv("COOKIE_SECURE", "true")
	t.Setenv("SESSION_SECRET", strings.Repeat("s", 40))
	t.Setenv("FIELD_ENCRYPTION_KEY", testHexKey32(t))
	t.Setenv("ANALYTICS_DAILY_KEY", strings.Repeat("a", 40))

	cfg, err := Load()
	if err != nil {
		t.Fatalf("老 v1.2.x/最小 v1.6.0 Docker .env 应通过 config.Load(): %v", err)
	}
	if cfg.AppEnv != "production" || cfg.MailMode != "smtp" || cfg.AuthMode != "live" ||
		cfg.ThreatMode != "webrisk" || cfg.FilescanMode != "clamav" || cfg.BillingMode != "stripe" ||
		cfg.DomainMode != "caddy" || cfg.SaaSTarget != "s.acme-links.com" {
		t.Fatalf("Docker 默认模式补齐不符合预期: %+v", cfg)
	}
	if strings.Contains(cfg.MailFrom+cfg.SupportEmail+cfg.AbuseEmail, ".test") {
		t.Fatalf("生产/Docker 邮件默认不得包含 .test: from=%q support=%q abuse=%q", cfg.MailFrom, cfg.SupportEmail, cfg.AbuseEmail)
	}
}

func TestConfigValidateProductionHardening(t *testing.T) {
	base := Config{
		AppEnv:             "production",
		Region:             "global",
		WebOrigin:          "https://www.acme.com",
		AppOrigin:          "https://app.acme.com",
		StaffOrigin:        "https://admin.acme.com",
		ShortHost:          "s.acme.com",
		FileHost:           "f.acme.com",
		SaaSTarget:         "cname.acme.com",
		MailMode:           "smtp",
		AuthMode:           "live",
		ThreatMode:         "webrisk",
		FilescanMode:       "clamav",
		BillingMode:        "stripe",
		DomainMode:         "caddy",
		SessionSecret:      strings.Repeat("s", 40),
		FieldEncryptionKey: testHexKey32(t),
		AnalyticsDailyKey:  strings.Repeat("a", 40),
		CookieSecure:       true,
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("合法生产配置不应失败: %v", err)
	}

	cases := []struct {
		name string
		mut  func(*Config)
	}{
		{"mail_from_localhost", func(c *Config) { c.MailFrom = "noreply@localhost" }},
		{"mail_from_example", func(c *Config) { c.MailFrom = "noreply@example.com" }},
		{"short_host_ip", func(c *Config) { c.ShortHost = "1.2.3.4" }},
		{"file_host_colon", func(c *Config) { c.FileHost = "f.acme.com:8443" }},
		{"saas_target_single_label", func(c *Config) { c.SaaSTarget = "edge" }},
		{"smtp_host_localhost", func(c *Config) { c.SMTPHost = "localhost" }},
		{"google_jwks_http", func(c *Config) { c.GoogleJWKSURL = "http://www.googleapis.com/oauth2/v3/certs" }},
		{"github_redirect_http", func(c *Config) { c.GitHubRedirectURL = "http://app.acme.com/auth/github/callback" }},
		{"ses_endpoint_test", func(c *Config) { c.SESEndpointURL = "https://ses.local.test" }},
	}
	for _, tc := range cases {
		c := base
		tc.mut(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s 应被 Validate 拦截", tc.name)
		}
	}

	t.Setenv("API_ORIGIN", "http://api.acme.com")
	if err := base.Validate(); err == nil {
		t.Error("非 HTTPS API_ORIGIN 应被 Validate 拦截")
	}
}
