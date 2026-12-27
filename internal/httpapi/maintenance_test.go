package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestMaintenanceModeMiddlewareToggleAndExemptions(t *testing.T) {
	enabled := true
	msg := "系统正在例行升级维护，预计 10 分钟后恢复。"

	cfg := config.Config{
		AppEnv:      "test",
		Region:      "global",
		WebOrigin:   "https://www.example.test",
		AppOrigin:   "https://app.example.test",
		StaffOrigin: "https://admin.example.test",
	}

	customerRouter := NewCustomerRouter(RouterDeps{
		Config: cfg,
		MetaProvider: func(r *http.Request) map[string]any {
			return map[string]any{
				"announcement_enabled": true,
				"announcement_text":    "今晚维护通知",
				"announcement_url":     "https://www.example.test/status",
				"maintenance_mode":     enabled,
				"maintenance_message":  msg,
			}
		},
		MaintenanceProvider: func(r *http.Request) (bool, string) {
			return enabled, msg
		},
	})

	// 1. /api/v1/meta 完整下发公告与维护模式 5 个字段
	metaReq := httptest.NewRequest(http.MethodGet, "/api/v1/meta", nil)
	metaRec := httptest.NewRecorder()
	customerRouter.ServeHTTP(metaRec, metaReq)
	if metaRec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/meta 期望 200，实际 %d", metaRec.Code)
	}
	var meta map[string]any
	if err := json.Unmarshal(metaRec.Body.Bytes(), &meta); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"announcement_enabled", "announcement_text", "announcement_url", "maintenance_mode", "maintenance_message"} {
		if _, ok := meta[k]; !ok {
			t.Fatalf("/api/v1/meta 缺少字段 %q: %+v", k, meta)
		}
	}

	// 2. 维护模式开启时，客户写操作返回 503 maintenance_mode
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/00000000-0000-0000-0000-000000000001/resources", strings.NewReader(`{}`))
	postReq.Header.Set("Authorization", "Bearer test-token")
	postRec := httptest.NewRecorder()
	customerRouter.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusServiceUnavailable || !strings.Contains(postRec.Body.String(), "maintenance_mode") || !strings.Contains(postRec.Body.String(), msg) {
		t.Fatalf("维护模式应拦截写操作并返回 503 maintenance_mode，实际 code=%d body=%s", postRec.Code, postRec.Body.String())
	}

	// 3. 必要端点放行（不应被 503 maintenance_mode 拦截）
	for _, path := range []string{
		"/api/v1/auth/login",
		"/api/v1/auth/logout",
		"/api/v1/handoffs",
		"/callbacks/stripe",
		"/api/v1/workspaces/00000000-0000-0000-0000-000000000001/analytics/insights",
	} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer test-token")
		rec := httptest.NewRecorder()
		customerRouter.ServeHTTP(rec, req)
		if rec.Code == http.StatusServiceUnavailable && strings.Contains(rec.Body.String(), "maintenance_mode") {
			t.Fatalf("放行端点 %s 不应被维护模式拦截", path)
		}
	}

	// 4. 员工后台路由树不受维护模式影响
	staffRouter := NewStaffRouter(RouterDeps{
		Config: cfg,
		MaintenanceProvider: func(r *http.Request) (bool, string) {
			return true, msg
		},
	})
	staffReq := httptest.NewRequest(http.MethodPost, "/api/v1/staff/settings/general", strings.NewReader(`{}`))
	staffRec := httptest.NewRecorder()
	staffRouter.ServeHTTP(staffRec, staffReq)
	if staffRec.Code == http.StatusServiceUnavailable && strings.Contains(staffRec.Body.String(), "maintenance_mode") {
		t.Fatalf("staff-api 不应受维护模式拦截")
	}

	// 5. 关闭维护模式后立即放行客户写操作
	enabled = false
	postAfter := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/00000000-0000-0000-0000-000000000001/resources", strings.NewReader(`{}`))
	postAfter.Header.Set("Authorization", "Bearer test-token")
	recAfter := httptest.NewRecorder()
	customerRouter.ServeHTTP(recAfter, postAfter)
	if recAfter.Code == http.StatusServiceUnavailable && strings.Contains(recAfter.Body.String(), "maintenance_mode") {
		t.Fatalf("关闭维护模式后不应继续拦截写操作")
	}
}
