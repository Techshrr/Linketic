package staff

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/settings"
)

// BrandBootstrapSlot 为零闪烁品牌引导脚本的公开虚拟槽位名。
const BrandBootstrapSlot = "bootstrap.js"

type brandBootstrapAssets struct {
	LogoLightURL string `json:"logo_light_url"`
	LogoDarkURL  string `json:"logo_dark_url"`
	FaviconURL   string `json:"favicon_url"`
	OGImageURL   string `json:"og_image_url"`
	FooterQR1URL string `json:"footer_qr_1_url"`
	FooterQR2URL string `json:"footer_qr_2_url"`
}

type brandBootstrapPayload struct {
	BrandName      string                       `json:"brand_name"`
	BrandAssets    brandBootstrapAssets         `json:"brand_assets"`
	SiteAppearance settings.SiteAppearanceValue `json:"site_appearance"`
}

type metaBootstrapPayload struct {
	BrandName           string                       `json:"brand_name"`
	Subtitle            string                       `json:"subtitle"`
	ShortHost           string                       `json:"short_host"`
	FileHost            string                       `json:"file_host"`
	AppOrigin           string                       `json:"app_origin"`
	WebOrigin           string                       `json:"web_origin"`
	ICPNumber           string                       `json:"icp_number"`
	PublicSecurityBeian string                       `json:"public_security_beian"`
	TelecomLicense      string                       `json:"telecom_license"`
	AnnouncementEnabled bool                         `json:"announcement_enabled"`
	AnnouncementText    string                       `json:"announcement_text"`
	AnnouncementURL     string                       `json:"announcement_url"`
	MaintenanceMode     bool                         `json:"maintenance_mode"`
	MaintenanceMessage  string                       `json:"maintenance_message"`
	SiteMode            string                       `json:"site_mode"`
	PricingBadgeText    string                       `json:"pricing_badge_text"`
	HeaderNav           settings.HeaderNavConfig     `json:"header_nav"`
	FooterConfig        settings.FooterConfig        `json:"footer_config"`
	SiteAppearance      settings.SiteAppearanceValue `json:"site_appearance"`
	BrandAssets         brandBootstrapAssets         `json:"brand_assets"`
}

func buildBrandAssetsPayload(ba settings.BrandAssetsPublic) brandBootstrapAssets {
	return brandBootstrapAssets{
		LogoLightURL: strings.TrimSpace(ba.LogoLightURL),
		LogoDarkURL:  strings.TrimSpace(ba.LogoDarkURL),
		FaviconURL:   strings.TrimSpace(ba.FaviconURL),
		OGImageURL:   strings.TrimSpace(ba.OGImageURL),
		FooterQR1URL: strings.TrimSpace(ba.FooterQR1URL),
		FooterQR2URL: strings.TrimSpace(ba.FooterQR2URL),
	}
}

func escapeInlineJSON(raw []byte, err error, fallback string) string {
	if err != nil {
		return fallback
	}
	s := string(raw)
	s = strings.ReplaceAll(s, "</", `<\/`)
	s = strings.ReplaceAll(s, "\u2028", `\u2028`)
	s = strings.ReplaceAll(s, "\u2029", `\u2029`)
	return s
}

func normalizeSiteAppearance(ap settings.SiteAppearanceValue) settings.SiteAppearanceValue {
	switch strings.ToLower(strings.TrimSpace(ap.ThemeDefault)) {
	case "system", "light", "dark":
		ap.ThemeDefault = strings.ToLower(strings.TrimSpace(ap.ThemeDefault))
	default:
		ap.ThemeDefault = "system"
	}
	ap.AuthStage = settings.NormalizeAuthStageRead(ap.AuthStage)
	return ap
}

func marshalBrandBootstrapJSON(brandName string, ba settings.BrandAssetsPublic, ap settings.SiteAppearanceValue) string {
	payload := brandBootstrapPayload{
		BrandName:      nonEmptyStr(strings.TrimSpace(brandName), "Linketic"),
		BrandAssets:    buildBrandAssetsPayload(ba),
		SiteAppearance: normalizeSiteAppearance(ap),
	}
	raw, err := json.Marshal(payload)
	return escapeInlineJSON(raw, err, `{"brand_name":"Linketic","brand_assets":{"logo_light_url":"","logo_dark_url":"","favicon_url":"","og_image_url":"","footer_qr_1_url":"","footer_qr_2_url":""},"site_appearance":{"theme_default":"system","allow_user_theme_switch":true,"auth_stage":{"enabled":true,"badge":"","headline":"","description":"","preview_host":"","preview_path":"","guarantees":[]}}}`)
}

func defaultMetaBootstrapPayload(brandName string, ba settings.BrandAssetsPublic) metaBootstrapPayload {
	brand := nonEmptyStr(strings.TrimSpace(brandName), "Linketic")
	chrome := settings.DefaultSiteChrome(brand)
	return metaBootstrapPayload{
		BrandName:      brand,
		SiteMode:       chrome.SiteMode,
		HeaderNav:      chrome.HeaderNav,
		FooterConfig:   chrome.Footer,
		SiteAppearance: settings.DefaultSiteAppearance(),
		BrandAssets:    buildBrandAssetsPayload(ba),
	}
}

func (s *Service) buildMetaBootstrapPayload(ctx context.Context, brandName string, ba settings.BrandAssetsPublic) metaBootstrapPayload {
	brand := nonEmptyStr(strings.TrimSpace(brandName), "Linketic")
	meta := defaultMetaBootstrapPayload(brand, ba)
	meta.ShortHost = strings.TrimSpace(s.Config.ShortHost)
	meta.FileHost = strings.TrimSpace(s.Config.FileHost)
	meta.AppOrigin = strings.TrimSpace(s.Config.AppOrigin)
	meta.WebOrigin = strings.TrimSpace(s.Config.WebOrigin)
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		chrome, _, _ := s.Settings.LoadSiteChrome(ctx)
		ap, _, _ := s.Settings.LoadSiteAppearance(ctx)
		meta.BrandName = nonEmptyStr(strings.TrimSpace(g.BrandName), brand)
		meta.Subtitle = g.Subtitle
		meta.ICPNumber = g.ICPNumber
		meta.PublicSecurityBeian = g.PublicSecurityBeian
		meta.TelecomLicense = g.TelecomLicense
		meta.AnnouncementEnabled = g.AnnouncementEnabled
		meta.AnnouncementText = g.AnnouncementText
		meta.AnnouncementURL = g.AnnouncementURL
		meta.MaintenanceMode = g.MaintenanceMode
		meta.MaintenanceMessage = g.MaintenanceMessage
		meta.SiteMode = chrome.SiteMode
		meta.PricingBadgeText = chrome.PricingBadgeText
		meta.HeaderNav = chrome.HeaderNav
		meta.FooterConfig = chrome.Footer
		meta.SiteAppearance = ap
	}
	return meta
}

func marshalMetaBootstrapJSON(meta metaBootstrapPayload) string {
	meta.SiteAppearance = normalizeSiteAppearance(meta.SiteAppearance)
	raw, err := json.Marshal(meta)
	return escapeInlineJSON(raw, err, `{"brand_name":"Linketic","site_appearance":{"theme_default":"system","allow_user_theme_switch":true,"auth_stage":{"enabled":true,"badge":"","headline":"","description":"","preview_host":"","preview_path":"","guarantees":[]}},"brand_assets":{"logo_light_url":"","logo_dark_url":"","favicon_url":"","og_image_url":"","footer_qr_1_url":"","footer_qr_2_url":""}}`)
}

// buildBrandBootstrapJS 生成零闪烁品牌与公开运行态引导脚本（保持既有调用签名兼容）。
func buildBrandBootstrapJS(brandName string, ba settings.BrandAssetsPublic, injectHeadLinks bool) string {
	return buildBrandAndMetaBootstrapJS(brandName, ba, nil, injectHeadLinks)
}

// buildBrandAndMetaBootstrapJS 生成零闪烁品牌与 window.__LINKETIC_META__ 同步引导自包含 IIFE 脚本。
// injectHeadLinks 为 true 时（/brand-assets/bootstrap.js）同时向 document.head 去重注入 Logo preload 与更新 favicon；
// 为 false 时（SSR <script data-lk-brand-ssr>）复用同一同步状态逻辑，避免与 SSR 静态标签重复。
func buildBrandAndMetaBootstrapJS(brandName string, ba settings.BrandAssetsPublic, meta *metaBootstrapPayload, injectHeadLinks bool) string {
	resolvedMeta := defaultMetaBootstrapPayload(brandName, ba)
	if meta != nil {
		resolvedMeta = *meta
	}
	resolvedMeta.SiteAppearance = normalizeSiteAppearance(resolvedMeta.SiteAppearance)
	dataJSON := marshalBrandBootstrapJSON(brandName, ba, resolvedMeta.SiteAppearance)
	metaJSON := marshalMetaBootstrapJSON(resolvedMeta)
	var b strings.Builder
	b.WriteString("(function(){var d=")
	b.WriteString(dataJSON)
	b.WriteString(";window.__LINKETIC_BRAND__=d;window.__LINKETIC_META__=")
	b.WriteString(metaJSON)
	b.WriteString(`;try{localStorage.setItem("lk_brand_meta",JSON.stringify(d));}catch(e){}var r=document.documentElement;var ba=(d&&d.brand_assets)||{};var ap=(d&&d.site_appearance)||{};var dt=(ap.theme_default==="dark"||ap.theme_default==="light"||ap.theme_default==="system")?ap.theme_default:"system";var sw=ap.allow_user_theme_switch!==false;var t=r?r.getAttribute("data-theme"):"";if(sw){if(t!=="dark"&&t!=="light"){try{var mp=document.cookie.match(/(?:^|;\s*)lk_theme_pref=(dark|light)(?:;|$)/);t=mp?mp[1]:"";}catch(e){t="";}}if(t!=="dark"&&t!=="light"){try{t=localStorage.getItem("linketic-theme-pref")||"";}catch(e){t="";}}if(t!=="dark"&&t!=="light"){try{var m=document.cookie.match(/(?:^|;\s*)lk_theme=(dark|light)(?:;|$)/);t=m?m[1]:"";}catch(e){t="";}}if(t!=="dark"&&t!=="light"){try{t=localStorage.getItem("linketic-theme")||"";}catch(e){t="";}}}else{t=dt==="system"?"":dt;}if(t!=="dark"&&t!=="light"){if(dt==="dark"||dt==="light"){t=dt;}else{try{t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}catch(e){t="light";}}}var activeUrl=t==="dark"?(ba.logo_dark_url||ba.logo_light_url):ba.logo_light_url;if(activeUrl){if(r){r.setAttribute("data-has-brand-logo","1");}`)
	if injectHeadLinks {
		b.WriteString(`var h=document.head;if(h){var ls=h.getElementsByTagName("link"),dup=false;for(var i=0;i<ls.length;i++){if(ls[i].rel==="preload"&&ls[i].getAttribute("as")==="image"&&ls[i].getAttribute("href")===activeUrl){dup=true;break;}}if(!dup){var pl=document.createElement("link");pl.rel="preload";pl.as="image";pl.href=activeUrl;h.appendChild(pl);}}`)
	}
	b.WriteString(`}else if(r){r.removeAttribute("data-has-brand-logo");}`)
	if injectHeadLinks {
		b.WriteString(`if(ba.favicon_url&&document.head){var h2=document.head,ls2=h2.getElementsByTagName("link"),fav=null;for(var j=0;j<ls2.length;j++){var rl=(ls2[j].rel||"").toLowerCase();if(rl==="icon"||rl==="shortcut icon"){fav=ls2[j];break;}}if(fav){fav.removeAttribute("type");fav.setAttribute("href",ba.favicon_url);}else{fav=document.createElement("link");fav.rel="icon";fav.href=ba.favicon_url;h2.appendChild(fav);}}`)
	}
	b.WriteString("})();")
	return b.String()
}

func writeBrandBootstrapJSResponse(w http.ResponseWriter, r *http.Request, brandName string, ba settings.BrandAssetsPublic) {
	writeBrandAndMetaBootstrapJSResponse(w, r, brandName, ba, nil)
}

func writeBrandAndMetaBootstrapJSResponse(w http.ResponseWriter, r *http.Request, brandName string, ba settings.BrandAssetsPublic, meta *metaBootstrapPayload) {
	body := buildBrandAndMetaBootstrapJS(brandName, ba, meta, true)
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, max-age=0, must-revalidate")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(body))
	}
}

// HandleListBrandAssets 处理 GET /api/v1/staff/settings/brand-assets。
func (s *Service) HandleListBrandAssets(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	items, err := s.Settings.ListBrandAssetsMeta(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":        items,
		"brand_assets": s.Settings.BuildBrandAssetsPublic(r.Context()),
	})
}

// HandleUploadBrandAsset 处理 POST /api/v1/staff/settings/brand-assets/{slot}（仅 super_admin，multipart file）。
func (s *Service) HandleUploadBrandAsset(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	slot := strings.TrimSpace(chi.URLParam(r, "slot"))
	if !settings.IsValidBrandAssetSlot(slot) {
		httpapi.WriteBadRequest(w, r, "不支持的品牌资产槽位，仅支持 logo_light、logo_dark、favicon、og_image、footer_qr_1 或 footer_qr_2。", nil)
		return
	}

	// 限制整个 multipart 请求体不超过 2 MiB + 128 KiB 表单开销
	r.Body = http.MaxBytesReader(w, r.Body, settings.MaxBrandAssetBytes+128*1024)
	if err := r.ParseMultipartForm(settings.MaxBrandAssetBytes + 64*1024); err != nil {
		httpapi.WriteBadRequest(w, r, "上传请求无效或超过 2 MiB 大小限制。", nil)
		return
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请通过 file 字段上传品牌图片文件。", nil)
		return
	}
	defer func() { _ = file.Close() }()

	raw, err := io.ReadAll(io.LimitReader(file, settings.MaxBrandAssetBytes+1))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "读取上传文件失败。", nil)
		return
	}
	if len(raw) > settings.MaxBrandAssetBytes {
		httpapi.WriteBadRequest(w, r, "品牌资产文件大小不能超过 2 MiB。", nil)
		return
	}

	meta, err := s.Settings.PutBrandAsset(r.Context(), slot, raw, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "settings.brand_asset_updated", "brand_asset", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"slot":      slot,
			"mime_type": meta.MIMEType,
			"byte_size": meta.ByteSize,
			"sha256":    meta.SHA256,
		})
	httpx.WriteJSON(w, http.StatusOK, meta)
}

// HandleDeleteBrandAsset 处理 DELETE /api/v1/staff/settings/brand-assets/{slot}（仅 super_admin）。
func (s *Service) HandleDeleteBrandAsset(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	slot := strings.TrimSpace(chi.URLParam(r, "slot"))
	if !settings.IsValidBrandAssetSlot(slot) {
		httpapi.WriteBadRequest(w, r, "不支持的品牌资产槽位，仅支持 logo_light、logo_dark、favicon、og_image、footer_qr_1 或 footer_qr_2。", nil)
		return
	}
	deleted, err := s.Settings.DeleteBrandAsset(r.Context(), slot)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "settings.brand_asset_deleted", "brand_asset", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"slot":    slot,
			"deleted": deleted,
		})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"slot":    slot,
		"deleted": deleted,
	})
}

// HandlePublicBrandAsset 处理公开读取 GET /api/v1/brand-assets/{slot} 与 GET /brand-assets/{slot}。
func (s *Service) HandlePublicBrandAsset(w http.ResponseWriter, r *http.Request) {
	slot := strings.TrimSpace(chi.URLParam(r, "slot"))
	if slot == BrandBootstrapSlot {
		brandName := nonEmptyStr(strings.TrimSpace(s.Config.BrandName), "Linketic")
		var ba settings.BrandAssetsPublic
		if s.Settings != nil {
			g, _, _, _ := s.Settings.LoadGeneral(r.Context())
			brandName = nonEmptyStr(strings.TrimSpace(g.BrandName), brandName)
			ba = s.Settings.BuildBrandAssetsPublic(r.Context())
		}
		meta := s.buildMetaBootstrapPayload(r.Context(), brandName, ba)
		writeBrandAndMetaBootstrapJSResponse(w, r, brandName, ba, &meta)
		return
	}
	if s.Settings == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if !settings.IsValidBrandAssetSlot(slot) {
		httpapi.WriteNotFound(w, r)
		return
	}
	asset, found, err := s.Settings.GetBrandAsset(r.Context(), slot)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if !found {
		httpapi.WriteNotFound(w, r)
		return
	}
	etag := `"` + asset.SHA256 + `"`
	settings.WriteBrandAssetHeaders(w, asset)
	if inm := strings.TrimSpace(r.Header.Get("If-None-Match")); inm != "" && (inm == etag || inm == asset.SHA256) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(asset.Bytes)
	}
}
