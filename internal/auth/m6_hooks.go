package auth

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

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
	"github.com/linketic/linketic/internal/webhooks"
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
	EventID    string  `json:"event_id"`
	Event      string  `json:"event"`
	Status     string  `json:"status"`
	HTTPStatus *int    `json:"http_status"`
	Attempts   int     `json:"attempts"`
	NextAt     *string `json:"next_at"`
	FinishedAt *string `json:"finished_at"`
	CreatedAt  string  `json:"created_at"`
}

// WebhookDTO 对齐 contracts/openapi.yaml Hook（绝不回显密钥或密文）。
type WebhookDTO struct {
	ID           string               `json:"id"`
	URL          string               `json:"url"`
	Events       []string             `json:"events"`
	Active       bool                 `json:"active"`
	LastDelivery *HookDeliverySummary `json:"last_delivery"`
}

// IssueHookInput 对齐 contracts/openapi.yaml IssueHookInput。
type IssueHookInput struct {
	URL    string   `json:"url"`
	Events []string `json:"events"`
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

func mapHookDeliveryStatus(lastErrorCode string, attempts int, httpStatus *int, finishedAt *time.Time) string {
	if lastErrorCode == webhooks.ErrDisabled.Error() && attempts == 0 {
		return "suppressed"
	}
	if finishedAt != nil && httpStatus != nil && *httpStatus >= 200 && *httpStatus < 300 {
		return "delivered"
	}
	if finishedAt != nil {
		return "failed"
	}
	return "retrying"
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

	var rows pgx.Rows
	if afterID != nil {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT e.id, e.url, e.events, e.active,
			       ld.event_id, ld.event_name, ld.attempts, ld.http_status, ld.next_at, ld.finished_at, ld.created_at, ld.last_error_code
			FROM webhook_endpoints e
			LEFT JOIN LATERAL (
				SELECT d.event_id,
				       COALESCE(o.payload->>'event', '') AS event_name,
				       d.attempts,
				       d.http_status,
				       d.next_at,
				       d.finished_at,
				       o.created_at,
				       COALESCE(o.last_error_code, '') AS last_error_code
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
			       ld.event_id, ld.event_name, ld.attempts, ld.http_status, ld.next_at, ld.finished_at, ld.created_at, ld.last_error_code
			FROM webhook_endpoints e
			LEFT JOIN LATERAL (
				SELECT d.event_id,
				       COALESCE(o.payload->>'event', '') AS event_name,
				       d.attempts,
				       d.http_status,
				       d.next_at,
				       d.finished_at,
				       o.created_at,
				       COALESCE(o.last_error_code, '') AS last_error_code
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
		var (
			ldEventID    *uuid.UUID
			ldEventName  *string
			ldAttempts   *int
			ldHTTPStatus *int
			ldNextAt     *time.Time
			ldFinishedAt *time.Time
			ldCreatedAt  *time.Time
			ldErrCode    *string
		)
		if scanErr := rows.Scan(
			&hid, &hookURL, &events, &active,
			&ldEventID, &ldEventName, &ldAttempts, &ldHTTPStatus, &ldNextAt, &ldFinishedAt, &ldCreatedAt, &ldErrCode,
		); scanErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if events == nil {
			events = []string{}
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
			var nextAtStr *string
			if ldNextAt != nil {
				s := ldNextAt.UTC().Format(time.RFC3339)
				nextAtStr = &s
			}
			var finAtStr *string
			if ldFinishedAt != nil {
				s := ldFinishedAt.UTC().Format(time.RFC3339)
				finAtStr = &s
			}
			lastDelivery = &HookDeliverySummary{
				EventID:    ldEventID.String(),
				Event:      evName,
				Status:     mapHookDeliveryStatus(errCode, attempts, ldHTTPStatus, ldFinishedAt),
				HTTPStatus: ldHTTPStatus,
				Attempts:   attempts,
				NextAt:     nextAtStr,
				FinishedAt: finAtStr,
				CreatedAt:  ldCreatedAt.UTC().Format(time.RFC3339),
			}
		}
		items = append(items, WebhookDTO{
			ID:           hid.String(),
			URL:          hookURL,
			Events:       events,
			Active:       active,
			LastDelivery: lastDelivery,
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
		INSERT INTO webhook_endpoints (id, workspace_id, url, secret_cipher, events, active)
		VALUES ($1, $2, $3, $4, $5, true)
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
		RequestID:   logx.RequestIDFromContext(r.Context()),
		Facts:       map[string]any{"events": events},
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":     hookID.String(),
		"secret": secret,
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
		RequestID:   logx.RequestIDFromContext(r.Context()),
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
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
	sig := ComputeWebhookSignature(req.Secret, now.Unix(), req.Payload)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSpace(req.TargetURL), strings.NewReader(string(req.Payload)))
	if err != nil {
		return 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	httpReq.Header.Set("User-Agent", "Linketic-Webhook/1.0")
	httpReq.Header.Set("X-Linketic-Event", strings.TrimSpace(req.EventName))
	httpReq.Header.Set("X-Linketic-Delivery", req.EventID.String())
	httpReq.Header.Set("X-Linketic-Timestamp", strconv.FormatInt(now.Unix(), 10))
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
