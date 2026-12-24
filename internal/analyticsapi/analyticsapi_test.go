package analyticsapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestGeoPrivacyAndSummarySQL(t *testing.T) {
	in := []Bucket{
		{Key: "CN", Clicks: 15, Views: 0, Downloads: 0, DailyUVSum: 10},
		{Key: "US", Clicks: 5, Views: 0, Downloads: 0, DailyUVSum: 4},
		{Key: "JP", Clicks: 3, Views: 1, Downloads: 0, DailyUVSum: 2},
	}
	out := applyGeoPrivacyThreshold("country", in)
	if len(out) != 2 || out[0].Key != "CN" || out[1].Key != "其他" || out[1].Clicks != 8 || out[1].Views != 1 {
		t.Fatalf("地域隐私合并结果不符: %+v", out)
	}

	wid := uuid.MustParse("01a2a900-0000-7000-8000-000000000001")
	sql := buildSummarySQL(wid, time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC), "timeseries", "day", nil, nil, false)
	if !strings.Contains(sql, "analytics_events FINAL") || !strings.Contains(sql, wid.String()) || !strings.Contains(sql, "is_bot = 0") || !strings.Contains(sql, "purge_at > now()") || !strings.Contains(sql, "toFixedString('', 32)") {
		t.Fatalf("SQL 缺少关键安全/去重条件:\n%s", sql)
	}
}

func TestQueryClickHouseJSONEachRowParsing(t *testing.T) {
	var gotDB, gotQuote string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotDB = r.URL.Query().Get("database")
		gotQuote = r.URL.Query().Get("output_format_json_quote_64bit_integers")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(
			`{"key":"2026-12-24T00:00:00Z","clicks":2,"views":1,"downloads":0,"daily_uv_sum":2,"bytes":0}` + "\n" +
				`{"key":"2026-12-25T00:00:00Z","clicks":"3","views":"0","downloads":"1","daily_uv_sum":"2","bytes":"4096"}` + "\n",
		))
	}))
	defer srv.Close()

	svc := &Service{
		CHEndpoint: srv.URL,
		CHDatabase: "linketic_analytics_dev",
		HTTPClient: srv.Client(),
	}
	rows, err := svc.queryClickHouse(context.Background(), "SELECT 1")
	if err != nil {
		t.Fatalf("queryClickHouse 失败: %v", err)
	}
	if gotDB != "linketic_analytics_dev" || gotQuote != "0" {
		t.Fatalf("查询参数不符合预期: database=%q quote=%q", gotDB, gotQuote)
	}
	if len(rows) != 2 {
		t.Fatalf("返回行数不符: %d", len(rows))
	}
	if rows[0].Clicks != 2 || rows[0].Views != 1 || rows[0].DailyUVSum != 2 {
		t.Fatalf("第 1 行解析错误: %+v", rows[0])
	}
	if rows[1].Clicks != 3 || rows[1].Downloads != 1 || rows[1].DailyUVSum != 2 || rows[1].Bytes != 4096 {
		t.Fatalf("第 2 行（引号 64 位整数）解析错误: %+v", rows[1])
	}
}
