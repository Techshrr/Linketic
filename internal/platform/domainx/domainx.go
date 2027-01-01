package domainx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/publicsuffix"
)

var (
	// ErrUnsafeEndpoint 表示目标地址被 SSRF 安全策略拦截。
	ErrUnsafeEndpoint = errors.New("unsafe_endpoint")
	// emailBasicRe 提供轻量严格的邮箱格式校验。
	emailBasicRe = regexp.MustCompile(`^[A-Za-z0-9.!#$%&'*+/=?^_` + "`" + `{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$`)
)

// NormalizeHost 清洗主机名为小写无尾点形式；若为 IP、空串或非法字符返回空串。
func NormalizeHost(raw string) string {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	if h == "" || strings.ContainsAny(h, "/\\?# \t\r\n@:") {
		return ""
	}
	return h
}

// IsLocalOrTestHost 判断主机名是否为本机回环、localhost、*.localhost、裸 test、*.test、127.1 简写 IPv4、0.0.0.0 或 ::1。
func IsLocalOrTestHost(raw string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	if h == "" {
		return false
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") || h == "test" || strings.HasSuffix(h, ".test") {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		a := ip.Unmap()
		return a.IsLoopback() || a.IsUnspecified()
	}
	// 拦截 inet_aton 风格的简写回环/未指定地址（如 127.1、127.0.1、0、0.0）
	if isShorthandLoopbackOrUnspecifiedIPv4(h) {
		return true
	}
	return false
}

func isShorthandLoopbackOrUnspecifiedIPv4(h string) bool {
	parts := strings.Split(h, ".")
	if len(parts) == 0 || len(parts) > 3 {
		return false
	}
	vals := make([]uint64, len(parts))
	for i, p := range parts {
		if p == "" {
			return false
		}
		for _, ch := range p {
			if ch < '0' || ch > '9' {
				return false
			}
		}
		var v uint64
		for _, ch := range p {
			v = v*10 + uint64(ch-'0')
			if v > 0xffffffff {
				return false
			}
		}
		vals[i] = v
	}
	if len(vals) == 1 {
		// 如 "0" 或 "2130706433"
		v := vals[0]
		return v == 0 || (v>>24) == 127
	}
	// 2 段或 3 段：首段为 127 且末段在剩余位宽内；或全 0
	allZero := true
	for _, v := range vals {
		if v != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return true
	}
	return vals[0] == 127
}

// NormalizeOriginHostname 提取 Origin URL 中的规范域名（排除空串、IP、localhost、*.localhost 与无点主机）。
func NormalizeOriginHostname(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || net.ParseIP(host) != nil || !strings.Contains(host, ".") {
		return ""
	}
	return host
}

// RegistrableDomain 使用 Mozilla Public Suffix List (golang.org/x/net/publicsuffix) 解析可注册根域（eTLD+1）。
// 严格拒绝：空串、IP、localhost、*.localhost、无点主机以及输入本身等于公共后缀（如 com.cn、ac.cn、co.uk、co.kr）。
func RegistrableDomain(host string) string {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	h = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") || net.ParseIP(h) != nil || !strings.Contains(h, ".") {
		return ""
	}
	if strings.ContainsAny(h, "/\\?# \t\r\n@:") {
		return ""
	}
	for _, label := range strings.Split(h, ".") {
		if label == "" || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return ""
		}
	}
	eTLD, _ := publicsuffix.PublicSuffix(h)
	if eTLD == "" || h == eTLD {
		return ""
	}
	root, err := publicsuffix.EffectiveTLDPlusOne(h)
	if err != nil || root == "" || root == eTLD {
		return ""
	}
	return strings.ToLower(root)
}

// StripDefaultPort 规范化 http/https Origin，移除 :80（http）与 :443（https）默认端口及尾部斜杠。
func StripDefaultPort(raw string) string {
	s := strings.TrimRight(strings.ToLower(strings.TrimSpace(raw)), "/")
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return s
	}
	scheme := strings.ToLower(u.Scheme)
	port := u.Port()
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") || port == "" {
		u.Host = host
	} else {
		u.Host = host + ":" + port
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/")
}

// IsValidEmail 校验基础邮箱地址合法性（拒绝换行、空白、无点域名、local-part > 64、首尾点号及连续点号）。
func IsValidEmail(addr string) bool {
	s := strings.TrimSpace(addr)
	if len(s) < 5 || len(s) > 254 || strings.ContainsAny(s, " \t\r\n") {
		return false
	}
	at := strings.LastIndexByte(s, '@')
	if at <= 0 || at > 64 || at >= len(s)-1 {
		return false
	}
	local := s[:at]
	if strings.HasPrefix(local, ".") || strings.HasSuffix(local, ".") || strings.Contains(local, "..") {
		return false
	}
	return emailBasicRe.MatchString(s)
}

var unsafeExtraPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // CGNAT，包含阿里云元数据 100.100.100.200
	netip.MustParsePrefix("198.18.0.0/15"), // 基准测试保留网段
	netip.MustParsePrefix("240.0.0.0/4"),   // 保留网段（含受限广播 255.255.255.255）
	netip.MustParsePrefix("64:ff9b::/96"),  // IPv4/IPv6 NAT64 转换前缀
}

// IsPrivateOrUnsafeIP 判断 IP 是否属于无效、回环、私网、链路本地（含云元数据 169.254.169.254）、CGNAT（含阿里云元数据 100.100.100.200）、保留、组播、NAT64 或未指定地址。
func IsPrivateOrUnsafeIP(addr netip.Addr) bool {
	a := addr.Unmap()
	if !a.IsValid() ||
		a.IsLoopback() ||
		a.IsPrivate() ||
		a.IsLinkLocalUnicast() ||
		a.IsLinkLocalMulticast() ||
		a.IsMulticast() ||
		a.IsUnspecified() {
		return true
	}
	for _, p := range unsafeExtraPrefixes {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// ValidateExternalURL 严格校验外部 HTTP(S) 端点 URL 防止 SSRF。
func ValidateExternalURL(ctx context.Context, raw string, allowHTTP bool, fieldLabel string) (*url.URL, error) {
	if fieldLabel == "" {
		fieldLabel = "目标地址"
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("%s不能为空", fieldLabel)
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("%s URL 格式无效", fieldLabel)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%s URL 不允许包含认证信息", fieldLabel)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && !(allowHTTP && scheme == "http") {
		return nil, fmt.Errorf("%s URL 必须使用 https:// 协议", fieldLabel)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("%w: 安全策略拒绝访问本机或内网%s", ErrUnsafeEndpoint, fieldLabel)
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if IsPrivateOrUnsafeIP(ip) {
			return nil, fmt.Errorf("%w: 安全策略拒绝访问私网、回环或云元数据 IP", ErrUnsafeEndpoint)
		}
		return u, nil
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addrs) == 0 {
		return nil, fmt.Errorf("无法解析%s域名，请检查网络或域名配置", fieldLabel)
	}
	for _, a := range addrs {
		ip, ok := netip.AddrFromSlice(a.IP)
		if !ok || IsPrivateOrUnsafeIP(ip) {
			return nil, fmt.Errorf("%w: %s域名解析到受保护的内网或元数据地址，已拒绝访问", ErrUnsafeEndpoint, fieldLabel)
		}
	}
	return u, nil
}

// ValidateExternalHost 校验纯主机名（如 SMTP 服务器）在生产下不指向本机/私网/云元数据 IP。
func ValidateExternalHost(ctx context.Context, rawHost, fieldLabel string) error {
	if fieldLabel == "" {
		fieldLabel = "服务器主机"
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(rawHost), "."))
	if host == "" {
		return nil
	}
	if strings.ContainsAny(host, "/\\?# \t\r\n@") {
		return fmt.Errorf("%s格式无效", fieldLabel)
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("%w: 安全策略拒绝连接本机或内网%s", ErrUnsafeEndpoint, fieldLabel)
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if IsPrivateOrUnsafeIP(ip) {
			return fmt.Errorf("%w: 安全策略拒绝连接私网、回环或云元数据 IP", ErrUnsafeEndpoint)
		}
		return nil
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addrs) == 0 {
		return fmt.Errorf("无法解析%s域名，请检查网络或域名配置", fieldLabel)
	}
	for _, a := range addrs {
		ip, ok := netip.AddrFromSlice(a.IP)
		if !ok || IsPrivateOrUnsafeIP(ip) {
			return fmt.Errorf("%w: %s域名解析到受保护的内网或元数据地址，已拒绝访问", ErrUnsafeEndpoint, fieldLabel)
		}
	}
	return nil
}

// NewSSRFSafeDialer 返回带 Control 钩子的 net.Dialer，在真实建立 TCP 连接前按最终目标 IP 拦截私网/回环/元数据地址，
// 彻底杜绝 DNS Rebinding（TOCTOU）绕过。
func NewSSRFSafeDialer(timeout time.Duration, allowTestAddrs map[string]bool) *net.Dialer {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return fmt.Errorf("%w: 无效连接目标 %s", ErrUnsafeEndpoint, address)
			}
			host = strings.TrimPrefix(strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), "]"), "[")
			if allowTestAddrs != nil && (allowTestAddrs[strings.ToLower(address)] || allowTestAddrs[host]) {
				return nil
			}
			ip, err := netip.ParseAddr(host)
			if err != nil || IsPrivateOrUnsafeIP(ip) {
				return fmt.Errorf("%w: 已拦截向私网/回环/元数据地址 %s 建立连接", ErrUnsafeEndpoint, host)
			}
			return nil
		},
	}
}

// NewSSRFSafeHTTPClient 为 HTTP 客户端注入防 DNS 重绑定的 Dialer（保留原 Transport 的其余连接池/TLS 设置）。
func NewSSRFSafeHTTPClient(base *http.Client, timeout time.Duration, allowTestHosts map[string]bool) *http.Client {
	var c http.Client
	if base != nil {
		c = *base
	}
	if c.Timeout <= 0 {
		c.Timeout = timeout
	}
	allowAddrs := make(map[string]bool, len(allowTestHosts))
	for h, ok := range allowTestHosts {
		if ok {
			hl := strings.ToLower(strings.TrimSpace(h))
			allowAddrs[hl] = true
			if host, _, err := net.SplitHostPort(hl); err == nil {
				allowAddrs[strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")] = true
			}
		}
	}
	dialer := NewSSRFSafeDialer(15*time.Second, allowAddrs)
	switch tr := c.Transport.(type) {
	case nil:
		def := http.DefaultTransport.(*http.Transport).Clone()
		def.DialContext = dialer.DialContext
		c.Transport = def
	case *http.Transport:
		cloned := tr.Clone()
		cloned.DialContext = dialer.DialContext
		c.Transport = cloned
	default:
		// 保留单元测试注入的自定义 RoundTripper
	}
	return &c
}
