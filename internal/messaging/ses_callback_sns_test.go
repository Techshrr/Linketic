package messaging

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestValidateSNSSubscribeURLSSRFGuard(t *testing.T) {
	if err := ValidateSNSSubscribeURL("https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc"); err != nil {
		t.Fatalf("合法 AWS SNS SubscribeURL 应通过: %v", err)
	}
	for _, bad := range []string{
		"http://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription",
		"https://169.254.169.254/latest/meta-data/",
		"https://user:pass@sns.us-east-1.amazonaws.com/",
		"https://evil.example.com/?Action=ConfirmSubscription",
		"https://sns.us-east-1.amazonaws.com.evil.com/",
	} {
		if err := ValidateSNSSubscribeURL(bad); err == nil {
			t.Fatalf("非法 SubscribeURL 必须被拦截: %s", bad)
		}
	}
}

func TestNewSESCallbackHandlerWithSNSFlows(t *testing.T) {
	const allowedARN = "arn:aws:sns:us-east-1:123456789012:linketic-ses-events"

	// 1. 保留旧签名向后兼容：空 WebhookSecret 且无 SNS 头时返 503
	legacy := NewSESCallbackHandler(nil, "", "production", nil)
	req := httptest.NewRequest(http.MethodPost, "/callbacks/ses", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	legacy.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("无密钥且非 SNS 请求应返 503，实际 %d", rec.Code)
	}

	// 2. 无 SNS allowlist 时 SNS 请求返 503
	hNoAllow := NewSESCallbackHandlerWithSNS(nil, "sec", nil, "production", nil)
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", strings.NewReader(`{}`))
	req.Header.Set("X-Amz-Sns-Message-Type", "Notification")
	rec = httptest.NewRecorder()
	hNoAllow.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("SNS 白名单为空应返 503，实际 %d", rec.Code)
	}

	// 3. TopicArn 不在白名单返 403
	h := NewSESCallbackHandlerWithSNS(nil, "", []string{allowedARN}, "production", nil).(*SESCallbackProcessor)
	body, _ := json.Marshal(SNSMessage{
		Type:     "Notification",
		TopicArn: "arn:aws:sns:us-east-1:999999999999:evil",
	})
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", bytes.NewReader(body))
	req.Header.Set("X-Amz-Sns-Message-Type", "Notification")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("非白名单 TopicArn 应返 403，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 4. 验签失败返 401
	h.verifySNS = func(context.Context, SNSMessage, *http.Client) error {
		return errors.New("bad signature")
	}
	body, _ = json.Marshal(SNSMessage{
		Type:     "Notification",
		TopicArn: allowedARN,
	})
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", bytes.NewReader(body))
	req.Header.Set("X-Amz-Sns-Message-Type", "Notification")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("SNS 验签失败应返 401，实际 %d", rec.Code)
	}

	// 5. SubscriptionConfirmation 拦截非 AWS SNS SubscribeURL（防 SSRF）
	h.verifySNS = func(context.Context, SNSMessage, *http.Client) error {
		return nil
	}
	body, _ = json.Marshal(SNSMessage{
		Type:         "SubscriptionConfirmation",
		TopicArn:     allowedARN,
		SubscribeURL: "https://169.254.169.254/latest/meta-data/",
	})
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", bytes.NewReader(body))
	req.Header.Set("X-Amz-Sns-Message-Type", "SubscriptionConfirmation")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("SubscriptionConfirmation 非 AWS 域应返 400，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 6. UnsubscribeConfirmation 正常确认
	body, _ = json.Marshal(SNSMessage{
		Type:     "UnsubscribeConfirmation",
		TopicArn: allowedARN,
	})
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", bytes.NewReader(body))
	req.Header.Set("X-Amz-Sns-Message-Type", "UnsubscribeConfirmation")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "unsubscribe_acknowledged") {
		t.Fatalf("UnsubscribeConfirmation 应返 200，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 7. 自定义 HMAC 通道依然兼容
	var gotCalled bool
	_ = gotCalled
	hmacBody := []byte(`{}`)
	hmacHandler := NewSESCallbackHandlerWithSNS(nil, "whsec_test", []string{allowedARN}, "test", nil)
	req = httptest.NewRequest(http.MethodPost, "/callbacks/ses", bytes.NewReader(hmacBody))
	req.Header.Set("X-Linketic-SES-Signature", "invalid")
	rec = httptest.NewRecorder()
	hmacHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无效 HMAC 签名应返 401，实际 %d", rec.Code)
	}
}
