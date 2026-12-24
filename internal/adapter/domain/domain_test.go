package domain

import (
	"context"
	"testing"
)

func TestFixtureProviderProductionDenied(t *testing.T) {
	if _, err := NewFixtureProvider("production"); err == nil {
		t.Fatal("生产环境必须拒绝 NewFixtureProvider")
	}
	if _, err := NewProvider("production", "fixture"); err == nil {
		t.Fatal("生产环境必须拒绝 fixture 域名适配器")
	}
	if _, err := NewProvider("production", ""); err == nil {
		t.Fatal("生产环境必须拒绝空域名适配器模式")
	}
}

func TestFixtureProviderDeterministicScenarios(t *testing.T) {
	p, err := NewFixtureProvider("test")
	if err != nil {
		t.Fatalf("构造 FixtureProvider 失败: %v", err)
	}
	ctx := context.Background()

	cases := []struct {
		name      string
		hostname  string
		record    string
		attempt   int
		wantState string
		wantCode  string
		wantRetry bool
	}{
		{"正常通过", "go.brand.test", "lk-txt-123", 0, "active", "", false},
		{"TXT不符", "badtxt.brand.test", "lk-txt-123", 0, "failed", "txt_mismatch", true},
		{"TXT不符连字符", "go-badtxt.brand.test", "lk-txt-123", 0, "failed", "txt_mismatch", true},
		{"CNAME冲突", "cname.brand.test", "lk-txt-123", 0, "failed", "cname_conflict", true},
		{"CAA限制", "caa.brand.test", "lk-txt-123", 0, "failed", "caa_restricted", true},
		{"证书签发失败", "sslfail.brand.test", "lk-txt-123", 0, "failed", "cert_issuance_failed", true},
		{"重试首次失败", "retry.brand.test", "lk-txt-123", 0, "failed", "issuing_timeout", true},
		{"重试前缀连字符首次失败", "retry-0195.brand.test", "lk-txt-123", 0, "failed", "issuing_timeout", true},
		{"重试第二次通过", "retry.brand.test", "lk-txt-123", 1, "active", "", false},
		{"缺少TXT", "go.brand.test", "", 0, "failed", "txt_missing", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := p.VerifyAndIssue(ctx, VerifyRequest{
				DomainID:        "01950000-0000-7000-8000-000000000001",
				Hostname:        tc.hostname,
				OwnershipRecord: tc.record,
				TargetCNAME:     "cname.edge.test",
				Attempt:         tc.attempt,
			})
			if err != nil {
				t.Fatalf("意外错误: %v", err)
			}
			if res.State != tc.wantState {
				t.Fatalf("State 期望 %q，实际 %q", tc.wantState, res.State)
			}
			if res.ReasonCode != tc.wantCode {
				t.Fatalf("ReasonCode 期望 %q，实际 %q", tc.wantCode, res.ReasonCode)
			}
			if res.Retryable != tc.wantRetry {
				t.Fatalf("Retryable 期望 %v，实际 %v", tc.wantRetry, res.Retryable)
			}
			if res.State == "active" && (res.ProviderRef == "" || res.ValidUntil == nil) {
				t.Fatal("active 结果必须返回 ProviderRef 与 ValidUntil")
			}
		})
	}

	det, err := p.Detach(ctx, DetachRequest{
		DomainID:    "01950000-0000-7000-8000-000000000001",
		Hostname:    "go.brand.test",
		ProviderRef: "fixture-dom-1",
	})
	if err != nil || !det.Released {
		t.Fatalf("解绑应成功，实际 released=%v err=%v", det.Released, err)
	}
}
