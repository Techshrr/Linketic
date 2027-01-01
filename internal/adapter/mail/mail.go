package mail

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	htmltpl "html"
	"mime"
	"net"
	"net/smtp"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
)

// Template 定义 product/mail/catalog.json 中的单个简体中文邮件模板。
type Template struct {
	Category  string   `json:"category"`
	Action    string   `json:"action"`
	Variables []string `json:"variables"`
	Subject   string   `json:"subject"`
	Body      string   `json:"body"`
	CTA       string   `json:"cta"`
}

// Message 表示待渲染并发送的事务邮件。
type Message struct {
	TemplateKey            string
	To                     string
	ActionURL              string
	Vars                   map[string]string
	MessageID              string
	UnsubscribeURL         string
	OneClickUnsubscribeURL string
}

// Rendered 表示已转义渲染完成的邮件内容。
type Rendered struct {
	Subject string
	HTML    string
	Text    string
}

// 邮件通道环境锁与配置校验哨兵错误。
var (
	ErrRealEmailDisabled = errors.New("real_email_disabled_by_env: 环境总开关 ALLOW_REAL_EMAIL=false，禁止发送真实外部邮件")
	ErrMailConfigInvalid = errors.New("mail_config_invalid: 邮件通道配置缺失或无效")
)

// Sender 抽象事务邮件发送适配器。
type Sender interface {
	Send(ctx context.Context, msg Message) (providerRef string, err error)
	Mode() string
}

// BlockedSender 为环境总开关关闭时返回的阻断占位发送器（严格 0 外部调用）。
type BlockedSender struct {
	TargetMode string
}

// NewBlockedSender 创建阻断外部邮件发送的占位适配器。
func NewBlockedSender(targetMode string) *BlockedSender {
	return &BlockedSender{TargetMode: strings.ToLower(strings.TrimSpace(targetMode))}
}

func (b *BlockedSender) Mode() string {
	if b == nil || b.TargetMode == "" {
		return "blocked"
	}
	return "blocked:" + b.TargetMode
}

func (b *BlockedSender) Send(_ context.Context, _ Message) (string, error) {
	return "", fmt.Errorf("%w (mode=%s)", ErrRealEmailDisabled, b.Mode())
}

// SocialLink 表示渲染在事务邮件底栏的外部社交媒体链接。
type SocialLink struct {
	Label string
	URL   string
}

// Catalog 管理受控简体中文邮件模板与布局。
type Catalog struct {
	Brand            string
	BrandLogoURL     string
	BrandLogoDarkURL string
	SupportURL       string
	SupportLabel     string
	Footer           string
	SocialLinks      []SocialLink
	AllowedHosts     map[string]struct{}
	Templates        map[string]Template
	LayoutHTML       string
	LayoutText       string
}

const (
	brandBlockStart    = "<!--LK_BRAND_START-->"
	brandBlockEnd      = "<!--LK_BRAND_END-->"
	socialBlockStart   = "<!--LK_SOCIAL_START-->"
	socialBlockEnd     = "<!--LK_SOCIAL_END-->"
	maxMailSocialLinks = 5
)

func categoryLabel(templateKey, category string) string {
	if strings.HasPrefix(templateKey, "ticket_") {
		return "工单支持"
	}
	switch category {
	case "account":
		return "账号服务"
	case "security":
		return "账号安全"
	case "team":
		return "工作空间"
	case "safety":
		return "安全与审核"
	case "domain":
		return "自定义域名"
	case "billing":
		return "账单与订阅"
	case "privacy":
		return "隐私与合规"
	default:
		return "系统通知"
	}
}

func isValidLogoURL(raw string) string {
	u := strings.TrimSpace(raw)
	if u != "" && (strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://")) {
		return u
	}
	return ""
}

func replaceBrandBlock(htmlOut, replacement string) string {
	startIdx := strings.Index(htmlOut, brandBlockStart)
	endIdx := strings.Index(htmlOut, brandBlockEnd)
	if startIdx < 0 || endIdx < 0 || endIdx < startIdx {
		return htmlOut
	}
	return htmlOut[:startIdx] + replacement + htmlOut[endIdx+len(brandBlockEnd):]
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

// isValidExternalSocialURL 校验外部社交媒体链接（不走 AllowedHosts，仅允许绝对 http/https 且无用户信息/空白/控制字符/反斜杠）。
func isValidExternalSocialURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || hasControlChar(s) {
		return ""
	}
	if strings.ContainsAny(s, " \t\\") || strings.IndexFunc(s, unicode.IsSpace) >= 0 {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Hostname() == "" || u.User != nil {
		return ""
	}
	return s
}

func replaceSocialBlock(htmlOut, replacement string) string {
	startIdx := strings.Index(htmlOut, socialBlockStart)
	endIdx := strings.Index(htmlOut, socialBlockEnd)
	if startIdx < 0 || endIdx < 0 || endIdx < startIdx {
		return htmlOut
	}
	return htmlOut[:startIdx] + replacement + htmlOut[endIdx+len(socialBlockEnd):]
}

func insertSocialTextLine(textOut, supportLine, socialLine string) string {
	for _, nl := range []string{"\r\n", "\n"} {
		target := supportLine + nl
		if idx := strings.Index(textOut, target); idx >= 0 {
			pos := idx + len(target)
			return textOut[:pos] + socialLine + nl + textOut[pos:]
		}
	}
	if idx := strings.LastIndex(textOut, "\n"); idx >= 0 {
		nl := "\n"
		if idx > 0 && textOut[idx-1] == '\r' {
			nl = "\r\n"
			idx--
		}
		return textOut[:idx] + nl + socialLine + textOut[idx:]
	}
	return textOut + "\n" + socialLine
}

var placeholderRe = regexp.MustCompile(`\{([a-zA-Z0-9_]+)\}`)

// LoadCatalog 从 product/mail 目录加载 catalog.json、layout.html 与 layout.txt。
func LoadCatalog(dir, brand, supportURL string, allowedHosts []string) (*Catalog, error) {
	catBytes, err := os.ReadFile(filepath.Join(dir, "catalog.json"))
	if err != nil {
		return nil, fmt.Errorf("读取邮件模板目录失败: %w", err)
	}
	var templates map[string]Template
	if err := json.Unmarshal(catBytes, &templates); err != nil {
		return nil, fmt.Errorf("解析 catalog.json 失败: %w", err)
	}
	htmlBytes, err := os.ReadFile(filepath.Join(dir, "layout.html"))
	if err != nil {
		return nil, fmt.Errorf("读取 layout.html 失败: %w", err)
	}
	txtBytes, err := os.ReadFile(filepath.Join(dir, "layout.txt"))
	if err != nil {
		return nil, fmt.Errorf("读取 layout.txt 失败: %w", err)
	}
	hosts := make(map[string]struct{}, len(allowedHosts))
	for _, h := range allowedHosts {
		h = strings.ToLower(strings.TrimSpace(h))
		if h != "" {
			hosts[h] = struct{}{}
		}
	}
	if brand == "" {
		brand = "Linketic"
	}
	return &Catalog{
		Brand:        brand,
		SupportURL:   supportURL,
		SupportLabel: "联系支持",
		Footer:       "此邮件由系统发送，请勿直接回复。",
		AllowedHosts: hosts,
		Templates:    templates,
		LayoutHTML:   string(htmlBytes),
		LayoutText:   string(txtBytes),
	}, nil
}

// Render 校验必填变量、防主题换行、校验 action URL 并自动转义 HTML。
func (c *Catalog) Render(msg Message) (Rendered, error) {
	tpl, ok := c.Templates[msg.TemplateKey]
	if !ok {
		return Rendered{}, fmt.Errorf("未知邮件模板: %s", msg.TemplateKey)
	}
	for _, v := range tpl.Variables {
		val, exists := msg.Vars[v]
		if !exists || strings.TrimSpace(val) == "" {
			return Rendered{}, fmt.Errorf("邮件模板 %s 缺少必填变量: %s", msg.TemplateKey, v)
		}
	}
	if err := c.validateActionURL(msg.ActionURL); err != nil {
		return Rendered{}, err
	}
	if err := c.validateActionURL(c.SupportURL); err != nil {
		return Rendered{}, fmt.Errorf("support_url 无效: %w", err)
	}

	subject := substituteVars(tpl.Subject, msg.Vars)
	if strings.ContainsAny(subject, "\r\n") {
		return Rendered{}, errors.New("邮件主题不允许包含换行符")
	}
	bodyText := substituteVars(tpl.Body, msg.Vars)
	ctaText := substituteVars(tpl.CTA, msg.Vars)
	preheader := bodyText
	if len([]rune(preheader)) > 90 {
		preheader = string([]rune(preheader)[:90]) + "…"
	}

	escapedBrand := htmltpl.EscapeString(c.Brand)
	escapedSupportLabel := htmltpl.EscapeString(c.SupportLabel)
	catLabel := categoryLabel(msg.TemplateKey, tpl.Category)
	htmlOut := replaceLayout(c.LayoutHTML, map[string]string{
		"brand":          escapedBrand,
		"category_label": htmltpl.EscapeString(catLabel),
		"subject":        htmltpl.EscapeString(subject),
		"preheader":      htmltpl.EscapeString(preheader),
		"body":           htmltpl.EscapeString(bodyText),
		"cta":            htmltpl.EscapeString(ctaText),
		"action_url":     htmltpl.EscapeString(msg.ActionURL),
		"footer":         htmltpl.EscapeString(c.Footer),
		"support_label":  escapedSupportLabel,
		"support_url":    htmltpl.EscapeString(c.SupportURL),
	})
	lightLogo := isValidLogoURL(c.BrandLogoURL)
	darkLogo := isValidLogoURL(c.BrandLogoDarkURL)
	if lightLogo != "" && darkLogo != "" {
		replacement := fmt.Sprintf(
			`<img class="lk-logo-light" src="%s" alt="%s" height="24" style="display:block;max-height:26px;max-width:160px;width:auto;height:auto;border:0;outline:none;text-decoration:none;" /><!--[if !mso]><!--><img class="lk-logo-dark" src="%s" alt="%s" height="24" style="display:none;max-height:26px;max-width:160px;width:auto;height:auto;border:0;outline:none;text-decoration:none;" /><!--<![endif]-->`,
			htmltpl.EscapeString(lightLogo), escapedBrand,
			htmltpl.EscapeString(darkLogo), escapedBrand,
		)
		htmlOut = replaceBrandBlock(htmlOut, replacement)
	} else if lightLogo != "" {
		replacement := fmt.Sprintf(
			`<span class="lk-logo-light-only" style="display:inline-block;line-height:0;"><img src="%s" alt="%s" height="24" style="display:block;max-height:26px;max-width:160px;width:auto;height:auto;border:0;outline:none;text-decoration:none;" /></span>`,
			htmltpl.EscapeString(lightLogo), escapedBrand,
		)
		htmlOut = replaceBrandBlock(htmlOut, replacement)
	} else if darkLogo != "" {
		replacement := fmt.Sprintf(
			`<span class="lk-logo-dark-only" style="display:inline-block;line-height:0;background-color:#111113;padding:4px 8px;border-radius:6px;"><img src="%s" alt="%s" height="24" style="display:block;max-height:26px;max-width:160px;width:auto;height:auto;border:0;outline:none;text-decoration:none;" /></span>`,
			htmltpl.EscapeString(darkLogo), escapedBrand,
		)
		htmlOut = replaceBrandBlock(htmlOut, replacement)
	}
	textOut := replaceLayout(c.LayoutText, map[string]string{
		"brand":          c.Brand,
		"category_label": catLabel,
		"subject":        subject,
		"body":           bodyText,
		"cta":            ctaText,
		"action_url":     msg.ActionURL,
		"footer":         c.Footer,
		"support_label":  c.SupportLabel,
		"support_url":    c.SupportURL,
	})

	validSocials := make([]SocialLink, 0, maxMailSocialLinks)
	for _, item := range c.SocialLinks {
		label := strings.TrimSpace(item.Label)
		if label == "" || hasControlChar(label) {
			continue
		}
		linkURL := isValidExternalSocialURL(item.URL)
		if linkURL == "" {
			continue
		}
		validSocials = append(validSocials, SocialLink{Label: label, URL: linkURL})
		if len(validSocials) >= maxMailSocialLinks {
			break
		}
	}
	if len(validSocials) > 0 {
		htmlParts := make([]string, 0, len(validSocials))
		textParts := make([]string, 0, len(validSocials))
		for _, s := range validSocials {
			htmlParts = append(htmlParts, fmt.Sprintf(
				`<a href="%s" target="_blank" rel="noopener noreferrer" class="lk-footer-social-link" style="color:#3f3f46;font-weight:500;text-decoration:underline;text-underline-offset:2px;white-space:nowrap;">%s</a>`,
				htmltpl.EscapeString(s.URL),
				htmltpl.EscapeString(s.Label),
			))
			textParts = append(textParts, fmt.Sprintf("%s (%s)", s.Label, s.URL))
		}
		socialHTML := `<p class="lk-footer-social" style="margin:0 0 8px 0;font-size:12px;line-height:1.65;color:#52525b;">关注我们：&nbsp;` + strings.Join(htmlParts, "&nbsp;·&nbsp;") + `</p>`
		htmlOut = replaceSocialBlock(htmlOut, socialHTML)
		supportLine := c.SupportLabel + "：" + c.SupportURL
		socialText := "关注我们：" + strings.Join(textParts, " | ")
		textOut = insertSocialTextLine(textOut, supportLine, socialText)
	} else {
		htmlOut = replaceSocialBlock(htmlOut, "")
	}

	if unsubURL := strings.TrimSpace(msg.UnsubscribeURL); unsubURL != "" {
		if err := c.validateActionURL(unsubURL); err != nil {
			return Rendered{}, fmt.Errorf("unsubscribe_url 无效: %w", err)
		}
		anchor := escapedSupportLabel + "</a>"
		unsubLinkHTML := fmt.Sprintf(
			`%s&nbsp;&nbsp;·&nbsp;&nbsp;<a href="%s" target="_blank" rel="noopener noreferrer" class="lk-footer-link" style="color:#52525b;font-weight:500;text-decoration:underline;white-space:nowrap;">退订此类提醒</a>`,
			anchor,
			htmltpl.EscapeString(unsubURL),
		)
		htmlOut = strings.Replace(htmlOut, anchor, unsubLinkHTML, 1)
		textOut = strings.TrimRight(textOut, "\r\n") + "\n退订此类提醒：" + unsubURL + "\n"
	}

	return Rendered{
		Subject: subject,
		HTML:    htmlOut,
		Text:    textOut,
	}, nil
}

func (c *Catalog) validateActionURL(raw string) error {
	if strings.TrimSpace(raw) == "" {
		return errors.New("邮件操作链接不能为空")
	}
	if strings.ContainsAny(raw, "\r\n") {
		return errors.New("邮件操作链接不允许包含换行符")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("邮件操作链接格式无效: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("邮件操作链接仅允许 http/https")
	}
	if u.User != nil {
		return errors.New("邮件操作链接不允许包含用户信息")
	}
	if len(c.AllowedHosts) > 0 {
		host := strings.ToLower(u.Host)
		if _, ok := c.AllowedHosts[host]; !ok {
			return fmt.Errorf("邮件操作链接主机未登记: %s", host)
		}
	}
	return nil
}

func substituteVars(tpl string, vars map[string]string) string {
	return placeholderRe.ReplaceAllStringFunc(tpl, func(match string) string {
		key := match[1 : len(match)-1]
		if v, ok := vars[key]; ok {
			return v
		}
		return match
	})
}

func replaceLayout(layout string, fields map[string]string) string {
	if len(fields) == 0 {
		return layout
	}
	oldnew := make([]string, 0, len(fields)*2)
	for k, v := range fields {
		oldnew = append(oldnew, "{{"+k+"}}", v)
	}
	return strings.NewReplacer(oldnew...).Replace(layout)
}

// MailpitSender 使用标准库 net/smtp 将邮件发往本地 Mailpit（仅 development/test 允许）。
type MailpitSender struct {
	Host    string
	Port    int
	From    string
	Catalog *Catalog
}

// NewMailpitSender 创建本地 Mailpit SMTP 发送器，生产模式拒绝构造。
func NewMailpitSender(appEnv, host string, port int, from string, catalog *Catalog) (*MailpitSender, error) {
	if appEnv == "production" {
		return nil, errors.New("生产环境禁止启用 Mailpit 邮件适配器")
	}
	if host == "" {
		host = "127.0.0.1"
	}
	if port <= 0 {
		port = 10259
	}
	if from == "" {
		from = "noreply@localhost"
	}
	if catalog == nil {
		return nil, errors.New("邮件模板目录不能为空")
	}
	return &MailpitSender{
		Host:    host,
		Port:    port,
		From:    from,
		Catalog: catalog,
	}, nil
}

func (s *MailpitSender) Mode() string { return "mailpit" }

// validateUnsubscribeHeaderURL 校验写入 RFC 8058 邮件头的退订 URL，防止头注入与非法协议。
func validateUnsubscribeHeaderURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return errors.New("退订头链接不能为空")
	}
	if strings.ContainsAny(raw, "\r\n<>") {
		return errors.New("退订头链接包含非法控制或定界字符")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("退订头链接格式无效: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("退订头链接仅允许 http/https")
	}
	if u.Host == "" || u.User != nil {
		return errors.New("退订头链接缺少有效主机或包含用户信息")
	}
	return nil
}

func buildMultipartMIME(brand, from, to, subject, textBody, htmlBody, providerRef, oneClickUnsubURL string) ([]byte, error) {
	msgDomain := extractEmailDomain(from)
	var boundaryBuf [12]byte
	_, _ = rand.Read(boundaryBuf[:])
	boundary := "lk_" + hex.EncodeToString(boundaryBuf[:])

	encodedSubject := mime.QEncoding.Encode("utf-8", subject)
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "From: %s <%s>\r\n", mime.QEncoding.Encode("utf-8", brand), from)
	fmt.Fprintf(&buf, "To: <%s>\r\n", to)
	fmt.Fprintf(&buf, "Subject: %s\r\n", encodedSubject)
	fmt.Fprintf(&buf, "Message-ID: <%s@%s>\r\n", providerRef, msgDomain)
	fmt.Fprintf(&buf, "Date: %s\r\n", time.Now().UTC().Format(time.RFC1123Z))
	if strings.TrimSpace(oneClickUnsubURL) != "" {
		if err := validateUnsubscribeHeaderURL(oneClickUnsubURL); err != nil {
			return nil, err
		}
		fmt.Fprintf(&buf, "List-Unsubscribe: <%s>\r\n", strings.TrimSpace(oneClickUnsubURL))
		buf.WriteString("List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n")
	}
	buf.WriteString("MIME-Version: 1.0\r\n")
	fmt.Fprintf(&buf, "Content-Type: multipart/alternative; boundary=\"%s\"\r\n", boundary)
	buf.WriteString("\r\n")

	fmt.Fprintf(&buf, "--%s\r\n", boundary)
	buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: base64\r\n\r\n")
	buf.WriteString(wrapBase64([]byte(textBody)))
	buf.WriteString("\r\n")

	fmt.Fprintf(&buf, "--%s\r\n", boundary)
	buf.WriteString("Content-Type: text/html; charset=utf-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: base64\r\n\r\n")
	buf.WriteString(wrapBase64([]byte(htmlBody)))
	buf.WriteString("\r\n")

	fmt.Fprintf(&buf, "--%s--\r\n", boundary)
	return buf.Bytes(), nil
}

func extractEmailDomain(addr string) string {
	s := strings.TrimSpace(addr)
	if idx := strings.LastIndex(s, "@"); idx >= 0 && idx+1 < len(s) {
		dom := strings.TrimRight(strings.TrimSpace(s[idx+1:]), ">")
		if dom != "" && !strings.ContainsAny(dom, " \t\r\n") {
			return strings.ToLower(dom)
		}
	}
	return "localhost"
}

// Send 渲染并通过 SMTP 发送 multipart/alternative 邮件至 Mailpit。
func (s *MailpitSender) Send(ctx context.Context, msg Message) (string, error) {
	if strings.ContainsAny(msg.To, "\r\n") || !strings.Contains(msg.To, "@") {
		return "", errors.New("收件人邮箱格式无效")
	}
	rendered, err := s.Catalog.Render(msg)
	if err != nil {
		return "", err
	}
	providerRef := msg.MessageID
	if providerRef == "" {
		var refBuf [12]byte
		_, _ = rand.Read(refBuf[:])
		providerRef = "mailpit-" + hex.EncodeToString(refBuf[:])
	}
	raw, err := buildMultipartMIME(s.Catalog.Brand, s.From, msg.To, rendered.Subject, rendered.Text, rendered.HTML, providerRef, msg.OneClickUnsubscribeURL)
	if err != nil {
		return "", err
	}

	addr := fmt.Sprintf("%s:%d", s.Host, s.Port)
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", fmt.Errorf("连接 Mailpit SMTP 失败: %w", err)
	}
	client, err := smtp.NewClient(conn, s.Host)
	if err != nil {
		_ = conn.Close()
		return "", fmt.Errorf("创建 SMTP 客户端失败: %w", err)
	}
	defer func() { _ = client.Close() }()

	if err := client.Mail(s.From); err != nil {
		return "", fmt.Errorf("SMTP MAIL FROM 失败: %w", err)
	}
	if err := client.Rcpt(msg.To); err != nil {
		return "", fmt.Errorf("SMTP RCPT TO 失败: %w", err)
	}
	wc, err := client.Data()
	if err != nil {
		return "", fmt.Errorf("SMTP DATA 失败: %w", err)
	}
	if _, err := wc.Write(raw); err != nil {
		_ = wc.Close()
		return "", fmt.Errorf("写入邮件正文失败: %w", err)
	}
	if err := wc.Close(); err != nil {
		return "", fmt.Errorf("提交邮件正文失败: %w", err)
	}
	_ = client.Quit()
	return providerRef, nil
}

func wrapBase64(data []byte) string {
	enc := base64.StdEncoding.EncodeToString(data)
	var b strings.Builder
	for i := 0; i < len(enc); i += 76 {
		end := i + 76
		if end > len(enc) {
			end = len(enc)
		}
		b.WriteString(enc[i:end])
		b.WriteString("\r\n")
	}
	return b.String()
}
