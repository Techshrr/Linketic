package domainx

import (
	"context"
	"net/netip"
	"testing"
	"time"
)

func TestRegistrableDomainPublicSuffix(t *testing.T) {
	cases := map[string]string{
		"www.brand.com.cn":       "brand.com.cn",
		"app.sub.brand.net.cn":   "brand.net.cn",
		"portal.univ.edu.cn":     "univ.edu.cn",
		"www.lab.ac.cn":          "lab.ac.cn",
		"www.shop.co.uk":         "shop.co.uk",
		"api.corp.co.kr":         "corp.co.kr",
		"www.site.com.br":        "site.com.br",
		"links.service.ne.jp":    "service.ne.jp",
		"www.org.or.jp":          "org.or.jp",
		"files.charity.org.au":   "charity.org.au",
		"www.linketic.com":       "linketic.com",
		"BRAND.COM.CN.":          "brand.com.cn",
		"com.cn":                 "",
		"ac.cn":                  "",
		"co.uk":                  "",
		"co.kr":                  "",
		"com.br":                 "",
		"localhost":              "",
		"app.localhost":          "",
		"127.0.0.1":              "",
		"::1":                    "",
		"intranet":               "",
		"":                       "",
		"bad..host.com":          "",
		"-bad.host.com":          "",
		"https://www.brand.com/": "",
	}
	for in, want := range cases {
		if got := RegistrableDomain(in); got != want {
			t.Errorf("RegistrableDomain(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStripDefaultPort(t *testing.T) {
	cases := map[string]string{
		"https://www.example.com:443/":  "https://www.example.com",
		"http://www.example.com:80/":    "http://www.example.com",
		"https://www.example.com:8443/": "https://www.example.com:8443",
		"http://127.0.0.1:4321/":        "http://127.0.0.1:4321",
		"HTTPS://APP.EXAMPLE.COM:443":   "https://app.example.com",
	}
	for in, want := range cases {
		if got := StripDefaultPort(in); got != want {
			t.Errorf("StripDefaultPort(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestIsLocalOrTestHost(t *testing.T) {
	for _, bad := range []string{"localhost", "app.localhost", "foo.test", "127.0.0.1", "127.0.0.42", "0.0.0.0", "::1", "[::1]"} {
		if !IsLocalOrTestHost(bad) {
			t.Errorf("IsLocalOrTestHost(%q) 应为 true", bad)
		}
	}
	for _, good := range []string{"www.mybrand.cn", "brand.com.cn", "8.8.8.8"} {
		if IsLocalOrTestHost(good) {
			t.Errorf("IsLocalOrTestHost(%q) 应为 false", good)
		}
	}
}

func TestSSRFSafeDialerBlocksPrivateAndLoopback(t *testing.T) {
	d := NewSSRFSafeDialer(2*time.Second, nil)
	for _, addr := range []string{"127.0.0.1:80", "169.254.169.254:80", "10.0.0.1:443", "[::1]:80"} {
		conn, err := d.DialContext(context.Background(), "tcp", addr)
		if err == nil {
			_ = conn.Close()
			t.Fatalf("SSRFSafeDialer 应拦截 %s", addr)
		}
	}
	for _, ip := range []string{"127.0.0.1", "127.10.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "0.0.0.0"} {
		if !IsPrivateOrUnsafeIP(netip.MustParseAddr(ip)) {
			t.Errorf("IsPrivateOrUnsafeIP(%s) 应为 true", ip)
		}
	}
	if IsPrivateOrUnsafeIP(netip.MustParseAddr("1.1.1.1")) {
		t.Error("1.1.1.1 不应被判定为私网/危险 IP")
	}
}

func TestIsValidEmail(t *testing.T) {
	for _, ok := range []string{"support@mybrand.cn", "a.b+1@brand.co.uk"} {
		if !IsValidEmail(ok) {
			t.Errorf("IsValidEmail(%q) 应为 true", ok)
		}
	}
	for _, bad := range []string{"", "not-an-email", "a@localhost", "a@b\n.com", "a b@c.com"} {
		if IsValidEmail(bad) {
			t.Errorf("IsValidEmail(%q) 应为 false", bad)
		}
	}
}
