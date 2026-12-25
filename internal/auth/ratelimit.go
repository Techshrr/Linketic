package auth

import (
	"fmt"
	"net"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
)

func clientIPKey(r *http.Request) string {
	host := r.RemoteAddr
	if h, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && h != "" {
		host = h
	}
	return crypto.SHA256Hex([]byte(host))[:24]
}

// checkRateLimit 使用 Redis 固定时间窗计数器执行限流（ENG-P1-01）。
func (s *Service) checkRateLimit(w http.ResponseWriter, r *http.Request, bucket, subject string, limit int64, window time.Duration) bool {
	if s.Redis == nil || limit <= 0 || window <= 0 {
		return true
	}
	now := time.Now().UTC()
	winSec := int64(window.Seconds())
	if winSec < 1 {
		winSec = 60
	}
	slot := now.Unix() / winSec
	key := fmt.Sprintf("lk:rl:auth:%s:%s:%d", bucket, crypto.SHA256Hex([]byte(subject))[:24], slot)
	cnt, err := s.Redis.Incr(r.Context(), key).Result()
	if err != nil {
		return true
	}
	if cnt == 1 {
		_ = s.Redis.Expire(r.Context(), key, window+10*time.Second).Err()
	}
	if cnt > limit {
		retry := winSec - (now.Unix() % winSec)
		if retry < 1 {
			retry = 1
		}
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "操作过于频繁", "请求次数已超过安全限制，请稍后再试。", nil)
		return false
	}
	return true
}

// issueChallenge 签发 mfa_challenge 或 closure_challenge（用于 ENG-P0-02：closing 账号若启用 MFA 必须先通过 MFA）。
func (s *Service) issueChallenge(w http.ResponseWriter, r *http.Request, userID uuid.UUID, purpose, next string) bool {
	rawChal, chalDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return false
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO action_tokens (id, purpose, digest, user_id, expires_at)
		VALUES ($1, $2, $3, $4, $5)
	`, id.NewV7(), purpose, chalDigest, userID, time.Now().UTC().Add(mfaChallengeTTL)); err != nil {
		httpapi.WriteInternal(w, r)
		return false
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"next":      next,
		"challenge": rawChal,
	})
	return true
}
