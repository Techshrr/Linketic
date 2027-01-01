package billing

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/settings"
)

// TestBillingMailHooksAndMailpit 验证 paid / payment_failed / downgrade / refunded / cancelled
// 经真实业务路径入队 outbox、严格幂等去重并通过本地 Mailpit 投递成功（零 SKIP）。
func TestBillingMailHooksAndMailpit(t *testing.T) {
	stripeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer stripeSrv.Close()

	svc, pool, userID, wsID, sessID := openBillingRemediationSvc(t, stripeSrv.URL, true)
	ctx := context.Background()
	_, _, _ = svc.Settings.SavePayments(ctx, settings.PaymentsValue{
		BillingMode: "stripe", AllowPaidCheckout: true, StripeEnabled: true, StripeAPIBaseURL: stripeSrv.URL,
		StripePriceMap: map[string]string{"pro:USD:month": "price_pro_usd_m"},
	}, strPtr("sk_test_remed_123"), strPtr("whsec_test_remed_123"), nil, nil, false, false, false, false, nil)
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	ownerEmail := "billing-mail-" + sfx + "@example.org"
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at)
		VALUES ($1, $2, $3, $4, true, now())
	`, id.NewV7(), userID, ownerEmail, strings.ToLower(ownerEmail)); err != nil {
		t.Fatalf("插入所有者邮箱失败: %v", err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key IN (SELECT business_key FROM outbox WHERE workspace_id=$1 AND topic='mail.send')`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1 AND topic='mail.send'`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, userID)
	})

	var proPlanID string
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier='pro' ORDER BY revision DESC LIMIT 1`).Scan(&proPlanID); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	subRef := "sub_mail_" + sfx
	invPaidRef := "in_mail_paid_" + sfx
	invFailRef := "in_mail_fail_" + sfx
	csPrepaidRef := "cs_mail_pre_" + sfx
	chRefundRef := "ch_mail_ref_" + sfx

	// 1. 首单订阅 checkout.session.completed + invoice.paid -> 触发 paid
	csBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_cs",
		"type":        "checkout.session.completed",
		"api_version": StripeAPIVersion,
		"created":     now.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": "cs_mail_" + sfx, "client_reference_id": wsID.String(),
				"customer": "cus_mail_" + sfx, "subscription": subRef,
				"payment_status": "paid", "mode": "subscription", "currency": "usd",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID, "mode": "recurring"},
			},
		},
	})
	if rec := postStripeCallback(svc, csBody); rec.Code != http.StatusOK {
		t.Fatalf("checkout.session.completed 失败: %d %s", rec.Code, rec.Body.String())
	}

	paidBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_paid",
		"type":        "invoice.paid",
		"api_version": StripeAPIVersion,
		"created":     now.Add(1 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": invPaidRef, "customer": "cus_mail_" + sfx,
				"amount_paid": 2900, "currency": "usd",
				"payment_intent": "pi_mail_" + sfx, "charge": chRefundRef,
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef, "metadata": map[string]string{"plan_id": proPlanID}},
				},
				"lines": map[string]any{
					"data": []map[string]any{{"period": map[string]any{"start": now.Unix(), "end": now.AddDate(0, 1, 0).Unix()}}},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, paidBody); rec.Code != http.StatusOK {
		t.Fatalf("invoice.paid 失败: %d %s", rec.Code, rec.Body.String())
	}
	// 重复投递同一 invoice.paid 不得产生重复邮件
	if rec := postStripeCallback(svc, paidBody); rec.Code != http.StatusOK {
		t.Fatalf("重复 invoice.paid 失败: %d %s", rec.Code, rec.Body.String())
	}

	// 2. 单次预付 checkout.session.completed -> 触发 paid
	preBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_pre",
		"type":        "checkout.session.completed",
		"api_version": StripeAPIVersion,
		"created":     now.Add(2 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": csPrepaidRef, "client_reference_id": wsID.String(),
				"customer": "cus_mail_" + sfx, "payment_intent": "pi_pre_" + sfx,
				"payment_status": "paid", "mode": "payment", "amount_total": 9900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID, "mode": "prepaid"},
			},
		},
	})
	if rec := postStripeCallback(svc, preBody); rec.Code != http.StatusOK {
		t.Fatalf("prepaid checkout.session.completed 失败: %d %s", rec.Code, rec.Body.String())
	}

	// 3. 控制台主动取消自动续费 -> 触发 cancelled
	cancelReq := httptest.NewRequest(http.MethodPost, "/api/v1/workspaces/"+wsID.String()+"/billing/cancel", nil)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wsID.String())
	cancelReq = cancelReq.WithContext(logx.WithRequestID(context.WithValue(httpapi.WithAuthPrincipal(cancelReq.Context(), httpapi.AuthPrincipal{
		UserID: userID, SessionID: sessID, Email: ownerEmail,
	}), chi.RouteCtxKey, rctx), "req-mail-hook-cancel"))
	cancelRec := httptest.NewRecorder()
	svc.HandleCancelPlan(cancelRec, cancelReq)
	if cancelRec.Code != http.StatusOK {
		var cancelFlag bool
		_ = pool.QueryRow(ctx, `SELECT cancel_at_end FROM subscriptions WHERE workspace_id=$1 AND external_id=$2`, wsID, subRef).Scan(&cancelFlag)
		t.Fatalf("HandleCancelPlan 失败: %d cancel_at_end=%v body=%s", cancelRec.Code, cancelFlag, cancelRec.Body.String())
	}

	// 4. invoice.payment_failed -> 触发 payment_failed
	failBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_fail",
		"type":        "invoice.payment_failed",
		"api_version": StripeAPIVersion,
		"created":     now.Add(3 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": invFailRef, "amount_due": 2900, "currency": "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, failBody); rec.Code != http.StatusOK {
		t.Fatalf("invoice.payment_failed 失败: %d %s", rec.Code, rec.Body.String())
	}

	// 5. charge.refunded -> 触发 refunded
	refBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_ref",
		"type":        "charge.refunded",
		"api_version": StripeAPIVersion,
		"created":     now.Add(4 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": chRefundRef, "invoice": invPaidRef, "amount_refunded": 500, "currency": "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, refBody); rec.Code != http.StatusOK {
		t.Fatalf("charge.refunded 失败: %d %s", rec.Code, rec.Body.String())
	}

	// 6. customer.subscription.deleted -> 触发 downgrade
	delBody, _ := json.Marshal(map[string]any{
		"id":          "evt_remed_" + sfx + "_m_del",
		"type":        "customer.subscription.deleted",
		"api_version": StripeAPIVersion,
		"created":     now.Add(5 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": subRef, "customer": "cus_mail_" + sfx, "status": "canceled",
			},
		},
	})
	if rec := postStripeCallback(svc, delBody); rec.Code != http.StatusOK {
		t.Fatalf("customer.subscription.deleted 失败: %d %s", rec.Code, rec.Body.String())
	}

	// 校验 outbox 记录的模板数量与幂等性（paid=2 分别为订阅发票与单次预付）
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload
		FROM outbox WHERE workspace_id=$1 AND topic='mail.send'
		ORDER BY created_at ASC
	`, wsID)
	if err != nil {
		t.Fatal(err)
	}
	var records []outbox.Record
	tplCounts := map[string]int{}
	for rows.Next() {
		var rid uuid.UUID
		var bk string
		var raw []byte
		if err := rows.Scan(&rid, &bk, &raw); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		var mp struct {
			TemplateKey string `json:"template_key"`
			ActionURL   string `json:"action_url"`
		}
		_ = json.Unmarshal(raw, &mp)
		if !strings.HasPrefix(mp.ActionURL, "http://127.0.0.1:5173/w/") {
			rows.Close()
			t.Fatalf("模板 %s action_url 不符合预期: %q", mp.TemplateKey, mp.ActionURL)
		}
		tplCounts[mp.TemplateKey]++
		records = append(records, outbox.Record{ID: rid, Topic: "mail.send", BusinessKey: bk, Payload: raw})
	}
	rows.Close()

	wantCounts := map[string]int{"paid": 2, "cancelled": 1, "payment_failed": 1, "refunded": 1, "downgrade": 1}
	for k, want := range wantCounts {
		if tplCounts[k] != want {
			t.Fatalf("模板 %s 入队数量不符: got=%d want=%d (all=%v)", k, tplCounts[k], want, tplCounts)
		}
	}

	// 经 messaging.Worker -> 本地 Mailpit 投递验证
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:5173/contact", []string{"127.0.0.1:5173"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	worker := &messaging.Worker{Pool: pool, Sender: sender, Cipher: svc.Cipher}
	for _, rec := range records {
		if err := worker.HandleOutbox(ctx, rec); err != nil {
			t.Fatalf("Mailpit 投递 %s 失败: %v", rec.BusinessKey, err)
		}
	}
	var sentCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM mail_messages WHERE dedupe_key IN (SELECT business_key FROM outbox WHERE workspace_id=$1 AND topic='mail.send') AND state='sent'`, wsID).Scan(&sentCount); err != nil {
		t.Fatal(err)
	}
	if sentCount != len(records) {
		t.Fatalf("mail_messages 已发送数量不符: got=%d want=%d", sentCount, len(records))
	}
	t.Logf("计费邮件钩子 Mailpit 实测通过: %v", tplCounts)
}
