package settings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/linketic/linketic/internal/adapter/oauth"
)

// PaymentsRuntime 表示结合数据库设置与环境变量上限后的最终生效支付配置。
type PaymentsRuntime struct {
	BillingMode               string            `json:"billing_mode"`
	EffectiveMode             string            `json:"effective_mode"` // live | sandbox | disabled
	DBAllowPaidCheckout       bool              `json:"db_allow_paid_checkout"`
	EnvAllowPaidCheckout      bool              `json:"env_allow_paid_checkout"`
	EffectiveAllowPaid        bool              `json:"effective_allow_paid"`
	EnvLocked                 bool              `json:"env_locked"`
	StripeSecretKey           string            `json:"-"`
	StripeWebhookSecret       string            `json:"-"`
	StripeAPIBaseURL          string            `json:"-"`
	StripePriceMap            map[string]string `json:"-"`
	StripePublishableKey      string            `json:"-"`
	DisabledReason            string            `json:"disabled_reason,omitempty"`
}

// EffectivePayments 合并数据库 payments 设置与环境总开关 ALLOW_PAID_CHECKOUT。
// 铁律：当环境总开关关闭时，后台绝不能放开真实 Stripe 收款。
func (s *Service) EffectivePayments(ctx context.Context) PaymentsRuntime {
	v, sec, _, _ := s.LoadPayments(ctx)
	mode := strings.ToLower(strings.TrimSpace(v.BillingMode))
	if mode == "" {
		mode = "disabled"
	}
	rt := PaymentsRuntime{
		BillingMode:          mode,
		EffectiveMode:        "disabled",
		DBAllowPaidCheckout:  v.AllowPaidCheckout,
		EnvAllowPaidCheckout: s.Config.AllowPaidCheckout,
		StripeSecretKey:      strings.TrimSpace(sec.StripeSecretKey),
		StripeWebhookSecret:  strings.TrimSpace(sec.StripeWebhookSecret),
		StripeAPIBaseURL:     strings.TrimSpace(v.StripeAPIBaseURL),
		StripePriceMap:       v.StripePriceMap,
		StripePublishableKey: strings.TrimSpace(v.StripePublishableKey),
	}
	if rt.StripePriceMap == nil {
		rt.StripePriceMap = map[string]string{}
	}

	switch mode {
	case "disabled":
		rt.DisabledReason = "后台已设为暂未开售或停用结账。"
	case "fixture", "sandbox":
		if s.Config.IsDevOrTest() && v.AllowPaidCheckout {
			rt.EffectiveMode = "sandbox"
			rt.EffectiveAllowPaid = true
		} else if !s.Config.IsDevOrTest() {
			rt.EnvLocked = true
			rt.DisabledReason = "非开发/测试环境禁止启用沙箱模拟结账。"
		} else {
			rt.DisabledReason = "后台未开启允许结账开关。"
		}
	case "stripe":
		if !s.Config.AllowPaidCheckout {
			rt.EnvLocked = true
			rt.DisabledReason = "环境总开关 ALLOW_PAID_CHECKOUT=false，禁止发起真实付款。"
		} else if !v.AllowPaidCheckout {
			rt.DisabledReason = "后台未开启允许发起付费结账开关。"
		} else if rt.StripeSecretKey == "" {
			rt.DisabledReason = "尚未配置 Stripe Secret Key。"
		} else {
			rt.EffectiveMode = "live"
			rt.EffectiveAllowPaid = true
		}
	default:
		rt.DisabledReason = "未知计费模式：" + mode
	}
	return rt
}

// EffectiveMailGuard 返回邮件环境总开关约束状态。
func (s *Service) EffectiveMailGuard(ctx context.Context) (envAllowed bool, mode string, envLocked bool, summary string) {
	mv, _, _, _ := s.LoadMail(ctx)
	mode = strings.ToLower(strings.TrimSpace(mv.MailMode))
	envAllowed = s.Config.AllowRealEmail
	if (mode == "smtp" || mode == "ses") && !envAllowed {
		return false, mode, true, "环境总开关 ALLOW_REAL_EMAIL=false，后台无法放开真实外部发信。"
	}
	if mode == "disabled" {
		return envAllowed, mode, false, "后台已停用邮件发送。"
	}
	if mode == "mailpit" {
		return envAllowed, mode, false, "当前使用本地隔离 Mailpit 收件箱。"
	}
	return envAllowed, mode, false, "外部邮件发送已获环境与后台双重允许。"
}

// EffectiveDomainRuntime 返回域名适配器运行时生效配置与环境约束。
func (s *Service) EffectiveDomainRuntime(ctx context.Context) (DomainsValue, DomainsSecrets, bool, string) {
	v, sec, _, _ := s.LoadDomains(ctx)
	mode := strings.ToLower(strings.TrimSpace(v.DomainMode))
	if mode == "cloudflare" && !s.Config.AllowExternalPublish {
		return v, sec, true, "环境总开关 ALLOW_EXTERNAL_PUBLISH=false，禁止向外部 Cloudflare 写入域名配置。"
	}
	return v, sec, false, "当前生效模式：" + mode
}

type cachedOAuth struct {
	mu       sync.RWMutex
	digest   string
	provider oauth.Provider
}

var oauthCache sync.Map // map[*Service]*cachedOAuth

// ResolveOAuthProvider 按数据库 general 设置与启动 Config 实时解析 OAuth 适配器（带摘要缓存保留 JWKS）。
// 返回 provider=nil 表示对应提供商当前被关闭或未配置凭证。
func (s *Service) ResolveOAuthProvider(ctx context.Context, targetProvider string) (oauth.Provider, bool, error) {
	g, sec, _, _ := s.LoadGeneral(ctx)
	target := strings.ToLower(strings.TrimSpace(targetProvider))

	switch target {
	case "google":
		if !g.GoogleEnabled {
			return nil, false, nil
		}
	case "github":
		if !g.GitHubEnabled {
			return nil, false, nil
		}
	}

	mode := strings.ToLower(strings.TrimSpace(g.AuthMode))
	if mode == "local_fixture" {
		if !s.Config.IsDevOrTest() {
			return nil, false, fmt.Errorf("非开发/测试环境禁止启用 local_fixture 社交登录")
		}
		p, err := oauth.NewLocalFixtureProvider(s.Config.AppEnv)
		return p, err == nil, err
	}
	if mode != "live" && mode != "oidc" {
		return nil, false, nil
	}

	gClientID := strings.TrimSpace(g.GoogleClientID)
	ghClientID := strings.TrimSpace(g.GitHubClientID)
	ghSecret := strings.TrimSpace(sec.GitHubClientSecret)
	ghRedirect := strings.TrimSpace(g.GitHubRedirectURL)
	if target == "google" && gClientID == "" {
		return nil, false, nil
	}
	if target == "github" && (ghClientID == "" || ghSecret == "") {
		return nil, false, nil
	}

	// 计算摘要缓存 LiveProvider，保留 Google JWKS 缓存并支持后台修改凭证后热切换
	keyRaw, _ := json.Marshal([]string{gClientID, s.Config.GoogleJWKSURL, ghClientID, ghSecret, ghRedirect})
	sum := sha256.Sum256(keyRaw)
	digest := hex.EncodeToString(sum[:])

	entryAny, _ := oauthCache.LoadOrStore(s, &cachedOAuth{})
	entry := entryAny.(*cachedOAuth)
	entry.mu.RLock()
	if entry.digest == digest && entry.provider != nil {
		p := entry.provider
		entry.mu.RUnlock()
		return p, true, nil
	}
	entry.mu.RUnlock()

	lp, err := oauth.NewLiveProvider(oauth.LiveConfig{
		GoogleClientID:     gClientID,
		GoogleJWKSURL:      s.Config.GoogleJWKSURL,
		GitHubClientID:     ghClientID,
		GitHubClientSecret: ghSecret,
		GitHubRedirectURL:  ghRedirect,
	})
	if err != nil {
		return nil, false, err
	}
	entry.mu.Lock()
	entry.digest = digest
	entry.provider = lp
	entry.mu.Unlock()
	return lp, true, nil
}

// RuntimeMetaInfo 返回后台各设置模块 GET 响应附带的统一运行时元数据（生效方式 / 环境锁）。
type RuntimeMetaInfo struct {
	ApplyMode        string `json:"apply_mode"` // realtime | restart_required
	EnvLocked        bool   `json:"env_locked"`
	EffectiveSummary string `json:"effective_summary"`
}

// BuildModuleRuntimeMeta 生成指定设置模块的权威生效方式与锁状态说明。
func (s *Service) BuildModuleRuntimeMeta(ctx context.Context, module string) RuntimeMetaInfo {
	switch module {
	case KeyGeneral:
		g, _, _, _ := s.LoadGeneral(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("注册：%v；密码最小 %d 位；认证模式：%s（即时生效）", g.AllowRegistration, g.MinPasswordLength, g.AuthMode),
		}
	case KeyMail:
		_, mode, locked, summary := s.EffectiveMailGuard(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        locked,
			EffectiveSummary: fmt.Sprintf("模式：%s · %s", mode, summary),
		}
	case KeyPayments:
		rt := s.EffectivePayments(ctx)
		sum := fmt.Sprintf("配置模式：%s · 生效模式：%s", rt.BillingMode, rt.EffectiveMode)
		if rt.DisabledReason != "" {
			sum += "（" + rt.DisabledReason + "）"
		}
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        rt.EnvLocked,
			EffectiveSummary: sum,
		}
	case KeyDomains:
		_, _, locked, summary := s.EffectiveDomainRuntime(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        locked,
			EffectiveSummary: summary,
		}
	case KeyStorage:
		return RuntimeMetaInfo{
			ApplyMode:        "restart_required",
			EnvLocked:        false,
			EffectiveSummary: "对象存储连接（S3 Endpoint/Bucket/密钥）变更需重启 core-api 与 worker 后生效；分发参数即时生效。",
		}
	case KeySecurity:
		sec, _, _, _ := s.LoadSecurity(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("URL 威胁检测：%s；文件扫描：%s（Worker 逐任务热读取，信任代理 CIDR 需重启生效）", sec.ThreatMode, sec.FilescanMode),
		}
	case KeyOperations:
		ops, _, _ := s.LoadOperations(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("客户工单：%v；限频：%d/10m（即时生效）", ops.TicketsEnabled, ops.TicketsRateLimitPer10m),
		}
	default:
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: "保存后即时生效。",
		}
	}
}
