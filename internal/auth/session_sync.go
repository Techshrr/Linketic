package auth

import (
	"net/http"

	"github.com/linketic/linketic/internal/platform/httpx"
)

// HandleGetSession 处理 GET /api/v1/auth/session：
// 供跨子域官网（www.*）通过 credentials: include 探测当前登录态；
// 未登录返回 200 {authenticated:false}（绝不返回 401 避免控制台红字）。
func (s *Service) HandleGetSession(w http.ResponseWriter, r *http.Request) {
	p, ok := s.ResolveSession(r.Context(), r)
	if !ok {
		s.setAuthHintCookie(w, false)
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"authenticated": false,
		})
		return
	}
	var displayName, state string
	var primaryEmail string
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT u.display_name, u.state, COALESCE(ue.address, '')
		FROM users u
		LEFT JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary = true
		WHERE u.id = $1
	`, p.UserID).Scan(&displayName, &state, &primaryEmail)

	var defaultWSSlug string
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT w.slug
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.user_id = $1 AND w.state = 'active'
		ORDER BY (m.role = 'owner') DESC, w.created_at ASC
		LIMIT 1
	`, p.UserID).Scan(&defaultWSSlug)

	s.setAuthHintCookie(w, true)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"user": map[string]any{
			"id":            p.UserID.String(),
			"display_name":  displayName,
			"primary_email": primaryEmail,
			"state":         state,
		},
		"default_workspace_slug": defaultWSSlug,
	})
}
