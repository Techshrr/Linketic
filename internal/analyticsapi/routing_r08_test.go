package analyticsapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestR08RoutingLowSampleMergeAndExportParity(t *testing.T) {
	buckets := []Bucket{
		{Key: "device", Clicks: 8, DailyUVSum: 5},
		{Key: "ab:a", Clicks: 3, DailyUVSum: 3},
		{Key: "geo", Clicks: 1, DailyUVSum: 1},
	}
	merged, flag := applyPrivacyThreshold("route_branch", buckets)
	if !flag || len(merged) != 2 {
		t.Fatalf("期望低样本 <5 合并至「其他」: flag=%t merged=%+v", flag, merged)
	}
	if merged[0].Key != "device" || merged[0].Clicks != 8 || merged[1].Key != "其他" || merged[1].Clicks != 4 {
		t.Fatalf("合并结果不符: %+v", merged)
	}
}

func TestR08ClickHouseEndToEndPipeline(t *testing.T) {
	pgDSN := strings.TrimSpace(os.Getenv("POSTGRES_R_DSN"))
	chURL := strings.TrimSpace(os.Getenv("CLICKHOUSE_R_HTTP_URL"))
	chDB := strings.TrimSpace(os.Getenv("CLICKHOUSE_R_DB"))
	chPass := os.Getenv("CLICKHOUSE_R_PASSWORD")
	if pgDSN == "" || chURL == "" || chDB == "" {
		t.Skip("跳过 R08 ClickHouse 端到端测试：缺少 POSTGRES_R_DSN / CLICKHOUSE_R_HTTP_URL / CLICKHOUSE_R_DB")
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

	ownerID, viewerID, wsID, resID, domID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	var bizPlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier='business' LIMIT 1`).Scan(&bizPlanID); err != nil {
		t.Fatal(err)
	}
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'A8Owner','active'),($2,'A8Viewer','active')`, ownerID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'A8WS',$2,$3,$4,'global','active')`, wsID, "a8-"+sfx, ownerID, bizPlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'viewer')`, wsID, ownerID, viewerID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1,$2,$3,'short','global','caddy','active')`, domID, wsID, "a8-"+sfx+".example"); err != nil {
		t.Fatal(err)
	}

	chClient := &analytics.ClickHouseClient{
		BaseURL: chURL, Database: chDB, User: "default", Password: chPass,
		HTTPClient: &http.Client{Timeout: 10 * time.Second},
	}

	// 写入：6 条 device（其中 1 条重复 event_id 应被 FINAL 去重）、2 条 ab:a、1 条 bot、跨日 UV 验证
	now := time.Now().UTC()
	dupID := id.NewV7().String()
	events := []analytics.Event{
		{EventID: dupID, OccurredAt: analytics.FormatOccurredAt(now), WorkspaceID: wsID.String(), ResourceID: resID.String(), DomainID: domID.String(), Kind: "url", EventType: "click", HTTPStatus: 302, Outcome: "ok_redirect", VisitorDayHex: strings.Repeat("a", 64), RouteKind: "device", RuleVersion: 2, PurgeAt: analytics.FormatPurgeAt(now.Add(24 * time.Hour))},
		{EventID: dupID, OccurredAt: analytics.FormatOccurredAt(now), WorkspaceID: wsID.String(), ResourceID: resID.String(), DomainID: domID.String(), Kind: "url", EventType: "click", HTTPStatus: 302, Outcome: "ok_redirect", VisitorDayHex: strings.Repeat("a", 64), RouteKind: "device", RuleVersion: 2, PurgeAt: analytics.FormatPurgeAt(now.Add(24 * time.Hour))},
	}
	for i := 0; i < 5; i++ {
		events = append(events, analytics.Event{
			EventID: id.NewV7().String(), OccurredAt: analytics.FormatOccurredAt(now.Add(-time.Duration(i) * time.Minute)),
			WorkspaceID: wsID.String(), ResourceID: resID.String(), DomainID: domID.String(),
			Kind: "url", EventType: "click", HTTPStatus: 302, Outcome: "ok_redirect",
			VisitorDayHex: strings.Repeat("b", 64), RouteKind: "device", RuleVersion: 2,
			PurgeAt: analytics.FormatPurgeAt(now.Add(24 * time.Hour)),
		})
	}
	for i := 0; i < 2; i++ {
		events = append(events, analytics.Event{
			EventID: id.NewV7().String(), OccurredAt: analytics.FormatOccurredAt(now.Add(-24 * time.Hour)),
			WorkspaceID: wsID.String(), ResourceID: resID.String(), DomainID: domID.String(),
			Kind: "url", EventType: "click", HTTPStatus: 302, Outcome: "ok_redirect",
			VisitorDayHex: strings.Repeat("c", 64), RouteKind: "ab", Variant: "a", RuleVersion: 2,
			PurgeAt: analytics.FormatPurgeAt(now.Add(24 * time.Hour)),
		})
	}
	events = append(events, analytics.Event{
		EventID: id.NewV7().String(), OccurredAt: analytics.FormatOccurredAt(now),
		WorkspaceID: wsID.String(), ResourceID: resID.String(), DomainID: domID.String(),
		Kind: "url", EventType: "click", HTTPStatus: 302, Outcome: "ok_redirect",
		VisitorDayHex: strings.Repeat("d", 64), RouteKind: "geo", RuleVersion: 2, IsBot: 1,
		PurgeAt: analytics.FormatPurgeAt(now.Add(24 * time.Hour)),
	})
	if err := chClient.InsertBatch(ctx, events); err != nil {
		t.Fatalf("InsertBatch 失败: %v", err)
	}

	exportDir := t.TempDir()
	svc := &Service{
		Pool:       pool,
		Config:     config.Config{Region: "global", AppOrigin: "http://127.0.0.1:5173"},
		CHEndpoint: chURL, CHUser: "default", CHPassword: chPass, CHDatabase: chDB,
		ExportDir:  exportDir,
		HTTPClient: &http.Client{Timeout: 8 * time.Second},
	}
	withCtx := func(r *http.Request, uid uuid.UUID, jid string) *http.Request {
		r = r.WithContext(httpapi.WithAuthPrincipal(r.Context(), httpapi.AuthPrincipal{UserID: uid, State: "active"}))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		if jid != "" {
			rctx.URLParams.Add("id", jid)
		}
		return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
	}

	fromStr := now.Add(-48 * time.Hour).Format(time.RFC3339)
	toStr := now.Add(time.Hour).Format(time.RFC3339)
	qBody := `{"from":"` + fromStr + `","to":"` + toStr + `","group_by":"route_branch"}`

	// 1. Summary：去重后 device=6、机器人已过滤、ab:a(2<5) 合并为「其他」、low_sample_merged=true
	rec := httptest.NewRecorder()
	svc.HandleSummary(rec, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(qBody)), ownerID, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleSummary 失败: %d %s", rec.Code, rec.Body.String())
	}
	var sumResp struct {
		Buckets         []Bucket `json:"buckets"`
		LowSampleMerged bool     `json:"low_sample_merged"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &sumResp)
	if !sumResp.LowSampleMerged || len(sumResp.Buckets) != 2 || sumResp.Buckets[0].Key != "device" || sumResp.Buckets[0].Clicks != 6 || sumResp.Buckets[1].Key != "其他" || sumResp.Buckets[1].Clicks != 2 {
		t.Fatalf("Summary 口径不符: %+v", sumResp)
	}

	// 2. Insights：route_breakdown 与 conversion_summary 空态
	insBody := `{"from":"` + fromStr + `","to":"` + toStr + `","interval":"day"}`
	recIns := httptest.NewRecorder()
	svc.HandleInsights(recIns, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(insBody)), ownerID, ""))
	if recIns.Code != http.StatusOK {
		t.Fatalf("HandleInsights 失败: %d %s", recIns.Code, recIns.Body.String())
	}
	var insResp InsightsResponse
	_ = json.Unmarshal(recIns.Body.Bytes(), &insResp)
	if !insResp.LowSampleMerged || len(insResp.RouteBreakdown) != 2 || insResp.ConversionSummary == nil || insResp.ConversionSummary.HasData {
		t.Fatalf("Insights 分支或转化空态不符: low=%t br=%+v conv=%+v", insResp.LowSampleMerged, insResp.RouteBreakdown, insResp.ConversionSummary)
	}

	// 3. Export CSV 同口径 + 撤权后下载返回 403
	recExp := httptest.NewRecorder()
	svc.HandleExport(recExp, withCtx(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(qBody)), ownerID, ""))
	if recExp.Code != http.StatusAccepted {
		t.Fatalf("HandleExport 失败: %d %s", recExp.Code, recExp.Body.String())
	}
	var job struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(recExp.Body.Bytes(), &job)
	recDL := httptest.NewRecorder()
	svc.HandleDownloadExport(recDL, withCtx(httptest.NewRequest(http.MethodGet, "/", nil), ownerID, job.ID))
	if recDL.Code != http.StatusOK || !strings.Contains(recDL.Body.String(), "device,6,0,0") || !strings.Contains(recDL.Body.String(), "其他,2,0,0") {
		t.Fatalf("CSV 导出同口径核验失败: %d %s", recDL.Code, recDL.Body.String())
	}
	recDLDeny := httptest.NewRecorder()
	svc.HandleDownloadExport(recDLDeny, withCtx(httptest.NewRequest(http.MethodGet, "/", nil), viewerID, job.ID))
	if recDLDeny.Code != http.StatusForbidden {
		t.Fatalf("权限撤回/viewer 下载导出应返 403，实际 %d", recDLDeny.Code)
	}
}
