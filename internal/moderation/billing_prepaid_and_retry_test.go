package moderation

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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/secrets"
)

func openTestPoolAndEnv(t *testing.T) (*pgxpool.Pool, *crypto.Cipher, config.Config) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Fatal("必须设置 POSTGRES_DSN 指向 linketic_test（零 SKIP）")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", "2026-12-26T00:00:00Z", nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:              "test",
		Region:              "global",
		AppOrigin:           "http://127.0.0.1:5173",
		WebOrigin:           "http://127.0.0.1:4321",
		BillingMode:         "stripe",
		AllowPaidCheckout:   true,
		StripeSecretKey:     "sk_test_prepaid_123",
		StripeWebhookSecret: "whsec_test_prepaid_123",
		SessionSecret:       ds.SessionSecret,
		FieldEncryptionKey:  ds.FieldEncryptionKey,
		AnalyticsDailyKey:   ds.AnalyticsDailyKey,
	}
	cip, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey)
	if err != nil {
		t.Fatal(err)
	}
	return pool, cip, cfg
}

func signTestStripeWebhook(secret string, body []byte, now time.Time) string {
	ts := strconv.FormatInt(now.UTC().Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return fmt.Sprintf("t=%s,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}

func postTestStripeEvent(t *testing.T, svc *billing.Service, ev map[string]any) {
	t.Helper()
	body, err := json.Marshal(ev)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/callbacks/stripe", bytes.NewReader(body))
	req.Header.Set("Stripe-Signature", signTestStripeWebhook(svc.WebhookSecret, body, time.Now().UTC()))
	rec := httptest.NewRecorder()
	svc.HandleStripeCallback(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("Stripe webhook 处理失败: status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func deliverOutboxToMailpitAndFetchText(t *testing.T, pool *pgxpool.Pool, cip *crypto.Cipher, mailIDFilter []string) map[string]string {
	t.Helper()
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	_ = sender
	_ = messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:8025/api/v1/messages?limit=300")
	if err != nil {
		t.Fatalf("查询 Mailpit 失败: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	var list struct {
		Messages []struct {
			ID        string `json:"ID"`
			MessageID string `json:"MessageID"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	result := map[string]string{}
	for _, want := range mailIDFilter {
		for _, m := range list.Messages {
			if strings.Contains(m.MessageID, want) {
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
				result[want] = detail.Subject + "\n" + detail.Text
				break
			}
		}
	}
	return result
}

func deliverPendingWorkspaceMails(t *testing.T, pool *pgxpool.Pool, cip *crypto.Cipher, wsID uuid.UUID) ([]string, []string) {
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
	mailW := &messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload
		FROM outbox
		WHERE workspace_id = $1 AND topic = 'mail.send'
		ORDER BY created_at ASC, id ASC
	`, wsID)
	if err != nil {
		t.Fatal(err)
	}
	type evRow struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var list []evRow
	for rows.Next() {
		var r evRow
		if err := rows.Scan(&r.id, &r.bk, &r.raw); err == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	var tpls, mailIDs []string
	for _, r := range list {
		var mp messaging.MailPayload
		_ = json.Unmarshal(r.raw, &mp)
		if err := mailW.HandleOutbox(ctx, outbox.Record{
			ID:          r.id,
			WorkspaceID: &wsID,
			Topic:       "mail.send",
			BusinessKey: r.bk,
			Payload:     r.raw,
		}); err != nil {
			t.Fatalf("投递 %s (%s) 失败: %v", mp.TemplateKey, r.bk, err)
		}
		tpls = append(tpls, mp.TemplateKey)
		mailIDs = append(mailIDs, mp.MailID)
	}
	return tpls, mailIDs
}

func TestIssue2_RenewalMailAmountAccuracy(t *testing.T) {
	pool, cip, cfg := openTestPoolAndEnv(t)
	ctx := context.Background()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")

	type tc struct {
		name         string
		periodDays   int
		sessPeriod   string
		sessCurrency string
		invAmount    int64
		invCurrency  string
		hasInvoice   bool
		hasSession   bool
		cancelAtEnd  bool
		wantTpl      string
		wantContains string
		wantNot      string
	}
	cases := []tc{
		{
			name: "USD_year_pro", periodDays: 365, sessPeriod: "year", sessCurrency: "USD",
			invAmount: 18240, invCurrency: "USD", hasInvoice: true, hasSession: true,
			wantTpl: "renewal", wantContains: "USD 182.40", wantNot: "CNY 129.00",
		},
		{
			name: "USD_month_pro", periodDays: 30, sessPeriod: "month", sessCurrency: "USD",
			invAmount: 1900, invCurrency: "USD", hasInvoice: true, hasSession: true,
			wantTpl: "renewal", wantContains: "USD 19.00", wantNot: "CNY 129.00",
		},
		{
			name: "CNY_month_pro", periodDays: 30, sessPeriod: "month", sessCurrency: "CNY",
			invAmount: 12900, invCurrency: "CNY", hasInvoice: true, hasSession: true,
			wantTpl: "renewal", wantContains: "CNY 129.00",
		},
		{
			name: "CNY_year_pro", periodDays: 365, sessPeriod: "year", sessCurrency: "CNY",
			invAmount: 123840, invCurrency: "CNY", hasInvoice: true, hasSession: true,
			wantTpl: "renewal", wantContains: "CNY 1238.40", wantNot: "CNY 129.00",
		},
		{
			name: "cancel_at_end_only_downgrade", periodDays: 30, sessPeriod: "month", sessCurrency: "USD",
			invAmount: 1900, invCurrency: "USD", hasInvoice: true, hasSession: true, cancelAtEnd: true,
			wantTpl: "downgrade", wantContains: "请确认降级保留项目",
		},
		{
			name: "discount_mismatch_fallback", periodDays: 30, sessPeriod: "month", sessCurrency: "USD",
			invAmount: 1500, invCurrency: "USD", hasInvoice: true, hasSession: true,
			wantTpl: "renewal", wantContains: "以账单页核对为准的续费金额", wantNot: "CNY 129.00",
		},
		{
			name: "missing_currency_and_invoice_fallback", periodDays: 30, hasInvoice: false, hasSession: false,
			wantTpl: "renewal", wantContains: "以账单页核对为准的续费金额", wantNot: "CNY 129.00",
		},
	}

	br := &BillingReconciler{Pool: pool, Cipher: cip, AppOrigin: cfg.AppOrigin, WebOrigin: cfg.WebOrigin}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			uID, wsID, subID := id.NewV7(), id.NewV7(), id.NewV7()
			sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
			email := "ren-" + c.name + "-" + sfx + "@linketic.test"
			subExt := "sub_ren_" + sfx
			t.Cleanup(func() {
				bg := context.Background()
				_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE recipient_digest=$1`, crypto.SHA256Bytes([]byte(email)))
				_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uID)
				_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM billing_checkout_sessions WHERE workspace_id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE id=$1`, subID)
				_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
				_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, uID)
				_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
			})
			_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'续费价格测试','active')`, uID)
			_, _ = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, email, strings.ToLower(email))
			_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'续费空间',$2,$3,'global')`, wsID, "ws-ren-"+sfx, freePlanID)
			_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID)
			periodEnd := time.Now().UTC().Add(2 * 24 * time.Hour)
			periodStart := periodEnd.AddDate(0, 0, -c.periodDays)
			if _, err := pool.Exec(ctx, `
				INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end)
				VALUES ($1,$2,$3,'stripe',$4,'cus_ren','active','recurring',$5,$6,$7)
			`, subID, wsID, proPlanID, subExt, periodStart, periodEnd, c.cancelAtEnd); err != nil {
				t.Fatal(err)
			}
			if c.hasSession {
				if _, err := pool.Exec(ctx, `
					INSERT INTO billing_checkout_sessions (id, workspace_id, plan_id, provider, session_ref, subscription_ref, mode, period, currency, method, status)
					VALUES ($1,$2,$3,'stripe',$4,$5,'recurring',$6,$7,'card','completed')
				`, id.NewV7(), wsID, proPlanID, "cs_ren_"+sfx, subExt, c.sessPeriod, c.sessCurrency); err != nil {
					t.Fatal(err)
				}
			}
			if c.hasInvoice {
				if _, err := pool.Exec(ctx, `
					INSERT INTO invoices (id, workspace_id, subscription_id, provider_ref, amount_minor, currency, status)
					VALUES ($1,$2,$3,$4,$5,$6,'paid')
				`, id.NewV7(), wsID, subID, "in_ren_"+sfx, c.invAmount, c.invCurrency); err != nil {
					t.Fatal(err)
				}
			}

			if _, err := br.ReconcileOnce(ctx); err != nil {
				t.Fatalf("ReconcileOnce 失败: %v", err)
			}
			tpls, mailIDs := deliverPendingWorkspaceMails(t, pool, cip, wsID)
			if len(tpls) != 1 || tpls[0] != c.wantTpl {
				t.Fatalf("期望唯一邮件模板 %q，实际 %v", c.wantTpl, tpls)
			}
			bodies := deliverOutboxToMailpitAndFetchText(t, pool, cip, mailIDs)
			text := bodies[mailIDs[0]]
			if !strings.Contains(text, c.wantContains) {
				t.Fatalf("Mailpit 邮件正文未包含期望文本 %q；实际内容:\n%s", c.wantContains, text)
			}
			if c.wantNot != "" && strings.Contains(text, c.wantNot) {
				t.Fatalf("Mailpit 邮件正文不应包含 %q；实际内容:\n%s", c.wantNot, text)
			}
		})
	}
}

func TestIssue3_PrepaidWebhookLifecycleNoSubscriptions(t *testing.T) {
	pool, cip, cfg := openTestPoolAndEnv(t)
	ctx := context.Background()
	billSvc, err := billing.NewService(pool, cfg)
	if err != nil {
		t.Fatal(err)
	}
	br := &BillingReconciler{Pool: pool, Cipher: cip, AppOrigin: cfg.AppOrigin, WebOrigin: cfg.WebOrigin}

	uID, wsID := id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	email := "prepaid-" + sfx + "@linketic.test"
	cs1 := "cs_pre1_" + sfx
	cs2 := "cs_pre2_" + sfx
	pi1 := "pi_pre1_" + sfx
	pi2 := "pi_pre2_" + sfx
	ch1 := "ch_pre1_" + sfx
	ch2 := "ch_pre2_" + sfx
	upID, fID, domID := id.NewV7(), id.NewV7(), id.NewV7()

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM provider_events WHERE event_id LIKE $1`, "evt_pre_"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE recipient_digest=$1`, crypto.SHA256Bytes([]byte(email)))
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM refunds WHERE invoice_id IN (SELECT id FROM invoices WHERE workspace_id=$1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM billing_checkout_sessions WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id=$1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM files WHERE id=$1`, fID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id=$1`, upID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
	})

	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'预付用户','active')`, uID)
	_, _ = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, email, strings.ToLower(email))
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'预付空间',$2,$3,'global')`, wsID, "ws-pre-"+sfx, freePlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID)
	// 合成文件与域名，验证到期/退款不删除资产
	objKey := "prepaid/" + sfx + "/keep.pdf"
	sha := strings.Repeat("c", 64)
	_, _ = pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, expected_sha256, content_type, state, expires_at) VALUES ($1,$2,$3,'keep.pdf',$4,100,$5,'application/pdf','completed',now()+interval '1 day')`, upID, wsID, uID, objKey, sha)
	_, _ = pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'keep.pdf','application/pdf',100,'clean')`, fID, wsID, upID, objKey, sha)
	_, _ = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state) VALUES ($1,$2,$3,'short','global','cloudflare','active')`, domID, wsID, "pre-"+sfx+".example.test")

	// 1. 通过真实 Stripe Webhook 回调创建第一笔预付订单（零手工 subscriptions！）
	now := time.Now().UTC()
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_cs1", "type": "checkout.session.completed",
		"api_version": billing.StripeAPIVersion, "created": now.Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": cs1, "client_reference_id": wsID.String(), "customer": "cus_pre_" + sfx,
				"payment_intent": pi1, "charge": ch1, "payment_status": "paid",
				"mode": "payment", "amount_total": 12900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID.String(), "mode": "prepaid", "period": "month"},
			},
		},
	})
	var subCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM subscriptions WHERE workspace_id=$1`, wsID).Scan(&subCnt)
	if subCnt != 0 {
		t.Fatalf("预付订单不应产生 subscriptions 行，实际 %d", subCnt)
	}
	// 验证 buildBill / HandleGetBill 在零 subscriptions 行下仍准确返回 mode=prepaid, status=active, end_at!=nil
	billReq := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/billing", nil)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wsID.String())
	billReq = billReq.WithContext(context.WithValue(httpapi.WithAuthPrincipal(billReq.Context(), httpapi.AuthPrincipal{UserID: uID, Email: email}), chi.RouteCtxKey, rctx))
	billRec := httptest.NewRecorder()
	billSvc.HandleGetBill(billRec, billReq)
	if billRec.Code != http.StatusOK {
		t.Fatalf("HandleGetBill 失败: %d %s", billRec.Code, billRec.Body.String())
	}
	var billDTO struct {
		Tier   string  `json:"tier"`
		Mode   string  `json:"mode"`
		Status string  `json:"status"`
		EndAt  *string `json:"end_at"`
	}
	_ = json.Unmarshal(billRec.Body.Bytes(), &billDTO)
	if billDTO.Tier != "pro" || billDTO.Mode != "prepaid" || billDTO.Status != "active" || billDTO.EndAt == nil || *billDTO.EndAt == "" {
		t.Fatalf("预付账单视图不符: %+v", billDTO)
	}
	tpls, _ := deliverPendingWorkspaceMails(t, pool, cip, wsID)
	if len(tpls) != 1 || tpls[0] != "paid" {
		t.Fatalf("首单预付应触发 paid 邮件，实际 %v", tpls)
	}

	// 2. 模拟剩余 6 天 -> 7d manual_renew 提醒，且重复巡检 0 重复
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() + interval '6 days' WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs1)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	var mrCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='manual_renew'`, wsID).Scan(&mrCnt)
	if mrCnt != 1 {
		t.Fatalf("7d 窗口应发送恰好 1 封 manual_renew，实际 %d", mrCnt)
	}
	// 剩余 2 天 -> 3d 提醒
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() + interval '2 days' WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs1)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	// 剩余 12 小时 -> 1d 提醒
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() + interval '12 hours' WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs1)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='manual_renew'`, wsID).Scan(&mrCnt)
	if mrCnt != 3 {
		t.Fatalf("7d/3d/1d 三个窗口应累计 3 封 manual_renew，实际 %d", mrCnt)
	}
	deliverPendingWorkspaceMails(t, pool, cip, wsID)

	// 3. 提前续费第二笔预付权益 -> 旧权益处于 1d 窗口也不应再发送提醒
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_cs2", "type": "checkout.session.completed",
		"api_version": billing.StripeAPIVersion, "created": now.Add(time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": cs2, "client_reference_id": wsID.String(), "customer": "cus_pre_" + sfx,
				"payment_intent": pi2, "charge": ch2, "payment_status": "paid",
				"mode": "payment", "amount_total": 12900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID.String(), "mode": "prepaid", "period": "month"},
			},
		},
	})
	// 重置 cs1 通知以确认「提前续费后停止旧权益提醒」
	_, _ = pool.Exec(ctx, `DELETE FROM notifications WHERE user_id=$1`, uID)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	var newMRCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='manual_renew'`, uID).Scan(&newMRCnt)
	if newMRCnt != 0 {
		t.Fatalf("空间已有更晚有效权益（提前续费），不应再对旧权益发送 manual_renew，实际 %d", newMRCnt)
	}

	// 4. 旧权益 cs1 到期 -> 仅回收 cs1（benefits.status='expired'），保留 cs2 与 Pro
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() - interval '1 minute' WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs1)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	var st1, wsPlan string
	_ = pool.QueryRow(ctx, `SELECT COALESCE(benefits->>'status','') FROM entitlements WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs1).Scan(&st1)
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&wsPlan)
	if st1 != "expired" || wsPlan != proPlanID.String() {
		t.Fatalf("cs1 到期应仅标 expired 且保留 Pro: cs1.status=%q plan=%s", st1, wsPlan)
	}

	// 5. 多权益下退款 cs1 -> 仅影响 cs1，再新增 cs3 模拟退款 cs2 时仍保留 cs3 与 Pro
	cs3 := "cs_pre3_" + sfx
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_cs3", "type": "checkout.session.completed",
		"api_version": billing.StripeAPIVersion, "created": now.Add(2 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": cs3, "client_reference_id": wsID.String(), "customer": "cus_pre_" + sfx,
				"payment_intent": "pi_pre3_" + sfx, "charge": "ch_pre3_" + sfx, "payment_status": "paid",
				"mode": "payment", "amount_total": 12900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID.String(), "mode": "prepaid", "period": "month"},
			},
		},
	})
	// 退 cs2，应保留 cs3 与 Pro
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_ref2", "type": "charge.refunded",
		"api_version": billing.StripeAPIVersion, "created": now.Add(3 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": ch2, "invoice": cs2, "payment_intent": pi2, "amount_refunded": 12900, "currency": "cny",
			},
		},
	})
	var st2, st3 string
	_ = pool.QueryRow(ctx, `SELECT COALESCE(benefits->>'status','') FROM entitlements WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs2).Scan(&st2)
	_ = pool.QueryRow(ctx, `SELECT COALESCE(benefits->>'status','') FROM entitlements WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs3).Scan(&st3)
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&wsPlan)
	if st2 != "refunded" || st3 == "refunded" || wsPlan != proPlanID.String() {
		t.Fatalf("退款 cs2 应仅回收 cs2 并保留 cs3 与 Pro: cs2=%q cs3=%q plan=%s", st2, st3, wsPlan)
	}

	// 6. 退最后一条 cs3 -> 降回 Free 并保留文件/域名
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_ref3", "type": "charge.refunded",
		"api_version": billing.StripeAPIVersion, "created": now.Add(4 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": "ch_pre3_" + sfx, "invoice": cs3, "payment_intent": "pi_pre3_" + sfx, "amount_refunded": 12900, "currency": "cny",
			},
		},
	})
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&wsPlan)
	if wsPlan != freePlanID.String() {
		t.Fatalf("退款最后一条有效权益后应降回 Free: got=%s", wsPlan)
	}
	var keptFiles, keptDoms int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM files WHERE id=$1 AND deleted_at IS NULL`, fID).Scan(&keptFiles)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE id=$1 AND state='active'`, domID).Scan(&keptDoms)
	if keptFiles != 1 || keptDoms != 1 {
		t.Fatalf("降级后资产必须保留: files=%d domains=%d", keptFiles, keptDoms)
	}

	// 7. 验证到期最后一条权益降回 Free 并写 downgrade 通知
	cs4 := "cs_pre4_" + sfx
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_pre_" + sfx + "_cs4", "type": "checkout.session.completed",
		"api_version": billing.StripeAPIVersion, "created": now.Add(5 * time.Minute).Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": cs4, "client_reference_id": wsID.String(), "customer": "cus_pre_" + sfx,
				"payment_intent": "pi_pre4_" + sfx, "charge": "ch_pre4_" + sfx, "payment_status": "paid",
				"mode": "payment", "amount_total": 12900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID.String(), "mode": "prepaid", "period": "month"},
			},
		},
	})
	_, _ = pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() - interval '2 minutes' WHERE workspace_id=$1 AND source_key=$2`, wsID, "stripe:cs:"+cs4)
	if _, err := br.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&wsPlan)
	if wsPlan != freePlanID.String() {
		t.Fatalf("最后一条预付权益到期后应降回 Free: got=%s", wsPlan)
	}
	var dgCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='downgrade'`, wsID).Scan(&dgCnt)
	if dgCnt == 0 {
		t.Fatal("最后一条预付权益到期降回 Free 应入队 downgrade 邮件")
	}

	_ = base64.StdEncoding
}

func TestSupp2_AtomicNotificationAndMailRetry(t *testing.T) {
	pool, cip, cfg := openTestPoolAndEnv(t)
	ctx := context.Background()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")

	uID, wsID, subID, domID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	email := "atomic-retry-" + sfx + "@linketic.test"
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE recipient_digest=$1`, crypto.SHA256Bytes([]byte(email)))
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id=$1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE id=$1`, subID)
		_, _ = pool.Exec(bg, `DELETE FROM notification_preferences WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
	})
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'原子重试用户','active')`, uID)
	_, _ = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, email, strings.ToLower(email))
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'原子空间',$2,$3,'global')`, wsID, "ws-atom-"+sfx, freePlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID)
	_, _ = pool.Exec(ctx, `INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end) VALUES ($1,$2,$3,'stripe',$4,'cus_atom','active','recurring',now()-interval '28 days',now()+interval '2 days',false)`, subID, wsID, proPlanID, "sub_atom_"+sfx)
	_, _ = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, valid_until) VALUES ($1,$2,$3,'short','global','cloudflare','active',now()+interval '5 days')`, domID, wsID, "atom-"+sfx+".example.test")

	failOnce := func(ctx context.Context, q messaging.QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req messaging.MailRequest) (messaging.MailEnqueueStatus, error) {
		return messaging.MailStatusFailed, fmt.Errorf("simulated transient outbox error")
	}

	// 1. BillingReconciler 注入瞬时入队失败 -> 事务回滚 notifications=0 -> 恢复重跑 notifications=1 且 Mailpit 收到 1 封
	br := &BillingReconciler{Pool: pool, Cipher: cip, AppOrigin: cfg.AppOrigin, WebOrigin: cfg.WebOrigin, enqueueMailFn: failOnce}
	if _, err := br.ReconcileOnce(ctx); err == nil {
		t.Fatal("BillingReconciler 瞬时入队失败时应返回错误并回滚事务")
	}
	var cnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='renewal_upcoming'`, uID).Scan(&cnt)
	if cnt != 0 {
		t.Fatalf("BillingReconciler 回滚后 notifications 必须为 0，实际 %d", cnt)
	}
	br.enqueueMailFn = nil
	if n, err := br.ReconcileOnce(ctx); err != nil || n == 0 {
		t.Fatalf("BillingReconciler 恢复重跑失败: n=%d err=%v", n, err)
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='renewal_upcoming'`, uID).Scan(&cnt)
	if cnt != 1 {
		t.Fatalf("BillingReconciler 恢复重跑后 notifications 必须为 1，实际 %d", cnt)
	}

	// 2. DomainCertChecker 注入瞬时入队失败 -> 事务回滚 notifications=0 -> 恢复重跑 notifications=1 且 Mailpit 收到 1 封
	cc := &DomainCertChecker{Pool: pool, Cipher: cip, AppOrigin: cfg.AppOrigin, WebOrigin: cfg.WebOrigin, enqueueMailFn: failOnce}
	if _, err := cc.CheckExpiringOnce(ctx); err == nil {
		t.Fatal("DomainCertChecker 瞬时入队失败时应返回错误并回滚事务")
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='cert_expiring'`, uID).Scan(&cnt)
	if cnt != 0 {
		t.Fatalf("DomainCertChecker 回滚后 notifications 必须为 0，实际 %d", cnt)
	}
	cc.enqueueMailFn = nil
	if n, err := cc.CheckExpiringOnce(ctx); err != nil || n == 0 {
		t.Fatalf("DomainCertChecker 恢复重跑失败: n=%d err=%v", n, err)
	}
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='cert_expiring'`, uID).Scan(&cnt)
	if cnt != 1 {
		t.Fatalf("DomainCertChecker 恢复重跑后 notifications 必须为 1，实际 %d", cnt)
	}

	// 确认恢复后 Mailpit 实收 2 封（renewal + cert_expiring）
	tpls, _ := deliverPendingWorkspaceMails(t, pool, cip, wsID)
	if len(tpls) != 2 {
		t.Fatalf("恢复重跑后应恰好投递 2 封邮件，实际 %v", tpls)
	}

	// 3. 关闭 resource_moderation 偏好后，新的 cert_expiring 正常提交 notifications=1 且 0 邮件，重跑不重复
	_, _ = pool.Exec(ctx, `INSERT INTO notification_preferences (user_id, optional_categories) VALUES ($1, '{}')`, uID)
	domSup := id.NewV7()
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DELETE FROM domains WHERE id=$1`, domSup) })
	_, _ = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, valid_until) VALUES ($1,$2,$3,'short','global','cloudflare','active',now()+interval '4 days')`, domSup, wsID, "sup-"+sfx+".example.test")
	if _, err := cc.CheckExpiringOnce(ctx); err != nil {
		t.Fatalf("关闭偏好后 CheckExpiringOnce 应正常提交: %v", err)
	}
	if _, err := cc.CheckExpiringOnce(ctx); err != nil {
		t.Fatalf("重复运行 CheckExpiringOnce 失败: %v", err)
	}
	var supNotif, supMail int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='cert_expiring' AND params->>'domain_id'=$2`, uID, domSup.String()).Scan(&supNotif)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='cert_expiring' AND business_key LIKE 'cert_expiring:' || $2 || '%'`, wsID, domSup.String()).Scan(&supMail)
	if supNotif != 1 || supMail != 0 {
		t.Fatalf("关闭 resource_moderation 偏好应提交 notifications=1 且 0 邮件，实际 notif=%d mail=%d", supNotif, supMail)
	}
}
