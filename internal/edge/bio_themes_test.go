package edge

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
)

var all21ThemeIDsEdge = []string{
	"minimal_light", "carbon_dark",
	"emerald_glow", "glass_frost", "editorial_serif", "bento_grid", "neo_brutal", "sunset_mesh",
	"paper_note", "gallery_frame", "business_card", "podcast_show", "product_catalog", "photo_book",
	"reading_list", "event_schedule", "resume_sheet", "music_album", "works_index", "club_notice", "travel_journal",
}

func makeRichSampleBioDoc(presetID, layout, brandColor string) BioDoc {
	return BioDoc{
		SchemaVersion: 1,
		Profile: BioProfile{
			DisplayName: "林致远 · Linketic 设计与工程实验室（长标题回归）",
			BioText:     "专注多租户链接分发、内容安全与可读排版。English mixed text & CJK 混排段落验证。",
			AvatarURL:   "https://cdn.example.org/avatar.png",
		},
		Theme: BioTheme{
			PresetID:             presetID,
			Layout:               layout,
			BrandColor:           brandColor,
			ButtonStyle:          "rounded",
			HidePlatformBranding: false,
		},
		SEO: &BioSEO{
			Title:       "林致远主页",
			Description: "21 套主题回归样本",
			OGImageURL:  "https://cdn.example.org/og.png",
		},
		Blocks: []BioBlock{
			{ID: "01950000-0000-7000-8000-000000000001", Type: "heading", Visible: true, Data: json.RawMessage(`{"text":"精选入口"}`)},
			{ID: "01950000-0000-7000-8000-000000000002", Type: "link", Visible: true, EndAt: "2028-06-30T00:00:00Z", Data: json.RawMessage(`{"label":"官网与技术博客（含超长英文路径验证 Linketic-Studio-2027）","url":"https://example.org/blog"}`)},
			{ID: "01950000-0000-7000-8000-000000000003", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"开源工具箱","url":"https://example.org/tools"}`)},
			{ID: "01950000-0000-7000-8000-000000000004", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"隐藏草稿链接","url":"https://hidden.example.org"}`)},
			{ID: "01950000-0000-7000-8000-000000000005", Type: "link", Visible: true, StartAt: "2099-01-01T00:00:00Z", Data: json.RawMessage(`{"label":"未来定时块","url":"https://future.example.org"}`)},
			{ID: "01950000-0000-7000-8000-000000000006", Type: "link", Visible: true, EndAt: "2020-01-01T00:00:00Z", Data: json.RawMessage(`{"label":"已过期定时块","url":"https://expired.example.org"}`)},
			{ID: "01950000-0000-7000-8000-000000000007", Type: "divider", Visible: true, Data: json.RawMessage(`{"label":"资料与媒体"}`)},
			{ID: "01950000-0000-7000-8000-000000000008", Type: "file_card", Visible: true, Data: json.RawMessage(`{"resource_id":"01950000-0000-7000-8000-000000000099","label":"年度报告 PDF"}`)},
			{ID: "01950000-0000-7000-8000-000000000009", Type: "file_card", Visible: true, Data: json.RawMessage(`{"resource_id":"01950000-0000-7000-8000-000000000098","label":"已失效文件卡"}`)},
			{ID: "01950000-0000-7000-8000-000000000010", Type: "embed_media", Visible: true, Data: json.RawMessage(`{"provider":"youtube","video_id":"dQw4w9WgXcQ"}`)},
			{ID: "01950000-0000-7000-8000-000000000011", Type: "social_bar", Visible: true, Data: json.RawMessage(`{"links":[{"label":"GitHub","network":"github","url":"https://github.com/linketic"},{"label":"网站","network":"website","url":"https://example.org"}]}`)},
		},
	}
}

func TestAll21ThemesDistinctSSRAndSafety(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	fileURLs := map[string]string{"01950000-0000-7000-8000-000000000099": "https://files.example.org/report"}
	hoverTransformRe := regexp.MustCompile(`:hover[^{]*\{[^}]*transform\s*:`)
	cssVarRe := regexp.MustCompile(`--([a-z-]+):([^;}]+)`)

	fingerprints := map[string]string{}
	for _, themeID := range all21ThemeIDsEdge {
		doc := makeRichSampleBioDoc(themeID, "bento", "#1649c6")
		doc.Blocks[3].Visible = false
		html := renderBioHTML(doc, themeID, "bento", "#1649c6", "rounded", false, false, fileURLs, now)
		lower := strings.ToLower(html)

		// 全局安全红线：禁脚本、禁 iframe、禁外链样式/字体、禁 @import、禁尾随 →
		for _, bad := range []string{"<script", "<iframe", `<link rel="stylesheet`, "@import", "fonts.googleapis.com", "fonts.gstatic.com", "url(http", `href="javascript:`, "→"} {
			if strings.Contains(lower, bad) {
				t.Fatalf("主题 %s 违反安全/文案规范，包含 %q", themeID, bad)
			}
		}

		// 隐藏/过期/未来块不得输出
		for _, hiddenText := range []string{"隐藏草稿链接", "未来定时块", "已过期定时块"} {
			if strings.Contains(html, hiddenText) {
				t.Fatalf("主题 %s 不应渲染不可见或时间窗外内容: %s", themeID, hiddenText)
			}
		}

		// 可见 6 类块核心元素必须全部存在
		for _, must := range []string{"精选入口", "官网与技术博客", "年度报告 PDF", "已失效文件卡", "暂不可用", "点击前往 YouTube 安全观看", "GitHub", "由 Linketic 强力驱动"} {
			if !strings.Contains(html, must) {
				t.Fatalf("主题 %s 缺少预期内容 %q", themeID, must)
			}
		}

		// 指纹唯一性：确保 21 套不是简单的重复输出
		sum := fmt.Sprintf("%x", sha256.Sum256([]byte(html)))
		if prev, dup := fingerprints[sum]; dup {
			t.Fatalf("主题 %s 与 %s 渲染结果完全相同", themeID, prev)
		}
		fingerprints[sum] = themeID

		// 经典两套保持无渐变/无滤镜回归规范；19 套扩展主题严格满足对比度、减少动效、强制色彩与零 hover transform
		if themeID == "minimal_light" || themeID == "carbon_dark" {
			for _, bad := range []string{"radial-gradient", "linear-gradient", "backdrop-filter", "--bg-glow"} {
				if strings.Contains(lower, bad) {
					t.Fatalf("经典主题 %s 不应包含 %q", themeID, bad)
				}
			}
		} else {
			if !strings.Contains(lower, "@media(prefers-reduced-motion:reduce)") {
				t.Fatalf("扩展主题 %s 缺少 prefers-reduced-motion 降级", themeID)
			}
			if !strings.Contains(lower, "@media(forced-colors:active)") {
				t.Fatalf("扩展主题 %s 缺少 forced-colors 高对比回退", themeID)
			}
			if hoverTransformRe.MatchString(lower) {
				t.Fatalf("扩展主题 %s 严禁在 :hover 上使用 transform 导致文字模糊", themeID)
			}
			if strings.Contains(lower, "@keyframes") || strings.Contains(lower, "animation:") && !strings.Contains(lower, "animation:none") {
				t.Fatalf("扩展主题 %s 不应包含持续动画", themeID)
			}
			if themeID == "glass_frost" && !strings.Contains(lower, "@supports not (backdrop-filter:blur(1px))") {
				t.Fatal("glass_frost 必须提供无 backdrop-filter 时的实色回退")
			}

			// 极端品牌色（纯白/纯黑）自动保持高对比度（>= 4.5）
			for _, extreme := range []string{"#ffffff", "#000000", "#ffff00"} {
				extHTML := renderBioHTML(doc, themeID, "list", extreme, "rounded", false, false, fileURLs, now)
				vars := map[string]string{}
				for _, m := range cssVarRe.FindAllStringSubmatch(extHTML, -1) {
					vars[m[1]] = strings.TrimSpace(m[2])
				}
				if ratio := contrastRatio(vars["accent-ink"], vars["surface"]); ratio < 4.5 {
					t.Fatalf("主题 %s 品牌色=%s 下 accent-ink(%s) 与 surface(%s) 对比度不足: %.2f", themeID, extreme, vars["accent-ink"], vars["surface"], ratio)
				}
				if ratio := contrastRatio(vars["on-brand"], vars["brand"]); ratio < 4.5 {
					t.Fatalf("主题 %s 品牌色=%s 下 on-brand(%s) 与 brand(%s) 对比度不足: %.2f", themeID, extreme, vars["on-brand"], vars["brand"], ratio)
				}
			}
		}
	}
}

func TestExtendedThemeEdgeCasesAndSnapshotExport(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)

	// 1. 无头像 + 0 块 / 1 块 / 60 块
	for _, n := range []int{0, 1, 60} {
		blks := make([]BioBlock, 0, n)
		for i := 0; i < n; i++ {
			blks = append(blks, BioBlock{
				ID:      fmt.Sprintf("01950000-0000-7000-8000-%012d", i+1),
				Type:    "link",
				Visible: true,
				Data:    json.RawMessage(fmt.Sprintf(`{"label":"链接项 %d","url":"https://example.org/%d"}`, i+1, i+1)),
			})
		}
		doc := BioDoc{
			SchemaVersion: 1,
			Profile:       BioProfile{DisplayName: "无头像边界测试"},
			Theme:         BioTheme{PresetID: "bento_grid", Layout: "bento"},
			Blocks:        blks,
		}
		html := renderBioHTML(doc, "bento_grid", "bento", "", "rounded", false, false, nil, now)
		if !strings.Contains(html, "avatar-fallback") {
			t.Fatalf("%d 块无头像时应渲染首字 fallback", n)
		}
		if n == 60 && !strings.Contains(html, "链接项 60") {
			t.Fatal("60 块必须完整渲染至第 60 项")
		}
	}

	// 2. 奇数块自动跨列填平空洞
	oddDoc := BioDoc{
		SchemaVersion: 1,
		Profile:       BioProfile{DisplayName: "奇数块网格"},
		Theme:         BioTheme{PresetID: "bento_grid", Layout: "bento"},
		Blocks: []BioBlock{
			{ID: "1", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"一","url":"https://example.org/1"}`)},
			{ID: "2", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"二","url":"https://example.org/2"}`)},
			{ID: "3", Type: "link", Visible: true, Data: json.RawMessage(`{"label":"三","url":"https://example.org/3"}`)},
		},
	}
	oddHTML := renderBioHTML(oddDoc, "bento_grid", "bento", "", "rounded", false, false, nil, now)
	if !strings.Contains(oddHTML, `btn-rounded span-2" href="https://example.org/3"`) {
		t.Fatalf("bento 奇数块末项应自动 span-2 消除空洞: %s", oddHTML)
	}

	// 3. 若显式传入 BIO_SNAPSHOT_OUT_DIR，则导出全部 21 套真实 Edge SSR HTML 供 Playwright 实机验证
	if outDir := strings.TrimSpace(os.Getenv("BIO_SNAPSHOT_OUT_DIR")); outDir != "" {
		if err := os.MkdirAll(outDir, 0o755); err != nil {
			t.Fatalf("创建快照目录失败: %v", err)
		}
		fileURLs := map[string]string{"01950000-0000-7000-8000-000000000099": "https://files.example.org/report"}
		for _, themeID := range all21ThemeIDsEdge {
			layout := "list"
			if themeID == "bento_grid" {
				layout = "bento"
			} else if themeID == "gallery_frame" || themeID == "product_catalog" || themeID == "photo_book" || themeID == "business_card" {
				layout = "grid_2col"
			}
			doc := makeRichSampleBioDoc(themeID, layout, "")
			doc.Blocks[3].Visible = false
			// 置空头像以便在零外网请求模式下测试无外链断图且不产生网络错误
			doc.Profile.AvatarURL = ""
			doc.SEO.OGImageURL = ""
			page := renderBioHTML(doc, themeID, layout, "", "rounded", false, false, fileURLs, now)
			if err := os.WriteFile(fmt.Sprintf("%s/%s.html", outDir, themeID), []byte(page), 0o644); err != nil {
				t.Fatalf("写入快照 %s 失败: %v", themeID, err)
			}
		}
	}
}

// TestEdgeBioThemesEntitlementDB 验证 Edge 回源渲染对免费/付费空间的实时主题权益门禁。
// 仅在显式提供 BIO_TEST_POSTGRES_DSN（指向隔离库 linketic_b_test）与 BIO_TEST_REDIS_URL（DB /4）时运行。
func TestEdgeBioThemesEntitlementDB(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("BIO_TEST_POSTGRES_DSN"))
	redisURL := strings.TrimSpace(os.Getenv("BIO_TEST_REDIS_URL"))
	if dsn == "" || redisURL == "" {
		t.Skip("跳过 Edge 21 主题 DB 测试：未设置 BIO_TEST_POSTGRES_DSN / BIO_TEST_REDIS_URL")
	}
	if !strings.Contains(dsn, "linketic_b_test") || !strings.HasSuffix(redisURL, "/4") {
		t.Fatalf("安全拦截：仅允许 linketic_b_test 与 Redis /4，实际 dsn=%q redis=%q", dsn, redisURL)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	opt, err := goredis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	rdb := goredis.NewClient(opt)
	defer rdb.Close()

	var freePlanID, proPlanID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions WHERE tier='free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions WHERE tier='pro' LIMIT 1`).Scan(&proPlanID); err != nil {
		t.Fatal(err)
	}

	userID := id.NewV7()
	wsFree := id.NewV7()
	wsPro := id.NewV7()
	domFree := id.NewV7()
	domPro := id.NewV7()
	resFree := id.NewV7()
	resPro := id.NewV7()
	hostFree := "bfree-" + wsFree.String()[len(wsFree.String())-6:] + ".test"
	hostPro := "bpro-" + wsPro.String()[len(wsPro.String())-6:] + ".test"

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,$2,'active')`, userID, "BioEdge测试"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'Free',$2,$3,'global'),($4,'Pro',$5,$6,'global')`,
		wsFree, "ef-"+wsFree.String()[:8], freePlanID, wsPro, "ep-"+wsPro.String()[:8], proPlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1,$2,$3,'bio','global','cloudflare','active'),($4,$5,$6,'bio','global','cloudflare','active')`,
		domFree, wsFree, hostFree, domPro, wsPro, hostPro); err != nil {
		t.Fatal(err)
	}
	docBytes, _ := json.Marshal(makeRichSampleBioDoc("emerald_glow", "list", ""))
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, state, review) VALUES ($1,$2,$3,'bio','Free强制',$4,'active','approved'),($5,$6,$3,'bio','Pro扩展',$4,'active','approved')`,
		resFree, wsFree, userID, docBytes, resPro, wsPro); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1,$2,$3,$4,'','primary'),($5,$6,$7,$8,'','primary')`,
		id.NewV7(), wsFree, resFree, domFree, id.NewV7(), wsPro, resPro, domPro); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "b-themes-edge"}, nil)
	svc.ConsumerKey = "edge-router:b-themes:" + wsPro.String()[len(wsPro.String())-6:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM edge_offsets WHERE consumer=$1`, svc.ConsumerKey)
		_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE domain_id IN ($1,$2)`, domFree, domPro)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id IN ($1,$2)`, resFree, resPro)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN ($1,$2,$3,$4)`, domFree, domPro, resFree, resPro)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id IN ($1,$2)`, domFree, domPro)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id IN ($1,$2)`, wsFree, wsPro)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, userID)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	// 1. Free 空间强制渲染 emerald_glow 时安全回退 minimal_light（无 data-theme="emerald_glow"）
	recFree := httptest.NewRecorder()
	router.ServeHTTP(recFree, httptest.NewRequest(http.MethodGet, "http://"+hostFree+"/", nil))
	if recFree.Code != http.StatusOK || strings.Contains(recFree.Body.String(), `data-theme="emerald_glow"`) {
		t.Fatalf("Free 空间不应渲染扩展主题 emerald_glow，code=%d", recFree.Code)
	}

	// 2. Pro 空间正常渲染 emerald_glow（含 data-theme="emerald_glow" 与严格 CSP）
	recPro := httptest.NewRecorder()
	router.ServeHTTP(recPro, httptest.NewRequest(http.MethodGet, "http://"+hostPro+"/", nil))
	if recPro.Code != http.StatusOK || !strings.Contains(recPro.Body.String(), `data-theme="emerald_glow"`) {
		t.Fatalf("Pro 空间应正常渲染 emerald_glow，code=%d", recPro.Code)
	}
	if csp := recPro.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("缺少严格 CSP: %s", csp)
	}
}
