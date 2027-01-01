package billing

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/tx"
)

const stripeTimestampTolerance = 5 * time.Minute

type stripeEvent struct {
	ID         string `json:"id"`
	Type       string `json:"type"`
	APIVersion string `json:"api_version"`
	Created    int64  `json:"created"`
	Data       struct {
		Object stripeEventObject `json:"object"`
	} `json:"data"`
}

type stripeEventObject struct {
	ID                string            `json:"id"`
	ClientReferenceID string            `json:"client_reference_id"`
	Customer          string            `json:"customer"`
	Subscription      string            `json:"subscription"`
	Invoice           string            `json:"invoice"`
	PaymentIntent     string            `json:"payment_intent"`
	Charge            string            `json:"charge"`
	PaymentStatus     string            `json:"payment_status"`
	Mode              string            `json:"mode"`
	AmountPaid        int64             `json:"amount_paid"`
	AmountDue         int64             `json:"amount_due"`
	AmountTotal       int64             `json:"amount_total"`
	AmountRefunded    int64             `json:"amount_refunded"`
	Amount            int64             `json:"amount"`
	Currency          string            `json:"currency"`
	Status            string            `json:"status"`
	PeriodStart       int64             `json:"period_start"`
	PeriodEnd         int64             `json:"period_end"`
	CancelAtEnd       bool              `json:"cancel_at_period_end"`
	Metadata          map[string]string `json:"metadata"`
	Refunds           struct {
		Data []struct {
			ID      string `json:"id"`
			Amount  int64  `json:"amount"`
			Status  string `json:"status"`
			Reason  string `json:"reason"`
			Created int64  `json:"created"`
		} `json:"data"`
	} `json:"refunds"`
	Parent struct {
		Type                string `json:"type"`
		SubscriptionDetails *struct {
			Subscription string            `json:"subscription"`
			Metadata     map[string]string `json:"metadata"`
		} `json:"subscription_details"`
	} `json:"parent"`
	Lines struct {
		Data []struct {
			Period struct {
				Start int64 `json:"start"`
				End   int64 `json:"end"`
			} `json:"period"`
		} `json:"data"`
	} `json:"lines"`
}

// SubscriptionID 兼容旧版顶层 subscription 与 Basil parent.subscription_details.subscription。
func (o stripeEventObject) SubscriptionID() string {
	if s := strings.TrimSpace(o.Subscription); s != "" {
		return s
	}
	if o.Parent.SubscriptionDetails != nil {
		return strings.TrimSpace(o.Parent.SubscriptionDetails.Subscription)
	}
	return ""
}

// Meta 优先读取顶层 metadata[key]，缺失时回退 Basil parent.subscription_details.metadata[key]。
func (o stripeEventObject) Meta(key string) string {
	if o.Metadata != nil {
		if v := strings.TrimSpace(o.Metadata[key]); v != "" {
			return v
		}
	}
	if o.Parent.SubscriptionDetails != nil && o.Parent.SubscriptionDetails.Metadata != nil {
		return strings.TrimSpace(o.Parent.SubscriptionDetails.Metadata[key])
	}
	return ""
}

// EffectivePeriod 优先提取 Basil lines.data[].period.{start,end} 的覆盖区间，
// 缺失时回退顶层 period_start/period_end，仍无效时使用 fallback 起算的 1 个月周期。
func (o stripeEventObject) EffectivePeriod(fallback time.Time) (time.Time, time.Time) {
	var minStart, maxEnd int64
	for _, line := range o.Lines.Data {
		if line.Period.Start > 0 && line.Period.End > line.Period.Start {
			if minStart == 0 || line.Period.Start < minStart {
				minStart = line.Period.Start
			}
			if line.Period.End > maxEnd {
				maxEnd = line.Period.End
			}
		}
	}
	if minStart > 0 && maxEnd > minStart {
		return time.Unix(minStart, 0).UTC(), time.Unix(maxEnd, 0).UTC()
	}
	if o.PeriodStart > 0 && o.PeriodEnd > o.PeriodStart {
		return time.Unix(o.PeriodStart, 0).UTC(), time.Unix(o.PeriodEnd, 0).UTC()
	}
	return fallback, fallback.AddDate(0, 1, 0)
}

// VerifyStripeSignature 严格校验 Stripe-Signature 请求头（t=<unix>,v1=<hex_hmac_sha256>）。
func VerifyStripeSignature(rawBody []byte, header, secret string, now time.Time) bool {
	if secret == "" || header == "" {
		return false
	}
	var tsStr string
	var sigs []string
	for _, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(part)
		kv := strings.SplitN(part, "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "t":
			tsStr = kv[1]
		case "v1":
			sigs = append(sigs, kv[1])
		}
	}
	if tsStr == "" || len(sigs) == 0 {
		return false
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return false
	}
	diff := now.UTC().Sub(time.Unix(ts, 0).UTC())
	if diff < 0 {
		diff = -diff
	}
	if diff > stripeTimestampTolerance {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsStr))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	expected := mac.Sum(nil)
	for _, s := range sigs {
		got, err := hex.DecodeString(s)
		if err != nil {
			continue
		}
		if hmac.Equal(expected, got) {
			return true
		}
	}
	return false
}

// HandleStripeCallback 处理 POST /callbacks/stripe（独立无会话回调）。
// AT-054：基于 provider_events(provider, event_id) 唯一约束幂等去重（重复 10 次仅 1 份发票与权益）。
// AT-055：按 workspace 行锁串行重算，乱序到达的旧 invoice.paid 绝不复活已退款或已失败/取消权益。
// AT-057：降级到 free 保留宽限记录与超额资产，绝不自动删除文件或释放域名。
func (s *Service) HandleStripeCallback(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "无法读取回调请求体。", nil)
		return
	}
	whSecret := s.WebhookSecret
	if s.Settings != nil {
		rt := s.Settings.EffectivePayments(r.Context())
		if rt.StripeWebhookSecret != "" {
			whSecret = rt.StripeWebhookSecret
		} else if rt.EffectiveMode == "live" && strings.HasPrefix(whSecret, "whsec_dev_") {
			// live 模式下严禁回退使用开发期派生的 whsec_dev_ 密钥
			whSecret = ""
		}
	}
	if strings.TrimSpace(whSecret) == "" || !VerifyStripeSignature(raw, r.Header.Get("Stripe-Signature"), whSecret, time.Now().UTC()) {
		httpx.WriteProblem(w, r, http.StatusUnauthorized, "invalid_signature", "回调签名无效", "Stripe 回调签名或时间戳校验未通过。", nil)
		return
	}

	var ev stripeEvent
	if err := json.Unmarshal(raw, &ev); err != nil || strings.TrimSpace(ev.ID) == "" || strings.TrimSpace(ev.Type) == "" {
		httpapi.WriteBadRequest(w, r, "Stripe 事件格式无效。", nil)
		return
	}

	eventTime := time.Unix(ev.Created, 0).UTC()
	if ev.Created <= 0 {
		eventTime = time.Now().UTC()
	}

	minimal, _ := json.Marshal(map[string]any{
		"type":          ev.Type,
		"object_id":     ev.Data.Object.ID,
		"api_version":   ev.APIVersion,
		"event_created": eventTime.Unix(),
	})

	var duplicate bool
	var amountMismatch bool
	err = tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		duplicate = false
		amountMismatch = false
		tag, err := pgtx.Exec(r.Context(), `
			INSERT INTO provider_events (provider, event_id, kind, object_ref, minimal_payload, status)
			VALUES ('stripe', $1, $2, $3, $4, 'processing')
			ON CONFLICT (provider, event_id) DO NOTHING
		`, ev.ID, ev.Type, ev.Data.Object.ID, minimal)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			// 若先前为 needs_reconciliation 或 failed，允许重投恢复处理
			var prevStatus string
			_ = pgtx.QueryRow(r.Context(), `SELECT status FROM provider_events WHERE provider='stripe' AND event_id=$1`, ev.ID).Scan(&prevStatus)
			if prevStatus != "needs_reconciliation" && prevStatus != "failed" {
				duplicate = true
				return nil
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE provider_events SET retry_count = retry_count + 1, minimal_payload = $2 WHERE provider='stripe' AND event_id=$1`, ev.ID, minimal)
		}

		mismatch, err := s.applyStripeEvent(r.Context(), pgtx, ev, eventTime)
		if err != nil {
			return err
		}
		if mismatch {
			amountMismatch = true
			_, err = pgtx.Exec(r.Context(), `
				UPDATE provider_events SET processed_at = NULL, status = 'needs_reconciliation', error_detail = 'amount_mismatch'
				WHERE provider = 'stripe' AND event_id = $1
			`, ev.ID)
			return err
		}
		_, err = pgtx.Exec(r.Context(), `
			UPDATE provider_events SET processed_at = now(), status = 'processed', error_detail = '' WHERE provider = 'stripe' AND event_id = $1
		`, ev.ID)
		return err
	})
	if err != nil {
		if errors.Is(err, errNeedsReconciliation) {
			// 记录需对账状态并返 500，让 Stripe 回调重试或运维人工核对，严禁静默返 200 吞单
			_, _ = s.Pool.Exec(r.Context(), `
				INSERT INTO provider_events (provider, event_id, kind, object_ref, minimal_payload, status, error_detail)
				VALUES ('stripe', $1, $2, $3, $4, 'needs_reconciliation', $5)
				ON CONFLICT (provider, event_id) DO UPDATE SET status = 'needs_reconciliation', minimal_payload = EXCLUDED.minimal_payload, error_detail = EXCLUDED.error_detail, processed_at = NULL, retry_count = provider_events.retry_count + 1
			`, ev.ID, ev.Type, ev.Data.Object.ID, minimal, "missing_workspace_association")
			httpx.WriteProblem(w, r, http.StatusInternalServerError, "reconciliation_required", "回调关联待对账", "暂未能匹配对应工作空间，已进入重试与对账队列。", nil)
			return
		}
		if errors.Is(err, errBadStripeRef) {
			httpapi.WriteBadRequest(w, r, "回调事件缺少必要的工作空间或套餐标识。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if amountMismatch {
		httpx.WriteProblem(w, r, http.StatusBadRequest, "amount_mismatch", "回调金额或币种不匹配", "Stripe 实付金额或币种与订单应付金额不一致，已拒绝履约并记录告警。", nil)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": duplicate})
}

var (
	errBadStripeRef        = errors.New("bad_stripe_ref")
	errNeedsReconciliation = errors.New("needs_reconciliation")
)

func (s *Service) applyStripeEvent(ctx context.Context, pgtx pgx.Tx, ev stripeEvent, eventTime time.Time) (bool, error) {
	obj := ev.Data.Object
	subRef := obj.SubscriptionID()
	if subRef == "" && obj.ID != "" && (ev.Type == "customer.subscription.deleted" || ev.Type == "customer.subscription.updated" || strings.HasPrefix(obj.ID, "sub_")) {
		subRef = strings.TrimSpace(obj.ID)
	}
	var wid uuid.UUID
	if rawWID := obj.Meta("workspace_id"); rawWID != "" {
		parsed, err := uuid.Parse(rawWID)
		if err != nil {
			return false, errBadStripeRef
		}
		wid = parsed
	} else if rawRef := strings.TrimSpace(obj.ClientReferenceID); rawRef != "" {
		if parsed, err := uuid.Parse(rawRef); err == nil {
			wid = parsed
		}
	}
	if wid == uuid.Nil {
		// 从 checkout_sessions、已有订阅或发票（含 payment_intent / charge）多路反查工作空间
		if obj.ID != "" && ev.Type == "checkout.session.completed" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM billing_checkout_sessions WHERE provider='stripe' AND session_ref=$1`, obj.ID).Scan(&wid)
		}
		if wid == uuid.Nil && subRef != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM subscriptions WHERE provider='stripe' AND external_id=$1`, subRef).Scan(&wid)
		}
		if wid == uuid.Nil && subRef != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM billing_checkout_sessions WHERE provider='stripe' AND subscription_ref=$1 ORDER BY created_at DESC LIMIT 1`, subRef).Scan(&wid)
		}
		if wid == uuid.Nil && obj.Invoice != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM invoices WHERE provider_ref=$1`, obj.Invoice).Scan(&wid)
		}
		if wid == uuid.Nil && obj.PaymentIntent != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM invoices WHERE payment_intent_ref=$1 LIMIT 1`, obj.PaymentIntent).Scan(&wid)
		}
		chargeRef := strings.TrimSpace(obj.Charge)
		if chargeRef == "" && strings.HasPrefix(obj.ID, "ch_") {
			chargeRef = obj.ID
		}
		if wid == uuid.Nil && chargeRef != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM invoices WHERE charge_ref=$1 LIMIT 1`, chargeRef).Scan(&wid)
		}
		if wid == uuid.Nil && obj.ID != "" {
			_ = pgtx.QueryRow(ctx, `SELECT workspace_id FROM invoices WHERE provider_ref=$1 OR payment_intent_ref=$1 OR charge_ref=$1 LIMIT 1`, obj.ID).Scan(&wid)
		}
	}
	if wid == uuid.Nil {
		switch ev.Type {
		case "checkout.session.completed", "invoice.paid", "invoice.payment_failed", "charge.refunded":
			return false, errNeedsReconciliation
		default:
			return false, nil
		}
	}

	// 按固定锁序锁定工作空间，串行化所有计费状态变更（AT-054/AT-055）
	if err := tx.Acquire(ctx, pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
		return false, err
	}

	switch ev.Type {
	case "checkout.session.completed":
		return s.handleCheckoutSessionCompleted(ctx, pgtx, wid, ev.ID, obj, eventTime)
	case "invoice.paid":
		return s.handleInvoicePaid(ctx, pgtx, wid, ev.ID, obj, eventTime)
	case "invoice.payment_failed":
		return false, s.handleInvoiceFailed(ctx, pgtx, wid, obj, eventTime)
	case "charge.refunded":
		return false, s.handleChargeRefunded(ctx, pgtx, wid, ev.ID, obj, eventTime)
	case "customer.subscription.deleted":
		return false, s.handleSubscriptionDeleted(ctx, pgtx, wid, obj, eventTime)
	case "customer.subscription.updated":
		return false, s.handleSubscriptionUpdated(ctx, pgtx, wid, obj, eventTime)
	default:
		return false, nil
	}
}

func (s *Service) handleCheckoutSessionCompleted(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, evID string, obj stripeEventObject, eventTime time.Time) (bool, error) {
	sessRef := strings.TrimSpace(obj.ID)
	subRef := obj.SubscriptionID()
	planID, ok := s.resolvePlanID(ctx, pgtx, obj)
	period := strings.ToLower(obj.Meta("period"))

	// 先读取已有 checkout session 的期望金额、币种、预建账单引用
	var (
		hasSess    bool
		sessInvID  *uuid.UUID
		sessCur    string
		sessAmount int64
	)
	if sessRef != "" {
		var dbPlan uuid.UUID
		var dbPeriod string
		if err := pgtx.QueryRow(ctx, `
			SELECT plan_id, period, invoice_id, currency, amount_minor
			FROM billing_checkout_sessions
			WHERE session_ref = $1 AND workspace_id = $2
		`, sessRef, wid).Scan(&dbPlan, &dbPeriod, &sessInvID, &sessCur, &sessAmount); err == nil {
			hasSess = true
			if !ok {
				planID = dbPlan
				ok = true
			}
			if period == "" {
				period = dbPeriod
			}
		}
	}
	if !ok {
		_ = pgtx.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id = $1`, wid).Scan(&planID)
	}
	if period != "year" {
		period = "month"
	}
	mode := obj.Meta("mode")
	if mode != "prepaid" && obj.Mode == "payment" {
		mode = "prepaid"
	} else if mode != "prepaid" {
		mode = "recurring"
	}

	// 单次预付首单/续费：先执行币种与实付金额校验，防止篡改或金额错配履约
	if mode == "prepaid" && strings.EqualFold(obj.PaymentStatus, "paid") {
		amt := obj.AmountTotal
		if amt == 0 {
			amt = obj.AmountPaid
		}
		cur := strings.ToUpper(nonEmpty(obj.Currency, "USD"))
		if hasSess && sessAmount > 0 {
			normSessCur := strings.ToUpper(strings.TrimSpace(sessCur))
			if amt != sessAmount || (normSessCur != "" && cur != normSessCur) {
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: "billing.callback_amount_mismatch", ObjectKind: "workspace", ObjectID: &wid,
					RequestID: nonEmpty(evID, id.NewV7().String()),
					Facts: map[string]any{
						"provider": "stripe", "event_type": "checkout.session.completed",
						"session_ref": sessRef, "expected_minor": sessAmount, "paid_minor": amt,
						"expected_currency": normSessCur, "paid_currency": cur,
					},
				})
				return true, nil
			}
		}
		// 若关联了预建待付账单，同时核对其应付额与币种
		var preInvID uuid.UUID
		var preInvCur, preInvStatus string
		var preInvAmt, preInvCredit int64
		var foundPre bool
		if sessInvID != nil && *sessInvID != uuid.Nil {
			if err := pgtx.QueryRow(ctx, `
				SELECT id, currency, status, amount_minor, credit_applied_minor
				FROM invoices WHERE id = $1 AND workspace_id = $2
			`, *sessInvID, wid).Scan(&preInvID, &preInvCur, &preInvStatus, &preInvAmt, &preInvCredit); err == nil {
				foundPre = true
			}
		} else if sessRef != "" {
			if err := pgtx.QueryRow(ctx, `
				SELECT id, currency, status, amount_minor, credit_applied_minor
				FROM invoices WHERE workspace_id = $1 AND checkout_session_ref = $2
				ORDER BY created_at DESC LIMIT 1
			`, wid, sessRef).Scan(&preInvID, &preInvCur, &preInvStatus, &preInvAmt, &preInvCredit); err == nil {
				foundPre = true
			}
		}
		if foundPre && (preInvStatus == "unpaid" || preInvStatus == "overdue" || preInvStatus == "open") && preInvAmt > 0 {
			expectedPayable := preInvAmt - preInvCredit
			if expectedPayable < 0 {
				expectedPayable = 0
			}
			normPreCur := strings.ToUpper(strings.TrimSpace(preInvCur))
			if amt != expectedPayable || (normPreCur != "" && cur != normPreCur) {
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: "billing.callback_amount_mismatch", ObjectKind: "invoice", ObjectID: &preInvID,
					RequestID: nonEmpty(evID, id.NewV7().String()),
					Facts: map[string]any{
						"provider": "stripe", "event_type": "checkout.session.completed",
						"session_ref": sessRef, "invoice_id": preInvID.String(),
						"expected_minor": expectedPayable, "paid_minor": amt,
						"expected_currency": normPreCur, "paid_currency": cur,
					},
				})
				return true, nil
			}
		}
	}

	if sessRef != "" {
		_, _ = pgtx.Exec(ctx, `
			INSERT INTO billing_checkout_sessions (
				id, workspace_id, plan_id, provider, session_ref, customer_ref, subscription_ref, payment_intent_ref, invoice_ref, mode, period, currency, method, status, completed_at
			) VALUES ($1,$2,$3,'stripe',$4,$5,$6,$7,$8,$9,$10,$11,'card','completed',now())
			ON CONFLICT (session_ref) DO UPDATE SET
				customer_ref = CASE WHEN EXCLUDED.customer_ref <> '' THEN EXCLUDED.customer_ref ELSE billing_checkout_sessions.customer_ref END,
				subscription_ref = CASE WHEN EXCLUDED.subscription_ref <> '' THEN EXCLUDED.subscription_ref ELSE billing_checkout_sessions.subscription_ref END,
				payment_intent_ref = CASE WHEN EXCLUDED.payment_intent_ref <> '' THEN EXCLUDED.payment_intent_ref ELSE billing_checkout_sessions.payment_intent_ref END,
				invoice_ref = CASE WHEN EXCLUDED.invoice_ref <> '' THEN EXCLUDED.invoice_ref ELSE billing_checkout_sessions.invoice_ref END,
				status = 'completed',
				completed_at = COALESCE(billing_checkout_sessions.completed_at, now())
		`, id.NewV7(), wid, planID, sessRef, obj.Customer, subRef, obj.PaymentIntent, obj.Invoice, mode, period, strings.ToUpper(nonEmpty(obj.Currency, "USD")))
	}

	// 订阅首单：建立 subscriptions 关联，并认领回填预建账单的 subscription_id / payment_intent_ref / invoice_ref（杜绝首单重复建账单）
	if subRef != "" {
		periodStart := eventTime
		periodEnd := eventTime.AddDate(0, 1, 0)
		if period == "year" {
			periodEnd = eventTime.AddDate(1, 0, 0)
		}
		var subID uuid.UUID
		err := pgtx.QueryRow(ctx, `
			INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end)
			VALUES ($1,$2,$3,'stripe',$4,$5,'active',$6,$7,$8,false)
			ON CONFLICT (provider, external_id) DO UPDATE SET
				customer_ref = CASE WHEN EXCLUDED.customer_ref <> '' THEN EXCLUDED.customer_ref ELSE subscriptions.customer_ref END
			RETURNING id
		`, id.NewV7(), wid, planID, subRef, obj.Customer, mode, periodStart, periodEnd).Scan(&subID)
		if err != nil {
			return false, err
		}
		// 回填绑定的预建待付账单，确保随后到达的 invoice.paid 能准确认领原账单
		var claimedPreInvID uuid.UUID
		if sessInvID != nil && *sessInvID != uuid.Nil {
			claimedPreInvID = *sessInvID
		} else if sessRef != "" {
			_ = pgtx.QueryRow(ctx, `
				SELECT id FROM invoices
				WHERE workspace_id = $1 AND checkout_session_ref = $2 AND status IN ('unpaid', 'overdue', 'open')
				ORDER BY created_at DESC LIMIT 1
			`, wid, sessRef).Scan(&claimedPreInvID)
		}
		if claimedPreInvID != uuid.Nil {
			_, _ = pgtx.Exec(ctx, `
				UPDATE invoices
				SET subscription_id = COALESCE(subscription_id, $2),
				    payment_intent_ref = CASE WHEN $3 <> '' AND payment_intent_ref = '' THEN $3 ELSE payment_intent_ref END,
				    provider_ref = CASE
				        WHEN $4 <> '' AND (provider_ref LIKE 'pending:%' OR provider_ref = '')
				             AND NOT EXISTS (SELECT 1 FROM invoices WHERE provider_ref = $4)
				        THEN $4 ELSE provider_ref END
				WHERE id = $1 AND workspace_id = $5 AND status IN ('unpaid', 'overdue', 'open')
			`, claimedPreInvID, subID, obj.PaymentIntent, strings.TrimSpace(obj.Invoice), wid)
		}
		return false, nil
	}

	// 单次预付首单/续费：若 payment_status=paid，复用共享 fulfillPrepaidOrder 执行串行锁、幂等与同套餐顺延
	if mode == "prepaid" && strings.EqualFold(obj.PaymentStatus, "paid") {
		invRef := obj.Invoice
		if invRef == "" {
			invRef = sessRef
		}
		amt := obj.AmountTotal
		if amt == 0 {
			amt = obj.AmountPaid
		}
		cur := strings.ToUpper(nonEmpty(obj.Currency, "USD"))
		return false, s.fulfillPrepaidOrder(ctx, pgtx, prepaidFulfillParams{
			WorkspaceID:      wid,
			PlanID:           planID,
			SessionRef:       sessRef,
			InvoiceRef:       invRef,
			PaymentIntentRef: obj.PaymentIntent,
			ChargeRef:        obj.Charge,
			SourceKey:        "stripe:cs:" + sessRef,
			Period:           period,
			Currency:         cur,
			AmountMinor:      amt,
			EventTime:        eventTime,
			CompleteSession:  false,
		})
	}
	return false, nil
}

func (s *Service) resolvePlanID(ctx context.Context, pgtx pgx.Tx, obj stripeEventObject) (uuid.UUID, bool) {
	if raw := obj.Meta("plan_id"); raw != "" {
		if idVal, err := uuid.Parse(raw); err == nil {
			var exists bool
			_ = pgtx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM plan_versions WHERE id=$1)`, idVal).Scan(&exists)
			if exists {
				return idVal, true
			}
		}
	}
	if tier := obj.Meta("tier"); tier != "" {
		var idVal uuid.UUID
		if err := pgtx.QueryRow(ctx, `SELECT id FROM plan_versions WHERE tier=$1 ORDER BY revision DESC LIMIT 1`, tier).Scan(&idVal); err == nil {
			return idVal, true
		}
	}
	return uuid.Nil, false
}

func (s *Service) handleInvoicePaid(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, evID string, obj stripeEventObject, eventTime time.Time) (bool, error) {
	invRef := obj.ID
	if invRef == "" {
		return false, errBadStripeRef
	}
	subRef := obj.SubscriptionID()
	cur := strings.ToUpper(strings.TrimSpace(obj.Currency))
	if cur == "" {
		cur = "USD"
	}
	periodStart, periodEnd := obj.EffectivePeriod(eventTime)

	planID, ok := s.resolvePlanID(ctx, pgtx, obj)
	if !ok && subRef != "" {
		_ = pgtx.QueryRow(ctx, `SELECT plan_id FROM subscriptions WHERE provider='stripe' AND external_id=$1`, subRef).Scan(&planID)
		ok = planID != uuid.Nil
	}
	if !ok {
		_ = pgtx.QueryRow(ctx, `SELECT plan_id FROM workspaces WHERE id = $1`, wid).Scan(&planID)
	}
	mode := obj.Meta("mode")
	if mode != "prepaid" {
		mode = "recurring"
	}

	// AT-055 乱序防线 1：先按 provider_ref 精确查找该发票
	var (
		existingInvID      uuid.UUID
		existingInvStatus  string
		existingInvCur     string
		existingInvAmt     int64
		existingInvCredit  int64
		existingInvSessRef string
		claimedPreInv      bool
		boundSessRef       string
		boundSessCur       string
		boundSessAmt       int64
		hasBoundSess       bool
	)
	invErr := pgtx.QueryRow(ctx, `
		SELECT id, status, currency, amount_minor, credit_applied_minor, COALESCE(checkout_session_ref, '')
		FROM invoices WHERE provider_ref = $1 FOR UPDATE
	`, invRef).Scan(&existingInvID, &existingInvStatus, &existingInvCur, &existingInvAmt, &existingInvCredit, &existingInvSessRef)
	invNotFound := errors.Is(invErr, pgx.ErrNoRows)

	// [P0-09] 若按 provider_ref 未命中，尝试认领首单预建待付账单（避免重复生成第二张账单）
	var existingSubID uuid.UUID
	var hasExistingSub bool
	if subRef != "" {
		if qErr := pgtx.QueryRow(ctx, `SELECT id FROM subscriptions WHERE provider='stripe' AND external_id=$1`, subRef).Scan(&existingSubID); qErr == nil {
			hasExistingSub = true
		}
	}
	if invNotFound {
		var candInvID uuid.UUID
		if subRef != "" {
			if qErr := pgtx.QueryRow(ctx, `
				SELECT session_ref, invoice_id, currency, amount_minor
				FROM billing_checkout_sessions
				WHERE workspace_id = $1 AND provider = 'stripe'
				  AND (invoice_ref = $2 OR subscription_ref = $3)
				  AND invoice_id IS NOT NULL
				ORDER BY created_at DESC LIMIT 1
			`, wid, invRef, subRef).Scan(&boundSessRef, &candInvID, &boundSessCur, &boundSessAmt); qErr == nil && candInvID != uuid.Nil {
				hasBoundSess = true
			}
		}
		if candInvID == uuid.Nil {
			if qErr := pgtx.QueryRow(ctx, `
				SELECT session_ref, invoice_id, currency, amount_minor
				FROM billing_checkout_sessions
				WHERE workspace_id = $1 AND provider = 'stripe' AND invoice_ref = $2 AND invoice_id IS NOT NULL
				ORDER BY created_at DESC LIMIT 1
			`, wid, invRef).Scan(&boundSessRef, &candInvID, &boundSessCur, &boundSessAmt); qErr == nil && candInvID != uuid.Nil {
				hasBoundSess = true
			}
		}
		if candInvID == uuid.Nil && hasExistingSub {
			_ = pgtx.QueryRow(ctx, `
				SELECT id FROM invoices
				WHERE workspace_id = $1 AND subscription_id = $2
				  AND status IN ('unpaid', 'overdue', 'open')
				  AND (provider_ref LIKE 'pending:%' OR provider_ref = '')
				ORDER BY created_at DESC LIMIT 1
			`, wid, existingSubID).Scan(&candInvID)
		}
		if candInvID == uuid.Nil {
			if metaSess := obj.Meta("session_ref"); metaSess != "" {
				_ = pgtx.QueryRow(ctx, `
					SELECT id FROM invoices
					WHERE workspace_id = $1 AND checkout_session_ref = $2
					  AND status IN ('unpaid', 'overdue', 'open')
					  AND (provider_ref LIKE 'pending:%' OR provider_ref = '')
					ORDER BY created_at DESC LIMIT 1
				`, wid, metaSess).Scan(&candInvID)
			}
		}
		if candInvID != uuid.Nil {
			var cErr error
			cErr = pgtx.QueryRow(ctx, `
				SELECT id, status, currency, amount_minor, credit_applied_minor, COALESCE(checkout_session_ref, '')
				FROM invoices
				WHERE id = $1 AND workspace_id = $2
				  AND status IN ('unpaid', 'overdue', 'open')
				  AND (provider_ref LIKE 'pending:%' OR provider_ref = '')
				FOR UPDATE
			`, candInvID, wid).Scan(&existingInvID, &existingInvStatus, &existingInvCur, &existingInvAmt, &existingInvCredit, &existingInvSessRef)
			if cErr == nil {
				invNotFound = false
				claimedPreInv = true
			}
		}
	}
	invIsRefunded := !invNotFound && (existingInvStatus == "refunded" || existingInvStatus == "partially_refunded")

	// AT-055 乱序防线 2：检查该订阅是否已有更晚的失败/取消事件
	var latestBadAt *time.Time
	if subRef != "" {
		var maxUnix int64
		_ = pgtx.QueryRow(ctx, `
			SELECT COALESCE(MAX((minimal_payload->>'event_created')::bigint), 0)
			FROM provider_events
			WHERE provider = 'stripe'
			  AND kind IN ('charge.refunded', 'invoice.payment_failed', 'customer.subscription.deleted')
			  AND (object_ref = $1 OR object_ref = $2 OR minimal_payload->>'object_id' = $1)
		`, subRef, invRef).Scan(&maxUnix)
		if maxUnix > 0 {
			t := time.Unix(maxUnix, 0).UTC()
			latestBadAt = &t
		}
	}
	// 也检查任意针对该发票的退款记录（仅在 subRef 非空时才匹配 subRef，避免空串误判 stale 丢单）
	var hasRefundEvent bool
	_ = pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM provider_events
			WHERE provider = 'stripe'
			  AND kind = 'charge.refunded'
			  AND (object_ref = $1 OR ($2 <> '' AND object_ref = $2))
		)
	`, invRef, subRef).Scan(&hasRefundEvent)

	stale := invIsRefunded || hasRefundEvent || (latestBadAt != nil && !eventTime.After(*latestBadAt))

	// [P2] 履约前核对货币与实付金额（仅针对未处于终态且有关联预建账单/首单会话的回调）
	if !stale && !invNotFound {
		// 若尚未读取到该账单绑定的首单会话，尝试通过 invoice_id / invoice_ref / checkout_session_ref 反查
		if !hasBoundSess {
			if qErr := pgtx.QueryRow(ctx, `
				SELECT session_ref, currency, amount_minor
				FROM billing_checkout_sessions
				WHERE workspace_id = $1 AND provider = 'stripe'
				  AND (invoice_id = $2 OR invoice_ref = $3 OR ($4 <> '' AND session_ref = $4))
				ORDER BY created_at DESC LIMIT 1
			`, wid, existingInvID, invRef, existingInvSessRef).Scan(&boundSessRef, &boundSessCur, &boundSessAmt); qErr == nil {
				hasBoundSess = true
			}
		}
		if hasBoundSess && boundSessAmt > 0 {
			normSessCur := strings.ToUpper(strings.TrimSpace(boundSessCur))
			if obj.AmountPaid != boundSessAmt || (normSessCur != "" && cur != normSessCur) {
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: "billing.callback_amount_mismatch", ObjectKind: "invoice", ObjectID: &existingInvID,
					RequestID: nonEmpty(evID, id.NewV7().String()),
					Facts: map[string]any{
						"provider": "stripe", "event_type": "invoice.paid",
						"provider_ref": invRef, "session_ref": boundSessRef,
						"expected_minor": boundSessAmt, "paid_minor": obj.AmountPaid,
						"expected_currency": normSessCur, "paid_currency": cur,
					},
				})
				return true, nil
			}
		}
		if (existingInvStatus == "unpaid" || existingInvStatus == "overdue" || existingInvStatus == "open") && existingInvAmt > 0 {
			expectedPayable := existingInvAmt - existingInvCredit
			if expectedPayable < 0 {
				expectedPayable = 0
			}
			normInvCur := strings.ToUpper(strings.TrimSpace(existingInvCur))
			if obj.AmountPaid != expectedPayable || (normInvCur != "" && cur != normInvCur) {
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: "billing.callback_amount_mismatch", ObjectKind: "invoice", ObjectID: &existingInvID,
					RequestID: nonEmpty(evID, id.NewV7().String()),
					Facts: map[string]any{
						"provider": "stripe", "event_type": "invoice.paid",
						"provider_ref": invRef, "invoice_id": existingInvID.String(),
						"expected_minor": expectedPayable, "paid_minor": obj.AmountPaid,
						"expected_currency": normInvCur, "paid_currency": cur,
					},
				})
				return true, nil
			}
		}
	}

	// 确保订阅记录存在
	var subID *uuid.UUID
	if subRef != "" {
		var sid uuid.UUID
		var subStatus string
		sErr := pgtx.QueryRow(ctx, `SELECT id, status FROM subscriptions WHERE provider='stripe' AND external_id=$1 FOR UPDATE`, subRef).Scan(&sid, &subStatus)
		if sErr == pgx.ErrNoRows {
			sid = id.NewV7()
			initialStatus := "active"
			if stale {
				initialStatus = "canceled"
			}
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end)
				VALUES ($1,$2,$3,'stripe',$4,$5,$6,$7,$8,$9,$10)
			`, sid, wid, planID, subRef, obj.Customer, initialStatus, mode, periodStart, periodEnd, obj.CancelAtEnd); err != nil {
				return false, err
			}
		} else if sErr == nil && !stale && subStatus != "canceled" {
			if _, err := pgtx.Exec(ctx, `
				UPDATE subscriptions SET plan_id=$2, status='active', period_start=$3, period_end=$4, cancel_at_end=$5
				WHERE id=$1
			`, sid, planID, periodStart, periodEnd, obj.CancelAtEnd); err != nil {
				return false, err
			}
		}
		subID = &sid
	}

	// 幂等创建或认领回填发票记录（不覆盖 refunded/partially_refunded 终态）
	if invNotFound {
		existingInvID = id.NewV7()
		invStatus := "paid"
		if stale {
			invStatus = "refunded"
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO invoices (
				id, workspace_id, subscription_id, provider_ref, payment_intent_ref, charge_ref,
				subtotal_minor, amount_minor, paid_minor, currency, status, payment_method, paid_at
			)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,'card',$11)
			ON CONFLICT (provider_ref) DO NOTHING
		`, existingInvID, wid, subID, invRef, obj.PaymentIntent, obj.Charge, obj.AmountPaid, obj.AmountPaid, cur, invStatus, eventTime); err != nil {
			return false, err
		}
	} else {
		if stale {
			_, _ = pgtx.Exec(ctx, `
				UPDATE invoices SET
					subscription_id = COALESCE(subscription_id, $4),
					payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
					charge_ref = CASE WHEN $3 <> '' THEN $3 ELSE charge_ref END
				WHERE id = $1
			`, existingInvID, obj.PaymentIntent, obj.Charge, subID)
		} else {
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices SET
					provider_ref = CASE WHEN provider_ref LIKE 'pending:%' OR provider_ref = '' THEN $6 ELSE provider_ref END,
					subscription_id = COALESCE(subscription_id, $7),
					status = 'paid',
					paid_at = COALESCE(paid_at, $4),
					paid_minor = CASE WHEN $5 > 0 THEN $5 ELSE paid_minor END,
					payment_intent_ref = CASE WHEN $2 <> '' THEN $2 ELSE payment_intent_ref END,
					charge_ref = CASE WHEN $3 <> '' THEN $3 ELSE charge_ref END
				WHERE id = $1 AND status NOT IN ('refunded', 'partially_refunded')
			`, existingInvID, obj.PaymentIntent, obj.Charge, eventTime, obj.AmountPaid, invRef, subID); err != nil {
				return false, err
			}
			if claimedPreInv {
				_, _ = pgtx.Exec(ctx, `
					UPDATE billing_checkout_sessions
					SET invoice_id = COALESCE(invoice_id, $2),
					    invoice_ref = CASE WHEN $3 <> '' THEN $3 ELSE invoice_ref END,
					    subscription_ref = CASE WHEN $4 <> '' THEN $4 ELSE subscription_ref END,
					    payment_intent_ref = CASE WHEN $5 <> '' THEN $5 ELSE payment_intent_ref END,
					    status = 'completed',
					    completed_at = COALESCE(completed_at, now())
					WHERE workspace_id = $1
					  AND provider = 'stripe'
					  AND (invoice_id = $2 OR ($6 <> '' AND session_ref = $6))
				`, wid, existingInvID, invRef, subRef, obj.PaymentIntent, nonEmpty(boundSessRef, existingInvSessRef))
			}
		}
	}

	if stale {
		// 记录乱序忽略审计，绝不复活已退/失败/取消权益
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "system",
			Event: "billing.stale_paid_ignored", ObjectKind: "invoice", ObjectID: &existingInvID,
			RequestID: id.NewV7().String(),
			Facts:     map[string]any{"provider_ref": invRef, "reason": "out_of_order_after_refund_or_failure"},
		})
		return false, nil
	}

	// 激活空间套餐与权益（幂等 source_key）
	sourceKey := "stripe:" + invRef
	if subRef != "" {
		sourceKey = "stripe:" + subRef
	}
	benefits, _ := json.Marshal(map[string]any{"plan_id": planID.String(), "mode": mode})
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO entitlements (id, workspace_id, source_key, benefits, starts_at, ends_at)
		VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (workspace_id, source_key)
		DO UPDATE SET benefits = EXCLUDED.benefits, ends_at = EXCLUDED.ends_at
	`, id.NewV7(), wid, sourceKey, benefits, periodStart, periodEnd); err != nil {
		return false, err
	}
	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wid, planID); err != nil {
		return false, err
	}
	_, _ = audit.Record(ctx, pgtx, audit.Entry{
		WorkspaceID: &wid, ActorKind: "system",
		Event: "billing.invoice_paid", ObjectKind: "invoice", ObjectID: &existingInvID,
		RequestID: id.NewV7().String(),
		Facts:     map[string]any{"provider_ref": invRef, "amount_minor": obj.AmountPaid, "currency": cur},
	})
	s.enqueueOwnerBillingMail(ctx, pgtx, wid, "paid", "billing_paid:"+invRef, map[string]string{
		"amount":  formatMoneyMinor(cur, obj.AmountPaid),
		"ref":     invRef,
		"expires": periodEnd.UTC().Format("2006-01-02"),
	})
	return false, nil
}

func (s *Service) handleInvoiceFailed(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, obj stripeEventObject, eventTime time.Time) error {
	subRef := obj.SubscriptionID()
	if subRef != "" {
		_, _ = pgtx.Exec(ctx, `
			UPDATE subscriptions SET status = 'past_due'
			WHERE provider='stripe' AND external_id=$1 AND status <> 'canceled'
		`, subRef)
	}
	invRef := obj.ID
	if invRef != "" {
		amt := obj.AmountPaid
		if amt == 0 && obj.AmountDue > 0 {
			amt = obj.AmountDue
		}
		_, _ = pgtx.Exec(ctx, `
			INSERT INTO invoices (id, workspace_id, provider_ref, amount_minor, currency, status)
			VALUES ($1,$2,$3,$4,$5,'open')
			ON CONFLICT (provider_ref) DO UPDATE SET status = CASE WHEN invoices.status IN ('paid','refunded','partially_refunded') THEN invoices.status ELSE 'open' END
		`, id.NewV7(), wid, invRef, amt, strings.ToUpper(nonEmpty(obj.Currency, "USD")))
	}
	_, _ = audit.Record(ctx, pgtx, audit.Entry{
		WorkspaceID: &wid, ActorKind: "system",
		Event: "billing.payment_failed", ObjectKind: "workspace", ObjectID: &wid,
		RequestID: id.NewV7().String(),
		Facts:     map[string]any{"provider_ref": invRef, "at": eventTime.Format(time.RFC3339)},
	})
	refLabel := invRef
	if refLabel == "" {
		refLabel = subRef
	}
	if refLabel == "" {
		refLabel = wid.String()[:8]
	}
	s.enqueueOwnerBillingMail(ctx, pgtx, wid, "payment_failed", "billing_payment_failed:"+refLabel+":"+eventTime.UTC().Format("20060102"), map[string]string{
		"ref":     refLabel,
		"expires": eventTime.UTC().AddDate(0, 0, 7).Format("2006-01-02"),
	})
	return nil
}

func (s *Service) handleChargeRefunded(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, evID string, obj stripeEventObject, eventTime time.Time) error {
	invRef := obj.Invoice
	if invRef == "" {
		invRef = obj.ID
	}
	chargeRef := strings.TrimSpace(obj.Charge)
	if chargeRef == "" && strings.HasPrefix(obj.ID, "ch_") {
		chargeRef = obj.ID
	}
	subRef := obj.SubscriptionID()
	freePlanID := uuid.MustParse(freePlanIDStr)

	var invID uuid.UUID
	var subUUID *uuid.UUID
	var invProviderRef, checkoutSessionRef, invType, invCurrency string
	var amountMinor int64
	err := pgtx.QueryRow(ctx, `
		SELECT id, subscription_id, provider_ref, COALESCE(checkout_session_ref, ''), COALESCE(invoice_type, 'plan'), currency, amount_minor FROM invoices
		WHERE workspace_id = $4
		  AND (provider_ref = $1 OR ($2 <> '' AND charge_ref = $2) OR ($3 <> '' AND payment_intent_ref = $3))
		ORDER BY created_at DESC LIMIT 1 FOR UPDATE
	`, invRef, chargeRef, obj.PaymentIntent, wid).Scan(&invID, &subUUID, &invProviderRef, &checkoutSessionRef, &invType, &invCurrency, &amountMinor)
	refundAmt := obj.AmountRefunded
	if refundAmt <= 0 {
		refundAmt = obj.Amount
	}
	if err == pgx.ErrNoRows {
		// AT-055：refund 先于 invoice.paid 到达，先写入终态发票占位并立刻收回权益
		invID = id.NewV7()
		amt := refundAmt
		if amt < 0 {
			amt = 0
		}
		invType = "plan"
		invCurrency = strings.ToUpper(nonEmpty(obj.Currency, "USD"))
		_, err = pgtx.Exec(ctx, `
			INSERT INTO invoices (id, workspace_id, provider_ref, amount_minor, currency, status)
			VALUES ($1,$2,$3,$4,$5,'refunded')
		`, invID, wid, invRef, amt, invCurrency)
		if err != nil {
			return err
		}
		invProviderRef = invRef
		amountMinor = amt
	} else if err != nil {
		return err
	}

	fullRefund := amountMinor == 0 || refundAmt >= amountMinor
	newInvStatus := "partially_refunded"
	if fullRefund {
		newInvStatus = "refunded"
	}
	if _, err := pgtx.Exec(ctx, `UPDATE invoices SET status = $2 WHERE id = $1`, invID, newInvStatus); err != nil {
		return err
	}
	refundKey := strings.TrimSpace(evID)
	if refundKey == "" {
		refundKey = obj.ID
	}
	// 解析 obj.Refunds.Data[i].ID 作为真实 provider_ref（与 HandleRefundInvoice 写入的 re_xxx 严格统一去重），仅无明细时回退 evID
	var newlyInsertedRefundMinor int64
	if len(obj.Refunds.Data) > 0 {
		for _, rd := range obj.Refunds.Data {
			rID := strings.TrimSpace(rd.ID)
			if rID == "" || rd.Amount <= 0 {
				continue
			}
			if rd.Status != "" && !strings.EqualFold(rd.Status, "succeeded") {
				continue
			}
			rReason := strings.TrimSpace(rd.Reason)
			if rReason == "" {
				rReason = "stripe_charge_refunded"
			}
			tag, insErr := pgtx.Exec(ctx, `
				INSERT INTO refunds (id, invoice_id, amount_minor, provider_ref, reason, status, destination)
				VALUES ($1,$2,$3,$4,$5,'succeeded','original')
				ON CONFLICT (provider_ref) DO NOTHING
			`, id.NewV7(), invID, rd.Amount, rID, rReason)
			if insErr != nil {
				return insErr
			}
			if tag.RowsAffected() > 0 {
				newlyInsertedRefundMinor += rd.Amount
			}
		}
	} else if refundAmt > 0 {
		tag, insErr := pgtx.Exec(ctx, `
			INSERT INTO refunds (id, invoice_id, amount_minor, provider_ref, reason, status, destination)
			VALUES ($1,$2,$3,$4,'stripe_charge_refunded','succeeded','original')
			ON CONFLICT (provider_ref) DO NOTHING
		`, id.NewV7(), invID, refundAmt, "re_"+refundKey)
		if insErr != nil {
			return insErr
		}
		if tag.RowsAffected() > 0 {
			newlyInsertedRefundMinor += refundAmt
		}
	}
	// 充值账单在 Stripe 后台发起退款时同步扣回客户余额（避免资金已退但余额未扣）
	if invType == "topup" && newlyInsertedRefundMinor > 0 {
		curLabel := strings.ToUpper(strings.TrimSpace(invCurrency))
		if curLabel != "CNY" && curLabel != "USD" {
			curLabel = "USD"
		}
		var topupUserID uuid.UUID
		uErr := pgtx.QueryRow(ctx, `
			SELECT user_id FROM credit_ledger
			WHERE invoice_id = $1 AND kind = 'topup'
			ORDER BY created_at DESC LIMIT 1
		`, invID).Scan(&topupUserID)
		if errors.Is(uErr, pgx.ErrNoRows) {
			uErr = pgtx.QueryRow(ctx, `
				SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
			`, wid).Scan(&topupUserID)
		}
		if uErr == nil && topupUserID != uuid.Nil {
			var curBal int64
			_ = pgtx.QueryRow(ctx, `
				SELECT balance_minor FROM credit_accounts WHERE user_id = $1 AND currency = $2 FOR UPDATE
			`, topupUserID, curLabel).Scan(&curBal)
			deduct := newlyInsertedRefundMinor
			shortfall := int64(0)
			if curBal < deduct {
				shortfall = deduct - curBal
				deduct = curBal
			}
			if deduct > 0 {
				nextBal := curBal - deduct
				if _, err := pgtx.Exec(ctx, `
					UPDATE credit_accounts SET balance_minor = $3, updated_at = now()
					WHERE user_id = $1 AND currency = $2
				`, topupUserID, curLabel, nextBal); err != nil {
					return err
				}
				_, _ = pgtx.Exec(ctx, `
					INSERT INTO credit_ledger (
						id, user_id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor,
						kind, reason, actor_kind, created_at
					) VALUES ($1, $2, $3, $4, $5, $6, $7, 'admin_deduct', $8, 'system', now())
				`, id.NewV7(), topupUserID, wid, invID, curLabel, -deduct, nextBal, "Stripe 后台充值退款自动扣回余额："+refundKey)
			}
			if shortfall > 0 {
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					WorkspaceID: &wid, ActorKind: "system",
					Event: "billing.topup_refund_clawback_shortfall", ObjectKind: "invoice", ObjectID: &invID,
					RequestID: id.NewV7().String(),
					Facts:     map[string]any{"provider_ref": invRef, "refunded_minor": newlyInsertedRefundMinor, "deducted_minor": deduct, "shortfall_minor": shortfall},
				})
			}
		}
	}
	if fullRefund && invType == "plan" {
		// 检查该订阅是否还有其他更晚且仍已支付（未退款）的账单，避免退单期历史账单误作废整个活跃订阅
		var hasNewerPaidSubInvoice bool
		if subUUID != nil {
			_ = pgtx.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM invoices
					WHERE subscription_id = $1 AND id <> $2 AND status = 'paid'
					  AND COALESCE(paid_at, created_at) > COALESCE((SELECT COALESCE(paid_at, created_at) FROM invoices WHERE id = $2), to_timestamp(0))
				)
			`, *subUUID, invID).Scan(&hasNewerPaidSubInvoice)
		}
		matchedSubExt := subRef
		if !hasNewerPaidSubInvoice {
			if subRef != "" {
				_, _ = pgtx.Exec(ctx, `
					UPDATE subscriptions SET status = 'canceled', cancel_at_end = true
					WHERE provider='stripe' AND external_id=$1 AND workspace_id=$2
				`, subRef, wid)
			} else if subUUID != nil {
				_ = pgtx.QueryRow(ctx, `
					UPDATE subscriptions SET status = 'canceled', cancel_at_end = true
					WHERE id=$1 AND workspace_id=$2
					RETURNING external_id
				`, *subUUID, wid).Scan(&matchedSubExt)
			}
		}
		// 仅撤销与被退发票匹配的权益（标记 benefits.status='refunded'），口径与 staff.buildInvoiceRevokeSourceKeys 完全一致
		subExtForKeys := ""
		if !hasNewerPaidSubInvoice {
			subExtForKeys = matchedSubExt
		}
		matchKeys := buildStripeRefundMatchKeys(invID, invProviderRef, invRef, checkoutSessionRef, subExtForKeys)
		if len(matchKeys) > 0 {
			_, _ = pgtx.Exec(ctx, `
				UPDATE entitlements
				SET ends_at = LEAST(COALESCE(ends_at, $2), $2),
				    benefits = COALESCE(benefits, '{}'::jsonb) || jsonb_build_object('status', 'refunded', 'refunded_at', $3::text)
				WHERE workspace_id = $1 AND source_key = ANY($4)
			`, wid, eventTime, eventTime.UTC().Format(time.RFC3339), matchKeys)
		}
		nextPlanID, err := recomputeWorkspacePlan(ctx, pgtx, wid, freePlanID, eventTime)
		if err != nil {
			return err
		}
		if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wid, nextPlanID); err != nil {
			return err
		}
	}
	_, _ = audit.Record(ctx, pgtx, audit.Entry{
		WorkspaceID: &wid, ActorKind: "system",
		Event: "billing.charge_refunded", ObjectKind: "invoice", ObjectID: &invID,
		RequestID: id.NewV7().String(),
		Facts:     map[string]any{"provider_ref": invRef, "amount_refunded": refundAmt, "full": fullRefund},
	})
	if refundAmt > 0 {
		s.enqueueOwnerBillingMail(ctx, pgtx, wid, "refunded", "billing_refunded:"+refundKey, map[string]string{
			"amount": formatMoneyMinor(obj.Currency, refundAmt),
			"ref":    invRef,
		})
	}
	return nil
}

func (s *Service) handleSubscriptionUpdated(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, obj stripeEventObject, _ time.Time) error {
	if obj.ID == "" {
		return nil
	}
	st := obj.Status
	if st == "" {
		st = "active"
	}
	_, _ = pgtx.Exec(ctx, `
		UPDATE subscriptions SET status = $2, cancel_at_end = $3
		WHERE provider='stripe' AND external_id=$1 AND workspace_id=$4
	`, obj.ID, st, obj.CancelAtEnd, wid)
	return nil
}

// handleSubscriptionDeleted 执行降级超额保护（AT-057）：仅降回 Free 与记录超额清单，绝不删除文件或释放域名。
func (s *Service) handleSubscriptionDeleted(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, obj stripeEventObject, eventTime time.Time) error {
	freePlanID := uuid.MustParse(freePlanIDStr)
	if obj.ID != "" {
		_, _ = pgtx.Exec(ctx, `
			UPDATE subscriptions SET status = 'canceled', cancel_at_end = true
			WHERE provider='stripe' AND external_id=$1 AND workspace_id=$2
		`, obj.ID, wid)
		_, _ = pgtx.Exec(ctx, `
			UPDATE entitlements SET ends_at = $3
			WHERE workspace_id = $1 AND source_key = $2
		`, wid, "stripe:"+obj.ID, eventTime)
	}
	nextPlanID, err := recomputeWorkspacePlan(ctx, pgtx, wid, freePlanID, eventTime)
	if err != nil {
		return err
	}
	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, wid, nextPlanID); err != nil {
		return err
	}

	var filesKept, domainsKept int64
	_ = pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM files WHERE workspace_id=$1 AND deleted_at IS NULL`, wid).Scan(&filesKept)
	_ = pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE workspace_id=$1 AND state NOT IN ('released','detaching')`, wid).Scan(&domainsKept)

	_, _ = audit.Record(ctx, pgtx, audit.Entry{
		WorkspaceID: &wid, ActorKind: "system",
		Event: "billing.downgraded_assets_preserved", ObjectKind: "workspace", ObjectID: &wid,
		RequestID: id.NewV7().String(),
		Facts:     map[string]any{"files_preserved": filesKept, "domains_preserved": domainsKept},
	})
	subKey := obj.ID
	if subKey == "" {
		subKey = wid.String()[:8]
	}
	s.enqueueOwnerBillingMail(ctx, pgtx, wid, "downgrade", "billing_downgrade:"+subKey+":"+eventTime.UTC().Format("20060102"), map[string]string{
		"time": eventTime.UTC().Format("2006-01-02 15:04 UTC"),
	})
	return nil
}

func buildStripeRefundMatchKeys(invID uuid.UUID, invProviderRef, invRef, checkoutSessionRef, matchedSubExt string) []string {
	seen := make(map[string]bool)
	var keys []string
	add := func(k string) {
		k = strings.TrimSpace(k)
		if k != "" && !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	if invID != uuid.Nil {
		add("inv:" + invID.String())
		add("invoice_waive:" + invID.String())
		add("invoice_mark_paid:" + invID.String())
	}
	if sess := strings.TrimSpace(checkoutSessionRef); sess != "" {
		add("stripe:cs:" + sess)
		add("alipay:cs:" + sess)
		add("wechat:cs:" + sess)
		add("cs:" + sess)
	}
	for _, cand := range []string{invProviderRef, invRef} {
		cand = strings.TrimSpace(cand)
		if cand != "" {
			add("stripe:cs:" + cand)
			add("stripe:" + cand)
			add(cand)
		}
	}
	if subExt := strings.TrimSpace(matchedSubExt); subExt != "" {
		add("stripe:" + subExt)
	}
	return keys
}

func nonEmpty(v, fallback string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return fallback
	}
	return v
}

func tierRank(tier string) int {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "enterprise":
		return 5
	case "business":
		return 4
	case "pro":
		return 3
	case "lite":
		return 2
	case "free":
		return 1
	default:
		return 0
	}
}

// recomputeWorkspacePlan 根据工作空间剩余有效权益与活跃订阅重算最高套餐（enterprise>business>pro>lite>free）。
func recomputeWorkspacePlan(ctx context.Context, pgtx pgx.Tx, wid, freePlanID uuid.UUID, at time.Time) (uuid.UUID, error) {
	bestID := freePlanID
	bestRank := tierRank("free")

	// 1. 检查已生效（starts_at <= at）、未到期且未被标记 expired/refunded 的权益
	rows, err := pgtx.Query(ctx, `
		SELECT COALESCE(e.benefits->>'plan_id', ''), COALESCE(pv.tier, '')
		FROM entitlements e
		LEFT JOIN plan_versions pv ON pv.id::text = e.benefits->>'plan_id'
		WHERE e.workspace_id = $1
		  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		  AND e.starts_at <= $2
		  AND (e.ends_at IS NULL OR e.ends_at > $2)
	`, wid, at)
	if err != nil {
		return uuid.Nil, err
	}
	for rows.Next() {
		var rawPlan, tier string
		if rows.Scan(&rawPlan, &tier) == nil {
			if pid, pErr := uuid.Parse(strings.TrimSpace(rawPlan)); pErr == nil {
				if r := tierRank(tier); r > bestRank {
					bestRank = r
					bestID = pid
				}
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return uuid.Nil, err
	}

	// 2. 检查活跃订阅
	subRows, err := pgtx.Query(ctx, `
		SELECT s.plan_id, pv.tier
		FROM subscriptions s
		JOIN plan_versions pv ON pv.id = s.plan_id
		WHERE s.workspace_id = $1
		  AND s.status IN ('active', 'trialing', 'past_due')
		  AND s.period_end > $2
	`, wid, at)
	if err != nil {
		return uuid.Nil, err
	}
	for subRows.Next() {
		var pid uuid.UUID
		var tier string
		if subRows.Scan(&pid, &tier) == nil {
			if r := tierRank(tier); r > bestRank {
				bestRank = r
				bestID = pid
			}
		}
	}
	subRows.Close()
	return bestID, subRows.Err()
}
