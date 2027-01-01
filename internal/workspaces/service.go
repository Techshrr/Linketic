package workspaces

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/tx"
)

// WorkspaceDTO 对应 contracts/openapi.yaml Workspace。
type WorkspaceDTO struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Slug       string `json:"slug"`
	Role       string `json:"role"`
	Region     string `json:"region"`
	Tier       string `json:"tier"`
	State      string `json:"state"`
	IsPersonal bool   `json:"is_personal"`
}

// DomainDTO 对应 contracts/openapi.yaml Domain（M1 最小字段集）。
type DomainDTO struct {
	ID         string  `json:"id"`
	Hostname   string  `json:"hostname"`
	Purpose    string  `json:"purpose"`
	Region     string  `json:"region"`
	State      string  `json:"state"`
	ValidUntil *string `json:"valid_until,omitempty"`
	DefaultURL *string `json:"default_url,omitempty"`
	Platform   bool    `json:"platform"`
}

// Service 提供工作空间与可用域名只读查询（严格租户隔离）。
type Service struct {
	Pool      *pgxpool.Pool
	Redis     *goredis.Client
	Region    string
	Cipher    *crypto.Cipher
	AppOrigin string
	WebOrigin string
}

// NewService 创建工作空间服务。
func NewService(pool *pgxpool.Pool, region string) *Service {
	return &Service{Pool: pool, Region: region}
}

// Membership 查询用户在指定工作空间的当前角色（强制校验 workspaces.region = 实例 REGION，跨区或非成员统一返回 pgx.ErrNoRows，AT-067）。
func (s *Service) Membership(ctx context.Context, wid, userID uuid.UUID) (role string, region string, state string, err error) {
	err = s.Pool.QueryRow(ctx, `
		SELECT m.role, w.region, w.state
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, userID, s.Region).Scan(&role, &region, &state)
	return role, region, state, err
}

// HandleList 处理 GET /api/v1/workspaces（仅返回当前部署区域的工作空间，AT-067）。
func (s *Service) HandleList(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT w.id, w.name, w.slug, m.role, w.region, p.tier, w.state, (w.personal_for IS NOT NULL)
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE m.user_id = $1 AND w.state <> 'closed' AND w.region = $2
		ORDER BY (w.personal_for IS NOT NULL) DESC, w.created_at ASC, w.id ASC
		LIMIT 100
	`, principal.UserID, s.Region)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]WorkspaceDTO, 0)
	for rows.Next() {
		var dto WorkspaceDTO
		var id uuid.UUID
		if err := rows.Scan(&id, &dto.Name, &dto.Slug, &dto.Role, &dto.Region, &dto.Tier, &dto.State, &dto.IsPersonal); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		dto.ID = id.String()
		items = append(items, dto)
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	// 历史兜底：已激活（active）用户若尚未拥有任何个人空间记录（如旧版本超管手动验证遗留），安全幂等补建默认个人空间
	if len(items) == 0 && principal.State == "active" {
		var hasPersonal bool
		if qErr := s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM workspaces WHERE personal_for = $1)`, principal.UserID).Scan(&hasPersonal); qErr == nil && !hasPersonal {
			var wsID uuid.UUID
			var wsSlug string
			if ensErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
				var err error
				wsID, wsSlug, _, err = EnsurePersonalWorkspaceTx(r.Context(), pgtx, principal.UserID, s.Region, principal.Email)
				return err
			}); ensErr == nil && wsID != uuid.Nil {
				items = append(items, WorkspaceDTO{
					ID:         wsID.String(),
					Name:       "个人空间",
					Slug:       wsSlug,
					Role:       "owner",
					Region:     s.Region,
					Tier:       "free",
					State:      "active",
					IsPersonal: true,
				})
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}

// HandleGet 处理 GET /api/v1/workspaces/{wid}（非成员统一 404）。
func (s *Service) HandleGet(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var dto WorkspaceDTO
	var id uuid.UUID
	err = s.Pool.QueryRow(r.Context(), `
		SELECT w.id, w.name, w.slug, m.role, w.region, p.tier, w.state, (w.personal_for IS NOT NULL)
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, principal.UserID, s.Region).Scan(&id, &dto.Name, &dto.Slug, &dto.Role, &dto.Region, &dto.Tier, &dto.State, &dto.IsPersonal)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	dto.ID = id.String()
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// HandleListDomains 处理 GET /api/v1/workspaces/{wid}/domains。
// 返回本空间绑定的域名及同区域公共平台域名（非成员统一 404）。
func (s *Service) HandleListDomains(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, region, _, err := s.Membership(r.Context(), wid, principal.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, workspace_id, hostname, purpose, region, state, valid_until, default_url
		FROM domains
		WHERE region = $1
		  AND (workspace_id = $2 OR (workspace_id IS NULL AND provider = 'platform' AND state = 'active'))
		ORDER BY (workspace_id IS NULL) DESC, purpose ASC, hostname ASC
		LIMIT 100
	`, region, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]DomainDTO, 0)
	for rows.Next() {
		var id uuid.UUID
		var wsID *uuid.UUID
		var validUntil *time.Time
		var dto DomainDTO
		if err := rows.Scan(&id, &wsID, &dto.Hostname, &dto.Purpose, &dto.Region, &dto.State, &validUntil, &dto.DefaultURL); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		dto.ID = id.String()
		dto.Platform = wsID == nil
		if validUntil != nil {
			v := validUntil.UTC().Format(time.RFC3339)
			dto.ValidUntil = &v
		}
		items = append(items, dto)
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}
