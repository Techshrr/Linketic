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

func TestCatalogRenderSocialLinks(t *testing.T) {
	load := func() *Catalog {
		t.Helper()
		cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example", "app.linketic.example"})
		if err != nil {
			t.Fatalf("LoadCatalog 失败: %v", err)
		}
		return cat
	}

	// 1. 0 条社交链接时移除注释标记，且纯文本保持原样。
	emptyCat := load()
	emptyRendered, err := emptyCat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("0 条社媒 Render 失败: %v", err)
	}
	for _, forbid := range []string{"LK_SOCIAL_START", "LK_SOCIAL_END", `class="lk-footer-social"`, "关注我们"} {
		if strings.Contains(emptyRendered.HTML, forbid) {
			t.Fatalf("0 条社媒时 HTML 不应包含 %q", forbid)
		}
	}
	if strings.Contains(emptyRendered.Text, "关注我们") {
		t.Fatalf("0 条社媒时纯文本不应包含社媒行:\n%s", emptyRendered.Text)
	}
	if !strings.Contains(emptyRendered.HTML, ".lk-footer-social { color: #a1a1aa !important; }") ||
		!strings.Contains(emptyRendered.HTML, ".lk-footer-social-link { color: #d4d4d8 !important; }") ||
		!strings.Contains(emptyRendered.HTML, "[data-ogsc] .lk-footer-social { color: #a1a1aa !important; }") ||
		!strings.Contains(emptyRendered.HTML, "[data-ogsc] .lk-footer-social-link { color: #d4d4d8 !important; }") {
		t.Fatal("layout.html 缺少暗色模式社媒样式规则")
	}

	// 2. 3 条社交链接：严格转义、无 SVG、含暗色 class、纯文本正确插入。
	threeCat := load()
	threeCat.SocialLinks = []SocialLink{
		{Label: "GitHub", URL: "https://github.com/linketic?tab=repos&x=1"},
		{Label: "<X>", URL: "https://x.com/linketic"},
		{Label: "哔哩哔哩", URL: "https://space.bilibili.com/12345"},
	}
	threeRendered, err := threeCat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("3 条社媒 Render 失败: %v", err)
	}
	for _, want := range []string{
		`class="lk-footer-social"`,
		`关注我们：&nbsp;`,
		`href="https://github.com/linketic?tab=repos&amp;x=1"`,
		`>&lt;X&gt;</a>`,
		`href="https://space.bilibili.com/12345"`,
		`&nbsp;·&nbsp;`,
	} {
		if !strings.Contains(threeRendered.HTML, want) {
			t.Fatalf("3 条社媒 HTML 缺少 %q:\n%s", want, threeRendered.HTML)
		}
	}
	for _, forbid := range []string{"<svg", "LK_SOCIAL_START", "LK_SOCIAL_END", "<X>"} {
		if strings.Contains(threeRendered.HTML, forbid) {
			t.Fatalf("3 条社媒 HTML 不应包含 %q", forbid)
		}
	}
	wantTextLine := "关注我们：GitHub (https://github.com/linketic?tab=repos&x=1) | <X> (https://x.com/linketic) | 哔哩哔哩 (https://space.bilibili.com/12345)"
	if !strings.Contains(threeRendered.Text, wantTextLine) {
		t.Fatalf("3 条社媒纯文本缺少期望行 %q:\n%s", wantTextLine, threeRendered.Text)
	}
	supportIdx := strings.Index(threeRendered.Text, "联系支持：https://www.linketic.example/contact")
	socialIdx := strings.Index(threeRendered.Text, wantTextLine)
	noticeIdx := strings.Index(threeRendered.Text, "请务必核对浏览器地址栏域名")
	if !(supportIdx >= 0 && socialIdx > supportIdx && noticeIdx > socialIdx) {
		t.Fatalf("纯文本社媒行位置异常: support=%d social=%d notice=%d\n%s", supportIdx, socialIdx, noticeIdx, threeRendered.Text)
	}

	// 3. 超过 5 条时最多渲染前 5 条。
	manyCat := load()
	manyCat.SocialLinks = []SocialLink{
		{Label: "S1", URL: "https://example.com/1"},
		{Label: "S2", URL: "https://example.com/2"},
		{Label: "S3", URL: "https://example.com/3"},
		{Label: "S4", URL: "https://example.com/4"},
		{Label: "S5", URL: "https://example.com/5"},
		{Label: "S6", URL: "https://example.com/6"},
		{Label: "S7", URL: "https://example.com/7"},
	}
	manyRendered, err := manyCat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("超限社媒 Render 失败: %v", err)
	}
	for _, want := range []string{"S1", "S5"} {
		if !strings.Contains(manyRendered.HTML, ">"+want+"</a>") || !strings.Contains(manyRendered.Text, want+" (") {
			t.Fatalf("截断后应保留 %s", want)
		}
	}
	for _, forbid := range []string{"S6", "S7"} {
		if strings.Contains(manyRendered.HTML, forbid) || strings.Contains(manyRendered.Text, forbid) {
			t.Fatalf("截断后不应包含 %s", forbid)
		}
	}

	// 4. 非法 URL 与空标签被过滤；全部无效时与 0 条一致。
	badCat := load()
	badCat.SocialLinks = []SocialLink{
		{Label: "JS", URL: "javascript:alert(1)"},
		{Label: "Rel", URL: "/about"},
		{Label: "ProtoRel", URL: "//evil.example/x"},
		{Label: "UserInfo", URL: "https://user:pass@evil.example/x"},
		{Label: "Space", URL: "https://example.com/a b"},
		{Label: "Backslash", URL: "https://example.com/a\\b"},
		{Label: "Newline", URL: "https://example.com/a\nb"},
		{Label: "   ", URL: "https://example.com/empty-label"},
		{Label: "Valid", URL: "https://github.com/linketic"},
	}
	badRendered, err := badCat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("混合非法社媒 Render 失败: %v", err)
	}
	for _, forbid := range []string{"javascript:", ">JS<", ">Rel<", ">ProtoRel<", ">UserInfo<", ">Space<", ">Backslash<", ">Newline<", "empty-label"} {
		if strings.Contains(badRendered.HTML, forbid) {
			t.Fatalf("非法社媒项未被过滤: %q", forbid)
		}
	}
	if !strings.Contains(badRendered.HTML, ">Valid</a>") || !strings.Contains(badRendered.Text, "关注我们：Valid (https://github.com/linketic)") {
		t.Fatal("合法社媒项 Valid 应正常保留")
	}

	allBadCat := load()
	allBadCat.SocialLinks = []SocialLink{{Label: "JS", URL: "javascript:alert(1)"}}
	allBadRendered, err := allBadCat.Render(Message{
		TemplateKey: "welcome",
		To:          "user@example.com",
		ActionURL:   "https://www.linketic.example/help",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil {
		t.Fatalf("全非法社媒 Render 失败: %v", err)
	}
	if allBadRendered.Text != emptyRendered.Text || strings.Contains(allBadRendered.HTML, "LK_SOCIAL_START") || strings.Contains(allBadRendered.HTML, `class="lk-footer-social"`) {
		t.Fatal("全部社媒非法时应与 0 条输出完全一致")
	}

	// 5. 与 UnsubscribeURL 共存无冲突。
	unsubURL := "https://app.linketic.example/unsubscribe?token=tok123&a=1"
	coexistRendered, err := threeCat.Render(Message{
		TemplateKey:    "ticket_reply_reminder",
		To:             "user@example.com",
		ActionURL:      "https://app.linketic.example/tickets",
		Vars:           map[string]string{"ticket_no": "TK-1", "title": "工单", "action_hint": "请处理"},
		UnsubscribeURL: unsubURL,
	})
	if err != nil {
		t.Fatalf("社媒与退订共存 Render 失败: %v", err)
	}
	for _, want := range []string{
		`class="lk-footer-social"`,
		`href="https://app.linketic.example/unsubscribe?token=tok123&amp;a=1"`,
		`>退订此类提醒</a>`,
	} {
		if !strings.Contains(coexistRendered.HTML, want) {
			t.Fatalf("共存 HTML 缺少 %q", want)
		}
	}
	if !strings.Contains(coexistRendered.Text, wantTextLine) || !strings.Contains(coexistRendered.Text, "\n退订此类提醒："+unsubURL) {
		t.Fatalf("共存纯文本缺少社媒行或退订行:\n%s", coexistRendered.Text)
	}
}
