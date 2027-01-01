package config

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/secrets"
)

// Config 是 Linketic 各 Go 服务的统一运行时配置。
type Config struct {
	AppEnv    string
	Region    string
	BrandName string

	WebOrigin   string
	AppOrigin   string
	StaffOrigin string
	ShortHost   string
	FileHost    string
	SaaSTarget  string

	CoreAPIAddr               string
	StaffAPIAddr              string
	EdgeRouterAddr            string
	WorkerHealthAddr          string
	AnalyticsWorkerHealthAddr string

	PostgresDSN      string
	RedisURL         string
	ClickHouseDSN    string
	S3Endpoint       string
	S3PublicEndpoint string
	S3Bucket         string
	S3Region         string

	MailMode             string
	SMTPTestHost         string
	SMTPTestPort         int
	SMTPHost             string
	SMTPPort             int
	SMTPUsername         string
	SMTPPassword         string
	SMTPStartTLS         bool
	MailFrom             string
	SupportEmail         string
	AbuseEmail           string
	AWSRegion            string
	SESFromAddress       string
	SESAccessKeyID       string
	SESSecretAccessKey   string
	SESEndpointURL       string
	SESConfigurationSet  string
	SESWebhookSecret     string
	SNSTopicARNAllowlist string

	AuthMode           string
	GoogleClientID     string
	GoogleClientSecret string
	GoogleJWKSURL      string
	GitHubClientID     string
	GitHubClientSecret string
	GitHubRedirectURL  string

	ThreatMode         string
	WebRiskAPIKey      string
	WebRiskEndpointURL string

	FilescanMode      string
	ClamAVAddr        string
	FilescanHTTPURL   string
	FilescanHTTPToken string

	BillingMode         string
	StripeSecretKey     string
	StripeAPIBaseURL    string
	StripeWebhookSecret string
	StripePriceMapJSON  string

	DomainMode           string
	CloudflareAPIToken   string
	CloudflareZoneID     string
	CloudflareAPIBaseURL string
	CaddyAskAllowedCIDRs string

	ErrorBaseURL      string
	TrustedProxyCIDRs string

	StaffBootstrapEmail    string
	StaffBootstrapPassword string
	StaffBootstrapName     string

	UpgradeHelperCmd string
	UpgradeDir       string

	SessionSecret      string
	FieldEncryptionKey string
	AnalyticsDailyKey  string
	DevSecretsPath     string

	CookieSecure bool

	AllowRealEmail       bool
	AllowExternalPublish bool
	AllowPaidCheckout    bool
	UpgradeAllowLiveExec bool
	EnableGoogleOneTap   bool
	EnableSmartRouting   bool
	EnableWebhooks       bool
}

// Load 从环境变量加载配置；仅在 development/test 模式下允许从 .local/dev-secrets.json 补齐缺失密钥。
func Load() (Config, error) {
	isDocker := strings.EqualFold(strings.TrimSpace(os.Getenv("LINKETIC_DEPLOY_MODE")), "docker")
	appEnv := strings.TrimSpace(os.Getenv("APP_ENV"))
	if appEnv == "" {
		if isDocker {
			appEnv = "production"
		} else {
			appEnv = "development"
		}
	}
	isProdLike := isDocker || appEnv == "production"
	shortHost := envOr("SHORT_HOST", "s.gojet.test")
	saasFallback := "cname.edge.test"
	mailModeFallback := "mailpit"
	authModeFallback := "local_fixture"
	threatModeFallback := "fixture"
	billingModeFallback := "fixture"
	domainModeFallback := "fixture"
	mailFromFallback := "noreply@linketic.test"
	supportEmailFallback := "support@linketic.test"
	abuseEmailFallback := "abuse@linketic.test"
	if isDocker {
		mailModeFallback = "smtp"
		authModeFallback = "live"
		threatModeFallback = "webrisk"
		billingModeFallback = "stripe"
		domainModeFallback = "caddy"
		if strings.TrimSpace(os.Getenv("SHORT_HOST")) != "" {
			saasFallback = strings.TrimSpace(os.Getenv("SHORT_HOST"))
		} else {
			saasFallback = ""
		}
	}
	if isProdLike {
		mailFromFallback = ""
		supportEmailFallback = ""
		abuseEmailFallback = ""
	}
	webOrigin := envOr("WEB_ORIGIN", "http://127.0.0.1:4321")
	mailFrom := envOr("MAIL_FROM", mailFromFallback)
	supportEmail := envOr("SUPPORT_EMAIL", supportEmailFallback)
	abuseEmail := envOr("ABUSE_EMAIL", abuseEmailFallback)
	// 兼容旧版 v1.6.0 / v1.5.x 默认 @example.com 占位邮箱（含 RFC 5322 带显示名格式），避免存量 Docker/原生站长升级启动崩溃
	if appEnv == "production" {
		if u, err := url.Parse(strings.TrimSpace(webOrigin)); err == nil && strings.EqualFold(u.Scheme, "https") {
			if host := strings.TrimSpace(u.Hostname()); host != "" && !domainx.IsLocalOrTestHost(host) {
				reg := domainx.RegistrableDomain(host)
				if reg != "" && reg != "example.com" && reg != "example.org" && reg != "example.net" {
					legacyEmailFields := []struct {
						name string
						ptr  *string
					}{
						{name: "MAIL_FROM", ptr: &mailFrom},
						{name: "SUPPORT_EMAIL", ptr: &supportEmail},
						{name: "ABUSE_EMAIL", ptr: &abuseEmail},
					}
					for _, field := range legacyEmailFields {
						if isLegacyExampleComEmail(*field.ptr) {
							orig := strings.TrimSpace(*field.ptr)
							if at := strings.LastIndex(orig, "@"); at > 0 && at+1 < len(orig) {
								after := strings.TrimSpace(orig[at+1:])
								closing := ""
								if strings.HasSuffix(after, ">") {
									closing = ">"
								}
								derived := orig[:at+1] + reg + closing
								fmt.Fprintf(os.Stderr, "[config][WARN] 检测到旧版默认占位邮箱 %s=%q，已按 WEB_ORIGIN 主域临时兼容派生为 %q；建议尽快在 .env 或后台更新为真实可用邮箱\n", field.name, orig, derived)
								*field.ptr = derived
							}
						}
					}
				}
			}
		}
	}
	cfg := Config{
		AppEnv:                    appEnv,
		Region:                    envOr("REGION", "global"),
		BrandName:                 envOr("BRAND_NAME", "Linketic"),
		WebOrigin:                 webOrigin,
		AppOrigin:                 envOr("APP_ORIGIN", "http://127.0.0.1:5173"),
		StaffOrigin:               envOr("STAFF_ORIGIN", "http://127.0.0.1:5174"),
		ShortHost:                 shortHost,
		FileHost:                  envOr("FILE_HOST", "f.content.test"),
		SaaSTarget:                envOr("SAAS_TARGET", saasFallback),
		CoreAPIAddr:               envOr("CORE_API_ADDR", "127.0.0.1:18080"),
		EdgeRouterAddr:            envOr("EDGE_ROUTER_ADDR", "127.0.0.1:18081"),
		StaffAPIAddr:              envOr("STAFF_API_ADDR", "127.0.0.1:18082"),
		WorkerHealthAddr:          envOr("WORKER_HEALTH_ADDR", "127.0.0.1:18083"),
		AnalyticsWorkerHealthAddr: envOr("ANALYTICS_WORKER_HEALTH_ADDR", "127.0.0.1:18084"),
		PostgresDSN:               strings.TrimSpace(os.Getenv("POSTGRES_DSN")),
		RedisURL:                  strings.TrimSpace(os.Getenv("REDIS_URL")),
		ClickHouseDSN:             strings.TrimSpace(os.Getenv("CLICKHOUSE_DSN")),
		S3Endpoint:                strings.TrimSpace(os.Getenv("S3_ENDPOINT")),
		S3PublicEndpoint:          ResolveS3PublicEndpoint(os.Getenv("S3_PUBLIC_ENDPOINT"), os.Getenv("S3_PUBLIC_HOST"), envOr("APP_ORIGIN", "http://127.0.0.1:5173")),
		S3Bucket:                  strings.TrimSpace(os.Getenv("S3_PRIVATE_BUCKET")),
		S3Region:                  strings.TrimSpace(os.Getenv("S3_REGION")),
		MailMode:                  envOr("MAIL_MODE", mailModeFallback),
		SMTPTestHost:              envOr("SMTP_TEST_HOST", "127.0.0.1"),
		SMTPTestPort:              envIntOr("SMTP_TEST_PORT", 10259),
		SMTPHost:                  strings.TrimSpace(os.Getenv("SMTP_HOST")),
		SMTPPort:                  envIntOr("SMTP_PORT", 587),
		SMTPUsername:              strings.TrimSpace(os.Getenv("SMTP_USERNAME")),
		SMTPPassword:              os.Getenv("SMTP_PASSWORD"),
		SMTPStartTLS:              envBoolOr("SMTP_STARTTLS", true),
		MailFrom:                  mailFrom,
		SupportEmail:              supportEmail,
		AbuseEmail:                abuseEmail,
		AWSRegion:                 envOr("AWS_REGION", envOr("SES_REGION", "")),
		SESFromAddress:            strings.TrimSpace(os.Getenv("SES_FROM_ADDRESS")),
		SESAccessKeyID:            strings.TrimSpace(os.Getenv("SES_ACCESS_KEY_ID")),
		SESSecretAccessKey:        strings.TrimSpace(os.Getenv("SES_SECRET_ACCESS_KEY")),
		SESEndpointURL:            strings.TrimSpace(os.Getenv("SES_ENDPOINT_URL")),
		SESConfigurationSet:       strings.TrimSpace(os.Getenv("SES_CONFIGURATION_SET")),
		SESWebhookSecret:          strings.TrimSpace(os.Getenv("SES_WEBHOOK_SECRET")),
		SNSTopicARNAllowlist:      strings.TrimSpace(os.Getenv("SNS_TOPIC_ARN_ALLOWLIST")),
		AuthMode:                  envOr("AUTH_MODE", authModeFallback),
		GoogleClientID:            strings.TrimSpace(os.Getenv("GOOGLE_CLIENT_ID")),
		GoogleClientSecret:        strings.TrimSpace(os.Getenv("GOOGLE_CLIENT_SECRET")),
		GoogleJWKSURL:             strings.TrimSpace(os.Getenv("GOOGLE_JWKS_URL")),
		GitHubClientID:            strings.TrimSpace(os.Getenv("GITHUB_CLIENT_ID")),
		GitHubClientSecret:        strings.TrimSpace(os.Getenv("GITHUB_CLIENT_SECRET")),
		GitHubRedirectURL:         strings.TrimSpace(os.Getenv("GITHUB_REDIRECT_URL")),
		ThreatMode:                envOr("THREAT_MODE", threatModeFallback),
		WebRiskAPIKey:             strings.TrimSpace(os.Getenv("WEBRISK_API_KEY")),
		WebRiskEndpointURL:        strings.TrimSpace(os.Getenv("WEBRISK_ENDPOINT_URL")),
		FilescanMode:              envOr("FILESCAN_MODE", defaultFilescanMode(appEnv, isDocker)),
		ClamAVAddr:                strings.TrimSpace(os.Getenv("CLAMAV_ADDR")),
		FilescanHTTPURL:           strings.TrimSpace(os.Getenv("FILESCAN_HTTP_URL")),
		FilescanHTTPToken:         strings.TrimSpace(os.Getenv("FILESCAN_HTTP_TOKEN")),
		BillingMode:               envOr("BILLING_MODE", billingModeFallback),
		StripeSecretKey:           strings.TrimSpace(os.Getenv("STRIPE_SECRET_KEY")),
		StripeAPIBaseURL:          strings.TrimSpace(os.Getenv("STRIPE_API_BASE_URL")),
		StripeWebhookSecret:       strings.TrimSpace(os.Getenv("STRIPE_WEBHOOK_SECRET")),
		StripePriceMapJSON:        strings.TrimSpace(os.Getenv("STRIPE_PRICE_MAP_JSON")),
		DomainMode:                envOr("DOMAIN_MODE", domainModeFallback),
		CloudflareAPIToken:        strings.TrimSpace(os.Getenv("CLOUDFLARE_API_TOKEN")),
		CloudflareZoneID:          strings.TrimSpace(os.Getenv("CLOUDFLARE_ZONE_ID")),
		CloudflareAPIBaseURL:      strings.TrimSpace(os.Getenv("CLOUDFLARE_API_BASE_URL")),
		CaddyAskAllowedCIDRs:      strings.TrimSpace(os.Getenv("CADDY_ASK_ALLOWED_CIDRS")),
		ErrorBaseURL:              strings.TrimSpace(os.Getenv("ERROR_BASE_URL")),
		TrustedProxyCIDRs:         strings.TrimSpace(os.Getenv("TRUSTED_PROXY_CIDRS")),
		StaffBootstrapEmail:       strings.TrimSpace(os.Getenv("STAFF_BOOTSTRAP_EMAIL")),
		StaffBootstrapPassword:    os.Getenv("STAFF_BOOTSTRAP_PASSWORD"),
		StaffBootstrapName:        strings.TrimSpace(os.Getenv("STAFF_BOOTSTRAP_NAME")),
		UpgradeHelperCmd:          strings.TrimSpace(os.Getenv("UPGRADE_HELPER_CMD")),
		UpgradeDir:                envOr("UPGRADE_DIR", ""),
		SessionSecret:             strings.TrimSpace(os.Getenv("SESSION_SECRET")),
		FieldEncryptionKey:        strings.TrimSpace(os.Getenv("FIELD_ENCRYPTION_KEY")),
		AnalyticsDailyKey:         strings.TrimSpace(os.Getenv("ANALYTICS_DAILY_KEY")),
		DevSecretsPath:            strings.TrimSpace(os.Getenv("DEV_SECRETS_PATH")),
		CookieSecure:              envBoolOr("COOKIE_SECURE", appEnv == "production" || appEnv == "staging"),
		AllowRealEmail:            envBoolOr("ALLOW_REAL_EMAIL", false),
		AllowExternalPublish:      envBoolOr("ALLOW_EXTERNAL_PUBLISH", false),
		AllowPaidCheckout:         envBoolOr("ALLOW_PAID_CHECKOUT", false),
		UpgradeAllowLiveExec:      envBoolOr("UPGRADE_ALLOW_LIVE_EXEC", false),
		EnableGoogleOneTap:        envBoolOr("ENABLE_GOOGLE_ONETAP", false),
		EnableSmartRouting:        envBoolOr("ENABLE_SMART_ROUTING", false),
		EnableWebhooks:            envBoolOr("ENABLE_WEBHOOKS", false),
	}

	if (cfg.AppEnv == "development" || cfg.AppEnv == "test") && cfg.DevSecretsPath != "" {
		if ds, err := secrets.NewStore(cfg.DevSecretsPath).Load(); err == nil {
			if cfg.SessionSecret == "" {
				cfg.SessionSecret = ds.SessionSecret
			}
			if cfg.FieldEncryptionKey == "" {
				cfg.FieldEncryptionKey = ds.FieldEncryptionKey
			}
			if cfg.AnalyticsDailyKey == "" {
				cfg.AnalyticsDailyKey = ds.AnalyticsDailyKey
			}
		}
	}

	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate 执行严格的环境门禁检查（AT-004）。
// APP_ENV=production 时拒绝任何 fixture/mailpit、空密钥、弱密钥、非 HTTPS 或不安全 Cookie。
func (c Config) Validate() error {
	var errs []string

	switch c.AppEnv {
	case "development", "test", "staging", "production":
	default:
		errs = append(errs, fmt.Sprintf("不支持的 APP_ENV=%q（仅允许 development/test/staging/production）", c.AppEnv))
	}
	switch c.Region {
	case "global", "cn":
	default:
		errs = append(errs, fmt.Sprintf("不支持的 REGION=%q（仅允许 global/cn）", c.Region))
	}

	if c.AppEnv == "production" {
		if c.DevSecretsPath != "" {
			errs = append(errs, "生产环境禁止设置 DEV_SECRETS_PATH")
		}
		for name, mode := range map[string]string{
			"AUTH_MODE":     c.AuthMode,
			"THREAT_MODE":   c.ThreatMode,
			"BILLING_MODE":  c.BillingMode,
			"DOMAIN_MODE":   c.DomainMode,
			"MAIL_MODE":     c.MailMode,
			"FILESCAN_MODE": c.FilescanMode,
		} {
			lower := strings.ToLower(strings.TrimSpace(mode))
			if lower == "" || lower == "fixture" || lower == "local_fixture" || lower == "mailpit" || lower == "mock" || lower == "fake" {
				errs = append(errs, fmt.Sprintf("生产环境禁止 %s=%q", name, mode))
			}
		}
		if c.SessionSecret == "" {
			errs = append(errs, "生产环境缺少 SESSION_SECRET")
		} else if len(c.SessionSecret) < 32 {
			errs = append(errs, "生产环境 SESSION_SECRET 长度必须 >= 32")
		}
		if c.FieldEncryptionKey == "" {
			errs = append(errs, "生产环境缺少 FIELD_ENCRYPTION_KEY")
		} else if keyBytes, err := crypto.DecodeKey(c.FieldEncryptionKey); err != nil || len(keyBytes) != 32 {
			errs = append(errs, "生产环境 FIELD_ENCRYPTION_KEY 必须为 32 字节（base64 或 64 位 hex）")
		}
		if c.AnalyticsDailyKey == "" {
			errs = append(errs, "生产环境缺少 ANALYTICS_DAILY_KEY")
		} else if len(c.AnalyticsDailyKey) < 32 {
			errs = append(errs, "生产环境 ANALYTICS_DAILY_KEY 长度必须 >= 32")
		}
		if !c.CookieSecure {
			errs = append(errs, "生产环境必须启用 COOKIE_SECURE=true")
		}
		for name, origin := range map[string]string{
			"WEB_ORIGIN":   c.WebOrigin,
			"APP_ORIGIN":   c.AppOrigin,
			"STAFF_ORIGIN": c.StaffOrigin,
		} {
			if !strings.HasPrefix(strings.ToLower(origin), "https://") {
				errs = append(errs, fmt.Sprintf("生产环境 %s 必须使用 https://，当前=%q", name, origin))
				continue
			}
			if u, err := url.Parse(strings.TrimSpace(origin)); err != nil || u.Hostname() == "" {
				errs = append(errs, fmt.Sprintf("生产环境 %s 格式无效：%q", name, origin))
				continue
			} else if domainx.IsLocalOrTestHost(u.Hostname()) {
				errs = append(errs, fmt.Sprintf("生产环境 %s 禁止使用 .test 或本机回环域名：%q", name, origin))
			}
		}
		for name, host := range map[string]string{
			"SHORT_HOST":  c.ShortHost,
			"FILE_HOST":   c.FileHost,
			"SAAS_TARGET": c.SaaSTarget,
		} {
			h := strings.TrimSpace(host)
			if h == "" {
				continue
			}
			if strings.Contains(h, "://") || strings.ContainsAny(h, "/?# \t\r\n@:") {
				errs = append(errs, fmt.Sprintf("生产环境 %s 格式无效（仅允许纯域名，不含协议/路径/端口/冒号）：%q", name, host))
			} else if net.ParseIP(h) != nil || !strings.Contains(h, ".") {
				errs = append(errs, fmt.Sprintf("生产环境 %s 必须为有效域名（禁止裸 IP 或单标签主机）：%q", name, host))
			} else if domainx.IsLocalOrTestHost(h) {
				errs = append(errs, fmt.Sprintf("生产环境 %s 禁止使用 .test 或本机回环域名：%q", name, host))
			}
		}
		for name, optOrigin := range map[string]string{
			"API_ORIGIN":          strings.TrimSpace(os.Getenv("API_ORIGIN")),
			"EDGE_ORIGIN":         strings.TrimSpace(os.Getenv("EDGE_ORIGIN")),
			"GOOGLE_JWKS_URL":     c.GoogleJWKSURL,
			"GITHUB_REDIRECT_URL": c.GitHubRedirectURL,
			"SES_ENDPOINT_URL":    c.SESEndpointURL,
		} {
			if optOrigin == "" {
				continue
			}
			if !strings.HasPrefix(strings.ToLower(optOrigin), "https://") {
				errs = append(errs, fmt.Sprintf("生产环境 %s 必须使用 https://，当前=%q", name, optOrigin))
				continue
			}
			if u, err := url.Parse(optOrigin); err != nil || u.Hostname() == "" {
				errs = append(errs, fmt.Sprintf("生产环境 %s 格式无效：%q", name, optOrigin))
				continue
			} else if domainx.IsLocalOrTestHost(u.Hostname()) {
				errs = append(errs, fmt.Sprintf("生产环境 %s 禁止使用 .test 或本机回环域名：%q", name, optOrigin))
			}
		}
		if smtpH := strings.TrimSpace(c.SMTPHost); smtpH != "" {
			if strings.Contains(smtpH, "://") || strings.ContainsAny(smtpH, "/?# \t\r\n@") {
				errs = append(errs, fmt.Sprintf("生产环境 SMTP_HOST 格式无效：%q", c.SMTPHost))
			} else if domainx.IsLocalOrTestHost(smtpH) {
				errs = append(errs, fmt.Sprintf("生产环境 SMTP_HOST 禁止使用 .test 或本机回环域名：%q", c.SMTPHost))
			}
		}
		for name, addr := range map[string]string{
			"MAIL_FROM":     c.MailFrom,
			"SUPPORT_EMAIL": c.SupportEmail,
			"ABUSE_EMAIL":   c.AbuseEmail,
		} {
			a := strings.TrimSpace(addr)
			if a == "" {
				continue
			}
			if at := strings.LastIndex(a, "@"); at >= 0 && at+1 < len(a) {
				dom := strings.ToLower(strings.TrimRight(strings.TrimSpace(a[at+1:]), ">"))
				if dom == "test" || strings.HasSuffix(dom, ".test") ||
					dom == "localhost" || strings.HasSuffix(dom, ".localhost") ||
					dom == "example.com" || dom == "example.org" || dom == "example.net" {
					errs = append(errs, fmt.Sprintf("生产环境 %s 禁止使用占位或本机邮箱域：%q", name, addr))
				}
			}
		}
	}

	if c.AppEnv == "staging" {
		if c.DevSecretsPath != "" {
			errs = append(errs, "预发环境禁止设置 DEV_SECRETS_PATH")
		}
		if c.SessionSecret != "" && len(c.SessionSecret) < 32 {
			errs = append(errs, "预发环境 SESSION_SECRET 长度必须 >= 32")
		}
		if c.AnalyticsDailyKey != "" && len(c.AnalyticsDailyKey) < 32 {
			errs = append(errs, "预发环境 ANALYTICS_DAILY_KEY 长度必须 >= 32")
		}
	}

	if len(errs) > 0 {
		return errors.New("配置门禁校验失败：" + strings.Join(errs, "；"))
	}
	return nil
}

// IsDevOrTest 返回是否为本地开发或测试环境。
func (c Config) IsDevOrTest() bool {
	return c.AppEnv == "development" || c.AppEnv == "test"
}

// SessionCookieName 返回会话 Cookie 名称：
// 生产或启用 Secure 时强制使用 __Host-lk 前缀（配合 Secure + HttpOnly + SameSite=Lax + Path=/）；
// 仅本地 HTTP 127.0.0.1 开发/测试环境允许使用 lk_dev_session 避免 __Host- 在非 HTTPS 下被拒。
func (c Config) SessionCookieName() string {
	if c.AppEnv == "production" || c.CookieSecure {
		return "__Host-lk"
	}
	return "lk_dev_session"
}

func defaultFilescanMode(appEnv string, isDocker bool) string {
	if isDocker {
		return "clamav"
	}
	if appEnv == "development" || appEnv == "test" {
		return "fixture"
	}
	return ""
}

// ResolveS3PublicEndpoint 解析对象存储公网预签名端点：
// 优先使用 S3_PUBLIC_ENDPOINT；若为空且 S3_PUBLIC_HOST 非空，按 APP_ORIGIN 协议派生 <scheme>://<S3_PUBLIC_HOST>。
func ResolveS3PublicEndpoint(rawEndpoint, rawHost, appOrigin string) string {
	if ep := strings.TrimRight(strings.TrimSpace(rawEndpoint), "/"); ep != "" {
		return ep
	}
	host := strings.TrimSpace(rawHost)
	if host == "" {
		return ""
	}
	host = strings.TrimRight(host, "/")
	lowerHost := strings.ToLower(host)
	if strings.HasPrefix(lowerHost, "https://") || strings.HasPrefix(lowerHost, "http://") {
		return host
	}
	scheme := "https"
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(appOrigin)), "http://") {
		scheme = "http"
	}
	return scheme + "://" + host
}

func isLegacyExampleComEmail(addr string) bool {
	a := strings.TrimSpace(addr)
	if a == "" {
		return false
	}
	at := strings.LastIndex(a, "@")
	if at <= 0 || at+1 >= len(a) {
		return false
	}
	dom := strings.ToLower(strings.TrimRight(strings.TrimSpace(a[at+1:]), ">"))
	return dom == "example.com"
}

func envOr(key, fallback string) string {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	return v
}

func envIntOr(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}

func envBoolOr(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}
