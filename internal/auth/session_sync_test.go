package auth

import (
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestSharedHintCookieDomain(t *testing.T) {
	cases := []struct {
		name      string
		webOrigin string
		appOrigin string
		want      string
	}{
		{
			name:      "standard subdomain",
			webOrigin: "https://www.example.com",
			appOrigin: "https://app.example.com",
			want:      ".example.com",
		},
		{
			name:      "deep subdomains share registrable domain",
			webOrigin: "https://www.cn.example.com:8443",
			appOrigin: "https://app.example.com",
			want:      ".example.com",
		},
		{
			name:      "multi-part suffix com.cn",
			webOrigin: "https://www.example.com.cn",
			appOrigin: "https://app.example.com.cn",
			want:      ".example.com.cn",
		},
		{
			name:      "multi-part suffix net.cn",
			webOrigin: "https://www.example.net.cn",
			appOrigin: "https://app.example.net.cn",
			want:      ".example.net.cn",
		},
		{
			name:      "multi-part suffix org.cn",
			webOrigin: "https://www.example.org.cn",
			appOrigin: "https://app.example.org.cn",
			want:      ".example.org.cn",
		},
		{
			name:      "multi-part suffix gov.cn",
			webOrigin: "https://www.example.gov.cn",
			appOrigin: "https://app.example.gov.cn",
			want:      ".example.gov.cn",
		},
		{
			name:      "multi-part suffix co.uk",
			webOrigin: "https://www.example.co.uk",
			appOrigin: "https://app.example.co.uk",
			want:      ".example.co.uk",
		},
		{
			name:      "multi-part suffix org.uk",
			webOrigin: "https://www.example.org.uk",
			appOrigin: "https://app.example.org.uk",
			want:      ".example.org.uk",
		},
		{
			name:      "multi-part suffix com.hk",
			webOrigin: "https://www.example.com.hk",
			appOrigin: "https://app.example.com.hk",
			want:      ".example.com.hk",
		},
		{
			name:      "multi-part suffix com.tw",
			webOrigin: "https://www.example.com.tw",
			appOrigin: "https://app.example.com.tw",
			want:      ".example.com.tw",
		},
		{
			name:      "different domains under com.cn rejected",
			webOrigin: "https://alpha.com.cn",
			appOrigin: "https://beta.com.cn",
			want:      "",
		},
		{
			name:      "different domains under co.uk rejected",
			webOrigin: "https://alpha.co.uk",
			appOrigin: "https://beta.co.uk",
			want:      "",
		},
		{
			name:      "localhost rejected",
			webOrigin: "http://localhost:4321",
			appOrigin: "http://localhost:5173",
			want:      "",
		},
		{
			name:      "ipv4 rejected",
			webOrigin: "http://127.0.0.1:4321",
			appOrigin: "http://127.0.0.1:5173",
			want:      "",
		},
		{
			name:      "ipv6 rejected",
			webOrigin: "http://[::1]:4321",
			appOrigin: "http://[::1]:5173",
			want:      "",
		},
		{
			name:      "single label host rejected",
			webOrigin: "http://web",
			appOrigin: "http://app",
			want:      "",
		},
		{
			name:      "mismatched domains rejected",
			webOrigin: "https://www.alpha.example",
			appOrigin: "https://app.beta.example",
			want:      "",
		},
		{
			name:      "identical host returns empty",
			webOrigin: "https://portal.example.com",
			appOrigin: "https://portal.example.com",
			want:      "",
		},
		{
			name:      "invalid or empty origin returns empty",
			webOrigin: "",
			appOrigin: "://bad-url",
			want:      "",
		},
		{
			name:      "trailing dot normalized",
			webOrigin: "https://WWW.Example.COM.",
			appOrigin: "https://APP.Example.COM.",
			want:      ".example.com",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := &Service{
				Config: config.Config{
					WebOrigin: tc.webOrigin,
					AppOrigin: tc.appOrigin,
				},
			}
			if got := svc.sharedHintCookieDomain(); got != tc.want {
				t.Fatalf("sharedHintCookieDomain(%q, %q) = %q, want %q", tc.webOrigin, tc.appOrigin, got, tc.want)
			}
		})
	}
}

func findCookie(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func TestSetAuthHintCookieAndSessionHelpers(t *testing.T) {
	svc := &Service{
		Config: config.Config{
			WebOrigin:    "https://www.example.com",
			AppOrigin:    "https://app.example.com",
			CookieSecure: true,
		},
	}

	// 1. setAuthHintCookie(true)
	recOn := httptest.NewRecorder()
	svc.setAuthHintCookie(recOn, true)
	cOn := findCookie(recOn.Result().Cookies(), authHintCookieName)
	if cOn == nil {
		t.Fatalf("未设置 %s Cookie", authHintCookieName)
	}
	if cOn.Value != "1" || cOn.Path != "/" || cOn.Domain != "example.com" || cOn.MaxAge != 30*24*3600 || cOn.HttpOnly || !cOn.Secure || cOn.SameSite != http.SameSiteLaxMode {
		t.Fatalf("已登录提示 Cookie 属性异常: %+v", cOn)
	}
	// RFC 6265：Go net/http 序列化 Domain=.example.com 时会规范化去除前导点输出 Domain=example.com（浏览器对所有子域等效发送）
	if !strings.Contains(recOn.Header().Get("Set-Cookie"), "Domain=example.com") {
		t.Fatalf("Set-Cookie 响应头应包含 Domain=example.com，实际: %q", recOn.Header().Get("Set-Cookie"))
	}

	// 2. setAuthHintCookie(false)
	recOff := httptest.NewRecorder()
	svc.setAuthHintCookie(recOff, false)
	cOff := findCookie(recOff.Result().Cookies(), authHintCookieName)
	if cOff == nil {
		t.Fatalf("未清除 %s Cookie", authHintCookieName)
	}
	if cOff.Value != "" || cOff.Path != "/" || cOff.Domain != "example.com" || cOff.MaxAge != -1 || cOff.HttpOnly || !cOff.Secure || cOff.SameSite != http.SameSiteLaxMode {
		t.Fatalf("未登录清除提示 Cookie 属性异常: %+v", cOff)
	}

	// 3. setCustomerSessionCookie 与 clearCustomerSessionCookie 同步维护两个 Cookie
	recSet := httptest.NewRecorder()
	svc.setCustomerSessionCookie(recSet, "raw-session-token", 3600)
	if sc := findCookie(recSet.Result().Cookies(), svc.sessionCookieName()); sc == nil || !sc.HttpOnly || sc.Value != "raw-session-token" {
		t.Fatalf("session Cookie 未正确设置: %+v", sc)
	}
	if hc := findCookie(recSet.Result().Cookies(), authHintCookieName); hc == nil || hc.Value != "1" || hc.HttpOnly {
		t.Fatalf("提示 Cookie 未随 session Cookie 同步设置: %+v", hc)
	}

	recClear := httptest.NewRecorder()
	svc.clearCustomerSessionCookie(recClear)
	if sc := findCookie(recClear.Result().Cookies(), svc.sessionCookieName()); sc == nil || sc.MaxAge != -1 || sc.Value != "" {
		t.Fatalf("session Cookie 未正确清除: %+v", sc)
	}
	if hc := findCookie(recClear.Result().Cookies(), authHintCookieName); hc == nil || hc.MaxAge != -1 || hc.Value != "" {
		t.Fatalf("提示 Cookie 未随 session Cookie 同步清除: %+v", hc)
	}

	// 4. 开发环境 localhost 不写 Domain 且 Secure=false
	devSvc := &Service{
		Config: config.Config{
			WebOrigin:    "http://localhost:4321",
			AppOrigin:    "http://localhost:5173",
			CookieSecure: false,
		},
	}
	recDev := httptest.NewRecorder()
	devSvc.setAuthHintCookie(recDev, true)
	cDev := findCookie(recDev.Result().Cookies(), authHintCookieName)
	if cDev == nil || cDev.Domain != "" || cDev.Secure || cDev.HttpOnly {
		t.Fatalf("开发环境提示 Cookie 属性异常: %+v", cDev)
	}
}

func TestNoHardcodedLinketicDomainInHintCookieHelpers(t *testing.T) {
	src, err := os.ReadFile("service.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "service.go", src, 0)
	if err != nil {
		t.Fatal(err)
	}
	targets := map[string]bool{
		"normalizeOriginHostname":    true,
		"registrableDomain":          true,
		"sharedHintCookieDomain":     true,
		"setAuthHintCookie":          true,
		"setCustomerSessionCookie":   true,
		"clearCustomerSessionCookie": true,
	}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || !targets[fn.Name.Name] {
			continue
		}
		start := fset.Position(fn.Pos()).Offset
		end := fset.Position(fn.End()).Offset
		body := strings.ToLower(string(src[start:end]))
		if strings.Contains(body, "linketic.com") {
			t.Fatalf("函数 %s 不应硬编码 linketic.com", fn.Name.Name)
		}
	}
}
