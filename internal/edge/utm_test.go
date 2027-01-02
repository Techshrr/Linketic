package edge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/moderation"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/resources"
)

type recordingScanner struct {
	inner threat.Scanner
	mu    sync.Mutex
	seen  []string
}

func (s *recordingScanner) Mode() string { return s.inner.Mode() }

func (s *recordingScanner) ScanURL(ctx context.Context, targetURL string) (threat.Result, error) {
	s.mu.Lock()
	s.seen = append(s.seen, targetURL)
	s.mu.Unlock()
	return s.inner.ScanURL(ctx, targetURL)
}

func (s *recordingScanner) reset() {
	s.mu.Lock()
	s.seen = nil
	s.mu.Unlock()
}

func (s *recordingScanner) urls() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, len(s.seen))
	copy(out, s.seen)
	return out
}

func registerExtraCleanup(t *testing.T, pool *pgxpool.Pool, rdb *goredis.Client, wsID uuid.UUID, host string, slugs []string, extraRedisKeys []string) {
	t.Helper()
	t.Cleanup(func() {
		bg := context.Background()
		if rdb != nil {
			for _, sl := range slugs {
				_ = rdb.Del(bg, redisKeyPrefix+host+"/"+sl).Err()
			}
			for _, k := range extraRedisKeys {
				_ = rdb.Del(bg, k).Err()
			}
		}
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM members WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM scans WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM revisions WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
	})
}

func withAPIContext(r *http.Request, uid, wid uuid.UUID, resID string) *http.Request {
	r = r.WithContext(httpapi.WithAuthPrincipal(r.Context(), httpapi.AuthPrincipal{UserID: uid, State: "active"}))
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wid.String())
	if resID != "" {
		rctx.URLParams.Add("id", resID)
	}
	return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
}

func consumeScanOutbox(t *testing.T, ctx context.Context, pool *pgxpool.Pool, worker *moderation.Worker, businessKey string) {
	t.Helper()
	var rec outbox.Record
	if err := pool.QueryRow(ctx, `
		SELECT id, workspace_id, topic, business_key, payload, attempts
		FROM outbox
		WHERE topic = 'resource.scan' AND business_key = $1
	`, businessKey).Scan(&rec.ID, &rec.WorkspaceID, &rec.Topic, &rec.BusinessKey, &rec.Payload, &rec.Attempts); err != nil {
		t.Fatalf("读取 outbox %s 失败: %v", businessKey, err)
	}
	if err := worker.HandleOutbox(ctx, rec); err != nil {
		t.Fatalf("HandleOutbox %s 失败: %v", businessKey, err)
	}
}

func assertUTMQuery(t *testing.T, loc string, wantCode int, gotCode int, wantFragment string, wantKeepRaw string, wantUTM map[string]string) {
	t.Helper()
	if gotCode != wantCode {
		t.Fatalf("状态码不符: got=%d want=%d Location=%s", gotCode, wantCode, loc)
	}
	u, err := url.Parse(loc)
	if err != nil {
		t.Fatalf("Location 解析失败 %q: %v", loc, err)
	}
	q := u.Query()
	if wantFragment != "" && u.Fragment != wantFragment {
		t.Fatalf("fragment 不符: got=%q want=%q Location=%s", u.Fragment, wantFragment, loc)
	}
	if wantKeepRaw != "" && !strings.Contains(u.RawQuery, wantKeepRaw) {
		t.Fatalf("原查询被破坏或重编码: raw=%q wantContains=%q", u.RawQuery, wantKeepRaw)
	}
	if q.Has("extra") {
		t.Fatalf("不应透传访客 query extra: %s", loc)
	}
	for k, v := range wantUTM {
		if q.Get(k) != v || len(q[k]) != 1 {
			t.Errorf("%s expected %q got %q (full=%s)", k, v, q[k], loc)
		}
	}
}

func TestReviewUTMLocation(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	ctx := context.Background()
	var host string
	if err := pool.QueryRow(ctx, "SELECT hostname FROM domains WHERE id=$1", did).Scan(&host); err != nil {
		t.Fatal(err)
	}
	svc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "integration-test-secret"}, nil)
	svc.ConsumerKey = "edge-router:test:" + wid.String()
	t.Cleanup(func() { _, _ = pool.Exec(ctx, "DELETE FROM edge_offsets WHERE consumer=$1", svc.ConsumerKey) })
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)
	rid := id.NewV7()
	target := "https://example.org/sale?sku=77&keep=a%20b&utm_source=old&keep=z#buy"
	_, err := pool.Exec(ctx, `INSERT INTO resources (id,workspace_id,created_by,kind,title,target_url,routing,state,review)
 VALUES ($1,$2,$3,'url','Review',$4,'{"utm":{"source":"news","medium":"email","campaign":"New Year","term":"蓝 色","content":"a&b"}}','active','approved')`, rid, wid, uid, target)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO addresses(id,workspace_id,resource_id,domain_id,slug,status) VALUES($1,$2,$3,$4,'sync01','primary')`, id.NewV7(), wid, rid, did)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/sync01?extra=ignore", nil))
		loc := rec.Header().Get("Location")
		t.Logf("hit %d status=%d Location=%s", i+1, rec.Code, loc)
		u, e := url.Parse(loc)
		if e != nil || rec.Code != 302 {
			t.Fatalf("bad redirect: %v", e)
		}
		q := u.Query()
		if u.Fragment != "buy" || !strings.Contains(u.RawQuery, "keep=a%20b") || len(q["keep"]) != 2 || q.Has("extra") || q.Get("sku") != "77" {
			t.Fatal("query/fragment mismatch")
		}
		for k, v := range map[string]string{"utm_source": "news", "utm_medium": "email", "utm_campaign": "New Year", "utm_term": "蓝 色", "utm_content": "a&b"} {
			if q.Get(k) != v || len(q[k]) != 1 {
				t.Errorf("%s expected %q got %q", k, v, q[k])
			}
		}
	}
}

func TestReviewUTMMergePreservesUntouchedParts(t *testing.T) {
	const dest = "https://example.org/路径?x=a%20b&x=a+b&utm_source=old&%75tm_source=dup&utm_medium=qr#frag%20x"
	if got := mergeUTM(dest, nil); got != dest {
		t.Fatalf("nil changed URL: %q", got)
	}
	cfg := parseRoutingConfig([]byte(`{"utm":{"source":"blue & red"}}`))
	if got := mergeUTM(dest, cfg.UTM); got != "https://example.org/路径?x=a%20b&x=a+b&utm_medium=qr&utm_source=blue+%26+red#frag%20x" {
		t.Fatal(got)
	}
	if got := mergeUTM("https://example.org/#section", cfg.UTM); got != "https://example.org/?utm_source=blue+%26+red#section" {
		t.Fatal(got)
	}
	if got := mergeUTM("https://example.org/?#frag", cfg.UTM); got != "https://example.org/?utm_source=blue+%26+red#frag" {
		t.Fatal(got)
	}
	if got := mergeUTM("https://example.org/?utm_source=old#frag", cfg.UTM); got != "https://example.org/?utm_source=blue+%26+red#frag" {
		t.Fatal(got)
	}
	if got := mergeUTM("https://example.org/?a=1&", cfg.UTM); got != "https://example.org/?a=1&utm_source=blue+%26+red" {
		t.Fatal(got)
	}
	if got := mergeUTM("https://example.org/?&utm_source=old&&b=2&", cfg.UTM); got != "https://example.org/?b=2&utm_source=blue+%26+red" {
		t.Fatal(got)
	}
}

func TestUTMFullAPIToEdgeLifecycle(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	if rdb == nil {
		t.Fatal("本测试需要配置 REDIS_URL 以验证 L2 缓存")
	}
	ctx := context.Background()
	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, did).Scan(&host); err != nil {
		t.Fatal(err)
	}
	registerExtraCleanup(t, pool, rdb, wid, host, []string{"apiutm1"}, nil)
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wid, uid); err != nil {
		t.Fatal(err)
	}

	resSvc := resources.NewService(pool, rdb, "s.gojet.test", "f.content.test", "test")
	resSvc.Region = "global"
	fixture, err := threat.NewFixtureScanner("test")
	if err != nil {
		t.Fatal(err)
	}
	modWorker := &moderation.Worker{Pool: pool, Redis: rdb, Scanner: fixture}

	edgeSvc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "utm-e2e-secret"}, nil)
	edgeSvc.ConsumerKey = "edge-router:test:api-utm:" + wid.String()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, edgeSvc.ConsumerKey)
	})
	if err := edgeSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(edgeSvc, nil)

	// 1. 真实 HandleCreate 创建 5 字段 UTM 短链
	createBody := `{
		"domain_id": "` + did.String() + `",
		"resource_type": "url",
		"slug": "apiutm1",
		"target_url": "https://example.org/sale?sku=77&keep=a%20b&utm_source=old&keep=z#buy",
		"routing_rules": {
			"http_status": 302,
			"utm": {"source":"news","medium":"email","campaign":"New Year","term":"蓝 色","content":"a&b"}
		}
	}`
	rec := httptest.NewRecorder()
	resSvc.HandleCreate(rec, withAPIContext(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wid.String()+"/resources", strings.NewReader(createBody)), uid, wid, ""))
	if rec.Code != http.StatusCreated {
		t.Fatalf("HandleCreate 失败: %d %s", rec.Code, rec.Body.String())
	}
	var created resources.DetailDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}

	// 2. moderation.Worker 消费 outbox 审核通过并同步边缘
	consumeScanOutbox(t, ctx, pool, modWorker, created.ID+":v1")
	if err := edgeSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}

	wantV1UTM := map[string]string{
		"utm_source":   "news",
		"utm_medium":   "email",
		"utm_campaign": "New Year",
		"utm_term":     "蓝 色",
		"utm_content":  "a&b",
	}

	// 3. 冷缓存访问
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/apiutm1?extra=ignore", nil))
	assertUTMQuery(t, rec.Header().Get("Location"), http.StatusFound, rec.Code, "buy", "keep=a%20b", wantV1UTM)

	// 4. 热缓存访问（确认 Redis L2 写入了 cache_version=2）
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/apiutm1?extra=ignore", nil))
	assertUTMQuery(t, rec.Header().Get("Location"), http.StatusFound, rec.Code, "buy", "keep=a%20b", wantV1UTM)

	rawL2, err := rdb.Get(ctx, redisKeyPrefix+host+"/apiutm1").Bytes()
	if err != nil {
		t.Fatalf("未在 Redis L2 找到缓存: %v", err)
	}
	var cached RouteEntry
	if err := json.Unmarshal(rawL2, &cached); err != nil {
		t.Fatal(err)
	}
	if cached.CacheVersion != currentRouteCacheVersion || cached.Routing.UTM == nil {
		t.Fatalf("L2 缓存缺少版本号或 UTM: %s", string(rawL2))
	}

	// 5. PATCH 修改 UTM 并切换 http_status=307（带 If-Match）
	patchBody := `{
		"routing_rules": {
			"http_status": 307,
			"utm": {"source":"wechat","medium":"social","campaign":"spring","term":"新词","content":"card2"}
		}
	}`
	rec = httptest.NewRecorder()
	patchReq := withAPIContext(httptest.NewRequest(http.MethodPatch, "/api/v1/workspaces/"+wid.String()+"/resources/"+created.ID, strings.NewReader(patchBody)), uid, wid, created.ID)
	patchReq.Header.Set("If-Match", `"1"`)
	resSvc.HandlePatch(rec, patchReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandlePatch 失败: %d %s", rec.Code, rec.Body.String())
	}

	// SyncChanges 精准失效后再次访问，返回 307 与新 UTM
	if err := edgeSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	wantV2UTM := map[string]string{
		"utm_source":   "wechat",
		"utm_medium":   "social",
		"utm_campaign": "spring",
		"utm_term":     "新词",
		"utm_content":  "card2",
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/apiutm1?extra=ignore", nil))
	assertUTMQuery(t, rec.Header().Get("Location"), http.StatusTemporaryRedirect, rec.Code, "buy", "keep=a%20b", wantV2UTM)
}

func TestUTMLegacyCacheTargetedInvalidation(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	if rdb == nil {
		t.Fatal("本测试需要配置 REDIS_URL 以验证旧 Redis 缓存定向失效")
	}
	ctx := context.Background()
	var host string
	var domVer int64
	if err := pool.QueryRow(ctx, `SELECT hostname, version FROM domains WHERE id = $1`, did).Scan(&host, &domVer); err != nil {
		t.Fatal(err)
	}
	sentinelKey := "lk:v167:sentinel:" + wid.String()
	registerExtraCleanup(t, pool, rdb, wid, host, []string{"legacy1"}, []string{sentinelKey})

	// 放置无关哨兵 key，验证绝不清空 Redis
	if err := rdb.Set(ctx, sentinelKey, "keep-me-intact", 5*time.Minute).Err(); err != nil {
		t.Fatal(err)
	}

	rid := id.NewV7()
	target := "https://example.org/legacy?keep=a%20b#top"
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, state, review)
		VALUES ($1, $2, $3, 'url', 'Legacy', $4,
		        '{"utm":{"source":"s1","medium":"m1","campaign":"c1","term":"t1","content":"ct1"}}', 'active', 'approved')
	`, rid, wid, uid, target); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'legacy1', 'primary')`, id.NewV7(), wid, rid, did); err != nil {
		t.Fatal(err)
	}

	// 手动写入无 cache_version 且无 utm 的旧版 v1.6.6 Redis JSON
	legacyJSON, _ := json.Marshal(map[string]any{
		"found":          true,
		"resource_id":    rid.String(),
		"workspace_id":   wid.String(),
		"kind":           "url",
		"domain_id":      did.String(),
		"hostname":       host,
		"domain_state":   "active",
		"domain_version": domVer,
		"state":          "active",
		"review":         "approved",
		"target_url":     target,
		"routing":        map[string]any{"http_status": 302},
		"version":        1,
		"policy_version": 1,
		"cached_at":      time.Now().UTC().Format(time.RFC3339Nano),
	})
	routeKey := redisKeyPrefix + host + "/legacy1"
	if err := rdb.Set(ctx, routeKey, legacyJSON, 10*time.Minute).Err(); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "legacy-secret"}, nil)
	svc.ConsumerKey = "edge-router:test:legacy:" + wid.String()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	// 发起请求：L1 为空，命中旧 L2（无 cache_version），必须定向回源刷新
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/legacy1?extra=1", nil))
	assertUTMQuery(t, rec.Header().Get("Location"), http.StatusFound, rec.Code, "top", "keep=a%20b", map[string]string{
		"utm_source":   "s1",
		"utm_medium":   "m1",
		"utm_campaign": "c1",
		"utm_term":     "t1",
		"utm_content":  "ct1",
	})

	// 断言哨兵 key 未被清空
	gotSentinel, err := rdb.Get(ctx, sentinelKey).Result()
	if err != nil || gotSentinel != "keep-me-intact" {
		t.Fatalf("无关哨兵 key 丢失或被修改: val=%q err=%v", gotSentinel, err)
	}

	// 断言 Redis L2 已被定向覆写为新版带 cache_version 与 utm
	refreshedRaw, err := rdb.Get(ctx, routeKey).Bytes()
	if err != nil {
		t.Fatal(err)
	}
	var refreshed RouteEntry
	if err := json.Unmarshal(refreshedRaw, &refreshed); err != nil {
		t.Fatal(err)
	}
	if refreshed.CacheVersion != currentRouteCacheVersion || refreshed.Routing.UTM == nil {
		t.Fatalf("旧 Redis 缓存未被定向覆写为新版: %s", string(refreshedRaw))
	}
}

func TestUTMLimitedClaimAndPasswordProtection(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	ctx := context.Background()
	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, did).Scan(&host); err != nil {
		t.Fatal(err)
	}
	registerExtraCleanup(t, pool, rdb, wid, host, []string{"limutm", "pwdlim"}, nil)

	svc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "claim-utm-secret"}, nil)
	svc.ConsumerKey = "edge-router:test:claim:" + wid.String()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	wantUTM := map[string]string{
		"utm_source":   "claimsrc",
		"utm_medium":   "claimmed",
		"utm_campaign": "claimcamp",
		"utm_term":     "关键词",
		"utm_content":  "btn1",
	}

	t.Run("限次307首次返回UTM_幂等重试不重复扣次_超限410", func(t *testing.T) {
		rid := id.NewV7()
		if _, err := pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, max_clicks, state, review)
			VALUES ($1, $2, $3, 'url', 'LimUTM', 'https://example.org/lim?keep=a%20b#end',
			        '{"http_status":307,"utm":{"source":"claimsrc","medium":"claimmed","campaign":"claimcamp","term":"关键词","content":"btn1"}}',
			        1, 'active', 'approved')
		`, rid, wid, uid); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'limutm', 'primary')`, id.NewV7(), wid, rid, did); err != nil {
			t.Fatal(err)
		}

		// GET 返回确认页，不泄露 Location、不扣次
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/limutm", nil))
		if rec.Code != http.StatusOK || rec.Header().Get("Location") != "" {
			t.Fatalf("限次 GET 应返回确认页且不泄露 Location: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
		}
		ch := extractHiddenInput(rec.Body.String(), "challenge")
		ck := extractHiddenInput(rec.Body.String(), "claim_key")
		if ch == "" || ck == "" {
			t.Fatalf("确认页缺少 challenge 或 claim_key")
		}

		postClaim := func(claimKey string) *httptest.ResponseRecorder {
			form := url.Values{"challenge": {ch}, "claim_key": {claimKey}}
			req := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(form.Encode()))
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			req.Header.Set("Origin", "http://"+host)
			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)
			return rr
		}

		// 首次 claim
		r1 := postClaim(ck)
		assertUTMQuery(t, r1.Header().Get("Location"), http.StatusTemporaryRedirect, r1.Code, "end", "keep=a%20b", wantUTM)
		var used int64
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, rid).Scan(&used)
		if used != 1 {
			t.Fatalf("首次 claim 后 used_count 应为 1，实际 %d", used)
		}

		// 同 claim_key 幂等重试
		r2 := postClaim(ck)
		if r2.Code != http.StatusTemporaryRedirect || r2.Header().Get("Location") != r1.Header().Get("Location") {
			t.Fatalf("同 claim_key 重试应幂等返回相同 Location: code=%d loc=%q want=%q", r2.Code, r2.Header().Get("Location"), r1.Header().Get("Location"))
		}
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, rid).Scan(&used)
		if used != 1 {
			t.Fatalf("幂等重试不应重复扣次: used_count=%d", used)
		}

		// 新 claim_key 超限 410
		r3 := postClaim(id.NewV7().String())
		if r3.Code != http.StatusGone || r3.Header().Get("Location") != "" {
			t.Fatalf("超限应返回 410 且无 Location: code=%d loc=%q", r3.Code, r3.Header().Get("Location"))
		}
	})

	t.Run("密码保护加限次组合", func(t *testing.T) {
		rid := id.NewV7()
		hash, err := password.HashAccessPassword("Pass123456")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, access_hash, max_clicks, state, review)
			VALUES ($1, $2, $3, 'url', 'PwdLim', 'https://example.org/pwd?keep=a%20b#sec',
			        '{"http_status":302,"utm":{"source":"claimsrc","medium":"claimmed","campaign":"claimcamp","term":"关键词","content":"btn1"}}',
			        $4, 1, 'active', 'approved')
		`, rid, wid, uid, hash); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'pwdlim', 'primary')`, id.NewV7(), wid, rid, did); err != nil {
			t.Fatal(err)
		}

		// 未解锁返回 403 输密页，无 Location
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/pwdlim", nil))
		if rec.Code != http.StatusForbidden || rec.Header().Get("Location") != "" {
			t.Fatalf("未解锁应返回 403 且无 Location: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
		}
		unlockCh := extractHiddenInput(rec.Body.String(), "challenge")

		// 解锁返回 303 跳回原短链路径（无 UTM 误加）
		form := url.Values{"challenge": {unlockCh}, "password": {"Pass123456"}}
		unlockReq := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/unlock", strings.NewReader(form.Encode()))
		unlockReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		unlockReq.Header.Set("Origin", "http://"+host)
		unlockRec := httptest.NewRecorder()
		router.ServeHTTP(unlockRec, unlockReq)
		if unlockRec.Code != http.StatusSeeOther || unlockRec.Header().Get("Location") != "/pwdlim" {
			t.Fatalf("解锁应 303 跳回 /pwdlim 且不含 UTM: code=%d loc=%q", unlockRec.Code, unlockRec.Header().Get("Location"))
		}
		grantCookies := unlockRec.Result().Cookies()
		if len(grantCookies) == 0 {
			t.Fatal("解锁后缺少授权 Cookie")
		}

		// 带授权 Cookie GET 返回确认页
		confirmReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/pwdlim", nil)
		for _, c := range grantCookies {
			confirmReq.AddCookie(c)
		}
		confirmRec := httptest.NewRecorder()
		router.ServeHTTP(confirmRec, confirmReq)
		if confirmRec.Code != http.StatusOK || confirmRec.Header().Get("Location") != "" {
			t.Fatalf("解锁后限次 GET 应返回确认页: code=%d loc=%q", confirmRec.Code, confirmRec.Header().Get("Location"))
		}
		claimCh := extractHiddenInput(confirmRec.Body.String(), "challenge")
		ck := extractHiddenInput(confirmRec.Body.String(), "claim_key")

		postClaimWithCookie := func(claimKey string) *httptest.ResponseRecorder {
			f := url.Values{"challenge": {claimCh}, "claim_key": {claimKey}}
			rq := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(f.Encode()))
			rq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			rq.Header.Set("Origin", "http://"+host)
			for _, c := range grantCookies {
				rq.AddCookie(c)
			}
			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, rq)
			return rr
		}

		c1 := postClaimWithCookie(ck)
		assertUTMQuery(t, c1.Header().Get("Location"), http.StatusFound, c1.Code, "sec", "keep=a%20b", wantUTM)
		var used int64
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, rid).Scan(&used)
		if used != 1 {
			t.Fatalf("首次 claim 后 used_count 应为 1，实际 %d", used)
		}

		// 无 Cookie 重放旧 claim_key 必须严格返回 403，绝不泄露目标 Location
		unauthForm := url.Values{"challenge": {claimCh}, "claim_key": {ck}}
		unauthReq := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(unauthForm.Encode()))
		unauthReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		unauthReq.Header.Set("Origin", "http://"+host)
		unauthRec := httptest.NewRecorder()
		router.ServeHTTP(unauthRec, unauthReq)
		if unauthRec.Code != http.StatusForbidden || unauthRec.Header().Get("Location") != "" {
			t.Fatalf("无授权 Cookie 应返回 403 且无 Location: code=%d loc=%q", unauthRec.Code, unauthRec.Header().Get("Location"))
		}

		// 同 claim_key + 同授权 Cookie 幂等重试，不重复扣次
		c2 := postClaimWithCookie(ck)
		if c2.Code != http.StatusFound || c2.Header().Get("Location") != c1.Header().Get("Location") {
			t.Fatalf("幂等重试失败: code=%d loc=%q", c2.Code, c2.Header().Get("Location"))
		}
		_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, rid).Scan(&used)
		if used != 1 {
			t.Fatalf("幂等重试不应重复扣次: used_count=%d", used)
		}

		// 超限（新 claim_key + 同授权 Cookie）返回 410 且无 Location
		c3 := postClaimWithCookie(id.NewV7().String())
		if c3.Code != http.StatusGone || c3.Header().Get("Location") != "" {
			t.Fatalf("超限应返回 410 且无 Location: code=%d loc=%q", c3.Code, c3.Header().Get("Location"))
		}
	})
}

func TestUTMNotAppliedToNonRedirectOrFallbackPaths(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	ctx := context.Background()
	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, did).Scan(&host); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE domains SET default_url = 'https://default.example.org/home', not_found_url = 'https://fallback.example.org/404' WHERE id = $1`, did); err != nil {
		t.Fatal(err)
	}
	registerExtraCleanup(t, pool, rdb, wid, host, []string{"exputm", "ogutm", "fileutm", "textutm", "bioutm"}, nil)

	mockS3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("ETag", `"e1"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("hello-file"))
	}))
	defer mockS3.Close()
	s3Client, err := storage.NewClient(storage.Config{
		Endpoint: mockS3.URL, Region: "us-east-1", Bucket: "linketic-dev-private", AccessKey: "ak", SecretKey: "sk",
	})
	if err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 3)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, rdb, config.Config{AppEnv: "test", Region: "global", ShortHost: "s.gojet.test", WebOrigin: "http://127.0.0.1:4321", SessionSecret: "no-utm-secret"}, nil)
	svc.Storage = s3Client
	svc.Cipher = cip
	svc.ConsumerKey = "edge-router:test:no-utm:" + wid.String()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM edge_offsets WHERE consumer = $1`, svc.ConsumerKey)
	})
	if err := svc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	router := NewRouter(svc, nil)

	// 1. 域名 default_url 与 not_found_url 不追加 UTM
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/?utm_source=visitor", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://default.example.org/home" {
		t.Fatalf("default_url 异常: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/no-such-slug?utm_source=visitor", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://fallback.example.org/404" {
		t.Fatalf("not_found_url 异常: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 2. expiration_fallback_url 不追加 UTM
	expRID := id.NewV7()
	past := time.Now().UTC().Add(-time.Hour)
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, expires_at, state, review)
		VALUES ($1, $2, $3, 'url', 'ExpUTM', 'https://example.org/live',
		        '{"expiration_fallback_url":"https://expired.example.org/gone","utm":{"source":"s","medium":"m"}}',
		        $4, 'active', 'approved')
	`, expRID, wid, uid, past); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'exputm', 'primary')`, id.NewV7(), wid, expRID, did)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/exputm", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://expired.example.org/gone" {
		t.Fatalf("expiration_fallback_url 不应追加 UTM: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 3. OG 预览页不追加 UTM
	ogRID := id.NewV7()
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, state, review)
		VALUES ($1, $2, $3, 'url', 'OGUTM', 'https://example.org/og-dest',
		        '{"social_og":{"title":"公开标题","description":"描述","approved":true},"utm":{"source":"s","medium":"m"}}',
		        'active', 'approved')
	`, ogRID, wid, uid); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'ogutm', 'primary')`, id.NewV7(), wid, ogRID, did)
	ogReq := httptest.NewRequest(http.MethodGet, "http://"+host+"/ogutm", nil)
	ogReq.Header.Set("User-Agent", "Twitterbot/1.0")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, ogReq)
	if rec.Code != http.StatusOK || rec.Header().Get("Location") != "" || strings.Contains(rec.Body.String(), "utm_source") {
		t.Fatalf("OG 预览页不应跳转或含 UTM: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 4. file 资源（即使 db routing 含 utm）不追加 UTM
	upID := id.NewV7()
	fileID := id.NewV7()
	fileRID := id.NewV7()
	sha := crypto.SHA256Hex([]byte("hello-file"))
	if _, err := pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1, $2, $3, 'f1.txt', 'u/f1.txt', 10, 'text/plain', 'completed', now() + interval '1 hour')`, upID, wid, uid); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1, $2, $3, 's3', 'linketic-dev-private', 'u/f1.txt', $4, 'f1.txt', 'text/plain', 10, 'clean')`, fileID, wid, upID, sha); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, file_id, routing, payload, state, review) VALUES ($1, $2, $3, 'file', 'FileUTM', $4, '{"utm":{"source":"s"}}', '{"disposition":"attachment"}', 'active', 'approved')`, fileRID, wid, uid, fileID); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'fileutm', 'primary')`, id.NewV7(), wid, fileRID, did)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/fileutm", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Location") != "" || strings.Contains(rec.Body.String(), "utm_source") {
		t.Fatalf("file 资源不应跳转或追加 UTM: code=%d loc=%q body=%q", rec.Code, rec.Header().Get("Location"), rec.Body.String())
	}

	// 5. text 资源（即使 db routing 含 utm）不追加 UTM
	textRID := id.NewV7()
	sealed, err := cip.Encrypt([]byte("纯文本内容"), []byte("text:"+wid.String()+":"+textRID.String()))
	if err != nil {
		t.Fatal(err)
	}
	textPayload, _ := json.Marshal(map[string]any{
		"format": "plain", "editable": false, "burn": false, "consumed": false,
		"cipher_b64": base64.StdEncoding.EncodeToString(sealed),
	})
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, routing, payload, state, review) VALUES ($1, $2, $3, 'text', 'TextUTM', '{"utm":{"source":"s"}}', $4, 'active', 'approved')`, textRID, wid, uid, textPayload); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'textutm', 'primary')`, id.NewV7(), wid, textRID, did)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/textutm", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Location") != "" || strings.Contains(rec.Body.String(), "utm_source") {
		t.Fatalf("text 资源不应跳转或追加 UTM: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 6. bio 资源（即使 db routing 含 utm）不追加 UTM
	bioRID := id.NewV7()
	bioPayload := `{"schema_version":1,"profile":{"display_name":"Bio测试"},"theme":{"preset_id":"minimal_light","layout":"list"},"blocks":[{"id":"01950000-0000-7000-8000-000000000099","type":"link","visible":true,"data":{"label":"官网","url":"https://bio.example.org/"}}]}`
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, routing, payload, state, review) VALUES ($1, $2, $3, 'bio', 'BioUTM', '{"utm":{"source":"s"}}', $4, 'active', 'approved')`, bioRID, wid, uid, bioPayload); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1, $2, $3, $4, 'bioutm', 'primary')`, id.NewV7(), wid, bioRID, did)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/bioutm", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Location") != "" || strings.Contains(rec.Body.String(), "utm_source") {
		t.Fatalf("bio 资源不应跳转或追加 UTM: code=%d loc=%q", rec.Code, rec.Header().Get("Location"))
	}
}

func TestMaliciousFallbackURLBlockedByModeration(t *testing.T) {
	pool, rdb, uid, wid, did := openTestDeps(t)
	ctx := context.Background()
	var host string
	if err := pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, did).Scan(&host); err != nil {
		t.Fatal(err)
	}
	registerExtraCleanup(t, pool, rdb, wid, host, []string{"malfb1", "malfb2", "errfb1", "mixfb1"}, nil)
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wid, uid); err != nil {
		t.Fatal(err)
	}

	resSvc := resources.NewService(pool, rdb, "s.gojet.test", "f.content.test", "test")
	resSvc.Region = "global"
	fixture, err := threat.NewFixtureScanner("test")
	if err != nil {
		t.Fatal(err)
	}
	recScanner := &recordingScanner{inner: fixture}
	modWorker := &moderation.Worker{Pool: pool, Redis: rdb, Scanner: recScanner}

	createURL := func(body string) resources.DetailDTO {
		t.Helper()
		rec := httptest.NewRecorder()
		resSvc.HandleCreate(rec, withAPIContext(httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wid.String()+"/resources", strings.NewReader(body)), uid, wid, ""))
		if rec.Code != http.StatusCreated {
			t.Fatalf("HandleCreate 失败: %d %s", rec.Code, rec.Body.String())
		}
		var d resources.DetailDTO
		if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
			t.Fatal(err)
		}
		return d
	}

	readStatus := func(rid string) (state, review string) {
		t.Helper()
		if err := pool.QueryRow(ctx, `SELECT state, review FROM resources WHERE id = $1`, rid).Scan(&state, &review); err != nil {
			t.Fatal(err)
		}
		return
	}

	// 1. 创建时含恶意 expiration_fallback_url -> 必须扫描拦截为 paused/blocked
	recScanner.reset()
	c1 := createURL(`{
		"domain_id":"` + did.String() + `","resource_type":"url","slug":"malfb1",
		"target_url":"https://safe.example.org/ok",
		"routing_rules":{"expiration_fallback_url":"https://bad.malware.test/phish"}
	}`)
	consumeScanOutbox(t, ctx, pool, modWorker, c1.ID+":v1")
	if st, rv := readStatus(c1.ID); st != "paused" || rv != "blocked" {
		t.Fatalf("创建时恶意备用地址应被拒审: state=%s review=%s", st, rv)
	}
	if len(recScanner.urls()) != 2 {
		t.Fatalf("应同时扫描主 URL 与备用 URL，实际扫描: %v", recScanner.urls())
	}

	// 2. 创建安全短链审核通过后，PATCH 修改 expiration_fallback_url 为恶意地址 -> 必须拦截为 paused/blocked
	recScanner.reset()
	c2 := createURL(`{
		"domain_id":"` + did.String() + `","resource_type":"url","slug":"malfb2",
		"target_url":"https://safe.example.org/ok2",
		"routing_rules":{"expiration_fallback_url":"https://safe-fb.example.org/1"}
	}`)
	consumeScanOutbox(t, ctx, pool, modWorker, c2.ID+":v1")
	if st, rv := readStatus(c2.ID); st != "active" || rv != "approved" {
		t.Fatalf("安全短链应审核通过: state=%s review=%s", st, rv)
	}
	recScanner.reset()
	patchBody := `{"routing_rules":{"expiration_fallback_url":"https://evil.blocked.test/trap"}}`
	rec := httptest.NewRecorder()
	req := withAPIContext(httptest.NewRequest(http.MethodPatch, "/api/v1/workspaces/"+wid.String()+"/resources/"+c2.ID, strings.NewReader(patchBody)), uid, wid, c2.ID)
	req.Header.Set("If-Match", `"1"`)
	resSvc.HandlePatch(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandlePatch 失败: %d %s", rec.Code, rec.Body.String())
	}
	consumeScanOutbox(t, ctx, pool, modWorker, c2.ID+":v2")
	if st, rv := readStatus(c2.ID); st != "paused" || rv != "blocked" {
		t.Fatalf("修改后恶意备用地址应被拒审: state=%s review=%s", st, rv)
	}
	if len(recScanner.urls()) != 2 {
		t.Fatalf("修改后应同时扫描主 URL 与新备用 URL，实际扫描: %v", recScanner.urls())
	}

	// 3. 任一 error 且无 blocked -> fail-closed 置 draft/error
	recScanner.reset()
	c3 := createURL(`{
		"domain_id":"` + did.String() + `","resource_type":"url","slug":"errfb1",
		"target_url":"https://safe.example.org/ok3",
		"routing_rules":{"expiration_fallback_url":"https://flaky.timeout.test/err"}
	}`)
	consumeScanOutbox(t, ctx, pool, modWorker, c3.ID+":v1")
	if st, rv := readStatus(c3.ID); st != "draft" || rv != "error" {
		t.Fatalf("备用地址扫描超时应 fail-closed 为 draft/error: state=%s review=%s", st, rv)
	}

	// 4. error + blocked 混合 -> blocked 优先（需开启智能分流开关并绑定含 smart 权益套餐）
	var smartPlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE COALESCE((limits->>'smart')::boolean, false) = true ORDER BY revision ASC LIMIT 1`).Scan(&smartPlanID); err != nil {
		t.Fatalf("未找到支持 smart 的套餐版本: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE workspaces SET plan_id = $1 WHERE id = $2`, smartPlanID, wid); err != nil {
		t.Fatalf("切换 smart 测试套餐失败: %v", err)
	}
	resSvc.SetEnableSmartRouting(true)
	recScanner.reset()
	c4 := createURL(`{
		"domain_id":"` + did.String() + `","resource_type":"url","slug":"mixfb1",
		"target_url":"https://safe.example.org/ok4",
		"routing_rules":{
			"geo_targets":[{"countries":["CN"],"url":"https://flaky.timeout.test/err"}],
			"ab_testing":{"enabled":true,"variants":[
				{"key":"a","weight":50,"url":"https://ok.example.org/a"},
				{"key":"b","weight":50,"url":"https://evil.blocked.test/b"}
			]}
		}
	}`)
	consumeScanOutbox(t, ctx, pool, modWorker, c4.ID+":v1")
	if st, rv := readStatus(c4.ID); st != "paused" || rv != "blocked" {
		t.Fatalf("error + blocked 混合时 blocked 必须优先: state=%s review=%s", st, rv)
	}
}
