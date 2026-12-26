package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func postSignedWebhookAt(t *testing.T, svc *Service, ev map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(ev)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/callbacks/stripe", bytes.NewReader(body))
	req.Header.Set("Stripe-Signature", signStripeEvent(svc.WebhookSecret, body, time.Now().UTC()))
	rec := httptest.NewRecorder()
	svc.HandleStripeCallback(rec, req)
	return rec
}

func makePrepaidCSPayload(evID, csID string, wsID uuid.UUID, planID, period, currency string, amt int64, eventTime time.Time, pi, ch string) map[string]any {
	return map[string]any{
		"id":          evID,
		"type":        "checkout.session.completed",
		"api_version": StripeAPIVersion,
		"created":     eventTime.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id":                  csID,
				"client_reference_id": wsID.String(),
				"customer":            "cus_ext_" + wsID.String()[:8],
				"payment_intent":      pi,
				"charge":              ch,
				"payment_status":      "paid",
				"mode":                "payment",
				"amount_total":        amt,
				"currency":            currency,
				"metadata": map[string]string{
					"workspace_id": wsID.String(),
					"plan_id":      planID,
					"mode":         "prepaid",
					"period":       period,
				},
			},
		},
	}
}

func getBillJSON(t *testing.T, svc *Service, userID, wsID uuid.UUID, email string) BillDTO {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/billing", nil)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wsID.String())
	req = req.WithContext(context.WithValue(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{
		UserID: userID, Email: email,
	}), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	svc.HandleGetBill(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleGetBill 失败: %d %s", rec.Code, rec.Body.String())
	}
	var dto BillDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &dto); err != nil {
		t.Fatal(err)
	}
	return dto
}

func deliverAndReadMailpitBodies(t *testing.T, svc *Service, wsID uuid.UUID) []struct {
	Template string
	Subject  string
	Text     string
} {
	t.Helper()
	ctx := context.Background()
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	worker := &messaging.Worker{Pool: svc.Pool, Sender: sender, Cipher: svc.Cipher}
	rows, err := svc.Pool.Query(ctx, `SELECT id, business_key, payload FROM outbox WHERE workspace_id=$1 AND topic='mail.send' ORDER BY created_at ASC, id ASC`, wsID)
	if err != nil {
		t.Fatal(err)
	}
	type evRow struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var evs []evRow
	for rows.Next() {
		var r evRow
		if rows.Scan(&r.id, &r.bk, &r.raw) == nil {
			evs = append(evs, r)
		}
	}
	rows.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	var out []struct {
		Template string
		Subject  string
		Text     string
	}
	for _, ev := range evs {
		var mp messaging.MailPayload
		_ = json.Unmarshal(ev.raw, &mp)
		if err := worker.HandleOutbox(ctx, outbox.Record{ID: ev.id, WorkspaceID: &wsID, Topic: "mail.send", BusinessKey: ev.bk, Payload: ev.raw}); err != nil {
			t.Fatalf("投递 %s 失败: %v", mp.TemplateKey, err)
		}
		resp, err := client.Get("http://127.0.0.1:8025/api/v1/messages?limit=300")
		if err != nil {
			t.Fatalf("查询 Mailpit 失败: %v", err)
		}
		var list struct {
			Messages []struct {
				ID        string `json:"ID"`
				MessageID string `json:"MessageID"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&list)
		_ = resp.Body.Close()
		var subj, text string
		for _, m := range list.Messages {
			if strings.Contains(m.MessageID, mp.MailID) {
				mr, err := client.Get("http://127.0.0.1:8025/api/v1/message/" + m.ID)
				if err != nil {
					t.Fatal(err)
				}
				raw, _ := io.ReadAll(mr.Body)
				_ = mr.Body.Close()
				var detail struct {
					Subject string `json:"Subject"`
					Text    string `json:"Text"`
				}
				_ = json.Unmarshal(raw, &detail)
				subj, text = detail.Subject, detail.Text
				break
			}
		}
		out = append(out, struct {
			Template string
			Subject  string
			Text     string
		}{Template: mp.TemplateKey, Subject: subj, Text: text})
	}
	return out
}

func TestPrepaidEarlyRenewalExtensionAndRefundIsolation(t *testing.T) {
	stripeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer stripeSrv.Close()

	svc, pool, userID, wsID, _ := openBillingRemediationSvc(t, stripeSrv.URL, true)
	ctx := context.Background()
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	ownerEmail := "preext-" + sfx + "@example.org"
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at)
		VALUES ($1, $2, $3, $4, true, now())
	`, id.NewV7(), userID, ownerEmail, strings.ToLower(ownerEmail)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key IN (SELECT business_key FROM outbox WHERE workspace_id=$1 AND topic='mail.send')`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1 AND topic='mail.send'`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, userID)
	})

	const (
		freePlanID = freePlanIDStr
		litePlanID = "00000000-0000-4000-8000-000000000052"
		proPlanID  = "00000000-0000-4000-8000-000000000053"
	)

	getEnt := func(cs string) (time.Time, time.Time, string) {
		t.Helper()
		var st, en time.Time
		var status string
		if err := pool.QueryRow(ctx, `
			SELECT starts_at, ends_at, COALESCE(benefits->>'status','')
			FROM entitlements WHERE workspace_id=$1 AND source_key=$2
		`, wsID, "stripe:cs:"+cs).Scan(&st, &en, &status); err != nil {
			t.Fatalf("查询权益 %s 失败: %v", cs, err)
		}
		return st.UTC(), en.UTC(), status
	}

	// 1. 月付顺延：2027-04-15 -> 2027-05-15；在 2027-05-10 续 1 月 -> 2027-05-15 -> 2027-06-15
	t0 := time.Date(2027, 4, 15, 0, 0, 0, 0, time.UTC)
	tRenew := time.Date(2027, 5, 10, 0, 0, 0, 0, time.UTC)
	cs1 := "cs_m1_" + sfx
	cs2 := "cs_m2_" + sfx
	if rec := postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_m1", cs1, wsID, proPlanID, "month", "cny", 12900, t0, "pi_m1_"+sfx, "ch_m1_"+sfx)); rec.Code != http.StatusOK {
		t.Fatalf("首单失败: %d %s", rec.Code, rec.Body.String())
	}
	if rec := postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_m2", cs2, wsID, proPlanID, "month", "cny", 12900, tRenew, "pi_m2_"+sfx, "ch_m2_"+sfx)); rec.Code != http.StatusOK {
		t.Fatalf("提前续费失败: %d %s", rec.Code, rec.Body.String())
	}
	st2, en2, _ := getEnt(cs2)
	wantSt2 := time.Date(2027, 5, 15, 0, 0, 0, 0, time.UTC)
	wantEn2 := time.Date(2027, 6, 15, 0, 0, 0, 0, time.UTC)
	if !st2.Equal(wantSt2) || !en2.Equal(wantEn2) {
		t.Fatalf("月付提前续费必须从剩余到期日顺延: got=%s..%s want=%s..%s", st2.Format(time.RFC3339), en2.Format(time.RFC3339), wantSt2.Format(time.RFC3339), wantEn2.Format(time.RFC3339))
	}

	// 2. 重复回调（同 evt_* 与不同 evt_* 同 cs_*）：仅延一次，0 重复邮件
	if rec := postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_m2", cs2, wsID, proPlanID, "month", "cny", 12900, tRenew.Add(time.Hour), "pi_m2_"+sfx, "ch_m2_"+sfx)); rec.Code != http.StatusOK {
		t.Fatalf("同 evt 重复失败: %d", rec.Code)
	}
	if rec := postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_m2_dup", cs2, wsID, proPlanID, "month", "cny", 12900, tRenew.Add(2*time.Hour), "pi_m2_"+sfx, "ch_m2_"+sfx)); rec.Code != http.StatusOK {
		t.Fatalf("同 cs 不同 evt 重复失败: %d", rec.Code)
	}
	st2Dup, en2Dup, _ := getEnt(cs2)
	if !st2Dup.Equal(wantSt2) || !en2Dup.Equal(wantEn2) {
		t.Fatalf("重复回调不得改写有效期: got=%s..%s want=%s..%s", st2Dup, en2Dup, wantSt2, wantEn2)
	}

	// 3. 验证 GET /billing 与 Mailpit paid 邮件 expires 均为 2027-06-15
	svc.Now = func() time.Time { return tRenew }
	bill := getBillJSON(t, svc, userID, wsID, ownerEmail)
	if bill.Tier != "pro" || bill.Mode != "prepaid" || bill.Status != "active" || bill.EndAt == nil || !strings.HasPrefix(*bill.EndAt, "2027-06-15") {
		t.Fatalf("GET /billing 顺延后 end_at 异常: %+v", bill)
	}
	mails := deliverAndReadMailpitBodies(t, svc, wsID)
	paidCnt := 0
	foundJune15 := false
	for _, m := range mails {
		if m.Template == "paid" {
			paidCnt++
			if strings.Contains(m.Text, "2027-06-15") {
				foundJune15 = true
			}
		}
	}
	if paidCnt != 2 || !foundJune15 {
		t.Fatalf("paid 邮件次数或日期不符: paidCnt=%d foundJune15=%v mails=%+v", paidCnt, foundJune15, mails)
	}

	// 4. 退未来单 cs2（05-11）：cs1 保留，空间仍 Pro，end_at 回退 2027-05-15
	tRef := time.Date(2027, 5, 11, 0, 0, 0, 0, time.UTC)
	svc.Now = func() time.Time { return tRef }
	if rec := postSignedWebhookAt(t, svc, map[string]any{
		"id": "evt_remed_" + sfx + "_ref_m2", "type": "charge.refunded", "api_version": StripeAPIVersion, "created": tRef.Unix(),
		"data": map[string]any{"object": map[string]any{"id": "ch_m2_" + sfx, "invoice": cs2, "payment_intent": "pi_m2_" + sfx, "amount_refunded": 12900, "currency": "cny"}},
	}); rec.Code != http.StatusOK {
		t.Fatalf("退未来单失败: %d %s", rec.Code, rec.Body.String())
	}
	billAfterRef2 := getBillJSON(t, svc, userID, wsID, ownerEmail)
	if billAfterRef2.Tier != "pro" || billAfterRef2.EndAt == nil || !strings.HasPrefix(*billAfterRef2.EndAt, "2027-05-15") {
		t.Fatalf("退未来单后应回退至 2027-05-15 并保留 Pro: %+v", billAfterRef2)
	}

	// 5. 重购 cs3（05-12，应顺延 05-15->06-15），然后退当前单 cs1（05-12）：
	//    空间必须立刻回落 free（绝不提前授予尚未生效的 cs3！），GET /billing 返回 free。
	cs3 := "cs_m3_" + sfx
	tBuy3 := time.Date(2027, 5, 12, 0, 0, 0, 0, time.UTC)
	svc.Now = func() time.Time { return tBuy3 }
	if rec := postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_m3", cs3, wsID, proPlanID, "month", "cny", 12900, tBuy3, "pi_m3_"+sfx, "ch_m3_"+sfx)); rec.Code != http.StatusOK {
		t.Fatalf("重购 cs3 失败: %d", rec.Code)
	}
	if st3, en3, _ := getEnt(cs3); !st3.Equal(wantSt2) || !en3.Equal(wantEn2) {
		t.Fatalf("退掉 cs2 后重购 cs3 应接在 cs1(05-15) 后: got=%s..%s want=%s..%s", st3, en3, wantSt2, wantEn2)
	}
	if rec := postSignedWebhookAt(t, svc, map[string]any{
		"id": "evt_remed_" + sfx + "_ref_m1", "type": "charge.refunded", "api_version": StripeAPIVersion, "created": tBuy3.Add(time.Minute).Unix(),
		"data": map[string]any{"object": map[string]any{"id": "ch_m1_" + sfx, "invoice": cs1, "payment_intent": "pi_m1_" + sfx, "amount_refunded": 12900, "currency": "cny"}},
	}); rec.Code != http.StatusOK {
		t.Fatalf("退当前单 cs1 失败: %d", rec.Code)
	}
	var curPlan string
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&curPlan)
	if curPlan != freePlanID {
		t.Fatalf("退当前单时未来单 cs3 尚未生效，空间必须回落 Free，实际 %s", curPlan)
	}
	billGap := getBillJSON(t, svc, userID, wsID, ownerEmail)
	if billGap.Tier != "free" || billGap.EndAt != nil {
		t.Fatalf("当前单已退且未来单未生效时 GET /billing 不应显示活跃预付: %+v", billGap)
	}

	// 6. 年付顺延（独立空间验证）+ 并发双单各延 1 月 + 旧过期/已退不顺延 + 跨套餐升级
	tYear0 := time.Date(2027, 5, 1, 0, 0, 0, 0, time.UTC)
	tYear1 := time.Date(2027, 5, 12, 0, 0, 0, 0, time.UTC)
	_, _ = pool.Exec(ctx, `DELETE FROM entitlements WHERE workspace_id=$1`, wsID)
	csY1 := "cs_y1_" + sfx
	csY2 := "cs_y2_" + sfx
	postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_y1", csY1, wsID, proPlanID, "year", "usd", 18240, time.Date(2026, 6, 15, 0, 0, 0, 0, time.UTC), "pi_y1_"+sfx, "ch_y1_"+sfx))
	postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_y2", csY2, wsID, proPlanID, "year", "usd", 18240, tYear1, "pi_y2_"+sfx, "ch_y2_"+sfx))
	if sty, eny, _ := getEnt(csY2); !sty.Equal(time.Date(2027, 6, 15, 0, 0, 0, 0, time.UTC)) || !eny.Equal(time.Date(2028, 6, 15, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("年付顺延异常: got=%s..%s want=2027-06-15..2028-06-15", sty, eny)
	}

	// 并发两笔不同月付回调：串行各延 1 月，最终 2028-08-15
	var wg sync.WaitGroup
	csC1, csC2 := "cs_c1_"+sfx, "cs_c2_"+sfx
	wg.Add(2)
	go func() {
		defer wg.Done()
		postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_c1", csC1, wsID, proPlanID, "month", "usd", 1900, tYear1, "pi_c1_"+sfx, "ch_c1_"+sfx))
	}()
	go func() {
		defer wg.Done()
		postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_c2", csC2, wsID, proPlanID, "month", "usd", 1900, tYear1, "pi_c2_"+sfx, "ch_c2_"+sfx))
	}()
	wg.Wait()
	var maxEnd time.Time
	_ = pool.QueryRow(ctx, `SELECT MAX(ends_at) FROM entitlements WHERE workspace_id=$1 AND source_key IN ($2,$3)`, wsID, "stripe:cs:"+csC1, "stripe:cs:"+csC2).Scan(&maxEnd)
	wantConc := time.Date(2028, 8, 15, 0, 0, 0, 0, time.UTC)
	if !maxEnd.UTC().Equal(wantConc) {
		t.Fatalf("并发两笔续费必须严格累计 +2 月: got=%s want=%s", maxEnd.UTC(), wantConc)
	}

	// 跨套餐升级：Lite 权益至 05-15，05-10 购 Pro 必须从 05-10 立即生效（05-10..06-10）
	_, _ = pool.Exec(ctx, `DELETE FROM entitlements WHERE workspace_id=$1`, wsID)
	csLite := "cs_lite_" + sfx
	csPro := "cs_pro_up_" + sfx
	postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_lite", csLite, wsID, litePlanID, "month", "usd", 600, t0, "pi_l_"+sfx, "ch_l_"+sfx))
	postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_proup", csPro, wsID, proPlanID, "month", "usd", 1900, tRenew, "pi_p_"+sfx, "ch_p_"+sfx))
	if stp, enp, _ := getEnt(csPro); !stp.Equal(tRenew) || !enp.Equal(tRenew.AddDate(0, 1, 0)) {
		t.Fatalf("跨套餐升级 Pro 应从购买时刻立即生效: got=%s..%s want=%s..%s", stp, enp, tRenew, tRenew.AddDate(0, 1, 0))
	}

	// 旧权益已过期或已退款：新购从 eventTime 起算
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at=$2, benefits=COALESCE(benefits,'{}'::jsonb)||'{"status":"expired"}'::jsonb WHERE workspace_id=$1 AND source_key=$3`, wsID, time.Date(2027, 6, 15, 0, 0, 0, 0, time.UTC), "stripe:cs:"+csPro)
	csFresh := "cs_fresh_" + sfx
	postSignedWebhookAt(t, svc, makePrepaidCSPayload("evt_remed_"+sfx+"_fresh", csFresh, wsID, proPlanID, "month", "usd", 1900, tYear0, "pi_fr_"+sfx, "ch_fr_"+sfx))
	if stf, enf, _ := getEnt(csFresh); !stf.Equal(tYear0) || !enf.Equal(tYear0.AddDate(0, 1, 0)) {
		t.Fatalf("旧权益已过期时新购应从 eventTime 起算: got=%s..%s want=%s..%s", stf, enf, tYear0, tYear0.AddDate(0, 1, 0))
	}
	_ = tYear0
}
