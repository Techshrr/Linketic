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
	if len(dst) != 9 || len(dst) != len(src) {
		t.Fatalf("期望 defaultPromoCampaigns 与 settings 对齐（9 个），实际 staff=%d settings=%d", len(dst), len(src))
	}
	found := false
	for i := range src {
		if dst[i].Slug != src[i].Slug {
			t.Fatalf("第 %d 项 slug 不一致: staff=%q settings=%q", i, dst[i].Slug, src[i].Slug)
		}
		if dst[i].Slug == "national-day" {
			found = true
		}
	}
	if !found {
		t.Fatal("缺少 national-day 国庆节预设活动")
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
