package threat

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestWebRiskScannerVerdictsAndFragmentStrip(t *testing.T) {
	var seenURI string
	var mode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenURI = r.URL.Query().Get("uri")
		switch mode {
		case "threat":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"threat":{"threatTypes":["SOCIAL_ENGINEERING"]}}`))
		case "error":
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	s, err := NewWebRiskScanner(WebRiskConfig{APIKey: "test-key", EndpointURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}

	res, err := s.ScanURL(context.Background(), "https://example.org/page#secret-fragment")
	if err != nil || res.Verdict != VerdictApproved {
		t.Fatalf("clean URL 失败: res=%+v err=%v", res, err)
	}
	if strings.Contains(seenURI, "secret-fragment") {
		t.Fatalf("Web Risk 请求必须剥离 fragment: %q", seenURI)
	}

	mode = "threat"
	res, err = s.ScanURL(context.Background(), "https://phish.example.org")
	if err != nil || res.Verdict != VerdictBlocked {
		t.Fatalf("命中风险应返回 blocked: res=%+v err=%v", res, err)
	}

	mode = "error"
	res, err = s.ScanURL(context.Background(), "https://example.org/retry")
	if err == nil || res.Verdict != VerdictError {
		t.Fatalf("上游 429 绝不能自动放行: res=%+v err=%v", res, err)
	}

	if _, err := NewScanner(config.Config{AppEnv: "production", ThreatMode: "fixture"}); err == nil {
		t.Fatal("生产环境必须拒绝 fixture threat scanner")
	}
}
