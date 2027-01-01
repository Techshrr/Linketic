package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/version"
)

const (
	KeyGeneral    = "general"
	KeyMail       = "mail"
	KeyPayments   = "payments"
	KeyLegal      = "legal"
	KeySEO        = "seo"
	KeyStorage    = "storage"
	KeyDomains    = "domains"
	KeySecurity   = "security"
	KeyOperations = "operations"

	// 分级员工会话超时默认值与允许范围。
	DefaultSuperAdminIdleMinutes = 60
	DefaultStaffIdleMinutes      = 30
	DefaultStaffSessionTTLHours  = 8
	MinIdleMinutes               = 15
	MaxSuperAdminIdleMinutes     = 480
	MaxStaffIdleMinutes          = 240
	MinStaffSessionTTLHours      = 2
	MaxStaffSessionTTLHours      = 72
)

// SEOPageOverride 表示单页 SEO 覆盖规则。
type SEOPageOverride struct {
	Path        string `json:"path"`
	Title       string `json:"title"`
	Keywords    string `json:"keywords"`
	Description string `json:"description"`
}

// SEOFAQItem 表示用于 GEO / FAQPage JSON-LD / llms.txt 的问答条目。
type SEOFAQItem struct {
	Question string `json:"question"`
	Answer   string `json:"answer"`
}

// SEOValue 表示全站 SEO 与推广设置（含 GEO 与 AI 爬虫策略）。
type SEOValue struct {
	SiteTitle              string            `json:"site_title"`
	TitleTemplate          string            `json:"title_template"`
	MetaKeywords           string            `json:"meta_keywords"`
	MetaDescription        string            `json:"meta_description"`
	OGTitle                string            `json:"og_title"`
	OGDescription          string            `json:"og_description"`
	OGImageURL             string            `json:"og_image_url"`
	TwitterCard            string            `json:"twitter_card"`
	CanonicalOrigin        string            `json:"canonical_origin"`
	CanonicalOriginCustom  bool              `json:"canonical_origin_custom,omitempty"`
	AllowIndexing          bool              `json:"allow_indexing"`
	AllowAICrawlers        bool              `json:"allow_ai_crawlers"`
	AICrawlerPolicy        string            `json:"ai_crawler_policy"` // allow_all | search_only | disallow_all
	GoogleSiteVerification string            `json:"google_site_verification"`
	BingSiteVerification   string            `json:"bing_site_verification"`
	BaiduSiteVerification  string            `json:"baidu_site_verification"`
	LLMSSummary            string            `json:"llms_summary"`
	GeoEntitySummary       string            `json:"geo_entity_summary"`
	GeoTargetAudience      string            `json:"geo_target_audience"`
	GeoKeyCapabilities     []string          `json:"geo_key_capabilities"`
	GeoSameAs              []string          `json:"geo_same_as"`
	GeoFaqs                []SEOFAQItem      `json:"geo_faqs"`
	PageOverrides          []SEOPageOverride `json:"page_overrides"`
}

// LegalDocSlugs 定义 9 份官方标准法律文档标识与中文标题。
var LegalDocSlugs = []struct {
	Slug  string
	Title string
}{
	{Slug: "terms", Title: "服务条款"},
	{Slug: "privacy", Title: "隐私政策"},
	{Slug: "aup", Title: "可接受使用政策"},
	{Slug: "abuse", Title: "滥用与违规举报政策"},
	{Slug: "billing", Title: "计费与退款政策"},
	{Slug: "cookies", Title: "Cookie 与存储说明"},
	{Slug: "dpa", Title: "数据处理协议（DPA）"},
	{Slug: "retention", Title: "数据保留与删除政策"},
	{Slug: "sla", Title: "服务可用性说明（SLA）"},
}

var legalSlugTitleMap = func() map[string]string {
	m := make(map[string]string, len(LegalDocSlugs))
	for _, d := range LegalDocSlugs {
		m[d.Slug] = d.Title
	}
	return m
}()

// IsValidLegalSlug 校验法律文档标识是否受支持。
func IsValidLegalSlug(slug string) bool {
	_, ok := legalSlugTitleMap[strings.TrimSpace(slug)]
	return ok
}

// DefaultLegalTitle 返回法律文档默认中文标题。
func DefaultLegalTitle(slug string) string {
	return legalSlugTitleMap[strings.TrimSpace(slug)]
}

var placeholderRe = regexp.MustCompile(`\{([a-z_]+)\}`)
var hanRe = regexp.MustCompile(`[\x{4e00}-\x{9fff}]`)

// GeneralValue 为站点基础与登录方式的公开/非敏感字段。
type GeneralValue struct {
	BrandName                   string   `json:"brand_name"`
	Subtitle                    string   `json:"subtitle"`
	ICPNumber                   string   `json:"icp_number"`
	PublicSecurityBeian         string   `json:"public_security_beian"`
	TelecomLicense              string   `json:"telecom_license"`
	SupportEmail                string   `json:"support_email"`
	AbuseEmail                  string   `json:"abuse_email"`
	AllowRegistration           bool     `json:"allow_registration"`
	AnnouncementEnabled         bool     `json:"announcement_enabled"`
	AnnouncementText            string   `json:"announcement_text"`
	AnnouncementURL             string   `json:"announcement_url"`
	MaintenanceMode             bool     `json:"maintenance_mode"`
	MaintenanceMessage          string   `json:"maintenance_message"`
	MinPasswordLength           int      `json:"min_password_length"`
	ClosureCoolingDays          int      `json:"closure_cooling_days"`
	SuperAdminIdleMinutes       int      `json:"super_admin_idle_minutes"`
	StaffIdleMinutes            int      `json:"staff_idle_minutes"`
	StaffSessionTTLHours        int      `json:"staff_session_ttl_hours"`
	AuthMode                    string   `json:"auth_mode"`
	GoogleEnabled               bool     `json:"google_enabled"`
	GoogleClientID              string   `json:"google_client_id"`
	EnableGoogleOneTap          bool     `json:"enable_google_onetap"`
	GoogleOneTapPages           []string `json:"google_onetap_pages,omitempty"`
	GoogleOneTapPagesConfigured bool     `json:"google_onetap_pages_configured,omitempty"`
	GitHubEnabled               bool     `json:"github_enabled"`
	GitHubClientID              string   `json:"github_client_id"`
	GitHubRedirectURL           string   `json:"github_redirect_url"`
}

// GoogleOneTapPageOrder 定义 Google One Tap 显示页面的固定顺序与合法枚举。
var GoogleOneTapPageOrder = []string{"home", "login", "register"}

// NormalizeGoogleOneTapPages 校验、去重并按 home, login, register 固定顺序规范化 Google One Tap 页面列表。
func NormalizeGoogleOneTapPages(pages []string) ([]string, error) {
	seen := make(map[string]bool, len(pages))
	for _, raw := range pages {
		p := strings.ToLower(strings.TrimSpace(raw))
		switch p {
		case "home", "login", "register":
			seen[p] = true
		default:
			return nil, fmt.Errorf("Google One Tap 显示页面不支持 %q，仅支持 home、login 或 register", raw)
		}
	}
	out := make([]string, 0, len(seen))
	for _, ordered := range GoogleOneTapPageOrder {
		if seen[ordered] {
			out = append(out, ordered)
		}
	}
	return out, nil
}

// EffectiveGoogleOneTapPages 计算兼容旧数据的 Google One Tap 页面列表：
// 未显式配置且 enable_google_onetap=true 时默认等效 ["home"]；显式保存 [] 时返回 []。
func EffectiveGoogleOneTapPages(g GeneralValue) []string {
	if g.GoogleOneTapPagesConfigured {
		seen := make(map[string]bool, len(g.GoogleOneTapPages))
		for _, raw := range g.GoogleOneTapPages {
			p := strings.ToLower(strings.TrimSpace(raw))
			switch p {
			case "home", "login", "register":
				seen[p] = true
			}
		}
		out := make([]string, 0, len(seen))
		for _, ordered := range GoogleOneTapPageOrder {
			if seen[ordered] {
				out = append(out, ordered)
			}
		}
		return out
	}
	if g.EnableGoogleOneTap {
		return []string{"home"}
	}
	return []string{}
}

// GeneralSecrets 为加密落库的 OAuth 密钥。
type GeneralSecrets struct {
	GoogleClientSecret string `json:"google_client_secret,omitempty"`
	GitHubClientSecret string `json:"github_client_secret,omitempty"`
}

// MailValue 为邮件发送方式非敏感配置。
type MailValue struct {
	MailMode            string `json:"mail_mode"` // smtp | ses | mailpit | disabled
	MailFrom            string `json:"mail_from"`
	SMTPHost            string `json:"smtp_host"`
	SMTPPort            int    `json:"smtp_port"`
	SMTPUsername        string `json:"smtp_username"`
	SMTPStartTLS        bool   `json:"smtp_starttls"`
	SMTPTestHost        string `json:"smtp_test_host"`
	SMTPTestPort        int    `json:"smtp_test_port"`
	AWSRegion           string `json:"aws_region"`
	SESFromAddress      string `json:"ses_from_address"`
	SESEndpointURL      string `json:"ses_endpoint_url"`
	SESConfigurationSet string `json:"ses_configuration_set"`
}

// MailSecrets 为加密落库的邮件密钥。
type MailSecrets struct {
	SMTPPassword       string `json:"smtp_password,omitempty"`
	SESAccessKeyID     string `json:"ses_access_key_id,omitempty"`
	SESSecretAccessKey string `json:"ses_secret_access_key,omitempty"`
}

// PaymentsValue 为支付网关非敏感配置（支持 Stripe、支付宝与微信支付 v3 平级多渠道）。
type PaymentsValue struct {
	BillingMode          string            `json:"billing_mode"` // live | stripe（兼容） | sandbox | fixture | disabled
	AllowPaidCheckout    bool              `json:"allow_paid_checkout"`
	StripeEnabled        bool              `json:"stripe_enabled"`
	StripePublishableKey string            `json:"stripe_publishable_key"`
	StripeAPIBaseURL     string            `json:"stripe_api_base_url"`
	StripePriceMap       map[string]string `json:"stripe_price_map"`
	AlipayEnabled        bool              `json:"alipay_enabled"`
	AlipayAppID          string            `json:"alipay_app_id"`
	AlipayGatewayURL     string            `json:"alipay_gateway_url"`
	WechatEnabled        bool              `json:"wechat_enabled"`
	WechatMchID          string            `json:"wechat_mch_id"`
	WechatAppID          string            `json:"wechat_app_id"`
	WechatMchSerialNo    string            `json:"wechat_mch_serial_no"`
	WechatPublicKeyID    string            `json:"wechat_public_key_id"`
	WechatAPIBaseURL     string            `json:"wechat_api_base_url"`
}

// PaymentsSecrets 为加密落库的支付密钥。
type PaymentsSecrets struct {
	StripeSecretKey     string `json:"stripe_secret_key,omitempty"`
	StripeWebhookSecret string `json:"stripe_webhook_secret,omitempty"`
	AlipayPrivateKey    string `json:"alipay_private_key,omitempty"`
	AlipayPublicKey     string `json:"alipay_public_key,omitempty"`
	WechatAPIV3Key      string `json:"wechat_api_v3_key,omitempty"`
	WechatPrivateKey    string `json:"wechat_private_key,omitempty"`
	WechatPublicKey     string `json:"wechat_public_key,omitempty"`
}

// PaymentsSecretPatch 描述更新支付设置时的可选密钥变更与显式清空标志。
type PaymentsSecretPatch struct {
	StripeSecretKey       *string
	ClearStripeSecretKey  bool
	StripeWebhookSecret   *string
	ClearStripeWebhook    bool
	AlipayPrivateKey      *string
	ClearAlipayPrivateKey bool
	AlipayPublicKey       *string
	ClearAlipayPublicKey  bool
	WechatAPIV3Key        *string
	ClearWechatAPIV3Key   bool
	WechatPrivateKey      *string
	ClearWechatPrivateKey bool
	WechatPublicKey       *string
	ClearWechatPublicKey  bool
}

// LegalValue 为法律主体参数变量（用于动态替换 {{token}} 占位符）。
type LegalValue struct {
	Operator       string `json:"operator"`
	RegisteredAddr string `json:"registered_address"`
	EffectiveDate  string `json:"effective_date"`
	Version        string `json:"version"`
	PrivacyContact string `json:"privacy_contact"`
	AbuseContact   string `json:"abuse_contact"`
	BillingContact string `json:"billing_contact"`
	SupportContact string `json:"support_contact"`
	RegionalNotice string `json:"regional_notice"`
	Jurisdiction   string `json:"jurisdiction"`
	RefundWindow   string `json:"refund_window"`
	RefundRules    string `json:"refund_rules"`
	RetentionDays  string `json:"retention_days"`
	SlaTarget      string `json:"sla_target"`
}

// Service 提供运行时系统设置、邮件模板覆盖与法律文档发布覆盖的统一读写与缓存。
type Service struct {
	Pool        *pgxpool.Pool
	Cipher      *crypto.Cipher
	Config      config.Config
	MailDir     string
	LegalDir    string
	mu          sync.RWMutex
	cacheSender mail.Sender
	cacheSig    string
}

// NewService 创建系统设置服务。
func NewService(pool *pgxpool.Pool, cip *crypto.Cipher, cfg config.Config) *Service {
	return &Service{
		Pool:     pool,
		Cipher:   cip,
		Config:   cfg,
		MailDir:  filepath.Join("product", "mail"),
		LegalDir: filepath.Join("product", "legal"),
	}
}

func (s *Service) decryptSecretsStrict(key string, raw []byte, out any) error {
	if len(raw) == 0 {
		return nil
	}
	if s.Cipher == nil {
		return fmt.Errorf("加密器未初始化，无法解密 system_settings(%s) 密钥", key)
	}
	plain, err := s.Cipher.Decrypt(raw, []byte("system-settings:"+key))
	if err != nil {
		return fmt.Errorf("解密 system_settings(%s) 密钥失败: %w", key, err)
	}
	if len(plain) == 0 {
		return nil
	}
	if err := json.Unmarshal(plain, out); err != nil {
		return fmt.Errorf("解析 system_settings(%s) 密钥 JSON 失败: %w", key, err)
	}
	return nil
}

func (s *Service) decryptSecrets(key string, raw []byte, out any) {
	_ = s.decryptSecretsStrict(key, raw, out)
}

func (s *Service) encryptSecrets(key string, in any) ([]byte, error) {
	if s.Cipher == nil {
		return nil, errors.New("加密器未初始化，无法安全保存敏感配置")
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	return s.Cipher.Encrypt(raw, []byte("system-settings:"+key))
}

func (s *Service) loadRow(ctx context.Context, key string) (valBytes []byte, secBytes []byte, version int, updatedAt *time.Time, exists bool, err error) {
	if s.Pool == nil {
		return nil, nil, 0, nil, false, nil
	}
	var ts time.Time
	err = s.Pool.QueryRow(ctx, `
		SELECT value, secrets_cipher, version, updated_at
		FROM system_settings
		WHERE key = $1
	`, key).Scan(&valBytes, &secBytes, &version, &ts)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, 0, nil, false, nil
		}
		return nil, nil, 0, nil, false, err
	}
	return valBytes, secBytes, version, &ts, true, nil
}

func (s *Service) saveRow(ctx context.Context, key string, val any, sec any, actorID *uuid.UUID) (int, time.Time, error) {
	valBytes, err := json.Marshal(val)
	if err != nil {
		return 0, time.Time{}, err
	}
	secBytes, err := s.encryptSecrets(key, sec)
	if err != nil {
		return 0, time.Time{}, err
	}
	var newVer int
	var ts time.Time
	err = s.Pool.QueryRow(ctx, `
		INSERT INTO system_settings (key, value, secrets_cipher, version, updated_by, updated_at)
		VALUES ($1, $2, $3, 1, $4, now())
		ON CONFLICT (key) DO UPDATE SET
			value = EXCLUDED.value,
			secrets_cipher = EXCLUDED.secrets_cipher,
			version = system_settings.version + 1,
			updated_by = EXCLUDED.updated_by,
			updated_at = now()
		RETURNING version, updated_at
	`, key, valBytes, secBytes, actorID).Scan(&newVer, &ts)
	if err != nil {
		return 0, time.Time{}, err
	}
	if key == KeyMail || key == KeyGeneral {
		s.mu.Lock()
		s.cacheSender = nil
		s.cacheSig = ""
		s.mu.Unlock()
	}
	return newVer, ts, nil
}

// --- 1. General ---

func (s *Service) defaultGeneral() (GeneralValue, GeneralSecrets) {
	isLocalFixture := s.Config.IsDevOrTest() && (s.Config.AuthMode == "" || s.Config.AuthMode == "local_fixture")
	v := GeneralValue{
		BrandName:             nonEmpty(s.Config.BrandName, "Linketic"),
		Subtitle:              "一个链接，分享网址、文件、文本和主页。",
		SupportEmail:          s.Config.SupportEmail,
		AbuseEmail:            s.Config.AbuseEmail,
		AllowRegistration:     true,
		MinPasswordLength:     8,
		ClosureCoolingDays:    30,
		SuperAdminIdleMinutes: DefaultSuperAdminIdleMinutes,
		StaffIdleMinutes:      DefaultStaffIdleMinutes,
		StaffSessionTTLHours:  DefaultStaffSessionTTLHours,
		AuthMode:              nonEmpty(s.Config.AuthMode, "local_fixture"),
		GoogleEnabled:         isLocalFixture || (s.Config.AuthMode == "live" && s.Config.GoogleClientID != ""),
		GoogleClientID:        s.Config.GoogleClientID,
		EnableGoogleOneTap:    s.Config.EnableGoogleOneTap,
		GitHubEnabled:         isLocalFixture || (s.Config.AuthMode == "live" && s.Config.GitHubClientID != ""),
		GitHubClientID:        s.Config.GitHubClientID,
		GitHubRedirectURL:     s.Config.GitHubRedirectURL,
	}
	sec := GeneralSecrets{
		GoogleClientSecret: s.Config.GoogleClientSecret,
		GitHubClientSecret: s.Config.GitHubClientSecret,
	}
	return v, sec
}

// LoadGeneralStrict 读取 General 配置，区分 pgx.ErrNoRows 与真实 DB 错误。
func (s *Service) LoadGeneralStrict(ctx context.Context) (GeneralValue, GeneralSecrets, int, *time.Time, error) {
	v, sec := s.defaultGeneral()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeyGeneral)
	if err != nil {
		return v, sec, 0, nil, fmt.Errorf("general_settings_load_failed: %w", err)
	}
	if exists {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, fmt.Errorf("general_settings_invalid: %w", err)
			}
		}
		if err := s.decryptSecretsStrict(KeyGeneral, secBytes, &sec); err != nil {
			return v, sec, ver, ts, fmt.Errorf("general_settings_decrypt_failed: %w", err)
		}
	}
	if strings.TrimSpace(v.BrandName) == "" {
		v.BrandName = "Linketic"
	}
	v.TelecomLicense = strings.TrimSpace(v.TelecomLicense)
	if v.MinPasswordLength < 8 || v.MinPasswordLength > 32 {
		v.MinPasswordLength = 8
	}
	if v.ClosureCoolingDays < 7 || v.ClosureCoolingDays > 90 {
		v.ClosureCoolingDays = 30
	}
	if v.SuperAdminIdleMinutes < MinIdleMinutes || v.SuperAdminIdleMinutes > MaxSuperAdminIdleMinutes {
		v.SuperAdminIdleMinutes = DefaultSuperAdminIdleMinutes
	}
	if v.StaffIdleMinutes < MinIdleMinutes || v.StaffIdleMinutes > MaxStaffIdleMinutes {
		v.StaffIdleMinutes = DefaultStaffIdleMinutes
	}
	if v.StaffSessionTTLHours < MinStaffSessionTTLHours || v.StaffSessionTTLHours > MaxStaffSessionTTLHours {
		v.StaffSessionTTLHours = DefaultStaffSessionTTLHours
	}
	if v.StaffIdleMinutes > v.SuperAdminIdleMinutes {
		v.StaffIdleMinutes = v.SuperAdminIdleMinutes
	}
	if v.SuperAdminIdleMinutes > v.StaffSessionTTLHours*60 {
		v.SuperAdminIdleMinutes = v.StaffSessionTTLHours * 60
		if v.StaffIdleMinutes > v.SuperAdminIdleMinutes {
			v.StaffIdleMinutes = v.SuperAdminIdleMinutes
		}
	}
	return v, sec, ver, ts, nil
}

// LoadGeneral 读取合并环境变量回落后的 General 配置（兼容既有调用方）。
func (s *Service) LoadGeneral(ctx context.Context) (GeneralValue, GeneralSecrets, int, *time.Time) {
	v, sec, ver, ts, _ := s.LoadGeneralStrict(ctx)
	return v, sec, ver, ts
}

// SaveGeneral 保存 General 配置（空密钥保留原密文，clear_* 显式清空）。
func (s *Service) SaveGeneral(ctx context.Context, v GeneralValue, googleSecret, githubSecret *string, clearGoogle, clearGitHub bool, actorID *uuid.UUID) (int, time.Time, error) {
	if v.MinPasswordLength == 0 {
		v.MinPasswordLength = 8
	}
	if v.MinPasswordLength < 8 || v.MinPasswordLength > 32 {
		return 0, time.Time{}, errors.New("最小密码长度需在 8–32 之间")
	}
	if v.ClosureCoolingDays == 0 {
		v.ClosureCoolingDays = 30
	}
	if v.ClosureCoolingDays < 7 || v.ClosureCoolingDays > 90 {
		return 0, time.Time{}, errors.New("注销冷静期天数需在 7–90 之间")
	}
	if v.SuperAdminIdleMinutes == 0 {
		v.SuperAdminIdleMinutes = DefaultSuperAdminIdleMinutes
	}
	if v.StaffIdleMinutes == 0 {
		v.StaffIdleMinutes = DefaultStaffIdleMinutes
	}
	if v.StaffSessionTTLHours == 0 {
		v.StaffSessionTTLHours = DefaultStaffSessionTTLHours
	}
	if v.SuperAdminIdleMinutes < MinIdleMinutes || v.SuperAdminIdleMinutes > MaxSuperAdminIdleMinutes {
		return 0, time.Time{}, fmt.Errorf("超级管理员空闲离线时间需在 %d–%d 分钟之间", MinIdleMinutes, MaxSuperAdminIdleMinutes)
	}
	if v.StaffIdleMinutes < MinIdleMinutes || v.StaffIdleMinutes > MaxStaffIdleMinutes {
		return 0, time.Time{}, fmt.Errorf("普通员工空闲离线时间需在 %d–%d 分钟之间", MinIdleMinutes, MaxStaffIdleMinutes)
	}
	if v.StaffSessionTTLHours < MinStaffSessionTTLHours || v.StaffSessionTTLHours > MaxStaffSessionTTLHours {
		return 0, time.Time{}, fmt.Errorf("员工会话最长有效期需在 %d–%d 小时之间", MinStaffSessionTTLHours, MaxStaffSessionTTLHours)
	}
	if v.StaffIdleMinutes > v.SuperAdminIdleMinutes {
		return 0, time.Time{}, errors.New("普通员工空闲离线时间不能大于超级管理员空闲离线时间")
	}
	if v.SuperAdminIdleMinutes > v.StaffSessionTTLHours*60 {
		return 0, time.Time{}, errors.New("超级管理员空闲离线时间不能超过员工会话最长有效期")
	}
	curVal, curSec, _, _, loadErr := s.LoadGeneralStrict(ctx)
	if loadErr != nil {
		return 0, time.Time{}, fmt.Errorf("读取现有基础设置失败，已拒绝覆盖保存: %w", loadErr)
	}
	if v.GoogleOneTapPagesConfigured {
		normPages, pErr := NormalizeGoogleOneTapPages(v.GoogleOneTapPages)
		if pErr != nil {
			return 0, time.Time{}, pErr
		}
		v.GoogleOneTapPages = normPages
		v.GoogleOneTapPagesConfigured = true
	} else if len(v.GoogleOneTapPages) > 0 {
		normPages, pErr := NormalizeGoogleOneTapPages(v.GoogleOneTapPages)
		if pErr != nil {
			return 0, time.Time{}, pErr
		}
		v.GoogleOneTapPages = normPages
		v.GoogleOneTapPagesConfigured = true
	} else {
		// 旧客户端未传 google_onetap_pages 字段时保留数据库原有配置，绝不清零。
		v.GoogleOneTapPages = curVal.GoogleOneTapPages
		v.GoogleOneTapPagesConfigured = curVal.GoogleOneTapPagesConfigured
	}
	if clearGoogle {
		curSec.GoogleClientSecret = ""
	} else if googleSecret != nil && strings.TrimSpace(*googleSecret) != "" {
		curSec.GoogleClientSecret = strings.TrimSpace(*googleSecret)
	}
	if clearGitHub {
		curSec.GitHubClientSecret = ""
	} else if githubSecret != nil && strings.TrimSpace(*githubSecret) != "" {
		curSec.GitHubClientSecret = strings.TrimSpace(*githubSecret)
	}
	v.BrandName = nonEmpty(strings.TrimSpace(v.BrandName), "Linketic")
	subtitle, err := validateCleanText("站点副标题", v.Subtitle, 200, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.Subtitle = subtitle
	icpNumber, err := validateCleanText("ICP 备案号", v.ICPNumber, 120, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.ICPNumber = icpNumber
	publicSecBeian, err := validateCleanText("公安备案号", v.PublicSecurityBeian, 120, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.PublicSecurityBeian = publicSecBeian
	telecomLicense, err := validateCleanText("增值电信业务经营许可证号", v.TelecomLicense, 120, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.TelecomLicense = telecomLicense
	supportEmail, err := validateCleanText("客服支持邮箱", v.SupportEmail, 160, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	if supportEmail != "" && !domainx.IsValidEmail(supportEmail) {
		return 0, time.Time{}, errors.New("客服支持邮箱格式无效")
	}
	v.SupportEmail = supportEmail
	abuseEmail, err := validateCleanText("滥用举报邮箱", v.AbuseEmail, 160, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	if abuseEmail != "" && !domainx.IsValidEmail(abuseEmail) {
		return 0, time.Time{}, errors.New("滥用举报邮箱格式无效")
	}
	v.AbuseEmail = abuseEmail
	announcementText, err := validateCleanText("全站公告文案", v.AnnouncementText, 240, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.AnnouncementText = announcementText
	announcementURL, err := validateSafeSiteURL("全站公告链接", v.AnnouncementURL, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.AnnouncementURL = announcementURL
	maintenanceMessage, err := validateCleanText("维护模式提示文案", v.MaintenanceMessage, 500, false)
	if err != nil {
		return 0, time.Time{}, err
	}
	v.MaintenanceMessage = maintenanceMessage
	v.GoogleClientID = strings.TrimSpace(v.GoogleClientID)
	v.GitHubClientID = strings.TrimSpace(v.GitHubClientID)
	v.GitHubRedirectURL = strings.TrimSpace(v.GitHubRedirectURL)
	// A→B 切域后若仅修改品牌名/公告等无关字段且未改动旧 github_redirect_url、也未新开启 GitHub 登录，不阻塞保存
	shouldValidateGHRedirect := v.GitHubRedirectURL != "" && (v.GitHubRedirectURL != curVal.GitHubRedirectURL || (v.GitHubEnabled && !curVal.GitHubEnabled))
	if shouldValidateGHRedirect {
		if err := s.validateGitHubRedirectURL(v.GitHubRedirectURL); err != nil {
			return 0, time.Time{}, err
		}
	}
	if v.AuthMode == "" {
		v.AuthMode = nonEmpty(s.Config.AuthMode, "local_fixture")
	}
	return s.saveRow(ctx, KeyGeneral, v, curSec, actorID)
}

// RuntimeMeta 返回供 /api/v1/meta 使用的公开运行时元数据（绝不泄露密钥）。
func (s *Service) RuntimeMeta(ctx context.Context) map[string]any {
	g, sec, _, _ := s.LoadGeneral(ctx)
	ops, _, _ := s.LoadOperations(ctx)
	edgeScheme := "https"
	if s.Config.IsDevOrTest() {
		edgeScheme = "http"
	}
	hasGoogleCred := g.GoogleClientID != ""
	hasGitHubCred := g.GitHubClientID != "" && sec.GitHubClientSecret != ""
	// 非本地开发且未配置真实凭证时严禁误显 OAuth 按钮或「本地测试模式」
	googleEnabled := g.GoogleEnabled && hasGoogleCred
	githubEnabled := g.GitHubEnabled && hasGitHubCred
	if s.Config.IsDevOrTest() && g.AuthMode == "local_fixture" {
		googleEnabled = g.GoogleEnabled
		githubEnabled = g.GitHubEnabled
	}
	payRT := s.EffectivePayments(ctx)
	enabledPayMethods := payRT.EnabledMethods
	if enabledPayMethods == nil {
		enabledPayMethods = []string{}
	}
	chrome, _, _ := s.LoadSiteChrome(ctx)
	ap, _, _ := s.LoadSiteAppearance(ctx)
	effectiveAllowReg := s.effectiveAllowRegistration(ctx, g)
	effectiveOneTapPages := []string{}
	if g.AuthMode == "live" && googleEnabled && hasGoogleCred && g.EnableGoogleOneTap {
		for _, page := range EffectiveGoogleOneTapPages(g) {
			if page == "register" && !effectiveAllowReg {
				continue
			}
			effectiveOneTapPages = append(effectiveOneTapPages, page)
		}
	}
	meta := map[string]any{
		"region":                  s.Config.Region,
		"version":                 version.Version,
		"stage":                   version.Stage(),
		"deploy_mode":             version.DeployMode(),
		"brand_name":              g.BrandName,
		"subtitle":                g.Subtitle,
		"support_email":           g.SupportEmail,
		"abuse_email":             g.AbuseEmail,
		"icp_number":              g.ICPNumber,
		"public_security_beian":   g.PublicSecurityBeian,
		"telecom_license":         g.TelecomLicense,
		"site_mode":               chrome.SiteMode,
		"pricing_badge_text":      chrome.PricingBadgeText,
		"header_nav":              chrome.HeaderNav,
		"footer_config":           chrome.Footer,
		"theme_default":           ap.ThemeDefault,
		"allow_user_theme_switch": ap.AllowUserThemeSwitch,
		"auth_stage":              ap.AuthStage,
		"site_appearance": map[string]any{
			"theme_default":           ap.ThemeDefault,
			"allow_user_theme_switch": ap.AllowUserThemeSwitch,
			"auth_stage":              ap.AuthStage,
		},
		"announcement_enabled":    g.AnnouncementEnabled,
		"announcement_text":       g.AnnouncementText,
		"announcement_url":        g.AnnouncementURL,
		"maintenance_mode":        g.MaintenanceMode,
		"maintenance_message":     g.MaintenanceMessage,
		"tickets_enabled":         ops.TicketsEnabled,
		"allow_registration":      effectiveAllowReg,
		"min_password_length":     g.MinPasswordLength,
		"auth_mode":               g.AuthMode,
		"google_enabled":          googleEnabled,
		"github_enabled":          githubEnabled,
		"enable_google_onetap":    len(effectiveOneTapPages) > 0,
		"google_onetap_pages":     effectiveOneTapPages,
		"billing_mode":            payRT.BillingMode,
		"billing_effective_mode":  payRT.EffectiveMode,
		"allow_paid_checkout":     payRT.EffectiveAllowPaid,
		"enabled_payment_methods": enabledPayMethods,
		"env_guards": map[string]bool{
			"allow_real_email":        s.Config.AllowRealEmail,
			"allow_external_publish":  s.Config.AllowExternalPublish,
			"allow_paid_checkout":     s.Config.AllowPaidCheckout,
			"upgrade_allow_live_exec": s.Config.UpgradeAllowLiveExec,
		},
		"edge_origin":  edgeScheme + "://" + s.Config.ShortHost,
		"web_origin":   s.Config.WebOrigin,
		"app_origin":   s.Config.AppOrigin,
		"staff_origin": s.Config.StaffOrigin,
		"short_host":   s.Config.ShortHost,
		"file_host":    s.Config.FileHost,
	}
	if googleEnabled && hasGoogleCred {
		meta["google_client_id"] = g.GoogleClientID
	}
	meta["brand_assets"] = s.BuildBrandAssetsPublic(ctx)
	return meta
}

func (s *Service) effectiveAllowRegistration(ctx context.Context, g GeneralValue) bool {
	return g.AllowRegistration && IsFlagEnabled(ctx, s.Pool, FlagPublicRegistration, true)
}

// IsRegistrationAllowed 检查当前是否允许公开新用户注册。
func (s *Service) IsRegistrationAllowed(ctx context.Context) bool {
	g, _, _, _ := s.LoadGeneral(ctx)
	return s.effectiveAllowRegistration(ctx, g)
}

// --- 2. Mail ---

func (s *Service) defaultMail() (MailValue, MailSecrets) {
	v := MailValue{
		MailMode:            nonEmpty(strings.ToLower(s.Config.MailMode), "mailpit"),
		MailFrom:            s.Config.MailFrom,
		SMTPHost:            s.Config.SMTPHost,
		SMTPPort:            s.Config.SMTPPort,
		SMTPUsername:        s.Config.SMTPUsername,
		SMTPStartTLS:        s.Config.SMTPStartTLS,
		SMTPTestHost:        s.Config.SMTPTestHost,
		SMTPTestPort:        s.Config.SMTPTestPort,
		AWSRegion:           s.Config.AWSRegion,
		SESFromAddress:      s.Config.SESFromAddress,
		SESEndpointURL:      s.Config.SESEndpointURL,
		SESConfigurationSet: s.Config.SESConfigurationSet,
	}
	if v.SMTPPort <= 0 {
		v.SMTPPort = 587
	}
	if v.SMTPTestPort <= 0 {
		v.SMTPTestPort = 10259
	}
	sec := MailSecrets{
		SMTPPassword:       s.Config.SMTPPassword,
		SESAccessKeyID:     s.Config.SESAccessKeyID,
		SESSecretAccessKey: s.Config.SESSecretAccessKey,
	}
	return v, sec
}

// LoadMailStrict 读取邮件设置，区分 pgx.ErrNoRows 与真实 DB/JSON/解密错误（严禁静默回退默认值）。
func (s *Service) LoadMailStrict(ctx context.Context) (MailValue, MailSecrets, int, *time.Time, error) {
	v, sec := s.defaultMail()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeyMail)
	if err != nil {
		return v, sec, 0, nil, fmt.Errorf("mail_settings_load_failed: %w", err)
	}
	if exists {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, fmt.Errorf("%w: 邮件配置 JSON 无效: %v", mail.ErrMailConfigInvalid, err)
			}
		}
		if err := s.decryptSecretsStrict(KeyMail, secBytes, &sec); err != nil {
			return v, sec, ver, ts, fmt.Errorf("%w: %v", mail.ErrMailConfigInvalid, err)
		}
	}
	if v.SMTPPort <= 0 {
		v.SMTPPort = 587
	}
	if v.SMTPTestPort <= 0 {
		v.SMTPTestPort = 10259
	}
	return v, sec, ver, ts, nil
}

// LoadMail 读取邮件设置（兼容既有后台处理器签名）。
func (s *Service) LoadMail(ctx context.Context) (MailValue, MailSecrets, int, *time.Time) {
	v, sec, ver, ts, _ := s.LoadMailStrict(ctx)
	return v, sec, ver, ts
}

// SaveMail 保存邮件设置（空密钥保留原密文，clear_* 清空）。
func (s *Service) SaveMail(ctx context.Context, v MailValue, smtpPwd, sesKey, sesSecret *string, clearSMTP, clearSESKey, clearSESSecret bool, actorID *uuid.UUID) (int, time.Time, error) {
	mode := strings.ToLower(strings.TrimSpace(v.MailMode))
	switch mode {
	case "smtp", "ses", "mailpit", "disabled":
	default:
		return 0, time.Time{}, errors.New("不支持的邮件发送模式（仅支持 smtp / ses / mailpit / disabled）")
	}
	if s.Config.AppEnv == "production" && mode == "mailpit" {
		return 0, time.Time{}, errors.New("生产环境禁止启用 Mailpit 模式")
	}
	v.MailMode = mode
	if !s.Config.IsDevOrTest() {
		if mode == "smtp" && strings.TrimSpace(v.SMTPHost) != "" {
			if err := domainx.ValidateExternalHost(ctx, v.SMTPHost, "SMTP 服务器"); err != nil {
				return 0, time.Time{}, err
			}
		}
		if strings.TrimSpace(v.SMTPTestHost) != "" && mode == "mailpit" {
			return 0, time.Time{}, errors.New("非开发/测试环境禁止配置 Mailpit 测试主机")
		}
		if strings.TrimSpace(v.SESEndpointURL) != "" {
			if _, err := domainx.ValidateExternalURL(ctx, v.SESEndpointURL, false, "SES 端点地址"); err != nil {
				return 0, time.Time{}, err
			}
		}
	}
	_, curSec, _, _, err := s.LoadMailStrict(ctx)
	if err != nil {
		return 0, time.Time{}, err
	}
	if clearSMTP {
		curSec.SMTPPassword = ""
	} else if smtpPwd != nil && *smtpPwd != "" {
		curSec.SMTPPassword = *smtpPwd
	}
	if clearSESKey {
		curSec.SESAccessKeyID = ""
	} else if sesKey != nil && strings.TrimSpace(*sesKey) != "" {
		curSec.SESAccessKeyID = strings.TrimSpace(*sesKey)
	}
	if clearSESSecret {
		curSec.SESSecretAccessKey = ""
	} else if sesSecret != nil && strings.TrimSpace(*sesSecret) != "" {
		curSec.SESSecretAccessKey = strings.TrimSpace(*sesSecret)
	}
	return s.saveRow(ctx, KeyMail, v, curSec, actorID)
}

// BuildCatalog 加载合并数据库模板覆盖后的邮件模板目录（DB 读失败直接向上报错）。
func (s *Service) BuildCatalog(ctx context.Context) (*mail.Catalog, error) {
	g, _, _, _, err := s.LoadGeneralStrict(ctx)
	if err != nil {
		return nil, err
	}
	allowedHosts := extractHosts(s.Config.WebOrigin, s.Config.AppOrigin)
	supportURL := strings.TrimRight(s.Config.WebOrigin, "/") + "/contact"
	cat, err := mail.LoadCatalog(s.MailDir, g.BrandName, supportURL, allowedHosts)
	if err != nil {
		return nil, err
	}
	ba := s.BuildBrandAssetsPublic(ctx)
	if ba.LogoLightURL != "" {
		cat.BrandLogoURL = ba.LogoLightURL
	}
	if ba.LogoDarkURL != "" {
		cat.BrandLogoDarkURL = ba.LogoDarkURL
	}
	chrome, _, _ := s.LoadSiteChrome(ctx)
	if chrome.Footer.ShowSocialInMail {
		for _, item := range chrome.Footer.SocialLinks {
			if !item.Visible || !item.ShowInMail {
				continue
			}
			label := strings.TrimSpace(item.Label)
			if label == "" {
				if defLabel, ok := DefaultSocialPlatformLabel(item.Platform); ok {
					label = defLabel
				}
			}
			linkURL := strings.TrimSpace(item.URL)
			if label == "" || linkURL == "" {
				continue
			}
			cat.SocialLinks = append(cat.SocialLinks, mail.SocialLink{
				Label: label,
				URL:   linkURL,
			})
			if len(cat.SocialLinks) >= maxMailSocialLinks {
				break
			}
		}
	}
	if s.Pool != nil {
		rows, err := s.Pool.Query(ctx, `SELECT template_key, subject, body, cta FROM mail_template_overrides`)
		if err != nil {
			return nil, fmt.Errorf("mail_template_overrides_load_failed: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var k, subj, body, cta string
			if err := rows.Scan(&k, &subj, &body, &cta); err != nil {
				return nil, fmt.Errorf("mail_template_overrides_scan_failed: %w", err)
			}
			if tpl, ok := cat.Templates[k]; ok {
				tpl.Subject = subj
				tpl.Body = body
				tpl.CTA = cta
				cat.Templates[k] = tpl
			}
		}
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("mail_template_overrides_iter_failed: %w", err)
		}
	}
	return cat, nil
}

// BuildEffectiveSender 根据当前数据库系统设置构造生效邮件发送器（若 disabled 返回 nil, "disabled", nil）。
// DB 读失败绝不回退默认值；ALLOW_REAL_EMAIL=false 且为 smtp/ses 时返回包裹 mail.ErrRealEmailDisabled 的错误；配置无效返回包裹 mail.ErrMailConfigInvalid 的错误。
func (s *Service) BuildEffectiveSender(ctx context.Context, cat *mail.Catalog) (mail.Sender, string, error) {
	mv, msec, _, _, err := s.LoadMailStrict(ctx)
	if err != nil {
		return nil, "", err
	}
	mode := strings.ToLower(strings.TrimSpace(mv.MailMode))
	switch mode {
	case "disabled":
		return nil, "disabled", nil
	case "smtp":
		if !s.Config.AllowRealEmail {
			return nil, "smtp", fmt.Errorf("%w: 环境总开关 ALLOW_REAL_EMAIL=false，禁止通过 SMTP 发送真实外部邮件", mail.ErrRealEmailDisabled)
		}
		from := strings.TrimSpace(mv.MailFrom)
		if from == "" && strings.Contains(mv.SMTPUsername, "@") {
			from = strings.TrimSpace(mv.SMTPUsername)
		}
		var smtpDialer *net.Dialer
		if s.Config.IsDevOrTest() {
			smtpDialer = &net.Dialer{Timeout: 15 * time.Second}
		}
		sender, err := mail.NewSMTPSender(mail.SMTPConfig{
			Host:     mv.SMTPHost,
			Port:     mv.SMTPPort,
			Username: mv.SMTPUsername,
			Password: msec.SMTPPassword,
			From:     from,
			StartTLS: mv.SMTPStartTLS,
			Dialer:   smtpDialer,
			Catalog:  cat,
		})
		if err != nil {
			return nil, "smtp", fmt.Errorf("%w: %v", mail.ErrMailConfigInvalid, err)
		}
		return sender, "smtp", nil
	case "ses":
		if !s.Config.AllowRealEmail {
			return nil, "ses", fmt.Errorf("%w: 环境总开关 ALLOW_REAL_EMAIL=false，禁止通过 SES 发送真实外部邮件", mail.ErrRealEmailDisabled)
		}
		var sesClient *http.Client
		if s.Config.IsDevOrTest() && strings.TrimSpace(mv.SESEndpointURL) != "" {
			if u, uErr := url.Parse(strings.TrimSpace(mv.SESEndpointURL)); uErr == nil && u.Hostname() != "" {
				sesClient = domainx.NewSSRFSafeHTTPClient(nil, 10*time.Second, map[string]bool{strings.ToLower(u.Hostname()): true})
			}
		}
		sender, err := mail.NewSESSender(mail.SESConfig{
			Region:           mv.AWSRegion,
			FromAddress:      mv.SESFromAddress,
			AccessKeyID:      msec.SESAccessKeyID,
			SecretAccessKey:  msec.SESSecretAccessKey,
			EndpointURL:      mv.SESEndpointURL,
			ConfigurationSet: mv.SESConfigurationSet,
			HTTPClient:       sesClient,
			Catalog:          cat,
		})
		if err != nil {
			return nil, "ses", fmt.Errorf("%w: %v", mail.ErrMailConfigInvalid, err)
		}
		return sender, "ses", nil
	case "mailpit", "":
		sender, err := mail.NewMailpitSender(s.Config.AppEnv, mv.SMTPTestHost, mv.SMTPTestPort, mv.MailFrom, cat)
		if err != nil {
			return nil, "mailpit", fmt.Errorf("%w: %v", mail.ErrMailConfigInvalid, err)
		}
		return sender, "mailpit", nil
	default:
		return nil, mode, fmt.Errorf("%w: 不支持的邮件模式 %q", mail.ErrMailConfigInvalid, mode)
	}
}

// ResolveSender 供 Worker 动态使用（每次发送前先校验邮件配置与环境总开关，再加载最新覆盖模板）。
func (s *Service) ResolveSender(ctx context.Context) (mail.Sender, string, error) {
	mv, _, _, _, err := s.LoadMailStrict(ctx)
	if err != nil {
		return nil, "", err
	}
	mode := strings.ToLower(strings.TrimSpace(mv.MailMode))
	if mode == "disabled" {
		return nil, "disabled", nil
	}
	if (mode == "smtp" || mode == "ses") && !s.Config.AllowRealEmail {
		return nil, mode, fmt.Errorf("%w: 环境总开关 ALLOW_REAL_EMAIL=false，禁止通过 %s 发送真实外部邮件", mail.ErrRealEmailDisabled, strings.ToUpper(mode))
	}
	cat, err := s.BuildCatalog(ctx)
	if err != nil {
		return nil, mode, err
	}
	return s.BuildEffectiveSender(ctx, cat)
}

// MailTemplateView 表示合并默认与自定义覆盖后的邮件模板视图。
type MailTemplateView struct {
	Key        string   `json:"key"`
	Category   string   `json:"category"`
	Action     string   `json:"action"`
	Variables  []string `json:"variables"`
	Subject    string   `json:"subject"`
	Body       string   `json:"body"`
	CTA        string   `json:"cta"`
	Customized bool     `json:"customized"`
	UpdatedAt  *string  `json:"updated_at,omitempty"`
}

// ListMailTemplates 返回全部模板及自定义状态。
func (s *Service) ListMailTemplates(ctx context.Context) ([]MailTemplateView, error) {
	brand := nonEmpty(s.Config.BrandName, "Linketic")
	if g, _, _, _, err := s.LoadGeneralStrict(ctx); err == nil {
		brand = nonEmpty(g.BrandName, brand)
	}
	baseCat, err := mail.LoadCatalog(s.MailDir, brand, strings.TrimRight(s.Config.WebOrigin, "/")+"/contact", extractHosts(s.Config.WebOrigin, s.Config.AppOrigin))
	if err != nil {
		return nil, err
	}
	type overrideRow struct {
		subj, body, cta string
		ts              time.Time
	}
	overrides := make(map[string]overrideRow)
	if s.Pool != nil {
		rows, err := s.Pool.Query(ctx, `SELECT template_key, subject, body, cta, updated_at FROM mail_template_overrides`)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var k string
				var o overrideRow
				if rows.Scan(&k, &o.subj, &o.body, &o.cta, &o.ts) == nil {
					overrides[k] = o
				}
			}
		}
	}
	keys := make([]string, 0, len(baseCat.Templates))
	for k := range baseCat.Templates {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]MailTemplateView, 0, len(keys))
	for _, k := range keys {
		tpl := baseCat.Templates[k]
		view := MailTemplateView{
			Key:       k,
			Category:  tpl.Category,
			Action:    tpl.Action,
			Variables: tpl.Variables,
			Subject:   tpl.Subject,
			Body:      tpl.Body,
			CTA:       tpl.CTA,
		}
		if o, ok := overrides[k]; ok {
			view.Subject = o.subj
			view.Body = o.body
			view.CTA = o.cta
			view.Customized = true
			tsStr := o.ts.UTC().Format(time.RFC3339)
			view.UpdatedAt = &tsStr
		}
		out = append(out, view)
	}
	return out, nil
}

// ValidateMailTemplate 校验模板覆盖内容的中文要求、换行注入与占位符集合。
func (s *Service) ValidateMailTemplate(key, subject, body, cta string) (mail.Template, error) {
	brand := nonEmpty(s.Config.BrandName, "Linketic")
	if g, _, _, _, err := s.LoadGeneralStrict(context.Background()); err == nil {
		brand = nonEmpty(g.BrandName, brand)
	}
	baseCat, err := mail.LoadCatalog(s.MailDir, brand, strings.TrimRight(s.Config.WebOrigin, "/")+"/contact", extractHosts(s.Config.WebOrigin, s.Config.AppOrigin))
	if err != nil {
		return mail.Template{}, err
	}
	tpl, ok := baseCat.Templates[key]
	if !ok {
		return mail.Template{}, errors.New("未知邮件模板标识")
	}
	subj := strings.TrimSpace(subject)
	b := strings.TrimSpace(body)
	c := strings.TrimSpace(cta)
	if subj == "" || b == "" || c == "" {
		return mail.Template{}, errors.New("邮件主题、正文与按钮文案均不能为空")
	}
	if strings.ContainsAny(subj, "\r\n") || strings.ContainsAny(c, "\r\n") {
		return mail.Template{}, errors.New("邮件主题与按钮文案不允许包含换行符")
	}
	if !hanRe.MatchString(subj) || !hanRe.MatchString(b) || !hanRe.MatchString(c) {
		return mail.Template{}, errors.New("邮件主题、正文与按钮文案均须包含简体中文")
	}
	allowed := make(map[string]bool, len(tpl.Variables))
	for _, v := range tpl.Variables {
		allowed[v] = true
	}
	found := make(map[string]bool)
	for _, m := range placeholderRe.FindAllStringSubmatch(subj+" "+b, -1) {
		name := m[1]
		if !allowed[name] {
			return mail.Template{}, fmt.Errorf("检测到未登记的占位符 {%s}", name)
		}
		found[name] = true
	}
	for _, v := range tpl.Variables {
		if !found[v] {
			return mail.Template{}, fmt.Errorf("缺少必需占位符 {%s}", v)
		}
	}
	tpl.Subject = subj
	tpl.Body = b
	tpl.CTA = c
	return tpl, nil
}

// --- 3. Payments ---

func (s *Service) defaultPayments() (PaymentsValue, PaymentsSecrets) {
	priceMap := map[string]string{}
	if s.Config.StripePriceMapJSON != "" {
		_ = json.Unmarshal([]byte(s.Config.StripePriceMapJSON), &priceMap)
	}
	v := PaymentsValue{
		BillingMode:       nonEmpty(strings.ToLower(s.Config.BillingMode), "fixture"),
		AllowPaidCheckout: s.Config.AllowPaidCheckout,
		StripeEnabled:     strings.TrimSpace(s.Config.StripeSecretKey) != "",
		StripeAPIBaseURL:  s.Config.StripeAPIBaseURL,
		StripePriceMap:    priceMap,
	}
	sec := PaymentsSecrets{
		StripeSecretKey:     s.Config.StripeSecretKey,
		StripeWebhookSecret: s.Config.StripeWebhookSecret,
	}
	return v, sec
}

// LoadPaymentsStrict 读取支付设置并严格区分 pgx.ErrNoRows 与真实 DB/JSON/解密错误（fail-closed）。
func (s *Service) LoadPaymentsStrict(ctx context.Context) (PaymentsValue, PaymentsSecrets, int, *time.Time, error) {
	v, sec := s.defaultPayments()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeyPayments)
	if err != nil {
		return v, sec, 0, nil, fmt.Errorf("payment_settings_load_failed: %w", err)
	}
	if exists {
		var rawMap map[string]json.RawMessage
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &rawMap); err != nil {
				return v, sec, ver, ts, fmt.Errorf("payment_settings_invalid: %w", err)
			}
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, fmt.Errorf("payment_settings_invalid: %w", err)
			}
		}
		if err := s.decryptSecretsStrict(KeyPayments, secBytes, &sec); err != nil {
			return v, sec, ver, ts, fmt.Errorf("payment_settings_decrypt_failed: %w", err)
		}
		// 向后兼容：历史 JSON 未显式写入 stripe_enabled 字段时，若已配置 StripeSecretKey 则默认视为启用
		if _, hasFlag := rawMap["stripe_enabled"]; !hasFlag {
			v.StripeEnabled = strings.TrimSpace(sec.StripeSecretKey) != ""
		}
	}
	if v.StripePriceMap == nil {
		v.StripePriceMap = map[string]string{}
	}
	return v, sec, ver, ts, nil
}

// LoadPayments 读取支付设置（向后兼容旧版不含 stripe_enabled 字段的 JSON）。
func (s *Service) LoadPayments(ctx context.Context) (PaymentsValue, PaymentsSecrets, int, *time.Time) {
	v, sec, ver, ts, _ := s.LoadPaymentsStrict(ctx)
	return v, sec, ver, ts
}

// EffectiveBillingMode 返回当前生效计费模式。
func (s *Service) EffectiveBillingMode(ctx context.Context) string {
	v, _, _, _ := s.LoadPayments(ctx)
	return nonEmpty(v.BillingMode, "fixture")
}

// SavePaymentsWithSecrets 保存支付设置（支持 Stripe/支付宝/微信平级三渠道密文与清空标志）。
func (s *Service) SavePaymentsWithSecrets(ctx context.Context, v PaymentsValue, patch PaymentsSecretPatch, actorID *uuid.UUID) (int, time.Time, error) {
	mode := strings.ToLower(strings.TrimSpace(v.BillingMode))
	switch mode {
	case "live", "stripe", "sandbox", "fixture", "disabled":
	default:
		return 0, time.Time{}, errors.New("不支持的计费模式（仅支持 live / stripe / sandbox / fixture / disabled）")
	}
	if mode == "fixture" && !s.Config.IsDevOrTest() {
		return 0, time.Time{}, errors.New("非开发/测试环境禁止启用 fixture 计费模式")
	}
	v.BillingMode = mode
	v.StripePublishableKey = strings.TrimSpace(v.StripePublishableKey)
	v.StripeAPIBaseURL = strings.TrimSpace(v.StripeAPIBaseURL)
	v.AlipayAppID = strings.TrimSpace(v.AlipayAppID)
	v.AlipayGatewayURL = strings.TrimSpace(v.AlipayGatewayURL)
	v.WechatMchID = strings.TrimSpace(v.WechatMchID)
	v.WechatAppID = strings.TrimSpace(v.WechatAppID)
	v.WechatMchSerialNo = strings.TrimSpace(v.WechatMchSerialNo)
	v.WechatPublicKeyID = strings.TrimSpace(v.WechatPublicKeyID)
	v.WechatAPIBaseURL = strings.TrimSpace(v.WechatAPIBaseURL)
	if !s.Config.IsDevOrTest() {
		for label, ep := range map[string]string{
			"Stripe API 地址": v.StripeAPIBaseURL,
			"支付宝网关地址":       v.AlipayGatewayURL,
			"微信支付 API 地址":   v.WechatAPIBaseURL,
		} {
			if ep != "" {
				if _, err := domainx.ValidateExternalURL(ctx, ep, false, label); err != nil {
					return 0, time.Time{}, err
				}
			}
		}
	}
	if v.StripePriceMap == nil {
		v.StripePriceMap = map[string]string{}
	}
	_, curSec, _, _, loadErr := s.LoadPaymentsStrict(ctx)
	if loadErr != nil {
		return 0, time.Time{}, fmt.Errorf("读取现有支付设置失败，已拒绝覆盖保存: %w", loadErr)
	}
	applySecretPatch := func(dst *string, val *string, clear bool) {
		if clear {
			*dst = ""
		} else if val != nil && strings.TrimSpace(*val) != "" {
			*dst = strings.TrimSpace(*val)
		}
	}
	applySecretPatch(&curSec.StripeSecretKey, patch.StripeSecretKey, patch.ClearStripeSecretKey)
	applySecretPatch(&curSec.StripeWebhookSecret, patch.StripeWebhookSecret, patch.ClearStripeWebhook)
	applySecretPatch(&curSec.AlipayPrivateKey, patch.AlipayPrivateKey, patch.ClearAlipayPrivateKey)
	applySecretPatch(&curSec.AlipayPublicKey, patch.AlipayPublicKey, patch.ClearAlipayPublicKey)
	applySecretPatch(&curSec.WechatAPIV3Key, patch.WechatAPIV3Key, patch.ClearWechatAPIV3Key)
	applySecretPatch(&curSec.WechatPrivateKey, patch.WechatPrivateKey, patch.ClearWechatPrivateKey)
	applySecretPatch(&curSec.WechatPublicKey, patch.WechatPublicKey, patch.ClearWechatPublicKey)
	return s.saveRow(ctx, KeyPayments, v, curSec, actorID)
}

// SavePayments 保存支付设置（向后兼容旧版 11 参数签名；不再隐式重开 Stripe，仅以显式 StripeEnabled 字段为准）。
func (s *Service) SavePayments(ctx context.Context, v PaymentsValue, stripeSecret, stripeWebhook, alipayKey, wechatKey *string, clearStripeSecret, clearStripeWebhook, clearAlipayKey, clearWechatKey bool, actorID *uuid.UUID) (int, time.Time, error) {
	return s.SavePaymentsWithSecrets(ctx, v, PaymentsSecretPatch{
		StripeSecretKey:       stripeSecret,
		ClearStripeSecretKey:  clearStripeSecret,
		StripeWebhookSecret:   stripeWebhook,
		ClearStripeWebhook:    clearStripeWebhook,
		AlipayPrivateKey:      alipayKey,
		ClearAlipayPrivateKey: clearAlipayKey,
		WechatAPIV3Key:        wechatKey,
		ClearWechatAPIV3Key:   clearWechatKey,
	}, actorID)
}

// --- 4. Legal ---

// deriveDefaultContactEmail 优先采用已配置且非 .test 占位域的邮箱，否则按 WebOrigin 可注册根域派生。
func (s *Service) deriveDefaultContactEmail(configured, localPart string) string {
	addr := strings.TrimSpace(configured)
	if addr != "" {
		lower := strings.ToLower(addr)
		if at := strings.LastIndex(lower, "@"); at >= 0 && at+1 < len(lower) {
			dom := strings.TrimRight(strings.TrimSpace(lower[at+1:]), ">")
			if dom != "test" && !strings.HasSuffix(dom, ".test") {
				return addr
			}
		}
	}
	if host := domainx.NormalizeOriginHostname(s.Config.WebOrigin); host != "" {
		if root := domainx.RegistrableDomain(host); root != "" {
			return localPart + "@" + root
		}
	}
	return ""
}

func (s *Service) validateGitHubRedirectURL(raw string) error {
	if strings.ContainsAny(raw, " \t\r\n") {
		return errors.New("GitHub 回调地址不允许包含空白或换行")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return errors.New("GitHub 回调地址格式无效")
	}
	if u.User != nil {
		return errors.New("GitHub 回调地址不允许包含用户信息")
	}
	scheme := strings.ToLower(u.Scheme)
	if s.Config.AppEnv == "production" {
		if scheme != "https" {
			return errors.New("生产环境 GitHub 回调地址必须使用 https://")
		}
	} else if scheme != "https" && scheme != "http" {
		return errors.New("GitHub 回调地址仅支持 http:// 或 https://")
	}
	allowedHosts := make(map[string]bool)
	for _, orig := range []string{s.Config.AppOrigin, s.Config.StaffOrigin, s.Config.GitHubRedirectURL} {
		if strings.TrimSpace(orig) == "" {
			continue
		}
		if au, aErr := url.Parse(strings.TrimSpace(orig)); aErr == nil && au.Host != "" {
			allowedHosts[strings.ToLower(au.Host)] = true
		}
	}
	if len(allowedHosts) > 0 && !allowedHosts[strings.ToLower(u.Host)] {
		return fmt.Errorf("GitHub 回调地址主机 %q 不在允许名单内（须匹配 APP_ORIGIN/STAFF_ORIGIN 或环境变量已登记回调）", u.Host)
	}
	return nil
}

func (s *Service) defaultLegal(ctx context.Context) LegalValue {
	g, _, _, _ := s.LoadGeneral(ctx)
	support := s.deriveDefaultContactEmail(g.SupportEmail, "support")
	abuse := s.deriveDefaultContactEmail(g.AbuseEmail, "abuse")
	return LegalValue{
		Operator:       nonEmpty(g.BrandName, nonEmpty(s.Config.BrandName, "Linketic")),
		RegisteredAddr: "（待填写运营主体地址）",
		EffectiveDate:  time.Now().UTC().Format("2006-01-02"),
		Version:        "v1.0",
		PrivacyContact: support,
		AbuseContact:   abuse,
		BillingContact: support,
		SupportContact: support,
		RegionalNotice: "面向简体中文（zh-CN）用户提供服务",
		Jurisdiction:   "（待填写适用法律与管辖地）",
		RefundWindow:   "",
		RetentionDays:  "30 天",
		SlaTarget:      "99.5%（非承诺参考值）",
	}
}

// LoadLegal 读取法律主体变量配置。
func (s *Service) LoadLegal(ctx context.Context) (LegalValue, int, *time.Time) {
	v, ver, ts, _ := s.LoadLegalStrict(ctx)
	return v, ver, ts
}

// LoadLegalStrict 避免读取失败时将默认信息固化进正式快照。
func (s *Service) LoadLegalStrict(ctx context.Context) (LegalValue, int, *time.Time, error) {
	v := s.defaultLegal(ctx)
	raw, _, ver, ts, exists, err := s.loadRow(ctx, KeyLegal)
	if err == nil && exists {
		err = json.Unmarshal(raw, &v)
	}
	return v, ver, ts, err
}

// SaveLegal 保存法律主体变量配置。
func (s *Service) SaveLegal(ctx context.Context, v LegalValue, actorID *uuid.UUID) (int, time.Time, error) {
	return s.saveRow(ctx, KeyLegal, v, map[string]string{}, actorID)
}

var legalTokenRe = regexp.MustCompile(`\{\{[a-zA-Z0-9_]+\}\}`)

// ApplyLegalVars 将 {{token}} 占位符替换为后台配置的法律主体参数与温和中文默认说明（绝不裸露 {{...}}）。
func (s *Service) ApplyLegalVars(md string, lv LegalValue) string {
	values := s.LegalRenderVariables(lv)
	return legalVariable.ReplaceAllStringFunc(md, func(token string) string {
		if v, ok := values[token[2:len(token)-2]]; ok && v != "" {
			return v
		}
		return token
	})
}

// LegalRenderVariables 为后台预览和发布提供同一组已保存参数，替换时不递归展开。
func (s *Service) LegalRenderVariables(lv LegalValue) map[string]string {
	appBase := strings.TrimRight(s.Config.AppOrigin, "/")
	webBase := strings.TrimRight(s.Config.WebOrigin, "/")
	addr := nonEmpty(lv.RegisteredAddr, "（运营主体地址待完善）")
	fallbackSupport := s.deriveDefaultContactEmail("", "support")
	fallbackAbuse := s.deriveDefaultContactEmail("", "abuse")
	support := nonEmpty(lv.SupportContact, fallbackSupport)
	privacyContact := nonEmpty(lv.PrivacyContact, support)
	abuseContact := nonEmpty(lv.AbuseContact, fallbackAbuse)
	billingContact := nonEmpty(lv.BillingContact, support)
	jurisdiction := nonEmpty(lv.Jurisdiction, "适用法律法规及双方有效协议约定")
	slaTarget := nonEmpty(lv.SlaTarget, "双方正式签署的企业 SLA 附件")
	defaultOperator := nonEmpty(s.Config.BrandName, "平台运营方")
	return map[string]string{
		"operator":            nonEmpty(lv.Operator, defaultOperator),
		"address":             addr,
		"registered_address":  addr,
		"eligibility":         "年满 18 周岁或符合所在法域完全民事行为能力要求",
		"effective_date":      nonEmpty(lv.EffectiveDate, time.Now().UTC().Format("2006-01-02")),
		"version":             nonEmpty(lv.Version, "v1.0"),
		"privacy_contact":     privacyContact,
		"abuse_contact":       abuseContact,
		"billing_contact":     billingContact,
		"support_contact":     support,
		"support":             support,
		"regional_notice":     nonEmpty(lv.RegionalNotice, "面向简体中文（zh-CN）用户提供服务"),
		"jurisdiction":        jurisdiction,
		"jurisdiction_terms":  jurisdiction,
		"refund_window":       nonEmpty(lv.RefundWindow, "请在付款前向账单支持确认适用的申请期限"),
		"retention_days":      nonEmpty(lv.RetentionDays, "30 天"),
		"sla_target":          slaTarget,
		"service_targets":     slaTarget,
		"abuse_url":           webBase + "/abuse",
		"appeal_url":          appBase + "/appeals",
		"privacy_url":         appBase + "/account",
		"billing_url":         webBase + "/pricing",
		"pricing_url":         webBase + "/pricing",
		"limits_url":          webBase + "/pricing",
		"preferences_url":     appBase + "/account",
		"customer":            "对应企业或团队客户",
		"contract_reference":  "双方签署的主协议或在线订阅订单",
		"purpose_basis_table": "本平台公开隐私说明及对应数据处理协议附件",
		"vendor_register":     "平台当前启用的基础设施与安全分处理方清单（可联系隐私邮箱获取最新副本）",
		"rights_process":      "控制台账户设置提交路径或邮件受理核验流程（通常于法定答复期内回复）",
		"downgrade_terms":     "控制台账单页及订阅说明中的套餐降级与宽限规则",
		"refund_rules":        nonEmpty(lv.RefundRules, "请在付款前向账单支持确认适用条件和已使用服务的折算方式"),
		"cookie_inventory":    "控制台与官网实际下发的必要会话、安全校验及可选偏好存储清单",
		"audit_terms":         "双方主协议或 DPA 书面约定的合规审计与报告提供机制",
		"children_terms":      "本服务不面向未满法定最小年龄的未成年人主动提供",
		"credit_rules":        "双方书面签署的企业 SLA 附件所约定的服务抵扣规则",
		"incident_terms":      "本平台安全事件响应与依法通知流程",
		"measurement_rules":   "按平台监控探针与双方约定窗口统计",
		"processing_schedule": "双方书面签署的数据处理明细附件（含数据类型、主体、地点与期限）",
		"retention_table":     "平台《数据保存与删除》政策及控制台相关期限说明",
		"service_scope":       "当前订阅套餐对应的核心链接与内容分发服务",
	}

}

// LegalDocView 为法律文档详情（含默认回落与替换预览）。
type LegalDocView struct {
	Slug             string  `json:"slug"`
	Title            string  `json:"title"`
	Markdown         string  `json:"markdown"`
	RenderedMarkdown string  `json:"rendered_markdown"`
	Version          string  `json:"version"`
	Published        bool    `json:"published"`
	Customized       bool    `json:"customized"`
	UpdatedAt        *string `json:"updated_at,omitempty"`
}

// LoadLegalDoc 读取单份法律文档（DB 覆盖优先，回落到 product/legal/<slug>.md）。
func (s *Service) LoadLegalDoc(ctx context.Context, slug string) (LegalDocView, error) {
	if !IsValidLegalSlug(slug) {
		return LegalDocView{}, errors.New("未知的法律文档标识")
	}
	lv, _, _, loadErr := s.LoadLegalStrict(ctx)
	if loadErr != nil {
		return LegalDocView{}, loadErr
	}
	doc := LegalDocView{
		Slug:    slug,
		Title:   DefaultLegalTitle(slug),
		Version: nonEmpty(lv.Version, "v1.0"),
	}
	if b, err := os.ReadFile(filepath.Join(s.LegalDir, slug+".md")); err == nil {
		doc.Markdown = string(b)
	}
	if s.Pool != nil {
		var title, md, ver string
		var pub bool
		var ts time.Time
		err := s.Pool.QueryRow(ctx, `
			SELECT title, markdown, version, published, updated_at
			FROM legal_doc_overrides
			WHERE slug = $1
		`, slug).Scan(&title, &md, &ver, &pub, &ts)
		if err == nil {
			doc.Title = title
			doc.Markdown = md
			doc.Version = ver
			doc.Published = pub
			doc.Customized = true
			tsStr := ts.UTC().Format(time.RFC3339)
			doc.UpdatedAt = &tsStr
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return LegalDocView{}, err
		}
	}
	lv.Version = doc.Version
	doc.RenderedMarkdown = s.ApplyLegalVars(doc.Markdown, lv)
	return doc, nil
}

// ListLegalDocs 返回全部 9 份法律文档状态。
func (s *Service) ListLegalDocs(ctx context.Context) ([]LegalDocView, error) {
	out := make([]LegalDocView, 0, len(LegalDocSlugs))
	for _, item := range LegalDocSlugs {
		doc, err := s.LoadLegalDoc(ctx, item.Slug)
		if err != nil {
			return nil, err
		}
		out = append(out, doc)
	}
	return out, nil
}

func extractHosts(origins ...string) []string {
	var hosts []string
	for _, raw := range origins {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err == nil && u.Host != "" {
			hosts = append(hosts, u.Host)
		}
	}
	return hosts
}

func nonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}

// --- 5. SEO & Promotion Settings ---

func (s *Service) defaultSEO(ctx context.Context) SEOValue {
	g, _, _, _ := s.LoadGeneral(ctx)
	brand := nonEmpty(g.BrandName, nonEmpty(s.Config.BrandName, "Linketic"))
	return SEOValue{
		SiteTitle:             brand + " · 一个链接，分享网址、文件、文本和主页。",
		TitleTemplate:         "{title} · " + brand,
		MetaKeywords:          "短链接,文件分享,阅后即焚文本,个人主页,自定义域名,多租户分发",
		MetaDescription:       "面向团队与创作者的简体中文多租户链接与内容分发平台：支持短网址、文件下载、加密阅后即焚文本、个人主页与自定义域名。",
		OGTitle:               brand + " · 一个链接，分享网址、文件、文本和主页。",
		OGDescription:         "统一管理短网址、文件交付、加密文本与公开主页，严格多租户隔离与安全审计。",
		OGImageURL:            "/og-card.png",
		TwitterCard:           "summary_large_image",
		CanonicalOrigin:       "",
		CanonicalOriginCustom: false,
		AllowIndexing:         true,
		AllowAICrawlers:       true,
		AICrawlerPolicy:       "allow_all",
		LLMSSummary:           brand + " 是一款仅提供简体中文（zh-CN）的多租户链接与内容分发平台，覆盖短网址、文件分享、加密阅后即焚文本、个人主页与自定义域名管理。",
		GeoEntitySummary:      brand + " 是面向创作者与团队的多租户链接与内容分发基础设施，将短链跳转、文件托管分发、加密阅后即焚文本、个人主页与自定义域名统一收口至一套安全可控的工作空间。",
		GeoTargetAudience:     "独立创作者、市场增长团队、研发团队及注重链接安全性与数据合规的中文互联网企业。",
		GeoKeyCapabilities: []string{
			"多域名短网址管理与访问次数/密码/时间窗控制",
			"分片文件上传、安全扫描与限次断点续传下载",
			"端到端应用层加密的阅后即焚文本分享",
			"可视化个人主页（Link-in-Bio）构建与安全预览",
			"多租户工作空间、角色权限、审计日志与统计洞察",
		},
		GeoSameAs:     []string{},
		GeoFaqs:       []SEOFAQItem{},
		PageOverrides: []SEOPageOverride{},
	}
}

// NormalizeAICrawlerPolicy 统一 ai_crawler_policy 与旧版 allow_ai_crawlers 字段。
func NormalizeAICrawlerPolicy(policy string, allowLegacy bool) (string, bool) {
	p := strings.ToLower(strings.TrimSpace(policy))
	switch p {
	case "allow_all":
		return "allow_all", true
	case "search_only":
		return "search_only", true
	case "disallow_all":
		return "disallow_all", false
	default:
		if allowLegacy {
			return "allow_all", true
		}
		return "disallow_all", false
	}
}

// GetSEO 读取生效 SEO 与推广设置（DB 未配置时回落默认权威值，向后兼容旧 JSON）。
func (s *Service) GetSEO(ctx context.Context) (SEOValue, int, *time.Time) {
	v := s.defaultSEO(ctx)
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeySEO)
	if err == nil && exists {
		// 先重置切片/政策避免旧 JSON 缺字段时无法区分 allow_ai_crawlers=false
		var rawMap map[string]json.RawMessage
		_ = json.Unmarshal(valBytes, &rawMap)
		_ = json.Unmarshal(valBytes, &v)
		if _, hasPolicy := rawMap["ai_crawler_policy"]; !hasPolicy {
			v.AICrawlerPolicy = ""
		}
	}
	v.AICrawlerPolicy, v.AllowAICrawlers = NormalizeAICrawlerPolicy(v.AICrawlerPolicy, v.AllowAICrawlers)
	if v.TwitterCard != "summary_large_image" && v.TwitterCard != "summary" {
		v.TwitterCard = "summary_large_image"
	}
	if v.PageOverrides == nil {
		v.PageOverrides = []SEOPageOverride{}
	}
	if v.GeoKeyCapabilities == nil {
		v.GeoKeyCapabilities = []string{}
	}
	if v.GeoSameAs == nil {
		v.GeoSameAs = []string{}
	}
	if v.GeoFaqs == nil {
		v.GeoFaqs = []SEOFAQItem{}
	}
	if strings.TrimSpace(v.TitleTemplate) == "" {
		brand := nonEmpty(s.Config.BrandName, "Linketic")
		if g, _, _, _, err := s.LoadGeneralStrict(ctx); err == nil {
			brand = nonEmpty(g.BrandName, brand)
		}
		v.TitleTemplate = "{title} · " + brand
	}
	return v, ver, ts
}

// ValidateSEOPagePath 校验单页覆盖路径安全性（必须以 / 开头，禁 .. 与换行/查询字符）。
func ValidateSEOPagePath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" || !strings.HasPrefix(p, "/") {
		return "", errors.New("页面路径必须以 / 开头")
	}
	if strings.Contains(p, "..") || strings.ContainsAny(p, "\r\n\t \\?#") {
		return "", errors.New("页面路径包含非法字符")
	}
	if len(p) > 200 {
		return "", errors.New("页面路径长度不能超过 200 字符")
	}
	if len(p) > 1 {
		p = strings.TrimRight(p, "/")
	}
	return p, nil
}

// SaveSEO 校验并持久化 SEO 设置。
func (s *Service) SaveSEO(ctx context.Context, staffID *uuid.UUID, v SEOValue) (int, time.Time, error) {
	v.SiteTitle = strings.TrimSpace(v.SiteTitle)
	if v.SiteTitle == "" || len([]rune(v.SiteTitle)) > 120 {
		return 0, time.Time{}, errors.New("站点标题长度需在 1–120 个字符之间")
	}
	defaultTitleTpl := "{title} · " + nonEmpty(s.Config.BrandName, "Linketic")
	v.TitleTemplate = nonEmpty(strings.TrimSpace(v.TitleTemplate), defaultTitleTpl)
	if v.TwitterCard != "summary_large_image" && v.TwitterCard != "summary" {
		return 0, time.Time{}, errors.New("twitter_card 仅支持 summary_large_image 或 summary")
	}
	if og := strings.TrimSpace(v.OGImageURL); og != "" {
		if strings.ContainsAny(og, "\r\n ") || (!strings.HasPrefix(og, "https://") && !strings.HasPrefix(og, "http://") && !strings.HasPrefix(og, "/")) {
			return 0, time.Time{}, errors.New("OG 图片地址须为 http(s):// 或以 / 开头的站内路径")
		}
		v.OGImageURL = og
	}
	if orig := strings.TrimSpace(v.CanonicalOrigin); orig != "" {
		u, err := url.Parse(orig)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return 0, time.Time{}, errors.New("canonical_origin 须为有效的 http(s):// 站点地址")
		}
		v.CanonicalOrigin = strings.TrimRight(orig, "/")
		curWeb := strings.TrimRight(strings.TrimSpace(s.Config.WebOrigin), "/")
		if curWeb != "" && strings.EqualFold(v.CanonicalOrigin, curWeb) {
			v.CanonicalOrigin = ""
			v.CanonicalOriginCustom = false
		} else {
			v.CanonicalOriginCustom = true
		}
	} else {
		v.CanonicalOriginCustom = false
	}
	v.MetaKeywords = strings.TrimSpace(v.MetaKeywords)
	v.MetaDescription = strings.TrimSpace(v.MetaDescription)
	v.OGTitle = strings.TrimSpace(v.OGTitle)
	v.OGDescription = strings.TrimSpace(v.OGDescription)
	v.GoogleSiteVerification = strings.TrimSpace(v.GoogleSiteVerification)
	v.BingSiteVerification = strings.TrimSpace(v.BingSiteVerification)
	v.BaiduSiteVerification = strings.TrimSpace(v.BaiduSiteVerification)
	v.LLMSSummary = strings.TrimSpace(v.LLMSSummary)
	v.GeoEntitySummary = strings.TrimSpace(v.GeoEntitySummary)
	v.GeoTargetAudience = strings.TrimSpace(v.GeoTargetAudience)
	if p := strings.ToLower(strings.TrimSpace(v.AICrawlerPolicy)); p != "" && p != "allow_all" && p != "search_only" && p != "disallow_all" {
		return 0, time.Time{}, errors.New("ai_crawler_policy 仅支持 allow_all、search_only 或 disallow_all")
	}
	v.AICrawlerPolicy, v.AllowAICrawlers = NormalizeAICrawlerPolicy(v.AICrawlerPolicy, v.AllowAICrawlers)

	caps := make([]string, 0, len(v.GeoKeyCapabilities))
	for _, c := range v.GeoKeyCapabilities {
		if t := strings.TrimSpace(c); t != "" {
			caps = append(caps, t)
		}
	}
	v.GeoKeyCapabilities = caps

	sameAs := make([]string, 0, len(v.GeoSameAs))
	for _, rawURL := range v.GeoSameAs {
		t := strings.TrimSpace(rawURL)
		if t == "" {
			continue
		}
		u, err := url.Parse(t)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return 0, time.Time{}, fmt.Errorf("geo_same_as 链接 %q 无效，仅允许 http(s):// 地址", t)
		}
		sameAs = append(sameAs, t)
	}
	v.GeoSameAs = sameAs

	faqs := make([]SEOFAQItem, 0, len(v.GeoFaqs))
	for _, item := range v.GeoFaqs {
		q := strings.TrimSpace(item.Question)
		a := strings.TrimSpace(item.Answer)
		if q == "" && a == "" {
			continue
		}
		if q == "" || a == "" {
			return 0, time.Time{}, errors.New("GEO 常见问题每条记录均需同时填写问题与回答")
		}
		faqs = append(faqs, SEOFAQItem{Question: q, Answer: a})
	}
	v.GeoFaqs = faqs

	seen := make(map[string]bool, len(v.PageOverrides))
	cleaned := make([]SEOPageOverride, 0, len(v.PageOverrides))
	for _, ov := range v.PageOverrides {
		normPath, err := ValidateSEOPagePath(ov.Path)
		if err != nil {
			return 0, time.Time{}, fmt.Errorf("覆盖路径 %q 无效：%w", ov.Path, err)
		}
		if seen[normPath] {
			return 0, time.Time{}, fmt.Errorf("存在重复的页面覆盖路径 %q", normPath)
		}
		seen[normPath] = true
		cleaned = append(cleaned, SEOPageOverride{
			Path:        normPath,
			Title:       strings.TrimSpace(ov.Title),
			Keywords:    strings.TrimSpace(ov.Keywords),
			Description: strings.TrimSpace(ov.Description),
		})
	}
	v.PageOverrides = cleaned
	return s.saveRow(ctx, KeySEO, v, map[string]string{}, staffID)
}
