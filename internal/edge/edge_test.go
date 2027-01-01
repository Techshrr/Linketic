package edge

import (
	"context"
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
	}
	for _, ua := range bots {
		if !isPreviewBotUA(ua) {
			t.Fatalf("应识别为预览机器人 UA: %q", ua)
		}
	}
	browsers := []string{
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0",
		"Mozilla/5.0 MicroMessenger/8.0.0",
		"Lark/1.0",
		"QQ/8.9.0",
		"DingTalk/7.0.0",
		"Feishu/6.0.0",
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

func TestP0_3_VisitorFormReferrerPolicyAndOriginCSRF(t *testing.T) {
	svc := NewService(nil, nil, config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		WebOrigin:     "https://www.linketic.com",
		SessionSecret: "p03-test-secret",
	}, nil)
	svc.PolicyLease = 5 * time.Second
	svc.lastSyncAt = time.Now().UTC()

	// 1. 带同源表单提交的访客交互页必须下发 Referrer-Policy: same-origin（即使外层挂 SecurityHeaders 中间件）
	formRenderers := []struct {
		name string
		fn   func(w http.ResponseWriter, r *http.Request)
	}{
		{"burn_confirm", func(w http.ResponseWriter, r *http.Request) { svc.renderBurnConfirmPage(w, r, "ch-1") }},
		{"password_unlock", func(w http.ResponseWriter, r *http.Request) {
			svc.renderPasswordPage(w, r, http.StatusForbidden, "ch-2", "")
		}},
		{"claim_confirm", func(w http.ResponseWriter, r *http.Request) { svc.renderConfirmClaimPage(w, r, "ch-3", "ck-1") }},
	}
	for _, tc := range formRenderers {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "https://s.gojet.test/demo", nil)
		// 模拟先经 httpapi.SecurityHeaders 设置 no-referrer 再渲染表单页
		rec.Header().Set("Referrer-Policy", "no-referrer")
		tc.fn(rec, req)
		if got := rec.Header().Get("Referrer-Policy"); got != "same-origin" {
			t.Fatalf("%s 页面 Referrer-Policy 期望 same-origin，实际=%q", tc.name, got)
		}
	}

	// 2. 纯状态页与外链跳转（/_lk/report 302）仍严格保持 Referrer-Policy: no-referrer
	recStatus := httptest.NewRecorder()
	svc.renderStatusPage(recStatus, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/404", nil), http.StatusNotFound, "链接不存在", "未找到")
	if got := recStatus.Header().Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("状态页 Referrer-Policy 应保留 no-referrer，实际=%q", got)
	}
	router := NewRouter(svc, nil)
	recReport := httptest.NewRecorder()
	router.ServeHTTP(recReport, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/_lk/report", nil))
	if recReport.Code != http.StatusFound || recReport.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("/_lk/report 302 跳转必须保持 no-referrer，实际 code=%d rp=%q", recReport.Code, recReport.Header().Get("Referrer-Policy"))
	}

	// 3. checkSameHostOrigin 与 /_lk/consume、/_lk/unlock、/_lk/claim CSRF 校验：
	//    同源 Origin 放行；Origin: null 与跨站 Origin 严格 403！
	sameReq := httptest.NewRequest(http.MethodPost, "https://s.gojet.test/_lk/consume", nil)
	sameReq.Header.Set("Origin", "https://s.gojet.test")
	if !checkSameHostOrigin(sameReq) {
		t.Fatal("同源 https://s.gojet.test 必须放行")
	}
	for _, badOrigin := range []string{"null", "NULL", "https://evil.example", "http://evil.example"} {
		badReq := httptest.NewRequest(http.MethodPost, "https://s.gojet.test/_lk/consume", nil)
		badReq.Header.Set("Origin", badOrigin)
		if checkSameHostOrigin(badReq) {
			t.Fatalf("非法 Origin=%q 必须被拒绝", badOrigin)
		}
	}

	for _, endpoint := range []string{"/_lk/consume", "/_lk/unlock", "/_lk/claim"} {
		// Origin: null -> 严格 403「请求来源无效」
		reqNull := httptest.NewRequest(http.MethodPost, "https://s.gojet.test"+endpoint, strings.NewReader("challenge=bad"))
		reqNull.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		reqNull.Header.Set("Origin", "null")
		recNull := httptest.NewRecorder()
		router.ServeHTTP(recNull, reqNull)
		if recNull.Code != http.StatusForbidden || !strings.Contains(recNull.Body.String(), "请求来源无效") {
			t.Fatalf("%s Origin: null 期望 403 请求来源无效，实际 code=%d", endpoint, recNull.Code)
		}

		// 跨站 Origin -> 严格 403「请求来源无效」
		reqEvil := httptest.NewRequest(http.MethodPost, "https://s.gojet.test"+endpoint, strings.NewReader("challenge=bad"))
		reqEvil.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		reqEvil.Header.Set("Origin", "https://evil.example")
		recEvil := httptest.NewRecorder()
		router.ServeHTTP(recEvil, reqEvil)
		if recEvil.Code != http.StatusForbidden || !strings.Contains(recEvil.Body.String(), "请求来源无效") {
			t.Fatalf("%s 跨站 Origin 期望 403 请求来源无效，实际 code=%d", endpoint, recEvil.Code)
		}

		// 同源 Origin -> 通过来源校验，不再返回「请求来源无效」（会继续往下校验 challenge）
		reqSame := httptest.NewRequest(http.MethodPost, "https://s.gojet.test"+endpoint, strings.NewReader("challenge=bad"))
		reqSame.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		reqSame.Header.Set("Origin", "https://s.gojet.test")
		recSame := httptest.NewRecorder()
		router.ServeHTTP(recSame, reqSame)
		if strings.Contains(recSame.Body.String(), "请求来源无效") {
			t.Fatalf("%s 同源 Origin 不应报请求来源无效: %s", endpoint, recSame.Body.String())
		}
	}
}

func TestEdgePagesMinimalStylingAndNoExternalAssets(t *testing.T) {
	svc := NewService(nil, nil, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test"}, nil)
	pages := []struct {
		name string
		html string
	}{
		{"status", func() string {
			rec := httptest.NewRecorder()
			svc.renderStatusPage(rec, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/404", nil), http.StatusNotFound, "链接不存在", "未找到对应内容。")
			return rec.Body.String()
		}()},
		{"password", func() string {
			rec := httptest.NewRecorder()
			svc.renderPasswordPage(rec, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/p", nil), http.StatusForbidden, "ch-1", "")
			return rec.Body.String()
		}()},
		{"claim", func() string {
			rec := httptest.NewRecorder()
			svc.renderConfirmClaimPage(rec, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/c", nil), "ch-2", "ck-2")
			return rec.Body.String()
		}()},
		{"burn_confirm", func() string {
			rec := httptest.NewRecorder()
			svc.renderBurnConfirmPage(rec, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/b", nil), "ch-3")
			return rec.Body.String()
		}()},
		{"text", func() string {
			rec := httptest.NewRecorder()
			svc.renderTextPage(rec, httptest.NewRequest(http.MethodGet, "https://s.gojet.test/t", nil), "plain", "", "hello", false)
			return rec.Body.String()
		}()},
		{"bio_light", renderBioHTML(BioDoc{SchemaVersion: 1, Profile: BioProfile{DisplayName: "示例"}}, "minimal_light", "list", "#2563eb", "rounded", false, false, nil, time.Now().UTC())},
		{"bio_dark", renderBioHTML(BioDoc{SchemaVersion: 1, Profile: BioProfile{DisplayName: "示例"}}, "carbon_dark", "list", "#3b82f6", "rounded", false, false, nil, time.Now().UTC())},
	}

	forbidden := []string{"radial-gradient", "linear-gradient", "backdrop-filter", "--bg-glow", "<script", "<link rel=\"stylesheet"}
	for _, p := range pages {
		lower := strings.ToLower(p.html)
		for _, tok := range forbidden {
			if strings.Contains(lower, tok) {
				t.Fatalf("边缘页 %s 不应包含 %q", p.name, tok)
			}
		}
	}
}

func TestFooterBrandHTMLNoDuplicateNameWithLogo(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "https://s.gojet.test/demo", nil)

	// 有合法 Logo 时仅渲染 img（alt 为品牌名），不得并列重复纯文本品牌名
	svcWithLogo := NewService(nil, nil, config.Config{BrandName: "Linketic"}, nil)
	svcWithLogo.BrandLogoProvider = func(context.Context) string {
		return "https://www.linketic.example/brand-assets/logo_light?v=12345678"
	}
	gotLogo := svcWithLogo.footerBrandHTML(req)
	if !strings.Contains(gotLogo, `<img class="brand-logo-img"`) || !strings.Contains(gotLogo, `alt="Linketic"`) {
		t.Fatalf("有合法 Logo 时应渲染 brand-logo-img 并带 alt: %s", gotLogo)
	}
	if strings.Contains(gotLogo, `<span>Linketic</span>`) {
		t.Fatalf("有合法 Logo 时不应重复输出纯文本品牌名: %s", gotLogo)
	}

	// 无 Logo 时渲染纯文本品牌名
	svcNoLogo := NewService(nil, nil, config.Config{BrandName: "Linketic"}, nil)
	gotText := svcNoLogo.footerBrandHTML(req)
	if gotText != `<span>Linketic</span>` {
		t.Fatalf("无 Logo 时应渲染纯文本品牌名，实际=%s", gotText)
	}

	// 非法协议 Logo 时回退到纯文本品牌名
	svcBadLogo := NewService(nil, nil, config.Config{BrandName: "Linketic"}, nil)
	svcBadLogo.BrandLogoProvider = func(context.Context) string { return "javascript:alert(1)" }
	if got := svcBadLogo.footerBrandHTML(req); got != `<span>Linketic</span>` {
		t.Fatalf("非法协议 Logo 应回退纯文本品牌名，实际=%s", got)
	}
}
