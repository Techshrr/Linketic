package moderation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

// TicketLifecycleWorker 定期巡检等待客户回复的工单，先执行到期自动关闭，再发送超时未回复提醒。
type TicketLifecycleWorker struct {
	Pool      *pgxpool.Pool
	Cipher    *crypto.Cipher
	Settings  *settings.Service
	AppOrigin string
	Logger    *slog.Logger
	Now       func() time.Time
}

func (w *TicketLifecycleWorker) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *TicketLifecycleWorker) loadOps(ctx context.Context) settings.OperationsValue {
	if w.Settings != nil {
		ops, _, _ := w.Settings.LoadOperations(ctx)
		return ops
	}
	return settings.OperationsValue{
		TicketsEnabled:          true,
		TicketsRateLimitPer10m:  15,
		TicketsDefaultPriority:  "normal",
		TicketsAutoCloseEnabled: true,
		TicketsAutoCloseDays:    7,
		TicketsReminderEnabled:  true,
		TicketsReminderHours:    48,
		TicketsNotifyCreated:    true,
		TicketsNotifyReplied:    true,
		TicketsNotifyResolved:   true,
		TicketsNotifyAutoClosed: true,
	}
}

func (w *TicketLifecycleWorker) ticketActionURL(ticketID uuid.UUID) string {
	base := strings.TrimRight(strings.TrimSpace(w.AppOrigin), "/")
	if base == "" {
		base = "http://127.0.0.1:5173"
	}
	return base + "/tickets/" + ticketID.String()
}

// enqueueTicketUserMail 与 internal/staff/tickets.go:enqueueUserTicketMail 保持一致：
// 在事务内查询客户主邮箱，加密收件人并写入 outbox；无可用邮箱时静默跳过。
func (w *TicketLifecycleWorker) enqueueTicketUserMail(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID, templateKey, businessKey, actionURL string, vars map[string]string) error {
	if w.Cipher == nil {
		return nil
	}
	var emailAddr, emailKey string
	err := pgtx.QueryRow(ctx, `
		SELECT address, email_key
		FROM user_emails
		WHERE user_id = $1 AND retired_at IS NULL
		ORDER BY is_primary DESC, verified_at DESC NULLS LAST
		LIMIT 1
	`, userID).Scan(&emailAddr, &emailKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	recCipher, err := w.Cipher.Encrypt([]byte(strings.TrimSpace(emailAddr)), []byte(aad))
	if err != nil {
		return err
	}
	_, err = outbox.Enqueue(ctx, pgtx, outbox.Event{
		Topic:       "mail.send",
		BusinessKey: businessKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(recCipher),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
	return err
}

func formatReplyReminderHint(autoCloseEnabled bool, autoCloseDays int, waitingSince, now time.Time) string {
	if !autoCloseEnabled || autoCloseDays < 1 {
		return "如问题已解决无需再回复；如仍需协助，随时可以在工单中继续回复。"
	}
	remaining := waitingSince.Add(time.Duration(autoCloseDays) * 24 * time.Hour).Sub(now)
	remHours := int(math.Ceil(remaining.Hours()))
	if remHours < 1 {
		remHours = 1
	}
	if remHours >= 24 {
		days := remHours / 24
		hours := remHours % 24
		if hours == 0 {
			return fmt.Sprintf("如仍未收到回复，该工单将在约 %d 天后自动关闭。如需继续处理，请直接回复。", days)
		}
		return fmt.Sprintf("如仍未收到回复，该工单将在约 %d 天 %d 小时后自动关闭。如需继续处理，请直接回复。", days, hours)
	}
	return fmt.Sprintf("如仍未收到回复，该工单将在约 %d 小时后自动关闭。如需继续处理，请直接回复。", remHours)
}

func insertSystemTicketComment(ctx context.Context, pgtx pgx.Tx, ticketID uuid.UUID, body string, meta map[string]any, createdAt time.Time) error {
	metaBytes, _ := json.Marshal(meta)
	if len(metaBytes) == 0 {
		metaBytes = []byte("{}")
	}
	_, err := pgtx.Exec(ctx, `
		INSERT INTO ticket_comments (id, ticket_id, author_kind, author_id, author_label, event_type, internal, body, meta, created_at)
		VALUES ($1, $2, 'system', NULL, '系统', 'status_change', false, $3, $4, $5)
	`, id.NewV7(), ticketID, body, metaBytes, createdAt)
	return err
}

// ProcessOnce 执行一轮工单生命周期巡检（先到期自动关闭，再超时未回复提醒）。
func (w *TicketLifecycleWorker) ProcessOnce(ctx context.Context) (reminded int, closed int, err error) {
	ops := w.loadOps(ctx)
	now := w.now()

	autoCloseEnabled := ops.TicketsAutoCloseEnabled && ops.TicketsAutoCloseDays >= 1
	var closeCutoff time.Time
	if autoCloseEnabled {
		closeCutoff = now.Add(-time.Duration(ops.TicketsAutoCloseDays) * 24 * time.Hour)
		closed, err = w.processAutoClose(ctx, ops, now, closeCutoff)
		if err != nil {
			return 0, closed, err
		}
	}

	if ops.TicketsReminderEnabled && ops.TicketsReminderHours >= 1 {
		remindCutoff := now.Add(-time.Duration(ops.TicketsReminderHours) * time.Hour)
		reminded, err = w.processReplyReminders(ctx, ops, now, remindCutoff, autoCloseEnabled, closeCutoff)
		if err != nil {
			return reminded, closed, err
		}
	}

	if w.Logger != nil && (reminded > 0 || closed > 0) {
		w.Logger.Info("工单生命周期巡检完成", slog.Int("reminded", reminded), slog.Int("closed", closed))
	}
	return reminded, closed, nil
}

func (w *TicketLifecycleWorker) processAutoClose(ctx context.Context, ops settings.OperationsValue, now, closeCutoff time.Time) (int, error) {
	rows, err := w.Pool.Query(ctx, `
		SELECT id
		FROM tickets
		WHERE user_id IS NOT NULL
		  AND created_by_kind = 'user'
		  AND status IN ('open', 'in_progress', 'resolved')
		  AND waiting_customer_since IS NOT NULL
		  AND waiting_customer_since <= $1
		ORDER BY waiting_customer_since ASC, id ASC
		LIMIT 100
	`, closeCutoff)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var tid uuid.UUID
		if err := rows.Scan(&tid); err == nil {
			ids = append(ids, tid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	closed := 0
	inactiveDaysStr := fmt.Sprintf("%d", ops.TicketsAutoCloseDays)
	for _, tid := range ids {
		didClose := false
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			var wsID, userID *uuid.UUID
			var ticketNo, title, curStatus string
			var waitingSince time.Time
			err := pgtx.QueryRow(ctx, `
				SELECT workspace_id, user_id, ticket_no, title, status, waiting_customer_since
				FROM tickets
				WHERE id = $1
				  AND user_id IS NOT NULL
				  AND created_by_kind = 'user'
				  AND status IN ('open', 'in_progress', 'resolved')
				  AND waiting_customer_since IS NOT NULL
				  AND waiting_customer_since <= $2
				FOR UPDATE SKIP LOCKED
			`, tid, closeCutoff).Scan(&wsID, &userID, &ticketNo, &title, &curStatus, &waitingSince)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return nil
				}
				return err
			}
			if userID == nil {
				return nil
			}
			if _, err := pgtx.Exec(ctx, `
				UPDATE tickets
				SET status = 'closed',
				    closed_at = $2,
				    waiting_customer_since = NULL,
				    version = version + 1,
				    updated_at = $2
				WHERE id = $1
			`, tid, now); err != nil {
				return err
			}
			commentBody := fmt.Sprintf("因连续 %d 天未收到客户回复，系统已自动关闭该工单。如后续仍需协助，随时可提交新工单。", ops.TicketsAutoCloseDays)
			if err := insertSystemTicketComment(ctx, pgtx, tid, commentBody, map[string]any{
				"action":        "auto_close",
				"from_status":   curStatus,
				"to_status":     "closed",
				"inactive_days": ops.TicketsAutoCloseDays,
			}, now); err != nil {
				return err
			}
			noticeKey := fmt.Sprintf("ticket_auto_closed:%s:%d", tid.String(), waitingSince.UTC().Unix())
			paramsBytes, _ := json.Marshal(map[string]any{
				"notice_key":    noticeKey,
				"ticket_id":     tid.String(),
				"ticket_no":     ticketNo,
				"title":         title,
				"inactive_days": ops.TicketsAutoCloseDays,
			})
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params, created_at)
				VALUES ($1, $2, 'ticket_auto_closed', $3, $4)
			`, id.NewV7(), *userID, paramsBytes, now); err != nil {
				return err
			}
			if ops.TicketsNotifyAutoClosed {
				if err := w.enqueueTicketUserMail(
					ctx, pgtx, *userID, "ticket_auto_closed",
					noticeKey, w.ticketActionURL(tid),
					map[string]string{
						"ticket_no":     ticketNo,
						"title":         title,
						"inactive_days": inactiveDaysStr,
					},
				); err != nil {
					return err
				}
			}
			if _, err := audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: wsID,
				ActorKind:   "system",
				Event:       "ticket.auto_closed",
				ObjectKind:  "ticket",
				ObjectID:    &tid,
				RequestID:   noticeKey,
				Facts: map[string]any{
					"ticket_no":     ticketNo,
					"from_status":   curStatus,
					"to_status":     "closed",
					"inactive_days": ops.TicketsAutoCloseDays,
					"notify_email":  ops.TicketsNotifyAutoClosed,
				},
			}); err != nil {
				return err
			}
			didClose = true
			return nil
		}); err != nil {
			return closed, err
		}
		if didClose {
			closed++
		}
	}
	return closed, nil
}

func (w *TicketLifecycleWorker) processReplyReminders(ctx context.Context, ops settings.OperationsValue, now, remindCutoff time.Time, autoCloseEnabled bool, closeCutoff time.Time) (int, error) {
	var rows pgx.Rows
	var err error
	if autoCloseEnabled {
		rows, err = w.Pool.Query(ctx, `
			SELECT id
			FROM tickets
			WHERE user_id IS NOT NULL
			  AND created_by_kind = 'user'
			  AND status IN ('open', 'in_progress', 'resolved')
			  AND waiting_customer_since IS NOT NULL
			  AND reply_reminder_sent_at IS NULL
			  AND waiting_customer_since <= $1
			  AND waiting_customer_since > $2
			ORDER BY waiting_customer_since ASC, id ASC
			LIMIT 100
		`, remindCutoff, closeCutoff)
	} else {
		rows, err = w.Pool.Query(ctx, `
			SELECT id
			FROM tickets
			WHERE user_id IS NOT NULL
			  AND created_by_kind = 'user'
			  AND status IN ('open', 'in_progress', 'resolved')
			  AND waiting_customer_since IS NOT NULL
			  AND reply_reminder_sent_at IS NULL
			  AND waiting_customer_since <= $1
			ORDER BY waiting_customer_since ASC, id ASC
			LIMIT 100
		`, remindCutoff)
	}
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var tid uuid.UUID
		if err := rows.Scan(&tid); err == nil {
			ids = append(ids, tid)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	reminded := 0
	for _, tid := range ids {
		didRemind := false
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			var wsID, userID *uuid.UUID
			var ticketNo, title, curStatus string
			var waitingSince time.Time
			var qErr error
			if autoCloseEnabled {
				qErr = pgtx.QueryRow(ctx, `
					SELECT workspace_id, user_id, ticket_no, title, status, waiting_customer_since
					FROM tickets
					WHERE id = $1
					  AND user_id IS NOT NULL
					  AND created_by_kind = 'user'
					  AND status IN ('open', 'in_progress', 'resolved')
					  AND waiting_customer_since IS NOT NULL
					  AND reply_reminder_sent_at IS NULL
					  AND waiting_customer_since <= $2
					  AND waiting_customer_since > $3
					FOR UPDATE SKIP LOCKED
				`, tid, remindCutoff, closeCutoff).Scan(&wsID, &userID, &ticketNo, &title, &curStatus, &waitingSince)
			} else {
				qErr = pgtx.QueryRow(ctx, `
					SELECT workspace_id, user_id, ticket_no, title, status, waiting_customer_since
					FROM tickets
					WHERE id = $1
					  AND user_id IS NOT NULL
					  AND created_by_kind = 'user'
					  AND status IN ('open', 'in_progress', 'resolved')
					  AND waiting_customer_since IS NOT NULL
					  AND reply_reminder_sent_at IS NULL
					  AND waiting_customer_since <= $2
					FOR UPDATE SKIP LOCKED
				`, tid, remindCutoff).Scan(&wsID, &userID, &ticketNo, &title, &curStatus, &waitingSince)
			}
			if qErr != nil {
				if errors.Is(qErr, pgx.ErrNoRows) {
					return nil
				}
				return qErr
			}
			if userID == nil {
				return nil
			}
			if _, err := pgtx.Exec(ctx, `
				UPDATE tickets
				SET reply_reminder_sent_at = $2
				WHERE id = $1
			`, tid, now); err != nil {
				return err
			}
			actionHint := formatReplyReminderHint(autoCloseEnabled, ops.TicketsAutoCloseDays, waitingSince, now)
			commentBody := "已向客户发送未回复提醒。" + actionHint
			if err := insertSystemTicketComment(ctx, pgtx, tid, commentBody, map[string]any{
				"action":         "reply_reminder",
				"status":         curStatus,
				"reminder_hours": ops.TicketsReminderHours,
				"auto_close":     autoCloseEnabled,
			}, now); err != nil {
				return err
			}
			noticeKey := fmt.Sprintf("ticket_reply_reminder:%s:%d", tid.String(), waitingSince.UTC().Unix())
			paramsBytes, _ := json.Marshal(map[string]any{
				"notice_key":     noticeKey,
				"ticket_id":      tid.String(),
				"ticket_no":      ticketNo,
				"title":          title,
				"action_hint":    actionHint,
				"reminder_hours": ops.TicketsReminderHours,
			})
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params, created_at)
				VALUES ($1, $2, 'ticket_reply_reminder', $3, $4)
			`, id.NewV7(), *userID, paramsBytes, now); err != nil {
				return err
			}
			if err := w.enqueueTicketUserMail(
				ctx, pgtx, *userID, "ticket_reply_reminder",
				noticeKey, w.ticketActionURL(tid),
				map[string]string{
					"ticket_no":   ticketNo,
					"title":       title,
					"action_hint": actionHint,
				},
			); err != nil {
				return err
			}
			if _, err := audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: wsID,
				ActorKind:   "system",
				Event:       "ticket.reply_reminder_sent",
				ObjectKind:  "ticket",
				ObjectID:    &tid,
				RequestID:   noticeKey,
				Facts: map[string]any{
					"ticket_no":          ticketNo,
					"status":             curStatus,
					"reminder_hours":     ops.TicketsReminderHours,
					"auto_close_enabled": autoCloseEnabled,
				},
			}); err != nil {
				return err
			}
			didRemind = true
			return nil
		}); err != nil {
			return reminded, err
		}
		if didRemind {
			reminded++
		}
	}
	return reminded, nil
}
