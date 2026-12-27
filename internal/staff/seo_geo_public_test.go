package staff

import (
	"context"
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
