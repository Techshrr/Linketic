package domainx

import (
	"context"
	"net/netip"
	"strings"
	"testing"
)

func TestIsPrivateOrUnsafeIPExtraRanges(t *testing.T) {
	unsafe := []string{
		"127.0.0.1",
		"169.254.169.254",
		"100.64.0.1",
		"100.100.100.200", // 阿里云元数据
		"0.0.0.1",
		"198.18.0.1",
		"240.0.0.1",
		"64:ff9b::169.254.169.254", // NAT64
		"::ffff:100.100.100.200",
	}
	for _, s := range unsafe {
		ip := netip.MustParseAddr(s)
		if !IsPrivateOrUnsafeIP(ip) {
			t.Errorf("IP %s 应被判定为不安全/保留地址", s)
		}
	}
	safe := []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"}
	for _, s := range safe {
		ip := netip.MustParseAddr(s)
		if IsPrivateOrUnsafeIP(ip) {
			t.Errorf("公网 IP %s 不应被误判", s)
		}
	}
}

func TestIsLocalOrTestHostExtended(t *testing.T) {
	for _, bad := range []string{"localhost", "a.localhost", "test", "foo.test", "127.0.0.1", "127.1", "127.0.1", "0", "0.0", "0.0.0.0", "::1", "[::ffff:127.0.0.1]"} {
		if !IsLocalOrTestHost(bad) {
			t.Errorf("IsLocalOrTestHost(%q) 应为 true", bad)
		}
	}
	for _, ok := range []string{"example.com", "testing.example.com", "1.2.3.4", "127.example.com"} {
		if IsLocalOrTestHost(ok) {
			t.Errorf("IsLocalOrTestHost(%q) 应为 false", ok)
		}
	}
}

func TestIsValidEmailStrict(t *testing.T) {
	for _, bad := range []string{
		"a..b@c.com",
		".a@c.com",
		"a.@c.com",
		strings.Repeat("a", 65) + "@c.com",
		"a@localhost",
		"a\nb@c.com",
	} {
		if IsValidEmail(bad) {
			t.Errorf("IsValidEmail(%q) 应为 false", bad)
		}
	}
	for _, ok := range []string{"user@example.com", "a.b+tag@sub.example.co.uk", strings.Repeat("a", 64) + "@c.com"} {
		if !IsValidEmail(ok) {
			t.Errorf("IsValidEmail(%q) 应为 true", ok)
		}
	}
}

func TestValidateExternalHostRejectsUnresolved(t *testing.T) {
	err := ValidateExternalHost(context.Background(), "nonexistent-host.invalid.example.", "SMTP 服务器")
	if err == nil {
		t.Fatal("ValidateExternalHost 在 DNS 解析失败时不应静默放行")
	}
}
