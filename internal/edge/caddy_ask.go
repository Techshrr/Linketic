package edge

import (
	"net"
	"net/http"
	"strings"
)

// HandleCaddyAsk 响应 Caddy On-Demand TLS 的 GET /_internal/caddy/ask?domain=<host>。
// 严格仅允许回环地址或配置在 CADDY_ASK_ALLOWED_CIDRS 中的受控内网来源；
// 仅当域名在本区域已验证（state IN ('verified','issuing','active')）且所属工作空间处于 active 状态时返回 200。
func (s *Service) HandleCaddyAsk(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !isAllowedCaddyAskSource(r.RemoteAddr, s.Config.CaddyAskAllowedCIDRs) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	rawDomain := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(r.URL.Query().Get("domain")), "."))
	if rawDomain == "" || len(rawDomain) > 253 || strings.ContainsAny(rawDomain, "/\\?# \r\n\t") {
		w.WriteHeader(http.StatusForbidden)
		return
	}

	var allowed bool
	err := s.Pool.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1
			FROM domains d
			JOIN workspaces w ON w.id = d.workspace_id
			WHERE d.hostname = $1
			  AND d.region = $2
			  AND d.state IN ('verified', 'issuing', 'active')
			  AND w.state = 'active'
		)
	`, rawDomain, s.Config.Region).Scan(&allowed)
	if err != nil || !allowed {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func isAllowedCaddyAskSource(remoteAddr, allowedCIDRsCSV string) bool {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	for _, raw := range strings.Split(allowedCIDRsCSV, ",") {
		entry := strings.TrimSpace(raw)
		if entry == "" {
			continue
		}
		if _, cidr, err := net.ParseCIDR(entry); err == nil {
			if cidr.Contains(ip) {
				return true
			}
			continue
		}
		if allowedIP := net.ParseIP(entry); allowedIP != nil && allowedIP.Equal(ip) {
			return true
		}
	}
	return false
}
