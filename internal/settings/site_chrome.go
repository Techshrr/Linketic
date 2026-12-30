package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// KeySiteChrome 为系统设置表中的站点运营模式与页眉/页脚配置键名。
const KeySiteChrome = "site_chrome"

const (
	maxHeaderNavLinks        = 8
	maxFooterColumns         = 5
	maxFooterColumnLinks     = 10
	maxFooterLegalLinks      = 10
	maxFooterQRCodes         = 2
	maxFooterQRTitleRunes    = 24
	maxFooterQRSubtitleRunes = 40
	maxFooterSocialLinks     = 6
	maxMailSocialLinks       = 5
	maxSocialLabelRunes      = 20
	maxNavLabelRunes         = 40
	maxAuthLabelRunes        = 24
	maxFooterTaglineRunes    = 160
	maxFooterNoteRunes       = 120
	maxPricingBadgeRunes     = 40
	maxSiteURLLength         = 512
)

// NavLinkItem 表示官网导航或页脚中的单个链接项。
type NavLinkItem struct {
	Label   string `json:"label"`
	Href    string `json:"href"`
	NewTab  bool   `json:"new_tab,omitempty"`
	Visible bool   `json:"visible"`
}

// FooterColumn 表示官网页脚的一列导航链接。
type FooterColumn struct {
	Title string        `json:"title"`
	Links []NavLinkItem `json:"links"`
}

// HeaderNavConfig 表示官网顶部主导航配置。
type HeaderNavConfig struct {
	ShowProductsMenu bool          `json:"show_products_menu"`
	Links            []NavLinkItem `json:"links"`
	LoginLabel       string        `json:"login_label"`
	RegisterLabel    string        `json:"register_label"`
}

// SiteFooterQRCode 表示官网页脚二维码展示槽位与文案配置。
type SiteFooterQRCode struct {
	Slot     string `json:"slot"`
	Title    string `json:"title"`
	Subtitle string `json:"subtitle,omitempty"`
}

// SiteSocialLink 表示官网页脚与事务邮件共用的社交媒体链接配置。
type SiteSocialLink struct {
	Platform     string `json:"platform"`
	Label        string `json:"label"`
	URL          string `json:"url"`
	Visible      bool   `json:"visible"`
	ShowInFooter bool   `json:"show_in_footer"`
	ShowInMail   bool   `json:"show_in_mail"`
}

var socialPlatformLabels = map[string]string{
	"github":      "GitHub",
	"x":           "X",
	"wechat":      "微信",
	"xiaohongshu": "小红书",
	"bilibili":    "哔哩哔哩",
	"zhihu":       "知乎",
	"weibo":       "微博",
	"youtube":     "YouTube",
	"linkedin":    "LinkedIn",
	"telegram":    "Telegram",
	"discord":     "Discord",
	"website":     "官网",
}

// DefaultSocialPlatformLabel 返回受支持社交媒体平台的默认简体中文标签。
func DefaultSocialPlatformLabel(platform string) (string, bool) {
	label, ok := socialPlatformLabels[strings.ToLower(strings.TrimSpace(platform))]
	return label, ok
}

// FooterConfig 表示官网页脚文案、徽章、备案链接、社交媒体及多列导航配置。
type FooterConfig struct {
	Tagline           string             `json:"tagline"`
	ShowStatusBadge   bool               `json:"show_status_badge"`
	StatusBadgeLabel  string             `json:"status_badge_label"`
	EnvNote           string             `json:"env_note"`
	CopyrightText     string             `json:"copyright_text"`
	ICPLink           string             `json:"icp_link"`
	PublicSecurityURL string             `json:"public_security_url"`
	TelecomLicenseURL string             `json:"telecom_license_url"`
	ShowSocialInMail  bool               `json:"show_social_in_mail"`
	SocialLinks       []SiteSocialLink   `json:"social_links"`
	Columns           []FooterColumn     `json:"columns"`
	LegalLinks        []NavLinkItem      `json:"legal_links"`
	QRCodes           []SiteFooterQRCode `json:"qr_codes"`
}

// SiteChromeValue 表示全站运营模式、价格徽章与页眉页脚结构化配置。
type SiteChromeValue struct {
	SiteMode         string          `json:"site_mode"`
	PricingBadgeText string          `json:"pricing_badge_text"`
	HeaderNav        HeaderNavConfig `json:"header_nav"`
	Footer           FooterConfig    `json:"footer"`
}

// DefaultSiteChrome 返回与当前官网结构一致的正式默认站点配置（零预览/未开售字样）。
func DefaultSiteChrome(brandName string) SiteChromeValue {
	brand := nonEmpty(brandName, "Linketic")
	return SiteChromeValue{
		SiteMode:         "live",
		PricingBadgeText: "",
		HeaderNav: HeaderNavConfig{
			ShowProductsMenu: true,
			Links: []NavLinkItem{
				{Label: "定价", Href: "/pricing", Visible: true},
				{Label: "开发者", Href: "/developers", Visible: true},
				{Label: "帮助", Href: "/help", Visible: true},
			},
			LoginLabel:    "登录",
			RegisterLabel: "免费注册",
		},
		Footer: FooterConfig{
			Tagline:           "一个链接，分享网址、文件、文本和主页。",
			ShowStatusBadge:   false,
			StatusBadgeLabel:  "查看服务状态",
			EnvNote:           "",
			CopyrightText:     "© " + brand,
			ICPLink:           "https://beian.miit.gov.cn/",
			PublicSecurityURL: "https://beian.mps.gov.cn/",
			Columns: []FooterColumn{
				{
					Title: "产品能力",
					Links: []NavLinkItem{
						{Label: "短网址与二维码", Href: "/products/links", Visible: true},
						{Label: "受控文件分发", Href: "/products/files", Visible: true},
						{Label: "文本与阅后即焚", Href: "/products/text", Visible: true},
						{Label: "创作者主页", Href: "/products/bio", Visible: true},
					},
				},
				{
					Title: "方案与开发",
					Links: []NavLinkItem{
						{Label: "团队协作", Href: "/solutions/teams", Visible: true},
						{Label: "开发者方案", Href: "/solutions/developers", Visible: true},
						{Label: "定价与配额", Href: "/pricing", Visible: true},
						{Label: "API 文档", Href: "/docs", Visible: true},
						{Label: "更新日志", Href: "/changelog", Visible: true},
					},
				},
				{
					Title: "支持与治理",
					Links: []NavLinkItem{
						{Label: "帮助中心", Href: "/help", Visible: true},
						{Label: "举报不当内容", Href: "/abuse", Visible: true},
						{Label: "服务状态", Href: "/status", Visible: true},
						{Label: "联系方式", Href: "/contact", Visible: true},
					},
				},
			},
			LegalLinks: []NavLinkItem{
				{Label: "服务条款", Href: "/legal/terms", Visible: true},
				{Label: "隐私说明", Href: "/legal/privacy", Visible: true},
				{Label: "使用准则", Href: "/legal/aup", Visible: true},
				{Label: "订阅与退款", Href: "/legal/billing", Visible: true},
			},
			QRCodes:          []SiteFooterQRCode{},
			ShowSocialInMail: true,
			SocialLinks:      []SiteSocialLink{},
		},
	}
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateCleanText(field, raw string, maxRunes int, required bool) (string, error) {
	if hasControlChar(raw) {
		return "", fmt.Errorf("%s不能包含控制字符或换行符", field)
	}
	s := strings.TrimSpace(raw)
	if required && s == "" {
		return "", fmt.Errorf("%s不能为空", field)
	}
	if utf8.RuneCountInString(s) > maxRunes {
		return "", fmt.Errorf("%s长度不能超过 %d 个字符", field, maxRunes)
	}
	return s, nil
}

// validateSafeSiteURL 校验导航与页脚链接：仅允许站内 `/`（禁 `//`）或 `http://` / `https://`。
func validateSafeSiteURL(field, raw string, required bool) (string, error) {
	if hasControlChar(raw) {
		return "", fmt.Errorf("%s不能包含控制字符或换行符", field)
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		if required {
			return "", fmt.Errorf("%s不能为空", field)
		}
		return "", nil
	}
	if len(s) > maxSiteURLLength {
		return "", fmt.Errorf("%s长度不能超过 %d 个字节", field, maxSiteURLLength)
	}
	if strings.ContainsAny(s, " \t\\") {
		return "", fmt.Errorf("%s不能包含空格或反斜杠", field)
	}
	lower := strings.ToLower(s)
	for _, bad := range []string{"javascript:", "data:", "vbscript:"} {
		if strings.HasPrefix(lower, bad) {
			return "", fmt.Errorf("%s包含不安全的协议头", field)
		}
	}
	if strings.HasPrefix(s, "/") {
		if strings.HasPrefix(s, "//") {
			return "", fmt.Errorf("%s不允许使用协议相对地址 //", field)
		}
		u, err := url.Parse(s)
		if err != nil || u.Scheme != "" || u.Host != "" {
			return "", fmt.Errorf("%s站内路径格式无效", field)
		}
		return s, nil
	}
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		u, err := url.Parse(s)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return "", fmt.Errorf("%s外部链接格式无效", field)
		}
		return s, nil
	}
	return "", fmt.Errorf("%s仅支持以 / 开头的站内路径或 http(s):// 链接", field)
}

// validateSafeExternalHTTPURL 校验外部社交媒体链接：仅允许绝对 http:// 或 https:// 地址。
func validateSafeExternalHTTPURL(field, raw string) (string, error) {
	if hasControlChar(raw) {
		return "", fmt.Errorf("%s不能包含控制字符或换行符", field)
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("%s不能为空", field)
	}
	if len(s) > maxSiteURLLength {
		return "", fmt.Errorf("%s长度不能超过 %d 个字节", field, maxSiteURLLength)
	}
	if strings.ContainsAny(s, " \t\\") || strings.IndexFunc(s, unicode.IsSpace) >= 0 {
		return "", fmt.Errorf("%s不能包含空白字符或反斜杠", field)
	}
	lower := strings.ToLower(s)
	for _, bad := range []string{"javascript:", "data:", "vbscript:"} {
		if strings.HasPrefix(lower, bad) {
			return "", fmt.Errorf("%s包含不安全的协议头", field)
		}
	}
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "", fmt.Errorf("%s仅支持完整的 http:// 或 https:// 外部链接", field)
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Hostname() == "" || u.User != nil {
		return "", fmt.Errorf("%s外部链接格式无效或包含用户信息", field)
	}
	return s, nil
}

func validateNavLinks(groupName string, items []NavLinkItem, maxCount int) ([]NavLinkItem, error) {
	if len(items) > maxCount {
		return nil, fmt.Errorf("%s数量不能超过 %d 项", groupName, maxCount)
	}
	out := make([]NavLinkItem, 0, len(items))
	for i, item := range items {
		label, err := validateCleanText(fmt.Sprintf("%s第 %d 项标题", groupName, i+1), item.Label, maxNavLabelRunes, true)
		if err != nil {
			return nil, err
		}
		href, err := validateSafeSiteURL(fmt.Sprintf("%s第 %d 项链接", groupName, i+1), item.Href, true)
		if err != nil {
			return nil, err
		}
		out = append(out, NavLinkItem{
			Label:   label,
			Href:    href,
			NewTab:  item.NewTab,
			Visible: item.Visible,
		})
	}
	return out, nil
}

// ValidateSiteChrome 校验并规范化站点运营模式与页眉页脚配置。
func ValidateSiteChrome(v SiteChromeValue) (SiteChromeValue, error) {
	mode := strings.ToLower(strings.TrimSpace(v.SiteMode))
	switch mode {
	case "live", "preview":
	default:
		return SiteChromeValue{}, errors.New("site_mode 仅支持 live 或 preview")
	}
	v.SiteMode = mode

	var err error
	if v.PricingBadgeText, err = validateCleanText("定价徽章文案", v.PricingBadgeText, maxPricingBadgeRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.HeaderNav.Links, err = validateNavLinks("顶部主导航", v.HeaderNav.Links, maxHeaderNavLinks); err != nil {
		return SiteChromeValue{}, err
	}
	if v.HeaderNav.LoginLabel, err = validateCleanText("登录按钮文案", v.HeaderNav.LoginLabel, maxAuthLabelRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.HeaderNav.RegisterLabel, err = validateCleanText("注册按钮文案", v.HeaderNav.RegisterLabel, maxAuthLabelRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.Tagline, err = validateCleanText("页脚简介", v.Footer.Tagline, maxFooterTaglineRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.StatusBadgeLabel, err = validateCleanText("状态徽章文案", v.Footer.StatusBadgeLabel, maxPricingBadgeRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.EnvNote, err = validateCleanText("环境提示文案", v.Footer.EnvNote, maxFooterNoteRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.CopyrightText, err = validateCleanText("版权文案", v.Footer.CopyrightText, maxFooterNoteRunes, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.ICPLink, err = validateSafeSiteURL("ICP 备案链接", v.Footer.ICPLink, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.PublicSecurityURL, err = validateSafeSiteURL("公安备案链接", v.Footer.PublicSecurityURL, false); err != nil {
		return SiteChromeValue{}, err
	}
	if v.Footer.TelecomLicenseURL, err = validateSafeSiteURL("增值电信业务经营许可证链接", v.Footer.TelecomLicenseURL, false); err != nil {
		return SiteChromeValue{}, err
	}
	if len(v.Footer.Columns) > maxFooterColumns {
		return SiteChromeValue{}, fmt.Errorf("页脚导航列数量不能超过 %d 列", maxFooterColumns)
	}
	cols := make([]FooterColumn, 0, len(v.Footer.Columns))
	for i, col := range v.Footer.Columns {
		title, err := validateCleanText(fmt.Sprintf("页脚第 %d 列标题", i+1), col.Title, maxNavLabelRunes, true)
		if err != nil {
			return SiteChromeValue{}, err
		}
		links, err := validateNavLinks(fmt.Sprintf("页脚第 %d 列链接", i+1), col.Links, maxFooterColumnLinks)
		if err != nil {
			return SiteChromeValue{}, err
		}
		cols = append(cols, FooterColumn{
			Title: title,
			Links: links,
		})
	}
	v.Footer.Columns = cols
	if v.Footer.LegalLinks, err = validateNavLinks("页脚法律快捷链接", v.Footer.LegalLinks, maxFooterLegalLinks); err != nil {
		return SiteChromeValue{}, err
	}
	if len(v.Footer.QRCodes) > maxFooterQRCodes {
		return SiteChromeValue{}, fmt.Errorf("页脚二维码数量不能超过 %d 项", maxFooterQRCodes)
	}
	seenQR := make(map[string]bool, len(v.Footer.QRCodes))
	qrCodes := make([]SiteFooterQRCode, 0, len(v.Footer.QRCodes))
	for i, qr := range v.Footer.QRCodes {
		slot := strings.TrimSpace(qr.Slot)
		if slot != SlotFooterQR1 && slot != SlotFooterQR2 {
			return SiteChromeValue{}, fmt.Errorf("页脚第 %d 项二维码槽位无效，仅支持 footer_qr_1 或 footer_qr_2", i+1)
		}
		if seenQR[slot] {
			return SiteChromeValue{}, fmt.Errorf("页脚二维码槽位 %s 重复配置", slot)
		}
		seenQR[slot] = true
		title, err := validateCleanText(fmt.Sprintf("页脚二维码 %s 标题", slot), qr.Title, maxFooterQRTitleRunes, false)
		if err != nil {
			return SiteChromeValue{}, err
		}
		subtitle, err := validateCleanText(fmt.Sprintf("页脚二维码 %s 副标题", slot), qr.Subtitle, maxFooterQRSubtitleRunes, false)
		if err != nil {
			return SiteChromeValue{}, err
		}
		qrCodes = append(qrCodes, SiteFooterQRCode{
			Slot:     slot,
			Title:    title,
			Subtitle: subtitle,
		})
	}
	v.Footer.QRCodes = qrCodes
	if len(v.Footer.SocialLinks) > maxFooterSocialLinks {
		return SiteChromeValue{}, fmt.Errorf("社交媒体链接数量不能超过 %d 项", maxFooterSocialLinks)
	}
	socialLinks := make([]SiteSocialLink, 0, len(v.Footer.SocialLinks))
	mailSocialCount := 0
	for i, item := range v.Footer.SocialLinks {
		platform := strings.ToLower(strings.TrimSpace(item.Platform))
		defaultLabel, ok := DefaultSocialPlatformLabel(platform)
		if !ok {
			return SiteChromeValue{}, fmt.Errorf("社交媒体第 %d 项平台 %q 不受支持", i+1, platform)
		}
		label, err := validateCleanText(fmt.Sprintf("社交媒体第 %d 项名称", i+1), item.Label, maxSocialLabelRunes, false)
		if err != nil {
			return SiteChromeValue{}, err
		}
		if label == "" {
			label = defaultLabel
		}
		linkURL, err := validateSafeExternalHTTPURL(fmt.Sprintf("社交媒体第 %d 项链接", i+1), item.URL)
		if err != nil {
			return SiteChromeValue{}, err
		}
		if item.Visible && item.ShowInMail {
			mailSocialCount++
		}
		socialLinks = append(socialLinks, SiteSocialLink{
			Platform:     platform,
			Label:        label,
			URL:          linkURL,
			Visible:      item.Visible,
			ShowInFooter: item.ShowInFooter,
			ShowInMail:   item.ShowInMail,
		})
	}
	if v.Footer.ShowSocialInMail && mailSocialCount > maxMailSocialLinks {
		return SiteChromeValue{}, errors.New("邮件底栏最多展示 5 个社交媒体链接，请关闭多余项的邮件展示开关")
	}
	v.Footer.SocialLinks = socialLinks
	return v, nil
}

func normalizeSiteChromeSlices(v *SiteChromeValue) {
	if v.HeaderNav.Links == nil {
		v.HeaderNav.Links = []NavLinkItem{}
	}
	if v.Footer.Columns == nil {
		v.Footer.Columns = []FooterColumn{}
	}
	for i := range v.Footer.Columns {
		if v.Footer.Columns[i].Links == nil {
			v.Footer.Columns[i].Links = []NavLinkItem{}
		}
	}
	if v.Footer.LegalLinks == nil {
		v.Footer.LegalLinks = []NavLinkItem{}
	}
	if v.Footer.QRCodes == nil {
		v.Footer.QRCodes = []SiteFooterQRCode{}
	}
	if v.Footer.SocialLinks == nil {
		v.Footer.SocialLinks = []SiteSocialLink{}
	}
}

// LoadSiteChrome 读取站点运营模式与页眉页脚配置（未落库时返回正式默认配置）。
func (s *Service) LoadSiteChrome(ctx context.Context) (SiteChromeValue, int, *time.Time) {
	g, _, _, _ := s.LoadGeneral(ctx)
	v := DefaultSiteChrome(g.BrandName)
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeySiteChrome)
	if err == nil && exists && len(valBytes) > 0 {
		_ = json.Unmarshal(valBytes, &v)
	}
	mode := strings.ToLower(strings.TrimSpace(v.SiteMode))
	if mode != "live" && mode != "preview" {
		mode = "live"
	}
	v.SiteMode = mode
	normalizeSiteChromeSlices(&v)
	return v, ver, ts
}

// SaveSiteChrome 校验并保存站点运营模式与页眉页脚配置。
func (s *Service) SaveSiteChrome(ctx context.Context, v SiteChromeValue, actorID *uuid.UUID) (int, time.Time, error) {
	clean, err := ValidateSiteChrome(v)
	if err != nil {
		return 0, time.Time{}, err
	}
	return s.saveRow(ctx, KeySiteChrome, clean, map[string]string{}, actorID)
}

// ResetSiteChrome 将站点运营模式与页眉页脚配置恢复为基于当前品牌名的正式默认配置并持久化。
func (s *Service) ResetSiteChrome(ctx context.Context, actorID *uuid.UUID) (SiteChromeValue, int, time.Time, error) {
	g, _, _, _ := s.LoadGeneral(ctx)
	def := DefaultSiteChrome(g.BrandName)
	ver, ts, err := s.saveRow(ctx, KeySiteChrome, def, map[string]string{}, actorID)
	if err != nil {
		return SiteChromeValue{}, 0, time.Time{}, err
	}
	return def, ver, ts, nil
}
