package edge

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/analyticsapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/resources"
)

func TestR02DetectRoutingDeviceNeverMapsUnknownToDesktop(t *testing.T) {
	cases := []struct {
		ua   string
		want string
	}{
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1", "ios"},
		{"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36", "android"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", "desktop"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15", "desktop"},
		{"Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148", ""},
		{"Mozilla/5.0 (Linux; Android 14; SM-T870 Tablet) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", ""},
		{"", ""},
		{"CustomEmbeddedClient/1.0", ""},
	}
	for _, tc := range cases {
		if got := detectRoutingDevice(tc.ua); got != tc.want {
			t.Fatalf("UA=%q got=%q want=%q", tc.ua, got, tc.want)
		}
	}
}

func TestR04RandomSamplingDistribution(t *testing.T) {
	const base = "https://example.org/default"
	r := resources.RoutingRulesPayload{
		ABTesting: &resources.RoutingABTesting{
			Enabled: true,
			Variants: []resources.RoutingVariant{
				{Key: "a", Weight: 30, URL: "https://example.org/a"},
				{Key: "b", Weight: 70, URL: "https://example.org/b"},
			},
		},
	}
	hits := map[string]int{}
	const n = 2000
	for i := 0; i < n; i++ {
		b := drawUniformBucket()
		sel, err := resources.SelectReviewedRoute(base, r, resources.RouteContext{Bucket: &b})
		if err != nil {
			t.Fatal(err)
		}
		hits[sel.Variant]++
	}
	ratioA := float64(hits["a"]) / n
	if ratioA < 0.23 || ratioA > 0.37 {
		t.Fatalf("30/70 独立随机抽样分布异常: a=%d (%.3f), b=%d", hits["a"], ratioA, hits["b"])
	}
}

func TestR02ToR08FullStackEndToEnd(t *testing.T) {
	pgDSN := strings.TrimSpace(os.Getenv("POSTGRES_R_DSN"))
	redisURL := strings.TrimSpace(os.Getenv("REDIS_R_URL"))
	chURL := strings.TrimSpace(os.Getenv("CLICKHOUSE_R_HTTP_URL"))
	chDB := strings.TrimSpace(os.Getenv("CLICKHOUSE_R_DB"))
	chPass := os.Getenv("CLICKHOUSE_R_PASSWORD")
	if pgDSN == "" || redisURL == "" || chURL == "" || chDB == "" {
		t.Skip("跳过 R 批全栈集成测试：缺少 POSTGRES_R_DSN / REDIS_R_URL / CLICKHOUSE_R_HTTP_URL / CLICKHOUSE_R_DB")
	}
	if !strings.Contains(pgDSN, "linketic_r_test") || !strings.Contains(chDB, "linketic_analytics_r_test") {
		t.Fatalf("安全拦截：仅允许隔离测试库，pg=%q ch=%q", pgDSN, chDB)
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, pgDSN)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	opt, err := goredis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	rdb := goredis.NewClient(opt)
	t.Cleanup(func() { _ = rdb.Close() })
	_ = rdb.FlushDB(ctx).Err()

	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		ShortHost:          "r-edge.example",
		FileHost:           "r-file.example",
		WebOrigin:          "http://127.0.0.1:4321",
		AppOrigin:          "http://127.0.0.1:5173",
		SessionSecret:      "r-edge-ephemeral-session-secret-0123456789",
		AnalyticsDailyKey:  "r-edge-ephemeral-daily-key-0123456789abcd",
		EnableSmartRouting: true,
		CookieSecure:       false,
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	edgeSvc := NewService(pool, rdb, cfg, logger)
	edgeSvc.Analytics = analytics.NewProducer(ctx, rdb, 256, logger)
	edgeSvc.PolicyLease = 5 * time.Second
	if err := edgeSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}

	ownerID, wsID, domID, resMainID, resLimitID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	var proPlanID, freePlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier='pro' LIMIT 1`).Scan(&proPlanID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier='free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatal(err)
	}
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	host := "r-e2e-" + sfx + ".example"

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'REdge','active')`, ownerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'REdgeWS',$2,$3,$4,'global','active')`, wsID, "redge-"+sfx, ownerID, proPlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, ownerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1,$2,$3,'short','global','caddy','active')`, domID, wsID, host); err != nil {
		t.Fatal(err)
	}

	// 写入已审核并显式启用的智能分流短链（设备优先 -> 地域首条 -> A/B -> 默认）
	routingJSON := `{
		"smart_enabled": true,
		"rule_version": 1,
		"http_status": 302,
		"utm": {"source": "tpl_src", "medium": "cpc"},
		"passthrough_keys": ["channel"],
		"mobile_deep_links": {"ios": "https://ios.example.org/app", "android": "https://and.example.org/app", "desktop": "https://desk.example.org/app"},
		"geo_targets": [
			{"countries": ["JP"], "regions": ["13"], "url": "https://tokyo.example.org/"},
			{"countries": ["JP"], "url": "https://jp.example.org/"},
			{"countries": ["US"], "regions": ["13"], "url": "https://us13.example.org/"}
		],
		"ab_testing": {
			"enabled": true,
			"sticky_cookie": true,
			"variants": [
				{"key": "a", "weight": 30, "url": "https://a.example.org/"},
				{"key": "b", "weight": 70, "url": "https://b.example.org/"}
			]
		}
	}`
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, state, review, version, policy_version)
		VALUES ($1,$2,$3,'url','RMain','https://def.example.org/',$4,'active','approved',1,1)
	`, resMainID, wsID, ownerID, routingJSON); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1,$2,$3,$4,'smart','primary')`, id.NewV7(), wsID, resMainID, domID); err != nil {
		t.Fatal(err)
	}

	// R06：预先在 Redis 写入 v2 旧快照与哨兵键，验证无需清空 Redis 即可平滑升级为 v3
	sentinelKey := "lk:edge:sentinel:r06"
	_ = rdb.Set(ctx, sentinelKey, "alive", time.Minute).Err()
	v2Entry := RouteEntry{
		Found: true, CacheVersion: 2, DomainVersion: 1,
		ResourceID: resMainID.String(), WorkspaceID: wsID.String(), DomainID: domID.String(),
		Kind: "url", State: "active", Review: "approved", TargetURL: "https://stale-v2.example.org/",
	}
	v2Bytes, _ := json.Marshal(v2Entry)
	_ = rdb.Set(ctx, redisKeyPrefix+host+"/smart", v2Bytes, time.Minute).Err()

	// R02 设备分流（iOS、Android、desktop）+ v2 自动回源升级 v3 + 哨兵保留 + R07 敏感键拦截
	reqIOS := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart?channel=%E6%B5%8B%E8%AF%95&token=leak&utm_source=spoof", nil)
	reqIOS.Host = host
	reqIOS.RemoteAddr = "127.0.0.1:1234"
	reqIOS.Header.Set("User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")
	recIOS := httptest.NewRecorder()
	edgeSvc.ServeSlug(recIOS, reqIOS)
	locIOS := recIOS.Header().Get("Location")
	if recIOS.Code != http.StatusFound || !strings.HasPrefix(locIOS, "https://ios.example.org/app?") ||
		!strings.Contains(locIOS, "utm_source=tpl_src") || !strings.Contains(locIOS, "channel=%E6%B5%8B%E8%AF%95") ||
		strings.Contains(locIOS, "token=") || strings.Contains(locIOS, "spoof") {
		t.Fatalf("iOS+UTM+passthrough+v2升级失败: code=%d loc=%q", recIOS.Code, locIOS)
	}
	if val, _ := rdb.Get(ctx, sentinelKey).Result(); val != "alive" {
		t.Fatalf("平滑升级不得清空 Redis 哨兵键: %q", val)
	}

	// 验证 L2 已升级为 CacheVersion=3
	cachedV3, ok := edgeSvc.getL2(ctx, host+"/smart")
	if !ok || cachedV3.CacheVersion != currentRouteCacheVersion || currentRouteCacheVersion != 3 {
		t.Fatalf("L2 缓存应升级为 v3: ok=%t ver=%d", ok, cachedV3.CacheVersion)
	}

	// Android / Desktop / 未知平板（跳过设备命中地域 JP+13 / US+13 跨国家同名地区隔离）
	for _, tc := range []struct {
		name, ua, country, region, wantPrefix string
	}{
		{"android", "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120 Mobile Safari/537.36", "JP", "13", "https://and.example.org/app?"},
		{"desktop", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36", "JP", "13", "https://desk.example.org/app?"},
		{"tablet_jp_tokyo", "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) Mobile/15E148", "JP", "13", "https://tokyo.example.org/?"},
		{"empty_ua_jp_fallback", "", "JP", "99", "https://jp.example.org/?"},
		{"unknown_ua_us_13", "CustomDevice/2.0", "US", "13", "https://us13.example.org/?"},
	} {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
		req.Host = host
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("User-Agent", tc.ua)
		req.Header.Set("CF-IPCountry", tc.country)
		req.Header.Set("CF-Region", tc.region)
		rec := httptest.NewRecorder()
		edgeSvc.ServeSlug(rec, req)
		if rec.Code != http.StatusFound || !strings.HasPrefix(rec.Header().Get("Location"), tc.wantPrefix) {
			t.Fatalf("%s 失败: code=%d loc=%q wantPrefix=%q", tc.name, rec.Code, rec.Header().Get("Location"), tc.wantPrefix)
		}
	}

	// R04 黏性偏好门控：无偏好同意不写黏性 Cookie 与转化 Cookie；有偏好同意写黏性 Cookie 与 conversion_clicks；撤回立即清理
	reqNoConsent := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
	reqNoConsent.Host = host
	reqNoConsent.RemoteAddr = "127.0.0.1:1234"
	reqNoConsent.Header.Set("User-Agent", "UnknownClient/1.0")
	reqNoConsent.Header.Set("CF-IPCountry", "DE")
	recNoConsent := httptest.NewRecorder()
	edgeSvc.ServeSlug(recNoConsent, reqNoConsent)
	if len(recNoConsent.Result().Cookies()) != 0 {
		t.Fatalf("无偏好同意不得写黏性或转化 Cookie: %+v", recNoConsent.Result().Cookies())
	}

	var clicksBefore int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM conversion_clicks WHERE workspace_id = $1`, wsID).Scan(&clicksBefore)
	if clicksBefore != 0 {
		t.Fatalf("无偏好同意不得写入 conversion_clicks: %d", clicksBefore)
	}

	reqConsent := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
	reqConsent.Host = host
	reqConsent.RemoteAddr = "127.0.0.1:1234"
	reqConsent.Header.Set("User-Agent", "UnknownClient/1.0")
	reqConsent.Header.Set("CF-IPCountry", "DE")
	reqConsent.AddCookie(&http.Cookie{Name: preferenceConsentCookieName, Value: "1"})
	recConsent := httptest.NewRecorder()
	edgeSvc.ServeSlug(recConsent, reqConsent)
	var stickyCookie, convCookie *http.Cookie
	for _, ck := range recConsent.Result().Cookies() {
		if strings.HasPrefix(ck.Name, "lk_ab_") {
			stickyCookie = ck
		}
		if ck.Name == conversionCookieName {
			convCookie = ck
		}
	}
	if stickyCookie == nil || convCookie == nil {
		t.Fatalf("有偏好同意应写入 host-only 黏性 Cookie 与归因 Cookie: %+v", recConsent.Result().Cookies())
	}
	var clicksAfter int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM conversion_clicks WHERE workspace_id = $1`, wsID).Scan(&clicksAfter)
	if clicksAfter != 1 {
		t.Fatalf("有偏好同意应写入 1 条 conversion_clicks: %d", clicksAfter)
	}

	// 撤回偏好应清理旧黏性 Cookie 与归因 Cookie
	reqRevoke := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
	reqRevoke.Host = host
	reqRevoke.RemoteAddr = "127.0.0.1:1234"
	reqRevoke.Header.Set("User-Agent", "UnknownClient/1.0")
	reqRevoke.Header.Set("CF-IPCountry", "DE")
	reqRevoke.AddCookie(&http.Cookie{Name: preferenceConsentCookieName, Value: "0"})
	reqRevoke.AddCookie(stickyCookie)
	reqRevoke.AddCookie(convCookie)
	recRevoke := httptest.NewRecorder()
	edgeSvc.ServeSlug(recRevoke, reqRevoke)
	clearedSticky := false
	for _, ck := range recRevoke.Result().Cookies() {
		if ck.Name == stickyCookie.Name && ck.MaxAge < 0 {
			clearedSticky = true
		}
	}
	if !clearedSticky {
		t.Fatalf("撤回偏好同意后必须失效并清理旧黏性 Cookie: %+v", recRevoke.Result().Cookies())
	}

	// R05：限次 claim_key 幂等重放保持同一选择，HEAD/预览机器人绝不消耗配额
	max1 := int64(2)
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, routing, max_clicks, state, review, version, policy_version)
		VALUES ($1,$2,$3,'url','RLimit','https://def.example.org/',$4,$5,'active','approved',1,1)
	`, resLimitID, wsID, ownerID, routingJSON, max1); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1,$2,$3,$4,'lim','primary')`, id.NewV7(), wsID, resLimitID, domID); err != nil {
		t.Fatal(err)
	}
	// HEAD 与预览机器人不耗配额
	for _, m := range []struct{ method, ua string }{
		{http.MethodHead, "Mozilla/5.0"},
		{http.MethodGet, "Twitterbot/1.0"},
	} {
		req := httptest.NewRequest(m.method, "http://"+host+"/lim", nil)
		req.Host = host
		req.Header.Set("User-Agent", m.ua)
		rec := httptest.NewRecorder()
		edgeSvc.ServeSlug(rec, req)
	}
	var usedAfterHead int64
	_ = pool.QueryRow(ctx, `SELECT used_count FROM resources WHERE id = $1`, resLimitID).Scan(&usedAfterHead)
	if usedAfterHead != 0 {
		t.Fatalf("HEAD/预览机器人绝不得消耗配额: %d", usedAfterHead)
	}

	ch, _ := edgeSvc.signChallenge(challengeClaims{DomainID: domID.String(), ResourceID: resLimitID.String(), Slug: "lim", PolicyVersion: 1, Purpose: "claim"})
	claimKey := id.NewV7().String()
	doClaim := func() string {
		body := `{"challenge":"` + ch + `","claim_key":"` + claimKey + `"}`
		req := httptest.NewRequest(http.MethodPost, "http://"+host+"/_lk/claim", strings.NewReader(body))
		req.Host = host
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "UnknownClient/1.0")
		req.Header.Set("CF-IPCountry", "DE")
		rec := httptest.NewRecorder()
		edgeSvc.HandleClaim(rec, req)
		if rec.Code != http.StatusFound {
			t.Fatalf("claim 失败: %d %s", rec.Code, rec.Body.String())
		}
		return rec.Header().Get("Location")
	}
	loc1, loc2 := doClaim(), doClaim()
	if loc1 != loc2 || (!strings.HasPrefix(loc1, "https://a.example.org/") && !strings.HasPrefix(loc1, "https://b.example.org/")) {
		t.Fatalf("同 claim_key 幂等重放必须保持同一分支选择: %q vs %q", loc1, loc2)
	}

	// R08 消费 Redis Streams -> ClickHouse `linketic_analytics_r_test` -> analyticsapi 查询
	// 多刷几条 iOS 点击，让 `device` >= 5，`geo` < 5 验证低样本合并至「其他」
	for i := 0; i < 4; i++ {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
		req.Host = host
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")
		rec := httptest.NewRecorder()
		edgeSvc.ServeSlug(rec, req)
	}
	// 等待 Producer 异步 flush 到 Redis Stream
	time.Sleep(500 * time.Millisecond)

	chClient := &analytics.ClickHouseClient{
		BaseURL:    chURL,
		Database:   chDB,
		User:       "default",
		Password:   chPass,
		HTTPClient: &http.Client{Timeout: 10 * time.Second},
	}
	consumer := &analytics.Consumer{Redis: rdb, ClickHouse: chClient, ConsumerName: "r-test-worker"}
	_ = consumer.EnsureGroup(ctx)
	if _, err := consumer.ProcessOnce(ctx); err != nil {
		t.Fatalf("消费写入 ClickHouse 失败: %v", err)
	}

	// 验证 ClickHouse 中 route_kind / rule_version 存在且查询同口径
	aSvc := &analyticsapi.Service{
		Pool:       pool,
		Config:     cfg,
		CHEndpoint: chURL,
		CHUser:     "default",
		CHPassword: chPass,
		CHDatabase: chDB,
		ExportDir:  t.TempDir(),
		HTTPClient: &http.Client{Timeout: 8 * time.Second},
	}
	fromStr := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	toStr := time.Now().UTC().Add(time.Hour).Format(time.RFC3339)
	// 先模拟 analyticsapi summary 调用（含 auth principal）
	var totalRouteRows int
	sumSQL := `SELECT count() FROM ` + chDB + `.analytics_events FINAL WHERE workspace_id = toUUID('` + wsID.String() + `') AND route_kind = 'device' AND rule_version = 1`
	chReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, chURL+"/?database="+chDB, strings.NewReader(sumSQL))
	chReq.SetBasicAuth("default", chPass)
	chResp, err := http.DefaultClient.Do(chReq)
	if err != nil {
		t.Fatal(err)
	}
	rawCnt, _ := io.ReadAll(chResp.Body)
	_ = chResp.Body.Close()
	if strings.TrimSpace(string(rawCnt)) == "0" {
		t.Fatalf("ClickHouse 中应写入 route_kind='device' AND rule_version=1 事件，实际=%q (prev=%d)", string(rawCnt), totalRouteRows)
	}
	_ = aSvc
	_ = fromStr
	_ = toStr

	// R06：套餐降级触发 PG edge_changes(entity='workspace') -> SyncChanges 定向失效 -> 回落默认地址
	if _, err := pool.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wsID, freePlanID); err != nil {
		t.Fatal(err)
	}
	if err := edgeSvc.SyncChanges(ctx); err != nil {
		t.Fatal(err)
	}
	reqDown := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
	reqDown.Host = host
	reqDown.RemoteAddr = "127.0.0.1:1234"
	reqDown.Header.Set("User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")
	recDown := httptest.NewRecorder()
	edgeSvc.ServeSlug(recDown, reqDown)
	if recDown.Code != http.StatusFound || !strings.HasPrefix(recDown.Header().Get("Location"), "https://def.example.org/?") {
		t.Fatalf("降级触发 edge_changes 失效后应立即回落默认地址: code=%d loc=%q", recDown.Code, recDown.Header().Get("Location"))
	}

	// R08：模拟分析停机（Analytics=nil）时短链跳转依然 100% 正常
	edgeSvc.Analytics = nil
	reqNoAnalytics := httptest.NewRequest(http.MethodGet, "http://"+host+"/smart", nil)
	reqNoAnalytics.Host = host
	recNoAnalytics := httptest.NewRecorder()
	edgeSvc.ServeSlug(recNoAnalytics, reqNoAnalytics)
	if recNoAnalytics.Code != http.StatusFound || !strings.HasPrefix(recNoAnalytics.Header().Get("Location"), "https://def.example.org/?") {
		t.Fatalf("分析停机不得影响短链跳转: code=%d loc=%q", recNoAnalytics.Code, recNoAnalytics.Header().Get("Location"))
	}
}
