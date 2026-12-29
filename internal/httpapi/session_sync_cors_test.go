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

	// 4. OPTIONS 预检返回 204
	r4 := httptest.NewRequest(http.MethodOptions, "/api/v1/auth/session", nil)
	r4.Header.Set("Origin", "https://app.linketic.example")
	w4 := httptest.NewRecorder()
	handler.ServeHTTP(w4, r4)
	if w4.Code != http.StatusNoContent || w4.Header().Get("Access-Control-Allow-Origin") != "https://app.linketic.example" {
		t.Fatalf("OPTIONS 预检响应异常: code=%d origin=%q", w4.Code, w4.Header().Get("Access-Control-Allow-Origin"))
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
