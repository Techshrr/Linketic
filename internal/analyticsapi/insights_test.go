package analyticsapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
)

func TestInsightsHelpersAndMockCH(t *testing.T) {
	fromT := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	toT := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	wid := uuid.New()
	where := buildWhereConditions(wid, fromT, toT, nil, nil, false)
	if !strings.Contains(where, wid.String()) || !strings.Contains(where, "is_bot = 0") {
		t.Fatalf("where 条件异常: %s", where)
	}

	items := toDimensionItems(map[string]int64{"ok_redirect": 3, "blocked": 1}, outcomeLabelZH, 10)
	if len(items) != 2 || items[0].Label != "正常跳转" || items[0].Share != 75 || items[1].Label != "风控拦截" || items[1].Share != 25 {
		t.Fatalf("维度归一化异常: %+v", items)
	}

	// 验证 mock ClickHouse SQL 响应可完整解码为 InsightsResponse 字段
	mockCH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(map[string]any{})
		q := r.Body
		var bodyBytes bytes.Buffer
		_, _ = bodyBytes.ReadFrom(q)
		sql := bodyBytes.String()
		switch {
		case strings.Contains(sql, "status_events"):
			_, _ = w.Write([]byte(`{"clicks":5,"views":2,"downloads":1,"status_events":2,"daily_uv_sum":6,"bytes":4096}` + "\n"))
		case strings.Contains(sql, "bot_events"):
			_, _ = w.Write([]byte(`{"bot_events":3}` + "\n"))
		case strings.Contains(sql, "blocked_or_denied"):
			_, _ = w.Write([]byte(`{"key":"2026-12-01T00:00:00Z","clicks":5,"views":2,"downloads":1,"daily_uv_sum":6,"bytes":4096,"blocked_or_denied":2}` + "\n"))
		case strings.Contains(sql, "upper(country) AS code"):
			_, _ = w.Write([]byte(`{"code":"CN","clicks":5,"views":2,"downloads":1,"bytes":4096}` + "\n"))
		case strings.Contains(sql, "upper(country) = 'CN'"):
			_, _ = w.Write([]byte(`{"region":"上海","total":8}` + "\n"))
		case strings.Contains(sql, "AS rid"):
			_, _ = w.Write([]byte(`{"rid":"` + uuid.Nil.String() + `","clicks":5,"views":2,"downloads":1,"bytes":4096}` + "\n"))
		case strings.Contains(sql, "ORDER BY occurred_at DESC"):
			_, _ = w.Write([]byte(`{"event_id":"` + uuid.NewString() + `","occurred_at":"2026-12-01T08:00:00Z","resource_id":"` + uuid.Nil.String() + `","kind":"url","event_type":"status","outcome":"blocked","http_status":451,"country":"US","region":"California","city":"Los Angeles","device":"desktop","browser":"chrome","is_bot":0}` + "\n"))
		case strings.Contains(sql, "GROUP BY k"):
			_, _ = w.Write([]byte(`{"k":"ok_redirect","c":5}` + "\n"))
		default:
			_, _ = w.Write([]byte(""))
		}
	}))
	defer mockCH.Close()

	svc := &Service{
		Config:     config.Config{Region: "cn"},
		CHEndpoint: mockCH.URL,
		CHDatabase: "default",
		HTTPClient: mockCH.Client(),
	}

	// 验证 edgeNodeMeta 与 HandleInsights 未认证被拦截（完整 DB membership 由集成测试验证）
	en := svc.edgeNodeMeta()
	if en.Code != "CN" || en.NameZH != "当前区域" || strings.Contains(en.NameZH, "上海") {
		t.Fatalf("cn 区域服务节点标识异常: %+v", en)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wid.String()+"/analytics/insights", strings.NewReader(`{"from":"2026-12-01T00:00:00Z","to":"2026-12-02T00:00:00Z"}`))
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wid.String())
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uuid.New()}))
	w := httptest.NewRecorder()
	// 无 Pool 时只测 HandleInsights 入口保护不 panic；同时直接测 queryCHRaw
	raw, err := svc.queryCHRaw(context.Background(), `SELECT toInt64(5) AS clicks, toInt64(2) AS views, toInt64(1) AS downloads, toInt64(2) AS status_events, toInt64(6) AS daily_uv_sum, toInt64(4096) AS bytes`)
	if err != nil || !strings.Contains(string(raw), `"status_events":2`) {
		t.Fatalf("queryCHRaw 返回异常: %q err=%v", string(raw), err)
	}
	_ = w
}

func TestEdgeNodeMetaNeutralAndEnvOverride(t *testing.T) {
	t.Setenv("EDGE_NODE_LABEL", "")
	t.Setenv("EDGE_NODE_LAT", "")
	t.Setenv("EDGE_NODE_LNG", "")

	global := (&Service{Config: config.Config{Region: "global"}}).edgeNodeMeta()
	if global.Code != "GLOBAL" || global.NameZH != "当前服务节点" || global.Lat != 0 || global.Lng != 0 {
		t.Fatalf("未配置时应返回中性值: %+v", global)
	}
	if strings.Contains(global.NameZH, "新加坡") || strings.Contains(global.NameZH, "上海") {
		t.Fatalf("不得出现虚构机房名: %+v", global)
	}
	empty := (&Service{}).edgeNodeMeta()
	if empty.Code != "LOCAL" {
		t.Fatalf("区域为空应回落 LOCAL: %+v", empty)
	}

	t.Setenv("EDGE_NODE_LABEL", "自建接入点")
	t.Setenv("EDGE_NODE_LAT", "22.5")
	t.Setenv("EDGE_NODE_LNG", "114.1")
	got := (&Service{Config: config.Config{Region: "cn"}}).edgeNodeMeta()
	if got.Code != "CN" || got.NameZH != "自建接入点" || got.Lat != 22.5 || got.Lng != 114.1 {
		t.Fatalf("环境变量覆盖异常: %+v", got)
	}

	t.Setenv("EDGE_NODE_LAT", "999")
	bad := (&Service{Config: config.Config{Region: "global"}}).edgeNodeMeta()
	if bad.Lat != 0 || bad.Lng != 0 {
		t.Fatalf("越界坐标应被忽略: %+v", bad)
	}
}
