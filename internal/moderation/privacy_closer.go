package moderation

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/tx"
)

// PrivacyCloser 定期完成已过冷静期的账号注销请求，原子置 closed、记录审计并入队 closed 邮件。
type PrivacyCloser struct {
	Pool      *pgxpool.Pool
	Cipher    *crypto.Cipher
	AppOrigin string
	WebOrigin string
	Logger    *slog.Logger
}

// FinalizeDueClosuresOnce 扫描并完成到期注销请求，返回本次处理完成的数量。
func (c *PrivacyCloser) FinalizeDueClosuresOnce(ctx context.Context) (int, error) {
	rows, err := c.Pool.Query(ctx, `
		SELECT id, user_id, job_id
		FROM privacy_requests
		WHERE kind = 'close'
		  AND state = 'pending'
		  AND due_at IS NOT NULL
		  AND due_at <= now()
		ORDER BY due_at ASC
		LIMIT 100
	`)
	if err != nil {
		return 0, err
	}
	type closeRow struct {
		reqID  uuid.UUID
		userID uuid.UUID
		jobID  *uuid.UUID
	}
	var list []closeRow
	for rows.Next() {
		var r closeRow
		if err := rows.Scan(&r.reqID, &r.userID, &r.jobID); err == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	contactBase := strings.TrimRight(strings.TrimSpace(c.WebOrigin), "/")
	if contactBase == "" {
		contactBase = strings.TrimRight(strings.TrimSpace(c.AppOrigin), "/")
	}
	if contactBase == "" {
		contactBase = "http://127.0.0.1:4321"
	}
	contactURL := contactBase + "/contact"

	completed := 0
	for _, item := range list {
		var didComplete bool
		err := tx.WithTx(ctx, c.Pool, func(pgtx pgx.Tx) error {
			tag, uErr := pgtx.Exec(ctx, `
				UPDATE privacy_requests
				SET state = 'completed', finished_at = now()
				WHERE id = $1 AND state = 'pending'
			`, item.reqID)
			if uErr != nil || tag.RowsAffected() == 0 {
				return uErr
			}
			if item.jobID != nil {
				_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'succeeded', progress = 100, updated_at = now() WHERE id = $1`, *item.jobID)
			}
			if _, uErr := pgtx.Exec(ctx, `UPDATE users SET state = 'closed', auth_epoch = auth_epoch + 1 WHERE id = $1`, item.userID); uErr != nil {
				return uErr
			}
			_, _ = pgtx.Exec(ctx, `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, item.userID)
			nowStr := time.Now().UTC().Format("2006-01-02 15:04 UTC")
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				ActorKind:  "system",
				Event:      "privacy.account_closed",
				ObjectKind: "user",
				ObjectID:   &item.userID,
				RequestID:  "closed:" + item.reqID.String(),
				Facts: map[string]any{
					"privacy_request_id": item.reqID.String(),
					"closed_at":          nowStr,
				},
			})
			if c.Cipher != nil {
				_, _ = messaging.EnqueueUserMail(ctx, pgtx, c.Cipher, item.userID, messaging.MailRequest{
					TemplateKey: "closed",
					BusinessKey: "closed:" + item.reqID.String(),
					ActionURL:   contactURL,
					Vars:        map[string]string{"time": nowStr},
				})
			}
			didComplete = true
			return nil
		})
		if err != nil {
			if c.Logger != nil {
				c.Logger.Warn("完成到期注销请求失败", slog.String("request_id", item.reqID.String()), slog.String("error", err.Error()))
			}
			continue
		}
		if didComplete {
			completed++
		}
	}
	if c.Logger != nil && completed > 0 {
		c.Logger.Info("到期注销请求批量完成", slog.Int("completed", completed))
	}
	return completed, nil
}
