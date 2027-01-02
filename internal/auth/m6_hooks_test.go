package auth

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/webhooks"
)

func TestValidateWebhookURL(t *testing.T) {
	okURLs := []string{
		"https://hooks.slack.com/services/T00/B00/XXX",
		"https://example.org/webhook?v=1",
	}
	for _, u := range okURLs {
		if _, err := ValidateWebhookURL(u); err != nil {
			t.Fatalf("合法 HTTPS Webhook 被误拒 %q: %v", u, err)
		}
	}

	badURLs := []string{
		"http://example.org/webhook",
		"https://user:pass@example.org/hook",
		"https://localhost/hook",
		"https://sub.localhost/hook",
		"https://127.0.0.1/hook",
		"https://10.0.0.5/hook",
		"https://192.168.1.1/hook",
		"https://172.16.0.1/hook",
		"https://169.254.169.254/latest/meta-data/",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://100.64.0.1/hook",
		"https://[::1]/hook",
		"https://[fc00::1]/hook",
		"https://internal.local/hook",
		"https://svc.internal/hook",
	}
	for _, u := range badURLs {
		if _, err := ValidateWebhookURL(u); err == nil {
			t.Fatalf("不安全 Webhook URL 未被拦截: %q", u)
		}
	}
}

func TestValidateWebhookEvents(t *testing.T) {
	evs, err := ValidateWebhookEvents([]string{"resource.created", "resource.created", "file.rejected", "domain.active"})
	if err != nil || len(evs) != 3 {
		t.Fatalf("事件白名单去重校验异常: %v err=%v", evs, err)
	}
	if _, err := ValidateWebhookEvents(nil); err == nil {
		t.Fatal("空事件列表必须被拒绝")
	}
	if _, err := ValidateWebhookEvents([]string{"unknown.event"}); err == nil {
		t.Fatal("非白名单事件必须被拒绝")
	}
}

func TestWebhookDeliveryGateAndSignature(t *testing.T) {
	svc := &Service{Config: config.Config{EnableWebhooks: false}}
	_, err := svc.DeliverWebhook(context.Background(), nil, WebhookDeliveryRequest{
		EndpointID: id.NewV7(),
		EventID:    id.NewV7(),
		EventName:  "resource.created",
		TargetURL:  "https://example.org/hook",
		Secret:     "whsec_test",
		Payload:    []byte(`{"id":"1"}`),
	})
	if !errors.Is(err, ErrWebhookDisabled) {
		t.Fatalf("EnableWebhooks=false 时必须拦截投递并返回 ErrWebhookDisabled，实际 %v", err)
	}

	var gotEvent, gotSig, gotTS, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEvent = r.Header.Get("X-Linketic-Event")
		gotSig = r.Header.Get("X-Linketic-Signature")
		gotTS = r.Header.Get("X-Linketic-Timestamp")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	now := time.Unix(1770000000, 0).UTC()
	payload := []byte(`{"event":"resource.created"}`)
	secret := "whsec_secret_123"
	code, err := deliverWebhookSigned(context.Background(), srv.Client(), WebhookDeliveryRequest{
		EndpointID: id.NewV7(),
		EventID:    id.NewV7(),
		EventName:  "resource.created",
		TargetURL:  srv.URL,
		Secret:     secret,
		Payload:    payload,
		Now:        now,
	}, true)
	if err != nil || code != http.StatusNoContent {
		t.Fatalf("签名投递失败: code=%d err=%v", code, err)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.%s", now.Unix(), payload)))
	wantSig := fmt.Sprintf("t=%d,v1=%s", now.Unix(), hex.EncodeToString(mac.Sum(nil)))
	if gotEvent != "resource.created" || gotTS != "1770000000" || gotSig != wantSig || gotBody != string(payload) {
		t.Fatalf("投递头或签名不符: event=%q ts=%q sig=%q want=%q body=%q", gotEvent, gotTS, gotSig, wantSig, gotBody)
	}
}

func TestHandleListHooksDeliverySummaryStates(t *testing.T) {
	dsn := os.Getenv("POSTGRES_DSN")
	if dsn == "" {
		t.Fatal("缺少 POSTGRES_DSN 环境变量，拒绝静默跳过测试")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接测试库失败: %v", err)
	}
	t.Cleanup(pool.Close)

	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 1)
	}
	cipher, err := crypto.NewCipher(keyBytes)
	if err != nil {
		t.Fatalf("初始化加密器失败: %v", err)
	}

	userID := id.NewV7()
	wsID := id.NewV7()
	slug := "hktest-" + wsID.String()

	var freePlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatalf("查询 free 套餐失败: %v", err)
	}

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM webhook_endpoints WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, userID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'Hook Tester', 'active')`, userID); err != nil {
		t.Fatalf("插入测试用户失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1, 'Hooks Test WS', $2, 'global', $3, 'active')`, wsID, slug, freePlanID); err != nil {
		t.Fatalf("插入测试空间失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
		t.Fatalf("插入空间成员失败: %v", err)
	}

	insertHook := func(u string) uuid.UUID {
		hid := id.NewV7()
		sec, err := cipher.Encrypt([]byte("whsec_secret_"+hid.String()[:8]), webhooks.AAD(hid))
		if err != nil {
			t.Fatalf("加密 webhook secret 失败: %v", err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO webhook_endpoints (id, workspace_id, url, secret_cipher, events, active) VALUES ($1, $2, $3, $4, $5, true)`, hid, wsID, u, sec, []string{webhooks.EventResourceCreated}); err != nil {
			t.Fatalf("插入 hook 失败: %v", err)
		}
		return hid
	}

	hNone := insertHook("https://hooks.receiver.example/none")
	hDelivered := insertHook("https://hooks.receiver.example/delivered")
	hRetrying := insertHook("https://hooks.receiver.example/retrying")
	hFailed := insertHook("https://hooks.receiver.example/failed")
	hSuppressed := insertHook("https://hooks.receiver.example/suppressed")

	insertDelivery := func(hid uuid.UUID, evName, lastErr string, attempts int, httpStatus *int, nextAt, finishedAt *time.Time) {
		evID := id.NewV7()
		payload, _ := json.Marshal(map[string]any{"event": evName, "workspace_id": wsID.String()})
		var errArg any
		if lastErr != "" {
			errArg = lastErr
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO outbox (id, workspace_id, topic, business_key, payload, available_at, finished_at, last_error_code)
			VALUES ($1, $2, $3, $4, $5, now(), $6, $7)
		`, evID, wsID, webhooks.TopicDispatch, "test:"+evID.String(), payload, finishedAt, errArg); err != nil {
			t.Fatalf("插入 outbox 失败: %v", err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, hid, evID, attempts, httpStatus, nextAt, finishedAt); err != nil {
			t.Fatalf("插入 delivery 失败: %v", err)
		}
	}

	now := time.Now().UTC()
	next := now.Add(30 * time.Second)
	ok200 := 204
	err503 := 503
	err500 := 500
	insertDelivery(hDelivered, webhooks.EventResourceCreated, "", 1, &ok200, nil, &now)
	insertDelivery(hRetrying, webhooks.EventDomainActive, "http_5xx", 2, &err503, &next, nil)
	insertDelivery(hFailed, webhooks.EventFileRejected, "http_5xx", 5, &err500, nil, &now)
	insertDelivery(hSuppressed, webhooks.EventFileScanned, webhooks.ErrDisabled.Error(), 0, nil, nil, &now)

	callList := func(enabled bool) struct {
		Items           []WebhookDTO `json:"items"`
		DeliveryEnabled bool         `json:"delivery_enabled"`
	} {
		svc := &Service{Pool: pool, Cipher: cipher, Config: config.Config{Region: "global", EnableWebhooks: enabled}}
		req := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/hooks", nil)
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{
			UserID: userID,
			State:  "active",
		}))
		rec := httptest.NewRecorder()
		svc.HandleListHooks(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("HandleListHooks 返回非 200: %d body=%s", rec.Code, rec.Body.String())
		}
		var out struct {
			Items           []WebhookDTO `json:"items"`
			DeliveryEnabled bool         `json:"delivery_enabled"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("解析响应失败: %v", err)
		}
		return out
	}

	respOff := callList(false)
	if respOff.DeliveryEnabled {
		t.Fatal("EnableWebhooks=false 时 delivery_enabled 必须为 false")
	}
	respOn := callList(true)
	if !respOn.DeliveryEnabled {
		t.Fatal("EnableWebhooks=true 时 delivery_enabled 必须为 true")
	}
	if len(respOn.Items) != 5 {
		t.Fatalf("期望 5 个端点，实际 %d", len(respOn.Items))
	}
	byID := make(map[string]WebhookDTO, len(respOn.Items))
	for _, it := range respOn.Items {
		byID[it.ID] = it
	}
	if byID[hNone.String()].LastDelivery != nil {
		t.Fatalf("无投递记录的端点 last_delivery 应为 nil，实际 %+v", byID[hNone.String()].LastDelivery)
	}
	if got := byID[hDelivered.String()].LastDelivery; got == nil || got.Status != "delivered" || got.HTTPStatus == nil || *got.HTTPStatus != 204 || got.Attempts != 1 || got.Event != webhooks.EventResourceCreated {
		t.Fatalf("delivered 摘要不符: %+v", got)
	}
	if got := byID[hRetrying.String()].LastDelivery; got == nil || got.Status != "retrying" || got.HTTPStatus == nil || *got.HTTPStatus != 503 || got.Attempts != 2 || got.NextAt == nil || got.Event != webhooks.EventDomainActive {
		t.Fatalf("retrying 摘要不符: %+v", got)
	}
	if got := byID[hFailed.String()].LastDelivery; got == nil || got.Status != "failed" || got.HTTPStatus == nil || *got.HTTPStatus != 500 || got.Attempts != 5 || got.FinishedAt == nil || got.Event != webhooks.EventFileRejected {
		t.Fatalf("failed 摘要不符: %+v", got)
	}
	if got := byID[hSuppressed.String()].LastDelivery; got == nil || got.Status != "suppressed" || got.HTTPStatus != nil || got.Attempts != 0 || got.Event != webhooks.EventFileScanned {
		t.Fatalf("suppressed 摘要不符: %+v", got)
	}
}

type hookTestRTFunc func(*http.Request) (*http.Response, error)

func (f hookTestRTFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestWebhookLifecycleHandlers(t *testing.T) {
	dsn := os.Getenv("POSTGRES_DSN")
	if dsn == "" {
		t.Fatal("缺少 POSTGRES_DSN 环境变量，拒绝静默跳过测试")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接测试库失败: %v", err)
	}
	t.Cleanup(pool.Close)

	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 33)
	}
	cipher, err := crypto.NewCipher(keyBytes)
	if err != nil {
		t.Fatalf("初始化加密器失败: %v", err)
	}

	var freePlanID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		t.Fatalf("查询 free 套餐失败: %v", err)
	}

	ownerID := id.NewV7()
	adminID := id.NewV7()
	ownerSessID := id.NewV7()
	wsID := id.NewV7()
	otherWsID := id.NewV7()

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM webhook_delivery_attempts WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE workspace_id IN ($1, $2))`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE workspace_id IN ($1, $2))`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id IN ($1, $2)`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id IN ($1, $2)`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM webhook_endpoints WHERE workspace_id IN ($1, $2)`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id IN ($1, $2)`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id IN ($1, $2)`, wsID, otherWsID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE id = $1`, ownerSessID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1, $2)`, ownerID, adminID)
	})

	for _, uid := range []uuid.UUID{ownerID, adminID} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'WH Lifecycle', 'active')`, uid); err != nil {
			t.Fatalf("创建测试用户失败: %v", err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1, 'WH Life A', $2, 'global', $3, 'active')`, wsID, "whl-a-"+wsID.String(), freePlanID); err != nil {
		t.Fatalf("创建测试空间 A 失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1, 'WH Life B', $2, 'global', $3, 'active')`, otherWsID, "whl-b-"+otherWsID.String(), freePlanID); err != nil {
		t.Fatalf("创建测试空间 B 失败: %v", err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, ownerID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`, wsID, adminID)

	// 会话初始无 step_up_at。
	if _, err := pool.Exec(ctx, `
		INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at)
		VALUES ($1, $2, $3, 1, 'test', now() + interval '1 hour', NULL)
	`, ownerSessID, ownerID, crypto.SHA256Bytes([]byte("sess-whl-"+ownerSessID.String()))); err != nil {
		t.Fatalf("创建测试会话失败: %v", err)
	}

	svc := &Service{
		Pool:   pool,
		Cipher: cipher,
		Config: config.Config{Region: "global", EnableWebhooks: true},
	}

	call := func(handler http.HandlerFunc, method, target string, params map[string]string, body string, actor uuid.UUID, sessID uuid.UUID, idemKey string) *httptest.ResponseRecorder {
		var reader io.Reader
		if body != "" {
			reader = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, target, reader)
		if idemKey != "" {
			req.Header.Set(httpapi.IdempotencyHeaderName, idemKey)
		}
		rctx := chi.NewRouteContext()
		for k, v := range params {
			rctx.URLParams.Add(k, v)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{
			UserID:    actor,
			SessionID: sessID,
			State:     "active",
		}))
		rec := httptest.NewRecorder()
		idemp := httpapi.Idempotency(httpapi.NewMemoryIdempotencyStore(), httpapi.IdempotencyConfig{})
		idemp(handler).ServeHTTP(rec, req)
		return rec
	}

	// 1. 创建端点并获取初始明文密钥（临时授予 step-up）。
	_, _ = pool.Exec(ctx, `UPDATE sessions SET step_up_at = now() WHERE id = $1`, ownerSessID)
	createRec := call(svc.HandleCreateHook, http.MethodPost, "/hooks", map[string]string{"wid": wsID.String()},
		`{"url":"https://hooks.receiver.example/life","events":["resource.created"]}`, ownerID, ownerSessID, "idem-create-0001")
	if createRec.Code != http.StatusOK {
		t.Fatalf("创建端点失败: code=%d body=%s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		ID         string `json:"id"`
		Secret     string `json:"secret"`
		KeyVersion int    `json:"key_version"`
	}
	_ = json.Unmarshal(createRec.Body.Bytes(), &created)
	hookID := uuid.MustParse(created.ID)
	initialSecret := created.Secret
	if created.KeyVersion != 1 || !strings.HasPrefix(initialSecret, "whsec_") {
		t.Fatalf("创建返回值异常: %+v", created)
	}

	// 构造 4 条历史记录：delivered、dead_letter、retrying、expired(>7d)、unsubscribed。
	now := time.Now().UTC()
	insertEvt := func(evName string, createdAt time.Time, attempts int, httpStatus *int, errCode, supReason string, finishedAt, deadAt *time.Time, withAttempt bool) uuid.UUID {
		evID := id.NewV7()
		payload, _ := json.Marshal(map[string]any{"event": evName, "workspace_id": wsID.String(), "occurred_at": createdAt.Format(time.RFC3339), "data": map[string]any{"status": "active"}})
		var outboxErr any
		if errCode != "" {
			outboxErr = errCode
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO outbox (id, workspace_id, topic, business_key, payload, created_at, available_at, finished_at, last_error_code)
			VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)
		`, evID, wsID, webhooks.TopicDispatch, "test:"+evID.String(), payload, createdAt, finishedAt, outboxErr); err != nil {
			t.Fatalf("插入 outbox 失败: %v", err)
		}
		var errArg, supArg, attIDArg any
		if errCode != "" {
			errArg = errCode
		}
		if supReason != "" {
			supArg = supReason
		}
		var attID uuid.UUID
		if withAttempt {
			attID = id.NewV7()
			attIDArg = attID
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, last_error_code, last_attempt_id, suppressed_reason, finished_at, dead_letter_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		`, hookID, evID, attempts, httpStatus, errArg, attIDArg, supArg, finishedAt, deadAt); err != nil {
			t.Fatalf("插入 delivery 失败: %v", err)
		}
		if withAttempt {
			_, _ = pool.Exec(ctx, `
				INSERT INTO webhook_delivery_attempts (attempt_id, endpoint_id, event_id, attempt_no, http_status, error_code, is_replay, attempted_at)
				VALUES ($1, $2, $3, 1, $4, $5, false, $6)
			`, attID, hookID, evID, httpStatus, errArg, createdAt)
		}
		return evID
	}

	s200, s500 := 200, 500
	evDelivered := insertEvt(webhooks.EventResourceCreated, now.Add(-1*time.Minute), 1, &s200, "", "", &now, nil, true)
	evDLQ := insertEvt(webhooks.EventResourceCreated, now.Add(-2*time.Minute), 5, &s500, "http_5xx", "", &now, &now, true)
	evRetrying := insertEvt(webhooks.EventResourceCreated, now.Add(-3*time.Minute), 1, &s500, "http_5xx", "", nil, nil, true)
	evExpired := insertEvt(webhooks.EventResourceCreated, now.Add(-8*24*time.Hour), 5, &s500, "http_5xx", "", &now, &now, false)
	evUnsub := insertEvt(webhooks.EventDomainActive, now.Add(-4*time.Minute), 5, &s500, "http_5xx", "", &now, &now, false)
	evSup := insertEvt(webhooks.EventResourceCreated, now.Add(-5*time.Minute), 0, nil, webhooks.ErrDisabled.Error(), webhooks.ErrDisabled.Error(), &now, nil, false)
	_, _, _ = evDelivered, evUnsub, evSup

	// 2. 投递明细鉴权、筛选、分页与脱敏。
	if rec := call(svc.HandleListHookDeliveries, http.MethodGet, "/hooks/"+created.ID+"/deliveries", map[string]string{"wid": wsID.String(), "id": created.ID}, "", adminID, uuid.New(), ""); rec.Code != http.StatusForbidden {
		t.Fatalf("非 owner 访问投递明细预期 403，实得 %d", rec.Code)
	}
	if rec := call(svc.HandleListHookDeliveries, http.MethodGet, "/hooks/"+created.ID+"/deliveries", map[string]string{"wid": otherWsID.String(), "id": created.ID}, "", ownerID, ownerSessID, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("跨空间访问投递明细预期 404，实得 %d", rec.Code)
	}
	dlqRec := call(svc.HandleListHookDeliveries, http.MethodGet, "/hooks/"+created.ID+"/deliveries?status=dead_letter&limit=2", map[string]string{"wid": wsID.String(), "id": created.ID}, "", ownerID, ownerSessID, "")
	if dlqRec.Code != http.StatusOK {
		t.Fatalf("查询 dead_letter 失败: code=%d body=%s", dlqRec.Code, dlqRec.Body.String())
	}
	if strings.Contains(dlqRec.Body.String(), initialSecret) {
		t.Fatal("投递明细响应绝不应含明文密钥")
	}
	var dlqPage struct {
		Items      []HookDeliveryDetailDTO `json:"items"`
		NextCursor *string                 `json:"next_cursor"`
	}
	_ = json.Unmarshal(dlqRec.Body.Bytes(), &dlqPage)
	if len(dlqPage.Items) != 2 || dlqPage.NextCursor == nil {
		t.Fatalf("dead_letter 分页不符: items=%d cursor=%v", len(dlqPage.Items), dlqPage.NextCursor)
	}
	if dlqPage.Items[0].EventID != evDLQ.String() || !dlqPage.Items[0].CanReplay || len(dlqPage.Items[0].AttemptHistory) != 1 {
		t.Fatalf("dead_letter 首条状态不符: %+v", dlqPage.Items[0])
	}
	if dlqPage.Items[1].EventID != evUnsub.String() || dlqPage.Items[1].CanReplay || dlqPage.Items[1].ReplayBlockedReason == nil || *dlqPage.Items[1].ReplayBlockedReason != "event_unsubscribed" {
		t.Fatalf("取消订阅事件阻断原因不符: %+v", dlqPage.Items[1])
	}

	// 3. 人工显式重放全部拒绝路径与防双击。
	// 3a. 无 step-up 拒绝
	_, _ = pool.Exec(ctx, `UPDATE sessions SET step_up_at = NULL WHERE id = $1`, ownerSessID)
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evDLQ.String()}, `{"reason":"no stepup"}`, ownerID, ownerSessID, "idem-replay-stepup"); rec.Code != http.StatusForbidden {
		t.Fatalf("无 step-up 重放预期 403，实得 %d", rec.Code)
	}
	_, _ = pool.Exec(ctx, `UPDATE sessions SET step_up_at = now() WHERE id = $1`, ownerSessID)
	// 3b. 无 Idempotency-Key 拒绝
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evDLQ.String()}, `{"reason":"no idem"}`, ownerID, ownerSessID, ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺少 Idempotency-Key 预期 400，实得 %d", rec.Code)
	}
	// 3c. 全局关闭拒绝
	svcOff := *svc
	svcOff.Config.EnableWebhooks = false
	if rec := call(svcOff.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evDLQ.String()}, `{"reason":"disabled"}`, ownerID, ownerSessID, "idem-replay-off"); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "webhook_delivery_disabled") {
		t.Fatalf("全局关闭重放预期 409 webhook_delivery_disabled，实得 %d %s", rec.Code, rec.Body.String())
	}
	// 3d. 超 7 天保留期拒绝 410
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evExpired.String()}, `{"reason":"expired"}`, ownerID, ownerSessID, "idem-replay-exp"); rec.Code != http.StatusGone {
		t.Fatalf("超 7 天事件重放预期 410，实得 %d %s", rec.Code, rec.Body.String())
	}
	// 3e. 取消订阅事件拒绝 409
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evUnsub.String()}, `{"reason":"unsub"}`, ownerID, ownerSessID, "idem-replay-unsub"); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "event_unsubscribed") {
		t.Fatalf("取消订阅事件重放预期 409，实得 %d %s", rec.Code, rec.Body.String())
	}
	// 3f. 仍在重试中拒绝 409
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evRetrying.String()}, `{"reason":"retrying"}`, ownerID, ownerSessID, "idem-replay-retry"); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "delivery_in_progress") {
		t.Fatalf("进行中事件重放预期 409，实得 %d %s", rec.Code, rec.Body.String())
	}

	// 验证同键双击经 httpapi.Idempotency 中间件返回 X-Idempotency-Replay 且不新增第二条重放。
	sharedStore := httpapi.NewMemoryIdempotencyStore()
	callShared := func(idemKey, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/replay", strings.NewReader(body))
		req.Header.Set(httpapi.IdempotencyHeaderName, idemKey)
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		rctx.URLParams.Add("id", created.ID)
		rctx.URLParams.Add("eventId", evDLQ.String())
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{
			UserID:    ownerID,
			SessionID: ownerSessID,
			State:     "active",
		}))
		rec := httptest.NewRecorder()
		httpapi.Idempotency(sharedStore, httpapi.IdempotencyConfig{})(http.HandlerFunc(svc.HandleReplayHookDelivery)).ServeHTTP(rec, req)
		return rec
	}

	// 3g. 合法重放 + 同键双击幂等 + 不同键并发阻断。
	repOK := callShared("idem-replay-valid-01", `{"reason":"接收端恢复后补发"}`)
	if repOK.Code != http.StatusAccepted {
		t.Fatalf("合法重放预期 202，实得 %d body=%s", repOK.Code, repOK.Body.String())
	}
	repDoubleClick := callShared("idem-replay-valid-01", `{"reason":"接收端恢复后补发"}`)
	if repDoubleClick.Code != http.StatusAccepted || repDoubleClick.Header().Get("X-Idempotency-Replay") != "true" {
		t.Fatalf("同键双击预期命中幂等重放，实得 code=%d replay=%q body=%s", repDoubleClick.Code, repDoubleClick.Header().Get("X-Idempotency-Replay"), repDoubleClick.Body.String())
	}
	var repResp struct {
		EventID       string `json:"event_id"`
		ReplayEventID string `json:"replay_event_id"`
		AttemptID     string `json:"attempt_id"`
		Status        string `json:"status"`
	}
	_ = json.Unmarshal(repOK.Body.Bytes(), &repResp)
	if repResp.EventID != evDLQ.String() || repResp.AttemptID == "" || repResp.Status != "queued" {
		t.Fatalf("重放响应异常: %+v", repResp)
	}
	// 不同键在排队未完成时再点：409 delivery_in_progress。
	repDupDiffKey := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evDLQ.String()}, `{"reason":"双击"}`, ownerID, ownerSessID, "idem-replay-valid-02")
	if repDupDiffKey.Code != http.StatusConflict || !strings.Contains(repDupDiffKey.Body.String(), "delivery_in_progress") {
		t.Fatalf("排队中重复点击重放预期 409，实得 %d %s", repDupDiffKey.Code, repDupDiffKey.Body.String())
	}

	// 4. 密钥轮换（越界拒 -> 24h 双签 -> 真实投递重放验证双签 + X-Linketic-Attempt -> 提前废止 -> 仅新签）。
	if rec := call(svc.HandleRotateHook, http.MethodPost, "/rotate", map[string]string{"wid": wsID.String(), "id": created.ID}, `{"grace_hours":169}`, ownerID, ownerSessID, "idem-rot-bad"); rec.Code != http.StatusBadRequest {
		t.Fatalf("grace_hours 越界预期 400，实得 %d", rec.Code)
	}
	rotRec := call(svc.HandleRotateHook, http.MethodPost, "/rotate", map[string]string{"wid": wsID.String(), "id": created.ID}, `{"grace_hours":24}`, ownerID, ownerSessID, "idem-rot-01")
	if rotRec.Code != http.StatusOK {
		t.Fatalf("密钥轮换失败: code=%d body=%s", rotRec.Code, rotRec.Body.String())
	}
	var rotResp struct {
		Secret              string  `json:"secret"`
		KeyVersion          int     `json:"key_version"`
		PrevSecretExpiresAt *string `json:"prev_secret_expires_at"`
	}
	_ = json.Unmarshal(rotRec.Body.Bytes(), &rotResp)
	newSecret := rotResp.Secret
	if rotResp.KeyVersion != 2 || rotResp.PrevSecretExpiresAt == nil || newSecret == initialSecret {
		t.Fatalf("轮换返回异常: %+v", rotResp)
	}

	// 列表绝不回显明文密钥，但准确显示 key_version=2 与 has_previous_secret=true。
	listRec := call(svc.HandleListHooks, http.MethodGet, "/hooks", map[string]string{"wid": wsID.String()}, "", ownerID, ownerSessID, "")
	if strings.Contains(listRec.Body.String(), initialSecret) || strings.Contains(listRec.Body.String(), newSecret) {
		t.Fatal("HandleListHooks 泄漏了明文密钥")
	}
	if !strings.Contains(listRec.Body.String(), `"has_previous_secret":true`) || !strings.Contains(listRec.Body.String(), `"key_version":2`) {
		t.Fatalf("HandleListHooks 未返回轮换过渡元数据: %s", listRec.Body.String())
	}

	// 消费重放事件，核验 X-Linketic-Delivery、X-Linketic-Attempt、双签与尝试明细。
	var gotDelivery, gotAttempt, gotSig, gotKeyVer string
	var gotBody []byte
	recvSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotDelivery = r.Header.Get("X-Linketic-Delivery")
		gotAttempt = r.Header.Get("X-Linketic-Attempt")
		gotSig = r.Header.Get("X-Linketic-Signature")
		gotKeyVer = r.Header.Get("X-Linketic-Key-Version")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer recvSrv.Close()
	client := &http.Client{
		Timeout: 2 * time.Second,
		Transport: hookTestRTFunc(func(req *http.Request) (*http.Response, error) {
			cloned, _ := http.NewRequestWithContext(req.Context(), req.Method, recvSrv.URL+req.URL.RequestURI(), req.Body)
			cloned.Header = req.Header.Clone()
			return recvSrv.Client().Transport.RoundTrip(cloned)
		}),
	}
	disp := &webhooks.Dispatcher{Pool: pool, Cipher: cipher, Enabled: true, HTTPClient: client}
	var recs []outbox.Record
	if err := tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
		b, err := outbox.ClaimBatchForTopics(ctx, pgtx, []string{webhooks.TopicDispatch}, 10, 30*time.Second)
		if err != nil {
			return err
		}
		recs = b
		return nil
	}); err != nil {
		t.Fatalf("抢占重放队列失败: %v", err)
	}
	for _, r := range recs {
		if r.WorkspaceID != nil && *r.WorkspaceID == wsID {
			if err := disp.HandleOutbox(ctx, r); err != nil {
				t.Fatalf("Dispatcher 执行重放失败: %v", err)
			}
		}
	}
	if gotDelivery != evDLQ.String() || gotAttempt != repResp.AttemptID || gotKeyVer != "2" {
		t.Fatalf("重放投递头不符: delivery=%q(want %q) attempt=%q(want %q) keyVer=%q", gotDelivery, evDLQ.String(), gotAttempt, repResp.AttemptID, gotKeyVer)
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{newSecret}, time.Now().UTC(), webhooks.DefaultSignatureMaxSkew); err != nil {
		t.Fatalf("重放双签用新钥验签失败: %v", err)
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{initialSecret}, time.Now().UTC(), webhooks.DefaultSignatureMaxSkew); err != nil {
		t.Fatalf("重放双签用旧钥验签失败: %v", err)
	}

	// 提前废止旧密钥 -> 审计记录存在，且再次检查无旧密钥。
	revRec := call(svc.HandleRevokePreviousHookSecret, http.MethodPost, "/revoke-prev", map[string]string{"wid": wsID.String(), "id": created.ID}, `{}`, ownerID, ownerSessID, "idem-rev-prev-01")
	if revRec.Code != http.StatusOK || !strings.Contains(revRec.Body.String(), `"revoked":true`) {
		t.Fatalf("废止旧密钥失败: code=%d body=%s", revRec.Code, revRec.Body.String())
	}
	var auditCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE workspace_id = $1 AND event IN ('webhook.delivery_replayed', 'webhook.secret_rotated', 'webhook.previous_secret_revoked')`, wsID).Scan(&auditCount)
	if auditCount != 3 {
		t.Fatalf("预期 3 条生命周期审计日志，实得 %d", auditCount)
	}
	var leakCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE workspace_id = $1 AND (facts::text LIKE $2 OR facts::text LIKE $3)`, wsID, "%"+initialSecret+"%", "%"+newSecret+"%").Scan(&leakCount)
	if leakCount != 0 {
		t.Fatal("审计日志泄漏了明文密钥")
	}

	// 停用端点后重放必须拒 409 endpoint_inactive。
	_, _ = pool.Exec(ctx, `UPDATE webhook_endpoints SET active = false WHERE id = $1`, hookID)
	if rec := call(svc.HandleReplayHookDelivery, http.MethodPost, "/replay", map[string]string{"wid": wsID.String(), "id": created.ID, "eventId": evDLQ.String()}, `{"reason":"inactive"}`, ownerID, ownerSessID, "idem-replay-inact"); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "endpoint_inactive") {
		t.Fatalf("停用端点重放预期 409 endpoint_inactive，实得 %d %s", rec.Code, rec.Body.String())
	}
}
