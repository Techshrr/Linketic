package analytics

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/linketic/linketic/internal/httpapi"
)

func TestExtractClientIPReusesHTTPAPIRightToLeft(t *testing.T) {
	httpapi.SetTrustedProxyCIDRs("10.0.0.0/8")
	t.Cleanup(func() { httpapi.SetTrustedProxyCIDRs("") })

	r := httptest.NewRequest(http.MethodGet, "http://s.gojet.test/abc", nil)
	r.RemoteAddr = "10.0.0.1:443"
	r.Header.Set("X-Forwarded-For", "198.51.100.250, 203.0.113.42, 10.0.0.2")
	if got := extractClientIP(r); got != "203.0.113.42" {
		t.Fatalf("analytics 应复用 httpapi.ClientIP 从右向左解析而非取左侧伪造 IP，期望 203.0.113.42，实际 %q", got)
	}
}
