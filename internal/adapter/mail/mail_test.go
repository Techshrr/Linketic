package mail

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestCatalogRenderAndGuards(t *testing.T) {
	cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatalf("加载模板失败: %v", err)
	}

	// 正常渲染与 XSS 转义
	rendered, err := cat.Render(Message{
		TemplateKey: "verify",
		To:          "u@linketic.test",
		ActionURL:   "http://127.0.0.1:5173/verify-email?token=abc123",
		Vars:        map[string]string{"expires": "24 小时<script>"},
	})
	if err != nil {
		t.Fatalf("渲染 verify 失败: %v", err)
	}
	if strings.Contains(rendered.HTML, "<script>") {
		t.Fatal("HTML 未转义脚本标签")
	}
	if !strings.Contains(rendered.Subject, "验证您的邮箱") || !strings.Contains(rendered.Text, "验证邮箱") {
		t.Fatalf("中文模板内容缺失: subject=%q", rendered.Subject)
	}
	if !strings.Contains(rendered.HTML, "账号服务") || !strings.Contains(rendered.Text, "Linketic · 账号服务") {
		t.Fatalf("邮件分类标签缺失: text=%q", rendered.Text)
	}
	if strings.Contains(rendered.HTML, "{{") || strings.Contains(rendered.Text, "{{") {
		t.Fatal("渲染结果不应残留未替换的占位符")
	}
	for _, forbidden := range []string{"linear-gradient", "安全事务通知", "lk-badge", "lk-link-box", "lk-accent-bar", "<svg", "<img", "pixel"} {
		if strings.Contains(strings.ToLower(rendered.HTML), strings.ToLower(forbidden)) {
			t.Fatalf("商务信纸邮件模板不应包含残留装饰或追踪元素: %s", forbidden)
		}
	}
	for _, wantStyle := range []string{
		"line-height:1.78",
		"font-variant-numeric:tabular-nums",
		"min-height: 48px !important",
		"[data-ogsc]",
	} {
		if !strings.Contains(rendered.HTML, wantStyle) {
			t.Fatalf("商务信纸邮件模板缺少关键排版或暗色样式: %s", wantStyle)
		}
	}
	if strings.Contains(rendered.Text, "========") || strings.Contains(rendered.Text, "--------") || strings.Contains(rendered.Text, "安全事务通知") {
		t.Fatalf("纯文本邮件不应包含呆板 ASCII 框线或旧徽标: %s", rendered.Text)
	}

	// 缺变量拒绝
	if _, err := cat.Render(Message{
		TemplateKey: "verify",
		To:          "u@linketic.test",
		ActionURL:   "http://127.0.0.1:5173/verify-email?token=abc",
		Vars:        map[string]string{},
	}); err == nil {
		t.Fatal("缺少必填变量应报错")
	}

	// 非登记主机拒绝
	if _, err := cat.Render(Message{
		TemplateKey: "verify",
		To:          "u@linketic.test",
		ActionURL:   "https://evil.example/verify-email?token=abc",
		Vars:        map[string]string{"expires": "24 小时"},
	}); err == nil {
		t.Fatal("未登记主机 URL 应报错")
	}

	// 主题换行注入拒绝
	if _, err := cat.Render(Message{
		TemplateKey: "welcome",
		To:          "u@linketic.test",
		ActionURL:   "http://127.0.0.1:5173/",
		Vars:        map[string]string{"brand": "Linketic\r\nBcc: evil@example.com"},
	}); err == nil {
		t.Fatal("主题含换行应报错")
	}

	// 生产环境拒绝 Mailpit
	if _, err := NewMailpitSender("production", "127.0.0.1", 10259, "noreply@linketic.test", cat); err == nil {
		t.Fatal("生产模式应拒绝 Mailpit 适配器")
	}
}

func TestAll49MailTemplatesCopyStandards(t *testing.T) {
	cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatalf("加载模板失败: %v", err)
	}
	if len(cat.Templates) != 49 {
		t.Fatalf("邮件模板数量期望 49，实际 %d", len(cat.Templates))
	}
	banned := []string{"你", "→", "赋能", "抓手", "态势", "强力驱动", "360° 全景", "一站式"}
	for _, b := range banned {
		if strings.Contains(cat.LayoutHTML, b) || strings.Contains(cat.LayoutText, b) {
			t.Fatalf("邮件布局包含禁用词或违规范字符: %q", b)
		}
	}
	for key, tpl := range cat.Templates {
		vars := make(map[string]string, len(tpl.Variables))
		for _, v := range tpl.Variables {
			vars[v] = "测试值"
		}
		rendered, err := cat.Render(Message{
			TemplateKey: key,
			To:          "u@linketic.test",
			ActionURL:   "http://127.0.0.1:5173/action",
			Vars:        vars,
		})
		if err != nil {
			t.Fatalf("模板 %s 渲染失败: %v", key, err)
		}
		for _, b := range banned {
			if strings.Contains(tpl.Subject, b) || strings.Contains(tpl.Body, b) || strings.Contains(tpl.CTA, b) {
				t.Fatalf("模板 %s 文案包含禁用词或违规范字符: %q", key, b)
			}
		}
		if strings.Contains(rendered.HTML, "{{") || strings.Contains(rendered.Text, "{{") || strings.Contains(rendered.HTML, "{") && strings.Contains(rendered.Text, "{") {
			// 纯文本中不应残留 {var} 占位符
			if strings.Contains(rendered.Text, "{") {
				t.Fatalf("模板 %s 渲染后纯文本残留未替换占位符:\n%s", key, rendered.Text)
			}
		}
	}
}
