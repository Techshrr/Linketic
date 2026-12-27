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
	TemplateKey string
	To          string
	ActionURL   string
	Vars        map[string]string
	MessageID   string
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

// Catalog 管理受控简体中文邮件模板与布局。
type Catalog struct {
	Brand        string
	BrandLogoURL string
	SupportURL   string
	SupportLabel string
	Footer       string
	AllowedHosts map[string]struct{}
	Templates    map[string]Template
	LayoutHTML   string
	LayoutText   string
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

	brandHeaderHTML := fmt.Sprintf(`<span class="lk-brand" style="display:inline-block;font-size:15px;font-weight:700;letter-spacing:-0.02em;line-height:1.4;color:#111827;">%s</span>`, htmltpl.EscapeString(c.Brand))
	if logoURL := strings.TrimSpace(c.BrandLogoURL); logoURL != "" && (strings.HasPrefix(logoURL, "https://") || strings.HasPrefix(logoURL, "http://")) {
		brandHeaderHTML = fmt.Sprintf(
			`<img src="%s" alt="%s" height="24" style="display:inline-block;vertical-align:middle;height:24px;width:auto;max-width:140px;margin-right:8px;border:0;outline:none;text-decoration:none;"><span class="lk-brand" style="display:inline-block;vertical-align:middle;font-size:15px;font-weight:700;letter-spacing:-0.02em;line-height:1.4;color:#111827;">%s</span>`,
			htmltpl.EscapeString(logoURL),
			htmltpl.EscapeString(c.Brand),
			htmltpl.EscapeString(c.Brand),
		)
	}

	htmlOut := replaceLayout(c.LayoutHTML, map[string]string{
		"brand":         htmltpl.EscapeString(c.Brand),
		"brand_header":  brandHeaderHTML,
		"subject":       htmltpl.EscapeString(subject),
		"preheader":     htmltpl.EscapeString(preheader),
		"body":          htmltpl.EscapeString(bodyText),
		"cta":           htmltpl.EscapeString(ctaText),
		"action_url":    htmltpl.EscapeString(msg.ActionURL),
		"footer":        htmltpl.EscapeString(c.Footer),
		"support_label": htmltpl.EscapeString(c.SupportLabel),
		"support_url":   htmltpl.EscapeString(c.SupportURL),
	})
	textOut := replaceLayout(c.LayoutText, map[string]string{
		"brand":         c.Brand,
		"subject":       subject,
		"body":          bodyText,
		"cta":           ctaText,
		"action_url":    msg.ActionURL,
		"footer":        c.Footer,
		"support_label": c.SupportLabel,
		"support_url":   c.SupportURL,
	})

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
	out := layout
	for k, v := range fields {
		out = strings.ReplaceAll(out, "{{"+k+"}}", v)
	}
	return out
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
		from = "noreply@linketic.test"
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

func buildMultipartMIME(brand, from, to, subject, textBody, htmlBody, providerRef string) []byte {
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
	return buf.Bytes()
}

func extractEmailDomain(addr string) string {
	s := strings.TrimSpace(addr)
	if idx := strings.LastIndex(s, "@"); idx >= 0 && idx+1 < len(s) {
		dom := strings.TrimRight(strings.TrimSpace(s[idx+1:]), ">")
		if dom != "" && !strings.ContainsAny(dom, " \t\r\n") {
			return strings.ToLower(dom)
		}
	}
	return "linketic.local"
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
	raw := buildMultipartMIME(s.Catalog.Brand, s.From, msg.To, rendered.Subject, rendered.Text, rendered.HTML, providerRef)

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
