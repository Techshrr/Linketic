package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestClientIPTrustBoundaryAndSecurityHeaders(t *testing.T) {
	// 1. 来自公网 IP 的请求绝不信任伪造代理头
	rPub := httptest.NewRequest(http.MethodGet, "/api/v1/tickets", nil)
	rPub.RemoteAddr = "198.51.100.22:54321"
	rPub.Header.Set("CF-Connecting-IP", "203.0.113.99")
	rPub.Header.Set("X-Real-IP", "203.0.113.88")
	rPub.Header.Set("X-Forwarded-For", "203.0.113.77")
	if got := ClientIP(rPub); got != "198.51.100.22" {
		t.Fatalf("公网直连不应信任伪造代理头，期望 198.51.100.22，实际 %q", got)
	}

	// 2. 未显式配置 TRUSTED_PROXY_CIDRS 时，即使来自回环反代也不采信 CF-Connecting-IP，但可信 X-Real-IP
	SetTrustedProxyCIDRs("")
	t.Cleanup(func() { SetTrustedProxyCIDRs("") })
	rNoCF := httptest.NewRequest(http.MethodGet, "/api/v1/tickets", nil)
	rNoCF.RemoteAddr = "127.0.0.1:40000"
	rNoCF.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rNoCF.Header.Set("X-Real-IP", "203.0.113.20")
	if got := ClientIP(rNoCF); got != "203.0.113.20" {
		t.Fatalf("未显式配置 TRUSTED_PROXY_CIDRS 时不应信任 CF-Connecting-IP，实际 %q", got)
	}

	// 2b. 显式配置 TRUSTED_PROXY_CIDRS 后优先采信 CF-Connecting-IP，且 XFF 从右向左跳过受信代理
	SetTrustedProxyCIDRs("127.0.0.1/32,10.0.0.0/8")
	rCF := httptest.NewRequest(http.MethodGet, "/api/v1/tickets", nil)
	rCF.RemoteAddr = "127.0.0.1:40000"
	rCF.Header.Set("CF-Connecting-IP", "203.0.113.10")
	rCF.Header.Set("X-Real-IP", "203.0.113.20")
	rCF.Header.Set("X-Forwarded-For", "203.0.113.30, 127.0.0.1")
	if got := ClientIP(rCF); got != "203.0.113.10" {
		t.Fatalf("显式信任代理后应优先解析 CF-Connecting-IP，实际 %q", got)
	}

	// 3. 来自 RFC1918 内网反代：过滤非法/注入值/IPv6 zone，XFF 从右向左跳过受信代理并防止左侧伪造
	rPriv := httptest.NewRequest(http.MethodGet, "/api/v1/tickets", nil)
	rPriv.RemoteAddr = "10.0.0.5:1234"
	rPriv.Header.Set("X-Real-IP", "not-an-ip\r\nEvil: 1")
	rPriv.Header.Set("X-Forwarded-For", "198.51.100.250, invalid, 2001:db8::42, 10.0.0.5")
	if got := ClientIP(rPriv); got != "2001:db8::42" {
		t.Fatalf("内网反代应从右向左跳过受信代理并提取首个非信任 IP，实际 %q", got)
	}

	// 4. SecurityHeaders 补齐 nosniff 与 Permissions-Policy
	handler := SecurityHeaders(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/livez", nil))
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("缺少 X-Content-Type-Options: nosniff，实际 %q", got)
	}
	if got := rec.Header().Get("Permissions-Policy"); got != "camera=(), microphone=(), geolocation=()" {
		t.Fatalf("Permissions-Policy 不符: %q", got)
	}
}
