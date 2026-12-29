package mail

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestCatalogRenderWithBrandLogoAndBlueButton(t *testing.T) {
	cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example"})
	if err != nil {
		t.Fatalf("LoadCatalog 失败: %v", err)
	}

	// 1. 仅配置亮色 Logo 时提供暗色白底衬垫，且不含内联 SVG 与彩条。
	cat.BrandLogoURL = "https://www.linketic.example/brand-assets/logo_light?v=12345678"
	rendered, err := cat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("Render 失败: %v", err)
	}
	for _, want := range []string{
		`class="lk-logo-light-only"`,
		`src="https://www.linketic.example/brand-assets/logo_light?v=12345678"`,
		`background-color:#1649c6`,
		`background-color: #2563eb`,
		`color:#ffffff`,
		`lk-btn-wrap`,
		`账号服务`,
	} {
		if !strings.Contains(rendered.HTML, want) {
			t.Fatalf("邮件 HTML 缺少 %q", want)
		}
	}
	for _, forbid := range []string{"<svg", "lk-accent-bar", "LK_BRAND_START"} {
		if strings.Contains(rendered.HTML, forbid) {
			t.Fatalf("邮件 HTML 不应残留 %q", forbid)
		}
	}

	// 2. 同时配置亮色与暗色 Logo 时按配色自动切换，不出现双图标重叠。
	cat.BrandLogoDarkURL = "https://www.linketic.example/brand-assets/logo_dark?v=87654321"
	dualRendered, err := cat.Render(Message{
		TemplateKey: "ticket_replied",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"ticket_no": "LK-1", "title": "测试工单", "reply_preview": "已处理"},
	})
	if err != nil {
		t.Fatalf("双 Logo Render 失败: %v", err)
	}
	for _, want := range []string{
		`class="lk-logo-light"`,
		`class="lk-logo-dark"`,
		`src="https://www.linketic.example/brand-assets/logo_light?v=12345678"`,
		`src="https://www.linketic.example/brand-assets/logo_dark?v=87654321"`,
		`工单支持`,
	} {
		if !strings.Contains(dualRendered.HTML, want) {
			t.Fatalf("双 Logo 邮件 HTML 缺少 %q", want)
		}
	}
	if strings.Contains(dualRendered.HTML, "<svg") || strings.Contains(dualRendered.HTML, `class="lk-brand"`) {
		t.Fatal("启用双 Logo 时不应残留 SVG 或文字字标")
	}

	// 3. 仅配置暗色 Logo 时亮色下加浅深底衬垫防隐身。
	cat.BrandLogoURL = ""
	darkOnly, err := cat.Render(Message{
		TemplateKey: "password_changed",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"time": "2026-12-29 12:00 UTC"},
	})
	if err != nil {
		t.Fatalf("单暗色 Logo Render 失败: %v", err)
	}
	if !strings.Contains(darkOnly.HTML, `class="lk-logo-dark-only"`) || !strings.Contains(darkOnly.HTML, `账号安全`) {
		t.Fatal("单暗色 Logo 渲染缺少 lk-logo-dark-only 或分类标签")
	}
}
