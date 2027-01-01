package httpapi

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
)

var trustedProxyPrefixes atomic.Pointer[[]netip.Prefix]

// SetTrustedProxyCIDRs 配置显式受信任反向代理 CIDR 列表（来自 TRUSTED_PROXY_CIDRS，逗号分隔）。
// 仅当 RemoteAddr 命中显式配置的 CIDR 时才采信 CF-Connecting-IP。
func SetTrustedProxyCIDRs(csv string) {
	raw := strings.TrimSpace(csv)
	if raw == "" {
		trustedProxyPrefixes.Store(nil)
		return
	}
	var out []netip.Prefix
	for _, part := range strings.Split(raw, ",") {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		if p, err := netip.ParsePrefix(tok); err == nil {
			out = append(out, p.Masked())
			continue
		}
		if addr, err := netip.ParseAddr(tok); err == nil {
			addr = addr.Unmap()
			if addr.IsValid() && addr.Zone() == "" {
				bits := 32
				if addr.Is6() {
					bits = 128
				}
				out = append(out, netip.PrefixFrom(addr, bits))
			}
		}
	}
	if len(out) == 0 {
		trustedProxyPrefixes.Store(nil)
		return
	}
	trustedProxyPrefixes.Store(&out)
}

func matchesExplicitTrustedProxy(addr netip.Addr) (matched bool, configured bool) {
	ptr := trustedProxyPrefixes.Load()
	if ptr == nil || len(*ptr) == 0 {
		return false, false
	}
	for _, p := range *ptr {
		if p.Contains(addr) {
			return true, true
		}
	}
	return false, true
}

// ClientIP 安全提取客户端 IP 地址。
// 1. 仅在显式配置的 TRUSTED_PROXY_CIDRS 命中 RemoteAddr 时才采信 CF-Connecting-IP；
// 2. X-Real-IP / X-Forwarded-For 仅在 RemoteAddr 属于显式配置 CIDR（未配置时为本机回环或 RFC1918 私网）时才解析；
// 3. X-Forwarded-For 从右向左跳过受信代理，取首个非受信合法 IP，防客户端左侧伪造。
func ClientIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	remoteAddr, hasRemote := parseIPToken(remoteHost(r.RemoteAddr))
	if !hasRemote {
		return ""
	}
	explicitOK, hasExplicit := matchesExplicitTrustedProxy(remoteAddr)
	if explicitOK {
		if ip, ok := parseIPToken(r.Header.Get("CF-Connecting-IP")); ok {
			return ip.String()
		}
	}
	trusted := explicitOK
	if !hasExplicit {
		trusted = isLocalOrPrivateIP(remoteAddr)
	}
	if trusted {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			var fallback netip.Addr
			for i := len(parts) - 1; i >= 0; i-- {
				ip, ok := parseIPToken(parts[i])
				if !ok {
					continue
				}
				if !fallback.IsValid() {
					fallback = ip
				}
				hopTrusted := false
				if hasExplicit {
					hopTrusted, _ = matchesExplicitTrustedProxy(ip)
				} else {
					hopTrusted = isLocalOrPrivateIP(ip)
				}
				if !hopTrusted {
					return ip.String()
				}
			}
			if fallback.IsValid() {
				return fallback.String()
			}
		}
		if ip, ok := parseIPToken(r.Header.Get("X-Real-IP")); ok {
			return ip.String()
		}
	}
	return remoteAddr.String()
}

// IsTrustedProxyRequest 判断请求来源 RemoteAddr 是否属于受信任反代（用于决定是否采信代理注入的 Geo/IP 头）。
func IsTrustedProxyRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	remoteAddr, hasRemote := parseIPToken(remoteHost(r.RemoteAddr))
	if !hasRemote {
		return false
	}
	explicitOK, hasExplicit := matchesExplicitTrustedProxy(remoteAddr)
	if hasExplicit {
		return explicitOK
	}
	return isLocalOrPrivateIP(remoteAddr)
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

func isLocalOrPrivateIP(addr netip.Addr) bool {
	return addr.IsLoopback() || addr.IsPrivate()
}
