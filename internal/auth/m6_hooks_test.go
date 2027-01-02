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
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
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
