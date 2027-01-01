package auth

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

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestValidateWebhookURL(t *testing.T) {
	okURLs := []string{
		"https://hooks.slack.com/services/T00/B00/XXX",
		"https://example.org/webhook?v=1",
	}
	for _, u := range okURLs {
		if _, err := ValidateWebhookURL(u); err != nil {
			t.Fatalf("合法 HTTPS Webhook 被误拒 %q: %v", u, err)
		}
	}

	badURLs := []string{
		"http://example.org/webhook",
		"https://user:pass@example.org/hook",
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
		if _, err := ValidateWebhookURL(u); err == nil {
			t.Fatalf("不安全 Webhook URL 未被拦截: %q", u)
		}
	}
}

func TestValidateWebhookEvents(t *testing.T) {
	evs, err := ValidateWebhookEvents([]string{"resource.created", "resource.created", "file.rejected", "domain.active"})
	if err != nil || len(evs) != 3 {
		t.Fatalf("事件白名单去重校验异常: %v err=%v", evs, err)
	}
	if _, err := ValidateWebhookEvents(nil); err == nil {
		t.Fatal("空事件列表必须被拒绝")
	}
	if _, err := ValidateWebhookEvents([]string{"unknown.event"}); err == nil {
		t.Fatal("非白名单事件必须被拒绝")
	}
}

func TestWebhookDeliveryGateAndSignature(t *testing.T) {
	svc := &Service{Config: config.Config{EnableWebhooks: false}}
	_, err := svc.DeliverWebhook(context.Background(), nil, WebhookDeliveryRequest{
		EndpointID: id.NewV7(),
		EventID:    id.NewV7(),
		EventName:  "resource.created",
		TargetURL:  "https://example.org/hook",
		Secret:     "whsec_test",
		Payload:    []byte(`{"id":"1"}`),
	})
	if !errors.Is(err, ErrWebhookDisabled) {
		t.Fatalf("EnableWebhooks=false 时必须拦截投递并返回 ErrWebhookDisabled，实际 %v", err)
	}

	var gotEvent, gotSig, gotTS, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEvent = r.Header.Get("X-Linketic-Event")
		gotSig = r.Header.Get("X-Linketic-Signature")
		gotTS = r.Header.Get("X-Linketic-Timestamp")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	now := time.Unix(1770000000, 0).UTC()
	payload := []byte(`{"event":"resource.created"}`)
	secret := "whsec_secret_123"
	code, err := deliverWebhookSigned(context.Background(), srv.Client(), WebhookDeliveryRequest{
		EndpointID: id.NewV7(),
		EventID:    id.NewV7(),
		EventName:  "resource.created",
		TargetURL:  srv.URL,
		Secret:     secret,
		Payload:    payload,
		Now:        now,
	}, true)
	if err != nil || code != http.StatusNoContent {
		t.Fatalf("签名投递失败: code=%d err=%v", code, err)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.%s", now.Unix(), payload)))
	wantSig := fmt.Sprintf("t=%d,v1=%s", now.Unix(), hex.EncodeToString(mac.Sum(nil)))
	if gotEvent != "resource.created" || gotTS != "1770000000" || gotSig != wantSig || gotBody != string(payload) {
		t.Fatalf("投递头或签名不符: event=%q ts=%q sig=%q want=%q body=%q", gotEvent, gotTS, gotSig, wantSig, gotBody)
	}
}
