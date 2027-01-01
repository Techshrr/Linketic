package httpx

import (
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync/atomic"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/logx"
)

var configuredErrorBaseURL atomic.Value

// SetErrorBaseURL 配置 Problem Details type 字段的基址（非生产回退 ERROR_BASE_URL 或默认测试域名）。
func SetErrorBaseURL(baseURL string) {
	v := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if v != "" {
		configuredErrorBaseURL.Store(v)
	}
}

// ResolveErrorBaseURL 根据显式 ERROR_BASE_URL 与 WEB_ORIGIN 推导 Problem Details type 基址。
// 若 ERROR_BASE_URL 为空且 WEB_ORIGIN 非空，自动派生 strings.TrimRight(webOrigin, "/") + "/help#errors"。
func ResolveErrorBaseURL(configured, webOrigin string) string {
	if v := strings.TrimRight(strings.TrimSpace(configured), "/"); v != "" {
		return v
	}
	if wo := strings.TrimRight(strings.TrimSpace(webOrigin), "/"); wo != "" {
		return wo + "/help#errors"
	}
	return ""
}

func errorBaseURL() string {
	if v, ok := configuredErrorBaseURL.Load().(string); ok && v != "" {
		return v
	}
	if env := strings.TrimRight(strings.TrimSpace(os.Getenv("ERROR_BASE_URL")), "/"); env != "" {
		return env
	}
	return ""
}

// Problem 对应 contracts/schemas/Problem.json 的简体中文错误响应结构。
type Problem struct {
	Type      string            `json:"type"`
	Title     string            `json:"title"`
	Status    int               `json:"status"`
	Code      string            `json:"code"`
	Detail    string            `json:"detail,omitempty"`
	RequestID string            `json:"request_id"`
	Errors    map[string]string `json:"errors,omitempty"`
}

var safeReqID = regexp.MustCompile(`^[A-Za-z0-9._-]{8,64}$`)

// RequestIDMiddleware 读取安全的 X-Request-Id 或生成 UUIDv7，写入响应头与 context。
func RequestIDMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqID := r.Header.Get("X-Request-Id")
		if !safeReqID.MatchString(reqID) {
			reqID = id.NewV7().String()
		}
		w.Header().Set("X-Request-Id", reqID)
		ctx := logx.WithRequestID(r.Context(), reqID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// NoStoreMiddleware 为受保护 API 响应附加防缓存与基础安全响应头。
func NoStoreMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Pragma", "no-cache")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

// WriteJSON 输出 UTF-8 JSON 响应。
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// WriteProblem 输出标准 RFC 9457 风格简体中文 Problem Details 响应。
func WriteProblem(w http.ResponseWriter, r *http.Request, status int, code, title, detail string, fieldErrors map[string]string) {
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = w.Header().Get("X-Request-Id")
	}
	if reqID == "" {
		reqID = id.NewV7().String()
		w.Header().Set("X-Request-Id", reqID)
	}
	errType := "/" + code
	if base := errorBaseURL(); base != "" {
		errType = base + "/" + code
	} else {
		errType = "/problems/" + code
	}
	p := Problem{
		Type:      errType,
		Title:     title,
		Status:    status,
		Code:      code,
		Detail:    detail,
		RequestID: reqID,
		Errors:    fieldErrors,
	}
	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(p)
}
