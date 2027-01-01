package analytics

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/id"
)

func TestPrivacyAndVisitorDayIsolation(t *testing.T) {
	key := EnsureDailyKey("test-analytics-daily-key-material-0123456789")
	day1 := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)

	v1 := ComputeVisitorDay(key, "ws-a", day1, "203.0.113.10", "desktop|windows|chrome")
	v1Same := ComputeVisitorDay(key, "ws-a", day1, "203.0.113.10", "desktop|windows|chrome")
	vOtherWS := ComputeVisitorDay(key, "ws-b", day1, "203.0.113.10", "desktop|windows|chrome")
	vOtherDay := ComputeVisitorDay(key, "ws-a", day2, "203.0.113.10", "desktop|windows|chrome")

	if len(v1) != 64 {
		t.Fatalf("visitor_day_hex 应为 64 位 hex（32 字节），实际 %d", len(v1))
	}
	if v1 != v1Same {
		t.Fatal("同租户同 UTC 日同访客应生成稳定 visitor_day")
	}
	if v1 == vOtherWS || v1 == vOtherDay {
		t.Fatal("visitor_day 必须按租户与 UTC 日隔离")
	}

	req := httptest.NewRequest(http.MethodGet, "http://s.gojet.test/abc?utm_source=email&secret_token=DO_NOT_LEAK", nil)
	req.RemoteAddr = "203.0.113.99:54321"
	req.Header.Set("Referer", "https://news.example.org/private/path?token=SECRET")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36")
	meta := ExtractRequestMeta(req, false)

	if meta.RefererHost != "news.example.org" {
		t.Fatalf("Referer 仅允许保留主机名，实际 %q", meta.RefererHost)
	}
	if meta.Device != "desktop" || meta.OS != "windows" || meta.Browser != "chrome" {
		t.Fatalf("UA 粗粒度分类失败: %+v", meta)
	}

	ev := Event{
		EventID:       id.NewV7().String(),
		OccurredAt:    FormatOccurredAt(day1),
		WorkspaceID:   "01950000-0000-7000-8000-000000000001",
		ResourceID:    "01950000-0000-7000-8000-000000000002",
		DomainID:      "01950000-0000-7000-8000-000000000003",
		Kind:          "url",
		EventType:     "click",
		VisitorDayHex: v1,
		RefererHost:   meta.RefererHost,
		UTMSource:     meta.UTMSource,
		PurgeAt:       FormatPurgeAt(day1.Add(30 * 24 * time.Hour)),
	}
	b, _ := json.Marshal(ev)
	s := string(b)
	for _, forbidden := range []string{"203.0.113.99", "DO_NOT_LEAK", "SECRET", "/private/path", "Mozilla/5.0"} {
		if strings.Contains(s, forbidden) {
			t.Fatalf("分析事件泄露敏感字段 %q: %s", forbidden, s)
		}
	}
}

func TestClickHouseInsertBatchAndFormat(t *testing.T) {
	var sawQuery, sawBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawQuery = r.URL.Query().Get("query")
		b, _ := io.ReadAll(r.Body)
		sawBody = string(b)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := &ClickHouseClient{
		BaseURL:    srv.URL,
		Database:   "default",
		HTTPClient: srv.Client(),
	}
	now := time.Now().UTC()
	err := c.InsertBatch(context.Background(), []Event{{
		EventID:       id.NewV7().String(),
		OccurredAt:    FormatOccurredAt(now),
		WorkspaceID:   id.NewV7().String(),
		ResourceID:    id.NewV7().String(),
		DomainID:      id.NewV7().String(),
		Kind:          "url",
		EventType:     "click",
		VisitorDayHex: strings.Repeat("a", 64),
		Device:        "desktop",
		PurgeAt:       FormatPurgeAt(now.Add(7 * 24 * time.Hour)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sawQuery, "unhex(visitor_day_hex)") || !strings.Contains(sawQuery, "FORMAT JSONEachRow") {
		t.Fatalf("ClickHouse 查询格式不正确: %s", sawQuery)
	}
	if !strings.Contains(sawBody, `"visitor_day_hex":"`+strings.Repeat("a", 64)+`"`) {
		t.Fatalf("ClickHouse JSONEachRow 载荷异常: %s", sawBody)
	}
}

func TestProducerDropsWhenBufferFull(t *testing.T) {
	// 故意使用不可达 Redis 与极小缓冲，验证非阻塞丢弃不卡死调用方
	rdb := goredis.NewClient(&goredis.Options{Addr: "127.0.0.1:1"})
	defer func() { _ = rdb.Close() }()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	p := &Producer{
		Redis: rdb,
		ch:    make(chan Event, 2),
	}
	for i := 0; i < 10; i++ {
		p.Enqueue(Event{EventID: id.NewV7().String()})
	}
	if p.Dropped() == 0 {
		t.Fatal("缓冲满时应非阻塞丢弃并计入 Dropped")
	}
	_ = ctx
}

func TestConsumerRetainsOnClickHouseFailure(t *testing.T) {
	// 优先读取 REDIS_URL（解析主机/端口），默认回退本地 127.0.0.1:63799 DB 15
	redisOpts := &goredis.Options{Addr: "127.0.0.1:63799", DB: 15}
	if rawURL := strings.TrimSpace(os.Getenv("REDIS_URL")); rawURL != "" {
		if parsed, err := goredis.ParseURL(rawURL); err == nil {
			parsed.DB = 15
			redisOpts = parsed
		}
	}
	rdb := goredis.NewClient(redisOpts)
	ctx := context.Background()
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		t.Skipf("跳过 Redis Streams 集成测试：Redis %s 不可达", redisOpts.Addr)
	}
	defer func() {
		_ = rdb.FlushDB(ctx).Err()
		_ = rdb.Close()
	}()

	var fail atomic.Bool
	fail.Store(true)
	var received atomic.Int32
	mockCH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		received.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer mockCH.Close()

	ev := Event{
		EventID:       id.NewV7().String(),
		OccurredAt:    FormatOccurredAt(time.Now().UTC()),
		WorkspaceID:   id.NewV7().String(),
		ResourceID:    id.NewV7().String(),
		DomainID:      id.NewV7().String(),
		Kind:          "url",
		EventType:     "click",
		VisitorDayHex: strings.Repeat("b", 64),
		PurgeAt:       FormatPurgeAt(time.Now().UTC().Add(24 * time.Hour)),
	}
	b, _ := json.Marshal(ev)
	_ = rdb.XAdd(ctx, &goredis.XAddArgs{Stream: StreamKey, Values: map[string]any{"payload": string(b)}}).Err()

	c := &Consumer{
		Redis:        rdb,
		ClickHouse:   &ClickHouseClient{BaseURL: mockCH.URL, Database: "default", HTTPClient: mockCH.Client()},
		ConsumerName: "test-consumer",
		BatchSize:    10,
		ClaimIdle:    1 * time.Millisecond,
	}
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}

	// 1. ClickHouse 故障 -> 返回错误，消息保留在 pending
	if _, err := c.ProcessOnce(ctx); err == nil {
		t.Fatal("ClickHouse 返回 503 时 ProcessOnce 应返回错误且不 ACK")
	}
	pending, err := rdb.XPending(ctx, StreamKey, ConsumerGroup).Result()
	if err != nil || pending.Count != 1 {
		t.Fatalf("AT-050：CH 故障期间应保留 1 条 pending 消息，实际 %+v err=%v", pending, err)
	}

	// 2. ClickHouse 恢复 -> XAUTOCLAIM 重领写入并 ACK
	time.Sleep(10 * time.Millisecond)
	fail.Store(false)
	n, err := c.ReclaimAndProcess(ctx)
	if err != nil || n != 1 || received.Load() != 1 {
		t.Fatalf("CH 恢复后重领失败: n=%d received=%d err=%v", n, received.Load(), err)
	}
	pendingAfter, _ := rdb.XPending(ctx, StreamKey, ConsumerGroup).Result()
	if pendingAfter.Count != 0 {
		t.Fatalf("重领写入成功后 pending 应归零，实际 %d", pendingAfter.Count)
	}
}
