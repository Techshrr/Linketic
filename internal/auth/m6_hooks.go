package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/webhooks"
)

const (
	// webhookReplayRetention 表示允许人工显式重放的历史事件最长保留期（7 天）。
	webhookReplayRetention     = 7 * 24 * time.Hour
	webhookReplayRetentionDays = 7
	// defaultRotateGraceHours 为轮换密钥时的默认双签过渡期（24 小时）。
	defaultRotateGraceHours = 24
	maxRotateGraceHours     = 168
	maxReplayReasonRunes    = 240
)

// AllowedWebhookEvents 为工作空间 Webhook 订阅事件白名单（与控制台前端勾选项严格对齐）。
var AllowedWebhookEvents = webhooks.AllowedEvents

var (
	// ErrWebhookDisabled 表示当前环境未启用出站 Webhook 投递（ENABLE_WEBHOOKS=false）。
	ErrWebhookDisabled = webhooks.ErrDisabled
	// ErrWebhookUnsafeURL 表示目标 Webhook URL 不符合 HTTPS 或防 SSRF 安全策略。
	ErrWebhookUnsafeURL = webhooks.ErrUnsafeURL
)

// HookDeliverySummary 对齐 contracts/openapi.yaml HookDeliverySummary（仅含脱敏投递摘要）。
type HookDeliverySummary struct {
	EventID          string  `json:"event_id"`
	Event            string  `json:"event"`
	Status           string  `json:"status"`
	HTTPStatus       *int    `json:"http_status"`
	Attempts         int     `json:"attempts"`
	LastErrorCode    *string `json:"last_error_code,omitempty"`
	SuppressedReason *string `json:"suppressed_reason,omitempty"`
	NextAt           *string `json:"next_at"`
	FinishedAt       *string `json:"finished_at"`
	CreatedAt        string  `json:"created_at"`
}

// HookDeliveryAttemptDTO 为单次投递尝试明细（严格脱敏，绝不含载荷、IP、堆栈或明文密钥）。
type HookDeliveryAttemptDTO struct {
	AttemptID    string  `json:"attempt_id"`
	AttemptNo    int     `json:"attempt_no"`
	HTTPStatus   *int    `json:"http_status"`
	ErrorCode    *string `json:"error_code"`
	IsReplay     bool    `json:"is_replay"`
	ReplayedBy   *string `json:"replayed_by"`
	ReplayReason *string `json:"replay_reason"`
	AttemptedAt  string  `json:"attempted_at"`
}

// HookDeliveryDetailDTO 为 GET /hooks/{id}/deliveries 返回的逐事件脱敏投递/死信记录。
type HookDeliveryDetailDTO struct {
	EventID             string                   `json:"event_id"`
	OriginalEventID     string                   `json:"original_event_id"`
	Event               string                   `json:"event"`
	Status              string                   `json:"status"`
	HTTPStatus          *int                     `json:"http_status"`
	Attempts            int                      `json:"attempts"`
	LastErrorCode       *string                  `json:"last_error_code"`
	LastAttemptID       *string                  `json:"last_attempt_id"`
	SuppressedReason    *string                  `json:"suppressed_reason"`
	ReplayedFromEventID *string                  `json:"replayed_from_event_id"`
	IsReplay            bool                     `json:"is_replay"`
	NextAt              *string                  `json:"next_at"`
	FinishedAt          *string                  `json:"finished_at"`
	DeadLetterAt        *string                  `json:"dead_letter_at"`
	CreatedAt           string                   `json:"created_at"`
	CanReplay           bool                     `json:"can_replay"`
	ReplayBlockedReason *string                  `json:"replay_blocked_reason"`
	AttemptHistory      []HookDeliveryAttemptDTO `json:"attempt_history"`
}

// WebhookDTO 对齐 contracts/openapi.yaml Hook 并扩展轮换元数据（绝不回显密钥或密文）。
type WebhookDTO struct {
	ID                  string               `json:"id"`
	URL                 string               `json:"url"`
	Events              []string             `json:"events"`
	Active              bool                 `json:"active"`
	KeyVersion          int                  `json:"key_version"`
	RotatedAt           *string              `json:"rotated_at"`
	PrevSecretExpiresAt *string              `json:"prev_secret_expires_at"`
	HasPreviousSecret   bool                 `json:"has_previous_secret"`
	LastDelivery        *HookDeliverySummary `json:"last_delivery"`
}

// IssueHookInput 对齐 contracts/openapi.yaml IssueHookInput。
type IssueHookInput struct {
	URL    string   `json:"url"`
	Events []string `json:"events"`
}

// RotateHookInput 描述密钥轮换请求体。
type RotateHookInput struct {
	GraceHours *int `json:"grace_hours"`
}

// ReplayHookDeliveryInput 描述人工显式重放请求体。
type ReplayHookDeliveryInput struct {
	Reason string `json:"reason"`
}

func webhookAAD(hookID uuid.UUID) []byte {
	return webhooks.AAD(hookID)
}

// ValidateWebhookURL 严格校验出站 Webhook 地址：仅 HTTPS、禁凭据、禁本地/内网/元数据主机与裸私网 IP。
func ValidateWebhookURL(raw string) (string, error) {
	return webhooks.ValidateURL(raw)
}

// ValidateWebhookEvents 校验并去重 Webhook 事件白名单。
func ValidateWebhookEvents(raw []string) ([]string, error) {
	return webhooks.ValidateEvents(raw)
}

// ComputeWebhookSignature 生成标准 HMAC-SHA256 签名头（t=<unix>,v1=<hex>）。
func ComputeWebhookSignature(secret string, timestamp int64, body []byte) string {
	return webhooks.ComputeSignature(secret, timestamp, body)
}

func mapHookDeliveryStatus(lastErrorCode, suppressedReason string, attempts int, httpStatus *int, finishedAt, deadLetterAt *time.Time) string {
	if strings.TrimSpace(suppressedReason) != "" {
		return "suppressed"
	}
	if lastErrorCode == webhooks.ErrDisabled.Error() && attempts == 0 {
		return "suppressed"
	}
	if finishedAt != nil && httpStatus != nil && *httpStatus >= 200 && *httpStatus < 300 {
		return "delivered"
	}
	if finishedAt != nil && deadLetterAt != nil {
		return "dead_letter"
	}
	if finishedAt != nil {
		return "failed"
	}
	return "retrying"
}

func strPtrIfNonEmpty(s string) *string {
	t := strings.TrimSpace(s)
	if t == "" {
		return nil
	}
	return &t
}

func timePtrRFC3339(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.UTC().Format(time.RFC3339)
	return &s
}

func sanitizeReplayReason(raw string) (string, error) {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) {
			if r == '\n' || r == '\r' || r == '\t' {
				b.WriteByte(' ')
			}
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	if len([]rune(clean)) > maxReplayReasonRunes {
		return "", errors.New("重放原因最多 240 个字符。")
	}
	return clean, nil
}

func requestIDOrNew(r *http.Request) string {
	if reqID := logx.RequestIDFromContext(r.Context()); reqID != "" {
		return reqID
	}
	return id.NewV7().String()
}

func hookReplayLockKey(endpointID, originalEventID uuid.UUID) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(endpointID.String() + ":" + originalEventID.String()))
	return int64(h.Sum64())
}

func hasEvent(events []string, name string) bool {
	target := strings.TrimSpace(name)
	for _, ev := range events {
		if strings.TrimSpace(ev) == target {
			return true
		}
	}
	return false
}

func parseHookListParams(r *http.Request) (limit int, afterID *uuid.UUID, err error) {
	limit = 50
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, convErr := strconv.Atoi(rawLim)
		if convErr != nil || n < 1 || n > 100 {
			return 0, nil, errors.New("limit 需为 1–100 之间的整数。")
		}
		limit = n
	}
	if rawCur := strings.TrimSpace(r.URL.Query().Get("cursor")); rawCur != "" {
		decoded, decErr := base64.RawURLEncoding.DecodeString(rawCur)
		if decErr != nil {
			return 0, nil, errors.New("分页游标无效。")
		}
		uid, parseErr := uuid.Parse(string(decoded))
		if parseErr != nil {
			return 0, nil, errors.New("分页游标无效。")
		}
		afterID = &uid
	}
	return limit, afterID, nil
}

type deliveryCursor struct {
	createdAt time.Time
	eventID   uuid.UUID
}

func parseHookDeliveryListParams(r *http.Request) (limit int, statusFilter string, cur *deliveryCursor, err error) {
	limit = 20
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, convErr := strconv.Atoi(rawLim)
		if convErr != nil || n < 1 || n > 100 {
			return 0, "", nil, errors.New("limit 需为 1–100 之间的整数。")
		}
		limit = n
	}
	statusFilter = strings.ToLower(strings.TrimSpace(r.URL.Query().Get("status")))
	if statusFilter == "" {
		statusFilter = "all"
	}
	switch statusFilter {
	case "all", "delivered", "retrying", "failed", "dead_letter", "suppressed":
	default:
		return 0, "", nil, errors.New("status 仅支持 all、delivered、retrying、failed、dead_letter 或 suppressed。")
	}
	if rawCur := strings.TrimSpace(r.URL.Query().Get("cursor")); rawCur != "" {
		decoded, decErr := base64.RawURLEncoding.DecodeString(rawCur)
		if decErr != nil {
			return 0, "", nil, errors.New("分页游标无效。")
		}
		tsStr, idStr, ok := strings.Cut(string(decoded), "|")
		if !ok {
			return 0, "", nil, errors.New("分页游标无效。")
		}
		nanos, pErr := strconv.ParseInt(tsStr, 10, 64)
		if pErr != nil {
			return 0, "", nil, errors.New("分页游标无效。")
		}
		evID, uErr := uuid.Parse(idStr)
		if uErr != nil {
			return 0, "", nil, errors.New("分页游标无效。")
		}
		cur = &deliveryCursor{
			createdAt: time.Unix(0, nanos).UTC(),
			eventID:   evID,
		}
	}
	return limit, statusFilter, cur, nil
}

func encodeDeliveryCursor(createdAt time.Time, eventID uuid.UUID) string {
	raw := strconv.FormatInt(createdAt.UTC().UnixNano(), 10) + "|" + eventID.String()
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func (s *Service) hookWorkspaceRole(ctx context.Context, wid, userID uuid.UUID) (role, state string, err error) {
	err = s.Pool.QueryRow(ctx, `
		SELECT m.role, w.state
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, userID, s.Config.Region).Scan(&role, &state)
	return role, state, err
}

// HandleListHooks 处理 GET /api/v1/workspaces/{wid}/hooks（仅 owner，仅返 active=true，不回显密钥）。
func (s *Service) HandleListHooks(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可查看和管理 Webhook 回调。")
		return
	}
	limit, afterID, err := parseHookListParams(r)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	now := time.Now().UTC()
	var rows pgx.Rows
	if afterID != nil {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT e.id, e.url, e.events, e.active,
			       e.key_version, e.rotated_at, e.prev_secret_expires_at, (e.prev_secret_cipher IS NOT NULL),
			       ld.event_id, ld.event_name, ld.attempts, ld.http_status, ld.next_at, ld.finished_at, ld.dead_letter_at, ld.created_at, ld.last_error_code, ld.suppressed_reason
			FROM webhook_endpoints e
			LEFT JOIN LATERAL (
				SELECT d.event_id,
				       COALESCE(o.payload->>'event', '') AS event_name,
				       d.attempts,
				       d.http_status,
				       d.next_at,
				       d.finished_at,
				       d.dead_letter_at,
				       o.created_at,
				       COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') AS last_error_code,
				       COALESCE(d.suppressed_reason, '') AS suppressed_reason
				FROM deliveries d
				JOIN outbox o ON o.id = d.event_id
				WHERE d.endpoint_id = e.id
				ORDER BY o.created_at DESC, d.event_id DESC
				LIMIT 1
			) ld ON true
			WHERE e.workspace_id = $1 AND e.active = true AND e.id < $2
			ORDER BY e.id DESC
			LIMIT $3
		`, wid, *afterID, limit+1)
	} else {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT e.id, e.url, e.events, e.active,
			       e.key_version, e.rotated_at, e.prev_secret_expires_at, (e.prev_secret_cipher IS NOT NULL),
			       ld.event_id, ld.event_name, ld.attempts, ld.http_status, ld.next_at, ld.finished_at, ld.dead_letter_at, ld.created_at, ld.last_error_code, ld.suppressed_reason
			FROM webhook_endpoints e
			LEFT JOIN LATERAL (
				SELECT d.event_id,
				       COALESCE(o.payload->>'event', '') AS event_name,
				       d.attempts,
				       d.http_status,
				       d.next_at,
				       d.finished_at,
				       d.dead_letter_at,
				       o.created_at,
				       COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') AS last_error_code,
				       COALESCE(d.suppressed_reason, '') AS suppressed_reason
				FROM deliveries d
				JOIN outbox o ON o.id = d.event_id
				WHERE d.endpoint_id = e.id
				ORDER BY o.created_at DESC, d.event_id DESC
				LIMIT 1
			) ld ON true
			WHERE e.workspace_id = $1 AND e.active = true
			ORDER BY e.id DESC
			LIMIT $2
		`, wid, limit+1)
	}
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]WebhookDTO, 0)
	for rows.Next() {
		var hid uuid.UUID
		var hookURL string
		var events []string
		var active bool
		var keyVersion int
		var rotatedAt *time.Time
		var prevExpAt *time.Time
		var hasPrevCipher bool
		var (
			ldEventID      *uuid.UUID
			ldEventName    *string
			ldAttempts     *int
			ldHTTPStatus   *int
			ldNextAt       *time.Time
			ldFinishedAt   *time.Time
			ldDeadLetterAt *time.Time
			ldCreatedAt    *time.Time
			ldErrCode      *string
			ldSuppressed   *string
		)
		if scanErr := rows.Scan(
			&hid, &hookURL, &events, &active,
			&keyVersion, &rotatedAt, &prevExpAt, &hasPrevCipher,
			&ldEventID, &ldEventName, &ldAttempts, &ldHTTPStatus, &ldNextAt, &ldFinishedAt, &ldDeadLetterAt, &ldCreatedAt, &ldErrCode, &ldSuppressed,
		); scanErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if events == nil {
			events = []string{}
		}
		if keyVersion < 1 {
			keyVersion = 1
		}
		hasPrevActive := hasPrevCipher && prevExpAt != nil && now.Before(prevExpAt.UTC())
		var prevExpResp *string
		if hasPrevActive {
			prevExpResp = timePtrRFC3339(prevExpAt)
		}
		var lastDelivery *HookDeliverySummary
		if ldEventID != nil && ldCreatedAt != nil {
			evName := ""
			if ldEventName != nil {
				evName = strings.TrimSpace(*ldEventName)
			}
			attempts := 0
			if ldAttempts != nil {
				attempts = *ldAttempts
			}
			errCode := ""
			if ldErrCode != nil {
				errCode = strings.TrimSpace(*ldErrCode)
			}
			supReason := ""
			if ldSuppressed != nil {
				supReason = strings.TrimSpace(*ldSuppressed)
			}
			lastDelivery = &HookDeliverySummary{
				EventID:          ldEventID.String(),
				Event:            evName,
				Status:           mapHookDeliveryStatus(errCode, supReason, attempts, ldHTTPStatus, ldFinishedAt, ldDeadLetterAt),
				HTTPStatus:       ldHTTPStatus,
				Attempts:         attempts,
				LastErrorCode:    strPtrIfNonEmpty(errCode),
				SuppressedReason: strPtrIfNonEmpty(supReason),
				NextAt:           timePtrRFC3339(ldNextAt),
				FinishedAt:       timePtrRFC3339(ldFinishedAt),
				CreatedAt:        ldCreatedAt.UTC().Format(time.RFC3339),
			}
		}
		items = append(items, WebhookDTO{
			ID:                  hid.String(),
			URL:                 hookURL,
			Events:              events,
			Active:              active,
			KeyVersion:          keyVersion,
			RotatedAt:           timePtrRFC3339(rotatedAt),
			PrevSecretExpiresAt: prevExpResp,
			HasPreviousSecret:   hasPrevActive,
			LastDelivery:        lastDelivery,
		})
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		lastID := items[len(items)-1].ID
		nextCursor = base64.RawURLEncoding.EncodeToString([]byte(lastID))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":            items,
		"next_cursor":      nextCursor,
		"delivery_enabled": s.Config.EnableWebhooks,
	})
}

// HandleCreateHook 处理 POST /api/v1/workspaces/{wid}/hooks（owner+stepup，active 空间，返 200 Issued{id,secret}）。
func (s *Service) HandleCreateHook(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可创建 Webhook 回调。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法新增回调。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	if s.Cipher == nil {
		// 严禁明文或弱加密落库，加密器缺失时严格 fail-closed
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "encryption_unavailable", "安全加密服务未就绪", "无法安全保存 Webhook 签名密钥，请稍后再试。", nil)
		return
	}

	var input IssueHookInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "回调参数格式无效。", nil)
		return
	}
	hookURL, err := ValidateWebhookURL(input.URL)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"url": err.Error()})
		return
	}
	events, err := ValidateWebhookEvents(input.Events)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"events": err.Error()})
		return
	}

	rawRand, _, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	secret := "whsec_" + rawRand
	hookID := id.NewV7()
	secretCipher, err := s.Cipher.Encrypt([]byte(secret), webhookAAD(hookID))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO webhook_endpoints (id, workspace_id, url, secret_cipher, events, active, key_version)
		VALUES ($1, $2, $3, $4, $5, true, 1)
	`, hookID, wid, hookURL, secretCipher, events); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid,
		ActorKind:   "user",
		ActorID:     &p.UserID,
		Event:       "webhook.created",
		ObjectKind:  "webhook",
		ObjectID:    &hookID,
		RequestID:   requestIDOrNew(r),
		Facts:       map[string]any{"events": events, "key_version": 1},
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":          hookID.String(),
		"secret":      secret,
		"key_version": 1,
	})
}

// HandleDeleteHook 处理 DELETE /api/v1/workspaces/{wid}/hooks/{id}（owner+stepup，active 空间，置 active=false）。
func (s *Service) HandleDeleteHook(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	hid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可停用 Webhook 回调。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法停用回调。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE webhook_endpoints
		SET active = false
		WHERE id = $1 AND workspace_id = $2 AND active = true
	`, hid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid,
		ActorKind:   "user",
		ActorID:     &p.UserID,
		Event:       "webhook.revoked",
		ObjectKind:  "webhook",
		ObjectID:    &hid,
		RequestID:   requestIDOrNew(r),
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleListHookDeliveries 处理 GET /api/v1/workspaces/{wid}/hooks/{id}/deliveries（仅 owner）。
func (s *Service) HandleListHookDeliveries(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	hid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可查看 Webhook 投递明细与死信。")
		return
	}
	limit, statusFilter, cur, err := parseHookDeliveryListParams(r)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	var endpointActive bool
	var endpointEvents []string
	err = s.Pool.QueryRow(r.Context(), `
		SELECT active, events
		FROM webhook_endpoints
		WHERE id = $1 AND workspace_id = $2
	`, hid, wid).Scan(&endpointActive, &endpointEvents)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	conds := []string{"d.endpoint_id = $1"}
	args := []any{hid}
	argIdx := 2

	switch statusFilter {
	case "suppressed":
		conds = append(conds, `(COALESCE(d.suppressed_reason, '') <> '' OR (COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') = 'webhook_delivery_disabled' AND d.attempts = 0))`)
	case "delivered":
		conds = append(conds, `(COALESCE(d.suppressed_reason, '') = '' AND d.finished_at IS NOT NULL AND d.http_status >= 200 AND d.http_status < 300)`)
	case "retrying":
		conds = append(conds, `(COALESCE(d.suppressed_reason, '') = '' AND NOT (COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') = 'webhook_delivery_disabled' AND d.attempts = 0) AND d.finished_at IS NULL)`)
	case "dead_letter":
		conds = append(conds, `(COALESCE(d.suppressed_reason, '') = '' AND d.finished_at IS NOT NULL AND d.dead_letter_at IS NOT NULL AND (d.http_status IS NULL OR d.http_status < 200 OR d.http_status >= 300))`)
	case "failed":
		conds = append(conds, `(COALESCE(d.suppressed_reason, '') = '' AND NOT (COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') = 'webhook_delivery_disabled' AND d.attempts = 0) AND d.finished_at IS NOT NULL AND (d.http_status IS NULL OR d.http_status < 200 OR d.http_status >= 300))`)
	}
	if cur != nil {
		conds = append(conds, fmt.Sprintf("(o.created_at, d.event_id) < ($%d, $%d)", argIdx, argIdx+1))
		args = append(args, cur.createdAt, cur.eventID)
		argIdx += 2
	}
	args = append(args, limit+1)

	query := fmt.Sprintf(`
		SELECT d.event_id,
		       COALESCE(o.payload->>'event', '') AS event_name,
		       d.attempts,
		       d.http_status,
		       COALESCE(NULLIF(d.last_error_code, ''), o.last_error_code, '') AS last_error_code,
		       d.last_attempt_id,
		       COALESCE(d.suppressed_reason, '') AS suppressed_reason,
		       d.replayed_from_event_id,
		       d.next_at,
		       d.finished_at,
		       d.dead_letter_at,
		       o.created_at,
		       COALESCE(orig.created_at, o.created_at) AS orig_created_at,
		       EXISTS (
		         SELECT 1 FROM deliveries d2
		         WHERE d2.endpoint_id = d.endpoint_id
		           AND d2.finished_at IS NULL
		           AND (
		             d2.event_id = COALESCE(d.replayed_from_event_id, d.event_id)
		             OR d2.replayed_from_event_id = COALESCE(d.replayed_from_event_id, d.event_id)
		           )
		       ) AS in_progress
		FROM deliveries d
		JOIN outbox o ON o.id = d.event_id
		LEFT JOIN outbox orig ON orig.id = d.replayed_from_event_id
		WHERE %s
		ORDER BY o.created_at DESC, d.event_id DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), argIdx)

	rows, err := s.Pool.Query(r.Context(), query, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	now := time.Now().UTC()
	items := make([]HookDeliveryDetailDTO, 0)
	cursorTimes := make([]time.Time, 0)
	origIDSet := make(map[uuid.UUID]struct{})
	origIDs := make([]uuid.UUID, 0)

	for rows.Next() {
		var (
			evID          uuid.UUID
			evName        string
			attempts      int
			httpStatus    *int
			errCode       string
			lastAttemptID *uuid.UUID
			supReason     string
			replayedFrom  *uuid.UUID
			nextAt        *time.Time
			finishedAt    *time.Time
			deadLetterAt  *time.Time
			createdAt     time.Time
			origCreatedAt time.Time
			inProgress    bool
		)
		if scanErr := rows.Scan(
			&evID, &evName, &attempts, &httpStatus, &errCode, &lastAttemptID, &supReason, &replayedFrom,
			&nextAt, &finishedAt, &deadLetterAt, &createdAt, &origCreatedAt, &inProgress,
		); scanErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		origID := evID
		isReplay := false
		var replayedFromStr *string
		if replayedFrom != nil && *replayedFrom != uuid.Nil {
			origID = *replayedFrom
			isReplay = true
			rs := replayedFrom.String()
			replayedFromStr = &rs
		}
		var lastAttemptStr *string
		if lastAttemptID != nil && *lastAttemptID != uuid.Nil {
			s := lastAttemptID.String()
			lastAttemptStr = &s
		}

		// 计算是否允许人工显式重放及精确阻断原因。
		var blockedReason string
		switch {
		case !s.Config.EnableWebhooks:
			blockedReason = webhooks.ErrDisabled.Error()
		case wsState != "active":
			blockedReason = "workspace_unavailable"
		case !endpointActive:
			blockedReason = "endpoint_inactive"
		case !hasEvent(endpointEvents, evName):
			blockedReason = "event_unsubscribed"
		case now.Sub(origCreatedAt) > webhookReplayRetention:
			blockedReason = "event_expired"
		case inProgress:
			blockedReason = "delivery_in_progress"
		}

		items = append(items, HookDeliveryDetailDTO{
			EventID:             evID.String(),
			OriginalEventID:     origID.String(),
			Event:               strings.TrimSpace(evName),
			Status:              mapHookDeliveryStatus(errCode, supReason, attempts, httpStatus, finishedAt, deadLetterAt),
			HTTPStatus:          httpStatus,
			Attempts:            attempts,
			LastErrorCode:       strPtrIfNonEmpty(errCode),
			LastAttemptID:       lastAttemptStr,
			SuppressedReason:    strPtrIfNonEmpty(supReason),
			ReplayedFromEventID: replayedFromStr,
			IsReplay:            isReplay,
			NextAt:              timePtrRFC3339(nextAt),
			FinishedAt:          timePtrRFC3339(finishedAt),
			DeadLetterAt:        timePtrRFC3339(deadLetterAt),
			CreatedAt:           createdAt.UTC().Format(time.RFC3339),
			CanReplay:           blockedReason == "",
			ReplayBlockedReason: strPtrIfNonEmpty(blockedReason),
			AttemptHistory:      make([]HookDeliveryAttemptDTO, 0),
		})
		cursorTimes = append(cursorTimes, createdAt)
		if _, exists := origIDSet[origID]; !exists {
			origIDSet[origID] = struct{}{}
			origIDs = append(origIDs, origID)
		}
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		lastCreatedAt := cursorTimes[limit-1]
		lastID := uuid.MustParse(items[limit-1].EventID)
		nextCursor = encodeDeliveryCursor(lastCreatedAt, lastID)
	}

	// 批量查询关联尝试明细（避免 N+1，每原事件最多返最近 20 次尝试，零载荷/零密钥）。
	if len(items) > 0 && len(origIDs) > 0 {
		attRows, attErr := s.Pool.Query(r.Context(), `
			SELECT event_id, attempt_id, attempt_no, http_status, COALESCE(error_code, ''),
			       is_replay, replayed_by, COALESCE(replay_reason, ''), attempted_at
			FROM webhook_delivery_attempts
			WHERE endpoint_id = $1 AND event_id = ANY($2)
			ORDER BY event_id, attempt_no DESC, attempted_at DESC
		`, hid, origIDs)
		if attErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		historyByOrig := make(map[string][]HookDeliveryAttemptDTO, len(origIDs))
		for attRows.Next() {
			var (
				evID        uuid.UUID
				attemptID   uuid.UUID
				attemptNo   int
				httpStatus  *int
				errCode     string
				isReplay    bool
				replayedBy  *uuid.UUID
				reason      string
				attemptedAt time.Time
			)
			if scanErr := attRows.Scan(&evID, &attemptID, &attemptNo, &httpStatus, &errCode, &isReplay, &replayedBy, &reason, &attemptedAt); scanErr != nil {
				attRows.Close()
				httpapi.WriteInternal(w, r)
				return
			}
			key := evID.String()
			if len(historyByOrig[key]) >= 20 {
				continue
			}
			var replayedByStr *string
			if replayedBy != nil && *replayedBy != uuid.Nil {
				s := replayedBy.String()
				replayedByStr = &s
			}
			historyByOrig[key] = append(historyByOrig[key], HookDeliveryAttemptDTO{
				AttemptID:    attemptID.String(),
				AttemptNo:    attemptNo,
				HTTPStatus:   httpStatus,
				ErrorCode:    strPtrIfNonEmpty(errCode),
				IsReplay:     isReplay,
				ReplayedBy:   replayedByStr,
				ReplayReason: strPtrIfNonEmpty(reason),
				AttemptedAt:  attemptedAt.UTC().Format(time.RFC3339),
			})
		}
		attRows.Close()
		for i := range items {
			if hist, ok := historyByOrig[items[i].OriginalEventID]; ok {
				items[i].AttemptHistory = hist
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":            items,
		"next_cursor":      nextCursor,
		"delivery_enabled": s.Config.EnableWebhooks,
		"endpoint_active":  endpointActive,
		"retention_days":   webhookReplayRetentionDays,
	})
}

// HandleReplayHookDelivery 处理 POST /api/v1/workspaces/{wid}/hooks/{id}/deliveries/{eventId}/replay。
// 强制校验 owner + active 空间 + step-up + Idempotency-Key + 全局开关 + 端点活跃 + 仍订阅 + 7天保留期 + 非处理中。
func (s *Service) HandleReplayHookDelivery(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	hid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	targetEvID, err3 := uuid.Parse(chi.URLParam(r, "eventId"))
	if err1 != nil || err2 != nil || err3 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可执行 Webhook 显式重放。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法重放事件。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	if strings.TrimSpace(r.Header.Get(httpapi.IdempotencyHeaderName)) == "" {
		httpapi.WriteBadRequest(w, r, "显式重放必须携带 Idempotency-Key 请求头以防重复提交。", map[string]string{
			"Idempotency-Key": "必填",
		})
		return
	}

	var input ReplayHookDeliveryInput
	if r.Body != nil {
		rawBody, readErr := io.ReadAll(io.LimitReader(r.Body, 4096))
		if readErr != nil {
			httpapi.WriteBadRequest(w, r, "无法读取请求体。", nil)
			return
		}
		if strings.TrimSpace(string(rawBody)) != "" {
			if err := jsonx.DecodeStrict(strings.NewReader(string(rawBody)), &input); err != nil {
				httpapi.WriteBadRequest(w, r, "重放参数格式无效。", nil)
				return
			}
		}
	}
	reason, err := sanitizeReplayReason(input.Reason)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"reason": err.Error()})
		return
	}

	if !s.Config.EnableWebhooks {
		httpapi.WriteConflict(w, r, webhooks.ErrDisabled.Error(), "系统投递已关闭", "当前环境未启用出站 Webhook 投递，无法重放事件。")
		return
	}

	var (
		originalEventID uuid.UUID
		replayEventID   uuid.UUID
		attemptID       uuid.UUID
		eventName       string
	)
	now := time.Now().UTC()
	var problemErr func()

	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var endpointActive bool
		var endpointEvents []string
		err := pgtx.QueryRow(r.Context(), `
			SELECT active, events
			FROM webhook_endpoints
			WHERE id = $1 AND workspace_id = $2
			FOR SHARE
		`, hid, wid).Scan(&endpointActive, &endpointEvents)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				problemErr = func() { httpapi.WriteNotFound(w, r) }
				return nil
			}
			return err
		}
		if !endpointActive {
			problemErr = func() {
				httpapi.WriteConflict(w, r, "endpoint_inactive", "端点已停用", "当前回调端点已停用，请先启用新端点后处理，无法重放。")
			}
			return nil
		}

		// 查找目标投递行并追溯到最初的原事件（确保 X-Linketic-Delivery 始终一致）。
		var replayedFrom *uuid.UUID
		err = pgtx.QueryRow(r.Context(), `
			SELECT replayed_from_event_id
			FROM deliveries
			WHERE endpoint_id = $1 AND event_id = $2
		`, hid, targetEvID).Scan(&replayedFrom)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				problemErr = func() { httpapi.WriteNotFound(w, r) }
				return nil
			}
			return err
		}
		originalEventID = targetEvID
		if replayedFrom != nil && *replayedFrom != uuid.Nil {
			originalEventID = *replayedFrom
		}

		// 同端点 + 同原事件加事务级建议锁，彻底杜绝并发双击生成两条重放。
		if _, err := pgtx.Exec(r.Context(), `SELECT pg_advisory_xact_lock($1)`, hookReplayLockKey(hid, originalEventID)); err != nil {
			return err
		}

		var payloadBytes []byte
		var origCreatedAt time.Time
		err = pgtx.QueryRow(r.Context(), `
			SELECT payload, created_at
			FROM outbox
			WHERE id = $1 AND workspace_id = $2 AND topic = $3
		`, originalEventID, wid, webhooks.TopicDispatch).Scan(&payloadBytes, &origCreatedAt)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				problemErr = func() { httpapi.WriteNotFound(w, r) }
				return nil
			}
			return err
		}
		var origPayload struct {
			Event      string         `json:"event"`
			OccurredAt string         `json:"occurred_at"`
			Data       map[string]any `json:"data"`
		}
		if err := json.Unmarshal(payloadBytes, &origPayload); err != nil || !AllowedWebhookEvents[strings.TrimSpace(origPayload.Event)] {
			problemErr = func() {
				httpapi.WriteConflict(w, r, "invalid_event_payload", "事件载荷不可重放", "该历史事件载荷异常或不再受支持，无法重放。")
			}
			return nil
		}
		eventName = strings.TrimSpace(origPayload.Event)

		if !hasEvent(endpointEvents, eventName) {
			problemErr = func() {
				httpapi.WriteConflict(w, r, "event_unsubscribed", "端点已取消订阅该事件", "当前端点已不再订阅该事件类型，为避免意外推送已拒绝重放。")
			}
			return nil
		}
		if now.Sub(origCreatedAt) > webhookReplayRetention {
			problemErr = func() {
				httpx.WriteProblem(w, r, http.StatusGone, "webhook_event_expired", "事件已超重放保留期", "仅支持重放最近 7 天内产生的历史事件。", nil)
			}
			return nil
		}

		var inProgress bool
		if err := pgtx.QueryRow(r.Context(), `
			SELECT EXISTS (
				SELECT 1 FROM deliveries
				WHERE endpoint_id = $1
				  AND finished_at IS NULL
				  AND (event_id = $2 OR replayed_from_event_id = $2)
			)
		`, hid, originalEventID).Scan(&inProgress); err != nil {
			return err
		}
		if inProgress {
			problemErr = func() {
				httpapi.WriteConflict(w, r, "delivery_in_progress", "事件仍在投递处理中", "该事件当前仍有未完成的重试或重放任务，请等待终态后再操作。")
			}
			return nil
		}

		attemptID = id.NewV7()
		replayEventID, err = webhooks.EnqueueReplayTx(r.Context(), pgtx, webhooks.ReplayEnqueueRequest{
			WorkspaceID:     wid,
			EndpointID:      hid,
			OriginalEventID: originalEventID,
			AttemptID:       attemptID,
			EventName:       eventName,
			OccurredAt:      origPayload.OccurredAt,
			Data:            origPayload.Data,
			ReplayedBy:      p.UserID,
			ReplayReason:    reason,
		})
		if err != nil {
			return err
		}

		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid,
			ActorKind:   "user",
			ActorID:     &p.UserID,
			Event:       "webhook.delivery_replayed",
			ObjectKind:  "webhook",
			ObjectID:    &hid,
			RequestID:   requestIDOrNew(r),
			Facts: map[string]any{
				"original_event_id": originalEventID.String(),
				"replay_event_id":   replayEventID.String(),
				"attempt_id":        attemptID.String(),
				"event_name":        eventName,
				"reason":            reason,
			},
		})
		return err
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if problemErr != nil {
		problemErr()
		return
	}

	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"event_id":        originalEventID.String(),
		"replay_event_id": replayEventID.String(),
		"attempt_id":      attemptID.String(),
		"status":          "queued",
	})
}

// HandleRotateHook 处理 POST /api/v1/workspaces/{wid}/hooks/{id}/rotate（owner+stepup，active 空间）。
// 返回一次新明文 secret、key_version、rotated_at 与旧密钥过期时间 prev_secret_expires_at。
func (s *Service) HandleRotateHook(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	hid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可轮换 Webhook 签名密钥。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法轮换密钥。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	if s.Cipher == nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "encryption_unavailable", "安全加密服务未就绪", "无法安全保存新的 Webhook 签名密钥，请稍后再试。", nil)
		return
	}

	var input RotateHookInput
	if r.Body != nil {
		rawBody, readErr := io.ReadAll(io.LimitReader(r.Body, 4096))
		if readErr != nil {
			httpapi.WriteBadRequest(w, r, "无法读取请求体。", nil)
			return
		}
		if strings.TrimSpace(string(rawBody)) != "" {
			if err := jsonx.DecodeStrict(strings.NewReader(string(rawBody)), &input); err != nil {
				httpapi.WriteBadRequest(w, r, "轮换参数格式无效。", nil)
				return
			}
		}
	}
	graceHours := defaultRotateGraceHours
	if input.GraceHours != nil {
		graceHours = *input.GraceHours
	}
	if graceHours < 0 || graceHours > maxRotateGraceHours {
		httpapi.WriteBadRequest(w, r, "过渡期 grace_hours 需为 0–168 之间的整数小时。", map[string]string{
			"grace_hours": "范围 0–168",
		})
		return
	}

	rawRand, _, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	newSecret := "whsec_" + rawRand
	newCipher, err := s.Cipher.Encrypt([]byte(newSecret), webhookAAD(hid))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	now := time.Now().UTC()
	var prevExpAt *time.Time
	var prevExpArg any
	if graceHours > 0 {
		exp := now.Add(time.Duration(graceHours) * time.Hour)
		prevExpAt = &exp
		prevExpArg = exp
	}

	var (
		newVersion int
		notFound   bool
	)
	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var oldCipher []byte
		var oldVersion int
		err := pgtx.QueryRow(r.Context(), `
			SELECT secret_cipher, key_version
			FROM webhook_endpoints
			WHERE id = $1 AND workspace_id = $2 AND active = true
			FOR UPDATE
		`, hid, wid).Scan(&oldCipher, &oldVersion)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				notFound = true
				return nil
			}
			return err
		}
		if oldVersion < 1 {
			oldVersion = 1
		}
		newVersion = oldVersion + 1
		var prevCipherArg any
		if graceHours > 0 {
			prevCipherArg = oldCipher
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE webhook_endpoints
			SET secret_cipher = $3,
			    prev_secret_cipher = $4,
			    prev_secret_expires_at = $5,
			    rotated_at = $6,
			    key_version = $7
			WHERE id = $1 AND workspace_id = $2
		`, hid, wid, newCipher, prevCipherArg, prevExpArg, now, newVersion); err != nil {
			return err
		}
		facts := map[string]any{
			"key_version": newVersion,
			"grace_hours": graceHours,
		}
		if prevExpAt != nil {
			facts["prev_secret_expires_at"] = prevExpAt.UTC().Format(time.RFC3339)
		}
		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid,
			ActorKind:   "user",
			ActorID:     &p.UserID,
			Event:       "webhook.secret_rotated",
			ObjectKind:  "webhook",
			ObjectID:    &hid,
			RequestID:   requestIDOrNew(r),
			Facts:       facts,
		})
		return err
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if notFound {
		httpapi.WriteNotFound(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":                     hid.String(),
		"secret":                 newSecret,
		"key_version":            newVersion,
		"rotated_at":             now.Format(time.RFC3339),
		"prev_secret_expires_at": timePtrRFC3339(prevExpAt),
	})
}

// HandleRevokePreviousHookSecret 处理 POST /api/v1/workspaces/{wid}/hooks/{id}/revoke-previous-secret（owner+stepup）。
func (s *Service) HandleRevokePreviousHookSecret(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	hid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.hookWorkspaceRole(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可废止 Webhook 旧签名密钥。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法操作。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}

	var (
		notFound bool
		revoked  bool
	)
	now := time.Now().UTC()
	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var hasPrevCipher bool
		var prevExpAt *time.Time
		var keyVersion int
		err := pgtx.QueryRow(r.Context(), `
			SELECT (prev_secret_cipher IS NOT NULL), prev_secret_expires_at, key_version
			FROM webhook_endpoints
			WHERE id = $1 AND workspace_id = $2 AND active = true
			FOR UPDATE
		`, hid, wid).Scan(&hasPrevCipher, &prevExpAt, &keyVersion)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				notFound = true
				return nil
			}
			return err
		}
		revoked = hasPrevCipher && prevExpAt != nil && now.Before(prevExpAt.UTC())
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE webhook_endpoints
			SET prev_secret_cipher = NULL,
			    prev_secret_expires_at = NULL
			WHERE id = $1 AND workspace_id = $2
		`, hid, wid); err != nil {
			return err
		}
		if revoked {
			_, err = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid,
				ActorKind:   "user",
				ActorID:     &p.UserID,
				Event:       "webhook.previous_secret_revoked",
				ObjectKind:  "webhook",
				ObjectID:    &hid,
				RequestID:   requestIDOrNew(r),
				Facts:       map[string]any{"key_version": keyVersion},
			})
			return err
		}
		return nil
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if notFound {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{
		"ok":      true,
		"revoked": revoked,
	})
}

// WebhookDeliveryRequest 描述单次出站 Webhook 签名投递请求。
type WebhookDeliveryRequest = webhooks.DeliveryRequest

// NewSafeWebhookHTTPClient 返回带连接级防 SSRF 与禁重定向保护的出站 HTTP 客户端。
func NewSafeWebhookHTTPClient(timeout time.Duration) *http.Client {
	return webhooks.NewSafeHTTPClient(timeout)
}

// DeliverWebhook 受 Config.EnableWebhooks 门禁控制的 HMAC-SHA256 签名出站投递核心函数。
// 调用方传入 nil client 时默认使用带连接级 SSRF 防护与禁重定向的客户端。
func (s *Service) DeliverWebhook(ctx context.Context, client *http.Client, req WebhookDeliveryRequest) (int, error) {
	if !s.Config.EnableWebhooks {
		return 0, ErrWebhookDisabled
	}
	return webhooks.DeliverSigned(ctx, client, req)
}

func deliverWebhookSigned(ctx context.Context, client *http.Client, req WebhookDeliveryRequest, skipSSRFValidation bool) (int, error) {
	if !skipSSRFValidation {
		return webhooks.DeliverSigned(ctx, client, req)
	}
	// 仅兼容既有单元测试使用本地 httptest.NewServer 校验签名头格式；生产路径始终经 DeliverWebhook 强制校验。
	if !AllowedWebhookEvents[strings.TrimSpace(req.EventName)] {
		return 0, fmt.Errorf("不支持的出站事件：%s", req.EventName)
	}
	if strings.TrimSpace(req.Secret) == "" {
		return 0, errors.New("缺少 Webhook 签名密钥")
	}
	now := req.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	sig := webhooks.ComputeDualSignature(req.Secret, req.PreviousSecret, now.Unix(), req.Payload)
	keyVersion := req.KeyVersion
	if keyVersion < 1 {
		keyVersion = 1
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSpace(req.TargetURL), strings.NewReader(string(req.Payload)))
	if err != nil {
		return 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	httpReq.Header.Set("User-Agent", "Linketic-Webhook/1.0")
	httpReq.Header.Set("X-Linketic-Event", strings.TrimSpace(req.EventName))
	httpReq.Header.Set("X-Linketic-Delivery", req.EventID.String())
	if req.AttemptID != uuid.Nil {
		httpReq.Header.Set("X-Linketic-Attempt", req.AttemptID.String())
	}
	httpReq.Header.Set("X-Linketic-Timestamp", strconv.FormatInt(now.Unix(), 10))
	httpReq.Header.Set("X-Linketic-Signature-Version", webhooks.SignatureVersion)
	httpReq.Header.Set("X-Linketic-Key-Version", strconv.Itoa(keyVersion))
	httpReq.Header.Set("X-Linketic-Signature", sig)
	if client == nil {
		client = NewSafeWebhookHTTPClient(5 * time.Second)
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return 0, err
	}
	defer func() { _ = resp.Body.Close() }()
	return resp.StatusCode, nil
}
