package messaging

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"testing"
	"time"
)

func TestSNSVerifyCertURLAndRSASignature(t *testing.T) {
	if err := ValidateSNSCertURL("https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem"); err != nil {
		t.Fatalf("合法 AWS SNS URL 应通过: %v", err)
	}
	for _, bad := range []string{
		"http://sns.us-east-1.amazonaws.com/a.pem",
		"https://evil.example.com/sns.us-east-1.amazonaws.com.pem",
		"https://sns.us-east-1.amazonaws.com/not-pem.txt",
	} {
		if err := ValidateSNSCertURL(bad); err == nil {
			t.Fatalf("非法 SNS 证书 URL 必须拒绝: %s", bad)
		}
	}

	if !IsTopicARNAllowed("arn:aws:sns:us-east-1:123:ses-events", "arn:aws:sns:us-east-1:123:ses-events,arn:aws:sns:us-west-2:123:other") {
		t.Fatal("白名单 ARN 应放行")
	}
	if IsTopicARNAllowed("arn:aws:sns:us-east-1:999:evil", "arn:aws:sns:us-east-1:123:ses-events") {
		t.Fatal("非白名单 ARN 必须拒绝")
	}

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "sns-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})

	msg := SNSMessage{
		Type:             "Notification",
		MessageId:        "sns-msg-1",
		TopicArn:         "arn:aws:sns:us-east-1:123:ses-events",
		Message:          `{"notificationType":"Bounce","mail":{"messageId":"ses-1"},"bounce":{"bounceType":"Permanent","bounceSubType":"General"}}`,
		Timestamp:        "2026-12-25T00:00:00.000Z",
		SignatureVersion: "2",
	}
	sstr, err := BuildSNSSigningString(msg)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(sstr)
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	msg.Signature = base64.StdEncoding.EncodeToString(sig)

	if err := VerifySNSSignature(msg, certPEM); err != nil {
		t.Fatalf("合法 SNS RSA 签名应通过: %v", err)
	}
	ev, err := ParseSNSMailEvent(msg)
	if err != nil || ev.EventType != "Bounce" || ev.BounceType != "Permanent" || ev.ProviderRef != "ses-1" {
		t.Fatalf("ParseSNSMailEvent 异常: ev=%+v err=%v", ev, err)
	}

	msg.Message = `{"tampered":true}`
	if err := VerifySNSSignature(msg, certPEM); err == nil {
		t.Fatal("被篡改的 SNS 消息必须验签失败")
	}
}
