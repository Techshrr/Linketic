package edge

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
)

// NewRouter 构建 M3 访客边缘网关路由树，严格隔离管理接口与平台会话。
// 不修改 internal/httpapi，仅复用其导出的通用中间件与健康探针。
func NewRouter(svc *Service, checks []httpapi.DependencyCheck) http.Handler {
	r := chi.NewRouter()
	const serviceName = "edge-router"

	r.Use(httpapi.RequestID)
	r.Use(httpapi.SecurityHeaders)
	r.Use(httpapi.Recoverer(svc.Logger))

	r.Get("/livez", httpapi.LivezHandler(serviceName, svc.Config.AppEnv, svc.Config.Region))
	r.Get("/readyz", httpapi.ReadyzHandler(serviceName, svc.Config.AppEnv, svc.Config.Region, checks))

	denyAdmin := func(w http.ResponseWriter, req *http.Request) {
		httpapi.WriteNotFound(w, req)
	}
	r.HandleFunc("/api", denyAdmin)
	r.HandleFunc("/api/*", denyAdmin)
	r.HandleFunc("/staff", denyAdmin)
	r.HandleFunc("/staff/*", denyAdmin)

	r.Get("/_lk/status", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"service":      serviceName,
			"region":       svc.Config.Region,
			"stage":        "M8",
			"policy_fresh": svc.isPolicyFresh(),
			"lease_ms":     svc.PolicyLease.Milliseconds(),
		})
	})

	// /_lk/report：跳官网举报表单（兼容 GET/HEAD，严禁通过 URL 转发敏感查询串）
	reportHandler := func(w http.ResponseWriter, req *http.Request) {
		target := strings.TrimRight(svc.Config.WebOrigin, "/") + "/abuse"
		setSafeVisitorHeaders(w)
		http.Redirect(w, req, target, http.StatusFound)
	}
	r.Get("/_lk/report", reportHandler)
	r.Head("/_lk/report", reportHandler)

	// Caddy On-Demand TLS 白名单检查端（仅允许回环或 CADDY_ASK_ALLOWED_CIDRS）
	r.Get("/_internal/caddy/ask", svc.HandleCaddyAsk)

	r.Post("/_lk/unlock", svc.HandleUnlock)
	r.Post("/_lk/claim", svc.HandleClaim)
	r.Post("/_lk/consume", svc.HandleConsume)
	r.Post("/_lk/bio-click", svc.HandleBioClick)

	// 仅 development/test 暴露策略断线模拟控制端（生产环境绝不挂载）
	if svc.Config.IsDevOrTest() {
		r.Post("/_lk/debug/disconnect", svc.HandleDebugDisconnect)
		r.Post("/_lk/debug/reconnect", svc.HandleDebugReconnect)
		r.Get("/_lk/debug/state", svc.HandleDebugState)
	}

	r.Get("/", svc.ServeSlug)
	r.Head("/", svc.ServeSlug)
	r.Get("/{slug}", svc.ServeSlug)
	r.Head("/{slug}", svc.ServeSlug)

	r.NotFound(svc.ServeNotFound)
	r.MethodNotAllowed(func(w http.ResponseWriter, req *http.Request) {
		svc.renderStatusPage(w, req, http.StatusMethodNotAllowed, "不支持的请求方式", "请使用正确的方法访问该地址。")
	})
	return r
}
