package messaging

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

// QueryExecer 同时满足查询与写入接口（*pgxpool.Pool 与 pgx.Tx 均实现）。
type QueryExecer interface {
	outbox.Execer
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// MailRequest 定义通过统一辅助函数入队事务邮件的参数。
type MailRequest struct {
	WorkspaceID      *uuid.UUID
	TemplateKey      string
	BusinessKey      string
	ActionURL        string
	Vars             map[string]string
	OptionalCategory string // 为空表示必要通知，恒发送；非空按 notification_preferences 校验
}

// ShouldSendOptional 检查用户是否允许接收指定可选通知分类。
// 规则：
// - optionalCategory == ""（必要通知）恒返回 true。
// - 若 notification_preferences 无自定义行：resource_moderation、workspace_invite、ticket_updates、billing_reminders 默认 true，product_updates 及其他默认 false。
// - 若存在自定义行：按 optional_categories 切片是否包含该分类判断。
func ShouldSendOptional(ctx context.Context, q QueryExecer, userID uuid.UUID, optionalCategory string) (bool, error) {
	cat := strings.TrimSpace(optionalCategory)
	if cat == "" {
		return true, nil
	}
	if q == nil {
		return defaultOptionalPreference(cat), nil
	}
	var cats []string
	err := q.QueryRow(ctx, `SELECT optional_categories FROM notification_preferences WHERE user_id = $1`, userID).Scan(&cats)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return defaultOptionalPreference(cat), nil
		}
		return false, err
	}
	for _, c := range cats {
		if strings.TrimSpace(c) == cat {
			return true, nil
		}
	}
	return false, nil
}

func defaultOptionalPreference(cat string) bool {
	switch cat {
	case "resource_moderation", "workspace_invite", "ticket_updates", "billing_reminders":
		return true
	default:
		return false
	}
}

// MailEnqueueStatus 表示一次邮件入队尝试的精确结果。
type MailEnqueueStatus string

const (
	// MailStatusEnqueued 本次真实新增了 outbox 待投递记录。
	MailStatusEnqueued MailEnqueueStatus = "enqueued"
	// MailStatusDeduplicated 命中 outbox(topic, business_key) 幂等去重，未新增邮件。
	MailStatusDeduplicated MailEnqueueStatus = "deduplicated"
	// MailStatusSuppressed 因用户偏好关闭、缺少可用邮箱或未配置加密器而跳过发送。
	MailStatusSuppressed MailEnqueueStatus = "suppressed"
	// MailStatusFailed 加密或写入 outbox 失败。
	MailStatusFailed MailEnqueueStatus = "failed"
)

// EnqueueEmailMailDetailed 对已知收件人邮箱加密并幂等写入 mail.send outbox 事件，返回精确入队状态。
func EnqueueEmailMailDetailed(ctx context.Context, q outbox.Execer, cip *crypto.Cipher, toEmail, emailKey string, req MailRequest) (MailEnqueueStatus, error) {
	if cip == nil || q == nil {
		return MailStatusSuppressed, nil
	}
	addr := strings.TrimSpace(toEmail)
	if addr == "" || !strings.Contains(addr, "@") {
		return MailStatusSuppressed, nil
	}
	ek := strings.ToLower(strings.TrimSpace(emailKey))
	if ek == "" {
		ek = strings.ToLower(addr)
	}
	actionURL := strings.TrimSpace(req.ActionURL)
	if actionURL == "" {
		return MailStatusFailed, errors.New("mail action_url 不能为空")
	}
	vars := req.Vars
	if vars == nil {
		vars = map[string]string{}
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := cip.Encrypt([]byte(addr), []byte(aad))
	if err != nil {
		return MailStatusFailed, err
	}
	_, inserted, err := outbox.EnqueueWithInserted(ctx, q, outbox.Event{
		WorkspaceID: req.WorkspaceID,
		Topic:       "mail.send",
		BusinessKey: req.BusinessKey,
		Payload: map[string]any{
			"template_key":     req.TemplateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(ek))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
	if err != nil {
		return MailStatusFailed, err
	}
	if !inserted {
		return MailStatusDeduplicated, nil
	}
	return MailStatusEnqueued, nil
}

// EnqueueEmailMail 对已知收件人邮箱直接加密并幂等写入 mail.send outbox 事件。
// 仅在本次真实新增 outbox 记录时返回 true。
func EnqueueEmailMail(ctx context.Context, q outbox.Execer, cip *crypto.Cipher, toEmail, emailKey string, req MailRequest) (bool, error) {
	status, err := EnqueueEmailMailDetailed(ctx, q, cip, toEmail, emailKey, req)
	return status == MailStatusEnqueued, err
}

// EnqueueUserMailDetailed 查询用户主邮箱（优先已验证、未退役），校验可选通知偏好后幂等入队 mail.send。
func EnqueueUserMailDetailed(ctx context.Context, q QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req MailRequest) (MailEnqueueStatus, error) {
	if cip == nil || q == nil || userID == uuid.Nil {
		return MailStatusSuppressed, nil
	}
	allowed, err := ShouldSendOptional(ctx, q, userID, req.OptionalCategory)
	if err != nil {
		return MailStatusFailed, err
	}
	if !allowed {
		return MailStatusSuppressed, nil
	}
	var toEmail, emailKey string
	err = q.QueryRow(ctx, `
		SELECT address, email_key
		FROM user_emails
		WHERE user_id = $1 AND retired_at IS NULL
		ORDER BY (verified_at IS NOT NULL) DESC, is_primary DESC, id ASC
		LIMIT 1
	`, userID).Scan(&toEmail, &emailKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return MailStatusSuppressed, nil
		}
		return MailStatusFailed, err
	}
	return EnqueueEmailMailDetailed(ctx, q, cip, toEmail, emailKey, req)
}

// EnqueueUserMail 查询用户主邮箱（优先已验证、未退役），校验可选通知偏好后幂等入队 mail.send。
// 返回 enqueued=true 表示本次真实新增了 outbox 记录；去重、无可用邮箱或被偏好抑制时返回 (false, nil)。
func EnqueueUserMail(ctx context.Context, q QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req MailRequest) (bool, error) {
	status, err := EnqueueUserMailDetailed(ctx, q, cip, userID, req)
	return status == MailStatusEnqueued, err
}

// EnqueueWorkspaceOwnerMailDetailed 查询工作空间所有者 user_id 并调用 EnqueueUserMailDetailed 幂等入队。
func EnqueueWorkspaceOwnerMailDetailed(ctx context.Context, q QueryExecer, cip *crypto.Cipher, wid uuid.UUID, req MailRequest) (MailEnqueueStatus, error) {
	if cip == nil || q == nil || wid == uuid.Nil {
		return MailStatusSuppressed, nil
	}
	var ownerID uuid.UUID
	err := q.QueryRow(ctx, `
		SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
	`, wid).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return MailStatusSuppressed, nil
		}
		return MailStatusFailed, err
	}
	if req.WorkspaceID == nil {
		wsCopy := wid
		req.WorkspaceID = &wsCopy
	}
	return EnqueueUserMailDetailed(ctx, q, cip, ownerID, req)
}

// EnqueueWorkspaceOwnerMail 查询工作空间所有者 user_id 并调用 EnqueueUserMail 幂等入队。
func EnqueueWorkspaceOwnerMail(ctx context.Context, q QueryExecer, cip *crypto.Cipher, wid uuid.UUID, req MailRequest) (bool, error) {
	status, err := EnqueueWorkspaceOwnerMailDetailed(ctx, q, cip, wid, req)
	return status == MailStatusEnqueued, err
}
