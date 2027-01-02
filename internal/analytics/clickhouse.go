package analytics

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// ClickHouseClient 使用纯 Go 标准库 HTTP 接口批量写入 analytics_events（零额外依赖）。
type ClickHouseClient struct {
	BaseURL    string
	Database   string
	User       string
	Password   string
	HTTPClient *http.Client
}

// NewClickHouseClientFromConfig 兼容 CLICKHOUSE_HTTP_URL / CLICKHOUSE_DSN 与凭据环境变量。
func NewClickHouseClientFromConfig(dsn string) *ClickHouseClient {
	base := strings.TrimSpace(os.Getenv("CLICKHOUSE_HTTP_URL"))
	user := strings.TrimSpace(os.Getenv("CLICKHOUSE_USER"))
	pass := strings.TrimSpace(os.Getenv("CLICKHOUSE_PASSWORD"))
	dbName := strings.TrimSpace(os.Getenv("CLICKHOUSE_DB"))
	if dbName == "" {
		dbName = strings.TrimSpace(os.Getenv("CLICKHOUSE_DATABASE"))
	}

	if rawDSN := strings.TrimSpace(dsn); rawDSN != "" {
		if u, err := url.Parse(rawDSN); err == nil {
			if base == "" && (u.Scheme == "http" || u.Scheme == "https") {
				base = u.Scheme + "://" + u.Host
			}
			if user == "" && u.User != nil {
				user = u.User.Username()
				if p, ok := u.User.Password(); ok && pass == "" {
					pass = p
				}
			}
			if dbName == "" {
				dbName = strings.TrimPrefix(u.Path, "/")
			}
		}
	}
	if base == "" {
		return nil
	}
	if dbName == "" {
		dbName = "default"
	}
	return &ClickHouseClient{
		BaseURL:  strings.TrimRight(base, "/"),
		Database: dbName,
		User:     user,
		Password: pass,
		HTTPClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

// Ping 检查 ClickHouse HTTP /ping 端点。
func (c *ClickHouseClient) Ping(ctx context.Context) error {
	if c == nil || c.BaseURL == "" {
		return errors.New("未配置 ClickHouse 地址")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/ping", nil)
	if err != nil {
		return err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("clickhouse ping 返回 HTTP %d", resp.StatusCode)
	}
	return nil
}

const insertEventsQuery = `INSERT INTO analytics_events (
event_id, occurred_at, workspace_id, resource_id, domain_id,
kind, event_type, http_status, outcome, visitor_day,
country, region, city, device, os, browser,
referer_host, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
variant, route_kind, rule_version, is_bot, is_test, served_bytes, purge_at
) SELECT
event_id, occurred_at, workspace_id, resource_id, domain_id,
kind, event_type, http_status, outcome, unhex(visitor_day_hex),
country, region, city, device, os, browser,
referer_host, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
variant, route_kind, rule_version, is_bot, is_test, served_bytes, purge_at
FROM input('event_id UUID, occurred_at DateTime64(3, \'UTC\'), workspace_id UUID, resource_id UUID, domain_id UUID, kind String, event_type String, http_status UInt16, outcome String, visitor_day_hex String, country String, region String, city String, device String, os String, browser String, referer_host String, utm_source String, utm_medium String, utm_campaign String, utm_content String, utm_term String, variant String, route_kind String, rule_version UInt64, is_bot UInt8, is_test UInt8, served_bytes UInt64, purge_at DateTime(\'UTC\')')
FORMAT JSONEachRow`

// InsertBatch 批量以 JSONEachRow 写入 analytics_events（通过 unhex 精确写入 FixedString(32)）。
func (c *ClickHouseClient) InsertBatch(ctx context.Context, events []Event) error {
	if c == nil || c.BaseURL == "" {
		return errors.New("ClickHouse 未配置")
	}
	if len(events) == 0 {
		return nil
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, ev := range events {
		// 防御性校验：保证 visitor_day_hex 恰好 64 位合法 hex（32 字节）
		if len(ev.VisitorDayHex) != 64 {
			ev.VisitorDayHex = strings.Repeat("0", 64)
		}
		if ev.HTTPStatus == 0 {
			ev.HTTPStatus = 200
		}
		if strings.TrimSpace(ev.Outcome) == "" {
			ev.Outcome = "ok"
		}
		if err := enc.Encode(ev); err != nil {
			return err
		}
	}

	q := url.Values{}
	if c.Database != "" {
		q.Set("database", c.Database)
	}
	q.Set("query", insertEventsQuery)
	endpoint := c.BaseURL + "/?" + q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.User != "" {
		req.SetBasicAuth(c.User, c.Password)
	}

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("ClickHouse 写入失败: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}
