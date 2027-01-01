package settings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/platform/domainx"
)

func allowTestHostMap(rawURL string) map[string]bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return nil
	}
	return map[string]bool{strings.ToLower(u.Hostname()): true}
}

// ErrExternalPublishDisabled 表示环境总开关 ALLOW_EXTERNAL_PUBLISH=false，禁止向外部域名服务发起写请求。
var ErrExternalPublishDisabled = errors.New("external_publish_disabled_by_env: 环境总开关 ALLOW_EXTERNAL_PUBLISH=false，禁止向外部域名供应商发起写请求")

// PaymentsRuntime 表示结合数据库设置与环境变量上限后的最终生效支付配置（平级支持支付宝、微信支付 v3 与 Stripe）。
type PaymentsRuntime struct {
	BillingMode          string            `json:"billing_mode"`
	EffectiveMode        string            `json:"effective_mode"` // live | sandbox | disabled
	DBAllowPaidCheckout  bool              `json:"db_allow_paid_checkout"`
	EnvAllowPaidCheckout bool              `json:"env_allow_paid_checkout"`
	EffectiveAllowPaid   bool              `json:"effective_allow_paid"`
	EnvLocked            bool              `json:"env_locked"`
	AlipayReady          bool              `json:"alipay_ready"`
	WechatReady          bool              `json:"wechat_ready"`
	StripeReady          bool              `json:"stripe_ready"`
	EnabledMethods       []string          `json:"enabled_payment_methods"`
	StripeEnabled        bool              `json:"stripe_enabled"`
	StripeSecretKey      string            `json:"-"`
	StripeWebhookSecret  string            `json:"-"`
	StripeAPIBaseURL     string            `json:"-"`
	StripePriceMap       map[string]string `json:"-"`
	StripePublishableKey string            `json:"-"`
	AlipayAppID          string            `json:"-"`
	AlipayPrivateKey     string            `json:"-"`
	AlipayPublicKey      string            `json:"-"`
	AlipayGatewayURL     string            `json:"-"`
	WechatMchID          string            `json:"-"`
	WechatAppID          string            `json:"-"`
	WechatMchSerialNo    string            `json:"-"`
	WechatPrivateKey     string            `json:"-"`
	WechatAPIV3Key       string            `json:"-"`
	WechatPublicKeyID    string            `json:"-"`
	WechatPublicKey      string            `json:"-"`
	WechatAPIBaseURL     string            `json:"-"`
	DisabledReason       string            `json:"disabled_reason,omitempty"`
}

// EffectivePayments 合并数据库 payments 设置与环境总开关 ALLOW_PAID_CHECKOUT。
// 铁律：当环境总开关关闭时，后台绝不能放开真实收款；支付宝/微信/Stripe 三个通道独立判定就绪态。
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
		EnabledMethods:       []string{},
		StripeEnabled:        v.StripeEnabled,
		StripeSecretKey:      strings.TrimSpace(sec.StripeSecretKey),
		StripeWebhookSecret:  strings.TrimSpace(sec.StripeWebhookSecret),
		StripeAPIBaseURL:     strings.TrimSpace(v.StripeAPIBaseURL),
		StripePriceMap:       v.StripePriceMap,
		StripePublishableKey: strings.TrimSpace(v.StripePublishableKey),
		AlipayAppID:          strings.TrimSpace(v.AlipayAppID),
		AlipayPrivateKey:     strings.TrimSpace(sec.AlipayPrivateKey),
		AlipayPublicKey:      strings.TrimSpace(sec.AlipayPublicKey),
		AlipayGatewayURL:     strings.TrimSpace(v.AlipayGatewayURL),
		WechatMchID:          strings.TrimSpace(v.WechatMchID),
		WechatAppID:          strings.TrimSpace(v.WechatAppID),
		WechatMchSerialNo:    strings.TrimSpace(v.WechatMchSerialNo),
		WechatPrivateKey:     strings.TrimSpace(sec.WechatPrivateKey),
		WechatAPIV3Key:       strings.TrimSpace(sec.WechatAPIV3Key),
		WechatPublicKeyID:    strings.TrimSpace(v.WechatPublicKeyID),
		WechatPublicKey:      strings.TrimSpace(sec.WechatPublicKey),
		WechatAPIBaseURL:     strings.TrimSpace(v.WechatAPIBaseURL),
	}
	if rt.StripePriceMap == nil {
		rt.StripePriceMap = map[string]string{}
	}

	rt.AlipayReady = v.AlipayEnabled && rt.AlipayAppID != "" && rt.AlipayPrivateKey != "" && rt.AlipayPublicKey != ""
	rt.WechatReady = v.WechatEnabled && rt.WechatMchID != "" && rt.WechatAppID != "" && rt.WechatMchSerialNo != "" &&
		rt.WechatPrivateKey != "" && rt.WechatAPIV3Key != "" && rt.WechatPublicKeyID != "" && rt.WechatPublicKey != ""
	rt.StripeReady = v.StripeEnabled && rt.StripeSecretKey != "" && rt.StripeWebhookSecret != ""

	switch mode {
	case "disabled":
		rt.DisabledReason = "后台已设为暂未开售或停用结账。"
	case "fixture", "sandbox":
		if s.Config.IsDevOrTest() && v.AllowPaidCheckout {
			rt.EffectiveMode = "sandbox"
			rt.EffectiveAllowPaid = true
			rt.EnabledMethods = []string{"alipay", "wechat_pay", "card"}
		} else if !s.Config.IsDevOrTest() {
			rt.EnvLocked = true
			rt.DisabledReason = "非开发/测试环境禁止启用沙箱模拟结账。"
		} else {
			rt.DisabledReason = "后台未开启允许结账开关。"
		}
	case "live", "stripe":
		if rt.AlipayReady {
			rt.EnabledMethods = append(rt.EnabledMethods, "alipay")
		}
		if rt.WechatReady {
			rt.EnabledMethods = append(rt.EnabledMethods, "wechat_pay")
		}
		if rt.StripeReady {
			rt.EnabledMethods = append(rt.EnabledMethods, "card")
		}
		if !s.Config.AllowPaidCheckout {
			rt.EnvLocked = true
			rt.DisabledReason = "环境总开关 ALLOW_PAID_CHECKOUT=false，禁止发起真实付款。"
		} else if !v.AllowPaidCheckout {
			rt.DisabledReason = "后台未开启允许发起付费结账开关。"
		} else if len(rt.EnabledMethods) == 0 {
			rt.DisabledReason = "尚未启用并完整配置任何支付通道（支付宝、微信支付或 Stripe）。"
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
		return v, sec, true, "环境总开关 ALLOW_EXTERNAL_PUBLISH=false，禁止向外部 Cloudflare 发起验证/解绑写请求。"
	}
	return v, sec, false, "当前生效模式：" + mode
}

// ResolveDomainProvider 实时读取 system_settings('domains') 并构造域名适配器。
// 铁律：DB 读失败 fail-closed；mode=cloudflare 且 ALLOW_EXTERNAL_PUBLISH=false 时严禁构造外部客户端，直接返回 ErrExternalPublishDisabled。
func (s *Service) ResolveDomainProvider(ctx context.Context) (domainadapter.Provider, string, error) {
	v, sec, _, _, err := s.LoadDomainsStrict(ctx)
	if err != nil {
		return nil, "", err
	}
	mode := strings.ToLower(strings.TrimSpace(v.DomainMode))
	switch mode {
	case "cloudflare":
		if !s.Config.AllowExternalPublish {
			return nil, "cloudflare", fmt.Errorf("%w (mode=cloudflare)", ErrExternalPublishDisabled)
		}
		p, pErr := domainadapter.NewCloudflareProvider(sec.CloudflareAPIToken, v.CloudflareZoneID, v.CloudflareAPIBaseURL)
		if pErr != nil {
			return nil, "cloudflare", fmt.Errorf("domain_provider_config_invalid: %w", pErr)
		}
		if s.Config.IsDevOrTest() && strings.TrimSpace(v.CloudflareAPIBaseURL) != "" {
			p.HTTPClient = domainx.NewSSRFSafeHTTPClient(nil, 12*time.Second, allowTestHostMap(v.CloudflareAPIBaseURL))
		}
		return p, "cloudflare", nil
	case "caddy":
		return domainadapter.NewCaddyProvider(), "caddy", nil
	case "fixture", "":
		p, pErr := domainadapter.NewFixtureProvider(s.Config.AppEnv)
		if pErr != nil {
			return nil, "fixture", pErr
		}
		return p, "fixture", nil
	default:
		return nil, mode, fmt.Errorf("domain_provider_config_invalid: 不支持的域名模式 %q", mode)
	}
}

// ResolveThreatScanner 实时读取 system_settings('security') 并构造 URL 威胁检测适配器（DB 读失败 fail-closed）。
func (s *Service) ResolveThreatScanner(ctx context.Context) (threat.Scanner, string, error) {
	v, sec, _, _, err := s.LoadSecurityStrict(ctx)
	if err != nil {
		return nil, "", err
	}
	mode := strings.ToLower(strings.TrimSpace(v.ThreatMode))
	switch mode {
	case "disabled":
		return nil, "disabled", nil
	case "webrisk", "web_risk":
		if strings.TrimSpace(sec.WebRiskAPIKey) == "" {
			return nil, "webrisk", fmt.Errorf("threat_scanner_config_invalid: 已显式启用 Google Web Risk 威胁检测但缺少 API Key")
		}
		scCfg := threat.WebRiskConfig{
			APIKey:      sec.WebRiskAPIKey,
			EndpointURL: v.WebRiskEndpointURL,
		}
		if s.Config.IsDevOrTest() && strings.TrimSpace(v.WebRiskEndpointURL) != "" {
			scCfg.HTTPClient = domainx.NewSSRFSafeHTTPClient(nil, 8*time.Second, allowTestHostMap(v.WebRiskEndpointURL))
		}
		sc, sErr := threat.NewWebRiskScanner(scCfg)
		if sErr != nil {
			return nil, "webrisk", fmt.Errorf("threat_scanner_config_invalid: %w", sErr)
		}
		return sc, "webrisk", nil
	case "fixture", "":
		sc, sErr := threat.NewFixtureScanner(s.Config.AppEnv)
		if sErr != nil {
			return nil, "fixture", sErr
		}
		return sc, "fixture", nil
	default:
		return nil, mode, fmt.Errorf("threat_scanner_config_invalid: 不支持的威胁检测模式 %q", mode)
	}
}

// ResolveFileScanner 实时读取 system_settings('security') 并构造文件安全扫描适配器（DB 读失败 fail-closed）。
func (s *Service) ResolveFileScanner(ctx context.Context) (filescan.Scanner, string, error) {
	v, sec, _, _, err := s.LoadSecurityStrict(ctx)
	if err != nil {
		return nil, "", err
	}
	mode := strings.ToLower(strings.TrimSpace(v.FilescanMode))
	switch mode {
	case "disabled":
		return nil, "disabled", nil
	case "clamav":
		if strings.TrimSpace(v.ClamAVAddr) == "" {
			return nil, "clamav", fmt.Errorf("file_scanner_config_invalid: 已显式启用 ClamAV 文件扫描但缺少服务地址")
		}
		sc, sErr := filescan.NewClamAVScanner(v.ClamAVAddr)
		if sErr != nil {
			return nil, "clamav", fmt.Errorf("file_scanner_config_invalid: %w", sErr)
		}
		// Docker 内网 ClamAV（与启动期运维环境变量 CLAMAV_ADDR 完全一致）或本地测试环境允许私有地址拨号；
		// 其余后台动态修改的陌生地址强制走防 SSRF/DNS 重绑定拨号器。
		if s.Config.IsDevOrTest() || (strings.TrimSpace(s.Config.ClamAVAddr) != "" && strings.EqualFold(strings.TrimSpace(v.ClamAVAddr), strings.TrimSpace(s.Config.ClamAVAddr))) {
			sc.Dialer = &net.Dialer{Timeout: 15 * time.Second}
		}
		return sc, "clamav", nil
	case "http":
		if strings.TrimSpace(v.FilescanHTTPURL) == "" {
			return nil, "http", fmt.Errorf("file_scanner_config_invalid: 已显式启用 HTTP 文件扫描但缺少接口地址")
		}
		var hc = domainx.NewSSRFSafeHTTPClient(nil, 15*time.Second, nil)
		if s.Config.IsDevOrTest() {
			hc = domainx.NewSSRFSafeHTTPClient(nil, 15*time.Second, allowTestHostMap(v.FilescanHTTPURL))
		}
		sc, sErr := filescan.NewHTTPScanner(v.FilescanHTTPURL, sec.FilescanHTTPToken, hc)
		if sErr != nil {
			return nil, "http", fmt.Errorf("file_scanner_config_invalid: %w", sErr)
		}
		return sc, "http", nil
	case "fixture", "":
		sc, sErr := filescan.NewFixtureScanner(s.Config.AppEnv)
		if sErr != nil {
			return nil, "fixture", sErr
		}
		return sc, "fixture", nil
	default:
		return nil, mode, fmt.Errorf("file_scanner_config_invalid: 不支持的文件扫描模式 %q", mode)
	}
}

// EffectiveStorageConfig 按“DB 优先、环境变量兜底”合并对象存储启动配置。
// 注意：DB 读取或解密失败时直接返回错误，严禁静默覆盖或伪造配置。
func (s *Service) EffectiveStorageConfig(ctx context.Context) (storage.Config, error) {
	cfg := storage.ConfigFromEnv(s.Config.S3Endpoint, s.Config.S3Bucket, s.Config.S3Region)
	if cfg.PublicEndpoint == "" {
		cfg.PublicEndpoint = strings.TrimRight(strings.TrimSpace(s.Config.S3PublicEndpoint), "/")
	}
	v, sec, _, _, exists, err := s.LoadStorageStrict(ctx)
	if err != nil {
		return storage.Config{}, err
	}
	if exists {
		if ep := strings.TrimRight(strings.TrimSpace(v.S3Endpoint), "/"); ep != "" {
			cfg.Endpoint = ep
		}
		if pep := strings.TrimRight(strings.TrimSpace(v.S3PublicEndpoint), "/"); pep != "" {
			cfg.PublicEndpoint = pep
		}
		if b := strings.TrimSpace(v.S3Bucket); b != "" {
			cfg.Bucket = b
		}
		if r := strings.TrimSpace(v.S3Region); r != "" {
			cfg.Region = r
		}
		if ak := strings.TrimSpace(v.S3AccessKeyID); ak != "" {
			cfg.AccessKey = ak
		}
		if sk := strings.TrimSpace(sec.S3SecretAccessKey); sk != "" {
			cfg.SecretKey = sk
		}
	}
	return cfg, nil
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
	if ghRedirect == "" && strings.TrimSpace(s.Config.AppOrigin) != "" {
		ghRedirect = strings.TrimRight(strings.TrimSpace(s.Config.AppOrigin), "/") + "/auth/github/callback"
	}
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

	var oauthHTTP = domainx.NewSSRFSafeHTTPClient(nil, 10*time.Second, nil)
	if s.Config.IsDevOrTest() && strings.TrimSpace(s.Config.GoogleJWKSURL) != "" {
		oauthHTTP = domainx.NewSSRFSafeHTTPClient(nil, 10*time.Second, allowTestHostMap(s.Config.GoogleJWKSURL))
	}
	lp, err := oauth.NewLiveProvider(oauth.LiveConfig{
		GoogleClientID:     gClientID,
		GoogleJWKSURL:      s.Config.GoogleJWKSURL,
		GitHubClientID:     ghClientID,
		GitHubClientSecret: ghSecret,
		GitHubRedirectURL:  ghRedirect,
		HTTPClient:         oauthHTTP,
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

// localizeBoolZH 将布尔值格式化为简体中文开关描述。
func localizeBoolZH(v bool) string {
	if v {
		return "已开放"
	}
	return "已关闭"
}

// localizeModeZH 将常见运行模式枚举格式化为简体中文说明。
func localizeModeZH(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "live":
		return "正式生产模式"
	case "local_fixture", "fixture":
		return "本地测试模式"
	case "sandbox":
		return "沙箱测试模式"
	case "oidc":
		return "标准 OIDC 模式"
	case "stripe":
		return "Stripe 支付"
	case "smtp":
		return "SMTP 邮件服务"
	case "ses":
		return "AWS SES 邮件服务"
	case "mailpit":
		return "本地 Mailpit 收件箱"
	case "cloudflare":
		return "Cloudflare 托管"
	case "caddy":
		return "Caddy 自动证书"
	case "webrisk", "web_risk":
		return "Google Web Risk"
	case "clamav":
		return "ClamAV 反病毒"
	case "http":
		return "HTTP 扫描服务"
	case "disabled", "":
		return "已停用"
	default:
		return mode
	}
}

// BuildModuleRuntimeMeta 生成指定设置模块的权威生效方式与锁状态说明。
func (s *Service) BuildModuleRuntimeMeta(ctx context.Context, module string) RuntimeMetaInfo {
	switch module {
	case KeyGeneral:
		g, _, _, _ := s.LoadGeneral(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("注册：%s；密码最小 %d 位；认证模式：%s（即时生效）", localizeBoolZH(s.effectiveAllowRegistration(ctx, g)), g.MinPasswordLength, localizeModeZH(g.AuthMode)),
		}
	case KeyAppearance:
		ap, _, _ := s.LoadSiteAppearance(ctx)
		themeLabel := "跟随系统"
		if ap.ThemeDefault == "light" {
			themeLabel = "浅色模式"
		} else if ap.ThemeDefault == "dark" {
			themeLabel = "深色模式"
		}
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("默认主题：%s；允许用户切换：%s（即时生效）", themeLabel, localizeBoolZH(ap.AllowUserThemeSwitch)),
		}
	case KeyMail:
		_, mode, locked, summary := s.EffectiveMailGuard(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        locked,
			EffectiveSummary: fmt.Sprintf("模式：%s · %s", localizeModeZH(mode), summary),
		}
	case KeyPayments:
		rt := s.EffectivePayments(ctx)
		var readyNames []string
		for _, m := range rt.EnabledMethods {
			switch m {
			case "alipay":
				readyNames = append(readyNames, "支付宝")
			case "wechat_pay":
				readyNames = append(readyNames, "微信支付")
			case "card":
				readyNames = append(readyNames, "Stripe")
			}
		}
		sum := fmt.Sprintf("配置模式：%s · 生效模式：%s", localizeModeZH(rt.BillingMode), localizeModeZH(rt.EffectiveMode))
		if len(readyNames) > 0 {
			sum += " · 已就绪渠道：" + strings.Join(readyNames, "、")
		}
		if rt.DisabledReason != "" {
			sum += "（" + rt.DisabledReason + "）"
		}
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        rt.EnvLocked,
			EffectiveSummary: sum,
		}
	case KeyDomains:
		v, _, locked, _ := s.EffectiveDomainRuntime(ctx)
		summary := "当前生效模式：" + localizeModeZH(v.DomainMode)
		if locked {
			summary = "环境总开关 ALLOW_EXTERNAL_PUBLISH=false，禁止向外部 Cloudflare 发起验证/解绑写请求。"
		}
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        locked,
			EffectiveSummary: fmt.Sprintf("%s（仅 domain_mode 与 Cloudflare 凭据由 Worker 逐任务热读取；short_host / file_host / saas_target / caddy_ask_allowed_cidrs 仅环境变量生效；reserved_root_domains 当前仅存档未接入运行期拦截）", summary),
		}
	case KeyStorage:
		return RuntimeMetaInfo{
			ApplyMode:        "restart_required",
			EnvLocked:        false,
			EffectiveSummary: "对象存储连接（S3 Endpoint/Public Endpoint/Bucket/Region/AccessKey/SecretKey）在 core-api、worker 与 edge-router 启动时按 DB 优先/环境变量兜底读取，变更需重启生效；分发参数（签名 TTL、最大上传、禁用扩展名、默认跳转码/短码长度、自定义短码、阅后即焚、智能路由、Webhook 开关）当前仅存档未接入运行期策略。",
		}
	case KeySecurity:
		sec, _, _, _ := s.LoadSecurity(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("URL 威胁检测：%s；文件扫描：%s（扫描模式与凭据由 Worker 逐任务热读取；trusted_proxy_cidrs 仅环境变量生效；auto_review_*、blocked_domains/keywords/ips、reserved_slugs 当前仅存档未接入运行期策略）", localizeModeZH(sec.ThreatMode), localizeModeZH(sec.FilescanMode)),
		}
	case KeyOperations:
		ops, _, _ := s.LoadOperations(ctx)
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: fmt.Sprintf("客户工单：%s；限频：%d/10m（即时生效）", localizeBoolZH(ops.TicketsEnabled), ops.TicketsRateLimitPer10m),
		}
	default:
		return RuntimeMetaInfo{
			ApplyMode:        "realtime",
			EnvLocked:        false,
			EffectiveSummary: "保存后即时生效。",
		}
	}
}
