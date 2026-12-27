package httpx

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRequestIDAndProblemDetails(t *testing.T) {
	h := RequestIDMiddleware(NoStoreMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		WriteProblem(w, r, http.StatusConflict, "slug_taken", "短码已被占用", "请更换其他短码后重试", map[string]string{"slug": "已被其他链接使用"})
	})))

	req := httptest.NewRequest(http.MethodPost, "/api/v1/test", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("期望 409，实际 %d", rec.Code)
	}
	if rec.Header().Get("X-Request-Id") == "" {
		t.Fatal("缺少 X-Request-Id 响应头")
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("缺少 Cache-Control: no-store")
	}
	var p Problem
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("解析 Problem JSON 失败: %v", err)
	}
	if p.Code != "slug_taken" || p.RequestID != rec.Header().Get("X-Request-Id") || p.Errors["slug"] == "" {
		t.Fatalf("Problem 内容不符: %+v", p)
	}
}

func TestP1_2_ResolveErrorBaseURLAndNoTestDomainLeak(t *testing.T) {
	if got := ResolveErrorBaseURL("https://errors.custom.example/", "https://www.linketic.com"); got != "https://errors.custom.example" {
		t.Fatalf("显式 ERROR_BASE_URL 应优先，实际=%q", got)
	}
	if got := ResolveErrorBaseURL("", "https://www.linketic.com/"); got != "https://www.linketic.com/help#errors" {
		t.Fatalf("未设 ERROR_BASE_URL 时应按 WEB_ORIGIN 派生，实际=%q", got)
	}
	if got := ResolveErrorBaseURL("", ""); got != "" {
		t.Fatalf("两者皆空应返回空，实际=%q", got)
	}

	prev := configuredErrorBaseURL.Load()
	t.Cleanup(func() {
		if s, ok := prev.(string); ok {
			configuredErrorBaseURL.Store(s)
		} else {
			configuredErrorBaseURL.Store("")
		}
	})
	SetErrorBaseURL(ResolveErrorBaseURL("", "https://www.linketic.com"))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	WriteProblem(rec, req, http.StatusUnauthorized, "invalid_credentials", "邮箱或密码不正确", "邮箱或密码不正确。", nil)
	var p Problem
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("解析 Problem JSON 失败: %v", err)
	}
	if p.Type != "https://www.linketic.com/help#errors/invalid_credentials" {
		t.Fatalf("Problem.Type 不符合预期，实际=%q", p.Type)
	}
}
