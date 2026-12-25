package domain

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

type fakeDNSResolver struct {
	txts   map[string][]string
	cnames map[string]string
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
