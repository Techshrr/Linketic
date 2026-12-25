package logx

import (
	"context"
	"io"
	"log/slog"
	"os"
	"strings"
)

type requestIDKey struct{}

var sensitiveKeyFragments = []string{
	"password",
	"passwd",
	"secret",
	"token",
	"authorization",
	"cookie",
	"api_key",
	"apikey",
	"csrf",
	"dsn",
	"private_key",
	"cipher",
	"recovery_code",
	"email",
	"ip",
	"signature",
	"hmac",
	"code_verifier",
	"credential",
	"receipt",
}

// New 创建带敏感字段自动脱敏的结构化 JSON 日志记录器。
func New(service, env string, level slog.Level) *slog.Logger {
	return NewWriter(os.Stdout, service, env, level)
}

// NewWriter 允许指定输出目标（便于单测断言脱敏行为）。
func NewWriter(w io.Writer, service, env string, level slog.Level) *slog.Logger {
	opts := &slog.HandlerOptions{
		Level: level,
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if isSensitiveKey(a.Key) {
				return slog.String(a.Key, "[REDACTED]")
			}
			return a
		},
	}
	handler := slog.NewJSONHandler(w, opts)
	return slog.New(handler).With(
		slog.String("service", service),
		slog.String("env", env),
	)
}

func isSensitiveKey(key string) bool {
	lower := strings.ToLower(key)
	for _, frag := range sensitiveKeyFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}

// WithRequestID 将 request_id 写入 context。
func WithRequestID(ctx context.Context, reqID string) context.Context {
	return context.WithValue(ctx, requestIDKey{}, reqID)
}

// RequestIDFromContext 从 context 读取 request_id。
func RequestIDFromContext(ctx context.Context) string {
	v, _ := ctx.Value(requestIDKey{}).(string)
	return v
}
