package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSessionSyncCORSExactMatchOnly(t *testing.T) {
	mw := SessionSyncCORS([]string{"https://www.linketic.example", "https://app.linketic.example"})
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// 1. 允许 Origin 访问 /api/v1/auth/session 回写精确 Origin + Credentials + Vary
	r1 := httptest.NewRequest(http.MethodGet, "/api/v1/auth/session", nil)
	r1.Header.Set("Origin", "https://www.linketic.example")
	w1 := httptest.NewRecorder()
	handler.ServeHTTP(w1, r1)
	if w1.Header().Get("Access-Control-Allow-Origin") != "https://www.linketic.example" {
		t.Fatalf("应回写精确 Origin, 实际=%q", w1.Header().Get("Access-Control-Allow-Origin"))
	}
	if w1.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("应回写 Allow-Credentials: true")
	}
	if w1.Header().Get("Vary") != "Origin" {
		t.Fatalf("应设置 Vary: Origin, 实际=%q", w1.Header().Get("Vary"))
	}

	// 2. 非白名单 Origin 不回写 Allow-Origin / Allow-Credentials
	r2 := httptest.NewRequest(http.MethodGet, "/api/v1/auth/session", nil)
	r2.Header.Set("Origin", "https://evil.example")
	w2 := httptest.NewRecorder()
	handler.ServeHTTP(w2, r2)
	if w2.Header().Get("Access-Control-Allow-Origin") != "" || w2.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("非白名单 Origin 不得回写 CORS 头: %v", w2.Header())
	}

	// 3. 其他接口绝不回写 Allow-Credentials
	r3 := httptest.NewRequest(http.MethodGet, "/api/v1/me", nil)
	r3.Header.Set("Origin", "https://www.linketic.example")
	w3 := httptest.NewRecorder()
	handler.ServeHTTP(w3, r3)
	if w3.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("其他接口不得回写 Allow-Credentials")
	}

	// 4. OPTIONS 预检返回 204，且含完整跨子域认证方法与安全请求头
	r4 := httptest.NewRequest(http.MethodOptions, "/api/v1/auth/session", nil)
	r4.Header.Set("Origin", "https://app.linketic.example")
	w4 := httptest.NewRecorder()
	handler.ServeHTTP(w4, r4)
	if w4.Code != http.StatusNoContent || w4.Header().Get("Access-Control-Allow-Origin") != "https://app.linketic.example" {
		t.Fatalf("OPTIONS 预检响应异常: code=%d origin=%q", w4.Code, w4.Header().Get("Access-Control-Allow-Origin"))
	}
	if w4.Header().Get("Access-Control-Allow-Methods") != "GET, POST, HEAD, OPTIONS" {
		t.Fatalf("OPTIONS Allow-Methods 异常: %q", w4.Header().Get("Access-Control-Allow-Methods"))
	}
	if w4.Header().Get("Access-Control-Allow-Headers") != "Accept, Content-Type, X-CSRF-Token, Idempotency-Key" {
		t.Fatalf("OPTIONS Allow-Headers 异常: %q", w4.Header().Get("Access-Control-Allow-Headers"))
	}
}

func TestSessionSyncCORSOneTapEndpoints(t *testing.T) {
	const webOrigin = "https://www.linketic.example"
	const appOrigin = "https://app.linketic.example"
	allowed := []string{webOrigin, appOrigin}

	// 串联 SessionSyncCORS -> OriginCheck -> CSRF，验证安全校验链完整保留。
	chain := SessionSyncCORS(allowed)(
		OriginCheck(allowed)(
			CSRF(CSRFConfig{
				CookieNames:        []string{CustomerCSRFDevCookieName},
				SessionCookieNames: []string{CustomerSessionDevCookieName},
				ExemptPaths:        []string{"/api/v1/auth/bootstrap"},
				AllowBearerBypass:  true,
			})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			})),
		),
	)

	oneTapCases := []struct {
		method string
		path   string
		csrf   bool
	}{
		{method: http.MethodGet, path: "/api/v1/auth/session", csrf: false},
		{method: http.MethodHead, path: "/api/v1/auth/session", csrf: false},
		{method: http.MethodGet, path: "/api/v1/auth/bootstrap", csrf: false},
		{method: http.MethodPost, path: "/api/v1/auth/social/start", csrf: true},
		{method: http.MethodPost, path: "/api/v1/auth/google/credential", csrf: true},
	}

	for _, tc := range oneTapCases {
		// OPTIONS 预检
		optReq := httptest.NewRequest(http.MethodOptions, tc.path, nil)
		optReq.Header.Set("Origin", webOrigin)
		optRec := httptest.NewRecorder()
		chain.ServeHTTP(optRec, optReq)
		if optRec.Code != http.StatusNoContent {
			t.Fatalf("OPTIONS %s 应返回 204，实际 %d", tc.path, optRec.Code)
		}
		if optRec.Header().Get("Access-Control-Allow-Origin") != webOrigin {
			t.Fatalf("OPTIONS %s 应精确回写 WebOrigin，实际 %q", tc.path, optRec.Header().Get("Access-Control-Allow-Origin"))
		}
		if optRec.Header().Get("Access-Control-Allow-Credentials") != "true" {
			t.Fatalf("OPTIONS %s 应回写 Allow-Credentials: true", tc.path)
		}
		if optRec.Header().Get("Access-Control-Allow-Methods") != "GET, POST, HEAD, OPTIONS" {
			t.Fatalf("OPTIONS %s Allow-Methods 异常: %q", tc.path, optRec.Header().Get("Access-Control-Allow-Methods"))
		}
		if optRec.Header().Get("Access-Control-Allow-Headers") != "Accept, Content-Type, X-CSRF-Token, Idempotency-Key" {
			t.Fatalf("OPTIONS %s Allow-Headers 异常: %q", tc.path, optRec.Header().Get("Access-Control-Allow-Headers"))
		}
		if optRec.Header().Get("Vary") != "Origin" {
			t.Fatalf("OPTIONS %s 应设置 Vary: Origin，实际 %q", tc.path, optRec.Header().Get("Vary"))
		}

		// 实际请求（POST 携带匹配 CSRF Cookie 与 Header）
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Header.Set("Origin", webOrigin)
		if tc.csrf {
			req.AddCookie(&http.Cookie{Name: CustomerCSRFDevCookieName, Value: "csrf-ok-token"})
			req.Header.Set(CSRFHeaderName, "csrf-ok-token")
		}
		rec := httptest.NewRecorder()
		chain.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s 白名单请求应通过，实际 %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Access-Control-Allow-Origin") != webOrigin || rec.Header().Get("Access-Control-Allow-Credentials") != "true" {
			t.Fatalf("%s %s 应回写精确 Origin 与 Credentials: %v", tc.method, tc.path, rec.Header())
		}

		// 非白名单 Origin 严禁回写 Allow-Origin / Allow-Credentials
		for _, badOrigin := range []string{"https://evil.example", "null", "*"} {
			badReq := httptest.NewRequest(tc.method, tc.path, nil)
			badReq.Header.Set("Origin", badOrigin)
			badRec := httptest.NewRecorder()
			chain.ServeHTTP(badRec, badReq)
			if badRec.Header().Get("Access-Control-Allow-Origin") != "" || badRec.Header().Get("Access-Control-Allow-Credentials") != "" {
				t.Fatalf("%s %s 非法 Origin=%q 不得回写 CORS 头: %v", tc.method, tc.path, badOrigin, badRec.Header())
			}
			if tc.method == http.MethodPost && badRec.Code != http.StatusForbidden {
				t.Fatalf("%s %s 非法 Origin=%q 写请求应被 OriginCheck 拒绝，实际 %d", tc.method, tc.path, badOrigin, badRec.Code)
			}
		}
	}

	// POST 缺少 CSRF 时即使来自白名单 Origin 也必须被拒绝（保留 CSRF 保护）
	for _, p := range []string{"/api/v1/auth/social/start", "/api/v1/auth/google/credential"} {
		noCSRFReq := httptest.NewRequest(http.MethodPost, p, nil)
		noCSRFReq.Header.Set("Origin", webOrigin)
		noCSRFRec := httptest.NewRecorder()
		chain.ServeHTTP(noCSRFRec, noCSRFReq)
		if noCSRFRec.Code != http.StatusForbidden {
			t.Fatalf("POST %s 缺少 CSRF 应返回 403，实际 %d", p, noCSRFRec.Code)
		}
	}

	// 不在对应方法白名单内的请求不得回写 Credentials CORS 头
	for _, badMethodCase := range []struct{ method, path string }{
		{http.MethodPost, "/api/v1/auth/bootstrap"},
		{http.MethodGet, "/api/v1/auth/social/start"},
		{http.MethodGet, "/api/v1/auth/google/credential"},
		{http.MethodDelete, "/api/v1/auth/session"},
	} {
		req := httptest.NewRequest(badMethodCase.method, badMethodCase.path, nil)
		req.Header.Set("Origin", webOrigin)
		rec := httptest.NewRecorder()
		SessionSyncCORS(allowed)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusMethodNotAllowed)
		})).ServeHTTP(rec, req)
		if rec.Header().Get("Access-Control-Allow-Origin") != "" || rec.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Fatalf("%s %s 不应回写 CORS 头: %v", badMethodCase.method, badMethodCase.path, rec.Header())
		}
	}

	// 其他敏感接口严禁回写 Allow-Credentials
	for _, sensitivePath := range []string{"/api/v1/me", "/api/v1/workspaces"} {
		req := httptest.NewRequest(http.MethodGet, sensitivePath, nil)
		req.Header.Set("Origin", webOrigin)
		rec := httptest.NewRecorder()
		chain.ServeHTTP(rec, req)
		if rec.Header().Get("Access-Control-Allow-Credentials") != "" || rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("敏感路径 %s 不得回写 Credentials CORS 头: %v", sensitivePath, rec.Header())
		}
	}
}

func TestPublicReadCORSPromos(t *testing.T) {
	mw := PublicReadCORS([]string{"https://www.linketic.example", "https://app.linketic.example"})
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	for _, p := range []string{"/api/v1/promos", "/api/v1/promos/double-11"} {
		r := httptest.NewRequest(http.MethodGet, p, nil)
		r.Header.Set("Origin", "https://www.linketic.example")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "https://www.linketic.example" {
			t.Fatalf("路径 %s 应允许白名单 Origin，实际 %q", p, got)
		}
		if w.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Fatalf("公开只读路径 %s 严禁返回 Allow-Credentials", p)
		}

		rEvil := httptest.NewRequest(http.MethodGet, p, nil)
		rEvil.Header.Set("Origin", "https://evil.example")
		wEvil := httptest.NewRecorder()
		handler.ServeHTTP(wEvil, rEvil)
		if got := wEvil.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("路径 %s 非白名单 Origin 不应返回 CORS 头，实际 %q", p, got)
		}
	}
}
