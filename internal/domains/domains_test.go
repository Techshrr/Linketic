package domains

import "testing"

func TestNormalizeHostname(t *testing.T) {
	got, err := NormalizeHostname("Go.Brand.Example.", "s.gojet.test", "linketic.test")
	if err != nil || got != "go.brand.example" {
		t.Fatalf("规范化失败: %q err=%v", got, err)
	}
	bad := []string{
		"127.0.0.1",
		"localhost",
		"*.example.com",
		"https://go.example.com",
		"s.gojet.test",
		"sub.linketic.test",
		"bad host.example",
		"nodot",
	}
	for _, h := range bad {
		if _, err := NormalizeHostname(h, "s.gojet.test", "linketic.test"); err == nil {
			t.Fatalf("非法域名 %q 应被拒绝", h)
		}
	}
}
