package resources

import (
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// 短码规范与 URL 安全校验（见 docs/09-links.md 与 docs/15-edge.md）。

var (
	slugPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,127}$`)
	reservedSlugs = map[string]struct{}{
		"admin": {}, "api": {}, "login": {}, "register": {},
		"abuse": {}, "robots": {}, "status": {}, "help": {},
		"auth": {}, "assets": {}, "support": {}, "billing": {},
		"logout": {}, "_lk": {}, "health": {}, "livez": {}, "readyz": {},
	}
)

// 无歧义小写字母与数字（剔除 0/o/1/l/i）。
const slugAlphabet = "23456789abcdefghjkmnpqrstuvwxyz"

// NormalizeAndValidateSlug 规范化短码为小写并校验规则与保留词。
func NormalizeAndValidateSlug(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return "", errors.New("短码不能为空")
	}
	if strings.ContainsAny(s, "/\\?#\r\n\t %") {
		return "", errors.New("短码只能包含小写字母、数字、下划线和连字符")
	}
	if !slugPattern.MatchString(s) {
		return "", errors.New("短码需为 2–128 位，以字母或数字开头，仅允许小写字母、数字、下划线和连字符")
	}
	if _, reserved := reservedSlugs[s]; reserved {
		return "", fmt.Errorf("短码 %q 为系统保留词，请更换其他别名", s)
	}
	return s, nil
}

// GenerateRandomSlug 生成 8 位安全随机无歧义短码。
func GenerateRandomSlug() (string, error) {
	const length = 8
	buf := make([]byte, length)
	max := big.NewInt(int64(len(slugAlphabet)))
	for i := 0; i < length; i++ {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", fmt.Errorf("生成随机短码失败: %w", err)
		}
		buf[i] = slugAlphabet[n.Int64()]
	}
	return string(buf), nil
}

// ValidateTargetURL 校验目标网址安全性：仅允许 http/https，禁止用户信息段、控制字符、危险内网地址与循环短链。
func ValidateTargetURL(raw string, blockedHosts []string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("目标网址不能为空")
	}
	if len(trimmed) > 4096 {
		return "", errors.New("目标网址长度不能超过 4096 字符")
	}
	if strings.ContainsAny(trimmed, "\r\n\t ") {
		return "", errors.New("目标网址不能包含空白或控制字符")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.New("目标网址格式无效")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("目标网址仅支持 http:// 或 https:// 协议")
	}
	if u.User != nil {
		return "", errors.New("目标网址不允许包含用户名或密码信息")
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return "", errors.New("目标网址缺少有效主机名")
	}
	// 防止循环指向自身平台短域
	for _, bh := range blockedHosts {
		bh = strings.ToLower(strings.TrimSpace(bh))
		if bh != "" && (host == bh || strings.HasSuffix(host, "."+bh)) {
			return "", errors.New("目标网址不能循环指向本平台短链域名")
		}
	}
	// 禁止回环、本机元数据、未指定及常见内网主机名/IP
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		host == "metadata.google.internal" || strings.HasSuffix(host, ".internal") {
		return "", errors.New("目标网址不允许指向内网或本机地址")
	}
	if ip := net.ParseIP(host); ip != nil {
		if isPrivateOrUnsafeIP(ip) {
			return "", errors.New("目标网址不允许指向私有、回环或保留 IP 地址")
		}
	}
	return u.String(), nil
}

func isPrivateOrUnsafeIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	// IPv4-mapped IPv6 归一化检查
	if v4 := ip.To4(); v4 != nil {
		// 100.64.0.0/10 (CGNAT)
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
			return true
		}
		// 169.254.0.0/16 云元数据
		if v4[0] == 169 && v4[1] == 254 {
			return true
		}
	}
	return false
}

// EffectiveStatusInput 为计算 effective_status 所需的服务端状态字段。
type EffectiveStatusInput struct {
	DomainState string
	State       string
	Review      string
	ActiveFrom  *time.Time
	ExpiresAt   *time.Time
	MaxClicks   *int64
	UsedCount   int64
	ConsumedAt  *time.Time
	HasPassword bool
	Now         time.Time
}

// ComputeEffectiveStatus 按 docs/09-links.md 优先级派生资源对访客的有效状态。
func ComputeEffectiveStatus(in EffectiveStatusInput) string {
	now := in.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if in.DomainState != "" && in.DomainState != "active" {
		return "domain_unavailable"
	}
	if in.Review == "blocked" {
		return "blocked"
	}
	if in.State == "deleted" {
		return "deleted"
	}
	if in.Review == "pending" {
		return "pending_review"
	}
	if in.Review == "error" {
		return "review_error"
	}
	if in.State == "paused" || in.State == "draft" {
		return "paused"
	}
	if in.ActiveFrom != nil && now.Before(*in.ActiveFrom) {
		return "scheduled"
	}
	if in.ExpiresAt != nil && !now.Before(*in.ExpiresAt) {
		return "expired"
	}
	if in.ConsumedAt != nil || (in.MaxClicks != nil && in.UsedCount >= *in.MaxClicks) {
		return "exhausted"
	}
	if in.HasPassword {
		return "password_required"
	}
	return "active"
}
