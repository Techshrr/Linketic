package billing

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/secrets"
	"github.com/linketic/linketic/internal/settings"
)

func signStripeEvent(secret string, body []byte, now time.Time) string {
	ts := strconv.FormatInt(now.UTC().Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return fmt.Sprintf("t=%s,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}

var billingSettingsLocks sync.Map

func acquireBillingSettingsLock(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, loaded := billingSettingsLocks.LoadOrStore(t, true); loaded {
		// 同一个测试多次调用 openBillingRemediationSvc 时直接复用已持有的会话级锁，避免自锁死
		return
	}
	lockConn, err := pool.Acquire(context.Background())
	if err != nil {
		billingSettingsLocks.Delete(t)
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(context.Background(), `SELECT pg_advisory_lock(781234901234567)`); err != nil {
		lockConn.Release()
		billingSettingsLocks.Delete(t)
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234567)`)
		lockConn.Release()
		billingSettingsLocks.Delete(t)
	})
}

func openBillingRemediationSvc(t *testing.T, stripeBaseURL string, allowPaid bool) (*Service, *pgxpool.Pool, uuid.UUID, uuid.UUID, uuid.UUID) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过计费整改测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", time.Now().UTC().Format(time.RFC3339), nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:              "test",
		Region:              "global",
		AppOrigin:           "http://127.0.0.1:5173",
		BillingMode:         "stripe",
		AllowPaidCheckout:   allowPaid,
		StripeSecretKey:     "sk_test_remed_123",
		StripeAPIBaseURL:    stripeBaseURL,
		StripeWebhookSecret: "whsec_test_remed_123",
		StripePriceMapJSON:  `{"pro:USD:month":"price_pro_usd_m","pro:CNY:month":"price_pro_cny_m"}`,
		SessionSecret:       ds.SessionSecret,
		FieldEncryptionKey:  ds.FieldEncryptionKey,
		AnalyticsDailyKey:   ds.AnalyticsDailyKey,
	}
	svc, err := NewService(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}
	setSvc := settings.NewService(pool, svc.Cipher, cfg)
	svc.Settings = setSvc

	ctx := context.Background()
	// 跨包并行测试互斥锁：每个 *testing.T 仅加锁一次，LIFO 确保 DELETE 清理结束后才解锁释放
	acquireBillingSettingsLock(t, pool)
	userID := id.NewV7()
	wsID := id.NewV7()
	sessID := id.NewV7()
	freePlanID := uuid.MustParse(freePlanIDStr)
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key='payments'`)
		_, _ = pool.Exec(bg, `DELETE FROM provider_events WHERE event_id LIKE $1`, "evt_remed_"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM refunds WHERE invoice_id IN (SELECT id FROM invoices WHERE workspace_id=$1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM billing_checkout_sessions WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id=$1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, userID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '计费测试', 'active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at) VALUES ($1, $2, $3, 1, 'test', now() + interval '1 day', now())`, sessID, userID, []byte("dig-"+sfx)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '计费测试空间', $2, $3, 'global')`, wsID, "ws-bill-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}
	return svc, pool, userID, wsID, sessID
}

func TestP0_03_And_P0_04_StripeCheckoutWebhookAndRefund(t *testing.T) {
	var checkoutHits atomic.Int32
	var refundHasInvoiceParam atomic.Bool
	var refundGotPaymentIntent, refundGotCharge string

	var lastSubMetaWS, lastPIMetaWS string
	stripeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkout/sessions":
			checkoutHits.Add(1)
			lastSubMetaWS = r.PostForm.Get("subscription_data[metadata][workspace_id]")
			lastPIMetaWS = r.PostForm.Get("payment_intent_data[metadata][workspace_id]")
			_, _ = w.Write([]byte(`{"id":"cs_test_remed_1","url":"https://checkout.stripe.com/c/pay/cs_test_remed_1"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/refunds":
			// 严格模拟 Stripe：传 invoice 参数直接 400
			if r.PostForm.Get("invoice") != "" {
				refundHasInvoiceParam.Store(true)
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"parameter_unknown","message":"Received unknown parameter: invoice"}}`))
				return
			}
			refundGotPaymentIntent = r.PostForm.Get("payment_intent")
			refundGotCharge = r.PostForm.Get("charge")
			_, _ = w.Write([]byte(`{"id":"re_test_remed_1"}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/invoices/"):
			_, _ = w.Write([]byte(`{"id":"in_old_1","payment_intent":"pi_resolved_from_inv","charge":"ch_resolved_1","hosted_invoice_url":"https://invoice.stripe.com/i/in_old_1"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer stripeSrv.Close()

	// Part A (P0-03): ALLOW_PAID_CHECKOUT=false 时严禁请求 Stripe
	svcOff, _, uOff, wsOff, sessOff := openBillingRemediationSvc(t, stripeSrv.URL, false)
	var proPlanID, policyID string
	_ = svcOff.Pool.QueryRow(context.Background(), `SELECT id FROM plan_versions WHERE tier='pro' ORDER BY revision DESC LIMIT 1`).Scan(&proPlanID)
	_ = svcOff.Pool.QueryRow(context.Background(), `SELECT id FROM legal_versions WHERE document='terms' LIMIT 1`).Scan(&policyID)
	makeCheckout := func(svc *Service, u, ws, sess uuid.UUID, mode, method, cur string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(CheckoutInput{PlanID: proPlanID, Period: "month", Currency: cur, Method: method, Mode: mode, PolicyID: policyID})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+ws.String()+"/billing/checkout", bytes.NewReader(body))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", ws.String())
		req = req.WithContext(context.WithValue(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: u, SessionID: sess}), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		svc.HandleCheckout(rec, req)
		return rec
	}
	recBlocked := makeCheckout(svcOff, uOff, wsOff, sessOff, "recurring", "card", "USD")
	if recBlocked.Code != http.StatusForbidden || checkoutHits.Load() != 0 {
		t.Fatalf("ALLOW_PAID_CHECKOUT=false 必须返 403 且 Stripe 命中 0: code=%d hits=%d body=%s", recBlocked.Code, checkoutHits.Load(), recBlocked.Body.String())
	}

	// Part B (P0-04): 开启后验证元数据下传 + checkout.session.completed + 无 metadata invoice.paid 关联开通 + 退款用 payment_intent
	svc, pool, uID, wsID, sessID := openBillingRemediationSvc(t, stripeSrv.URL, true)
	_, _, _ = svc.Settings.SavePayments(context.Background(), settings.PaymentsValue{
		BillingMode: "stripe", AllowPaidCheckout: true, StripeEnabled: true, StripeAPIBaseURL: stripeSrv.URL,
		StripePriceMap: map[string]string{"pro:USD:month": "price_pro_usd_m", "pro:CNY:month": "price_pro_cny_m"},
	}, strPtr("sk_test_remed_123"), strPtr("whsec_test_remed_123"), nil, nil, false, false, false, false, nil)
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]

	recOK := makeCheckout(svc, uID, wsID, sessID, "recurring", "card", "USD")
	if recOK.Code != http.StatusOK {
		t.Fatalf("HandleCheckout 失败: %d %s", recOK.Code, recOK.Body.String())
	}
	if lastSubMetaWS != wsID.String() {
		t.Fatalf("订阅模式 Checkout Session 必须透传 subscription_data[metadata][workspace_id]，实际 %q", lastSubMetaWS)
	}
	_ = lastPIMetaWS

	// 1. checkout.session.completed 建立订阅与客户关联
	csPayload, _ := json.Marshal(map[string]any{
		"id":      "evt_remed_" + sfx + "_cs",
		"type":    "checkout.session.completed",
		"created": time.Now().UTC().Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":                  "cs_test_remed_1",
				"client_reference_id": wsID.String(),
				"customer":            "cus_remed_1",
				"subscription":        "sub_remed_" + sfx,
				"payment_status":      "paid",
				"mode":                "subscription",
				"metadata":            map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID, "mode": "recurring"},
			},
		},
	})
	recCS := postStripeCallback(svc, csPayload)
	if recCS.Code != http.StatusOK {
		t.Fatalf("checkout.session.completed 处理失败: %d %s", recCS.Code, recCS.Body.String())
	}

	// 2. invoice.paid 故意不带顶层 metadata（真实 Stripe 行为），仅带 subscription 与 payment_intent/charge
	var proUSDMonth int64
	if err := pool.QueryRow(context.Background(), `SELECT (prices->'USD'->>'month')::bigint FROM plan_versions WHERE id=$1`, proPlanID).Scan(&proUSDMonth); err != nil || proUSDMonth <= 0 {
		t.Fatalf("读取 Pro USD 月付价失败: price=%d err=%v", proUSDMonth, err)
	}
	invPayload, _ := json.Marshal(map[string]any{
		"id":      "evt_remed_" + sfx + "_inv",
		"type":    "invoice.paid",
		"created": time.Now().UTC().Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":             "in_remed_" + sfx,
				"subscription":   "sub_remed_" + sfx,
				"customer":       "cus_remed_1",
				"payment_intent": "pi_remed_" + sfx,
				"charge":         "ch_remed_" + sfx,
				"amount_paid":    proUSDMonth,
				"currency":       "usd",
				"period_start":   time.Now().UTC().Unix(),
				"period_end":     time.Now().UTC().AddDate(0, 1, 0).Unix(),
			},
		},
	})
	recInv := postStripeCallback(svc, invPayload)
	if recInv.Code != http.StatusOK {
		t.Fatalf("invoice.paid 处理失败: %d %s", recInv.Code, recInv.Body.String())
	}
	var currentPlan string
	_ = pool.QueryRow(context.Background(), `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&currentPlan)
	if currentPlan != proPlanID {
		t.Fatalf("首单 invoice.paid 后空间未自动升级到 Pro: got=%s want=%s", currentPlan, proPlanID)
	}

	// 3. 未知订阅的 invoice.paid 绝不能静默返回 200 吞掉
	orphanPayload, _ := json.Marshal(map[string]any{
		"id":      "evt_remed_" + sfx + "_orphan",
		"type":    "invoice.paid",
		"created": time.Now().UTC().Unix(),
		"data": map[string]any{
			"object": map[string]any{"id": "in_orphan_1", "subscription": "sub_unknown_xyz", "amount_paid": 1000, "currency": "usd"},
		},
	})
	recOrphan := postStripeCallback(svc, orphanPayload)
	if recOrphan.Code == http.StatusOK {
		t.Fatalf("无法关联工作空间的 invoice.paid 严禁静默返 200，必须进入对账/重试！")
	}

	// 4. CreateRefund 传旧发票号 in_old_1 时必须先反查 payment_intent，严禁把 invoice=in_old_1 发给 /v1/refunds
	if _, err := svc.Stripe.CreateRefund(context.Background(), "in_old_1", 500, "test", "idem-ref-1"); err != nil {
		t.Fatalf("CreateRefund 处理旧发票号失败: %v", err)
	}
	if refundHasInvoiceParam.Load() || (refundGotPaymentIntent != "pi_resolved_from_inv" && refundGotCharge != "ch_resolved_1") {
		t.Fatalf("CreateRefund 必须使用 payment_intent/charge，不得传 invoice: bad=%v gotPI=%q gotCh=%q", refundHasInvoiceParam.Load(), refundGotPaymentIntent, refundGotCharge)
	}
}

func postStripeCallback(svc *Service, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/callbacks/stripe", bytes.NewReader(body))
	req.Header.Set("Stripe-Signature", signStripeEvent(svc.WebhookSecret, body, time.Now().UTC()))
	rec := httptest.NewRecorder()
	svc.HandleStripeCallback(rec, req)
	return rec
}

func strPtr(s string) *string { return &s }
