package domain

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
)

const (
	// TXTRecordPrefix 与 internal/domains/service.go 保持完全一致。
	TXTRecordPrefix          = "_linketic-verify."
	defaultCloudflareBaseURL = "https://api.cloudflare.com/client/v4"
)

// DNSResolver 抽象 DNS TXT/CNAME 解析（便于单元测试注入假解析器）。
type DNSResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
	LookupCNAME(ctx context.Context, host string) (string, error)
}

type netDNSResolver struct {
	r *net.Resolver
}

func (n netDNSResolver) LookupTXT(ctx context.Context, name string) ([]string, error) {
	return n.r.LookupTXT(ctx, name)
}

func (n netDNSResolver) LookupCNAME(ctx context.Context, host string) (string, error) {
	return n.r.LookupCNAME(ctx, host)
}

// CloudflareProvider 实现 Cloudflare for SaaS Custom Hostnames REST 客户端。
type CloudflareProvider struct {
	APIToken   string
	ZoneID     string
	BaseURL    string
	HTTPClient *http.Client
	Resolver   DNSResolver
}

// NewCloudflareProvider 构造 Cloudflare for SaaS 域名适配器。
func NewCloudflareProvider(apiToken, zoneID, baseURL string) (*CloudflareProvider, error) {
	tok := strings.TrimSpace(apiToken)
	zid := strings.TrimSpace(zoneID)
	if tok == "" || zid == "" {
		return nil, errors.New("缺少 CLOUDFLARE_API_TOKEN 或 CLOUDFLARE_ZONE_ID")
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = defaultCloudflareBaseURL
	}
	return &CloudflareProvider{
		APIToken:   tok,
		ZoneID:     zid,
		BaseURL:    base,
		HTTPClient: &http.Client{Timeout: 12 * time.Second},
		Resolver:   netDNSResolver{r: net.DefaultResolver},
	}, nil
}

func (c *CloudflareProvider) Mode() string { return "cloudflare" }

func (c *CloudflareProvider) VerifyAndIssue(ctx context.Context, req VerifyRequest) (VerifyResult, error) {
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(req.Hostname), "."))
	if host == "" || strings.TrimSpace(req.OwnershipRecord) == "" {
		return VerifyResult{State: "failed", ReasonCode: "txt_missing", Message: "缺少域名或所有权验证令牌", Retryable: true}, nil
	}

	resolver := c.Resolver
	if resolver == nil {
		resolver = netDNSResolver{r: net.DefaultResolver}
	}
	txtHost := TXTRecordPrefix + host
	if !verifyDNSTXT(ctx, resolver, txtHost, req.OwnershipRecord) {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "txt_mismatch",
			Message:     "未检测到匹配的 TXT 所有权记录：" + txtHost,
			OwnershipOK: false,
			Retryable:   true,
			Details:     map[string]any{"provider": "cloudflare", "expected_txt": txtHost},
		}, nil
	}
	routingOK := verifyDNSCNAME(ctx, resolver, host, req.TargetCNAME)
	if !routingOK {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "cname_conflict",
			Message:     "CNAME 记录未指向目标地址：" + req.TargetCNAME,
			OwnershipOK: true,
			RoutingOK:   false,
			Retryable:   true,
			Details:     map[string]any{"provider": "cloudflare", "expected_cname": req.TargetCNAME},
		}, nil
	}

	// 调用 Cloudflare Custom Hostnames API 创建/查询状态
	body, _ := json.Marshal(map[string]any{
		"hostname": host,
		"ssl": map[string]any{
			"method": "txt",
			"type":   "dv",
		},
	})
	endpoint := fmt.Sprintf("%s/zones/%s/custom_hostnames", c.BaseURL, c.ZoneID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return VerifyResult{State: "failed", ReasonCode: "provider_error", Message: "构造 Cloudflare 请求失败", Retryable: true}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.APIToken)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return VerifyResult{State: "failed", ReasonCode: "provider_error", Message: "Cloudflare API 请求失败", Retryable: true}, err
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))

	var cfRes struct {
		Success bool `json:"success"`
		Result  struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			SSL    struct {
				Status string `json:"status"`
			} `json:"ssl"`
		} `json:"result"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	_ = json.Unmarshal(respBody, &cfRes)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !cfRes.Success {
		msg := "Cloudflare Custom Hostname 创建或查询失败"
		if len(cfRes.Errors) > 0 && cfRes.Errors[0].Message != "" {
			msg = cfRes.Errors[0].Message
		}
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "provider_error",
			Message:     msg,
			OwnershipOK: true,
			RoutingOK:   true,
			Retryable:   true,
			Details:     map[string]any{"provider": "cloudflare", "http_status": resp.StatusCode},
		}, fmt.Errorf("cloudflare status=%d", resp.StatusCode)
	}

	if strings.EqualFold(cfRes.Result.Status, "active") && strings.EqualFold(cfRes.Result.SSL.Status, "active") {
		validUntil := time.Now().UTC().Add(90 * 24 * time.Hour)
		return VerifyResult{
			State:       "active",
			Message:     "Cloudflare 主机名与 TLS 证书均已激活",
			OwnershipOK: true,
			RoutingOK:   true,
			DCVOK:       true,
			ProviderRef: cfRes.Result.ID,
			ValidUntil:  &validUntil,
			Details:     map[string]any{"provider": "cloudflare", "hostname_status": cfRes.Result.Status, "ssl_status": cfRes.Result.SSL.Status},
		}, nil
	}
	return VerifyResult{
		State:       "issuing",
		ReasonCode:  "ssl_issuing",
		Message:     "域名已登记，等待 TLS 证书签发完成",
		OwnershipOK: true,
		RoutingOK:   true,
		DCVOK:       false,
		ProviderRef: cfRes.Result.ID,
		Retryable:   true,
		Details:     map[string]any{"provider": "cloudflare", "hostname_status": cfRes.Result.Status, "ssl_status": cfRes.Result.SSL.Status},
	}, nil
}

func (c *CloudflareProvider) Detach(ctx context.Context, req DetachRequest) (DetachResult, error) {
	if strings.TrimSpace(req.ProviderRef) == "" {
		return DetachResult{Released: true, Message: "无外部 Cloudflare 主机名引用，已完成本地释放"}, nil
	}
	endpoint := fmt.Sprintf("%s/zones/%s/custom_hostnames/%s", c.BaseURL, c.ZoneID, req.ProviderRef)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return DetachResult{Released: false, Message: "构造解绑请求失败"}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.APIToken)
	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return DetachResult{Released: false, Message: "调用 Cloudflare 解绑失败"}, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusNotFound {
		return DetachResult{Released: true, Message: "已撤销 Cloudflare Custom Hostname"}, nil
	}
	return DetachResult{Released: false, Message: fmt.Sprintf("Cloudflare 解绑返回 HTTP %d", resp.StatusCode)}, fmt.Errorf("cloudflare delete status=%d", resp.StatusCode)
}

// CaddyProvider 实现 CN / 私有化 Caddy On-Demand TLS 校验适配器（配合 /_internal/caddy/ask）。
type CaddyProvider struct {
	Resolver DNSResolver
}

func NewCaddyProvider() *CaddyProvider {
	return &CaddyProvider{Resolver: netDNSResolver{r: net.DefaultResolver}}
}

func (c *CaddyProvider) Mode() string { return "caddy" }

func (c *CaddyProvider) VerifyAndIssue(ctx context.Context, req VerifyRequest) (VerifyResult, error) {
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(req.Hostname), "."))
	if host == "" || strings.TrimSpace(req.OwnershipRecord) == "" {
		return VerifyResult{State: "failed", ReasonCode: "txt_missing", Message: "缺少域名或所有权验证令牌", Retryable: true}, nil
	}
	resolver := c.Resolver
	if resolver == nil {
		resolver = netDNSResolver{r: net.DefaultResolver}
	}
	txtHost := TXTRecordPrefix + host
	if !verifyDNSTXT(ctx, resolver, txtHost, req.OwnershipRecord) {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "txt_mismatch",
			Message:     "未检测到匹配的 TXT 所有权记录：" + txtHost,
			OwnershipOK: false,
			Retryable:   true,
			Details:     map[string]any{"provider": "caddy", "expected_txt": txtHost},
		}, nil
	}
	if !verifyDNSCNAME(ctx, resolver, host, req.TargetCNAME) {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "cname_conflict",
			Message:     "CNAME 记录未指向目标地址：" + req.TargetCNAME,
			OwnershipOK: true,
			RoutingOK:   false,
			Retryable:   true,
			Details:     map[string]any{"provider": "caddy", "expected_cname": req.TargetCNAME},
		}, nil
	}
	validUntil := time.Now().UTC().Add(90 * 24 * time.Hour)
	return VerifyResult{
		State:       "active",
		Message:     "DNS 所有权与 CNAME 校验通过，已加入 Caddy 按需签发白名单",
		OwnershipOK: true,
		RoutingOK:   true,
		DCVOK:       true,
		ProviderRef: "caddy:" + host,
		ValidUntil:  &validUntil,
		Details:     map[string]any{"provider": "caddy", "hostname": host},
	}, nil
}

func (c *CaddyProvider) Detach(_ context.Context, req DetachRequest) (DetachResult, error) {
	return DetachResult{
		Released: true,
		Message:  "已从 Caddy ask 签发白名单移除",
		Details:  map[string]any{"provider": "caddy", "hostname": req.Hostname},
	}, nil
}

// NewProviderFromConfig 根据 config.Config 工厂化构造域名适配器（production 禁用 fixture）。
func NewProviderFromConfig(cfg config.Config) (Provider, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.DomainMode))
	switch mode {
	case "cloudflare":
		return NewCloudflareProvider(cfg.CloudflareAPIToken, cfg.CloudflareZoneID, cfg.CloudflareAPIBaseURL)
	case "caddy":
		return NewCaddyProvider(), nil
	case "fixture", "":
		return NewProvider(cfg.AppEnv, mode)
	default:
		return nil, fmt.Errorf("不支持的 DOMAIN_MODE=%q", cfg.DomainMode)
	}
}

func verifyDNSTXT(ctx context.Context, resolver DNSResolver, txtHost, expected string) bool {
	records, err := resolver.LookupTXT(ctx, txtHost)
	if err != nil {
		return false
	}
	want := strings.TrimSpace(expected)
	for _, r := range records {
		if strings.TrimSpace(r) == want {
			return true
		}
	}
	return false
}

func verifyDNSCNAME(ctx context.Context, resolver DNSResolver, host, expectedTarget string) bool {
	want := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(expectedTarget), "."))
	if want == "" {
		return true
	}
	got, err := resolver.LookupCNAME(ctx, host)
	if err != nil {
		return false
	}
	cleanGot := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(got), "."))
	return cleanGot == want
}
