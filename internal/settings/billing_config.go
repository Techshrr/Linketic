package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// KeyBillingConfig 为 system_settings 中计费与账单全局规则的配置键名。
const KeyBillingConfig = "billing_config"

// DefaultPersonalWorkspacePrefix 为个人空间默认 slug 前缀。
const DefaultPersonalWorkspacePrefix = "p-"

// ErrInvoiceSeqDecrease 表示试图将账单连续编号下一序号调低于当前值（违反只增不减原则）。
var ErrInvoiceSeqDecrease = errors.New("invoice_sequence_cannot_decrease")

// BillingConfigValue 表示平台级计费、账单编号与状态页外链配置。
type BillingConfigValue struct {
	USDToCNYRate               float64 `json:"usd_to_cny_rate"`
	AnnualDiscountPct          int     `json:"annual_discount_pct"`
	InvoicePrefixFormat        string  `json:"invoice_prefix_format"`
	InvoiceDueHours            int     `json:"invoice_due_hours"`
	InvoiceReminderBeforeHours int     `json:"invoice_reminder_before_hours"`
	InvoiceAutoCancelDays      int     `json:"invoice_auto_cancel_days"`
	PersonalWorkspacePrefix    string  `json:"personal_workspace_prefix"`
	ExternalStatusURL          string  `json:"external_status_url"`
}

var (
	personalPrefixRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,15}$`)
	invoicePrefixSafe = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)
)

// DefaultBillingConfig 返回系统默认计费配置。
func DefaultBillingConfig() BillingConfigValue {
	return BillingConfigValue{
		USDToCNYRate:               7.20,
		AnnualDiscountPct:          80,
		InvoicePrefixFormat:        "INV-{YYYY}{MM}-",
		InvoiceDueHours:            72,
		InvoiceReminderBeforeHours: 24,
		InvoiceAutoCancelDays:      7,
		PersonalWorkspacePrefix:    DefaultPersonalWorkspacePrefix,
		ExternalStatusURL:          "",
	}
}

// ValidateBillingConfig 校验并规范化计费配置字段。
func ValidateBillingConfig(v BillingConfigValue) (BillingConfigValue, error) {
	if v.USDToCNYRate < 1.00 || v.USDToCNYRate > 20.00 {
		return v, errors.New("美元兑人民币参考汇率需在 1.00–20.00 之间")
	}
	if v.AnnualDiscountPct < 50 || v.AnnualDiscountPct > 100 {
		return v, errors.New("年付折扣百分比需在 50–100 之间")
	}
	v.InvoicePrefixFormat = strings.TrimSpace(v.InvoicePrefixFormat)
	if v.InvoicePrefixFormat == "" {
		v.InvoicePrefixFormat = "INV-{YYYY}{MM}-"
	}
	if len(v.InvoicePrefixFormat) > 32 {
		return v, errors.New("账单编号前缀格式长度不能超过 32 个字符")
	}
	stripped := strings.ReplaceAll(v.InvoicePrefixFormat, "{YYYY}", "")
	stripped = strings.ReplaceAll(stripped, "{MM}", "")
	stripped = strings.ReplaceAll(stripped, "{DD}", "")
	if strings.Contains(stripped, "{") || strings.Contains(stripped, "}") {
		return v, errors.New("账单编号前缀仅支持 {YYYY}、{MM}、{DD} 占位符")
	}
	if !invoicePrefixSafe.MatchString(stripped) {
		return v, errors.New("账单编号前缀仅允许字母、数字、连字符和下划线")
	}
	if v.InvoiceDueHours < 1 || v.InvoiceDueHours > 720 {
		return v, errors.New("账单付款期限需在 1–720 小时之间")
	}
	if v.InvoiceReminderBeforeHours < 1 || v.InvoiceReminderBeforeHours > 168 {
		return v, errors.New("账单待付提醒提前时间需在 1–168 小时之间")
	}
	if v.InvoiceAutoCancelDays < 1 || v.InvoiceAutoCancelDays > 90 {
		return v, errors.New("逾期账单自动作废天数需在 1–90 天之间")
	}

	v.PersonalWorkspacePrefix = strings.ToLower(strings.TrimSpace(v.PersonalWorkspacePrefix))
	if v.PersonalWorkspacePrefix != "" && !personalPrefixRe.MatchString(v.PersonalWorkspacePrefix) {
		return v, errors.New("个人空间默认前缀须留空或符合 ^[a-z0-9][a-z0-9_-]{0,15}$ 规则")
	}

	v.ExternalStatusURL = strings.TrimSpace(v.ExternalStatusURL)
	if v.ExternalStatusURL != "" {
		if err := validateExternalStatusURL(v.ExternalStatusURL); err != nil {
			return v, err
		}
	}
	return v, nil
}

func validateExternalStatusURL(raw string) error {
	if strings.ContainsAny(raw, " \t\r\n") {
		return errors.New("外部状态页地址不允许包含空白或换行字符")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return errors.New("外部状态页地址格式无效")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return errors.New("外部状态页地址仅允许 https:// 或 http:// 协议")
	}
	if u.Host == "" || u.User != nil {
		return errors.New("外部状态页地址必须包含合法主机名且不含账号凭据")
	}
	return nil
}

// normalizeLoadedBillingConfig 对历史或缺省字段安全填充默认值。
func normalizeLoadedBillingConfig(v BillingConfigValue) BillingConfigValue {
	def := DefaultBillingConfig()
	if v.USDToCNYRate < 1.00 || v.USDToCNYRate > 20.00 {
		v.USDToCNYRate = def.USDToCNYRate
	}
	if v.AnnualDiscountPct < 50 || v.AnnualDiscountPct > 100 {
		v.AnnualDiscountPct = def.AnnualDiscountPct
	}
	if strings.TrimSpace(v.InvoicePrefixFormat) == "" {
		v.InvoicePrefixFormat = def.InvoicePrefixFormat
	}
	if v.InvoiceDueHours < 1 || v.InvoiceDueHours > 720 {
		v.InvoiceDueHours = def.InvoiceDueHours
	}
	if v.InvoiceReminderBeforeHours < 1 || v.InvoiceReminderBeforeHours > 168 {
		v.InvoiceReminderBeforeHours = def.InvoiceReminderBeforeHours
	}
	if v.InvoiceAutoCancelDays < 1 || v.InvoiceAutoCancelDays > 90 {
		v.InvoiceAutoCancelDays = def.InvoiceAutoCancelDays
	}
	v.PersonalWorkspacePrefix = strings.ToLower(strings.TrimSpace(v.PersonalWorkspacePrefix))
	if v.PersonalWorkspacePrefix != "" && !personalPrefixRe.MatchString(v.PersonalWorkspacePrefix) {
		v.PersonalWorkspacePrefix = def.PersonalWorkspacePrefix
	}
	v.ExternalStatusURL = strings.TrimSpace(v.ExternalStatusURL)
	if v.ExternalStatusURL != "" && validateExternalStatusURL(v.ExternalStatusURL) != nil {
		v.ExternalStatusURL = ""
	}
	return v
}

// LoadBillingConfigStrict 读取计费配置，区分未配置与真实 DB/JSON 错误。
func (s *Service) LoadBillingConfigStrict(ctx context.Context) (BillingConfigValue, int, *time.Time, error) {
	v := DefaultBillingConfig()
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeyBillingConfig)
	if err != nil {
		return v, 0, nil, fmt.Errorf("billing_config_load_failed: %w", err)
	}
	if exists && len(valBytes) > 0 {
		if err := json.Unmarshal(valBytes, &v); err != nil {
			return v, ver, ts, fmt.Errorf("billing_config_invalid: %w", err)
		}
	}
	return normalizeLoadedBillingConfig(v), ver, ts, nil
}

// LoadBillingConfig 读取计费配置（查询异常时安全回退默认值）。
func (s *Service) LoadBillingConfig(ctx context.Context) (BillingConfigValue, int, *time.Time) {
	v, ver, ts, _ := s.LoadBillingConfigStrict(ctx)
	return v, ver, ts
}

// SaveBillingConfig 校验并保存平台计费配置。
func (s *Service) SaveBillingConfig(ctx context.Context, v BillingConfigValue, staffID *uuid.UUID) (int, time.Time, error) {
	clean, err := ValidateBillingConfig(v)
	if err != nil {
		return 0, time.Time{}, err
	}
	return s.saveRow(ctx, KeyBillingConfig, clean, map[string]string{}, staffID)
}

// GetInvoiceNextNumber 读取当前账单编号序列的下一个待分配整数。
func (s *Service) GetInvoiceNextNumber(ctx context.Context) (int64, error) {
	if s.Pool == nil {
		return 10001, nil
	}
	return GetInvoiceNextNumberPool(ctx, s.Pool)
}

// GetInvoiceNextNumberPool 从连接池读取当前账单编号序列下一序号。
func GetInvoiceNextNumberPool(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	var nextNum int64
	err := pool.QueryRow(ctx, `SELECT next_number FROM invoice_sequences WHERE id = 1`).Scan(&nextNum)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 10001, nil
		}
		return 0, err
	}
	return nextNum, nil
}

// SetInvoiceNextNumber 设置账单编号序列的下一个整数（严格只增不减）。
func (s *Service) SetInvoiceNextNumber(ctx context.Context, nextNum int64) (int64, error) {
	if s.Pool == nil {
		return 0, errors.New("数据库连接未初始化")
	}
	if nextNum < 1 {
		return 0, errors.New("账单编号起始序号必须大于等于 1")
	}

	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		INSERT INTO invoice_sequences (id, next_number, updated_at)
		VALUES (1, 10001, now())
		ON CONFLICT (id) DO NOTHING
	`); err != nil {
		return 0, err
	}

	var cur int64
	if err := tx.QueryRow(ctx, `SELECT next_number FROM invoice_sequences WHERE id = 1 FOR UPDATE`).Scan(&cur); err != nil {
		return 0, err
	}
	if nextNum < cur {
		return cur, fmt.Errorf("%w: 当前下一序号为 %d，新序号 %d 不能低于当前值", ErrInvoiceSeqDecrease, cur, nextNum)
	}
	if nextNum == cur {
		if err := tx.Commit(ctx); err != nil {
			return 0, err
		}
		return cur, nil
	}
	if _, err := tx.Exec(ctx, `
		UPDATE invoice_sequences SET next_number = $1, updated_at = now() WHERE id = 1
	`, nextNum); err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return nextNum, nil
}

// FormatInvoicePrefix 替换前缀模板中的 {YYYY}、{MM}、{DD} 占位符（按 UTC 时间）。
func FormatInvoicePrefix(prefixFormat string, now time.Time) string {
	pf := strings.TrimSpace(prefixFormat)
	if pf == "" {
		pf = "INV-{YYYY}{MM}-"
	}
	u := now.UTC()
	pf = strings.ReplaceAll(pf, "{YYYY}", fmt.Sprintf("%04d", u.Year()))
	pf = strings.ReplaceAll(pf, "{MM}", fmt.Sprintf("%02d", int(u.Month())))
	pf = strings.ReplaceAll(pf, "{DD}", fmt.Sprintf("%02d", u.Day()))
	return pf
}

// FormatInvoiceNo 在事务内原子自增 invoice_sequences 并生成完整可读账单编号。
func FormatInvoiceNo(ctx context.Context, pgtx pgx.Tx, prefixFormat string, now time.Time) (string, error) {
	if pgtx == nil {
		return "", errors.New("生成账单编号必须在数据库事务内执行")
	}
	var seq int64
	err := pgtx.QueryRow(ctx, `
		UPDATE invoice_sequences
		SET next_number = next_number + 1, updated_at = now()
		WHERE id = 1
		RETURNING next_number - 1
	`).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		err = pgtx.QueryRow(ctx, `
			INSERT INTO invoice_sequences (id, next_number, updated_at)
			VALUES (1, 10002, now())
			ON CONFLICT (id) DO UPDATE
			SET next_number = invoice_sequences.next_number + 1, updated_at = now()
			RETURNING next_number - 1
		`).Scan(&seq)
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s%05d", FormatInvoicePrefix(prefixFormat, now), seq), nil
}

// RowQuerier 兼容 pgx.Tx 与 *pgxpool.Pool 的单行查询最小接口。
type RowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// GetPersonalWorkspacePrefix 读取个人空间默认 slug 前缀；查询异常、未配置或为空时安全回退 "p-"。
func GetPersonalWorkspacePrefix(ctx context.Context, q RowQuerier) string {
	if q == nil {
		return DefaultPersonalWorkspacePrefix
	}
	var raw string
	err := q.QueryRow(ctx, `
		SELECT COALESCE(value->>'personal_workspace_prefix', '')
		FROM system_settings
		WHERE key = $1
	`, KeyBillingConfig).Scan(&raw)
	if err != nil {
		return DefaultPersonalWorkspacePrefix
	}
	prefix := strings.ToLower(strings.TrimSpace(raw))
	if prefix == "" || !personalPrefixRe.MatchString(prefix) {
		return DefaultPersonalWorkspacePrefix
	}
	return prefix
}
