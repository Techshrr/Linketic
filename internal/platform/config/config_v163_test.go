package config

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"
)

func testHex32() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func TestConfigDockerDefaultsToProduction(t *testing.T) {
	t.Setenv("LINKETIC_DEPLOY_MODE", "docker")
	t.Setenv("APP_ENV", "")
	_, err := Load()
	if err == nil || !strings.Contains(err.Error(), "生产环境") {
		t.Fatalf("docker 未显式设置 APP_ENV 时应默认 production 并拒绝不安全默认，实际 err=%v", err)
	}
	t.Setenv("APP_ENV", "development")
	cfg, err := Load()
	if err != nil || cfg.AppEnv != "development" {
		t.Fatalf("显式 APP_ENV=development 应不受影响，got=%s err=%v", cfg.AppEnv, err)
	}
}

func TestConfigProductionRejectsLocalTestHostsAndEmails(t *testing.T) {
	base := Config{
		AppEnv:             "production",
		Region:             "global",
		WebOrigin:          "https://www.mybrand.cn",
		AppOrigin:          "https://app.mybrand.cn",
		StaffOrigin:        "https://admin.mybrand.cn",
		ShortHost:          "s.mybrand.cn",
		FileHost:           "f.mybrand.cn",
		SaaSTarget:         "edge.mybrand.cn",
		AuthMode:           "live",
		ThreatMode:         "webrisk",
		BillingMode:        "stripe",
		DomainMode:         "caddy",
		MailMode:           "smtp",
		FilescanMode:       "clamav",
		MailFrom:           "noreply@mybrand.cn",
		SupportEmail:       "support@mybrand.cn",
		AbuseEmail:         "abuse@mybrand.cn",
		SessionSecret:      strings.Repeat("s", 40),
		FieldEncryptionKey: testHex32(),
		AnalyticsDailyKey:  strings.Repeat("a", 40),
		CookieSecure:       true,
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("合规生产配置应通过校验: %v", err)
	}
	for _, bad := range []string{"https://www.linketic.test", "https://localhost", "https://127.0.0.1", "https://[::1]", "https://0.0.0.0"} {
		c := base
		c.WebOrigin = bad
		if err := c.Validate(); err == nil {
			t.Errorf("生产 WEB_ORIGIN=%s 应被拒绝", bad)
		}
	}
	for _, bad := range []string{"s.gojet.test", "localhost", "sub.localhost", "127.0.0.1", "::1", "0.0.0.0"} {
		c := base
		c.ShortHost = bad
		if err := c.Validate(); err == nil {
			t.Errorf("生产 SHORT_HOST=%s 应被拒绝", bad)
		}
	}
	c := base
	c.MailFrom = "noreply@linketic.test"
	if err := c.Validate(); err == nil {
		t.Error("生产 MAIL_FROM 使用 .test 占位域应被拒绝")
	}
	c = base
	c.SupportEmail = "support@linketic.test"
	if err := c.Validate(); err == nil {
		t.Error("生产 SUPPORT_EMAIL 使用 .test 占位域应被拒绝")
	}
	c = base
	c.AbuseEmail = "abuse@linketic.test"
	if err := c.Validate(); err == nil {
		t.Error("生产 ABUSE_EMAIL 使用 .test 占位域应被拒绝")
	}
}
