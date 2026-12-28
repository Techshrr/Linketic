package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

// KeyPromoCampaigns 为 system_settings 中年度促销活动列表的配置键名。
const KeyPromoCampaigns = "promo_campaigns"

// PromoCampaign 表示一个年度节日促销活动配置。
type PromoCampaign struct {
	Slug        string                                 `json:"slug"`
	Name        string                                 `json:"name"`
	Enabled     bool                                   `json:"enabled"`
	Theme       string                                 `json:"theme"`
	Badge       string                                 `json:"badge"`
	Headline    string                                 `json:"headline"`
	Subheadline string                                 `json:"subheadline"`
	Description string                                 `json:"description"`
	Highlights  []string                               `json:"highlights"`
	Rules       []string                               `json:"rules"`
	StartsAt    string                                 `json:"starts_at"`
	EndsAt      string                                 `json:"ends_at"`
	DiscountPct int                                    `json:"discount_pct"`
	PlanPrices  map[string]map[string]map[string]int64 `json:"plan_prices,omitempty"`
}

var promoSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// DefaultPromoCampaigns 返回 9 大预置年度节日促销活动（全部默认 enabled: false）。
func DefaultPromoCampaigns() []PromoCampaign {
	return []PromoCampaign{
		{
			Slug:        "new-year",
			Name:        "元旦",
			Enabled:     false,
			Theme:       "new-year",
			Badge:       "元旦特惠",
			Headline:    "新年新起点，升级你的链接工作台",
			Subheadline: "元旦活动期间，新购与续费指定套餐可享限时折扣。",
			Description: "适用于个人创作者、品牌运营与研发团队，按需选择月付或年付方案。",
			Highlights:  []string{"支持短链、文件分享与个人主页统一管理", "活动价由服务端核验结算，公开透明", "老用户续费可直接顺延有效期"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "优惠金额以结账账单最终计算为准", "企业定制版不参与自助折扣活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "spring-festival",
			Name:        "春节",
			Enabled:     false,
			Theme:       "spring-festival",
			Badge:       "新春献礼",
			Headline:    "新春开年礼遇，团队协作更从容",
			Subheadline: "春节活动期间，升级专业版与商业版享专属限时折扣。",
			Description: "为新年内容发布、活动推广与多成员协作提供稳定分发支持。",
			Highlights:  []string{"自定义域名与 HTTPS 自动签发", "更多创建额度与下载流量配额", "账号余额可参与账单抵扣"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "支付宝与微信支付支持单次预付顺延", "已支付账单退款按计费与退款政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "618",
			Name:        "618",
			Enabled:     false,
			Theme:       "618",
			Badge:       "618 年中盛典",
			Headline:    "618 年中大促，高性价比扩容",
			Subheadline: "年中推广旺季，为你的活动链接与素材分发提前备足额度。",
			Description: "满足大促期间的高并发短链访问、文件下载与数据归因需求。",
			Highlights:  []string{"高速短链跳转与实时状态监测", "支持团队权限分级管理", "年付方案可享更高综合折扣"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "实际活动价以结账页实时生成账单为准", "禁止恶意刷单或滥用活动权益"},
			DiscountPct: 80,
		},
		{
			Slug:        "national-day",
			Name:        "国庆节",
			Enabled:     false,
			Theme:       "national-day",
			Badge:       "国庆特惠",
			Headline:    "国庆黄金周特惠，助力业务稳健增长",
			Subheadline: "国庆活动期间，升级与续费指定套餐享专属节日折扣。",
			Description: "覆盖品牌短链、受控文件分发与团队协作，助力金秋营销与项目交付。",
			Highlights:  []string{"多档套餐支持年付及月付活动价", "品牌短链与自定义域名稳定分发", "可与账户双币余额组合抵扣支付"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "优惠金额以结账账单最终计算为准", "企业定制版不参与自助折扣活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "double-11",
			Name:        "双十一",
			Enabled:     false,
			Theme:       "double-11",
			Badge:       "双十一特惠",
			Headline:    "双十一年度狂欢，全线套餐限时优惠",
			Subheadline: "年度大促窗口，升级或续费单次预付方案即可享受折扣。",
			Description: "助力电商运营、营销团队与 SaaS 产品高效管理多渠道链接。",
			Highlights:  []string{"预付续费自动在现有到期时间后顺延", "支持多种主流支付方式与账单收据导出", "可与平台账号余额组合支付"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "优惠仅适用于指定在线自助结账套餐", "活动规则如有调整以平台最新公告为准"},
			DiscountPct: 80,
		},
		{
			Slug:        "black-friday",
			Name:        "黑色星期五",
			Enabled:     false,
			Theme:       "black-friday",
			Badge:       "黑五限时",
			Headline:    "黑色星期五特别优惠",
			Subheadline: "活动期间支持人民币与美元双币种结算折扣。",
			Description: "面向出海品牌与全球化团队，提供稳定可靠的链接与内容分发能力。",
			Highlights:  []string{"支持 CNY 与 USD 双币种结账", "支持 Stripe 银行卡、支付宝与微信支付", "统一账单编号与完整财务流水记录"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "币种与最终价格由服务端按活动配置核验", "企业定制合同不适用本活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "cyber-monday",
			Name:        "网络星期一",
			Enabled:     false,
			Theme:       "cyber-monday",
			Badge:       "网络星期一",
			Headline:    "开发者与效率团队专享返场优惠",
			Subheadline: "延续黑五礼遇，轻松开启 API 集成与自动化链接管理。",
			Description: "适合独立开发者、技术团队与自动化工作流构建者。",
			Highlights:  []string{"开放 API 密钥与安全审计记录", "高可用自定义域名接入", "灵活的月付及年付方案"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "实际结算金额以服务端生成的账单为准", "未支付的逾期账单可能被系统自动作废"},
			DiscountPct: 80,
		},
		{
			Slug:        "christmas",
			Name:        "圣诞节",
			Enabled:     false,
			Theme:       "christmas",
			Badge:       "圣诞礼遇",
			Headline:    "圣诞暖心回馈，轻松续费迎新年",
			Subheadline: "年末感恩季，为常用工作空间续费锁定优惠。",
			Description: "帮助创作者与小微团队平稳度过年末营销与内容盘点周期。",
			Highlights:  []string{"支持个人空间与团队空间独立计费", "可随时查看与下载标准账单详情", "降级或到期后保留原有资产"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "同一订单仅可应用一个有效活动优惠", "退款按实际支付金额与政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "anniversary",
			Name:        "周年庆",
			Enabled:     false,
			Theme:       "anniversary",
			Badge:       "周年庆典",
			Headline:    "周年庆感恩同行，解锁更多可能",
			Subheadline: "感谢一路相伴，周年庆期间开放限时回馈折扣。",
			Description: "与我们一同成长的个人与企业用户均可在活动期内享限时优惠。",
			Highlights:  []string{"全线在线自助套餐均可配置专属活动价", "预付权益无缝顺延不浪费剩余时长", "透明可查的服务状态与邮件提醒"},
			Rules:       []string{"活动仅在开启且处于有效时间窗口内生效", "折扣以活动页与结账账单最终核验价为准", "平台保留对异常订单的核查权限"},
			DiscountPct: 80,
		},
	}
}

func clonePromoSlice(in []PromoCampaign) []PromoCampaign {
	out := make([]PromoCampaign, 0, len(in))
	for _, c := range in {
		cp := c
		if c.Highlights != nil {
			cp.Highlights = append([]string{}, c.Highlights...)
		} else {
			cp.Highlights = []string{}
		}
		if c.Rules != nil {
			cp.Rules = append([]string{}, c.Rules...)
		} else {
			cp.Rules = []string{}
		}
		if c.PlanPrices != nil {
			pp := make(map[string]map[string]map[string]int64, len(c.PlanPrices))
			for tier, curMap := range c.PlanPrices {
				nm := make(map[string]map[string]int64, len(curMap))
				for cur, perMap := range curMap {
					pm := make(map[string]int64, len(perMap))
					for per, val := range perMap {
						pm[per] = val
					}
					nm[cur] = pm
				}
				pp[tier] = nm
			}
			cp.PlanPrices = pp
		}
		out = append(out, cp)
	}
	return out
}

// ValidatePromos 校验促销活动列表，确保标识唯一、时间区间合法、折扣与覆盖价有效。
func ValidatePromos(list []PromoCampaign) ([]PromoCampaign, error) {
	seen := make(map[string]bool, len(list))
	out := make([]PromoCampaign, 0, len(list))
	for i, c := range list {
		slug := strings.ToLower(strings.TrimSpace(c.Slug))
		if !promoSlugRe.MatchString(slug) {
			return nil, fmt.Errorf("第 %d 个活动标识 %q 无效（仅允许小写字母、数字和连字符）", i+1, c.Slug)
		}
		if seen[slug] {
			return nil, fmt.Errorf("存在重复的活动标识 %q", slug)
		}
		seen[slug] = true

		name := strings.TrimSpace(c.Name)
		if name == "" {
			return nil, fmt.Errorf("活动 %q 缺少名称", slug)
		}

		discount := c.DiscountPct
		if discount == 0 {
			discount = 80
		}
		if discount < 10 || discount > 100 {
			return nil, fmt.Errorf("活动 %q 的折扣百分比需在 10–100 之间", slug)
		}

		startsStr := strings.TrimSpace(c.StartsAt)
		endsStr := strings.TrimSpace(c.EndsAt)
		var startsAt, endsAt time.Time
		var hasStart, hasEnd bool
		if startsStr != "" {
			t, err := time.Parse(time.RFC3339, startsStr)
			if err != nil {
				return nil, fmt.Errorf("活动 %q 的开始时间须为合法 RFC3339 格式", slug)
			}
			startsAt = t.UTC()
			startsStr = startsAt.Format(time.RFC3339)
			hasStart = true
		}
		if endsStr != "" {
			t, err := time.Parse(time.RFC3339, endsStr)
			if err != nil {
				return nil, fmt.Errorf("活动 %q 的结束时间须为合法 RFC3339 格式", slug)
			}
			endsAt = t.UTC()
			endsStr = endsAt.Format(time.RFC3339)
			hasEnd = true
		}
		if hasStart && hasEnd && !endsAt.After(startsAt) {
			return nil, fmt.Errorf("活动 %q 的结束时间必须晚于开始时间", slug)
		}

		var cleanPrices map[string]map[string]map[string]int64
		if len(c.PlanPrices) > 0 {
			cleanPrices = make(map[string]map[string]map[string]int64, len(c.PlanPrices))
			for rawTier, curMap := range c.PlanPrices {
				tier := strings.ToLower(strings.TrimSpace(rawTier))
				if tier == "" || len(curMap) == 0 {
					continue
				}
				for rawCur, perMap := range curMap {
					cur := strings.ToUpper(strings.TrimSpace(rawCur))
					if cur != "CNY" && cur != "USD" {
						return nil, fmt.Errorf("活动 %q 的覆盖价包含不支持的币种 %q", slug, rawCur)
					}
					for rawPer, amt := range perMap {
						per := strings.ToLower(strings.TrimSpace(rawPer))
						if per != "month" && per != "year" {
							return nil, fmt.Errorf("活动 %q 的覆盖价包含不支持的周期 %q", slug, rawPer)
						}
						if amt <= 0 {
							return nil, fmt.Errorf("活动 %q 的 %s/%s/%s 覆盖价必须大于 0", slug, tier, cur, per)
						}
						if cleanPrices[tier] == nil {
							cleanPrices[tier] = make(map[string]map[string]int64)
						}
						if cleanPrices[tier][cur] == nil {
							cleanPrices[tier][cur] = make(map[string]int64)
						}
						cleanPrices[tier][cur][per] = amt
					}
				}
			}
			if len(cleanPrices) == 0 {
				cleanPrices = nil
			}
		}

		out = append(out, PromoCampaign{
			Slug:        slug,
			Name:        name,
			Enabled:     c.Enabled,
			Theme:       nonEmpty(strings.TrimSpace(c.Theme), slug),
			Badge:       strings.TrimSpace(c.Badge),
			Headline:    strings.TrimSpace(c.Headline),
			Subheadline: strings.TrimSpace(c.Subheadline),
			Description: strings.TrimSpace(c.Description),
			Highlights:  cleanStringSlice(c.Highlights),
			Rules:       cleanStringSlice(c.Rules),
			StartsAt:    startsStr,
			EndsAt:      endsStr,
			DiscountPct: discount,
			PlanPrices:  cleanPrices,
		})
	}
	if len(out) == 0 {
		return nil, errors.New("促销活动列表不能为空")
	}
	return out, nil
}

// mergeWithDefaultPromos 将数据库已存活动与 9 大默认预置活动合并（保留已有配置，补齐新增预置项）。
func mergeWithDefaultPromos(stored []PromoCampaign) []PromoCampaign {
	if len(stored) == 0 {
		return clonePromoSlice(DefaultPromoCampaigns())
	}
	existing := make(map[string]bool, len(stored))
	out := clonePromoSlice(stored)
	for i := range out {
		if out[i].DiscountPct < 10 || out[i].DiscountPct > 100 {
			out[i].DiscountPct = 80
		}
		existing[strings.ToLower(strings.TrimSpace(out[i].Slug))] = true
	}
	for _, def := range DefaultPromoCampaigns() {
		if !existing[def.Slug] {
			out = append(out, def)
		}
	}
	return out
}

// LoadPromosStrict 读取促销活动配置，兼容数组 []PromoCampaign 与包装对象 {"items": [...]} 两种格式。
func (s *Service) LoadPromosStrict(ctx context.Context) ([]PromoCampaign, int, *time.Time, error) {
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeyPromoCampaigns)
	if err != nil {
		return clonePromoSlice(DefaultPromoCampaigns()), 0, nil, fmt.Errorf("promo_campaigns_load_failed: %w", err)
	}
	if !exists || len(valBytes) == 0 {
		return clonePromoSlice(DefaultPromoCampaigns()), ver, ts, nil
	}
	var stored []PromoCampaign
	if err := json.Unmarshal(valBytes, &stored); err != nil {
		var wrapper struct {
			Items []PromoCampaign `json:"items"`
		}
		if wErr := json.Unmarshal(valBytes, &wrapper); wErr != nil {
			return clonePromoSlice(DefaultPromoCampaigns()), ver, ts, fmt.Errorf("promo_campaigns_invalid: %w", err)
		}
		stored = wrapper.Items
	}
	return mergeWithDefaultPromos(stored), ver, ts, nil
}

// LoadPromos 读取促销活动配置（异常时安全回退默认预置列表）。
func (s *Service) LoadPromos(ctx context.Context) ([]PromoCampaign, int, *time.Time) {
	list, ver, ts, _ := s.LoadPromosStrict(ctx)
	return list, ver, ts
}

// SavePromos 校验并保存促销活动配置。
func (s *Service) SavePromos(ctx context.Context, list []PromoCampaign, staffID *uuid.UUID) (int, time.Time, error) {
	clean, err := ValidatePromos(list)
	if err != nil {
		return 0, time.Time{}, err
	}
	return s.saveRow(ctx, KeyPromoCampaigns, clean, map[string]string{}, staffID)
}

// EvaluatePromoStatus 根据开关与起止时间评估活动状态（active / upcoming / ended / inactive）。
func EvaluatePromoStatus(c PromoCampaign, now time.Time) string {
	if !c.Enabled {
		return "inactive"
	}
	nowUTC := now.UTC()
	if s := strings.TrimSpace(c.StartsAt); s != "" {
		if st, err := time.Parse(time.RFC3339, s); err == nil && nowUTC.Before(st.UTC()) {
			return "upcoming"
		}
	}
	if e := strings.TrimSpace(c.EndsAt); e != "" {
		if et, err := time.Parse(time.RFC3339, e); err == nil && !nowUTC.Before(et.UTC()) {
			return "ended"
		}
	}
	return "active"
}

// ResolveActivePromo 按 slug 查找活动并返回实时状态（未知 slug 返回 ok=false）。
func (s *Service) ResolveActivePromo(ctx context.Context, slug string, now time.Time) (PromoCampaign, string, bool) {
	target := strings.ToLower(strings.TrimSpace(slug))
	if target == "" {
		return PromoCampaign{}, "", false
	}
	list, _, _ := s.LoadPromos(ctx)
	for _, c := range list {
		if strings.ToLower(strings.TrimSpace(c.Slug)) == target {
			return c, EvaluatePromoStatus(c, now), true
		}
	}
	return PromoCampaign{}, "", false
}

// ApplyPromoPrice 根据活动覆盖价或折扣百分比计算折后金额（单位：分，不高于原价且不低于 1 分）。
func ApplyPromoPrice(c PromoCampaign, tier, currency, period string, baseMinor int64) int64 {
	if baseMinor <= 0 {
		return 0
	}
	tKey := strings.ToLower(strings.TrimSpace(tier))
	cKey := strings.ToUpper(strings.TrimSpace(currency))
	pKey := strings.ToLower(strings.TrimSpace(period))
	if c.PlanPrices != nil {
		if curMap, ok := c.PlanPrices[tKey]; ok {
			if perMap, ok := curMap[cKey]; ok {
				if overrideAmt, ok := perMap[pKey]; ok && overrideAmt > 0 {
					if overrideAmt < baseMinor {
						return overrideAmt
					}
					return baseMinor
				}
			}
		}
	}
	pct := c.DiscountPct
	if pct < 1 || pct > 100 {
		return baseMinor
	}
	if pct == 100 {
		return baseMinor
	}
	discounted := (baseMinor*int64(pct) + 50) / 100
	if discounted < 1 {
		discounted = 1
	}
	if discounted > baseMinor {
		return baseMinor
	}
	return discounted
}
