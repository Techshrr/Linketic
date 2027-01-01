package staff

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/settings"
)

func mountPublicBrandAssetRouter(svc *Service) http.Handler {
	r := chi.NewRouter()
	r.Get("/brand-assets/{slot}", svc.HandlePublicBrandAsset)
	r.Head("/brand-assets/{slot}", svc.HandlePublicBrandAsset)
	r.Get("/api/v1/brand-assets/{slot}", svc.HandlePublicBrandAsset)
	r.Head("/api/v1/brand-assets/{slot}", svc.HandlePublicBrandAsset)
	return r
}

func extractBootstrapPayloadJSON(t *testing.T, js string) brandBootstrapPayload {
	t.Helper()
	const prefix = "(function(){var d="
	const suffix = ";window.__LINKETIC_BRAND__=d;"
	start := strings.Index(js, prefix)
	if start < 0 {
		t.Fatalf("bootstrap.js 缺少期望 IIFE 前缀:\n%s", js)
	}
	rest := js[start+len(prefix):]
	end := strings.Index(rest, suffix)
	if end < 0 {
		t.Fatalf("bootstrap.js 缺少 window.__LINKETIC_BRAND__ 赋值:\n%s", js)
	}
	rawJSON := rest[:end]
	var out brandBootstrapPayload
	if err := json.Unmarshal([]byte(rawJSON), &out); err != nil {
		t.Fatalf("bootstrap.js 内嵌 JSON 无法解析: %v\nraw=%s", err, rawJSON)
	}
	return out
}

func assertBootstrapHeaders(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("期望 HTTP 200，实际 %d", rec.Code)
	}
	for k, want := range map[string]string{
		"Content-Type":                 "application/javascript; charset=utf-8",
		"Cache-Control":                "no-cache, max-age=0, must-revalidate",
		"X-Content-Type-Options":       "nosniff",
		"Cross-Origin-Resource-Policy": "cross-origin",
	} {
		if got := rec.Header().Get(k); got != want {
			t.Fatalf("响应头 %s 期望 %q，实际 %q", k, want, got)
		}
	}
}

func TestHandlePublicBrandAssetBootstrapGETAndHEAD(t *testing.T) {
	cfg := config.Config{
		BrandName: "Linketic Studio",
		WebOrigin: "https://www.linketic.example",
	}
	svc := &Service{
		Config:   cfg,
		Settings: settings.NewService(nil, nil, cfg),
	}
	router := mountPublicBrandAssetRouter(svc)

	// 1. GET /brand-assets/bootstrap.js（无自定义 Logo 时回落品牌名并输出完整协议结构）
	req := httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	assertBootstrapHeaders(t, rec)

	body := rec.Body.String()
	for _, want := range []string{
		`window.__LINKETIC_BRAND__=d`,
		`localStorage.setItem("lk_brand_meta",JSON.stringify(d))`,
		`getAttribute("data-theme")`,
		`lk_theme_pref=(dark|light)`,
		`localStorage.getItem("linketic-theme-pref")`,
		`lk_theme=(dark|light)`,
		`localStorage.getItem("linketic-theme")`,
		`(prefers-color-scheme: dark)`,
		`setAttribute("data-has-brand-logo","1")`,
		`pl.rel="preload"`,
		`pl.as="image"`,
		`fav.rel="icon"`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("bootstrap.js 缺少预期逻辑片段 %q:\n%s", want, body)
		}
	}
	// 严格核验主题键解析优先级顺序：data-theme -> lk_theme_pref -> linketic-theme-pref -> lk_theme -> linketic-theme -> theme_default -> prefers-color-scheme
	order := []string{
		`getAttribute("data-theme")`,
		`lk_theme_pref=(dark|light)`,
		`localStorage.getItem("linketic-theme-pref")`,
		`lk_theme=(dark|light)`,
		`localStorage.getItem("linketic-theme")`,
		`(prefers-color-scheme: dark)`,
	}
	prevIdx := -1
	for _, token := range order {
		idx := strings.Index(body, token)
		if idx <= prevIdx {
			t.Fatalf("bootstrap.js 主题键解析顺序错误：%q 应位于索引 %d 之后，实际=%d\n%s", token, prevIdx, idx, body)
		}
		prevIdx = idx
	}
	payload := extractBootstrapPayloadJSON(t, body)
	if payload.BrandName != "Linketic Studio" {
		t.Fatalf("brand_name 期望 Linketic Studio，实际 %q", payload.BrandName)
	}
	if !payload.SiteAppearance.AuthStage.Enabled || payload.SiteAppearance.AuthStage.Guarantees == nil {
		t.Fatalf("bootstrap.js site_appearance.auth_stage 缺少默认启用态或非空数组: %+v", payload.SiteAppearance.AuthStage)
	}
	if payload.BrandAssets.LogoLightURL != "" || payload.BrandAssets.LogoDarkURL != "" || payload.BrandAssets.FaviconURL != "" {
		t.Fatalf("未上传资产时各 URL 应为空字符串: %+v", payload.BrandAssets)
	}

	// 2. HEAD /api/v1/brand-assets/bootstrap.js 返回正确响应头且响应体为空
	headReq := httptest.NewRequest(http.MethodHead, "/api/v1/brand-assets/bootstrap.js", nil)
	headRec := httptest.NewRecorder()
	router.ServeHTTP(headRec, headReq)
	assertBootstrapHeaders(t, headRec)
	if headRec.Body.Len() != 0 {
		t.Fatalf("HEAD 请求不应写入响应体，实际写入 %d 字节", headRec.Body.Len())
	}

	// 3. Config.BrandName 与 Settings 均为空时安全回落 "Linketic"
	nilSvc := &Service{}
	nilRouter := mountPublicBrandAssetRouter(nilSvc)
	fallbackReq := httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil)
	fallbackRec := httptest.NewRecorder()
	nilRouter.ServeHTTP(fallbackRec, fallbackReq)
	assertBootstrapHeaders(t, fallbackRec)
	if got := extractBootstrapPayloadJSON(t, fallbackRec.Body.String()).BrandName; got != "Linketic" {
		t.Fatalf("默认回落品牌名期望 Linketic，实际 %q", got)
	}

	// 4. 非法 slot 仍返回 404，不受 bootstrap.js 放行影响
	badReq := httptest.NewRequest(http.MethodGet, "/brand-assets/evil.js", nil)
	badRec := httptest.NewRecorder()
	router.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusNotFound {
		t.Fatalf("非法槽位应返回 404，实际 %d", badRec.Code)
	}
}

func TestBrandAssetsBootstrapWithCustomAssetsAndXSSEscaping(t *testing.T) {
	// 1. 有完整自定义品牌资产时，HTTP 响应与 JSON 协议字段完整一致
	ba := settings.BrandAssetsPublic{
		LogoLightURL: "https://www.linketic.example/brand-assets/logo_light?v=1111aaaa",
		LogoDarkURL:  "https://www.linketic.example/brand-assets/logo_dark?v=2222bbbb",
		FaviconURL:   "https://www.linketic.example/brand-assets/favicon?v=3333cccc",
		OGImageURL:   "https://www.linketic.example/brand-assets/og_image?v=4444dddd",
		FooterQR1URL: "https://www.linketic.example/brand-assets/footer_qr_1?v=5555eeee",
		FooterQR2URL: "https://www.linketic.example/brand-assets/footer_qr_2?v=6666ffff",
		Versions:     map[string]string{"logo_light": "1111aaaa"},
	}
	req := httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil)
	rec := httptest.NewRecorder()
	writeBrandBootstrapJSResponse(rec, req, "星辰分发", ba)
	assertBootstrapHeaders(t, rec)

	js := rec.Body.String()
	// 协议严格仅包含 brand_name 与 brand_assets 的 6 个固定字段，不包含多余的 versions
	if strings.Contains(js, `"versions"`) {
		t.Fatalf("bootstrap.js JSON 协议不应混入多余 versions 字段:\n%s", js)
	}
	payload := extractBootstrapPayloadJSON(t, js)
	if payload.BrandName != "星辰分发" ||
		payload.BrandAssets.LogoLightURL != ba.LogoLightURL ||
		payload.BrandAssets.LogoDarkURL != ba.LogoDarkURL ||
		payload.BrandAssets.FaviconURL != ba.FaviconURL ||
		payload.BrandAssets.OGImageURL != ba.OGImageURL ||
		payload.BrandAssets.FooterQR1URL != ba.FooterQR1URL ||
		payload.BrandAssets.FooterQR2URL != ba.FooterQR2URL {
		t.Fatalf("自定义品牌资产协议字段不匹配: got=%+v", payload)
	}

	// 2. XSS 与 JS 行分隔符（</script>、U+2028、U+2029）必须彻底转义，通过 HandlePublicBrandAsset 端到端验证
	xssBrand := "Linketic</script><script>alert(1)</script>\u2028line\u2029sep"
	cfg := config.Config{BrandName: xssBrand}
	svc := &Service{Config: cfg, Settings: settings.NewService(nil, nil, cfg)}
	router := mountPublicBrandAssetRouter(svc)

	xssReq := httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil)
	xssRec := httptest.NewRecorder()
	router.ServeHTTP(xssRec, xssReq)
	assertBootstrapHeaders(t, xssRec)
	xssJS := xssRec.Body.String()
	for _, forbidden := range []string{"</script>", "</", "\u2028", "\u2029"} {
		if strings.Contains(xssJS, forbidden) {
			t.Fatalf("bootstrap.js 未转义危险字符序列 %q:\n%s", forbidden, xssJS)
		}
	}
	if decoded := extractBootstrapPayloadJSON(t, xssJS).BrandName; decoded != xssBrand {
		t.Fatalf("转义后的 JSON 应能无损还原原始品牌名: got=%q want=%q", decoded, xssBrand)
	}

	// 3. URL 字段含 XSS 字符同样安全转义
	xssAssets := settings.BrandAssetsPublic{
		LogoLightURL: "https://cdn.example/logo.svg?a=</script>&b=\u2028\u2029",
	}
	urlRec := httptest.NewRecorder()
	writeBrandBootstrapJSResponse(urlRec, req, "Linketic", xssAssets)
	urlJS := urlRec.Body.String()
	for _, forbidden := range []string{"</script>", "</", "\u2028", "\u2029"} {
		if strings.Contains(urlJS, forbidden) {
			t.Fatalf("URL 字段中的危险字符 %q 未转义:\n%s", forbidden, urlJS)
		}
	}
}
