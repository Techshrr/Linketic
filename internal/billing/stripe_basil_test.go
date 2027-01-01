package billing

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

// TestStripeBasilLifecycle 固定 Stripe-Version: 2025-03-31.basil 并使用严格校验请求头
// 与 Basil 脱敏载荷结构的本地 httptest 替身，覆盖全部 7 个计费生命周期场景（零真实扣款）。
func TestStripeBasilLifecycle(t *testing.T) {
	var (
		mu              sync.Mutex
		badVersionCount atomic.Int32
		invoiceExpandOK atomic.Bool
		refundGotPI     string
		refundGotCh     string
		refundGotAmount string
		refundHadInv    atomic.Bool
	)

	var invPaymentMap = map[string]struct {
		pi string
		ch string
	}{}

	stripeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Stripe-Version") != StripeAPIVersion {
			badVersionCount.Add(1)
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprintf(w, `{"error":{"code":"api_version_mismatch","message":"expected %s got %s"}}`, StripeAPIVersion, r.Header.Get("Stripe-Version"))
			return
		}
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/invoices/"):
			invID := strings.TrimPrefix(r.URL.Path, "/v1/invoices/")
			for _, exp := range r.URL.Query()["expand[]"] {
				if exp == "payments" {
					invoiceExpandOK.Store(true)
				}
			}
			mu.Lock()
			refs, ok := invPaymentMap[invID]
			mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"code":"resource_missing","message":"invoice not found"}}`))
				return
			}
			// 严格返回 Basil 结构：顶层不含 payment_intent/charge，仅放在 payments.data[].payment 中
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":     invID,
				"object": "invoice",
				"payments": map[string]any{
					"object": "list",
					"data": []map[string]any{
						{
							"id":     "inpay_" + invID,
							"status": "paid",
							"payment": map[string]any{
								"type":           "payment_intent",
								"payment_intent": refs.pi,
								"charge":         refs.ch,
							},
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/refunds":
			if r.PostForm.Get("invoice") != "" {
				refundHadInv.Store(true)
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"parameter_unknown","message":"Received unknown parameter: invoice"}}`))
				return
			}
			mu.Lock()
			refundGotPI = r.PostForm.Get("payment_intent")
			refundGotCh = r.PostForm.Get("charge")
			refundGotAmount = r.PostForm.Get("amount")
			mu.Unlock()
			_, _ = w.Write([]byte(`{"id":"re_basil_full_1","status":"succeeded"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer stripeSrv.Close()

	svc, pool, _, wsID, _ := openBillingRemediationSvc(t, stripeSrv.URL, true)
	ctx := context.Background()
	_, _, _ = svc.Settings.SavePayments(ctx, settings.PaymentsValue{
		BillingMode: "stripe", AllowPaidCheckout: true, StripeEnabled: true, StripeAPIBaseURL: stripeSrv.URL,
		StripePriceMap: map[string]string{"pro:USD:month": "price_pro_usd_m"},
	}, strPtr("sk_test_remed_123"), strPtr("whsec_test_remed_123"), nil, nil, false, false, false, false, nil)

	var proPlanID string
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier='pro' ORDER BY revision DESC LIMIT 1`).Scan(&proPlanID); err != nil {
		t.Fatal(err)
	}
	freePlanID := freePlanIDStr
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	subRef := "sub_basil_" + sfx

	// 预先在工作空间创建合成上传、文件与域名，验证全额退款后资产保留（AT-057）
	uploadID := id.NewV7()
	fileID := id.NewV7()
	domainID := id.NewV7()
	domainHost := "keep-" + sfx + ".example.test"
	fileSHA := strings.Repeat("a", 64)
	objKey := "ws/" + wsID.String() + "/" + fileID.String()
	if _, err := pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, expected_sha256, content_type, state, expires_at)
		SELECT $1, $2, user_id, 'keep.pdf', $3, 128, $4, 'application/pdf', 'completed', now() + interval '1 day'
		FROM members WHERE workspace_id=$2 LIMIT 1
	`, uploadID, wsID, objKey, fileSHA); err != nil {
		t.Fatalf("插入合成上传失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan)
		VALUES ($1, $2, $3, 's3', 'linketic-test-private', $4, $5, 'keep.pdf', 'application/pdf', 128, 'clean')
	`, fileID, wsID, uploadID, objKey, fileSHA); err != nil {
		t.Fatalf("插入合成文件失败: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state)
		VALUES ($1, $2, $3, 'short', 'global', 'cloudflare', 'active')
	`, domainID, wsID, domainHost); err != nil {
		t.Fatalf("插入合成域名失败: %v", err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id=$1`, domainID)
		_, _ = pool.Exec(bg, `DELETE FROM files WHERE id=$1`, fileID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id=$1`, uploadID)
	})

	assertEvent := func(eventID, wantStatus string) {
		t.Helper()
		var status, apiVer string
		if err := pool.QueryRow(ctx, `
			SELECT status, COALESCE(minimal_payload->>'api_version','')
			FROM provider_events WHERE provider='stripe' AND event_id=$1
		`, eventID).Scan(&status, &apiVer); err != nil {
			t.Fatalf("查询 provider_events %s 失败: %v", eventID, err)
		}
		if status != wantStatus {
			t.Fatalf("事件 %s 状态不符: got=%q want=%q", eventID, status, wantStatus)
		}
		if apiVer != StripeAPIVersion {
			t.Fatalf("事件 %s minimal_payload.api_version 不符: got=%q want=%q", eventID, apiVer, StripeAPIVersion)
		}
	}
	assertInvoice := func(invRef string, wantAmount int64, wantStatus string) {
		t.Helper()
		var amt int64
		var st string
		if err := pool.QueryRow(ctx, `SELECT amount_minor, status FROM invoices WHERE workspace_id=$1 AND provider_ref=$2`, wsID, invRef).Scan(&amt, &st); err != nil {
			t.Fatalf("查询发票 %s 失败: %v", invRef, err)
		}
		if amt != wantAmount || st != wantStatus {
			t.Fatalf("发票 %s 不符: got=(%d,%s) want=(%d,%s)", invRef, amt, st, wantAmount, wantStatus)
		}
	}
	assertPlan := func(wantPlan string) {
		t.Helper()
		var got string
		if err := pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != wantPlan {
			t.Fatalf("空间 plan_id 不符: got=%s want=%s", got, wantPlan)
		}
	}
	assertSubStatus := func(extID, wantStatus string) {
		t.Helper()
		var st string
		if err := pool.QueryRow(ctx, `SELECT status FROM subscriptions WHERE provider='stripe' AND external_id=$1`, extID).Scan(&st); err != nil {
			t.Fatalf("查询订阅 %s 失败: %v", extID, err)
		}
		if st != wantStatus {
			t.Fatalf("订阅 %s 状态不符: got=%q want=%q", extID, st, wantStatus)
		}
	}
	assertEntitlementEnd := func(sourceKey string, wantEnd time.Time, active bool) {
		t.Helper()
		var endsAt time.Time
		if err := pool.QueryRow(ctx, `SELECT ends_at FROM entitlements WHERE workspace_id=$1 AND source_key=$2`, wsID, sourceKey).Scan(&endsAt); err != nil {
			t.Fatalf("查询权益 %s 失败: %v", sourceKey, err)
		}
		if active && endsAt.Before(wantEnd.Add(-2*time.Second)) {
			t.Fatalf("权益 %s ends_at 过早: got=%s want>=%s", sourceKey, endsAt, wantEnd)
		}
		if !active && endsAt.After(wantEnd.Add(2*time.Second)) {
			t.Fatalf("权益 %s 未回收: got=%s want<=%s", sourceKey, endsAt, wantEnd)
		}
	}

	baseTime := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	p1Start := baseTime
	p1End := baseTime.AddDate(0, 1, 0)
	p2Start := p1End
	p2End := p1End.AddDate(0, 1, 0)

	// 场景 1：首单（checkout.session.completed + Basil invoice.paid，无顶层 subscription/metadata）
	evCS1 := "evt_remed_" + sfx + "_basil_cs1"
	cs1Body, _ := json.Marshal(map[string]any{
		"id":          evCS1,
		"type":        "checkout.session.completed",
		"api_version": StripeAPIVersion,
		"created":     baseTime.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":                  "cs_basil_" + sfx,
				"client_reference_id": wsID.String(),
				"customer":            "cus_basil_" + sfx,
				"subscription":        subRef,
				"payment_status":      "paid",
				"mode":                "subscription",
				"currency":            "usd",
				"metadata":            map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID, "mode": "recurring"},
			},
		},
	})
	if rec := postStripeCallback(svc, cs1Body); rec.Code != http.StatusOK {
		t.Fatalf("场景1 checkout.session.completed 失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evCS1, "processed")

	inv1Ref := "in_basil_1_" + sfx
	evInv1 := "evt_remed_" + sfx + "_basil_inv1"
	inv1Body, _ := json.Marshal(map[string]any{
		"id":          evInv1,
		"type":        "invoice.paid",
		"api_version": StripeAPIVersion,
		"created":     baseTime.Add(5 * time.Second).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":             inv1Ref,
				"customer":       "cus_basil_" + sfx,
				"amount_paid":    2900,
				"currency":       "usd",
				"payment_intent": "pi_basil_1_" + sfx,
				"charge":         "ch_basil_1_" + sfx,
				// 故意令顶层 period_start == period_end，真实周期位于 Basil lines.data[].period
				"period_start": baseTime.Unix(),
				"period_end":   baseTime.Unix(),
				"parent": map[string]any{
					"type": "subscription_details",
					"subscription_details": map[string]any{
						"subscription": subRef,
						"metadata":     map[string]string{"plan_id": proPlanID, "mode": "recurring"},
					},
				},
				"lines": map[string]any{
					"data": []map[string]any{
						{"period": map[string]any{"start": p1Start.Unix(), "end": p1End.Unix()}},
					},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, inv1Body); rec.Code != http.StatusOK {
		t.Fatalf("场景1 Basil invoice.paid 失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evInv1, "processed")
	assertPlan(proPlanID)
	assertSubStatus(subRef, "active")
	assertInvoice(inv1Ref, 2900, "paid")
	assertEntitlementEnd("stripe:"+subRef, p1End, true)

	// 场景 2：续费（第二期 Basil invoice.paid）
	inv2Ref := "in_basil_2_" + sfx
	evInv2 := "evt_remed_" + sfx + "_basil_inv2"
	mu.Lock()
	invPaymentMap[inv2Ref] = struct{ pi, ch string }{pi: "pi_basil_2_" + sfx, ch: "ch_basil_2_" + sfx}
	mu.Unlock()
	inv2Body, _ := json.Marshal(map[string]any{
		"id":          evInv2,
		"type":        "invoice.paid",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":           inv2Ref,
				"customer":     "cus_basil_" + sfx,
				"amount_paid":  2900,
				"currency":     "usd",
				"period_start": p2Start.Unix(),
				"period_end":   p2Start.Unix(),
				"parent": map[string]any{
					"type": "subscription_details",
					"subscription_details": map[string]any{
						"subscription": subRef,
						"metadata":     map[string]string{"plan_id": proPlanID, "mode": "recurring"},
					},
				},
				"lines": map[string]any{
					"data": []map[string]any{
						{"period": map[string]any{"start": p2Start.Unix(), "end": p2End.Unix()}},
					},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, inv2Body); rec.Code != http.StatusOK {
		t.Fatalf("场景2 续费 Basil invoice.paid 失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evInv2, "processed")
	assertPlan(proPlanID)
	assertSubStatus(subRef, "active")
	assertInvoice(inv2Ref, 2900, "paid")
	assertEntitlementEnd("stripe:"+subRef, p2End, true)

	// 场景 3：付款失败（Basil invoice.payment_failed，金额取 amount_due）
	invFailRef := "in_basil_fail_" + sfx
	evFail := "evt_remed_" + sfx + "_basil_fail"
	failBody, _ := json.Marshal(map[string]any{
		"id":          evFail,
		"type":        "invoice.payment_failed",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Add(24 * time.Hour).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":          invFailRef,
				"customer":    "cus_basil_" + sfx,
				"amount_paid": 0,
				"amount_due":  2900,
				"currency":    "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, failBody); rec.Code != http.StatusOK {
		t.Fatalf("场景3 付款失败事件处理失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evFail, "processed")
	assertSubStatus(subRef, "past_due")
	assertInvoice(invFailRef, 2900, "open")

	// 场景 4：重复投递 + 乱序旧 invoice.paid + 孤儿事件 needs_reconciliation 后重投恢复
	recDup := postStripeCallback(svc, inv2Body)
	if recDup.Code != http.StatusOK || !strings.Contains(recDup.Body.String(), `"duplicate":true`) {
		t.Fatalf("场景4 重复投递应返回 duplicate=true: %d %s", recDup.Code, recDup.Body.String())
	}
	var inv2Count int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM invoices WHERE workspace_id=$1 AND provider_ref=$2`, wsID, inv2Ref).Scan(&inv2Count)
	if inv2Count != 1 {
		t.Fatalf("场景4 重复投递产生重复发票: count=%d", inv2Count)
	}
	// 乱序重投更早的 invoice.paid（早于 invFailRef 事件时间）绝不能把 past_due 复活为 active
	evStale := "evt_remed_" + sfx + "_basil_stale"
	staleBody, _ := json.Marshal(map[string]any{
		"id":          evStale,
		"type":        "invoice.paid",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Add(1 * time.Hour).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":          invFailRef,
				"amount_paid": 2900,
				"currency":    "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, staleBody); rec.Code != http.StatusOK {
		t.Fatalf("场景4 乱序旧 invoice.paid 应幂等接受并忽略: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evStale, "processed")
	assertSubStatus(subRef, "past_due")

	// 孤儿事件先进入 needs_reconciliation（返 500），随后关联建立后重投恢复为 processed
	orphanInvRef := "in_basil_orphan_" + sfx
	orphanSubRef := "sub_basil_orphan_" + sfx
	evOrphan := "evt_remed_" + sfx + "_basil_orphan"
	orphanBody, _ := json.Marshal(map[string]any{
		"id":          evOrphan,
		"type":        "invoice.paid",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Add(2 * time.Hour).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":          orphanInvRef,
				"amount_paid": 1900,
				"currency":    "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": orphanSubRef},
				},
				"lines": map[string]any{
					"data": []map[string]any{
						{"period": map[string]any{"start": p2Start.Unix(), "end": p2End.Unix()}},
					},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, orphanBody); rec.Code != http.StatusInternalServerError {
		t.Fatalf("场景4 孤儿事件首次必须返 500 进入对账: got=%d body=%s", rec.Code, rec.Body.String())
	}
	assertEvent(evOrphan, "needs_reconciliation")
	// 补建 subscriptions 关联后重投同一 event_id，必须恢复 processed 并写入发票
	if _, err := pool.Exec(ctx, `
		INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end)
		VALUES ($1,$2,$3,'stripe',$4,$5,'active','recurring',$6,$7,false)
	`, id.NewV7(), wsID, proPlanID, orphanSubRef, "cus_basil_"+sfx, p2Start, p2End); err != nil {
		t.Fatal(err)
	}
	if rec := postStripeCallback(svc, orphanBody); rec.Code != http.StatusOK {
		t.Fatalf("场景4 孤儿事件重投恢复失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evOrphan, "processed")
	assertInvoice(orphanInvRef, 1900, "paid")

	// 场景 5：单次预付（mode=payment）
	prepaidCS := "cs_basil_prepaid_" + sfx
	evPrepaid := "evt_remed_" + sfx + "_basil_prepaid"
	prepaidBody, _ := json.Marshal(map[string]any{
		"id":          evPrepaid,
		"type":        "checkout.session.completed",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Add(3 * time.Hour).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":                  prepaidCS,
				"client_reference_id": wsID.String(),
				"customer":            "cus_basil_" + sfx,
				"payment_intent":      "pi_basil_prepaid_" + sfx,
				"payment_status":      "paid",
				"mode":                "payment",
				"amount_total":        9900,
				"currency":            "usd",
				"metadata":            map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID, "mode": "prepaid", "period": "month"},
			},
		},
	})
	if rec := postStripeCallback(svc, prepaidBody); rec.Code != http.StatusOK {
		t.Fatalf("场景5 单次预付失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evPrepaid, "processed")
	assertInvoice(prepaidCS, 9900, "paid")
	assertEntitlementEnd("stripe:cs:"+prepaidCS, p2Start.AddDate(0, 1, 0), true)

	// 场景 6：部分退款（charge.refunded，保留权益并置 partially_refunded）
	evPartRef := "evt_remed_" + sfx + "_basil_partref"
	partRefBody, _ := json.Marshal(map[string]any{
		"id":          evPartRef,
		"type":        "charge.refunded",
		"api_version": StripeAPIVersion,
		"created":     p2Start.Add(4 * time.Hour).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":              "ch_basil_1_" + sfx,
				"invoice":         inv1Ref,
				"payment_intent":  "pi_basil_1_" + sfx,
				"amount_refunded": 500,
				"currency":        "usd",
				"parent": map[string]any{
					"type":                 "subscription_details",
					"subscription_details": map[string]any{"subscription": subRef},
				},
			},
		},
	})
	if rec := postStripeCallback(svc, partRefBody); rec.Code != http.StatusOK {
		t.Fatalf("场景6 部分退款失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evPartRef, "processed")
	assertInvoice(inv1Ref, 2900, "partially_refunded")
	assertPlan(proPlanID)
	assertEntitlementEnd("stripe:"+subRef, p2End, true)

	// 场景 7：全额退款（CreateRefund 经 Basil payments.data 解析 in_* -> pi_*/ch_* 退全款，收回权益回退 Free 并保留资产）
	refID, err := svc.Stripe.CreateRefund(ctx, inv2Ref, 2900, "full_refund_basil", "idem-basil-full-"+sfx)
	if err != nil {
		t.Fatalf("场景7 CreateRefund 经 Basil payments.data 退款失败: %v", err)
	}
	if refID == "" || !invoiceExpandOK.Load() || refundHadInv.Load() {
		t.Fatalf("场景7 退款请求异常: refID=%q expandOK=%v hadInvoiceParam=%v", refID, invoiceExpandOK.Load(), refundHadInv.Load())
	}
	mu.Lock()
	gotPI, gotCh, gotAmt := refundGotPI, refundGotCh, refundGotAmount
	mu.Unlock()
	if gotCh != "ch_basil_2_"+sfx && gotPI != "pi_basil_2_"+sfx {
		t.Fatalf("场景7 CreateRefund 未解析出 Basil payment_intent/charge: gotPI=%q gotCh=%q", gotPI, gotCh)
	}
	if gotAmt != "2900" {
		t.Fatalf("场景7 退款金额不符: got=%q want=2900", gotAmt)
	}

	evFullRef := "evt_remed_" + sfx + "_basil_fullref"
	fullRefTime := p2Start.Add(5 * time.Hour)
	fullRefBody, _ := json.Marshal(map[string]any{
		"id":          evFullRef,
		"type":        "charge.refunded",
		"api_version": StripeAPIVersion,
		"created":     fullRefTime.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":              "ch_basil_2_" + sfx,
				"invoice":         inv2Ref,
				"amount_refunded": 2900,
				"currency":        "usd",
				// 故意省略 subscription，校验可经 invoice.subscription_id 反查取消订阅
			},
		},
	})
	if rec := postStripeCallback(svc, fullRefBody); rec.Code != http.StatusOK {
		t.Fatalf("场景7 全额退款回调处理失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evFullRef, "processed")
	assertInvoice(inv2Ref, 2900, "refunded")
	assertSubStatus(subRef, "canceled")
	assertEntitlementEnd("stripe:"+subRef, fullRefTime, false)
	// 多权益隔离：退订循环账单 inv2Ref 不得误伤独立的预付权益 prepaidCS，空间仍保持 Pro
	assertPlan(proPlanID)
	assertEntitlementEnd("stripe:cs:"+prepaidCS, p2Start.AddDate(0, 1, 0), true)

	// 继续退掉最后一条独立预付权益 prepaidCS 后，才收回至 Free 并保留全部资产
	evPrepaidRef := "evt_remed_" + sfx + "_basil_prerefund"
	prepaidRefTime := p2Start.Add(6 * time.Hour)
	prepaidRefBody, _ := json.Marshal(map[string]any{
		"id":          evPrepaidRef,
		"type":        "charge.refunded",
		"api_version": StripeAPIVersion,
		"created":     prepaidRefTime.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":              "ch_basil_prepaid_" + sfx,
				"invoice":         prepaidCS,
				"payment_intent":  "pi_basil_prepaid_" + sfx,
				"amount_refunded": 9900,
				"currency":        "usd",
			},
		},
	})
	if rec := postStripeCallback(svc, prepaidRefBody); rec.Code != http.StatusOK {
		t.Fatalf("场景7 独立预付全额退款失败: %d %s", rec.Code, rec.Body.String())
	}
	assertEvent(evPrepaidRef, "processed")
	assertInvoice(prepaidCS, 9900, "refunded")
	assertEntitlementEnd("stripe:cs:"+prepaidCS, prepaidRefTime, false)
	// 场景4 补建的 orphanSubRef 仍处于 active Pro，先校验多权益/订阅隔离仍保留 Pro，再取消该订阅后回退 Free
	assertPlan(proPlanID)
	evOrphanDel := "evt_remed_" + sfx + "_basil_orphandel"
	orphanDelBody, _ := json.Marshal(map[string]any{
		"id":          evOrphanDel,
		"type":        "customer.subscription.deleted",
		"api_version": StripeAPIVersion,
		"created":     prepaidRefTime.Add(time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{"id": orphanSubRef, "status": "canceled"},
		},
	})
	if rec := postStripeCallback(svc, orphanDelBody); rec.Code != http.StatusOK {
		t.Fatalf("场景7 取消 orphanSubRef 失败: %d %s", rec.Code, rec.Body.String())
	}
	assertPlan(freePlanID)

	// 资产保留校验（AT-057）：文件和域名绝不能被删除或释放
	var filesKept, domainsKept int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM files WHERE id=$1 AND deleted_at IS NULL`, fileID).Scan(&filesKept)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE id=$1 AND state='active'`, domainID).Scan(&domainsKept)
	if filesKept != 1 || domainsKept != 1 {
		t.Fatalf("场景7 全额退款回退 Free 后资产必须保留: filesKept=%d domainsKept=%d", filesKept, domainsKept)
	}

	if badVersionCount.Load() != 0 {
		t.Fatalf("存在 %d 次 Stripe REST 请求未携带固定头 Stripe-Version: %s", badVersionCount.Load(), StripeAPIVersion)
	}
}
