package settings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// MaxBrandAssetBytes 限制单个品牌资产最大 2 MiB。
	MaxBrandAssetBytes = 2 * 1024 * 1024

	SlotLogoLight = "logo_light"
	SlotLogoDark  = "logo_dark"
	SlotFavicon   = "favicon"
	SlotOGImage   = "og_image"
	SlotFooterQR1 = "footer_qr_1"
	SlotFooterQR2 = "footer_qr_2"
)

// BrandAssetSlots 为固定受控槽位顺序。
var BrandAssetSlots = []string{
	SlotLogoLight,
	SlotLogoDark,
	SlotFavicon,
	SlotOGImage,
	SlotFooterQR1,
	SlotFooterQR2,
}

// BrandAssetMeta 描述单个品牌资产的元信息（不含二进制内容）。
type BrandAssetMeta struct {
	Slot      string `json:"slot"`
	Exists    bool   `json:"exists"`
	MIMEType  string `json:"mime_type,omitempty"`
	ByteSize  int    `json:"byte_size,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	URL       string `json:"url,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// BrandAsset 包含元信息与原始安全字节。
type BrandAsset struct {
	Slot      string
	MIMEType  string
	Bytes     []byte
	ByteSize  int
	SHA256    string
	UpdatedAt time.Time
}

// BrandAssetsPublic 供 /api/v1/meta 与 /api/v1/seo 暴露给前端与网关使用。
type BrandAssetsPublic struct {
	LogoLightURL string            `json:"logo_light_url"`
	LogoDarkURL  string            `json:"logo_dark_url"`
	FaviconURL   string            `json:"favicon_url"`
	OGImageURL   string            `json:"og_image_url"`
	FooterQR1URL string            `json:"footer_qr_1_url"`
	FooterQR2URL string            `json:"footer_qr_2_url"`
	Versions     map[string]string `json:"versions"`
}

// IsValidBrandAssetSlot 校验槽位名合法性。
func IsValidBrandAssetSlot(slot string) bool {
	switch strings.TrimSpace(slot) {
	case SlotLogoLight, SlotLogoDark, SlotFavicon, SlotOGImage, SlotFooterQR1, SlotFooterQR2:
		return true
	default:
		return false
	}
}

var (
	svgDangerousTagRe    = regexp.MustCompile(`(?is)<\s*(script|foreignobject|iframe|object|embed|applet|meta|link|base)\b`)
	svgEventAttrRe       = regexp.MustCompile(`(?is)\bon[a-z0-9_-]+\s*=`)
	svgDangerousSchemeRe = regexp.MustCompile(`(?is)(javascript|vbscript|data\s*:\s*text/html)\s*:`)
	svgDataSVGRe         = regexp.MustCompile(`(?is)data\s*:\s*image/svg\+xml`)
	svgExternalRefRe     = regexp.MustCompile(`(?is)(?:xlink:)?href\s*=\s*["']?\s*(https?:|//)`)
	svgExternalURLFuncRe = regexp.MustCompile(`(?is)url\s*\(\s*["']?\s*(https?:|//)`)
	svgStyleTagRe        = regexp.MustCompile(`(?is)<\s*style\b[^>]*>(.*?)(?:</\s*style\s*>|$)`)
	svgStyleImportRe     = regexp.MustCompile(`(?is)@import\b`)
	svgStyleURLFuncRe    = regexp.MustCompile(`(?is)\burl\s*\(\s*["']?([^"')\s]*)`)
	svgAnimateHrefRe     = regexp.MustCompile(`(?is)<\s*(?:animate|set)\b[^>]*\battributename\s*=\s*["']?\s*(?:xlink:)?href(?:["'\s/>]|$)`)
	svgUseHrefRe         = regexp.MustCompile(`(?is)<\s*use\b[^>]+(?:xlink:)?href\s*=\s*["']?([^"'\s>]+)`)
)

func decodeSVGEntities(raw string) string {
	cur := raw
	for i := 0; i < 16; i++ {
		next := html.UnescapeString(cur)
		if next == cur {
			break
		}
		cur = next
	}
	return cur
}

var (
	svgCDATAMarkerRe = regexp.MustCompile(`(?is)<!\[cdata\[|\]\]>`)
	svgCSSHexEscape  = regexp.MustCompile(`\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?`)
	svgControlRe     = regexp.MustCompile(`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+`)
	svgStyleBlockRe  = regexp.MustCompile(`(?is)<\s*style\b[^>]*>(.*?)(?:</\s*style\s*>|$)`)
)

func decodeCSSHexEscapes(s string) string {
	return svgCSSHexEscape.ReplaceAllStringFunc(s, func(tok string) string {
		hexStr := strings.TrimSpace(strings.TrimPrefix(tok, `\`))
		var r rune
		for i := 0; i < len(hexStr); i++ {
			c := hexStr[i]
			var v rune
			switch {
			case c >= '0' && c <= '9':
				v = rune(c - '0')
			case c >= 'a' && c <= 'f':
				v = rune(c-'a') + 10
			case c >= 'A' && c <= 'F':
				v = rune(c-'A') + 10
			default:
				return tok
			}
			r = (r << 4) | v
		}
		if r == 0 || r > 0x10ffff {
			return ""
		}
		return string(r)
	})
}

func normalizeSVGForRiskCheck(src string) string {
	cleaned := svgControlRe.ReplaceAllString(src, "")
	cleaned = svgCDATAMarkerRe.ReplaceAllString(cleaned, "")
	cleaned = decodeCSSHexEscapes(cleaned)
	return strings.ToLower(cleaned)
}

func checkSVGRisk(lower string) error {
	if strings.Contains(lower, "<!entity") || strings.Contains(lower, "<!doctype") {
		return errors.New("SVG 不允许包含 DOCTYPE 或 ENTITY 声明")
	}
	if svgDangerousTagRe.MatchString(lower) {
		return errors.New("SVG 含被禁止的脚本或嵌入标签")
	}
	if svgEventAttrRe.MatchString(lower) {
		return errors.New("SVG 含被禁止的事件处理属性")
	}
	if svgDangerousSchemeRe.MatchString(lower) {
		return errors.New("SVG 含被禁止的脚本伪协议")
	}
	if svgDataSVGRe.MatchString(lower) {
		return errors.New("SVG 不允许嵌套 data:image/svg+xml 资源")
	}
	if svgAnimateHrefRe.MatchString(lower) {
		return errors.New("SVG 不允许通过 <animate>/<set> 修改 href 属性")
	}
	if svgExternalRefRe.MatchString(lower) || svgExternalURLFuncRe.MatchString(lower) {
		return errors.New("SVG 不允许引用外部资源链接")
	}
	// 拦截 CSS 属性值中被空白拆分或混淆的 url()/import（如 u\72l(...)、url (http://...)）
	for _, sm := range svgStyleBlockRe.FindAllStringSubmatch(lower, -1) {
		if len(sm) < 2 {
			continue
		}
		css := sm[1]
		cssNoComments := regexp.MustCompile(`(?s)/\*.*?\*/`).ReplaceAllString(css, "")
		if svgStyleImportRe.MatchString(cssNoComments) {
			return errors.New("SVG <style> 不允许包含 @import 指令")
		}
		for _, um := range svgStyleURLFuncRe.FindAllStringSubmatch(cssNoComments, -1) {
			if len(um) >= 2 && !strings.HasPrefix(strings.TrimSpace(um[1]), "#") {
				return errors.New("SVG <style> 的 url() 仅允许同文档锚点 #id")
			}
		}
	}
	for _, m := range svgUseHrefRe.FindAllStringSubmatch(lower, -1) {
		if len(m) >= 2 && !strings.HasPrefix(strings.TrimSpace(m[1]), "#") {
			return errors.New("SVG <use> 仅允许引用同文档锚点 #id")
		}
	}
	return nil
}

// SanitizeAndValidateSVG 强制校验并拒绝危险 SVG 元素、事件属性、脚本伪协议及外部资源引用（覆盖多层实体编码、CSS 十六进制转义、CDATA 与控制字符绕过）。
func SanitizeAndValidateSVG(raw []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(trimmed) == 0 {
		return nil, errors.New("SVG 内容为空")
	}
	src := string(trimmed)
	lower := strings.ToLower(src)
	if !strings.Contains(lower, "<svg") {
		return nil, errors.New("文件不是有效的 SVG 文档")
	}
	if err := checkSVGRisk(lower); err != nil {
		return nil, err
	}
	decoded := decodeSVGEntities(src)
	normalized := normalizeSVGForRiskCheck(decoded)
	if err := checkSVGRisk(normalized); err != nil {
		return nil, err
	}
	// 再做一次去注释/控制字符并解码 HTML 实体后的二次检查（防 <!CDATA[&#x...;]]> 与交叉嵌套）
	twice := strings.ToLower(decodeSVGEntities(normalized))
	if twice != normalized {
		if err := checkSVGRisk(twice); err != nil {
			return nil, err
		}
	}
	return trimmed, nil
}

// ValidateBrandAssetBytes 根据槽位白名单与文件头魔数校验资产字节，返回规范化 MIME 与安全字节。
func ValidateBrandAssetBytes(slot string, raw []byte) (string, []byte, error) {
	slot = strings.TrimSpace(slot)
	if !IsValidBrandAssetSlot(slot) {
		return "", nil, errors.New("不支持的品牌资产槽位")
	}
	if len(raw) == 0 {
		return "", nil, errors.New("上传文件为空")
	}
	if len(raw) > MaxBrandAssetBytes {
		return "", nil, errors.New("品牌资产文件大小不能超过 2 MiB")
	}

	mimeType := detectBrandAssetMIME(raw)
	if mimeType == "" {
		return "", nil, errors.New("无法识别的图片格式，请上传受支持的 PNG、WebP、JPEG、ICO 或 SVG 文件")
	}

	allowed := false
	switch slot {
	case SlotFavicon:
		allowed = mimeType == "image/png" || mimeType == "image/x-icon" || mimeType == "image/svg+xml"
	case SlotLogoLight, SlotLogoDark:
		allowed = mimeType == "image/png" || mimeType == "image/webp" || mimeType == "image/svg+xml"
	case SlotOGImage:
		allowed = mimeType == "image/png" || mimeType == "image/jpeg" || mimeType == "image/webp"
	case SlotFooterQR1, SlotFooterQR2:
		allowed = mimeType == "image/png" || mimeType == "image/jpeg" || mimeType == "image/webp" || mimeType == "image/svg+xml"
	}
	if !allowed {
		return "", nil, fmt.Errorf("槽位 %s 不支持格式 %s", slot, mimeType)
	}

	if mimeType == "image/svg+xml" {
		clean, err := SanitizeAndValidateSVG(raw)
		if err != nil {
			return "", nil, err
		}
		return mimeType, clean, nil
	}
	return mimeType, raw, nil
}

func detectBrandAssetMIME(data []byte) string {
	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		return "image/png"
	}
	// JPEG: FF D8 FF
	if len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "image/jpeg"
	}
	// WebP: RIFF....WEBP
	if len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp"
	}
	// ICO: 00 00 01 00
	if len(data) >= 4 && bytes.Equal(data[:4], []byte{0x00, 0x00, 0x01, 0x00}) {
		return "image/x-icon"
	}
	// SVG: XML or <svg tag
	head := data
	if len(head) > 1024 {
		head = head[:1024]
	}
	lower := strings.ToLower(strings.TrimSpace(string(bytes.TrimPrefix(head, []byte{0xEF, 0xBB, 0xBF}))))
	if strings.HasPrefix(lower, "<svg") || (strings.HasPrefix(lower, "<?xml") && strings.Contains(lower, "<svg")) {
		return "image/svg+xml"
	}
	return ""
}

// WriteBrandAssetHeaders 为品牌资产响应设置缓存、跨域与 SVG 沙箱安全头。
func WriteBrandAssetHeaders(w http.ResponseWriter, asset BrandAsset) {
	w.Header().Set("Content-Type", asset.MIMEType)
	w.Header().Set("ETag", `"`+asset.SHA256+`"`)
	w.Header().Set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if asset.MIMEType == "image/svg+xml" {
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	}
}

func sha8(sum string) string {
	if len(sum) >= 8 {
		return sum[:8]
	}
	return sum
}

func (s *Service) brandAssetPublicURL(slot, hash string) string {
	base := strings.TrimRight(strings.TrimSpace(s.Config.WebOrigin), "/")
	if base == "" {
		return "/brand-assets/" + slot + "?v=" + sha8(hash)
	}
	return base + "/brand-assets/" + slot + "?v=" + sha8(hash)
}

// ListBrandAssetsMeta 返回全部槽位的元数据列表（无字节）。
func (s *Service) ListBrandAssetsMeta(ctx context.Context) ([]BrandAssetMeta, error) {
	bySlot := make(map[string]BrandAssetMeta, len(BrandAssetSlots))
	for _, slot := range BrandAssetSlots {
		bySlot[slot] = BrandAssetMeta{Slot: slot, Exists: false}
	}
	if s.Pool != nil {
		rows, err := s.Pool.Query(ctx, `
			SELECT slot, mime_type, byte_size, sha256, updated_at
			FROM brand_assets
		`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var slot, mimeType, hash string
			var size int
			var ts time.Time
			if err := rows.Scan(&slot, &mimeType, &size, &hash, &ts); err != nil {
				return nil, err
			}
			bySlot[slot] = BrandAssetMeta{
				Slot:      slot,
				Exists:    true,
				MIMEType:  mimeType,
				ByteSize:  size,
				SHA256:    hash,
				URL:       "/api/v1/brand-assets/" + slot + "?v=" + sha8(hash),
				UpdatedAt: ts.UTC().Format(time.RFC3339),
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	out := make([]BrandAssetMeta, 0, len(BrandAssetSlots))
	for _, slot := range BrandAssetSlots {
		out = append(out, bySlot[slot])
	}
	return out, nil
}

// GetBrandAsset 读取指定槽位的完整品牌资产字节。
func (s *Service) GetBrandAsset(ctx context.Context, slot string) (BrandAsset, bool, error) {
	slot = strings.TrimSpace(slot)
	if !IsValidBrandAssetSlot(slot) {
		return BrandAsset{}, false, nil
	}
	if s.Pool == nil {
		return BrandAsset{}, false, nil
	}
	var a BrandAsset
	err := s.Pool.QueryRow(ctx, `
		SELECT slot, mime_type, bytes, byte_size, sha256, updated_at
		FROM brand_assets
		WHERE slot = $1
	`, slot).Scan(&a.Slot, &a.MIMEType, &a.Bytes, &a.ByteSize, &a.SHA256, &a.UpdatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return BrandAsset{}, false, nil
		}
		return BrandAsset{}, false, err
	}
	return a, true, nil
}

// PutBrandAsset 校验并持久化上传的品牌资产。
func (s *Service) PutBrandAsset(ctx context.Context, slot string, raw []byte, actorID *uuid.UUID) (BrandAssetMeta, error) {
	mimeType, clean, err := ValidateBrandAssetBytes(slot, raw)
	if err != nil {
		return BrandAssetMeta{}, err
	}
	if s.Pool == nil {
		return BrandAssetMeta{}, errors.New("数据库未初始化")
	}
	sum := sha256.Sum256(clean)
	hashHex := hex.EncodeToString(sum[:])
	var ts time.Time
	err = s.Pool.QueryRow(ctx, `
		INSERT INTO brand_assets (slot, mime_type, bytes, byte_size, sha256, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, now())
		ON CONFLICT (slot) DO UPDATE SET
			mime_type = EXCLUDED.mime_type,
			bytes = EXCLUDED.bytes,
			byte_size = EXCLUDED.byte_size,
			sha256 = EXCLUDED.sha256,
			updated_by = EXCLUDED.updated_by,
			updated_at = now()
		RETURNING updated_at
	`, slot, mimeType, clean, len(clean), hashHex, actorID).Scan(&ts)
	if err != nil {
		return BrandAssetMeta{}, err
	}
	return BrandAssetMeta{
		Slot:      slot,
		Exists:    true,
		MIMEType:  mimeType,
		ByteSize:  len(clean),
		SHA256:    hashHex,
		URL:       "/api/v1/brand-assets/" + slot + "?v=" + sha8(hashHex),
		UpdatedAt: ts.UTC().Format(time.RFC3339),
	}, nil
}

// DeleteBrandAsset 删除指定槽位的品牌资产。
func (s *Service) DeleteBrandAsset(ctx context.Context, slot string) (bool, error) {
	slot = strings.TrimSpace(slot)
	if !IsValidBrandAssetSlot(slot) {
		return false, errors.New("不支持的品牌资产槽位")
	}
	if s.Pool == nil {
		return false, nil
	}
	tag, err := s.Pool.Exec(ctx, `DELETE FROM brand_assets WHERE slot = $1`, slot)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// BuildBrandAssetsPublic 构建公开 brand_assets 映射（带 ?v=<sha8>）。
func (s *Service) BuildBrandAssetsPublic(ctx context.Context) BrandAssetsPublic {
	pub := BrandAssetsPublic{
		Versions: map[string]string{},
	}
	if s.Pool == nil {
		return pub
	}
	items, err := s.ListBrandAssetsMeta(ctx)
	if err != nil {
		return pub
	}
	for _, it := range items {
		if !it.Exists || it.SHA256 == "" {
			continue
		}
		v := sha8(it.SHA256)
		pub.Versions[it.Slot] = v
		u := s.brandAssetPublicURL(it.Slot, it.SHA256)
		switch it.Slot {
		case SlotLogoLight:
			pub.LogoLightURL = u
		case SlotLogoDark:
			pub.LogoDarkURL = u
		case SlotFavicon:
			pub.FaviconURL = u
		case SlotOGImage:
			pub.OGImageURL = u
		case SlotFooterQR1:
			pub.FooterQR1URL = u
		case SlotFooterQR2:
			pub.FooterQR2URL = u
		}
	}
	return pub
}

// IsDefaultOGImage 判断 OG 图片地址是否为空、相对路径 /og-card.png 或当前（或显式传入的历史）WebOrigin+"/og-card.png"。
// 不再将任意第三方 CDN 主机上的 /og-card.png 误判为默认占位图。
func IsDefaultOGImage(configuredOG, webOrigin string, legacyOrigins ...string) bool {
	trimmed := strings.TrimSpace(configuredOG)
	if trimmed == "" || trimmed == "/og-card.png" {
		return true
	}
	trimmedNorm := strings.TrimRight(trimmed, "/")
	origin := strings.TrimRight(strings.TrimSpace(webOrigin), "/")
	if origin != "" && strings.EqualFold(trimmedNorm, origin+"/og-card.png") {
		return true
	}
	for _, lo := range legacyOrigins {
		l := strings.TrimRight(strings.TrimSpace(lo), "/")
		if l != "" && strings.EqualFold(trimmedNorm, l+"/og-card.png") {
			return true
		}
	}
	return false
}

// ResolveEffectiveOGImage 在未手填自定义 og_image_url（或仍是默认 /og-card.png）时优先返回已上传 og_image 资产。
func (s *Service) ResolveEffectiveOGImage(ctx context.Context, configuredOG string, pub BrandAssetsPublic) string {
	trimmed := strings.TrimSpace(configuredOG)
	if IsDefaultOGImage(trimmed, s.Config.WebOrigin) && pub.OGImageURL != "" {
		return pub.OGImageURL
	}
	return trimmed
}
