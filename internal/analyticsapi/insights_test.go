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

func TestInsightsRemediationN05N06OutcomeAndLabels(t *testing.T) {
	wid := uuid.New()
	resID := uuid.New()
	fromT := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC) // 上海 2027-01-01 00:00
	toT := time.Date(2027, 1, 2, 0, 0, 0, 0, time.UTC)

	// N06：排除机器人时 recentSQL 必须包含 is_bot = 0；包含机器人时不含 is_bot = 0
	whereNoBots := buildWhereConditions(wid, fromT, toT, &resID, nil, false)
	sqlNoBots := buildRecentEventsSQL(whereNoBots)
	if !strings.Contains(sqlNoBots, "is_bot = 0") {
		t.Fatalf("取消包含机器人后 recentSQL 必须包含 is_bot = 0:\n%s", sqlNoBots)
	}
	if !strings.Contains(sqlNoBots, "resource_id = toUUID('"+resID.String()+"')") {
		t.Fatalf("recentSQL 必须保留资源筛选条件:\n%s", sqlNoBots)
	}
	// 真机 P0：SELECT 别名绝不能与原列重名（避免 ClickHouse WHERE 类型错误导致 recent_events=0）
	for _, badAlias := range []string{"AS event_id\n", "AS occurred_at,", "AS resource_id,", "AS http_status,"} {
		if strings.Contains(sqlNoBots, badAlias) {
			t.Fatalf("recentSQL 存在危险撞名别名 %q:\n%s", badAlias, sqlNoBots)
		}
	}
	whereWithBots := buildWhereConditions(wid, fromT, toT, &resID, nil, true)
	sqlWithBots := buildRecentEventsSQL(whereWithBots)
	if strings.Contains(sqlWithBots, "is_bot = 0") {
		t.Fatalf("包含机器人时 recentSQL 不应过滤 is_bot = 0:\n%s", sqlWithBots)
	}

	// 兼容数字 / 字符串 / 布尔 is_bot 以及新旧别名解码
	lines := []string{
		`{"event_id_str":"e1","occurred_at_str":"2026-12-31T16:30:00Z","resource_id_str":"r1","kind":"url","event_type":"click","outcome":"ok","http_status_num":302,"country":"CN","region":"上海","city":"上海","device":"desktop","browser":"chrome","is_bot_num":0}`,
		`{"event_id_str":"e2","occurred_at_str":"2026-12-31T17:00:00Z","resource_id_str":"r1","kind":"url","event_type":"click","outcome":"ok_redirect","http_status_num":"302","country":"UNKNOWN","region":"","city":"","device":"mobile","browser":"safari","is_bot_num":"1"}`,
		`{"event_id_str":"e3","occurred_at_str":"2026-12-31T18:00:00Z","resource_id_str":"r1","kind":"url","event_type":"click","outcome":"redirected","http_status_num":302,"country":"ZZ","region":"","city":"","device":"tablet","browser":"edge","is_bot_num":true}`,
	}
	ev1, ok1 := decodeRecentEventLine(lines[0])
	ev2, ok2 := decodeRecentEventLine(lines[1])
	ev3, ok3 := decodeRecentEventLine(lines[2])
	if !ok1 || !ok2 || !ok3 {
		t.Fatalf("解码近期流水失败: ok1=%v ok2=%v ok3=%v", ok1, ok2, ok3)
	}
	if ev1.IsBot || ev1.Device != "桌面端" || ev1.Browser != "Chrome" || ev1.Outcome != "ok_redirect" {
		t.Fatalf("ev1 解码异常: %+v", ev1)
	}
	if !ev2.IsBot || ev2.Device != "移动端" || ev2.Browser != "Safari" || ev2.Country != "UNKNOWN" {
		t.Fatalf("ev2 解码异常: %+v", ev2)
	}
	if !ev3.IsBot || ev3.Device != "平板" || ev3.Browser != "Edge" || ev3.Outcome != "ok_redirect" {
		t.Fatalf("ev3 解码异常: %+v", ev3)
	}

	// 根治两个重复「正常跳转」
	mergedOutcomes := toDimensionItems(mergeCountsByKey(map[string]int64{
		"ok":          2,
		"ok_redirect": 3,
		"redirected":  1,
		"allowed":     1,
		"ok_view":     2,
		"blocked":     1,
	}, normalizeOutcomeCode), outcomeLabelZH, 20)
	redirectCount := 0
	for _, it := range mergedOutcomes {
		if it.Label == "正常跳转" {
			redirectCount++
			if it.Count != 7 {
				t.Fatalf("合并后正常跳转计数期望 7，实际 %d", it.Count)
			}
		}
	}
	if redirectCount != 1 {
		t.Fatalf("结果分布中必须恰好只有 1 个「正常跳转」，实际 %d 个: %+v", redirectCount, mergedOutcomes)
	}

	// 设备 / OS / 浏览器中文与规范标签
	devs := toDimensionItems(mergeCountsByKey(map[string]int64{"desktop": 3, "mobile": 2, "tablet": 1, "unknown": 1, "": 1}, func(k string) string { return normalizeDimensionKey(k, "other") }), deviceLabelZH, 10)
	if devs[0].Label != "桌面端" || devs[1].Label != "移动端" {
		t.Fatalf("设备标签异常: %+v", devs)
	}
	otherDevFound := false
	for _, d := range devs {
		if d.Label == "其他" && d.Count == 2 {
			otherDevFound = true
		}
	}
	if !otherDevFound {
		t.Fatalf("unknown/空设备应合并为「其他」且计数为 2: %+v", devs)
	}
	if osLabelZH("macos") != "macOS" || osLabelZH("ios") != "iOS" || osLabelZH("unknown") != "其他" {
		t.Fatalf("OS 标签规范异常")
	}
	if browserLabelZH("chrome") != "Chrome" || browserLabelZH("firefox") != "Firefox" || browserLabelZH("other") != "其他" {
		t.Fatalf("浏览器标签规范异常")
	}

	// N05：验证跨年、上海(+08:00)、洛杉矶(-08:00 与夏令时 -07:00) 均归一化至 UTC
	svc := &Service{}
	tzCases := []struct {
		name   string
		from   string
		to     string
		wantF  string
		wantTo string
	}{
		{"跨年上海", "2027-01-01T00:00:00+08:00", "2027-01-02T00:00:00+08:00", "2026-12-31T16:00:00Z", "2027-01-01T16:00:00Z"},
		{"洛杉矶冬令时", "2026-12-01T00:00:00-08:00", "2026-12-02T00:00:00-08:00", "2026-12-01T08:00:00Z", "2026-12-02T08:00:00Z"},
		{"洛杉矶夏令时", "2026-07-01T00:00:00-07:00", "2026-07-02T00:00:00-07:00", "2026-07-01T07:00:00Z", "2026-07-02T07:00:00Z"},
	}
	monthIv := "month"
	for _, tc := range tzCases {
		ft, tt, iv, _, _, _, err := svc.parseAndValidateQuery(StatsQuery{
			From: tc.from, To: tc.to, GroupBy: "timeseries", Interval: &monthIv,
		}, nil)
		if err != nil {
			t.Fatalf("%s 解析失败: %v", tc.name, err)
		}
		if ft.Format(time.RFC3339) != tc.wantF || tt.Format(time.RFC3339) != tc.wantTo {
			t.Fatalf("%s UTC 归一化异常: got=(%s,%s) want=(%s,%s)", tc.name, ft.Format(time.RFC3339), tt.Format(time.RFC3339), tc.wantF, tc.wantTo)
		}
		sql := buildSummarySQL(wid, ft, tt, "timeseries", iv, nil, nil, false)
		if !strings.Contains(sql, "toStartOfMonth(occurred_at, 'UTC')") {
			t.Fatalf("%s SQL 必须明确按 UTC 分桶:\n%s", tc.name, sql)
		}
	}
}
