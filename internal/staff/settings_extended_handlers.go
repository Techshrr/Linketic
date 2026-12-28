package staff

import (
	"net/http"
	"time"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/settings"
)

// --- 8. Storage & Distribution Settings ---

func (s *Service) HandleGetStorageSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadStorage(r.Context())
	resp := map[string]any{
		"s3_endpoint":              v.S3Endpoint,
		"s3_public_endpoint":       v.S3PublicEndpoint,
		"s3_bucket":                v.S3Bucket,
		"s3_region":                v.S3Region,
		"s3_access_key_id":         v.S3AccessKeyID,
		"has_s3_secret_access_key": sec.S3SecretAccessKey != "",
		"signed_url_ttl_seconds":   v.SignedURLTTLSeconds,
		"max_upload_mb":            v.MaxUploadMB,
		"blocked_extensions":       v.BlockedExtensions,
		"default_redirect_code":    v.DefaultRedirectCode,
		"default_slug_length":      v.DefaultSlugLength,
		"allow_custom_slug":        v.AllowCustomSlug,
		"enable_burn_after_read":   v.EnableBurnAfterRead,
		"enable_smart_routing":     v.EnableSmartRouting,
		"enable_webhooks":          v.EnableWebhooks,
		"version":                  ver,
		"runtime_meta":             s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyStorage),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateStorageSettingsInput struct {
	S3Endpoint          string   `json:"s3_endpoint"`
	S3PublicEndpoint    string   `json:"s3_public_endpoint"`
	S3Bucket            string   `json:"s3_bucket"`
	S3Region            string   `json:"s3_region"`
	S3AccessKeyID       string   `json:"s3_access_key_id"`
	S3SecretAccessKey   *string  `json:"s3_secret_access_key,omitempty"`
	ClearS3SecretKey    bool     `json:"clear_s3_secret_access_key,omitempty"`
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

func (s *Service) HandleUpdateStorageSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updateStorageSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "存储与分发设置参数无效："+err.Error(), nil)
		return
	}
	v := settings.StorageValue{
		S3Endpoint:          input.S3Endpoint,
		S3PublicEndpoint:    input.S3PublicEndpoint,
		S3Bucket:            input.S3Bucket,
		S3Region:            input.S3Region,
		S3AccessKeyID:       input.S3AccessKeyID,
		SignedURLTTLSeconds: input.SignedURLTTLSeconds,
		MaxUploadMB:         input.MaxUploadMB,
		BlockedExtensions:   input.BlockedExtensions,
		DefaultRedirectCode: input.DefaultRedirectCode,
		DefaultSlugLength:   input.DefaultSlugLength,
		AllowCustomSlug:     input.AllowCustomSlug,
		EnableBurnAfterRead: input.EnableBurnAfterRead,
		EnableSmartRouting:  input.EnableSmartRouting,
		EnableWebhooks:      input.EnableWebhooks,
	}
	ver, _, err := s.Settings.SaveStorage(r.Context(), v, input.S3SecretAccessKey, input.ClearS3SecretKey, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_storage_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"s3_bucket": v.S3Bucket, "s3_public_endpoint": v.S3PublicEndpoint, "max_upload_mb": v.MaxUploadMB, "default_redirect_code": v.DefaultRedirectCode, "version": ver, "super_admin_override": true})
	s.HandleGetStorageSettings(w, r)
}

// --- 9. Domains & TLS Settings ---

func (s *Service) HandleGetDomainsSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadDomains(r.Context())
	resp := map[string]any{
		"domain_mode":              v.DomainMode,
		"short_host":               v.ShortHost,
		"file_host":                v.FileHost,
		"saas_target":              v.SaaSTarget,
		"cloudflare_zone_id":       v.CloudflareZoneID,
		"cloudflare_api_base_url":  v.CloudflareAPIBaseURL,
		"has_cloudflare_api_token": sec.CloudflareAPIToken != "",
		"caddy_ask_allowed_cidrs":  v.CaddyAskAllowedCIDRs,
		"reserved_root_domains":    v.ReservedRootDomains,
		"version":                  ver,
		"runtime_meta":             s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyDomains),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateDomainsSettingsInput struct {
	DomainMode              string   `json:"domain_mode"`
	ShortHost               string   `json:"short_host"`
	FileHost                string   `json:"file_host"`
	SaaSTarget              string   `json:"saas_target"`
	CloudflareZoneID        string   `json:"cloudflare_zone_id"`
	CloudflareAPIBaseURL    string   `json:"cloudflare_api_base_url"`
	CloudflareAPIToken      *string  `json:"cloudflare_api_token,omitempty"`
	ClearCloudflareAPIToken bool     `json:"clear_cloudflare_api_token,omitempty"`
	CaddyAskAllowedCIDRs    string   `json:"caddy_ask_allowed_cidrs"`
	ReservedRootDomains     []string `json:"reserved_root_domains"`
}

func (s *Service) HandleUpdateDomainsSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updateDomainsSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "域名与证书设置参数无效："+err.Error(), nil)
		return
	}
	v := settings.DomainsValue{
		DomainMode:           input.DomainMode,
		ShortHost:            input.ShortHost,
		FileHost:             input.FileHost,
		SaaSTarget:           input.SaaSTarget,
		CloudflareZoneID:     input.CloudflareZoneID,
		CloudflareAPIBaseURL: input.CloudflareAPIBaseURL,
		CaddyAskAllowedCIDRs: input.CaddyAskAllowedCIDRs,
		ReservedRootDomains:  input.ReservedRootDomains,
	}
	ver, _, err := s.Settings.SaveDomains(r.Context(), v, input.CloudflareAPIToken, input.ClearCloudflareAPIToken, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_domains_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"domain_mode": v.DomainMode, "short_host": v.ShortHost, "saas_target": v.SaaSTarget, "version": ver, "super_admin_override": true})
	s.HandleGetDomainsSettings(w, r)
}

// --- 10. Security & Risk Control Settings ---

func (s *Service) HandleGetSecuritySettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadSecurity(r.Context())
	resp := map[string]any{
		"threat_mode":                  v.ThreatMode,
		"webrisk_endpoint_url":         v.WebRiskEndpointURL,
		"has_webrisk_api_key":          sec.WebRiskAPIKey != "",
		"filescan_mode":                v.FilescanMode,
		"clamav_addr":                  v.ClamAVAddr,
		"filescan_http_url":            v.FilescanHTTPURL,
		"has_filescan_http_token":      sec.FilescanHTTPToken != "",
		"auto_review_on_create":        v.AutoReviewOnCreate,
		"auto_review_on_target_change": v.AutoReviewOnTargetChange,
		"blocked_domains":              v.BlockedDomains,
		"blocked_keywords":             v.BlockedKeywords,
		"reserved_slugs":               v.ReservedSlugs,
		"trusted_proxy_cidrs":          v.TrustedProxyCIDRs,
		"blocked_ips":                  v.BlockedIPs,
		"version":                      ver,
		"runtime_meta":                 s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeySecurity),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateSecuritySettingsInput struct {
	ThreatMode               string   `json:"threat_mode"`
	WebRiskEndpointURL       string   `json:"webrisk_endpoint_url"`
	WebRiskAPIKey            *string  `json:"webrisk_api_key,omitempty"`
	ClearWebRiskAPIKey       bool     `json:"clear_webrisk_api_key,omitempty"`
	FilescanMode             string   `json:"filescan_mode"`
	ClamAVAddr               string   `json:"clamav_addr"`
	FilescanHTTPURL          string   `json:"filescan_http_url"`
	FilescanHTTPToken        *string  `json:"filescan_http_token,omitempty"`
	ClearFilescanHTTPToken   bool     `json:"clear_filescan_http_token,omitempty"`
	AutoReviewOnCreate       bool     `json:"auto_review_on_create"`
	AutoReviewOnTargetChange bool     `json:"auto_review_on_target_change"`
	BlockedDomains           []string `json:"blocked_domains"`
	BlockedKeywords          []string `json:"blocked_keywords"`
	ReservedSlugs            []string `json:"reserved_slugs"`
	TrustedProxyCIDRs        string   `json:"trusted_proxy_cidrs"`
	BlockedIPs               []string `json:"blocked_ips"`
}

func (s *Service) HandleUpdateSecuritySettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updateSecuritySettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "安全与风控设置参数无效："+err.Error(), nil)
		return
	}
	v := settings.SecurityValue{
		ThreatMode:               input.ThreatMode,
		WebRiskEndpointURL:       input.WebRiskEndpointURL,
		FilescanMode:             input.FilescanMode,
		ClamAVAddr:               input.ClamAVAddr,
		FilescanHTTPURL:          input.FilescanHTTPURL,
		AutoReviewOnCreate:       input.AutoReviewOnCreate,
		AutoReviewOnTargetChange: input.AutoReviewOnTargetChange,
		BlockedDomains:           input.BlockedDomains,
		BlockedKeywords:          input.BlockedKeywords,
		ReservedSlugs:            input.ReservedSlugs,
		TrustedProxyCIDRs:        input.TrustedProxyCIDRs,
		BlockedIPs:               input.BlockedIPs,
	}
	ver, _, err := s.Settings.SaveSecurity(r.Context(), v, input.WebRiskAPIKey, input.FilescanHTTPToken, input.ClearWebRiskAPIKey, input.ClearFilescanHTTPToken, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_security_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"threat_mode": v.ThreatMode, "filescan_mode": v.FilescanMode, "blocked_domains_count": len(v.BlockedDomains), "version": ver, "super_admin_override": true})
	s.HandleGetSecuritySettings(w, r)
}

// --- 11. Operations & Tickets Settings ---

func (s *Service) HandleGetOperationsSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "support", "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, ver, ts := s.Settings.LoadOperations(r.Context())
	resp := map[string]any{
		"tickets_enabled":            v.TicketsEnabled,
		"tickets_rate_limit_per_10m": v.TicketsRateLimitPer10m,
		"tickets_default_priority":   v.TicketsDefaultPriority,
		"tickets_default_staff_id":   v.TicketsDefaultStaffID,
		"tickets_auto_close_enabled": v.TicketsAutoCloseEnabled,
		"tickets_auto_close_days":    v.TicketsAutoCloseDays,
		"tickets_reminder_enabled":   v.TicketsReminderEnabled,
		"tickets_reminder_hours":     v.TicketsReminderHours,
		"tickets_notify_created":     v.TicketsNotifyCreated,
		"tickets_notify_replied":     v.TicketsNotifyReplied,
		"tickets_notify_resolved":    v.TicketsNotifyResolved,
		"tickets_notify_auto_closed": v.TicketsNotifyAutoClosed,
		"trash_retention_days":       v.TrashRetentionDays,
		"analytics_retention_days":   v.AnalyticsRetentionDays,
		"audit_retention_days":       v.AuditRetentionDays,
		"version":                    ver,
		"runtime_meta":               s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyOperations),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) HandleUpdateOperationsSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input settings.OperationsValue
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "工单与运维设置参数无效："+err.Error(), nil)
		return
	}
	ver, _, err := s.Settings.SaveOperations(r.Context(), input, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_operations_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"tickets_enabled":            input.TicketsEnabled,
			"tickets_auto_close_enabled": input.TicketsAutoCloseEnabled,
			"tickets_auto_close_days":    input.TicketsAutoCloseDays,
			"tickets_reminder_enabled":   input.TicketsReminderEnabled,
			"tickets_reminder_hours":     input.TicketsReminderHours,
			"tickets_notify_auto_closed": input.TicketsNotifyAutoClosed,
			"version":                    ver,
			"super_admin_override":       true,
		})
	s.HandleGetOperationsSettings(w, r)
}
