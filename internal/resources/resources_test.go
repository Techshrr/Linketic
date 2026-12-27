package resources

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestValidateSlug(t *testing.T) {
	if got, err := NormalizeAndValidateSlug("My_Link-1"); err != nil || got != "my_link-1" {
		t.Fatalf("规范化失败: got=%q err=%v", got, err)
	}
	bad := []string{"a", "admin", "api", "login", "_lk", "bad slug", "a/b", "-lead", "中文"}
	for _, s := range bad {
		if _, err := NormalizeAndValidateSlug(s); err == nil {
			t.Fatalf("非法/保留短码 %q 应被拒绝", s)
		}
	}
	randSlug, err := GenerateRandomSlug()
	if err != nil || len(randSlug) != 8 {
		t.Fatalf("随机短码生成异常: %q err=%v", randSlug, err)
	}
	if _, err := NormalizeAndValidateSlug(randSlug); err != nil {
		t.Fatalf("随机短码应通过校验: %q err=%v", randSlug, err)
	}
}

func TestValidateTargetURL(t *testing.T) {
	blocked := []string{"s.gojet.test", "f.content.test"}
	okURL, err := ValidateTargetURL("https://example.com/path?a=1#frag", blocked)
	if err != nil || okURL == "" {
		t.Fatalf("合法 URL 不应失败: %v", err)
	}

	rejects := []string{
		"javascript:alert(1)",
		"ftp://example.com/file",
		"https://user:pass@example.com/",
		"http://127.0.0.1:8080/admin",
		"http://localhost/foo",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"https://s.gojet.test/loop",
		"https://example.com/has space",
	}
	for _, u := range rejects {
		if _, err := ValidateTargetURL(u, blocked); err == nil {
			t.Fatalf("危险 URL %q 应被拒绝", u)
		}
	}
}

func TestComputeEffectiveStatus(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	past := now.Add(-time.Hour)
	future := now.Add(time.Hour)
	one := int64(1)

	cases := []struct {
		name string
		in   EffectiveStatusInput
		want string
	}{
		{"域名不可用优先", EffectiveStatusInput{DomainState: "suspended", State: "active", Review: "approved", Now: now}, "domain_unavailable"},
		{"平台封禁优先", EffectiveStatusInput{DomainState: "active", State: "paused", Review: "blocked", Now: now}, "blocked"},
		{"删除态", EffectiveStatusInput{DomainState: "active", State: "deleted", Review: "approved", Now: now}, "deleted"},
		{"未审核", EffectiveStatusInput{DomainState: "active", State: "draft", Review: "pending", Now: now}, "pending_review"},
		{"审核故障", EffectiveStatusInput{DomainState: "active", State: "draft", Review: "error", Now: now}, "review_error"},
		{"暂停态", EffectiveStatusInput{DomainState: "active", State: "paused", Review: "approved", Now: now}, "paused"},
		{"未开始", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", ActiveFrom: &future, Now: now}, "scheduled"},
		{"已过期", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", ExpiresAt: &past, Now: now}, "expired"},
		{"已达上限", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", MaxClicks: &one, UsedCount: 1, Now: now}, "exhausted"},
		{"需密码", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", HasPassword: true, Now: now}, "password_required"},
		{"正常可访问", EffectiveStatusInput{DomainState: "active", State: "active", Review: "approved", Now: now}, "active"},
	}
	for _, tc := range cases {
		if got := ComputeEffectiveStatus(tc.in); got != tc.want {
			t.Fatalf("%s: got=%s want=%s", tc.name, got, tc.want)
		}
	}
}

func TestP1_5_ResolveListKindFilterAndHandleList(t *testing.T) {
	// 1. 单元测试：resource_type 优先，为空兼容 kind
	if got := resolveListKindFilter(url.Values{"resource_type": {"url"}}); got != "url" {
		t.Fatalf("期望 url，实际 %q", got)
	}
	if got := resolveListKindFilter(url.Values{"kind": {"text"}}); got != "text" {
		t.Fatalf("期望兼容 kind=text，实际 %q", got)
	}
	if got := resolveListKindFilter(url.Values{"resource_type": {"file"}, "kind": {"url"}}); got != "file" {
		t.Fatalf("同时传入时 resource_type 应优先，实际 %q", got)
	}

	// 2. 真实 DB 集成测试：验证 HandleList 两种查询参数均精准筛选
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过资源列表筛选集成测试：未设置 POSTGRES_DSN")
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

	uID, wsID, domID := id.NewV7(), id.NewV7(), id.NewV7()
	resURL, resText := id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE resource_id IN ($1, $2)`, resURL, resText)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id IN ($1, $2)`, resURL, resText)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = $1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '筛选测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '筛选空间', $2, $3, 'global')`, wsID, "ws-flt-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1, $2, $3, 'short', 'global', 'caddy', 'active')`, domID, wsID, "flt-"+sfx+".example"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review) VALUES ($1, $2, $3, 'url', 'URL资源', 'https://example.org', 'active', 'approved')`, resURL, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, state, review) VALUES ($1, $2, $3, 'text', 'TEXT资源', '{"format":"plain"}', 'active', 'approved')`, resText, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'u1', 'primary'), ($5, $2, $6, $4, 't1', 'primary')`,
		id.NewV7(), wsID, resURL, domID, id.NewV7(), resText); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, nil, "s.gojet.test", "f.content.test", "test")
	svc.Region = "global"

	queryList := func(rawQuery string) []ResourceDTO {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/resources?"+rawQuery, nil)
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uID, State: "active"}))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		svc.HandleList(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("HandleList(%s) 失败: %d %s", rawQuery, rec.Code, rec.Body.String())
		}
		var out struct {
			Items []ResourceDTO `json:"items"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out.Items
	}

	if items := queryList("resource_type=url"); len(items) != 1 || items[0].ResourceType != "url" {
		t.Fatalf("resource_type=url 筛选异常: %+v", items)
	}
	if items := queryList("kind=text"); len(items) != 1 || items[0].ResourceType != "text" {
		t.Fatalf("kind=text 兼容筛选异常: %+v", items)
	}
	if items := queryList("resource_type=url&kind=text"); len(items) != 1 || items[0].ResourceType != "url" {
		t.Fatalf("resource_type 应优先于 kind: %+v", items)
	}
}
