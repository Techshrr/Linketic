//go:build integration

package integration

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return strings.TrimRight(v, "/")
	}
	return fallback
}

func doReq(t *testing.T, client *http.Client, method, url string, cookies ...*http.Cookie) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		t.Fatalf("构造请求失败 %s %s: %v", method, url, err)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("请求失败 %s %s: %v", method, url, err)
	}
	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("读取响应体失败 %s %s: %v", method, url, err)
	}
	return resp, string(bodyBytes)
}

// TestM0HealthAndIsolation 验证 AT-001：
// - core-api 客户端口 (18080)、edge-router (18081)、core-api 员工端口 (18082)、worker (18083)、analytics-worker (18084) 健康端点
// - 客户端口 18080 绝不挂载 /api/v1/staff/*
// - 员工端口 18082 拒绝客户路径与客户会话 Cookie
// - 边缘网关 18081 绝不挂载 /api/v1/* 管理接口
func TestM0HealthAndIsolation(t *testing.T) {
	client := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	services := []struct {
		name      string
		baseURL   string
		allowDeg  bool // analytics-worker 在无 ClickHouse 时允许标注降级状态
	}{
		{"core-api-customer", envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080"), false},
		{"edge-router", envOrDefault("LINKETIC_EDGE_ROUTER_URL", "http://127.0.0.1:18081"), false},
		{"core-api-staff", envOrDefault("LINKETIC_STAFF_API_URL", "http://127.0.0.1:18082"), false},
		{"worker", envOrDefault("LINKETIC_WORKER_URL", "http://127.0.0.1:18083"), false},
		{"analytics-worker", envOrDefault("LINKETIC_ANALYTICS_WORKER_URL", "http://127.0.0.1:18084"), true},
	}

	for _, svc := range services {
		svc := svc
		t.Run("health/"+svc.name, func(t *testing.T) {
			resp, body := doReq(t, client, http.MethodGet, svc.baseURL+"/livez")
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s /livez 期望 200，实际 %d，响应: %s", svc.name, resp.StatusCode, body)
			}
			resp, body = doReq(t, client, http.MethodGet, svc.baseURL+"/readyz")
			if svc.allowDeg {
				if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s /readyz 期望 200 或 503(降级)，实际 %d，响应: %s", svc.name, resp.StatusCode, body)
				}
			} else if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s /readyz 期望 200，实际 %d，响应: %s", svc.name, resp.StatusCode, body)
			}
		})
	}

	coreURL := envOrDefault("LINKETIC_CORE_API_URL", "http://127.0.0.1:18080")
	edgeURL := envOrDefault("LINKETIC_EDGE_ROUTER_URL", "http://127.0.0.1:18081")
	staffURL := envOrDefault("LINKETIC_STAFF_API_URL", "http://127.0.0.1:18082")

	isolationCases := []struct {
		name           string
		method         string
		url            string
		allowedCodes   map[int]bool
		cookies        []*http.Cookie
	}{
		{
			name:         "18080_拒绝_staff_me",
			method:       http.MethodGet,
			url:          coreURL + "/api/v1/staff/me",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true, http.StatusMethodNotAllowed: true},
		},
		{
			name:         "18080_拒绝_staff_auth",
			method:       http.MethodPost,
			url:          coreURL + "/staff/auth/login",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true, http.StatusMethodNotAllowed: true},
		},
		{
			name:         "18082_拒绝客户路径_workspaces",
			method:       http.MethodGet,
			url:          staffURL + "/api/v1/workspaces",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true},
		},
		{
			name:         "18082_拒绝客户路径_resources",
			method:       http.MethodGet,
			url:          staffURL + "/api/v1/w/demo/resources",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true},
		},
		{
			name:         "18082_拒绝客户会话Cookie",
			method:       http.MethodGet,
			url:          staffURL + "/api/v1/staff/me",
			cookies:      []*http.Cookie{{Name: "linketic_session", Value: "fake-customer-session"}},
			allowedCodes: map[int]bool{http.StatusUnauthorized: true, http.StatusForbidden: true, http.StatusNotFound: true},
		},
		{
			name:         "18081_拒绝管理API_staff",
			method:       http.MethodGet,
			url:          edgeURL + "/api/v1/staff/me",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true},
		},
		{
			name:         "18081_拒绝客户API_workspaces",
			method:       http.MethodGet,
			url:          edgeURL + "/api/v1/workspaces",
			allowedCodes: map[int]bool{http.StatusNotFound: true, http.StatusForbidden: true},
		},
	}

	for _, tc := range isolationCases {
		tc := tc
		t.Run("isolation/"+tc.name, func(t *testing.T) {
			resp, body := doReq(t, client, tc.method, tc.url, tc.cookies...)
			if !tc.allowedCodes[resp.StatusCode] {
				t.Fatalf("%s (%s %s) 返回未预期状态码 %d，允许 %v，响应: %s",
					tc.name, tc.method, tc.url, resp.StatusCode, keys(tc.allowedCodes), body)
			}
			// 隔离响应不得泄露 stack trace 或敏感明文
			if strings.Contains(body, "goroutine ") || strings.Contains(body, "POSTGRES_DSN") {
				t.Fatalf("%s 响应包含内部堆栈或配置敏感词: %s", tc.name, body)
			}
		})
	}
}

func keys(m map[int]bool) string {
	var out []string
	for k := range m {
		out = append(out, fmt.Sprintf("%d", k))
	}
	return "[" + strings.Join(out, ",") + "]"
}
