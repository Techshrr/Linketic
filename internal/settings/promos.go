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
			Badge:       "元旦开年礼遇",
			Headline:    "新年伊始，为全年的每一次连接定好基调",
			Subheadline: "元旦限时订阅特惠开启，新购或提前续费指定套餐立享专属折扣，将短链、受控文件、加密文本与创作者主页收归同一工作空间。",
			Description: "面向正筹备新一年内容发布、增长投放与研发交付的创作者、运营与技术团队，提前锁定整年稳定配额与专属品牌域名。",
			Highlights:  []string{"短链、受控文件、阅后即焚文本与 Bio 主页统一归档，新一年分发有条不紊", "结账价由服务端按活动配置实时核验，账单明细与电子收据一目了然", "老用户提前续费自动顺延现有到期日，已有配额与时长完整保留"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效，具体时间以页面公示为准", "实际优惠金额与应付款项以控制台结账页生成的正式账单为准", "企业定制合同与线下采购方案不适用本自助折扣活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "spring-festival",
			Name:        "春节",
			Enabled:     false,
			Theme:       "spring-festival",
			Badge:       "新春开工礼遇",
			Headline:    "辞旧迎新，给假期传播与开年发布留足余量",
			Subheadline: "春节期间升级或续费专业版与商业版享限时特惠，提前备好更高短链额度、文件下载流量与自有品牌域名，从容应对春节营销与节后复工。",
			Description: "专为春节贺岁物料投放、节后新品上线及年度续费准备的订阅窗口，支持提前续费顺延，假期值守更省心。",
			Highlights:  []string{"自有品牌域名自动签发并续期 HTTPS 证书，节日期间外链访问持续稳定", "同步提升月度短链额度、文件下载流量与加密文本配额，从容承接传播高峰", "支持微信支付、支付宝与账户 CNY / USD 双币余额灵活组合抵扣"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "微信支付与支付宝单次预付续费将自动在当前到期时间之后顺延", "已支付订单如需退款，将依据平台计费与退款政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "618",
			Name:        "618",
			Enabled:     false,
			Theme:       "618",
			Badge:       "618 年中特惠",
			Headline:    "年中大促提速，让每条投放链接都经得起高峰考验",
			Subheadline: "618 期间精选付费套餐限时直降，按需扩容月度短链创建额度、受控文件存储与团队协作席位，助力年中营销高效转化。",
			Description: "面向高频推广的电商运营团队、营销代理与活跃创作者的年中扩容窗口，用更优成本升级高配额空间。",
			Highlights:  []string{"高速短链跳转配合自定义别名与动态二维码，多渠道投放清晰归因", "工作空间多角色权限分工明确，成员调整与操作审计全程可追溯", "年付方案可叠加本期 618 活动折扣，一次锁定下半年稳健成本"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "未在活动有效期内完成支付的逾期账单将自动取消，不保留活动价", "严禁恶意刷单或以违规方式套取活动权益，平台保留核查权"},
			DiscountPct: 80,
		},
		{
			Slug:        "national-day",
			Name:        "国庆节",
			Enabled:     false,
			Theme:       "national-day",
			Badge:       "金秋国庆礼遇",
			Headline:    "金秋佳节，长假推广与团队协作照常稳步运转",
			Subheadline: "国庆期间新购与续费指定套餐享限时优惠，月付、年付及账户余额抵扣全面支持，轻松覆盖长假活动页与四季度业务冲刺。",
			Description: "适合规划长假营销活动、对外资料交付与第四季度团队协同的限时订阅窗口，随时升级即刻生效。",
			Highlights:  []string{"个人与团队多档方案同步享受月付、年付折扣，按当前规模从容选择", "官方与自有分发域名运行状态实时透明，长假期间安心对外分享", "支持账户余额灵活抵扣，每笔账单均附可下载的规范电子收据"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "最终优惠与应付金额以结账页服务端实时核定的账单为准", "企业定制合同不参与在线自助折扣活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "double-11",
			Name:        "双十一",
			Enabled:     false,
			Theme:       "double-11",
			Badge:       "双十一年度钜惠",
			Headline:    "双十一年度礼遇，一次锁住一整年的分发生产力",
			Subheadline: "年度重磅订阅窗口正式开启，多档自助套餐限时直降，支持微信支付、支付宝、Stripe 与余额组合支付，老用户续费自动顺延。",
			Description: "一年一度的主力囤货与升级时机，适合成长型团队、高频内容创作者与品牌运营提前锁定全年配额。",
			Highlights:  []string{"现有付费空间提前续费自动在当前到期日之后顺延，零浪费衔接", "覆盖微信支付、支付宝、Stripe 银行卡与账户余额多种主流结算方式", "每笔订单自动生成唯一编号电子账单与收据，企业报销归档省心"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "活动优惠仅适用于在线自助结账的指定套餐档位", "同一笔订单仅可适用一个有效活动优惠，不可与其他促销叠加"},
			DiscountPct: 80,
		},
		{
			Slug:        "black-friday",
			Name:        "黑色星期五",
			Enabled:     false,
			Theme:       "black-friday",
			Badge:       "Black Friday 特惠",
			Headline:    "黑色星期五全球同享，双币种透明直降",
			Subheadline: "黑五限时特惠同步面向 CNY 与 USD 结算账户开放，价格经服务端实时核验，无隐藏附加费，即买即用。",
			Description: "面向跨境业务团队、出海创作者与国际开发者的年度黑五订阅窗口，双币账单清晰透明。",
			Highlights:  []string{"CNY / USD 双币种同步享活动折扣，定价与汇率折算规则公开透明", "无缝支持 Stripe 国际银行卡、支付宝与微信支付，跨区结算便捷", "完整流水记录、规范账单编号与透明退款凭证，财务对账轻松清晰"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "最终成交金额由服务端依据当前有效活动配置严格核验", "企业定制合同不适用本自助促销活动"},
			DiscountPct: 80,
		},
		{
			Slug:        "cyber-monday",
			Name:        "网络星期一",
			Enabled:     false,
			Theme:       "cyber-monday",
			Badge:       "Cyber Monday 返场",
			Headline:    "网络星期一技术返场，为自动化与高并发留出空间",
			Subheadline: "专为研发团队与独立开发者准备的限时返场优惠，按需升级更高 API 请求速率、受控文件交付配额与多域名接入能力。",
			Description: "错过黑五的最后返场窗口，适合需要 REST API 集成、一次性阅后即焚文本与受控文件分发的工程团队。",
			Highlights:  []string{"独立 API 密钥权限管理与完整操作审计日志，安全接入 CI/CD 与内部系统", "支持多自有域名绑定与自动 HTTPS 证书管理，交付链接自带品牌信任感", "月付与年付方案灵活切换，随业务增长随时平滑扩容"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "活动结束后将恢复标准定价，逾期未支付的待付账单会自动取消", "实际折后金额以控制台结账页实时核验的账单为准"},
			DiscountPct: 80,
		},
		{
			Slug:        "christmas",
			Name:        "圣诞节",
			Enabled:     false,
			Theme:       "christmas",
			Badge:       "岁末暖冬礼遇",
			Headline:    "岁末收官，为这一年的重要链接做好延续保障",
			Subheadline: "年末暖冬回馈开启，为您的个人或团队工作空间新购或续费锁定岁末折扣，已有时长自动顺延，安稳跨入新一年。",
			Description: "适合在年终整理资料归档、复盘年度数据并提前续订核心服务的创作者与团队。",
			Highlights:  []string{"个人空间与团队空间独立计费，年末核算与费用归属清晰明了", "历史账单与可打印电子收据随时查阅，方便年度财务整理", "即便套餐到期或降级，也不会擅自删除您的已有文件与域名记录"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "同一笔订单仅可适用一个有效活动优惠", "退款事宜按实际支付金额与平台计费退款政策执行"},
			DiscountPct: 80,
		},
		{
			Slug:        "anniversary",
			Name:        "周年庆",
			Enabled:     false,
			Theme:       "anniversary",
			Badge:       "周年感恩回馈",
			Headline:    "感谢一路同行，周年全线套餐诚意回馈",
			Subheadline: "值此品牌周年之际，向所有新老用户开放全线自助付费套餐限时折扣，老用户提前续费不损耗任何已购权益。",
			Description: "以更实在的订阅礼遇回馈长期信赖我们的每一位创作者、开发者与团队伙伴。",
			Highlights:  []string{"全线在线自助付费套餐同步开放周年优惠，升级与续费同享折扣", "老用户提前续费自动顺延现有到期时间，权益衔接零间断", "核心服务状态公开可查，续费与证书等关键节点及时邮件提醒"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "具体折扣与实付金额以活动页公示及结账账单核验价为准", "如遇异常刷单或恶意套利行为，平台保留核查与取消订单的权利"},
			DiscountPct: 80,
		},
		{
			Slug:        "special",
			Name:        "临时专场",
			Enabled:     false,
			Theme:       "special",
			Badge:       "限时特别专场",
			Headline:    "特别专场开启，按需解锁更高空间配额",
			Subheadline: "本期限时专场面向指定套餐开放专属折扣，助力您的工作空间快速扩展短链额度、受控文件空间与自有域名数量。",
			Description: "面向重大版本发布、主题合作与阶段性感恩回馈预留的专属活动页，支持在运营后台按需调整文案与档位价格后一键启用。",
			Highlights:  []string{"支持在后台灵活配置标题、徽章、生效时间及各档位专属覆盖价", "新购与续费价格均由服务端实时核验，结账账单透明可查", "活动关闭后自动撤出官网导航直达入口，运营排期收放自如"},
			Rules:       []string{"本活动仅在开启且处于有效起止时间内生效", "实际优惠金额以结账页服务端最终核定的正式账单为准", "企业定制合同不适用本在线自助专场优惠"},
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
