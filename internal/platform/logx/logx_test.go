package logx

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
)

func TestLoggerRedactsSensitiveKeys(t *testing.T) {
	var buf bytes.Buffer
	logger := NewWriter(&buf, "core-api", "test", slog.LevelInfo)
	logger.Info("测试日志",
		slog.String("password", "super-secret-value"),
		slog.String("access_token", "tok-123"),
		slog.String("postgres_dsn", "postgres://user:pass@127.0.0.1/db"),
		slog.String("request_id", "req-001"),
	)
	out := buf.String()
	for _, leaked := range []string{"super-secret-value", "tok-123", "user:pass"} {
		if strings.Contains(out, leaked) {
			t.Fatalf("敏感值泄露到日志: %s", out)
		}
	}
	if !strings.Contains(out, "[REDACTED]") || !strings.Contains(out, "req-001") {
		t.Fatalf("脱敏格式或允许字段异常: %s", out)
	}
}
