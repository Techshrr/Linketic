package edge

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/resources"
)

const (
	l1TTL                    = 20 * time.Second
	l2TTL                    = 10 * time.Minute
	negativeTTL              = 30 * time.Second
	defaultPolicyFreshLease  = 3 * time.Second
	maxL1RouteEntries        = 20000
	maxL1DomainEntries       = 5000
	redisKeyPrefix           = "lk:edge:route:"
	currentRouteCacheVersion = 3
)

// SocialOG 表示公开且获准展示给预览机器人的 OG 元数据。
type SocialOG struct {
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	ImageURL    string `json:"image_url,omitempty"`
	Approved    bool   `json:"approved,omitempty"`
}

// RoutingConfig 解析 resources.routing jsonb 中与边缘分发有关的字段（v3 支持设备/地域/A/B/透传/归因窗口）。
type RoutingConfig struct {
	UTM                   *resources.UTMFields        `json:"utm,omitempty"`
	HTTPStatus            int                         `json:"http_status,omitempty"`
	ExpirationFallbackURL string                      `json:"expiration_fallback_url,omitempty"`
	SocialOG              SocialOG                    `json:"social_og,omitempty"`
	PassthroughKeys       []string                    `json:"passthrough_keys,omitempty"`
	MobileDeepLinks       *resources.RoutingDevices   `json:"mobile_deep_links,omitempty"`
	GeoTargets            []resources.RoutingGeo      `json:"geo_targets,omitempty"`
	ABTesting             *resources.RoutingABTesting `json:"ab_testing,omitempty"`
	SmartEnabled          bool                        `json:"smart_enabled,omitempty"`
	RuleVersion           int64                       `json:"rule_version,omitempty"`
	AttributionWindowDays int                         `json:"attribution_window_days,omitempty"`
}

// DomainEntry 表示域名级元数据快照（独立于具体 slug 缓存）。
type DomainEntry struct {
	Found       bool   `json:"found"`
	ID          string `json:"id,omitempty"`
	Hostname    string `json:"hostname,omitempty"`
	State       string `json:"state,omitempty"`
	DefaultURL  string `json:"default_url,omitempty"`
	NotFoundURL string `json:"not_found_url,omitempty"`
	Version     int64  `json:"version,omitempty"`
}

// RouteEntry 表示边缘缓存中的版本化短链路由快照。
type RouteEntry struct {
	Found            bool          `json:"found"`
	Tombstone        bool          `json:"tombstone,omitempty"`
	ResourceID       string        `json:"resource_id,omitempty"`
	WorkspaceID      string        `json:"workspace_id,omitempty"`
	RetentionDays    int           `json:"retention_days,omitempty"`
	SmartAllowed     bool          `json:"smart_allowed,omitempty"`
	Kind             string        `json:"kind,omitempty"`
	DomainID         string        `json:"domain_id,omitempty"`
	Hostname         string        `json:"hostname,omitempty"`
	DomainState      string        `json:"domain_state,omitempty"`
	DomainVersion    int64         `json:"domain_version,omitempty"`
	State            string        `json:"state,omitempty"`
	Review           string        `json:"review,omitempty"`
	TargetURL        string        `json:"target_url,omitempty"`
	Routing          RoutingConfig `json:"routing,omitempty"`
	ActiveFrom       *time.Time    `json:"active_from,omitempty"`
	ExpiresAt        *time.Time    `json:"expires_at,omitempty"`
	MaxClicks        *int64        `json:"max_clicks,omitempty"`
	UsedCount        int64         `json:"used_count,omitempty"`
	Burn             bool          `json:"burn,omitempty"`
	Consumed         bool          `json:"consumed,omitempty"`
	ConsumedAt       *time.Time    `json:"consumed_at,omitempty"`
	HasPassword      bool          `json:"has_password,omitempty"`
	Version          int64         `json:"version,omitempty"`
	PolicyVersion    int64         `json:"policy_version,omitempty"`
	FileID           string        `json:"file_id,omitempty"`
	FileScan         string        `json:"file_scan,omitempty"`
	FileDeleted      bool          `json:"file_deleted,omitempty"`
	FileBucket       string        `json:"file_bucket,omitempty"`
	FileObjectKey    string        `json:"file_object_key,omitempty"`
	FileFilename     string        `json:"file_filename,omitempty"`
	FileMediaType    string        `json:"file_media_type,omitempty"`
	FileSizeBytes    int64         `json:"file_size_bytes,omitempty"`
	FileDisposition  string        `json:"file_disposition,omitempty"`
	DownloadFilename string        `json:"download_filename,omitempty"`
	CacheVersion     int           `json:"cache_version,omitempty"`
	CachedAt         time.Time     `json:"cached_at"`
}

type l1Item struct {
	entry     RouteEntry
	expiresAt time.Time
}

type l1DomainItem struct {
	entry     DomainEntry
	expiresAt time.Time
}

// Service 实现访客边缘分发网关：
// - L1（20s 内存）+ L2（10m Redis）+ 负缓存（30s）
// - 策略新鲜租约（默认 3s，支持 EDGE_POLICY_LEASE_MS）：通过 edge_offsets / edge_changes 增量拉取 + Redis Pub/Sub 唤醒
// - 断线保护（AT-033）：同步中断超租约窗口时拒绝提供陈旧授权（返回 503 + Retry-After）
// - 自定义域隔离（AT-032）：未知 Host 返回 421；tombstone 绝不落入 not_found_url
// - 访问密码解锁（POST /_lk/unlock）：资源隔离短效授权 cookie
// - OG / HEAD 脱敏（AT-029）：受保护/未审/暂停/封禁/限次资源绝不泄露 Location、标题、封面或扣次
// - 时间窗与严格 max_clicks（AT-030）：确认页 + 主库事务锁定 + access_claims 去重 + 条件更新
type Service struct {
	Pool                  *pgxpool.Pool
	Redis                 *goredis.Client
	Cipher                *crypto.Cipher
	Storage               *storage.Client
	Analytics             *analytics.Producer
	AnalyticsDailyKey     []byte
	BrandNameProvider     func(ctx context.Context) string
	BrandLogoProvider     func(ctx context.Context) string
	BrandLogoPairProvider func(ctx context.Context) (lightURL, darkURL string)
	BrandFaviconProvider  func(ctx context.Context) string
	Config                config.Config
	Logger                *slog.Logger
	ConsumerKey           string
	PolicyLease           time.Duration
	challengeKey          []byte

	mu                 sync.RWMutex
	l1                 map[string]l1Item
	l1Dom              map[string]l1DomainItem
	resToKeys          map[string]map[string]struct{}
	domToKeys          map[string]map[string]struct{}
	wsToKeys           map[string]map[string]struct{}
	domIDToHost        map[string]string
	lastSyncAt         time.Time
	lastOffsetSeq      int64
	simulatedDown      bool
	simulatedDownUntil time.Time

	smartToggleMu      sync.RWMutex
	smartToggleCached  bool
	smartToggleExpires time.Time
}

// ResolvePolicyLease 从环境变量 EDGE_POLICY_LEASE_MS 解析策略新鲜租约（默认 3s）。
func ResolvePolicyLease() time.Duration {
	raw := strings.TrimSpace(os.Getenv("EDGE_POLICY_LEASE_MS"))
	if raw == "" {
		return defaultPolicyFreshLease
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms < 200 || ms > 60000 {
		return defaultPolicyFreshLease
	}
	return time.Duration(ms) * time.Millisecond
}

// NewService 创建边缘网关服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, cfg config.Config, logger *slog.Logger) *Service {
	var chKey []byte
	if strings.TrimSpace(cfg.SessionSecret) != "" {
		sum := sha256.Sum256([]byte("linketic-edge-challenge:" + cfg.SessionSecret))
		chKey = sum[:]
	} else {
		chKey = make([]byte, 32)
		_, _ = rand.Read(chKey)
	}
	return &Service{
		Pool:              pool,
		Redis:             rdb,
		Config:            cfg,
		Logger:            logger,
		ConsumerKey:       "edge-router:" + cfg.Region + ":default",
		PolicyLease:       ResolvePolicyLease(),
		AnalyticsDailyKey: analytics.EnsureDailyKey(cfg.AnalyticsDailyKey),
		challengeKey:      chKey,
		l1:                make(map[string]l1Item),
		l1Dom:             make(map[string]l1DomainItem),
		resToKeys:         make(map[string]map[string]struct{}),
		domToKeys:         make(map[string]map[string]struct{}),
		wsToKeys:          make(map[string]map[string]struct{}),
		domIDToHost:       make(map[string]string),
	}
}

// StartSyncLoop 启动 edge_changes 周期同步（500ms）与 Redis Pub/Sub 实时唤醒。
func (s *Service) StartSyncLoop(ctx context.Context) {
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

	interval := 500 * time.Millisecond
	if s.PolicyLease > 0 && s.PolicyLease/3 < interval {
		interval = s.PolicyLease / 3
		if interval < 100*time.Millisecond {
			interval = 100 * time.Millisecond
		}
	}
	ticker := time.NewTicker(interval)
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

func (s *Service) isSimulatedDown() bool {
	s.mu.RLock()
	down := s.simulatedDown
	until := s.simulatedDownUntil
	s.mu.RUnlock()
	if !down {
		return false
	}
	if !until.IsZero() && time.Now().UTC().After(until) {
		s.mu.Lock()
		s.simulatedDown = false
		s.simulatedDownUntil = time.Time{}
		s.mu.Unlock()
		return false
	}
	return true
}

// SyncChanges 按 edge_offsets 持久拉取 edge_changes 并幂等失效 L1/L2 资源与域名缓存。
func (s *Service) SyncChanges(ctx context.Context) error {
	if s.isSimulatedDown() {
		return errors.New("policy_sync_simulated_disconnect")
	}

	var lastSeq int64
	err := s.Pool.QueryRow(ctx, `SELECT last_seq FROM edge_offsets WHERE consumer = $1`, s.ConsumerKey).Scan(&lastSeq)
	if errors.Is(err, pgx.ErrNoRows) {
		lastSeq = 0
	} else if err != nil {
		return err
	}

	maxSeq := lastSeq
	var invResources []string
	var invDomains []string
	var invWorkspaces []string
	resSeen := make(map[string]struct{})
	domSeen := make(map[string]struct{})
	wsSeen := make(map[string]struct{})

	// 最多连续拉取 10 批（2000 条），确保断线重连后迅速补齐
	for batch := 0; batch < 10; batch++ {
		rows, err := s.Pool.Query(ctx, `
			SELECT seq, entity, entity_id
			FROM edge_changes
			WHERE seq > $1
			ORDER BY seq ASC
			LIMIT 200
		`, maxSeq)
		if err != nil {
			return err
		}

		count := 0
		for rows.Next() {
			count++
			var seq int64
			var entity string
			var entityID uuid.UUID
			if err := rows.Scan(&seq, &entity, &entityID); err != nil {
				rows.Close()
				return err
			}
			if seq > maxSeq {
				maxSeq = seq
			}
			idStr := entityID.String()
			switch entity {
			case "resource":
				if _, ok := resSeen[idStr]; !ok {
					resSeen[idStr] = struct{}{}
					invResources = append(invResources, idStr)
				}
			case "domain":
				if _, ok := domSeen[idStr]; !ok {
					domSeen[idStr] = struct{}{}
					invDomains = append(invDomains, idStr)
				}
			case "workspace":
				if _, ok := wsSeen[idStr]; !ok {
					wsSeen[idStr] = struct{}{}
					invWorkspaces = append(invWorkspaces, idStr)
				}
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		if count < 200 {
			break
		}
	}

	for _, resID := range invResources {
		s.invalidateResource(ctx, resID)
		s.invalidateResourceAddressKeys(ctx, resID)
	}
	for _, domID := range invDomains {
		s.invalidateDomain(ctx, domID)
	}
	for _, wsID := range invWorkspaces {
		s.invalidateWorkspace(ctx, wsID)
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

// invalidateResourceAddressKeys 在资源新建/更新时清理对应 host/slug 的负缓存或旧缓存。
func (s *Service) invalidateResourceAddressKeys(ctx context.Context, resIDStr string) {
	resID, err := uuid.Parse(resIDStr)
	if err != nil {
		return
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT d.hostname, a.slug
		FROM addresses a
		JOIN domains d ON d.id = a.domain_id
		WHERE a.resource_id = $1
	`, resID)
	if err != nil {
		return
	}
	defer rows.Close()

	var keys []string
	for rows.Next() {
		var h, sl string
		if err := rows.Scan(&h, &sl); err == nil {
			keys = append(keys, strings.ToLower(h)+"/"+strings.ToLower(sl))
		}
	}
	if len(keys) == 0 {
		return
	}
	s.mu.Lock()
	for _, k := range keys {
		delete(s.l1, k)
	}
	s.mu.Unlock()
	if s.Redis != nil {
		for _, k := range keys {
			_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
		}
	}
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

func (s *Service) invalidateDomain(ctx context.Context, domID string) {
	s.mu.Lock()
	keys := s.domToKeys[domID]
	delete(s.domToKeys, domID)
	if host, ok := s.domIDToHost[domID]; ok {
		delete(s.l1Dom, host)
		delete(s.domIDToHost, domID)
	}
	for k := range keys {
		delete(s.l1, k)
	}
	s.mu.Unlock()

	if s.Redis != nil {
		for k := range keys {
			_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
		}
	}
	// 同时按 DB 查询 hostname，保证即使本节点未缓存 domIDToHost 也能精准失效域名元数据
	if parsed, err := uuid.Parse(domID); err == nil {
		var host string
		if err := s.Pool.QueryRow(ctx, `SELECT hostname FROM domains WHERE id = $1`, parsed).Scan(&host); err == nil {
			h := strings.ToLower(host)
			s.mu.Lock()
			delete(s.l1Dom, h)
			// 清除该主机前缀的 L1 缓存（含负缓存）
			prefix := h + "/"
			for k := range s.l1 {
				if strings.HasPrefix(k, prefix) {
					delete(s.l1, k)
					if s.Redis != nil {
						_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
					}
				}
			}
			s.mu.Unlock()
		}
	}
}

func (s *Service) isPolicyFresh() bool {
	if s.isSimulatedDown() {
		return false
	}
	lease := s.PolicyLease
	if lease <= 0 {
		lease = defaultPolicyFreshLease
	}
	s.mu.RLock()
	last := s.lastSyncAt
	s.mu.RUnlock()
	return !last.IsZero() && time.Since(last) <= lease
}

// ensurePolicyFresh 在租约过期时尝试一次即时同步；仍失败则返回错误，严禁继续提供陈旧授权（AT-033）。
func (s *Service) ensurePolicyFresh(ctx context.Context) error {
	if s.isPolicyFresh() {
		return nil
	}
	if s.isSimulatedDown() {
		return errors.New("policy_sync_disconnected")
	}
	syncCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := s.SyncChanges(syncCtx); err != nil {
		return err
	}
	if !s.isPolicyFresh() {
		return errors.New("policy_lease_expired")
	}
	return nil
}

// ServeSlug 处理访客域 GET/HEAD / 与 GET/HEAD /{slug}。
func (s *Service) ServeSlug(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		s.renderStatusPage(w, r, http.StatusMethodNotAllowed, "不支持的请求方式", "请使用 GET 或 HEAD 访问该链接。")
		return
	}

	// AT-033：策略新鲜租约过期且重连同步失败时拒绝提供陈旧授权，返回 503 + Retry-After
	if err := s.ensurePolicyFresh(r.Context()); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	rawSlug := strings.TrimPrefix(r.URL.Path, "/")
	if strings.Contains(rawSlug, "/") {
		s.ServeNotFound(w, r)
		return
	}
	slug := strings.ToLower(strings.TrimSpace(rawSlug))
	host := s.resolveRequestHost(r.Host)

	// AT-032：先校验 Host 是否为本区域已注册域名
	dom, err := s.lookupDomain(r.Context(), host)
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}
	if !dom.Found {
		s.renderStatusPage(w, r, http.StatusMisdirectedRequest, "未绑定的域名", "该域名尚未在本平台完成绑定或不属于当前服务区域。")
		return
	}
	if dom.State != "active" {
		s.renderStatusPage(w, r, http.StatusMisdirectedRequest, "域名不可用", "该域名当前未启用、验证未完成或已解绑。")
		return
	}

	// 根路径处理：若配置了已审核 default_url 则 302 跳转，否则尝试查找 Bio 根地址 slug=''
	if slug == "" && strings.TrimSpace(dom.DefaultURL) != "" && isSafeRedirectURL(dom.DefaultURL, host) {
		setSafeVisitorHeaders(w)
		w.Header().Set("Location", strings.TrimSpace(dom.DefaultURL))
		w.WriteHeader(http.StatusFound)
		return
	}

	cacheKey := host + "/" + slug
	var entry RouteEntry
	var fromCache bool

	if e, ok := s.getL1(cacheKey); ok {
		entry = e
		fromCache = true
	} else if e, ok := s.getL2(r.Context(), cacheKey); ok {
		// 防止旧域名版本或缺少 UTM 的旧版路由缓存回填覆盖（定向刷新，无需清空 Redis）
		if !e.Found || (e.DomainVersion == dom.Version && e.CacheVersion >= currentRouteCacheVersion) {
			entry = e
			fromCache = true
			s.setL1(cacheKey, e)
		}
	}

	if !fromCache {
		e, err := s.lookupRouteDB(r.Context(), dom, slug)
		if err != nil {
			s.renderServiceUnavailable(w, r)
			return
		}
		entry = e
		s.setL1(cacheKey, e)
		s.setL2(r.Context(), cacheKey, e)
	}

	// AT-032：tombstone 地址绝不落入 not_found_url 或跳转
	if entry.Tombstone {
		s.renderStatusPage(w, r, http.StatusGone, "链接已失效", "该地址已被停用或更换，不再提供访问。")
		return
	}

	if !entry.Found {
		// 仅已知 active 域的真正无匹配才允许跳转已审 not_found_url
		if strings.TrimSpace(dom.NotFoundURL) != "" && isSafeRedirectURL(dom.NotFoundURL, host) {
			setSafeVisitorHeaders(w)
			w.Header().Set("Location", strings.TrimSpace(dom.NotFoundURL))
			w.WriteHeader(http.StatusFound)
			return
		}
		s.renderStatusPage(w, r, http.StatusNotFound, "链接不存在", "未找到对应的短链或内容，请检查访问地址是否正确。")
		return
	}

	now := time.Now().UTC()
	effective := resources.ComputeEffectiveStatus(resources.EffectiveStatusInput{
		DomainState: dom.State,
		State:       entry.State,
		Review:      entry.Review,
		ActiveFrom:  entry.ActiveFrom,
		ExpiresAt:   entry.ExpiresAt,
		MaxClicks:   entry.MaxClicks,
		UsedCount:   entry.UsedCount,
		ConsumedAt:  entry.ConsumedAt,
		HasPassword: entry.HasPassword,
		Now:         now,
	})

	isBot := isPreviewBotUA(r.UserAgent())

	// 若需访问密码，先核验资源隔离短效授权 Cookie（HEAD 与预览机器人绝不放行或泄露）
	hasActiveGrant := false
	if effective == "password_required" {
		if r.Method == http.MethodHead || isBot {
			s.renderStatusPage(w, r, http.StatusForbidden, "需要访问密码", "该链接受访问密码保护。")
			return
		}
		ok, gErr := s.hasValidGrant(r.Context(), r, entry.ResourceID, entry.PolicyVersion)
		if gErr != nil {
			s.renderServiceUnavailable(w, r)
			return
		}
		if !ok {
			s.emitStatusEvent(r, entry, http.StatusUnauthorized, "password_required", isBot)
			ch, err := s.signChallenge(challengeClaims{
				DomainID:      dom.ID,
				ResourceID:    entry.ResourceID,
				Slug:          slug,
				PolicyVersion: entry.PolicyVersion,
				Purpose:       "unlock",
			})
			if err != nil {
				s.renderServiceUnavailable(w, r)
				return
			}
			s.renderPasswordPage(w, r, http.StatusForbidden, ch, "")
			return
		}
		// 授权有效，转入正常访问判断（后续仍会校验 max_clicks 等限制）
		effective = "active"
		hasActiveGrant = true
	}

	// 到期处理：仅公开普通 URL（无密码）允许跳转已配置且安全的 expiration_fallback_url
	if effective == "expired" {
		if !entry.HasPassword && r.Method == http.MethodGet && !isBot &&
			strings.TrimSpace(entry.Routing.ExpirationFallbackURL) != "" &&
			isSafeRedirectURL(entry.Routing.ExpirationFallbackURL, host) {
			setSafeVisitorHeaders(w)
			w.Header().Set("Location", strings.TrimSpace(entry.Routing.ExpirationFallbackURL))
			w.WriteHeader(http.StatusFound)
			return
		}
		s.emitStatusEvent(r, entry, http.StatusGone, "expired", isBot)
		s.renderEffectiveDenied(w, r, effective)
		return
	}

	if effective == "exhausted" && entry.Kind == "file" && entry.MaxClicks != nil && entry.ConsumedAt == nil && r.Method != http.MethodHead && !isBot {
		// AT-039：严限次文件在最后一次领取后的 5 分钟内允许同一客户端凭下载会话续传（Range）
		if hasSession, sErr := s.hasValidDownloadSession(r.Context(), r, entry.ResourceID, entry.PolicyVersion); sErr == nil && hasSession {
			s.serveFileResource(w, r, entry, slug, isBot)
			return
		}
	}

	if effective == "exhausted" && entry.Kind == "text" && entry.Burn {
		s.emitStatusEvent(r, entry, http.StatusGone, "exhausted", isBot)
		s.renderStatusPage(w, r, http.StatusGone, "链接已阅后即焚", "该单次分享内容已被读取并永久销毁，无法再次访问。")
		return
	}

	if effective != "active" {
		// AT-029：未审、暂停、封禁、删除、未开始、达上限等一律通用中文页，绝不泄露 Location/私密标题/封面
		s.emitEffectiveDeniedStatus(r, entry, effective, isBot)
		s.renderEffectiveDenied(w, r, effective)
		return
	}

	if entry.Kind == "file" {
		s.serveFileResource(w, r, entry, slug, isBot)
		return
	}
	if entry.Kind == "text" {
		s.serveTextResource(w, r, entry, slug, isBot)
		return
	}
	if entry.Kind == "bio" {
		s.serveBioResource(w, r, entry, hasActiveGrant || entry.HasPassword)
		return
	}

	// AT-030：严格限次访问——HEAD、预览机器人绝不扣次且不泄露 Location；普通 GET 先展示确认页防预取
	if entry.MaxClicks != nil {
		if r.Method == http.MethodHead || isBot {
			s.renderStatusPage(w, r, http.StatusOK, "需要确认访问", "该链接设有访问次数上限，请在浏览器中打开并确认访问。")
			return
		}
		ch, err := s.signChallenge(challengeClaims{
			DomainID:      dom.ID,
			ResourceID:    entry.ResourceID,
			Slug:          slug,
			PolicyVersion: entry.PolicyVersion,
			Purpose:       "claim",
		})
		if err != nil {
			s.renderServiceUnavailable(w, r)
			return
		}
		s.emitStatusEvent(r, entry, http.StatusOK, "confirm_required", isBot)
		s.renderConfirmClaimPage(w, r, ch, id.NewV7().String())
		return
	}

	// 公开、活跃、无密码、无限次的普通 URL：
	// 若预览机器人访问且资源配置了已批准 OG，则返回安全 OG 预览页
	if isBot && entry.Routing.SocialOG.Approved {
		s.renderOGPreviewPage(w, r, entry.Routing.SocialOG)
		return
	}

	dec := s.resolveRouteTarget(r, w, entry, "", r.Method == http.MethodGet && !isBot)
	if r.Method == http.MethodGet {
		s.emitRoutingAnalyticsEvent(r, entry, "click", uint16(dec.RedirectCode), "ok_redirect", isBot, 0, dec.Variant, dec.Kind, dec.RuleVersion)
		if !isBot {
			s.recordConversionClickIfConsented(r, w, entry, dec, isBot)
		}
	}
	setSafeVisitorHeaders(w)
	w.Header().Set("Location", dec.TargetURL)
	w.WriteHeader(dec.RedirectCode)
}

// ServeNotFound 处理非短码匹配路径，先校验域名隔离再返回通用中文页（绝不落入他人默认站点）。
func (s *Service) ServeNotFound(w http.ResponseWriter, r *http.Request) {
	host := s.resolveRequestHost(r.Host)
	dom, err := s.lookupDomain(r.Context(), host)
	if err == nil && !dom.Found {
		s.renderStatusPage(w, r, http.StatusMisdirectedRequest, "未绑定的域名", "该域名尚未在本平台完成绑定或不属于当前服务区域。")
		return
	}
	s.renderStatusPage(w, r, http.StatusNotFound, "链接不存在", "未找到对应的短链或内容，请检查访问地址是否正确。")
}

// HandleDebugDisconnect 仅限 development/test：模拟订阅中断/DB 同步断开以验证 AT-033。
func (s *Service) HandleDebugDisconnect(w http.ResponseWriter, r *http.Request) {
	if !s.Config.IsDevOrTest() {
		s.renderStatusPage(w, r, http.StatusNotFound, "页面不存在", "未找到请求的资源。")
		return
	}
	var body struct {
		Seconds int  `json:"seconds"`
		Down    bool `json:"down"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1024)).Decode(&body)
	var until time.Time
	if body.Seconds > 0 {
		if body.Seconds > 120 {
			body.Seconds = 120
		}
		until = time.Now().UTC().Add(time.Duration(body.Seconds) * time.Second)
	}
	// 同时将 lastSyncAt 回退到超过租约的位置（便于测试立即验证 503 保护）
	s.mu.Lock()
	s.simulatedDown = true
	s.simulatedDownUntil = until
	if s.PolicyLease > 0 {
		s.lastSyncAt = time.Now().UTC().Add(-s.PolicyLease - time.Second)
	}
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"simulated_down": true,
		"until":          until,
		"lease_ms":       s.PolicyLease.Milliseconds(),
	})
}

// HandleDebugReconnect 仅限 development/test：恢复同步并立即按 edge_offsets 补齐 edge_changes。
func (s *Service) HandleDebugReconnect(w http.ResponseWriter, r *http.Request) {
	if !s.Config.IsDevOrTest() {
		s.renderStatusPage(w, r, http.StatusNotFound, "页面不存在", "未找到请求的资源。")
		return
	}
	s.mu.Lock()
	s.simulatedDown = false
	s.simulatedDownUntil = time.Time{}
	s.mu.Unlock()

	syncErr := s.SyncChanges(r.Context())
	s.mu.RLock()
	lastSeq := s.lastOffsetSeq
	lastSync := s.lastSyncAt
	s.mu.RUnlock()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if syncErr != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": syncErr.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":        true,
		"last_seq":  lastSeq,
		"synced_at": lastSync.UTC().Format(time.RFC3339Nano),
	})
}

// HandleDebugState 仅限 development/test：返回边缘策略同步健康快照。
func (s *Service) HandleDebugState(w http.ResponseWriter, r *http.Request) {
	if !s.Config.IsDevOrTest() {
		s.renderStatusPage(w, r, http.StatusNotFound, "页面不存在", "未找到请求的资源。")
		return
	}
	s.mu.RLock()
	lastSeq := s.lastOffsetSeq
	lastSync := s.lastSyncAt
	down := s.simulatedDown
	l1Size := len(s.l1)
	s.mu.RUnlock()

	ageMs := int64(-1)
	if !lastSync.IsZero() {
		ageMs = time.Since(lastSync).Milliseconds()
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"last_seq":       lastSeq,
		"last_sync_at":   lastSync.UTC().Format(time.RFC3339Nano),
		"age_ms":         ageMs,
		"lease_ms":       s.PolicyLease.Milliseconds(),
		"fresh":          s.isPolicyFresh(),
		"simulated_down": down,
		"l1_size":        l1Size,
	})
}

func (s *Service) resolveRequestHost(rawHost string) string {
	return resolveHostForEnv(rawHost, s.Config.ShortHost, s.Config.IsDevOrTest())
}

func resolveHost(rawHost, defaultShortHost string) string {
	return resolveHostForEnv(rawHost, defaultShortHost, true)
}

func resolveHostForEnv(rawHost, defaultShortHost string, allowLoopbackFallback bool) string {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.TrimSuffix(host, ".")
	if allowLoopbackFallback && (host == "" || host == "127.0.0.1" || host == "localhost") {
		return strings.ToLower(defaultShortHost)
	}
	return host
}

func (s *Service) lookupDomain(ctx context.Context, host string) (DomainEntry, error) {
	s.mu.RLock()
	item, ok := s.l1Dom[host]
	s.mu.RUnlock()
	if ok && time.Now().UTC().Before(item.expiresAt) {
		return item.entry, nil
	}

	var domID uuid.UUID
	var entry DomainEntry
	var defURL, nfURL, wsState *string
	err := s.Pool.QueryRow(ctx, `
		SELECT d.id, d.hostname, d.state, d.default_url, d.not_found_url, d.version, w.state
		FROM domains d
		LEFT JOIN workspaces w ON w.id = d.workspace_id
		WHERE d.hostname = $1 AND d.region = $2
	`, host, s.Config.Region).Scan(&domID, &entry.Hostname, &entry.State, &defURL, &nfURL, &entry.Version, &wsState)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			entry = DomainEntry{Found: false, Hostname: host}
			s.mu.Lock()
			s.evictL1DomainsLocked(time.Now().UTC())
			s.l1Dom[host] = l1DomainItem{entry: entry, expiresAt: time.Now().UTC().Add(negativeTTL)}
			s.mu.Unlock()
			return entry, nil
		}
		return DomainEntry{}, err
	}
	if wsState != nil && *wsState != "active" {
		entry.State = "suspended"
	}
	entry.Found = true
	entry.ID = domID.String()
	if defURL != nil {
		entry.DefaultURL = *defURL
	}
	if nfURL != nil {
		entry.NotFoundURL = *nfURL
	}
	s.mu.Lock()
	s.evictL1DomainsLocked(time.Now().UTC())
	s.l1Dom[host] = l1DomainItem{entry: entry, expiresAt: time.Now().UTC().Add(l1TTL)}
	s.domIDToHost[entry.ID] = host
	s.mu.Unlock()
	return entry, nil
}

func (s *Service) lookupRouteDB(ctx context.Context, dom DomainEntry, slug string) (RouteEntry, error) {
	domUUID, err := uuid.Parse(dom.ID)
	if err != nil {
		return RouteEntry{Found: false, CachedAt: time.Now().UTC()}, nil
	}

	var (
		addrStatus    string
		resID         uuid.UUID
		wsID          uuid.UUID
		limitsRaw     []byte
		smartAllowed  bool
		targetURL     *string
		routingRaw    []byte
		payloadRaw    []byte
		fileID        *uuid.UUID
		fileScan      *string
		fileDeletedAt *time.Time
		fileBucket    *string
		fileObjectKey *string
		fileFilename  *string
		fileMediaType *string
		fileSizeBytes *int64
		e             RouteEntry
	)
	err = s.Pool.QueryRow(ctx, `
		SELECT a.status, r.id, r.workspace_id, pv.limits,
		       COALESCE((pv.limits->>'smart')::boolean, false) OR EXISTS (
		           SELECT 1 FROM entitlements ent
		           WHERE ent.workspace_id = w.id
		             AND ent.starts_at <= now()
		             AND (ent.ends_at IS NULL OR ent.ends_at > now())
		             AND COALESCE((ent.benefits->>'smart')::boolean, false)
		       ) AS smart_allowed,
		       r.kind, r.state, r.review, r.target_url, r.routing, r.payload,
		       r.active_from, r.expires_at, r.max_clicks, r.used_count, r.burn, r.consumed_at,
		       (r.access_hash IS NOT NULL AND r.access_hash <> ''),
		       r.version, r.policy_version,
		       f.id, f.scan, f.deleted_at, f.bucket, f.object_key, f.filename, f.media_type, f.size_bytes
		FROM addresses a
		JOIN resources r ON r.id = a.resource_id
		JOIN workspaces w ON w.id = r.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		LEFT JOIN files f ON f.id = r.file_id AND f.workspace_id = r.workspace_id
		WHERE a.domain_id = $1 AND a.slug = $2 AND w.region = $3 AND w.state = 'active'
	`, domUUID, slug, s.Config.Region).Scan(
		&addrStatus, &resID, &wsID, &limitsRaw, &smartAllowed, &e.Kind, &e.State, &e.Review, &targetURL, &routingRaw, &payloadRaw,
		&e.ActiveFrom, &e.ExpiresAt, &e.MaxClicks, &e.UsedCount, &e.Burn, &e.ConsumedAt,
		&e.HasPassword, &e.Version, &e.PolicyVersion,
		&fileID, &fileScan, &fileDeletedAt, &fileBucket, &fileObjectKey, &fileFilename, &fileMediaType, &fileSizeBytes,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RouteEntry{Found: false, DomainID: dom.ID, Hostname: dom.Hostname, DomainVersion: dom.Version, CachedAt: time.Now().UTC()}, nil
		}
		return RouteEntry{}, err
	}
	if addrStatus == "tombstone" {
		return RouteEntry{
			Found:         false,
			Tombstone:     true,
			DomainID:      dom.ID,
			Hostname:      dom.Hostname,
			DomainState:   dom.State,
			DomainVersion: dom.Version,
			ResourceID:    resID.String(),
			CachedAt:      time.Now().UTC(),
		}, nil
	}
	e.Found = true
	e.CacheVersion = currentRouteCacheVersion
	e.ResourceID = resID.String()
	e.WorkspaceID = wsID.String()
	e.RetentionDays = parseRetentionDays(limitsRaw)
	e.SmartAllowed = smartAllowed
	e.DomainID = dom.ID
	e.Hostname = dom.Hostname
	e.DomainState = dom.State
	e.DomainVersion = dom.Version
	if targetURL != nil {
		e.TargetURL = *targetURL
	}
	e.Routing = parseRoutingConfig(routingRaw)
	switch e.Kind {
	case "text":
		// 严禁把密文写入 L1/L2 缓存，仅缓存状态标志
		tp := parseTextPayload(payloadRaw)
		e.Consumed = tp.Consumed || e.ConsumedAt != nil
	case "file":
		fp := parseFilePayload(payloadRaw)
		e.FileDisposition = fp.Disposition
		e.DownloadFilename = fp.DownloadFilename
		if fileID != nil {
			e.FileID = fileID.String()
		}
		if fileScan != nil {
			e.FileScan = *fileScan
		}
		e.FileDeleted = fileDeletedAt != nil
		if fileBucket != nil {
			e.FileBucket = *fileBucket
		}
		if fileObjectKey != nil {
			e.FileObjectKey = *fileObjectKey
		}
		if fileFilename != nil {
			e.FileFilename = *fileFilename
		}
		if fileMediaType != nil {
			e.FileMediaType = *fileMediaType
		}
		if fileSizeBytes != nil {
			e.FileSizeBytes = *fileSizeBytes
		}
	}
	e.CachedAt = time.Now().UTC()
	return e, nil
}

func parseRoutingConfig(raw []byte) RoutingConfig {
	if len(raw) == 0 {
		return RoutingConfig{}
	}
	var rc RoutingConfig
	if err := json.Unmarshal(raw, &rc); err != nil {
		return RoutingConfig{}
	}
	return rc
}

func isSafeRedirectURL(raw, currentHost string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	_, err := resources.ValidateTargetURL(trimmed, []string{currentHost})
	return err == nil
}

func isPreviewBotUA(ua string) bool {
	if ua == "" {
		return false
	}
	lower := strings.ToLower(ua)
	bots := []string{
		"twitterbot", "facebookexternalhit", "facebot", "slackbot",
		"discordbot", "telegrambot", "whatsapp", "linkedinbot",
		"bingpreview", "applebot", "skypeuripreview", "embedly",
		"pinterest", "vkshare", "w3c_validator", "baiduspider",
		"sogou", "360spider", "bytespider",
	}
	for _, b := range bots {
		if strings.Contains(lower, b) {
			return true
		}
	}
	return false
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

func (s *Service) evictL1DomainsLocked(now time.Time) {
	if len(s.l1Dom) < maxL1DomainEntries {
		return
	}
	for k, it := range s.l1Dom {
		if !now.Before(it.expiresAt) {
			if it.entry.ID != "" {
				delete(s.domIDToHost, it.entry.ID)
			}
			delete(s.l1Dom, k)
		}
	}
	if len(s.l1Dom) >= maxL1DomainEntries {
		for k, it := range s.l1Dom {
			if it.entry.ID != "" {
				delete(s.domIDToHost, it.entry.ID)
			}
			delete(s.l1Dom, k)
			if len(s.l1Dom) < maxL1DomainEntries*3/4 {
				break
			}
		}
	}
}

func (s *Service) evictL1RoutesLocked(now time.Time) {
	if len(s.l1) < maxL1RouteEntries {
		return
	}
	removeKey := func(k string, it l1Item) {
		delete(s.l1, k)
		if it.entry.ResourceID != "" {
			if m := s.resToKeys[it.entry.ResourceID]; m != nil {
				delete(m, k)
				if len(m) == 0 {
					delete(s.resToKeys, it.entry.ResourceID)
				}
			}
		}
		if it.entry.DomainID != "" {
			if m := s.domToKeys[it.entry.DomainID]; m != nil {
				delete(m, k)
				if len(m) == 0 {
					delete(s.domToKeys, it.entry.DomainID)
				}
			}
		}
		if it.entry.WorkspaceID != "" {
			if m := s.wsToKeys[it.entry.WorkspaceID]; m != nil {
				delete(m, k)
				if len(m) == 0 {
					delete(s.wsToKeys, it.entry.WorkspaceID)
				}
			}
		}
	}
	for k, it := range s.l1 {
		if !now.Before(it.expiresAt) {
			removeKey(k, it)
		}
	}
	if len(s.l1) >= maxL1RouteEntries {
		for k, it := range s.l1 {
			removeKey(k, it)
			if len(s.l1) < maxL1RouteEntries*3/4 {
				break
			}
		}
	}
}

func (s *Service) setL1(key string, e RouteEntry) {
	ttl := l1TTL
	if !e.Found && !e.Tombstone {
		ttl = negativeTTL
	}
	now := time.Now().UTC()
	s.mu.Lock()
	s.evictL1RoutesLocked(now)
	s.l1[key] = l1Item{entry: e, expiresAt: now.Add(ttl)}
	if e.ResourceID != "" {
		if s.resToKeys[e.ResourceID] == nil {
			s.resToKeys[e.ResourceID] = make(map[string]struct{})
		}
		s.resToKeys[e.ResourceID][key] = struct{}{}
	}
	if e.DomainID != "" {
		if s.domToKeys[e.DomainID] == nil {
			s.domToKeys[e.DomainID] = make(map[string]struct{})
		}
		s.domToKeys[e.DomainID][key] = struct{}{}
	}
	if e.WorkspaceID != "" {
		if s.wsToKeys[e.WorkspaceID] == nil {
			s.wsToKeys[e.WorkspaceID] = make(map[string]struct{})
		}
		s.wsToKeys[e.WorkspaceID][key] = struct{}{}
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
	if !e.Found && !e.Tombstone {
		ttl = negativeTTL
	}
	b, err := json.Marshal(e)
	if err == nil {
		_ = s.Redis.Set(ctx, redisKeyPrefix+key, b, ttl).Err()
	}
}
