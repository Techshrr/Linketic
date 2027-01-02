package analyticsapi

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/resources"
)

const (
	minGeoPrivacyCount     = 10
	minRoutingPrivacyCount = 5
	maxBuckets             = 1000
	exportTTL              = 24 * time.Hour
)

// StatsQuery 严格对齐 contracts/schemas/StatsQuery.json。
type StatsQuery struct {
	From        string  `json:"from"`
	To          string  `json:"to"`
	GroupBy     string  `json:"group_by"`
	Interval    *string `json:"interval"`
	ResourceID  *string `json:"resource_id"`
	DomainID    *string `json:"domain_id"`
	IncludeBots *bool   `json:"include_bots"`
	TimeZone    *string `json:"time_zone"`
}

// Bucket 严格对齐 contracts/openapi.yaml Bucket。
type Bucket struct {
	Key        string `json:"key"`
	Clicks     int64  `json:"clicks"`
	Views      int64  `json:"views"`
	Downloads  int64  `json:"downloads"`
	DailyUVSum int64  `json:"daily_uv_sum"`
	Bytes      int64  `json:"bytes"`
}

// Service 提供基于 ClickHouse HTTP 的统计查询、异步 CSV 导出与实时鉴权下载（docs/13-analytics.md）。
type Service struct {
	Pool       *pgxpool.Pool
	Config     config.Config
	CHEndpoint string
	CHUser     string
	CHPassword string
	CHDatabase string
	ExportDir  string
	HTTPClient *http.Client
}

// NewService 从环境配置初始化统计查询服务；未配置 ClickHouse 时优雅保留空端点并返回 analytics_delayed。
func NewService(pool *pgxpool.Pool, cfg config.Config) *Service {
	endpoint := strings.TrimSpace(os.Getenv("CLICKHOUSE_HTTP_URL"))
	if endpoint == "" && strings.HasPrefix(strings.ToLower(cfg.ClickHouseDSN), "http") {
		endpoint = strings.TrimSpace(cfg.ClickHouseDSN)
	}
	user := strings.TrimSpace(os.Getenv("CLICKHOUSE_USER"))
	pass := os.Getenv("CLICKHOUSE_PASSWORD")
	dbName := strings.TrimSpace(os.Getenv("CLICKHOUSE_DB"))
	if dbName == "" {
		dbName = strings.TrimSpace(os.Getenv("CLICKHOUSE_DATABASE"))
	}
	if dbName == "" {
		dbName = "default"
	}
	// 兼容从 http://user:pass@host:8123/db 格式解析
	if endpoint != "" {
		if u, err := url.Parse(endpoint); err == nil {
			if u.User != nil {
				if user == "" {
					user = u.User.Username()
				}
				if pass == "" {
					pass, _ = u.User.Password()
				}
				u.User = nil
			}
			if p := strings.Trim(u.Path, "/"); p != "" {
				dbName = p
				u.Path = ""
			}
			endpoint = strings.TrimRight(u.String(), "/")
		}
	}
	exportDir := strings.TrimSpace(os.Getenv("EXPORT_DIR"))
	if exportDir == "" {
		exportDir = filepath.Join(".local", "exports")
	}
	return &Service{
		Pool:       pool,
		Config:     cfg,
		CHEndpoint: endpoint,
		CHUser:     user,
		CHPassword: pass,
		CHDatabase: dbName,
		ExportDir:  exportDir,
		HTTPClient: &http.Client{Timeout: 8 * time.Second},
	}
}

func (s *Service) membershipAndPlan(ctx context.Context, wid, uid uuid.UUID) (role string, daysLimit *int, csvAllowed bool, err error) {
	var limitsBytes []byte
	err = s.Pool.QueryRow(ctx, `
		SELECT m.role, p.limits
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, uid, s.Config.Region).Scan(&role, &limitsBytes)
	if err != nil {
		return "", nil, false, err
	}
	var limits struct {
		Days *int `json:"days"`
		CSV  bool `json:"csv"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)
	return role, limits.Days, limits.CSV, nil
}

func (s *Service) parseAndValidateQuery(raw StatsQuery, daysLimit *int) (fromT, toT time.Time, interval string, resID, domID *uuid.UUID, includeBots bool, err error) {
	fromT, err = time.Parse(time.RFC3339, strings.TrimSpace(raw.From))
	if err != nil {
		return fromT, toT, "", nil, nil, false, errors.New("from 时间格式无效，请使用 RFC 3339 UTC")
	}
	toT, err = time.Parse(time.RFC3339, strings.TrimSpace(raw.To))
	if err != nil {
		return fromT, toT, "", nil, nil, false, errors.New("to 时间格式无效，请使用 RFC 3339 UTC")
	}
	fromT = fromT.UTC()
	toT = toT.UTC()
	if !fromT.Before(toT) {
		return fromT, toT, "", nil, nil, false, errors.New("开始时间 from 必须早于结束时间 to")
	}
	if daysLimit != nil && *daysLimit > 0 {
		earliest := time.Now().UTC().AddDate(0, 0, -(*daysLimit + 1))
		if fromT.Before(earliest) {
			return fromT, toT, "", nil, nil, false, fmt.Errorf("查询范围超出当前套餐保留天数上限（%d 天）", *daysLimit)
		}
	}

	validGroups := map[string]bool{
		"timeseries": true, "country": true, "city": true, "device": true,
		"os": true, "browser": true, "referer": true, "utm_source": true,
		"ab_variant": true, "route_kind": true, "route_branch": true, "resource": true,
	}
	if !validGroups[raw.GroupBy] {
		return fromT, toT, "", nil, nil, false, errors.New("不支持的分组维度 group_by")
	}
	interval = "day"
	if raw.Interval != nil && strings.TrimSpace(*raw.Interval) != "" {
		iv := strings.TrimSpace(*raw.Interval)
		if iv != "hour" && iv != "day" && iv != "month" {
			return fromT, toT, "", nil, nil, false, errors.New("interval 仅支持 hour、day 或 month")
		}
		interval = iv
	}
	if raw.ResourceID != nil && strings.TrimSpace(*raw.ResourceID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*raw.ResourceID))
		if err != nil {
			return fromT, toT, "", nil, nil, false, errors.New("resource_id 格式无效")
		}
		resID = &parsed
	}
	if raw.DomainID != nil && strings.TrimSpace(*raw.DomainID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*raw.DomainID))
		if err != nil {
			return fromT, toT, "", nil, nil, false, errors.New("domain_id 格式无效")
		}
		domID = &parsed
	}
	if raw.IncludeBots != nil {
		includeBots = *raw.IncludeBots
	}
	return fromT, toT, interval, resID, domID, includeBots, nil
}

func chTime(t time.Time) string {
	return t.UTC().Format("2006-01-02 15:04:05.000")
}

// buildSummarySQL 生成严格限定 workspace_id、purge_at > now()、FINAL 去重及跨日按日 UV 求和的 ClickHouse SQL。
func buildSummarySQL(wid uuid.UUID, fromT, toT time.Time, groupBy, interval string, resID, domID *uuid.UUID, includeBots bool) string {
	var keyExpr string
	switch groupBy {
	case "timeseries":
		switch interval {
		case "hour":
			keyExpr = "formatDateTime(toStartOfHour(occurred_at, 'UTC'), '%Y-%m-%dT%H:00:00Z')"
		case "month":
			keyExpr = "formatDateTime(toStartOfMonth(occurred_at, 'UTC'), '%Y-%m-01T00:00:00Z')"
		default:
			keyExpr = "formatDateTime(toStartOfDay(occurred_at, 'UTC'), '%Y-%m-%dT00:00:00Z')"
		}
	case "country":
		keyExpr = "if(country = '', '未知', country)"
	case "city":
		keyExpr = "if(city = '', '未知', city)"
	case "device":
		keyExpr = "if(device = '', '未知', device)"
	case "os":
		keyExpr = "if(os = '', '未知', os)"
	case "browser":
		keyExpr = "if(browser = '', '未知', browser)"
	case "referer":
		keyExpr = "if(referer_host = '', '直接访问', referer_host)"
	case "utm_source":
		keyExpr = "if(utm_source = '', '无', utm_source)"
	case "ab_variant":
		keyExpr = "if(variant = '', '默认', variant)"
	case "route_kind":
		keyExpr = "if(route_kind = '', 'default', route_kind)"
	case "route_branch":
		keyExpr = "concat(if(route_kind = '', 'default', route_kind), if(variant = '', '', concat(':', variant)))"
	case "resource":
		keyExpr = "toString(resource_id)"
	default:
		keyExpr = "formatDateTime(toStartOfDay(occurred_at, 'UTC'), '%Y-%m-%dT00:00:00Z')"
	}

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

	// 内层按 (bucket_key, utc_day) 计算单日精确 UV（排除空 visitor_day 全零键），外层跨日求和（严格遵循 docs/13-analytics.md）
	return fmt.Sprintf(`
SELECT
    k AS key,
    toInt64(sum(c)) AS clicks,
    toInt64(sum(v)) AS views,
    toInt64(sum(d)) AS downloads,
    toInt64(sum(uv)) AS daily_uv_sum,
    toInt64(sum(b)) AS bytes
FROM (
    SELECT
        %s AS k,
        toDate(occurred_at, 'UTC') AS utc_day,
        countIf(event_type IN ('click', 'bio_click')) AS c,
        countIf(event_type = 'view') AS v,
        countIf(event_type = 'download') AS d,
        uniqExactIf(visitor_day, visitor_day != toFixedString('', 32)) AS uv,
        sum(served_bytes) AS b
    FROM analytics_events FINAL
    WHERE %s
    GROUP BY k, utc_day
)
GROUP BY k
ORDER BY k ASC
LIMIT %d
FORMAT JSONEachRow
`, keyExpr, strings.Join(conds, " AND "), maxBuckets)
}

type chBucketRow struct {
	Key        string      `json:"key"`
	Clicks     json.Number `json:"clicks"`
	Views      json.Number `json:"views"`
	Downloads  json.Number `json:"downloads"`
	DailyUVSum json.Number `json:"daily_uv_sum"`
	Bytes      json.Number `json:"bytes"`
}

func parseCHInt64(n json.Number) (int64, error) {
	if n == "" {
		return 0, nil
	}
	return n.Int64()
}

func (s *Service) queryClickHouse(ctx context.Context, sqlQuery string) ([]Bucket, error) {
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
	// ClickHouse HTTP 默认将 64 位整数序列化为 JSON 字符串，显式关闭并兼容字符串/数字双解析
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

	out := make([]Bucket, 0)
	for _, line := range strings.Split(strings.TrimSpace(string(body)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var row chBucketRow
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			return nil, err
		}
		clicks, err := parseCHInt64(row.Clicks)
		if err != nil {
			return nil, err
		}
		views, err := parseCHInt64(row.Views)
		if err != nil {
			return nil, err
		}
		downloads, err := parseCHInt64(row.Downloads)
		if err != nil {
			return nil, err
		}
		uv, err := parseCHInt64(row.DailyUVSum)
		if err != nil {
			return nil, err
		}
		bVal, err := parseCHInt64(row.Bytes)
		if err != nil {
			return nil, err
		}
		out = append(out, Bucket{
			Key:        row.Key,
			Clicks:     clicks,
			Views:      views,
			Downloads:  downloads,
			DailyUVSum: uv,
			Bytes:      bVal,
		})
	}
	return out, nil
}

// applyGeoPrivacyThreshold 对 country/city 维度将低于 10 个事件的桶合并为「其他」（docs/13-analytics.md）。
func applyGeoPrivacyThreshold(groupBy string, buckets []Bucket) []Bucket {
	out, _ := applyPrivacyThreshold(groupBy, buckets)
	return out
}

// applyPrivacyThreshold 统一隐私合并口径：
//   - country/city: 低于 10 个事件合并至「其他」
//   - route_kind/route_branch/ab_variant: 低于 5 个事件合并至「其他」（R08）
func applyPrivacyThreshold(groupBy string, buckets []Bucket) ([]Bucket, bool) {
	threshold := 0
	switch groupBy {
	case "country", "city":
		threshold = minGeoPrivacyCount
	case "route_kind", "route_branch", "ab_variant":
		threshold = minRoutingPrivacyCount
	default:
		return buckets, false
	}
	kept := make([]Bucket, 0, len(buckets))
	var other Bucket
	other.Key = "其他"
	hasOther := false
	merged := false

	for _, b := range buckets {
		total := b.Clicks + b.Views + b.Downloads
		if b.Key == "其他" || total < int64(threshold) {
			other.Clicks += b.Clicks
			other.Views += b.Views
			other.Downloads += b.Downloads
			other.DailyUVSum += b.DailyUVSum
			other.Bytes += b.Bytes
			hasOther = true
			if b.Key != "其他" && total > 0 {
				merged = true
			}
			continue
		}
		kept = append(kept, b)
	}
	if hasOther && (other.Clicks+other.Views+other.Downloads+other.Bytes > 0) {
		kept = append(kept, other)
	}
	sort.Slice(kept, func(i, j int) bool {
		ti := kept[i].Clicks + kept[i].Views + kept[i].Downloads
		tj := kept[j].Clicks + kept[j].Views + kept[j].Downloads
		if ti != tj {
			return ti > tj
		}
		return kept[i].Key < kept[j].Key
	})
	return kept, merged
}

// HandleSummary 处理 POST /api/v1/workspaces/{wid}/analytics/summary。
func (s *Service) HandleSummary(w http.ResponseWriter, r *http.Request) {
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
	var input StatsQuery
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "统计查询参数无效，请核对字段名称与类型。", nil)
		return
	}
	fromT, toT, interval, resID, domID, includeBots, err := s.parseAndValidateQuery(input, daysLimit)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	sqlQuery := buildSummarySQL(wid, fromT, toT, input.GroupBy, interval, resID, domID, includeBots)
	buckets, err := s.queryClickHouse(r.Context(), sqlQuery)
	if err != nil {
		// AT-050：分析库不可用时返回清晰中文 503 analytics_delayed，绝不崩溃
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "analytics_delayed",
			"统计数据暂不可用", "分析服务暂时延迟或不可达，不影响正常短链访问，请稍后重试。", nil)
		return
	}
	buckets, lowSampleMerged := applyPrivacyThreshold(input.GroupBy, buckets)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"buckets":           buckets,
		"low_sample_merged": lowSampleMerged,
		"as_of":             time.Now().UTC().Format(time.RFC3339),
		"next_cursor":       nil,
	})
}

// HandleExport 处理 POST /api/v1/workspaces/{wid}/analytics/export（admin/owner + limits.csv=true）。
func (s *Service) HandleExport(w http.ResponseWriter, r *http.Request) {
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
	role, daysLimit, csvAllowed, err := s.membershipAndPlan(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者或管理员可导出统计数据。")
		return
	}
	if !csvAllowed {
		httpapi.WriteForbidden(w, r, "feature_disabled", "当前套餐不支持统计导出", "统计 CSV 导出功能需升级至 Business 及以上套餐。")
		return
	}
	var input StatsQuery
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "导出参数无效，请核对字段名称与类型。", nil)
		return
	}
	fromT, toT, interval, resID, domID, includeBots, err := s.parseAndValidateQuery(input, daysLimit)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	sqlQuery := buildSummarySQL(wid, fromT, toT, input.GroupBy, interval, resID, domID, includeBots)
	buckets, err := s.queryClickHouse(r.Context(), sqlQuery)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "analytics_delayed",
			"统计数据暂不可用", "分析服务暂时延迟，无法生成导出文件，请稍后重试。", nil)
		return
	}
	buckets, _ = applyPrivacyThreshold(input.GroupBy, buckets)

	if err := os.MkdirAll(s.ExportDir, 0o700); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	jobID := id.NewV7()
	filePath := filepath.Join(s.ExportDir, jobID.String()+".csv")
	var buf bytes.Buffer
	buf.Write([]byte{0xEF, 0xBB, 0xBF}) // UTF-8 BOM
	cw := csv.NewWriter(&buf)
	_ = cw.Write([]string{"维度键", "点击", "浏览", "下载", "每日独立访客之和（估算）", "字节数"})
	for _, b := range buckets {
		_ = cw.Write([]string{
			resources.EscapeCSVFormula(b.Key),
			fmt.Sprintf("%d", b.Clicks),
			fmt.Sprintf("%d", b.Views),
			fmt.Sprintf("%d", b.Downloads),
			fmt.Sprintf("%d", b.DailyUVSum),
			fmt.Sprintf("%d", b.Bytes),
		})
	}
	cw.Flush()
	if err := os.WriteFile(filePath, buf.Bytes(), 0o600); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	expiresAt := time.Now().UTC().Add(exportTTL)
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress, result_key, expires_at)
		VALUES ($1,$2,$3,'analytics.export','succeeded',100,$4,$5)
	`, jobID, wid, p.UserID, filePath, expiresAt); err != nil {
		_ = os.Remove(filePath)
		httpapi.WriteInternal(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "analytics.exported", ObjectKind: "job", ObjectID: &jobID,
		RequestID: logx.RequestIDFromContext(r.Context()),
		Facts:     map[string]any{"group_by": input.GroupBy, "rows": len(buckets)},
	})

	resp := map[string]any{
		"id":       jobID.String(),
		"kind":     "analytics.export",
		"state":    "succeeded",
		"progress": 100,
	}
	if strings.HasPrefix(strings.ToLower(s.Config.AppOrigin), "https://") {
		resp["result_url"] = fmt.Sprintf("%s/api/v1/workspaces/%s/jobs/%s/download",
			strings.TrimRight(s.Config.AppOrigin, "/"), wid.String(), jobID.String())
	}
	httpx.WriteJSON(w, http.StatusAccepted, resp)
}

// HandleDownloadExport 处理 GET /api/v1/workspaces/{wid}/jobs/{id}/download。
// AT-052：每次下载实时重校当前操作者仍为该空间 owner/admin 且导出任务未过期，撤权立即 403/404。
func (s *Service) HandleDownloadExport(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	jid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var role string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, p.UserID, s.Config.Region).Scan(&role); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限已撤销", "当前角色无权下载该统计导出文件。")
		return
	}

	var kind, state string
	var resultKey *string
	var expiresAt *time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT kind, state, result_key, expires_at FROM jobs
		WHERE id = $1 AND workspace_id = $2
	`, jid, wid).Scan(&kind, &state, &resultKey, &expiresAt); err != nil || kind != "analytics.export" || state != "succeeded" || resultKey == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if expiresAt != nil && !expiresAt.After(time.Now().UTC()) {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "导出文件已过期", "统计导出链接已超过 24 小时有效期，请重新导出。", nil)
		return
	}
	targetPath, ok := resolveExportPathWithinDir(s.ExportDir, *resultKey)
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	data, err := os.ReadFile(targetPath)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="linketic-analytics-%s.csv"`, jid.String()[:8]))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func resolveExportPathWithinDir(exportDir, rawPath string) (string, bool) {
	if strings.TrimSpace(exportDir) == "" || strings.TrimSpace(rawPath) == "" {
		return "", false
	}
	baseDir, err := filepath.Abs(exportDir)
	if err != nil {
		return "", false
	}
	targetPath, err := filepath.Abs(rawPath)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(baseDir, targetPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return targetPath, true
}

// CleanupExpiredExports 清理已过期的统计 CSV 导出文件并清空 jobs.result_key（防止磁盘泄漏）。
func CleanupExpiredExports(ctx context.Context, pool *pgxpool.Pool, exportDir string, limit int) (int, error) {
	if pool == nil {
		return 0, nil
	}
	if strings.TrimSpace(exportDir) == "" {
		exportDir = strings.TrimSpace(os.Getenv("EXPORT_DIR"))
	}
	if exportDir == "" {
		exportDir = filepath.Join(".local", "exports")
	}
	if limit <= 0 {
		limit = 100
	}
	rows, err := pool.Query(ctx, `
		SELECT id, result_key
		FROM jobs
		WHERE kind = 'analytics.export'
		  AND result_key IS NOT NULL
		  AND expires_at IS NOT NULL
		  AND expires_at < now()
		ORDER BY expires_at ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return 0, err
	}
	type expiredJob struct {
		id        uuid.UUID
		resultKey string
	}
	var items []expiredJob
	for rows.Next() {
		var it expiredJob
		if err := rows.Scan(&it.id, &it.resultKey); err == nil {
			items = append(items, it)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	cleaned := 0
	for _, it := range items {
		if targetPath, ok := resolveExportPathWithinDir(exportDir, it.resultKey); ok {
			if err := os.Remove(targetPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				continue
			}
		}
		if _, err := pool.Exec(ctx, `
			UPDATE jobs
			SET result_key = NULL, updated_at = now()
			WHERE id = $1 AND result_key = $2
		`, it.id, it.resultKey); err != nil {
			continue
		}
		cleaned++
	}
	return cleaned, nil
}
