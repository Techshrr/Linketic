package messaging

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/tx"
)

// 可退订通知分类与抑制常量定义。
const (
	UnsubscribeCategoryWorkspaceInvite    = "workspace_invite"
	UnsubscribeCategoryResourceModeration = "resource_moderation"
	UnsubscribeCategoryTicketUpdates      = "ticket_updates"
	UnsubscribeCategoryBillingReminders   = "billing_reminders"
	UnsubscribeCategoryProductUpdates     = "product_updates"

	SuppressionCategoryOptionalUnsubscribe = "optional_unsubscribe"
	DefaultUnsubscribeTTL                  = 90 * 24 * time.Hour

	unsubscribeDomainLabel = "linketic:mail-unsubscribe-hmac:v1\x00"
	maxUnsubscribeBodySize = 16 * 1024
)

var (
	// ErrInvalidUnsubscribeToken 表示退订令牌格式无效、验签失败或已过期。
	ErrInvalidUnsubscribeToken = errors.New("退订令牌无效或已过期")

	allOptionalCategories = []string{
		UnsubscribeCategoryResourceModeration,
		UnsubscribeCategoryWorkspaceInvite,
		UnsubscribeCategoryTicketUpdates,
		UnsubscribeCategoryBillingReminders,
		UnsubscribeCategoryProductUpdates,
	}

	defaultOptionalCategories = []string{
		UnsubscribeCategoryResourceModeration,
		UnsubscribeCategoryWorkspaceInvite,
		UnsubscribeCategoryTicketUpdates,
		UnsubscribeCategoryBillingReminders,
	}

	optionalCategorySet = map[string]struct{}{
		UnsubscribeCategoryResourceModeration: {},
		UnsubscribeCategoryWorkspaceInvite:    {},
		UnsubscribeCategoryTicketUpdates:      {},
		UnsubscribeCategoryBillingReminders:   {},
		UnsubscribeCategoryProductUpdates:     {},
	}
)

// AllOptionalCategoriesCopy 返回全部允许用户配置的可退订通知分类副本。
func AllOptionalCategoriesCopy() []string {
	out := make([]string, len(allOptionalCategories))
	copy(out, allOptionalCategories)
	return out
}

// DefaultOptionalCategoriesCopy 返回未自定义通知偏好时默认开启的分类副本。
func DefaultOptionalCategoriesCopy() []string {
	out := make([]string, len(defaultOptionalCategories))
	copy(out, defaultOptionalCategories)
	return out
}

// IsValidOptionalCategory 判断分类名是否在允许的 5 类可退订通知白名单内。
func IsValidOptionalCategory(cat string) bool {
	_, ok := optionalCategorySet[strings.TrimSpace(cat)]
	return ok
}

// OptionalCategoryForTemplate 精准区分必要安全/账号/扣款/法律邮件与 5 类可退订通知邮件。
// 必要邮件或未知模板一律返回 ("", false)，绝不附带退订头或退订链接。
func OptionalCategoryForTemplate(templateKey string) (category string, optional bool) {
	switch strings.TrimSpace(templateKey) {
	case "invite", "invite_cancelled", "role_changed", "member_removed", "removed", "owner_transfer", "transfer":
		return UnsubscribeCategoryWorkspaceInvite, true
	case "approved", "rejected", "expiring", "detached", "file_rejected", "scan_rejected", "restricted", "appeal_result", "restored", "domain_verified", "domain_ok", "dns_error", "cert_expiring":
		return UnsubscribeCategoryResourceModeration, true
	case "ticket_created", "ticket_replied", "ticket_resolved", "ticket_reply_reminder", "ticket_auto_closed":
		return UnsubscribeCategoryTicketUpdates, true
	case "renewal", "manual_renew", "quota", "invoice_payment_reminder", "invoice_overdue", "invoice_cancelled":
		return UnsubscribeCategoryBillingReminders, true
	case "welcome":
		return UnsubscribeCategoryProductUpdates, true
	default:
		// 必要安全/账号/扣款/退款/法律及未知模板（verify/reset/password_changed/email_verify/
		// email_changed/device/mfa_changed/identity_*/social_help/paid/payment_failed/
		// downgrade/cancelled/refunded/policy/export/closing/closed/report_received 等）绝不退订。
		return "", false
	}
}

// DeriveUnsubscribeSecret 从 FieldEncryptionKey 派生独立的 32 字节 HMAC 密钥（带域分离前缀）。
func DeriveUnsubscribeSecret(fieldEncryptionKey string) []byte {
	key := strings.TrimSpace(fieldEncryptionKey)
	if key == "" {
		return nil
	}
	h := sha256.New()
	h.Write([]byte(unsubscribeDomainLabel))
	h.Write([]byte(key))
	return h.Sum(nil)
}

type unsubscribeTokenPayload struct {
	Digest   string `json:"d"`
	Category string `json:"c"`
	Exp      int64  `json:"e"`
}

// SignUnsubscribeToken 生成无明文邮箱、Base64URL 无 padding、90 天有效的 HMAC-SHA256 退订令牌。
func SignUnsubscribeToken(secret []byte, recipientDigest []byte, category string, now time.Time) string {
	cat := strings.TrimSpace(category)
	if len(secret) == 0 || len(recipientDigest) == 0 || !IsValidOptionalCategory(cat) {
		return ""
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	payload := unsubscribeTokenPayload{
		Digest:   base64.RawURLEncoding.EncodeToString(recipientDigest),
		Category: cat,
		Exp:      now.UTC().Add(DefaultUnsubscribeTTL).Unix(),
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(payloadRaw)
	sig := mac.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(payloadRaw) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// VerifyUnsubscribeToken 校验 HMAC-SHA256 签名、分类合法性与过期时间，返回收件人摘要与分类。
func VerifyUnsubscribeToken(secret []byte, token string, now time.Time) (recipientDigest []byte, category string, err error) {
	if len(secret) == 0 {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	tok := strings.TrimSpace(token)
	parts := strings.Split(tok, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	payloadRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || len(payloadRaw) == 0 {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || len(sig) != sha256.Size {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(payloadRaw)
	if !hmac.Equal(mac.Sum(nil), sig) {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	var payload unsubscribeTokenPayload
	if err := json.Unmarshal(payloadRaw, &payload); err != nil {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	digest, err := base64.RawURLEncoding.DecodeString(payload.Digest)
	if err != nil || len(digest) != sha256.Size {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	cat := strings.TrimSpace(payload.Category)
	if !IsValidOptionalCategory(cat) {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if payload.Exp <= now.UTC().Unix() {
		return nil, "", ErrInvalidUnsubscribeToken
	}
	return digest, cat, nil
}

// UnsubscribeHandler 处理 RFC 8058 邮件客户端一键退订与前端 /unsubscribe 页面确认请求。
type UnsubscribeHandler struct {
	Pool   *pgxpool.Pool
	Secret []byte
}

// HandleUnsubscribe 处理 POST /api/v1/mail/unsubscribe。
func (h *UnsubscribeHandler) HandleUnsubscribe(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		httpx.WriteProblem(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "请求方法不支持", "仅支持 POST 请求执行退订。", nil)
		return
	}
	if h == nil || h.Pool == nil || len(h.Secret) == 0 {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "service_unavailable", "退订服务暂不可用", "服务配置尚未就绪，请稍后重试或前往控制台通知偏好设置。", nil)
		return
	}

	token, scope, err := parseUnsubscribeRequest(w, r)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusBadRequest, "invalid_request", "退订请求无效", err.Error(), nil)
		return
	}
	if token == "" {
		httpx.WriteProblem(w, r, http.StatusBadRequest, "invalid_token", "缺少退订令牌", "退订链接缺少必要参数，请使用邮件中的完整退订链接重试。", nil)
		return
	}

	recipientDigest, category, err := VerifyUnsubscribeToken(h.Secret, token, time.Now().UTC())
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusBadRequest, "invalid_token", "退订链接无效或已过期", "该退订链接可能已被篡改或超过 90 天有效期，请登录控制台调整通知偏好。", nil)
		return
	}

	if err := h.applyUnsubscribe(r.Context(), recipientDigest, category, scope); err != nil {
		httpx.WriteProblem(w, r, http.StatusInternalServerError, "internal_error", "处理退订失败", "服务器暂时无法保存您的退订偏好，请稍后重试。", nil)
		return
	}

	msg := "已退订此类通知邮件，您仍会正常收到账号安全与核心账单邮件。"
	if scope == "all_optional" {
		msg = "已退订全部非必要通知邮件，您仍会正常收到账号安全与核心账单邮件。"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"category": category,
		"scope":    scope,
		"message":  msg,
	})
}

func parseUnsubscribeRequest(w http.ResponseWriter, r *http.Request) (token, scope string, err error) {
	scope = "category"
	queryToken := strings.TrimSpace(r.URL.Query().Get("token"))

	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))

	if mediaType == "application/x-www-form-urlencoded" {
		r.Body = http.MaxBytesReader(w, r.Body, maxUnsubscribeBodySize)
		if parseErr := r.ParseForm(); parseErr != nil {
			return "", "", errors.New("无法解析表单请求体。")
		}
		token = queryToken
		if token == "" {
			token = strings.TrimSpace(r.PostForm.Get("token"))
		}
		if rawScope := strings.TrimSpace(r.PostForm.Get("scope")); rawScope != "" {
			scope = rawScope
		}
		if scope != "category" && scope != "all_optional" {
			return "", "", errors.New("不支持的退订范围。")
		}
		return token, scope, nil
	}

	if mediaType == "application/json" {
		var body struct {
			Token string `json:"token"`
			Scope string `json:"scope"`
		}
		limited := http.MaxBytesReader(w, r.Body, maxUnsubscribeBodySize)
		raw, readErr := io.ReadAll(limited)
		if readErr != nil {
			return "", "", errors.New("无法读取退订请求体。")
		}
		if len(strings.TrimSpace(string(raw))) > 0 {
			if unmarshalErr := json.Unmarshal(raw, &body); unmarshalErr != nil {
				return "", "", errors.New("退订 JSON 参数格式无效。")
			}
		}
		token = strings.TrimSpace(body.Token)
		if token == "" {
			token = queryToken
		}
		if rawScope := strings.TrimSpace(body.Scope); rawScope != "" {
			scope = rawScope
		}
		if scope != "category" && scope != "all_optional" {
			return "", "", errors.New("scope 仅支持 category 或 all_optional。")
		}
		return token, scope, nil
	}

	// 兼容未设置 Content-Type 的 RFC 8058 客户端调用
	return queryToken, scope, nil
}

func (h *UnsubscribeHandler) applyUnsubscribe(ctx context.Context, recipientDigest []byte, category, scope string) error {
	return tx.WithTx(ctx, h.Pool, func(pgtx pgx.Tx) error {
		var userID uuid.UUID
		err := pgtx.QueryRow(ctx, `
			SELECT user_id
			FROM user_emails
			WHERE retired_at IS NULL AND sha256(convert_to(email_key, 'UTF8')) = $1
			ORDER BY is_primary DESC, verified_at DESC NULLS LAST, id ASC
			LIMIT 1
		`, recipientDigest).Scan(&userID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		if errors.Is(err, pgx.ErrNoRows) {
			// 未找到对应注册用户（例如外部受邀邮箱）：幂等写入 optional_unsubscribe，绝不覆盖硬退信或投诉记录。
			_, insErr := pgtx.Exec(ctx, `
				INSERT INTO suppressions (recipient_digest, category, reason)
				VALUES ($1, $2, 'user_unsubscribed')
				ON CONFLICT (recipient_digest) DO UPDATE
				SET reason = EXCLUDED.reason, created_at = now()
				WHERE suppressions.category = $2
			`, recipientDigest, SuppressionCategoryOptionalUnsubscribe)
			return insErr
		}

		if scope == "all_optional" {
			_, updErr := pgtx.Exec(ctx, `
				INSERT INTO notification_preferences (user_id, optional_categories, updated_at)
				VALUES ($1, '{}'::text[], now())
				ON CONFLICT (user_id) DO UPDATE SET optional_categories = '{}'::text[], updated_at = now()
			`, userID)
			return updErr
		}

		var existing []string
		selErr := pgtx.QueryRow(ctx, `
			SELECT optional_categories
			FROM notification_preferences
			WHERE user_id = $1
			FOR UPDATE
		`, userID).Scan(&existing)
		var base []string
		if errors.Is(selErr, pgx.ErrNoRows) {
			base = DefaultOptionalCategoriesCopy()
		} else if selErr != nil {
			return selErr
		} else {
			base = existing
		}

		updated := make([]string, 0, len(base))
		seen := make(map[string]struct{}, len(base))
		for _, item := range base {
			c := strings.TrimSpace(item)
			if c == "" || c == category {
				continue
			}
			if _, ok := seen[c]; ok {
				continue
			}
			seen[c] = struct{}{}
			updated = append(updated, c)
		}

		_, updErr := pgtx.Exec(ctx, `
			INSERT INTO notification_preferences (user_id, optional_categories, updated_at)
			VALUES ($1, $2, now())
			ON CONFLICT (user_id) DO UPDATE SET optional_categories = EXCLUDED.optional_categories, updated_at = now()
		`, userID, updated)
		return updErr
	})
}
