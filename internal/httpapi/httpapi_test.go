package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
)

func testConfig() config.Config {
	return config.Config{
		AppEnv:      "test",
		Region:      "global",
		WebOrigin:   "http://127.0.0.1:4321",
		AppOrigin:   "http://127.0.0.1:5173",
		StaffOrigin: "http://127.0.0.1:5174",
		AuthMode:    "local_fixture",
	}
}

func TestRecovererSanitizesPanic(t *testing.T) {
	var buf bytes.Buffer
	logger := logx.NewWriter(&buf, "test-svc", "test", 0)
	secret := "SUPER_SECRET_PASSWORD_12345"

	h := RequestID(SecurityHeaders(Recoverer(logger)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("boom password=" + secret)
	}))))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/panic", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("期望 500，实际 %d", rec.Code)
	}
	if rec.Header().Get("X-Request-Id") == "" {
		t.Fatal("缺少 X-Request-Id")
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("缺少 Cache-Control: no-store")
	}
	if rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatal("缺少 X-Frame-Options: DENY")
	}
	if strings.Contains(buf.String(), secret) || strings.Contains(rec.Body.String(), secret) {
		t.Fatal("panic 日志或响应泄露了敏感内容")
	}
	var p httpx.Problem
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("解析 Problem JSON 失败: %v", err)
	}
	if p.Code != "internal_error" {
		t.Fatalf("期望 internal_error，实际 %s", p.Code)
	}
}

func TestOriginCheck(t *testing.T) {
	h := OriginCheck([]string{"http://127.0.0.1:5173"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// 跨源写操作拒绝
	req := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	req.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("跨源写操作期望 403，实际 %d", rec.Code)
	}

	// 同源（大小写与尾斜杠不敏感）放行
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	req2.Header.Set("Origin", "HTTP://127.0.0.1:5173/")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("同源写操作期望 200，实际 %d", rec2.Code)
	}
}

func TestCSRFMiddleware(t *testing.T) {
	h := CSRF(CSRFConfig{
		CookieNames:        []string{CustomerCSRFCookieName, CustomerCSRFDevCookieName},
		SessionCookieNames: []string{CustomerSessionCookieName, CustomerSessionDevCookieName},
		ExemptPaths:        []string{"/api/v1/bootstrap"},
		AllowBearerBypass:  true,
	})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// 缺 CSRF 拒绝
	req := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("缺 CSRF 期望 403，实际 %d", rec.Code)
	}

	// Cookie 与 Header 匹配放行
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	req2.AddCookie(&http.Cookie{Name: CustomerCSRFDevCookieName, Value: "tok-12345678"})
	req2.Header.Set(CSRFHeaderName, "tok-12345678")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("有效 CSRF 期望 200，实际 %d", rec2.Code)
	}

	// Bearer 与 Cookie 混用拒绝（400，含 GET）
	req3 := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	req3.Header.Set("Authorization", "Bearer lk_api_test_key")
	req3.AddCookie(&http.Cookie{Name: CustomerSessionDevCookieName, Value: "sess-abc"})
	rec3 := httptest.NewRecorder()
	h.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusBadRequest {
		t.Fatalf("POST Bearer 与会话 Cookie 混用期望 400，实际 %d", rec3.Code)
	}
	req3g := httptest.NewRequest(http.MethodGet, "/api/v1/items", nil)
	req3g.Header.Set("Authorization", "Bearer lk_api_test_key")
	req3g.AddCookie(&http.Cookie{Name: CustomerSessionDevCookieName, Value: "sess-abc"})
	rec3g := httptest.NewRecorder()
	h.ServeHTTP(rec3g, req3g)
	if rec3g.Code != http.StatusBadRequest {
		t.Fatalf("GET Bearer 与会话 Cookie 混用期望 400，实际 %d", rec3g.Code)
	}

	// 仅 Bearer 放行
	req4 := httptest.NewRequest(http.MethodPost, "/api/v1/items", nil)
	req4.Header.Set("Authorization", "Bearer lk_api_test_key")
	rec4 := httptest.NewRecorder()
	h.ServeHTTP(rec4, req4)
	if rec4.Code != http.StatusOK {
		t.Fatalf("独立 Bearer 请求期望 200，实际 %d", rec4.Code)
	}

	// 豁免路径放行
	req5 := httptest.NewRequest(http.MethodPost, "/api/v1/bootstrap", nil)
	rec5 := httptest.NewRecorder()
	h.ServeHTTP(rec5, req5)
	if rec5.Code != http.StatusOK {
		t.Fatalf("豁免路径期望 200，实际 %d", rec5.Code)
	}
}

func TestIdempotencyMiddleware(t *testing.T) {
	store := NewMemoryIdempotencyStore()
	calls := 0
	h := Idempotency(store, IdempotencyConfig{})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		httpx.WriteJSON(w, http.StatusCreated, map[string]int{"call": calls})
	}))

	// 首次请求
	req1 := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"title":"hello"}`))
	req1.Header.Set(IdempotencyHeaderName, "idem-key-0001")
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusCreated || calls != 1 {
		t.Fatalf("首次请求异常: code=%d calls=%d", rec1.Code, calls)
	}

	// 同键同体 -> 重放，不重复执行业务
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"title":"hello"}`))
	req2.Header.Set(IdempotencyHeaderName, "idem-key-0001")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusCreated || calls != 1 || rec2.Header().Get("X-Idempotency-Replay") != "true" {
		t.Fatalf("同键重放异常: code=%d calls=%d replay=%q body=%s", rec2.Code, calls, rec2.Header().Get("X-Idempotency-Replay"), rec2.Body.String())
	}

	// 同键异体 -> 409 idempotency_conflict
	req3 := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"title":"different"}`))
	req3.Header.Set(IdempotencyHeaderName, "idem-key-0001")
	rec3 := httptest.NewRecorder()
	h.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusConflict {
		t.Fatalf("同键异体期望 409，实际 %d", rec3.Code)
	}
	var p httpx.Problem
	if err := json.Unmarshal(rec3.Body.Bytes(), &p); err != nil || p.Code != "idempotency_conflict" {
		t.Fatalf("期望 idempotency_conflict，实际 %s err=%v", rec3.Body.String(), err)
	}
}

func TestSurfaceIsolationAndHealth(t *testing.T) {
	cfg := testConfig()
	okChecks := []DependencyCheck{
		{Name: "postgres", Critical: true, Check: func(context.Context) (bool, string, error) { return false, "ok", nil }},
	}

	customer := NewCustomerRouter(RouterDeps{Config: cfg, Checks: okChecks, IdempotencyStore: NewMemoryIdempotencyStore()})
	staff := NewStaffRouter(RouterDeps{Config: cfg, Checks: okChecks, IdempotencyStore: NewMemoryIdempotencyStore()})

	// 18080 绝不挂 /api/v1/staff/* 与 /staff/auth/*
	for _, path := range []string{"/api/v1/staff/me", "/staff/auth/login"} {
		rec := httptest.NewRecorder()
		customer.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("客户路由 %s 期望 404，实际 %d", path, rec.Code)
		}
	}

	// 18082 拒绝客户路径与客户会话 Cookie
	recW := httptest.NewRecorder()
	staff.ServeHTTP(recW, httptest.NewRequest(http.MethodGet, "/api/v1/workspaces", nil))
	if recW.Code != http.StatusNotFound {
		t.Fatalf("员工路由 /api/v1/workspaces 期望 404，实际 %d", recW.Code)
	}
	reqCustCookie := httptest.NewRequest(http.MethodGet, "/api/v1/staff/me", nil)
	reqCustCookie.AddCookie(&http.Cookie{Name: "linketic_session", Value: "fake"})
	recCC := httptest.NewRecorder()
	staff.ServeHTTP(recCC, reqCustCookie)
	if recCC.Code != http.StatusForbidden {
		t.Fatalf("员工路由携带客户 Cookie 期望 403，实际 %d", recCC.Code)
	}

	// analytics-worker 可选依赖降级标注
	analytics := NewWorkerHealthRouter(RouterDeps{
		Config:      cfg,
		ServiceName: "analytics-worker",
		Checks: []DependencyCheck{
			{Name: "postgres", Critical: true, Check: func(context.Context) (bool, string, error) { return false, "ok", nil }},
			{Name: "clickhouse", Critical: false, Check: func(context.Context) (bool, string, error) {
				return true, "未配置 CLICKHOUSE_DSN，已优雅降级", nil
			}},
		},
	})
	recA := httptest.NewRecorder()
	analytics.ServeHTTP(recA, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if recA.Code != http.StatusOK {
		t.Fatalf("analytics-worker /readyz 降级期望 200，实际 %d", recA.Code)
	}
	var hr HealthResponse
	if err := json.Unmarshal(recA.Body.Bytes(), &hr); err != nil {
		t.Fatalf("解析 HealthResponse 失败: %v", err)
	}
	if hr.Status != "degraded" || hr.Dependencies["clickhouse"].Status != "degraded" {
		t.Fatalf("降级状态未正确标注: %+v", hr)
	}

	// 关键依赖失败返回 503
	broken := NewWorkerHealthRouter(RouterDeps{
		Config:      cfg,
		ServiceName: "worker",
		Checks: []DependencyCheck{
			{Name: "postgres", Critical: true, Check: func(context.Context) (bool, string, error) { return false, "连接失败", errors.New("down") }},
		},
	})
	recB := httptest.NewRecorder()
	broken.ServeHTTP(recB, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if recB.Code != http.StatusServiceUnavailable {
		t.Fatalf("关键依赖失败期望 503，实际 %d", recB.Code)
	}
}

func TestIdempotencyPrincipalIsolationAndReports(t *testing.T) {
	store := NewMemoryIdempotencyStore()
	hits := 0
	h := Idempotency(store, IdempotencyConfig{})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"seq":` + string(rune('0'+hits)) + `}`))
	}))

	// 两个不同会话 Cookie 使用相同 Idempotency-Key + 不同请求体 -> 互不冲突、各自执行
	reqA := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"user":"A"}`))
	reqA.Header.Set(IdempotencyHeaderName, "shared-key-123456")
	reqA.AddCookie(&http.Cookie{Name: CustomerSessionDevCookieName, Value: "session-token-AAA"})
	recA := httptest.NewRecorder()
	h.ServeHTTP(recA, reqA)

	reqB := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"user":"B"}`))
	reqB.Header.Set(IdempotencyHeaderName, "shared-key-123456")
	reqB.AddCookie(&http.Cookie{Name: CustomerSessionDevCookieName, Value: "session-token-BBB"})
	recB := httptest.NewRecorder()
	h.ServeHTTP(recB, reqB)

	if recA.Code != http.StatusCreated || recB.Code != http.StatusCreated || hits != 2 {
		t.Fatalf("跨用户幂等键未隔离: codeA=%d codeB=%d hits=%d", recA.Code, recB.Code, hits)
	}

	// 同用户重复键应重放
	reqA2 := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"user":"A"}`))
	reqA2.Header.Set(IdempotencyHeaderName, "shared-key-123456")
	reqA2.AddCookie(&http.Cookie{Name: CustomerSessionDevCookieName, Value: "session-token-AAA"})
	recA2 := httptest.NewRecorder()
	h.ServeHTTP(recA2, reqA2)
	if recA2.Header().Get("X-Idempotency-Replay") != "true" || hits != 2 {
		t.Fatalf("同用户幂等重放失败: replay=%q hits=%d", recA2.Header().Get("X-Idempotency-Replay"), hits)
	}

	// Bearer 令牌与会话 Cookie 之间也必须隔离
	reqC := httptest.NewRequest(http.MethodPost, "/api/v1/items", strings.NewReader(`{"user":"C"}`))
	reqC.Header.Set(IdempotencyHeaderName, "shared-key-123456")
	reqC.Header.Set("Authorization", "Bearer lk_test_token_CCC")
	recC := httptest.NewRecorder()
	h.ServeHTTP(recC, reqC)
	if recC.Code != http.StatusCreated || hits != 3 {
		t.Fatalf("Bearer 幂等键未与会话隔离: codeC=%d hits=%d", recC.Code, hits)
	}

	// POST /api/v1/reports 必须标记为敏感响应（绝不缓存一次性 receipt）
	if !isSensitiveReplayOperation("POST /api/v1/reports") {
		t.Fatal("POST /api/v1/reports 必须被视为敏感幂等操作")
	}
}

func TestP1_1_PublicReadCORSWhitelistAndIsolation(t *testing.T) {
	cfg := config.Config{
		AppEnv:      "test",
		Region:      "global",
		WebOrigin:   "https://www.linketic.com",
		AppOrigin:   "https://app.linketic.com",
		StaffOrigin: "https://admin.linketic.com",
		AuthMode:    "local_fixture",
	}
	router := NewCustomerRouter(RouterDeps{
		Config:           cfg,
		IdempotencyStore: NewMemoryIdempotencyStore(),
		StatusHandler: func(w http.ResponseWriter, _ *http.Request) {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{"overall": "operational"})
		},
	})

	// 直接测试中间件对所有公开只读端点（/api/v1/seo, /api/v1/plans, /api/v1/legal/public/*, /api/v1/meta, /api/v1/status）
	mw := PublicReadCORS([]string{cfg.WebOrigin, cfg.AppOrigin, cfg.StaffOrigin})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	publicPaths := []string{
		"/api/v1/seo",
		"/api/v1/plans",
		"/api/v1/legal/public/terms",
		"/api/v1/meta",
		"/api/v1/status",
	}
	allowedOrigins := []string{cfg.WebOrigin, cfg.AppOrigin, cfg.StaffOrigin}
	for _, p := range publicPaths {
		for _, orig := range allowedOrigins {
			req := httptest.NewRequest(http.MethodGet, p, nil)
			req.Header.Set("Origin", orig)
			rec := httptest.NewRecorder()
			mw.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s 期望 200，实际 %d", p, rec.Code)
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != orig {
				t.Fatalf("%s 匹配白名单 %s 期望 ACAO=%s，实际=%q", p, orig, orig, got)
			}
			if !strings.Contains(rec.Header().Get("Vary"), "Origin") {
				t.Fatalf("%s 缺少 Vary: Origin", p)
			}
			if rec.Header().Get("Access-Control-Allow-Credentials") != "" {
				t.Fatalf("%s 严禁输出 Access-Control-Allow-Credentials", p)
			}
		}

		// 未登记来源与 Origin: null 绝不返回 ACAO
		for _, badOrig := range []string{"https://evil.example", "null"} {
			req := httptest.NewRequest(http.MethodGet, p, nil)
			req.Header.Set("Origin", badOrig)
			rec := httptest.NewRecorder()
			mw.ServeHTTP(rec, req)
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
				t.Fatalf("%s 非法 Origin=%q 绝不能返回 ACAO，实际=%q", p, badOrig, got)
			}
		}
	}

	// 非公开接口即使携带 WEB_ORIGIN 也绝不返回 ACAO
	reqPriv := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces", nil)
	reqPriv.Header.Set("Origin", cfg.WebOrigin)
	recPriv := httptest.NewRecorder()
	mw.ServeHTTP(recPriv, reqPriv)
	if got := recPriv.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("私有接口绝不能返回 ACAO，实际=%q", got)
	}

	// 验证真实 CustomerRouter 上 /api/v1/meta 与 /api/v1/status 跨子域 CORS 生效
	for _, path := range []string{"/api/v1/meta", "/api/v1/status"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Origin", cfg.WebOrigin)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Header().Get("Access-Control-Allow-Origin") != cfg.WebOrigin || !strings.Contains(rec.Header().Get("Vary"), "Origin") {
			t.Fatalf("CustomerRouter %s CORS 头异常: code=%d acao=%q vary=%q", path, rec.Code, rec.Header().Get("Access-Control-Allow-Origin"), rec.Header().Get("Vary"))
		}
	}
}
