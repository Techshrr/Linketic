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
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/domainx"
)

const (
	// TXTRecordPrefix 与 internal/domains/service.go 保持完全一致。
	TXTRecordPrefix          = "_linketic-verify."
	defaultCloudflareBaseURL = "https://api.cloudflare.com/client/v4"
)

// DNSResolver 抽象 DNS TXT/CNAME/IP 解析（便于单元测试注入假解析器）。
type DNSResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
	LookupCNAME(ctx context.Context, host string) (string, error)
	LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error)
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

func (n netDNSResolver) LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error) {
	return n.r.LookupIPAddr(ctx, host)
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
		HTTPClient: domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, nil),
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
			Message:     "CNAME 或解析 IP 未指向目标地址：" + req.TargetCNAME,
			OwnershipOK: true,
			RoutingOK:   false,
			Retryable:   true,
			Details:     map[string]any{"provider": "cloudflare", "expected_cname": req.TargetCNAME},
		}, nil
	}

	// 先查询已有 Custom Hostname（避免 issuing 状态复查时直接 POST 撞 duplicate/409）
	endpoint := fmt.Sprintf("%s/zones/%s/custom_hostnames", c.BaseURL, c.ZoneID)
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
	foundExisting := false
	getURL := endpoint + "?hostname=" + url.QueryEscape(host)
	if getReq, gErr := http.NewRequestWithContext(ctx, http.MethodGet, getURL, nil); gErr == nil {
		getReq.Header.Set("Authorization", "Bearer "+c.APIToken)
		if getResp, doErr := c.HTTPClient.Do(getReq); doErr == nil {
			getBody, _ := io.ReadAll(io.LimitReader(getResp.Body, 64*1024))
			_ = getResp.Body.Close()
			if getResp.StatusCode >= 200 && getResp.StatusCode < 300 {
				var listRes struct {
					Success bool `json:"success"`
					Result  []struct {
						ID       string `json:"id"`
						Hostname string `json:"hostname"`
						Status   string `json:"status"`
						SSL      struct {
							Status string `json:"status"`
						} `json:"ssl"`
					} `json:"result"`
				}
				if json.Unmarshal(getBody, &listRes) == nil && listRes.Success {
					for _, item := range listRes.Result {
						if strings.EqualFold(strings.TrimSpace(item.Hostname), host) {
							cfRes.Success = true
							cfRes.Result.ID = item.ID
							cfRes.Result.Status = item.Status
							cfRes.Result.SSL.Status = item.SSL.Status
							foundExisting = true
							break
						}
					}
				}
			}
		}
	}

	if !foundExisting {
		body, _ := json.Marshal(map[string]any{
			"hostname": host,
			"ssl": map[string]any{
				"method": "txt",
				"type":   "dv",
			},
		})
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
		_ = json.Unmarshal(respBody, &cfRes)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || !cfRes.Success {
			return VerifyResult{
				State:       "failed",
				ReasonCode:  "provider_error",
				Message:     "Cloudflare 自定义主机名创建或查询失败，请稍后重试。",
				OwnershipOK: true,
				RoutingOK:   true,
				Retryable:   true,
				Details:     map[string]any{"provider": "cloudflare", "http_status": resp.StatusCode},
			}, fmt.Errorf("cloudflare status=%d", resp.StatusCode)
		}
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
			Message:     "CNAME 或解析 IP 未指向目标地址：" + req.TargetCNAME,
			OwnershipOK: true,
			RoutingOK:   false,
			Retryable:   true,
			Details:     map[string]any{"provider": "caddy", "expected_cname": req.TargetCNAME},
		}, nil
	}
	validUntil := time.Now().UTC().Add(90 * 24 * time.Hour)
	return VerifyResult{
		State:       "active",
		Message:     "DNS 所有权与路由校验通过，已加入 Caddy 按需签发白名单",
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

// cleanTXTRecord 去除 TXT 记录两端空白与外层引号，并兼容多段引号拼接（如 `"part1" "part2"`）。
func cleanTXTRecord(raw string) string {
	s := strings.TrimSpace(raw)
	if !strings.Contains(s, `"`) {
		return s
	}
	var b strings.Builder
	inQuote := false
	escaped := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if escaped {
			b.WriteByte(ch)
			escaped = false
			continue
		}
		if ch == '\\' && inQuote {
			escaped = true
			continue
		}
		if ch == '"' {
			inQuote = !inQuote
			continue
		}
		// 多段引号之间的分隔空白不计入拼接值
		if !inQuote && (ch == ' ' || ch == '\t') {
			continue
		}
		b.WriteByte(ch)
	}
	return strings.TrimSpace(b.String())
}

func verifyDNSTXT(ctx context.Context, resolver DNSResolver, txtHost, expected string) bool {
	records, err := resolver.LookupTXT(ctx, txtHost)
	if err != nil {
		return false
	}
	want := cleanTXTRecord(expected)
	if want == "" {
		return false
	}
	for _, r := range records {
		if cleanTXTRecord(r) == want {
			return true
		}
	}
	return false
}

func parseValidPublicIPs(addrs []net.IPAddr) map[netip.Addr]struct{} {
	out := make(map[netip.Addr]struct{}, len(addrs))
	for _, a := range addrs {
		addr, ok := netip.AddrFromSlice(a.IP)
		if !ok {
			continue
		}
		addr = addr.Unmap()
		if !addr.IsValid() || addr.IsUnspecified() || addr.IsLoopback() || addr.IsPrivate() || addr.IsMulticast() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
			continue
		}
		out[addr] = struct{}{}
	}
	return out
}

func verifyDNSCNAME(ctx context.Context, resolver DNSResolver, host, expectedTarget string) bool {
	want := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(expectedTarget), "."))
	if want == "" {
		return true
	}
	if got, err := resolver.LookupCNAME(ctx, host); err == nil {
		cleanGot := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(got), "."))
		if cleanGot == want {
			return true
		}
	}
	// 兼容根域 A 记录、Cloudflare Proxy 或 CNAME 展平：比对解析出的有效 IP 交集
	hostAddrs, err1 := resolver.LookupIPAddr(ctx, host)
	if err1 != nil || len(hostAddrs) == 0 {
		return false
	}
	targetAddrs, err2 := resolver.LookupIPAddr(ctx, want)
	if err2 != nil || len(targetAddrs) == 0 {
		return false
	}
	hostSet := parseValidPublicIPs(hostAddrs)
	if len(hostSet) == 0 {
		return false
	}
	for ip := range parseValidPublicIPs(targetAddrs) {
		if _, ok := hostSet[ip]; ok {
			return true
		}
	}
	return false
}
