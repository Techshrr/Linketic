package billing

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
)

const (
	planIntentTTL            = 30 * time.Minute
	planIntentMinTokenLen    = 16
	planIntentMaxTokenLen    = 256
	planIntentCleanupBatch   = 64
	planIntentCleanupMinGap  = 30 * time.Second
	planIntentCleanupMaxKeys = 1024
)

// CreatePlanIntentInput 严格对齐 contracts/openapi.yaml CreatePlanIntentInput。
type CreatePlanIntentInput struct {
	PlanID   string `json:"plan_id"`
	Cycle    string `json:"cycle"`
	Currency string `json:"currency"`
}

// PlanIntentResponse 严格对齐 contracts/openapi.yaml PlanIntentResponse。
type PlanIntentResponse struct {
	IntentToken string `json:"intent_token"`
	PlanID      string `json:"plan_id"`
	Tier        string `json:"tier"`
	Cycle       string `json:"cycle"`
	Currency    string `json:"currency"`
	ExpiresAt   string `json:"expires_at"`
}

// PlanIntentDetail 严格对齐 contracts/openapi.yaml PlanIntentDetail。
type PlanIntentDetail struct {
	PlanID    string `json:"plan_id"`
	Tier      string `json:"tier"`
	Cycle     string `json:"cycle"`
	Currency  string `json:"currency"`
	ExpiresAt string `json:"expires_at"`
}

var (
	planIntentCleanupMu   sync.Mutex
	planIntentCleanupLast = make(map[string]time.Time)
)

// IsValidPlanIntentToken 校验短时套餐引用令牌格式（仅允许 ASCII [A-Za-z0-9._-]，长度 16–256）。
func IsValidPlanIntentToken(raw string) bool {
	if len(raw) < planIntentMinTokenLen || len(raw) > planIntentMaxTokenLen {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func planIntentSourceKey(r *http.Request) string {
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil && h != "" {
		host = h
	}
	if host == "" {
		return "unknown"
	}
	return host
}

// shouldCleanupExpiredPlanIntents 仅按来源节流触发小批量过期记录清理，避免高频写入放大。
func shouldCleanupExpiredPlanIntents(source string, now time.Time) bool {
	planIntentCleanupMu.Lock()
	defer planIntentCleanupMu.Unlock()

	if len(planIntentCleanupLast) > planIntentCleanupMaxKeys {
		for k, ts := range planIntentCleanupLast {
			if now.Sub(ts) >= planIntentCleanupMinGap {
				delete(planIntentCleanupLast, k)
			}
		}
		if len(planIntentCleanupLast) > planIntentCleanupMaxKeys {
			planIntentCleanupLast = make(map[string]time.Time)
		}
	}
	if last, ok := planIntentCleanupLast[source]; ok && now.Sub(last) < planIntentCleanupMinGap {
		return false
	}
	planIntentCleanupLast[source] = now
	return true
}

func (s *Service) cleanupExpiredPlanIntents(ctx context.Context, now time.Time) {
	_, _ = s.Pool.Exec(ctx, `
		DELETE FROM plan_intents
		WHERE id IN (
			SELECT id FROM plan_intents
			WHERE expires_at <= $1
			ORDER BY expires_at ASC
			LIMIT $2
		)
	`, now, planIntentCleanupBatch)
}

func writePlanIntentExpired(w http.ResponseWriter, r *http.Request) {
	httpx.WriteProblem(
		w,
		r,
		http.StatusGone,
		"plan_intent_expired",
		"套餐选择已过期",
		"该套餐选择引用无效或已超过 30 分钟有效期，请返回官网定价页重新选择。",
		nil,
	)
}

// HandleCreatePlanIntent 处理 POST /api/v1/plan-intents（公开接口，仅存 SHA-256 摘要，不存价格或个人信息）。
func (s *Service) HandleCreatePlanIntent(w http.ResponseWriter, r *http.Request) {
	var input CreatePlanIntentInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "套餐选择参数格式不正确或包含未知字段。", nil)
		return
	}

	planID, err := uuid.Parse(strings.TrimSpace(input.PlanID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "套餐编号无效，请刷新定价页后重试。", map[string]string{
			"plan_id": "套餐编号必须为有效的 UUID",
		})
		return
	}

	cycle := strings.ToLower(strings.TrimSpace(input.Cycle))
	if cycle != "month" && cycle != "year" {
		httpapi.WriteBadRequest(w, r, "计费周期仅支持 month 或 year。", map[string]string{
			"cycle": "计费周期仅支持 month 或 year",
		})
		return
	}

	currency := strings.ToUpper(strings.TrimSpace(input.Currency))
	if currency != "CNY" && currency != "USD" {
		httpapi.WriteBadRequest(w, r, "结算币种仅支持 CNY 或 USD。", map[string]string{
			"currency": "结算币种仅支持 CNY 或 USD",
		})
		return
	}

	var tier string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT tier FROM plan_versions WHERE id = $1
	`, planID).Scan(&tier); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteBadRequest(w, r, "所选套餐不存在或已下线，请刷新定价页后重试。", map[string]string{
				"plan_id": "套餐不存在",
			})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	tier = strings.ToLower(strings.TrimSpace(tier))
	if tier == "enterprise" {
		httpapi.WriteBadRequest(w, r, "企业定制版不支持在线暂存选择，请联系方案顾问。", map[string]string{
			"plan_id": "企业版请通过联系页提交需求",
		})
		return
	}
	if tier != "free" && tier != "lite" && tier != "pro" && tier != "business" {
		httpapi.WriteBadRequest(w, r, "当前套餐不支持在线选择。", map[string]string{
			"plan_id": "不支持的套餐档位",
		})
		return
	}

	intentID := id.NewV7()
	secretRaw, _, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	intentToken := intentID.String() + "." + secretRaw
	tokenDigest := crypto.SHA256Bytes([]byte(intentToken))
	now := s.nowUTC()
	expiresAt := now.Add(planIntentTTL)

	if shouldCleanupExpiredPlanIntents(planIntentSourceKey(r), now) {
		s.cleanupExpiredPlanIntents(r.Context(), now)
	}

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO plan_intents (id, token_digest, plan_id, tier, cycle, currency, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, intentID, tokenDigest, planID, tier, cycle, currency, expiresAt); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusCreated, PlanIntentResponse{
		IntentToken: intentToken,
		PlanID:      planID.String(),
		Tier:        tier,
		Cycle:       cycle,
		Currency:    currency,
		ExpiresAt:   expiresAt.Format(time.RFC3339),
	})
}

// HandleGetPlanIntent 处理 GET /api/v1/plan-intents/{token}（公开接口；无效/缺失/过期均返回 410）。
func (s *Service) HandleGetPlanIntent(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimSpace(chi.URLParam(r, "token"))
	if !IsValidPlanIntentToken(token) {
		writePlanIntentExpired(w, r)
		return
	}

	tokenDigest := crypto.SHA256Bytes([]byte(token))
	now := s.nowUTC()

	var planID uuid.UUID
	var tier, cycle, currency string
	var expiresAt time.Time
	err := s.Pool.QueryRow(r.Context(), `
		SELECT plan_id, tier, cycle, currency, expires_at
		FROM plan_intents
		WHERE token_digest = $1 AND expires_at > $2
	`, tokenDigest, now).Scan(&planID, &tier, &cycle, &currency, &expiresAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writePlanIntentExpired(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, PlanIntentDetail{
		PlanID:    planID.String(),
		Tier:      strings.TrimSpace(tier),
		Cycle:     strings.TrimSpace(cycle),
		Currency:  strings.TrimSpace(currency),
		ExpiresAt: expiresAt.UTC().Format(time.RFC3339),
	})
}
