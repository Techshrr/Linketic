package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
)

// prepaidFulfillParams 描述一次已支付预付订单（Stripe/支付宝/微信共用）的履约入参。
type prepaidFulfillParams struct {
	WorkspaceID      uuid.UUID
	PlanID           uuid.UUID
	SessionRef       string
	InvoiceRef       string
	PaymentIntentRef string
	ChargeRef        string
	SourceKey        string
	Period           string // "month" | "year"
	Currency         string // "CNY" | "USD"
	AmountMinor      int64
	EventTime        time.Time
	AuditEvent       string
	AuditFacts       map[string]any
	CompleteSession  bool
}

// evaluateLatePayment 判断本次支付是否落在已作废账单或已过期会话上，并核对实付+净抵扣余额是否足额覆盖账单总额。
func evaluateLatePayment(invStatus, sessStatus string, paidMinor, netCreditApplied, invAmountMinor int64) (isLate bool, insufficient bool) {
	isLate = invStatus == "cancelled" || sessStatus == "expired"
	if !isLate {
		return false, false
	}
	if netCreditApplied < 0 {
		netCreditApplied = 0
	}
	return true, paidMinor+netCreditApplied < invAmountMinor
}

// isManualWithoutPaidPlan 判断是否为无有效付费套餐绑定的人工账单（绝不写入 free 权益或触发降级）。
func isManualWithoutPaidPlan(invType, targetTier string) bool {
	if invType != "manual" {
		return false
	}
	t := strings.ToLower(strings.TrimSpace(targetTier))
	return t == "" || t == "free"
}

// resolvePrepaidSourceKeys 计算履约写入的统一 source_key 与幂等查重历史键集合。
// 有预建账单时统一写入 "inv:<invID>"；无预建账单（历史直连回调）保留原 fallbackSourceKey。
func resolvePrepaidSourceKeys(invID uuid.UUID, hasPreInv bool, sessRef, fallbackSourceKey string) (primaryKey string, checkKeys []string) {
	seen := make(map[string]bool)
	add := func(k string) {
		k = strings.TrimSpace(k)
		if k != "" && !seen[k] {
			seen[k] = true
			checkKeys = append(checkKeys, k)
		}
	}
	if hasPreInv && invID != uuid.Nil {
		primaryKey = "inv:" + invID.String()
		add(primaryKey)
		add("invoice_waive:" + invID.String())
		add("invoice_mark_paid:" + invID.String())
	} else {
		primaryKey = strings.TrimSpace(fallbackSourceKey)
		add(primaryKey)
	}
	add(fallbackSourceKey)
	if sessRef != "" {
		add("cs:" + sessRef)
		add("stripe:cs:" + sessRef)
		add("alipay:cs:" + sessRef)
		add("wechat:cs:" + sessRef)
	}
	return primaryKey, checkKeys
}

// fulfillPrepaidOrder 在调用方已持有 workspace 行锁的事务内执行幂等履约：
// 1. 乱序退款防线（已退款/部分退款发票直接跳过）；
// 2. 基于 session.invoice_id 优先解析原账单，防御已付重复支付、作废/过期不足额迟到付款与无套餐人工账单误降级；
// 3. 基于统一 source_key 与历史键集合的幂等检查；
// 4. 同空间同 tier 未到期预付权益顺延；
// 5. 写发票、写权益、重算空间套餐、可选更新 checkout session 完成态、写审计与发 paid 邮件。
func (s *Service) fulfillPrepaidOrder(ctx context.Context, pgtx pgx.Tx, p prepaidFulfillParams) error {
	wid := p.WorkspaceID
	sessRef := strings.TrimSpace(p.SessionRef)
	invRef := strings.TrimSpace(p.InvoiceRef)
	if invRef == "" {
		invRef = sessRef
	}
	sourceKey := strings.TrimSpace(p.SourceKey)
	if sourceKey == "" {
		sourceKey = "cs:" + sessRef
	}
	period := strings.ToLower(strings.TrimSpace(p.Period))
	if period != "year" {
		period = "month"
	}
	cur := strings.ToUpper(nonEmpty(p.Currency, "CNY"))
	eventTime := p.EventTime.UTC()
	if eventTime.IsZero() {
		eventTime = s.nowUTC()
	}

	// 乱序退款防线：若该订单/支付对象已存在退款终态发票，直接跳过，不授权益也不发 paid 邮件
	var refundedExists bool
	_ = pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM invoices
			WHERE workspace_id = $1
			  AND status IN ('refunded', 'partially_refunded')
			  AND (provider_ref = $2 OR checkout_session_ref = $3
			       OR ($4 <> '' AND payment_intent_ref = $4)
			       OR ($5 <> '' AND charge_ref = $5))
		)
	`, wid, invRef, sessRef, p.PaymentIntentRef, p.ChargeRef).Scan(&refundedExists)
	if refundedExists {
		return nil
	}

	// 优先读取 checkout session 的 invoice_id 与状态，避免客户切换支付渠道后回调丢失原账单
	var (
		sessInvoiceID *uuid.UUID
		sessStatus    string
	)
	if sessRef != "" {
		_ = pgtx.QueryRow(ctx, `
			SELECT invoice_id, status
			FROM billing_checkout_sessions
			WHERE workspace_id = $1 AND session_ref = $2
			LIMIT 1
		`, wid, sessRef).Scan(&sessInvoiceID, &sessStatus)
	}

	// 解析绑定的预建待付账单（优先 session.invoice_id，其次 checkout_session_ref）
	var (
		preInvID       uuid.UUID
		preInvNo       string
		preInvType     string
		preCurrency    string
		preAmount      int64
		preStatus      string
		preProviderRef string
		prePIRef       string
		preItemsRaw    []byte
		hasPreInv      bool
	)
	if sessInvoiceID != nil && *sessInvoiceID != uuid.Nil {
		if qErr := pgtx.QueryRow(ctx, `
			SELECT id, invoice_no, invoice_type, currency, amount_minor, status,
			       COALESCE(provider_ref, ''), COALESCE(payment_intent_ref, ''), items
			FROM invoices
			WHERE id = $1 AND workspace_id = $2
			FOR UPDATE
		`, *sessInvoiceID, wid).Scan(&preInvID, &preInvNo, &preInvType, &preCurrency, &preAmount, &preStatus, &preProviderRef, &prePIRef, &preItemsRaw); qErr == nil {
			hasPreInv = true
		}
	}
	if !hasPreInv && sessRef != "" {
		if qErr := pgtx.QueryRow(ctx, `
			SELECT id, invoice_no, invoice_type, currency, amount_minor, status,
			       COALESCE(provider_ref, ''), COALESCE(payment_intent_ref, ''), items
			FROM invoices
			WHERE workspace_id = $1 AND checkout_session_ref = $2
			ORDER BY created_at DESC LIMIT 1
			FOR UPDATE
		`, wid, sessRef).Scan(&preInvID, &preInvNo, &preInvType, &preCurrency, &preAmount, &preStatus, &preProviderRef, &prePIRef, &preItemsRaw); qErr == nil {
			hasPreInv = true
		}
	}
	if hasPreInv && (preStatus == "refunded" || preStatus == "partially_refunded" || preStatus == "waived") {
		return nil
	}

	payMethod := inferPaymentMethod(invRef, p.AuditFacts)
	freePlanID := uuid.MustParse(freePlanIDStr)

	// 已付账单防重：严禁再次开通或顺延套餐！若确有新的外部实付流水到达，转入用户对应币种余额并写审计
	if hasPreInv && preStatus == "paid" {
		isSamePayment := (invRef != "" && invRef == preProviderRef) || (p.PaymentIntentRef != "" && p.PaymentIntentRef == prePIRef)
		if !isSamePayment && p.AmountMinor > 0 {
			dupCur := strings.ToUpper(strings.TrimSpace(nonEmpty(preCurrency, cur)))
			dupReason := "重复支付自动转入余额（账单 " + preInvNo + "，流水 " + invRef + "）"
			var alreadyCredited bool
			_ = pgtx.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM credit_ledger
					WHERE invoice_id = $1 AND kind = 'topup' AND reason = $2
				)
			`, preInvID, dupReason).Scan(&alreadyCredited)
			if !alreadyCredited {
				targetUID := resolveTopupUserID(ctx, pgtx, wid, sessRef, decodeInvoiceItems(preItemsRaw))
				if targetUID != uuid.Nil {
					nb, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, &preInvID, dupCur, p.AmountMinor, "topup", dupReason, "system", nil)
					if err != nil {
						return err
					}
					var wsSlug string
					_ = pgtx.QueryRow(ctx, `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&wsSlug)
					s.enqueueUserMailTx(ctx, pgtx, targetUID, &wid, wsSlug, "credit_adjusted", "dup_pay_credit:"+preInvID.String()+":"+invRef, map[string]string{
						"change":  formatSignedMoneyMinor(dupCur, p.AmountMinor),
						"balance": formatMoneyMinor(dupCur, nb),
						"reason":  dupReason,
					})
				}
				facts := p.AuditFacts
				if facts == nil {
					facts = map[string]any{}
				}
				facts["invoice_no"] = preInvNo
				facts["provider_ref"] = invRef
				facts["amount_minor"] = p.AmountMinor
				facts["currency"] = dupCur
				facts["duplicate_payment_credited"] = true
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: nonEmpty(p.AuditEvent, "billing.duplicate_payment_credited"), ObjectKind: "invoice", ObjectID: &preInvID,
					RequestID: id.NewV7().String(),
					Facts:     facts,
				})
			}
		}
		if p.CompleteSession && sessRef != "" {
			_, _ = pgtx.Exec(ctx, `
				UPDATE billing_checkout_sessions
				SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
				    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
				    status = 'completed',
				    completed_at = COALESCE(completed_at, now())
				WHERE session_ref = $1 AND workspace_id = $4
			`, sessRef, p.PaymentIntentRef, invRef, wid)
		}
		return nil
	}

	// 充值账单（invoice_type='topup'）：仅入账用户余额，绝不开通套餐权益！
	if hasPreInv && preInvType == "topup" {
		latePaymentAfterCancel := preStatus == "cancelled" || sessStatus == "expired"
		if preStatus == "unpaid" || preStatus == "overdue" || preStatus == "open" || preStatus == "cancelled" {
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices
				SET status = 'paid',
				    provider_ref = $2,
				    payment_intent_ref = CASE WHEN $3 <> '' THEN $3 ELSE payment_intent_ref END,
				    charge_ref = CASE WHEN $4 <> '' THEN $4 ELSE charge_ref END,
				    paid_minor = $5,
				    payment_method = CASE WHEN $6 <> '' THEN $6 ELSE payment_method END,
				    paid_at = $7
				WHERE id = $1
			`, preInvID, invRef, p.PaymentIntentRef, p.ChargeRef, p.AmountMinor, payMethod, eventTime); err != nil {
				return err
			}
		}
		var alreadyTopped bool
		_ = pgtx.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM credit_ledger WHERE invoice_id = $1 AND kind = 'topup')
		`, preInvID).Scan(&alreadyTopped)
		if !alreadyTopped {
			topupCur := strings.ToUpper(strings.TrimSpace(nonEmpty(preCurrency, cur)))
			targetUID := resolveTopupUserID(ctx, pgtx, wid, sessRef, decodeInvoiceItems(preItemsRaw))
			var newBal int64
			if targetUID != uuid.Nil && preAmount > 0 {
				nb, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, &preInvID, topupCur, preAmount, "topup", "账号余额充值（账单 "+preInvNo+"）", "system", nil)
				if err != nil {
					return err
				}
				newBal = nb
				var wsSlug string
				_ = pgtx.QueryRow(ctx, `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&wsSlug)
				s.enqueueUserMailTx(ctx, pgtx, targetUID, &wid, wsSlug, "credit_adjusted", "credit_topup:"+preInvID.String(), map[string]string{
					"change":  formatSignedMoneyMinor(topupCur, preAmount),
					"balance": formatMoneyMinor(topupCur, newBal),
					"reason":  "账号余额充值（账单 " + preInvNo + "）",
				})
			}
			s.enqueueOwnerBillingMail(ctx, pgtx, wid, "paid", "billing_paid_topup:"+preInvID.String(), map[string]string{
				"amount":  formatMoneyMinor(topupCur, preAmount),
				"ref":     preInvNo,
				"expires": "余额长期有效",
			})
		}
		if p.CompleteSession && sessRef != "" {
			if _, err := pgtx.Exec(ctx, `
				UPDATE billing_checkout_sessions
				SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
				    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
				    status = 'completed',
				    completed_at = COALESCE(completed_at, now())
				WHERE session_ref = $1 AND workspace_id = $4
			`, sessRef, p.PaymentIntentRef, invRef, wid); err != nil {
				return err
			}
		}
		if p.AuditEvent != "" {
			facts := p.AuditFacts
			if facts == nil {
				facts = map[string]any{}
			}
			facts["invoice_no"] = preInvNo
			facts["invoice_type"] = "topup"
			facts["provider_ref"] = invRef
			facts["amount_minor"] = p.AmountMinor
			facts["currency"] = cur
			if latePaymentAfterCancel {
				facts["late_payment_after_cancel"] = true
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: p.AuditEvent, ObjectKind: "invoice", ObjectID: &preInvID,
				RequestID: id.NewV7().String(),
				Facts:     facts,
			})
		}
		return nil
	}

	// 若未找到预建账单且计划为 free（如切换会话后的孤立充值单），严禁落入 freePlanID 写权益，仅记入用户余额并审计
	if !hasPreInv && p.PlanID == freePlanID {
		if p.AmountMinor > 0 {
			targetUID := resolveTopupUserID(ctx, pgtx, wid, sessRef, nil)
			topupReason := "未匹配账单实付自动转入余额（流水 " + invRef + "）"
			if targetUID != uuid.Nil {
				nb, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, nil, cur, p.AmountMinor, "topup", topupReason, "system", nil)
				if err != nil {
					return err
				}
				var wsSlug string
				_ = pgtx.QueryRow(ctx, `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&wsSlug)
				s.enqueueUserMailTx(ctx, pgtx, targetUID, &wid, wsSlug, "credit_adjusted", "orphan_topup:"+invRef, map[string]string{
					"change":  formatSignedMoneyMinor(cur, p.AmountMinor),
					"balance": formatMoneyMinor(cur, nb),
					"reason":  topupReason,
				})
			}
			facts := p.AuditFacts
			if facts == nil {
				facts = map[string]any{}
			}
			facts["provider_ref"] = invRef
			facts["amount_minor"] = p.AmountMinor
			facts["currency"] = cur
			facts["orphan_payment_credited"] = true
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: nonEmpty(p.AuditEvent, "billing.orphan_payment_credited"), ObjectKind: "workspace", ObjectID: &wid,
				RequestID: id.NewV7().String(),
				Facts:     facts,
			})
		}
		if p.CompleteSession && sessRef != "" {
			_, _ = pgtx.Exec(ctx, `
				UPDATE billing_checkout_sessions
				SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
				    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
				    status = 'completed',
				    completed_at = COALESCE(completed_at, now())
				WHERE session_ref = $1 AND workspace_id = $4
			`, sessRef, p.PaymentIntentRef, invRef, wid)
		}
		return nil
	}

	// 已作废账单或已过期会话的迟到实付：先核对「实付 + 尚未释放净抵扣余额」是否足额覆盖账单总额
	latePaymentAfterCancel := false
	if hasPreInv {
		var netCreditApplied int64
		_ = pgtx.QueryRow(ctx, `
			SELECT COALESCE(SUM(
				CASE WHEN kind IN ('invoice_apply', 'void_release') THEN -delta_minor ELSE 0 END
			), 0)
			FROM credit_ledger
			WHERE invoice_id = $1 AND kind IN ('invoice_apply', 'void_release')
		`, preInvID).Scan(&netCreditApplied)
		isLate, insufficient := evaluateLatePayment(preStatus, sessStatus, p.AmountMinor, netCreditApplied, preAmount)
		latePaymentAfterCancel = isLate
		if isLate && insufficient {
			lateCur := strings.ToUpper(strings.TrimSpace(nonEmpty(preCurrency, cur)))
			lateReason := "作废/过期账单迟到付款不足额转入余额（账单 " + preInvNo + "，流水 " + invRef + "）"
			if p.AmountMinor > 0 {
				var alreadyCredited bool
				_ = pgtx.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM credit_ledger
						WHERE invoice_id = $1 AND kind = 'topup' AND reason = $2
					)
				`, preInvID, lateReason).Scan(&alreadyCredited)
				if !alreadyCredited {
					targetUID := resolveTopupUserID(ctx, pgtx, wid, sessRef, decodeInvoiceItems(preItemsRaw))
					if targetUID != uuid.Nil {
						nb, _, err := AdjustUserCreditTx(ctx, pgtx, targetUID, &wid, &preInvID, lateCur, p.AmountMinor, "topup", lateReason, "system", nil)
						if err != nil {
							return err
						}
						var wsSlug string
						_ = pgtx.QueryRow(ctx, `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&wsSlug)
						s.enqueueUserMailTx(ctx, pgtx, targetUID, &wid, wsSlug, "credit_adjusted", "late_insuff_credit:"+preInvID.String()+":"+invRef, map[string]string{
							"change":  formatSignedMoneyMinor(lateCur, p.AmountMinor),
							"balance": formatMoneyMinor(lateCur, nb),
							"reason":  lateReason,
						})
					}
					facts := p.AuditFacts
					if facts == nil {
						facts = map[string]any{}
					}
					facts["invoice_no"] = preInvNo
					facts["provider_ref"] = invRef
					facts["expected_minor"] = preAmount
					facts["paid_minor"] = p.AmountMinor
					facts["net_credit_applied"] = netCreditApplied
					facts["currency"] = lateCur
					facts["late_payment_insufficient_credited"] = true
					_, _ = audit.Record(ctx, pgtx, audit.Entry{
						WorkspaceID: &wid, ActorKind: "system",
						Event: nonEmpty(p.AuditEvent, "billing.late_payment_insufficient_credited"), ObjectKind: "invoice", ObjectID: &preInvID,
						RequestID: id.NewV7().String(),
						Facts:     facts,
					})
				}
			}
			if sessRef != "" {
				_, _ = pgtx.Exec(ctx, `
					UPDATE billing_checkout_sessions
					SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
					    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END
					WHERE session_ref = $1 AND workspace_id = $4
				`, sessRef, p.PaymentIntentRef, invRef, wid)
			}
			return nil
		}
	}

	// 计算统一 source_key 与历史查重键集合
	effectiveSourceKey, checkKeys := resolvePrepaidSourceKeys(preInvID, hasPreInv, sessRef, sourceKey)

	// 幂等优先：同账单/同会话历史权益已存在则直接返回，绝不再顺延或改写起止时间
	var existingID uuid.UUID
	if eErr := pgtx.QueryRow(ctx, `
		SELECT id
		FROM entitlements
		WHERE workspace_id = $1 AND source_key = ANY($2)
		LIMIT 1
		FOR UPDATE
	`, wid, checkKeys).Scan(&existingID); eErr == nil {
		return nil
	}

	// 查询目标套餐 tier（兼容从 preInv 的 items 解析 plan_id / tier / plan_tier）
	effectivePlanID := p.PlanID
	if hasPreInv && (effectivePlanID == uuid.Nil || effectivePlanID == freePlanID) {
		preItems := decodeInvoiceItems(preItemsRaw)
		if len(preItems) > 0 {
			if pid, err := uuid.Parse(strings.TrimSpace(preItems[0].PlanID)); err == nil && pid != uuid.Nil {
				effectivePlanID = pid
			} else if itemTier := strings.ToLower(strings.TrimSpace(nonEmpty(preItems[0].Tier, preItems[0].PlanTier))); itemTier != "" && itemTier != "free" {
				var resolvedID uuid.UUID
				if err := pgtx.QueryRow(ctx, `
					SELECT id FROM plan_versions WHERE tier = $1 ORDER BY revision DESC LIMIT 1
				`, itemTier).Scan(&resolvedID); err == nil {
					effectivePlanID = resolvedID
				}
			}
		}
	}

	var targetTier string
	if effectivePlanID != uuid.Nil {
		_ = pgtx.QueryRow(ctx, `SELECT tier FROM plan_versions WHERE id = $1`, effectivePlanID).Scan(&targetTier)
	}
	targetTier = strings.ToLower(strings.TrimSpace(targetTier))

	// 无绑定付费套餐的 manual 账单：仅置 paid、完结 session、写审计与发邮件，绝不写入 free 权益也不重算 workspaces.plan_id
	if hasPreInv && isManualWithoutPaidPlan(preInvType, targetTier) {
		if preStatus == "unpaid" || preStatus == "overdue" || preStatus == "open" || preStatus == "cancelled" {
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices
				SET status = 'paid',
				    provider_ref = $2,
				    payment_intent_ref = CASE WHEN $3 <> '' THEN $3 ELSE payment_intent_ref END,
				    charge_ref = CASE WHEN $4 <> '' THEN $4 ELSE charge_ref END,
				    paid_minor = $5,
				    payment_method = CASE WHEN $6 <> '' THEN $6 ELSE payment_method END,
				    paid_at = $7
				WHERE id = $1
			`, preInvID, invRef, p.PaymentIntentRef, p.ChargeRef, p.AmountMinor, payMethod, eventTime); err != nil {
				return err
			}
		}
		if p.CompleteSession && sessRef != "" {
			if _, err := pgtx.Exec(ctx, `
				UPDATE billing_checkout_sessions
				SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
				    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
				    status = 'completed',
				    completed_at = COALESCE(completed_at, now())
				WHERE session_ref = $1 AND workspace_id = $4
			`, sessRef, p.PaymentIntentRef, invRef, wid); err != nil {
				return err
			}
		}
		if p.AuditEvent != "" {
			facts := p.AuditFacts
			if facts == nil {
				facts = map[string]any{}
			}
			facts["invoice_no"] = preInvNo
			facts["invoice_type"] = "manual"
			facts["provider_ref"] = invRef
			facts["amount_minor"] = p.AmountMinor
			facts["currency"] = cur
			if latePaymentAfterCancel {
				facts["late_payment_after_cancel"] = true
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: p.AuditEvent, ObjectKind: "invoice", ObjectID: &preInvID,
				RequestID: id.NewV7().String(),
				Facts:     facts,
			})
		}
		s.enqueueOwnerBillingMail(ctx, pgtx, wid, "paid", "billing_paid_cs:"+invRef, map[string]string{
			"amount":  formatMoneyMinor(cur, p.AmountMinor),
			"ref":     preInvNo,
			"expires": "详见控制台账单",
		})
		return nil
	}

	periodStart := eventTime
	if targetTier != "" {
		var maxEnd *time.Time
		_ = pgtx.QueryRow(ctx, `
			SELECT MAX(e.ends_at)
			FROM entitlements e
			LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
			WHERE e.workspace_id = $1
			  AND e.source_key <> ALL($2)
			  AND COALESCE(e.benefits->>'mode', '') = 'prepaid'
			  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
			  AND lower(COALESCE(pv.tier, e.benefits->>'tier', '')) = $3
			  AND e.ends_at IS NOT NULL
			  AND e.ends_at > $4
		`, wid, checkKeys, targetTier, eventTime).Scan(&maxEnd)
		if maxEnd != nil && maxEnd.UTC().After(periodStart) {
			periodStart = maxEnd.UTC()
		}
	}
	periodEnd := periodStart.AddDate(0, 1, 0)
	if period == "year" {
		periodEnd = periodStart.AddDate(1, 0, 0)
	}

	invID := id.NewV7()
	mailRef := invRef
	if hasPreInv && (preStatus == "unpaid" || preStatus == "overdue" || preStatus == "open" || preStatus == "cancelled") {
		invID = preInvID
		mailRef = preInvNo
		if _, err := pgtx.Exec(ctx, `
			UPDATE invoices
			SET status = 'paid',
			    provider_ref = $2,
			    payment_intent_ref = CASE WHEN $3 <> '' THEN $3 ELSE payment_intent_ref END,
			    charge_ref = CASE WHEN $4 <> '' THEN $4 ELSE charge_ref END,
			    paid_minor = $5,
			    payment_method = CASE WHEN $6 <> '' THEN $6 ELSE payment_method END,
			    paid_at = $7
			WHERE id = $1
		`, invID, invRef, p.PaymentIntentRef, p.ChargeRef, p.AmountMinor, payMethod, eventTime); err != nil {
			return err
		}
	} else if !hasPreInv {
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO invoices (
				id, workspace_id, provider_ref, payment_intent_ref, charge_ref, checkout_session_ref,
				subtotal_minor, amount_minor, paid_minor, currency, status, payment_method, paid_at
			)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7,$8,'paid',$9,$10)
			ON CONFLICT (provider_ref) DO NOTHING
		`, invID, wid, invRef, p.PaymentIntentRef, p.ChargeRef, sessRef, p.AmountMinor, cur, payMethod, eventTime); err != nil {
			return err
		}
	} else {
		invID = preInvID
		mailRef = preInvNo
	}
	benefits, _ := json.Marshal(map[string]any{
		"plan_id": effectivePlanID.String(),
		"tier":    targetTier,
		"mode":    "prepaid",
		"period":  period,
	})
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO entitlements (id, workspace_id, source_key, benefits, starts_at, ends_at)
		VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (workspace_id, source_key) DO NOTHING
	`, id.NewV7(), wid, effectiveSourceKey, benefits, periodStart, periodEnd); err != nil {
		return err
	}
	nextPlanID, err := recomputeWorkspacePlan(ctx, pgtx, wid, freePlanID, eventTime)
	if err != nil {
		return err
	}
	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wid, nextPlanID); err != nil {
		return err
	}
	if p.CompleteSession && sessRef != "" {
		if _, err := pgtx.Exec(ctx, `
			UPDATE billing_checkout_sessions
			SET payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
			    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
			    status = 'completed',
			    completed_at = COALESCE(completed_at, now())
			WHERE session_ref = $1 AND workspace_id = $4
		`, sessRef, p.PaymentIntentRef, invRef, wid); err != nil {
			return err
		}
	}
	if p.AuditEvent != "" {
		facts := p.AuditFacts
		if facts == nil {
			facts = map[string]any{}
		}
		facts["provider_ref"] = invRef
		facts["amount_minor"] = p.AmountMinor
		facts["currency"] = cur
		facts["period"] = period
		facts["starts_at"] = periodStart.Format(time.RFC3339)
		facts["ends_at"] = periodEnd.Format(time.RFC3339)
		if latePaymentAfterCancel {
			facts["late_payment_after_cancel"] = true
		}
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "system",
			Event: p.AuditEvent, ObjectKind: "invoice", ObjectID: &invID,
			RequestID: id.NewV7().String(),
			Facts:     facts,
		})
	}
	s.enqueueOwnerBillingMail(ctx, pgtx, wid, "paid", "billing_paid_cs:"+invRef, map[string]string{
		"amount":  formatMoneyMinor(cur, p.AmountMinor),
		"ref":     mailRef,
		"expires": periodEnd.UTC().Format("2006-01-02"),
	})
	return nil
}

func inferPaymentMethod(invRef string, facts map[string]any) string {
	if facts != nil {
		if p, ok := facts["provider"].(string); ok {
			switch strings.ToLower(strings.TrimSpace(p)) {
			case "alipay":
				return "alipay"
			case "wechat", "wechat_pay":
				return "wechat_pay"
			case "stripe", "card":
				return "card"
			}
		}
	}
	lower := strings.ToLower(strings.TrimSpace(invRef))
	switch {
	case strings.HasPrefix(lower, "alipay:"):
		return "alipay"
	case strings.HasPrefix(lower, "wechat:"):
		return "wechat_pay"
	case strings.HasPrefix(lower, "credit:"):
		return "credit"
	case strings.HasPrefix(lower, "in_") || strings.HasPrefix(lower, "cs_"):
		return "card"
	default:
		return ""
	}
}

// resolveAuthoritativePrice 从 plan_versions.prices JSON 读取币种与周期对应的权威金额（单位：分）。
func resolveAuthoritativePrice(pricesBytes []byte, currency, period string) (int64, bool) {
	if len(pricesBytes) == 0 {
		return 0, false
	}
	var prices map[string]map[string]int64
	if err := json.Unmarshal(pricesBytes, &prices); err != nil {
		// 兼容浮点 JSON 数字
		var generic map[string]map[string]any
		if err2 := json.Unmarshal(pricesBytes, &generic); err2 != nil {
			return 0, false
		}
		curMap, ok := generic[strings.ToUpper(strings.TrimSpace(currency))]
		if !ok {
			curMap, ok = generic[strings.ToLower(strings.TrimSpace(currency))]
		}
		if !ok {
			return 0, false
		}
		rawVal, ok := curMap[strings.ToLower(strings.TrimSpace(period))]
		if !ok {
			return 0, false
		}
		if f, ok := rawVal.(float64); ok && f > 0 {
			return int64(f), true
		}
		return 0, false
	}
	curKey := strings.ToUpper(strings.TrimSpace(currency))
	curMap, ok := prices[curKey]
	if !ok {
		curMap, ok = prices[strings.ToLower(curKey)]
	}
	if !ok {
		return 0, false
	}
	amt, ok := curMap[strings.ToLower(strings.TrimSpace(period))]
	if !ok || amt <= 0 {
		return 0, false
	}
	return amt, true
}

func writeAlipayPlain(w http.ResponseWriter, code int, body string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(code)
	_, _ = io.WriteString(w, body)
}

// HandleAlipayCallback 处理 POST /callbacks/alipay（独立无会话异步通知）。
// 严格执行 RSA2 验签、AppID 与状态校验、订单金额防篡改比对与事务幂等履约。
func (s *Service) HandleAlipayCallback(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1024*1024)
	if err := r.ParseForm(); err != nil {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}
	rt := s.effectivePayments(r.Context())
	if rt.AlipayAppID == "" || rt.AlipayPublicKey == "" {
		writeAlipayPlain(w, http.StatusUnauthorized, "fail")
		return
	}
	cli, err := NewAlipayVerifierClient(rt.AlipayAppID, rt.AlipayPublicKey)
	if err != nil {
		writeAlipayPlain(w, http.StatusUnauthorized, "fail")
		return
	}
	if err := cli.VerifyCallback(r.Form); err != nil {
		writeAlipayPlain(w, http.StatusUnauthorized, "fail")
		return
	}

	appID := strings.TrimSpace(r.Form.Get("app_id"))
	if appID != rt.AlipayAppID {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}
	tradeStatus := strings.TrimSpace(r.Form.Get("trade_status"))
	if tradeStatus == "" {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}
	if tradeStatus != "TRADE_SUCCESS" && tradeStatus != "TRADE_FINISHED" {
		// 非支付成功终态（如 WAIT_BUYER_PAY / TRADE_CLOSED）已验签通过，确认接收但不履约
		writeAlipayPlain(w, http.StatusOK, "success")
		return
	}
	outTradeNo := strings.TrimSpace(r.Form.Get("out_trade_no"))
	tradeNo := strings.TrimSpace(r.Form.Get("trade_no"))
	totalAmountRaw := strings.TrimSpace(r.Form.Get("total_amount"))
	if outTradeNo == "" || tradeNo == "" || totalAmountRaw == "" {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}
	paidMinor, err := parseCNYToMinor(totalAmountRaw)
	if err != nil || paidMinor <= 0 {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}

	var wid, planID uuid.UUID
	var period, currency string
	var expectedMinor int64
	err = s.Pool.QueryRow(r.Context(), `
		SELECT workspace_id, plan_id, period, currency, amount_minor
		FROM billing_checkout_sessions
		WHERE provider = 'alipay' AND session_ref = $1
	`, outTradeNo).Scan(&wid, &planID, &period, &currency, &expectedMinor)
	if err != nil {
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}
	if expectedMinor <= 0 || paidMinor != expectedMinor {
		_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
			WorkspaceID: &wid, ActorKind: "system",
			Event: "billing.callback_amount_mismatch", ObjectKind: "workspace", ObjectID: &wid,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts: map[string]any{
				"provider": "alipay", "session_ref": outTradeNo, "trade_no": tradeNo,
				"expected_minor": expectedMinor, "paid_minor": paidMinor,
			},
		})
		writeAlipayPlain(w, http.StatusBadRequest, "fail")
		return
	}

	eventTime := s.nowUTC()
	if gmt := strings.TrimSpace(r.Form.Get("gmt_payment")); gmt != "" {
		if parsed, pErr := time.ParseInLocation("2006-01-02 15:04:05", gmt, alipayCSTZone); pErr == nil {
			eventTime = parsed.UTC()
		}
	}
	minimal, _ := json.Marshal(map[string]any{
		"out_trade_no": outTradeNo,
		"trade_no":     tradeNo,
		"trade_status": tradeStatus,
		"amount_minor": paidMinor,
	})

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		tag, err := pgtx.Exec(r.Context(), `
			INSERT INTO provider_events (provider, event_id, kind, object_ref, minimal_payload, status)
			VALUES ('alipay', $1, $2, $3, $4, 'processing')
			ON CONFLICT (provider, event_id) DO NOTHING
		`, tradeNo, tradeStatus, outTradeNo, minimal)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var prevStatus string
			_ = pgtx.QueryRow(r.Context(), `SELECT status FROM provider_events WHERE provider='alipay' AND event_id=$1`, tradeNo).Scan(&prevStatus)
			if prevStatus != "needs_reconciliation" && prevStatus != "failed" {
				return nil
			}
		}
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		if err := s.fulfillPrepaidOrder(r.Context(), pgtx, prepaidFulfillParams{
			WorkspaceID:      wid,
			PlanID:           planID,
			SessionRef:       outTradeNo,
			InvoiceRef:       "alipay:" + tradeNo,
			PaymentIntentRef: tradeNo,
			SourceKey:        "alipay:cs:" + outTradeNo,
			Period:           period,
			Currency:         strings.TrimSpace(nonEmpty(currency, "CNY")),
			AmountMinor:      paidMinor,
			EventTime:        eventTime,
			AuditEvent:       "billing.alipay_paid",
			AuditFacts:       map[string]any{"provider": "alipay", "session_ref": outTradeNo, "trade_no": tradeNo},
			CompleteSession:  true,
		}); err != nil {
			return err
		}
		_, err = pgtx.Exec(r.Context(), `
			UPDATE provider_events SET processed_at = now(), status = 'processed', error_detail = ''
			WHERE provider = 'alipay' AND event_id = $1
		`, tradeNo)
		return err
	})
	if txErr != nil {
		writeAlipayPlain(w, http.StatusInternalServerError, "fail")
		return
	}
	writeAlipayPlain(w, http.StatusOK, "success")
}

// HandleWechatCallback 处理 POST /callbacks/wechat（微信支付 v3 异步通知）。
// 严格执行请求头 RSA-SHA256 验签、5 分钟防重放窗口、AES-256-GCM 解密、金额校验与事务幂等履约。
func (s *Service) HandleWechatCallback(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if err != nil {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "读取请求体失败"})
		return
	}
	rt := s.effectivePayments(r.Context())
	if rt.WechatMchID == "" || rt.WechatAppID == "" || rt.WechatAPIV3Key == "" || rt.WechatPublicKey == "" {
		httpx.WriteJSON(w, http.StatusUnauthorized, map[string]string{"code": "FAIL", "message": "微信支付未完成配置"})
		return
	}
	pub, err := parseRSAPublicKey(rt.WechatPublicKey)
	if err != nil || len(rt.WechatAPIV3Key) != 32 {
		httpx.WriteJSON(w, http.StatusUnauthorized, map[string]string{"code": "FAIL", "message": "微信支付验签或解密密钥无效"})
		return
	}
	wxCli := &WechatPayClient{
		MchID:       rt.WechatMchID,
		AppID:       rt.WechatAppID,
		MchSerialNo: rt.WechatMchSerialNo,
		APIV3Key:    []byte(rt.WechatAPIV3Key),
		PublicKeyID: rt.WechatPublicKeyID,
		PublicKey:   pub,
	}
	if err := wxCli.VerifyCallbackSignature(
		r.Header.Get("Wechatpay-Timestamp"),
		r.Header.Get("Wechatpay-Nonce"),
		r.Header.Get("Wechatpay-Signature"),
		r.Header.Get("Wechatpay-Serial"),
		raw,
		s.nowUTC(),
	); err != nil {
		httpx.WriteJSON(w, http.StatusUnauthorized, map[string]string{"code": "FAIL", "message": err.Error()})
		return
	}

	var ev WechatCallbackNotification
	if err := json.Unmarshal(raw, &ev); err != nil || strings.TrimSpace(ev.ID) == "" || ev.Resource.Algorithm != "AEAD_AES_256_GCM" {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "回调通知格式无效"})
		return
	}
	plain, err := wxCli.DecryptResource(ev.Resource.AssociatedData, ev.Resource.Nonce, ev.Resource.Ciphertext)
	if err != nil {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "回调密文解密失败"})
		return
	}
	var payload WechatTransactionPayload
	if err := json.Unmarshal(plain, &payload); err != nil {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "交易数据解析失败"})
		return
	}
	if strings.TrimSpace(payload.AppID) != rt.WechatAppID || strings.TrimSpace(payload.MchID) != rt.WechatMchID {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "商户或应用标识不匹配"})
		return
	}
	if payload.TradeState != "SUCCESS" {
		// 非支付成功状态（验签已过）确认接收，不履约
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"code": "SUCCESS", "message": "成功"})
		return
	}
	outTradeNo := strings.TrimSpace(payload.OutTradeNo)
	txID := strings.TrimSpace(payload.TransactionID)
	if outTradeNo == "" || txID == "" {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "缺少交易单号或商户订单号"})
		return
	}
	if payload.Amount.Currency != "" && !strings.EqualFold(payload.Amount.Currency, "CNY") {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "交易币种不匹配"})
		return
	}

	var wid, planID uuid.UUID
	var period, currency string
	var expectedMinor int64
	err = s.Pool.QueryRow(r.Context(), `
		SELECT workspace_id, plan_id, period, currency, amount_minor
		FROM billing_checkout_sessions
		WHERE provider IN ('wechat_pay', 'wechat') AND session_ref = $1
	`, outTradeNo).Scan(&wid, &planID, &period, &currency, &expectedMinor)
	if err != nil {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "未找到对应的结账订单"})
		return
	}
	if expectedMinor <= 0 || payload.Amount.Total != expectedMinor {
		_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
			WorkspaceID: &wid, ActorKind: "system",
			Event: "billing.callback_amount_mismatch", ObjectKind: "workspace", ObjectID: &wid,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts: map[string]any{
				"provider": "wechat", "session_ref": outTradeNo, "transaction_id": txID,
				"expected_minor": expectedMinor, "paid_minor": payload.Amount.Total,
			},
		})
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "FAIL", "message": "实付金额与订单金额不一致"})
		return
	}

	eventTime := s.nowUTC()
	if st := strings.TrimSpace(payload.SuccessTime); st != "" {
		if parsed, pErr := time.Parse(time.RFC3339, st); pErr == nil {
			eventTime = parsed.UTC()
		}
	}
	minimal, _ := json.Marshal(map[string]any{
		"event_id":       ev.ID,
		"event_type":     ev.EventType,
		"out_trade_no":   outTradeNo,
		"transaction_id": txID,
		"amount_minor":   payload.Amount.Total,
	})

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		tag, err := pgtx.Exec(r.Context(), `
			INSERT INTO provider_events (provider, event_id, kind, object_ref, minimal_payload, status)
			VALUES ('wechat', $1, $2, $3, $4, 'processing')
			ON CONFLICT (provider, event_id) DO NOTHING
		`, ev.ID, nonEmpty(ev.EventType, "TRANSACTION.SUCCESS"), outTradeNo, minimal)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var prevStatus string
			_ = pgtx.QueryRow(r.Context(), `SELECT status FROM provider_events WHERE provider='wechat' AND event_id=$1`, ev.ID).Scan(&prevStatus)
			if prevStatus != "needs_reconciliation" && prevStatus != "failed" {
				return nil
			}
		}
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		if err := s.fulfillPrepaidOrder(r.Context(), pgtx, prepaidFulfillParams{
			WorkspaceID:      wid,
			PlanID:           planID,
			SessionRef:       outTradeNo,
			InvoiceRef:       "wechat:" + txID,
			PaymentIntentRef: txID,
			SourceKey:        "wechat:cs:" + outTradeNo,
			Period:           period,
			Currency:         strings.TrimSpace(nonEmpty(currency, "CNY")),
			AmountMinor:      payload.Amount.Total,
			EventTime:        eventTime,
			AuditEvent:       "billing.wechat_paid",
			AuditFacts:       map[string]any{"provider": "wechat", "session_ref": outTradeNo, "transaction_id": txID},
			CompleteSession:  true,
		}); err != nil {
			return err
		}
		_, err = pgtx.Exec(r.Context(), `
			UPDATE provider_events SET processed_at = now(), status = 'processed', error_detail = ''
			WHERE provider = 'wechat' AND event_id = $1
		`, ev.ID)
		return err
	})
	if txErr != nil {
		httpx.WriteJSON(w, http.StatusInternalServerError, map[string]string{"code": "FAIL", "message": "处理支付回调失败"})
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"code": "SUCCESS", "message": "成功"})
}

// HandleGetCheckoutStatus 处理 GET /api/v1/workspaces/{wid}/billing/checkout/{sessionRef}（仅空间 owner 可查）。
func (s *Service) HandleGetCheckoutStatus(w http.ResponseWriter, r *http.Request) {
	_, wid, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	sessionRef := strings.TrimSpace(chi.URLParam(r, "sessionRef"))
	if sessionRef == "" || len(sessionRef) > 128 {
		httpapi.WriteNotFound(w, r)
		return
	}
	var provider, status, codeURL, currency, method string
	var amountMinor int64
	var completedAt *time.Time
	err := s.Pool.QueryRow(r.Context(), `
		SELECT provider, status, COALESCE(code_url, ''), amount_minor, currency, method, completed_at
		FROM billing_checkout_sessions
		WHERE workspace_id = $1 AND session_ref = $2
	`, wid, sessionRef).Scan(&provider, &status, &codeURL, &amountMinor, &currency, &method, &completedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	actionType := "redirect"
	if provider == "wechat_pay" || provider == "wechat" || (codeURL != "" && method == "wechat_pay") {
		actionType = "qrcode"
	}
	var completedStr *string
	if completedAt != nil {
		s := completedAt.UTC().Format(time.RFC3339)
		completedStr = &s
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"session_ref":  sessionRef,
		"provider":     provider,
		"status":       status,
		"action_type":  actionType,
		"qr_code_url":  codeURL,
		"amount_minor": amountMinor,
		"currency":     strings.TrimSpace(currency),
		"completed_at": completedStr,
	})
}

// generateNativeOrderRef 生成符合微信/支付宝长度限制（<=32 字符，仅字母数字下划线）的唯一商户订单号。
func generateNativeOrderRef(prefix string) string {
	raw := strings.ReplaceAll(id.NewV7().String(), "-", "")
	// 取 prefix + 前 24 位（如 "lkali" + 24 = 29 <= 32）
	if len(raw) > 24 {
		raw = raw[:24]
	}
	return fmt.Sprintf("%s_%s", prefix, raw)
}
