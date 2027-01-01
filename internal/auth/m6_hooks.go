package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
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
)

// AllowedWebhookEvents 为工作空间 Webhook 订阅事件白名单（与控制台前端勾选项严格对齐）。
var AllowedWebhookEvents = map[string]bool{
	"resource.created": true,
	"resource.updated": true,
	"resource.deleted": true,
	"domain.verified":  true,
	"domain.active":    true,
	"file.scanned":     true,
	"file.rejected":    true,
}

var (
	// ErrWebhookDisabled 表示当前环境未启用出站 Webhook 投递（ENABLE_WEBHOOKS=false）。
	ErrWebhookDisabled = errors.New("webhook_delivery_disabled")
	// ErrWebhookUnsafeURL 表示目标 Webhook URL 不符合 HTTPS 或防 SSRF 安全策略。
	ErrWebhookUnsafeURL = errors.New("webhook_unsafe_url")
)

var (
	webhookCGNATPrefix = netip.MustParsePrefix("100.64.0.0/10")
	webhookTestNet1    = netip.MustParsePrefix("192.0.2.0/24")
	webhookTestNet2    = netip.MustParsePrefix("198.51.100.0/24")
	webhookTestNet3    = netip.MustParsePrefix("203.0.113.0/24")
)

// WebhookDTO 对齐 contracts/openapi.yaml Hook（绝不回显密钥或密文）。
type WebhookDTO struct {
	ID     string   `json:"id"`
	URL    string   `json:"url"`
	Events []string `json:"events"`
	Active bool     `json:"active"`
}

// IssueHookInput 对齐 contracts/openapi.yaml IssueHookInput。
type IssueHookInput struct {
	URL    string   `json:"url"`
	Events []string `json:"events"`
}

func webhookAAD(hookID uuid.UUID) []byte {
	return []byte("webhook:" + hookID.String())
}

// ValidateWebhookURL 严格校验出站 Webhook 地址：仅 HTTPS、禁凭据、禁本地/内网/元数据主机与裸私网 IP。
func ValidateWebhookURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.ContainsAny(trimmed, " \t\r\n") {
		return "", fmt.Errorf("%w：回调地址格式无效", ErrWebhookUnsafeURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w：回调地址格式无效", ErrWebhookUnsafeURL)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("%w：回调地址必须使用 HTTPS 协议", ErrWebhookUnsafeURL)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w：回调地址禁止包含用户名或密码", ErrWebhookUnsafeURL)
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	if host == "" {
		return "", fmt.Errorf("%w：回调地址缺少有效主机名", ErrWebhookUnsafeURL)
	}
	if isForbiddenWebhookHost(host) {
		return "", fmt.Errorf("%w：回调地址禁止指向本地、内网或云元数据服务", ErrWebhookUnsafeURL)
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if isBlockedWebhookIP(addr, false) {
			return "", fmt.Errorf("%w：回调地址禁止指向私有、回环或保留 IP", ErrWebhookUnsafeURL)
		}
	}
	return u.String(), nil
}

func isForbiddenWebhookHost(host string) bool {
	if host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") ||
		host == "metadata.google.internal" ||
		host == "metadata" {
		return true
	}
	return false
}

// isBlockedWebhookIP 校验目标 IP 是否属于回环、内网、链路本地、云元数据或保留地址。
// allowTestNet 仅用于单测本地可控回环之外的逻辑验证，生产出站始终为 false。
func isBlockedWebhookIP(addr netip.Addr, allowTestNet bool) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return true
	}
	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() ||
		addr.IsInterfaceLocalMulticast() {
		return true
	}
	if webhookCGNATPrefix.Contains(addr) {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		// 0.0.0.0/8, 240.0.0.0/4, 198.18.0.0/15（基准测试网）
		if b[0] == 0 || b[0] >= 240 || (b[0] == 198 && (b[1] == 18 || b[1] == 19)) {
			return true
		}
		if !allowTestNet && (webhookTestNet1.Contains(addr) || webhookTestNet2.Contains(addr) || webhookTestNet3.Contains(addr)) {
			return true
		}
	}
	return false
}

// ValidateWebhookEvents 校验并去重 Webhook 事件白名单。
func ValidateWebhookEvents(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("请至少选择一个订阅事件。")
	}
	if len(raw) > 100 {
		return nil, errors.New("单次订阅事件数量超出上限。")
	}
	out := make([]string, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, ev := range raw {
		e := strings.TrimSpace(ev)
		if !AllowedWebhookEvents[e] {
			return nil, fmt.Errorf("不支持的订阅事件：%s", e)
		}
		if _, dup := seen[e]; dup {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
	}
	return out, nil
}

// ComputeWebhookSignature 生成标准 HMAC-SHA256 签名头（t=<unix>,v1=<hex>）。
func ComputeWebhookSignature(secret string, timestamp int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(timestamp, 10)))
	mac.Write([]byte("."))
	mac.Write(body)
	return fmt.Sprintf("t=%d,v1=%s", timestamp, hex.EncodeToString(mac.Sum(nil)))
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
			SELECT id, url, events, active
			FROM webhook_endpoints
			WHERE workspace_id = $1 AND active = true AND id < $2
			ORDER BY id DESC
			LIMIT $3
		`, wid, *afterID, limit+1)
	} else {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT id, url, events, active
			FROM webhook_endpoints
			WHERE workspace_id = $1 AND active = true
			ORDER BY id DESC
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
		if scanErr := rows.Scan(&hid, &hookURL, &events, &active); scanErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if events == nil {
			events = []string{}
		}
		items = append(items, WebhookDTO{
			ID:     hid.String(),
			URL:    hookURL,
			Events: events,
			Active: active,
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
		"items":       items,
		"next_cursor": nextCursor,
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
type WebhookDeliveryRequest struct {
	EndpointID uuid.UUID
	EventID    uuid.UUID
	EventName  string
	TargetURL  string
	Secret     string
	Payload    []byte
	Now        time.Time
}

// NewSafeWebhookHTTPClient 返回带连接级防 SSRF 与禁重定向保护的出站 HTTP 客户端。
func NewSafeWebhookHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 0,
		Control: func(_, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return ErrWebhookUnsafeURL
			}
			addr, err := netip.ParseAddr(host)
			if err != nil || isBlockedWebhookIP(addr, false) {
				return ErrWebhookUnsafeURL
			}
			return nil
		},
	}
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		DisableKeepAlives:     true,
		TLSHandshakeTimeout:   timeout,
		ResponseHeaderTimeout: timeout,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// DeliverWebhook 受 Config.EnableWebhooks 门禁控制的 HMAC-SHA256 签名出站投递核心函数。
// 调用方传入 nil client 时默认使用带连接级 SSRF 防护与禁重定向的客户端。
func (s *Service) DeliverWebhook(ctx context.Context, client *http.Client, req WebhookDeliveryRequest) (int, error) {
	if !s.Config.EnableWebhooks {
		return 0, ErrWebhookDisabled
	}
	return deliverWebhookSigned(ctx, client, req, false)
}

func deliverWebhookSigned(ctx context.Context, client *http.Client, req WebhookDeliveryRequest, skipSSRFValidation bool) (int, error) {
	if !AllowedWebhookEvents[strings.TrimSpace(req.EventName)] {
		return 0, fmt.Errorf("不支持的出站事件：%s", req.EventName)
	}
	target := strings.TrimSpace(req.TargetURL)
	if !skipSSRFValidation {
		validated, err := ValidateWebhookURL(target)
		if err != nil {
			return 0, err
		}
		target = validated
	}
	if strings.TrimSpace(req.Secret) == "" {
		return 0, errors.New("缺少 Webhook 签名密钥")
	}
	if client == nil {
		client = NewSafeWebhookHTTPClient(5 * time.Second)
	}
	now := req.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	sig := ComputeWebhookSignature(req.Secret, now.Unix(), req.Payload)

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(req.Payload))
	if err != nil {
		return 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	httpReq.Header.Set("User-Agent", "Linketic-Webhook/1.0")
	httpReq.Header.Set("X-Linketic-Event", req.EventName)
	httpReq.Header.Set("X-Linketic-Delivery", req.EventID.String())
	httpReq.Header.Set("X-Linketic-Timestamp", strconv.FormatInt(now.Unix(), 10))
	httpReq.Header.Set("X-Linketic-Signature", sig)

	resp, err := client.Do(httpReq)
	if err != nil {
		return 0, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	return resp.StatusCode, nil
}
