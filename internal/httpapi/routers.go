package httpapi

import (
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
)

// AuthHandlers 定义挂载到客户 API 的认证与账号安全处理器接口。
type AuthHandlers interface {
	RequireSession(next http.Handler) http.Handler
	HandleBootstrap(w http.ResponseWriter, r *http.Request)
	HandleListPolicies(w http.ResponseWriter, r *http.Request)
	HandleRegister(w http.ResponseWriter, r *http.Request)
	HandleVerifyEmail(w http.ResponseWriter, r *http.Request)
	HandleResendVerification(w http.ResponseWriter, r *http.Request)
	HandleLogin(w http.ResponseWriter, r *http.Request)
	HandleLogout(w http.ResponseWriter, r *http.Request)
	HandleLogoutAll(w http.ResponseWriter, r *http.Request)
	HandleForgotPassword(w http.ResponseWriter, r *http.Request)
	HandleResetPassword(w http.ResponseWriter, r *http.Request)
	HandleStepUp(w http.ResponseWriter, r *http.Request)
	HandleVerifyMFA(w http.ResponseWriter, r *http.Request)
	HandleCancelClosure(w http.ResponseWriter, r *http.Request)
	HandleStartSocial(w http.ResponseWriter, r *http.Request)
	HandleGoogleCredential(w http.ResponseWriter, r *http.Request)
	HandleGithubExchange(w http.ResponseWriter, r *http.Request)
	HandleFinishSignup(w http.ResponseWriter, r *http.Request)

	HandleGetMe(w http.ResponseWriter, r *http.Request)
	HandleEditMe(w http.ResponseWriter, r *http.Request)
	HandleChangeEmail(w http.ResponseWriter, r *http.Request)
	HandleChangePassword(w http.ResponseWriter, r *http.Request)
	HandleUnlinkIdentity(w http.ResponseWriter, r *http.Request)
	HandleListSessions(w http.ResponseWriter, r *http.Request)
	HandleRevokeSession(w http.ResponseWriter, r *http.Request)
	HandleStartMFA(w http.ResponseWriter, r *http.Request)
	HandleConfirmMFA(w http.ResponseWriter, r *http.Request)
	HandleDisableMFA(w http.ResponseWriter, r *http.Request)
	HandleRotateRecoveryCodes(w http.ResponseWriter, r *http.Request)

	HandleListNotifications(w http.ResponseWriter, r *http.Request)
	HandleReadNotification(w http.ResponseWriter, r *http.Request)
	HandleGetPreferences(w http.ResponseWriter, r *http.Request)
	HandleUpdatePreferences(w http.ResponseWriter, r *http.Request)
	HandleConsent(w http.ResponseWriter, r *http.Request)
	HandlePrivacyRequest(w http.ResponseWriter, r *http.Request)
	HandlePersonalJob(w http.ResponseWriter, r *http.Request)
	HandleCreateAppeal(w http.ResponseWriter, r *http.Request)
	HandleListAppeals(w http.ResponseWriter, r *http.Request)

	HandleCreateHandoff(w http.ResponseWriter, r *http.Request)
	HandleRedeemHandoff(w http.ResponseWriter, r *http.Request)
}

// WorkspaceHandlers 定义挂载到客户 API 的工作空间与团队协作处理器接口。
type WorkspaceHandlers interface {
	HandleList(w http.ResponseWriter, r *http.Request)
	HandleCreate(w http.ResponseWriter, r *http.Request)
	HandleGet(w http.ResponseWriter, r *http.Request)
	HandleEdit(w http.ResponseWriter, r *http.Request)
	HandleConvert(w http.ResponseWriter, r *http.Request)
	HandleClose(w http.ResponseWriter, r *http.Request)
	HandleListDomains(w http.ResponseWriter, r *http.Request)
	HandleListMembers(w http.ResponseWriter, r *http.Request)
	HandleEditMember(w http.ResponseWriter, r *http.Request)
	HandleRemoveMember(w http.ResponseWriter, r *http.Request)
	HandleListInvitations(w http.ResponseWriter, r *http.Request)
	HandleCreateInvitation(w http.ResponseWriter, r *http.Request)
	HandleResendInvitation(w http.ResponseWriter, r *http.Request)
	HandleRevokeInvitation(w http.ResponseWriter, r *http.Request)
	HandleAcceptInvitation(w http.ResponseWriter, r *http.Request)
	HandleTransferOwnership(w http.ResponseWriter, r *http.Request)
	HandleAcceptTransfer(w http.ResponseWriter, r *http.Request)
	HandleListAudit(w http.ResponseWriter, r *http.Request)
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

	r.Get("/api/v1/meta", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"service": svc,
			"region":  deps.Config.Region,
			"version": "1.0.1",
			"stage":   "M2",
		})
	})

	if deps.Auth != nil {
		r.Route("/api/v1", func(api chi.Router) {
			// 公开/匿名认证接口
			api.Get("/auth/bootstrap", deps.Auth.HandleBootstrap)
			api.Get("/legal", deps.Auth.HandleListPolicies)
			api.Post("/auth/register", deps.Auth.HandleRegister)
			api.Post("/auth/email/verify", deps.Auth.HandleVerifyEmail)
			api.Post("/auth/email/resend", deps.Auth.HandleResendVerification)
			api.Post("/auth/login", deps.Auth.HandleLogin)
			api.Post("/auth/logout", deps.Auth.HandleLogout)
			api.Post("/auth/password/forgot", deps.Auth.HandleForgotPassword)
			api.Post("/auth/password/reset", deps.Auth.HandleResetPassword)
			api.Post("/auth/mfa/verify", deps.Auth.HandleVerifyMFA)
			api.Post("/auth/closure/cancel", deps.Auth.HandleCancelClosure)
			api.Post("/auth/social/start", deps.Auth.HandleStartSocial)
			api.Post("/auth/google/credential", deps.Auth.HandleGoogleCredential)
			api.Post("/auth/github/exchange", deps.Auth.HandleGithubExchange)
			api.Post("/auth/social/finish", deps.Auth.HandleFinishSignup)
			api.Post("/handoffs", deps.Auth.HandleCreateHandoff)

			// 需登录会话保护的客户接口
			api.Group(func(authed chi.Router) {
				authed.Use(deps.Auth.RequireSession)
				authed.Post("/auth/logout-all", deps.Auth.HandleLogoutAll)
				authed.Post("/auth/step-up", deps.Auth.HandleStepUp)

				authed.Get("/me", deps.Auth.HandleGetMe)
				authed.Patch("/me", deps.Auth.HandleEditMe)
				authed.Post("/me/email", deps.Auth.HandleChangeEmail)
				authed.Post("/me/password", deps.Auth.HandleChangePassword)
				authed.Post("/me/identities/unlink", deps.Auth.HandleUnlinkIdentity)
				authed.Get("/me/sessions", deps.Auth.HandleListSessions)
				authed.Delete("/me/sessions/{id}", deps.Auth.HandleRevokeSession)

				authed.Post("/me/mfa/start", deps.Auth.HandleStartMFA)
				authed.Post("/me/mfa/confirm", deps.Auth.HandleConfirmMFA)
				authed.Post("/me/mfa/disable", deps.Auth.HandleDisableMFA)
				authed.Post("/me/mfa/recovery", deps.Auth.HandleRotateRecoveryCodes)

				authed.Get("/me/notifications", deps.Auth.HandleListNotifications)
				authed.Post("/me/notifications/{id}/read", deps.Auth.HandleReadNotification)
				authed.Get("/me/preferences", deps.Auth.HandleGetPreferences)
				authed.Put("/me/preferences", deps.Auth.HandleUpdatePreferences)
				authed.Post("/me/consents", deps.Auth.HandleConsent)
				authed.Post("/me/privacy", deps.Auth.HandlePrivacyRequest)
				authed.Get("/me/jobs/{id}", deps.Auth.HandlePersonalJob)
				authed.Post("/me/appeals", deps.Auth.HandleCreateAppeal)
				authed.Get("/me/appeals", deps.Auth.HandleListAppeals)

				authed.Post("/handoffs/redeem", deps.Auth.HandleRedeemHandoff)

				if deps.Workspaces != nil {
					authed.Get("/workspaces", deps.Workspaces.HandleList)
					authed.Post("/workspaces", deps.Workspaces.HandleCreate)
					authed.Post("/invitations/accept", deps.Workspaces.HandleAcceptInvitation)
					authed.Get("/workspaces/{wid}", deps.Workspaces.HandleGet)
					authed.Patch("/workspaces/{wid}", deps.Workspaces.HandleEdit)
					authed.Post("/workspaces/{wid}/convert", deps.Workspaces.HandleConvert)
					authed.Post("/workspaces/{wid}/close", deps.Workspaces.HandleClose)
					authed.Get("/workspaces/{wid}/domains", deps.Workspaces.HandleListDomains)
					authed.Get("/workspaces/{wid}/members", deps.Workspaces.HandleListMembers)
					authed.Patch("/workspaces/{wid}/members/{id}", deps.Workspaces.HandleEditMember)
					authed.Delete("/workspaces/{wid}/members/{id}", deps.Workspaces.HandleRemoveMember)
					authed.Get("/workspaces/{wid}/invitations", deps.Workspaces.HandleListInvitations)
					authed.Post("/workspaces/{wid}/invitations", deps.Workspaces.HandleCreateInvitation)
					authed.Post("/workspaces/{wid}/invitations/{id}/resend", deps.Workspaces.HandleResendInvitation)
					authed.Delete("/workspaces/{wid}/invitations/{id}", deps.Workspaces.HandleRevokeInvitation)
					authed.Post("/workspaces/{wid}/transfer", deps.Workspaces.HandleTransferOwnership)
					authed.Post("/workspaces/{wid}/transfer/accept", deps.Workspaces.HandleAcceptTransfer)
					authed.Get("/workspaces/{wid}/audit", deps.Workspaces.HandleListAudit)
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

	r.Route("/api/v1/staff", func(sr chi.Router) {
		sr.Get("/me", func(w http.ResponseWriter, req *http.Request) {
			WriteUnauthorized(w, req, "请先通过员工身份验证后访问运营后台。")
		})
	})

	if deps.Config.IsDevOrTest() {
		r.Route("/staff/auth", func(ar chi.Router) {
			ar.Get("/status", func(w http.ResponseWriter, _ *http.Request) {
				httpx.WriteJSON(w, http.StatusOK, map[string]any{
					"mode":    deps.Config.AuthMode,
					"env":     deps.Config.AppEnv,
					"message": "本地员工模拟登录入口已就绪（M7 接入完整后台菜单与会话）。",
				})
			})
		})
	}

	r.NotFound(WriteNotFound)
	r.MethodNotAllowed(WriteMethodNotAllowed)
	return r
}

// NewEdgeRouter 构建访客边缘网关路由树（127.0.0.1:18081）。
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
			"stage":   "M2",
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
