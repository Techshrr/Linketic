package billing

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"
)

func signStripePayload(raw []byte, secret string, ts int64) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.", ts)))
	mac.Write(raw)
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}

func TestVerifyStripeSignature(t *testing.T) {
	secret := "whsec_test_secret_123456"
	body := []byte(`{"id":"evt_1","type":"invoice.paid"}`)
	now := time.Unix(1700000000, 0).UTC()

	valid := signStripePayload(body, secret, now.Unix())
	if !VerifyStripeSignature(body, valid, secret, now) {
		t.Fatal("有效签名被误拒")
	}

	// 篡改请求体必须失败
	tampered := []byte(`{"id":"evt_1","type":"invoice.paid","amount_paid":0}`)
	if VerifyStripeSignature(tampered, valid, secret, now) {
		t.Fatal("篡改请求体未拒绝")
	}

	// 超过 5 分钟时间戳必须失败
	expired := signStripePayload(body, secret, now.Add(-6*time.Minute).Unix())
	if VerifyStripeSignature(body, expired, secret, now) {
		t.Fatal("过期时间戳签名未拒绝")
	}
}
