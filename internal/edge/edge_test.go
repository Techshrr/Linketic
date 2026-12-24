package edge

import (
	"testing"
)

func TestResolveHost(t *testing.T) {
	if got := resolveHost("127.0.0.1:18081", "s.gojet.test"); got != "s.gojet.test" {
		t.Fatalf("回环地址应映射到默认短域，实际 %q", got)
	}
	if got := resolveHost("S.GOJET.TEST:443", "s.gojet.test"); got != "s.gojet.test" {
		t.Fatalf("大写域名带端口规范化失败，实际 %q", got)
	}
	if got := resolveHost("go.brand.example", "s.gojet.test"); got != "go.brand.example" {
		t.Fatalf("自定义域名不应被改写，实际 %q", got)
	}
}
