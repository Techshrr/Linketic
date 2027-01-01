package threat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/domainx"
)

const defaultWebRiskEndpoint = "https://webrisk.googleapis.com/v1/uris:search"

// WebRiskConfig 描述 Google Web Risk 客户端参数。
type WebRiskConfig struct {
	APIKey      string
	EndpointURL string
	HTTPClient  *http.Client
}

// WebRiskScanner 调用 Google Web Risk v1/uris:search 检查公开目标 URL。
// 安全不变量：上游异常或超时绝不自动放行（返回 VerdictError 与 error）。
type WebRiskScanner struct {
	apiKey     string
	endpoint   string
	httpClient *http.Client
}

// NewWebRiskScanner 构造 Google Web Risk 扫描器。
func NewWebRiskScanner(cfg WebRiskConfig) (*WebRiskScanner, error) {
	key := strings.TrimSpace(cfg.APIKey)
	if key == "" {
		return nil, errors.New("缺少 WEBRISK_API_KEY")
	}
	ep := strings.TrimSpace(cfg.EndpointURL)
	if ep == "" {
		ep = defaultWebRiskEndpoint
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = domainx.NewSSRFSafeHTTPClient(nil, 8*time.Second, nil)
	}
	return &WebRiskScanner{
		apiKey:     key,
		endpoint:   ep,
		httpClient: hc,
	}, nil
}

// NewScanner 根据配置工厂化构造 URL 安全扫描器（production 强制拒绝 fixture）。
func NewScanner(cfg config.Config) (Scanner, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.ThreatMode))
	switch mode {
	case "disabled":
		return nil, nil
	case "webrisk", "web_risk":
		return NewWebRiskScanner(WebRiskConfig{
			APIKey:      cfg.WebRiskAPIKey,
			EndpointURL: cfg.WebRiskEndpointURL,
		})
	case "fixture", "":
		return NewFixtureScanner(cfg.AppEnv)
	default:
		return nil, fmt.Errorf("不支持的 THREAT_MODE=%q", cfg.ThreatMode)
	}
}

func (s *WebRiskScanner) Mode() string { return "webrisk" }

// ScanURL 仅发送剥离 fragment 的最小化目标 URL 至 Web Risk。
func (s *WebRiskScanner) ScanURL(ctx context.Context, targetURL string) (Result, error) {
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return Result{Verdict: VerdictBlocked, Provider: "webrisk", Reason: "目标地址格式无效"}, nil
	}
	// 数据最小化：剥离 fragment 与无关用户信息
	parsed.Fragment = ""
	parsed.User = nil
	cleanURI := parsed.String()

	u, err := url.Parse(s.endpoint)
	if err != nil {
		return Result{Verdict: VerdictError, Provider: "webrisk", Reason: "扫描服务地址配置无效"}, err
	}
	q := u.Query()
	q.Set("key", s.apiKey)
	q.Set("uri", cleanURI)
	q.Add("threatTypes", "MALWARE")
	q.Add("threatTypes", "SOCIAL_ENGINEERING")
	q.Add("threatTypes", "UNWANTED_SOFTWARE")
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return Result{Verdict: VerdictError, Provider: "webrisk", Reason: "构建扫描请求失败"}, err
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return Result{Verdict: VerdictError, Provider: "webrisk", Reason: "Web Risk 请求超时或网络失败"}, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 32*1024))
	if resp.StatusCode != http.StatusOK {
		return Result{Verdict: VerdictError, Provider: "webrisk", Reason: fmt.Sprintf("Web Risk 返回 HTTP %d", resp.StatusCode)},
			fmt.Errorf("webrisk status=%d", resp.StatusCode)
	}
	var out struct {
		Threat *struct {
			ThreatTypes []string `json:"threatTypes"`
		} `json:"threat"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return Result{Verdict: VerdictError, Provider: "webrisk", Reason: "解析 Web Risk 响应失败"}, err
	}
	if out.Threat != nil && len(out.Threat.ThreatTypes) > 0 {
		return Result{
			Verdict:  VerdictBlocked,
			Provider: "webrisk",
			Reason:   "命中威胁情报风险类别：" + strings.Join(out.Threat.ThreatTypes, ","),
		}, nil
	}
	return Result{Verdict: VerdictApproved, Provider: "webrisk", Reason: "通过 Web Risk 安全检查"}, nil
}
