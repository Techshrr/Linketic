package billing

import (
	"context"
	"encoding/json"
	"errors"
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

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestPublicPromosAndBillingHelpers(t *testing.T) {
	svc := &Service{
		Config: config.Config{AppEnv: "test", Region: "global"},
		Settings: settings.NewService(nil, nil, config.Config{
			AppEnv: "test", Region: "global",
		}),
	}
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	svc.Now = func() time.Time { return now }

	// 列表仅返回当前 active==true 的活动；默认全关闭时返回空数组，不暴露其他未开启排期或折扣
	listReq := httptest.NewRequest(http.MethodGet, "/api/v1/promos", nil)
	listRec := httptest.NewRecorder()
	svc.HandleListPublicPromos(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("HandleListPublicPromos 期望 200，实际 %d", listRec.Code)
	}
	var listResp struct {
		Enabled bool             `json:"enabled"`
		Items   []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Items) != 0 {
		t.Fatalf("默认无开启活动时期望返回空数组，实际 %d", len(listResp.Items))
	}

	// 新增国庆节活动 slug 关闭时返回 200 + inactive，且不泄露 discount_pct / plan_prices / 未公开文案
	ndReq := httptest.NewRequest(http.MethodGet, "/api/v1/promos/national-day", nil)
	ndCtx := chi.NewRouteContext()
	ndCtx.URLParams.Add("slug", "national-day")
	ndReq = ndReq.WithContext(context.WithValue(ndReq.Context(), chi.RouteCtxKey, ndCtx))
	ndRec := httptest.NewRecorder()
	svc.HandleGetPublicPromo(ndRec, ndReq)
	if ndRec.Code != http.StatusOK {
		t.Fatalf("national-day 活动关闭时应返 200，实际 %d", ndRec.Code)
	}
	ndBody := ndRec.Body.String()
	if !strings.Contains(ndBody, `"slug":"national-day"`) || !strings.Contains(ndBody, `"status":"inactive"`) || !strings.Contains(ndBody, `"active":false`) {
		t.Fatalf("national-day 返回异常: %s", ndBody)
	}
	if strings.Contains(ndBody, `"discount_pct"`) || strings.Contains(ndBody, `"plan_prices"`) || strings.Contains(ndBody, `"headline"`) {
		t.Fatalf("未开启活动不得泄露折扣或未公开配置: %s", ndBody)
	}

	// 未知 slug 返 404
	unkReq := httptest.NewRequest(http.MethodGet, "/api/v1/promos/no-such-promo", nil)
	unkCtx := chi.NewRouteContext()
	unkCtx.URLParams.Add("slug", "no-such-promo")
	unkReq = unkReq.WithContext(context.WithValue(unkReq.Context(), chi.RouteCtxKey, unkCtx))
	unkRec := httptest.NewRecorder()
	svc.HandleGetPublicPromo(unkRec, unkReq)
	if unkRec.Code != http.StatusNotFound {
		t.Fatalf("未知活动 slug 应返 404，实际 %d", unkRec.Code)
	}

	// 新增通用临时专场 special 关闭时返 200 + inactive，且不泄露折扣与未公开文案
	spReq := httptest.NewRequest(http.MethodGet, "/api/v1/promos/special", nil)
	spCtx := chi.NewRouteContext()
	spCtx.URLParams.Add("slug", "special")
	spReq = spReq.WithContext(context.WithValue(spReq.Context(), chi.RouteCtxKey, spCtx))
	spRec := httptest.NewRecorder()
	svc.HandleGetPublicPromo(spRec, spReq)
	if spRec.Code != http.StatusOK {
		t.Fatalf("special 活动关闭时应返 200，实际 %d", spRec.Code)
	}
	spBody := spRec.Body.String()
	if !strings.Contains(spBody, `"slug":"special"`) || !strings.Contains(spBody, `"status":"inactive"`) || !strings.Contains(spBody, `"active":false`) {
		t.Fatalf("special 返回异常: %s", spBody)
	}
	if strings.Contains(spBody, `"discount_pct"`) || strings.Contains(spBody, `"plan_prices"`) || strings.Contains(spBody, `"headline"`) {
		t.Fatalf("special 未开启时不得泄露折扣或未公开配置: %s", spBody)
	}

	// 已知但关闭的活动返 200 + active: false + status: inactive
	knownReq := httptest.NewRequest(http.MethodGet, "/api/v1/promos/double-11", nil)
	kCtx := chi.NewRouteContext()
	kCtx.URLParams.Add("slug", "double-11")
	knownReq = knownReq.WithContext(context.WithValue(knownReq.Context(), chi.RouteCtxKey, kCtx))
	knownRec := httptest.NewRecorder()
	svc.HandleGetPublicPromo(knownRec, knownReq)
	if knownRec.Code != http.StatusOK {
		t.Fatalf("已知活动关闭时应返 200，实际 %d", knownRec.Code)
	}
	if !strings.Contains(knownRec.Body.String(), `"active":false`) || !strings.Contains(knownRec.Body.String(), `"status":"inactive"`) {
		t.Fatalf("关闭活动返回异常: %s", knownRec.Body.String())
	}

	// 辅助函数验证：未开启活动不打折；topup 不允许抵扣余额
	if slug, disc := svc.resolvePromoDiscount(context.Background(), "double-11", "pro", "CNY", "month", 12900, now); disc != 0 || slug != "" {
		t.Fatalf("未启用活动绝不能打折: slug=%q disc=%d", slug, disc)
	}
	tr := true
	if svc.shouldApplyCredit(context.Background(), &tr, "topup") {
		t.Fatal("充值账单禁止使用余额抵扣自己")
	}
	if got := formatSignedMoneyMinor("CNY", -500); got != "-CNY 5.00" {
		t.Fatalf("formatSignedMoneyMinor 错误: %q", got)
	}
	if got := inferPaymentMethod("alipay:123", nil); got != "alipay" {
		t.Fatalf("inferPaymentMethod(alipay) 错误: %q", got)
	}
	if got := inferPaymentMethod("wechat:456", nil); got != "wechat_pay" {
		t.Fatalf("inferPaymentMethod(wechat) 错误: %q", got)
	}
	if got := inferPaymentMethod("credit:789", nil); got != "credit" {
		t.Fatalf("inferPaymentMethod(credit) 错误: %q", got)
	}
}

func TestInvoiceItemPlanTierCompat(t *testing.T) {
	// 1. 兼容后台格式：plan_tier / quantity / unit_price_minor
	rawStaff := []byte(`[
		{"description":"专业版 · 按年","kind":"plan","plan_tier":"PRO","period":"year","quantity":2,"unit_price_minor":9900}
	]`)
	items := decodeInvoiceItems(rawStaff)
	if len(items) != 1 {
		t.Fatalf("期望 1 条明细，实际 %d", len(items))
	}
	it := items[0]
	if it.Tier != "pro" || it.PlanTier != "pro" || it.Qty != 2 || it.UnitMinor != 9900 || it.AmountMinor != 19800 {
		t.Fatalf("后台格式兼容解析异常: %+v", it)
	}

	// 2. 兼容计费格式：tier / qty / unit_minor
	rawBilling := []byte(`[
		{"description":"轻量版 · 月付","kind":"plan","tier":"LITE","period":"month","qty":3,"unit_minor":3900,"amount_minor":11700}
	]`)
	bItems := decodeInvoiceItems(rawBilling)
	if len(bItems) != 1 {
		t.Fatalf("期望 1 条明细，实际 %d", len(bItems))
	}
	bit := bItems[0]
	if bit.Tier != "lite" || bit.PlanTier != "lite" || bit.Qty != 3 || bit.UnitMinor != 3900 || bit.AmountMinor != 11700 {
		t.Fatalf("计费格式兼容解析异常: %+v", bit)
	}
}

func TestLateCallbackGuards(t *testing.T) {
	// 1. 正常待付账单非迟到
	if isLate, insuff := evaluateLatePayment("unpaid", "open", 1000, 0, 1000); isLate || insuff {
		t.Fatalf("正常待付账单误判: isLate=%v insuff=%v", isLate, insuff)
	}
	// 2. 已作废账单但外部实付+净抵扣余额足额覆盖
	if isLate, insuff := evaluateLatePayment("cancelled", "expired", 6000, 4000, 10000); !isLate || insuff {
		t.Fatalf("足额迟到支付误判: isLate=%v insuff=%v", isLate, insuff)
	}
	// 3. 已过期会话且实付+净抵扣余额不足额 -> 严禁开通套餐
	if isLate, insuff := evaluateLatePayment("unpaid", "expired", 6000, 0, 10000); !isLate || !insuff {
		t.Fatalf("不足额迟到支付应拦截: isLate=%v insuff=%v", isLate, insuff)
	}
	// 4. 负值净抵扣余额（异常数据）被归零防绕过
	if isLate, insuff := evaluateLatePayment("cancelled", "open", 5000, -9999, 10000); !isLate || !insuff {
		t.Fatalf("负净抵扣余额应按 0 计算: isLate=%v insuff=%v", isLate, insuff)
	}

	// 5. manual 账单无有效付费套餐不写权益、不降级
	if !isManualWithoutPaidPlan("manual", "") || !isManualWithoutPaidPlan("manual", "free") {
		t.Fatal("无有效付费套餐的 manual 账单应被识别")
	}
	if isManualWithoutPaidPlan("manual", "pro") || isManualWithoutPaidPlan("plan", "") {
		t.Fatal("带付费套餐的 manual 或 plan 账单不应被误判为无套餐 manual")
	}

	// 6. 统一 source_key 与历史查重键集合
	invID := uuid.New()
	pk, ck := resolvePrepaidSourceKeys(invID, true, "lkali_123", "alipay:cs:lkali_123")
	if pk != "inv:"+invID.String() {
		t.Fatalf("有预建账单时 primaryKey 应统一为 inv:<id>，实际 %q", pk)
	}
	wantPresent := map[string]bool{
		"inv:" + invID.String():               false,
		"invoice_waive:" + invID.String():     false,
		"invoice_mark_paid:" + invID.String(): false,
		"alipay:cs:lkali_123":                 false,
		"stripe:cs:lkali_123":                 false,
		"wechat:cs:lkali_123":                 false,
		"cs:lkali_123":                        false,
	}
	for _, k := range ck {
		if _, ok := wantPresent[k]; ok {
			wantPresent[k] = true
		}
	}
	for k, ok := range wantPresent {
		if !ok {
			t.Fatalf("查重键集合缺少 %q: %v", k, ck)
		}
	}
	// 无预建账单时保留原 fallbackSourceKey（兼容历史直连 Stripe 回调）
	pkLegacy, _ := resolvePrepaidSourceKeys(uuid.Nil, false, "cs_abc", "stripe:cs:cs_abc")
	if pkLegacy != "stripe:cs:cs_abc" {
		t.Fatalf("无预建账单时应保留原 source_key，实际 %q", pkLegacy)
	}
}

func TestCreditsConcurrencyReceiptAndFulfillDB(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过数据库集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	var hasTable bool
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='credit_accounts')`).Scan(&hasTable)
	if !hasTable {
		t.Skip("测试库尚未应用迁移 014")
	}

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 17)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{AppEnv: "test", Region: "cn", AppOrigin: "http://127.0.0.1:5173", BillingMode: "fixture"}
	svc := &Service{Pool: pool, Config: cfg, Cipher: cip, Settings: settings.NewService(pool, cip, cfg)}

	uid := id.NewV7()
	wsID := id.NewV7()
	sfx := strings.ReplaceAll(uid.String(), "-", "")[16:]
	freePlanID := uuid.MustParse(freePlanIDStr)
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("SQL 失败: %v (%s)", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, display_name, state) VALUES ($1,'CreditTester','active')`, uid)
	mustExec(`INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at) VALUES ($1,$2,$3,$3,true,now())`, id.NewV7(), uid, "cred_"+sfx+"@example.test")
	mustExec(`INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'CredWS',$2,$3,$4,'cn','active')`, wsID, "credws-"+sfx, uid, freePlanID)
	mustExec(`INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uid)

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM credit_ledger WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM credit_accounts WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uid)
	})

	// 1. 充值 10000 分，并发 5 笔各扣 3000 分 -> 仅 3 笔成功，余额剩 1000 分，绝不为负
	tx0, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := AdjustUserCreditTx(ctx, tx0, uid, &wsID, nil, "CNY", 10000, "topup", "初始充值", "system", nil); err != nil {
		_ = tx0.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx0.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	var okCnt, failCnt atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tx, err := pool.Begin(ctx)
			if err != nil {
				failCnt.Add(1)
				return
			}
			_, _, err = AdjustUserCreditTx(ctx, tx, uid, &wsID, nil, "CNY", -3000, "invoice_apply", "并发扣减", "user", &uid)
			if err != nil {
				_ = tx.Rollback(ctx)
				if errors.Is(err, ErrInsufficientCredit) {
					failCnt.Add(1)
				}
				return
			}
			if err := tx.Commit(ctx); err != nil {
				failCnt.Add(1)
				return
			}
			okCnt.Add(1)
		}()
	}
	wg.Wait()
	if okCnt.Load() != 3 || failCnt.Load() != 2 {
		t.Fatalf("并发扣减结果异常: ok=%d fail=%d", okCnt.Load(), failCnt.Load())
	}

	// 2. 创建一条带预扣余额的 unpaid 账单，验证 ReleaseInvoiceCreditTx 幂等释放 + FulfillInvoicePlanTx 免单履约 + 收据 200
	invID := id.NewV7()
	itemsRaw, _ := json.Marshal([]InvoiceItem{{Description: "PRO 套餐（月付）", Kind: "plan", PlanID: proPlanID.String(), Tier: "pro", Period: "month", Qty: 1, UnitMinor: 12900, AmountMinor: 12900}})
	tx1, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	mustExecTx := func(tx pgx.Tx, sql string, args ...any) {
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatalf("tx SQL 失败: %v", err)
		}
	}
	mustExecTx(tx1, `
		INSERT INTO invoices (id, workspace_id, invoice_type, provider_ref, items, subtotal_minor, credit_applied_minor, amount_minor, paid_minor, currency, status, payment_method)
		VALUES ($1,$2,'plan',$3,$4,12900,1000,12900,0,'CNY','unpaid','alipay')
	`, invID, wsID, "pending:"+invID.String(), itemsRaw)
	if _, _, err := AdjustUserCreditTx(ctx, tx1, uid, &wsID, &invID, "CNY", -1000, "invoice_apply", "预扣", "user", &uid); err != nil {
		_ = tx1.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx1.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	// 释放两次应幂等，仅退回 1000
	for i := 0; i < 2; i++ {
		txR, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		rel, err := ReleaseInvoiceCreditTx(ctx, txR, invID, "system", nil, "测试取消")
		if err != nil {
			_ = txR.Rollback(ctx)
			t.Fatal(err)
		}
		if err := txR.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if i == 0 && rel != 1000 {
			t.Fatalf("首次释放期望 1000，实际 %d", rel)
		}
		if i == 1 && rel != 0 {
			t.Fatalf("第二次释放应幂等返回 0，实际 %d", rel)
		}
	}

	// 免单履约：开通 Pro 套餐
	txF, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := FulfillInvoicePlanTx(ctx, txF, invID, time.Now().UTC(), cip, cfg.AppOrigin); err != nil {
		_ = txF.Rollback(ctx)
		t.Fatal(err)
	}
	if err := txF.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var gotPlan uuid.UUID
	_ = pool.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id=$1`, wsID).Scan(&gotPlan)
	if gotPlan != proPlanID {
		t.Fatalf("FulfillInvoicePlanTx 未将空间升级至 Pro: %s", gotPlan)
	}

	// HandleGetInvoiceReceipt 对任意渠道一律返 200
	req := httptest.NewRequest(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/billing/invoices/"+invID.String(), nil)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("wid", wsID.String())
	rctx.URLParams.Add("id", invID.String())
	req = req.WithContext(context.WithValue(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uid}), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	svc.HandleGetInvoiceReceipt(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleGetInvoiceReceipt 期望 200，实际 %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"invoice_no"`) {
		t.Fatalf("收据详情缺少 invoice_no: %s", rec.Body.String())
	}
}
