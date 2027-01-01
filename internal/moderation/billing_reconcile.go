package moderation

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/tx"
)

const (
	billingFreePlanIDStr       = "00000000-0000-4000-8000-000000000051"
	ambiguousRenewalAmountText = "以账单页核对为准的续费金额"
)

// BillingReconciler 定期扫描即将到期或已设为期末取消的订阅、预付权益到期提醒、未来权益生效切换与权益过期回收（AT-057）。
type BillingReconciler struct {
	Pool          *pgxpool.Pool
	Cipher        *crypto.Cipher
	AppOrigin     string
	WebOrigin     string
	Logger        *slog.Logger
	Now           func() time.Time
	enqueueMailFn func(ctx context.Context, q messaging.QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req messaging.MailRequest) (messaging.MailEnqueueStatus, error)
}

func (r *BillingReconciler) nowUTC() time.Time {
	if r != nil && r.Now != nil {
		return r.Now().UTC()
	}
	return time.Now().UTC()
}

func (r *BillingReconciler) enqueueUserMail(ctx context.Context, q messaging.QueryExecer, userID uuid.UUID, req messaging.MailRequest) (messaging.MailEnqueueStatus, error) {
	if r.enqueueMailFn != nil {
		return r.enqueueMailFn(ctx, q, r.Cipher, userID, req)
	}
	return messaging.EnqueueUserMailDetailed(ctx, q, r.Cipher, userID, req)
}

// ReconcileOnce 执行一次未来权益生效激活、订阅提醒、预付权益提醒与到期权益回收对账，返回本次新发送的提醒/回收数。
func (r *BillingReconciler) ReconcileOnce(ctx context.Context) (int, error) {
	now := r.nowUTC()
	baseURL := strings.TrimRight(strings.TrimSpace(r.AppOrigin), "/")
	if baseURL == "" {
		baseURL = "http://127.0.0.1:5173"
	}
	sent := 0

	// 0. 激活已到达 starts_at 的未来权益（如当前单已退款降 Free，未来单到达 starts_at 自动恢复 Pro）
	if err := r.activateStartedEntitlements(ctx, now); err != nil {
		return sent, err
	}

	// 1. 定期订阅即将到期 / 期末取消提醒（7d/3d/1d 桶）
	nSub, err := r.reconcileSubscriptions(ctx, now, baseURL)
	if err != nil {
		return sent, err
	}
	sent += nSub

	// 2. 真实预付权益（零 subscriptions 行）即将到期提醒（7d/3d/1d 桶）
	nPre, err := r.reconcilePrepaidReminders(ctx, now, baseURL)
	if err != nil {
		return sent, err
	}
	sent += nPre

	// 3. 到期权益回收与套餐重算（保留资产，绝不删除文件或域名）
	nExp, err := r.reclaimExpiredEntitlements(ctx, now, baseURL)
	if err != nil {
		return sent, err
	}
	sent += nExp

	if r.Logger != nil && sent > 0 {
		r.Logger.Info("账单到期/预付提醒与权益回收对账完成", slog.Int("sent", sent))
	}
	return sent, nil
}

func (r *BillingReconciler) reconcileSubscriptions(ctx context.Context, now time.Time, baseURL string) (int, error) {
	rows, err := r.Pool.Query(ctx, `
		SELECT s.id, s.workspace_id, s.external_id, s.period_start, s.period_end, s.cancel_at_end, s.status, s.mode, w.name, w.slug, p.prices
		FROM subscriptions s
		JOIN workspaces w ON w.id = s.workspace_id
		JOIN plan_versions p ON p.id = s.plan_id
		WHERE s.status IN ('active', 'trialing', 'past_due')
		  AND s.period_end > $1
		  AND s.period_end <= $1 + interval '7 days 1 hour'
		ORDER BY s.period_end ASC, s.id ASC
		LIMIT 500
	`, now)
	if err != nil {
		return 0, err
	}
	type subRow struct {
		id          uuid.UUID
		wsID        uuid.UUID
		externalID  string
		periodStart time.Time
		periodEnd   time.Time
		cancelAtEnd bool
		status      string
		mode        string
		wsName      string
		wsSlug      string
		pricesJSON  []byte
	}
	var subs []subRow
	for rows.Next() {
		var sr subRow
		if err := rows.Scan(&sr.id, &sr.wsID, &sr.externalID, &sr.periodStart, &sr.periodEnd, &sr.cancelAtEnd, &sr.status, &sr.mode, &sr.wsName, &sr.wsSlug, &sr.pricesJSON); err == nil {
			subs = append(subs, sr)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	sent := 0
	for _, s := range subs {
		bucket := expiryBucket7d(s.periodEnd.Sub(now).Hours())
		if bucket == "" {
			continue
		}
		noticeKind := "renewal_upcoming"
		mailTpl := "renewal"
		if s.cancelAtEnd {
			noticeKind = "downgrade_grace_notice"
			mailTpl = "downgrade"
		} else if strings.EqualFold(strings.TrimSpace(s.mode), "prepaid") {
			mailTpl = "manual_renew"
		}
		noticeKey := fmt.Sprintf("sub:%s:%s:%s:%s", s.id.String(), s.periodEnd.UTC().Format("2006-01-02"), noticeKind, bucket)
		expiresStr := s.periodEnd.UTC().Format("2006-01-02 15:04 UTC")
		actionURL := billingActionURL(baseURL, s.wsSlug)

		didSend, err := r.sendAtomicBillingNotice(ctx, s.wsID, s.wsName, "subscription", s.id, noticeKind, mailTpl, noticeKey, bucket, s.periodEnd, s.cancelAtEnd, actionURL, func(q messaging.QueryExecer) map[string]string {
			switch mailTpl {
			case "renewal":
				return map[string]string{
					"amount": resolveRenewalAmount(ctx, q, s.id, s.wsID, s.externalID, s.periodStart, s.periodEnd, s.pricesJSON),
					"time":   expiresStr,
				}
			case "manual_renew":
				return map[string]string{"expires": expiresStr}
			default:
				return map[string]string{"time": expiresStr}
			}
		}, "")
		if err != nil {
			return sent, err
		}
		if didSend {
			sent++
		}
	}
	return sent, nil
}

func (r *BillingReconciler) activateStartedEntitlements(ctx context.Context, now time.Time) error {
	rows, err := r.Pool.Query(ctx, `
		SELECT DISTINCT e.workspace_id
		FROM entitlements e
		JOIN workspaces w ON w.id = e.workspace_id
		WHERE COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		  AND e.starts_at <= $1
		  AND (e.ends_at IS NULL OR e.ends_at > $1)
		  AND COALESCE(e.benefits->>'plan_id', '') <> ''
		  AND w.plan_id::text <> (e.benefits->>'plan_id')
		LIMIT 500
	`, now)
	if err != nil {
		return err
	}
	var wsIDs []uuid.UUID
	for rows.Next() {
		var wid uuid.UUID
		if rows.Scan(&wid) == nil {
			wsIDs = append(wsIDs, wid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	freePlanID := uuid.MustParse(billingFreePlanIDStr)
	for _, wid := range wsIDs {
		if err := tx.WithTx(ctx, r.Pool, func(pgtx pgx.Tx) error {
			if err := tx.Acquire(ctx, pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
				return err
			}
			nextPlanID, err := recomputeWorkspacePlanForModeration(ctx, pgtx, wid, freePlanID, now)
			if err != nil {
				return err
			}
			_, err = pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1 AND plan_id <> $2`, wid, nextPlanID)
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}

func (r *BillingReconciler) reconcilePrepaidReminders(ctx context.Context, now time.Time, baseURL string) (int, error) {
	rows, err := r.Pool.Query(ctx, `
		SELECT e.id, e.workspace_id, e.source_key, e.ends_at, w.name, w.slug
		FROM entitlements e
		JOIN workspaces w ON w.id = e.workspace_id
		WHERE COALESCE(e.benefits->>'mode', '') = 'prepaid'
		  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		  AND e.starts_at <= $1
		  AND e.ends_at IS NOT NULL
		  AND e.ends_at > $1
		  AND e.ends_at <= $1 + interval '7 days 1 hour'
		  -- 若空间已有更晚结束的活跃定期订阅（未设期末取消）或连续/重叠覆盖超过当前权益的其他有效权益（提前续费），跳过旧提醒
		  AND NOT EXISTS (
		      SELECT 1 FROM subscriptions s
		      WHERE s.workspace_id = e.workspace_id
		        AND s.status IN ('active', 'trialing')
		        AND s.cancel_at_end = false
		        AND s.period_end > e.ends_at
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM entitlements e2
		      WHERE e2.workspace_id = e.workspace_id
		        AND e2.id <> e.id
		        AND COALESCE(e2.benefits->>'status', '') NOT IN ('expired', 'refunded')
		        AND e2.starts_at <= e.ends_at
		        AND (e2.ends_at IS NULL OR e2.ends_at > e.ends_at)
		  )
		ORDER BY e.ends_at ASC, e.id ASC
		LIMIT 500
	`, now)
	if err != nil {
		return 0, err
	}
	type entRow struct {
		id        uuid.UUID
		wsID      uuid.UUID
		sourceKey string
		endsAt    time.Time
		wsName    string
		wsSlug    string
	}
	var list []entRow
	for rows.Next() {
		var er entRow
		if err := rows.Scan(&er.id, &er.wsID, &er.sourceKey, &er.endsAt, &er.wsName, &er.wsSlug); err == nil {
			list = append(list, er)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	sent := 0
	for _, er := range list {
		bucket := expiryBucket7d(er.endsAt.Sub(now).Hours())
		if bucket == "" {
			continue
		}
		noticeKey := fmt.Sprintf("prepaid:%s:%s:%s", er.id.String(), er.endsAt.UTC().Format("2006-01-02"), bucket)
		expiresStr := er.endsAt.UTC().Format("2006-01-02 15:04 UTC")
		actionURL := billingActionURL(baseURL, er.wsSlug)

		didSend, err := r.sendAtomicBillingNotice(ctx, er.wsID, er.wsName, "entitlement", er.id, "manual_renew", "manual_renew", noticeKey, bucket, er.endsAt, false, actionURL, func(_ messaging.QueryExecer) map[string]string {
			return map[string]string{"expires": expiresStr}
		}, "")
		if err != nil {
			return sent, err
		}
		if didSend {
			sent++
		}
	}
	return sent, nil
}

func (r *BillingReconciler) reclaimExpiredEntitlements(ctx context.Context, now time.Time, baseURL string) (int, error) {
	rows, err := r.Pool.Query(ctx, `
		SELECT e.id, e.workspace_id, e.source_key, e.ends_at, w.name, w.slug, w.plan_id
		FROM entitlements e
		JOIN workspaces w ON w.id = e.workspace_id
		WHERE e.ends_at IS NOT NULL
		  AND e.ends_at <= $1
		  AND COALESCE(e.benefits->>'status', '') NOT IN ('expired', 'refunded')
		ORDER BY e.ends_at ASC, e.id ASC
		LIMIT 500
	`, now)
	if err != nil {
		return 0, err
	}
	type expRow struct {
		id        uuid.UUID
		wsID      uuid.UUID
		sourceKey string
		endsAt    time.Time
		wsName    string
		wsSlug    string
		curPlanID uuid.UUID
	}
	var list []expRow
	for rows.Next() {
		var er expRow
		if err := rows.Scan(&er.id, &er.wsID, &er.sourceKey, &er.endsAt, &er.wsName, &er.wsSlug, &er.curPlanID); err == nil {
			list = append(list, er)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	freePlanID := uuid.MustParse(billingFreePlanIDStr)
	reclaimed := 0
	for _, er := range list {
		didDowngrade := false
		if err := tx.WithTx(ctx, r.Pool, func(pgtx pgx.Tx) error {
			// 锁定当前工作空间，串行化套餐重算
			if err := tx.Acquire(ctx, pgtx, tx.LockSet{Workspaces: []uuid.UUID{er.wsID}}); err != nil {
				return err
			}
			tag, err := pgtx.Exec(ctx, `
				UPDATE entitlements
				SET benefits = COALESCE(benefits, '{}'::jsonb) || jsonb_build_object('status', 'expired', 'reclaimed_at', $2::text)
				WHERE id = $1
				  AND ends_at <= $3
				  AND COALESCE(benefits->>'status', '') NOT IN ('expired', 'refunded')
			`, er.id, now.Format(time.RFC3339), now)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return nil
			}
			nextPlanID, err := recomputeWorkspacePlanForModeration(ctx, pgtx, er.wsID, freePlanID, now)
			if err != nil {
				return err
			}
			if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET plan_id = $2 WHERE id = $1`, er.wsID, nextPlanID); err != nil {
				return err
			}
			var filesKept, domainsKept int64
			_ = pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM files WHERE workspace_id=$1 AND deleted_at IS NULL`, er.wsID).Scan(&filesKept)
			_ = pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM domains WHERE workspace_id=$1 AND state NOT IN ('released','detaching')`, er.wsID).Scan(&domainsKept)
			if _, err := audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &er.wsID,
				ActorKind:   "system",
				Event:       "billing.entitlement_expired",
				ObjectKind:  "entitlement",
				ObjectID:    &er.id,
				RequestID:   "ent_exp:" + er.id.String(),
				Facts: map[string]any{
					"source_key":        er.sourceKey,
					"next_plan_id":      nextPlanID.String(),
					"files_preserved":   filesKept,
					"domains_preserved": domainsKept,
				},
			}); err != nil {
				return err
			}
			// 仅当无其他有效权益/订阅、实际降回 Free 时发送 downgrade 通知与邮件
			if nextPlanID == freePlanID {
				didDowngrade = true
				noticeKey := "downgrade_expired:" + er.id.String()
				if _, err := pgtx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, noticeKey); err != nil {
					return err
				}
				var ownerID uuid.UUID
				if err := pgtx.QueryRow(ctx, `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, er.wsID).Scan(&ownerID); err != nil {
					return nil
				}
				var exists bool
				if err := pgtx.QueryRow(ctx, `
					SELECT EXISTS(SELECT 1 FROM notifications WHERE user_id=$1 AND template_key='downgrade' AND params->>'notice_key'=$2)
				`, ownerID, noticeKey).Scan(&exists); err != nil {
					return err
				}
				if !exists {
					timeStr := er.endsAt.UTC().Format("2006-01-02 15:04 UTC")
					paramsBytes, _ := json.Marshal(map[string]any{
						"notice_key":   noticeKey,
						"workspace_id": er.wsID.String(),
						"workspace":    er.wsName,
						"time":         timeStr,
					})
					if _, err := pgtx.Exec(ctx, `
						INSERT INTO notifications (id, user_id, template_key, params)
						VALUES ($1, $2, 'downgrade', $3)
					`, id.NewV7(), ownerID, paramsBytes); err != nil {
						return err
					}
					if _, err := audit.Record(ctx, pgtx, audit.Entry{
						WorkspaceID: &er.wsID,
						ActorKind:   "system",
						Event:       "billing.downgraded_assets_preserved",
						ObjectKind:  "workspace",
						ObjectID:    &er.wsID,
						RequestID:   noticeKey,
						Facts:       map[string]any{"files_preserved": filesKept, "domains_preserved": domainsKept},
					}); err != nil {
						return err
					}
					if r.Cipher != nil {
						wsCopy := er.wsID
						status, err := r.enqueueUserMail(ctx, pgtx, ownerID, messaging.MailRequest{
							WorkspaceID: &wsCopy,
							TemplateKey: "downgrade",
							BusinessKey: noticeKey,
							ActionURL:   billingActionURL(baseURL, er.wsSlug),
							Vars:        map[string]string{"time": timeStr},
						})
						if err != nil || status == messaging.MailStatusFailed {
							if err == nil {
								err = fmt.Errorf("downgrade 邮件入队失败: %s", noticeKey)
							}
							return err
						}
					}
				}
			}
			return nil
		}); err != nil {
			return reclaimed, err
		}
		if didDowngrade {
			reclaimed++
		}
	}
	return reclaimed, nil
}

func (r *BillingReconciler) sendAtomicBillingNotice(
	ctx context.Context,
	wsID uuid.UUID,
	wsName, objKind string,
	objID uuid.UUID,
	noticeKind, mailTpl, noticeKey, bucket string,
	endsAt time.Time,
	cancelAtEnd bool,
	actionURL string,
	buildVars func(q messaging.QueryExecer) map[string]string,
	optionalCategory string,
) (bool, error) {
	didSend := false
	err := tx.WithTx(ctx, r.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, noticeKey); err != nil {
			return err
		}
		var ownerID uuid.UUID
		if err := pgtx.QueryRow(ctx, `
			SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
		`, wsID).Scan(&ownerID); err != nil {
			if err == pgx.ErrNoRows {
				return nil
			}
			return err
		}
		var exists bool
		if err := pgtx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM notifications
				WHERE user_id = $1
				  AND template_key = $2
				  AND params->>'notice_key' = $3
			)
		`, ownerID, noticeKind, noticeKey).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return nil
		}
		paramsBytes, _ := json.Marshal(map[string]any{
			"notice_key":    noticeKey,
			"workspace_id":  wsID.String(),
			"workspace":     wsName,
			"days_window":   bucket,
			"period_end":    endsAt.UTC().Format(time.RFC3339),
			"cancel_at_end": cancelAtEnd,
		})
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO notifications (id, user_id, template_key, params)
			VALUES ($1, $2, $3, $4)
		`, id.NewV7(), ownerID, noticeKind, paramsBytes); err != nil {
			return err
		}
		if _, err := audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "system",
			Event:       "billing." + noticeKind,
			ObjectKind:  objKind,
			ObjectID:    &objID,
			RequestID:   noticeKey,
			Facts: map[string]any{
				"window":        bucket,
				"cancel_at_end": cancelAtEnd,
			},
		}); err != nil {
			return err
		}
		if r.Cipher != nil {
			wsCopy := wsID
			vars := buildVars(pgtx)
			status, err := r.enqueueUserMail(ctx, pgtx, ownerID, messaging.MailRequest{
				WorkspaceID:      &wsCopy,
				TemplateKey:      mailTpl,
				BusinessKey:      mailTpl + ":" + noticeKey,
				ActionURL:        actionURL,
				OptionalCategory: optionalCategory,
				Vars:             vars,
			})
			if err != nil || status == messaging.MailStatusFailed {
				if err == nil {
					err = fmt.Errorf("邮件入队失败: %s", noticeKey)
				}
				return err
			}
		}
		didSend = true
		return nil
	})
	return didSend, err
}

func expiryBucket7d(hoursLeft float64) string {
	switch {
	case hoursLeft <= 24:
		return "1d"
	case hoursLeft <= 72:
		return "3d"
	case hoursLeft <= 169:
		return "7d"
	default:
		return ""
	}
}

func billingActionURL(baseURL, wsSlug string) string {
	if strings.TrimSpace(wsSlug) != "" {
		return baseURL + "/w/" + strings.TrimSpace(wsSlug) + "/billing"
	}
	return baseURL + "/account/profile"
}

// resolveRenewalAmount 交叉核验结账会话（period/currency）、最新已付发票（amount_minor/currency）、
// 订阅周期天数与 plan_versions.prices[currency][period]。仅在全部无歧义且一致时返回格式化金额，
// 否则统一返回「以账单页核对为准的续费金额」。
func resolveRenewalAmount(
	ctx context.Context,
	q messaging.QueryExecer,
	subID, wsID uuid.UUID,
	subExtID string,
	periodStart, periodEnd time.Time,
	pricesJSON []byte,
) string {
	var sessPeriod, sessCurrency string
	if strings.TrimSpace(subExtID) != "" {
		_ = q.QueryRow(ctx, `
			SELECT period, currency
			FROM billing_checkout_sessions
			WHERE workspace_id = $1 AND subscription_ref = $2
			ORDER BY created_at DESC LIMIT 1
		`, wsID, subExtID).Scan(&sessPeriod, &sessCurrency)
	}
	sessPeriod = strings.ToLower(strings.TrimSpace(sessPeriod))
	sessCurrency = strings.ToUpper(strings.TrimSpace(sessCurrency))

	var invAmount int64
	var invCurrency string
	invErr := q.QueryRow(ctx, `
		SELECT amount_minor, currency
		FROM invoices
		WHERE subscription_id = $1 AND status IN ('paid', 'partially_refunded')
		ORDER BY created_at DESC LIMIT 1
	`, subID).Scan(&invAmount, &invCurrency)
	hasInvoice := invErr == nil && invAmount > 0
	invCurrency = strings.ToUpper(strings.TrimSpace(invCurrency))

	// 从订阅周期跨度推断周期
	spanDays := math.Round(periodEnd.Sub(periodStart).Hours() / 24.0)
	inferredPeriod := ""
	switch {
	case spanDays >= 27 && spanDays <= 32:
		inferredPeriod = "month"
	case spanDays >= 360 && spanDays <= 370:
		inferredPeriod = "year"
	}

	// 周期一致性校验
	period := ""
	switch {
	case sessPeriod != "" && inferredPeriod != "" && sessPeriod != inferredPeriod:
		return ambiguousRenewalAmountText
	case sessPeriod == "month" || sessPeriod == "year":
		period = sessPeriod
	case inferredPeriod != "":
		period = inferredPeriod
	default:
		return ambiguousRenewalAmountText
	}

	// 币种一致性校验
	currency := ""
	switch {
	case sessCurrency != "" && invCurrency != "" && sessCurrency != invCurrency:
		return ambiguousRenewalAmountText
	case sessCurrency != "":
		currency = sessCurrency
	case invCurrency != "":
		currency = invCurrency
	default:
		return ambiguousRenewalAmountText
	}

	// 查找目录价
	var prices map[string]map[string]int64
	if err := json.Unmarshal(pricesJSON, &prices); err != nil {
		return ambiguousRenewalAmountText
	}
	curRow, ok := prices[currency]
	if !ok {
		return ambiguousRenewalAmountText
	}
	catalogAmt, ok := curRow[period]
	if !ok || catalogAmt <= 0 {
		return ambiguousRenewalAmountText
	}

	// 若有实付发票且金额与目录价不一致（折扣/税费/按日折算），绝不猜测输出目录价
	if hasInvoice && invAmount != catalogAmt {
		return ambiguousRenewalAmountText
	}
	return fmt.Sprintf("%s %.2f", currency, float64(catalogAmt)/100.0)
}

func tierRankModeration(tier string) int {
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

func recomputeWorkspacePlanForModeration(ctx context.Context, pgtx pgx.Tx, wid, freePlanID uuid.UUID, at time.Time) (uuid.UUID, error) {
	bestID := freePlanID
	bestRank := tierRankModeration("free")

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
				if r := tierRankModeration(tier); r > bestRank {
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
			if r := tierRankModeration(tier); r > bestRank {
				bestRank = r
				bestID = pid
			}
		}
	}
	subRows.Close()
	return bestID, subRows.Err()
}
