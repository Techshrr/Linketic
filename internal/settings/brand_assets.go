package settings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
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
	svgDangerousTags = map[string]bool{
		"script":        true,
		"foreignobject": true,
		"iframe":        true,
		"object":        true,
		"embed":         true,
		"applet":        true,
		"meta":          true,
		"link":          true,
		"base":          true,
		"animate":       true,
		"set":           true,
		"handler":       true,
	}
	svgDangerousTagRe    = regexp.MustCompile(`(?is)<\s*(?:[a-z0-9_-]+:)?(script|foreignobject|iframe|object|embed|applet|meta|link|base|animate|set|handler)\b`)
	svgEventAttrRe       = regexp.MustCompile(`(?is)\bon[a-z0-9_-]+\s*=`)
	svgDangerousSchemeRe = regexp.MustCompile(`(?is)(?:javascript|vbscript|data)\s*:`)
	svgCSSCommentRe      = regexp.MustCompile(`(?s)/\*.*?\*/`)
	svgStyleImportRe     = regexp.MustCompile(`(?is)@import\b`)
	svgStyleURLFuncRe    = regexp.MustCompile(`(?is)\burl\s*\(\s*["']?([^"')\s]*)`)
	svgCDATAMarkerRe     = regexp.MustCompile(`(?is)<!\[cdata\[|\]\]>`)
	svgCSSHexEscape      = regexp.MustCompile(`\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?`)
	svgControlRe         = regexp.MustCompile(`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+`)
	svgSafeDataImageRe   = regexp.MustCompile(`(?is)^data\s*:\s*image/(?:png|jpe?g|webp|gif)\s*;\s*base64\s*,[a-z0-9+/=\s]+$`)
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

func normalizeSVGText(src string) string {
	cleaned := svgControlRe.ReplaceAllString(src, "")
	cleaned = decodeSVGEntities(cleaned)
	cleaned = svgControlRe.ReplaceAllString(cleaned, "")
	cleaned = svgCDATAMarkerRe.ReplaceAllString(cleaned, "")
	cleaned = decodeCSSHexEscapes(cleaned)
	return strings.ToLower(strings.TrimSpace(cleaned))
}

func isSafeSVGDataURI(norm string) bool {
	return svgSafeDataImageRe.MatchString(norm)
}

func checkSVGCSS(rawCSS string) error {
	norm := normalizeSVGText(rawCSS)
	noComments := svgCSSCommentRe.ReplaceAllString(norm, "")
	// 去注释后再做一次空白压缩前的检查，避免 /**/ 拆分 @import 或 url()
	noComments = decodeCSSHexEscapes(noComments)
	if svgStyleImportRe.MatchString(noComments) {
		return errors.New("SVG 样式不允许包含 @import 指令")
	}
	if strings.Contains(noComments, "javascript:") || strings.Contains(noComments, "vbscript:") {
		return errors.New("SVG 样式含被禁止的脚本伪协议")
	}
	for _, um := range svgStyleURLFuncRe.FindAllStringSubmatch(noComments, -1) {
		if len(um) >= 2 {
			target := strings.TrimSpace(um[1])
			if !strings.HasPrefix(target, "#") {
				return errors.New("SVG 样式的 url() 仅允许同文档锚点 #id")
			}
		}
	}
	// 防御 url ( ... ) 带注释拆散或 data: 嵌套
	compact := svgCSSCommentRe.ReplaceAllString(norm, "")
	if regexp.MustCompile(`(?is)\bdata\s*:`).MatchString(compact) {
		return errors.New("SVG 样式不允许包含 data: 资源")
	}
	return nil
}

func checkSVGHrefValue(elemLocal, rawVal string) error {
	norm := normalizeSVGText(rawVal)
	if norm == "" {
		return nil
	}
	if strings.HasPrefix(norm, "#") {
		return nil
	}
	if strings.HasPrefix(norm, "javascript:") || strings.HasPrefix(norm, "vbscript:") {
		return errors.New("SVG href 含被禁止的脚本伪协议")
	}
	if strings.HasPrefix(norm, "data:") {
		if elemLocal == "image" && isSafeSVGDataURI(norm) {
			return nil
		}
		return errors.New("SVG href 含被禁止的 data: 协议")
	}
	if strings.HasPrefix(norm, "http:") || strings.HasPrefix(norm, "https:") || strings.HasPrefix(norm, "//") {
		return errors.New("SVG 不允许引用外部资源链接")
	}
	if elemLocal == "use" {
		return errors.New("SVG <use> 仅允许引用同文档锚点 #id")
	}
	return errors.New("SVG href 仅允许同文档锚点 #id")
}

// SanitizeAndValidateSVG 使用 encoding/xml 词法级白名单严格校验 SVG，拦截 DOCTYPE/ENTITY、
// xml-stylesheet 等处理指令、危险标签（含 animate/set/handler）、on* 事件、任意命名空间 *:href
// 非法协议/外链、非安全 data: 与混淆内联样式。
func SanitizeAndValidateSVG(raw []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(trimmed) == 0 {
		return nil, errors.New("SVG 内容为空")
	}
	dec := xml.NewDecoder(bytes.NewReader(trimmed))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var (
		hasRootSVG bool
		inStyle    bool
		styleBuf   strings.Builder
		depth      int
	)
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("SVG XML 结构无效：%w", err)
		}
		switch t := tok.(type) {
		case xml.Directive:
			return nil, errors.New("SVG 不允许包含 DOCTYPE、ENTITY 或其它 XML 声明指令")
		case xml.ProcInst:
			if !strings.EqualFold(strings.TrimSpace(t.Target), "xml") {
				return nil, fmt.Errorf("SVG 不允许包含处理指令 <?%s?>", t.Target)
			}
		case xml.StartElement:
			depth++
			local := strings.ToLower(strings.TrimSpace(t.Name.Local))
			if depth == 1 {
				if local != "svg" {
					return nil, errors.New("文件根节点不是有效的 <svg> 元素")
				}
				hasRootSVG = true
			}
			if svgDangerousTags[local] {
				return nil, fmt.Errorf("SVG 含被禁止的元素 <%s>", local)
			}
			if local == "style" {
				inStyle = true
				styleBuf.Reset()
			}
			for _, attr := range t.Attr {
				attrLocal := strings.ToLower(strings.TrimSpace(attr.Name.Local))
				attrSpace := strings.ToLower(strings.TrimSpace(attr.Name.Space))
				if strings.HasPrefix(attrLocal, "on") {
					return nil, fmt.Errorf("SVG 含被禁止的事件处理属性 %s", attrLocal)
				}
				if attrLocal == "href" || strings.HasSuffix(attrLocal, ":href") || (attrSpace != "" && attrLocal == "href") {
					if err := checkSVGHrefValue(local, attr.Value); err != nil {
						return nil, err
					}
					continue
				}
				if attrLocal == "style" {
					if err := checkSVGCSS(attr.Value); err != nil {
						return nil, err
					}
					continue
				}
				normVal := normalizeSVGText(attr.Value)
				if strings.Contains(normVal, "javascript:") || strings.Contains(normVal, "vbscript:") {
					return nil, errors.New("SVG 属性含被禁止的脚本伪协议")
				}
				if strings.Contains(normVal, "data:") && !(local == "image" && attrLocal == "href" && isSafeSVGDataURI(normVal)) {
					return nil, errors.New("SVG 属性含被禁止的 data: 协议")
				}
				if strings.Contains(normVal, "url(") {
					if err := checkSVGCSS(attr.Value); err != nil {
						return nil, err
					}
				}
			}
		case xml.EndElement:
			local := strings.ToLower(strings.TrimSpace(t.Name.Local))
			if local == "style" && inStyle {
				if err := checkSVGCSS(styleBuf.String()); err != nil {
					return nil, err
				}
				inStyle = false
				styleBuf.Reset()
			}
			depth--
		case xml.CharData:
			if inStyle {
				styleBuf.Write(t)
				continue
			}
			// 检查双重编码或残留危险脚本标记
			normText := normalizeSVGText(string(t))
			if svgDangerousTagRe.MatchString(normText) {
				return nil, errors.New("SVG 文本含被禁止的脚本或嵌入标签")
			}
			if svgEventAttrRe.MatchString(normText) {
				return nil, errors.New("SVG 文本含被禁止的事件处理属性")
			}
		}
	}
	if !hasRootSVG {
		return nil, errors.New("文件不是有效的 SVG 文档")
	}
	if inStyle {
		if err := checkSVGCSS(styleBuf.String()); err != nil {
			return nil, err
		}
	}
	// 兜底检查解码后整体仍不含危险脚本/伪协议（如畸形实体混淆）
	decoded := normalizeSVGText(string(trimmed))
	if strings.Contains(decoded, "<!entity") || strings.Contains(decoded, "<!doctype") {
		return nil, errors.New("SVG 不允许包含 DOCTYPE 或 ENTITY 声明")
	}
	if svgDangerousTagRe.MatchString(decoded) {
		return nil, errors.New("SVG 含被禁止的脚本或嵌入标签")
	}
	if svgDangerousSchemeRe.MatchString(decoded) {
		// 仅允许合法 <image href="data:image/png|jpeg|webp|gif;base64,...">
		cleanedData := regexp.MustCompile(`(?is)data\s*:\s*image/(?:png|jpe?g|webp|gif)\s*;\s*base64\s*,[a-z0-9+/=\s]+`).ReplaceAllString(decoded, "")
		if svgDangerousSchemeRe.MatchString(cleanedData) {
			return nil, errors.New("SVG 含被禁止的脚本或 data: 伪协议")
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
