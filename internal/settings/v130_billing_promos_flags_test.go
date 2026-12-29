package settings

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
)

func TestFeatureFlagsDefaultsAndNilPool(t *testing.T) {
	if len(KnownFeatureFlags) != 9 {
		t.Fatalf("预置功能开关数量应为 9，实际 %d", len(KnownFeatureFlags))
	}
	expected := map[string]bool{
		FlagPublicRegistration:       true,
		FlagCreditTopupEnabled:       true,
		FlagCreditAutoApply:          false,
		FlagInvoiceAutoCancelOverdue: true,
		FlagCustomDomainsEnabled:     true,
		FlagFileSharingEnabled:       true,
		FlagBioPagesEnabled:          true,
		FlagAPIKeysEnabled:           true,
		FlagPromoCampaignsEnabled:    true,
	}
	m := GetFlagsMap(context.Background(), nil)
	for k, want := range expected {
		if m[k] != want {
			t.Fatalf("开关 %s 默认值期望 %v，实际 %v", k, want, m[k])
		}
		if got := IsFlagEnabled(context.Background(), nil, k, !want); got != want {
			t.Fatalf("IsFlagEnabled(%s) 期望 %v，实际 %v", k, want, got)
		}
	}
	if !IsFlagEnabled(context.Background(), nil, "unknown_flag_xyz", true) {
		t.Fatal("未知开关无池时应回退 fallback=true")
	}
	InvalidateFlagsCache()
}

func TestBillingConfigValidationAndPrefix(t *testing.T) {
	def := DefaultBillingConfig()
	if _, err := ValidateBillingConfig(def); err != nil {
		t.Fatalf("默认计费配置校验失败: %v", err)
	}

	// 非法汇率/折扣/时间/前缀/XSS 外链必须被拒绝
	badCases := []struct {
		name   string
		mutate func(*BillingConfigValue)
	}{
		{"rate_low", func(c *BillingConfigValue) { c.USDToCNYRate = 0.5 }},
		{"rate_high", func(c *BillingConfigValue) { c.USDToCNYRate = 25.0 }},
		{"discount_low", func(c *BillingConfigValue) { c.AnnualDiscountPct = 49 }},
		{"discount_high", func(c *BillingConfigValue) { c.AnnualDiscountPct = 101 }},
		{"due_hours", func(c *BillingConfigValue) { c.InvoiceDueHours = 0 }},
		{"reminder_hours", func(c *BillingConfigValue) { c.InvoiceReminderBeforeHours = 200 }},
		{"cancel_days", func(c *BillingConfigValue) { c.InvoiceAutoCancelDays = 91 }},
		{"bad_placeholder", func(c *BillingConfigValue) { c.InvoicePrefixFormat = "INV-{UNKNOWN}-" }},
		{"bad_prefix_chars", func(c *BillingConfigValue) { c.InvoicePrefixFormat = "INV/$/" }},
		{"bad_ws_prefix", func(c *BillingConfigValue) { c.PersonalWorkspacePrefix = "-bad" }},
		{"xss_js_url", func(c *BillingConfigValue) { c.ExternalStatusURL = "javascript:alert(1)" }},
		{"xss_data_url", func(c *BillingConfigValue) { c.ExternalStatusURL = "data:text/html,hi" }},
		{"ftp_url", func(c *BillingConfigValue) { c.ExternalStatusURL = "ftp://status.example.com" }},
		{"userinfo_url", func(c *BillingConfigValue) { c.ExternalStatusURL = "https://user:pass@status.example.com" }},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := DefaultBillingConfig()
			tc.mutate(&cfg)
			if _, err := ValidateBillingConfig(cfg); err == nil {
				t.Fatalf("期望 %s 校验失败，但返回 nil", tc.name)
			}
		})
	}

	// 允许留空个人空间前缀或保留无结尾连字符前缀
	cfgEmpty := DefaultBillingConfig()
	cfgEmpty.PersonalWorkspacePrefix = ""
	cfgEmpty.ExternalStatusURL = "https://status.linketic.example"
	clean, err := ValidateBillingConfig(cfgEmpty)
	if err != nil || clean.PersonalWorkspacePrefix != "" {
		t.Fatalf("留空个人空间前缀与合法 HTTPS 状态页应通过: %+v err=%v", clean, err)
	}
	cfgKeep := DefaultBillingConfig()
	cfgKeep.PersonalWorkspacePrefix = "ws"
	cleanKeep, err := ValidateBillingConfig(cfgKeep)
	if err != nil || cleanKeep.PersonalWorkspacePrefix != "ws" {
		t.Fatalf("非空前缀应保留原样: %+v err=%v", cleanKeep, err)
	}

	fixed := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	if got := FormatInvoicePrefix("LK-{YYYY}{MM}{DD}-", fixed); got != "LK-20261228-" {
		t.Fatalf("FormatInvoicePrefix 期望 LK-20261228-，实际 %q", got)
	}
}

func TestPromoCampaignsDefaultsValidationAndPricing(t *testing.T) {
	defs := DefaultPromoCampaigns()
	if len(defs) != 10 {
		t.Fatalf("预置活动数量应为 10（9 节日 + 1 通用临时专场），实际 %d", len(defs))
	}
	wantSlugs := []string{"new-year", "spring-festival", "618", "national-day", "double-11", "black-friday", "cyber-monday", "christmas", "anniversary", "special"}
	for i, slug := range wantSlugs {
		if defs[i].Slug != slug {
			t.Fatalf("第 %d 个活动 slug 期望 %q，实际 %q", i, slug, defs[i].Slug)
		}
		if defs[i].Enabled {
			t.Fatalf("预置活动 %s 必须默认 disabled", slug)
		}
		if defs[i].Badge == "" || defs[i].Headline == "" || defs[i].Subheadline == "" || defs[i].Description == "" || len(defs[i].Highlights) < 3 || len(defs[i].Rules) < 3 {
			t.Fatalf("预置活动 %s 文案或卖点/规则不完整: %+v", slug, defs[i])
		}
		joined := strings.Join(append(append([]string{defs[i].Name, defs[i].Badge, defs[i].Headline, defs[i].Subheadline, defs[i].Description}, defs[i].Highlights...), defs[i].Rules...), "\n")
		for _, banned := range []string{"你", "→", "赋能", "抓手", "态势", "强力驱动", "360° 全景", "一站式"} {
			if strings.Contains(joined, banned) {
				t.Fatalf("预置活动 %s 文案包含禁用词或违规范字符 %q", slug, banned)
			}
		}
	}
	if _, err := ValidatePromos(defs); err != nil {
		t.Fatalf("默认活动列表校验失败: %v", err)
	}

	now := time.Date(2026, 11, 11, 12, 0, 0, 0, time.UTC)
	camp := defs[4] // double-11
	if st := EvaluatePromoStatus(camp, now); st != "inactive" {
		t.Fatalf("未启用活动状态应为 inactive，实际 %s", st)
	}
	camp.Enabled = true
	camp.StartsAt = now.Add(time.Hour).Format(time.RFC3339)
	camp.EndsAt = now.Add(24 * time.Hour).Format(time.RFC3339)
	if st := EvaluatePromoStatus(camp, now); st != "upcoming" {
		t.Fatalf("未开始活动状态应为 upcoming，实际 %s", st)
	}
	camp.StartsAt = now.Add(-24 * time.Hour).Format(time.RFC3339)
	camp.EndsAt = now.Add(-time.Hour).Format(time.RFC3339)
	if st := EvaluatePromoStatus(camp, now); st != "ended" {
		t.Fatalf("已结束活动状态应为 ended，实际 %s", st)
	}
	camp.StartsAt = now.Add(-time.Hour).Format(time.RFC3339)
	camp.EndsAt = now.Add(time.Hour).Format(time.RFC3339)
	if st := EvaluatePromoStatus(camp, now); st != "active" {
		t.Fatalf("进行中活动状态应为 active，实际 %s", st)
	}

	// 折扣百分比与覆盖价计算
	if got := ApplyPromoPrice(camp, "pro", "CNY", "month", 12900); got != 10320 {
		t.Fatalf("80%% 折扣期望 10320，实际 %d", got)
	}
	camp.PlanPrices = map[string]map[string]map[string]int64{
		"pro": {"CNY": {"month": 9900}},
	}
	if got := ApplyPromoPrice(camp, "pro", "CNY", "month", 12900); got != 9900 {
		t.Fatalf("覆盖价期望 9900，实际 %d", got)
	}
	// 覆盖价高于原价时封顶原价
	camp.PlanPrices["pro"]["CNY"]["month"] = 19900
	if got := ApplyPromoPrice(camp, "pro", "CNY", "month", 12900); got != 12900 {
		t.Fatalf("覆盖价高于原价时应封顶 12900，实际 %d", got)
	}

	// 校验拒绝重复 slug / 结束早于开始 / 负价格
	dup := append([]PromoCampaign{}, defs...)
	dup[1].Slug = dup[0].Slug
	if _, err := ValidatePromos(dup); err == nil {
		t.Fatal("重复 slug 应被拒绝")
	}
	badTime := clonePromoSlice(defs)
	badTime[0].StartsAt = "2026-12-31T00:00:00Z"
	badTime[0].EndsAt = "2026-12-01T00:00:00Z"
	if _, err := ValidatePromos(badTime); err == nil {
		t.Fatal("结束时间早于开始时间应被拒绝")
	}
	badPrice := clonePromoSlice(defs)
	badPrice[0].PlanPrices = map[string]map[string]map[string]int64{
		"pro": {"CNY": {"month": -100}},
	}
	if _, err := ValidatePromos(badPrice); err == nil {
		t.Fatal("非正覆盖价应被拒绝")
	}
}

func TestBillingSequenceMonotonicAndPrefixDB(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过数据库测试：未设置 POSTGRES_DSN")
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
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='invoice_sequences')`).Scan(&hasTable)
	if !hasTable {
		t.Skip("测试库尚未应用迁移 014")
	}

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(pool, cip, config.Config{AppEnv: "test", Region: "global"})

	cur, err := svc.GetInvoiceNextNumber(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// 试图调低必须返回 ErrInvoiceSeqDecrease
	if cur > 1 {
		if _, err := svc.SetInvoiceNextNumber(ctx, cur-1); !errors.Is(err, ErrInvoiceSeqDecrease) {
			t.Fatalf("试图调低账单编号序列应返回 ErrInvoiceSeqDecrease，实际 %v", err)
		}
	}
	// 事务内原子递增
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	no1, err := FormatInvoiceNo(ctx, tx, "LK-{YYYY}{MM}-", time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC))
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	no2, err := FormatInvoiceNo(ctx, tx, "LK-{YYYY}{MM}-", time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC))
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	_ = tx.Rollback(ctx)
	if no1 == no2 || !strings.HasPrefix(no1, "LK-202612-") {
		t.Fatalf("连续账单编号异常: no1=%s no2=%s", no1, no2)
	}

	// 测试个人空间前缀安全回退
	if got := GetPersonalWorkspacePrefix(ctx, nil); got != DefaultPersonalWorkspacePrefix {
		t.Fatalf("nil querier 应回退 %s，实际 %s", DefaultPersonalWorkspacePrefix, got)
	}
}

func TestMergeWithDefaultPromosPreservesTheme(t *testing.T) {
	stored := []PromoCampaign{
		{
			Slug:        "double-11",
			Name:        "双十一大促",
			Enabled:     true,
			Theme:       "",
			DiscountPct: 75,
		},
		{
			Slug:        "618",
			Name:        "618 自定义",
			Enabled:     true,
			Theme:       "custom-618",
			DiscountPct: 85,
		},
	}
	merged := mergeWithDefaultPromos(stored)
	if len(merged) != 10 {
		t.Fatalf("合并后应包含全部 10 个预置活动，实际 %d", len(merged))
	}
	bySlug := map[string]PromoCampaign{}
	for _, c := range merged {
		bySlug[c.Slug] = c
	}
	if bySlug["double-11"].Theme != "double-11" {
		t.Fatalf("空 theme 应自动回填默认 theme=double-11，实际 %q", bySlug["double-11"].Theme)
	}
	if bySlug["double-11"].DiscountPct != 75 || !bySlug["double-11"].Enabled {
		t.Fatalf("已有活动开关和折扣应保留: %+v", bySlug["double-11"])
	}
	if bySlug["618"].Theme != "custom-618" {
		t.Fatalf("已有非空 theme 不应被覆盖，实际 %q", bySlug["618"].Theme)
	}
}
