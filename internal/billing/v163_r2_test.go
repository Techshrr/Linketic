package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestStripeCallbackRefundDedupOrderAndTopupClawback(t *testing.T) {
	stripeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{}`))
	}))
	defer stripeSrv.Close()

	svc, pool, uID, wsID, _ := openBillingRemediationSvc(t, stripeSrv.URL, true)
	ctx := context.Background()
	_, _, _ = svc.Settings.SavePayments(ctx, settings.PaymentsValue{
		BillingMode:       "stripe",
		AllowPaidCheckout: true,
		StripeEnabled:     true,
		StripeAPIBaseURL:  stripeSrv.URL,
	}, strPtr("sk_test_remed_123"), strPtr("whsec_test_remed_123"), nil, nil, false, false, false, false, nil)
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	now := time.Now().UTC()

	// 准备充值账单与已写入的真实退款单 re_real_<sfx>
	topupInvID := id.NewV7()
	chRef := "ch_topup_" + sfx
	reID := "re_real_" + sfx
	if _, err := pool.Exec(ctx, `
		INSERT INTO invoices (id, workspace_id, invoice_no, invoice_type, provider_ref, charge_ref, subtotal_minor, amount_minor, paid_minor, currency, status, payment_method)
		VALUES ($1,$2,$3,'topup',$4,$5,4000,4000,4000,'USD','paid','card')
	`, topupInvID, wsID, "INV-TU-"+sfx, "in_tu_"+sfx, chRef); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `INSERT INTO credit_accounts (user_id, currency, balance_minor) VALUES ($1,'USD',4000) ON CONFLICT (user_id,currency) DO UPDATE SET balance_minor=4000`, uID)
	_, _ = pool.Exec(ctx, `INSERT INTO credit_ledger (id, user_id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor, kind, reason, actor_kind) VALUES ($1,$2,$3,$4,'USD',4000,4000,'topup','seed','system')`, id.NewV7(), uID, wsID, topupInvID)
	_, _ = pool.Exec(ctx, `INSERT INTO refunds (id, invoice_id, amount_minor, provider_ref, reason, status, destination) VALUES ($1,$2,1500,$3,'staff_refund','succeeded','original')`, id.NewV7(), topupInvID, reID)

	postEvent := func(ev map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(ev)
		req := httptest.NewRequest(http.MethodPost, "/callbacks/stripe", bytes.NewReader(raw))
		req.Header.Set("Stripe-Signature", signStripeEvent("whsec_test_remed_123", raw, now))
		rec := httptest.NewRecorder()
		svc.HandleStripeCallback(rec, req)
		return rec
	}

	// 1. charge.refunded 携带已存在的 re_real_<sfx> 与新退款 re_dash_<sfx>（1000）：前者去重不翻倍，后者扣回余额 1000
	r1 := postEvent(map[string]any{
		"id":      "evt_cr_" + sfx,
		"type":    "charge.refunded",
		"created": now.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":              chRef,
				"charge":          chRef,
				"currency":        "usd",
				"amount":          4000,
				"amount_refunded": 2500,
				"metadata":        map[string]string{"workspace_id": wsID.String()},
				"refunds": map[string]any{
					"data": []map[string]any{
						{"id": reID, "amount": 1500, "status": "succeeded"},
						{"id": "re_dash_" + sfx, "amount": 1000, "status": "succeeded"},
					},
				},
			},
		},
	})
	if r1.Code != http.StatusOK {
		t.Fatalf("charge.refunded 处理失败: %d %s", r1.Code, r1.Body.String())
	}
	var sumRefund int64
	_ = pool.QueryRow(ctx, `SELECT COALESCE(SUM(amount_minor),0) FROM refunds WHERE invoice_id=$1 AND status='succeeded'`, topupInvID).Scan(&sumRefund)
	var bal int64
	_ = pool.QueryRow(ctx, `SELECT balance_minor FROM credit_accounts WHERE user_id=$1 AND currency='USD'`, uID).Scan(&bal)
	if sumRefund != 2500 || bal != 3000 {
		t.Fatalf("退款去重或充值扣回错误: sumRefund=%d (want 2500) bal=%d (want 3000)", sumRefund, bal)
	}

	// 2. 乱序 invoice.payment_failed 不得把已 paid 账单改回 open
	paidInvRef := "in_paid_ord_" + sfx
	paidInvID := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO invoices (id, workspace_id, invoice_no, provider_ref, amount_minor, paid_minor, currency, status) VALUES ($1,$2,$3,$4,1000,1000,'USD','paid')`, paidInvID, wsID, "INV-PO-"+sfx, paidInvRef)
	r2 := postEvent(map[string]any{
		"id":      "evt_fail_" + sfx,
		"type":    "invoice.payment_failed",
		"created": now.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":         paidInvRef,
				"amount_due": 1000,
				"currency":   "usd",
				"metadata":   map[string]string{"workspace_id": wsID.String()},
			},
		},
	})
	if r2.Code != http.StatusOK {
		t.Fatalf("invoice.payment_failed 失败: %d %s", r2.Code, r2.Body.String())
	}
	var stPaid string
	_ = pool.QueryRow(ctx, `SELECT status FROM invoices WHERE id=$1`, paidInvID).Scan(&stPaid)
	if stPaid != "paid" {
		t.Fatalf("乱序 invoice.payment_failed 不得覆写 paid，实际 %q", stPaid)
	}

	// 3. invoice.paid 到达已存在 open 账单时必须更新 status='paid'
	openInvRef := "in_open_to_paid_" + sfx
	openInvID := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO invoices (id, workspace_id, invoice_no, provider_ref, amount_minor, currency, status) VALUES ($1,$2,$3,$4,2000,'USD','open')`, openInvID, wsID, "INV-OP-"+sfx, openInvRef)
	r3 := postEvent(map[string]any{
		"id":      "evt_ip_" + sfx,
		"type":    "invoice.paid",
		"created": now.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":          openInvRef,
				"amount_paid": 2000,
				"currency":    "usd",
				"metadata":    map[string]string{"workspace_id": wsID.String(), "plan_tier": "pro"},
			},
		},
	})
	if r3.Code != http.StatusOK {
		t.Fatalf("invoice.paid 失败: %d %s", r3.Code, r3.Body.String())
	}
	var stOpen string
	_ = pool.QueryRow(ctx, `SELECT status FROM invoices WHERE id=$1`, openInvID).Scan(&stOpen)
	if stOpen != "paid" {
		t.Fatalf("invoice.paid 应把 open 更新为 paid，实际 %q", stOpen)
	}
	_ = uuid.Nil
}
