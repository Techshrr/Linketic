package settings

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestValidateBrandAssetBytesAndSVGSecurity(t *testing.T) {
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	webpBytes := append([]byte("RIFF\x10\x00\x00\x00WEBP"), make([]byte, 8)...)
	jpegBytes := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10}
	icoBytes := []byte{0x00, 0x00, 0x01, 0x00, 0x01, 0x00}
	cleanSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#2563eb"/></svg>`)

	if mt, _, err := ValidateBrandAssetBytes(SlotFavicon, pngBytes); err != nil || mt != "image/png" {
		t.Fatalf("favicon PNG 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotFavicon, icoBytes); err != nil || mt != "image/x-icon" {
		t.Fatalf("favicon ICO 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotLogoLight, webpBytes); err != nil || mt != "image/webp" {
		t.Fatalf("logo_light WebP 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotLogoDark, cleanSVG); err != nil || mt != "image/svg+xml" {
		t.Fatalf("logo_dark 干净 SVG 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotOGImage, jpegBytes); err != nil || mt != "image/jpeg" {
		t.Fatalf("og_image JPEG 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotFooterQR1, pngBytes); err != nil || mt != "image/png" {
		t.Fatalf("footer_qr_1 PNG 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotFooterQR1, jpegBytes); err != nil || mt != "image/jpeg" {
		t.Fatalf("footer_qr_1 JPEG 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotFooterQR2, webpBytes); err != nil || mt != "image/webp" {
		t.Fatalf("footer_qr_2 WebP 应通过: mt=%q err=%v", mt, err)
	}
	if mt, _, err := ValidateBrandAssetBytes(SlotFooterQR2, cleanSVG); err != nil || mt != "image/svg+xml" {
		t.Fatalf("footer_qr_2 干净 SVG 应通过: mt=%q err=%v", mt, err)
	}
	if _, _, err := ValidateBrandAssetBytes(SlotFooterQR1, icoBytes); err == nil {
		t.Fatal("footer_qr_1 不应允许 ICO")
	}
	if _, _, err := ValidateBrandAssetBytes(SlotFooterQR2, []byte(`<svg><script>alert(1)</script></svg>`)); err == nil {
		t.Fatal("footer_qr_2 危险 SVG 必须被拦截")
	}
	if len(BrandAssetSlots) != 6 {
		t.Fatalf("BrandAssetSlots 应包含 6 个槽位，实际=%d", len(BrandAssetSlots))
	}
	pubRaw, err := json.Marshal(BrandAssetsPublic{
		FooterQR1URL: "/brand-assets/footer_qr_1?v=12345678",
		FooterQR2URL: "/brand-assets/footer_qr_2?v=87654321",
		Versions:     map[string]string{"footer_qr_1": "12345678"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(pubRaw), `"footer_qr_1_url"`) || !strings.Contains(string(pubRaw), `"footer_qr_2_url"`) {
		t.Fatalf("BrandAssetsPublic 缺少 footer_qr JSON 字段: %s", string(pubRaw))
	}
	if _, _, err := ValidateBrandAssetBytes(SlotOGImage, cleanSVG); err == nil {
		t.Fatal("og_image 不应允许 SVG")
	}
	if _, _, err := ValidateBrandAssetBytes(SlotLogoLight, icoBytes); err == nil {
		t.Fatal("logo_light 不应允许 ICO")
	}
	if _, _, err := ValidateBrandAssetBytes(SlotLogoLight, bytes.Repeat(pngBytes, MaxBrandAssetBytes/len(pngBytes)+10)); err == nil {
		t.Fatal("超过 2 MiB 必须被拒绝")
	}

	badSVGs := []string{
		`<svg><script>alert(1)</script></svg>`,
		`<svg><foreignObject><div>hi</div></foreignObject></svg>`,
		`<svg onload="alert(1)"></svg>`,
		`<svg><a href="javascript:alert(1)">x</a></svg>`,
		`<svg><a href="vbscript:msgbox(1)">x</a></svg>`,
		`<svg><image href="https://evil.example/x.png"/></svg>`,
		`<svg><use href="https://evil.example/sprite.svg#a"/></svg>`,
		`<svg style="fill:url(https://evil.example/p.svg)"></svg>`,
		`<!DOCTYPE svg><svg></svg>`,
		`<svg><style>@import url("https://evil.example/a.css");</style></svg>`,
		`<svg><style>@import "evil.css";</style></svg>`,
		`<svg><style>.a{background:url(/evil.png);}</style></svg>`,
		`<svg><style>.a{fill:url(data:image/png;base64,AAAA);}</style></svg>`,
		`<svg><a><animate attributeName="href" values="javascript:alert(1)"/></a></svg>`,
		`<svg><a><set attributeName="xlink:href" to="https://evil.example"/></a></svg>`,
		`<svg><animate attributeName="opacity" from="0" to="1" dur="1s"/></svg>`,
		`<svg><set attributeName="fill" to="red"/></svg>`,
		`<svg><handler>alert(1)</handler></svg>`,
		`<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg"></svg>`,
		`<!DOCTYPE svg [<!ENTITY xxe "test">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg" xmlns:custom="http://www.w3.org/1999/xlink"><a custom:href="javascript:alert(1)">x</a></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E"/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg" style="fill:u/*x*/rl(https://evil.example/a.png)"></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg" style="@/*x*/import 'https://evil.example/a.css'"></svg>`,
	}
	for _, s := range badSVGs {
		if _, _, err := ValidateBrandAssetBytes(SlotLogoLight, []byte(s)); err == nil {
			t.Fatalf("危险 SVG 未被拦截: %s", s)
		}
	}
	// 合法同文档锚点引用与安全位图 data URI 应放行
	safeStyleSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"></linearGradient></defs><style>.a{fill:url(#g)}</style><rect class="a" width="10" height="10"/></svg>`)
	if _, _, err := ValidateBrandAssetBytes(SlotLogoLight, safeStyleSVG); err != nil {
		t.Fatalf("合法同文档 #id style 不应被误拦: %v", err)
	}
	safeDataImageSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>`)
	if _, _, err := ValidateBrandAssetBytes(SlotLogoLight, safeDataImageSVG); err != nil {
		t.Fatalf("合法 data:image/png 内嵌位图不应被误拦: %v", err)
	}
	// 空 WebOrigin 应回退相对路径
	emptyOriginSvc := NewService(nil, nil, config.Config{})
	if got := emptyOriginSvc.brandAssetPublicURL(SlotLogoLight, "1234567890abcdef"); got != "/brand-assets/logo_light?v=12345678" {
		t.Fatalf("空 WebOrigin 品牌资产路径不符: %q", got)
	}
}

func TestWriteBrandAssetHeaders(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteBrandAssetHeaders(rec, BrandAsset{
		Slot:     SlotLogoLight,
		MIMEType: "image/svg+xml",
		SHA256:   "abcdef0123456789",
	})
	if rec.Header().Get("Content-Security-Policy") != "sandbox; default-src 'none'" {
		t.Fatalf("SVG 必须返回严格 CSP sandbox; default-src 'none', 实际=%q", rec.Header().Get("Content-Security-Policy"))
	}
	if rec.Header().Get("Cross-Origin-Resource-Policy") != "cross-origin" {
		t.Fatalf("必须设置 CORP cross-origin")
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("必须设置 nosniff")
	}
	if rec.Header().Get("ETag") != `"abcdef0123456789"` {
		t.Fatalf("ETag 不匹配: %q", rec.Header().Get("ETag"))
	}
	if !strings.Contains(rec.Header().Get("Cache-Control"), "max-age=3600") {
		t.Fatalf("Cache-Control 缺失 max-age=3600: %q", rec.Header().Get("Cache-Control"))
	}
}

func TestSEOValueBackwardCompatAndPolicyNormalize(t *testing.T) {
	legacyJSON := `{"site_title":"旧标题","allow_indexing":true,"allow_ai_crawlers":false}`
	var v SEOValue
	if err := json.Unmarshal([]byte(legacyJSON), &v); err != nil {
		t.Fatalf("旧 JSON 反序列化失败: %v", err)
	}
	p, allow := NormalizeAICrawlerPolicy(v.AICrawlerPolicy, v.AllowAICrawlers)
	if p != "disallow_all" || allow {
		t.Fatalf("旧 allow_ai_crawlers=false 应归一为 disallow_all, 实际=%q %v", p, allow)
	}
	if p2, a2 := NormalizeAICrawlerPolicy("search_only", false); p2 != "search_only" || !a2 {
		t.Fatalf("search_only 归一错误: %q %v", p2, a2)
	}
}

func TestBuildModuleRuntimeMetaLocalized(t *testing.T) {
	svc := NewService(nil, nil, config.Config{
		AppEnv:    "development",
		AuthMode:  "local_fixture",
		WebOrigin: "http://localhost:4321",
	})
	meta := svc.BuildModuleRuntimeMeta(context.Background(), KeyGeneral)
	for _, forbidden := range []string{"true", "false", "local_fixture", "live"} {
		if strings.Contains(meta.EffectiveSummary, forbidden) {
			t.Fatalf("general EffectiveSummary 不应包含英文枚举/布尔 %q: %s", forbidden, meta.EffectiveSummary)
		}
	}
	if !strings.Contains(meta.EffectiveSummary, "已开放") || !strings.Contains(meta.EffectiveSummary, "本地测试模式") {
		t.Fatalf("general EffectiveSummary 应为简体中文: %s", meta.EffectiveSummary)
	}
	opsMeta := svc.BuildModuleRuntimeMeta(context.Background(), KeyOperations)
	if strings.Contains(opsMeta.EffectiveSummary, "true") || strings.Contains(opsMeta.EffectiveSummary, "false") {
		t.Fatalf("operations EffectiveSummary 不应包含英文布尔: %s", opsMeta.EffectiveSummary)
	}
}
