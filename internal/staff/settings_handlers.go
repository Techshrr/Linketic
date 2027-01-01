package staff

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

func (s *Service) requireSuperAdmin(w http.ResponseWriter, r *http.Request) (StaffPrincipal, bool) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return StaffPrincipal{}, false
	}
	if p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可修改系统设置。")
		return StaffPrincipal{}, false
	}
	return p, true
}

func (s *Service) ensureSettings(w http.ResponseWriter, r *http.Request) bool {
	if s.Settings == nil {
		httpx.WriteProblem(w, r, http.StatusInternalServerError, "settings_unavailable", "系统设置服务未初始化", "请检查服务启动配置后重试。", nil)
		return false
	}
	return true
}

// HandleOverview 处理 GET /api/v1/staff/overview（全部已登录员工可读）。
func (s *Service) HandleOverview(w http.ResponseWriter, r *http.Request) {
	if _, ok := staffFrom(r.Context()); !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	ctx := r.Context()
	var usersTotal, usersActive, wsTotal, resTotal, resActive int64
	var domCustom, domActive, ticketsOpen, ticketsPendingApproval int64
	var reportsPending, appealsPending, invPaidCount, invPaidMinor, invPaidCNYMinor, invPaidUSDMinor int64
	var mailSent24h, mailFailed24h, flagsEnabled int64

	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*), COUNT(*) FILTER (WHERE state = 'active') FROM users`).Scan(&usersTotal, &usersActive)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM workspaces WHERE state <> 'closed'`).Scan(&wsTotal)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL), COUNT(*) FILTER (WHERE deleted_at IS NULL AND state = 'active') FROM resources`).Scan(&resTotal, &resActive)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE workspace_id IS NOT NULL AND state <> 'released'), COUNT(*) FILTER (WHERE state = 'active' AND workspace_id IS NOT NULL) FROM domains`).Scan(&domCustom, &domActive)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE status IN ('open','in_progress')), COUNT(*) FILTER (WHERE status = 'pending_approval') FROM tickets`).Scan(&ticketsOpen, &ticketsPendingApproval)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM reports WHERE state IN ('received','triaged','investigating','needs_info')`).Scan(&reportsPending)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM appeals WHERE state IN ('received','pending','needs_info')`).Scan(&appealsPending)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*), COALESCE(SUM(amount_minor), 0) FROM invoices WHERE status IN ('paid','partially_refunded')`).Scan(&invPaidCount, &invPaidMinor)
	_ = s.Pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN UPPER(TRIM(i.currency)) = 'CNY' AND i.status IN ('paid','partially_refunded','refunded')
				THEN GREATEST(
					CASE
						WHEN i.credit_applied_minor > 0 AND i.paid_minor = 0 THEN 0
						WHEN i.paid_minor > 0 THEN i.paid_minor
						ELSE i.amount_minor
					END - COALESCE(rf.total_rf, 0), 0)
				ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN UPPER(TRIM(i.currency)) = 'USD' AND i.status IN ('paid','partially_refunded','refunded')
				THEN GREATEST(
					CASE
						WHEN i.credit_applied_minor > 0 AND i.paid_minor = 0 THEN 0
						WHEN i.paid_minor > 0 THEN i.paid_minor
						ELSE i.amount_minor
					END - COALESCE(rf.total_rf, 0), 0)
				ELSE 0 END), 0)
		FROM invoices i
		LEFT JOIN (
			SELECT invoice_id, SUM(amount_minor) AS total_rf
			FROM refunds WHERE status = 'succeeded'
			GROUP BY invoice_id
		) rf ON rf.invoice_id = i.id
	`).Scan(&invPaidCNYMinor, &invPaidUSDMinor)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE state = 'sent'), COUNT(*) FILTER (WHERE state = 'failed') FROM mail_messages WHERE created_at >= now() - interval '24 hours'`).Scan(&mailSent24h, &mailFailed24h)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM flags WHERE enabled = true`).Scan(&flagsEnabled)

	brandName := nonEmptyStr(s.Config.BrandName, "Linketic")
	allowReg := true
	mailMode := s.Config.MailMode
	billingMode := s.Config.BillingMode
	captchaProvider := "builtin"
	var legalPublishedCount int64
	allowIndexing := true
	seoTitle := brandName + " · 一个链接，分享网址、文件、文本和主页。"
	domainMode := s.Config.DomainMode
	threatMode := s.Config.ThreatMode
	ticketsEnabled := true
	maintenanceMode := false
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		brandName = g.BrandName
		allowReg = s.Settings.IsRegistrationAllowed(ctx)
		maintenanceMode = g.MaintenanceMode
		mv, _, _, _ := s.Settings.LoadMail(ctx)
		mailMode = mv.MailMode
		billingMode = s.Settings.EffectiveBillingMode(ctx)
		sv, _, _ := s.Settings.GetSEO(ctx)
		allowIndexing = sv.AllowIndexing
		seoTitle = sv.SiteTitle
		dv, _, _, _ := s.Settings.LoadDomains(ctx)
		domainMode = dv.DomainMode
		secv, _, _, _ := s.Settings.LoadSecurity(ctx)
		threatMode = secv.ThreatMode
		opsv, _, _ := s.Settings.LoadOperations(ctx)
		ticketsEnabled = opsv.TicketsEnabled
	}
	_ = s.Pool.QueryRow(ctx, `SELECT active_provider FROM captcha_settings WHERE id = 1`).Scan(&captchaProvider)
	_ = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM legal_doc_overrides WHERE published = true`).Scan(&legalPublishedCount)

	recentAudit := make([]map[string]any, 0, 8)
	if rows, err := s.Pool.Query(ctx, `
		SELECT id, actor_kind, event, object_kind, created_at
		FROM audit_log ORDER BY created_at DESC, id DESC LIMIT 8
	`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var eid uuid.UUID
			var ak, ev, okind string
			var ts time.Time
			if rows.Scan(&eid, &ak, &ev, &okind, &ts) == nil {
				recentAudit = append(recentAudit, map[string]any{
					"id":          eid.String(),
					"actor_kind":  ak,
					"event":       ev,
					"object_kind": okind,
					"created_at":  ts.UTC().Format(time.RFC3339),
				})
			}
		}
	}

	recentTickets := make([]map[string]any, 0, 5)
	if rows, err := s.Pool.Query(ctx, `
		SELECT id, ticket_no, title, category, priority, status, updated_at
		FROM tickets ORDER BY updated_at DESC, id DESC LIMIT 5
	`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var tid uuid.UUID
			var no, title, cat, prio, st string
			var ts time.Time
			if rows.Scan(&tid, &no, &title, &cat, &prio, &st, &ts) == nil {
				recentTickets = append(recentTickets, map[string]any{
					"id":         tid.String(),
					"ticket_no":  no,
					"title":      title,
					"category":   cat,
					"priority":   prio,
					"status":     st,
					"updated_at": ts.UTC().Format(time.RFC3339),
				})
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"kpis": map[string]int64{
			"users_total":              usersTotal,
			"users_active":             usersActive,
			"workspaces_total":         wsTotal,
			"resources_total":          resTotal,
			"resources_active":         resActive,
			"domains_custom":           domCustom,
			"domains_active":           domActive,
			"tickets_open":             ticketsOpen,
			"tickets_pending_approval": ticketsPendingApproval,
			"reports_pending":          reportsPending,
			"appeals_pending":          appealsPending,
			"invoices_paid_count":      invPaidCount,
			"invoices_paid_minor":      invPaidMinor,
			"invoices_paid_cny_minor":  invPaidCNYMinor,
			"invoices_paid_usd_minor":  invPaidUSDMinor,
			"mail_sent_24h":            mailSent24h,
			"mail_failed_24h":          mailFailed24h,
			"flags_enabled":            flagsEnabled,
		},
		"settings_summary": map[string]any{
			"brand_name":            brandName,
			"allow_registration":    allowReg,
			"captcha_provider":      captchaProvider,
			"mail_mode":             mailMode,
			"billing_mode":          billingMode,
			"legal_published_count": legalPublishedCount,
			"allow_indexing":        allowIndexing,
			"seo_title":             seoTitle,
			"domain_mode":           domainMode,
			"threat_mode":           threatMode,
			"tickets_enabled":       ticketsEnabled,
			"maintenance_mode":      maintenanceMode,
		},
		"recent_audit":   recentAudit,
		"recent_tickets": recentTickets,
	})
}

// --- 1. General Settings ---

func (s *Service) HandleGetGeneralSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadGeneral(r.Context())
	publicRegFlag := settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagPublicRegistration, true)
	effectiveAllowReg := s.Settings.IsRegistrationAllowed(r.Context())
	rawOneTapPages := v.GoogleOneTapPages
	if rawOneTapPages == nil {
		rawOneTapPages = []string{}
	}
	effectiveOneTapPages := settings.EffectiveGoogleOneTapPages(v)
	resp := map[string]any{
		"brand_name":                    v.BrandName,
		"subtitle":                      v.Subtitle,
		"icp_number":                    v.ICPNumber,
		"public_security_beian":         v.PublicSecurityBeian,
		"telecom_license":               v.TelecomLicense,
		"support_email":                 v.SupportEmail,
		"abuse_email":                   v.AbuseEmail,
		"allow_registration":            v.AllowRegistration,
		"effective_allow_registration":  effectiveAllowReg,
		"public_registration_flag":      publicRegFlag,
		"announcement_enabled":          v.AnnouncementEnabled,
		"announcement_text":             v.AnnouncementText,
		"announcement_url":              v.AnnouncementURL,
		"maintenance_mode":              v.MaintenanceMode,
		"maintenance_message":           v.MaintenanceMessage,
		"min_password_length":           v.MinPasswordLength,
		"closure_cooling_days":          v.ClosureCoolingDays,
		"super_admin_idle_minutes":      v.SuperAdminIdleMinutes,
		"staff_idle_minutes":            v.StaffIdleMinutes,
		"staff_session_ttl_hours":       v.StaffSessionTTLHours,
		"auth_mode":                     v.AuthMode,
		"google_enabled":                v.GoogleEnabled,
		"google_client_id":              v.GoogleClientID,
		"has_google_client_secret":      sec.GoogleClientSecret != "",
		"enable_google_onetap":          v.EnableGoogleOneTap,
		"google_onetap_pages":           rawOneTapPages,
		"effective_google_onetap_pages": effectiveOneTapPages,
		"github_enabled":                v.GitHubEnabled,
		"github_client_id":              v.GitHubClientID,
		"has_github_client_secret":      sec.GitHubClientSecret != "",
		"github_redirect_url":           v.GitHubRedirectURL,
		"runtime_origins": map[string]string{
			"web_origin":   s.Config.WebOrigin,
			"app_origin":   s.Config.AppOrigin,
			"staff_origin": s.Config.StaffOrigin,
			"short_host":   s.Config.ShortHost,
			"file_host":    s.Config.FileHost,
		},
		"version":      ver,
		"runtime_meta": s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyGeneral),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateGeneralSettingsInput struct {
	BrandName               string    `json:"brand_name"`
	Subtitle                string    `json:"subtitle"`
	ICPNumber               string    `json:"icp_number"`
	PublicSecurityBeian     string    `json:"public_security_beian"`
	TelecomLicense          string    `json:"telecom_license"`
	SupportEmail            string    `json:"support_email"`
	AbuseEmail              string    `json:"abuse_email"`
	AllowRegistration       bool      `json:"allow_registration"`
	AnnouncementEnabled     bool      `json:"announcement_enabled"`
	AnnouncementText        string    `json:"announcement_text"`
	AnnouncementURL         string    `json:"announcement_url"`
	MaintenanceMode         bool      `json:"maintenance_mode"`
	MaintenanceMessage      string    `json:"maintenance_message"`
	MinPasswordLength       int       `json:"min_password_length"`
	ClosureCoolingDays      int       `json:"closure_cooling_days"`
	SuperAdminIdleMinutes   int       `json:"super_admin_idle_minutes"`
	StaffIdleMinutes        int       `json:"staff_idle_minutes"`
	StaffSessionTTLHours    int       `json:"staff_session_ttl_hours"`
	AuthMode                string    `json:"auth_mode"`
	GoogleEnabled           bool      `json:"google_enabled"`
	GoogleClientID          string    `json:"google_client_id"`
	GoogleClientSecret      *string   `json:"google_client_secret,omitempty"`
	ClearGoogleClientSecret bool      `json:"clear_google_client_secret,omitempty"`
	EnableGoogleOneTap      bool      `json:"enable_google_onetap"`
	GoogleOneTapPages       *[]string `json:"google_onetap_pages,omitempty"`
	GitHubEnabled           bool      `json:"github_enabled"`
	GitHubClientID          string    `json:"github_client_id"`
	GitHubClientSecret      *string   `json:"github_client_secret,omitempty"`
	ClearGitHubClientSecret bool      `json:"clear_github_client_secret,omitempty"`
	GitHubRedirectURL       string    `json:"github_redirect_url"`
}

func (s *Service) HandleUpdateGeneralSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updateGeneralSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "基础设置参数无效，请核对字段名称与类型。", nil)
		return
	}
	if strings.TrimSpace(input.BrandName) == "" || len([]rune(strings.TrimSpace(input.BrandName))) > 60 {
		httpapi.WriteBadRequest(w, r, "品牌名称长度需在 1–60 个字符之间。", nil)
		return
	}
	v := settings.GeneralValue{
		BrandName:             input.BrandName,
		Subtitle:              input.Subtitle,
		ICPNumber:             input.ICPNumber,
		PublicSecurityBeian:   input.PublicSecurityBeian,
		TelecomLicense:        input.TelecomLicense,
		SupportEmail:          input.SupportEmail,
		AbuseEmail:            input.AbuseEmail,
		AllowRegistration:     input.AllowRegistration,
		AnnouncementEnabled:   input.AnnouncementEnabled,
		AnnouncementText:      input.AnnouncementText,
		AnnouncementURL:       input.AnnouncementURL,
		MaintenanceMode:       input.MaintenanceMode,
		MaintenanceMessage:    input.MaintenanceMessage,
		MinPasswordLength:     input.MinPasswordLength,
		ClosureCoolingDays:    input.ClosureCoolingDays,
		SuperAdminIdleMinutes: input.SuperAdminIdleMinutes,
		StaffIdleMinutes:      input.StaffIdleMinutes,
		StaffSessionTTLHours:  input.StaffSessionTTLHours,
		AuthMode:              input.AuthMode,
		GoogleEnabled:         input.GoogleEnabled,
		GoogleClientID:        input.GoogleClientID,
		EnableGoogleOneTap:    input.EnableGoogleOneTap,
		GitHubEnabled:         input.GitHubEnabled,
		GitHubClientID:        input.GitHubClientID,
		GitHubRedirectURL:     input.GitHubRedirectURL,
	}
	if input.GoogleOneTapPages != nil {
		v.GoogleOneTapPages = *input.GoogleOneTapPages
		v.GoogleOneTapPagesConfigured = true
	}
	ver, _, err := s.Settings.SaveGeneral(r.Context(), v, input.GoogleClientSecret, input.GitHubClientSecret, input.ClearGoogleClientSecret, input.ClearGitHubClientSecret, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	googleSecretChanged := input.ClearGoogleClientSecret || (input.GoogleClientSecret != nil && strings.TrimSpace(*input.GoogleClientSecret) != "")
	githubSecretChanged := input.ClearGitHubClientSecret || (input.GitHubClientSecret != nil && strings.TrimSpace(*input.GitHubClientSecret) != "")
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_general_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"brand_name":               v.BrandName,
			"icp_number":               strings.TrimSpace(v.ICPNumber),
			"public_security_beian":    strings.TrimSpace(v.PublicSecurityBeian),
			"telecom_license":          strings.TrimSpace(v.TelecomLicense),
			"allow_registration":       v.AllowRegistration,
			"announcement_enabled":     v.AnnouncementEnabled,
			"maintenance_mode":         v.MaintenanceMode,
			"auth_mode":                v.AuthMode,
			"google_enabled":           v.GoogleEnabled,
			"enable_google_onetap":     v.EnableGoogleOneTap,
			"google_onetap_pages":      v.GoogleOneTapPages,
			"github_enabled":           v.GitHubEnabled,
			"google_secret_changed":    googleSecretChanged,
			"github_secret_changed":    githubSecretChanged,
			"super_admin_idle_minutes": v.SuperAdminIdleMinutes,
			"staff_idle_minutes":       v.StaffIdleMinutes,
			"staff_session_ttl_hours":  v.StaffSessionTTLHours,
			"version":                  ver,
			"super_admin_override":     true,
		})
	s.HandleGetGeneralSettings(w, r)
}

// --- 2. Mail Settings & Test Send ---

func (s *Service) HandleGetMailSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadMail(r.Context())
	resp := map[string]any{
		"mail_mode":             v.MailMode,
		"mail_from":             v.MailFrom,
		"smtp_host":             v.SMTPHost,
		"smtp_port":             v.SMTPPort,
		"smtp_username":         v.SMTPUsername,
		"has_smtp_password":     sec.SMTPPassword != "",
		"smtp_starttls":         v.SMTPStartTLS,
		"smtp_test_host":        v.SMTPTestHost,
		"smtp_test_port":        v.SMTPTestPort,
		"aws_region":            v.AWSRegion,
		"ses_from_address":      v.SESFromAddress,
		"has_ses_access_key_id": sec.SESAccessKeyID != "",
		"has_ses_secret_key":    sec.SESSecretAccessKey != "",
		"ses_endpoint_url":      v.SESEndpointURL,
		"ses_configuration_set": v.SESConfigurationSet,
		"version":               ver,
		"runtime_meta":          s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyMail),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateMailSettingsInput struct {
	MailMode                string  `json:"mail_mode"`
	MailFrom                string  `json:"mail_from"`
	SMTPHost                string  `json:"smtp_host"`
	SMTPPort                int     `json:"smtp_port"`
	SMTPUsername            string  `json:"smtp_username"`
	SMTPPassword            *string `json:"smtp_password,omitempty"`
	ClearSMTPPassword       bool    `json:"clear_smtp_password,omitempty"`
	SMTPStartTLS            bool    `json:"smtp_starttls"`
	SMTPTestHost            string  `json:"smtp_test_host"`
	SMTPTestPort            int     `json:"smtp_test_port"`
	AWSRegion               string  `json:"aws_region"`
	SESFromAddress          string  `json:"ses_from_address"`
	SESAccessKeyID          *string `json:"ses_access_key_id,omitempty"`
	ClearSESAccessKeyID     bool    `json:"clear_ses_access_key_id,omitempty"`
	SESSecretAccessKey      *string `json:"ses_secret_access_key,omitempty"`
	ClearSESSecretAccessKey bool    `json:"clear_ses_secret_access_key,omitempty"`
	SESEndpointURL          string  `json:"ses_endpoint_url"`
	SESConfigurationSet     string  `json:"ses_configuration_set"`
}

func (s *Service) HandleUpdateMailSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updateMailSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "邮件配置参数无效："+err.Error(), nil)
		return
	}
	v := settings.MailValue{
		MailMode:            input.MailMode,
		MailFrom:            strings.TrimSpace(input.MailFrom),
		SMTPHost:            strings.TrimSpace(input.SMTPHost),
		SMTPPort:            input.SMTPPort,
		SMTPUsername:        strings.TrimSpace(input.SMTPUsername),
		SMTPStartTLS:        input.SMTPStartTLS,
		SMTPTestHost:        strings.TrimSpace(input.SMTPTestHost),
		SMTPTestPort:        input.SMTPTestPort,
		AWSRegion:           strings.TrimSpace(input.AWSRegion),
		SESFromAddress:      strings.TrimSpace(input.SESFromAddress),
		SESEndpointURL:      strings.TrimSpace(input.SESEndpointURL),
		SESConfigurationSet: strings.TrimSpace(input.SESConfigurationSet),
	}
	ver, _, err := s.Settings.SaveMail(
		r.Context(), v,
		input.SMTPPassword, input.SESAccessKeyID, input.SESSecretAccessKey,
		input.ClearSMTPPassword, input.ClearSESAccessKeyID, input.ClearSESSecretAccessKey,
		&p.StaffID,
	)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_mail_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"mail_mode":            v.MailMode,
			"smtp_host":            v.SMTPHost,
			"aws_region":           v.AWSRegion,
			"version":              ver,
			"super_admin_override": true,
		})
	s.HandleGetMailSettings(w, r)
}

type testMailInput struct {
	To string `json:"to"`
}

func (s *Service) HandleTestMailSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input testMailInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "测试收件人参数无效。", nil)
		return
	}
	to := strings.TrimSpace(input.To)
	if !strings.Contains(to, "@") || strings.ContainsAny(to, " \t\r\n") {
		httpapi.WriteBadRequest(w, r, "请输入有效的测试收件邮箱地址。", map[string]string{"to": "邮箱无效"})
		return
	}
	cat, err := s.Settings.BuildCatalog(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	sender, mode, err := s.Settings.BuildEffectiveSender(r.Context(), cat)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "构建邮件通道失败："+err.Error(), nil)
		return
	}
	if mode == "disabled" || sender == nil {
		httpapi.WriteConflict(w, r, "mail_disabled", "邮件通道当前已停用", "请先启用 SMTP、SES 或本地 Mailpit 模式后再发送测试邮件。")
		return
	}
	g, _, _, _ := s.Settings.LoadGeneral(r.Context())
	actionURL := strings.TrimRight(s.Config.WebOrigin, "/") + "/help"
	ref, err := sender.Send(r.Context(), mail.Message{
		TemplateKey: "welcome",
		To:          to,
		ActionURL:   actionURL,
		Vars:        map[string]string{"brand": g.BrandName + "（邮件通道测试）"},
		MessageID:   "test-" + id.NewV7().String(),
	})
	if err != nil {
		httpapi.WriteBadRequest(w, r, "测试邮件发送失败："+err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_mail_tested", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"mode": mode, "to_masked": maskEmailShort(to), "super_admin_override": true})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"mode":         mode,
		"provider_ref": ref,
		"message":      fmt.Sprintf("已通过 %s 通道发送测试邮件。", mode),
	})
}

// --- 3. Mail Templates ---

func (s *Service) HandleListMailTemplates(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	items, err := s.Settings.ListMailTemplates(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

type updateMailTemplateInput struct {
	Subject string `json:"subject"`
	Body    string `json:"body"`
	CTA     string `json:"cta"`
}

func (s *Service) HandleUpdateMailTemplate(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	key := strings.TrimSpace(chi.URLParam(r, "key"))
	var input updateMailTemplateInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "模板参数无效："+err.Error(), nil)
		return
	}
	tpl, err := s.Settings.ValidateMailTemplate(key, input.Subject, input.Body, input.CTA)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	var ts time.Time
	err = s.Pool.QueryRow(r.Context(), `
		INSERT INTO mail_template_overrides (template_key, subject, body, cta, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, $5, now())
		ON CONFLICT (template_key) DO UPDATE SET
			subject = EXCLUDED.subject,
			body = EXCLUDED.body,
			cta = EXCLUDED.cta,
			updated_by = EXCLUDED.updated_by,
			updated_at = now()
		RETURNING updated_at
	`, key, tpl.Subject, tpl.Body, tpl.CTA, p.StaffID).Scan(&ts)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.mail_template_updated", "mail_template", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"template_key": key, "super_admin_override": true})
	tsStr := ts.UTC().Format(time.RFC3339)
	httpx.WriteJSON(w, http.StatusOK, settings.MailTemplateView{
		Key:        key,
		Category:   tpl.Category,
		Action:     tpl.Action,
		Variables:  tpl.Variables,
		Subject:    tpl.Subject,
		Body:       tpl.Body,
		CTA:        tpl.CTA,
		Customized: true,
		UpdatedAt:  &tsStr,
	})
}

func (s *Service) HandleResetMailTemplate(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	key := strings.TrimSpace(chi.URLParam(r, "key"))
	_, _ = s.Pool.Exec(r.Context(), `DELETE FROM mail_template_overrides WHERE template_key = $1`, key)
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.mail_template_reset", "mail_template", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"template_key": key, "super_admin_override": true})
	items, err := s.Settings.ListMailTemplates(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	for _, it := range items {
		if it.Key == key {
			httpx.WriteJSON(w, http.StatusOK, it)
			return
		}
	}
	httpapi.WriteNotFound(w, r)
}

func (s *Service) HandlePreviewMailTemplate(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	key := strings.TrimSpace(chi.URLParam(r, "key"))
	var input updateMailTemplateInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "预览参数无效："+err.Error(), nil)
		return
	}
	cat, err := s.Settings.BuildCatalog(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tpl, ok := cat.Templates[key]
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	if strings.TrimSpace(input.Subject) != "" {
		tpl.Subject = strings.TrimSpace(input.Subject)
	}
	if strings.TrimSpace(input.Body) != "" {
		tpl.Body = strings.TrimSpace(input.Body)
	}
	if strings.TrimSpace(input.CTA) != "" {
		tpl.CTA = strings.TrimSpace(input.CTA)
	}
	cat.Templates[key] = tpl
	vars := make(map[string]string, len(tpl.Variables))
	for _, v := range tpl.Variables {
		switch v {
		case "ticket_no":
			vars[v] = "LK-20261229-8042"
		case "title":
			vars[v] = "自定义域名证书续期咨询"
		case "reply_preview":
			vars[v] = "我们已核对您的解析记录，CNAME 指向正确，证书预计将在 15 分钟内完成签发。"
		case "status_label":
			vars[v] = "已解决"
		case "action_hint":
			vars[v] = "如问题已解决，您可在工单详情页确认关闭；如需补充信息，直接回复即可。"
		case "inactive_days":
			vars[v] = "7"
		case "created_ip":
			vars[v] = "203.0.113.42"
		case "expires", "time":
			vars[v] = "2026-12-30 12:00 UTC"
		case "due_date":
			vars[v] = "2027-01-05"
		case "amount":
			vars[v] = "¥129.00"
		case "balance":
			vars[v] = "¥300.00"
		case "change":
			vars[v] = "+¥50.00"
		case "invoice_no":
			vars[v] = "INV-202612-0042"
		case "summary":
			vars[v] = "专业版月度订阅（2026-12）"
		case "ref":
			vars[v] = "REF-20261229-9A2C"
		case "reason":
			vars[v] = "年度回馈账户赠金发放"
		case "result":
			vars[v] = "申诉通过，已恢复访问"
		case "brand":
			vars[v] = cat.Brand
		case "host":
			vars[v] = "go.example.com"
		case "percent":
			vars[v] = "80%"
		case "metric":
			vars[v] = "月度短链创建额度"
		case "plan":
			vars[v] = "专业版"
		case "space":
			vars[v] = "示例团队空间"
		case "inviter":
			vars[v] = "林默"
		case "role":
			vars[v] = "管理员"
		case "provider":
			vars[v] = "GitHub"
		case "device":
			vars[v] = "macOS · Chrome 131 · 中国上海"
		case "document":
			vars[v] = "隐私政策"
		default:
			vars[v] = "示例内容"
		}
	}
	actionPath := "/tickets"
	switch tpl.Action {
	case "verify":
		actionPath = "/verify-email?token=preview"
	case "reset":
		actionPath = "/reset-password?token=preview"
	case "login":
		actionPath = "/login"
	case "security":
		actionPath = "/settings/security"
	case "library":
		actionPath = "/library"
	case "invite":
		actionPath = "/invite?token=preview"
	case "team":
		actionPath = "/team"
	case "domains":
		actionPath = "/domains"
	case "billing":
		actionPath = "/billing"
	case "appeal", "report":
		actionPath = "/safety"
	case "privacy":
		actionPath = "/settings/privacy"
	case "support", "tickets":
		actionPath = "/tickets"
	case "legal":
		actionPath = "/settings/privacy"
	}
	actionURL := strings.TrimRight(s.Config.AppOrigin, "/") + actionPath
	if tpl.Action == "legal" {
		actionURL = strings.TrimRight(s.Config.WebOrigin, "/") + "/legal/privacy"
	}
	rendered, err := cat.Render(mail.Message{
		TemplateKey: key,
		To:          "preview@example.org",
		ActionURL:   actionURL,
		Vars:        vars,
	})
	if err != nil {
		httpapi.WriteBadRequest(w, r, "模板渲染失败："+err.Error(), nil)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"subject": rendered.Subject,
		"html":    rendered.HTML,
		"text":    rendered.Text,
	})
}

// --- 4. Plans ---

func (s *Service) HandleListAdminPlans(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "finance", "ops"); !ok {
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT pv.id, pv.tier, pv.revision, pv.limits, pv.prices, pv.published_at,
		       (SELECT COUNT(*) FROM workspaces w WHERE w.plan_id = pv.id)
		FROM plan_versions pv
		ORDER BY CASE pv.tier WHEN 'free' THEN 0 WHEN 'lite' THEN 1 WHEN 'pro' THEN 2 WHEN 'business' THEN 3 WHEN 'enterprise' THEN 4 ELSE 5 END ASC,
		         pv.revision DESC
	`)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0, 5)
	for rows.Next() {
		var pid uuid.UUID
		var tier string
		var rev int
		var limitsBytes, pricesBytes []byte
		var pubAt *time.Time
		var wsCount int64
		if rows.Scan(&pid, &tier, &rev, &limitsBytes, &pricesBytes, &pubAt, &wsCount) == nil {
			var limits, prices map[string]any
			_ = json.Unmarshal(limitsBytes, &limits)
			_ = json.Unmarshal(pricesBytes, &prices)
			item := map[string]any{
				"id":              pid.String(),
				"tier":            tier,
				"revision":        rev,
				"limits":          limits,
				"prices":          prices,
				"workspace_count": wsCount,
			}
			if pubAt != nil {
				item["published_at"] = pubAt.UTC().Format(time.RFC3339)
			}
			items = append(items, item)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

type updatePlanInput struct {
	Limits map[string]any `json:"limits"`
	Prices map[string]any `json:"prices"`
}

func (s *Service) HandleUpdateAdminPlan(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input updatePlanInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "套餐参数无效："+err.Error(), nil)
		return
	}
	if len(input.Limits) == 0 {
		httpapi.WriteBadRequest(w, r, "套餐配额（limits）不能为空。", nil)
		return
	}
	// 校验所有数值配额为非负整数或 null（不限）
	for k, v := range input.Limits {
		switch tv := v.(type) {
		case nil, bool:
		case float64:
			if tv < 0 || tv != float64(int64(tv)) {
				httpapi.WriteBadRequest(w, r, fmt.Sprintf("配额项 %s 必须为非负整数。", k), nil)
				return
			}
		default:
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("配额项 %s 类型无效。", k), nil)
			return
		}
	}
	if input.Prices == nil {
		input.Prices = map[string]any{}
	}
	if err := validatePlanPricesSanity(input.Prices); err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	limitsBytes, _ := json.Marshal(input.Limits)
	pricesBytes, _ := json.Marshal(input.Prices)

	var tier string
	var rev int
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := pgtx.QueryRow(r.Context(), `
			UPDATE plan_versions SET limits = $2, prices = $3, published_at = COALESCE(published_at, now())
			WHERE id = $1
			RETURNING tier, revision
		`, pid, limitsBytes, pricesBytes).Scan(&tier, &rev); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.plan_updated", "plan", &pid, logx.RequestIDFromContext(r.Context()),
			map[string]any{"tier": tier, "revision": rev, "super_admin_override": true})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	var wsCount int64
	_ = s.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM workspaces WHERE plan_id = $1`, pid).Scan(&wsCount)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":              pid.String(),
		"tier":            tier,
		"revision":        rev,
		"limits":          input.Limits,
		"prices":          input.Prices,
		"workspace_count": wsCount,
	})
}

// --- 5. Payments Settings ---

func (s *Service) HandleGetPaymentSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "finance"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, sec, ver, ts := s.Settings.LoadPayments(r.Context())
	rt := s.Settings.EffectivePayments(r.Context())
	enabledMethods := rt.EnabledMethods
	if enabledMethods == nil {
		enabledMethods = []string{}
	}
	appOrigin := strings.TrimRight(s.Config.AppOrigin, "/")
	resp := map[string]any{
		"billing_mode":              v.BillingMode,
		"allow_paid_checkout":       v.AllowPaidCheckout,
		"stripe_enabled":            v.StripeEnabled,
		"stripe_publishable_key":    v.StripePublishableKey,
		"has_stripe_secret_key":     sec.StripeSecretKey != "",
		"has_stripe_webhook_secret": sec.StripeWebhookSecret != "",
		"stripe_api_base_url":       v.StripeAPIBaseURL,
		"stripe_price_map":          v.StripePriceMap,
		"alipay_enabled":            v.AlipayEnabled,
		"alipay_app_id":             v.AlipayAppID,
		"alipay_gateway_url":        v.AlipayGatewayURL,
		"has_alipay_private_key":    sec.AlipayPrivateKey != "",
		"has_alipay_public_key":     sec.AlipayPublicKey != "",
		"alipay_notify_url":         appOrigin + "/callbacks/alipay",
		"wechat_enabled":            v.WechatEnabled,
		"wechat_mch_id":             v.WechatMchID,
		"wechat_app_id":             v.WechatAppID,
		"wechat_mch_serial_no":      v.WechatMchSerialNo,
		"has_wechat_private_key":    sec.WechatPrivateKey != "",
		"has_wechat_api_v3_key":     sec.WechatAPIV3Key != "",
		"wechat_public_key_id":      v.WechatPublicKeyID,
		"has_wechat_public_key":     sec.WechatPublicKey != "",
		"wechat_api_base_url":       v.WechatAPIBaseURL,
		"wechat_notify_url":         appOrigin + "/callbacks/wechat",
		"enabled_payment_methods":   enabledMethods,
		"alipay_ready":              rt.AlipayReady,
		"wechat_ready":              rt.WechatReady,
		"stripe_ready":              rt.StripeReady,
		"webhook_url":               appOrigin + "/callbacks/stripe",
		"version":                   ver,
		"runtime_meta":              s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyPayments),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updatePaymentSettingsInput struct {
	BillingMode              string            `json:"billing_mode"`
	AllowPaidCheckout        bool              `json:"allow_paid_checkout"`
	StripeEnabled            *bool             `json:"stripe_enabled,omitempty"`
	StripePublishableKey     string            `json:"stripe_publishable_key"`
	StripeSecretKey          *string           `json:"stripe_secret_key,omitempty"`
	ClearStripeSecretKey     bool              `json:"clear_stripe_secret_key,omitempty"`
	StripeWebhookSecret      *string           `json:"stripe_webhook_secret,omitempty"`
	ClearStripeWebhookSecret bool              `json:"clear_stripe_webhook_secret,omitempty"`
	StripeAPIBaseURL         string            `json:"stripe_api_base_url"`
	StripePriceMap           map[string]string `json:"stripe_price_map"`
	AlipayEnabled            bool              `json:"alipay_enabled"`
	AlipayAppID              string            `json:"alipay_app_id"`
	AlipayGatewayURL         string            `json:"alipay_gateway_url"`
	AlipayPrivateKey         *string           `json:"alipay_private_key,omitempty"`
	ClearAlipayPrivateKey    bool              `json:"clear_alipay_private_key,omitempty"`
	AlipayPublicKey          *string           `json:"alipay_public_key,omitempty"`
	ClearAlipayPublicKey     bool              `json:"clear_alipay_public_key,omitempty"`
	WechatEnabled            bool              `json:"wechat_enabled"`
	WechatMchID              string            `json:"wechat_mch_id"`
	WechatAppID              string            `json:"wechat_app_id"`
	WechatMchSerialNo        string            `json:"wechat_mch_serial_no"`
	WechatPrivateKey         *string           `json:"wechat_private_key,omitempty"`
	ClearWechatPrivateKey    bool              `json:"clear_wechat_private_key,omitempty"`
	WechatAPIV3Key           *string           `json:"wechat_api_v3_key,omitempty"`
	ClearWechatAPIV3Key      bool              `json:"clear_wechat_api_v3_key,omitempty"`
	WechatPublicKeyID        string            `json:"wechat_public_key_id"`
	WechatPublicKey          *string           `json:"wechat_public_key,omitempty"`
	ClearWechatPublicKey     bool              `json:"clear_wechat_public_key,omitempty"`
	WechatAPIBaseURL         string            `json:"wechat_api_base_url"`
}

func (s *Service) HandleUpdatePaymentSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input updatePaymentSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "支付设置参数无效："+err.Error(), nil)
		return
	}
	curVal, _, _, _, loadErr := s.Settings.LoadPaymentsStrict(r.Context())
	if loadErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	stripeEnabled := curVal.StripeEnabled
	if input.StripeEnabled != nil {
		stripeEnabled = *input.StripeEnabled
	}
	v := settings.PaymentsValue{
		BillingMode:          input.BillingMode,
		AllowPaidCheckout:    input.AllowPaidCheckout,
		StripeEnabled:        stripeEnabled,
		StripePublishableKey: strings.TrimSpace(input.StripePublishableKey),
		StripeAPIBaseURL:     strings.TrimSpace(input.StripeAPIBaseURL),
		StripePriceMap:       input.StripePriceMap,
		AlipayEnabled:        input.AlipayEnabled,
		AlipayAppID:          strings.TrimSpace(input.AlipayAppID),
		AlipayGatewayURL:     strings.TrimSpace(input.AlipayGatewayURL),
		WechatEnabled:        input.WechatEnabled,
		WechatMchID:          strings.TrimSpace(input.WechatMchID),
		WechatAppID:          strings.TrimSpace(input.WechatAppID),
		WechatMchSerialNo:    strings.TrimSpace(input.WechatMchSerialNo),
		WechatPublicKeyID:    strings.TrimSpace(input.WechatPublicKeyID),
		WechatAPIBaseURL:     strings.TrimSpace(input.WechatAPIBaseURL),
	}
	ver, _, err := s.Settings.SavePaymentsWithSecrets(
		r.Context(), v,
		settings.PaymentsSecretPatch{
			StripeSecretKey:       input.StripeSecretKey,
			ClearStripeSecretKey:  input.ClearStripeSecretKey,
			StripeWebhookSecret:   input.StripeWebhookSecret,
			ClearStripeWebhook:    input.ClearStripeWebhookSecret,
			AlipayPrivateKey:      input.AlipayPrivateKey,
			ClearAlipayPrivateKey: input.ClearAlipayPrivateKey,
			AlipayPublicKey:       input.AlipayPublicKey,
			ClearAlipayPublicKey:  input.ClearAlipayPublicKey,
			WechatAPIV3Key:        input.WechatAPIV3Key,
			ClearWechatAPIV3Key:   input.ClearWechatAPIV3Key,
			WechatPrivateKey:      input.WechatPrivateKey,
			ClearWechatPrivateKey: input.ClearWechatPrivateKey,
			WechatPublicKey:       input.WechatPublicKey,
			ClearWechatPublicKey:  input.ClearWechatPublicKey,
		},
		&p.StaffID,
	)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_payments_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"billing_mode":         v.BillingMode,
			"allow_paid_checkout":  v.AllowPaidCheckout,
			"stripe_enabled":       v.StripeEnabled,
			"alipay_enabled":       v.AlipayEnabled,
			"wechat_enabled":       v.WechatEnabled,
			"version":              ver,
			"super_admin_override": true,
		})
	s.HandleGetPaymentSettings(w, r)
}

// --- 6. Legal Settings & Docs Publish ---

func (s *Service) HandleGetLegalSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, ver, ts, loadErr := s.Settings.LoadLegalStrict(r.Context())
	if loadErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	docs, err := s.Settings.ListLegalDocs(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	// 仅检查正在生效的快照，草稿和已被替代的版本不应影响检查结果。
	warnings := make(map[string]string)
	rows, err := s.Pool.Query(r.Context(), `
      SELECT DISTINCT ON (document) document, version, rendered_markdown
      FROM legal_versions WHERE rendered_markdown <> ''
      ORDER BY document, effective_at DESC, id DESC`)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var slug, ver, md string
		if err := rows.Scan(&slug, &ver, &md); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if issue := settings.ValidateLegalPublishContentWithHost(md, s.Config.WebOrigin); issue != nil {
			warnings[slug] = ver + " · " + issue.Error()
		}
	}
	if rows.Err() != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	resp := map[string]any{
		"published_warnings": warnings,
		"variables":          v,
		"render_variables":   s.Settings.LegalRenderVariables(v),
		"docs":               docs,
		"version":            ver,
		"runtime_meta":       s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeyLegal),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) HandleUpdateLegalSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input settings.LegalValue
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "法律主体参数无效："+err.Error(), nil)
		return
	}
	for label, addr := range map[string]string{
		"联系邮箱": strings.TrimSpace(input.SupportContact),
		"举报邮箱": strings.TrimSpace(input.AbuseContact),
		"隐私邮箱": strings.TrimSpace(input.PrivacyContact),
		"账单邮箱": strings.TrimSpace(input.BillingContact),
	} {
		if addr != "" && !domainx.IsValidEmail(addr) {
			httpapi.WriteBadRequest(w, r, label+"格式无效，请输入有效邮箱地址。", nil)
			return
		}
	}
	ver, _, err := s.Settings.SaveLegal(r.Context(), input, &p.StaffID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_legal_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"operator": input.Operator, "version": ver, "super_admin_override": true})
	s.HandleGetLegalSettings(w, r)
}

type updateLegalDocInput struct {
	Title       string `json:"title"`
	Markdown    string `json:"markdown"`
	Version     string `json:"version"`
	Published   bool   `json:"published"`
	NotifyUsers bool   `json:"notify_users"`
}

func (s *Service) HandleUpdateLegalDoc(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if !settings.IsValidLegalSlug(slug) {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input updateLegalDocInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "法律文档参数无效："+err.Error(), nil)
		return
	}
	title := nonEmptyStr(input.Title, settings.DefaultLegalTitle(slug))
	ver := nonEmptyStr(input.Version, "v1.0")
	md := strings.TrimSpace(input.Markdown)
	if md == "" {
		httpapi.WriteBadRequest(w, r, "法律文档正文不能为空。", nil)
		return
	}
	lv, _, _, loadErr := s.Settings.LoadLegalStrict(r.Context())
	if loadErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	lv.Version = ver
	renderedMD := s.Settings.ApplyLegalVars(md, lv)
	if input.Published {
		if err := settings.ValidateLegalPublishContentWithHost(renderedMD, s.Config.WebOrigin); err != nil {
			detail := strings.TrimSuffix(err.Error(), "。") + "；也可取消勾选正式发布先保存为草稿。"
			httpx.WriteProblem(w, r, http.StatusBadRequest, "unresolved_legal_tokens",
				"法律文本尚不满足正式发布要求", detail, nil)
			return
		}
	}
	sum := sha256.Sum256([]byte(renderedMD))
	digestHex := hex.EncodeToString(sum[:])

	errImmutable := errors.New("version_immutable")
	type legalMailRecipient struct {
		uid      uuid.UUID
		addr     string
		emailKey string
	}
	var recipients []legalMailRecipient
	var pubLegalVersionID uuid.UUID
	enqueuedUsers, dedupedUsers, suppressedUsers, failedUsers := 0, 0, 0, 0
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var legalVersionID uuid.UUID
		if input.Published {
			var existingDigest string
			qErr := pgtx.QueryRow(r.Context(), `
				SELECT id, digest FROM legal_versions WHERE document = $1 AND version = $2 FOR UPDATE
			`, slug, ver).Scan(&legalVersionID, &existingDigest)
			if qErr == nil && existingDigest != digestHex {
				return errImmutable
			}
			if errors.Is(qErr, pgx.ErrNoRows) {
				legalVersionID = id.NewV7()
				if _, err := pgtx.Exec(r.Context(), `
					INSERT INTO legal_versions (id, document, version, digest, content_key, title, rendered_markdown, published_by, is_immutable, effective_at)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, now())
				`, legalVersionID, slug, ver, digestHex, "legal:"+slug+":"+ver, title, renderedMD, p.StaffID); err != nil {
					return err
				}
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO legal_doc_overrides (slug, title, markdown, version, published, updated_by, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, now())
			ON CONFLICT (slug) DO UPDATE SET
				title = EXCLUDED.title,
				markdown = EXCLUDED.markdown,
				version = EXCLUDED.version,
				published = EXCLUDED.published,
				updated_by = EXCLUDED.updated_by,
				updated_at = now()
		`, slug, title, md, ver, input.Published, p.StaffID); err != nil {
			return err
		}
		// 仅当超管显式同时勾选 Published 与 NotifyUsers 时，在事务提交后分批短事务入队政策更新邮件，避免单大事务长时间锁表
		if input.Published && input.NotifyUsers {
			rows, qErr := pgtx.Query(r.Context(), `
				SELECT DISTINCT u.id, ue.address, ue.email_key
				FROM users u
				JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary = true
				WHERE u.state = 'active' AND ue.verified_at IS NOT NULL
				ORDER BY u.id
			`)
			if qErr != nil {
				return qErr
			}
			recipients = recipients[:0]
			for rows.Next() {
				var rec legalMailRecipient
				if rows.Scan(&rec.uid, &rec.addr, &rec.emailKey) == nil {
					recipients = append(recipients, rec)
				}
			}
			rows.Close()
			pubLegalVersionID = legalVersionID
			// 有收件人待广播时，待提交后分批短事务完成入队后再统一写入带完整统计的 staff.legal_doc_updated 审计
			if len(recipients) > 0 {
				return nil
			}
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.legal_doc_updated", "legal_doc", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"slug":                 slug,
				"version":              ver,
				"published":            input.Published,
				"notify_users":         input.Published && input.NotifyUsers,
				"notified_users":       0,
				"enqueued_users":       0,
				"deduped_users":        0,
				"suppressed_users":     0,
				"failed_users":         0,
				"notify_target_count":  0,
				"digest":               digestHex,
				"super_admin_override": true,
			})
	})
	if txErr == nil && len(recipients) > 0 {
		effTime := time.Now().UTC().Format("2006-01-02 15:04 UTC")
		policyURL := s.webURL("/legal/" + slug)
		notifyCtx, notifyCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
		defer notifyCancel()
		const batchSize = 50
		for start := 0; start < len(recipients); start += batchSize {
			end := start + batchSize
			if end > len(recipients) {
				end = len(recipients)
			}
			batch := recipients[start:end]
			_ = tx.WithRetry(notifyCtx, s.Pool, 2, func(pgtx pgx.Tx) error {
				for _, rec := range batch {
					bizKey := fmt.Sprintf("policy:%s:%s:%s", slug, ver, rec.uid.String())
					status, err := messaging.EnqueueEmailMailDetailed(notifyCtx, pgtx, s.Cipher, rec.addr, rec.emailKey, messaging.MailRequest{
						TemplateKey: "policy",
						BusinessKey: bizKey,
						ActionURL:   policyURL,
						Vars: map[string]string{
							"document": title,
							"time":     effTime,
						},
					})
					if err != nil {
						failedUsers++
						continue
					}
					switch status {
					case messaging.MailStatusEnqueued:
						enqueuedUsers++
						if pubLegalVersionID != uuid.Nil {
							if sp, spErr := pgtx.Begin(notifyCtx); spErr == nil {
								_, insErr := sp.Exec(notifyCtx, `
									INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
									SELECT $1, u.id, $3, $4, 'notice', $5
									FROM users u WHERE u.id = $2
								`, id.NewV7(), rec.uid, pubLegalVersionID, "staff:"+p.StaffID.String(), "policy_mail:"+ver)
								if insErr == nil {
									_ = sp.Commit(notifyCtx)
								} else {
									_ = sp.Rollback(notifyCtx)
								}
							}
						}
					case messaging.MailStatusDeduplicated:
						dedupedUsers++
					case messaging.MailStatusSuppressed:
						suppressedUsers++
					default:
						failedUsers++
					}
				}
				return nil
			})
		}
		_ = writeStaffAudit(notifyCtx, s.Pool, p, "staff.legal_doc_updated", "legal_doc", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"slug":                 slug,
				"version":              ver,
				"published":            input.Published,
				"notify_users":         true,
				"notified_users":       enqueuedUsers,
				"enqueued_users":       enqueuedUsers,
				"deduped_users":        dedupedUsers,
				"suppressed_users":     suppressedUsers,
				"failed_users":         failedUsers,
				"notify_target_count":  len(recipients),
				"digest":               digestHex,
				"super_admin_override": true,
			})
	}
	if txErr != nil {
		if errors.Is(txErr, errImmutable) {
			httpapi.WriteConflict(w, r, "version_immutable", "已发布版本不可原地修改", "该法律版本号已固化发布；为确保历史用户同意记录可追溯，请递增版本号后发布新版本。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	doc, err := s.Settings.LoadLegalDoc(r.Context(), slug)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, doc)
}

// HandlePublicLegalDoc 处理 GET /api/v1/legal/public/{slug}（优先返回 legal_versions 不可变已发布快照，不随草稿变量漂移）。
func (s *Service) HandlePublicLegalDoc(w http.ResponseWriter, r *http.Request) {
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if !settings.IsValidLegalSlug(slug) || s.Settings == nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"slug": slug, "published": false})
		return
	}
	var snapTitle, snapVer, snapMD, snapDigest string
	var snapAt time.Time
	err := s.Pool.QueryRow(r.Context(), `
		SELECT title, version, rendered_markdown, digest, effective_at
		FROM legal_versions
		WHERE document = $1 AND rendered_markdown <> ''
		ORDER BY effective_at DESC, id DESC LIMIT 1
	`, slug).Scan(&snapTitle, &snapVer, &snapMD, &snapDigest, &snapAt)
	if err == nil {
		displayVer := strings.TrimSpace(snapVer)
		if displayVer == "" || displayVer == "0.0.0-placeholder" {
			lv, _, _ := s.Settings.LoadLegal(r.Context())
			if fv := strings.TrimSpace(lv.Version); fv != "" && fv != "0.0.0-placeholder" {
				displayVer = fv
			} else {
				displayVer = "v1.0"
			}
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"slug":       slug,
			"published":  true,
			"title":      nonEmptyStr(snapTitle, settings.DefaultLegalTitle(slug)),
			"version":    displayVer,
			"digest":     snapDigest,
			"markdown":   snapMD,
			"immutable":  true,
			"updated_at": snapAt.UTC().Format(time.RFC3339),
		})
		return
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		httpapi.WriteInternal(w, r)
		return
	}
	doc, err := s.Settings.LoadLegalDoc(r.Context(), slug)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if !doc.Published {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"slug": slug, "published": false})
		return
	}
	resp := map[string]any{
		"slug":       doc.Slug,
		"title":      doc.Title,
		"version":    doc.Version,
		"markdown":   doc.RenderedMarkdown,
		"published":  true,
		"updated_at": doc.UpdatedAt,
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// --- 7. SEO & Promotion Settings ---

func (s *Service) HandleGetSEOSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	v, ver, ts := s.Settings.GetSEO(r.Context())
	ba := s.Settings.BuildBrandAssetsPublic(r.Context())
	effCanonical := s.seoCanonicalOrigin(v)
	curWeb := strings.TrimRight(strings.TrimSpace(s.Config.WebOrigin), "/")
	rawCanonical := strings.TrimRight(strings.TrimSpace(v.CanonicalOrigin), "/")
	resp := map[string]any{
		"site_title":                v.SiteTitle,
		"title_template":            v.TitleTemplate,
		"meta_keywords":             v.MetaKeywords,
		"meta_description":          v.MetaDescription,
		"og_title":                  v.OGTitle,
		"og_description":            v.OGDescription,
		"og_image_url":              v.OGImageURL,
		"effective_og_image_url":    s.Settings.ResolveEffectiveOGImage(r.Context(), v.OGImageURL, ba),
		"twitter_card":              v.TwitterCard,
		"canonical_origin":          effCanonical,
		"canonical_origin_raw":      v.CanonicalOrigin,
		"canonical_origin_custom":   v.CanonicalOriginCustom,
		"canonical_origin_mismatch": rawCanonical != "" && curWeb != "" && !strings.EqualFold(rawCanonical, curWeb),
		"allow_indexing":            v.AllowIndexing,
		"allow_ai_crawlers":         v.AllowAICrawlers,
		"ai_crawler_policy":         v.AICrawlerPolicy,
		"google_site_verification":  v.GoogleSiteVerification,
		"bing_site_verification":    v.BingSiteVerification,
		"baidu_site_verification":   v.BaiduSiteVerification,
		"llms_summary":              v.LLMSSummary,
		"geo_entity_summary":        v.GeoEntitySummary,
		"geo_target_audience":       v.GeoTargetAudience,
		"geo_key_capabilities":      v.GeoKeyCapabilities,
		"geo_same_as":               v.GeoSameAs,
		"geo_faqs":                  v.GeoFaqs,
		"page_overrides":            v.PageOverrides,
		"brand_assets":              ba,
		"version":                   ver,
		"runtime_meta":              s.Settings.BuildModuleRuntimeMeta(r.Context(), settings.KeySEO),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) HandleUpdateSEOSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input settings.SEOValue
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "SEO 设置参数无效："+err.Error(), nil)
		return
	}
	ver, _, err := s.Settings.SaveSEO(r.Context(), &p.StaffID, input)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_seo_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"site_title":           input.SiteTitle,
			"allow_indexing":       input.AllowIndexing,
			"allow_ai_crawlers":    input.AllowAICrawlers,
			"ai_crawler_policy":    input.AICrawlerPolicy,
			"overrides_count":      len(input.PageOverrides),
			"geo_faqs_count":       len(input.GeoFaqs),
			"version":              ver,
			"super_admin_override": true,
		})
	s.HandleGetSEOSettings(w, r)
}

// HandlePublicSEO 处理 GET /api/v1/seo（公开只读，供官网动态同步 SEO 元数据、品牌资产与站长验证标签）。
func (s *Service) HandlePublicSEO(w http.ResponseWriter, r *http.Request) {
	if s.Settings == nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"allow_indexing":       true,
			"allow_ai_crawlers":    true,
			"ai_crawler_policy":    "allow_all",
			"geo_key_capabilities": []string{},
			"geo_same_as":          []string{},
			"geo_faqs":             []any{},
			"page_overrides":       []any{},
			"brand_assets": settings.BrandAssetsPublic{
				Versions: map[string]string{},
			},
		})
		return
	}
	v, ver, ts := s.Settings.GetSEO(r.Context())
	ba := s.Settings.BuildBrandAssetsPublic(r.Context())
	effOG := s.Settings.ResolveEffectiveOGImage(r.Context(), v.OGImageURL, ba)
	resp := map[string]any{
		"site_title":               v.SiteTitle,
		"title_template":           v.TitleTemplate,
		"meta_keywords":            v.MetaKeywords,
		"meta_description":         v.MetaDescription,
		"og_title":                 v.OGTitle,
		"og_description":           v.OGDescription,
		"og_image_url":             effOG,
		"twitter_card":             v.TwitterCard,
		"canonical_origin":         s.seoCanonicalOrigin(v),
		"allow_indexing":           v.AllowIndexing,
		"allow_ai_crawlers":        v.AllowAICrawlers,
		"ai_crawler_policy":        v.AICrawlerPolicy,
		"google_site_verification": v.GoogleSiteVerification,
		"bing_site_verification":   v.BingSiteVerification,
		"baidu_site_verification":  v.BaiduSiteVerification,
		"llms_summary":             v.LLMSSummary,
		"geo_entity_summary":       v.GeoEntitySummary,
		"geo_target_audience":      v.GeoTargetAudience,
		"geo_key_capabilities":     v.GeoKeyCapabilities,
		"geo_same_as":              v.GeoSameAs,
		"geo_faqs":                 v.GeoFaqs,
		"page_overrides":           v.PageOverrides,
		"brand_assets":             ba,
		"version":                  ver,
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}
