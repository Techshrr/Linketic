package staff

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/linketic/linketic/internal/settings"
)

func TestParseInvoiceItemsCompatWithBillingFormat(t *testing.T) {
	// billing.InvoiceItem 写入 JSON 使用 tier / qty / unit_minor
	raw := []byte(`[
		{"description":"专业版 · 按年预付","kind":"plan","tier":"PRO","period":"year","qty":2,"unit_minor":9900,"amount_minor":19800}
	]`)
	items := parseInvoiceItems(raw)
	if len(items) != 1 {
		t.Fatalf("期望解析出 1 条明细，实际 %d", len(items))
	}
	it := items[0]
	if it.PlanTier != "pro" || it.Period != "year" || it.Quantity != 2 || it.UnitPriceMinor != 9900 || it.AmountMinor != 19800 {
		t.Fatalf("兼容 billing.InvoiceItem 解析结果异常: %+v", it)
	}

	// 序列化输出保持后台规范字段，不混入重复别名键
	encoded, err := json.Marshal(it)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(encoded, &m); err != nil {
		t.Fatal(err)
	}
	if m["plan_tier"] != "pro" || m["quantity"] != float64(2) || m["unit_price_minor"] != float64(9900) {
		t.Fatalf("规范序列化字段异常: %s", string(encoded))
	}

	// 后台自身格式仍正常兼容
	staffRaw := []byte(`[{"description":"人工服务","quantity":1,"unit_price_minor":5000,"plan_tier":"lite","period":"month"}]`)
	staffItems := parseInvoiceItems(staffRaw)
	if len(staffItems) != 1 || staffItems[0].PlanTier != "lite" || staffItems[0].AmountMinor != 5000 {
		t.Fatalf("兼容后台格式解析结果异常: %+v", staffItems)
	}
}

func TestDefaultPromoCampaignsIncludesNationalDayParity(t *testing.T) {
	src := settings.DefaultPromoCampaigns()
	dst := defaultPromoCampaigns()
	if len(dst) != 10 || len(dst) != len(src) {
		t.Fatalf("期望 defaultPromoCampaigns 与 settings 对齐（10 个），实际 staff=%d settings=%d", len(dst), len(src))
	}
	foundND := false
	foundSpecial := false
	for i := range src {
		if dst[i].Slug != src[i].Slug {
			t.Fatalf("第 %d 项 slug 不一致: staff=%q settings=%q", i, dst[i].Slug, src[i].Slug)
		}
		if dst[i].Slug == "national-day" {
			foundND = true
		}
		if dst[i].Slug == "special" {
			foundSpecial = true
		}
	}
	if !foundND {
		t.Fatal("缺少 national-day 国庆节预设活动")
	}
	if !foundSpecial {
		t.Fatal("缺少 special 通用临时专场预设活动")
	}
}

func TestComputeRefundCaps(t *testing.T) {
	// 1. 全余额支付账单：cashCap=0，不允许原路退回
	cashCap, rem := computeRefundCaps(10000, 0, 10000, 0, 0)
	if cashCap != 0 || rem != 10000 {
		t.Fatalf("全余额支付上限异常: cashCap=%d rem=%d", cashCap, rem)
	}
	// 2. 混合支付账单（应付 10000，余额抵扣 4000，外部实付 6000）
	cashCap, rem = computeRefundCaps(10000, 6000, 4000, 2000, 1000)
	if cashCap != 6000 || rem != 8000 {
		t.Fatalf("混合支付上限异常: cashCap=%d rem=%d", cashCap, rem)
	}
	// 3. 兼容迁移 014 前历史账单（paid_minor=0 && credit_applied_minor=0）
	cashCap, rem = computeRefundCaps(9900, 0, 0, 0, 0)
	if cashCap != 9900 || rem != 9900 {
		t.Fatalf("历史账单兼容上限异常: cashCap=%d rem=%d", cashCap, rem)
	}
	// 4. 已全额退款
	cashCap, rem = computeRefundCaps(9900, 9900, 0, 9900, 0)
	if cashCap != 9900 || rem != 0 {
		t.Fatalf("全额已退上限异常: cashCap=%d rem=%d", cashCap, rem)
	}
}

func TestPruneDisabledPromoHeaderLinks(t *testing.T) {
	links := []settings.NavLinkItem{
		{Label: "定价", Href: "/pricing", Visible: true},
		{Label: "国庆特惠", Href: "/promo/national-day", Visible: true},
		{Label: "双十一", Href: "/promo/double-11", Visible: true},
		{Label: "帮助", Href: "/help", Visible: true},
	}
	kept, removed := pruneDisabledPromoHeaderLinks(links, map[string]bool{"national-day": true})
	if len(kept) != 3 || kept[1].Href != "/promo/national-day" {
		t.Fatalf("保留的导航项异常: %+v", kept)
	}
	if len(removed) != 1 || removed[0] != "double-11" {
		t.Fatalf("自动移除的活动列表异常: %+v", removed)
	}
}

func TestRefundTopupUsesCreditAccounts(t *testing.T) {
	data, err := os.ReadFile("m7_handlers.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	if strings.Contains(src, "FROM user_credits") {
		t.Fatal("m7_handlers.go 仍存在错误表名 user_credits，必须改为 credit_accounts")
	}
	if !strings.Contains(src, "FROM credit_accounts") {
		t.Fatal("m7_handlers.go 缺少 credit_accounts 查询")
	}
	if !strings.Contains(src, "WHERE invoice_id = $1 AND kind = 'topup'") {
		t.Fatal("充值原路退款扣回必须优先查询 credit_ledger(kind='topup') 原入账用户")
	}
	if !strings.Contains(src, "idempotency_key = $1 OR provider_ref = $2") {
		t.Fatal("退款幂等查重必须使用 idempotency_key 并兼容旧 provider_ref")
	}
}

func TestRefundSupersedesPending(t *testing.T) {
	data, err := os.ReadFile("m7_handlers.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	if strings.Contains(src, "UPDATE refunds SET status = 'succeeded' WHERE invoice_id = $1 AND status = 'pending'") {
		t.Fatal("严禁将关联 pending 退款申请更新为 succeeded")
	}
	if !strings.Contains(src, "UPDATE refunds SET status = 'superseded' WHERE invoice_id = $1 AND status = 'pending'") {
		t.Fatal("关联 pending 退款申请必须更新为 superseded")
	}
}

func TestRefundCapsWithDestination(t *testing.T) {
	// Stripe 渠道识别：非 Stripe 渠道严禁触发 StripeRefund
	if isStripeRefundableInvoice("alipay:20261229", "alipay") {
		t.Fatal("支付宝账单不应调用 StripeRefund")
	}
	if isStripeRefundableInvoice("wechat:4200001", "wechat_pay") {
		t.Fatal("微信支付账单不应调用 StripeRefund")
	}
	if isStripeRefundableInvoice("manual:123", "bank_transfer") {
		t.Fatal("人工转账账单不应调用 StripeRefund")
	}
	if isStripeRefundableInvoice("credit:123", "credit") {
		t.Fatal("余额支付账单不应调用 StripeRefund")
	}
	if isStripeRefundableInvoice("in_123", "alipay") {
		t.Fatal("payment_method=alipay 不应调用 StripeRefund")
	}
	if isStripeRefundableInvoice("", "card") {
		t.Fatal("空 provider_ref 不应调用 StripeRefund")
	}
	if !isStripeRefundableInvoice("in_123456", "card") {
		t.Fatal("Stripe 账单应允许调用 StripeRefund")
	}

	// 精准撤销权益 source_key 列表
	invID := uuid.New()
	keys := buildInvoiceRevokeSourceKeys(invID, "in_abc", "cs_xyz", "sub_123")
	keySet := make(map[string]bool, len(keys))
	for _, k := range keys {
		keySet[k] = true
	}
	for _, must := range []string{
		"inv:" + invID.String(),
		"invoice_waive:" + invID.String(),
		"invoice_mark_paid:" + invID.String(),
		"stripe:cs:cs_xyz",
		"alipay:cs:cs_xyz",
		"wechat:cs:cs_xyz",
		"cs:cs_xyz",
		"stripe:in_abc",
		"in_abc",
		"stripe:sub_123",
	} {
		if !keySet[must] {
			t.Fatalf("撤销列表缺少 %q: %v", must, keys)
		}
	}

	// 游标编解码往返
	now := time.Now().UTC().Truncate(time.Microsecond)
	tok := encodeTimeIDCursor(now, invID)
	gotT, gotID, ok := decodeTimeIDCursor(tok)
	if !ok || !gotT.Equal(now) || gotID != invID {
		t.Fatalf("timeIDCursor 往返异常: ok=%v t=%v id=%v", ok, gotT, gotID)
	}
	if _, _, ok := decodeTimeIDCursor("not-valid-base64!"); ok {
		t.Fatal("非法游标应返回 ok=false")
	}
	kTok := encodeKeyCursor("credit_topup_enabled")
	gotK, ok := decodeKeyCursor(kTok)
	if !ok || gotK != "credit_topup_enabled" {
		t.Fatalf("keyCursor 往返异常: ok=%v k=%q", ok, gotK)
	}

	// 明细金额溢出校验
	var overflow invoiceLineItem
	if err := json.Unmarshal([]byte(`{"description":"溢出测试","quantity":10,"unit_price_minor":922337203685477581}`), &overflow); err == nil {
		t.Fatal("unit_price_minor * quantity 溢出 int64 应返回错误")
	}
}
