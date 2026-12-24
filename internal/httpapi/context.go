package httpapi

import (
	"context"

	"github.com/google/uuid"
)

type authContextKey struct{}

// AuthPrincipal 表示已通过会话认证的当前请求主体信息。
type AuthPrincipal struct {
	UserID    uuid.UUID
	SessionID uuid.UUID
	Email     string
	State     string
	Epoch     int
	CSRFToken string
}

// WithAuthPrincipal 将已认证主体写入 context。
func WithAuthPrincipal(ctx context.Context, p AuthPrincipal) context.Context {
	return context.WithValue(ctx, authContextKey{}, p)
}

// AuthPrincipalFromContext 读取已认证主体；未登录时返回 ok=false。
func AuthPrincipalFromContext(ctx context.Context) (AuthPrincipal, bool) {
	p, ok := ctx.Value(authContextKey{}).(AuthPrincipal)
	return p, ok
}
