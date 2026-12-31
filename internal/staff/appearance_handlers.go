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

// HandleGetAppearanceSettings 处理 GET /api/v1/staff/settings/appearance。
func (s *Service) HandleGetAppearanceSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	ctx := r.Context()
	v, ver, ts := s.Settings.LoadSiteAppearance(ctx)
	resp := map[string]any{
		"theme_default":           v.ThemeDefault,
		"allow_user_theme_switch": v.AllowUserThemeSwitch,
		"auth_stage":              v.AuthStage,
		"version":                 ver,
		"runtime_meta":            s.Settings.BuildModuleRuntimeMeta(ctx, settings.KeyAppearance),
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleUpdateAppearanceSettings 处理 PUT /api/v1/staff/settings/appearance（仅 super_admin）。
func (s *Service) HandleUpdateAppearanceSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	var input settings.SiteAppearanceValue
	// 兼容旧客户端仅更新 theme_default/allow_user_theme_switch 时保留默认 auth_stage.enabled=true
	input.AuthStage = settings.DefaultAuthStage()
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "站点外观设置参数无效，请核对字段名称与类型。", nil)
		return
	}
	clean, ver, _, err := s.Settings.SaveSiteAppearance(r.Context(), input, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	if s.Pool != nil {
		_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_appearance_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"theme_default":           clean.ThemeDefault,
				"allow_user_theme_switch": clean.AllowUserThemeSwitch,
				"auth_stage":              clean.AuthStage,
				"version":                 ver,
				"super_admin_override":    true,
			})
	}
	s.HandleGetAppearanceSettings(w, r)
}

// HandleResetAppearanceSettings 处理 POST /api/v1/staff/settings/appearance/reset（仅 super_admin）。
func (s *Service) HandleResetAppearanceSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	def, ver, _, err := s.Settings.ResetSiteAppearance(r.Context(), &p.StaffID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Pool != nil {
		_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.settings_appearance_reset", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{
				"theme_default":           def.ThemeDefault,
				"allow_user_theme_switch": def.AllowUserThemeSwitch,
				"auth_stage":              def.AuthStage,
				"version":                 ver,
				"super_admin_override":    true,
			})
	}
	s.HandleGetAppearanceSettings(w, r)
}
