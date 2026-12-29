package staff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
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

var (
	errInsufficientCredit = errors.New("insufficient_credit")
	errPlanTierNotFound   = errors.New("plan_tier_not_found")
)

func formatCurrencyMinor(currency string, minor int64) string {
	cur := strings.ToUpper(strings.TrimSpace(currency))
	switch cur {
	case "CNY":
		return fmt.Sprintf("¥%.2f", float64(minor)/100.0)
	case "USD":
		return fmt.Sprintf("$%.2f", float64(minor)/100.0)
	default:
		if cur == "" {
			cur = "USD"
		}
		return fmt.Sprintf("%s %.2f", cur, float64(minor)/100.0)
	}
}

func formatSignedCurrencyMinor(currency string, delta int64) string {
	if delta >= 0 {
		return "+" + formatCurrencyMinor(currency, delta)
	}
	return "-" + formatCurrencyMinor(currency, -delta)
}

func planDisplayNameZH(tier string) string {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "free":
		return "免费版"
	case "lite":
		return "轻量版"
	case "pro":
		return "专业版"
	case "business":
		return "商业版"
	case "enterprise":
		return "企业版"
	default:
		return tier
	}
}

// adjustUserCreditTx 在事务内原子调整用户指定币种余额并写入不可变 credit_ledger（FOR UPDATE 防并发负余额）。
func adjustUserCreditTx(
	ctx context.Context,
	pgtx pgx.Tx,
	userID uuid.UUID,
	wsID *uuid.UUID,
	invID *uuid.UUID,
	currency string,
	deltaMinor int64,
	kind string,
	reason string,
	actorKind string,
	actorID *uuid.UUID,
) (newBalance int64, ledgerID uuid.UUID, err error) {
	cur := strings.ToUpper(strings.TrimSpace(currency))
	if cur != "CNY" && cur != "USD" {
		return 0, uuid.Nil, errors.New("invalid_currency")
	}
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO credit_accounts (user_id, currency, balance_minor, updated_at)
		VALUES ($1, $2, 0, now())
		ON CONFLICT (user_id, currency) DO NOTHING
	`, userID, cur); err != nil {
		return 0, uuid.Nil, err
	}
	var current int64
	if err := pgtx.QueryRow(ctx, `
		SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2 FOR UPDATE
	`, userID, cur).Scan(&current); err != nil {
		return 0, uuid.Nil, err
	}
	next := current + deltaMinor
	if next < 0 {
		return current, uuid.Nil, errInsufficientCredit
	}
	if _, err := pgtx.Exec(ctx, `
		UPDATE credit_accounts SET balance_minor = $3, updated_at = now()
		WHERE user_id = $1 AND currency = $2
	`, userID, cur, next); err != nil {
		return 0, uuid.Nil, err
	}
	ledgerID = id.NewV7()
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO credit_ledger (
			id, user_id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor,
			kind, reason, actor_kind, actor_id, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
	`, ledgerID, userID, wsID, invID, cur, deltaMinor, next, kind, reason, actorKind, actorID); err != nil {
		return 0, uuid.Nil, err
	}
	return next, ledgerID, nil
}

func (s *Service) enqueueCreditAdjustedMail(ctx context.Context, q messaging.QueryExecer, userID uuid.UUID, wsID *uuid.UUID, bizKey, currency string, deltaMinor, newBalance int64, reason string) {
	if s.Cipher == nil {
		return
	}
	actionURL := s.appURL("/account/profile")
	if wsID != nil {
		actionURL = s.workspaceURL(ctx, q, *wsID, "/billing")
	}
	_, _ = messaging.EnqueueUserMail(ctx, q, s.Cipher, userID, messaging.MailRequest{
		WorkspaceID: wsID,
		TemplateKey: "credit_adjusted",
		BusinessKey: bizKey,
		ActionURL:   actionURL,
		Vars: map[string]string{
			"change":  formatSignedCurrencyMinor(currency, deltaMinor),
			"balance": formatCurrencyMinor(currency, newBalance),
			"reason":  nonEmptyStr(strings.TrimSpace(reason), "账号余额调整"),
		},
	})
}

// HandleGetUserProfile 处理 GET /api/v1/staff/users/{id}/profile（support / security / finance / super_admin）。
func (s *Service) HandleGetUserProfile(w http.ResponseWriter, r *http.Request) {
	p, ok := requireAnyRole(w, r, "support", "security", "finance")
	if !ok {
		return
	}
	uid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	ctx := r.Context()

	var displayName, state, tz, email string
	var authEpoch int
	var createdAt time.Time
	var closedAt *time.Time
	if err := s.Pool.QueryRow(ctx, `
		SELECT u.display_name, u.state, u.time_zone, u.auth_epoch, u.created_at, u.closed_at,
		       COALESCE((
		           SELECT address FROM user_emails
		           WHERE user_id = u.id
		           ORDER BY is_primary DESC, (retired_at IS NULL) DESC, verified_at DESC NULLS LAST, id DESC
		           LIMIT 1
		       ), '')
		FROM users u
		WHERE u.id = $1
	`, uid).Scan(&displayName, &state, &tz, &authEpoch, &createdAt, &closedAt, &email); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	userMap := map[string]any{
		"id":           uid.String(),
		"display_name": displayName,
		"state":        state,
		"time_zone":    tz,
		"auth_epoch":   authEpoch,
		"email_masked": maskEmailShort(email),
		"created_at":   createdAt.UTC().Format(time.RFC3339),
	}
	if p.Role == "super_admin" && email != "" {
		userMap["email"] = email
	}
	if closedAt != nil {
		userMap["closed_at"] = closedAt.UTC().Format(time.RFC3339)
	}

	// 名下全部工作区及核心资源用量
	wsRows, err := s.Pool.Query(ctx, `
		SELECT w.id, w.name, w.slug, (w.personal_for IS NOT NULL) AS is_personal,
		       m.role, w.region, w.state, pv.tier, w.created_at,
		       (
		           SELECT MAX(e.ends_at) FROM entitlements e
		           WHERE e.workspace_id = w.id AND e.ends_at IS NOT NULL AND e.ends_at > now()
		       ) AS plan_expires_at,
		       (SELECT COUNT(*) FROM resources r WHERE r.workspace_id = w.id AND r.deleted_at IS NULL) AS resources_count,
		       (SELECT COUNT(*) FROM resources r WHERE r.workspace_id = w.id AND r.deleted_at IS NULL AND r.state = 'active') AS active_links,
		       (SELECT COUNT(*) FROM files f WHERE f.workspace_id = w.id AND f.deleted_at IS NULL) AS files_count,
		       (SELECT COUNT(*) FROM resources r WHERE r.workspace_id = w.id AND r.deleted_at IS NULL AND r.kind = 'bio') AS bio_count,
		       (SELECT COUNT(*) FROM domains d WHERE d.workspace_id = w.id AND d.state <> 'released') AS domains_count,
		       COALESCE((SELECT SUM(f.size_bytes) FROM files f WHERE f.workspace_id = w.id AND f.deleted_at IS NULL), 0) AS storage_bytes,
		       (SELECT COUNT(*) FROM members mm WHERE mm.workspace_id = w.id) AS members_count
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE m.user_id = $1
		ORDER BY (w.personal_for IS NOT NULL) DESC, w.created_at DESC
	`, uid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer wsRows.Close()

	workspacesList := make([]map[string]any, 0)
	ownerWSIDs := make([]uuid.UUID, 0)
	for wsRows.Next() {
		var wid uuid.UUID
		var wName, wSlug, mRole, wRegion, wState, tier string
		var isPersonal bool
		var wCreatedAt time.Time
		var planExpires *time.Time
		var resCnt, activeLinks, filesCnt, bioCnt, domCnt, storageBytes, membersCnt int64
		if wsRows.Scan(&wid, &wName, &wSlug, &isPersonal, &mRole, &wRegion, &wState, &tier, &wCreatedAt, &planExpires,
			&resCnt, &activeLinks, &filesCnt, &bioCnt, &domCnt, &storageBytes, &membersCnt) == nil {
			if mRole == "owner" {
				ownerWSIDs = append(ownerWSIDs, wid)
			}
			item := map[string]any{
				"id":          wid.String(),
				"name":        wName,
				"slug":        wSlug,
				"is_personal": isPersonal,
				"role":        mRole,
				"region":      wRegion,
				"state":       wState,
				"plan_tier":   tier,
				"created_at":  wCreatedAt.UTC().Format(time.RFC3339),
				"usage": map[string]int64{
					"resources_count": resCnt,
					"active_links":    activeLinks,
					"files_count":     filesCnt,
					"bio_count":       bioCnt,
					"domains_count":   domCnt,
					"storage_bytes":   storageBytes,
					"members_count":   membersCnt,
				},
			}
			if planExpires != nil {
				item["plan_expires_at"] = planExpires.UTC().Format(time.RFC3339)
			}
			workspacesList = append(workspacesList, item)
		}
	}

	// CNY / USD 双币种余额
	credits := map[string]map[string]any{
		"CNY": {"currency": "CNY", "balance_minor": int64(0), "updated_at": nil},
		"USD": {"currency": "USD", "balance_minor": int64(0), "updated_at": nil},
	}
	creditBalances := map[string]int64{
		"CNY": 0,
		"USD": 0,
	}
	if credRows, err := s.Pool.Query(ctx, `SELECT currency, balance_minor, updated_at FROM credit_accounts WHERE user_id = $1`, uid); err == nil {
		defer credRows.Close()
		for credRows.Next() {
			var cur string
			var bal int64
			var upd time.Time
			if credRows.Scan(&cur, &bal, &upd) == nil {
				cur = strings.ToUpper(strings.TrimSpace(cur))
				credits[cur] = map[string]any{
					"currency":      cur,
					"balance_minor": bal,
					"updated_at":    upd.UTC().Format(time.RFC3339),
				}
				creditBalances[cur] = bal
			}
		}
	}

	// 近 30 条余额流水
	creditLedger := make([]map[string]any, 0)
	if ledRows, err := s.Pool.Query(ctx, `
		SELECT id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor, kind, reason, actor_kind, actor_id, created_at
		FROM credit_ledger
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT 30
	`, uid); err == nil {
		defer ledRows.Close()
		for ledRows.Next() {
			var lid uuid.UUID
			var wsID, invID, actorID *uuid.UUID
			var cur, kind, reason, actorKind string
			var delta, after int64
			var ts time.Time
			if ledRows.Scan(&lid, &wsID, &invID, &cur, &delta, &after, &kind, &reason, &actorKind, &actorID, &ts) == nil {
				row := map[string]any{
					"id":                  lid.String(),
					"currency":            strings.TrimSpace(cur),
					"delta_minor":         delta,
					"balance_after_minor": after,
					"kind":                kind,
					"reason":              reason,
					"actor_kind":          actorKind,
					"created_at":          ts.UTC().Format(time.RFC3339),
				}
				if wsID != nil {
					row["workspace_id"] = wsID.String()
				}
				if invID != nil {
					row["invoice_id"] = invID.String()
				}
				if actorID != nil {
					row["actor_id"] = actorID.String()
				}
				creditLedger = append(creditLedger, row)
			}
		}
	}

	// 仅统计当前用户作为 owner 的工作空间账单 + 现金累计实付（排除纯余额消费防与 topup 双倍计入）+ 待付账单数
	recentInvoices := make([]map[string]any, 0)
	var totalPaidCNY, totalPaidUSD, unpaidCount int64
	if len(ownerWSIDs) > 0 {
		_ = s.Pool.QueryRow(ctx, `
			SELECT
				COALESCE(SUM(CASE WHEN UPPER(TRIM(i.currency)) = 'CNY' AND i.status IN ('paid','partially_refunded','refunded')
					THEN GREATEST(
						CASE
							WHEN i.credit_applied_minor > 0 AND i.paid_minor = 0 THEN 0
							WHEN i.paid_minor > 0 THEN i.paid_minor
							ELSE i.amount_minor
						END - COALESCE(rf.total_rf, 0), 0)
					ELSE 0 END), 0),
				COALESCE(SUM(CASE WHEN UPPER(TRIM(i.currency)) = 'USD' AND i.status IN ('paid','partially_refunded','refunded')
					THEN GREATEST(
						CASE
							WHEN i.credit_applied_minor > 0 AND i.paid_minor = 0 THEN 0
							WHEN i.paid_minor > 0 THEN i.paid_minor
							ELSE i.amount_minor
						END - COALESCE(rf.total_rf, 0), 0)
					ELSE 0 END), 0),
				COUNT(*) FILTER (WHERE i.status IN ('unpaid','overdue'))
			FROM invoices i
			LEFT JOIN (
				SELECT invoice_id, SUM(amount_minor) AS total_rf
				FROM refunds WHERE status = 'succeeded'
				GROUP BY invoice_id
			) rf ON rf.invoice_id = i.id
			WHERE i.workspace_id = ANY($1)
		`, ownerWSIDs).Scan(&totalPaidCNY, &totalPaidUSD, &unpaidCount)

		if invRows, err := s.Pool.Query(ctx, `
			SELECT i.id, i.invoice_no, i.invoice_type, i.workspace_id, w.slug, w.name,
			       i.items, i.amount_minor, i.paid_minor, i.credit_applied_minor, i.currency, i.status,
			       i.payment_method, i.provider_ref, i.due_at, i.paid_at, i.created_at,
			       COALESCE((SELECT SUM(rf.amount_minor) FROM refunds rf WHERE rf.invoice_id = i.id AND rf.status = 'succeeded'), 0)
			FROM invoices i
			JOIN workspaces w ON w.id = i.workspace_id
			WHERE i.workspace_id = ANY($1)
			ORDER BY i.created_at DESC, i.id DESC
			LIMIT 30
		`, ownerWSIDs); err == nil {
			defer invRows.Close()
			for invRows.Next() {
				var invID, wid uuid.UUID
				var invNo, invType, wsSlug, wsName, cur, status, pm, pref string
				var itemsBytes []byte
				var amt, paidMinor, creditApplied, refunded int64
				var dueAt, paidAt *time.Time
				var ts time.Time
				if invRows.Scan(&invID, &invNo, &invType, &wid, &wsSlug, &wsName, &itemsBytes, &amt, &paidMinor, &creditApplied, &cur, &status, &pm, &pref, &dueAt, &paidAt, &ts, &refunded) == nil {
					summary := summarizeInvoiceItems(parseInvoiceItems(itemsBytes), "账单服务")
					it := map[string]any{
						"id":                   invID.String(),
						"invoice_no":           invNo,
						"invoice_type":         invType,
						"summary":              summary,
						"workspace_id":         wid.String(),
						"workspace_slug":       wsSlug,
						"workspace_name":       wsName,
						"amount_minor":         amt,
						"paid_minor":           paidMinor,
						"credit_applied_minor": creditApplied,
						"refunded_minor":       refunded,
						"currency":             strings.ToUpper(strings.TrimSpace(cur)),
						"status":               status,
						"state":                status,
						"payment_method":       pm,
						"provider_ref":         pref,
						"created_at":           ts.UTC().Format(time.RFC3339),
					}
					if dueAt != nil {
						it["due_at"] = dueAt.UTC().Format(time.RFC3339)
					}
					if paidAt != nil {
						it["paid_at"] = paidAt.UTC().Format(time.RFC3339)
					}
					recentInvoices = append(recentInvoices, it)
				}
			}
		}
	}

	var openTicketsCount int64
	_ = s.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM tickets WHERE user_id = $1 AND status NOT IN ('resolved', 'closed')
	`, uid).Scan(&openTicketsCount)

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"user":            userMap,
		"workspaces":      workspacesList,
		"credits":         credits,
		"credit_balances": creditBalances,
		"credit_ledger":   creditLedger,
		"recent_invoices": recentInvoices,
		"invoices":        recentInvoices,
		"stats": map[string]any{
			"total_paid_cny_minor": totalPaidCNY,
			"total_paid_usd_minor": totalPaidUSD,
			"unpaid_invoices":      unpaidCount,
			"open_tickets":         openTicketsCount,
		},
		"total_paid_cny_minor":   totalPaidCNY,
		"total_paid_usd_minor":   totalPaidUSD,
		"total_paid_by_currency": map[string]int64{"CNY": totalPaidCNY, "USD": totalPaidUSD},
		"unpaid_invoices_count":  unpaidCount,
		"open_tickets_count":     openTicketsCount,
	})
}

type adjustUserCreditInput struct {
	Currency   string `json:"currency"`
	DeltaMinor int64  `json:"delta_minor"`
	Reason     string `json:"reason"`
}

// HandleAdjustUserCredit 处理 POST /api/v1/staff/users/{id}/credits（仅 super_admin）。
func (s *Service) HandleAdjustUserCredit(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	uid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input adjustUserCreditInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "余额调整参数无效："+err.Error(), nil)
		return
	}
	cur := strings.ToUpper(strings.TrimSpace(input.Currency))
	if cur != "CNY" && cur != "USD" {
		httpapi.WriteBadRequest(w, r, "币种（currency）仅支持 CNY 或 USD。", map[string]string{"currency": "币种无效"})
		return
	}
	if input.DeltaMinor == 0 {
		httpapi.WriteBadRequest(w, r, "调整金额（delta_minor）不能为 0。", map[string]string{"delta_minor": "不能为 0"})
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写余额调整原因。", map[string]string{"reason": "必填"})
		return
	}
	kind := "admin_add"
	if input.DeltaMinor < 0 {
		kind = "admin_deduct"
	}

	var newBalance int64
	var ledgerID uuid.UUID
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var exists bool
		if err := pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)`, uid).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return pgx.ErrNoRows
		}
		bal, lid, err := adjustUserCreditTx(r.Context(), pgtx, uid, nil, nil, cur, input.DeltaMinor, kind, reason, "staff", &p.StaffID)
		if err != nil {
			return err
		}
		newBalance = bal
		ledgerID = lid
		s.enqueueCreditAdjustedMail(r.Context(), pgtx, uid, nil, "staff_credit_adj:"+lid.String(), cur, input.DeltaMinor, newBalance, reason)
		return writeStaffAudit(r.Context(), pgtx, p, "staff.credit_adjusted", "user", &uid, logx.RequestIDFromContext(r.Context()), map[string]any{
			"currency":             cur,
			"delta_minor":          input.DeltaMinor,
			"balance_after_minor":  newBalance,
			"kind":                 kind,
			"reason":               reason,
			"ledger_id":            lid.String(),
			"super_admin_override": true,
		})
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errInsufficientCredit) {
			httpapi.WriteConflict(w, r, "insufficient_credit", "余额不足", "扣减后账号余额不能为负数。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"user_id":       uid.String(),
		"currency":      cur,
		"delta_minor":   input.DeltaMinor,
		"balance_minor": newBalance,
		"kind":          kind,
		"ledger_id":     ledgerID.String(),
		"reason":        reason,
	})
}

type assignWorkspacePlanInput struct {
	PlanTier  string  `json:"plan_tier"`
	Mode      string  `json:"mode"`
	ExpiresAt *string `json:"expires_at,omitempty"`
	Reason    string  `json:"reason"`
}

func parseFlexibleExpiresAt(raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, errors.New("empty_expires_at")
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC(), nil
	}
	if t, err := time.Parse("2006-01-02", s); err == nil {
		return t.UTC().Add(23*time.Hour + 59*time.Minute + 59*time.Second), nil
	}
	return time.Time{}, errors.New("invalid_expires_at")
}

// assignWorkspacePlanTx 在事务内开通/调整/续期工作空间套餐，写入 entitlements 并更新 workspaces.plan_id。
func (s *Service) assignWorkspacePlanTx(
	ctx context.Context,
	pgtx pgx.Tx,
	wsID uuid.UUID,
	tier string,
	mode string,
	expiresAt *time.Time,
	reason string,
	sourceKey string,
	actorStaffID *uuid.UUID,
) (wsName string, finalTier string, finalEndsAt *time.Time, err error) {
	tier = strings.ToLower(strings.TrimSpace(tier))
	mode = strings.ToLower(strings.TrimSpace(mode))
	if mode == "" {
		mode = "set"
	}
	var curPlanID uuid.UUID
	if err := pgtx.QueryRow(ctx, `SELECT name, plan_id FROM workspaces WHERE id = $1 FOR UPDATE`, wsID).Scan(&wsName, &curPlanID); err != nil {
		return "", "", nil, err
	}
	var planID uuid.UUID
	if err := pgtx.QueryRow(ctx, `
		SELECT id FROM plan_versions WHERE tier = $1 ORDER BY revision DESC LIMIT 1
	`, tier).Scan(&planID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", nil, errPlanTierNotFound
		}
		return "", "", nil, err
	}
	now := time.Now().UTC()

	// 计算目标到期时间（grant 与 extend 均在同 tier 现有有效权益到期日基础上顺延）
	var endsAt *time.Time
	switch {
	case tier == "free" && expiresAt == nil:
		endsAt = &now
	case expiresAt != nil:
		e := expiresAt.UTC()
		endsAt = &e
	case mode == "extend" || mode == "grant":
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
		e := base.AddDate(0, 1, 0)
		endsAt = &e
	default:
		e := now.AddDate(0, 1, 0)
		endsAt = &e
	}

	if mode == "set" || mode == "replace" || tier == "free" {
		_, _ = pgtx.Exec(ctx, `
			UPDATE entitlements SET ends_at = now()
			WHERE workspace_id = $1 AND (ends_at IS NULL OR ends_at > now())
		`, wsID)
	}

	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wsID, planID); err != nil {
		return "", "", nil, err
	}

	if tier != "free" {
		if sourceKey == "" {
			sourceKey = "admin_assign:" + id.NewV7().String()
		}
		benefits := map[string]any{
			"tier":        tier,
			"plan_id":     planID.String(),
			"mode":        "prepaid",
			"assign_mode": mode,
			"reason":      reason,
		}
		if actorStaffID != nil {
			benefits["assigned_by"] = actorStaffID.String()
		}
		benBytes, _ := json.Marshal(benefits)
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO entitlements (id, workspace_id, source_key, benefits, starts_at, ends_at)
			VALUES ($1, $2, $3, $4, now(), $5)
		`, id.NewV7(), wsID, sourceKey, benBytes, endsAt); err != nil {
			return "", "", nil, err
		}
	}

	if s.Cipher != nil {
		expLabel := "长期有效"
		if tier == "free" {
			expLabel = "立即生效（免费版）"
		} else if endsAt != nil {
			expLabel = endsAt.UTC().Format("2006-01-02 15:04 UTC")
		}
		wsCopy := wsID
		_, _ = messaging.EnqueueWorkspaceOwnerMail(ctx, pgtx, s.Cipher, wsID, messaging.MailRequest{
			WorkspaceID: &wsCopy,
			TemplateKey: "plan_assigned",
			BusinessKey: "plan_assigned:" + sourceKey,
			ActionURL:   s.workspaceURL(ctx, pgtx, wsID, "/billing"),
			Vars: map[string]string{
				"space":   wsName,
				"plan":    planDisplayNameZH(tier),
				"expires": expLabel,
			},
		})
	}
	return wsName, tier, endsAt, nil
}

// HandleAssignWorkspacePlan 处理 POST /api/v1/staff/workspaces/{id}/assign-plan（仅 super_admin）。
func (s *Service) HandleAssignWorkspacePlan(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	wsID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input assignWorkspacePlanInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "套餐指派参数无效："+err.Error(), nil)
		return
	}
	tier := strings.ToLower(strings.TrimSpace(input.PlanTier))
	if tier == "" {
		httpapi.WriteBadRequest(w, r, "请提供目标套餐档位（plan_tier）。", map[string]string{"plan_tier": "必填"})
		return
	}
	mode := strings.ToLower(strings.TrimSpace(input.Mode))
	if mode == "" {
		mode = "set"
	}
	switch mode {
	case "set", "extend", "replace", "grant":
	default:
		httpapi.WriteBadRequest(w, r, "操作模式（mode）仅支持 set、extend、replace 或 grant。", map[string]string{"mode": "模式无效"})
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写开通或调整套餐原因。", map[string]string{"reason": "必填"})
		return
	}
	var expTime *time.Time
	if input.ExpiresAt != nil && strings.TrimSpace(*input.ExpiresAt) != "" {
		t, err := parseFlexibleExpiresAt(*input.ExpiresAt)
		if err != nil {
			httpapi.WriteBadRequest(w, r, "到期时间（expires_at）格式无效，请使用 RFC3339 或 YYYY-MM-DD。", map[string]string{"expires_at": "格式无效"})
			return
		}
		expTime = &t
	}
	sourceKey := "admin_assign:" + id.NewV7().String()
	var wsName, finalTier string
	var finalEndsAt *time.Time

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var err error
		wsName, finalTier, finalEndsAt, err = s.assignWorkspacePlanTx(r.Context(), pgtx, wsID, tier, mode, expTime, reason, sourceKey, &p.StaffID)
		if err != nil {
			return err
		}
		facts := map[string]any{
			"plan_tier":            finalTier,
			"mode":                 mode,
			"source_key":           sourceKey,
			"reason":               reason,
			"super_admin_override": true,
		}
		if finalEndsAt != nil {
			facts["expires_at"] = finalEndsAt.UTC().Format(time.RFC3339)
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.workspace_plan_assigned", "workspace", &wsID, logx.RequestIDFromContext(r.Context()), facts)
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errPlanTierNotFound) {
			httpapi.WriteBadRequest(w, r, "无效的套餐档位，仅支持 free/lite/pro/business/enterprise。", map[string]string{"plan_tier": "档位不存在"})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	resp := map[string]any{
		"workspace_id":   wsID.String(),
		"workspace_name": wsName,
		"plan_tier":      finalTier,
		"mode":           mode,
		"source_key":     sourceKey,
		"reason":         reason,
	}
	if finalEndsAt != nil {
		resp["expires_at"] = finalEndsAt.UTC().Format(time.RFC3339)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}
