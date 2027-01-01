package edge

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestDarkModeLogoCSSCascadeOrder(t *testing.T) {
	for name, css := range map[string]string{
		"commonPageCSS": commonPageCSS,
		"textReaderCSS": textReaderCSS,
	} {
		baseIdx := strings.Index(css, ".brand-logo-dark{display:none}")
		mediaIdx := strings.Index(css, "@media(prefers-color-scheme:dark)")
		if baseIdx < 0 || mediaIdx < 0 {
			t.Fatalf("%s 缺少暗色 Logo 样式规则: base=%d media=%d", name, baseIdx, mediaIdx)
		}
		if baseIdx >= mediaIdx {
			t.Fatalf("%s 中 .brand-logo-dark{display:none} 必须位于 @media(prefers-color-scheme:dark) 之前", name)
		}
	}
}

func TestIsSafeLogoURLAndFaviconAndTextFooter(t *testing.T) {
	if !isSafeLogoURL("/brand-assets/logo_light?v=abc123") {
		t.Fatal("应放行受控相对路径 /brand-assets/logo_light")
	}
	for _, bad := range []string{"/brand-assets/../secret", "javascript:alert(1)", "//evil.example/a.png", "data:image/svg+xml,<svg/>"} {
		if isSafeLogoURL(bad) {
			t.Fatalf("应拦截不安全品牌资源路径: %q", bad)
		}
	}

	svc := NewService(nil, nil, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test"}, nil)
	svc.BrandLogoPairProvider = func(context.Context) (string, string) {
		return "/brand-assets/logo_light", "/brand-assets/logo_dark"
	}
	svc.BrandFaviconProvider = func(context.Context) string {
		return "/brand-assets/favicon?v=1"
	}

	req := httptest.NewRequest(http.MethodGet, "http://s.gojet.test/demo", nil)
	rec := httptest.NewRecorder()
	svc.renderTextPage(rec, req, "plain", "", "hello", false)
	body := rec.Body.String()
	if !strings.Contains(body, `<link rel="icon" href="/brand-assets/favicon?v=1">`) {
		t.Fatalf("文本页缺少自定义 favicon 标签: %s", body)
	}
	if !strings.Contains(body, `brand-logo-light`) || !strings.Contains(body, `brand-logo-dark`) {
		t.Fatalf("文本页页脚应复用品牌 Logo HTML: %s", body)
	}
}

func TestFormatSafeInlineMDPreservesSpecialURLChars(t *testing.T) {
	got := formatSafeInlineMD("[文档](https://example.com/a*b*c?x='1'&y=2) 和 **粗体** `code*1`")
	if !strings.Contains(got, `href="https://example.com/a*b*c?x=&#39;1&#39;&amp;y=2"`) {
		t.Fatalf("Markdown 链接 URL 中的特殊字符被破坏: %s", got)
	}
	if !strings.Contains(got, "<strong>粗体</strong>") || !strings.Contains(got, "<code>code*1</code>") {
		t.Fatalf("Markdown 基础行内样式渲染异常: %s", got)
	}
}
