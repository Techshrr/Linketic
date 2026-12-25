package edge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestRenderBioHTMLSecurityAndThemes(t *testing.T) {
	doc := BioDoc{
		SchemaVersion: 1,
		Profile: BioProfile{
			DisplayName: "创作者<script>alert(1)</script>",
			BioText:     "你好，世界 <b>raw</b>",
			AvatarURL:   "https://cdn.example.org/avatar.png",
		},
		Theme: BioTheme{
			PresetID:             "carbon_dark",
			Layout:               "grid_2col",
			BrandColor:           "#16a34a",
			ButtonStyle:          "pill",
			HidePlatformBranding: true,
		},
		SEO: &BioSEO{
			Title:       "SEO 标题",
			Description: "SEO 描述",
			OGImageURL:  "https://cdn.example.org/og.png",
		},
		Blocks: []BioBlock{
			{ID: "1", Type: "heading", Visible: true, Data: json.RawMessage(`{"text":"精选链接"}`)},
			{ID: "2", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"官网","url":"https://example.org"}`)},
			{ID: "3", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"恶链","url":"javascript:alert(1)"}`)},
			{ID: "4", Type: "link", Visible: false, Data: json.RawMessage(`{"label":"隐藏项","url":"https://hidden.example.org"}`)},
			{ID: "5", Type: "embed_media", Visible: true, Data: json.RawMessage(`{"provider":"youtube","video_id":"dQw4w9WgXcQ"}`)},
			{ID: "6", Type: "social_bar", Visible: true, Data: json.RawMessage(`{"links":[{"label":"GitHub","network":"github","url":"https://github.com/linketic"}]}`)},
			{ID: "7", Type: "divider", Visible: true, Data: json.RawMessage(`{"label":"分隔"}`)},
		},
	}

	// 1. 公开无权去品牌：页脚必须仍显示「由 Linketic 强力驱动」，严禁脚本与 iframe
	html := renderBioHTML(doc, "carbon_dark", "grid_2col", "#16a34a", "pill", false, false, nil, time.Now().UTC())
	if strings.Contains(html, "<script>") || strings.Contains(html, "<iframe") || strings.Contains(html, `href="javascript:`) {
		t.Fatalf("Bio SSR 绝不能包含 script/iframe/javascript: %s", html)
	}
	if !strings.Contains(html, "由 Linketic 强力驱动") {
		t.Fatal("无 hide_brand 权益时必须展示平台页脚")
	}
	if strings.Contains(html, "隐藏项") {
		t.Fatal("visible=false 的块不应渲染")
	}
	if !strings.Contains(html, "点击前往 YouTube 安全观看") || !strings.Contains(html, `property="og:title"`) {
		t.Fatal("缺少安全视频提示卡或公开 SEO 标签")
	}

	// 2. 受保护主页：绝不泄露 SEO / OG / 头像
	protHTML := renderBioHTML(doc, "minimal_light", "list", "#1649c6", "rounded", true, true, nil, time.Now().UTC())
	if strings.Contains(protHTML, `property="og:`) || strings.Contains(protHTML, "avatar.png") || strings.Contains(protHTML, "SEO 标题") {
		t.Fatal("受保护 Bio 主页绝不能泄露 SEO/OG/头像")
	}
	if !strings.Contains(protHTML, `content="noindex, nofollow, noarchive"`) {
		t.Fatal("受保护 Bio 主页必须声明 noindex")
	}
	if strings.Contains(protHTML, "由 Linketic 强力驱动") {
		t.Fatal("有 hide_brand 权益且 hide_platform_branding=true 时应隐藏平台页脚")
	}
}

func TestEdgeM5BioRootDomainAndBrandingEntitlement(t *testing.T) {
	pool, rdb, userID, wsID, _ := openTestDeps(t)
	ctx := context.Background()

	// 创建专属私有 Bio 域（无 default_url，验证 slug='' 根路径）
	bioDomID := id.NewV7()
	rawDom := strings.ReplaceAll(bioDomID.String(), "-", "")
	bioHost := "bio-" + rawDom[len(rawDom)-10:] + ".test"
	_, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, default_url)
		VALUES ($1, $2, $3, 'bio', 'global', 'cloudflare', 'active', NULL)
	`, bioDomID, wsID, bioHost)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		mustExec := func(q string, args ...any) {
			if _, err := pool.Exec(bg, q, args...); err != nil {
				t.Errorf("M5 Bio 清理失败 SQL=%q: %v", q, err)
			}
		}
		mustExec(`DELETE FROM addresses WHERE domain_id = $1`, bioDomID)
		mustExec(`DELETE FROM domain_checks WHERE domain_id = $1`, bioDomID)
		mustExec(`DELETE FROM edge_changes WHERE entity_id = $1`, bioDomID)
		mustExec(`DELETE FROM domains WHERE id = $1`, bioDomID)
	})

	bioDoc := BioDoc{
		SchemaVersion: 1,
		Profile:       BioProfile{DisplayName: "私有根域主页", BioText: "欢迎访问"},
		Theme: BioTheme{
			PresetID:             "carbon_dark",
			Layout:               "list",
			BrandColor:           "#2563eb",
			ButtonStyle:          "pill",
			HidePlatformBranding: true,
		},
		Blocks: []BioBlock{
			{ID: "01950000-0000-7000-8000-000000000021", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"主站","url":"https://example.org"}`)},
		},
	}
	payloadBytes, _ := json.Marshal(bioDoc)
	resID := id.NewV7()
	_, err = pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, state, review)
		VALUES ($1, $2, $3, 'bio', '私有根域主页', $4, 'active', 'approved')
	`, resID, wsID, userID, payloadBytes)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
		VALUES ($1, $2, $3, $4, '', 'primary')
	`, id.NewV7(), wsID, resID, bioDomID)
	if err != nil {
		t.Fatal(err)
	}

	// 读取空间当前套餐是否含 hide_brand，用于精确断言
	var limitsRaw []byte
	_ = pool.QueryRow(ctx, `
		SELECT pv.limits FROM workspaces w JOIN plan_versions pv ON pv.id = w.plan_id WHERE w.id = $1
	`, wsID).Scan(&limitsRaw)
	expectHidden := hasHideBrandEntitlement(limitsRaw)

	cfg := config.Config{
		AppEnv:        "test",
		Region:        "global",
		ShortHost:     "s.gojet.test",
		WebOrigin:     "http://127.0.0.1:4321",
		SessionSecret: "m5-bio-edge-test",
	}
	svc := NewService(pool, rdb, cfg, nil)
	svc.ConsumerKey = "edge-router:test-m5:" + rawDom[len(rawDom)-8:]
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+bioHost+"/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("私有 Bio 域根路径期望 200，实际 %d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, "私有根域主页") || !strings.Contains(body, "https://example.org") {
		t.Fatalf("Bio 根路径 SSR 内容异常: %s", body)
	}
	hasFooterBrand := strings.Contains(body, "由 Linketic 强力驱动")
	if expectHidden && hasFooterBrand {
		t.Fatal("有 hide_brand 权益时应隐藏页脚")
	}
	if !expectHidden && !hasFooterBrand {
		t.Fatal("AT-045：无 hide_brand 权益时严禁隐藏页脚")
	}
}
