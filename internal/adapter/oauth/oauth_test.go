package oauth

import (
	"context"
	"testing"
)

func TestLocalFixtureProviderGuardsAndRules(t *testing.T) {
	if _, err := NewLocalFixtureProvider("production"); err == nil {
		t.Fatal("生产环境必须拒绝 local_fixture OAuth 适配器")
	}
	p, err := NewLocalFixtureProvider("test")
	if err != nil {
		t.Fatalf("创建 local_fixture 失败: %v", err)
	}

	// Google 正常邮箱
	id1, err := p.VerifyGoogle(context.Background(), "fixture-google:sub-123:alice@gmail.com|nonce=n1", "n1")
	if err != nil || id1.Subject != "sub-123" || !id1.AuthoritativeEmail {
		t.Fatalf("Google 校验失败: %+v err=%v", id1, err)
	}
	// Google nonce 不匹配
	if _, err := p.VerifyGoogle(context.Background(), "fixture-google:sub-123:alice@gmail.com|nonce=wrong", "n1"); err == nil {
		t.Fatal("nonce 不匹配应拒绝")
	}
	// Google 无权威邮箱
	id2, err := p.VerifyGoogle(context.Background(), "fixture-google:sub-456:bob@corp.example", "")
	if err != nil || id2.AuthoritativeEmail {
		t.Fatalf("第三方托管域名不应作为永久权威邮箱: %+v err=%v", id2, err)
	}
	// GitHub noreply 降级
	id3, err := p.ExchangeGitHub(context.Background(), "fixture-github:99001:99001+u@users.noreply.github.com", "verifier")
	if err != nil || id3.Subject != "99001" || id3.AuthoritativeEmail {
		t.Fatalf("GitHub noreply 应降级 supply_email: %+v err=%v", id3, err)
	}
	// GitHub 正常
	id4, err := p.ExchangeGitHub(context.Background(), "fixture-github:99002:dev@linketic.test", "verifier")
	if err != nil || id4.Subject != "99002" || !id4.AuthoritativeEmail {
		t.Fatalf("GitHub 正常校验失败: %+v err=%v", id4, err)
	}
}
