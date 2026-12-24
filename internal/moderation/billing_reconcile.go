package moderation

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/id"
)

// BillingReconciler 定期扫描即将到期或已设为期末取消的订阅，幂等写入降级前 7/3/1 天站内提醒（AT-057）。
type BillingReconciler struct {
	Pool   *pgxpool.Pool
	Logger *slog.Logger
}

// ReconcileOnce 执行一次订阅到期与降级宽限提醒对账，返回本次新发送的提醒数。
func (r *BillingReconciler) ReconcileOnce(ctx context.Context) (int, error) {
	rows, err := r.Pool.Query(ctx, `
		SELECT s.id, s.workspace_id, s.period_end, s.cancel_at_end, s.status, w.name
		FROM subscriptions s
		JOIN workspaces w ON w.id = s.workspace_id
		WHERE s.status IN ('active', 'trialing', 'past_due')
		  AND s.period_end > now()
		  AND s.period_end <= now() + interval '7 days 1 hour'
	`)
	if err != nil {
		return 0, err
	}
	type subRow struct {
		id          uuid.UUID
		wsID        uuid.UUID
		periodEnd   time.Time
		cancelAtEnd bool
		status      string
		wsName      string
	}
	var subs []subRow
	for rows.Next() {
		var sr subRow
		if err := rows.Scan(&sr.id, &sr.wsID, &sr.periodEnd, &sr.cancelAtEnd, &sr.status, &sr.wsName); err == nil {
			subs = append(subs, sr)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	sent := 0
	now := time.Now().UTC()
	for _, s := range subs {
		hoursLeft := s.periodEnd.Sub(now).Hours()
		var bucket string
		switch {
		case hoursLeft <= 24:
			bucket = "1d"
		case hoursLeft <= 72:
			bucket = "3d"
		case hoursLeft <= 169:
			bucket = "7d"
		default:
			continue
		}

		// 查找空间 Owner
		var ownerID uuid.UUID
		if err := r.Pool.QueryRow(ctx, `
			SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
		`, s.wsID).Scan(&ownerID); err != nil {
			continue
		}

		noticeKind := "renewal_upcoming"
		if s.cancelAtEnd {
			noticeKind = "downgrade_grace_notice"
		}
		noticeKey := fmt.Sprintf("sub:%s:%s:%s:%s", s.id.String(), s.periodEnd.UTC().Format("2006-01-02"), noticeKind, bucket)

		// 幂等去重：同订阅同周期同阈值仅提醒一次
		var exists bool
		_ = r.Pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM notifications
				WHERE user_id = $1
				  AND template_key = $2
				  AND params->>'notice_key' = $3
			)
		`, ownerID, noticeKind, noticeKey).Scan(&exists)
		if exists {
			continue
		}

		paramsBytes, _ := json.Marshal(map[string]any{
			"notice_key":    noticeKey,
			"workspace_id":  s.wsID.String(),
			"workspace":     s.wsName,
			"days_window":   bucket,
			"period_end":    s.periodEnd.UTC().Format(time.RFC3339),
			"cancel_at_end": s.cancelAtEnd,
		})
		if _, err := r.Pool.Exec(ctx, `
			INSERT INTO notifications (id, user_id, template_key, params)
			VALUES ($1, $2, $3, $4)
		`, id.NewV7(), ownerID, noticeKind, paramsBytes); err != nil {
			continue
		}
		_, _ = audit.Record(ctx, r.Pool, audit.Entry{
			WorkspaceID: &s.wsID,
			ActorKind:   "system",
			Event:       "billing." + noticeKind,
			ObjectKind:  "subscription",
			ObjectID:    &s.id,
			RequestID:   noticeKey,
			Facts: map[string]any{
				"window":        bucket,
				"cancel_at_end": s.cancelAtEnd,
			},
		})
		sent++
	}
	if r.Logger != nil && sent > 0 {
		r.Logger.Info("账单到期/降级宽限提醒对账完成", slog.Int("sent", sent))
	}
	return sent, nil
}
