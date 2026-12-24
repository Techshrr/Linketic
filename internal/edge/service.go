package edge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	htmltpl "html"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/resources"
)

const (
	l1TTL            = 20 * time.Second
	l2TTL            = 10 * time.Minute
	negativeTTL      = 30 * time.Second
	policyFreshLease = 3 * time.Second
	redisKeyPrefix   = "lk:edge:route:"
)

// RouteEntry 表示边缘缓存中的版本化短链路由快照。
type RouteEntry struct {
	Found         bool       `json:"found"`
	ResourceID    string     `json:"resource_id,omitempty"`
	DomainState   string     `json:"domain_state,omitempty"`
	State         string     `json:"state,omitempty"`
	Review        string     `json:"review,omitempty"`
	TargetURL     string     `json:"target_url,omitempty"`
	ActiveFrom    *time.Time `json:"active_from,omitempty"`
	ExpiresAt     *time.Time `json:"expires_at,omitempty"`
	MaxClicks     *int64     `json:"max_clicks,omitempty"`
	UsedCount     int64      `json:"used_count,omitempty"`
	ConsumedAt    *time.Time `json:"consumed_at,omitempty"`
	HasPassword   bool       `json:"has_password,omitempty"`
	Version       int64      `json:"version,omitempty"`
	PolicyVersion int64      `json:"policy_version,omitempty"`
	CachedAt      time.Time  `json:"cached_at"`
}

type l1Item struct {
	entry     RouteEntry
	expiresAt time.Time
}

// Service 实现访客边缘分发网关：
// - L1（20s 内存）+ L2（10m Redis）+ 负缓存（30s）
// - 策略新鲜租约 ≤3s：通过 edge_offsets / edge_changes 增量拉取 + Redis Pub/Sub 唤醒
// - 严格拒绝平台会话 Cookie 与管理接口
// - GET/HEAD 仅在 domain=active && resource=active && review=approved 且窗口有效时返回 302
type Service struct {
	Pool        *pgxpool.Pool
	Redis       *goredis.Client
	Config      config.Config
	Logger      *slog.Logger
	ConsumerKey string

	mu            sync.RWMutex
	l1            map[string]l1Item
	resToKeys     map[string]map[string]struct{}
	lastSyncAt    time.Time
	lastOffsetSeq int64
}

// NewService 创建边缘网关服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, cfg config.Config, logger *slog.Logger) *Service {
	return &Service{
		Pool:        pool,
		Redis:       rdb,
		Config:      cfg,
		Logger:      logger,
		ConsumerKey: "edge-router:" + cfg.Region + ":default",
		l1:          make(map[string]l1Item),
		resToKeys:   make(map[string]map[string]struct{}),
	}
}

// StartSyncLoop 启动 edge_changes 周期同步（1s）与 Redis Pub/Sub 实时唤醒。
func (s *Service) StartSyncLoop(ctx context.Context) {
	// 启动时先同步一次
	_ = s.SyncChanges(ctx)

	if s.Redis != nil {
		go func() {
			sub := s.Redis.Subscribe(ctx, resources.EdgeWakeupChannel)
			defer func() { _ = sub.Close() }()
			ch := sub.Channel()
			for {
				select {
				case <-ctx.Done():
					return
				case _, ok := <-ch:
					if !ok {
						return
					}
					_ = s.SyncChanges(ctx)
				}
			}
		}()
	}

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = s.SyncChanges(ctx)
		}
	}
}

// SyncChanges 按 edge_offsets 持久拉取 edge_changes 并幂等失效 L1/L2 缓存。
func (s *Service) SyncChanges(ctx context.Context) error {
	var lastSeq int64
	err := s.Pool.QueryRow(ctx, `SELECT last_seq FROM edge_offsets WHERE consumer = $1`, s.ConsumerKey).Scan(&lastSeq)
	if errors.Is(err, pgx.ErrNoRows) {
		lastSeq = 0
	} else if err != nil {
		return err
	}

	rows, err := s.Pool.Query(ctx, `
		SELECT seq, entity, entity_id
		FROM edge_changes
		WHERE seq > $1
		ORDER BY seq ASC
		LIMIT 200
	`, lastSeq)
	if err != nil {
		return err
	}
	defer rows.Close()

	maxSeq := lastSeq
	var invalidated []string
	for rows.Next() {
		var seq int64
		var entity string
		var entityID uuid.UUID
		if err := rows.Scan(&seq, &entity, &entityID); err != nil {
			return err
		}
		if seq > maxSeq {
			maxSeq = seq
		}
		if entity == "resource" {
			invalidated = append(invalidated, entityID.String())
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}

	for _, resID := range invalidated {
		s.invalidateResource(ctx, resID)
	}

	if _, err := s.Pool.Exec(ctx, `
		INSERT INTO edge_offsets (consumer, last_seq, seen_at)
		VALUES ($1, $2, now())
		ON CONFLICT (consumer) DO UPDATE SET last_seq = EXCLUDED.last_seq, seen_at = now()
	`, s.ConsumerKey, maxSeq); err != nil {
		return err
	}

	s.mu.Lock()
	s.lastSyncAt = time.Now().UTC()
	s.lastOffsetSeq = maxSeq
	s.mu.Unlock()
	return nil
}

func (s *Service) invalidateResource(ctx context.Context, resID string) {
	s.mu.Lock()
	keys := s.resToKeys[resID]
	delete(s.resToKeys, resID)
	for k := range keys {
		delete(s.l1, k)
	}
	s.mu.Unlock()

	if s.Redis != nil {
		for k := range keys {
			_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
		}
	}
}

func (s *Service) isPolicyFresh() bool {
	s.mu.RLock()
	last := s.lastSyncAt
	s.mu.RUnlock()
	return !last.IsZero() && time.Since(last) <= policyFreshLease
}

// ServeSlug 处理访客域 GET/HEAD /{slug}。
func (s *Service) ServeSlug(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		httpapi.WriteMethodNotAllowed(w, r)
		return
	}

	rawSlug := strings.TrimPrefix(r.URL.Path, "/")
	slug := strings.ToLower(strings.TrimSpace(rawSlug))
	if slug == "" || strings.Contains(slug, "/") {
		s.renderStatusPage(w, r, http.StatusNotFound, "链接不存在", "未找到对应的短链或内容，请检查访问地址是否正确。")
		return
	}

	host := resolveHost(r.Host, s.Config.ShortHost)
	cacheKey := host + "/" + slug

	// 若策略新鲜租约过期（>3s），尝试即时同步；仍失败则回退直查主库确保撤权及时生效（≤5s 目标）
	fresh := s.isPolicyFresh()
	var entry RouteEntry
	var fromCache bool

	if fresh {
		if e, ok := s.getL1(cacheKey); ok {
			entry = e
			fromCache = true
		} else if e, ok := s.getL2(r.Context(), cacheKey); ok {
			entry = e
			fromCache = true
			s.setL1(cacheKey, e)
		}
	}

	if !fromCache {
		e, err := s.lookupDB(r.Context(), host, slug)
		if err != nil {
			s.renderStatusPage(w, r, http.StatusServiceUnavailable, "服务暂时不可用", "当前无法校验该链接状态，请稍后重试。")
			return
		}
		entry = e
		s.setL1(cacheKey, e)
		s.setL2(r.Context(), cacheKey, e)
	}

	if !entry.Found {
		s.renderStatusPage(w, r, http.StatusNotFound, "链接不存在", "未找到对应的短链或内容，请检查访问地址是否正确。")
		return
	}

	effective := resources.ComputeEffectiveStatus(resources.EffectiveStatusInput{
		DomainState: entry.DomainState,
		State:       entry.State,
		Review:      entry.Review,
		ActiveFrom:  entry.ActiveFrom,
		ExpiresAt:   entry.ExpiresAt,
		MaxClicks:   entry.MaxClicks,
		UsedCount:   entry.UsedCount,
		ConsumedAt:  entry.ConsumedAt,
		HasPassword: entry.HasPassword,
		Now:         time.Now().UTC(),
	})

	// 严格门禁：未审核、已暂停、已封禁、已过期、需密码等一律不泄露 Location
	switch effective {
	case "active":
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Location", entry.TargetURL)
		w.WriteHeader(http.StatusFound)
		return
	case "pending_review":
		s.renderStatusPage(w, r, http.StatusLocked, "链接正在安全审核中", "该链接尚未通过安全检查，暂时无法访问，请稍后再试。")
	case "review_error":
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "安全审核暂未完成", "该链接当前无法确认安全性，已暂时停止分发。")
	case "paused":
		s.renderStatusPage(w, r, http.StatusGone, "链接已暂停", "该链接已由发布者暂停访问。")
	case "blocked":
		s.renderStatusPage(w, r, http.StatusUnavailableForLegalReasons, "链接已被限制访问", "该链接因违反平台安全或使用规范已被停用。")
	case "expired", "exhausted", "deleted":
		s.renderStatusPage(w, r, http.StatusGone, "链接已失效", "该链接已过期、已删除或达到访问上限。")
	case "scheduled":
		s.renderStatusPage(w, r, http.StatusNotFound, "链接尚未生效", "该链接尚未到可访问时间，请稍后再试。")
	case "password_required":
		s.renderStatusPage(w, r, http.StatusForbidden, "需要访问密码", "该链接受访问密码保护，请在授权页面输入密码后查看。")
	default:
		s.renderStatusPage(w, r, http.StatusNotFound, "链接不可用", "该链接当前无法访问。")
	}
}

func resolveHost(rawHost, defaultShortHost string) string {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	// 本地回环联调时直接映射到默认公共短域 s.gojet.test
	if host == "" || host == "127.0.0.1" || host == "localhost" {
		return strings.ToLower(defaultShortHost)
	}
	return host
}

func (s *Service) lookupDB(ctx context.Context, host, slug string) (RouteEntry, error) {
	var e RouteEntry
	var resID uuid.UUID
	var targetURL *string
	err := s.Pool.QueryRow(ctx, `
		SELECT r.id, d.state, r.state, r.review, r.target_url,
		       r.active_from, r.expires_at, r.max_clicks, r.used_count, r.consumed_at,
		       (r.access_hash IS NOT NULL AND r.access_hash <> ''),
		       r.version, r.policy_version
		FROM addresses a
		JOIN domains d ON d.id = a.domain_id
		JOIN resources r ON r.id = a.resource_id
		WHERE d.hostname = $1 AND a.slug = $2 AND a.status IN ('primary','alias')
		  AND d.region = $3
	`, host, slug, s.Config.Region).Scan(
		&resID, &e.DomainState, &e.State, &e.Review, &targetURL,
		&e.ActiveFrom, &e.ExpiresAt, &e.MaxClicks, &e.UsedCount, &e.ConsumedAt,
		&e.HasPassword, &e.Version, &e.PolicyVersion,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RouteEntry{Found: false, CachedAt: time.Now().UTC()}, nil
		}
		return RouteEntry{}, err
	}
	e.Found = true
	e.ResourceID = resID.String()
	if targetURL != nil {
		e.TargetURL = *targetURL
	}
	e.CachedAt = time.Now().UTC()
	return e, nil
}

func (s *Service) getL1(key string) (RouteEntry, bool) {
	s.mu.RLock()
	item, ok := s.l1[key]
	s.mu.RUnlock()
	if !ok || time.Now().UTC().After(item.expiresAt) {
		return RouteEntry{}, false
	}
	return item.entry, true
}

func (s *Service) setL1(key string, e RouteEntry) {
	ttl := l1TTL
	if !e.Found {
		ttl = negativeTTL
	}
	s.mu.Lock()
	s.l1[key] = l1Item{entry: e, expiresAt: time.Now().UTC().Add(ttl)}
	if e.Found && e.ResourceID != "" {
		if s.resToKeys[e.ResourceID] == nil {
			s.resToKeys[e.ResourceID] = make(map[string]struct{})
		}
		s.resToKeys[e.ResourceID][key] = struct{}{}
	}
	s.mu.Unlock()
}

func (s *Service) getL2(ctx context.Context, key string) (RouteEntry, bool) {
	if s.Redis == nil {
		return RouteEntry{}, false
	}
	raw, err := s.Redis.Get(ctx, redisKeyPrefix+key).Bytes()
	if err != nil {
		return RouteEntry{}, false
	}
	var e RouteEntry
	if err := json.Unmarshal(raw, &e); err != nil {
		return RouteEntry{}, false
	}
	return e, true
}

func (s *Service) setL2(ctx context.Context, key string, e RouteEntry) {
	if s.Redis == nil {
		return
	}
	ttl := l2TTL
	if !e.Found {
		ttl = negativeTTL
	}
	b, err := json.Marshal(e)
	if err == nil {
		_ = s.Redis.Set(ctx, redisKeyPrefix+key, b, ttl).Err()
	}
}

func (s *Service) renderStatusPage(w http.ResponseWriter, r *http.Request, code int, title, detail string) {
	reportURL := strings.TrimRight(s.Config.WebOrigin, "/") + "/abuse"
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	if r.Method == http.MethodHead {
		return
	}
	page := fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s · Linketic</title>
<style>
body{margin:0;background:#f4f6fa;color:#172033;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
main{max-width:460px;width:100%%;background:#fff;border:1px solid #dce1e9;border-radius:12px;padding:32px;box-shadow:0 4px 16px rgba(15,23,42,.05)}
h1{font-size:22px;margin:0 0 12px}
p{margin:0 0 20px;color:#475569}
footer{font-size:13px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:14px}
a{color:#1649c6;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>%s</h1>
<p>%s</p>
<footer>由 Linketic 提供访问状态提示 · <a href="%s">举报异常链接</a></footer>
</main>
</body>
</html>`, htmltpl.EscapeString(title), htmltpl.EscapeString(title), htmltpl.EscapeString(detail), htmltpl.EscapeString(reportURL))
	_, _ = w.Write([]byte(page))
}
