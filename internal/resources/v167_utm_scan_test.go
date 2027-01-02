package resources

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/id"
)

func strPtr(s string) *string { return &s }

func TestMergeUTMEdgeCases(t *testing.T) {
	t.Run("nil与全空全空白不改写", func(t *testing.T) {
		const dest = "https://example.org/p?a=1#h"
		if got := MergeUTM(dest, nil); got != dest {
			t.Fatalf("nil changed URL: %q", got)
		}
		if got := MergeUTM(dest, &UTMFields{}); got != dest {
			t.Fatalf("empty changed URL: %q", got)
		}
		if got := MergeUTM(dest, &UTMFields{Source: strPtr("   "), Medium: strPtr("")}); got != dest {
			t.Fatalf("blank changed URL: %q", got)
		}
		if got := MergeUTM("", &UTMFields{Source: strPtr("s")}); got != "" {
			t.Fatalf("empty target changed: %q", got)
		}
	})

	t.Run("空问号尾部与前导&及连续&&干净合并", func(t *testing.T) {
		fields := &UTMFields{Source: strPtr("news")}
		cases := []struct {
			in   string
			want string
		}{
			{"https://example.org/?#frag", "https://example.org/?utm_source=news#frag"},
			{"https://example.org/?", "https://example.org/?utm_source=news"},
			{"https://example.org/?utm_source=old#frag", "https://example.org/?utm_source=news#frag"},
			{"https://example.org/?a=1&#frag", "https://example.org/?a=1&utm_source=news#frag"},
			{"https://example.org/?&utm_source=old&&keep=a%20b&#frag", "https://example.org/?keep=a%20b&utm_source=news#frag"},
			{"https://example.org/#section", "https://example.org/?utm_source=news#section"},
		}
		for _, tc := range cases {
			if got := MergeUTM(tc.in, fields); got != tc.want {
				t.Errorf("MergeUTM(%q) = %q, want %q", tc.in, got, tc.want)
			}
		}
	})

	t.Run("重复键与百分号编码键精确替换并保留原编码", func(t *testing.T) {
		dest := "https://example.org/路径?x=a%20b&x=a+b&utm_source=old1&utm_source=old2&%75tm_source=dup&utm_medium=qr#frag%20x"
		got := MergeUTM(dest, &UTMFields{Source: strPtr("blue & red")})
		want := "https://example.org/路径?x=a%20b&x=a+b&utm_medium=qr&utm_source=blue+%26+red#frag%20x"
		if got != want {
			t.Fatalf("got=%q want=%q", got, want)
		}
	})
}

func TestV167Routing301RejectedAndAllTargetsExtracted(t *testing.T) {
	if _, _, err := validateAndNormalizeRouting(json.RawMessage(`{"http_status":301}`), nil); err == nil {
		t.Fatal("301 必须继续被拒绝")
	}
	raw := json.RawMessage(`{
		"http_status": 307,
		"expiration_fallback_url": "https://fb.example.org/exp",
		"mobile_deep_links": {
			"ios": "https://ios.example.org/app",
			"android": "https://and.example.org/app",
			"desktop": "https://desk.example.org/app"
		},
		"geo_targets": [{"countries": ["CN"], "url": "https://cn.example.org/"}],
		"ab_testing": {
			"enabled": true,
			"variants": [
				{"key": "a", "weight": 50, "url": "https://a.example.org/"},
				{"key": "b", "weight": 50, "url": "https://b.example.org/"}
			]
		}
	}`)
	_, targets, err := validateAndNormalizeRouting(raw, []string{"s.gojet.test"})
	if err != nil {
		t.Fatalf("合法 routing 校验失败: %v", err)
	}
	want := []string{
		"https://fb.example.org/exp",
		"https://ios.example.org/app",
		"https://and.example.org/app",
		"https://desk.example.org/app",
		"https://cn.example.org/",
		"https://a.example.org/",
		"https://b.example.org/",
	}
	if !stringSlicesEqualSet(targets, want) {
		t.Fatalf("提取目标 URL 不一致: got=%v want=%v", targets, want)
	}
}

func TestV167HandleCreatePatchOutboxAndPreview(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过资源 UTM 与送审集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	ownerID, viewerID, wsID, domID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	var planID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE COALESCE((limits->>'smart')::boolean, false) = true ORDER BY revision ASC LIMIT 1`).Scan(&planID); err != nil {
		t.Fatalf("未找到支持 smart 的 plan_versions: %v", err)
	}
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM revisions WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = $1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1, $2)`, ownerID, viewerID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'Owner', 'active'), ($2, 'Viewer', 'active')`, ownerID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1, 'V167WS', $2, $3, $4, 'global', 'active')`, wsID, "ws-v167-"+sfx, ownerID, planID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'viewer')`, wsID, ownerID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1, $2, $3, 'short', 'global', 'caddy', 'active')`, domID, wsID, "v167-"+sfx+".example"); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, nil, "s.gojet.test", "f.content.test", "test")
	svc.Region = "global"
	svc.SetEnableSmartRouting(false)

	withCtx := func(r *http.Request, uid uuid.UUID, resID string) *http.Request {
		r = r.WithContext(httpapi.WithAuthPrincipal(r.Context(), httpapi.AuthPrincipal{UserID: uid, State: "active"}))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		if resID != "" {
			rctx.URLParams.Add("id", resID)
		}
		return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
	}

	// 0. R01：禁用 ENABLE_SMART_ROUTING 时创建高级规则必须明确拒绝 403 feature_disabled
	disabledBody := `{"domain_id":"` + domID.String() + `","resource_type":"url","target_url":"https://example.org/","routing_rules":{"smart_enabled":true,"mobile_deep_links":{"ios":"https://ios.example.org/app"}}}`
	rec := httptest.NewRecorder()
	req := withCtx(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/resources", strings.NewReader(disabledBody)), ownerID, "")
	svc.HandleCreate(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "feature_disabled") {
		t.Fatalf("禁用智能分流时应返回 403 feature_disabled，实际 %d %s", rec.Code, rec.Body.String())
	}
	svc.SetEnableSmartRouting(true)

	// 1. 拒绝 301
	badBody := `{"domain_id":"` + domID.String() + `","resource_type":"url","target_url":"https://example.org/","routing_rules":{"http_status":301}}`
	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/resources", strings.NewReader(badBody)), ownerID, "")
	svc.HandleCreate(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("期望 301 返回 400，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 2. 创建含主目标 + 备用 + 深链 + 地区 + AB + 5字段 UTM 的短链，核验 outbox 载荷
	createBody := `{
		"domain_id": "` + domID.String() + `",
		"resource_type": "url",
		"slug": "utmscan1",
		"target_url": "https://example.org/sale?sku=1&utm_source=old#buy",
		"routing_rules": {
			"http_status": 302,
			"expiration_fallback_url": "https://fallback.malware.test/exp",
			"mobile_deep_links": {"ios": "https://ios.example.org/app"},
			"geo_targets": [{"countries": ["CN"], "url": "https://cn.example.org/"}],
			"ab_testing": {"enabled": true, "variants": [
				{"key": "a", "weight": 50, "url": "https://a.example.org/"},
				{"key": "b", "weight": 50, "url": "https://b.example.org/"}
			]},
			"utm": {"source": "news", "medium": "email", "campaign": "spring", "term": "蓝 色", "content": "a&b"}
		}
	}`
	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/resources", strings.NewReader(createBody)), ownerID, "")
	svc.HandleCreate(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("HandleCreate 失败: %d %s", rec.Code, rec.Body.String())
	}
	var created DetailDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	var rawPayload []byte
	if err := pool.QueryRow(ctx, `SELECT payload FROM outbox WHERE business_key = $1`, created.ID+":v1").Scan(&rawPayload); err != nil {
		t.Fatalf("未找到 v1 resource.scan outbox: %v", err)
	}
	var scanV1 struct {
		TargetURL       string   `json:"target_url"`
		ExtraTargetURLs []string `json:"extra_target_urls"`
	}
	if err := json.Unmarshal(rawPayload, &scanV1); err != nil {
		t.Fatal(err)
	}
	wantExtras := []string{
		"https://fallback.malware.test/exp",
		"https://ios.example.org/app",
		"https://cn.example.org/",
		"https://a.example.org/",
		"https://b.example.org/",
	}
	if scanV1.TargetURL != "https://example.org/sale?sku=1&utm_source=old#buy" || !stringSlicesEqualSet(scanV1.ExtraTargetURLs, wantExtras) {
		t.Fatalf("v1 scan payload 不符合预期: target=%q extras=%v", scanV1.TargetURL, scanV1.ExtraTargetURLs)
	}

	// 3. 模拟审核通过后，PATCH 仅改 UTM 与 http_status=307，不应触发重审
	if _, err := pool.Exec(ctx, `UPDATE resources SET state = 'active', review = 'approved' WHERE id = $1`, created.ID); err != nil {
		t.Fatal(err)
	}
	patchUTMBody := `{
		"routing_rules": {
			"http_status": 307,
			"expiration_fallback_url": "https://fallback.malware.test/exp",
			"mobile_deep_links": {"ios": "https://ios.example.org/app"},
			"geo_targets": [{"countries": ["CN"], "url": "https://cn.example.org/"}],
			"ab_testing": {"enabled": true, "variants": [
				{"key": "a", "weight": 50, "url": "https://a.example.org/"},
				{"key": "b", "weight": 50, "url": "https://b.example.org/"}
			]},
			"utm": {"source": "wechat", "medium": "social", "campaign": "v167", "term": "kw", "content": "banner"}
		}
	}`
	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPatch, "/api/v1/workspaces/"+wsID.String()+"/resources/"+created.ID, strings.NewReader(patchUTMBody)), ownerID, created.ID)
	req.Header.Set("If-Match", `"1"`)
	svc.HandlePatch(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandlePatch UTM 失败: %d %s", rec.Code, rec.Body.String())
	}
	var patchedV2 DetailDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &patchedV2); err != nil {
		t.Fatal(err)
	}
	if patchedV2.Status != "active" || patchedV2.Review != "approved" || patchedV2.Version != 2 {
		t.Fatalf("仅改 UTM/307 不应触发重审: %+v", patchedV2)
	}

	// 4. 路由预览返回带 UTM 的 URL；viewer 不可见 url
	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/resources/"+created.ID+"/preview", bytes.NewReader(nil)), ownerID, created.ID)
	svc.HandlePreview(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandlePreview 失败: %d %s", rec.Code, rec.Body.String())
	}
	var prev map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &prev); err != nil {
		t.Fatal(err)
	}
	wantPrevURL := "https://example.org/sale?sku=1&utm_campaign=v167&utm_content=banner&utm_medium=social&utm_source=wechat&utm_term=kw#buy"
	if prev["url"] != wantPrevURL {
		t.Fatalf("路由预览 URL 不符: got=%v want=%q", prev["url"], wantPrevURL)
	}

	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/resources/"+created.ID+"/preview", bytes.NewReader(nil)), viewerID, created.ID)
	svc.HandlePreview(rec, req)
	var viewerPrev map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &viewerPrev)
	if _, leaked := viewerPrev["url"]; leaked {
		t.Fatalf("viewer 不应从 preview 获取目标 URL: %v", viewerPrev)
	}

	// 5. PATCH 修改 expiration_fallback_url 触发重审且 outbox 含主目标 + 全部 extra_target_urls
	patchFallbackBody := `{
		"routing_rules": {
			"http_status": 307,
			"expiration_fallback_url": "https://new-fallback.example.org/safe",
			"mobile_deep_links": {"android": "https://and2.example.org/app"}
		}
	}`
	rec = httptest.NewRecorder()
	req = withCtx(httptest.NewRequest(http.MethodPatch, "/api/v1/workspaces/"+wsID.String()+"/resources/"+created.ID, strings.NewReader(patchFallbackBody)), ownerID, created.ID)
	req.Header.Set("If-Match", `"2"`)
	svc.HandlePatch(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandlePatch fallback 失败: %d %s", rec.Code, rec.Body.String())
	}
	var patchedV3 DetailDTO
	_ = json.Unmarshal(rec.Body.Bytes(), &patchedV3)
	if patchedV3.Status != "draft" || patchedV3.Review != "pending" || patchedV3.Version != 3 {
		t.Fatalf("修改备用目标 URL 应立即停发并重审: %+v", patchedV3)
	}
	if err := pool.QueryRow(ctx, `SELECT payload FROM outbox WHERE business_key = $1`, created.ID+":v3").Scan(&rawPayload); err != nil {
		t.Fatalf("未找到 v3 resource.scan outbox: %v", err)
	}
	var scanV3 struct {
		TargetURL       string   `json:"target_url"`
		ExtraTargetURLs []string `json:"extra_target_urls"`
	}
	if err := json.Unmarshal(rawPayload, &scanV3); err != nil {
		t.Fatal(err)
	}
	wantV3Extras := []string{"https://new-fallback.example.org/safe", "https://and2.example.org/app"}
	if scanV3.TargetURL != "https://example.org/sale?sku=1&utm_source=old#buy" || !stringSlicesEqualSet(scanV3.ExtraTargetURLs, wantV3Extras) {
		t.Fatalf("v3 scan payload 不符合预期: target=%q extras=%v", scanV3.TargetURL, scanV3.ExtraTargetURLs)
	}
}
