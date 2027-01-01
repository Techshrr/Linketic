package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/platform/domainx"
)

func cleanStringSlice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		item := strings.TrimSpace(s)
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
	}
	return out
}

// --- 6. Storage & Distribution Settings ---

type StorageValue struct {
	S3Endpoint          string   `json:"s3_endpoint"`
	S3PublicEndpoint    string   `json:"s3_public_endpoint"`
	S3Bucket            string   `json:"s3_bucket"`
	S3Region            string   `json:"s3_region"`
	S3AccessKeyID       string   `json:"s3_access_key_id"`
	SignedURLTTLSeconds int      `json:"signed_url_ttl_seconds"`
	MaxUploadMB         int      `json:"max_upload_mb"`
	BlockedExtensions   []string `json:"blocked_extensions"`
	DefaultRedirectCode string   `json:"default_redirect_code"`
	DefaultSlugLength   int      `json:"default_slug_length"`
	AllowCustomSlug     bool     `json:"allow_custom_slug"`
	EnableBurnAfterRead bool     `json:"enable_burn_after_read"`
	EnableSmartRouting  bool     `json:"enable_smart_routing"`
	EnableWebhooks      bool     `json:"enable_webhooks"`
}

type StorageSecrets struct {
	S3SecretAccessKey string `json:"s3_secret_access_key,omitempty"`
}

func (s *Service) defaultStorage() (StorageValue, StorageSecrets) {
	return StorageValue{
		S3Endpoint:          s.Config.S3Endpoint,
		S3PublicEndpoint:    s.Config.S3PublicEndpoint,
		S3Bucket:            s.Config.S3Bucket,
		S3Region:            nonEmpty(s.Config.S3Region, "us-east-1"),
		SignedURLTTLSeconds: 300,
		MaxUploadMB:         500,
		BlockedExtensions:   []string{"exe", "bat", "cmd", "scr", "ps1", "msi"},
		DefaultRedirectCode: "302",
		DefaultSlugLength:   6,
		AllowCustomSlug:     true,
		EnableBurnAfterRead: true,
		EnableSmartRouting:  s.Config.EnableSmartRouting,
		EnableWebhooks:      s.Config.EnableWebhooks,
	}, StorageSecrets{}
}

// LoadStorageStrict 读取存储设置，区分 pgx.ErrNoRows 与真实 DB/JSON/解密错误。
func (s *Service) LoadStorageStrict(ctx context.Context) (StorageValue, StorageSecrets, int, *time.Time, bool, error) {
	v, sec := s.defaultStorage()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeyStorage)
	if err != nil {
		return v, sec, 0, nil, false, fmt.Errorf("storage_settings_load_failed: %w", err)
	}
	if exists {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, true, fmt.Errorf("storage_settings_invalid: %w", err)
			}
		}
		if err := s.decryptSecretsStrict(KeyStorage, secBytes, &sec); err != nil {
			return v, sec, ver, ts, true, fmt.Errorf("storage_settings_decrypt_failed: %w", err)
		}
	}
	if v.BlockedExtensions == nil {
		v.BlockedExtensions = []string{}
	}
	if v.SignedURLTTLSeconds <= 0 {
		v.SignedURLTTLSeconds = 300
	}
	if v.MaxUploadMB <= 0 {
		v.MaxUploadMB = 500
	}
	if v.DefaultRedirectCode != "301" && v.DefaultRedirectCode != "302" {
		v.DefaultRedirectCode = "302"
	}
	if v.DefaultSlugLength < 6 || v.DefaultSlugLength > 12 {
		v.DefaultSlugLength = 6
	}
	return v, sec, ver, ts, exists, nil
}

func (s *Service) LoadStorage(ctx context.Context) (StorageValue, StorageSecrets, int, *time.Time) {
	v, sec, ver, ts, _, _ := s.LoadStorageStrict(ctx)
	return v, sec, ver, ts
}

func (s *Service) SaveStorage(ctx context.Context, v StorageValue, secretKey *string, clearSecret bool, actorID *uuid.UUID) (int, time.Time, error) {
	if v.DefaultRedirectCode != "301" && v.DefaultRedirectCode != "302" {
		return 0, time.Time{}, errors.New("默认重定向状态码仅支持 302 或 301")
	}
	if v.DefaultSlugLength < 6 || v.DefaultSlugLength > 12 {
		return 0, time.Time{}, errors.New("默认短码长度需在 6–12 之间")
	}
	if v.SignedURLTTLSeconds < 60 || v.SignedURLTTLSeconds > 86400 {
		return 0, time.Time{}, errors.New("签名 URL 有效期需在 60–86400 秒之间")
	}
	if v.MaxUploadMB < 1 || v.MaxUploadMB > 10240 {
		return 0, time.Time{}, errors.New("最大上传体积需在 1–10240 MB 之间")
	}
	_, curSec, _, _, _, err := s.LoadStorageStrict(ctx)
	if err != nil {
		return 0, time.Time{}, err
	}
	if clearSecret {
		curSec.S3SecretAccessKey = ""
	} else if secretKey != nil && strings.TrimSpace(*secretKey) != "" {
		curSec.S3SecretAccessKey = strings.TrimSpace(*secretKey)
	}
	v.S3Endpoint = strings.TrimRight(strings.TrimSpace(v.S3Endpoint), "/")
	if v.S3Endpoint != "" {
		if err := validateHTTPOriginOrEndpoint(v.S3Endpoint, "S3 端点（s3_endpoint）"); err != nil {
			return 0, time.Time{}, err
		}
	}
	v.S3PublicEndpoint = strings.TrimRight(strings.TrimSpace(v.S3PublicEndpoint), "/")
	if v.S3PublicEndpoint != "" {
		if err := validateHTTPOriginOrEndpoint(v.S3PublicEndpoint, "S3 公网预签名端点（s3_public_endpoint）"); err != nil {
			return 0, time.Time{}, err
		}
	}
	v.S3Bucket = strings.TrimSpace(v.S3Bucket)
	v.S3Region = strings.TrimSpace(v.S3Region)
	v.S3AccessKeyID = strings.TrimSpace(v.S3AccessKeyID)
	v.BlockedExtensions = cleanStringSlice(v.BlockedExtensions)
	return s.saveRow(ctx, KeyStorage, v, curSec, actorID)
}

func validateHTTPOriginOrEndpoint(raw, fieldLabel string) error {
	if strings.ContainsAny(raw, " \t\r\n") {
		return fmt.Errorf("%s 不允许包含空白字符或换行", fieldLabel)
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return fmt.Errorf("%s 须为合法的 http:// 或 https:// 地址", fieldLabel)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("%s 不允许包含查询参数或锚点", fieldLabel)
	}
	return nil
}

// --- 7. Domains & TLS Settings ---

type DomainsValue struct {
	DomainMode           string   `json:"domain_mode"` // caddy | cloudflare | fixture
	ShortHost            string   `json:"short_host"`
	FileHost             string   `json:"file_host"`
	SaaSTarget           string   `json:"saas_target"`
	CloudflareZoneID     string   `json:"cloudflare_zone_id"`
	CloudflareAPIBaseURL string   `json:"cloudflare_api_base_url"`
	CaddyAskAllowedCIDRs string   `json:"caddy_ask_allowed_cidrs"`
	ReservedRootDomains  []string `json:"reserved_root_domains"`
}

type DomainsSecrets struct {
	CloudflareAPIToken string `json:"cloudflare_api_token,omitempty"`
}

func (s *Service) defaultDomains() (DomainsValue, DomainsSecrets) {
	return DomainsValue{
		DomainMode:           nonEmpty(strings.ToLower(s.Config.DomainMode), "caddy"),
		ShortHost:            s.Config.ShortHost,
		FileHost:             s.Config.FileHost,
		SaaSTarget:           s.Config.SaaSTarget,
		CloudflareZoneID:     s.Config.CloudflareZoneID,
		CloudflareAPIBaseURL: s.Config.CloudflareAPIBaseURL,
		CaddyAskAllowedCIDRs: s.Config.CaddyAskAllowedCIDRs,
		ReservedRootDomains:  []string{},
	}, DomainsSecrets{CloudflareAPIToken: s.Config.CloudflareAPIToken}
}

// LoadDomainsStrict 读取域名设置，区分 pgx.ErrNoRows 与真实 DB/JSON/解密错误。
func (s *Service) LoadDomainsStrict(ctx context.Context) (DomainsValue, DomainsSecrets, int, *time.Time, error) {
	v, sec := s.defaultDomains()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeyDomains)
	if err != nil {
		return v, sec, 0, nil, fmt.Errorf("domain_settings_load_failed: %w", err)
	}
	if exists {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, fmt.Errorf("domain_settings_invalid: %w", err)
			}
		}
		if err := s.decryptSecretsStrict(KeyDomains, secBytes, &sec); err != nil {
			return v, sec, ver, ts, fmt.Errorf("domain_settings_decrypt_failed: %w", err)
		}
	}
	if v.ReservedRootDomains == nil {
		v.ReservedRootDomains = []string{}
	}
	return v, sec, ver, ts, nil
}

func (s *Service) LoadDomains(ctx context.Context) (DomainsValue, DomainsSecrets, int, *time.Time) {
	v, sec, ver, ts, _ := s.LoadDomainsStrict(ctx)
	return v, sec, ver, ts
}

func (s *Service) SaveDomains(ctx context.Context, v DomainsValue, cfToken *string, clearCFToken bool, actorID *uuid.UUID) (int, time.Time, error) {
	mode := strings.ToLower(strings.TrimSpace(v.DomainMode))
	if mode != "caddy" && mode != "cloudflare" && mode != "fixture" {
		return 0, time.Time{}, errors.New("域名模式仅支持 caddy / cloudflare / fixture")
	}
	if s.Config.AppEnv == "production" && mode == "fixture" {
		return 0, time.Time{}, errors.New("生产环境禁止使用 fixture 域名模式")
	}
	v.DomainMode = mode
	_, curSec, _, _, err := s.LoadDomainsStrict(ctx)
	if err != nil {
		return 0, time.Time{}, err
	}
	if clearCFToken {
		curSec.CloudflareAPIToken = ""
	} else if cfToken != nil && strings.TrimSpace(*cfToken) != "" {
		curSec.CloudflareAPIToken = strings.TrimSpace(*cfToken)
	}
	v.ShortHost = strings.TrimSpace(v.ShortHost)
	v.FileHost = strings.TrimSpace(v.FileHost)
	v.SaaSTarget = strings.TrimSpace(v.SaaSTarget)
	v.CloudflareZoneID = strings.TrimSpace(v.CloudflareZoneID)
	v.CloudflareAPIBaseURL = strings.TrimSpace(v.CloudflareAPIBaseURL)
	if v.CloudflareAPIBaseURL != "" && !s.Config.IsDevOrTest() {
		if _, err := domainx.ValidateExternalURL(ctx, v.CloudflareAPIBaseURL, false, "Cloudflare API 地址"); err != nil {
			return 0, time.Time{}, err
		}
	}
	v.CaddyAskAllowedCIDRs = strings.TrimSpace(v.CaddyAskAllowedCIDRs)
	v.ReservedRootDomains = cleanStringSlice(v.ReservedRootDomains)
	return s.saveRow(ctx, KeyDomains, v, curSec, actorID)
}

// --- 8. Security & Risk Control Settings ---

type SecurityValue struct {
	ThreatMode               string   `json:"threat_mode"` // webrisk | fixture | disabled
	WebRiskEndpointURL       string   `json:"webrisk_endpoint_url"`
	FilescanMode             string   `json:"filescan_mode"` // clamav | http | fixture | disabled
	ClamAVAddr               string   `json:"clamav_addr"`
	FilescanHTTPURL          string   `json:"filescan_http_url"`
	AutoReviewOnCreate       bool     `json:"auto_review_on_create"`
	AutoReviewOnTargetChange bool     `json:"auto_review_on_target_change"`
	BlockedDomains           []string `json:"blocked_domains"`
	BlockedKeywords          []string `json:"blocked_keywords"`
	ReservedSlugs            []string `json:"reserved_slugs"`
	TrustedProxyCIDRs        string   `json:"trusted_proxy_cidrs"`
	BlockedIPs               []string `json:"blocked_ips"`
}

type SecuritySecrets struct {
	WebRiskAPIKey     string `json:"webrisk_api_key,omitempty"`
	FilescanHTTPToken string `json:"filescan_http_token,omitempty"`
}

func (s *Service) defaultSecurity() (SecurityValue, SecuritySecrets) {
	threatMode := nonEmpty(strings.ToLower(strings.TrimSpace(s.Config.ThreatMode)), "fixture")
	if threatMode == "web_risk" {
		threatMode = "webrisk"
	}
	return SecurityValue{
			ThreatMode:               threatMode,
			WebRiskEndpointURL:       s.Config.WebRiskEndpointURL,
			FilescanMode:             nonEmpty(strings.ToLower(s.Config.FilescanMode), "fixture"),
			ClamAVAddr:               s.Config.ClamAVAddr,
			FilescanHTTPURL:          s.Config.FilescanHTTPURL,
			AutoReviewOnCreate:       true,
			AutoReviewOnTargetChange: true,
			BlockedDomains:           []string{},
			BlockedKeywords:          []string{},
			ReservedSlugs:            []string{"admin", "api", "login", "register", "abuse", "robots", "status", "help", "auth", "assets", "support", "billing", "logout"},
			TrustedProxyCIDRs:        s.Config.TrustedProxyCIDRs,
			BlockedIPs:               []string{},
		}, SecuritySecrets{
			WebRiskAPIKey:     s.Config.WebRiskAPIKey,
			FilescanHTTPToken: s.Config.FilescanHTTPToken,
		}
}

// LoadSecurityStrict 读取安全与风控设置，区分 pgx.ErrNoRows 与真实 DB/JSON/解密错误。
func (s *Service) LoadSecurityStrict(ctx context.Context) (SecurityValue, SecuritySecrets, int, *time.Time, error) {
	v, sec := s.defaultSecurity()
	valBytes, secBytes, ver, ts, exists, err := s.loadRow(ctx, KeySecurity)
	if err != nil {
		return v, sec, 0, nil, fmt.Errorf("security_settings_load_failed: %w", err)
	}
	if exists {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, ts, fmt.Errorf("security_settings_invalid: %w", err)
			}
		}
		if err := s.decryptSecretsStrict(KeySecurity, secBytes, &sec); err != nil {
			return v, sec, ver, ts, fmt.Errorf("security_settings_decrypt_failed: %w", err)
		}
	}
	if v.BlockedDomains == nil {
		v.BlockedDomains = []string{}
	}
	if v.BlockedKeywords == nil {
		v.BlockedKeywords = []string{}
	}
	if v.ReservedSlugs == nil {
		v.ReservedSlugs = []string{}
	}
	if v.BlockedIPs == nil {
		v.BlockedIPs = []string{}
	}
	return v, sec, ver, ts, nil
}

func (s *Service) LoadSecurity(ctx context.Context) (SecurityValue, SecuritySecrets, int, *time.Time) {
	v, sec, ver, ts, _ := s.LoadSecurityStrict(ctx)
	return v, sec, ver, ts
}

func (s *Service) SaveSecurity(ctx context.Context, v SecurityValue, webRiskKey, scanToken *string, clearWebRisk, clearScanToken bool, actorID *uuid.UUID) (int, time.Time, error) {
	tm := strings.ToLower(strings.TrimSpace(v.ThreatMode))
	if tm != "webrisk" && tm != "fixture" && tm != "disabled" {
		return 0, time.Time{}, errors.New("威胁检测模式仅支持 webrisk / fixture / disabled")
	}
	fm := strings.ToLower(strings.TrimSpace(v.FilescanMode))
	if fm != "clamav" && fm != "http" && fm != "fixture" && fm != "disabled" {
		return 0, time.Time{}, errors.New("文件扫描模式仅支持 clamav / http / fixture / disabled")
	}
	v.ThreatMode = tm
	v.FilescanMode = fm
	_, curSec, _, _, err := s.LoadSecurityStrict(ctx)
	if err != nil {
		return 0, time.Time{}, err
	}
	if clearWebRisk {
		curSec.WebRiskAPIKey = ""
	} else if webRiskKey != nil && strings.TrimSpace(*webRiskKey) != "" {
		curSec.WebRiskAPIKey = strings.TrimSpace(*webRiskKey)
	}
	if clearScanToken {
		curSec.FilescanHTTPToken = ""
	} else if scanToken != nil && strings.TrimSpace(*scanToken) != "" {
		curSec.FilescanHTTPToken = strings.TrimSpace(*scanToken)
	}
	v.WebRiskEndpointURL = strings.TrimSpace(v.WebRiskEndpointURL)
	if v.WebRiskEndpointURL != "" && !s.Config.IsDevOrTest() {
		if _, err := domainx.ValidateExternalURL(ctx, v.WebRiskEndpointURL, false, "Web Risk 端点地址"); err != nil {
			return 0, time.Time{}, err
		}
	}
	v.ClamAVAddr = strings.TrimSpace(v.ClamAVAddr)
	v.FilescanHTTPURL = strings.TrimSpace(v.FilescanHTTPURL)
	if v.FilescanHTTPURL != "" && !s.Config.IsDevOrTest() {
		if _, err := domainx.ValidateExternalURL(ctx, v.FilescanHTTPURL, false, "文件扫描服务地址"); err != nil {
			return 0, time.Time{}, err
		}
	}
	v.TrustedProxyCIDRs = strings.TrimSpace(v.TrustedProxyCIDRs)
	v.BlockedDomains = cleanStringSlice(v.BlockedDomains)
	v.BlockedKeywords = cleanStringSlice(v.BlockedKeywords)
	v.ReservedSlugs = cleanStringSlice(v.ReservedSlugs)
	v.BlockedIPs = cleanStringSlice(v.BlockedIPs)
	return s.saveRow(ctx, KeySecurity, v, curSec, actorID)
}

// --- 9. Operations & Tickets Settings ---

type OperationsValue struct {
	TicketsEnabled          bool   `json:"tickets_enabled"`
	TicketsRateLimitPer10m  int    `json:"tickets_rate_limit_per_10m"`
	TicketsDefaultPriority  string `json:"tickets_default_priority"` // low | normal | high | urgent
	TicketsDefaultStaffID   string `json:"tickets_default_staff_id"`
	TicketsAutoCloseEnabled bool   `json:"tickets_auto_close_enabled"`
	TicketsAutoCloseDays    int    `json:"tickets_auto_close_days"`
	TicketsReminderEnabled  bool   `json:"tickets_reminder_enabled"`
	TicketsReminderHours    int    `json:"tickets_reminder_hours"`
	TicketsNotifyCreated    bool   `json:"tickets_notify_created"`
	TicketsNotifyReplied    bool   `json:"tickets_notify_replied"`
	TicketsNotifyResolved   bool   `json:"tickets_notify_resolved"`
	TicketsNotifyAutoClosed bool   `json:"tickets_notify_auto_closed"`
	TrashRetentionDays      int    `json:"trash_retention_days"`
	AnalyticsRetentionDays  int    `json:"analytics_retention_days"`
	AuditRetentionDays      int    `json:"audit_retention_days"`
}

func (s *Service) defaultOperations() OperationsValue {
	return OperationsValue{
		TicketsEnabled:          true,
		TicketsRateLimitPer10m:  15,
		TicketsDefaultPriority:  "normal",
		TicketsAutoCloseEnabled: true,
		TicketsAutoCloseDays:    7,
		TicketsReminderEnabled:  true,
		TicketsReminderHours:    48,
		TicketsNotifyCreated:    true,
		TicketsNotifyReplied:    true,
		TicketsNotifyResolved:   true,
		TicketsNotifyAutoClosed: true,
		TrashRetentionDays:      30,
		AnalyticsRetentionDays:  365,
		AuditRetentionDays:      1095,
	}
}

func decodeOperationsJSON(valBytes []byte, defaults OperationsValue) OperationsValue {
	v := defaults
	if len(valBytes) == 0 {
		return v
	}
	var raw map[string]json.RawMessage
	_ = json.Unmarshal(valBytes, &raw)
	_ = json.Unmarshal(valBytes, &v)
	if v.TicketsRateLimitPer10m <= 0 {
		v.TicketsRateLimitPer10m = 15
	}
	if v.TicketsDefaultPriority == "" {
		v.TicketsDefaultPriority = "normal"
	}
	if v.TicketsAutoCloseDays <= 0 {
		v.TicketsAutoCloseDays = 7
	}
	_, hasReminderHours := raw["tickets_reminder_hours"]
	if !hasReminderHours || v.TicketsReminderHours <= 0 {
		if v.TicketsAutoCloseDays == 1 {
			v.TicketsReminderHours = 12
		} else if v.TicketsReminderHours <= 0 {
			v.TicketsReminderHours = 48
		}
	}
	if v.TrashRetentionDays <= 0 {
		v.TrashRetentionDays = 30
	}
	if v.AnalyticsRetentionDays <= 0 {
		v.AnalyticsRetentionDays = 365
	}
	if v.AuditRetentionDays <= 0 {
		v.AuditRetentionDays = 1095
	}
	return v
}

// LoadOperationsStrict 用于会产生副作用的巡检。仅未初始化或旧版本缺字段时继承默认值。
func (s *Service) LoadOperationsStrict(ctx context.Context) (OperationsValue, error) {
	if s == nil || s.Pool == nil {
		return OperationsValue{}, errors.New("工单配置服务不可用")
	}
	raw, _, _, _, exists, err := s.loadRow(ctx, KeyOperations)
	if err != nil {
		return OperationsValue{}, err
	}
	v := s.defaultOperations()
	if !exists {
		return v, ValidateOperations(v)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return OperationsValue{}, errors.New("工单配置不是有效对象")
	}
	for key, value := range fields {
		if strings.HasPrefix(key, "tickets_") && string(value) == "null" {
			return OperationsValue{}, errors.New("工单配置包含空值")
		}
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return OperationsValue{}, err
	}
	if _, ok := fields["tickets_reminder_hours"]; !ok && v.TicketsAutoCloseDays == 1 {
		v.TicketsReminderHours = 12
	}
	return v, ValidateOperations(v)
}

func (s *Service) LoadOperations(ctx context.Context) (OperationsValue, int, *time.Time) {
	v := s.defaultOperations()
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeyOperations)
	if err == nil && exists {
		v = decodeOperationsJSON(valBytes, v)
	}
	return v, ver, ts
}

func (s *Service) SaveOperations(ctx context.Context, v OperationsValue, actorID *uuid.UUID) (int, time.Time, error) {
	if err := ValidateOperations(v); err != nil {
		return 0, time.Time{}, err
	}
	v.TicketsDefaultStaffID = strings.TrimSpace(v.TicketsDefaultStaffID)
	if !v.TicketsReminderEnabled && v.TicketsReminderHours == 0 {
		if v.TicketsAutoCloseDays == 1 {
			v.TicketsReminderHours = 12
		} else {
			v.TicketsReminderHours = 48
		}
	}
	return s.saveRow(ctx, KeyOperations, v, map[string]string{}, actorID)
}

// ValidateOperations 校验工单与数据留存策略参数边界。
func ValidateOperations(v OperationsValue) error {
	if v.TicketsRateLimitPer10m < 1 || v.TicketsRateLimitPer10m > 200 {
		return errors.New("工单提交限流需在 1–200 次/10分钟之间")
	}
	switch v.TicketsDefaultPriority {
	case "low", "normal", "high", "urgent":
	default:
		return errors.New("默认工单优先级仅支持 low / normal / high / urgent")
	}
	staffID := strings.TrimSpace(v.TicketsDefaultStaffID)
	if staffID != "" {
		if _, err := uuid.Parse(staffID); err != nil {
			return errors.New("默认分派员工 ID 格式无效")
		}
	}
	if v.TicketsAutoCloseDays < 1 || v.TicketsAutoCloseDays > 90 {
		return errors.New("工单自动关闭天数需在 1–90 之间")
	}
	if v.TicketsReminderEnabled {
		if v.TicketsReminderHours < 1 || v.TicketsReminderHours > 720 {
			return errors.New("工单未回复提醒时长需在 1–720 小时之间")
		}
	} else if v.TicketsReminderHours != 0 && (v.TicketsReminderHours < 1 || v.TicketsReminderHours > 720) {
		return errors.New("工单未回复提醒时长需在 1–720 小时之间")
	}
	if v.TicketsAutoCloseEnabled && v.TicketsReminderEnabled {
		if v.TicketsReminderHours >= v.TicketsAutoCloseDays*24 {
			return fmt.Errorf("未回复提醒时长（%d 小时）必须小于自动关闭时长（%d 小时）", v.TicketsReminderHours, v.TicketsAutoCloseDays*24)
		}
	}
	if v.TrashRetentionDays < 7 || v.TrashRetentionDays > 365 {
		return errors.New("回收站留存天数需在 7–365 之间")
	}
	if v.AnalyticsRetentionDays < 30 || v.AnalyticsRetentionDays > 3650 {
		return errors.New("分析数据留存天数需在 30–3650 之间")
	}
	if v.AuditRetentionDays < 90 || v.AuditRetentionDays > 3650 {
		return errors.New("审计日志留存天数需在 90–3650 之间")
	}
	return nil
}
