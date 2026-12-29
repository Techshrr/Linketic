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

// DefaultPromoCampaigns 返回 10 大预置活动（9 大年度节日 + 1 个通用临时专场，全部默认 enabled: false）。
func DefaultPromoCampaigns() []PromoCampaign {
	return []PromoCampaign{
		{
			Slug:        "new-year",
			Name:        "元旦",
			Enabled:     false,
			Theme:       "new-year",
			Badge:       "元旦启新",
			Headline:    "新岁启程，换一个更利落的链接工作台",
			Subheadline: "元旦活动期间，新购与续费指定方案可享限时优惠，把新一年的短链、文件与域名理得清清楚楚。",
			Description: "适合在年初规划增长计划的个人创作者、品牌运营与研发团队。",
			Highlights:  []string{"短链、受控文件、文本与主页集中在一处管理", "活动价由服务端实时核验，结账金额透明清晰", "老用户提前续费自动顺延现有到期时间"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "实际结算金额以控制台下单生成账单为准", "企业定制合同不适用本活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "spring-festival",
			Name:        "春节",
			Enabled:     false,
			Theme:       "spring-festival",
			Badge:       "新春礼遇",
			Headline:    "辞旧迎新，开年分发更稳一步",
			Subheadline: "新春活动期间，升级专业版与商业版享节日专属折扣，从容承接假期活动与开年发布。",
			Description: "为品牌新春营销、资料分发与团队协作提前留足配额与域名容量。",
			Highlights:  []string{"自定义域名自动签发 HTTPS，品牌访问更安心", "更高月创建额度与文件下载流量上限", "支持与账户 CNY / USD 双币余额组合抵扣"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "微信支付与支付宝单次预付续费自动顺延", "已支付账单退款按计费与退款政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "618",
			Name:        "618",
			Enabled:     false,
			Theme:       "618",
			Badge:       "618 年中特惠",
			Headline:    "年中冲刺，给推广链接与素材扩容",
			Subheadline: "618 活动期间，精选套餐限时直降，轻松扛住大促短链跳转、活动物料下载与多渠道归因。",
			Description: "面向电商运营、投放团队与高频分享创作者的年中扩容窗口。",
			Highlights:  []string{"高速短链跳转与实时状态监测", "自定义域名与团队成员角色权限清晰分工", "年付方案叠加节日折扣更具性价比"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "未在有效期内支付的逾期账单不保留活动价", "禁止恶意刷单或滥用活动权益"},
			DiscountPct: 80,
		},
		{
			Slug:        "national-day",
			Name:        "国庆节",
			Enabled:     false,
			Theme:       "national-day",
			Badge:       "国庆华彩",
			Headline:    "金秋国庆，品牌分发稳稳在线",
			Subheadline: "国庆黄金周期间，新购与续费指定套餐享限时优惠，安心守护假期活动与金秋发布。",
			Description: "兼顾品牌形象、高可用访问与团队协作的秋季焕新礼遇。",
			Highlights:  []string{"多档方案同步支持月付与年付节日优惠", "官方与自定义分发域名实时探测状态透明可查", "账户余额可灵活抵扣，账单收据随时打印"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "优惠金额以结账页服务端核定账单为准", "企业定制版不参与自助折扣活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "double-11",
			Name:        "双十一",
			Enabled:     false,
			Theme:       "double-11",
			Badge:       "双十一盛典",
			Headline:    "全年重磅，一次锁定更省心的订阅",
			Subheadline: "双十一活动期间，多档套餐限时优惠，为下一年的推广投放与文件分享提前备好充足额度。",
			Description: "面向成长型团队与重度内容创作者的年度低价窗口。",
			Highlights:  []string{"提前续费自动在当前到期日之后无缝顺延", "支持微信支付、支付宝、Stripe 与余额抵扣", "每笔订单生成唯一编号电子账单与收据"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "优惠仅适用于在线自助结账指定档位", "同一笔订单仅适用一个有效活动优惠"},
			DiscountPct: 80,
		},
		{
			Slug:        "black-friday",
			Name:        "黑色星期五",
			Enabled:     false,
			Theme:       "black-friday",
			Badge:       "Black Friday",
			Headline:    "黑五限时，克制定价与实力同步到位",
			Subheadline: "Black Friday 期间，人民币与美元双币种同步开放限时直降，适合出海团队与全球分发场景。",
			Description: "全球同步开启的年度黑五优惠窗口，无复杂套路，实付价格一眼看清。",
			Highlights:  []string{"CNY / USD 双币种同步结算，汇率规则公开", "支持 Stripe 银行卡、支付宝与微信支付", "统一账单编号、完整流水与透明退款记录"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "最终成交价由服务端按活动配置严格核验", "企业定制合同不适用本活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "cyber-monday",
			Name:        "网络星期一",
			Enabled:     false,
			Theme:       "cyber-monday",
			Badge:       "Cyber Monday",
			Headline:    "返场加码，为自动化与 API 升级",
			Subheadline: "Cyber Monday 返场优惠开启，轻松解锁更高 API 速率、更多自定义域名与更长访问统计留存。",
			Description: "为独立开发者、技术团队与自动化工作流准备的年度返场礼遇。",
			Highlights:  []string{"开放 API 密钥管理与完整安全审计日志", "多自定义域名接入与 HTTPS 自动签发", "支持月付与年付灵活选择，随时升级扩容"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "活动结束后恢复标准定价，逾期未付账单自动作废", "实际优惠金额以结账页实时账单为准"},
			DiscountPct: 80,
		},
		{
			Slug:        "christmas",
			Name:        "圣诞节",
			Enabled:     false,
			Theme:       "christmas",
			Badge:       "冬日暖礼",
			Headline:    "岁末致谢，给常用空间续一份从容",
			Subheadline: "圣诞季暖心回馈期间，为你的个人或团队工作空间续费锁定优惠，安心完成年终盘点与跨年切换。",
			Description: "适合在年末整理年度资料、复盘数据并续订常用服务的创作者与团队。",
			Highlights:  []string{"个人空间与团队空间独立计费，账目清晰", "随时查看历史账单与可打印电子收据", "套餐到期或降级不会擅自删除已有文件与域名"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "同一订单仅可应用一个有效活动优惠", "退款按实际支付金额与相关政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "anniversary",
			Name:        "周年庆",
			Enabled:     false,
			Theme:       "anniversary",
			Badge:       "周年回馈",
			Headline:    "感恩同行，共赴下一程稳健分发",
			Subheadline: "值此品牌周年庆典，向一直信赖 Linketic 的新老用户开放限时回馈折扣，续费顺延不浪费时长。",
			Description: "致谢每一位同行创作者、站长与研发团队的年度纪念礼遇。",
			Highlights:  []string{"全线在线自助付费套餐均可参与限时优惠", "老用户提前续费无缝顺延现有到期时间", "实时服务状态透明公示，关键节点邮件提醒"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "折扣以活动页与结账账单最终核验价为准", "平台保留对异常订单的核查权限"},
			DiscountPct: 80,
		},
		{
			Slug:        "special",
			Name:        "临时专场",
			Enabled:     false,
			Theme:       "special",
			Badge:       "限时专场",
			Headline:    "限时专场开启，按需升级更从容",
			Subheadline: "本期临时专场活动期间，新购与续费指定套餐享专属限时优惠，适合团队快速扩容与项目上线。",
			Description: "面向日常版本上新、临时回馈与合作专场预留的通用活动页，随时可按需改稿启用。",
			Highlights:  []string{"支持按需自定义标题、角标、时间与各档活动价", "新购与续费均由服务端实时核验，账单透明可查", "关闭活动后自动移出官网页眉直达入口"},
			Rules:       []string{"活动仅在开启且处于有效起止时间内生效", "实际优惠金额以结账页服务端核定账单为准", "企业定制合同不适用本活动"},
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

// mergeWithDefaultPromos 将数据库已存活动与 10 大默认预置活动合并（保留已有配置，补齐新增预置项与缺失主题）。
func mergeWithDefaultPromos(stored []PromoCampaign) []PromoCampaign {
	defs := DefaultPromoCampaigns()
	if len(stored) == 0 {
		return clonePromoSlice(defs)
	}
	defBySlug := make(map[string]PromoCampaign, len(defs))
	for _, def := range defs {
		defBySlug[def.Slug] = def
	}
	existing := make(map[string]bool, len(stored))
	out := clonePromoSlice(stored)
	for i := range out {
		slug := strings.ToLower(strings.TrimSpace(out[i].Slug))
		if out[i].DiscountPct < 10 || out[i].DiscountPct > 100 {
			out[i].DiscountPct = 80
		}
		if strings.TrimSpace(out[i].Theme) == "" {
			if def, ok := defBySlug[slug]; ok && strings.TrimSpace(def.Theme) != "" {
				out[i].Theme = def.Theme
			} else if def, ok := defBySlug[slug]; ok {
				out[i].Theme = def.Slug
			} else {
				out[i].Theme = slug
			}
		}
		existing[slug] = true
	}
	for _, def := range defs {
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
