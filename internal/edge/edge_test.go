package edge

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestResolveHost(t *testing.T) {
	if got := resolveHost("127.0.0.1:18081", "s.gojet.test"); got != "s.gojet.test" {
		t.Fatalf("回环地址应映射到默认短域，实际 %q", got)
	}
	if got := resolveHost("S.GOJET.TEST:443", "s.gojet.test"); got != "s.gojet.test" {
		t.Fatalf("大写域名带端口规范化失败，实际 %q", got)
	}
	if got := resolveHost("go.brand.example.", "s.gojet.test"); got != "go.brand.example" {
		t.Fatalf("自定义域名尾点规范化失败，实际 %q", got)
	}
	if got := resolveHostForEnv("127.0.0.1:18081", "s.gojet.test", false); got != "127.0.0.1" {
		t.Fatalf("生产模式不应把回环地址映射到公共短域，实际 %q", got)
	}
}

func TestIsPreviewBotUA(t *testing.T) {
	bots := []string{
		"Twitterbot/1.0",
		"facebookexternalhit/1.1",
		"Slackbot-LinkExpanding 1.0",
		"Discordbot/2.0",
		"TelegramBot (like TwitterBot)",
		"Mozilla/5.0 (compatible; Baiduspider/2.0)",
		"Mozilla/5.0 MicroMessenger/8.0.0",
		"Lark/1.0",
	}
	for _, ua := range bots {
		if !isPreviewBotUA(ua) {
			t.Fatalf("应识别为预览机器人 UA: %q", ua)
		}
	}
	browsers := []string{
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0",
		"curl/8.4.0",
		"",
	}
	for _, ua := range browsers {
		if isPreviewBotUA(ua) {
			t.Fatalf("不应误判为预览机器人 UA: %q", ua)
		}
	}
}

func TestChallengeSignAndVerify(t *testing.T) {
	svc := NewService(nil, nil, config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		SessionSecret: "test-secret-for-unit-tests",
	}, nil)

	tok, err := svc.signChallenge(challengeClaims{
		DomainID:      "01950000-0000-7000-8000-000000000001",
		ResourceID:    "01950000-0000-7000-8000-000000000002",
		Slug:          "demo01",
		PolicyVersion: 3,
		Purpose:       "unlock",
	})
	if err != nil {
		t.Fatalf("签发 challenge 失败: %v", err)
	}
	got, err := svc.verifyChallenge(tok, "unlock")
	if err != nil {
		t.Fatalf("校验合法 challenge 失败: %v", err)
	}
	if got.Slug != "demo01" || got.PolicyVersion != 3 {
		t.Fatalf("challenge 载荷不匹配: %+v", got)
	}
	if _, err := svc.verifyChallenge(tok, "claim"); err == nil {
		t.Fatal("用途不匹配时应拒绝 challenge")
	}
	if _, err := svc.verifyChallenge(tok+"x", "unlock"); err == nil {
		t.Fatal("被篡改的 challenge 应拒绝")
	}
	expired, _ := svc.signChallenge(challengeClaims{
		Slug:    "demo01",
		Purpose: "unlock",
		Exp:     time.Now().UTC().Add(-1 * time.Minute).Unix(),
	})
	if _, err := svc.verifyChallenge(expired, "unlock"); err == nil {
		t.Fatal("过期 challenge 应拒绝")
	}
}

func TestGrantCookieAttributes(t *testing.T) {
	// 生产/Secure 模式强制 __Host- 前缀 + Secure + HttpOnly + SameSite=Lax + Path=/ + host-only
	prodSvc := NewService(nil, nil, config.Config{AppEnv: "production", CookieSecure: true}, nil)
	rec := httptest.NewRecorder()
	exp := time.Now().UTC().Add(30 * time.Minute)
	prodSvc.setGrantCookie(rec, "01950000-0000-7000-8000-000000000002", "tok-val", exp)
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("期望 1 个 Cookie，实际 %d", len(cookies))
	}
	c := cookies[0]
	if !strings.HasPrefix(c.Name, "__Host-lk_g_") {
		t.Fatalf("生产 Cookie 必须使用 __Host- 前缀，实际 %q", c.Name)
	}
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
		t.Fatalf("Cookie 安全属性不符合规范: %+v", c)
	}

	// 开发模式不同资源 Cookie 名隔离
	devSvc := NewService(nil, nil, config.Config{AppEnv: "development", CookieSecure: false}, nil)
	n1 := devSvc.grantCookieName("res-1")
	n2 := devSvc.grantCookieName("res-2")
	if n1 == n2 {
		t.Fatalf("不同资源必须使用隔离的 Cookie 名: %q == %q", n1, n2)
	}
}

func TestDisconnectReturns503WithRetryAfter(t *testing.T) {
	svc := NewService(nil, nil, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test"}, nil)
	svc.PolicyLease = 500 * time.Millisecond
	svc.simulatedDown = true
	svc.lastSyncAt = time.Now().UTC().Add(-5 * time.Second)

	router := NewRouter(svc, nil)
	req := httptest.NewRequest(http.MethodGet, "http://s.gojet.test/any-slug", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("断线超租约应返回 503，实际 %d", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("503 响应必须携带 Retry-After 头")
	}
	if !strings.Contains(rec.Body.String(), "服务暂时不可用") {
		t.Fatal("503 响应必须为纯简体中文提示页")
	}
	if rec.Header().Get("Location") != "" {
		t.Fatal("503 响应严禁泄露 Location")
	}
}

func TestProductionHidesDebugRoutes(t *testing.T) {
	svc := NewService(nil, nil, config.Config{AppEnv: "production", Region: "global", ShortHost: "s.gojet.test", CookieSecure: true}, nil)
	router := NewRouter(svc, nil)
	for _, path := range []string{"/_lk/debug/disconnect", "/_lk/debug/reconnect", "/_lk/debug/state"} {
		req := httptest.NewRequest(http.MethodPost, "http://s.gojet.test"+path, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("生产模式绝不能暴露调试端点 %s", path)
		}
	}
}

func TestPasswordPageContainsPromptNoPrivateMeta(t *testing.T) {
	svc := NewService(nil, nil, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test"}, nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://s.gojet.test/secret", nil)
	svc.renderPasswordPage(rec, req, http.StatusForbidden, "ch-token", "")
	body := rec.Body.String()
	if !strings.Contains(body, "请输入分享者设置的访问密码") {
		t.Fatal("输密页缺少规范简体中文提示文案")
	}
	if strings.Contains(body, "og:title") || strings.Contains(body, "og:image") || strings.Contains(body, "<script") {
		t.Fatal("输密页绝不能包含 OG 元数据或外部/内联脚本")
	}
}
