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
		`src="https://www.linketic.example/brand-assets/logo_light?v=12345678"`,
		`background-color:#2563eb`,
		`background-color: #3b82f6`,
		`color:#ffffff`,
	} {
		if !strings.Contains(rendered.HTML, want) {
			t.Fatalf("邮件 HTML 缺少 %q", want)
		}
	}
}
