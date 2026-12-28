package staff

import (
	"encoding/json"
	"testing"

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
