package messaging

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

// MailPayload 对应 outbox 中 topic="mail.send" 的载荷结构。
type MailPayload struct {
	TemplateKey     string            `json:"template_key"`
	MailID          string            `json:"mail_id"`
	RecipientCipher string            `json:"recipient_cipher"`
	RecipientDigest string            `json:"recipient_digest"`
	AAD             string            `json:"aad"`
	ActionURL       string            `json:"action_url"`
	Vars            map[string]string `json:"vars"`
}

// Worker 处理事务发件箱中的邮件投递任务。
type Worker struct {
	Pool           *pgxpool.Pool
	Sender         mail.Sender
	SenderResolver func(ctx context.Context) (mail.Sender, string, error)
	Cipher         *crypto.Cipher
	Logger         *slog.Logger
}

// HandleOutbox 处理单条 mail.send 事件：先幂等写 mail_messages，再解密并投递。
func (w *Worker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p MailPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_mail_payload: %w", err)
	}
	rcBytes, err := base64.StdEncoding.DecodeString(p.RecipientCipher)
	if err != nil {
		return errors.New("invalid_recipient_cipher")
	}
	rdBytes, err := base64.StdEncoding.DecodeString(p.RecipientDigest)
	if err != nil {
		return errors.New("invalid_recipient_digest")
	}
	toPlain, err := w.Cipher.Decrypt(rcBytes, []byte(p.AAD))
	if err != nil {
		return errors.New("recipient_decrypt_failed")
	}
	toAddr := strings.TrimSpace(string(toPlain))

	// 检查退信/投诉抑制名单
	var suppressed bool
	_ = w.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM suppressions WHERE recipient_digest = $1)`, rdBytes).Scan(&suppressed)
	msgID := id.NewV7()
	if parsed, err := uuid.Parse(p.MailID); err == nil {
		msgID = parsed
	}
	if suppressed {
		_, _ = w.Pool.Exec(ctx, `
			INSERT INTO mail_messages (id, template_key, recipient_cipher, recipient_digest, dedupe_key, state, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'suppressed', now() + interval '24 hours')
			ON CONFLICT (dedupe_key) DO NOTHING
		`, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey)
		return nil
	}

	// 动态解析后台最新邮件通道与覆盖模板（DB 未配置则回落启动环境变量 Sender）
	activeSender := w.Sender
	if w.SenderResolver != nil {
		resolved, mode, rErr := w.SenderResolver(ctx)
		if rErr != nil {
			if activeSender == nil {
				return fmt.Errorf("mail_sender_resolve_failed: %w", rErr)
			}
			if w.Logger != nil {
				w.Logger.Warn("动态解析系统邮件配置失败，回落默认 Sender", slog.String("mode", mode), slog.String("error", rErr.Error()))
			}
		} else if mode == "disabled" {
			_, _ = w.Pool.Exec(ctx, `
				INSERT INTO mail_messages (id, template_key, recipient_cipher, recipient_digest, dedupe_key, state, expires_at)
				VALUES ($1, $2, $3, $4, $5, 'suppressed', now() + interval '24 hours')
				ON CONFLICT (dedupe_key) DO NOTHING
			`, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey)
			return nil
		} else if resolved != nil {
			activeSender = resolved
		}
	}

	// 幂等登记 mail_messages
	var existingState string
	err = w.Pool.QueryRow(ctx, `
		INSERT INTO mail_messages (id, template_key, recipient_cipher, recipient_digest, dedupe_key, state, expires_at)
		VALUES ($1, $2, $3, $4, $5, 'queued', now() + interval '24 hours')
		ON CONFLICT (dedupe_key) DO UPDATE SET dedupe_key = EXCLUDED.dedupe_key
		RETURNING state
	`, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey).Scan(&existingState)
	if err != nil {
		return fmt.Errorf("mail_message_insert_failed: %w", err)
	}
	if existingState == "sent" {
		return nil
	}

	sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	providerRef, err := activeSender.Send(sendCtx, mail.Message{
		TemplateKey: p.TemplateKey,
		To:          toAddr,
		ActionURL:   p.ActionURL,
		Vars:        p.Vars,
		MessageID:   msgID.String(),
	})
	if err != nil {
		_, _ = w.Pool.Exec(ctx, `UPDATE mail_messages SET state = 'failed' WHERE dedupe_key = $1`, rec.BusinessKey)
		return fmt.Errorf("smtp_send_failed: %w", err)
	}

	_, _ = w.Pool.Exec(ctx, `
		UPDATE mail_messages SET state = 'sent', provider_ref = $2 WHERE dedupe_key = $1
	`, rec.BusinessKey, providerRef)

	if w.Logger != nil {
		w.Logger.Info("事务邮件已投递",
			slog.String("template", p.TemplateKey),
			slog.String("provider_ref", providerRef),
			slog.String("mode", activeSender.Mode()),
		)
	}
	return nil
}
