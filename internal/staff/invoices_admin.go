package staff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
)

// invoiceLineItem 表示后台账单明细行，反序列化时兼容 billing.InvoiceItem 的 qty/unit_minor/tier 字段。
type invoiceLineItem struct {
	Description    string `json:"description"`
	Quantity       int64  `json:"quantity"`
	UnitPriceMinor int64  `json:"unit_price_minor"`
	AmountMinor    int64  `json:"amount_minor"`
	PlanTier       string `json:"plan_tier,omitempty"`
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
		SELECT id, invoice_id, amount_minor, COALESCE(provider_ref,''), reason, status, created_at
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
		var pref, reason, st string
		var ts time.Time
		if rows.Scan(&rid, &invID, &amt, &pref, &reason, &st, &ts) == nil {
			res[invID] = append(res[invID], map[string]any{
				"id":           rid.String(),
				"amount_minor": amt,
				"provider_ref": pref,
				"reason":       reason,
				"status":       st,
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
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(i.invoice_no) LIKE %s OR LOWER(i.provider_ref) LIKE %s OR LOWER(w.slug) LIKE %s OR LOWER(w.name) LIKE %s OR LOWER(COALESCE(ue.address,'')) LIKE %s)", ph, ph, ph, ph, ph))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit)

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
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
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
		amt := raw.AmountMinor
		unit := raw.UnitPriceMinor
		if amt == 0 && unit > 0 {
			amt = unit * qty
		}
		if unit == 0 && amt > 0 {
			unit = amt / qty
		}
		if amt <= 0 {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("第 %d 项明细金额必须大于 0。", i+1), nil)
			return
		}
		subtotal += amt
		cleanItems = append(cleanItems, invoiceLineItem{
			Description:    desc,
			Quantity:       qty,
			UnitPriceMinor: unit,
			AmountMinor:    amt,
			PlanTier:       strings.ToLower(strings.TrimSpace(raw.PlanTier)),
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
	itemsBytes, _ := json.Marshal(cleanItems)

	invID := id.NewV7()
	var invNo, wsSlug, wsName string
	providerRef := "manual_" + invID.String()

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := pgtx.QueryRow(r.Context(), `SELECT slug, name FROM workspaces WHERE id = $1`, wsID).Scan(&wsSlug, &wsName); err != nil {
			return err
		}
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

func (s *Service) fulfillPlanFromItemsTx(ctx context.Context, pgtx pgx.Tx, wsID uuid.UUID, items []invoiceLineItem, sourceKey string, actorStaffID *uuid.UUID, reason string) error {
	for _, it := range items {
		tier := strings.ToLower(strings.TrimSpace(it.PlanTier))
		if tier == "" {
			continue
		}
		var base time.Time
		now := time.Now().UTC()
		base = now
		var curMax *time.Time
		_ = pgtx.QueryRow(ctx, `
			SELECT MAX(ends_at) FROM entitlements
			WHERE workspace_id = $1 AND ends_at IS NOT NULL AND ends_at > now()
		`, wsID).Scan(&curMax)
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
	var finalState, invNo string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var wsID uuid.UUID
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
			// S2：免单时若曾预扣客户余额，幂等退回（避免吞掉客户已抵扣金额）
			var waivedReleased int64
			if creditApplied > 0 {
				var alreadyReleased bool
				_ = pgtx.QueryRow(r.Context(), `
					SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'void_release')
				`, invID).Scan(&alreadyReleased)
				if !alreadyReleased {
					var ownerID uuid.UUID
					if err := pgtx.QueryRow(r.Context(), `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, wsID).Scan(&ownerID); err == nil {
						bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, ownerID, &wsID, &invID, cur, creditApplied, "void_release", "账单 "+invNo+" 免单退回预扣余额", "staff", &p.StaffID)
						if err != nil {
							return err
						}
						waivedReleased = creditApplied
						s.enqueueCreditAdjustedMail(r.Context(), pgtx, ownerID, &wsID, "inv_waive_release:"+lid.String(), cur, creditApplied, bal, "账单 "+invNo+" 免单退回抵扣余额")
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
				if err := s.fulfillPlanFromItemsTx(r.Context(), pgtx, wsID, items, "invoice_waive:"+invID.String(), &p.StaffID, reason); err != nil && !errors.Is(err, errPlanTierNotFound) {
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
				if err := s.fulfillPlanFromItemsTx(r.Context(), pgtx, wsID, items, "invoice_mark_paid:"+invID.String(), &p.StaffID, reason); err != nil && !errors.Is(err, errPlanTierNotFound) {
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
					var ownerID uuid.UUID
					if err := pgtx.QueryRow(r.Context(), `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, wsID).Scan(&ownerID); err == nil {
						bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, ownerID, &wsID, &invID, cur, creditApplied, "void_release", "账单 "+invNo+" 作废退回预扣余额", "staff", &p.StaffID)
						if err != nil {
							return err
						}
						releasedAmt = creditApplied
						s.enqueueCreditAdjustedMail(r.Context(), pgtx, ownerID, &wsID, "inv_cancel_release:"+lid.String(), cur, creditApplied, bal, "账单 "+invNo+" 作废退回抵扣余额")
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
				switch status {
				case "overdue":
					tplKey = "invoice_overdue"
					vars = map[string]string{"invoice_no": invNo, "amount": formatCurrencyMinor(cur, amount), "due_date": dueLabel}
				case "paid", "partially_refunded":
					tplKey = "paid"
					vars = map[string]string{"amount": formatCurrencyMinor(cur, amount), "expires": "详见控制台账单", "ref": invNo}
				case "waived":
					tplKey = "invoice_waived"
					vars = map[string]string{"invoice_no": invNo, "summary": summary, "reason": nonEmptyStr(waiveReason, "管理员豁免")}
				case "cancelled":
					tplKey = "invoice_cancelled"
					vars = map[string]string{"invoice_no": invNo, "reason": nonEmptyStr(reason, "账单已作废")}
				default:
					tplKey = "invoice_created"
					vars = map[string]string{"invoice_no": invNo, "summary": summary, "amount": formatCurrencyMinor(cur, amount), "due_date": dueLabel}
				}
				_, _ = messaging.EnqueueWorkspaceOwnerMail(r.Context(), pgtx, s.Cipher, wsID, messaging.MailRequest{
					WorkspaceID: &wsCopy,
					TemplateKey: tplKey,
					BusinessKey: bizKey,
					ActionURL:   billingURL,
					Vars:        vars,
				})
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
