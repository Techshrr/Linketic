package webhooks_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/moderation"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/staff"
	"github.com/linketic/linketic/internal/webhooks"
)

type receivedHook struct {
	Path       string
	Event      string
	DeliveryID string
	AttemptID  string
	Timestamp  string
	SigVersion string
	KeyVersion string
	Signature  string
	Body       []byte
	Envelope   webhooks.Envelope
}

type mockReceiver struct {
	srv     *httptest.Server
	client  *http.Client
	mu      sync.Mutex
	calls   []receivedHook
	handler func(path string, attempt int, r *http.Request) int
	perPath map[string]int
}

func newMockReceiver(t *testing.T, handler func(path string, attempt int, r *http.Request) int) *mockReceiver {
	t.Helper()
	mr := &mockReceiver{
		handler: handler,
		perPath: make(map[string]int),
	}
	mr.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mr.mu.Lock()
		mr.perPath[r.URL.Path]++
		attempt := mr.perPath[r.URL.Path]
		var env webhooks.Envelope
		_ = json.Unmarshal(body, &env)
		mr.calls = append(mr.calls, receivedHook{
			Path:       r.URL.Path,
			Event:      r.Header.Get("X-Linketic-Event"),
			DeliveryID: r.Header.Get("X-Linketic-Delivery"),
			AttemptID:  r.Header.Get("X-Linketic-Attempt"),
			Timestamp:  r.Header.Get("X-Linketic-Timestamp"),
			SigVersion: r.Header.Get("X-Linketic-Signature-Version"),
			KeyVersion: r.Header.Get("X-Linketic-Key-Version"),
			Signature:  r.Header.Get("X-Linketic-Signature"),
			Body:       body,
			Envelope:   env,
		})
		fn := mr.handler
		mr.mu.Unlock()

		status := http.StatusNoContent
		if fn != nil {
			status = fn(r.URL.Path, attempt, r)
		}
		if status == -1 {
			// 模拟服务端超时（等待客户端 context deadline 触发）
			<-r.Context().Done()
			return
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(mr.srv.Close)

	baseRT := mr.srv.Client().Transport
	mr.client = &http.Client{
		Timeout: 400 * time.Millisecond,
		Transport: rtFunc(func(req *http.Request) (*http.Response, error) {
			target := mr.srv.URL + req.URL.RequestURI()
			cloned, err := http.NewRequestWithContext(req.Context(), req.Method, target, req.Body)
			if err != nil {
				return nil, err
			}
			cloned.Header = req.Header.Clone()
			return baseRT.RoundTrip(cloned)
		}),
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return mr
}

func (mr *mockReceiver) snapshot() []receivedHook {
	mr.mu.Lock()
	defer mr.mu.Unlock()
	out := make([]receivedHook, len(mr.calls))
	copy(out, mr.calls)
	return out
}

func (mr *mockReceiver) verifySig(t *testing.T, rec receivedHook, secret string) {
	t.Helper()
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%s.%s", rec.Timestamp, rec.Body)))
	want := fmt.Sprintf("t=%s,v1=%s", rec.Timestamp, hex.EncodeToString(mac.Sum(nil)))
	if rec.Signature != want {
		t.Fatalf("HMAC 签名校验失败: event=%s got=%q want=%q", rec.Event, rec.Signature, want)
	}
	if rec.DeliveryID == "" || rec.Envelope.ID != rec.DeliveryID {
		t.Fatalf("X-Linketic-Delivery 与顶层 id 不一致: header=%q body.id=%q", rec.DeliveryID, rec.Envelope.ID)
	}
	if rec.Envelope.Event != rec.Event {
		t.Fatalf("事件头与载荷 event 不一致: header=%q body.event=%q", rec.Event, rec.Envelope.Event)
	}
}

type rtFunc func(*http.Request) (*http.Response, error)

func (f rtFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

type testEnv struct {
	pool       *pgxpool.Pool
	rdb        *goredis.Client
	cipher     *crypto.Cipher
	encKeyB64  string
	freePlanID uuid.UUID
	proPlanID  uuid.UUID
	shortDomID uuid.UUID
}

func setupTestEnv(t *testing.T) *testEnv {
	t.Helper()
	dsn := os.Getenv("POSTGRES_DSN")
	if dsn == "" {
		t.Fatal("缺少 POSTGRES_DSN 环境变量，拒绝静默跳过测试")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接测试 PG 失败: %v", err)
	}
	t.Cleanup(pool.Close)

	var rdb *goredis.Client
	if rurl := strings.TrimSpace(os.Getenv("REDIS_URL")); rurl != "" {
		opts, err := goredis.ParseURL(rurl)
		if err != nil {
			t.Fatalf("解析 REDIS_URL 失败: %v", err)
		}
		rdb = goredis.NewClient(opts)
		t.Cleanup(func() { _ = rdb.Close() })
	}

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 17)
	}
	encKeyB64 := base64.StdEncoding.EncodeToString(rawKey)
	cipher, err := crypto.NewCipherFromEncoded(encKeyB64)
	if err != nil {
		t.Fatalf("初始化加密器失败: %v", err)
	}

	var freePlanID, proPlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatalf("读取 free 套餐失败: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'pro' LIMIT 1`).Scan(&proPlanID); err != nil {
		proPlanID = freePlanID
	}

	var shortDomID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM domains WHERE workspace_id IS NULL AND purpose = 'short' AND state = 'active' LIMIT 1`).Scan(&shortDomID); err != nil {
		shortDomID = id.NewV7()
		_, err = pool.Exec(ctx, `
			INSERT INTO domains (id, workspace_id, hostname, region, purpose, state, provider, version)
			VALUES ($1, NULL, $2, 'global', 'short', 'active', 'platform', 1)
		`, shortDomID, "s-"+shortDomID.String()[:8]+".test.example")
		if err != nil {
			t.Fatalf("创建测试共享短链域失败: %v", err)
		}
		t.Cleanup(func() {
			_, _ = pool.Exec(context.Background(), `DELETE FROM domains WHERE id = $1`, shortDomID)
		})
	}

	return &testEnv{
		pool:       pool,
		rdb:        rdb,
		cipher:     cipher,
		encKeyB64:  encKeyB64,
		freePlanID: freePlanID,
		proPlanID:  proPlanID,
		shortDomID: shortDomID,
	}
}

type testWorkspace struct {
	wsID   uuid.UUID
	userID uuid.UUID
	email  string
}

func (e *testEnv) newWorkspace(t *testing.T, label string) testWorkspace {
	t.Helper()
	ctx := context.Background()
	wsID := id.NewV7()
	userID := id.NewV7()
	email := label + "-" + wsID.String() + "@example.org"
	emailKey := crypto.SHA256Hex([]byte(email))

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = e.pool.Exec(bg, `DELETE FROM webhook_delivery_attempts WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE workspace_id = $1) OR event_id IN (SELECT id FROM outbox WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM deliveries WHERE event_id IN (SELECT id FROM outbox WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM notifications WHERE user_id = $1`, userID)
		_, _ = e.pool.Exec(bg, `DELETE FROM scans WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1) OR file_id IN (SELECT id FROM files WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN (SELECT id FROM resources WHERE workspace_id = $1) OR entity_id IN (SELECT id FROM domains WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM bio_drafts WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM revisions WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM appeals WHERE user_id = $1`, userID)
		_, _ = e.pool.Exec(bg, `DELETE FROM moderation_actions WHERE object_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM access_grants WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM resource_tags WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM tags WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM addresses WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM resources WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM files WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM uploads WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM domain_checks WHERE domain_id IN (SELECT id FROM domains WHERE workspace_id = $1)`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM domains WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM jobs WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM webhook_endpoints WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = e.pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, userID)
		_, _ = e.pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
	})

	if _, err := e.pool.Exec(ctx, `
		INSERT INTO users (id, display_name, state)
		VALUES ($1, 'WH Tester', 'active')
	`, userID); err != nil {
		t.Fatalf("创建测试用户失败: %v", err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
		VALUES ($1, $2, $3, $4, now(), true)
	`, id.NewV7(), userID, email, emailKey); err != nil {
		t.Fatalf("创建测试邮箱失败: %v", err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, region, plan_id, state)
		VALUES ($1, 'WH Test WS', $2, 'global', $3, 'active')
	`, wsID, "wh-"+wsID.String(), e.proPlanID); err != nil {
		t.Fatalf("创建测试空间失败: %v", err)
	}
	if _, err := e.pool.Exec(ctx, `
		INSERT INTO members (workspace_id, user_id, role)
		VALUES ($1, $2, 'owner')
	`, wsID, userID); err != nil {
		t.Fatalf("创建成员失败: %v", err)
	}
	return testWorkspace{wsID: wsID, userID: userID, email: email}
}

func (e *testEnv) addHook(t *testing.T, wsID uuid.UUID, urlStr, secret string, events []string, active bool) uuid.UUID {
	t.Helper()
	hid := id.NewV7()
	cipherText, err := e.cipher.Encrypt([]byte(secret), webhooks.AAD(hid))
	if err != nil {
		t.Fatalf("加密 webhook secret 失败: %v", err)
	}
	if _, err := e.pool.Exec(context.Background(), `
		INSERT INTO webhook_endpoints (id, workspace_id, url, secret_cipher, events, active)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, hid, wsID, urlStr, cipherText, events, active); err != nil {
		t.Fatalf("插入 webhook 端点失败: %v", err)
	}
	return hid
}

func (e *testEnv) drainWebhooks(t *testing.T, dispatcher *webhooks.Dispatcher) int {
	t.Helper()
	ctx := context.Background()
	handled := 0
	for {
		var recs []outbox.Record
		err := tx.WithTx(ctx, e.pool, func(pgtx pgx.Tx) error {
			b, err := outbox.ClaimBatchForTopics(ctx, pgtx, []string{webhooks.TopicDispatch}, 50, 30*time.Second)
			if err != nil {
				return err
			}
			recs = b
			return nil
		})
		if err != nil {
			t.Fatalf("抢占 webhook.dispatch 失败: %v", err)
		}
		if len(recs) == 0 {
			return handled
		}
		for _, r := range recs {
			if err := dispatcher.HandleOutbox(ctx, r); err != nil {
				t.Fatalf("Dispatcher.HandleOutbox 失败: %v", err)
			}
			handled++
		}
	}
}

func (e *testEnv) allEvents(t *testing.T, wsID uuid.UUID) []outbox.Record {
	t.Helper()
	rows, err := e.pool.Query(context.Background(), `
		SELECT id, workspace_id, topic, business_key, payload, attempts, created_at
		FROM outbox
		WHERE workspace_id = $1 AND topic = $2
		ORDER BY created_at, id
	`, wsID, webhooks.TopicDispatch)
	if err != nil {
		t.Fatalf("查询 outbox 失败: %v", err)
	}
	defer rows.Close()
	var out []outbox.Record
	for rows.Next() {
		var r outbox.Record
		if err := rows.Scan(&r.ID, &r.WorkspaceID, &r.Topic, &r.BusinessKey, &r.Payload, &r.Attempts, &r.CreatedAt); err != nil {
			t.Fatalf("扫描 outbox 失败: %v", err)
		}
		out = append(out, r)
	}
	return out
}

func TestWebhookEnqueueRoutingRollbackAndDisableSemantics(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	wsA := env.newWorkspace(t, "wsa")
	wsB := env.newWorkspace(t, "wsb")
	secretA := "whsec_secret_alpha_999"

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	mr := newMockReceiver(t, nil)

	// wsA 订阅 resource.created，wsB 订阅 resource.created，另有不订阅该事件的端点。
	env.addHook(t, wsA.wsID, "https://hooks.receiver.example/wsa-created", secretA, []string{webhooks.EventResourceCreated}, true)
	env.addHook(t, wsA.wsID, "https://hooks.receiver.example/wsa-domain", "whsec_domain_only", []string{webhooks.EventDomainActive}, true)
	env.addHook(t, wsB.wsID, "https://hooks.receiver.example/wsb-created", "whsec_wsb_secret", []string{webhooks.EventResourceCreated}, true)

	// 1. 业务事务回滚绝不入队。
	rbResID := id.NewV7()
	err := tx.WithTx(ctx, env.pool, func(pgtx pgx.Tx) error {
		if err := webhooks.EnqueueEvent(ctx, pgtx, true, wsA.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(rbResID), map[string]any{
			"resource_id": rbResID.String(),
			"secret":      secretA,
			"email":       wsA.email,
		}); err != nil {
			return err
		}
		return fmt.Errorf("force rollback")
	})
	if err == nil {
		t.Fatal("预期事务强制回滚")
	}
	if evs := env.allEvents(t, wsA.wsID); len(evs) != 0 {
		t.Fatalf("事务回滚后 outbox 不应留下事件，实际 %d", len(evs))
	}

	// 2. 无匹配端点不写入 outbox。
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, wsA.wsID, webhooks.EventFileScanned, webhooks.FileScannedKey(id.NewV7()), map[string]any{}); err != nil {
		t.Fatalf("无匹配端点入队应返回 nil: %v", err)
	}
	if evs := env.allEvents(t, wsA.wsID); len(evs) != 0 {
		t.Fatalf("无匹配端点时不应产生 outbox 行，实际 %d", len(evs))
	}

	// 3. 总开关 false 写入已终结记录（suppressed），重开开关绝不群发历史事件。
	offResID := id.NewV7()
	if err := webhooks.EnqueueEvent(ctx, env.pool, false, wsA.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(offResID), map[string]any{
		"resource_id": offResID.String(),
		"status":      "active",
	}); err != nil {
		t.Fatalf("关闭开关入队 suppressed 记录失败: %v", err)
	}
	var finishedAt *time.Time
	var errCode string
	if err := env.pool.QueryRow(ctx, `SELECT finished_at, last_error_code FROM outbox WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, webhooks.ResourceCreatedKey(offResID)).Scan(&finishedAt, &errCode); err != nil {
		t.Fatalf("未找到 suppressed outbox 记录: %v", err)
	}
	if finishedAt == nil || errCode != webhooks.ErrDisabled.Error() {
		t.Fatalf("suppressed 记录应立即终结且错误码为 %s: fin=%v code=%q", webhooks.ErrDisabled.Error(), finishedAt, errCode)
	}

	// 重开开关消费，不应发送那条历史 suppressed 事件。
	dispOn := &webhooks.Dispatcher{Pool: env.pool, Cipher: env.cipher, Enabled: true, HTTPClient: mr.client, Logger: logger}
	if n := env.drainWebhooks(t, dispOn); n != 0 {
		t.Fatalf("重开开关后不应领取已终结历史事件，实际 %d", n)
	}
	if len(mr.snapshot()) != 0 {
		t.Fatalf("重开开关不应外发历史事件")
	}

	// 4. 遗留未完结积压在消费端 Enabled=false 时会被彻底终结且 0 外发。
	legacyResID := id.NewV7()
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, wsA.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(legacyResID), map[string]any{
		"resource_id": legacyResID.String(),
		"secret":      secretA,
		"content":     "TOP_SECRET_TEXT",
	}); err != nil {
		t.Fatalf("写入遗留积压事件失败: %v", err)
	}
	dispOff := &webhooks.Dispatcher{Pool: env.pool, Cipher: env.cipher, Enabled: false, HTTPClient: mr.client, Logger: logger}
	env.drainWebhooks(t, dispOff)
	if len(mr.snapshot()) != 0 {
		t.Fatalf("消费端 Enabled=false 严禁外发请求")
	}
	if err := env.pool.QueryRow(ctx, `SELECT finished_at, last_error_code FROM outbox WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, webhooks.ResourceCreatedKey(legacyResID)).Scan(&finishedAt, &errCode); err != nil {
		t.Fatalf("查询遗留事件失败: %v", err)
	}
	if finishedAt == nil || errCode != webhooks.ErrDisabled.Error() {
		t.Fatalf("遗留积压未被终结: fin=%v code=%q", finishedAt, errCode)
	}

	// 5. 超 MaxEventAge 的陈旧事件直接放弃不外发。
	oldResID := id.NewV7()
	oldKey := webhooks.ResourceCreatedKey(oldResID)
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, wsA.wsID, webhooks.EventResourceCreated, oldKey, map[string]any{
		"resource_id": oldResID.String(),
	}); err != nil {
		t.Fatalf("写入陈旧事件失败: %v", err)
	}
	_, _ = env.pool.Exec(ctx, `UPDATE outbox SET created_at = now() - interval '25 hours' WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, oldKey)
	env.drainWebhooks(t, dispOn)
	if len(mr.snapshot()) != 0 {
		t.Fatalf("超龄事件严禁外发")
	}
	if err := env.pool.QueryRow(ctx, `SELECT last_error_code FROM outbox WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, oldKey).Scan(&errCode); err != nil || errCode != "webhook_event_expired" {
		t.Fatalf("陈旧事件错误码不符: code=%q err=%v", errCode, err)
	}

	// 6. 同空间匹配 + 跨空间隔离 + 零敏感信息泄漏。
	liveResID := id.NewV7()
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, wsA.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(liveResID), map[string]any{
		"resource_id": liveResID.String(),
		"status":      "active",
		"secret":      secretA,
		"password":    "PLAIN_PW_MUST_NOT_LEAK",
		"email":       wsA.email,
		"content":     "PRIVATE_BODY_MUST_NOT_LEAK",
	}); err != nil {
		t.Fatalf("写入正常事件失败: %v", err)
	}
	env.drainWebhooks(t, dispOn)
	got := mr.snapshot()
	if len(got) != 1 || got[0].Path != "/wsa-created" {
		t.Fatalf("期望仅命中 wsA 匹配端点 /wsa-created，实际 %+v", got)
	}
	mr.verifySig(t, got[0], secretA)

	// 审计/队列/日志零明文敏感信息断言。
	bodyStr := string(got[0].Body)
	logStr := logBuf.String()
	for _, needle := range []string{secretA, "PLAIN_PW_MUST_NOT_LEAK", wsA.email, "PRIVATE_BODY_MUST_NOT_LEAK"} {
		if strings.Contains(bodyStr, needle) || strings.Contains(logStr, needle) {
			t.Fatalf("出站载荷或日志泄漏了敏感内容: %q", needle)
		}
	}
}

func TestWebhookPerEndpointRetryIsolationAndStopOnDisable(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	ws := env.newWorkspace(t, "retry")

	secOK := "whsec_ep_ok_1"
	sec5xx := "whsec_ep_5xx_2"
	secTimeout := "whsec_ep_to_3"
	secDisabled := "whsec_ep_dis_4"

	epOK := env.addHook(t, ws.wsID, "https://hooks.receiver.example/ok", secOK, []string{webhooks.EventResourceCreated}, true)
	ep5xx := env.addHook(t, ws.wsID, "https://hooks.receiver.example/flaky", sec5xx, []string{webhooks.EventResourceCreated}, true)
	epTO := env.addHook(t, ws.wsID, "https://hooks.receiver.example/timeout", secTimeout, []string{webhooks.EventResourceCreated}, true)
	epDis := env.addHook(t, ws.wsID, "https://hooks.receiver.example/disabled", secDisabled, []string{webhooks.EventResourceCreated}, true)

	var flakyHits, timeoutHits int32
	mr := newMockReceiver(t, func(path string, attempt int, r *http.Request) int {
		switch path {
		case "/ok":
			return http.StatusOK
		case "/flaky":
			n := atomic.AddInt32(&flakyHits, 1)
			if n == 1 {
				return http.StatusServiceUnavailable
			}
			return http.StatusNoContent
		case "/timeout":
			atomic.AddInt32(&timeoutHits, 1)
			return -1
		default:
			return http.StatusOK
		}
	})

	// 仅在投递前停用 epDis，验证不会外发。
	_, _ = env.pool.Exec(ctx, `UPDATE webhook_endpoints SET active = false WHERE id = $1`, epDis)

	resID := id.NewV7()
	key := webhooks.ResourceCreatedKey(resID)
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, ws.wsID, webhooks.EventResourceCreated, key, map[string]any{
		"resource_id": resID.String(),
		"status":      "active",
	}); err != nil {
		t.Fatalf("入队失败: %v", err)
	}

	now := time.Now().UTC()
	disp := &webhooks.Dispatcher{
		Pool:            env.pool,
		Cipher:          env.cipher,
		Enabled:         true,
		HTTPClient:      mr.client,
		BackoffSchedule: []time.Duration{150 * time.Millisecond, 150 * time.Millisecond},
		MaxAttempts:     2,
		Now:             func() time.Time { return now },
	}

	// 第 1 轮：epOK 成功终结；ep5xx 503 待重试；epTO 超时(http_status=NULL) 待重试；epDis 未发送。
	env.drainWebhooks(t, disp)
	// 在重试前新增一个端点，验证绝不补发给事后新建的端点！
	epLate := env.addHook(t, ws.wsID, "https://hooks.receiver.example/late", "whsec_late", []string{webhooks.EventResourceCreated}, true)

	// 模拟退避时间到达并执行第 2 轮。
	now = now.Add(500 * time.Millisecond)
	_, _ = env.pool.Exec(ctx, `UPDATE outbox SET available_at = now() - interval '1 second' WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key)
	env.drainWebhooks(t, disp)

	calls := mr.snapshot()
	countByPath := make(map[string]int)
	deliveriesByPath := make(map[string][]string)
	for _, c := range calls {
		countByPath[c.Path]++
		deliveriesByPath[c.Path] = append(deliveriesByPath[c.Path], c.DeliveryID)
	}
	if countByPath["/ok"] != 1 {
		t.Fatalf("成功端点不应重发，实际发送 %d 次", countByPath["/ok"])
	}
	if countByPath["/flaky"] != 2 {
		t.Fatalf("5xx 端点应重试至成功（共 2 次），实际 %d 次", countByPath["/flaky"])
	}
	if deliveriesByPath["/flaky"][0] != deliveriesByPath["/flaky"][1] {
		t.Fatalf("重试投递必须携带相同的 X-Linketic-Delivery 供去重: %v", deliveriesByPath["/flaky"])
	}
	if countByPath["/timeout"] != 2 {
		t.Fatalf("超时端点应达上限共尝试 2 次，实际 %d 次", countByPath["/timeout"])
	}
	if countByPath["/disabled"] != 0 {
		t.Fatalf("已停用端点不应外发，实际 %d 次", countByPath["/disabled"])
	}
	if countByPath["/late"] != 0 {
		t.Fatalf("事后新建端点不应收到历史事件补发，实际 %d 次", countByPath["/late"])
	}

	// 校验数据库最终状态机。
	var eventID uuid.UUID
	var outboxFin *time.Time
	if err := env.pool.QueryRow(ctx, `SELECT id, finished_at FROM outbox WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key).Scan(&eventID, &outboxFin); err != nil {
		t.Fatalf("查询 outbox 终态失败: %v", err)
	}
	if outboxFin == nil {
		t.Fatal("所有端点均已终结，outbox 应标记 finished_at")
	}

	checkDeliv := func(eid uuid.UUID, wantAttempts int, wantStatus *int) {
		t.Helper()
		var att int
		var st *int
		var fin *time.Time
		if err := env.pool.QueryRow(ctx, `SELECT attempts, http_status, finished_at FROM deliveries WHERE endpoint_id = $1 AND event_id = $2`, eid, eventID).Scan(&att, &st, &fin); err != nil {
			t.Fatalf("查询 delivery 失败 (%s): %v", eid, err)
		}
		if att != wantAttempts || fin == nil {
			t.Fatalf("delivery 终态不符 (%s): attempts=%d(want %d) fin=%v", eid, att, wantAttempts, fin)
		}
		if (wantStatus == nil) != (st == nil) || (wantStatus != nil && *st != *wantStatus) {
			t.Fatalf("delivery http_status 不符 (%s): got=%v want=%v", eid, st, wantStatus)
		}
	}
	s200, s204 := 200, 204
	checkDeliv(epOK, 1, &s200)
	checkDeliv(ep5xx, 2, &s204)
	checkDeliv(epTO, 2, nil)

	var lateCount int
	_ = env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM deliveries WHERE endpoint_id = $1 AND event_id = $2`, epLate, eventID).Scan(&lateCount)
	if lateCount != 0 {
		t.Fatalf("事后新建端点不应生成旧事件 delivery 行")
	}

	// 验证进程重启租约过期恢复（先模拟第一次尝试后崩溃租约到期，再推进退避完成重投并终结）。
	resID2 := id.NewV7()
	key2 := webhooks.ResourceCreatedKey(resID2)
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, ws.wsID, webhooks.EventResourceCreated, key2, map[string]any{"resource_id": resID2.String()}); err != nil {
		t.Fatalf("入队重启测试事件失败: %v", err)
	}
	_, _ = env.pool.Exec(ctx, `UPDATE outbox SET lease_until = now() - interval '2 seconds', attempts = 1 WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key2)
	env.drainWebhooks(t, disp)
	// epTO 仍在退避重试窗口内，推进时钟后再执行第 2 轮使其达上限终结。
	now = now.Add(500 * time.Millisecond)
	_, _ = env.pool.Exec(ctx, `UPDATE outbox SET available_at = now() - interval '1 second' WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key2)
	env.drainWebhooks(t, disp)
	var fin2 *time.Time
	_ = env.pool.QueryRow(ctx, `SELECT finished_at FROM outbox WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key2).Scan(&fin2)
	if fin2 == nil {
		t.Fatal("租约过期恢复后事件应成功处理并终结")
	}
}

func TestWebhookAllWiredBusinessEntrypoints(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	ws := env.newWorkspace(t, "wired")
	secret := "whsec_all_events_123"
	allEvents := []string{
		webhooks.EventResourceCreated,
		webhooks.EventResourceUpdated,
		webhooks.EventResourceDeleted,
		webhooks.EventDomainVerified,
		webhooks.EventDomainActive,
		webhooks.EventFileScanned,
		webhooks.EventFileRejected,
	}
	env.addHook(t, ws.wsID, "https://hooks.receiver.example/all", secret, allEvents, true)

	mr := newMockReceiver(t, nil)
	disp := &webhooks.Dispatcher{Pool: env.pool, Cipher: env.cipher, Enabled: true, HTTPClient: mr.client}

	// --- 准备 resources.Service（EnableWebhooks=true） ---
	resSvc := resources.NewService(env.pool, env.rdb, "s.test.example", "f.test.example", "test")
	resSvc.Cipher = env.cipher
	resSvc.SetEnableWebhooks(true)

	// 1. m4 handleCreateFile -> resource.created
	upCleanID := id.NewV7()
	fileCleanID := id.NewV7()
	_, err := env.pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, content_type, declared_bytes, state, expires_at)
		VALUES ($1, $2, $3, 'guide.pdf', $4, 'application/pdf', 1024, 'completed', now() + interval '1 hour')
	`, upCleanID, ws.wsID, ws.userID, "test/"+upCleanID.String())
	if err != nil {
		t.Fatalf("插入 upload(clean) 失败: %v", err)
	}
	_, err = env.pool.Exec(ctx, `
		INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, filename, media_type, size_bytes, sha256, scan)
		VALUES ($1, $2, $3, 's3', 'test-bucket', $4, 'guide.pdf', 'application/pdf', 1024, $5, 'clean')
	`, fileCleanID, ws.wsID, upCleanID, "test/"+upCleanID.String(), strings.Repeat("a", 64))
	if err != nil {
		t.Fatalf("插入 file(clean) 失败: %v", err)
	}
	callCreate := func(body string) (int, string) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+ws.wsID.String()+"/resources", strings.NewReader(body))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", ws.wsID.String())
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: ws.userID, State: "active"}))
		rec := httptest.NewRecorder()
		resSvc.HandleCreate(rec, req)
		var resp struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &resp)
		return rec.Code, resp.ID
	}
	code, fileResID := callCreate(fmt.Sprintf(`{"domain_id":"%s","resource_type":"file","file_id":"%s","file_meta":{"disposition":"attachment"},"title":"Guide PDF"}`, env.shortDomID, fileCleanID))
	if code != http.StatusCreated || fileResID == "" {
		t.Fatalf("handleCreateFile 失败: code=%d", code)
	}

	// 2. m4 handleCreateText -> resource.created（确保正文绝不进 webhook）
	textSecretBody := "SUPER_PRIVATE_NOTE_BODY_XYZ"
	code, textResID := callCreate(fmt.Sprintf(`{"domain_id":"%s","resource_type":"text","title":"Secret Note","content_payload":{"format":"plain","content":"%s","editable":false,"burn":false}}`, env.shortDomID, textSecretBody))
	if code != http.StatusCreated || textResID == "" {
		t.Fatalf("handleCreateText 失败: code=%d", code)
	}

	// 3. m5 handleCreateBio -> resource.created
	code, bioResIDStr := callCreate(fmt.Sprintf(`{"domain_id":"%s","resource_type":"bio","title":"My Bio","content_payload":{"schema_version":1,"profile":{"display_name":"Tester"},"theme":{"preset_id":"minimal_light","layout":"list"},"blocks":[{"id":"%s","type":"link","visible":true,"data":{"label":"Site","url":"https://example.org"}}]}}`, env.shortDomID, id.NewV7()))
	if code != http.StatusCreated || bioResIDStr == "" {
		t.Fatalf("handleCreateBio 失败: code=%d", code)
	}
	bioResID := uuid.MustParse(bioResIDStr)

	// 4. moderation.CSVWorker -> resource.created
	csvJobID := id.NewV7()
	_, err = env.pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'csv_import', 'queued')`, csvJobID, ws.wsID, ws.userID)
	if err != nil {
		t.Fatalf("插入 csv job 失败: %v", err)
	}
	csvPayload, _ := json.Marshal(moderation.CSVImportPayload{
		JobID:       csvJobID.String(),
		WorkspaceID: ws.wsID.String(),
		ActorID:     ws.userID.String(),
		DomainID:    env.shortDomID.String(),
		Rows:        []moderation.CSVImportRow{{RowNum: 2, TargetURL: "https://example.org/from-csv", Title: "CSV Link"}},
	})
	csvW := &moderation.CSVWorker{Pool: env.pool, BlockedHosts: []string{"s.test.example", "f.test.example"}, EnableWebhooks: true}
	if err := csvW.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "csv.import", BusinessKey: "csv:" + csvJobID.String(), Payload: csvPayload}); err != nil {
		t.Fatalf("CSVWorker 失败: %v", err)
	}

	// 5. moderation.BioWorker -> resource.updated（审核通过上线）
	tScanner, err := threat.NewFixtureScanner("test")
	if err != nil {
		t.Fatalf("初始化 threat fixture 失败: %v", err)
	}
	bioPayload, _ := json.Marshal(moderation.BioPublishPayload{
		ResourceID:              bioResID.String(),
		WorkspaceID:             ws.wsID.String(),
		DraftVersion:            1,
		ExpectedResourceVersion: 1,
		Bio:                     json.RawMessage(fmt.Sprintf(`{"schema_version":1,"profile":{"display_name":"Tester Live"},"theme":{"preset_id":"minimal_light","layout":"list"},"blocks":[{"id":"%s","type":"link","visible":true,"data":{"label":"Site","url":"https://example.org"}}]}`, id.NewV7())),
		ActorID:                 ws.userID.String(),
	})
	bioW := &moderation.BioWorker{Pool: env.pool, Redis: env.rdb, Scanner: tScanner, EnableWebhooks: true}
	if err := bioW.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "bio.publish", BusinessKey: "bio_pub:" + bioResID.String(), Payload: bioPayload}); err != nil {
		t.Fatalf("BioWorker 失败: %v", err)
	}

	// 6. moderation.BatchWorker pause -> resource.updated, resume -> resource.updated, delete -> resource.deleted
	batchW := &moderation.BatchWorker{Pool: env.pool, Redis: env.rdb, EnableWebhooks: true}
	for _, action := range []string{"pause", "resume", "delete"} {
		jobID := id.NewV7()
		_, _ = env.pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'batch', 'queued')`, jobID, ws.wsID, ws.userID)
		bp, _ := json.Marshal(moderation.BatchPayload{
			JobID:       jobID.String(),
			WorkspaceID: ws.wsID.String(),
			ActorID:     ws.userID.String(),
			Action:      action,
			ResourceIDs: []string{textResID},
		})
		if err := batchW.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "resources.batch", BusinessKey: "batch:" + jobID.String(), Payload: bp}); err != nil {
			t.Fatalf("BatchWorker(%s) 失败: %v", action, err)
		}
	}

	// 7. moderation.DomainWorker pending -> active 同时触发 domain.verified + domain.active
	customDomID := id.NewV7()
	customHost := "lnk-" + customDomID.String()[24:] + ".example.org"
	_, err = env.pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, region, purpose, state, ownership_record, provider, version)
		VALUES ($1, $2, $3, 'global', 'short', 'pending', 'lk-verify-123', 'cloudflare', 1)
	`, customDomID, ws.wsID, customHost)
	if err != nil {
		t.Fatalf("插入自定义域名失败: %v", err)
	}
	domProv, err := domainadapter.NewFixtureProvider("test")
	if err != nil {
		t.Fatalf("初始化 domain fixture 失败: %v", err)
	}
	dp, _ := json.Marshal(moderation.DomainVerifyPayload{
		DomainID:        customDomID.String(),
		WorkspaceID:     ws.wsID.String(),
		Hostname:        customHost,
		OwnershipRecord: "lk-verify-123",
		TargetCNAME:     "edge.test.example",
		ActorID:         ws.userID.String(),
	})
	domW := &moderation.DomainWorker{Pool: env.pool, Redis: env.rdb, Provider: domProv, Cipher: env.cipher, EnableWebhooks: true}
	if err := domW.HandleVerify(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.verify", BusinessKey: "dv:" + customDomID.String(), Payload: dp}); err != nil {
		t.Fatalf("DomainWorker 失败: %v", err)
	}

	// 8. moderation.FileWorker: clean -> file.scanned, rejected -> file.rejected, error -> 不触发
	fsScanner, err := filescan.NewFixtureScanner("test")
	if err != nil {
		t.Fatalf("初始化 filescan fixture 失败: %v", err)
	}
	fileW := &moderation.FileWorker{Pool: env.pool, Redis: env.rdb, Scanner: fsScanner, Cipher: env.cipher, EnableWebhooks: true}
	insertPendingFile := func(filename string) uuid.UUID {
		uid := id.NewV7()
		fid := id.NewV7()
		_, err := env.pool.Exec(ctx, `
			INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, content_type, declared_bytes, state, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'application/octet-stream', 100, 'completed', now() + interval '1 hour')
		`, uid, ws.wsID, ws.userID, filename, "test/"+uid.String())
		if err != nil {
			t.Fatalf("插入 upload 失败: %v", err)
		}
		_, err = env.pool.Exec(ctx, `
			INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, filename, media_type, size_bytes, sha256, scan)
			VALUES ($1, $2, $3, 's3', 'test-bucket', $4, $5, 'application/octet-stream', 100, $6, 'pending')
		`, fid, ws.wsID, uid, "test/"+uid.String(), filename, strings.Repeat("b", 64))
		if err != nil {
			t.Fatalf("插入 file 失败: %v", err)
		}
		return fid
	}
	fidClean := insertPendingFile("report.pdf")
	fidBad := insertPendingFile("eicar-sample.exe")
	fidErr := insertPendingFile("scanerr-temp.bin")
	for _, item := range []struct {
		fid     uuid.UUID
		wantErr bool
	}{
		{fidClean, false},
		{fidBad, false},
		{fidErr, true},
	} {
		fp, _ := json.Marshal(moderation.FileScanPayload{FileID: item.fid.String(), WorkspaceID: ws.wsID.String()})
		err := fileW.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "file.scan", BusinessKey: "fs:" + item.fid.String(), Payload: fp})
		if item.wantErr && err == nil {
			t.Fatalf("预期 file_scan error 返回重试错误")
		}
		if !item.wantErr && err != nil {
			t.Fatalf("FileWorker 处理失败: %v", err)
		}
	}

	// 9. staff.Service: force_activate 自定义域触发 domain.verified + domain.active；平台域不发；delete 资源触发 resource.deleted；approve/suspend 触发 resource.updated
	staffID := id.NewV7()
	staffSessID := id.NewV7()
	rawSess := "stf_sess_" + staffSessID.String()
	sessDigest := crypto.SHA256Bytes([]byte(rawSess))
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = env.pool.Exec(bg, `DELETE FROM staff_sessions WHERE id = $1`, staffSessID)
		_, _ = env.pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, staffID)
		_, _ = env.pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, staffID)
	})
	_, err = env.pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, email, display_name, active) VALUES ($1, $2, 'super_admin', $3, 'Ops', true)`, staffID, "sub-"+staffID.String(), "ops-"+staffID.String()[:8]+"@example.org")
	if err != nil {
		t.Fatalf("插入 staff 失败: %v", err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO staff_sessions (id, staff_id, digest, mfa_at, expires_at) VALUES ($1, $2, $3, now(), now() + interval '1 hour')`, staffSessID, staffID, sessDigest)
	if err != nil {
		t.Fatalf("插入 staff_sessions 失败: %v", err)
	}
	staffCfg := config.Config{AppEnv: "test", Region: "global", FieldEncryptionKey: env.encKeyB64, ShortHost: "s.test.example", FileHost: "f.test.example"}
	// 传 nil Redis（test 环境允许），避免测试依赖额外 Redis key
	staffSvc, err := staff.NewService(env.pool, nil, staffCfg)
	if err != nil {
		t.Fatalf("创建 staff.Service 失败: %v", err)
	}
	staffSvc.SetEnableWebhooks(true)

	callStaff := func(handler http.HandlerFunc, paramKey, paramVal, body string) int {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		req.AddCookie(&http.Cookie{Name: staff.StaffSessionDevName, Value: rawSess})
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add(paramKey, paramVal)
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		staffSvc.RequireStaff(handler).ServeHTTP(rec, req)
		return rec.Code
	}

	// force_activate 自定义域
	staffDomID := id.NewV7()
	_, err = env.pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, region, purpose, state, provider, version)
		VALUES ($1, $2, $3, 'global', 'short', 'pending', 'cloudflare', 1)
	`, staffDomID, ws.wsID, "stf-"+staffDomID.String()[24:]+".example.org")
	if err != nil {
		t.Fatalf("插入 staff 测试自定义域失败: %v", err)
	}
	if code := callStaff(staffSvc.HandleActDomain, "id", staffDomID.String(), `{"action":"force_activate","reason":"manual verify"}`); code != http.StatusOK {
		t.Fatalf("staff force_activate 自定义域失败: %d", code)
	}
	// force_activate 平台共享域（wsID == nil 不发）
	platDomID := id.NewV7()
	_, err = env.pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, region, purpose, state, provider, version)
		VALUES ($1, NULL, $2, 'global', 'short', 'pending', 'platform', 1)
	`, platDomID, "plat-"+platDomID.String()[24:]+".example.org")
	if err != nil {
		t.Fatalf("插入平台测试域失败: %v", err)
	}
	t.Cleanup(func() {
		_, _ = env.pool.Exec(context.Background(), `DELETE FROM edge_changes WHERE entity_id = $1`, platDomID)
		_, _ = env.pool.Exec(context.Background(), `DELETE FROM domains WHERE id = $1`, platDomID)
	})
	if code := callStaff(staffSvc.HandleActDomain, "id", platDomID.String(), `{"action":"force_activate","reason":"platform ops"}`); code != http.StatusOK {
		t.Fatalf("staff force_activate 平台域失败: %d", code)
	}

	// staff suspend + appeal approve + delete 资源
	if code := callStaff(staffSvc.HandleActResource, "id", fileResID, `{"action":"suspend","reason":"policy check"}`); code != http.StatusOK {
		t.Fatalf("staff suspend 资源失败: %d", code)
	}
	fileResUUID := uuid.MustParse(fileResID)
	otherStaffID := id.NewV7()
	modActID := id.NewV7()
	appealID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = env.pool.Exec(bg, `DELETE FROM appeals WHERE id = $1`, appealID)
		_, _ = env.pool.Exec(bg, `DELETE FROM moderation_actions WHERE id = $1`, modActID)
		_, _ = env.pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, otherStaffID)
	})
	if _, err := env.pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, email, display_name, active) VALUES ($1, $2, 'review', $3, 'Reviewer', true)`, otherStaffID, "sub-"+otherStaffID.String(), "rev-"+otherStaffID.String()[:8]+"@example.org"); err != nil {
		t.Fatalf("插入另一名审核员失败: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO moderation_actions (id, object_kind, object_id, action, reason, agent_id) VALUES ($1, 'resource', $2, 'suspend', 'initial check', $3)`, modActID, fileResUUID, otherStaffID); err != nil {
		t.Fatalf("插入 moderation_actions 失败: %v", err)
	}
	appealBody, _ := env.cipher.Encrypt([]byte("appeal details"), []byte("appeal:"+appealID.String()))
	if _, err := env.pool.Exec(ctx, `INSERT INTO appeals (id, action_id, user_id, body_cipher, state) VALUES ($1, $2, $3, $4, 'open')`, appealID, modActID, ws.userID, appealBody); err != nil {
		t.Fatalf("插入 appeals 失败: %v", err)
	}
	if code := callStaff(staffSvc.HandleDecideAppeal, "id", appealID.String(), `{"action":"approve","reason":"appeal accepted"}`); code != http.StatusOK {
		t.Fatalf("staff HandleDecideAppeal 失败: %d", code)
	}
	if code := callStaff(staffSvc.HandleActResource, "id", fileResID, `{"action":"delete","reason":"cleanup"}`); code != http.StatusOK {
		t.Fatalf("staff delete 资源失败: %d", code)
	}

	// 统一消费全部 webhook.dispatch 并逐条校验签名及事件计数。
	env.drainWebhooks(t, disp)
	got := mr.snapshot()
	counts := make(map[string]int)
	for _, r := range got {
		mr.verifySig(t, r, secret)
		if strings.Contains(string(r.Body), textSecretBody) || strings.Contains(string(r.Body), secret) {
			t.Fatalf("出站载荷泄漏敏感信息: event=%s body=%s", r.Event, string(r.Body))
		}
		if r.Event == webhooks.EventDomainVerified || r.Event == webhooks.EventDomainActive {
			if did, _ := r.Envelope.Data["domain_id"].(string); did == platDomID.String() {
				t.Fatalf("平台共享域绝不应触发自定义域 Webhook 事件: %s", r.Event)
			}
		}
		if r.Event == webhooks.EventFileScanned || r.Event == webhooks.EventFileRejected {
			if fid, _ := r.Envelope.Data["file_id"].(string); fid == fidErr.String() {
				t.Fatalf("VerdictError 不应触发文件 Webhook 事件: %s", r.Event)
			}
		}
		counts[r.Event]++
	}

	// 预期精确计数：
	// resource.created: file(1) + text(1) + bio(1) + csv(1) = 4
	// resource.updated: bio publish(1) + batch pause(1) + batch resume(1) + staff suspend(1) + staff appeal approve(1) = 5
	// resource.deleted: batch delete(1) + staff delete(1) = 2
	// domain.verified: DomainWorker(1) + staff force_activate custom(1) = 2
	// domain.active:   DomainWorker(1) + staff force_activate custom(1) = 2
	// file.scanned:    fidClean(1)
	// file.rejected:   fidBad(1)
	want := map[string]int{
		webhooks.EventResourceCreated: 4,
		webhooks.EventResourceUpdated: 5,
		webhooks.EventResourceDeleted: 2,
		webhooks.EventDomainVerified:  2,
		webhooks.EventDomainActive:    2,
		webhooks.EventFileScanned:     1,
		webhooks.EventFileRejected:    1,
	}
	for ev, wCount := range want {
		if counts[ev] != wCount {
			t.Fatalf("事件 %s 投递次数不符: got=%d want=%d (全部计数: %+v)", ev, counts[ev], wCount, counts)
		}
	}
}
