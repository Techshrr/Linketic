package messaging

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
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
	Pool              *pgxpool.Pool
	Sender            mail.Sender
	SenderResolver    func(ctx context.Context) (mail.Sender, string, error)
	Cipher            *crypto.Cipher
	AppOrigin         string
	UnsubscribeSecret []byte
	Logger            *slog.Logger
}

// recordMailAuditState 幂等写入或更新 mail_messages 审计状态（绝不覆盖已 sent 记录）。
func (w *Worker) recordMailAuditState(ctx context.Context, msgID uuid.UUID, templateKey string, rcBytes, rdBytes []byte, dedupeKey, state, providerRef string) {
	var refVal any
	if strings.TrimSpace(providerRef) != "" {
		refVal = strings.TrimSpace(providerRef)
	}
	_, _ = w.Pool.Exec(ctx, `
		INSERT INTO mail_messages (id, template_key, recipient_cipher, recipient_digest, dedupe_key, provider_ref, state, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '24 hours')
		ON CONFLICT (dedupe_key) DO UPDATE
		SET state = CASE WHEN mail_messages.state = 'sent' THEN 'sent' ELSE EXCLUDED.state END,
		    provider_ref = CASE
		        WHEN mail_messages.state = 'sent' THEN mail_messages.provider_ref
		        WHEN EXCLUDED.provider_ref IS NOT NULL THEN EXCLUDED.provider_ref
		        ELSE mail_messages.provider_ref
		    END
	`, msgID, templateKey, rcBytes, rdBytes, dedupeKey, refVal, state)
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

	unsubCategory, isOptional := OptionalCategoryForTemplate(p.TemplateKey)

	// 检查退信/投诉与可选邮件退订抑制名单：
	// - 硬退信/投诉（category != optional_unsubscribe）阻断全部邮件；
	// - optional_unsubscribe 仅阻断可选通知模板，绝不阻断必要安全/账号/扣款/法律邮件。
	var supCategory string
	supErr := w.Pool.QueryRow(ctx, `SELECT category FROM suppressions WHERE recipient_digest = $1`, rdBytes).Scan(&supCategory)
	msgID := id.NewV7()
	if parsed, err := uuid.Parse(p.MailID); err == nil {
		msgID = parsed
	}
	if supErr == nil {
		if supCategory != SuppressionCategoryOptionalUnsubscribe || isOptional {
			w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "suppressed", "")
			return nil
		}
	}

	// 对可选通知模板，若收件人对应注册用户则复核其最新 notification_preferences
	// 例外：welcome 属于账号激活后的一次性欢迎邮件，默认未开启 product_updates 时不得拦截，
	// 但仍保留 product_updates 退订链接与 RFC 8058 一键退订头，且仍受 suppressions 约束。
	if isOptional && p.TemplateKey != "welcome" {
		var userID uuid.UUID
		uErr := w.Pool.QueryRow(ctx, `
			SELECT user_id
			FROM user_emails
			WHERE retired_at IS NULL AND sha256(convert_to(email_key, 'UTF8')) = $1
			ORDER BY is_primary DESC, verified_at DESC NULLS LAST, id ASC
			LIMIT 1
		`, rdBytes).Scan(&userID)
		if uErr == nil {
			allowed, prefErr := ShouldSendOptional(ctx, w.Pool, userID, unsubCategory)
			if prefErr == nil && !allowed {
				w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "suppressed", "")
				return nil
			}
		} else if !errors.Is(uErr, pgx.ErrNoRows) {
			return fmt.Errorf("lookup_mail_user_failed: %w", uErr)
		}
	}

	// 动态解析后台最新邮件通道与覆盖模板：若注入了 SenderResolver，解析失败严禁回落启动 w.Sender！
	activeSender := w.Sender
	if w.SenderResolver != nil {
		resolved, mode, rErr := w.SenderResolver(ctx)
		if rErr != nil {
			if errors.Is(rErr, mail.ErrRealEmailDisabled) {
				// provider_ref 在 001_core.sql 有 UNIQUE 约束，附带 msgID 防止多封拦截邮件触发 23505 唯一冲突
				w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "suppressed", "blocked:env_guard:"+msgID.String())
				if w.Logger != nil {
					w.Logger.Warn("邮件发送被环境总开关阻断，已标记 suppressed 不再重试",
						slog.String("mode", mode),
						slog.String("template", p.TemplateKey),
						slog.String("error", rErr.Error()),
					)
				}
				return rErr
			}
			w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "failed", "")
			if w.Logger != nil {
				w.Logger.Warn("动态解析系统邮件配置失败，按 fail-closed 拦截（禁止回落默认 Sender）",
					slog.String("mode", mode),
					slog.String("template", p.TemplateKey),
					slog.String("error", rErr.Error()),
				)
			}
			return fmt.Errorf("mail_sender_resolve_failed: %w", rErr)
		}
		if mode == "disabled" {
			w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "suppressed", "blocked:mail_disabled:"+msgID.String())
			return nil
		}
		if resolved == nil {
			w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "failed", "")
			return fmt.Errorf("%w: 解析器未返回有效发送器 (mode=%s)", mail.ErrMailConfigInvalid, mode)
		}
		activeSender = resolved
	}
	if activeSender == nil {
		w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "failed", "")
		return fmt.Errorf("%w: 未配置邮件发送器", mail.ErrMailConfigInvalid)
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

	outMsg := mail.Message{
		TemplateKey: p.TemplateKey,
		To:          toAddr,
		ActionURL:   p.ActionURL,
		Vars:        p.Vars,
		MessageID:   msgID.String(),
	}
	if isOptional && strings.TrimSpace(w.AppOrigin) != "" && len(w.UnsubscribeSecret) > 0 {
		if tok := SignUnsubscribeToken(w.UnsubscribeSecret, rdBytes, unsubCategory, time.Now().UTC()); tok != "" {
			base := strings.TrimRight(strings.TrimSpace(w.AppOrigin), "/")
			escapedTok := url.QueryEscape(tok)
			outMsg.UnsubscribeURL = base + "/unsubscribe?token=" + escapedTok
			outMsg.OneClickUnsubscribeURL = base + "/api/v1/mail/unsubscribe?token=" + escapedTok
		}
	}

	sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	providerRef, err := activeSender.Send(sendCtx, outMsg)
	if err != nil {
		if errors.Is(err, mail.ErrRealEmailDisabled) {
			w.recordMailAuditState(ctx, msgID, p.TemplateKey, rcBytes, rdBytes, rec.BusinessKey, "suppressed", "blocked:env_guard:"+msgID.String())
			return err
		}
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
