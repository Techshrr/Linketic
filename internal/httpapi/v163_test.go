package httpapi

import (
	"testing"
)

func TestNormalizeOriginAndSensitiveReplayPaths(t *testing.T) {
	if got := normalizeOrigin("https://app.mybrand.cn:443/"); got != "https://app.mybrand.cn" {
		t.Fatalf("normalizeOrigin 应剥离 :443，实际=%s", got)
	}
	if got := normalizeOrigin("http://app.mybrand.cn:80/"); got != "http://app.mybrand.cn" {
		t.Fatalf("normalizeOrigin 应剥离 :80，实际=%s", got)
	}
	for _, op := range []string{"POST /api/v1/workspaces/1/checkout", "PUT /api/v1/staff/settings/payments"} {
		if !isSensitiveReplayOperation(op) {
			t.Errorf("isSensitiveReplayOperation(%q) 应为 true", op)
		}
	}
}
