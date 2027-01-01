package staff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
)

// maxStaffInvoiceAmountMinor 限制后台单张人工账单金额上限（1 亿元，单位：分）。
const maxStaffInvoiceAmountMinor int64 = 10_000_000_00

// invoiceLineItem 表示后台账单明细行，反序列化时兼容 billing.InvoiceItem 的 qty/unit_minor/tier 字段。
type invoiceLineItem struct {
	Description    string `json:"description"`
	Quantity       int64  `json:"quantity"`
	Qty            int64  `json:"qty,omitempty"`
	UnitPriceMinor int64  `json:"unit_price_minor"`
	UnitMinor      int64  `json:"unit_minor,omitempty"`
	AmountMinor    int64  `json:"amount_minor"`
	PlanID         string `json:"plan_id,omitempty"`
	PlanTier       string `json:"plan_tier,omitempty"`
	Tier           string `json:"tier,omitempty"`
	Period         string `json:"period,omitempty"`
	Kind           string `json:"kind,omitempty"`
}

func (it *invoiceLineItem) UnmarshalJSON(data []byte) error {
	var raw struct {
		Description    string `json:"description"`
		Quantity       int64  `json:"quantity"`
		Qty            int64  `json:"qty"`
		UnitPriceMinor int64  `json:"unit_price_minor"`
		UnitMinor      int64  `json:"unit_minor"`
		AmountMinor    int64  `json:"amount_minor"`
		PlanID         string `json:"plan_id"`
		PlanTier       string `json:"plan_tier"`
		Tier           string `json:"tier"`
		Period         string `json:"period"`
		Kind           string `json:"kind"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	qty := raw.Quantity
	if qty <= 0 {
		qty = raw.Qty
	}
	if qty <= 0 {
		qty = 1
	}
	unit := raw.UnitPriceMinor
	if unit == 0 && raw.UnitMinor > 0 {
		unit = raw.UnitMinor
	}
	amt := raw.AmountMinor
	if amt == 0 && unit > 0 {
		if qty > 0 && unit > math.MaxInt64/qty {
			return errors.New("明细金额溢出")
		}
		amt = unit * qty
	}
	if unit == 0 && amt > 0 && qty > 0 {
		unit = amt / qty
	}
	tier := strings.ToLower(strings.TrimSpace(raw.PlanTier))
	if tier == "" {
		tier = strings.ToLower(strings.TrimSpace(raw.Tier))
	}
	*it = invoiceLineItem{
		Description:    raw.Description,
		Quantity:       qty,
		UnitPriceMinor: unit,
		AmountMinor:    amt,
		PlanID:         strings.TrimSpace(raw.PlanID),
		PlanTier:       tier,
		Period:         strings.ToLower(strings.TrimSpace(raw.Period)),
		Kind:           strings.ToLower(strings.TrimSpace(raw.Kind)),
	}
	return nil
}

func summarizeInvoiceItems(items []invoiceLineItem, fallback string) string {
	if len(items) == 0 {
		return fallback
	}
	first := strings.TrimSpace(items[0].Description)
	if first == "" {
		first = fallback
	}
	if len(items) == 1 {
		return first
	}
	return fmt.Sprintf("%s 等 %d 项", first, len(items))
}

func parseInvoiceItems(raw []byte) []invoiceLineItem {
	items := make([]invoiceLineItem, 0)
	if len(raw) == 0 {
		return items
	}
	_ = json.Unmarshal(raw, &items)
	if items == nil {
		return []invoiceLineItem{}
	}
	return items
}

func buildFullInvoiceMap(
	p StaffPrincipal,
	invID uuid.UUID,
	invNo, invType string,
	wsID uuid.UUID,
	wsSlug, wsName string,
	custID *uuid.UUID,
	custName, custEmail string,
	itemsBytes []byte,
	subtotal, discount, creditApplied, amount, paid, refunded int64,
	cur, status, pm, pref, promoSlug, notes, waiveReason string,
	dueAt, paidAt, cancelledAt *time.Time,
	createdAt time.Time,
	refunds []map[string]any,
) map[string]any {
	curClean := strings.ToUpper(strings.TrimSpace(cur))
	if curClean == "" {
		curClean = "USD"
	}
	emailOut := maskEmailShort(custEmail)
	if p.Role == "super_admin" && custEmail != "" {
		emailOut = custEmail
	}
	label := invNo
	if strings.TrimSpace(label) == "" {
		label = pref
	}
	out := map[string]any{
		// 新版完整 WHMCS 账单字段
		"invoice_no":           invNo,
		"invoice_type":         invType,
		"workspace_id":         wsID.String(),
		"workspace_slug":       wsSlug,
		"workspace_name":       wsName,
		"customer_name":        custName,
		"customer_email":       emailOut,
		"items":                parseInvoiceItems(itemsBytes),
		"subtotal_minor":       subtotal,
		"discount_minor":       discount,
		"credit_applied_minor": creditApplied,
		"amount_minor":         amount,
		"paid_minor":           paid,
		"refunded_minor":       refunded,
		"currency":             curClean,
		"status":               status,
		"payment_method":       pm,
		"provider_ref":         pref,
		"promo_slug":           promoSlug,
		"notes":                notes,
		"waive_reason":         waiveReason,
		"created_at":           createdAt.UTC().Format(time.RFC3339),
		"refunds":              refunds,
		// 兼容旧 StaffRow 字段
		"id":         invID.String(),
		"label":      label,
		"state":      status,
		"updated_at": createdAt.UTC().Format(time.RFC3339),
		"facts": map[string]string{
			"invoice_no":     invNo,
			"invoice_type":   invType,
			"workspace":      wsSlug,
			"amount_minor":   strconv.FormatInt(amount, 10),
			"paid_minor":     strconv.FormatInt(paid, 10),
			"refunded_minor": strconv.FormatInt(refunded, 10),
			"currency":       curClean,
			"payment_method": pm,
		},
	}
	if custID != nil {
		out["customer_id"] = custID.String()
	}
	if dueAt != nil {
		out["due_at"] = dueAt.UTC().Format(time.RFC3339)
	}
	if paidAt != nil {
		out["paid_at"] = paidAt.UTC().Format(time.RFC3339)
	}
	if cancelledAt != nil {
		out["cancelled_at"] = cancelledAt.UTC().Format(time.RFC3339)
	}
	if out["refunds"] == nil {
		out["refunds"] = []map[string]any{}
	}
	return out
}

func (s *Service) loadInvoiceRefundsMap(ctx context.Context, invIDs []uuid.UUID) map[uuid.UUID][]map[string]any {
	res := make(map[uuid.UUID][]map[string]any, len(invIDs))
	if len(invIDs) == 0 || s.Pool == nil {
		return res
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT id, invoice_id, amount_minor, COALESCE(provider_ref,''), reason, status, COALESCE(destination,'original'), created_at
		FROM refunds
		WHERE invoice_id = ANY($1)
		ORDER BY created_at DESC
	`, invIDs)
	if err != nil {
		return res
	}
	defer rows.Close()
	for rows.Next() {
		var rid, invID uuid.UUID
		var amt int64
		var pref, reason, st, dest string
		var ts time.Time
		if rows.Scan(&rid, &invID, &amt, &pref, &reason, &st, &dest, &ts) == nil {
			res[invID] = append(res[invID], map[string]any{
				"id":           rid.String(),
				"amount_minor": amt,
				"provider_ref": pref,
				"reason":       reason,
				"status":       st,
				"destination":  dest,
				"created_at":   ts.UTC().Format(time.RFC3339),
			})
		}
	}
	return res
}

// HandleListInvoices 处理 GET /api/v1/staff/invoices（finance / super_admin）。
func (s *Service) HandleListInvoices(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "finance")
	if !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("status")); st != "" {
		conds = append(conds, "i.status = "+addArg(st))
	}
	if it := strings.TrimSpace(q.Get("invoice_type")); it != "" {
		conds = append(conds, "i.invoice_type = "+addArg(it))
	}
	if cur := strings.ToUpper(strings.TrimSpace(q.Get("currency"))); cur != "" {
		conds = append(conds, "UPPER(TRIM(i.currency)) = "+addArg(cur))
	}
	if widStr := strings.TrimSpace(q.Get("workspace_id")); widStr != "" {
		if wid, err := uuid.Parse(widStr); err == nil {
			conds = append(conds, "i.workspace_id = "+addArg(wid))
		}
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		lowerKW := strings.ToLower(kw)
		ph := addArg("%" + lowerKW + "%")
		if p.Role == "super_admin" {
			conds = append(conds, fmt.Sprintf("(LOWER(i.invoice_no) LIKE %s OR LOWER(i.provider_ref) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(w.name) LIKE %s OR LOWER(COALESCE(ue.address,'')) LIKE %s)", ph, ph, ph, ph, ph))
		} else if isExactEmailQuery(lowerKW) {
			phExact := addArg(lowerKW)
			conds = append(conds, fmt.Sprintf("(LOWER(i.invoice_no) LIKE %s OR LOWER(i.provider_ref) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(w.name) LIKE %s OR LOWER(COALESCE(ue.address,'')) = %s)", ph, ph, ph, ph, phExact))
		} else {
			conds = append(conds, fmt.Sprintf("(LOWER(i.invoice_no) LIKE %s OR LOWER(i.provider_ref) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(w.name) LIKE %s)", ph, ph, ph, ph))
		}
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(i.created_at, i.id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	sqlStr := fmt.Sprintf(`
		SELECT i.id, i.invoice_no, i.invoice_type, i.workspace_id, w.slug, w.name,
		       own.user_id, COALESCE(u.display_name, ''), COALESCE(ue.address, ''),
		       i.items, i.subtotal_minor, i.discount_minor, i.credit_applied_minor,
		       i.amount_minor, i.paid_minor,
		       COALESCE((SELECT SUM(rf.amount_minor) FROM refunds rf WHERE rf.invoice_id = i.id AND rf.status = 'succeeded'), 0),
		       i.currency, i.status, i.payment_method, i.provider_ref, i.promo_slug,
		       i.notes, i.waive_reason, i.due_at, i.paid_at, i.cancelled_at, i.created_at
		FROM invoices i
		JOIN workspaces w ON w.id = i.workspace_id
		LEFT JOIN members own ON own.workspace_id = w.id AND own.role = 'owner'
		LEFT JOIN users u ON u.id = own.user_id
		LEFT JOIN LATERAL (
			SELECT address FROM user_emails
			WHERE user_id = own.user_id
			ORDER BY is_primary DESC, (retired_at IS NULL) DESC, verified_at DESC NULLS LAST, id DESC
			LIMIT 1
		) ue ON true
		WHERE %s
		ORDER BY i.created_at DESC, i.id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH)

	rows, err := s.Pool.Query(r.Context(), sqlStr, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	type invRow struct {
		id, wsID                             uuid.UUID
		custID                               *uuid.UUID
		invNo, invType, wsSlug, wsName       string
		custName, custEmail                  string
		itemsBytes                           []byte
		sub, disc, cred, amt, paid, refunded int64
		cur, status, pm, pref, promo         string
		notes, waiveReason                   string
		dueAt, paidAt, cancelledAt           *time.Time
		createdAt                            time.Time
	}
	list := make([]invRow, 0)
	invIDs := make([]uuid.UUID, 0)
	for rows.Next() {
		var it invRow
		if rows.Scan(
			&it.id, &it.invNo, &it.invType, &it.wsID, &it.wsSlug, &it.wsName,
			&it.custID, &it.custName, &it.custEmail,
			&it.itemsBytes, &it.sub, &it.disc, &it.cred,
			&it.amt, &it.paid, &it.refunded,
			&it.cur, &it.status, &it.pm, &it.pref, &it.promo,
			&it.notes, &it.waiveReason, &it.dueAt, &it.paidAt, &it.cancelledAt, &it.createdAt,
		) == nil {
			list = append(list, it)
			invIDs = append(invIDs, it.id)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.createdAt, last.id)
	}
	invIDs = invIDs[:len(list)]
	refundsMap := s.loadInvoiceRefundsMap(r.Context(), invIDs)
	items := make([]map[string]any, 0, len(list))
	for _, it := range list {
		items = append(items, buildFullInvoiceMap(
			p, it.id, it.invNo, it.invType, it.wsID, it.wsSlug, it.wsName,
			it.custID, it.custName, it.custEmail, it.itemsBytes,
			it.sub, it.disc, it.cred, it.amt, it.paid, it.refunded,
			it.cur, it.status, it.pm, it.pref, it.promo, it.notes, it.waiveReason,
			it.dueAt, it.paidAt, it.cancelledAt, it.createdAt, refundsMap[it.id],
		))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

// HandleGetInvoice 处理 GET /api/v1/staff/invoices/{id}（finance / super_admin）。
func (s *Service) HandleGetInvoice(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "finance")
	if !ok {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var wsID uuid.UUID
	var custID *uuid.UUID
	var invNo, invType, wsSlug, wsName, custName, custEmail string
	var itemsBytes []byte
	var sub, disc, cred, amt, paid, refunded int64
	var cur, status, pm, pref, promo, notes, waiveReason string
	var dueAt, paidAt, cancelledAt *time.Time
	var createdAt time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT i.invoice_no, i.invoice_type, i.workspace_id, w.slug, w.name,
		       own.user_id, COALESCE(u.display_name, ''), COALESCE(ue.address, ''),
		       i.items, i.subtotal_minor, i.discount_minor, i.credit_applied_minor,
		       i.amount_minor, i.paid_minor,
		       COALESCE((SELECT SUM(rf.amount_minor) FROM refunds rf WHERE rf.invoice_id = i.id AND rf.status = 'succeeded'), 0),
		       i.currency, i.status, i.payment_method, i.provider_ref, i.promo_slug,
		       i.notes, i.waive_reason, i.due_at, i.paid_at, i.cancelled_at, i.created_at
		FROM invoices i
		JOIN workspaces w ON w.id = i.workspace_id
		LEFT JOIN members own ON own.workspace_id = w.id AND own.role = 'owner'
		LEFT JOIN users u ON u.id = own.user_id
		LEFT JOIN LATERAL (
			SELECT address FROM user_emails
			WHERE user_id = own.user_id
			ORDER BY is_primary DESC, (retired_at IS NULL) DESC, verified_at DESC NULLS LAST, id DESC
			LIMIT 1
		) ue ON true
		WHERE i.id = $1
	`, invID).Scan(
		&invNo, &invType, &wsID, &wsSlug, &wsName,
		&custID, &custName, &custEmail,
		&itemsBytes, &sub, &disc, &cred,
		&amt, &paid, &refunded,
		&cur, &status, &pm, &pref, &promo,
		&notes, &waiveReason, &dueAt, &paidAt, &cancelledAt, &createdAt,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	refundsMap := s.loadInvoiceRefundsMap(r.Context(), []uuid.UUID{invID})
	httpx.WriteJSON(w, http.StatusOK, buildFullInvoiceMap(
		p, invID, invNo, invType, wsID, wsSlug, wsName,
		custID, custName, custEmail, itemsBytes,
		sub, disc, cred, amt, paid, refunded,
		cur, status, pm, pref, promo, notes, waiveReason,
		dueAt, paidAt, cancelledAt, createdAt, refundsMap[invID],
	))
}

type createStaffInvoiceInput struct {
	WorkspaceID string            `json:"workspace_id"`
	Currency    string            `json:"currency"`
	InvoiceType string            `json:"invoice_type,omitempty"`
	Items       []invoiceLineItem `json:"items"`
	DueDays     *int              `json:"due_days,omitempty"`
	Notes       string            `json:"notes,omitempty"`
	SendEmail   bool              `json:"send_email,omitempty"`
}

// HandleCreateStaffInvoice 处理 POST /api/v1/staff/invoices（finance / super_admin）。
func (s *Service) HandleCreateStaffInvoice(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "finance")
	if !ok {
		return
	}
	var input createStaffInvoiceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "新建账单参数无效："+err.Error(), nil)
		return
	}
	wsID, err := uuid.Parse(strings.TrimSpace(input.WorkspaceID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "工作空间编号（workspace_id）无效。", map[string]string{"workspace_id": "无效 UUID"})
		return
	}
	cur := strings.ToUpper(strings.TrimSpace(input.Currency))
	if cur != "CNY" && cur != "USD" {
		httpapi.WriteBadRequest(w, r, "币种（currency）仅支持 CNY 或 USD。", map[string]string{"currency": "币种无效"})
		return
	}
	invType := strings.ToLower(strings.TrimSpace(input.InvoiceType))
	if invType == "" {
		invType = "manual"
	}
	if invType != "manual" && invType != "plan" && invType != "topup" {
		httpapi.WriteBadRequest(w, r, "账单类型仅支持 manual、plan 或 topup。", nil)
		return
	}
	if len(input.Items) == 0 {
		httpapi.WriteBadRequest(w, r, "请至少填写一项账单明细。", map[string]string{"items": "不能为空"})
		return
	}
	cleanItems := make([]invoiceLineItem, 0, len(input.Items))
	var subtotal int64
	for i, raw := range input.Items {
		desc := strings.TrimSpace(raw.Description)
		if desc == "" {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细说明不能为空。", i+1), nil)
			return
		}
		qty := raw.Quantity
		if qty <= 0 {
			qty = 1
		}
		if qty > 1_000_000 {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细数量超出上限。", i+1), nil)
			return
		}
		unit := raw.UnitPriceMinor
		amt := raw.AmountMinor
		if unit < 0 || amt < 0 {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细金额不能为负数。", i+1), nil)
			return
		}
		if amt == 0 && unit > 0 {
			if unit > math.MaxInt64/qty {
				httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细金额溢出。", i+1), nil)
				return
			}
			amt = unit * qty
		}
		if unit == 0 && amt > 0 && qty > 0 {
			unit = amt / qty
		}
		if amt <= 0 {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细金额必须大于 0。", i+1), nil)
			return
		}
		if subtotal > math.MaxInt64-amt || subtotal+amt > maxStaffInvoiceAmountMinor {
			httpapi.WriteBadRequest(w, r, "单张账单总额超出上限（最高 10,000,000.00）。", nil)
			return
		}
		subtotal += amt
		tier := strings.ToLower(strings.TrimSpace(raw.PlanTier))
		planIDStr := strings.TrimSpace(raw.PlanID)
		cleanItems = append(cleanItems, invoiceLineItem{
			Description:    desc,
			Quantity:       qty,
			Qty:            qty,
			UnitPriceMinor: unit,
			UnitMinor:      unit,
			AmountMinor:    amt,
			PlanID:         planIDStr,
			PlanTier:       tier,
			Tier:           tier,
			Period:         strings.ToLower(strings.TrimSpace(raw.Period)),
			Kind:           strings.ToLower(strings.TrimSpace(raw.Kind)),
		})
	}
	dueDays := 7
	if input.DueDays != nil {
		if *input.DueDays < 1 || *input.DueDays > 90 {
			httpapi.WriteBadRequest(w, r, "账单到期天数（due_days）必须在 1–90 天之间。", nil)
			return
		}
		dueDays = *input.DueDays
	}
	now := time.Now().UTC()
	dueAt := now.Add(time.Duration(dueDays) * 24 * time.Hour)
	notes := strings.TrimSpace(input.Notes)

	invID := id.NewV7()
	var invNo, wsSlug, wsName string
	var itemsBytes []byte
	providerRef := "manual_" + invID.String()

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := pgtx.QueryRow(r.Context(), `SELECT slug, name FROM workspaces WHERE id = $1`, wsID).Scan(&wsSlug, &wsName); err != nil {
			return err
		}
		for i := range cleanItems {
			if cleanItems[i].PlanTier != "" {
				var pid uuid.UUID
				if err := pgtx.QueryRow(r.Context(), `
					SELECT id FROM plan_versions WHERE tier = $1 ORDER BY revision DESC LIMIT 1
				`, cleanItems[i].PlanTier).Scan(&pid); err != nil {
					if errors.Is(err, pgx.ErrNoRows) {
						return errPlanTierNotFound
					}
					return err
				}
				cleanItems[i].PlanID = pid.String()
				cleanItems[i].Tier = cleanItems[i].PlanTier
			}
		}
		itemsBytes, _ = json.Marshal(cleanItems)
		var err error
		invNo, err = s.nextInvoiceNumberTx(r.Context(), pgtx, now)
		if err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO invoices (
				id, workspace_id, provider_ref, amount_minor, currency, status,
				invoice_no, invoice_type, items, subtotal_minor, discount_minor,
				credit_applied_minor, paid_minor, payment_method, promo_slug,
				notes, due_at, created_at
			) VALUES (
				$1, $2, $3, $4, $5, 'unpaid',
				$6, $7, $8, $9, 0,
				0, 0, 'manual', '',
				$10, $11, $12
			)
		`, invID, wsID, providerRef, subtotal, cur, invNo, invType, itemsBytes, subtotal, notes, dueAt, now); err != nil {
			return err
		}
		if input.SendEmail && s.Cipher != nil {
			wsCopy := wsID
			_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
				WorkspaceID: &wsCopy,
				TemplateKey: "invoice_created",
				BusinessKey: "staff_inv_created:" + invID.String(),
				ActionURL:   s.workspaceURL(r.Context(), pgtx, wsID, "/billing"),
				Vars: map[string]string{
					"invoice_no": invNo,
					"summary":    summarizeInvoiceItems(cleanItems, "人工账单"),
					"amount":     formatCurrencyMinor(cur, subtotal),
					"due_date":   dueAt.UTC().Format("2006-01-02 15:04 UTC"),
				},
			})
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.invoice_created", "invoice", &invID, logx.RequestIDFromContext(r.Context()), map[string]any{
			"invoice_no":   invNo,
			"invoice_type": invType,
			"workspace_id": wsID.String(),
			"currency":     cur,
			"amount_minor": subtotal,
			"due_days":     dueDays,
			"send_email":   input.SendEmail,
		})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errPlanTierNotFound) {
			httpapi.WriteBadRequest(w, r, "账单明细中的套餐档位（plan_tier）不存在。", map[string]string{"items": "plan_tier 无效"})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, buildFullInvoiceMap(
		p, invID, invNo, invType, wsID, wsSlug, wsName,
		nil, "", "", itemsBytes,
		subtotal, 0, 0, subtotal, 0, 0,
		cur, "unpaid", "manual", providerRef, "", notes, "",
		&dueAt, nil, nil, now, []map[string]any{},
	))
}

type invoiceActionInput struct {
	Action        string `json:"action"`
	Reason        string `json:"reason"`
	PaymentMethod string `json:"payment_method,omitempty"`
	ProviderRef   string `json:"provider_ref,omitempty"`
}

func (s *Service) fulfillPlanFromItemsTx(ctx context.Context, pgtx pgx.Tx, wsID, invID uuid.UUID, items []invoiceLineItem, actorStaffID *uuid.UUID, reason string) error {
	sourceKey := "inv:" + invID.String()
	checkKeys := []string{
		sourceKey,
		"invoice_waive:" + invID.String(),
		"invoice_mark_paid:" + invID.String(),
	}
	var alreadyExists bool
	_ = pgtx.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM entitlements WHERE workspace_id = $1 AND source_key = ANY($2))
	`, wsID, checkKeys).Scan(&alreadyExists)
	if alreadyExists {
		return nil
	}
	for _, it := range items {
		tier := strings.ToLower(strings.TrimSpace(it.PlanTier))
		if tier == "" {
			tier = strings.ToLower(strings.TrimSpace(it.Tier))
		}
		if tier == "" {
			continue
		}
		now := time.Now().UTC()
		base := now
		var curMax *time.Time
		_ = pgtx.QueryRow(ctx, `
			SELECT MAX(e.ends_at)
			FROM entitlements e
			LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
			WHERE e.workspace_id = $1
			  AND lower(COALESCE(pv.tier, e.benefits->>'tier', '')) = $2
			  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
			  AND e.ends_at IS NOT NULL
			  AND e.ends_at > now()
		`, wsID, tier).Scan(&curMax)
		if curMax != nil && curMax.After(base) {
			base = *curMax
		}
		exp := base.AddDate(0, 1, 0)
		if strings.EqualFold(it.Period, "year") {
			exp = base.AddDate(1, 0, 0)
		}
		if _, _, _, err := s.assignWorkspacePlanTx(ctx, pgtx, wsID, tier, "extend", &exp, reason, sourceKey, actorStaffID); err != nil {
			return err
		}
		return nil
	}
	return nil
}

// findInvoiceCreditPayerTx 优先按 credit_ledger(invoice_apply) 定位原扣款人，查不到再回退空间 owner。
func findInvoiceCreditPayerTx(ctx context.Context, pgtx pgx.Tx, invID, wsID uuid.UUID) (uuid.UUID, error) {
	var payerID uuid.UUID
	err := pgtx.QueryRow(ctx, `
		SELECT user_id FROM credit_ledger
		WHERE invoice_id = $1 AND kind = 'invoice_apply'
		ORDER BY created_at DESC LIMIT 1
	`, invID).Scan(&payerID)
	if err == nil {
		return payerID, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, err
	}
	err = pgtx.QueryRow(ctx, `
		SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
	`, wsID).Scan(&payerID)
	if err != nil {
		return uuid.Nil, err
	}
	return payerID, nil
}

// HandleActInvoice 处理 POST /api/v1/staff/invoices/{id}/actions。
// waive 仅 super_admin；mark_paid / cancel / resend_email 允许 finance / super_admin。
func (s *Service) HandleActInvoice(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "finance")
	if !ok {
		return
	}
	invID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input invoiceActionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "账单操作参数无效："+err.Error(), nil)
		return
	}
	action := strings.ToLower(strings.TrimSpace(input.Action))
	reason := strings.TrimSpace(input.Reason)
	if action == "waive" && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可豁免（waive）账单。")
		return
	}
	switch action {
	case "waive", "mark_paid", "cancel":
		if reason == "" {
			httpapi.WriteBadRequest(w, r, "请填写操作原因。", map[string]string{"reason": "必填"})
			return
		}
	case "resend_email":
	default:
		httpapi.WriteBadRequest(w, r, "不支持的账单动作，仅支持 waive、mark_paid、cancel 或 resend_email。", nil)
		return
	}

	errInvalidState := errors.New("invoice_invalid_state")
	errProviderRefConflict := errors.New("provider_ref_conflict")
	errRefundEmailUnsupported := errors.New("refund_email_unsupported")
	var finalState, invNo string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 固定锁序：先锁 workspaces，再 FOR UPDATE 锁 invoices，避免与计费回调死锁
		var wsID uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id FROM invoices WHERE id = $1`, invID).Scan(&wsID); err != nil {
			return err
		}
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wsID}}); err != nil {
			return err
		}
		var invType, cur, status, pm, pref, waiveReason, sessRef string
		var amount, creditApplied int64
		var itemsBytes []byte
		var dueAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT workspace_id, invoice_no, invoice_type, currency, status, payment_method, provider_ref,
			       waive_reason, amount_minor, credit_applied_minor, items, due_at, COALESCE(checkout_session_ref, '')
			FROM invoices WHERE id = $1 FOR UPDATE
		`, invID).Scan(&wsID, &invNo, &invType, &cur, &status, &pm, &pref, &waiveReason, &amount, &creditApplied, &itemsBytes, &dueAt, &sessRef); err != nil {
			return err
		}
		items := parseInvoiceItems(itemsBytes)
		summary := summarizeInvoiceItems(items, "账单服务")
		now := time.Now().UTC()
		wsCopy := wsID
		billingURL := s.workspaceURL(r.Context(), pgtx, wsID, "/billing")

		switch action {
		case "waive":
			if status != "unpaid" && status != "overdue" {
				return errInvalidState
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE invoices
				SET status = 'waived', waived_by = $2, waive_reason = $3, paid_at = $4
				WHERE id = $1
			`, invID, p.StaffID, reason, now); err != nil {
				return err
			}
			// S2：免单时若曾预扣客户余额，幂等退回给原扣款人（避免吞掉客户已抵扣金额）
			var waivedReleased int64
			if creditApplied > 0 {
				var alreadyReleased bool
				_ = pgtx.QueryRow(r.Context(), `
					SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'void_release')
				`, invID).Scan(&alreadyReleased)
				if !alreadyReleased {
					payerID, err := findInvoiceCreditPayerTx(r.Context(), pgtx, invID, wsID)
					if err != nil && !errors.Is(err, pgx.ErrNoRows) {
						return err
					}
					if err == nil {
						bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, payerID, &wsID, &invID, cur, creditApplied, "void_release", "账单 "+invNo+" 免单退回预扣余额", "staff", &p.StaffID)
						if err != nil {
							return err
						}
						waivedReleased = creditApplied
						s.enqueueCreditAdjustedMail(r.Context(), pgtx, payerID, &wsID, "inv_waive_release:"+lid.String(), cur, creditApplied, bal, "账单 "+invNo+" 免单退回抵扣余额")
					}
				}
			}
			if sessRef != "" {
				_, _ = pgtx.Exec(r.Context(), `
					UPDATE billing_checkout_sessions SET status = 'expired'
					WHERE session_ref = $1 AND workspace_id = $2 AND status = 'open'
				`, sessRef, wsID)
			}
			if invType == "plan" {
				if err := s.fulfillPlanFromItemsTx(r.Context(), pgtx, wsID, invID, items, &p.StaffID, reason); err != nil && !errors.Is(err, errPlanTierNotFound) {
					return err
				}
			}
			if s.Cipher != nil {
				_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
					WorkspaceID: &wsCopy,
					TemplateKey: "invoice_waived",
					BusinessKey: "invoice_waived:" + invID.String(),
					ActionURL:   billingURL,
					Vars: map[string]string{
						"invoice_no": invNo,
						"summary":    summary,
						"reason":     reason,
					},
				})
			}
			finalState = "waived"
			return writeStaffAudit(r.Context(), pgtx, p, "staff.invoice_waived", "invoice", &invID, logx.RequestIDFromContext(r.Context()), map[string]any{
				"invoice_no":           invNo,
				"workspace_id":         wsID.String(),
				"credit_released":      waivedReleased,
				"reason":               reason,
				"super_admin_override": true,
			})

		case "mark_paid":
			if status != "unpaid" && status != "overdue" {
				return errInvalidState
			}
			newPM := strings.ToLower(strings.TrimSpace(input.PaymentMethod))
			if newPM == "" {
				newPM = "manual"
			}
			newRef := strings.TrimSpace(input.ProviderRef)
			if newRef == "" {
				newRef = pref
			}
			cashPaid := amount - creditApplied
			if cashPaid < 0 {
				cashPaid = 0
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE invoices
				SET status = 'paid', paid_minor = $5, payment_method = $2, provider_ref = $3, paid_at = $4
				WHERE id = $1
			`, invID, newPM, newRef, now, cashPaid); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errProviderRefConflict
				}
				return err
			}
			if sessRef != "" {
				_, _ = pgtx.Exec(r.Context(), `
					UPDATE billing_checkout_sessions
					SET status = 'completed', completed_at = COALESCE(completed_at, now())
					WHERE session_ref = $1 AND workspace_id = $2
				`, sessRef, wsID)
			}
			expLabel := "已入账生效"
			if invType == "plan" {
				if err := s.fulfillPlanFromItemsTx(r.Context(), pgtx, wsID, invID, items, &p.StaffID, reason); err != nil && !errors.Is(err, errPlanTierNotFound) {
					return err
				}
				var curMax *time.Time
				_ = pgtx.QueryRow(r.Context(), `SELECT MAX(ends_at) FROM entitlements WHERE workspace_id = $1 AND ends_at IS NOT NULL`, wsID).Scan(&curMax)
				if curMax != nil {
					expLabel = curMax.UTC().Format("2006-01-02 15:04 UTC")
				}
			} else if invType == "topup" {
				var alreadyTopped bool
				_ = pgtx.QueryRow(r.Context(), `
					SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'topup')
				`, invID).Scan(&alreadyTopped)
				if !alreadyTopped {
					var ownerID uuid.UUID
					if err := pgtx.QueryRow(r.Context(), `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, wsID).Scan(&ownerID); err == nil {
						bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, ownerID, &wsID, &invID, cur, amount, "topup", "账单 "+invNo+" 入账充值", "staff", &p.StaffID)
						if err != nil {
							return err
						}
						s.enqueueCreditAdjustedMail(r.Context(), pgtx, ownerID, &wsID, "topup_paid_credit:"+lid.String(), cur, amount, bal, "账单 "+invNo+" 充值已到账")
					}
				}
			}
			if s.Cipher != nil {
				_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
					WorkspaceID: &wsCopy,
					TemplateKey: "paid",
					BusinessKey: "staff_mark_paid:" + invID.String(),
					ActionURL:   billingURL,
					Vars: map[string]string{
						"amount":  formatCurrencyMinor(cur, amount),
						"expires": expLabel,
						"ref":     invNo,
					},
				})
			}
			finalState = "paid"
			return writeStaffAudit(r.Context(), pgtx, p, "staff.invoice_mark_paid", "invoice", &invID, logx.RequestIDFromContext(r.Context()), map[string]any{
				"invoice_no":     invNo,
				"workspace_id":   wsID.String(),
				"payment_method": newPM,
				"provider_ref":   newRef,
				"reason":         reason,
			})

		case "cancel":
			if status != "unpaid" && status != "overdue" {
				return errInvalidState
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE invoices SET status = 'cancelled', cancelled_at = $2 WHERE id = $1
			`, invID, now); err != nil {
				return err
			}
			if sessRef != "" {
				_, _ = pgtx.Exec(r.Context(), `
					UPDATE billing_checkout_sessions SET status = 'expired'
					WHERE session_ref = $1 AND workspace_id = $2 AND status = 'open'
				`, sessRef, wsID)
			}
			var releasedAmt int64
			if creditApplied > 0 {
				var alreadyReleased bool
				_ = pgtx.QueryRow(r.Context(), `
					SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'void_release')
				`, invID).Scan(&alreadyReleased)
				if !alreadyReleased {
					payerID, err := findInvoiceCreditPayerTx(r.Context(), pgtx, invID, wsID)
					if err != nil && !errors.Is(err, pgx.ErrNoRows) {
						return err
					}
					if err == nil {
						bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, payerID, &wsID, &invID, cur, creditApplied, "void_release", "账单 "+invNo+" 作废退回预扣余额", "staff", &p.StaffID)
						if err != nil {
							return err
						}
						releasedAmt = creditApplied
						s.enqueueCreditAdjustedMail(r.Context(), pgtx, payerID, &wsID, "inv_cancel_release:"+lid.String(), cur, creditApplied, bal, "账单 "+invNo+" 作废退回抵扣余额")
					}
				}
			}
			if s.Cipher != nil {
				_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
					WorkspaceID: &wsCopy,
					TemplateKey: "invoice_cancelled",
					BusinessKey: "staff_inv_cancelled:" + invID.String(),
					ActionURL:   billingURL,
					Vars: map[string]string{
						"invoice_no": invNo,
						"reason":     reason,
					},
				})
			}
			finalState = "cancelled"
			return writeStaffAudit(r.Context(), pgtx, p, "staff.invoice_cancelled", "invoice", &invID, logx.RequestIDFromContext(r.Context()), map[string]any{
				"invoice_no":      invNo,
				"workspace_id":    wsID.String(),
				"credit_released": releasedAmt,
				"reason":          reason,
			})

		case "resend_email":
			dueLabel := "请尽快处理"
			if dueAt != nil {
				dueLabel = dueAt.UTC().Format("2006-01-02 15:04 UTC")
			}
			if s.Cipher != nil {
				bizKey := fmt.Sprintf("staff_inv_resend:%s:%s", invID.String(), id.NewV7().String())
				var tplKey string
				var vars map[string]string
				payable := amount - creditApplied
				if payable < 0 {
					payable = 0
				}
				switch status {
				case "overdue":
					tplKey = "invoice_overdue"
					vars = map[string]string{"invoice_no": invNo, "amount": formatCurrencyMinor(cur, payable), "due_date": dueLabel}
				case "paid":
					tplKey = "paid"
					vars = map[string]string{"amount": formatCurrencyMinor(cur, amount), "expires": "详见控制台账单", "ref": invNo}
				case "refunded", "partially_refunded":
					var origRefundAmt int64
					_ = pgtx.QueryRow(r.Context(), `
						SELECT COALESCE(SUM(amount_minor), 0)
						FROM refunds
						WHERE invoice_id = $1 AND status = 'succeeded' AND COALESCE(destination, 'original') = 'original'
					`, invID).Scan(&origRefundAmt)
					if origRefundAmt <= 0 {
						return errRefundEmailUnsupported
					}
					tplKey = "refunded"
					vars = map[string]string{"amount": formatCurrencyMinor(cur, origRefundAmt), "ref": invNo}
				case "waived":
					tplKey = "invoice_waived"
					vars = map[string]string{"invoice_no": invNo, "summary": summary, "reason": nonEmptyStr(waiveReason, "管理员豁免")}
				case "cancelled":
					tplKey = "invoice_cancelled"
					vars = map[string]string{"invoice_no": invNo, "reason": nonEmptyStr(reason, "账单已作废")}
				default:
					tplKey = "invoice_created"
					vars = map[string]string{"invoice_no": invNo, "summary": summary, "amount": formatCurrencyMinor(cur, payable), "due_date": dueLabel}
				}
				_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
					WorkspaceID: &wsCopy,
					TemplateKey: tplKey,
					BusinessKey: bizKey,
					ActionURL:   billingURL,
					Vars:        vars,
				})
			} else if status == "refunded" || status == "partially_refunded" {
				return errRefundEmailUnsupported
			}
			finalState = status
			return writeStaffAudit(r.Context(), pgtx, p, "staff.invoice_resend_email", "invoice", &invID, logx.RequestIDFromContext(r.Context()), map[string]any{
				"invoice_no":   invNo,
				"workspace_id": wsID.String(),
				"status":       status,
				"reason":       reason,
			})
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errProviderRefConflict) {
			httpapi.WriteConflict(w, r, "provider_ref_conflict", "支付流水号冲突", "该支付参考号（provider_ref）已被其他账单占用，请核对后重试。")
			return
		}
		if errors.Is(txErr, errRefundEmailUnsupported) {
			httpapi.WriteConflict(w, r, "invoice_refund_email_unsupported", "不支持重发原路退款邮件", "已退款且无原路退回流水的账单不支持重发催付或原路退款邮件。")
			return
		}
		if errors.Is(txErr, errInvalidState) {
			httpapi.WriteConflict(w, r, "invoice_invalid_state", "当前账单状态不支持此操作", "仅待支付或已逾期账单允许豁免、标记已付或作废。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"invoice_no": invNo,
		"state":      finalState,
		"status":     finalState,
		"reason":     "账单操作已完成。",
	})
}
