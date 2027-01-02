package webhookreceiver

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultMaxSkew 为默认时间戳防重放容差（±300 秒）。
const DefaultMaxSkew = 300 * time.Second

// ComputeV1Hex 基于原始请求体字节计算 v1 HMAC-SHA256 十六进制摘要。
func ComputeV1Hex(secret string, timestamp int64, rawBody []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(timestamp, 10)))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifySignature 校验 X-Linketic-Signature 请求头（支持双签多个 v1 候选、±maxSkew 容差与恒定时间比对）。
func VerifySignature(sigHeader, timestampHeader string, rawBody []byte, secrets []string, now time.Time, maxSkew time.Duration) error {
	if maxSkew <= 0 {
		maxSkew = DefaultMaxSkew
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	var (
		hasTS bool
		ts    int64
		sigs  []string
	)
	for _, part := range strings.Split(strings.TrimSpace(sigHeader), ",") {
		part = strings.TrimSpace(part)
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "t":
			if hasTS {
				return errors.New("签名头包含重复时间戳")
			}
			parsed, err := strconv.ParseInt(v, 10, 64)
			if err != nil || parsed <= 0 {
				return errors.New("签名时间戳格式无效")
			}
			ts = parsed
			hasTS = true
		case "v1":
			if len(v) == 64 {
				sigs = append(sigs, strings.ToLower(v))
			}
		}
	}
	if !hasTS || len(sigs) == 0 {
		return errors.New("签名头缺少有效的时间戳或 v1 签名")
	}
	if tsHdr := strings.TrimSpace(timestampHeader); tsHdr != "" {
		hdrParsed, err := strconv.ParseInt(tsHdr, 10, 64)
		if err != nil || hdrParsed != ts {
			return errors.New("X-Linketic-Timestamp 与签名时间戳不一致")
		}
	}
	diff := now.UTC().Sub(time.Unix(ts, 0).UTC())
	if diff < 0 {
		diff = -diff
	}
	if diff > maxSkew {
		return errors.New("签名时间戳超出允许容差范围")
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		want, err := hex.DecodeString(ComputeV1Hex(secret, ts, rawBody))
		if err != nil {
			continue
		}
		for _, candidate := range sigs {
			got, decErr := hex.DecodeString(candidate)
			if decErr != nil || len(got) != len(want) {
				continue
			}
			if hmac.Equal(got, want) {
				return nil
			}
		}
	}
	return errors.New("HMAC 签名校验未通过")
}

// VerifiedEvent 表示通过验签后的去重事件。
type VerifiedEvent struct {
	DeliveryID string
	AttemptID  string
	Event      string
	KeyVersion string
	RawBody    []byte
}

// Handler 为零依赖参考接收端处理器（内存去重，生产请使用数据库唯一约束或 Redis）。
type Handler struct {
	Secrets func() []string
	Now     func() time.Time
	OnEvent func(evt VerifiedEvent)

	mu   sync.Mutex
	seen map[string]struct{}
}

// ServeHTTP 处理 Linketic Webhook POST 请求。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "read_failed"})
		return
	}
	if len(rawBody) > 1<<20 {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "payload_too_large"})
		return
	}
	now := time.Now().UTC()
	if h.Now != nil {
		now = h.Now().UTC()
	}
	var secrets []string
	if h.Secrets != nil {
		secrets = h.Secrets()
	}
	if err := VerifySignature(
		r.Header.Get("X-Linketic-Signature"),
		r.Header.Get("X-Linketic-Timestamp"),
		rawBody,
		secrets,
		now,
		DefaultMaxSkew,
	); err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid_signature"})
		return
	}
	deliveryID := strings.TrimSpace(r.Header.Get("X-Linketic-Delivery"))
	if deliveryID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing_delivery_id"})
		return
	}
	if !json.Valid(rawBody) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_json"})
		return
	}

	h.mu.Lock()
	if h.seen == nil {
		h.seen = make(map[string]struct{})
	}
	_, dup := h.seen[deliveryID]
	if !dup {
		h.seen[deliveryID] = struct{}{}
	}
	h.mu.Unlock()

	if !dup && h.OnEvent != nil {
		h.OnEvent(VerifiedEvent{
			DeliveryID: deliveryID,
			AttemptID:  strings.TrimSpace(r.Header.Get("X-Linketic-Attempt")),
			Event:      strings.TrimSpace(r.Header.Get("X-Linketic-Event")),
			KeyVersion: strings.TrimSpace(r.Header.Get("X-Linketic-Key-Version")),
			RawBody:    rawBody,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": dup})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
