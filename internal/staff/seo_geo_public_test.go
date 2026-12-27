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
	if !strings.Contains(sm, "https://www.linketic.example/pricing") || !strings.Contains(sm, "<urlset") {
		t.Fatalf("sitemap.xml 内容异常:\n%s", sm)
	}

	llms := svc.BuildLLMSTXT(context.Background())
	llmsFull := svc.BuildLLMSFullTXT(context.Background())
	if !strings.Contains(llms, "# Linketic") || !strings.Contains(llmsFull, "llms-full.txt") {
		t.Fatalf("llms 产物异常:\n%s", llms)
	}

	baseHTML := `<!doctype html><html><head><title>旧标题</title></head><body><h1>hi</h1></body></html>`
	seoVal := settings.SEOValue{
		SiteTitle:              "Linketic 测试站",
		MetaDescription:        "专业的简体中文多租户链接与内容分发平台，安全稳定高效。",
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
		"<title>Linketic 测试站</title>",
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
	} {
		if !strings.Contains(injected, want) {
			t.Fatalf("注入后 HTML 缺少 %q:\n%s", want, injected)
		}
	}
	if strings.Contains(injected, `仅提供简体中文（zh-CN）</script>`) {
		t.Fatalf("FAQ 回答中的 </script> 必须被转义，不得原样输出")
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
