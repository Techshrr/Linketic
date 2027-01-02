package webhookreceiver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestVerifySignatureRotationLifecycle(t *testing.T) {
	oldSecret := "whsec_old_go_001"
	newSecret := "whsec_new_go_002"
	ts := int64(1770000000)
	baseNow := time.Unix(ts, 0).UTC()
	rawBody := []byte("{\n  \"id\": \"ev-go-1\",\n  \"event\": \"resource.created\"\n}")

	single := func(sec string) string {
		return fmt.Sprintf("t=%d,v1=%s", ts, ComputeV1Hex(sec, ts, rawBody))
	}
	dual := func(nSec, oSec string) string {
		return fmt.Sprintf("t=%d,v1=%s,v1=%s", ts, ComputeV1Hex(nSec, ts, rawBody), ComputeV1Hex(oSec, ts, rawBody))
	}

	// 过渡前：仅旧单签通过，新钥拒绝，重序列化拒绝
	if err := VerifySignature(single(oldSecret), strconv.FormatInt(ts, 10), rawBody, []string{oldSecret}, baseNow.Add(5*time.Second), DefaultMaxSkew); err != nil {
		t.Fatalf("过渡前旧签应通过: %v", err)
	}
	if err := VerifySignature(single(oldSecret), "", rawBody, []string{newSecret}, baseNow.Add(5*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("过渡前不匹配密钥必须拒绝")
	}
	compact := []byte(`{"id":"ev-go-1","event":"resource.created"}`)
	if err := VerifySignature(single(oldSecret), "", compact, []string{oldSecret}, baseNow.Add(5*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("重序列化改变原始字节必须拒绝")
	}

	// 过渡中：双签对仅新、仅旧、双钥均通过，错签/超窗拒绝
	dualHdr := dual(newSecret, oldSecret)
	for _, secs := range [][]string{{oldSecret}, {newSecret}, {newSecret, oldSecret}} {
		if err := VerifySignature(dualHdr, strconv.FormatInt(ts, 10), rawBody, secs, baseNow.Add(60*time.Second), DefaultMaxSkew); err != nil {
			t.Fatalf("过渡期双签应通过 (%v): %v", secs, err)
		}
	}
	if err := VerifySignature(dual("whsec_wrong_1", "whsec_wrong_2"), "", rawBody, []string{newSecret, oldSecret}, baseNow.Add(60*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("双签错签必须拒绝")
	}
	if err := VerifySignature(dualHdr, "", rawBody, []string{newSecret}, baseNow.Add(301*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("超出未来 300s 容差必须拒绝")
	}
	if err := VerifySignature(dualHdr, "", rawBody, []string{newSecret}, baseNow.Add(-301*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("超出过去 300s 容差必须拒绝")
	}
	if err := VerifySignature(dualHdr, strconv.FormatInt(ts+1, 10), rawBody, []string{newSecret}, baseNow.Add(10*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("时间戳头与签名 t 不一致必须拒绝")
	}

	// 过渡后/提前废止：仅新签，旧钥拒绝，新钥通过
	newHdr := single(newSecret)
	if err := VerifySignature(newHdr, "", rawBody, []string{newSecret}, baseNow.Add(10*time.Second), DefaultMaxSkew); err != nil {
		t.Fatalf("过渡后新签应通过: %v", err)
	}
	if err := VerifySignature(newHdr, "", rawBody, []string{oldSecret}, baseNow.Add(10*time.Second), DefaultMaxSkew); err == nil {
		t.Fatal("过渡后旧密钥必须拒绝")
	}
}

func TestHandlerDeduplicatesAndRejectsTampered(t *testing.T) {
	oldSecret := "whsec_old_srv"
	newSecret := "whsec_new_srv"
	ts := int64(1770000000)
	baseNow := time.Unix(ts, 0).UTC()
	rawBody := []byte(`{"id":"ev-srv-1","event":"file.scanned"}`)

	var received []VerifiedEvent
	h := &Handler{
		Secrets: func() []string { return []string{newSecret, oldSecret} },
		Now:     func() time.Time { return baseNow.Add(10 * time.Second) },
		OnEvent: func(evt VerifiedEvent) { received = append(received, evt) },
	}
	srv := httptest.NewServer(h)
	defer srv.Close()

	send := func(sig, deliveryID, attemptID string, body []byte) (*http.Response, map[string]any) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL, bytes.NewReader(body))
		req.Header.Set("X-Linketic-Event", "file.scanned")
		req.Header.Set("X-Linketic-Delivery", deliveryID)
		req.Header.Set("X-Linketic-Attempt", attemptID)
		req.Header.Set("X-Linketic-Timestamp", strconv.FormatInt(ts, 10))
		req.Header.Set("X-Linketic-Signature-Version", "v1")
		req.Header.Set("X-Linketic-Key-Version", "2")
		req.Header.Set("X-Linketic-Signature", sig)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("请求失败: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp, out
	}

	dualHdr := fmt.Sprintf("t=%d,v1=%s,v1=%s", ts, ComputeV1Hex(newSecret, ts, rawBody), ComputeV1Hex(oldSecret, ts, rawBody))
	r1, b1 := send(dualHdr, "ev-srv-1", "att-1", rawBody)
	if r1.StatusCode != http.StatusOK || b1["duplicate"] != false {
		t.Fatalf("首次合法请求失败: code=%d body=%v", r1.StatusCode, b1)
	}

	newHdr := fmt.Sprintf("t=%d,v1=%s", ts, ComputeV1Hex(newSecret, ts, rawBody))
	r2, b2 := send(newHdr, "ev-srv-1", "att-2", rawBody)
	if r2.StatusCode != http.StatusOK || b2["duplicate"] != true {
		t.Fatalf("重复事件未按幂等去重: code=%d body=%v", r2.StatusCode, b2)
	}
	if len(received) != 1 || received[0].AttemptID != "att-1" {
		t.Fatalf("重复事件误触发业务回调: %+v", received)
	}

	r3, _ := send(newHdr, "ev-srv-2", "att-3", []byte(`{"id":"ev-srv-2","event":"tampered"}`))
	if r3.StatusCode != http.StatusUnauthorized {
		t.Fatalf("篡改请求体预期 401，实得 %d", r3.StatusCode)
	}
}
