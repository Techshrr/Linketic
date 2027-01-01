package main

import (
	"testing"
)

func TestCheckProductionRequiresCoreEnvVars(t *testing.T) {
	root := t.TempDir()
	makeFakeDockerRoot(t, root, true)

	base := map[string]string{
		"APP_ENV":              "production",
		"AUTH_MODE":            "live",
		"THREAT_MODE":          "webrisk",
		"BILLING_MODE":         "stripe",
		"DOMAIN_MODE":          "caddy",
		"MAIL_MODE":            "smtp",
		"FILESCAN_MODE":        "clamav",
		"SESSION_SECRET":       "S3curePr0dSessi0nK3yWithEnoughLength9876",
		"FIELD_ENCRYPTION_KEY": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		"ANALYTICS_DAILY_KEY":  "An4lyt1csD4ilyKeyWithEnoughLength98765432",
		"COOKIE_SECURE":        "true",
		"WEB_ORIGIN":           "https://www.acme.example",
		"APP_ORIGIN":           "https://app.acme.example",
		"STAFF_ORIGIN":         "https://admin.acme.example",
		"POSTGRES_DSN":         "postgres://user:pass@db.acme.example:5432/linketic_prod?sslmode=require",
		"REDIS_URL":            "redis://cache.acme.example:6379/0",
		"SHORT_HOST":           "s.acme.example",
	}

	getFrom := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}

	colOK := checkProduction(root, getFrom(base), "", true)
	if !colOK.Passed {
		t.Fatalf("完整生产配置应通过 checkProduction，阻断项=%+v", colOK.Blockers)
	}

	for _, missing := range []string{"POSTGRES_DSN", "REDIS_URL", "SHORT_HOST"} {
		copyEnv := make(map[string]string, len(base))
		for k, v := range base {
			if k != missing {
				copyEnv[k] = v
			}
		}
		col := checkProduction(root, getFrom(copyEnv), "", true)
		if col.Passed {
			t.Fatalf("缺少 %s 时 checkProduction 必须失败", missing)
		}
		wantCode := "MISSING_" + missing
		found := false
		for _, b := range col.Blockers {
			if b.Code == wantCode {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("缺少 %s 时应报 %s，实际阻断项=%+v", missing, wantCode, col.Blockers)
		}
	}
}
