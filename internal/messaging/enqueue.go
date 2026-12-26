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
// - 若 notification_preferences 无自定义行：resource_moderation 与 workspace_invite 默认 true，product_updates 及其他默认 false。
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
	case "resource_moderation", "workspace_invite":
		return true
	default:
		return false
	}
}

// EnqueueEmailMail 对已知收件人邮箱直接加密并幂等写入 mail.send outbox 事件。
func EnqueueEmailMail(ctx context.Context, q outbox.Execer, cip *crypto.Cipher, toEmail, emailKey string, req MailRequest) (bool, error) {
	if cip == nil || q == nil {
		return false, nil
	}
	addr := strings.TrimSpace(toEmail)
	if addr == "" || !strings.Contains(addr, "@") {
		return false, nil
	}
	ek := strings.ToLower(strings.TrimSpace(emailKey))
	if ek == "" {
		ek = strings.ToLower(addr)
	}
	actionURL := strings.TrimSpace(req.ActionURL)
	if actionURL == "" {
		return false, errors.New("mail action_url 不能为空")
	}
	vars := req.Vars
	if vars == nil {
		vars = map[string]string{}
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := cip.Encrypt([]byte(addr), []byte(aad))
	if err != nil {
		return false, err
	}
	_, err = outbox.Enqueue(ctx, q, outbox.Event{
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
		return false, err
	}
	return true, nil
}

// EnqueueUserMail 查询用户主邮箱（优先已验证、未退役），校验可选通知偏好后幂等入队 mail.send。
// 返回 enqueued=true 表示已写入 outbox；无可用邮箱或被用户偏好抑制时返回 (false, nil)。
func EnqueueUserMail(ctx context.Context, q QueryExecer, cip *crypto.Cipher, userID uuid.UUID, req MailRequest) (bool, error) {
	if cip == nil || q == nil || userID == uuid.Nil {
		return false, nil
	}
	allowed, err := ShouldSendOptional(ctx, q, userID, req.OptionalCategory)
	if err != nil || !allowed {
		return false, err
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
			return false, nil
		}
		return false, err
	}
	return EnqueueEmailMail(ctx, q, cip, toEmail, emailKey, req)
}

// EnqueueWorkspaceOwnerMail 查询工作空间所有者 user_id 并调用 EnqueueUserMail 幂等入队。
func EnqueueWorkspaceOwnerMail(ctx context.Context, q QueryExecer, cip *crypto.Cipher, wid uuid.UUID, req MailRequest) (bool, error) {
	if cip == nil || q == nil || wid == uuid.Nil {
		return false, nil
	}
	var ownerID uuid.UUID
	err := q.QueryRow(ctx, `
		SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1
	`, wid).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		return false, err
	}
	if req.WorkspaceID == nil {
		wsCopy := wid
		req.WorkspaceID = &wsCopy
	}
	return EnqueueUserMail(ctx, q, cip, ownerID, req)
}
