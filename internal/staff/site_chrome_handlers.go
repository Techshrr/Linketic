package staff

import (
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/settings"
)

// HandleGetNavigationSettings 处理 GET /api/v1/staff/settings/navigation。
func (s *Service) HandleGetNavigationSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	ctx := r.Context()
	v, ver, ts := s.Settings.LoadSiteChrome(ctx)
	g, _, _, _ := s.Settings.LoadGeneral(ctx)
	resp := map[string]any{
		"site_mode":             v.SiteMode,
		"pricing_badge_text":    v.PricingBadgeText,
		"header_nav":            v.HeaderNav,
		"footer":                v.Footer,
		"version":               ver,
		"icp_number":            g.ICPNumber,
		"public_security_beian": g.PublicSecurityBeian,
		"telecom_license":       g.TelecomLicense,
		"runtime_meta":          s.Settings.BuildModuleRuntimeMeta(ctx, settings.KeySiteChrome),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleUpdateNavigationSettings 处理 PUT /api/v1/staff/settings/navigation（仅 super_admin）。
func (s *Service) HandleUpdateNavigationSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input settings.SiteChromeValue
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "站点导航与页脚配置参数无效："+err.Error(), nil)
		return
	}
	ver, _, err := s.Settings.SaveSiteChrome(r.Context(), input, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	if s.Pool != nil {
		_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_navigation_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"site_mode":            input.SiteMode,
				"header_links_count":   len(input.HeaderNav.Links),
				"footer_columns_count": len(input.Footer.Columns),
				"footer_legal_count":   len(input.Footer.LegalLinks),
				"version":              ver,
				"super_admin_override": true,
			})
	}
	s.HandleGetNavigationSettings(w, r)
}

// HandleResetNavigationSettings 处理 POST /api/v1/staff/settings/navigation/reset（仅 super_admin）。
func (s *Service) HandleResetNavigationSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	def, ver, _, err := s.Settings.ResetSiteChrome(r.Context(), &p.StaffID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Pool != nil {
		_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_navigation_reset", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"site_mode":            def.SiteMode,
				"version":              ver,
				"super_admin_override": true,
			})
	}
	s.HandleGetNavigationSettings(w, r)
}

// HandleGetLegalTemplateDefault 处理 GET /api/v1/staff/settings/legal/docs/{slug}/default。
func (s *Service) HandleGetLegalTemplateDefault(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	slug := strings.TrimSpace(chi.URLParam(r, "slug"))
	if !settings.IsValidLegalSlug(slug) {
		httpapi.WriteNotFound(w, r)
		return
	}
	rawMD, err := s.Settings.LoadDefaultLegalTemplate(slug)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	ctx := r.Context()
	lv, _, _ := s.Settings.LoadLegal(ctx)
	renderedMD := s.Settings.ApplyLegalVars(rawMD, lv)
	curDoc, err := s.Settings.LoadLegalDoc(ctx, slug)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"slug":              slug,
		"title":             settings.DefaultLegalTitle(slug),
		"markdown":          rawMD,
		"rendered_markdown": renderedMD,
		"suggested_version": settings.SuggestNextLegalVersion(curDoc.Version),
		"current_version":   curDoc.Version,
		"current_published": curDoc.Published,
	})
}
