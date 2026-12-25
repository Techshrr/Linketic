package domain

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Provider 抽象自定义域名校验、证书签发与解绑适配器（通用支持 Cloudflare for SaaS / Caddy ask）。
type Provider interface {
	Mode() string
	VerifyAndIssue(ctx context.Context, req VerifyRequest) (VerifyResult, error)
	Detach(ctx context.Context, req DetachRequest) (DetachResult, error)
}

// VerifyRequest 表示一次域名验证与证书签发请求。
type VerifyRequest struct {
	DomainID        string
	Hostname        string
	OwnershipRecord string
	TargetCNAME     string
	// Attempt 为此前已失败的检查次数（0 表示首次检查），用于支持可重试修复场景。
	Attempt int
}

// VerifyResult 表示域名验证与证书签发结果。
type VerifyResult struct {
	State       string // active | failed | verified | issuing
	ReasonCode  string
	Message     string
	OwnershipOK bool
	RoutingOK   bool
	DCVOK       bool
	ProviderRef string
	ValidUntil  *time.Time
	Retryable   bool
	Details     map[string]any
}

// DetachRequest 表示域名解绑与撤销签发请求。
type DetachRequest struct {
	DomainID    string
	Hostname    string
	ProviderRef string
}

// DetachResult 表示域名解绑结果。
type DetachResult struct {
	Released bool
	Message  string
	Details  map[string]any
}

// NewProvider 根据运行环境与模式创建域名适配器。
// 生产环境强制拒绝 fixture / mock / fake 等测试适配器（AT-004）。
func NewProvider(appEnv, mode string) (Provider, error) {
	lowerEnv := strings.ToLower(strings.TrimSpace(appEnv))
	lowerMode := strings.ToLower(strings.TrimSpace(mode))
	if lowerEnv == "production" {
		if lowerMode == "" || lowerMode == "fixture" || lowerMode == "mock" || lowerMode == "fake" || lowerMode == "local_fixture" {
			return nil, fmt.Errorf("生产环境禁止启用 %q 域名适配器", mode)
		}
		return nil, fmt.Errorf("域名适配器模式 %q 尚未接入真实供应商凭证", mode)
	}
	if lowerMode == "" || lowerMode == "fixture" {
		return NewFixtureProvider(appEnv)
	}
	return nil, fmt.Errorf("不支持的域名适配器模式 %q（本地环境请使用 fixture）", mode)
}

// FixtureProvider 为仅限 development/test 使用的确定性域名验证模拟器（AT-031）。
// 基于 hostname 关键词触发确定性结果：
// - 含 "badtxt." 或 "-badtxt" -> failed (txt_mismatch)
// - 含 "cname." 或 "-cname" -> failed (cname_conflict)
// - 含 "caa." 或 "-caa" -> failed (caa_restricted)
// - 含 "sslfail." 或 "-sslfail" -> failed (cert_issuance_failed)
// - 含 "retry." 或 "-retry" -> Attempt==0 时 failed (issuing_timeout)，Attempt>=1 时 active
// - 其他合法域名 -> active（签发 90 天模拟证书）
type FixtureProvider struct{}

// NewFixtureProvider 创建本地模拟域名适配器；生产环境拒绝启用（AT-004）。
func NewFixtureProvider(appEnv string) (*FixtureProvider, error) {
	if strings.ToLower(strings.TrimSpace(appEnv)) == "production" {
		return nil, errors.New("生产环境禁止启用 fixture 域名适配器")
	}
	return &FixtureProvider{}, nil
}

func (f *FixtureProvider) Mode() string { return "fixture" }

// VerifyAndIssue 按确定性规则模拟 DNS 所有权验证、CNAME 校验与证书签发。
func (f *FixtureProvider) VerifyAndIssue(ctx context.Context, req VerifyRequest) (VerifyResult, error) {
	select {
	case <-ctx.Done():
		return VerifyResult{
			State:      "failed",
			ReasonCode: "context_cancelled",
			Message:    "域名检查请求已取消，请稍后重试",
			Retryable:  true,
		}, ctx.Err()
	default:
	}

	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(req.Hostname), "."))
	if host == "" {
		return VerifyResult{
			State:      "failed",
			ReasonCode: "invalid_hostname",
			Message:    "域名主机名不能为空",
			Retryable:  false,
			Details:    map[string]any{"provider": "fixture"},
		}, nil
	}
	if strings.TrimSpace(req.OwnershipRecord) == "" {
		return VerifyResult{
			State:      "failed",
			ReasonCode: "txt_missing",
			Message:    "缺少所有权 TXT 验证记录令牌",
			Retryable:  true,
			Details:    map[string]any{"provider": "fixture", "hostname": host},
		}, nil
	}

	if hasKeyword(host, "badtxt") {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "txt_mismatch",
			Message:     "未检测到匹配的 TXT 所有权验证记录，请核对解析值后重试",
			OwnershipOK: false,
			RoutingOK:   false,
			DCVOK:       false,
			Retryable:   true,
			Details: map[string]any{
				"provider":         "fixture",
				"hostname":         host,
				"expected_txt":     "_linketic-verify." + host,
				"expected_cname":   req.TargetCNAME,
				"simulated_reason": "txt_mismatch",
			},
		}, nil
	}

	if hasKeyword(host, "cname") {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "cname_conflict",
			Message:     "CNAME 记录未指向目标地址或存在冲突记录，请检查 DNS 配置",
			OwnershipOK: true,
			RoutingOK:   false,
			DCVOK:       false,
			Retryable:   true,
			Details: map[string]any{
				"provider":         "fixture",
				"hostname":         host,
				"expected_cname":   req.TargetCNAME,
				"simulated_reason": "cname_conflict",
			},
		}, nil
	}

	if hasKeyword(host, "caa") {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "caa_restricted",
			Message:     "检测到 DNS CAA 策略限制了证书签发机构，请放行对应 CA 后复查",
			OwnershipOK: true,
			RoutingOK:   true,
			DCVOK:       false,
			Retryable:   true,
			Details: map[string]any{
				"provider":         "fixture",
				"hostname":         host,
				"simulated_reason": "caa_restricted",
			},
		}, nil
	}

	if hasKeyword(host, "sslfail") {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "cert_issuance_failed",
			Message:     "证书签发失败，请检查 DCV 验证记录与域名解析状态后重试",
			OwnershipOK: true,
			RoutingOK:   true,
			DCVOK:       false,
			Retryable:   true,
			Details: map[string]any{
				"provider":         "fixture",
				"hostname":         host,
				"simulated_reason": "cert_issuance_failed",
			},
		}, nil
	}

	if hasKeyword(host, "retry") && req.Attempt == 0 {
		return VerifyResult{
			State:       "failed",
			ReasonCode:  "issuing_timeout",
			Message:     "证书签发暂时超时，请点击复查重试",
			OwnershipOK: true,
			RoutingOK:   true,
			DCVOK:       false,
			Retryable:   true,
			Details: map[string]any{
				"provider":         "fixture",
				"hostname":         host,
				"attempt":          req.Attempt,
				"simulated_reason": "issuing_timeout",
			},
		}, nil
	}

	validUntil := time.Now().UTC().Add(90 * 24 * time.Hour)
	ref := "fixture-dom-" + req.DomainID
	if req.DomainID == "" {
		ref = "fixture-dom-" + host
	}
	return VerifyResult{
		State:       "active",
		ReasonCode:  "",
		Message:     "所有权校验、CNAME 路由与模拟证书签发均已通过",
		OwnershipOK: true,
		RoutingOK:   true,
		DCVOK:       true,
		ProviderRef: ref,
		ValidUntil:  &validUntil,
		Retryable:   false,
		Details: map[string]any{
			"provider":       "fixture",
			"hostname":       host,
			"expected_cname": req.TargetCNAME,
			"attempt":        req.Attempt,
			"certificate":    "fixture-active-90d",
		},
	}, nil
}

// Detach 模拟撤销边缘域名映射并取消签发。
func (f *FixtureProvider) Detach(ctx context.Context, req DetachRequest) (DetachResult, error) {
	select {
	case <-ctx.Done():
		return DetachResult{Released: false, Message: "解绑请求已取消"}, ctx.Err()
	default:
	}
	return DetachResult{
		Released: true,
		Message:  "本地模拟已撤销边缘映射并取消证书签发",
		Details: map[string]any{
			"provider":     "fixture",
			"hostname":     req.Hostname,
			"provider_ref": req.ProviderRef,
		},
	}, nil
}

func hasKeyword(host, kw string) bool {
	if strings.HasPrefix(host, kw+".") || strings.Contains(host, "."+kw+".") {
		return true
	}
	if strings.HasPrefix(host, kw+"-") || strings.Contains(host, "."+kw+"-") || strings.Contains(host, "-"+kw) {
		return true
	}
	return false
}
