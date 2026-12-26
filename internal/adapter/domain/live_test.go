package domain

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

type fakeDNSResolver struct {
	txts   map[string][]string
	cnames map[string]string
	ips    map[string][]net.IPAddr
}

func (f fakeDNSResolver) LookupTXT(_ context.Context, name string) ([]string, error) {
	v, ok := f.txts[name]
	if !ok {
		return nil, errors.New("no txt")
	}
	return v, nil
}

func (f fakeDNSResolver) LookupCNAME(_ context.Context, host string) (string, error) {
	v, ok := f.cnames[host]
	if !ok {
		return "", errors.New("no cname")
	}
	return v, nil
}

func (f fakeDNSResolver) LookupIPAddr(_ context.Context, host string) ([]net.IPAddr, error) {
	clean := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	v, ok := f.ips[clean]
	if !ok {
		return nil, errors.New("no ip")
	}
	return v, nil
}

func TestCloudflareAndCaddyProviders(t *testing.T) {
	var cfStatus string = "active"
	var cfSSL string = "active"
	var sawDelete bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/custom_hostnames/cf-host-1") {
			sawDelete = true
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"success":true}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success": true,
			"result": map[string]any{
				"id":     "cf-host-1",
				"status": cfStatus,
				"ssl":    map[string]any{"status": cfSSL},
			},
		})
	}))
	defer srv.Close()

	res := fakeDNSResolver{
		txts:   map[string][]string{"_linketic-verify.go.example.org": {"lk-tok-999"}},
		cnames: map[string]string{"go.example.org": "cname.edge.example."},
	}

	cf, err := NewCloudflareProvider("cf-token", "zone-123", srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	cf.Resolver = res
	cf.HTTPClient = srv.Client()

	out, err := cf.VerifyAndIssue(context.Background(), VerifyRequest{
		Hostname:        "go.example.org",
		OwnershipRecord: "lk-tok-999",
		TargetCNAME:     "cname.edge.example",
	})
	if err != nil || out.State != "active" || out.ProviderRef != "cf-host-1" {
		t.Fatalf("Cloudflare active 验证失败: out=%+v err=%v", out, err)
	}

	// TXT 不符
	outBad, _ := cf.VerifyAndIssue(context.Background(), VerifyRequest{
		Hostname:        "go.example.org",
		OwnershipRecord: "wrong-tok",
		TargetCNAME:     "cname.edge.example",
	})
	if outBad.State != "failed" || outBad.ReasonCode != "txt_mismatch" {
		t.Fatalf("期望 txt_mismatch，实际 %+v", outBad)
	}

	// SSL 签发中
	cfSSL = "pending_validation"
	outIss, _ := cf.VerifyAndIssue(context.Background(), VerifyRequest{
		Hostname:        "go.example.org",
		OwnershipRecord: "lk-tok-999",
		TargetCNAME:     "cname.edge.example",
	})
	if outIss.State != "issuing" {
		t.Fatalf("期望 issuing，实际 %+v", outIss)
	}

	// Detach
	det, err := cf.Detach(context.Background(), DetachRequest{Hostname: "go.example.org", ProviderRef: "cf-host-1"})
	if err != nil || !det.Released || !sawDelete {
		t.Fatalf("Cloudflare detach 失败: det=%+v sawDelete=%v err=%v", det, sawDelete, err)
	}

	// Caddy
	caddy := NewCaddyProvider()
	caddy.Resolver = res
	cout, err := caddy.VerifyAndIssue(context.Background(), VerifyRequest{
		Hostname:        "go.example.org",
		OwnershipRecord: "lk-tok-999",
		TargetCNAME:     "cname.edge.example",
	})
	if err != nil || cout.State != "active" {
		t.Fatalf("Caddy verify 失败: %+v err=%v", cout, err)
	}

	// 生产拒绝 fixture
	if _, err := NewProviderFromConfig(config.Config{AppEnv: "production", DomainMode: "fixture"}); err == nil {
		t.Fatal("生产必须拒绝 fixture DOMAIN_MODE")
	}
}

func TestDNSVerificationEdgeCases(t *testing.T) {
	ctx := context.Background()

	// 1. TXT 带引号、空白与多段拼接
	txtRes := fakeDNSResolver{
		txts: map[string][]string{
			"_linketic-verify.quoted.example":   {`  "lk-tok-quoted"  `},
			"_linketic-verify.split.example":    {`"linketic-verify=" "abc123def"`},
			"_linketic-verify.mismatch.example": {`"linketic-verify=wrong"`},
		},
	}
	if !verifyDNSTXT(ctx, txtRes, "_linketic-verify.quoted.example", "lk-tok-quoted") {
		t.Fatal("期望带引号与空白的 TXT 记录匹配通过")
	}
	if !verifyDNSTXT(ctx, txtRes, "_linketic-verify.split.example", "linketic-verify=abc123def") {
		t.Fatal("期望多段引号拼接的 TXT 记录匹配通过")
	}
	if verifyDNSTXT(ctx, txtRes, "_linketic-verify.mismatch.example", "linketic-verify=expected") {
		t.Fatal("期望不匹配的 TXT 记录被拒绝")
	}
	if verifyDNSTXT(ctx, txtRes, "_linketic-verify.missing.example", "lk-tok") {
		t.Fatal("期望缺失的 TXT 记录被拒绝")
	}

	// 2. CNAME 精确匹配 + A 记录/展平 IP 交集 + 错误 IP 拒绝 + 环回/链路本地 IP 拒绝
	routeRes := fakeDNSResolver{
		cnames: map[string]string{
			"exact.example": "edge.linketic.com.",
		},
		ips: map[string][]net.IPAddr{
			"edge.linketic.com": {
				{IP: net.ParseIP("203.0.113.10")},
				{IP: net.ParseIP("2001:db8::10")},
			},
			"apex.example": {
				{IP: net.ParseIP("198.51.100.2")},
				{IP: net.ParseIP("::ffff:203.0.113.10")}, // IPv4-mapped 应与 203.0.113.10 命中交集
			},
			"wrongip.example": {
				{IP: net.ParseIP("198.51.100.99")},
			},
			"loopback.example": {
				{IP: net.ParseIP("127.0.0.1")},
				{IP: net.ParseIP("169.254.169.254")},
			},
			"localedge.example": {
				{IP: net.ParseIP("127.0.0.1")},
				{IP: net.ParseIP("169.254.169.254")},
			},
		},
	}

	if !verifyDNSCNAME(ctx, routeRes, "exact.example", "edge.linketic.com") {
		t.Fatal("期望 CNAME 精确匹配通过")
	}
	if !verifyDNSCNAME(ctx, routeRes, "apex.example", "edge.linketic.com") {
		t.Fatal("期望根域 A 记录 / CNAME 展平 IP 交集匹配通过")
	}
	if verifyDNSCNAME(ctx, routeRes, "wrongip.example", "edge.linketic.com") {
		t.Fatal("期望错误 IP 不交集时被拒绝")
	}
	if verifyDNSCNAME(ctx, routeRes, "loopback.example", "localedge.example") {
		t.Fatal("期望仅环回/链路本地 IP 交集时被拒绝")
	}
}
