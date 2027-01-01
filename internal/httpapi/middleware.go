package httpapi

import (
	"crypto/subtle"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
)

const (
	// CustomerSessionCookieName 为生产环境客户会话 Cookie 名。
	CustomerSessionCookieName = "__Host-lk"
	// CustomerSessionDevCookieName 为非 HTTPS 本地开发兼容名（与 config.Config.SessionCookieName() 对齐）。
	CustomerSessionDevCookieName = "lk_dev_session"
	// StaffSessionCookieName 为生产环境员工会话 Cookie 名。
	StaffSessionCookieName = "__Host-lk-staff"
	// StaffSessionDevCookieName 为非 HTTPS 本地开发兼容名。
	StaffSessionDevCookieName = "lk_staff_session"

	// CustomerCSRFCookieName 与 HeaderName 用于客户浏览器写操作 CSRF 校验。
	CustomerCSRFCookieName    = "__Host-lk-csrf"
	CustomerCSRFDevCookieName = "lk_csrf"
	StaffCSRFCookieName       = "__Host-lk-staff-csrf"
	StaffCSRFDevCookieName    = "lk_staff_csrf"
	CSRFHeaderName            = "X-CSRF-Token"
)

// RequestID 复用平台级 X-Request-Id 中间件。
func RequestID(next http.Handler) http.Handler {
	return httpx.RequestIDMiddleware(next)
}

// SecurityHeaders 附加防缓存与基础安全响应头。
func SecurityHeaders(next http.Handler) http.Handler {
	base := httpx.NoStoreMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	}))
	return base
}

// Recoverer 捕获未处理 panic，仅输出脱敏日志并返回 500 简体中文 Problem Details。
func Recoverer(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					if rec == http.ErrAbortHandler {
						panic(rec)
					}
					if logger != nil {
						// 仅记录 panic 类型名与请求元信息，严禁把 panic 内容直接打印，防止泄露密钥或用户数据。
						logger.Error("服务处理发生未捕获异常",
							slog.String("request_id", logx.RequestIDFromContext(r.Context())),
							slog.String("method", r.Method),
							slog.String("path", r.URL.Path),
							slog.String("panic_type", fmt.Sprintf("%T", rec)),
						)
					}
					WriteInternal(w, r)
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

// OriginCheck 对写操作校验 Origin 头是否在允许同源白名单中。
func OriginCheck(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		norm := normalizeOrigin(o)
		if norm != "" {
			allowed[norm] = struct{}{}
		}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isWriteMethod(r.Method) {
				next.ServeHTTP(w, r)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/callbacks/") {
				next.ServeHTTP(w, r)
				return
			}
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin == "" {
				next.ServeHTTP(w, r)
				return
			}
			if _, ok := allowed[normalizeOrigin(origin)]; !ok {
				WriteForbidden(w, r, "origin_denied", "来源校验失败", "不允许从当前来源发起写操作。")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// PublicReadCORS 为公开只读端点提供精确白名单 CORS 双保险：
// 仅当路径属于公开只读白名单且 Origin 精确匹配 WEB_ORIGIN / APP_ORIGIN / STAFF_ORIGIN 时，
// 输出 Access-Control-Allow-Origin: <matched> 与 Vary: Origin（严禁 * 通配，严禁 Access-Control-Allow-Credentials）。
func PublicReadCORS(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := make(map[string]string, len(allowedOrigins))
	for _, o := range allowedOrigins {
		raw := strings.TrimRight(strings.TrimSpace(o), "/")
		norm := normalizeOrigin(raw)
		if norm != "" && norm != "null" && raw != "*" {
			allowed[norm] = raw
		}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isPublicReadCORSPath(r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}
			if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
				next.ServeHTTP(w, r)
				return
			}
			appendVaryHeader(w, "Origin")
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" && !strings.ContainsAny(origin, "\r\n") {
				if matched, ok := allowed[normalizeOrigin(origin)]; ok {
					w.Header().Set("Access-Control-Allow-Origin", matched)
					if r.Method == http.MethodOptions {
						w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
						w.Header().Set("Access-Control-Max-Age", "600")
						w.WriteHeader(http.StatusNoContent)
						return
					}
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// SessionSyncCORS 仅对跨子域认证与官网 Google One Tap 所需端点启用精确白名单 Credentials CORS，
// 允许官网（WEB_ORIGIN）与控制台（APP_ORIGIN）在保留 OriginCheck / CSRF / PreCookie 校验前提下交互：
// - GET/HEAD/OPTIONS /api/v1/auth/session
// - GET/OPTIONS /api/v1/auth/bootstrap
// - POST/OPTIONS /api/v1/auth/social/start
// - POST/OPTIONS /api/v1/auth/google/credential
// 绝不回写 *，绝不放宽其他业务接口。
func SessionSyncCORS(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := make(map[string]string, len(allowedOrigins))
	for _, o := range allowedOrigins {
		raw := strings.TrimRight(strings.TrimSpace(o), "/")
		norm := normalizeOrigin(raw)
		if norm != "" && norm != "null" && raw != "*" {
			allowed[norm] = raw
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isSessionSyncCORSAllowed(r.URL.Path, r.Method) {
				next.ServeHTTP(w, r)
				return
			}
			appendVaryHeader(w, "Origin")
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" && !strings.ContainsAny(origin, "\r\n") {
				if matched, ok := allowed[normalizeOrigin(origin)]; ok {
					w.Header().Set("Access-Control-Allow-Origin", matched)
					w.Header().Set("Access-Control-Allow-Credentials", "true")
					if r.Method == http.MethodOptions {
						w.Header().Set("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
						w.Header().Set("Access-Control-Allow-Headers", "Accept, Content-Type, X-CSRF-Token, Idempotency-Key")
						w.Header().Set("Access-Control-Max-Age", "300")
						w.WriteHeader(http.StatusNoContent)
						return
					}
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

func isSessionSyncCORSAllowed(path, method string) bool {
	switch path {
	case "/api/v1/auth/session":
		return method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
	case "/api/v1/auth/bootstrap":
		return method == http.MethodGet || method == http.MethodOptions
	case "/api/v1/auth/social/start", "/api/v1/auth/google/credential":
		return method == http.MethodPost || method == http.MethodOptions
	default:
		return false
	}
}

func isPublicReadCORSPath(path string) bool {
	switch path {
	case "/api/v1/seo", "/api/v1/plans", "/api/v1/meta", "/api/v1/status", "/api/v1/promos",
		"/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt":
		return true
	}
	return strings.HasPrefix(path, "/api/v1/promos/") ||
		strings.HasPrefix(path, "/api/v1/legal/public/") ||
		strings.HasPrefix(path, "/api/v1/brand-assets/") ||
		strings.HasPrefix(path, "/brand-assets/")
}

func appendVaryHeader(w http.ResponseWriter, val string) {
	for _, existing := range w.Header().Values("Vary") {
		for _, part := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(part), val) {
				return
			}
		}
	}
	w.Header().Add("Vary", val)
}

// CSRFConfig 配置浏览器写操作 CSRF 校验参数。
type CSRFConfig struct {
	CookieNames        []string
	SessionCookieNames []string
	HeaderName         string
	ExemptPaths        []string
	AllowBearerBypass  bool
}

// CSRF 校验浏览器写操作的 CSRF 令牌。
// 规则：
// - 安全方法（GET/HEAD/OPTIONS）与 ExemptPaths 放行；
// - 若携带 Authorization: Bearer 与会话 Cookie 混用，返回 400 拒绝（见 docs/16-api.md）；
// - 若允许 Bearer 豁免且仅携带 Authorization: Bearer（无浏览器会话 Cookie），放行；
// - 其余浏览器写请求要求 Cookie 与请求头 CSRF 令牌同时存在且恒定时间相等。
func CSRF(cfg CSRFConfig) func(http.Handler) http.Handler {
	headerName := cfg.HeaderName
	if headerName == "" {
		headerName = CSRFHeaderName
	}
	exempt := make(map[string]struct{}, len(cfg.ExemptPaths))
	for _, p := range cfg.ExemptPaths {
		exempt[p] = struct{}{}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/callbacks/") {
				next.ServeHTTP(w, r)
				return
			}
			hasBearer := hasBearerAuth(r)
			hasSessionCookie := hasAnyCookie(r, cfg.SessionCookieNames)
			// 任意 HTTP 方法均禁止 Bearer 令牌与浏览器会话 Cookie 混用（docs/16-api.md / AT-053）
			if hasBearer && hasSessionCookie {
				WriteBadRequest(w, r, "不允许同时使用 Bearer 令牌与浏览器会话 Cookie。", nil)
				return
			}
			if !isWriteMethod(r.Method) {
				next.ServeHTTP(w, r)
				return
			}
			if _, ok := exempt[r.URL.Path]; ok {
				next.ServeHTTP(w, r)
				return
			}

			if hasBearer && cfg.AllowBearerBypass {
				next.ServeHTTP(w, r)
				return
			}

			cookieVal := firstNonEmptyCookie(r, cfg.CookieNames)
			headerVal := strings.TrimSpace(r.Header.Get(headerName))
			if cookieVal == "" || headerVal == "" || len(cookieVal) != len(headerVal) ||
				subtle.ConstantTimeCompare([]byte(cookieVal), []byte(headerVal)) != 1 {
				WriteForbidden(w, r, "csrf_invalid", "CSRF 校验失败", "缺少或无效的安全校验令牌，请刷新页面后重试。")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// MaintenanceMode 在维护模式开启时拦截客户面写操作（POST/PUT/PATCH/DELETE），返回 503 maintenance_mode。
// 放行必要控制端点（健康探针、meta/status、登录/登出/CSRF/bootstrap/captcha/MFA、handoffs、签名回调、举报与只读统计查询）。
func MaintenanceMode(provider func(r *http.Request) (bool, string)) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if provider == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !isWriteMethod(r.Method) {
				next.ServeHTTP(w, r)
				return
			}
			if isMaintenanceExemptPath(r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}
			enabled, msg := provider(r)
			if !enabled {
				next.ServeHTTP(w, r)
				return
			}
			detail := strings.TrimSpace(msg)
			if detail == "" {
				detail = "平台正在维护升级，暂时暂停写入操作，请稍后再试。"
			}
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "maintenance_mode", "系统维护中", detail, nil)
		})
	}
}

func isMaintenanceExemptPath(path string) bool {
	switch path {
	case "/livez", "/readyz", "/api/v1/meta", "/api/v1/status",
		"/api/v1/auth/bootstrap", "/api/v1/auth/login", "/api/v1/auth/logout",
		"/api/v1/auth/logout-all", "/api/v1/auth/csrf", "/api/v1/auth/captcha/challenge",
		"/api/v1/auth/mfa/verify", "/api/v1/handoffs", "/api/v1/handoffs/redeem",
		"/callbacks/stripe", "/callbacks/alipay", "/callbacks/wechat", "/callbacks/ses",
		"/api/v1/mail/unsubscribe", "/api/v1/auth/email/verify-status",
		"/api/v1/reports", "/api/v1/reports/status":
		return true
	}
	if strings.HasPrefix(path, "/api/v1/workspaces/") &&
		(strings.HasSuffix(path, "/analytics/summary") || strings.HasSuffix(path, "/analytics/insights")) {
		return true
	}
	return false
}

// RejectCustomerCookies 用于独立员工 API（18082）：严格拒绝携带客户会话或客户 CSRF Cookie 的请求。
func RejectCustomerCookies(next http.Handler) http.Handler {
	customerCookies := []string{
		CustomerSessionCookieName,
		CustomerSessionDevCookieName,
		"lk_session",
		"linketic_session",
		CustomerCSRFCookieName,
		CustomerCSRFDevCookieName,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasAnyCookie(r, customerCookies) {
			WriteForbidden(w, r, "customer_session_rejected", "拒绝客户会话凭据", "平台运营入口不接受普通客户会话 Cookie。")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isWriteMethod(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

func normalizeOrigin(raw string) string {
	return domainx.StripDefaultPort(raw)
}

func hasBearerAuth(r *http.Request) bool {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	return len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ")
}

func hasAnyCookie(r *http.Request, names []string) bool {
	for _, name := range names {
		if c, err := r.Cookie(name); err == nil && c.Value != "" {
			return true
		}
	}
	return false
}

func firstNonEmptyCookie(r *http.Request, names []string) string {
	for _, name := range names {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return strings.TrimSpace(c.Value)
		}
	}
	return ""
}
