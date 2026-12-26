package httpapi

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// ClientIP 安全提取客户端 IP 地址。
// 仅当 RemoteAddr 属于受信任的本机回环（127.0.0.1 / ::1）或 RFC1918 私网（反代内网）时，
// 才解析 CF-Connecting-IP / X-Real-IP / X-Forwarded-For 中的首个合法 IP；
// 其他来源直接取 RemoteAddr 主机地址，防止外部伪造代理头绕过限流或污染审计 IP。
func ClientIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	remoteAddr, hasRemote := parseIPToken(remoteHost(r.RemoteAddr))
	if hasRemote && isTrustedProxyIP(remoteAddr) {
		for _, hdr := range []string{"CF-Connecting-IP", "X-Real-IP"} {
			if ip, ok := parseIPToken(r.Header.Get(hdr)); ok {
				return ip.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			for _, part := range strings.Split(xff, ",") {
				if ip, ok := parseIPToken(part); ok {
					return ip.String()
				}
			}
		}
	}
	if hasRemote {
		return remoteAddr.String()
	}
	return ""
}

func remoteHost(remoteAddr string) string {
	raw := strings.TrimSpace(remoteAddr)
	if raw == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(raw); err == nil && host != "" {
		return host
	}
	return raw
}

func parseIPToken(raw string) (netip.Addr, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 64 || strings.ContainsAny(s, "\r\n\t %") {
		return netip.Addr{}, false
	}
	addr, err := netip.ParseAddr(s)
	if err != nil || addr.Zone() != "" {
		return netip.Addr{}, false
	}
	addr = addr.Unmap()
	if !addr.IsValid() {
		return netip.Addr{}, false
	}
	return addr, true
}

func isTrustedProxyIP(addr netip.Addr) bool {
	return addr.IsLoopback() || addr.IsPrivate()
}
