package analyticsapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/jsonx"
)

// InsightsQuery 定义全景统计查询请求体。
type InsightsQuery struct {
	From        string  `json:"from"`
	To          string  `json:"to"`
	Interval    *string `json:"interval,omitempty"`
	ResourceID  *string `json:"resource_id,omitempty"`
	DomainID    *string `json:"domain_id,omitempty"`
	IncludeBots *bool   `json:"include_bots,omitempty"`
	TimeZone    *string `json:"time_zone,omitempty"`
}

// InsightsEdgeNode 描述当前查询服务对应的边缘接入节点参考信息。
type InsightsEdgeNode struct {
	Code   string  `json:"code"`
	NameZH string  `json:"name_zh"`
	Lat    float64 `json:"lat"`
	Lng    float64 `json:"lng"`
}

// InsightsTotals 为全景概览核心汇总指标。
type InsightsTotals struct {
	Clicks       int64   `json:"clicks"`
	Views        int64   `json:"views"`
	Downloads    int64   `json:"downloads"`
	Total        int64   `json:"total"`
	DailyUVSum   int64   `json:"daily_uv_sum"`
	Bytes        int64   `json:"bytes"`
	StatusEvents int64   `json:"status_events"`
	BotEvents    int64   `json:"bot_events"`
	SuccessRate  float64 `json:"success_rate"` // 0..100
}

// InsightsSeriesPoint 为时间序列点（含被拦截/拒绝状态计数）。
type InsightsSeriesPoint struct {
	Key             string `json:"key"`
	Clicks          int64  `json:"clicks"`
	Views           int64  `json:"views"`
	Downloads       int64  `json:"downloads"`
	DailyUVSum      int64  `json:"daily_uv_sum"`
	Bytes           int64  `json:"bytes"`
	BlockedOrDenied int64  `json:"blocked_or_denied"`
}

// InsightsCountry 为国家级聚合（1 次访问即可点亮地球仪）。
type InsightsCountry struct {
	Code          string  `json:"code"`
	NameZH        string  `json:"name_zh"`
	Lat           float64 `json:"lat"`
	Lng           float64 `json:"lng"`
	LocationKnown bool    `json:"location_known"`
	Clicks        int64   `json:"clicks"`
	Views         int64   `json:"views"`
	Downloads     int64   `json:"downloads"`
	Total         int64   `json:"total"`
	Bytes         int64   `json:"bytes"`
	Share         float64 `json:"share"` // 0..100
}

// InsightsProvince 为中国省份聚合。
type InsightsProvince struct {
	Code   string  `json:"code"`
	NameZH string  `json:"name_zh"`
	Lat    float64 `json:"lat"`
	Lng    float64 `json:"lng"`
	Total  int64   `json:"total"`
	Share  float64 `json:"share"`
}

// InsightsDimensionItem 为设备/OS/浏览器/来源/UTM/状态分布通用项。
type InsightsDimensionItem struct {
	Key   string  `json:"key"`
	Label string  `json:"label"`
	Count int64   `json:"count"`
	Share float64 `json:"share"`
}

// InsightsTopResource 为 Top 资源项（反查 PG 补齐真实标题、slug 与 kind）。
type InsightsTopResource struct {
	ResourceID string `json:"resource_id"`
	Title      string `json:"title"`
	Slug       string `json:"slug"`
	Kind       string `json:"kind"`
	Clicks     int64  `json:"clicks"`
	Views      int64  `json:"views"`
	Downloads  int64  `json:"downloads"`
	Total      int64  `json:"total"`
	Bytes      int64  `json:"bytes"`
}

// InsightsRecentEvent 为最近 25 条脱敏访问动态流（绝无完整 IP/URL/原始 UA）。
type InsightsRecentEvent struct {
	EventID    string `json:"event_id"`
	OccurredAt string `json:"occurred_at"`
	ResourceID string `json:"resource_id"`
	Title      string `json:"title"`
	Slug       string `json:"slug"`
	Kind       string `json:"kind"`
	EventType  string `json:"event_type"`
	Outcome    string `json:"outcome"`
	HTTPStatus int    `json:"http_status"`
	Country    string `json:"country"`
	CountryZH  string `json:"country_zh"`
	Region     string `json:"region"`
	City       string `json:"city"`
	Device     string `json:"device"`
	Browser    string `json:"browser"`
	IsBot      bool   `json:"is_bot"`
}

// InsightsRouteBranchItem 描述智能分流分支分布项（route_kind + variant，低样本 <5 合并至「其他」）。
type InsightsRouteBranchItem struct {
	RouteKind string  `json:"route_kind"`
	Variant   string  `json:"variant"`
	Label     string  `json:"label"`
	Count     int64   `json:"count"`
	Share     float64 `json:"share"`
}

// InsightsConversionCurrencyTotal 按币种聚合转化金额。
type InsightsConversionCurrencyTotal struct {
	Currency   string `json:"currency"`
	ValueMinor int64  `json:"value_minor"`
	Count      int64  `json:"count"`
}

// InsightsConversionEventItem 按事件名聚合真实回传转化。
type InsightsConversionEventItem struct {
	EventName string `json:"event_name"`
	Count     int64  `json:"count"`
}

// InsightsConversionSummary 为全景报表内嵌的转化归因汇总（无回传严禁伪造）。
type InsightsConversionSummary struct {
	HasData         bool                              `json:"has_data"`
	TotalCount      int64                             `json:"total_count"`
	UniqueClicks    int64                             `json:"unique_clicks"`
	LowSampleMerged bool                              `json:"low_sample_merged"`
	ByCurrency      []InsightsConversionCurrencyTotal `json:"by_currency"`
	ByEvent         []InsightsConversionEventItem     `json:"by_event"`
	ByRoute         []InsightsRouteBranchItem         `json:"by_route"`
}

// InsightsResponse 为 POST /api/v1/workspaces/{wid}/analytics/insights 的完整响应。
type InsightsResponse struct {
	AsOf              string                     `json:"as_of"`
	TimeZone          string                     `json:"time_zone"`
	EdgeNode          InsightsEdgeNode           `json:"edge_node"`
	Totals            InsightsTotals             `json:"totals"`
	Timeseries        []InsightsSeriesPoint      `json:"timeseries"`
	Countries         []InsightsCountry          `json:"countries"`
	CNProvinces       []InsightsProvince         `json:"cn_provinces"`
	Cities            []Bucket                   `json:"cities"`
	Outcomes          []InsightsDimensionItem    `json:"outcomes"`
	Devices           []InsightsDimensionItem    `json:"devices"`
	OSes              []InsightsDimensionItem    `json:"oses"`
	Browsers          []InsightsDimensionItem    `json:"browsers"`
	Referers          []InsightsDimensionItem    `json:"referers"`
	UTMSources        []InsightsDimensionItem    `json:"utm_sources"`
	RouteBreakdown    []InsightsRouteBranchItem  `json:"route_breakdown"`
	LowSampleMerged   bool                       `json:"low_sample_merged"`
	ConversionSummary *InsightsConversionSummary `json:"conversion_summary,omitempty"`
	TopResources      []InsightsTopResource      `json:"top_resources"`
	RecentEvents      []InsightsRecentEvent      `json:"recent_events"`
}

// edgeNodeMeta 返回当前服务节点信息。
// 优先读取可选环境变量 EDGE_NODE_LABEL / EDGE_NODE_LAT / EDGE_NODE_LNG；
// 未配置时仅按部署区域给出中性标注，不虚构任何具体城市或机房名称。
func (s *Service) edgeNodeMeta() InsightsEdgeNode {
	region := strings.TrimSpace(s.Config.Region)
	code := strings.ToUpper(region)
	if code == "" {
		code = "LOCAL"
	}
	node := InsightsEdgeNode{Code: code, NameZH: "当前服务节点"}
	if strings.EqualFold(region, "cn") {
		// 未配置坐标时使用中国大陆地理中心作为区域参考点，仅用于地图落点。
		node.NameZH = "当前区域"
		node.Lat, node.Lng = 35.8617, 104.1954
	}
	if label := strings.TrimSpace(os.Getenv("EDGE_NODE_LABEL")); label != "" {
		node.NameZH = label
	}
	lat, latErr := strconv.ParseFloat(strings.TrimSpace(os.Getenv("EDGE_NODE_LAT")), 64)
	lng, lngErr := strconv.ParseFloat(strings.TrimSpace(os.Getenv("EDGE_NODE_LNG")), 64)
	if latErr == nil && lngErr == nil && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 {
		node.Lat, node.Lng = lat, lng
	}
	return node
}

func (s *Service) queryCHRaw(ctx context.Context, sqlQuery string) ([]byte, error) {
	if s.CHEndpoint == "" {
		return nil, errors.New("clickhouse_not_configured")
	}
	u, err := url.Parse(s.CHEndpoint + "/")
	if err != nil {
		return nil, err
	}
	q := u.Query()
	if s.CHDatabase != "" {
		q.Set("database", s.CHDatabase)
	}
	q.Set("output_format_json_quote_64bit_integers", "0")
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), strings.NewReader(sqlQuery))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	if s.CHUser != "" {
		req.SetBasicAuth(s.CHUser, s.CHPassword)
	}
	resp, err := s.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("clickhouse_status_%d", resp.StatusCode)
	}
	return body, nil
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func normalizeOutcomeCode(code string) string {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "", "ok", "ok_redirect", "redirected", "allowed":
		return "ok_redirect"
	case "ok_view", "viewed":
		return "ok_view"
	case "ok_download", "downloaded":
		return "ok_download"
	default:
		return strings.ToLower(strings.TrimSpace(code))
	}
}

func outcomeLabelZH(code string) string {
	switch normalizeOutcomeCode(code) {
	case "ok_redirect":
		return "正常跳转"
	case "ok_view":
		return "正常浏览"
	case "ok_download":
		return "正常下载"
	case "password_required":
		return "需访问密码"
	case "confirm_required":
		return "限次确认页"
	case "paused":
		return "已暂停"
	case "expired":
		return "已过期"
	case "scheduled":
		return "未生效"
	case "exhausted":
		return "已耗尽/已焚"
	case "blocked":
		return "风控拦截"
	case "not_found":
		return "不存在"
	default:
		norm := strings.TrimSpace(code)
		if norm == "" {
			return "其他"
		}
		return norm
	}
}

func normalizeDimensionKey(code string, fallback string) string {
	norm := strings.ToLower(strings.TrimSpace(code))
	if norm == "" || norm == "unknown" || norm == "other" {
		return fallback
	}
	return norm
}

func deviceLabelZH(code string) string {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "desktop":
		return "桌面端"
	case "mobile":
		return "移动端"
	case "tablet":
		return "平板"
	case "bot":
		return "机器人"
	case "", "unknown", "other":
		return "其他"
	default:
		return code
	}
}

func osLabelZH(code string) string {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "windows":
		return "Windows"
	case "macos":
		return "macOS"
	case "linux":
		return "Linux"
	case "ios":
		return "iOS"
	case "android":
		return "Android"
	case "chromeos":
		return "ChromeOS"
	case "", "unknown", "other":
		return "其他"
	default:
		return code
	}
}

func browserLabelZH(code string) string {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "chrome":
		return "Chrome"
	case "edge":
		return "Edge"
	case "safari":
		return "Safari"
	case "firefox":
		return "Firefox"
	case "opera":
		return "Opera"
	case "wechat":
		return "微信内置"
	case "", "unknown", "other":
		return "其他"
	default:
		return code
	}
}

func mergeCountsByKey(raw map[string]int64, normFn func(string) string) map[string]int64 {
	out := make(map[string]int64, len(raw))
	for k, v := range raw {
		if v <= 0 {
			continue
		}
		nk := normFn(k)
		out[nk] += v
	}
	return out
}

func parseCHBool(raw json.RawMessage) bool {
	s := strings.TrimSpace(string(raw))
	switch s {
	case "1", "true", `"1"`, `"true"`, `"TRUE"`:
		return true
	default:
		return false
	}
}

func buildRecentEventsSQL(where string) string {
	// 严禁让 SELECT 别名与原表列重名（如 occurred_at / resource_id / http_status / event_id），
	// 否则 ClickHouse 在解析 WHERE/ORDER BY 时可能把原列替换为格式化后的 String 导致查询报错返回 0 行。
	return fmt.Sprintf(`
SELECT
    toString(event_id) AS event_id_str,
    formatDateTime(occurred_at, '%%Y-%%m-%%dT%%H:%%i:%%sZ', 'UTC') AS occurred_at_str,
    toString(resource_id) AS resource_id_str,
    kind,
    event_type,
    outcome,
    toInt64(http_status) AS http_status_num,
    country,
    region,
    city,
    device,
    browser,
    toUInt8(is_bot) AS is_bot_num
FROM analytics_events FINAL
WHERE %s
ORDER BY occurred_at DESC
LIMIT 25
FORMAT JSONEachRow`, where)
}

func decodeRecentEventLine(line string) (InsightsRecentEvent, bool) {
	var r struct {
		EventID    string          `json:"event_id_str"`
		OccurredAt string          `json:"occurred_at_str"`
		ResourceID string          `json:"resource_id_str"`
		Kind       string          `json:"kind"`
		EventType  string          `json:"event_type"`
		Outcome    string          `json:"outcome"`
		HTTPStatus json.Number     `json:"http_status_num"`
		Country    string          `json:"country"`
		Region     string          `json:"region"`
		City       string          `json:"city"`
		Device     string          `json:"device"`
		Browser    string          `json:"browser"`
		IsBot      json.RawMessage `json:"is_bot_num"`
		// 兼容旧测试/查询列名
		LegacyEventID    string          `json:"event_id"`
		LegacyOccurredAt string          `json:"occurred_at"`
		LegacyResourceID string          `json:"resource_id"`
		LegacyHTTPStatus json.Number     `json:"http_status"`
		LegacyIsBot      json.RawMessage `json:"is_bot"`
	}
	if err := json.Unmarshal([]byte(line), &r); err != nil {
		return InsightsRecentEvent{}, false
	}
	eventID := r.EventID
	if eventID == "" {
		eventID = r.LegacyEventID
	}
	occAt := r.OccurredAt
	if occAt == "" {
		occAt = r.LegacyOccurredAt
	}
	resID := r.ResourceID
	if resID == "" {
		resID = r.LegacyResourceID
	}
	httpNum := r.HTTPStatus
	if httpNum == "" {
		httpNum = r.LegacyHTTPStatus
	}
	st, _ := parseCHInt64(httpNum)
	isBotRaw := r.IsBot
	if len(isBotRaw) == 0 {
		isBotRaw = r.LegacyIsBot
	}
	cInfo := analytics.LookupCountry(r.Country)
	return InsightsRecentEvent{
		EventID:    eventID,
		OccurredAt: occAt,
		ResourceID: resID,
		Kind:       r.Kind,
		EventType:  r.EventType,
		Outcome:    normalizeOutcomeCode(r.Outcome),
		HTTPStatus: int(st),
		Country:    cInfo.Code,
		CountryZH:  cInfo.NameZH,
		Region:     r.Region,
		City:       r.City,
		Device:     deviceLabelZH(r.Device),
		Browser:    browserLabelZH(r.Browser),
		IsBot:      parseCHBool(isBotRaw),
	}, true
}

func buildWhereConditions(wid uuid.UUID, fromT, toT time.Time, resID, domID *uuid.UUID, includeBots bool) string {
	conds := []string{
		fmt.Sprintf("workspace_id = toUUID('%s')", wid.String()),
		fmt.Sprintf("occurred_at >= toDateTime64('%s', 3, 'UTC')", chTime(fromT)),
		fmt.Sprintf("occurred_at < toDateTime64('%s', 3, 'UTC')", chTime(toT)),
		"purge_at > now()",
		"is_test = 0",
	}
	if !includeBots {
		conds = append(conds, "is_bot = 0")
	}
	if resID != nil {
		conds = append(conds, fmt.Sprintf("resource_id = toUUID('%s')", resID.String()))
	}
	if domID != nil {
		conds = append(conds, fmt.Sprintf("domain_id = toUUID('%s')", domID.String()))
	}
	return strings.Join(conds, " AND ")
}

type resMetaPG struct {
	Title string
	Slug  string
	Kind  string
}

func (s *Service) lookupResourceMeta(ctx context.Context, wid uuid.UUID, ids []string) map[string]resMetaPG {
	out := make(map[string]resMetaPG, len(ids))
	if s.Pool == nil || len(ids) == 0 {
		return out
	}
	uuids := make([]uuid.UUID, 0, len(ids))
	for _, raw := range ids {
		if idVal, err := uuid.Parse(raw); err == nil {
			uuids = append(uuids, idVal)
		}
	}
	if len(uuids) == 0 {
		return out
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT r.id, COALESCE(r.title, ''), r.kind, COALESCE(a.slug, '')
		FROM resources r
		LEFT JOIN addresses a ON a.resource_id = r.id AND a.status = 'primary'
		WHERE r.workspace_id = $1 AND r.id = ANY($2)
	`, wid, uuids)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var rid uuid.UUID
		var title, kind, slug string
		if rows.Scan(&rid, &title, &kind, &slug) == nil {
			if strings.TrimSpace(title) == "" {
				if slug != "" {
					title = "/" + slug
				} else {
					title = rid.String()[:8]
				}
			}
			out[rid.String()] = resMetaPG{Title: title, Slug: slug, Kind: kind}
		}
	}
	return out
}

func toDimensionItems(counts map[string]int64, labelFn func(string) string, limit int) []InsightsDimensionItem {
	type kv struct {
		k string
		v int64
	}
	list := make([]kv, 0, len(counts))
	var sum int64
	for k, v := range counts {
		if v <= 0 {
			continue
		}
		list = append(list, kv{k: k, v: v})
		sum += v
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].v != list[j].v {
			return list[i].v > list[j].v
		}
		return list[i].k < list[j].k
	})
	if limit > 0 && len(list) > limit {
		list = list[:limit]
	}
	out := make([]InsightsDimensionItem, 0, len(list))
	for _, it := range list {
		label := it.k
		if labelFn != nil {
			label = labelFn(it.k)
		}
		share := 0.0
		if sum > 0 {
			share = round1(float64(it.v) * 100 / float64(sum))
		}
		out = append(out, InsightsDimensionItem{Key: it.k, Label: label, Count: it.v, Share: share})
	}
	return out
}

// HandleInsights 处理 POST /api/v1/workspaces/{wid}/analytics/insights。
func (s *Service) HandleInsights(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, daysLimit, _, err := s.membershipAndPlan(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var raw InsightsQuery
	if err := jsonx.DecodeStrict(r.Body, &raw); err != nil {
		httpapi.WriteBadRequest(w, r, "全景统计参数无效："+err.Error(), nil)
		return
	}
	sq := StatsQuery{
		From:        raw.From,
		To:          raw.To,
		GroupBy:     "timeseries",
		Interval:    raw.Interval,
		ResourceID:  raw.ResourceID,
		DomainID:    raw.DomainID,
		IncludeBots: raw.IncludeBots,
		TimeZone:    raw.TimeZone,
	}
	fromT, toT, interval, resID, domID, includeBots, err := s.parseAndValidateQuery(sq, daysLimit)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	ctx := r.Context()
	where := buildWhereConditions(wid, fromT, toT, resID, domID, includeBots)
	whereWithBots := buildWhereConditions(wid, fromT, toT, resID, domID, true)

	// 1. 汇总（包含 bot_events 与 status_events）
	totalsSQL := fmt.Sprintf(`
SELECT
    toInt64(countIf(event_type IN ('click','bio_click'))) AS clicks,
    toInt64(countIf(event_type = 'view')) AS views,
    toInt64(countIf(event_type = 'download')) AS downloads,
    toInt64(countIf(event_type = 'status')) AS status_events,
    toInt64(uniqExactIf(visitor_day, visitor_day != toFixedString('', 32) AND event_type != 'status')) AS daily_uv_sum,
    toInt64(sum(served_bytes)) AS bytes
FROM analytics_events FINAL
WHERE %s
FORMAT JSONEachRow`, where)
	totalsRaw, err := s.queryCHRaw(ctx, totalsSQL)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "analytics_delayed",
			"统计数据暂不可用", "分析服务暂时延迟或不可达（temporarily_unavailable），不影响正常短链访问，请稍后重试。", nil)
		return
	}
	var totals InsightsTotals
	if line := strings.TrimSpace(string(totalsRaw)); line != "" {
		var tr struct {
			Clicks       json.Number `json:"clicks"`
			Views        json.Number `json:"views"`
			Downloads    json.Number `json:"downloads"`
			StatusEvents json.Number `json:"status_events"`
			DailyUVSum   json.Number `json:"daily_uv_sum"`
			Bytes        json.Number `json:"bytes"`
		}
		if json.Unmarshal([]byte(line), &tr) == nil {
			totals.Clicks, _ = parseCHInt64(tr.Clicks)
			totals.Views, _ = parseCHInt64(tr.Views)
			totals.Downloads, _ = parseCHInt64(tr.Downloads)
			totals.StatusEvents, _ = parseCHInt64(tr.StatusEvents)
			totals.DailyUVSum, _ = parseCHInt64(tr.DailyUVSum)
			totals.Bytes, _ = parseCHInt64(tr.Bytes)
		}
	}
	totals.Total = totals.Clicks + totals.Views + totals.Downloads
	if denom := totals.Total + totals.StatusEvents; denom > 0 {
		totals.SuccessRate = round1(float64(totals.Total) * 100 / float64(denom))
	} else {
		totals.SuccessRate = 100
	}
	if botRaw, bErr := s.queryCHRaw(ctx, fmt.Sprintf(`SELECT toInt64(countIf(is_bot = 1)) AS bot_events FROM analytics_events FINAL WHERE %s FORMAT JSONEachRow`, whereWithBots)); bErr == nil {
		var br struct {
			BotEvents json.Number `json:"bot_events"`
		}
		if json.Unmarshal([]byte(strings.TrimSpace(string(botRaw))), &br) == nil {
			totals.BotEvents, _ = parseCHInt64(br.BotEvents)
		}
	}

	// 2. 时间序列
	var tsKeyExpr string
	switch interval {
	case "hour":
		tsKeyExpr = "formatDateTime(toStartOfHour(occurred_at, 'UTC'), '%Y-%m-%dT%H:00:00Z')"
	case "month":
		tsKeyExpr = "formatDateTime(toStartOfMonth(occurred_at, 'UTC'), '%Y-%m-01T00:00:00Z')"
	default:
		tsKeyExpr = "formatDateTime(toStartOfDay(occurred_at, 'UTC'), '%Y-%m-%dT00:00:00Z')"
	}
	tsSQL := fmt.Sprintf(`
SELECT
    k AS key,
    toInt64(sum(c)) AS clicks,
    toInt64(sum(v)) AS views,
    toInt64(sum(d)) AS downloads,
    toInt64(sum(uv)) AS daily_uv_sum,
    toInt64(sum(b)) AS bytes,
    toInt64(sum(blk)) AS blocked_or_denied
FROM (
    SELECT
        %s AS k,
        toDate(occurred_at, 'UTC') AS utc_day,
        countIf(event_type IN ('click','bio_click')) AS c,
        countIf(event_type = 'view') AS v,
        countIf(event_type = 'download') AS d,
        uniqExactIf(visitor_day, visitor_day != toFixedString('', 32) AND event_type != 'status') AS uv,
        sum(served_bytes) AS b,
        countIf(event_type = 'status') AS blk
    FROM analytics_events FINAL
    WHERE %s
    GROUP BY k, utc_day
)
GROUP BY k
ORDER BY k ASC
LIMIT 1000
FORMAT JSONEachRow`, tsKeyExpr, where)
	timeseries := make([]InsightsSeriesPoint, 0)
	if rawTS, err := s.queryCHRaw(ctx, tsSQL); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(rawTS)), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			var r struct {
				Key       string      `json:"key"`
				Clicks    json.Number `json:"clicks"`
				Views     json.Number `json:"views"`
				Downloads json.Number `json:"downloads"`
				UV        json.Number `json:"daily_uv_sum"`
				Bytes     json.Number `json:"bytes"`
				Blocked   json.Number `json:"blocked_or_denied"`
			}
			if json.Unmarshal([]byte(line), &r) == nil {
				var pt InsightsSeriesPoint
				pt.Key = r.Key
				pt.Clicks, _ = parseCHInt64(r.Clicks)
				pt.Views, _ = parseCHInt64(r.Views)
				pt.Downloads, _ = parseCHInt64(r.Downloads)
				pt.DailyUVSum, _ = parseCHInt64(r.UV)
				pt.Bytes, _ = parseCHInt64(r.Bytes)
				pt.BlockedOrDenied, _ = parseCHInt64(r.Blocked)
				timeseries = append(timeseries, pt)
			}
		}
	}

	// 3. 国家级（1 次即可点亮地球仪，不合并「其他」）
	countries := make([]InsightsCountry, 0)
	countrySQL := fmt.Sprintf(`
SELECT
    if(country = '', 'UNKNOWN', upper(country)) AS code,
    toInt64(countIf(event_type IN ('click','bio_click'))) AS clicks,
    toInt64(countIf(event_type = 'view')) AS views,
    toInt64(countIf(event_type = 'download')) AS downloads,
    toInt64(sum(served_bytes)) AS bytes
FROM analytics_events FINAL
WHERE %s AND event_type != 'status'
GROUP BY code
ORDER BY (clicks + views + downloads) DESC
LIMIT 120
FORMAT JSONEachRow`, where)
	var countryTotal int64
	if rawC, err := s.queryCHRaw(ctx, countrySQL); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(rawC)), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			var r struct {
				Code      string      `json:"code"`
				Clicks    json.Number `json:"clicks"`
				Views     json.Number `json:"views"`
				Downloads json.Number `json:"downloads"`
				Bytes     json.Number `json:"bytes"`
			}
			if json.Unmarshal([]byte(line), &r) == nil {
				cVal, _ := parseCHInt64(r.Clicks)
				vVal, _ := parseCHInt64(r.Views)
				dVal, _ := parseCHInt64(r.Downloads)
				bVal, _ := parseCHInt64(r.Bytes)
				tot := cVal + vVal + dVal
				if tot <= 0 {
					continue
				}
				info := analytics.LookupCountry(r.Code)
				countries = append(countries, InsightsCountry{
					Code:          info.Code,
					NameZH:        info.NameZH,
					Lat:           info.Lat,
					Lng:           info.Lng,
					LocationKnown: info.LocationKnown,
					Clicks:        cVal,
					Views:         vVal,
					Downloads:     dVal,
					Total:         tot,
					Bytes:         bVal,
				})
				countryTotal += tot
			}
		}
	}
	for i := range countries {
		if countryTotal > 0 {
			countries[i].Share = round1(float64(countries[i].Total) * 100 / float64(countryTotal))
		}
	}

	// 4. 中国省份
	cnProvinces := make([]InsightsProvince, 0)
	provSQL := fmt.Sprintf(`
SELECT
    region,
    toInt64(count()) AS total
FROM analytics_events FINAL
WHERE %s AND event_type != 'status' AND upper(country) = 'CN' AND region != '' AND region != 'unknown'
GROUP BY region
ORDER BY total DESC
LIMIT 40
FORMAT JSONEachRow`, where)
	var provSum int64
	provAgg := make(map[string]int64)
	if rawP, err := s.queryCHRaw(ctx, provSQL); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(rawP)), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			var r struct {
				Region string      `json:"region"`
				Total  json.Number `json:"total"`
			}
			if json.Unmarshal([]byte(line), &r) == nil {
				n, _ := parseCHInt64(r.Total)
				if n <= 0 {
					continue
				}
				norm := analytics.NormalizeCNProvince(r.Region)
				if norm == "" {
					continue
				}
				provAgg[norm] += n
				provSum += n
			}
		}
	}
	for name, cnt := range provAgg {
		pInfo, ok := analytics.CNProvinceDirectory[name]
		if !ok {
			pInfo = analytics.ProvinceInfo{Code: name, NameZH: name}
		}
		share := 0.0
		if provSum > 0 {
			share = round1(float64(cnt) * 100 / float64(provSum))
		}
		cnProvinces = append(cnProvinces, InsightsProvince{
			Code:   pInfo.Code,
			NameZH: pInfo.NameZH,
			Lat:    pInfo.Lat,
			Lng:    pInfo.Lng,
			Total:  cnt,
			Share:  share,
		})
	}
	sort.Slice(cnProvinces, func(i, j int) bool {
		if cnProvinces[i].Total != cnProvinces[j].Total {
			return cnProvinces[i].Total > cnProvinces[j].Total
		}
		return cnProvinces[i].NameZH < cnProvinces[j].NameZH
	})

	// 5. 城市级（严格保留 <10 合并为「其他」隐私阈值）
	cityBuckets, _ := s.queryClickHouse(ctx, buildSummarySQL(wid, fromT, toT, "city", interval, resID, domID, includeBots))
	cities := applyGeoPrivacyThreshold("city", cityBuckets)

	// 6. 分布维度 helper
	queryCountMap := func(expr, extraCond string) map[string]int64 {
		m := map[string]int64{}
		sqlStr := fmt.Sprintf(`
SELECT %s AS k, toInt64(count()) AS c
FROM analytics_events FINAL
WHERE %s %s
GROUP BY k
ORDER BY c DESC
LIMIT 30
FORMAT JSONEachRow`, expr, where, extraCond)
		if rawB, err := s.queryCHRaw(ctx, sqlStr); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(string(rawB)), "\n") {
				line = strings.TrimSpace(line)
				if line == "" {
					continue
				}
				var r struct {
					K string      `json:"k"`
					C json.Number `json:"c"`
				}
				if json.Unmarshal([]byte(line), &r) == nil {
					cnt, _ := parseCHInt64(r.C)
					m[r.K] += cnt
				}
			}
		}
		return m
	}

	outcomes := toDimensionItems(mergeCountsByKey(queryCountMap("if(outcome = '', 'ok', outcome)", ""), normalizeOutcomeCode), outcomeLabelZH, 20)
	devices := toDimensionItems(mergeCountsByKey(queryCountMap("if(device = '', 'unknown', device)", "AND event_type != 'status'"), func(k string) string { return normalizeDimensionKey(k, "other") }), deviceLabelZH, 10)
	oses := toDimensionItems(mergeCountsByKey(queryCountMap("if(os = '', 'other', os)", "AND event_type != 'status'"), func(k string) string { return normalizeDimensionKey(k, "other") }), osLabelZH, 10)
	browsers := toDimensionItems(mergeCountsByKey(queryCountMap("if(browser = '', 'other', browser)", "AND event_type != 'status'"), func(k string) string { return normalizeDimensionKey(k, "other") }), browserLabelZH, 10)
	referers := toDimensionItems(queryCountMap("if(referer_host = '', '直接访问', referer_host)", "AND event_type != 'status'"), nil, 15)
	utmSources := toDimensionItems(queryCountMap("if(utm_source = '', '无', utm_source)", "AND event_type != 'status'"), nil, 15)

	// 6.5 智能分流分支分布（route_kind + variant，低样本 <5 合并至「其他」R08）
	routeBreakdown, lowSampleMerged := s.queryRouteBreakdown(ctx, where)
	// 6.6 真实转化归因汇总（读取 PG conversion_events，无回传返回 has_data=false R09）
	convSummary := s.queryInsightsConversions(ctx, wid, fromT, toT, resID)

	// 7. Top 资源（反查 PG 真实标题/slug/kind）
	topResources := make([]InsightsTopResource, 0)
	topResSQL := fmt.Sprintf(`
SELECT
    toString(resource_id) AS rid,
    toInt64(countIf(event_type IN ('click','bio_click'))) AS clicks,
    toInt64(countIf(event_type = 'view')) AS views,
    toInt64(countIf(event_type = 'download')) AS downloads,
    toInt64(sum(served_bytes)) AS bytes
FROM analytics_events FINAL
WHERE %s AND event_type != 'status'
GROUP BY rid
ORDER BY (clicks + views + downloads) DESC
LIMIT 15
FORMAT JSONEachRow`, where)
	topIDs := make([]string, 0)
	if rawR, err := s.queryCHRaw(ctx, topResSQL); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(rawR)), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			var r struct {
				RID       string      `json:"rid"`
				Clicks    json.Number `json:"clicks"`
				Views     json.Number `json:"views"`
				Downloads json.Number `json:"downloads"`
				Bytes     json.Number `json:"bytes"`
			}
			if json.Unmarshal([]byte(line), &r) == nil {
				cVal, _ := parseCHInt64(r.Clicks)
				vVal, _ := parseCHInt64(r.Views)
				dVal, _ := parseCHInt64(r.Downloads)
				bVal, _ := parseCHInt64(r.Bytes)
				topResources = append(topResources, InsightsTopResource{
					ResourceID: r.RID,
					Clicks:     cVal,
					Views:      vVal,
					Downloads:  dVal,
					Total:      cVal + vVal + dVal,
					Bytes:      bVal,
				})
				topIDs = append(topIDs, r.RID)
			}
		}
	}

	// 8. 最近 25 条脱敏动态流（严格使用与主汇总一致的筛选条件 where，N06）
	recentEvents := make([]InsightsRecentEvent, 0)
	recentSQL := buildRecentEventsSQL(where)
	if rawEv, err := s.queryCHRaw(ctx, recentSQL); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(rawEv)), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			if ev, ok := decodeRecentEventLine(line); ok {
				recentEvents = append(recentEvents, ev)
				topIDs = append(topIDs, ev.ResourceID)
			}
		}
	}

	// 批量反查 PG 真实资源标题与 slug
	metaMap := s.lookupResourceMeta(ctx, wid, topIDs)
	for i := range topResources {
		if m, ok := metaMap[topResources[i].ResourceID]; ok {
			topResources[i].Title = m.Title
			topResources[i].Slug = m.Slug
			topResources[i].Kind = m.Kind
		} else {
			topResources[i].Title = topResources[i].ResourceID[:min(8, len(topResources[i].ResourceID))]
		}
	}
	for i := range recentEvents {
		if m, ok := metaMap[recentEvents[i].ResourceID]; ok {
			recentEvents[i].Title = m.Title
			recentEvents[i].Slug = m.Slug
			if recentEvents[i].Kind == "" {
				recentEvents[i].Kind = m.Kind
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, InsightsResponse{
		AsOf:              time.Now().UTC().Format(time.RFC3339),
		TimeZone:          "UTC",
		EdgeNode:          s.edgeNodeMeta(),
		Totals:            totals,
		Timeseries:        timeseries,
		Countries:         countries,
		CNProvinces:       cnProvinces,
		Cities:            cities,
		Outcomes:          outcomes,
		Devices:           devices,
		OSes:              oses,
		Browsers:          browsers,
		Referers:          referers,
		UTMSources:        utmSources,
		RouteBreakdown:    routeBreakdown,
		LowSampleMerged:   lowSampleMerged,
		ConversionSummary: convSummary,
		TopResources:      topResources,
		RecentEvents:      recentEvents,
	})
}

func formatInsightsRouteLabel(routeKind, variant string) string {
	switch strings.ToLower(strings.TrimSpace(routeKind)) {
	case "device":
		return "设备分流"
	case "geo":
		return "地域分流"
	case "ab":
		if strings.TrimSpace(variant) != "" {
			return "A/B 分支 · " + strings.TrimSpace(variant)
		}
		return "A/B 分流"
	case "default", "":
		return "默认地址"
	case "other":
		return "其他"
	default:
		return routeKind
	}
}

func (s *Service) queryRouteBreakdown(ctx context.Context, where string) ([]InsightsRouteBranchItem, bool) {
	sqlStr := fmt.Sprintf(`
SELECT
    if(route_kind = '', 'default', route_kind) AS rk,
    variant AS va,
    toInt64(count()) AS c
FROM analytics_events FINAL
WHERE %s AND event_type != 'status'
GROUP BY rk, va
ORDER BY c DESC
LIMIT 50
FORMAT JSONEachRow`, where)
	rawB, err := s.queryCHRaw(ctx, sqlStr)
	if err != nil {
		return []InsightsRouteBranchItem{}, false
	}
	var kept []InsightsRouteBranchItem
	var totalSum, otherCount int64
	merged := false
	for _, line := range strings.Split(strings.TrimSpace(string(rawB)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var r struct {
			RK string      `json:"rk"`
			VA string      `json:"va"`
			C  json.Number `json:"c"`
		}
		if json.Unmarshal([]byte(line), &r) != nil {
			continue
		}
		cnt, _ := parseCHInt64(r.C)
		if cnt <= 0 {
			continue
		}
		totalSum += cnt
		if cnt < minRoutingPrivacyCount {
			otherCount += cnt
			merged = true
			continue
		}
		kept = append(kept, InsightsRouteBranchItem{
			RouteKind: r.RK,
			Variant:   r.VA,
			Label:     formatInsightsRouteLabel(r.RK, r.VA),
			Count:     cnt,
		})
	}
	if otherCount > 0 {
		kept = append(kept, InsightsRouteBranchItem{
			RouteKind: "other",
			Variant:   "",
			Label:     "其他",
			Count:     otherCount,
		})
	}
	for i := range kept {
		if totalSum > 0 {
			kept[i].Share = round1(float64(kept[i].Count) * 100 / float64(totalSum))
		}
	}
	sort.Slice(kept, func(i, j int) bool {
		if kept[i].Count != kept[j].Count {
			return kept[i].Count > kept[j].Count
		}
		return kept[i].Label < kept[j].Label
	})
	if kept == nil {
		kept = []InsightsRouteBranchItem{}
	}
	return kept, merged
}

func (s *Service) queryInsightsConversions(ctx context.Context, wid uuid.UUID, fromT, toT time.Time, resID *uuid.UUID) *InsightsConversionSummary {
	out := &InsightsConversionSummary{
		ByCurrency: []InsightsConversionCurrencyTotal{},
		ByEvent:    []InsightsConversionEventItem{},
		ByRoute:    []InsightsRouteBranchItem{},
	}
	if s.Pool == nil {
		return out
	}
	args := []any{wid, fromT, toT}
	where := "workspace_id = $1 AND revoked_at IS NULL AND occurred_at >= $2 AND occurred_at < $3"
	if resID != nil {
		where += " AND resource_id = $4"
		args = append(args, *resID)
	}
	if err := s.Pool.QueryRow(ctx, `SELECT COUNT(*), COUNT(DISTINCT click_id) FROM conversion_events WHERE `+where, args...).Scan(&out.TotalCount, &out.UniqueClicks); err != nil {
		// 迁移 016 尚未应用或 DB 暂不可达时返回空转化态，严禁伪造数据
		return out
	}
	if out.TotalCount == 0 {
		return out
	}
	out.HasData = true

	if rows, err := s.Pool.Query(ctx, `SELECT trim(currency), COALESCE(SUM(value_minor), 0), COUNT(*) FROM conversion_events WHERE `+where+` GROUP BY trim(currency) ORDER BY COUNT(*) DESC`, args...); err == nil {
		for rows.Next() {
			var c InsightsConversionCurrencyTotal
			if rows.Scan(&c.Currency, &c.ValueMinor, &c.Count) == nil {
				out.ByCurrency = append(out.ByCurrency, c)
			}
		}
		rows.Close()
	}
	if rows, err := s.Pool.Query(ctx, `SELECT event_name, COUNT(*) FROM conversion_events WHERE `+where+` GROUP BY event_name ORDER BY COUNT(*) DESC LIMIT 20`, args...); err == nil {
		for rows.Next() {
			var e InsightsConversionEventItem
			if rows.Scan(&e.EventName, &e.Count) == nil {
				out.ByEvent = append(out.ByEvent, e)
			}
		}
		rows.Close()
	}
	if rows, err := s.Pool.Query(ctx, `SELECT route_kind, variant, COUNT(*) FROM conversion_events WHERE `+where+` GROUP BY route_kind, variant ORDER BY COUNT(*) DESC`, args...); err == nil {
		var otherCnt int64
		for rows.Next() {
			var rk, va string
			var cnt int64
			if rows.Scan(&rk, &va, &cnt) != nil {
				continue
			}
			if cnt < minRoutingPrivacyCount {
				otherCnt += cnt
				out.LowSampleMerged = true
				continue
			}
			out.ByRoute = append(out.ByRoute, InsightsRouteBranchItem{
				RouteKind: rk,
				Variant:   va,
				Label:     formatInsightsRouteLabel(rk, va),
				Count:     cnt,
				Share:     round1(float64(cnt) * 100 / float64(out.TotalCount)),
			})
		}
		rows.Close()
		if otherCnt > 0 {
			out.ByRoute = append(out.ByRoute, InsightsRouteBranchItem{
				RouteKind: "other",
				Variant:   "",
				Label:     "其他",
				Count:     otherCnt,
				Share:     round1(float64(otherCnt) * 100 / float64(out.TotalCount)),
			})
		}
	}
	return out
}
