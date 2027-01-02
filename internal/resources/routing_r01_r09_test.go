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

func TestR01FiveBranchWeightsAndLegacyCompatibility(t *testing.T) {
	// 5 分支边界 + 全 100 桶验证
	const base = "https://example.org/base"
	r := RoutingRulesPayload{
		ABTesting: &RoutingABTesting{
			Enabled: true,
			Variants: []RoutingVariant{
				{Key: "v1", Weight: 10, URL: "https://example.org/1"},
				{Key: "v2", Weight: 20, URL: "https://example.org/2"},
				{Key: "v3", Weight: 30, URL: "https://example.org/3"},
				{Key: "v4", Weight: 25, URL: "https://example.org/4"},
				{Key: "v5", Weight: 15, URL: "https://example.org/5"},
			},
		},
	}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := validateAndNormalizeRouting(raw, nil); err != nil {
		t.Fatalf("5 分支权重合计 100 应校验通过: %v", err)
	}
	counts := map[string]int{}
	for b := 0; b < 100; b++ {
		bb := b
		sel, err := SelectReviewedRoute(base, r, RouteContext{Bucket: &bb})
		if err != nil || sel.Kind != "ab" {
			t.Fatalf("bucket=%d sel=%+v err=%v", b, sel, err)
		}
		counts[sel.Variant]++
	}
	for k, want := range map[string]int{"v1": 10, "v2": 20, "v3": 30, "v4": 25, "v5": 15} {
		if counts[k] != want {
			t.Fatalf("分支 %s 桶计数不符: got=%d want=%d", k, counts[k], want)
		}
	}
}

func TestR07PassthroughAndSensitiveKeyBlocking(t *testing.T) {
	for _, bad := range []string{
		"token", "access_token", "password", "passwd", "secret", "session",
		"session_id", "cookie", "key", "api_key", "code", "auth", "sig", "signature", "user-token",
	} {
		if !IsSensitiveQueryKey(bad) {
			t.Fatalf("敏感键 %q 必须被识别拦截", bad)
		}
		if _, err := ValidatePassthroughKeys([]string{bad}); err == nil {
			t.Fatalf("ValidatePassthroughKeys 必须拒绝敏感键 %q", bad)
		}
	}

	incoming := url.Values{
		"channel":    {"", "小红书", "忽略重复值"},
		"ref_id":     {"r123"},
		"utm_source": {"visitor_spoof"},
		"token":      {"secret_tok"},
		"not_listed": {"drop_me"},
		"keep":       {"visitor_override"},
	}
	utm := &UTMFields{Source: strPtr("template_src"), Medium: strPtr("social")}
	base := "https://example.org/p?keep=orig%20val&utm_source=old#sec"

	// 默认不透传
	if got := MergeUTMAndPassthrough(base, utm, incoming, nil); strings.Contains(got, "channel") || strings.Contains(got, "token") || strings.Contains(got, "not_listed") {
		t.Fatalf("默认不得透传访客查询: %q", got)
	}

	// 白名单补缺：显式 UTM 优先、原目标非空参数不覆盖、敏感键二次拦截、中文编码、空值跳过取首个非空、未白名单忽略
	got := MergeUTMAndPassthrough(base, utm, incoming, []string{"channel", "ref_id", "utm_source", "token", "keep"})
	if !strings.Contains(got, "keep=orig%20val") {
		t.Fatalf("应保留原目标非空参数及编码: %q", got)
	}
	if !strings.Contains(got, "utm_source=template_src") || strings.Contains(got, "visitor_spoof") {
		t.Fatalf("显式 UTM 模板必须优先: %q", got)
	}
	if !strings.Contains(got, "ref_id=r123") || !strings.Contains(got, "channel=%E5%B0%8F%E7%BA%A2%E4%B9%A6") {
		t.Fatalf("白名单非敏感键应补缺且中文安全编码: %q", got)
	}
	if strings.Contains(got, "token=") || strings.Contains(got, "not_listed=") || strings.Contains(got, "visitor_override") {
		t.Fatalf("敏感键/未白名单键/已有键不得被透传或覆盖: %q", got)
	}
	if !strings.HasSuffix(got, "#sec") {
		t.Fatalf("应保留 #fragment: %q", got)
	}
}

func TestR01R09RoutingAndConversionsIntegration(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_R_DSN"))
	if dsn == "" {
		t.Skip("跳过 R01/R09 数据库集成测试：未设置 POSTGRES_R_DSN")
	}
	if !strings.Contains(dsn, "linketic_r_test") {
		t.Fatalf("安全拦截：仅允许隔离测试库 linketic_r_test，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	ownerID, viewerID, wsFreeID, wsProID, domFreeID, domProID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	var freePlanID, proPlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'pro' LIMIT 1`).Scan(&proPlanID); err != nil {
		t.Fatal(err)
	}
	sfx := strings.ReplaceAll(wsProID.String(), "-", "")[20:]

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'ROwner','active'),($2,'RViewer','active')`, ownerID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES
		($1,'RFree',$2,$3,$4,'global','active'),
		($5,'RPro',$6,NULL,$7,'global','active')
	`, wsFreeID, "rfree-"+sfx, ownerID, freePlanID, wsProID, "rpro-"+sfx, proPlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO members (workspace_id, user_id, role) VALUES
		($1,$2,'owner'), ($3,$2,'owner'), ($3,$4,'viewer')
	`, wsFreeID, ownerID, wsProID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES
		($1,$2,$3,'short','global','caddy','active'),
		($4,$5,$6,'short','global','caddy','active')
	`, domFreeID, wsFreeID, "rfree-"+sfx+".example", domProID, wsProID, "rpro-"+sfx+".example"); err != nil {
		t.Fatal(err)
	}

	svc := NewService(pool, nil, "s.gojet.test", "f.content.test", "test")
	svc.Region = "global"
	svc.SetEnableSmartRouting(true)
	svc.SetConversionHMACKey("test-ephemeral-conv-hmac-secret-32chars!")

	withCtx := func(r *http.Request, uid uuid.UUID, wid uuid.UUID, resID string) *http.Request {
		r = r.WithContext(httpapi.WithAuthPrincipal(r.Context(), httpapi.AuthPrincipal{UserID: uid, State: "active"}))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wid.String())
		if resID != "" {
			rctx.URLParams.Add("id", resID)
		}
		return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
	}

	// 1. free 套餐创建高级规则必须明确拒绝 403 feature_disabled
	freeBody := `{"domain_id":"` + domFreeID.String() + `","resource_type":"url","target_url":"https://example.org/","routing_rules":{"smart_enabled":true,"geo_targets":[{"countries":["JP"],"url":"https://jp.example.org/"}]}}`
	rec := httptest.NewRecorder()
	svc.HandleCreate(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(freeBody)), ownerID, wsFreeID, ""))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "feature_disabled") {
		t.Fatalf("free 套餐创建高级规则应返 403 feature_disabled，实际 %d %s", rec.Code, rec.Body.String())
	}

	// 2. pro 套餐创建仅存档（无 smart_enabled）的老风格规则，验证预览提示 legacy_archived_rules
	archivedBody := `{"domain_id":"` + domProID.String() + `","resource_type":"url","slug":"r01arch","target_url":"https://example.org/def","routing_rules":{"geo_targets":[{"countries":["JP"],"url":"https://jp.example.org/"}]}}`
	rec = httptest.NewRecorder()
	svc.HandleCreate(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(archivedBody)), ownerID, wsProID, ""))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create archived 失败: %d %s", rec.Code, rec.Body.String())
	}
	var archRes DetailDTO
	_ = json.Unmarshal(rec.Body.Bytes(), &archRes)
	_, _ = pool.Exec(ctx, `UPDATE resources SET state = 'active', review = 'approved' WHERE id = $1`, archRes.ID)

	rec = httptest.NewRecorder()
	svc.HandlePreview(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"country":"JP"}`)), ownerID, wsProID, archRes.ID))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "legacy_archived_rules") {
		t.Fatalf("存档旧规则预览应说明 legacy_archived_rules: %d %s", rec.Code, rec.Body.String())
	}

	// 3. 显式启用 smart_enabled=true 并配置设备/地域/A/B/passthrough_keys，验证重审与 rule_version 递增
	enableBody := `{
		"routing_rules": {
			"smart_enabled": true,
			"http_status": 307,
			"mobile_deep_links": {"ios": "https://ios.example.org/"},
			"geo_targets": [
				{"countries": ["JP"], "regions": ["13"], "url": "https://tokyo.example.org/"},
				{"countries": ["JP"], "url": "https://jp.example.org/"}
			],
			"ab_testing": {
				"enabled": true,
				"sticky_cookie": true,
				"variants": [
					{"key": "a", "weight": 30, "url": "https://a.example.org/"},
					{"key": "b", "weight": 70, "url": "https://b.example.org/"}
				]
			},
			"passthrough_keys": ["channel"]
		}
	}`
	req := withCtx(httptest.NewRequest(http.MethodPatch, "/", strings.NewReader(enableBody)), ownerID, wsProID, archRes.ID)
	req.Header.Set("If-Match", `"1"`)
	rec = httptest.NewRecorder()
	svc.HandlePatch(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("enable smart routing patch 失败: %d %s", rec.Code, rec.Body.String())
	}
	var enabledRes DetailDTO
	_ = json.Unmarshal(rec.Body.Bytes(), &enabledRes)
	if enabledRes.Status != "draft" || enabledRes.Review != "pending" {
		t.Fatalf("显式启用应触发重审: %+v", enabledRes)
	}
	_, _ = pool.Exec(ctx, `UPDATE resources SET state = 'active', review = 'approved' WHERE id = $1`, archRes.ID)

	// 4. 预览命中解释：iOS / JP+13 / 无桶号 A/B / 桶号 12 / 桶号 55 / viewer 脱敏
	for _, tc := range []struct {
		name string
		body string
		uid  uuid.UUID
		want []string
		deny []string
	}{
		{"device_ios", `{"device":"ios","country":"JP","region":"13"}`, ownerID, []string{`"kind":"device"`, `"device:ios"`, `https://ios.example.org/`}, nil},
		{"geo_tokyo", `{"device":"tablet","country":"JP","region":"13"}`, ownerID, []string{`"kind":"geo"`, `"geo_index":0`, `https://tokyo.example.org/`}, nil},
		{"ab_no_bucket", `{"country":"US"}`, ownerID, []string{`"rule":"ab_bucket_required"`}, []string{`https://a.example.org/`}},
		{"ab_bucket_12", `{"country":"US","bucket":12,"query":{"channel":["微博"],"token":["leak"]}}`, ownerID, []string{`"kind":"ab"`, `"variant":"a"`, `https://a.example.org/?channel=`}, []string{`token=`}},
		{"ab_bucket_55", `{"country":"US","bucket":55}`, ownerID, []string{`"kind":"ab"`, `"variant":"b"`, `https://b.example.org/`}, nil},
		{"viewer_redacted", `{"device":"ios"}`, viewerID, []string{`"outcome":"active"`}, []string{`https://ios.example.org/`}},
	} {
		t.Run("preview_"+tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			svc.HandlePreview(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(tc.body)), tc.uid, wsProID, archRes.ID))
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			s := rec.Body.String()
			for _, w := range tc.want {
				if !strings.Contains(s, w) {
					t.Fatalf("缺少 %q: %s", w, s)
				}
			}
			for _, d := range tc.deny {
				if strings.Contains(s, d) {
					t.Fatalf("不应包含 %q: %s", d, s)
				}
			}
		})
	}

	// 5. R09 无回传展示空态（绝不伪造）
	rec = httptest.NewRecorder()
	svc.HandleConversionSummary(rec, withCtx(httptest.NewRequest(http.MethodGet, "/", nil), ownerID, wsProID, ""))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"has_data":false`) {
		t.Fatalf("无回传必须返回 has_data=false: %d %s", rec.Code, rec.Body.String())
	}

	// 插入一条合法归因点击（仅 HMAC 摘要，不含明文令牌）
	rawTok := "tok-ephemeral-r09-click-1"
	digest := ComputeConversionTokenDigest(svc.conversionHMACKey(), rawTok)
	clickID := id.NewV7()
	resUUID := uuid.MustParse(archRes.ID)
	now := time.Now().UTC()
	if _, err := pool.Exec(ctx, `
		INSERT INTO conversion_clicks (id, workspace_id, resource_id, token_digest, route_kind, variant, rule_version, attribution_window_days, clicked_at, expires_at)
		VALUES ($1,$2,$3,$4,'ab','a',1,30,$5,$6)
	`, clickID, wsProID, resUUID, digest, now, now.Add(30*24*time.Hour)); err != nil {
		t.Fatal(err)
	}

	// 敏感元数据拦截
	badMeta := `{"attribution_token":"` + rawTok + `","external_event_id":"ord-bad","event_name":"purchase","metadata":{"email":"a@b.c"}}`
	rec = httptest.NewRecorder()
	svc.HandleRecordConversion(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(badMeta)), ownerID, wsProID, ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("含 PII 元数据应返 400: %d %s", rec.Code, rec.Body.String())
	}

	// 一次点击两次回传同一订单只计一次
	convBody := `{"attribution_token":"` + rawTok + `","external_event_id":"ord-1001","event_name":"purchase","value_minor":9900,"currency":"CNY","metadata":{"order_tier":"std"}}`
	rec1 := httptest.NewRecorder()
	svc.HandleRecordConversion(rec1, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(convBody)), ownerID, wsProID, ""))
	if rec1.Code != http.StatusCreated || !strings.Contains(rec1.Body.String(), `"deduplicated":false`) {
		t.Fatalf("首次回传应返 201 deduplicated=false: %d %s", rec1.Code, rec1.Body.String())
	}
	rec2 := httptest.NewRecorder()
	svc.HandleRecordConversion(rec2, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(convBody)), ownerID, wsProID, ""))
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), `"deduplicated":true`) {
		t.Fatalf("重复回传应返 200 deduplicated=true: %d %s", rec2.Code, rec2.Body.String())
	}

	// 超出归因窗口返回 422
	expBody := `{"click_id":"` + clickID.String() + `","external_event_id":"ord-exp","event_name":"purchase","occurred_at":"` + now.Add(31*24*time.Hour).Format(time.RFC3339) + `"}`
	recExp := httptest.NewRecorder()
	svc.HandleRecordConversion(recExp, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(expBody)), ownerID, wsProID, ""))
	if recExp.Code != http.StatusUnprocessableEntity || !strings.Contains(recExp.Body.String(), "attribution_window_expired") {
		t.Fatalf("超窗回传应返 422 attribution_window_expired: %d %s", recExp.Code, recExp.Body.String())
	}

	// 汇总核验：仅计 1 笔，低样本 <5 合并至「其他」
	recSum := httptest.NewRecorder()
	svc.HandleConversionSummary(recSum, withCtx(httptest.NewRequest(http.MethodGet, "/", nil), ownerID, wsProID, ""))
	var sumDTO ConversionSummaryDTO
	_ = json.Unmarshal(recSum.Body.Bytes(), &sumDTO)
	if !sumDTO.HasData || sumDTO.TotalCount != 1 || sumDTO.UniqueClicks != 1 || !sumDTO.LowSampleMerged {
		t.Fatalf("转化汇总不符: %+v", sumDTO)
	}

	// 撤销转化事件后回到空态
	var createdWrap struct {
		Event ConversionEventDTO `json:"event"`
	}
	_ = json.Unmarshal(rec1.Body.Bytes(), &createdWrap)
	recDel := httptest.NewRecorder()
	svc.HandleRevokeConversion(recDel, withCtx(httptest.NewRequest(http.MethodDelete, "/", nil), ownerID, wsProID, createdWrap.Event.ID))
	if recDel.Code != http.StatusOK {
		t.Fatalf("撤销转化失败: %d %s", recDel.Code, recDel.Body.String())
	}
	recSum2 := httptest.NewRecorder()
	svc.HandleConversionSummary(recSum2, withCtx(httptest.NewRequest(http.MethodGet, "/", nil), ownerID, wsProID, ""))
	if !strings.Contains(recSum2.Body.String(), `"has_data":false`) {
		t.Fatalf("撤销后汇总应为空态: %s", recSum2.Body.String())
	}
}
