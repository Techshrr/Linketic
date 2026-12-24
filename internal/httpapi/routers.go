package httpapi

import (
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
)

// AuthHandlers 定义挂载到客户 API 的认证处理器接口（避免包间循环引用）。
type AuthHandlers interface {
	RequireSession(next http.Handler) http.Handler
	HandleBootstrap(w http.ResponseWriter, r *http.Request)
	HandleListPolicies(w http.ResponseWriter, r *http.Request)
	HandleRegister(w http.ResponseWriter, r *http.Request)
	HandleVerifyEmail(w http.ResponseWriter, r *http.Request)
	HandleResendVerification(w http.ResponseWriter, r *http.Request)
	HandleLogin(w http.ResponseWriter, r *http.Request)
	HandleLogout(w http.ResponseWriter, r *http.Request)
	HandleGetMe(w http.ResponseWriter, r *http.Request)
	HandleCreateHandoff(w http.ResponseWriter, r *http.Request)
	HandleRedeemHandoff(w http.ResponseWriter, r *http.Request)
}

// WorkspaceHandlers 定义挂载到客户 API 的工作空间处理器接口。
type WorkspaceHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandleListDomains(w http.ResponseWriter, r *http.Request)
}

// ResourceHandlers 定义挂载到客户 API 的资源处理器接口。
type ResourceHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleCreate(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandlePatch(w http.ResponseWriter, r *http.Request)
}

// RouterDeps 定义构建各表面 HTTP 路由树所需的基础依赖。
type RouterDeps struct {
	Config           config.Config
	Logger           *slog.Logger
	Checks           []DependencyCheck
	IdempotencyStore IdempotencyStore
	ServiceName      string

	Auth       AuthHandlers
	Workspaces WorkspaceHandlers
	Resources  ResourceHandlers
	EdgeSlug   http.HandlerFunc
}

// NewCustomerRouter 构建客户 API 路由树（127.0.0.1:18080）。
// 严格隔离：绝不挂载 /api/v1/staff/* 或 /staff/auth/*。
func NewCustomerRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	svc := deps.ServiceName
	if svc == "" {
		svc = "core-api-customer"
	}

	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))
	r.Use(OriginCheck([]string{deps.Config.WebOrigin, deps.Config.AppOrigin}))
	r.Use(CSRF(CSRFConfig{
		CookieNames:        []string{CustomerCSRFCookieName, CustomerCSRFDevCookieName},
		SessionCookieNames: []string{CustomerSessionCookieName, CustomerSessionDevCookieName},
		ExemptPaths: []string{
			"/livez",
			"/readyz",
			"/api/v1/bootstrap",
			"/api/v1/auth/bootstrap",
		},
		AllowBearerBypass: true,
	}))
	r.Use(Idempotency(deps.IdempotencyStore, IdempotencyConfig{
		SkipPaths: []string{"/livez", "/readyz"},
	}))

	r.Get("/livez", LivezHandler(svc, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(svc, deps.Config.AppEnv, deps.Config.Region, deps.Checks))

	// 显式拦截任何员工前缀，防止后续误挂载。
	denyStaff := func(w http.ResponseWriter, req *http.Request) {
		WriteNotFound(w, req)
	}
	r.HandleFunc("/api/v1/staff", denyStaff)
	r.HandleFunc("/api/v1/staff/*", denyStaff)
	r.HandleFunc("/staff/auth", denyStaff)
	r.HandleFunc("/staff/auth/*", denyStaff)

	// 客户 API 探活元信息（不含任何敏感配置）。
	r.Get("/api/v1/meta", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"service": svc,
			"region":  deps.Config.Region,
			"version": "1.0.1",
			"stage":   "M1",
		})
	})

	// M1 认证、法律版本、草稿交接、工作空间与短链资源路由
	if deps.Auth != nil {
		r.Route("/api/v1", func(api chi.Router) {
			api.Get("/auth/bootstrap", deps.Auth.HandleBootstrap)
			api.Get("/legal", deps.Auth.HandleListPolicies)
			api.Post("/auth/register", deps.Auth.HandleRegister)
			api.Post("/auth/email/verify", deps.Auth.HandleVerifyEmail)
			api.Post("/auth/email/resend", deps.Auth.HandleResendVerification)
			api.Post("/auth/login", deps.Auth.HandleLogin)
			api.Post("/auth/logout", deps.Auth.HandleLogout)
			api.Post("/handoffs", deps.Auth.HandleCreateHandoff)

			api.Group(func(authed chi.Router) {
				authed.Use(deps.Auth.RequireSession)
				authed.Get("/me", deps.Auth.HandleGetMe)
				authed.Post("/handoffs/redeem", deps.Auth.HandleRedeemHandoff)

				if deps.Workspaces != nil {
					authed.Get("/workspaces", deps.Workspaces.HandleList)
					authed.Get("/workspaces/{wid}", deps.Workspaces.HandleGet)
					authed.Get("/workspaces/{wid}/domains", deps.Workspaces.HandleListDomains)
				}
				if deps.Resources != nil {
					authed.Get("/workspaces/{wid}/resources", deps.Resources.HandleList)
					authed.Post("/workspaces/{wid}/resources", deps.Resources.HandleCreate)
					authed.Get("/workspaces/{wid}/resources/{id}", deps.Resources.HandleGet)
					authed.Patch("/workspaces/{wid}/resources/{id}", deps.Resources.HandlePatch)
				}
			})
		})
	}

	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewStaffRouter 构建独立员工 API 路由树（127.0.0.1:18082）。
// 严格隔离：仅挂载 /api/v1/staff/*、非生产 /staff/auth/* 与健康探针，并拒绝客户会话 Cookie。
func NewStaffRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	svc := deps.ServiceName
	if svc == "" {
		svc = "core-api-staff"
	}

	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))
	r.Use(RejectCustomerCookies)
	r.Use(OriginCheck([]string{deps.Config.StaffOrigin}))
	r.Use(CSRF(CSRFConfig{
		CookieNames:        []string{StaffCSRFCookieName, StaffCSRFDevCookieName},
		SessionCookieNames: []string{StaffSessionCookieName, StaffSessionDevCookieName},
		ExemptPaths: []string{
			"/livez",
			"/readyz",
			"/staff/auth/bootstrap",
		},
		AllowBearerBypass: false,
	}))
	r.Use(Idempotency(deps.IdempotencyStore, IdempotencyConfig{
		SkipPaths: []string{"/livez", "/readyz"},
	}))

	r.Get("/livez", LivezHandler(svc, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(svc, deps.Config.AppEnv, deps.Config.Region, deps.Checks))

	// 员工 API 占位：要求独立员工会话，无会话统一返回 401。
	r.Route("/api/v1/staff", func(sr chi.Router) {
		sr.Get("/me", func(w http.ResponseWriter, req *http.Request) {
			WriteUnauthorized(w, req, "请先通过员工身份验证后访问运营后台。")
		})
	})

	// 本地开发/测试环境保留员工模拟登录入口占位，生产环境绝不挂载。
	if deps.Config.IsDevOrTest() {
		r.Route("/staff/auth", func(ar chi.Router) {
			ar.Get("/status", func(w http.ResponseWriter, _ *http.Request) {
				httpx.WriteJSON(w, http.StatusOK, map[string]any{
					"mode":    deps.Config.AuthMode,
					"env":     deps.Config.AppEnv,
					"message": "本地员工模拟登录入口已就绪（M2/M7 接入会话签发）。",
				})
			})
		})
	}

	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewEdgeRouter 构建访客边缘网关路由树（127.0.0.1:18081）。
// 严格隔离：绝不挂载 /api/v1/*、/staff/* 或接收平台会话 Cookie。
func NewEdgeRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	svc := deps.ServiceName
	if svc == "" {
		svc = "edge-router"
	}

	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))

	r.Get("/livez", LivezHandler(svc, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(svc, deps.Config.AppEnv, deps.Config.Region, deps.Checks))

	// 显式拦截控制面与运营面路径，绝不转发或受理。
	denyAdmin := func(w http.ResponseWriter, req *http.Request) {
		WriteNotFound(w, req)
	}
	r.HandleFunc("/api", denyAdmin)
	r.HandleFunc("/api/*", denyAdmin)
	r.HandleFunc("/staff", denyAdmin)
	r.HandleFunc("/staff/*", denyAdmin)

	r.Get("/_lk/status", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"service": svc,
			"region":  deps.Config.Region,
			"stage":   "M1",
		})
	})

	if deps.EdgeSlug != nil {
		r.Get("/{slug}", deps.EdgeSlug)
		r.Head("/{slug}", deps.EdgeSlug)
	}

	r.NotFound(func(w http.ResponseWriter, req *http.Request) {
		httpx.WriteProblem(w, req, http.StatusNotFound, "not_found", "链接不存在", "未找到对应的短链或内容，请检查访问地址是否正确。", nil)
	})
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewWorkerHealthRouter 构建后台 Worker 健康探针路由树（18083 / 18084）。
func NewWorkerHealthRouter(deps RouterDeps) http.Handler {
	r := chi.NewRouter()
	r.Use(RequestID)
	r.Use(SecurityHeaders)
	r.Use(Recoverer(deps.Logger))

	r.Get("/livez", LivezHandler(deps.ServiceName, deps.Config.AppEnv, deps.Config.Region))
	r.Get("/readyz", ReadyzHandler(deps.ServiceName, deps.Config.AppEnv, deps.Config.Region, deps.Checks))
	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}
