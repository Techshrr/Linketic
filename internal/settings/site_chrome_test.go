package settings

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestDefaultSiteChromeIsLiveWithoutPreviewText(t *testing.T) {
	def := DefaultSiteChrome("Linketic")
	if def.SiteMode != "live" {
		t.Fatalf("默认 site_mode 应为 live，实际=%q", def.SiteMode)
	}
	if def.PricingBadgeText != "" {
		t.Fatalf("默认 pricing_badge_text 应为空，实际=%q", def.PricingBadgeText)
	}
	if def.Footer.EnvNote != "" {
		t.Fatalf("默认 env_note 应为空，实际=%q", def.Footer.EnvNote)
	}
	if def.Footer.CopyrightText != "© Linketic" {
		t.Fatalf("默认 copyright_text 错误，实际=%q", def.Footer.CopyrightText)
	}
	if def.Footer.ICPLink != "https://beian.miit.gov.cn/" {
		t.Fatalf("默认 icp_link 错误，实际=%q", def.Footer.ICPLink)
	}
	if def.Footer.PublicSecurityURL != "https://beian.mps.gov.cn/" {
		t.Fatalf("默认 public_security_url 错误，实际=%q", def.Footer.PublicSecurityURL)
	}
	if len(def.Footer.Columns) != 3 {
		t.Fatalf("默认页脚列数应为 3，实际=%d", len(def.Footer.Columns))
	}
	if len(def.Footer.LegalLinks) != 4 {
		t.Fatalf("默认法律快捷链接应为 4，实际=%d", len(def.Footer.LegalLinks))
	}
	raw, err := json.Marshal(def)
	if err != nil {
		t.Fatal(err)
	}
	for _, banned := range []string{"公开预览", "未正式开售", "沙箱草案"} {
		if strings.Contains(string(raw), banned) {
			t.Fatalf("默认配置严禁包含 %q: %s", banned, string(raw))
		}
	}
	if _, err := ValidateSiteChrome(def); err != nil {
		t.Fatalf("默认配置自身必须通过校验: %v", err)
	}

	svc := NewService(nil, nil, config.Config{BrandName: "示例品牌"})
	loaded, ver, ts := svc.LoadSiteChrome(context.Background())
	if ver != 0 || ts != nil {
		t.Fatalf("未落库时版本应为 0、更新时间为空，实际=%d %v", ver, ts)
	}
	if loaded.Footer.CopyrightText != "© 示例品牌" {
		t.Fatalf("无 DB 时应回落当前品牌名，实际=%q", loaded.Footer.CopyrightText)
	}
}

func TestValidateSiteChromeRejectsUnsafeURLsAndBounds(t *testing.T) {
	badURLs := []string{
		"javascript:alert(1)",
		"JavaScript:void(0)",
		"data:text/html,<script>alert(1)</script>",
		"vbscript:msgbox(1)",
		"//evil.example.com/path",
		"/\nevil",
		"/foo\r\nbar",
		"relative/path",
		"https://",
		"https://example.com/a b",
		"https://example.com\\evil",
	}
	for _, u := range badURLs {
		cfg := DefaultSiteChrome("Linketic")
		cfg.HeaderNav.Links = []NavLinkItem{{Label: "测试", Href: u, Visible: true}}
		if _, err := ValidateSiteChrome(cfg); err == nil {
			t.Fatalf("不安全导航链接未被拦截: %q", u)
		}
		cfgICP := DefaultSiteChrome("Linketic")
		cfgICP.Footer.ICPLink = u
		if _, err := ValidateSiteChrome(cfgICP); err == nil {
			t.Fatalf("不安全 ICP 链接未被拦截: %q", u)
		}
		cfgPS := DefaultSiteChrome("Linketic")
		cfgPS.Footer.PublicSecurityURL = u
		if _, err := ValidateSiteChrome(cfgPS); err == nil {
			t.Fatalf("不安全公安备案链接未被拦截: %q", u)
		}
	}

	// 非法 site_mode
	badMode := DefaultSiteChrome("Linketic")
	badMode.SiteMode = "sandbox"
	if _, err := ValidateSiteChrome(badMode); err == nil {
		t.Fatal("非法 site_mode 应被拒绝")
	}
	// preview 合法
	preview := DefaultSiteChrome("Linketic")
	preview.SiteMode = "preview"
	if got, err := ValidateSiteChrome(preview); err != nil || got.SiteMode != "preview" {
		t.Fatalf("preview 模式应通过校验: %v", err)
	}

	// 数量边界：主导航 9 项超限
	tooManyNav := DefaultSiteChrome("Linketic")
	tooManyNav.HeaderNav.Links = make([]NavLinkItem, 9)
	for i := range tooManyNav.HeaderNav.Links {
		tooManyNav.HeaderNav.Links[i] = NavLinkItem{Label: "链接", Href: "/help", Visible: true}
	}
	if _, err := ValidateSiteChrome(tooManyNav); err == nil {
		t.Fatal("超过 8 项主导航应被拦截")
	}

	// 数量边界：页脚 6 列超限
	tooManyCols := DefaultSiteChrome("Linketic")
	tooManyCols.Footer.Columns = make([]FooterColumn, 6)
	for i := range tooManyCols.Footer.Columns {
		tooManyCols.Footer.Columns[i] = FooterColumn{Title: "列"}
	}
	if _, err := ValidateSiteChrome(tooManyCols); err == nil {
		t.Fatal("超过 5 列页脚应被拦截")
	}

	// 数量边界：单列 11 项超限
	tooManyColLinks := DefaultSiteChrome("Linketic")
	links11 := make([]NavLinkItem, 11)
	for i := range links11 {
		links11[i] = NavLinkItem{Label: "项", Href: "/help", Visible: true}
	}
	tooManyColLinks.Footer.Columns = []FooterColumn{{Title: "列", Links: links11}}
	if _, err := ValidateSiteChrome(tooManyColLinks); err == nil {
		t.Fatal("单列超过 10 项链接应被拦截")
	}

	// 数量边界：法律快捷链接 11 项超限
	tooManyLegal := DefaultSiteChrome("Linketic")
	tooManyLegal.Footer.LegalLinks = links11
	if _, err := ValidateSiteChrome(tooManyLegal); err == nil {
		t.Fatal("超过 10 项法律快捷链接应被拦截")
	}

	// 文本含换行符应被拦截
	badNewline := DefaultSiteChrome("Linketic")
	badNewline.Footer.EnvNote = "第一行\n第二行"
	if _, err := ValidateSiteChrome(badNewline); err == nil {
		t.Fatal("含换行符的文案应被拦截")
	}

	// 合法边界：空切片与安全 http/https/站内路径
	okCfg := DefaultSiteChrome("Linketic")
	okCfg.HeaderNav.Links = []NavLinkItem{
		{Label: "首页", Href: "/", Visible: true},
		{Label: "文档", Href: "https://docs.linketic.example/guide", NewTab: true, Visible: true},
	}
	okCfg.Footer.ICPLink = ""
	okCfg.Footer.PublicSecurityURL = ""
	okCfg.Footer.Columns = []FooterColumn{}
	okCfg.Footer.LegalLinks = []NavLinkItem{}
	okCfg.Footer.QRCodes = []SiteFooterQRCode{
		{Slot: SlotFooterQR1, Title: "关注公众号", Subtitle: "获取最新动态"},
		{Slot: SlotFooterQR2, Title: "", Subtitle: ""},
	}
	if _, err := ValidateSiteChrome(okCfg); err != nil {
		t.Fatalf("合法边界配置（含 2 个页脚二维码）应通过校验: %v", err)
	}

	// 页脚二维码超限（3 项）
	tooManyQR := DefaultSiteChrome("Linketic")
	tooManyQR.Footer.QRCodes = []SiteFooterQRCode{
		{Slot: SlotFooterQR1, Title: "一"},
		{Slot: SlotFooterQR2, Title: "二"},
		{Slot: SlotFooterQR1, Title: "三"},
	}
	if _, err := ValidateSiteChrome(tooManyQR); err == nil {
		t.Fatal("超过 2 项页脚二维码应被拦截")
	}
	// 非法槽位
	badQRSlot := DefaultSiteChrome("Linketic")
	badQRSlot.Footer.QRCodes = []SiteFooterQRCode{{Slot: SlotLogoLight, Title: "非法槽位"}}
	if _, err := ValidateSiteChrome(badQRSlot); err == nil {
		t.Fatal("非 footer_qr_1/footer_qr_2 槽位应被拦截")
	}
	// 重复槽位
	dupQRSlot := DefaultSiteChrome("Linketic")
	dupQRSlot.Footer.QRCodes = []SiteFooterQRCode{
		{Slot: SlotFooterQR1, Title: "甲"},
		{Slot: SlotFooterQR1, Title: "乙"},
	}
	if _, err := ValidateSiteChrome(dupQRSlot); err == nil {
		t.Fatal("重复的页脚二维码槽位应被拦截")
	}
	// Title 超 24 字符
	longQRTitle := DefaultSiteChrome("Linketic")
	longQRTitle.Footer.QRCodes = []SiteFooterQRCode{{Slot: SlotFooterQR1, Title: strings.Repeat("标", 25)}}
	if _, err := ValidateSiteChrome(longQRTitle); err == nil {
		t.Fatal("页脚二维码标题超过 24 字符应被拦截")
	}
	// Subtitle 超 40 字符
	longQRSub := DefaultSiteChrome("Linketic")
	longQRSub.Footer.QRCodes = []SiteFooterQRCode{{Slot: SlotFooterQR1, Title: "标题", Subtitle: strings.Repeat("副", 41)}}
	if _, err := ValidateSiteChrome(longQRSub); err == nil {
		t.Fatal("页脚二维码副标题超过 40 字符应被拦截")
	}
	// 旧 JSON 不含 qr_codes 字段向后兼容
	legacyJSON := `{"site_mode":"live","footer":{"tagline":"简介","columns":[],"legal_links":[]}}`
	var legacy SiteChromeValue
	if err := json.Unmarshal([]byte(legacyJSON), &legacy); err != nil {
		t.Fatalf("旧 JSON 反序列化失败: %v", err)
	}
	normalizeSiteChromeSlices(&legacy)
	if legacy.Footer.QRCodes == nil || len(legacy.Footer.QRCodes) != 0 {
		t.Fatalf("旧 JSON 缺 qr_codes 时应归一为空切片，实际=%#v", legacy.Footer.QRCodes)
	}
}
