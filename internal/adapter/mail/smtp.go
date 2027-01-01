package mail

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/smtp"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
)

// SMTPConfig 描述标准认证 SMTP（STARTTLS / 隐式 TLS）邮件发送器配置。
type SMTPConfig struct {
	Host      string
	Port      int
	Username  string
	Password  string
	From      string
	StartTLS  bool
	Catalog   *Catalog
	TLSConfig *tls.Config // 仅测试注入自定义 CA / 证书校验配置
	Dialer    *net.Dialer // 可选注入（仅测试/显式受信任内网使用）
	Timeout   time.Duration
}

// SMTPSender 使用纯 Go 标准库 net/smtp + crypto/tls 通过认证 SMTP 发送事务邮件。
type SMTPSender struct {
	cfg SMTPConfig
}

// NewSMTPSender 构造认证 SMTP 邮件发送器。
func NewSMTPSender(cfg SMTPConfig) (*SMTPSender, error) {
	cfg.Host = strings.TrimSpace(cfg.Host)
	cfg.Username = strings.TrimSpace(cfg.Username)
	cfg.From = strings.TrimSpace(cfg.From)
	if cfg.Port <= 0 {
		cfg.Port = 587
	}
	if cfg.Host == "" {
		return nil, errors.New("SMTP 适配器缺少 SMTP_HOST")
	}
	if cfg.From == "" || strings.ContainsAny(cfg.From, "\r\n") || !strings.Contains(cfg.From, "@") {
		return nil, errors.New("SMTP 适配器缺少有效的发件地址 MAIL_FROM")
	}
	if cfg.Username != "" && cfg.Password == "" {
		return nil, errors.New("SMTP 适配器已配置 SMTP_USERNAME 但缺少 SMTP_PASSWORD")
	}
	if cfg.Catalog == nil {
		return nil, errors.New("邮件模板目录不能为空")
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = 15 * time.Second
	}
	return &SMTPSender{cfg: cfg}, nil
}

func (s *SMTPSender) Mode() string { return "smtp" }

// Send 渲染简体中文模板并通过 STARTTLS（默认 587）或隐式 TLS（465）发送邮件。
func (s *SMTPSender) Send(ctx context.Context, msg Message) (string, error) {
	if strings.ContainsAny(msg.To, "\r\n") || !strings.Contains(msg.To, "@") {
		return "", errors.New("收件人邮箱格式无效")
	}
	rendered, err := s.cfg.Catalog.Render(msg)
	if err != nil {
		return "", err
	}
	providerRef := msg.MessageID
	if providerRef == "" {
		var refBuf [12]byte
		_, _ = rand.Read(refBuf[:])
		providerRef = "smtp-" + hex.EncodeToString(refBuf[:])
	}
	raw, err := buildMultipartMIME(s.cfg.Catalog.Brand, s.cfg.From, msg.To, rendered.Subject, rendered.Text, rendered.HTML, providerRef, msg.OneClickUnsubscribeURL)
	if err != nil {
		return "", err
	}

	sendCtx := ctx
	var cancel context.CancelFunc
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		sendCtx, cancel = context.WithTimeout(ctx, s.cfg.Timeout)
		defer cancel()
	}

	addr := fmt.Sprintf("%s:%d", s.cfg.Host, s.cfg.Port)
	tlsCfg := &tls.Config{
		ServerName: s.cfg.Host,
		MinVersion: tls.VersionTLS12,
	}
	if s.cfg.TLSConfig != nil {
		tlsCfg = s.cfg.TLSConfig.Clone()
		if tlsCfg.ServerName == "" {
			tlsCfg.ServerName = s.cfg.Host
		}
		if tlsCfg.MinVersion == 0 {
			tlsCfg.MinVersion = tls.VersionTLS12
		}
	}

	dialer := s.cfg.Dialer
	if dialer == nil {
		dialer = domainx.NewSSRFSafeDialer(s.cfg.Timeout, nil)
	}
	var conn net.Conn
	if s.cfg.Port == 465 {
		td := &tls.Dialer{NetDialer: dialer, Config: tlsCfg}
		conn, err = td.DialContext(sendCtx, "tcp", addr)
		if err != nil {
			return "", fmt.Errorf("连接 SMTP TLS 服务失败: %w", err)
		}
	} else {
		conn, err = dialer.DialContext(sendCtx, "tcp", addr)
		if err != nil {
			return "", fmt.Errorf("连接 SMTP 服务失败: %w", err)
		}
	}
	if dl, ok := sendCtx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	client, err := smtp.NewClient(conn, s.cfg.Host)
	if err != nil {
		_ = conn.Close()
		return "", fmt.Errorf("创建 SMTP 客户端失败: %w", err)
	}
	defer func() { _ = client.Close() }()

	if s.cfg.Port != 465 && s.cfg.StartTLS {
		if ok, _ := client.Extension("STARTTLS"); !ok {
			return "", errors.New("SMTP 服务器不支持 STARTTLS，已拒绝明文认证")
		}
		if err := client.StartTLS(tlsCfg); err != nil {
			return "", fmt.Errorf("SMTP STARTTLS 握手失败: %w", err)
		}
	}

	if s.cfg.Username != "" {
		auth := smtp.PlainAuth("", s.cfg.Username, s.cfg.Password, s.cfg.Host)
		if err := client.Auth(auth); err != nil {
			return "", fmt.Errorf("SMTP 认证失败: %w", err)
		}
	}

	if err := client.Mail(s.cfg.From); err != nil {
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
		return "", fmt.Errorf("写入 SMTP 邮件正文失败: %w", err)
	}
	if err := wc.Close(); err != nil {
		return "", fmt.Errorf("提交 SMTP 邮件正文失败: %w", err)
	}
	_ = client.Quit()
	return providerRef, nil
}
