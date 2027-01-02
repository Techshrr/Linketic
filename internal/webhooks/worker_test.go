package webhooks

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
)

func TestValidateURLAndEvents(t *testing.T) {
	okURLs := []string{
		"https://hooks.receiver.example/v1/events",
		"https://hooks.slack.com/services/T00/B00/XXX",
	}
	for _, u := range okURLs {
		if _, err := ValidateURL(u); err != nil {
			t.Fatalf("合法 HTTPS URL 被误拒 %q: %v", u, err)
		}
	}

	badURLs := []string{
		"http://hooks.receiver.example/v1",
		"https://user:pass@hooks.receiver.example/v1",
		"https://localhost/hook",
		"https://sub.localhost/hook",
		"https://127.0.0.1/hook",
		"https://10.0.0.5/hook",
		"https://192.168.1.1/hook",
		"https://172.16.0.1/hook",
		"https://169.254.169.254/latest/meta-data/",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://100.64.0.1/hook",
		"https://[::1]/hook",
		"https://[fc00::1]/hook",
		"https://internal.local/hook",
		"https://svc.internal/hook",
	}
	for _, u := range badURLs {
		if _, err := ValidateURL(u); !errors.Is(err, ErrUnsafeURL) {
			t.Fatalf("不安全 URL 未被拦截 %q: err=%v", u, err)
		}
	}

	evs, err := ValidateEvents([]string{EventResourceCreated, EventResourceCreated, EventFileRejected, EventDomainActive})
	if err != nil || len(evs) != 3 {
		t.Fatalf("事件白名单去重异常: %v err=%v", evs, err)
	}
	if _, err := ValidateEvents(nil); err == nil {
		t.Fatal("空事件列表必须被拒绝")
	}
	if _, err := ValidateEvents([]string{"billing.paid"}); err == nil {
		t.Fatal("非白名单事件必须被拒绝")
	}
}

func TestSanitizeDataStripsSensitiveFields(t *testing.T) {
	cleaned := SanitizeData(map[string]any{
		"event":        EventResourceCreated,
		"workspace_id": "ws-1",
		"resource_id":  "res-1",
		"status":       "active",
		"secret":       "whsec_should_never_leak",
		"password":     "plain_pw",
		"email":        "alice@example.org",
		"token":        "tok_secret",
		"content":      "private text content",
		"target_url":   "https://secret.example.org/private?tok=1",
		"nested":       map[string]any{"x": 1},
	})
	for _, forbidden := range []string{"secret", "password", "email", "token", "content", "target_url", "nested"} {
		if _, ok := cleaned[forbidden]; ok {
			t.Fatalf("SanitizeData 未剔除敏感或非法字段 %q", forbidden)
		}
	}
	if cleaned["resource_id"] != "res-1" || cleaned["status"] != "active" {
		t.Fatalf("SanitizeData 误删合法元数据: %+v", cleaned)
	}
}

func TestNewSafeHTTPClientBlocksLoopbackMetadataAndRedirects(t *testing.T) {
	// 1. 真实本地服务：默认生产安全客户端必须阻断连接 127.0.0.1。
	localSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer localSrv.Close()

	safeClient := NewSafeHTTPClient(2 * time.Second)
	if _, err := safeClient.Post(localSrv.URL, "application/json", nil); !errors.Is(err, ErrUnsafeURL) {
		t.Fatalf("生产安全客户端未拦截 127.0.0.1 直连: %v", err)
	}
	if _, err := safeClient.Get("https://169.254.169.254/latest/meta-data/"); !errors.Is(err, ErrUnsafeURL) {
		t.Fatalf("生产安全客户端未拦截 169.254.169.254: %v", err)
	}

	// 2. 302 重定向禁跟随：通过 CheckRedirect 返回 http.ErrUseLastResponse，不追随跳转到内网目标。
	var hitRedirectTarget bool
	redirectTarget := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitRedirectTarget = true
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	redirectSrc := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirectTarget.URL, http.StatusFound)
	}))
	defer redirectSrc.Close()

	// 复用安全客户端的 CheckRedirect 策略，仅覆写 Transport 指向本地 TLS 测试源验证不跟随 302。
	checkClient := &http.Client{
		Timeout:       2 * time.Second,
		Transport:     redirectSrc.Client().Transport,
		CheckRedirect: safeClient.CheckRedirect,
	}
	resp, err := checkClient.Post(redirectSrc.URL, "application/json", nil)
	if err != nil {
		t.Fatalf("请求 302 源失败: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("预期原样返回 302，实际 %d", resp.StatusCode)
	}
	if hitRedirectTarget {
		t.Fatal("安全客户端不应跟随 302 重定向")
	}
}

func TestDeliverSignedHeadersAndHMAC(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ts := r.Header.Get("X-Linketic-Timestamp")
		sig := r.Header.Get("X-Linketic-Signature")
		mac := hmac.New(sha256.New, []byte("whsec_unit_test"))
		mac.Write([]byte(fmt.Sprintf("%s.%s", ts, body)))
		want := fmt.Sprintf("t=%s,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
		if sig != want || r.Header.Get("X-Linketic-Event") != EventResourceCreated || r.Header.Get("X-Linketic-Delivery") == "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	client := &http.Client{
		Timeout: 2 * time.Second,
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			cloned := req.Clone(req.Context())
			target := srv.URL + req.URL.RequestURI()
			parsed, _ := http.NewRequestWithContext(req.Context(), req.Method, target, req.Body)
			parsed.Header = cloned.Header
			return srv.Client().Transport.RoundTrip(parsed)
		}),
	}
	eventID := id.NewV7()
	code, err := DeliverSigned(context.Background(), client, DeliveryRequest{
		EndpointID: id.NewV7(),
		EventID:    eventID,
		EventName:  EventResourceCreated,
		TargetURL:  "https://hooks.receiver.example/v1/events",
		Secret:     "whsec_unit_test",
		Payload:    []byte(`{"id":"` + eventID.String() + `"}`),
		Now:        time.Unix(1770000000, 0).UTC(),
	})
	if err != nil || code != http.StatusNoContent {
		t.Fatalf("DeliverSigned 失败: code=%d err=%v", code, err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}
