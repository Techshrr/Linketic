package resources

import (
	"testing"

	"github.com/google/uuid"
)

func TestFormatPlanItemIncludesFullPrices(t *testing.T) {
	pid := uuid.MustParse("00000000-0000-4000-8000-000000000053")
	limitsRaw := []byte(`{"creations":10000,"domains":10,"bio":null,"csv":false}`)
	pricesRaw := []byte(`{"USD":{"month":1900,"year":18240},"CNY":{"month":12900,"year":123840}}`)

	item := formatPlanItem(pid, "pro", limitsRaw, pricesRaw)
	if item["id"] != pid.String() || item["tier"] != "pro" {
		t.Fatalf("基础字段异常: %+v", item)
	}
	if item["price_minor"] != int64(1900) || item["currency"] != "USD" || item["period"] != "month" {
		t.Fatalf("向后兼容价格字段异常: %+v", item)
	}
	prices, ok := item["prices"].(map[string]any)
	if !ok {
		t.Fatalf("缺少 prices 对象: %+v", item)
	}
	cny, ok := prices["CNY"].(map[string]any)
	if !ok || cny["month"] != float64(12900) || cny["year"] != float64(123840) {
		t.Fatalf("prices.CNY 月付/年付字段不完整: %+v", prices["CNY"])
	}
	usd, ok := prices["USD"].(map[string]any)
	if !ok || usd["month"] != float64(1900) || usd["year"] != float64(18240) {
		t.Fatalf("prices.USD 月付/年付字段不完整: %+v", prices["USD"])
	}
	limits := item["limits"].(map[string]string)
	if limits["bio"] != "unlimited" || limits["creations"] != "10000" {
		t.Fatalf("limits 格式化异常: %+v", limits)
	}
}
