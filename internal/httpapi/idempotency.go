package httpapi

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/crypto"
	platidemp "github.com/linketic/linketic/internal/platform/idempotency"
	"github.com/linketic/linketic/internal/platform/tx"
)

const (
	// IdempotencyHeaderName 为客户端幂等键请求头。
	IdempotencyHeaderName = "Idempotency-Key"
	// MaxJSONBodyBytes 为常规控制面 JSON 请求体上限（1 MiB，见 docs/16-api.md）。
	MaxJSONBodyBytes = 1 << 20
)

var validIdempotencyKey = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)

// CachedResponse 表示幂等存储中保存的可重放响应。
type CachedResponse struct {
	Status      int    `json:"status"`
	ContentType string `json:"content_type"`
	Body        []byte `json:"body"`
}

// ReserveStatus 表示幂等预占结果。
type ReserveStatus int

const (
	ReserveProceed ReserveStatus = iota
	ReserveReplay
	ReserveConflict
	ReserveInFlight
)

// ReserveResult 返回幂等预占结果及重放内容。
type ReserveResult struct {
	Status ReserveStatus
	Cached CachedResponse
}

// IdempotencyStore 抽象幂等键存储实现（内存测试实现或 Postgres+Redis 持久化实现）。
type IdempotencyStore interface {
	Reserve(ctx context.Context, principal, operation, key string, bodyDigest []byte, ttl time.Duration) (ReserveResult, error)
	Save(ctx context.Context, principal, operation, key string, resp CachedResponse) error
	Release(ctx context.Context, principal, operation, key string) error
}

// IdempotencyConfig 配置 Idempotency-Key 中间件行为。
type IdempotencyConfig struct {
	TTL           time.Duration
	PrincipalFunc func(r *http.Request) string
	SkipPaths     []string
	Logger        *slog.Logger
}

// DefaultIdempotencyPrincipal 基于已认证主体、Bearer 令牌摘要、会话/前置 Cookie 摘要或客户端来源哈希生成隔离的幂等 principal。
// 严格避免全局共享 "anonymous" 造成跨用户 409 冲突或响应体泄露（ENG-P0-01）。
func DefaultIdempotencyPrincipal(r *http.Request) string {
	if p, ok := AuthPrincipalFromContext(r.Context()); ok {
		if p.APIKeyID != nil {
			return "key:" + p.APIKeyID.String()
		}
		return "user:" + p.UserID.String()
	}
	authHdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authHdr) > 7 && strings.EqualFold(authHdr[:7], "bearer ") {
		raw := strings.TrimSpace(authHdr[7:])
		if raw != "" {
			return "bearer:" + crypto.SHA256Hex([]byte(raw))[:32]
		}
	}
	for _, name := range []string{
		StaffSessionCookieName, StaffSessionDevCookieName, "lk_dev_staff",
		CustomerSessionCookieName, CustomerSessionDevCookieName,
	} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return "sess:" + crypto.SHA256Hex([]byte(name + ":" + strings.TrimSpace(c.Value)))[:32]
		}
	}
	for _, name := range []string{"__Host-lk-pre", "lk_pre"} {
		if c, err := r.Cookie(name); err == nil && strings.TrimSpace(c.Value) != "" {
			return "pre:" + crypto.SHA256Hex([]byte(name + ":" + strings.TrimSpace(c.Value)))[:32]
		}
	}
	host := ClientIP(r)
	if host == "" {
		host = r.RemoteAddr
	}
	return "anon:" + crypto.SHA256Hex([]byte(host + "\x00" + r.UserAgent()))[:32]
}

// Idempotency 中间件实现同键重放与同键异体 409 冲突检测。
// 仅拦截携带 Idempotency-Key 的写操作；无键请求按普通请求透传。
// 响应状态码 >= 500 时释放预占键，不缓存错误结果。
func Idempotency(store IdempotencyStore, cfg IdempotencyConfig) func(http.Handler) http.Handler {
	ttl := cfg.TTL
	if ttl <= 0 {
		ttl = platidemp.DefaultTTL
	}
	principalFn := cfg.PrincipalFunc
	if principalFn == nil {
		principalFn = DefaultIdempotencyPrincipal
	}
	skip := make(map[string]struct{}, len(cfg.SkipPaths))
	for _, p := range cfg.SkipPaths {
		skip[p] = struct{}{}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if store == nil || !isWriteMethod(r.Method) {
				next.ServeHTTP(w, r)
				return
			}
			if _, ok := skip[r.URL.Path]; ok {
				next.ServeHTTP(w, r)
				return
			}
			key := strings.TrimSpace(r.Header.Get(IdempotencyHeaderName))
			if key == "" {
				next.ServeHTTP(w, r)
				return
			}
			if !validIdempotencyKey.MatchString(key) {
				WriteBadRequest(w, r, "Idempotency-Key 格式无效，需为 8–128 位字母、数字或 . _ : -。", map[string]string{
					"Idempotency-Key": "格式无效",
				})
				return
			}

			bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, MaxJSONBodyBytes+1))
			if err != nil {
				WriteBadRequest(w, r, "无法读取请求体，请重试。", nil)
				return
			}
			_ = r.Body.Close()
			if len(bodyBytes) > MaxJSONBodyBytes {
				WritePayloadTooLarge(w, r, "")
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(bodyBytes))

			digest := crypto.SHA256Bytes(bodyBytes)
			principal := principalFn(r)
			operation := r.Method + " " + r.URL.Path

			res, err := store.Reserve(r.Context(), principal, operation, key, digest, ttl)
			if err != nil {
				WriteInternal(w, r)
				return
			}
			switch res.Status {
			case ReserveConflict:
				WriteConflict(w, r, "idempotency_conflict", "幂等键冲突", "相同的 Idempotency-Key 已用于不同的请求内容，请更换新键重试。")
				return
			case ReserveInFlight:
				WriteConflict(w, r, "idempotency_in_flight", "请求正在处理中", "相同的幂等请求仍在处理中，请稍后重试。")
				return
			case ReserveReplay:
				if res.Cached.ContentType != "" {
					w.Header().Set("Content-Type", res.Cached.ContentType)
				}
				w.Header().Set("X-Idempotency-Replay", "true")
				w.Header().Set("Cache-Control", "no-store")
				w.WriteHeader(res.Cached.Status)
				_, _ = w.Write(res.Cached.Body)
				return
			}

			rec := &responseRecorder{
				ResponseWriter: w,
				status:         http.StatusOK,
			}
			completed := false
			defer func() {
				if !completed {
					if err := store.Release(context.Background(), principal, operation, key); err != nil && cfg.Logger != nil {
						cfg.Logger.Warn("释放异常请求幂等键失败", slog.String("operation", operation))
					}
				}
			}()

			next.ServeHTTP(rec, r)
			completed = true

			if rec.status >= 500 || rec.status == http.StatusUnauthorized || rec.status == http.StatusForbidden {
				if err := store.Release(r.Context(), principal, operation, key); err != nil && cfg.Logger != nil {
					cfg.Logger.Warn("释放异常或鉴权失败幂等键失败", slog.String("operation", operation), slog.Int("status", rec.status))
				}
				return
			}
			if err := store.Save(r.Context(), principal, operation, key, CachedResponse{
				Status:      rec.status,
				ContentType: rec.Header().Get("Content-Type"),
				Body:        bytes.Clone(rec.body.Bytes()),
			}); err != nil && cfg.Logger != nil {
				cfg.Logger.Warn("保存幂等响应失败", slog.String("operation", operation), slog.Int("status", rec.status))
			}
		})
	}
}

type responseRecorder struct {
	http.ResponseWriter
	status int
	body   bytes.Buffer
	wrote  bool
}

func (r *responseRecorder) WriteHeader(code int) {
	if r.wrote {
		return
	}
	r.status = code
	r.wrote = true
	r.ResponseWriter.WriteHeader(code)
}

func (r *responseRecorder) Write(p []byte) (int, error) {
	if !r.wrote {
		r.WriteHeader(http.StatusOK)
	}
	r.body.Write(p)
	return r.ResponseWriter.Write(p)
}

// MemoryIdempotencyStore 为线程安全的内存幂等存储（用于单测与无表依赖场景）。
type MemoryIdempotencyStore struct {
	mu      sync.Mutex
	entries map[string]memIdempEntry
	now     func() time.Time
}

type memIdempEntry struct {
	digest    []byte
	cached    CachedResponse
	done      bool
	expiresAt time.Time
}

// NewMemoryIdempotencyStore 创建内存幂等存储。
func NewMemoryIdempotencyStore() *MemoryIdempotencyStore {
	return &MemoryIdempotencyStore{
		entries: make(map[string]memIdempEntry),
		now:     time.Now,
	}
}

func (m *MemoryIdempotencyStore) key(principal, operation, reqKey string) string {
	return principal + "\x00" + operation + "\x00" + reqKey
}

func (m *MemoryIdempotencyStore) Reserve(_ context.Context, principal, operation, reqKey string, bodyDigest []byte, ttl time.Duration) (ReserveResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	k := m.key(principal, operation, reqKey)
	now := m.now().UTC()
	entry, ok := m.entries[k]
	if ok && entry.expiresAt.After(now) {
		if subtle.ConstantTimeCompare(entry.digest, bodyDigest) != 1 {
			return ReserveResult{Status: ReserveConflict}, nil
		}
		if entry.done {
			return ReserveResult{
				Status: ReserveReplay,
				Cached: CachedResponse{
					Status:      entry.cached.Status,
					ContentType: entry.cached.ContentType,
					Body:        bytes.Clone(entry.cached.Body),
				},
			}, nil
		}
		return ReserveResult{Status: ReserveInFlight}, nil
	}

	m.entries[k] = memIdempEntry{
		digest:    bytes.Clone(bodyDigest),
		expiresAt: now.Add(ttl),
	}
	return ReserveResult{Status: ReserveProceed}, nil
}

func (m *MemoryIdempotencyStore) Save(_ context.Context, principal, operation, reqKey string, resp CachedResponse) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	k := m.key(principal, operation, reqKey)
	entry, ok := m.entries[k]
	if !ok {
		return errors.New("幂等键不存在")
	}
	entry.cached = CachedResponse{
		Status:      resp.Status,
		ContentType: resp.ContentType,
		Body:        bytes.Clone(resp.Body),
	}
	entry.done = true
	m.entries[k] = entry
	return nil
}

func (m *MemoryIdempotencyStore) Release(_ context.Context, principal, operation, reqKey string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.entries, m.key(principal, operation, reqKey))
	return nil
}

// PostgresIdempotencyStore 将权威幂等锁与摘要冲突检测持久化到 PostgreSQL idempotency 表，
// 并可选通过 Redis 缓存**非敏感**端点响应体（绝不缓存 /api/v1/auth/*、/api/v1/handoffs* 等含凭据/票据的响应，符合 docs/16-api.md）。
type PostgresIdempotencyStore struct {
	pool  *pgxpool.Pool
	redis *goredis.Client
}

// NewPostgresIdempotencyStore 创建基于 PostgreSQL（可选 Redis 重放缓存）的幂等存储适配器。
func NewPostgresIdempotencyStore(pool *pgxpool.Pool, rdb ...*goredis.Client) *PostgresIdempotencyStore {
	var r *goredis.Client
	if len(rdb) > 0 {
		r = rdb[0]
	}
	return &PostgresIdempotencyStore{pool: pool, redis: r}
}

func isSensitiveReplayOperation(operation string) bool {
	return strings.Contains(operation, "/api/v1/auth/") ||
		strings.Contains(operation, "/api/v1/handoffs") ||
		strings.Contains(operation, "/api/v1/me/mfa/") ||
		strings.Contains(operation, "/api/v1/reports") ||
		strings.Contains(operation, "/api/v1/staff/settings/") ||
		strings.Contains(operation, "/api/v1/staff/system/upgrade") ||
		strings.Contains(operation, "/api/v1/staff/invoices/") ||
		strings.Contains(operation, "/checkout") ||
		strings.Contains(operation, "/invitations") ||
		strings.Contains(operation, "/transfer") ||
		strings.Contains(operation, "/keys") ||
		strings.Contains(operation, "/hooks") ||
		strings.Contains(operation, "/staff/auth/")
}

func redisIdempKey(principal, operation, reqKey string) string {
	return "lk:idem:" + crypto.SHA256Hex([]byte(principal+"\x00"+operation+"\x00"+reqKey))
}

// Reserve 预占或检查幂等键。
func (p *PostgresIdempotencyStore) Reserve(ctx context.Context, principal, operation, reqKey string, bodyDigest []byte, ttl time.Duration) (ReserveResult, error) {
	var out ReserveResult
	err := tx.WithTx(ctx, p.pool, func(pgtx pgx.Tx) error {
		res, err := platidemp.CheckOrReserve(ctx, pgtx, principal, operation, reqKey, bodyDigest, ttl)
		if err != nil {
			return err
		}
		switch res.Status {
		case platidemp.StatusProceed:
			out = ReserveResult{Status: ReserveProceed}
		case platidemp.StatusConflict:
			out = ReserveResult{Status: ReserveConflict}
		case platidemp.StatusInFlight:
			out = ReserveResult{Status: ReserveInFlight}
		case platidemp.StatusReplay:
			cached := CachedResponse{
				Status:      res.ResponseCode,
				ContentType: "application/json; charset=utf-8",
				Body:        []byte(`{"replayed":true,"id":"` + escapeJSONString(res.ResultRef) + `"}`),
			}
			if p.redis != nil && !isSensitiveReplayOperation(operation) {
				if raw, err := p.redis.Get(ctx, redisIdempKey(principal, operation, reqKey)).Bytes(); err == nil {
					var stored CachedResponse
					if json.Unmarshal(raw, &stored) == nil && len(stored.Body) > 0 {
						cached = stored
					}
				}
			}
			out = ReserveResult{
				Status: ReserveReplay,
				Cached: cached,
			}
		}
		return nil
	})
	return out, err
}

// Save 记录完成状态码与轻量结果引用；仅非敏感端点写入 Redis 重放缓存。
func (p *PostgresIdempotencyStore) Save(ctx context.Context, principal, operation, reqKey string, resp CachedResponse) error {
	resultRef := ""
	if !isSensitiveReplayOperation(operation) && len(resp.Body) > 0 && len(resp.Body) <= 64*1024 {
		var obj struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(resp.Body, &obj) == nil {
			resultRef = obj.ID
		}
		if p.redis != nil {
			if encoded, err := json.Marshal(resp); err == nil {
				_ = p.redis.Set(ctx, redisIdempKey(principal, operation, reqKey), encoded, platidemp.DefaultTTL).Err()
			}
		}
	}
	return platidemp.Complete(ctx, p.pool, principal, operation, reqKey, resultRef, resp.Status)
}

// Release 释放失败或异常的幂等键记录。
func (p *PostgresIdempotencyStore) Release(ctx context.Context, principal, operation, reqKey string) error {
	_, err := p.pool.Exec(ctx, `
		DELETE FROM idempotency
		WHERE principal = $1 AND operation = $2 AND request_key = $3 AND response_code IS NULL
	`, principal, operation, reqKey)
	return err
}

func escapeJSONString(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch r {
		case '\\', '"':
			b.WriteByte('\\')
			b.WriteRune(r)
		default:
			if r >= 0x20 {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}
