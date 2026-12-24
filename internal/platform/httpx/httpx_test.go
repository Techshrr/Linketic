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
