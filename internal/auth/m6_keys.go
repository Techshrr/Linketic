package auth

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/settings"
)

// AllowedAPIKeyScopes 为 M6 支持的最小权限白名单（默认建议只读 resources.read）。
var AllowedAPIKeyScopes = map[string]bool{
	"resources.read":  true,
	"resources.write": true,
	"files.read":      true,
	"files.write":     true,
	"domains.read":    true,
	"analytics.read":  true,
	"jobs.read":       true,
}

// SetRedis 注入 Redis 客户端用于开放 API 密钥分钟级限流（AT-053）。
func (s *Service) SetRedis(rdb *goredis.Client) {
	s.Redis = rdb
}

// HandleListKeys 处理 GET /api/v1/workspaces/{wid}/keys（仅 owner）。
func (s *Service) HandleListKeys(w http.ResponseWriter, r *http.Request) {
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
	var role string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, p.UserID, s.Config.Region).Scan(&role); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可查看和管理开发者密钥。")
		return
	}

	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, label, prefix, scopes, expires_at, last_used_at
		FROM api_keys
		WHERE workspace_id = $1 AND revoked_at IS NULL
		ORDER BY expires_at DESC
		LIMIT 100
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0)
	for rows.Next() {
		var kid uuid.UUID
		var label, prefix string
		var scopes []string
		var exp time.Time
		var lastUsed *time.Time
		if rows.Scan(&kid, &label, &prefix, &scopes, &exp, &lastUsed) == nil {
			if scopes == nil {
				scopes = []string{}
			}
			item := map[string]any{
				"id":         kid.String(),
				"label":      label,
				"prefix":     prefix,
				"scopes":     scopes,
				"expires_at": exp.UTC().Format(time.RFC3339),
			}
			if lastUsed != nil {
				item["last_used_at"] = lastUsed.UTC().Format(time.RFC3339)
			}
			items = append(items, item)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// IssueKeyInput 严格对齐 contracts/openapi.yaml IssueKeyInput。
type IssueKeyInput struct {
	Label     string   `json:"label"`
	Scopes    []string `json:"scopes"`
	ExpiresAt string   `json:"expires_at"`
}

// HandleIssueKey 处理 POST /api/v1/workspaces/{wid}/keys（owner+stepup，明文仅本次返回）。
func (s *Service) HandleIssueKey(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagAPIKeysEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "API 密钥功能已关闭", "平台当前已暂停签发新的开发者密钥，请稍后再试。")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var role string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, p.UserID, s.Config.Region).Scan(&role); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可创建开发者密钥。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}

	var input IssueKeyInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "密钥参数无效："+err.Error(), nil)
		return
	}
	label := strings.TrimSpace(input.Label)
	if label == "" || len([]rune(label)) > 80 {
		httpapi.WriteBadRequest(w, r, "密钥名称需在 1–80 个字符之间。", nil)
		return
	}
	if len(input.Scopes) == 0 {
		httpapi.WriteBadRequest(w, r, "请至少选择一个权限范围。", nil)
		return
	}
	cleanScopes := make([]string, 0, len(input.Scopes))
	seen := map[string]bool{}
	for _, sc := range input.Scopes {
		sc = strings.TrimSpace(sc)
		if !AllowedAPIKeyScopes[sc] {
			httpapi.WriteBadRequest(w, r, "不支持的权限范围："+sc, nil)
			return
		}
		if !seen[sc] {
			seen[sc] = true
			cleanScopes = append(cleanScopes, sc)
		}
	}
	exp, err := time.Parse(time.RFC3339, strings.TrimSpace(input.ExpiresAt))
	if err != nil || !exp.After(time.Now().UTC()) {
		httpapi.WriteBadRequest(w, r, "过期时间必须是未来的 RFC 3339 UTC 时间。", nil)
		return
	}

	rawRand, _, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	prefixTag := "lk_live_"
	if s.Config.IsDevOrTest() {
		prefixTag = "lk_test_"
	}
	secret := prefixTag + rawRand
	displayPrefix := secret[:min(len(secret), 16)]
	digest := crypto.SHA256Bytes([]byte(secret))
	keyID := id.NewV7()

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO api_keys (id, workspace_id, created_by, label, prefix, digest, scopes, expires_at)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
	`, keyID, wid, p.UserID, label, displayPrefix, digest, cleanScopes, exp.UTC()); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "api_key.issued", ObjectKind: "api_key", ObjectID: &keyID,
		RequestID: logx.RequestIDFromContext(r.Context()),
		Facts:     map[string]any{"prefix": displayPrefix, "scopes": cleanScopes},
	})
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"id":     keyID.String(),
		"secret": secret,
	})
}

// HandleRevokeKey 处理 DELETE /api/v1/workspaces/{wid}/keys/{id}（owner+stepup）。
func (s *Service) HandleRevokeKey(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	kid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var role string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, p.UserID, s.Config.Region).Scan(&role); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可撤销开发者密钥。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL
	`, kid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "api_key.revoked", ObjectKind: "api_key", ObjectID: &kid,
		RequestID: logx.RequestIDFromContext(r.Context()),
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// RequireScope 返回同时兼容浏览器会话或 Authorization: Bearer <api_key> 的中间件。
// 严格规则（AT-053）：
//   - 会话与 Bearer 混用已在 CSRF 中间件拒绝（400）；
//   - Bearer 仅允许带显式 requiredScope 的路由，绝不跨空间、绝不突破签发者成员态、绝不超 scope；
//   - 空间共享每分钟桶（plan_versions.limits.rpm），超限返回 429 + Retry-After。
func (s *Service) RequireScope(requiredScope string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			authHdr := strings.TrimSpace(r.Header.Get("Authorization"))
			if len(authHdr) > 7 && strings.EqualFold(authHdr[:7], "bearer ") {
				rawKey := strings.TrimSpace(authHdr[7:])
				s.serveWithAPIKey(w, r, rawKey, requiredScope, next)
				return
			}
			// 浏览器会话回退
			p, ok := s.ResolveSession(r.Context(), r)
			if !ok {
				httpapi.WriteUnauthorized(w, r, "")
				return
			}
			next.ServeHTTP(w, r.WithContext(httpapi.WithAuthPrincipal(r.Context(), p)))
		})
	}
}

func (s *Service) serveWithAPIKey(w http.ResponseWriter, r *http.Request, rawKey, requiredScope string, next http.Handler) {
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagAPIKeysEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "API 密钥功能已关闭", "平台当前已暂停开放 API 密钥调用，请稍后再试。")
		return
	}
	if requiredScope == "" {
		httpapi.WriteForbidden(w, r, "forbidden", "开发者密钥无权访问", "该接口仅允许浏览器登录会话访问。")
		return
	}
	digest := crypto.SHA256Bytes([]byte(rawKey))

	var keyID, keyWID, createdBy uuid.UUID
	var scopes []string
	var expiresAt time.Time
	var revokedAt *time.Time
	var userState string
	var userEpoch int
	var limitsBytes []byte

	err := s.Pool.QueryRow(r.Context(), `
		SELECT ak.id, ak.workspace_id, ak.created_by, ak.scopes, ak.expires_at, ak.revoked_at,
		       u.state, u.auth_epoch, pv.limits
		FROM api_keys ak
		JOIN users u ON u.id = ak.created_by
		JOIN members m ON m.workspace_id = ak.workspace_id AND m.user_id = ak.created_by
		JOIN workspaces ws ON ws.id = ak.workspace_id
		JOIN plan_versions pv ON pv.id = ws.plan_id
		WHERE ak.digest = $1 AND ws.state = 'active' AND ws.region = $2
	`, digest, s.Config.Region).Scan(&keyID, &keyWID, &createdBy, &scopes, &expiresAt, &revokedAt, &userState, &userEpoch, &limitsBytes)
	if err != nil || revokedAt != nil || !expiresAt.After(time.Now().UTC()) || userState != "active" {
		httpapi.WriteUnauthorized(w, r, "开发者密钥无效、已过期或签发者权限已失效。")
		return
	}

	// 严格核对路径 wid 与密钥所属空间一致（跨空间返回 404 防探测）
	if pathWIDStr := chi.URLParam(r, "wid"); pathWIDStr != "" {
		pathWID, err := uuid.Parse(pathWIDStr)
		if err != nil || pathWID != keyWID {
			httpapi.WriteNotFound(w, r)
			return
		}
	}

	// 严格核对 scope
	hasScope := false
	for _, sc := range scopes {
		if sc == requiredScope {
			hasScope = true
			break
		}
	}
	if !hasScope {
		httpapi.WriteForbidden(w, r, "insufficient_scope", "密钥权限不足", fmt.Sprintf("该密钥缺少执行此操作所需的权限：%s。", requiredScope))
		return
	}

	// Redis 空间共享每分钟限流桶（AT-053）
	var limits struct {
		RPM *int64 `json:"rpm"`
	}
	if len(limitsBytes) > 0 {
		_ = json.Unmarshal(limitsBytes, &limits)
	}
	if s.Redis != nil && limits.RPM != nil && *limits.RPM > 0 {
		now := time.Now().UTC()
		win := now.Unix() / 60
		retryAfter := 60 - now.Second()
		if retryAfter < 1 {
			retryAfter = 1
		}
		wsKey := fmt.Sprintf("lk:rl:ws:%s:%d", keyWID.String(), win)
		cnt, err := s.Redis.Incr(r.Context(), wsKey).Result()
		if err == nil {
			if cnt == 1 {
				_ = s.Redis.Expire(r.Context(), wsKey, 70*time.Second).Err()
			}
			if cnt > *limits.RPM {
				w.Header().Set("Retry-After", fmt.Sprintf("%d", retryAfter))
				httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "请求过于频繁", "已超过当前空间每分钟 API 调用上限，请稍后重试。", nil)
				return
			}
		}
	}

	// 轻量节流更新 last_used_at（每 60s 最多写一次，ENG-P2-08）
	go func(id uuid.UUID) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(ctx, `
			UPDATE api_keys SET last_used_at = now()
			WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
		`, id)
	}(keyID)

	principal := httpapi.AuthPrincipal{
		UserID:    createdBy,
		State:     userState,
		Epoch:     userEpoch,
		APIKeyID:  &keyID,
		APIKeyWID: &keyWID,
		Scopes:    scopes,
	}
	next.ServeHTTP(w, r.WithContext(httpapi.WithAuthPrincipal(r.Context(), principal)))
}
