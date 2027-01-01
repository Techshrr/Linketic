package staff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

const (
	settingsKeyBillingConfig  = "billing_config"
	settingsKeyPromoCampaigns = "promo_campaigns"
	maxHeaderNavLinksCount    = 8
)

var (
	personalPrefixRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,15}$`)
	// 与 internal/settings/billing_config.go 对齐：剥离占位符后仅允许字母、数字、- 和 _（严禁 . 或 /）。
	invoicePrefixSafeRe = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)
	validPromoTiers     = map[string]bool{"free": true, "lite": true, "pro": true, "business": true, "enterprise": true}
	validCurrencies     = map[string]bool{"CNY": true, "USD": true}
)

// billingConfigDTO 与 system_settings.key='billing_config' 的 JSON 协议严格对齐。
type billingConfigDTO struct {
	USDToCNYRate               float64 `json:"usd_to_cny_rate"`
	AnnualDiscountPct          int     `json:"annual_discount_pct"`
	InvoicePrefixFormat        string  `json:"invoice_prefix_format"`
	InvoiceDueHours            int     `json:"invoice_due_hours"`
	InvoiceReminderBeforeHours int     `json:"invoice_reminder_before_hours"`
	InvoiceAutoCancelDays      int     `json:"invoice_auto_cancel_days"`
	PersonalWorkspacePrefix    string  `json:"personal_workspace_prefix"`
	ExternalStatusURL          string  `json:"external_status_url"`
}

func defaultBillingConfig() billingConfigDTO {
	return billingConfigDTO{
		USDToCNYRate:               7.20,
		AnnualDiscountPct:          80,
		InvoicePrefixFormat:        "INV-{YYYY}{MM}-",
		InvoiceDueHours:            72,
		InvoiceReminderBeforeHours: 24,
		InvoiceAutoCancelDays:      7,
		PersonalWorkspacePrefix:    "p-",
		ExternalStatusURL:          "",
	}
}

func normalizeBillingConfig(v billingConfigDTO) (billingConfigDTO, error) {
	if v.USDToCNYRate == 0 {
		v.USDToCNYRate = 7.20
	}
	if v.USDToCNYRate < 1.00 || v.USDToCNYRate > 20.00 {
		return billingConfigDTO{}, errors.New("汇率（usd_to_cny_rate）必须在 1.00–20.00 之间。")
	}
	if v.AnnualDiscountPct == 0 {
		v.AnnualDiscountPct = 80
	}
	if v.AnnualDiscountPct < 50 || v.AnnualDiscountPct > 100 {
		return billingConfigDTO{}, errors.New("年付折扣百分比（annual_discount_pct）必须在 50–100 之间。")
	}
	v.InvoicePrefixFormat = strings.TrimSpace(v.InvoicePrefixFormat)
	if v.InvoicePrefixFormat == "" {
		v.InvoicePrefixFormat = "INV-{YYYY}{MM}-"
	}
	if len(v.InvoicePrefixFormat) > 32 {
		return billingConfigDTO{}, errors.New("账单编号前缀（invoice_prefix_format）长度不能超过 32 个字符。")
	}
	cleanedPrefix := strings.NewReplacer("{YYYY}", "", "{MM}", "", "{DD}", "").Replace(v.InvoicePrefixFormat)
	if strings.ContainsAny(cleanedPrefix, "{}") {
		return billingConfigDTO{}, errors.New("账单编号前缀仅支持 {YYYY}、{MM}、{DD} 占位符。")
	}
	if !invoicePrefixSafeRe.MatchString(cleanedPrefix) {
		return billingConfigDTO{}, errors.New("账单编号前缀（invoice_prefix_format）仅允许字母、数字、-、_ 及 {YYYY}/{MM}/{DD} 占位符。")
	}
	if v.InvoiceDueHours == 0 {
		v.InvoiceDueHours = 72
	}
	if v.InvoiceDueHours < 1 || v.InvoiceDueHours > 720 {
		return billingConfigDTO{}, errors.New("账单付款期限（invoice_due_hours）必须在 1–720 小时之间。")
	}
	if v.InvoiceReminderBeforeHours == 0 {
		v.InvoiceReminderBeforeHours = 24
	}
	if v.InvoiceReminderBeforeHours < 1 || v.InvoiceReminderBeforeHours > 168 {
		return billingConfigDTO{}, errors.New("到期提醒提前量（invoice_reminder_before_hours）必须在 1–168 小时之间。")
	}
	if v.InvoiceAutoCancelDays == 0 {
		v.InvoiceAutoCancelDays = 7
	}
	if v.InvoiceAutoCancelDays < 1 || v.InvoiceAutoCancelDays > 90 {
		return billingConfigDTO{}, errors.New("逾期自动作废天数（invoice_auto_cancel_days）必须在 1–90 天之间。")
	}
	v.PersonalWorkspacePrefix = strings.ToLower(strings.TrimSpace(v.PersonalWorkspacePrefix))
	if v.PersonalWorkspacePrefix != "" && !personalPrefixRe.MatchString(v.PersonalWorkspacePrefix) {
		return billingConfigDTO{}, errors.New("个人空间前缀（personal_workspace_prefix）仅支持小写字母、数字、- 或 _（1–16 位，且以字母或数字开头）。")
	}
	v.ExternalStatusURL = strings.TrimSpace(v.ExternalStatusURL)
	if v.ExternalStatusURL != "" {
		u, err := url.Parse(v.ExternalStatusURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
			return billingConfigDTO{}, errors.New("外部状态页地址（external_status_url）必须为合法的 http:// 或 https:// 网址。")
		}
	}
	return v, nil
}

type billingQueryer interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Service) loadBillingConfigRaw(ctx context.Context, q billingQueryer) (billingConfigDTO, int, *time.Time) {
	cfg := defaultBillingConfig()
	if q == nil {
		return cfg, 0, nil
	}
	var raw []byte
	var ver int
	var ts time.Time
	if err := q.QueryRow(ctx, `SELECT value, version, updated_at FROM system_settings WHERE key = $1`, settingsKeyBillingConfig).Scan(&raw, &ver, &ts); err != nil {
		return cfg, 0, nil
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.USDToCNYRate <= 0 {
		cfg.USDToCNYRate = 7.20
	}
	if cfg.AnnualDiscountPct <= 0 {
		cfg.AnnualDiscountPct = 80
	}
	if strings.TrimSpace(cfg.InvoicePrefixFormat) == "" {
		cfg.InvoicePrefixFormat = "INV-{YYYY}{MM}-"
	}
	if cfg.InvoiceDueHours <= 0 {
		cfg.InvoiceDueHours = 72
	}
	if cfg.InvoiceReminderBeforeHours <= 0 {
		cfg.InvoiceReminderBeforeHours = 24
	}
	if cfg.InvoiceAutoCancelDays <= 0 {
		cfg.InvoiceAutoCancelDays = 7
	}
	return cfg, ver, &ts
}

func formatInvoiceNumber(prefixFormat string, now time.Time, seq int64) string {
	utc := now.UTC()
	prefix := strings.TrimSpace(prefixFormat)
	if prefix == "" {
		prefix = "INV-{YYYY}{MM}-"
	}
	prefix = strings.NewReplacer(
		"{YYYY}", utc.Format("2006"),
		"{MM}", utc.Format("01"),
		"{DD}", utc.Format("02"),
	).Replace(prefix)
	return fmt.Sprintf("%s%05d", prefix, seq)
}

func (s *Service) nextInvoiceNumberTx(ctx context.Context, pgtx pgx.Tx, now time.Time) (string, error) {
	var seq int64
	err := pgtx.QueryRow(ctx, `
		UPDATE invoice_sequences
		SET next_number = next_number + 1, updated_at = now()
		WHERE id = 1
		RETURNING next_number - 1
	`).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		if err := pgtx.QueryRow(ctx, `
			INSERT INTO invoice_sequences (id, next_number, updated_at)
			VALUES (1, 10002, now())
			ON CONFLICT (id) DO UPDATE
			SET next_number = invoice_sequences.next_number + 1, updated_at = now()
			RETURNING next_number - 1
		`).Scan(&seq); err != nil {
			return "", err
		}
	} else if err != nil {
		return "", err
	}
	cfg, _, _ := s.loadBillingConfigRaw(ctx, pgtx)
	return formatInvoiceNumber(cfg.InvoicePrefixFormat, now, seq), nil
}

// HandleGetBillingConfig 处理 GET /api/v1/staff/settings/billing-config（finance / super_admin）。
func (s *Service) HandleGetBillingConfig(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "finance"); !ok {
		return
	}
	cfg, ver, ts := s.loadBillingConfigRaw(r.Context(), s.Pool)
	var nextNum int64 = 10001
	if s.Pool != nil {
		_ = s.Pool.QueryRow(r.Context(), `SELECT next_number FROM invoice_sequences WHERE id = 1`).Scan(&nextNum)
	}
	resp := map[string]any{
		"usd_to_cny_rate":               cfg.USDToCNYRate,
		"annual_discount_pct":           cfg.AnnualDiscountPct,
		"invoice_prefix_format":         cfg.InvoicePrefixFormat,
		"invoice_due_hours":             cfg.InvoiceDueHours,
		"invoice_reminder_before_hours": cfg.InvoiceReminderBeforeHours,
		"invoice_auto_cancel_days":      cfg.InvoiceAutoCancelDays,
		"personal_workspace_prefix":     cfg.PersonalWorkspacePrefix,
		"external_status_url":           cfg.ExternalStatusURL,
		"invoice_next_number":           nextNum,
		"version":                       ver,
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type updateBillingConfigInput struct {
	USDToCNYRate               float64 `json:"usd_to_cny_rate"`
	AnnualDiscountPct          int     `json:"annual_discount_pct"`
	InvoicePrefixFormat        string  `json:"invoice_prefix_format"`
	InvoiceDueHours            int     `json:"invoice_due_hours"`
	InvoiceReminderBeforeHours int     `json:"invoice_reminder_before_hours"`
	InvoiceAutoCancelDays      int     `json:"invoice_auto_cancel_days"`
	PersonalWorkspacePrefix    string  `json:"personal_workspace_prefix"`
	ExternalStatusURL          string  `json:"external_status_url"`
	InvoiceNextNumber          *int64  `json:"invoice_next_number,omitempty"`
}

// HandleUpdateBillingConfig 处理 PUT /api/v1/staff/settings/billing-config（仅 super_admin）。
func (s *Service) HandleUpdateBillingConfig(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input updateBillingConfigInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "账单配置参数无效："+err.Error(), nil)
		return
	}
	clean, err := normalizeBillingConfig(billingConfigDTO{
		USDToCNYRate:               input.USDToCNYRate,
		AnnualDiscountPct:          input.AnnualDiscountPct,
		InvoicePrefixFormat:        input.InvoicePrefixFormat,
		InvoiceDueHours:            input.InvoiceDueHours,
		InvoiceReminderBeforeHours: input.InvoiceReminderBeforeHours,
		InvoiceAutoCancelDays:      input.InvoiceAutoCancelDays,
		PersonalWorkspacePrefix:    input.PersonalWorkspacePrefix,
		ExternalStatusURL:          input.ExternalStatusURL,
	})
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	errSeqDecrease := errors.New("invoice_next_number_decrease")
	var currentNext int64
	rawBytes, _ := json.Marshal(clean)

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if input.InvoiceNextNumber != nil {
			err := pgtx.QueryRow(r.Context(), `SELECT next_number FROM invoice_sequences WHERE id = 1 FOR UPDATE`).Scan(&currentNext)
			if errors.Is(err, pgx.ErrNoRows) {
				currentNext = 10001
				if _, err := pgtx.Exec(r.Context(), `INSERT INTO invoice_sequences (id, next_number, updated_at) VALUES (1, 10001, now())`); err != nil {
					return err
				}
			} else if err != nil {
				return err
			}
			if *input.InvoiceNextNumber < currentNext {
				return errSeqDecrease
			}
			if *input.InvoiceNextNumber > currentNext {
				if _, err := pgtx.Exec(r.Context(), `UPDATE invoice_sequences SET next_number = $1, updated_at = now() WHERE id = 1`, *input.InvoiceNextNumber); err != nil {
					return err
				}
				currentNext = *input.InvoiceNextNumber
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO system_settings (key, value, version, updated_by, updated_at)
			VALUES ($1, $2, 1, $3, now())
			ON CONFLICT (key) DO UPDATE SET
				value = EXCLUDED.value,
				version = system_settings.version + 1,
				updated_by = EXCLUDED.updated_by,
				updated_at = now()
		`, settingsKeyBillingConfig, rawBytes, p.StaffID); err != nil {
			return err
		}
		facts := map[string]any{
			"usd_to_cny_rate":           clean.USDToCNYRate,
			"annual_discount_pct":       clean.AnnualDiscountPct,
			"invoice_prefix_format":     clean.InvoicePrefixFormat,
			"invoice_due_hours":         clean.InvoiceDueHours,
			"invoice_auto_cancel_days":  clean.InvoiceAutoCancelDays,
			"personal_workspace_prefix": clean.PersonalWorkspacePrefix,
			"super_admin_override":      true,
		}
		if input.InvoiceNextNumber != nil {
			facts["invoice_next_number"] = *input.InvoiceNextNumber
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.settings_billing_config_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, errSeqDecrease) {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("下一个账单编号（invoice_next_number）只允许递增，不能小于当前值 %d。", currentNext), map[string]string{"invoice_next_number": "不可调小"})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	s.HandleGetBillingConfig(w, r)
}

// --- 节日促销活动管理 ---

// promoCampaignDTO 与 system_settings.key='promo_campaigns' 的 JSON 结构严格对齐。
type promoCampaignDTO struct {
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
	PlanPrices  map[string]map[string]map[string]int64 `json:"plan_prices"`
	InHeaderNav *bool                                  `json:"in_header_nav,omitempty"` // 只读展示字段，保存时忽略
}

func defaultPromoCampaigns() []promoCampaignDTO {
	src := settings.DefaultPromoCampaigns()
	out := make([]promoCampaignDTO, 0, len(src))
	for _, c := range src {
		highlights := append([]string{}, c.Highlights...)
		if highlights == nil {
			highlights = []string{}
		}
		rules := append([]string{}, c.Rules...)
		if rules == nil {
			rules = []string{}
		}
		planPrices := map[string]map[string]map[string]int64{}
		if c.PlanPrices != nil {
			for tier, curMap := range c.PlanPrices {
				nm := map[string]map[string]int64{}
				for cur, perMap := range curMap {
					pm := map[string]int64{}
					for per, val := range perMap {
						pm[per] = val
					}
					nm[cur] = pm
				}
				planPrices[tier] = nm
			}
		}
		pct := c.DiscountPct
		if pct < 10 || pct > 100 {
			pct = 80
		}
		out = append(out, promoCampaignDTO{
			Slug:        c.Slug,
			Name:        c.Name,
			Enabled:     c.Enabled,
			Theme:       c.Theme,
			Badge:       c.Badge,
			Headline:    c.Headline,
			Subheadline: c.Subheadline,
			Description: c.Description,
			Highlights:  highlights,
			Rules:       rules,
			StartsAt:    c.StartsAt,
			EndsAt:      c.EndsAt,
			DiscountPct: pct,
			PlanPrices:  planPrices,
		})
	}
	return out
}

func promoSlugSet() map[string]int {
	defs := defaultPromoCampaigns()
	m := make(map[string]int, len(defs))
	for i, d := range defs {
		m[d.Slug] = i
	}
	return m
}

func (s *Service) loadPromoCampaignsRaw(ctx context.Context) ([]promoCampaignDTO, int, *time.Time) {
	defs := defaultPromoCampaigns()
	if s.Pool == nil {
		return defs, 0, nil
	}
	var raw []byte
	var ver int
	var ts time.Time
	if err := s.Pool.QueryRow(ctx, `SELECT value, version, updated_at FROM system_settings WHERE key = $1`, settingsKeyPromoCampaigns).Scan(&raw, &ver, &ts); err != nil {
		return defs, 0, nil
	}
	var stored []promoCampaignDTO
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &stored); err != nil {
			var wrapper struct {
				Items []promoCampaignDTO `json:"items"`
			}
			if json.Unmarshal(raw, &wrapper) == nil {
				stored = wrapper.Items
			}
		}
	}
	if len(stored) > 0 {
		bySlug := make(map[string]promoCampaignDTO, len(stored))
		for _, it := range stored {
			slug := strings.ToLower(strings.TrimSpace(it.Slug))
			if it.Highlights == nil {
				it.Highlights = []string{}
			}
			if it.Rules == nil {
				it.Rules = []string{}
			}
			if it.PlanPrices == nil {
				it.PlanPrices = map[string]map[string]map[string]int64{}
			}
			bySlug[slug] = it
		}
		for i := range defs {
			if stored, ok := bySlug[defs[i].Slug]; ok {
				stored.Slug = defs[i].Slug
				if strings.TrimSpace(stored.Name) == "" {
					stored.Name = defs[i].Name
				}
				if strings.TrimSpace(stored.Theme) == "" {
					stored.Theme = defs[i].Theme
				}
				if stored.DiscountPct <= 0 {
					stored.DiscountPct = 80
				}
				defs[i] = stored
			}
		}
	}
	return defs, ver, &ts
}

func validatePromoCampaign(c promoCampaignDTO) (promoCampaignDTO, error) {
	c.Slug = strings.ToLower(strings.TrimSpace(c.Slug))
	c.Name = strings.TrimSpace(c.Name)
	c.Theme = strings.TrimSpace(c.Theme)
	c.Badge = strings.TrimSpace(c.Badge)
	c.Headline = strings.TrimSpace(c.Headline)
	c.Subheadline = strings.TrimSpace(c.Subheadline)
	c.Description = strings.TrimSpace(c.Description)
	c.StartsAt = strings.TrimSpace(c.StartsAt)
	c.EndsAt = strings.TrimSpace(c.EndsAt)
	if c.Name == "" {
		return promoCampaignDTO{}, fmt.Errorf("活动 %s 名称不能为空。", c.Slug)
	}
	if c.DiscountPct == 0 {
		c.DiscountPct = 80
	}
	if c.DiscountPct < 10 || c.DiscountPct > 100 {
		return promoCampaignDTO{}, fmt.Errorf("活动 %s 折扣百分比（discount_pct）必须在 10–100 之间。", c.Slug)
	}
	var startT, endT time.Time
	var hasStart, hasEnd bool
	if c.StartsAt != "" {
		t, err := time.Parse(time.RFC3339, c.StartsAt)
		if err != nil {
			return promoCampaignDTO{}, fmt.Errorf("活动 %s 开始时间必须为有效 RFC3339 格式。", c.Slug)
		}
		startT, hasStart = t.UTC(), true
		c.StartsAt = startT.Format(time.RFC3339)
	}
	if c.EndsAt != "" {
		t, err := time.Parse(time.RFC3339, c.EndsAt)
		if err != nil {
			return promoCampaignDTO{}, fmt.Errorf("活动 %s 结束时间必须为有效 RFC3339 格式。", c.Slug)
		}
		endT, hasEnd = t.UTC(), true
		c.EndsAt = endT.Format(time.RFC3339)
	}
	if hasStart && hasEnd && !startT.Before(endT) {
		return promoCampaignDTO{}, fmt.Errorf("活动 %s 开始时间必须早于结束时间。", c.Slug)
	}
	if c.Theme == "" {
		for _, def := range defaultPromoCampaigns() {
			if def.Slug == c.Slug {
				if strings.TrimSpace(def.Theme) != "" {
					c.Theme = def.Theme
				} else {
					c.Theme = def.Slug
				}
				break
			}
		}
		if c.Theme == "" {
			c.Theme = c.Slug
		}
	}
	if c.Highlights == nil {
		c.Highlights = []string{}
	}
	if c.Rules == nil {
		c.Rules = []string{}
	}
	if c.PlanPrices == nil {
		c.PlanPrices = map[string]map[string]map[string]int64{}
	} else {
		normPrices := make(map[string]map[string]map[string]int64, len(c.PlanPrices))
		for rawTier, curMap := range c.PlanPrices {
			tier := strings.ToLower(strings.TrimSpace(rawTier))
			if !validPromoTiers[tier] {
				return promoCampaignDTO{}, fmt.Errorf("活动 %s 包含无效套餐档位：%s。", c.Slug, rawTier)
			}
			for rawCur, periodMap := range curMap {
				cur := strings.ToUpper(strings.TrimSpace(rawCur))
				if !validCurrencies[cur] {
					return promoCampaignDTO{}, fmt.Errorf("活动 %s 包含无效币种：%s。", c.Slug, rawCur)
				}
				if normPrices[tier] == nil {
					normPrices[tier] = make(map[string]map[string]int64)
				}
				if normPrices[tier][cur] == nil {
					normPrices[tier][cur] = make(map[string]int64)
				}
				for rawPeriod, price := range periodMap {
					period := strings.ToLower(strings.TrimSpace(rawPeriod))
					if period != "month" && period != "year" {
						return promoCampaignDTO{}, fmt.Errorf("活动 %s 包含无效周期：%s。", c.Slug, rawPeriod)
					}
					if price < 0 {
						return promoCampaignDTO{}, fmt.Errorf("活动 %s 套餐价格不能为负数。", c.Slug)
					}
					if _, dup := normPrices[tier][cur][period]; dup {
						return promoCampaignDTO{}, fmt.Errorf("活动 %s 档位 %s (%s/%s) 存在重复价格配置。", c.Slug, tier, cur, period)
					}
					normPrices[tier][cur][period] = price
				}
				mPrice := normPrices[tier][cur]["month"]
				yPrice := normPrices[tier][cur]["year"]
				if yPrice > 0 && mPrice > 0 && (yPrice < mPrice || yPrice > mPrice*12) {
					return promoCampaignDTO{}, fmt.Errorf("活动 %s 档位 %s (%s) 年付价格倒挂：应介于月付价与月付价×12之间。", c.Slug, tier, cur)
				}
			}
		}
		c.PlanPrices = normPrices
	}
	return c, nil
}

func (s *Service) promoHeaderNavSet(ctx context.Context) map[string]bool {
	res := map[string]bool{}
	if s.Settings == nil {
		return res
	}
	chrome, _, _ := s.Settings.LoadSiteChrome(ctx)
	for _, link := range chrome.HeaderNav.Links {
		if strings.HasPrefix(link.Href, "/promo/") {
			res[strings.TrimPrefix(link.Href, "/promo/")] = true
		}
	}
	return res
}

// HandleGetAdminPromos 处理 GET /api/v1/staff/settings/promos（finance / ops / super_admin）。
func (s *Service) HandleGetAdminPromos(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "finance", "ops"); !ok {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, s.buildAdminPromosPayload(r.Context()))
}

type updateAdminPromosInput struct {
	Items []promoCampaignDTO `json:"items"`
}

func pruneDisabledPromoHeaderLinks(links []settings.NavLinkItem, enabledSet map[string]bool) ([]settings.NavLinkItem, []string) {
	kept := make([]settings.NavLinkItem, 0, len(links))
	removed := make([]string, 0)
	seenRemoved := map[string]bool{}
	for _, item := range links {
		if strings.HasPrefix(item.Href, "/promo/") {
			slug := strings.TrimPrefix(item.Href, "/promo/")
			if !enabledSet[slug] {
				if !seenRemoved[slug] {
					seenRemoved[slug] = true
					removed = append(removed, slug)
				}
				continue
			}
		}
		kept = append(kept, item)
	}
	return kept, removed
}

func (s *Service) buildAdminPromosPayload(ctx context.Context) map[string]any {
	items, ver, ts := s.loadPromoCampaignsRaw(ctx)
	navSet := s.promoHeaderNavSet(ctx)
	out := make([]map[string]any, 0, len(items))
	for _, it := range items {
		out = append(out, map[string]any{
			"slug":          it.Slug,
			"name":          it.Name,
			"enabled":       it.Enabled,
			"theme":         it.Theme,
			"badge":         it.Badge,
			"headline":      it.Headline,
			"subheadline":   it.Subheadline,
			"description":   it.Description,
			"highlights":    it.Highlights,
			"rules":         it.Rules,
			"starts_at":     it.StartsAt,
			"ends_at":       it.EndsAt,
			"discount_pct":  it.DiscountPct,
			"plan_prices":   it.PlanPrices,
			"in_header_nav": navSet[it.Slug],
		})
	}
	resp := map[string]any{
		"items":      out,
		"web_origin": strings.TrimRight(strings.TrimSpace(s.Config.WebOrigin), "/"),
		"version":    ver,
	}
	if ts != nil {
		resp["updated_at"] = ts.UTC().Format(time.RFC3339)
	}
	return resp
}

// HandleUpdateAdminPromos 处理 PUT /api/v1/staff/settings/promos（仅 super_admin）。
// 保存时若发现已关闭活动仍挂在官网页眉导航中，自动移除其直达入口并写入审计。
func (s *Service) HandleUpdateAdminPromos(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input updateAdminPromosInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "节日活动配置参数无效："+err.Error(), nil)
		return
	}
	if len(input.Items) == 0 {
		httpapi.WriteBadRequest(w, r, "活动列表（items）不能为空。", nil)
		return
	}
	allowed := promoSlugSet()
	// 基于库内已有活动配置合并，避免仅提交部分活动时重置其余活动
	merged, _, _ := s.loadPromoCampaignsRaw(r.Context())
	seen := map[string]bool{}
	for _, raw := range input.Items {
		slug := strings.ToLower(strings.TrimSpace(raw.Slug))
		idx, exists := allowed[slug]
		if !exists {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("不支持的活动标识：%s。", slug), nil)
			return
		}
		if seen[slug] {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("活动标识重复：%s。", slug), nil)
			return
		}
		seen[slug] = true
		clean, err := validatePromoCampaign(raw)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		merged[idx] = clean
	}
	payloadBytes, _ := json.Marshal(merged)
	enabledSlugs := make([]string, 0)
	enabledSet := make(map[string]bool, len(merged))
	for _, c := range merged {
		if c.Enabled {
			enabledSlugs = append(enabledSlugs, c.Slug)
			enabledSet[c.Slug] = true
		}
	}

	autoRemoved := make([]string, 0)
	var updatedChrome *settings.SiteChromeValue
	if s.Settings != nil {
		chrome, _, _ := s.Settings.LoadSiteChrome(r.Context())
		kept, removed := pruneDisabledPromoHeaderLinks(chrome.HeaderNav.Links, enabledSet)
		if len(removed) > 0 {
			chrome.HeaderNav.Links = kept
			updatedChrome = &chrome
			autoRemoved = removed
		}
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO system_settings (key, value, version, updated_by, updated_at)
			VALUES ($1, $2, 1, $3, now())
			ON CONFLICT (key) DO UPDATE SET
				value = EXCLUDED.value,
				version = system_settings.version + 1,
				updated_by = EXCLUDED.updated_by,
				updated_at = now()
		`, settingsKeyPromoCampaigns, payloadBytes, p.StaffID); err != nil {
			return err
		}
		facts := map[string]any{"enabled_slugs": enabledSlugs, "count": len(merged), "super_admin_override": true}
		if len(autoRemoved) > 0 {
			facts["auto_removed_header_nav_slugs"] = autoRemoved
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.settings_promos_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	// DB 事务提交成功后再写入 site_chrome，避免主事务失败时提前产生脏导航变更
	if updatedChrome != nil && s.Settings != nil {
		if _, _, err := s.Settings.SaveSiteChrome(r.Context(), *updatedChrome, &p.StaffID); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
	}
	resp := s.buildAdminPromosPayload(r.Context())
	resp["auto_removed_header_nav"] = autoRemoved
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type togglePromoHeaderNavInput struct {
	Enabled *bool   `json:"enabled,omitempty"`
	Label   *string `json:"label,omitempty"`
}

// HandleTogglePromoHeaderNav 处理 POST /api/v1/staff/settings/promos/{slug}/header-nav（仅 super_admin）。
// 一键将该活动的 /promo/{slug} 链接加入或移出 site_chrome.header_nav.links（保留其他导航项，防重复插入）。
func (s *Service) HandleTogglePromoHeaderNav(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok || !s.ensureSettings(w, r) {
		return
	}
	slug := strings.ToLower(strings.TrimSpace(chi.URLParam(r, "slug")))
	idx, exists := promoSlugSet()[slug]
	if !exists {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input togglePromoHeaderNavInput
	if r.Body != nil && r.ContentLength != 0 {
		if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
			httpapi.WriteBadRequest(w, r, "导航切换参数无效："+err.Error(), nil)
			return
		}
	}
	promos, _, _ := s.loadPromoCampaignsRaw(r.Context())
	promo := promos[idx]
	href := "/promo/" + slug
	label := strings.TrimSpace(promo.Badge)
	if label == "" {
		label = strings.TrimSpace(promo.Name)
	}
	if input.Label != nil && strings.TrimSpace(*input.Label) != "" {
		label = strings.TrimSpace(*input.Label)
	}

	chrome, _, _ := s.Settings.LoadSiteChrome(r.Context())
	curIdx := -1
	filtered := make([]settings.NavLinkItem, 0, len(chrome.HeaderNav.Links))
	for _, item := range chrome.HeaderNav.Links {
		if item.Href == href {
			if curIdx == -1 {
				curIdx = len(filtered)
				filtered = append(filtered, item)
			}
			continue
		}
		filtered = append(filtered, item)
	}
	targetEnabled := curIdx == -1
	if input.Enabled != nil {
		targetEnabled = *input.Enabled
	}

	if targetEnabled {
		if !promo.Enabled {
			httpapi.WriteConflict(w, r, "promo_not_enabled", "活动尚未启用", "请先勾选启用并保存该活动，再将其加入官网页眉直达导航。")
			return
		}
		if curIdx >= 0 {
			filtered[curIdx].Label = label
			filtered[curIdx].Visible = true
		} else {
			if len(filtered) >= maxHeaderNavLinksCount {
				httpapi.WriteConflict(w, r, "header_nav_full", "顶部导航已达上限", fmt.Sprintf("顶部主导航最多允许 %d 项，请先移出其他导航项再添加活动入口。", maxHeaderNavLinksCount))
				return
			}
			filtered = append(filtered, settings.NavLinkItem{
				Label:   label,
				Href:    href,
				Visible: true,
			})
		}
	} else if curIdx >= 0 {
		filtered = append(filtered[:curIdx], filtered[curIdx+1:]...)
	}

	chrome.HeaderNav.Links = filtered
	ver, _, err := s.Settings.SaveSiteChrome(r.Context(), chrome, &p.StaffID)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	if s.Pool != nil {
		_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.promo_header_nav_toggled", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
			map[string]any{"slug": slug, "href": href, "in_header_nav": targetEnabled, "version": ver, "super_admin_override": true})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"slug":          slug,
		"href":          href,
		"in_header_nav": targetEnabled,
		"label":         label,
		"links_count":   len(filtered),
		"version":       ver,
	})
}

// validatePlanPricesSanity 校验套餐价格合理性：年付>0 且月付>0 时拦截 year<month 或 year>month*12 倒挂。
func validatePlanPricesSanity(prices map[string]any) error {
	for cur, rawMap := range prices {
		pm, ok := rawMap.(map[string]any)
		if !ok {
			continue
		}
		var monthVal, yearVal float64
		if m, ok := pm["month"].(float64); ok {
			monthVal = m
		}
		if y, ok := pm["year"].(float64); ok {
			yearVal = y
		}
		if monthVal < 0 || yearVal < 0 {
			return fmt.Errorf("币种 %s 价格不能为负数。", strings.ToUpper(cur))
		}
		if yearVal > 0 && monthVal > 0 && (yearVal < monthVal || yearVal > monthVal*12) {
			return fmt.Errorf("币种 %s 年付价格倒挂：年付价必须介于月付价（%s）与月付价×12（%s）之间。",
				strings.ToUpper(cur),
				strconv.FormatFloat(monthVal, 'f', -1, 64),
				strconv.FormatFloat(monthVal*12, 'f', -1, 64),
			)
		}
	}
	return nil
}
