package resources

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestAll21BioThemesMetadataAndGroups(t *testing.T) {
	specs := AllBioThemeSpecs()
	if len(specs) != 21 {
		t.Fatalf("必须恰好定义 21 套主题，实际 %d", len(specs))
	}
	wantIDs := []string{
		"minimal_light", "carbon_dark",
		"emerald_glow", "glass_frost", "editorial_serif", "bento_grid", "neo_brutal", "sunset_mesh",
		"paper_note", "gallery_frame", "business_card", "podcast_show", "product_catalog", "photo_book",
		"reading_list", "event_schedule", "resume_sheet", "music_album", "works_index", "club_notice", "travel_journal",
	}
	seen := map[string]bool{}
	groupCount := map[BioThemeGroup]int{}
	freeCount := 0
	for i, spec := range specs {
		if spec.ID != wantIDs[i] {
			t.Fatalf("第 %d 套主题 ID 不符: want=%s got=%s", i+1, wantIDs[i], spec.ID)
		}
		if seen[spec.ID] {
			t.Fatalf("主题 ID 重复: %s", spec.ID)
		}
		seen[spec.ID] = true
		if strings.TrimSpace(spec.Label) == "" || strings.TrimSpace(spec.Summary) == "" {
			t.Fatalf("主题 %s 缺少中文展示名或摘要", spec.ID)
		}
		if !allowedLayouts[spec.RecommendedLayout] {
			t.Fatalf("主题 %s 推荐布局无效: %s", spec.ID, spec.RecommendedLayout)
		}
		groupCount[spec.Group]++
		if spec.Free {
			freeCount++
		}
	}
	if freeCount != 2 || groupCount[BioThemeGroupClassic] != 2 || groupCount[BioThemeGroupFeatured] != 6 || groupCount[BioThemeGroupScene] != 13 {
		t.Fatalf("分组或免费数量不符: free=%d classic=%d featured=%d scene=%d",
			freeCount, groupCount[BioThemeGroupClassic], groupCount[BioThemeGroupFeatured], groupCount[BioThemeGroupScene])
	}
}

func TestBioThemesEntitlementMatrix(t *testing.T) {
	cases := []struct {
		name     string
		tier     string
		limits   string
		benefits []string
		want     bool
	}{
		{"free_default", "free", `{"hide_brand":false}`, nil, false},
		{"lite_default", "lite", `{"hide_brand":true}`, nil, true},
		{"pro_default", "pro", `{"hide_brand":true}`, nil, true},
		{"team_default", "team", `{"hide_brand":true}`, nil, true},
		{"business_default", "business", `{"hide_brand":true}`, nil, true},
		{"enterprise_default", "enterprise", `{"hide_brand":true}`, nil, true},
		{"free_limits_bio_themes_all", "free", `{"bio_themes":"all"}`, nil, true},
		{"free_limits_premium_true", "free", `{"premium_bio_themes":true}`, nil, true},
		{"lite_limits_explicit_deny", "lite", `{"bio_themes":"free"}`, nil, false},
		{"pro_limits_premium_false", "pro", `{"premium_bio_themes":false}`, nil, false},
		{"free_with_entitlement_all", "free", `{"bio_themes":"free"}`, []string{`{"bio_themes":"all"}`}, true},
		{"free_with_entitlement_bool", "free", `{}`, []string{`{"premium_bio_themes":true}`}, true},
		{"free_with_prepaid_pro", "free", `{}`, []string{`{"mode":"prepaid","tier":"pro","status":"active"}`}, true},
		{"free_with_expired_entitlement", "free", `{}`, []string{`{"bio_themes":"all","status":"expired"}`}, false},
		{"free_with_refunded_entitlement", "free", `{}`, []string{`{"mode":"prepaid","tier":"pro","status":"refunded"}`}, false},
	}
	for _, tc := range cases {
		var rawBenefits []json.RawMessage
		for _, b := range tc.benefits {
			rawBenefits = append(rawBenefits, json.RawMessage(b))
		}
		got := IsPremiumBioThemesAllowed(tc.tier, []byte(tc.limits), rawBenefits)
		if got != tc.want {
			t.Fatalf("%s: want=%v got=%v", tc.name, tc.want, got)
		}
	}
}

func TestValidateAll21ThemesAndZeroFieldLoss(t *testing.T) {
	baseBlocks := []map[string]any{
		{
			"id":        "01950000-0000-7000-8000-000000000101",
			"type":      "heading",
			"visible":   true,
			"grid_span": 2,
			"data":      map[string]any{"text": "核心作品与入口"},
		},
		{
			"id":        "01950000-0000-7000-8000-000000000102",
			"type":      "link",
			"visible":   true,
			"start_at":  "2026-01-01T00:00:00Z",
			"end_at":    "2028-01-01T00:00:00Z",
			"grid_span": 1,
			"data":      map[string]any{"label": "主站入口", "url": "https://example.org", "icon": "globe"},
		},
		{
			"id":      "01950000-0000-7000-8000-000000000103",
			"type":    "divider",
			"visible": false,
			"data":    map[string]any{"label": "分隔"},
		},
		{
			"id":      "01950000-0000-7000-8000-000000000104",
			"type":    "social_bar",
			"visible": true,
			"data": map[string]any{
				"links": []map[string]any{
					{"label": "GitHub", "network": "github", "url": "https://github.com/linketic"},
					{"label": "网站", "network": "website", "url": "https://example.org"},
				},
			},
		},
		{
			"id":      "01950000-0000-7000-8000-000000000105",
			"type":    "file_card",
			"visible": true,
			"data":    map[string]any{"resource_id": "01950000-0000-7000-8000-000000000199", "label": "品牌资料包"},
		},
		{
			"id":      "01950000-0000-7000-8000-000000000106",
			"type":    "embed_media",
			"visible": true,
			"data":    map[string]any{"provider": "youtube", "video_id": "dQw4w9WgXcQ"},
		},
	}

	var canonicalBlocks []BioBlock
	for _, spec := range AllBioThemeSpecs() {
		docMap := map[string]any{
			"schema_version": 1,
			"profile": map[string]any{
				"display_name": "全主题回归",
				"bio_text":     "验证 6 类块切换零丢失",
				"avatar_url":   "https://cdn.example.org/avatar.png",
			},
			"theme": map[string]any{
				"preset_id":              spec.ID,
				"layout":                 spec.RecommendedLayout,
				"brand_color":            "#1649c6",
				"button_style":           "outline",
				"hide_platform_branding": false,
			},
			"seo": map[string]any{
				"title":        "回归标题",
				"description":  "回归描述",
				"og_image_url": "https://cdn.example.org/og.png",
				"no_index":     false,
			},
			"blocks": baseBlocks,
		}
		raw, _ := json.Marshal(docMap)

		// 1. Free 无权益校验：仅 2 套基础主题放行，19 套扩展主题严格 403 feature_disabled 且提示升级
		_, stFree, codeFree, msgFree := ValidateBioDocumentWithOptions(raw, BioValidationOptions{
			PremiumThemesAllowed: false,
		})
		if spec.Free {
			if stFree != 0 {
				t.Fatalf("免费主题 %s 应在 Free 空间放行: st=%d msg=%s", spec.ID, stFree, msgFree)
			}
		} else {
			if stFree != http.StatusForbidden || codeFree != "feature_disabled" || !strings.Contains(msgFree, "升级") {
				t.Fatalf("扩展主题 %s 应在 Free 空间返回 403 feature_disabled 且引导升级，实际 %d %s %q", spec.ID, stFree, codeFree, msgFree)
			}
		}

		// 2. Paid/有权益校验：全部 21 套放行且 blocks 完全一致无丢失
		parsed, stPaid, _, msgPaid := ValidateBioDocumentWithOptions(raw, BioValidationOptions{
			HideBrandAllowed:     true,
			PremiumThemesAllowed: true,
		})
		if stPaid != 0 {
			t.Fatalf("有权益空间主题 %s 应通过校验: st=%d msg=%s", spec.ID, stPaid, msgPaid)
		}
		if canonicalBlocks == nil {
			canonicalBlocks = parsed.Blocks
		} else if !reflect.DeepEqual(canonicalBlocks, parsed.Blocks) {
			t.Fatalf("切换至主题 %s 后 blocks 出现字段差异或乱序", spec.ID)
		}
	}

	// 未知主题 ID -> 422
	badPreset := json.RawMessage(`{"schema_version":1,"profile":{"display_name":"x"},"theme":{"preset_id":"unknown_theme","layout":"list"},"blocks":[]}`)
	if _, st, code, _ := ValidateBioDocumentWithOptions(badPreset, BioValidationOptions{PremiumThemesAllowed: true}); st != http.StatusUnprocessableEntity || code != "validation_error" {
		t.Fatalf("未知主题应返回 422 validation_error，实际 %d %s", st, code)
	}

	// 0 / 1 / 60 块边界与 61 块拒绝
	for _, n := range []int{0, 1, 60} {
		blks := make([]map[string]any, 0, n)
		for i := 0; i < n; i++ {
			blks = append(blks, map[string]any{
				"id":      fmt.Sprintf("01950000-0000-7000-8000-%012d", i+1),
				"type":    "link",
				"visible": true,
				"data":    map[string]any{"label": fmt.Sprintf("条目 %d", i+1), "url": "https://example.org"},
			})
		}
		raw, _ := json.Marshal(map[string]any{
			"schema_version": 1,
			"profile":        map[string]any{"display_name": "边界"},
			"theme":          map[string]any{"preset_id": "bento_grid", "layout": "bento"},
			"blocks":         blks,
		})
		if _, st, _, msg := ValidateBioDocumentWithOptions(raw, BioValidationOptions{PremiumThemesAllowed: true}); st != 0 {
			t.Fatalf("%d 块应通过校验: st=%d msg=%s", n, st, msg)
		}
	}
	blks61 := make([]map[string]any, 0, 61)
	for i := 0; i < 61; i++ {
		blks61 = append(blks61, map[string]any{
			"id":      fmt.Sprintf("01950000-0000-7000-8000-%012d", i+1),
			"type":    "link",
			"visible": true,
			"data":    map[string]any{"label": "x", "url": "https://example.org"},
		})
	}
	raw61, _ := json.Marshal(map[string]any{
		"schema_version": 1,
		"profile":        map[string]any{"display_name": "超限"},
		"theme":          map[string]any{"preset_id": "bento_grid", "layout": "bento"},
		"blocks":         blks61,
	})
	if _, st, _, _ := ValidateBioDocumentWithOptions(raw61, BioValidationOptions{PremiumThemesAllowed: true}); st != http.StatusUnprocessableEntity {
		t.Fatalf("61 块必须返回 422，实际 %d", st)
	}
}

// TestCheckBioThemesEntitlementDB 验证真实 Postgres 下 free / lite / pro 与 entitlements 授权矩阵。
// 仅在显式提供 BIO_TEST_POSTGRES_DSN（指向隔离的 linketic_b_test）时运行。
func TestCheckBioThemesEntitlementDB(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("BIO_TEST_POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 DB 集成测试：未设置 BIO_TEST_POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_b_test") {
		t.Fatalf("安全拦截：仅允许使用隔离库 linketic_b_test，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接隔离测试库失败: %v", err)
	}
	defer pool.Close()

	var freePlanID, litePlanID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions WHERE tier = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatalf("查询 free 套餐失败: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions WHERE tier = 'lite' LIMIT 1`).Scan(&litePlanID); err != nil {
		t.Fatalf("查询 lite 套餐失败: %v", err)
	}

	wsFree := id.NewV7()
	wsLite := id.NewV7()
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'Free测试',$2,$3,'global'),($4,'Lite测试',$5,$6,'global')`,
		wsFree, "b-free-"+wsFree.String()[:8], freePlanID, wsLite, "b-lite-"+wsLite.String()[:8], litePlanID); err != nil {
		t.Fatalf("插入测试工作空间失败: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM entitlements WHERE workspace_id IN ($1,$2)`, wsFree, wsLite)
		_, _ = pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id IN ($1,$2)`, wsFree, wsLite)
	})

	if CheckBioThemesEntitlementFromPool(ctx, pool, wsFree) {
		t.Fatal("free 无权益空间不应解锁扩展主题")
	}
	if !CheckBioThemesEntitlementFromPool(ctx, pool, wsLite) {
		t.Fatal("lite 套餐空间应解锁扩展主题")
	}

	// 为 free 空间授予有效 bio_themes 权益
	entID := id.NewV7()
	if _, err := pool.Exec(ctx, `
		INSERT INTO entitlements (id, workspace_id, source_key, benefits, starts_at, ends_at)
		VALUES ($1, $2, 'manual:bio_themes', '{"bio_themes":"all"}'::jsonb, $3, $4)
	`, entID, wsFree, time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour)); err != nil {
		t.Fatalf("插入主题权益失败: %v", err)
	}
	if !CheckBioThemesEntitlementFromPool(ctx, pool, wsFree) {
		t.Fatal("授予有效 bio_themes 权益的 free 空间应解锁扩展主题")
	}

	// 将权益改为已过期后立即回收
	if _, err := pool.Exec(ctx, `UPDATE entitlements SET ends_at = $2 WHERE id = $1`, entID, time.Now().UTC().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if CheckBioThemesEntitlementFromPool(ctx, pool, wsFree) {
		t.Fatal("权益过期后 free 空间必须立即失去扩展主题权限")
	}
}
