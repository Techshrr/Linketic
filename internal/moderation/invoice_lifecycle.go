package moderation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

// InvoiceLifecycleResult 汇总单轮账单生命周期巡检结果。
type InvoiceLifecycleResult struct {
	Reminded  int
	Overdue   int
	Cancelled int
}

// InvoiceLifecycleWorker 定期执行待付账单到期提醒、逾期标记与超期自动作废（并释放预扣余额）。
type InvoiceLifecycleWorker struct {
	Pool      *pgxpool.Pool
	Cipher    *crypto.Cipher
	Settings  *settings.Service
	AppOrigin string
	Logger    *slog.Logger
	Now       func() time.Time
}

func (w *InvoiceLifecycleWorker) nowUTC() time.Time {
	if w != nil && w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *InvoiceLifecycleWorker) loadBillingConfig(ctx context.Context) settings.BillingConfigValue {
	if w.Settings != nil {
		cfg, _, _ := w.Settings.LoadBillingConfig(ctx)
		return cfg
	}
	return settings.DefaultBillingConfig()
}

func formatInvoiceMoney(cur string, amt int64) string {
	c := strings.ToUpper(strings.TrimSpace(cur))
	if c == "" {
		c = "CNY"
	}
	return fmt.Sprintf("%s %.2f", c, float64(amt)/100.0)
}

// RunOnce 执行一次待付提醒、逾期标记与超期自动取消巡检（建议每 2 分钟执行）。
func (w *InvoiceLifecycleWorker) RunOnce(ctx context.Context) (InvoiceLifecycleResult, error) {
	var res InvoiceLifecycleResult
	if w.Pool == nil {
		return res, nil
	}
	now := w.nowUTC()
	cfg := w.loadBillingConfig(ctx)
	autoCancel := settings.IsFlagEnabled(ctx, w.Pool, settings.FlagInvoiceAutoCancelOverdue, true)

	var phaseErrs []error

	reminded, err := w.processReminders(ctx, cfg, now)
	if err != nil {
		if w.Logger != nil {
			w.Logger.Error("账单到期提醒阶段执行失败", slog.Any("err", err))
		}
		phaseErrs = append(phaseErrs, err)
	} else {
		res.Reminded = reminded
	}

	overdue, err := w.processOverdue(ctx, now)
	if err != nil {
		if w.Logger != nil {
			w.Logger.Error("账单逾期标记阶段执行失败", slog.Any("err", err))
		}
		phaseErrs = append(phaseErrs, err)
	} else {
		res.Overdue = overdue
	}

	if autoCancel {
		cancelled, err := w.processAutoCancel(ctx, cfg, now)
		if err != nil {
			if w.Logger != nil {
				w.Logger.Error("账单超期自动作废阶段执行失败", slog.Any("err", err))
			}
			phaseErrs = append(phaseErrs, err)
		} else {
			res.Cancelled = cancelled
		}
	}

	if w.Logger != nil && (res.Reminded > 0 || res.Overdue > 0 || res.Cancelled > 0) {
		w.Logger.Info("账单生命周期巡检完成",
			slog.Int("reminded", res.Reminded),
			slog.Int("overdue", res.Overdue),
			slog.Int("cancelled", res.Cancelled),
		)
	}
	return res, errors.Join(phaseErrs...)
}

func (w *InvoiceLifecycleWorker) processReminders(ctx context.Context, cfg settings.BillingConfigValue, now time.Time) (int, error) {
	windowEnd := now.Add(time.Duration(cfg.InvoiceReminderBeforeHours) * time.Hour)
	rows, err := w.Pool.Query(ctx, `
		SELECT id
		FROM invoices
		WHERE status = 'unpaid'
		  AND due_at IS NOT NULL
		  AND due_at > $1
		  AND due_at <= $2
		  AND reminder_sent_at IS NULL
		ORDER BY random()
		LIMIT 100
	`, now, windowEnd)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var iid uuid.UUID
		if rows.Scan(&iid) == nil {
			ids = append(ids, iid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	count := 0
	for _, invID := range ids {
		sent := false
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			var (
				wid                      uuid.UUID
				invNo, cur, wsSlug       string
				amountMinor, creditMinor int64
				dueAt                    time.Time
			)
			err := pgtx.QueryRow(ctx, `
				SELECT i.workspace_id, i.invoice_no, i.currency, i.amount_minor, i.credit_applied_minor, i.due_at, w.slug
				FROM invoices i
				JOIN workspaces w ON w.id = i.workspace_id
				WHERE i.id = $1
				  AND i.status = 'unpaid'
				  AND i.due_at IS NOT NULL
				  AND i.due_at > $2
				  AND i.due_at <= $3
				  AND i.reminder_sent_at IS NULL
				FOR UPDATE OF i SKIP LOCKED
			`, invID, now, windowEnd).Scan(&wid, &invNo, &cur, &amountMinor, &creditMinor, &dueAt, &wsSlug)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return nil
				}
				return err
			}
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices SET reminder_sent_at = $2 WHERE id = $1
			`, invID, now); err != nil {
				return err
			}
			payable := amountMinor - creditMinor
			if payable < 0 {
				payable = 0
			}
			amtText := formatInvoiceMoney(cur, payable)
			dueText := dueAt.UTC().Format("2006-01-02 15:04 UTC")
			noticeKey := "invoice_payment_reminder:" + invID.String()
			w.notifyOwner(ctx, pgtx, wid, wsSlug, invID, "invoice_payment_reminder", noticeKey, map[string]any{
				"notice_key": noticeKey,
				"invoice_id": invID.String(),
				"invoice_no": invNo,
				"amount":     amtText,
				"due_date":   dueText,
			}, map[string]string{
				"invoice_no": invNo,
				"amount":     amtText,
				"due_date":   dueText,
			})
			_, err = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: "billing.invoice_reminder_sent", ObjectKind: "invoice", ObjectID: &invID,
				RequestID: noticeKey,
				Facts:     map[string]any{"invoice_no": invNo, "due_date": dueText},
			})
			sent = true
			return err
		}); err != nil {
			if w.Logger != nil {
				w.Logger.Warn("单条账单到期提醒处理失败，跳过继续", slog.String("invoice_id", invID.String()), slog.Any("err", err))
			}
			continue
		}
		if sent {
			count++
		}
	}
	return count, nil
}

func (w *InvoiceLifecycleWorker) processOverdue(ctx context.Context, now time.Time) (int, error) {
	rows, err := w.Pool.Query(ctx, `
		SELECT id
		FROM invoices
		WHERE status = 'unpaid'
		  AND due_at IS NOT NULL
		  AND due_at <= $1
		ORDER BY random()
		LIMIT 100
	`, now)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var iid uuid.UUID
		if rows.Scan(&iid) == nil {
			ids = append(ids, iid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	count := 0
	for _, invID := range ids {
		marked := false
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			var (
				wid                      uuid.UUID
				invNo, cur, wsSlug       string
				amountMinor, creditMinor int64
				dueAt                    time.Time
				overdueSentAt            *time.Time
			)
			err := pgtx.QueryRow(ctx, `
				SELECT i.workspace_id, i.invoice_no, i.currency, i.amount_minor, i.credit_applied_minor, i.due_at, i.overdue_sent_at, w.slug
				FROM invoices i
				JOIN workspaces w ON w.id = i.workspace_id
				WHERE i.id = $1
				  AND i.status = 'unpaid'
				  AND i.due_at IS NOT NULL
				  AND i.due_at <= $2
				FOR UPDATE OF i SKIP LOCKED
			`, invID, now).Scan(&wid, &invNo, &cur, &amountMinor, &creditMinor, &dueAt, &overdueSentAt, &wsSlug)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return nil
				}
				return err
			}
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices
				SET status = 'overdue',
				    overdue_sent_at = COALESCE(overdue_sent_at, $2)
				WHERE id = $1
			`, invID, now); err != nil {
				return err
			}
			payable := amountMinor - creditMinor
			if payable < 0 {
				payable = 0
			}
			amtText := formatInvoiceMoney(cur, payable)
			dueText := dueAt.UTC().Format("2006-01-02 15:04 UTC")
			if overdueSentAt == nil {
				noticeKey := "invoice_overdue:" + invID.String()
				w.notifyOwner(ctx, pgtx, wid, wsSlug, invID, "invoice_overdue", noticeKey, map[string]any{
					"notice_key": noticeKey,
					"invoice_id": invID.String(),
					"invoice_no": invNo,
					"amount":     amtText,
					"due_date":   dueText,
				}, map[string]string{
					"invoice_no": invNo,
					"amount":     amtText,
					"due_date":   dueText,
				})
			}
			_, err = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: "billing.invoice_overdue", ObjectKind: "invoice", ObjectID: &invID,
				RequestID: "invoice_overdue:" + invID.String(),
				Facts:     map[string]any{"invoice_no": invNo, "due_date": dueText},
			})
			marked = true
			return err
		}); err != nil {
			if w.Logger != nil {
				w.Logger.Warn("单条账单逾期标记处理失败，跳过继续", slog.String("invoice_id", invID.String()), slog.Any("err", err))
			}
			continue
		}
		if marked {
			count++
		}
	}
	return count, nil
}

func (w *InvoiceLifecycleWorker) processAutoCancel(ctx context.Context, cfg settings.BillingConfigValue, now time.Time) (int, error) {
	cancelCutoff := now.Add(-time.Duration(cfg.InvoiceAutoCancelDays) * 24 * time.Hour)
	rows, err := w.Pool.Query(ctx, `
		SELECT id
		FROM invoices
		WHERE status = 'overdue'
		  AND due_at IS NOT NULL
		  AND due_at <= $1
		ORDER BY random()
		LIMIT 100
	`, cancelCutoff)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var iid uuid.UUID
		if rows.Scan(&iid) == nil {
			ids = append(ids, iid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	count := 0
	reason := fmt.Sprintf("账单逾期超过 %d 天未支付，系统自动作废", cfg.InvoiceAutoCancelDays)
	for _, invID := range ids {
		cancelled := false
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			var wid uuid.UUID
			var invNo, sessRef, wsSlug string
			err := pgtx.QueryRow(ctx, `
				SELECT i.workspace_id, i.invoice_no, COALESCE(i.checkout_session_ref, ''), w.slug
				FROM invoices i
				JOIN workspaces w ON w.id = i.workspace_id
				WHERE i.id = $1
				  AND i.status = 'overdue'
				  AND i.due_at IS NOT NULL
				  AND i.due_at <= $2
				FOR UPDATE OF i SKIP LOCKED
			`, invID, cancelCutoff).Scan(&wid, &invNo, &sessRef, &wsSlug)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return nil
				}
				return err
			}
			released, err := billing.ReleaseInvoiceCreditTx(ctx, pgtx, invID, "system", nil, reason)
			if err != nil {
				return err
			}
			if _, err := pgtx.Exec(ctx, `
				UPDATE invoices
				SET status = 'cancelled',
				    cancelled_at = $2,
				    notes = CASE WHEN notes = '' THEN $3 ELSE notes || E'\n' || $3 END
				WHERE id = $1
			`, invID, now, reason); err != nil {
				return err
			}
			if sessRef != "" {
				_, _ = pgtx.Exec(ctx, `
					UPDATE billing_checkout_sessions
					SET status = 'expired'
					WHERE session_ref = $1 AND workspace_id = $2 AND status = 'open'
				`, sessRef, wid)
			}
			noticeKey := "invoice_cancelled:" + invID.String()
			w.notifyOwner(ctx, pgtx, wid, wsSlug, invID, "invoice_cancelled", noticeKey, map[string]any{
				"notice_key":            noticeKey,
				"invoice_id":            invID.String(),
				"invoice_no":            invNo,
				"reason":                reason,
				"released_credit_minor": released,
			}, map[string]string{
				"invoice_no": invNo,
				"reason":     reason,
			})
			_, err = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "system",
				Event: "billing.invoice_auto_cancelled", ObjectKind: "invoice", ObjectID: &invID,
				RequestID: noticeKey,
				Facts:     map[string]any{"invoice_no": invNo, "reason": reason, "released_credit_minor": released},
			})
			cancelled = true
			return err
		}); err != nil {
			if w.Logger != nil {
				w.Logger.Warn("单条账单超期自动作废处理失败，跳过继续", slog.String("invoice_id", invID.String()), slog.Any("err", err))
			}
			continue
		}
		if cancelled {
			count++
		}
	}
	return count, nil
}

func (w *InvoiceLifecycleWorker) notifyOwner(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, wsSlug string, invID uuid.UUID, templateKey, noticeKey string, params map[string]any, mailVars map[string]string) {
	var ownerID uuid.UUID
	if err := pgtx.QueryRow(ctx, `
		SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
	`, wid).Scan(&ownerID); err != nil {
		return
	}
	paramsBytes, _ := json.Marshal(params)
	_, _ = pgtx.Exec(ctx, `
		INSERT INTO notifications (id, user_id, template_key, params)
		VALUES ($1, $2, $3, $4)
	`, id.NewV7(), ownerID, templateKey, paramsBytes)
	if w.Cipher != nil {
		wsCopy := wid
		if _, mErr := messaging.EnqueueUserMailDetailed(ctx, pgtx, w.Cipher, ownerID, messaging.MailRequest{
			WorkspaceID: &wsCopy,
			TemplateKey: templateKey,
			BusinessKey: noticeKey,
			ActionURL:   billingActionURL(strings.TrimRight(nonEmptyOr(w.AppOrigin, "http://127.0.0.1:5173"), "/"), wsSlug) + "/invoices/" + invID.String(),
			Vars:        mailVars,
		}); mErr != nil && w.Logger != nil {
			w.Logger.Warn("账单生命周期通知邮件入队失败", slog.String("invoice_id", invID.String()), slog.String("template_key", templateKey), slog.Any("err", mErr))
		}
	}
}

func nonEmptyOr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}
