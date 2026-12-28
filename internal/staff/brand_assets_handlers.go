package staff

import (
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/settings"
)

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
	if s.Settings == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	slot := strings.TrimSpace(chi.URLParam(r, "slot"))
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
