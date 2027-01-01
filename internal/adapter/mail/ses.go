package mail

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/domainx"
)

// SESConfig 描述 AWS SES v2 REST 发送器配置。
type SESConfig struct {
	Region           string
	FromAddress      string
	AccessKeyID      string
	SecretAccessKey  string
	EndpointURL      string // 可选覆盖（默认 https://email.<region>.amazonaws.com）
	ConfigurationSet string
	Catalog          *Catalog
	HTTPClient       *http.Client
}

// SESSender 使用纯 Go 标准库 AWS Signature V4 调用 SES v2 outbound-emails API。
type SESSender struct {
	cfg        SESConfig
	endpoint   string
	httpClient *http.Client
}

// NewSESSender 创建 AWS SES v2 邮件发送器。
func NewSESSender(cfg SESConfig) (*SESSender, error) {
	cfg.Region = strings.TrimSpace(cfg.Region)
	cfg.FromAddress = strings.TrimSpace(cfg.FromAddress)
	cfg.AccessKeyID = strings.TrimSpace(cfg.AccessKeyID)
	cfg.SecretAccessKey = strings.TrimSpace(cfg.SecretAccessKey)
	if cfg.Region == "" || cfg.FromAddress == "" || cfg.AccessKeyID == "" || cfg.SecretAccessKey == "" {
		return nil, errors.New("SES 适配器缺少 AWSRegion/SESFromAddress/SESAccessKeyID/SESSecretAccessKey")
	}
	if cfg.Catalog == nil {
		return nil, errors.New("邮件模板目录不能为空")
	}
	ep := strings.TrimRight(strings.TrimSpace(cfg.EndpointURL), "/")
	if ep == "" {
		ep = fmt.Sprintf("https://email.%s.amazonaws.com", cfg.Region)
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = domainx.NewSSRFSafeHTTPClient(nil, 10*time.Second, nil)
	}
	return &SESSender{
		cfg:        cfg,
		endpoint:   ep,
		httpClient: hc,
	}, nil
}

// NewSender 根据配置工厂化构造邮件发送器（production 强制拒绝 mailpit；关闭 ALLOW_REAL_EMAIL 时绝不构造真实 SMTP/SES 客户端）。
func NewSender(cfg config.Config, cat *Catalog) (Sender, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.MailMode))
	switch mode {
	case "ses":
		if !cfg.AllowRealEmail {
			return NewBlockedSender("ses"), nil
		}
		return NewSESSender(SESConfig{
			Region:           cfg.AWSRegion,
			FromAddress:      cfg.SESFromAddress,
			AccessKeyID:      cfg.SESAccessKeyID,
			SecretAccessKey:  cfg.SESSecretAccessKey,
			EndpointURL:      cfg.SESEndpointURL,
			ConfigurationSet: cfg.SESConfigurationSet,
			Catalog:          cat,
		})
	case "smtp":
		if !cfg.AllowRealEmail {
			return NewBlockedSender("smtp"), nil
		}
		from := strings.TrimSpace(cfg.MailFrom)
		if from == "" {
			if strings.TrimSpace(cfg.SMTPUsername) != "" && strings.Contains(cfg.SMTPUsername, "@") {
				from = strings.TrimSpace(cfg.SMTPUsername)
			}
		}
		return NewSMTPSender(SMTPConfig{
			Host:     cfg.SMTPHost,
			Port:     cfg.SMTPPort,
			Username: cfg.SMTPUsername,
			Password: cfg.SMTPPassword,
			From:     from,
			StartTLS: cfg.SMTPStartTLS,
			Catalog:  cat,
		})
	case "mailpit", "":
		return NewMailpitSender(cfg.AppEnv, cfg.SMTPTestHost, cfg.SMTPTestPort, cfg.MailFrom, cat)
	default:
		return nil, fmt.Errorf("%w: 不支持的 MAIL_MODE=%q", ErrMailConfigInvalid, cfg.MailMode)
	}
}

func (s *SESSender) Mode() string { return "ses" }

// Send 渲染模板并通过 AWS SigV4 调用 SES v2 POST /v2/email/outbound-emails。
func (s *SESSender) Send(ctx context.Context, msg Message) (string, error) {
	if strings.ContainsAny(msg.To, "\r\n") || !strings.Contains(msg.To, "@") {
		return "", errors.New("收件人邮箱格式无效")
	}
	rendered, err := s.cfg.Catalog.Render(msg)
	if err != nil {
		return "", err
	}

	simple := map[string]any{
		"Subject": map[string]any{"Data": rendered.Subject, "Charset": "UTF-8"},
		"Body": map[string]any{
			"Text": map[string]any{"Data": rendered.Text, "Charset": "UTF-8"},
			"Html": map[string]any{"Data": rendered.HTML, "Charset": "UTF-8"},
		},
	}
	if oneClick := strings.TrimSpace(msg.OneClickUnsubscribeURL); oneClick != "" {
		if err := validateUnsubscribeHeaderURL(oneClick); err != nil {
			return "", err
		}
		simple["Headers"] = []map[string]string{
			{"Name": "List-Unsubscribe", "Value": "<" + oneClick + ">"},
			{"Name": "List-Unsubscribe-Post", "Value": "List-Unsubscribe=One-Click"},
		}
	}

	payload := map[string]any{
		"FromEmailAddress": s.cfg.FromAddress,
		"Destination": map[string]any{
			"ToAddresses": []string{msg.To},
		},
		"Content": map[string]any{
			"Simple": simple,
		},
	}
	if cs := strings.TrimSpace(s.cfg.ConfigurationSet); cs != "" {
		payload["ConfigurationSetName"] = cs
	}
	rawBody, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	const path = "/v2/email/outbound-emails"
	fullURL := s.endpoint + path
	u, err := url.Parse(fullURL)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fullURL, bytes.NewReader(rawBody))
	if err != nil {
		return "", err
	}
	req.Host = u.Host
	req.Header.Set("Content-Type", "application/json")
	signAWSV4(req, rawBody, s.cfg.AccessKeyID, s.cfg.SecretAccessKey, s.cfg.Region, "ses", time.Now().UTC())

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("调用 SES v2 失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("SES v2 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	var res struct {
		MessageId string `json:"MessageId"`
	}
	_ = json.Unmarshal(respBody, &res)
	if strings.TrimSpace(res.MessageId) == "" {
		return msg.MessageID, nil
	}
	return res.MessageId, nil
}

func signAWSV4(req *http.Request, body []byte, accessKey, secretKey, region, service string, now time.Time) {
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	payloadHash := sha256HexBytes(body)

	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	canonicalHeaders := fmt.Sprintf("content-type:%s\nhost:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n",
		strings.TrimSpace(req.Header.Get("Content-Type")),
		req.Host,
		payloadHash,
		amzDate,
	)
	const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date"
	canonicalReq := strings.Join([]string{
		req.Method,
		req.URL.EscapedPath(),
		req.URL.RawQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	scope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, service)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256HexBytes([]byte(canonicalReq)),
	}, "\n")

	kDate := hmacSHA256Bytes([]byte("AWS4"+secretKey), []byte(dateStamp))
	kRegion := hmacSHA256Bytes(kDate, []byte(region))
	kService := hmacSHA256Bytes(kRegion, []byte(service))
	kSigning := hmacSHA256Bytes(kService, []byte("aws4_request"))
	sig := hex.EncodeToString(hmacSHA256Bytes(kSigning, []byte(stringToSign)))

	auth := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, sig)
	req.Header.Set("Authorization", auth)
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256Bytes(key, data []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(data)
	return m.Sum(nil)
}
