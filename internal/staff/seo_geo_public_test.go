package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/settings"
)

func TestSEOGEOGeneratorsAndHTMLInjection(t *testing.T) {
	cfg := config.Config{
		BrandName: "Linketic",
		WebOrigin: "https://www.linketic.example",
	}
	svc := &Service{
		Config:   cfg,
		Settings: settings.NewService(nil, nil, cfg),
	}

	robots := svc.BuildRobotsTXT(context.Background())
	for _, want := range []string{"Googlebot", "Baiduspider", "GPTBot", "OAI-SearchBot", "Sitemap: https://www.linketic.example/sitemap.xml"} {
		if !strings.Contains(robots, want) {
			t.Fatalf("robots.txt 缺少 %q:\n%s", want, robots)
		}
	}

	sm := svc.BuildSitemapXML(context.Background())
	if !strings.Contains(sm, "<urlset") {
		t.Fatalf("sitemap.xml 内容异常:\n%s", sm)
	}
	for _, forbidden := range []string{"/features", "/security"} {
		if strings.Contains(sm, "https://www.linketic.example"+forbidden+"<") {
			t.Fatalf("sitemap.xml 不应包含不存在的路由 %q:\n%s", forbidden, sm)
		}
	}
	for _, wantRoute := range []string{
		"https://www.linketic.example/</loc>",
		"https://www.linketic.example/products/links</loc>",
		"https://www.linketic.example/products/files</loc>",
		"https://www.linketic.example/products/text</loc>",
		"https://www.linketic.example/products/bio</loc>",
		"https://www.linketic.example/solutions/teams</loc>",
		"https://www.linketic.example/solutions/developers</loc>",
		"https://www.linketic.example/solutions/creators</loc>",
		"https://www.linketic.example/pricing</loc>",
		"https://www.linketic.example/developers</loc>",
		"https://www.linketic.example/docs</loc>",
		"https://www.linketic.example/help</loc>",
		"https://www.linketic.example/changelog</loc>",
		"https://www.linketic.example/status</loc>",
		"https://www.linketic.example/abuse</loc>",
		"https://www.linketic.example/contact</loc>",
	} {
		if !strings.Contains(sm, wantRoute) {
			t.Fatalf("sitemap.xml 缺少真实路由 %q:\n%s", wantRoute, sm)
		}
	}

	llms := svc.BuildLLMSTXT(context.Background())
	llmsFull := svc.BuildLLMSFullTXT(context.Background())
	if !strings.Contains(llms, "# Linketic") || !strings.Contains(llmsFull, "llms-full.txt") {
		t.Fatalf("llms 产物异常:\n%s", llms)
	}
	for _, forbidden := range []string{"/features)", "/security)"} {
		if strings.Contains(llms, forbidden) {
			t.Fatalf("llms.txt 不应包含不存在的路由 %q:\n%s", forbidden, llms)
		}
	}
	for _, wantLLMS := range []string{"/products/links)", "/docs)", "/changelog)"} {
		if !strings.Contains(llms, wantLLMS) {
			t.Fatalf("llms.txt 缺少真实路由 %q:\n%s", wantLLMS, llms)
		}
	}

	// 模拟包含静态默认 Meta / Icon / Canonical / OG / Twitter / JSON-LD 的官网 HTML
	baseHTML := `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="manifest" href="/manifest.webmanifest" />
<title>旧标题</title>
<meta name="description" content="旧静态描述" />
<link rel="canonical" href="https://www.linketic.example/" />
<link rel="alternate" hreflang="zh-CN" href="https://www.linketic.example/" />
<meta name="robots" content="index, follow, max-snippet:-1" />
<meta property="og:locale" content="zh_CN" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Linketic" />
<meta property="og:title" content="旧 OG 标题" />
<meta property="og:description" content="旧 OG 描述" />
<meta property="og:url" content="https://www.linketic.example/" />
<meta property="og:image" content="https://www.linketic.example/og-card.png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:alt" content="默认封面" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="旧 Twitter 标题" />
<meta name="twitter:description" content="旧 Twitter 描述" />
<meta name="twitter:image" content="https://www.linketic.example/og-card.png" />
<script type="application/ld+json">[{"@type":"Organization","name":"Old"}]</script>
</head><body><h1>hi</h1></body></html>`
	seoVal := settings.SEOValue{
		SiteTitle:              "Linketic $1 测试站 $$ 优惠",
		MetaDescription:        "专业的简体中文多租户链接与内容分发平台，安全稳定高效，低至 $9.9/月。",
		OGImageURL:             "",
		CanonicalOrigin:        "https://www.linketic.example",
		AllowIndexing:          true,
		GoogleSiteVerification: "g-token",
		BingSiteVerification:   "b-token",
		BaiduSiteVerification:  "bd-token",
		GeoEntitySummary:       "企业级链接与内容分发平台。",
		GeoKeyCapabilities:     []string{"短链", "文件"},
		GeoSameAs:              []string{"https://github.com/linketic"},
		GeoFaqs: []settings.SEOFAQItem{
			{Question: "支持哪些语言？", Answer: "仅提供简体中文（zh-CN）</script>"},
		},
	}
	ba := settings.BrandAssetsPublic{
		LogoLightURL: "https://www.linketic.example/brand-assets/logo_light?v=12345678",
		FaviconURL:   "https://www.linketic.example/brand-assets/favicon?v=87654321",
		OGImageURL:   "https://www.linketic.example/brand-assets/og_image?v=aabbccdd",
	}
	injected := InjectSEOIntoHTML(baseHTML, "/", "Linketic", seoVal, ba, "https://www.linketic.example")
	for _, want := range []string{
		"<title>Linketic $1 测试站 $$ 优惠</title>",
		`低至 $9.9/月`,
		`name="google-site-verification" content="g-token"`,
		`name="msvalidate.01" content="b-token"`,
		`name="baidu-site-verification" content="bd-token"`,
		`rel="icon" href="https://www.linketic.example/brand-assets/favicon?v=87654321"`,
		`property="og:image" content="https://www.linketic.example/brand-assets/og_image?v=aabbccdd"`,
		`"Organization"`,
		`"WebSite"`,
		`"SoftwareApplication"`,
		`"FAQPage"`,
		`"sameAs"`,
		`"logo":"https://www.linketic.example/brand-assets/logo_light?v=12345678"`,
		`\u003c/script\u003e`,
		// 确认无关标签被保留
		`rel="manifest" href="/manifest.webmanifest"`,
		`rel="alternate" hreflang="zh-CN"`,
		`property="og:locale" content="zh_CN"`,
		`property="og:site_name" content="Linketic"`,
		`property="og:image:width" content="1200"`,
		`property="og:image:alt" content="默认封面"`,
	} {
		if !strings.Contains(injected, want) {
			t.Fatalf("注入后 HTML 缺少 %q:\n%s", want, injected)
		}
	}
	// 验证零重复标签
	for _, tag := range []struct {
		label   string
		pattern string
	}{
		{"title", `<title>`},
		{"meta description", `name="description"`},
		{"meta robots", `name="robots"`},
		{"link canonical", `rel="canonical"`},
		{"link icon", `rel="icon"`},
		{"og:title", `property="og:title"`},
		{"og:description", `property="og:description"`},
		{"og:image", `property="og:image"`},
		{"twitter:card", `name="twitter:card"`},
		{"twitter:title", `name="twitter:title"`},
		{"application/ld+json", `type="application/ld+json"`},
	} {
		if c := strings.Count(injected, tag.pattern); c != 1 {
			t.Fatalf("注入后 %s (%q) 期望恰好 1 次，实际 %d 次:\n%s", tag.label, tag.pattern, c, injected)
		}
	}
	if strings.Contains(injected, `旧静态描述`) || strings.Contains(injected, `旧 OG 标题`) {
		t.Fatalf("旧静态 Meta 未被移除:\n%s", injected)
	}
	if strings.Contains(injected, `仅提供简体中文（zh-CN）</script>`) {
		t.Fatalf("FAQ 回答中的 </script> 必须被转义，不得原样输出")
	}

	// 二次注入保持幂等且无重复
	reinjected := InjectSEOIntoHTML(injected, "/", "Linketic", seoVal, ba, "https://www.linketic.example")
	for _, pat := range []string{`name="description"`, `rel="canonical"`, `rel="icon"`, `property="og:title"`, `type="application/ld+json"`} {
		if c := strings.Count(reinjected, pat); c != 1 {
			t.Fatalf("二次注入后 %q 期望 1 次，实际 %d 次", pat, c)
		}
	}
}

func TestResolveSafeWebHTMLPathPreventsTraversal(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "pricing"), 0o755); err != nil {
		t.Fatal(err)
	}
	indexFile := filepath.Join(dir, "index.html")
	pricingFile := filepath.Join(dir, "pricing", "index.html")
	_ = os.WriteFile(indexFile, []byte("<html></html>"), 0o644)
	_ = os.WriteFile(pricingFile, []byte("<html></html>"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "app.js"), []byte("console.log(1)"), 0o644)

	if p, ok := resolveSafeWebHTMLPath(dir, "/"); !ok || p != indexFile {
		t.Fatalf("根路径解析失败: %q %v", p, ok)
	}
	if p, ok := resolveSafeWebHTMLPath(dir, "/pricing"); !ok || p != pricingFile {
		t.Fatalf("/pricing 解析失败: %q %v", p, ok)
	}
	for _, bad := range []string{"/../secret.html", "/pricing/../../etc/passwd", "/app.js", "/foo.png", "/bad\x00.html"} {
		if _, ok := resolveSafeWebHTMLPath(dir, bad); ok {
			t.Fatalf("非法路径未被拦截: %q", bad)
		}
	}
}

func TestInnerPagePreservesStaticTitleAndDescAndLLMSContentType(t *testing.T) {
	cfg := config.Config{
		BrandName: "Linketic",
		WebOrigin: "https://www.linketic.example",
	}
	svc := &Service{
		Config:   cfg,
		Settings: settings.NewService(nil, nil, cfg),
	}
	innerHTML := `<!doctype html><html lang="zh-CN"><head>
<title>套餐与定价 · Linketic</title>
<meta name="description" content="透明的多租户套餐配额与企业定制说明。" />
</head><body><h1>Pricing</h1></body></html>`
	seoVal := settings.SEOValue{
		SiteTitle:       "首页全局标题 · Linketic",
		MetaDescription: "首页全局描述文本，不应覆盖未配置单页覆盖的内页。",
		CanonicalOrigin: "https://www.linketic.example",
		AllowIndexing:   true,
	}
	ba := settings.BrandAssetsPublic{}

	// 无单页 override 时，内页 /pricing 保留原 <title> 和 <meta name="description">
	gotPricing := InjectSEOIntoHTML(innerHTML, "/pricing", "Linketic", seoVal, ba, "https://www.linketic.example")
	if !strings.Contains(gotPricing, "<title>套餐与定价 · Linketic</title>") {
		t.Fatalf("内页 /pricing 标题不应被首页标题覆盖:\n%s", gotPricing)
	}
	if !strings.Contains(gotPricing, `content="透明的多租户套餐配额与企业定制说明。"`) {
		t.Fatalf("内页 /pricing 描述不应被首页描述覆盖:\n%s", gotPricing)
	}
	if strings.Contains(gotPricing, "首页全局标题") || strings.Contains(gotPricing, "首页全局描述文本") {
		t.Fatalf("内页 /pricing 不应泄漏首页标题或描述:\n%s", gotPricing)
	}

	// 有单页 override 时，精确生效
	seoWithOverride := seoVal
	seoWithOverride.PageOverrides = []settings.SEOPageOverride{
		{Path: "/pricing", Title: "自定义定价标题", Description: "自定义定价描述"},
	}
	gotOverride := InjectSEOIntoHTML(innerHTML, "/pricing", "Linketic", seoWithOverride, ba, "https://www.linketic.example")
	if !strings.Contains(gotOverride, "<title>自定义定价标题</title>") || !strings.Contains(gotOverride, `content="自定义定价描述"`) {
		t.Fatalf("单页 override 未生效:\n%s", gotOverride)
	}

	// 首页仍应用全局 SiteTitle / MetaDescription
	gotHome := InjectSEOIntoHTML(innerHTML, "/", "Linketic", seoVal, ba, "https://www.linketic.example")
	if !strings.Contains(gotHome, "<title>首页全局标题 · Linketic</title>") {
		t.Fatalf("首页应使用全局站点标题:\n%s", gotHome)
	}

	// /llms.txt 与 /llms-full.txt 返回 Content-Type: text/plain; charset=utf-8
	for _, tc := range []struct {
		path    string
		handler http.HandlerFunc
		wantCT  string
	}{
		{"/llms.txt", svc.HandleLLMSTXT, "text/plain; charset=utf-8"},
		{"/llms-full.txt", svc.HandleLLMSFullTXT, "text/plain; charset=utf-8"},
		{"/robots.txt", svc.HandleRobotsTXT, "text/plain; charset=utf-8"},
		{"/sitemap.xml", svc.HandleSitemapXML, "application/xml; charset=utf-8"},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		rec := httptest.NewRecorder()
		tc.handler(rec, req)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != tc.wantCT {
			t.Fatalf("%s 响应异常: code=%d ct=%q want=%q", tc.path, rec.Code, rec.Header().Get("Content-Type"), tc.wantCT)
		}
	}

	// /api/v1/status 延迟 < 1ms 返回 1
	if got := probeLatencyMs(120 * 1000); got != 1 {
		t.Fatalf("sub-ms 延迟应返回 1，实际=%d", got)
	}
	if got := probeLatencyMs(15 * 1000 * 1000); got != 15 {
		t.Fatalf("15ms 延迟应返回 15，实际=%d", got)
	}
}

func TestInjectSEOBrandNoFlashAndIdempotency(t *testing.T) {
	baseHTML := `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<title>首页 · Linketic</title>
<meta name="description" content="默认描述" />
</head><body><span class="lk-brand-fallback">Linketic</span></body></html>`
	seoVal := settings.SEOValue{
		SiteTitle:       "星云链接 · Linketic",
		MetaDescription: "面向企业与创作者的简体中文多租户链接与内容分发平台。",
		CanonicalOrigin: "https://www.linketic.example",
		AllowIndexing:   true,
	}

	// 1. 同时配置浅色与深色自定义 Logo（且互不相同）：应分别注入 preload、防闪样式与内联同步引导脚本
	baDual := settings.BrandAssetsPublic{
		LogoLightURL: "https://www.linketic.example/brand-assets/logo_light?v=aaaa1111",
		LogoDarkURL:  "https://www.linketic.example/brand-assets/logo_dark?v=bbbb2222",
		FaviconURL:   "https://www.linketic.example/brand-assets/favicon?v=cccc3333",
		FooterQR1URL: "https://www.linketic.example/brand-assets/footer_qr_1?v=dddd4444",
	}
	once := InjectSEOIntoHTML(baseHTML, "/", "星云链接</script>\u2028\u2029", seoVal, baDual, "https://www.linketic.example")
	for _, want := range []string{
		`<style data-lk-brand-noflash>html[data-has-brand-logo="1"] .lk-brand-fallback,html[data-has-brand-logo="1"] [data-footer-brand-fallback]{display:none!important}</style>`,
		`<link rel="preload" as="image" href="https://www.linketic.example/brand-assets/logo_light?v=aaaa1111">`,
		`<link rel="preload" as="image" href="https://www.linketic.example/brand-assets/logo_dark?v=bbbb2222">`,
		`<script data-lk-brand-ssr>`,
		`window.__LINKETIC_BRAND__=d`,
		`localStorage.setItem("lk_brand_meta",JSON.stringify(d))`,
		`setAttribute("data-has-brand-logo","1")`,
		`"logo_light_url":"https://www.linketic.example/brand-assets/logo_light?v=aaaa1111"`,
		`"logo_dark_url":"https://www.linketic.example/brand-assets/logo_dark?v=bbbb2222"`,
		`"footer_qr_1_url":"https://www.linketic.example/brand-assets/footer_qr_1?v=dddd4444"`,
	} {
		if !strings.Contains(once, want) {
			t.Fatalf("SSR 注入后缺少预期零闪烁品牌片段 %q:\n%s", want, once)
		}
	}
	if strings.Contains(once, "星云链接</script>") || strings.Contains(once, "\u2028") || strings.Contains(once, "\u2029") {
		t.Fatalf("SSR 品牌引导脚本未转义危险字符:\n%s", once)
	}

	// 重复调用 InjectSEOIntoHTML 必须 100% 幂等（逐字节完全相等，且标签计数唯一）
	twice := InjectSEOIntoHTML(once, "/", "星云链接</script>\u2028\u2029", seoVal, baDual, "https://www.linketic.example")
	if twice != once {
		t.Fatalf("重复调用 InjectSEOIntoHTML 应逐字节完全幂等。\nonce:\n%s\ntwice:\n%s", once, twice)
	}
	for _, pat := range []string{
		`<style data-lk-brand-noflash>`,
		`<script data-lk-brand-ssr>`,
		`href="https://www.linketic.example/brand-assets/logo_light?v=aaaa1111"`,
		`href="https://www.linketic.example/brand-assets/logo_dark?v=bbbb2222"`,
		`rel="icon"`,
	} {
		if c := strings.Count(twice, pat); c != 1 {
			t.Fatalf("二次注入后 %q 期望恰好 1 次，实际 %d 次", pat, c)
		}
	}

	// 2. 浅色与深色 Logo URL 相同时，preload 仅注入 1 条不重复
	baSame := settings.BrandAssetsPublic{
		LogoLightURL: "https://www.linketic.example/brand-assets/logo_light?v=same1111",
		LogoDarkURL:  "https://www.linketic.example/brand-assets/logo_light?v=same1111",
	}
	sameHTML := InjectSEOIntoHTML(baseHTML, "/", "Linketic", seoVal, baSame, "https://www.linketic.example")
	if c := strings.Count(sameHTML, `rel="preload" as="image"`); c != 1 {
		t.Fatalf("浅深 Logo 相同时 preload 期望 1 条，实际 %d 条:\n%s", c, sameHTML)
	}

	// 3. 未上传自定义 Logo 时不注入 preload，但仍注入防闪样式与同步状态脚本
	emptyHTML := InjectSEOIntoHTML(baseHTML, "/", "Linketic", seoVal, settings.BrandAssetsPublic{}, "https://www.linketic.example")
	if strings.Contains(emptyHTML, `rel="preload"`) {
		t.Fatalf("无自定义 Logo 时不应注入 preload:\n%s", emptyHTML)
	}
	if !strings.Contains(emptyHTML, `<style data-lk-brand-noflash>`) || !strings.Contains(emptyHTML, `<script data-lk-brand-ssr>`) {
		t.Fatalf("无自定义 Logo 时仍应注入零闪烁样式与引导脚本:\n%s", emptyHTML)
	}
}

func extractWindowMetaJSON(t *testing.T, js string) (map[string]any, string) {
	t.Helper()
	const marker = ";window.__LINKETIC_META__="
	const endMarker = `;try{localStorage.setItem("lk_brand_meta"`
	start := strings.Index(js, marker)
	if start < 0 {
		t.Fatalf("引导脚本缺少 window.__LINKETIC_META__ 赋值:\n%s", js)
	}
	rest := js[start+len(marker):]
	end := strings.Index(rest, endMarker)
	if end < 0 {
		t.Fatalf("引导脚本缺少 meta 赋值结束锚点:\n%s", js)
	}
	rawJSON := rest[:end]
	var parsed map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
		t.Fatalf("window.__LINKETIC_META__ JSON 解析失败: %v\nraw=%s", err, rawJSON)
	}
	codeOnly := js[:start+len(marker)] + "{}" + rest[end:]
	return parsed, codeOnly
}

func TestBrandAndMetaBootstrapScriptFieldsEscapingAndCleanJS(t *testing.T) {
	cfg := config.Config{
		BrandName:          "星云分发",
		ShortHost:          "go.example.com",
		FileHost:           "dl.example.com",
		WebOrigin:          "https://www.example.com",
		AppOrigin:          "https://app.example.com",
		SupportEmail:       "private-support@example.com",
		AbuseEmail:         "private-abuse@example.com",
		GoogleClientSecret: "super-secret-google",
		GitHubClientSecret: "super-secret-github",
		SMTPHost:           "smtp.secret.internal",
		SMTPPassword:       "super-secret-smtp",
	}
	svc := &Service{
		Config:   cfg,
		Settings: settings.NewService(nil, nil, cfg),
	}
	ba := settings.BrandAssetsPublic{
		LogoLightURL: "https://www.example.com/brand-assets/logo_light?v=1234",
	}
	meta := svc.buildMetaBootstrapPayload(context.Background(), cfg.BrandName, ba)
	meta.ICPNumber = "京ICP备2026000001号"
	meta.PublicSecurityBeian = "京公网安备11010502000001号"
	meta.TelecomLicense = "京B2-20260001"
	meta.AnnouncementEnabled = true
	meta.AnnouncementText = "维护公告</script>\u2028第二行\u2029第三行"
	meta.FooterConfig.TelecomLicenseURL = "https://tsm.miit.gov.cn/example"

	// 1. 验证 SSR 注入路径
	baseHTML := `<!doctype html><html lang="zh-CN"><head><title>首页</title></head><body></body></html>`
	ssrHTML := InjectSEOAndMetaIntoHTML(baseHTML, "/", cfg.BrandName, settings.SEOValue{AllowIndexing: true}, ba, &meta, cfg.WebOrigin)
	sStart := strings.Index(ssrHTML, `<script data-lk-brand-ssr>`)
	sEnd := strings.Index(ssrHTML[sStart:], `</script>`)
	if sStart < 0 || sEnd < 0 {
		t.Fatalf("SSR HTML 缺少 data-lk-brand-ssr 脚本:\n%s", ssrHTML)
	}
	ssrJS := ssrHTML[sStart+len(`<script data-lk-brand-ssr>`) : sStart+sEnd]

	// 2. 验证 /brand-assets/bootstrap.js 响应路径
	router := mountPublicBrandAssetRouter(svc)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("bootstrap.js 返回异常: %d", rec.Code)
	}
	epJS := rec.Body.String()

	for _, tc := range []struct {
		name string
		js   string
	}{
		{name: "ssr", js: ssrJS},
		{name: "endpoint", js: epJS},
	} {
		// 紧凑单行、无危险转义泄漏
		if strings.ContainsAny(tc.js, "\r\n") {
			t.Fatalf("%s 引导脚本必须为紧凑单行 JS:\n%s", tc.name, tc.js)
		}
		for _, forbidden := range []string{"</script>", "</", "\u2028", "\u2029"} {
			if strings.Contains(tc.js, forbidden) {
				t.Fatalf("%s 引导脚本未转义危险序列 %q:\n%s", tc.name, forbidden, tc.js)
			}
		}
		// 严禁泄露邮箱或任何密钥
		for _, secret := range []string{
			"support_email",
			"abuse_email",
			"private-support@example.com",
			"private-abuse@example.com",
			"super-secret-google",
			"super-secret-github",
			"smtp.secret.internal",
			"super-secret-smtp",
		} {
			if strings.Contains(tc.js, secret) {
				t.Fatalf("%s 引导脚本泄露了敏感字段 %q", tc.name, secret)
			}
		}
		parsed, codeOnly := extractWindowMetaJSON(t, tc.js)
		// 将 d 的 JSON 内容也剥离后检查 JS 代码部分零开发者注释
		dStart := strings.Index(codeOnly, "var d=")
		dEnd := strings.Index(codeOnly, ";window.__LINKETIC_BRAND__=d;")
		if dStart >= 0 && dEnd > dStart {
			codeOnly = codeOnly[:dStart+len("var d=")] + "{}" + codeOnly[dEnd:]
		}
		for _, comment := range []string{"//", "/*", "*/"} {
			if strings.Contains(codeOnly, comment) {
				t.Fatalf("%s 引导脚本代码部分不应包含注释标记 %q: %s", tc.name, comment, codeOnly)
			}
		}
		for _, key := range []string{
			"brand_name", "subtitle", "short_host", "file_host", "app_origin", "web_origin",
			"icp_number", "public_security_beian", "telecom_license",
			"announcement_enabled", "announcement_text", "announcement_url",
			"maintenance_mode", "maintenance_message",
			"site_mode", "pricing_badge_text", "header_nav", "footer_config", "brand_assets",
		} {
			if _, ok := parsed[key]; !ok {
				t.Fatalf("%s window.__LINKETIC_META__ 缺少字段 %q: %+v", tc.name, key, parsed)
			}
		}
		if parsed["short_host"] != "go.example.com" || parsed["app_origin"] != "https://app.example.com" {
			t.Fatalf("%s window.__LINKETIC_META__ 域名字段不符: %+v", tc.name, parsed)
		}
		if _, ok := parsed["header_nav"].(map[string]any); !ok {
			t.Fatalf("%s header_nav 应为对象: %+v", tc.name, parsed["header_nav"])
		}
		if tc.name == "ssr" {
			if parsed["telecom_license"] != "京B2-20260001" {
				t.Fatalf("SSR meta telecom_license 不符: %v", parsed["telecom_license"])
			}
			if parsed["announcement_text"] != meta.AnnouncementText {
				t.Fatalf("SSR meta announcement_text 转义后未能无损还原: got=%q", parsed["announcement_text"])
			}
		}
	}
}
