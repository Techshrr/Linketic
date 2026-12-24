package resources

import (
	"testing"
	"time"
)

func TestValidateSlug(t *testing.T) {
	if got, err := NormalizeAndValidateSlug("My_Link-1"); err != nil || got != "my_link-1" {
		t.Fatalf("规范化失败: got=%q err=%v", got, err)
	}
	bad := []string{"a", "admin", "api", "login", "_lk", "bad slug", "a/b", "-lead", "中文"}
	for _, s := range bad {
		if _, err := NormalizeAndValidateSlug(s); err == nil {
			t.Fatalf("非法/保留短码 %q 应被拒绝", s)
		}
	}
	randSlug, err := GenerateRandomSlug()
	if err != nil || len(randSlug) != 8 {
		t.Fatalf("随机短码生成异常: %q err=%v", randSlug, err)
	}
	if _, err := NormalizeAndValidateSlug(randSlug); err != nil {
		t.Fatalf("随机短码应通过校验: %q err=%v", randSlug, err)
	}
}

func TestValidateTargetURL(t *testing.T) {
	blocked := []string{"s.gojet.test", "f.content.test"}
	okURL, err := ValidateTargetURL("https://example.com/path?a=1#frag", blocked)
	if err != nil || okURL == "" {
		t.Fatalf("合法 URL 不应失败: %v", err)
	}

	rejects := []string{
		"javascript:alert(1)",
		"ftp://example.com/file",
		"https://user:pass@example.com/",
		"http://127.0.0.1:8080/admin",
		"http://localhost/foo",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"https://s.gojet.test/loop",
		"https://example.com/has space",
	}
	for _, u := range rejects {
		if _, err := ValidateTargetURL(u, blocked); err == nil {
			t.Fatalf("危险 URL %q 应被拒绝", u)
		}
	}
}

func TestComputeEffectiveStatus(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)
	future := now.Add(time.Hour)
	one := int64(1)

	cases := []struct {
		name string
		in   EffectiveStatusInput
		want string
	}{
		{"域名不可用优先", EffectiveStatusInput{DomainState: "suspended", State: "active", Review: "approved", Now: now}, "domain_unavailable"},
		{"平台封禁优先", EffectiveStatusInput{DomainState: "active", State: "paused", Review: "blocked", Now: now}, "blocked"},
		{"删除态", EffectiveStatusInput{DomainState: "active", State: "deleted", Review: "approved", Now: now}, "deleted"},
		{"未审核", EffectiveStatusInput{DomainState: "active", State: "draft", Review: "pending", Now: now}, "pending_review"},
		{"审核故障", EffectiveStatusInput{DomainState: "active", State: "draft", Review: "error", Now: now}, "review_error"},
		{"暂停态", EffectiveStatusInput{DomainState: "active", State: "paused", Review: "approved", Now: now}, "paused"},
		{"未开始", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", ActiveFrom: &future, Now: now}, "scheduled"},
		{"已过期", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", ExpiresAt: &past, Now: now}, "expired"},
		{"已达上限", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", MaxClicks: &one, UsedCount: 1, Now: now}, "exhausted"},
		{"需密码", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", HasPassword: true, Now: now}, "password_required"},
		{"正常可访问", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", Now: now}, "active"},
	}
	for _, tc := range cases {
		if got := ComputeEffectiveStatus(tc.in); got != tc.want {
			t.Fatalf("%s: got=%s want=%s", tc.name, got, tc.want)
		}
	}
}
