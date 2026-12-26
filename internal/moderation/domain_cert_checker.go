package moderation

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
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

// DomainCertChecker 定期扫描即将到期的自定义域名 TLS 证书，按 14d/7d/1d 桶幂等写入提醒与邮件。
type DomainCertChecker struct {
	Pool          *pgxpool.Pool
	Cipher        *crypto.Cipher
	AppOrigin     string
	WebOrigin     string
	Logger        *slog.Logger
	enqueueMailFn func(ctx context.Context, q messaging.QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req messaging.MailRequest) (messaging.MailEnqueueStatus, error)
}

func (c *DomainCertChecker) enqueueUserMail(ctx context.Context, q messaging.QueryExecer, userID uuid.UUID, req messaging.MailRequest) (messaging.MailEnqueueStatus, error) {
	if c.enqueueMailFn != nil {
		return c.enqueueMailFn(ctx, q, c.Cipher, userID, req)
	}
	return messaging.EnqueueUserMailDetailed(ctx, q, c.Cipher, userID, req)
}

// CheckExpiringOnce 扫描 14 天内到期的活跃自定义域名证书并幂等发送 cert_expiring 提醒。
// 通知写入、审计记录与邮件入队在同一事务内原子完成（advisory lock 去重）。
func (c *DomainCertChecker) CheckExpiringOnce(ctx context.Context) (int, error) {
	rows, err := c.Pool.Query(ctx, `
		SELECT d.id, d.workspace_id, d.hostname, d.valid_until, w.slug
		FROM domains d
		JOIN workspaces w ON w.id = d.workspace_id
		WHERE d.state = 'active'
		  AND d.workspace_id IS NOT NULL
		  AND d.valid_until IS NOT NULL
		  AND d.valid_until > now()
		  AND d.valid_until <= now() + interval '14 days 1 hour'
	`)
	if err != nil {
		return 0, err
	}
	type domRow struct {
		id         uuid.UUID
		wsID       uuid.UUID
		hostname   string
		validUntil time.Time
		wsSlug     string
	}
	var list []domRow
	for rows.Next() {
		var r domRow
		if err := rows.Scan(&r.id, &r.wsID, &r.hostname, &r.validUntil, &r.wsSlug); err == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	baseURL := strings.TrimRight(strings.TrimSpace(c.AppOrigin), "/")
	if baseURL == "" {
		baseURL = "http://127.0.0.1:5173"
	}

	sent := 0
	now := time.Now().UTC()
	for _, d := range list {
		hoursLeft := d.validUntil.Sub(now).Hours()
		var bucket string
		switch {
		case hoursLeft <= 24:
			bucket = "1d"
		case hoursLeft <= 168:
			bucket = "7d"
		case hoursLeft <= 337:
			bucket = "14d"
		default:
			continue
		}

		noticeKey := fmt.Sprintf("cert_expiring:%s:%s:%s", d.id.String(), d.validUntil.UTC().Format("2006-01-02"), bucket)
		expiresStr := d.validUntil.UTC().Format("2006-01-02 15:04 UTC")
		actionURL := baseURL + "/account/profile"
		if strings.TrimSpace(d.wsSlug) != "" {
			actionURL = baseURL + "/w/" + strings.TrimSpace(d.wsSlug) + "/domains"
		}

		didSend := false
		if err := tx.WithTx(ctx, c.Pool, func(pgtx pgx.Tx) error {
			if _, err := pgtx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, noticeKey); err != nil {
				return err
			}
			var ownerID uuid.UUID
			if err := pgtx.QueryRow(ctx, `
				SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
			`, d.wsID).Scan(&ownerID); err != nil {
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
					  AND template_key = 'cert_expiring'
					  AND params->>'notice_key' = $2
				)
			`, ownerID, noticeKey).Scan(&exists); err != nil {
				return err
			}
			if exists {
				return nil
			}
			paramsBytes, _ := json.Marshal(map[string]any{
				"notice_key": noticeKey,
				"domain_id":  d.id.String(),
				"host":       d.hostname,
				"window":     bucket,
				"expires":    expiresStr,
			})
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, 'cert_expiring', $3)
			`, id.NewV7(), ownerID, paramsBytes); err != nil {
				return err
			}
			if _, err := audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &d.wsID,
				ActorKind:   "system",
				Event:       "domain.cert_expiring",
				ObjectKind:  "domain",
				ObjectID:    &d.id,
				RequestID:   noticeKey,
				Facts: map[string]any{
					"hostname": d.hostname,
					"window":   bucket,
					"expires":  expiresStr,
				},
			}); err != nil {
				return err
			}
			if c.Cipher != nil {
				wsCopy := d.wsID
				status, err := c.enqueueUserMail(ctx, pgtx, ownerID, messaging.MailRequest{
					WorkspaceID:      &wsCopy,
					TemplateKey:      "cert_expiring",
					BusinessKey:      noticeKey,
					ActionURL:        actionURL,
					OptionalCategory: "resource_moderation",
					Vars: map[string]string{
						"expires": expiresStr,
						"host":    d.hostname,
					},
				})
				if err != nil || status == messaging.MailStatusFailed {
					if err == nil {
						err = fmt.Errorf("证书到期邮件入队失败: %s", noticeKey)
					}
					return err
				}
			}
			didSend = true
			return nil
		}); err != nil {
			return sent, err
		}
		if didSend {
			sent++
		}
	}
	if c.Logger != nil && sent > 0 {
		c.Logger.Info("域名证书即将到期检查完成", slog.Int("sent", sent))
	}
	return sent, nil
}
