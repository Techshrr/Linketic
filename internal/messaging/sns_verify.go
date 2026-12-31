package messaging

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var snsCertHostRe = regexp.MustCompile(`^sns\.[a-z0-9-]+\.amazonaws\.com$`)

// SNSMessage 表示 AWS SNS HTTP(S) 推送的标准 JSON 信封。
type SNSMessage struct {
	Type             string `json:"Type"`
	MessageId        string `json:"MessageId"`
	TopicArn         string `json:"TopicArn"`
	Subject          string `json:"Subject,omitempty"`
	Message          string `json:"Message"`
	Timestamp        string `json:"Timestamp"`
	SignatureVersion string `json:"SignatureVersion"`
	Signature        string `json:"Signature"`
	SigningCertURL   string `json:"SigningCertURL"`
	SubscribeURL     string `json:"SubscribeURL,omitempty"`
	Token            string `json:"Token,omitempty"`
}

// ValidateSNSCertURL 严格校验 AWS SNS SigningCertURL 必须为 HTTPS 且属于 *.amazonaws.com。
func ValidateSNSCertURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return errors.New("SigningCertURL 格式无效")
	}
	if u.User != nil {
		return errors.New("SigningCertURL 不允许包含用户信息")
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return errors.New("SigningCertURL 必须使用 HTTPS")
	}
	host := strings.ToLower(u.Hostname())
	if !snsCertHostRe.MatchString(host) {
		return fmt.Errorf("拒绝非 AWS SNS 签名证书域名: %s", host)
	}
	if !strings.HasSuffix(u.Path, ".pem") {
		return errors.New("SigningCertURL 路径必须以 .pem 结尾")
	}
	return nil
}

// IsTopicARNAllowed 检查 SNS TopicArn 是否位于白名单内。
func IsTopicARNAllowed(topicArn, allowlistCSV string) bool {
	target := strings.TrimSpace(topicArn)
	if target == "" {
		return false
	}
	for _, item := range strings.Split(allowlistCSV, ",") {
		if strings.TrimSpace(item) == target {
			return true
		}
	}
	return false
}

// BuildSNSSigningString 按 AWS 官方规范拼接待验签字段串。
func BuildSNSSigningString(m SNSMessage) ([]byte, error) {
	var fields []string
	switch m.Type {
	case "Notification":
		fields = append(fields, "Message", m.Message, "MessageId", m.MessageId)
		if m.Subject != "" {
			fields = append(fields, "Subject", m.Subject)
		}
		fields = append(fields, "Timestamp", m.Timestamp, "TopicArn", m.TopicArn, "Type", m.Type)
	case "SubscriptionConfirmation", "UnsubscribeConfirmation":
		fields = append(fields,
			"Message", m.Message,
			"MessageId", m.MessageId,
			"SubscribeURL", m.SubscribeURL,
			"Timestamp", m.Timestamp,
			"Token", m.Token,
			"TopicArn", m.TopicArn,
			"Type", m.Type,
		)
	default:
		return nil, fmt.Errorf("不支持的 SNS 消息类型: %s", m.Type)
	}
	var buf bytes.Buffer
	for _, f := range fields {
		buf.WriteString(f)
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
}

// VerifySNSSignature 使用提供的 PEM 证书验证 SNS 消息 RSA 签名（支持 SignatureVersion 1/SHA1 与 2/SHA256）。
func VerifySNSSignature(m SNSMessage, certPEM []byte) error {
	block, _ := pem.Decode(certPEM)
	if block == nil {
		return errors.New("SNS 证书 PEM 解码失败")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return fmt.Errorf("解析 SNS X.509 证书失败: %w", err)
	}
	pub, ok := cert.PublicKey.(*rsa.PublicKey)
	if !ok {
		return errors.New("SNS 证书公钥非 RSA 类型")
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(m.Signature))
	if err != nil {
		return errors.New("SNS 签名 base64 解码失败")
	}
	signingStr, err := BuildSNSSigningString(m)
	if err != nil {
		return err
	}
	switch strings.TrimSpace(m.SignatureVersion) {
	case "2":
		sum := sha256.Sum256(signingStr)
		return rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig)
	case "1":
		sum := sha1.Sum(signingStr)
		return rsa.VerifyPKCS1v15(pub, crypto.SHA1, sum[:], sig)
	default:
		return fmt.Errorf("不支持的 SNS SignatureVersion: %s", m.SignatureVersion)
	}
}

// VerifySNSWithCertFetch 校验域名、拉取 AWS PEM 证书并完成 RSA 验签。
func VerifySNSWithCertFetch(ctx context.Context, m SNSMessage, client *http.Client) error {
	if err := ValidateSNSCertURL(m.SigningCertURL); err != nil {
		return err
	}
	if client == nil {
		client = &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("拒绝跟随 SNS 证书请求重定向")
			},
		}
	} else {
		cloned := *client
		cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
			return errors.New("拒绝跟随 SNS 证书请求重定向")
		}
		client = &cloned
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.SigningCertURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("拉取 SNS 签名证书失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("拉取 SNS 证书返回 HTTP %d", resp.StatusCode)
	}
	certPEM, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return err
	}
	return VerifySNSSignature(m, certPEM)
}

// ParseSNSMailEvent 将已验签的 SNS Notification JSON 转换为内部 SESCallbackEvent。
func ParseSNSMailEvent(msg SNSMessage) (SESCallbackEvent, error) {
	var raw struct {
		NotificationType string `json:"notificationType"`
		EventType        string `json:"eventType"`
		Mail             struct {
			MessageId string `json:"messageId"`
			Timestamp string `json:"timestamp"`
		} `json:"mail"`
		Bounce *struct {
			BounceType    string `json:"bounceType"`
			BounceSubType string `json:"bounceSubType"`
		} `json:"bounce"`
		Complaint *struct {
			ComplaintFeedbackType string `json:"complaintFeedbackType"`
		} `json:"complaint"`
	}
	if err := json.Unmarshal([]byte(msg.Message), &raw); err != nil {
		return SESCallbackEvent{}, errors.New("解析 SNS SES 通知内容失败")
	}
	evType := strings.TrimSpace(raw.EventType)
	if evType == "" {
		evType = strings.TrimSpace(raw.NotificationType)
	}
	out := SESCallbackEvent{
		ProviderEvent: msg.MessageId,
		ProviderRef:   raw.Mail.MessageId,
		EventType:     evType,
		OccurredAt:    raw.Mail.Timestamp,
	}
	if raw.Bounce != nil {
		out.BounceType = raw.Bounce.BounceType
		out.ReasonCode = raw.Bounce.BounceSubType
	}
	if raw.Complaint != nil {
		out.ReasonCode = raw.Complaint.ComplaintFeedbackType
	}
	return out, nil
}
