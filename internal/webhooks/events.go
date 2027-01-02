package webhooks

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
)

// TopicDispatch 为 Webhook 独立异步投递队列主题名。
const TopicDispatch = "webhook.dispatch"

// 7 类严格白名单业务事件名。
const (
	EventResourceCreated = "resource.created"
	EventResourceUpdated = "resource.updated"
	EventResourceDeleted = "resource.deleted"
	EventDomainVerified  = "domain.verified"
	EventDomainActive    = "domain.active"
	EventFileScanned     = "file.scanned"
	EventFileRejected    = "file.rejected"
)

// AllowedEvents 为工作空间 Webhook 订阅与投递的 7 类事件白名单（与控制台前端严格对齐）。
var AllowedEvents = map[string]bool{
	EventResourceCreated: true,
	EventResourceUpdated: true,
	EventResourceDeleted: true,
	EventDomainVerified:  true,
	EventDomainActive:    true,
	EventFileScanned:     true,
	EventFileRejected:    true,
}

var (
	// ErrDisabled 表示当前环境未启用出站 Webhook 投递（ENABLE_WEBHOOKS=false）。
	ErrDisabled = errors.New("webhook_delivery_disabled")
	// ErrUnsafeURL 表示目标 Webhook URL 不符合 HTTPS 或防 SSRF 安全策略。
	ErrUnsafeURL = errors.New("webhook_unsafe_url")
)

var (
	cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")
	testNet1    = netip.MustParsePrefix("192.0.2.0/24")
	testNet2    = netip.MustParsePrefix("198.51.100.0/24")
	testNet3    = netip.MustParsePrefix("203.0.113.0/24")
)

// allowedDataKeys 为出站载荷 data 严格白名单，绝不包含密钥、密码、邮箱、token、文件内容或个人隐私。
var allowedDataKeys = map[string]bool{
	"event":          true,
	"workspace_id":   true,
	"resource_id":    true,
	"resource_type":  true,
	"domain_id":      true,
	"hostname":       true,
	"file_id":        true,
	"media_type":     true,
	"size_bytes":     true,
	"status":         true,
	"state":          true,
	"review":         true,
	"scan":           true,
	"version":        true,
	"policy_version": true,
	"slug":           true,
	"source":         true,
	"occurred_at":    true,
}

// Envelope 为投递至订阅端的顶层 Webhook JSON 载荷（ID 对应 X-Linketic-Delivery 供接收方去重）。
type Envelope struct {
	ID          string         `json:"id"`
	Event       string         `json:"event"`
	OccurredAt  string         `json:"occurred_at"`
	WorkspaceID string         `json:"workspace_id"`
	Data        map[string]any `json:"data"`
}

// DefaultSignatureMaxSkew 为接收方推荐与校验的默认时间戳容差（±300 秒）。
const DefaultSignatureMaxSkew = 300 * time.Second

// SignatureVersion 为冻结的出站 Webhook 签名版本标识。
const SignatureVersion = "v1"

// DeliveryRequest 描述单次出站 Webhook 签名投递请求。
type DeliveryRequest struct {
	EndpointID     uuid.UUID
	EventID        uuid.UUID
	AttemptID      uuid.UUID
	EventName      string
	TargetURL      string
	Secret         string
	PreviousSecret string
	KeyVersion     int
	Payload        []byte
	Now            time.Time
}

// AAD 返回 Webhook 签名密钥加解密时绑定的 AAD。
func AAD(hookID uuid.UUID) []byte {
	return []byte("webhook:" + hookID.String())
}

// SanitizeData 对事件元数据做严格白名单过滤，杜绝敏感字段或个人内容误入出站载荷/队列。
func SanitizeData(data map[string]any) map[string]any {
	if len(data) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(data))
	for k, v := range data {
		key := strings.ToLower(strings.TrimSpace(k))
		if !allowedDataKeys[key] || v == nil {
			continue
		}
		switch val := v.(type) {
		case string:
			s := strings.TrimSpace(val)
			if len(s) > 256 {
				s = s[:256]
			}
			out[key] = s
		case bool, int, int32, int64, uint, uint32, uint64, float32, float64:
			out[key] = val
		case uuid.UUID:
			if val != uuid.Nil {
				out[key] = val.String()
			}
		}
	}
	return out
}

// ValidateURL 严格校验出站 Webhook 地址：仅 HTTPS、禁凭据、禁本地/内网/元数据主机与裸私网 IP。
func ValidateURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.ContainsAny(trimmed, " \t\r\n") {
		return "", fmt.Errorf("%w：回调地址格式无效", ErrUnsafeURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w：回调地址格式无效", ErrUnsafeURL)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("%w：回调地址必须使用 HTTPS 协议", ErrUnsafeURL)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w：回调地址禁止包含用户名或密码", ErrUnsafeURL)
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	if host == "" {
		return "", fmt.Errorf("%w：回调地址缺少有效主机名", ErrUnsafeURL)
	}
	if isForbiddenHost(host) {
		return "", fmt.Errorf("%w：回调地址禁止指向本地、内网或云元数据服务", ErrUnsafeURL)
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if isBlockedIP(addr, false) {
			return "", fmt.Errorf("%w：回调地址禁止指向私有、回环或保留 IP", ErrUnsafeURL)
		}
	}
	return u.String(), nil
}

func isForbiddenHost(host string) bool {
	return host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") ||
		host == "metadata.google.internal" ||
		host == "metadata"
}

func isBlockedIP(addr netip.Addr, allowTestNet bool) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return true
	}
	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() ||
		addr.IsInterfaceLocalMulticast() {
		return true
	}
	if cgnatPrefix.Contains(addr) {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		if b[0] == 0 || b[0] >= 240 || (b[0] == 198 && (b[1] == 18 || b[1] == 19)) {
			return true
		}
		if !allowTestNet && (testNet1.Contains(addr) || testNet2.Contains(addr) || testNet3.Contains(addr)) {
			return true
		}
	}
	return false
}

// ValidateEvents 校验并去重 Webhook 事件白名单。
func ValidateEvents(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("请至少选择一个订阅事件。")
	}
	if len(raw) > 100 {
		return nil, errors.New("单次订阅事件数量超出上限。")
	}
	out := make([]string, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, ev := range raw {
		e := strings.TrimSpace(ev)
		if !AllowedEvents[e] {
			return nil, fmt.Errorf("不支持的订阅事件：%s", e)
		}
		if _, dup := seen[e]; dup {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
	}
	return out, nil
}

// ComputeSignatureV1Hex 计算单个 v1 HMAC-SHA256 签名十六进制摘要（基于原始字节 <timestamp>.<body>）。
func ComputeSignatureV1Hex(secret string, timestamp int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(timestamp, 10)))
	mac.Write([]byte("."))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// ComputeSignature 生成标准 HMAC-SHA256 签名头（t=<unix>,v1=<hex>）。
func ComputeSignature(secret string, timestamp int64, body []byte) string {
	return fmt.Sprintf("t=%d,v1=%s", timestamp, ComputeSignatureV1Hex(secret, timestamp, body))
}

// ComputeDualSignature 在密钥轮换过渡期内生成双签头：t=<unix>,v1=<newHex>,v1=<oldHex>。
// 当 prevSecret 为空或与新密钥相同时，仅输出单签 t=<unix>,v1=<newHex>。
func ComputeDualSignature(secret, prevSecret string, timestamp int64, body []byte) string {
	newHex := ComputeSignatureV1Hex(secret, timestamp, body)
	if prevSecret == "" || prevSecret == secret {
		return fmt.Sprintf("t=%d,v1=%s", timestamp, newHex)
	}
	oldHex := ComputeSignatureV1Hex(prevSecret, timestamp, body)
	return fmt.Sprintf("t=%d,v1=%s,v1=%s", timestamp, newHex, oldHex)
}

// VerifySignature 按冻结规范校验 X-Linketic-Signature 头（支持多 v1 双签、±maxSkew 容差与恒定时间比对）。
func VerifySignature(sigHeader string, body []byte, secrets []string, now time.Time, maxSkew time.Duration) error {
	if maxSkew <= 0 {
		maxSkew = DefaultSignatureMaxSkew
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	var (
		hasTS bool
		ts    int64
		sigs  []string
	)
	for _, part := range strings.Split(strings.TrimSpace(sigHeader), ",") {
		part = strings.TrimSpace(part)
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "t":
			if hasTS {
				return errors.New("签名头包含重复时间戳")
			}
			parsed, err := strconv.ParseInt(v, 10, 64)
			if err != nil || parsed <= 0 {
				return errors.New("签名时间戳格式无效")
			}
			ts = parsed
			hasTS = true
		case "v1":
			if v != "" {
				sigs = append(sigs, strings.ToLower(v))
			}
		}
	}
	if !hasTS || len(sigs) == 0 {
		return errors.New("签名头缺少有效的时间戳或 v1 签名")
	}
	diff := now.UTC().Sub(time.Unix(ts, 0).UTC())
	if diff < 0 {
		diff = -diff
	}
	if diff > maxSkew {
		return errors.New("签名时间戳超出允许容差范围")
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		wantBytes, err := hex.DecodeString(ComputeSignatureV1Hex(secret, ts, body))
		if err != nil {
			continue
		}
		for _, candidate := range sigs {
			gotBytes, decErr := hex.DecodeString(candidate)
			if decErr != nil || len(gotBytes) != len(wantBytes) {
				continue
			}
			if hmac.Equal(gotBytes, wantBytes) {
				return nil
			}
		}
	}
	return errors.New("HMAC 签名校验未通过")
}

// NewSafeHTTPClient 返回带连接级防 SSRF 与禁重定向保护的出站 HTTP 客户端。
func NewSafeHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 0,
		Control: func(_, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return ErrUnsafeURL
			}
			addr, err := netip.ParseAddr(host)
			if err != nil || isBlockedIP(addr, false) {
				return ErrUnsafeURL
			}
			return nil
		},
	}
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		DisableKeepAlives:     true,
		TLSHandshakeTimeout:   timeout,
		ResponseHeaderTimeout: timeout,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// DeliverSigned 执行带 HMAC-SHA256 签名与防 SSRF 校验的出站 Webhook 投递。
func DeliverSigned(ctx context.Context, client *http.Client, req DeliveryRequest) (int, error) {
	return deliverSignedInternal(ctx, client, req, false)
}

func deliverSignedInternal(ctx context.Context, client *http.Client, req DeliveryRequest, skipSSRFValidation bool) (int, error) {
	eventName := strings.TrimSpace(req.EventName)
	if !AllowedEvents[eventName] {
		return 0, fmt.Errorf("不支持的出站事件：%s", eventName)
	}
	target := strings.TrimSpace(req.TargetURL)
	if !skipSSRFValidation {
		validated, err := ValidateURL(target)
		if err != nil {
			return 0, err
		}
		target = validated
	}
	if strings.TrimSpace(req.Secret) == "" {
		return 0, errors.New("缺少 Webhook 签名密钥")
	}
	if client == nil {
		client = NewSafeHTTPClient(5 * time.Second)
	}
	now := req.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	sig := ComputeDualSignature(req.Secret, req.PreviousSecret, now.Unix(), req.Payload)
	keyVersion := req.KeyVersion
	if keyVersion < 1 {
		keyVersion = 1
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(req.Payload))
	if err != nil {
		return 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	httpReq.Header.Set("User-Agent", "Linketic-Webhook/1.0")
	httpReq.Header.Set("X-Linketic-Event", eventName)
	httpReq.Header.Set("X-Linketic-Delivery", req.EventID.String())
	if req.AttemptID != uuid.Nil {
		httpReq.Header.Set("X-Linketic-Attempt", req.AttemptID.String())
	}
	httpReq.Header.Set("X-Linketic-Timestamp", strconv.FormatInt(now.Unix(), 10))
	httpReq.Header.Set("X-Linketic-Signature-Version", SignatureVersion)
	httpReq.Header.Set("X-Linketic-Key-Version", strconv.Itoa(keyVersion))
	httpReq.Header.Set("X-Linketic-Signature", sig)

	resp, err := client.Do(httpReq)
	if err != nil {
		return 0, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	return resp.StatusCode, nil
}
