package auth

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/workspaces"
)

func (s *Service) loadUserAuthSummary(ctx context.Context, userID uuid.UUID) ([]string, bool) {
	methods := make([]string, 0, 3)
	var hasPw bool
	_ = s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM credentials WHERE user_id = $1)`, userID).Scan(&hasPw)
	if hasPw {
		methods = append(methods, "password")
	}
	rows, err := s.Pool.Query(ctx, `SELECT provider FROM identities WHERE user_id = $1 ORDER BY provider ASC`, userID)
	if err == nil {
		for rows.Next() {
			var p string
			if rows.Scan(&p) == nil {
				methods = append(methods, p)
			}
		}
		rows.Close()
	}
	var mfa bool
	_ = s.Pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM mfa_factors
			WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
		)
	`, userID).Scan(&mfa)
	return methods, mfa
}

func (s *Service) countPrimaryCredentials(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID) (int, error) {
	var pwCount, idCount int
	if err := pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM credentials WHERE user_id = $1`, userID).Scan(&pwCount); err != nil {
		return 0, err
	}
	if err := pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM identities WHERE user_id = $1`, userID).Scan(&idCount); err != nil {
		return 0, err
	}
	return pwCount + idCount, nil
}

func (s *Service) requireStepUp(w http.ResponseWriter, r *http.Request, p httpapi.AuthPrincipal) bool {
	var stepUpAt *time.Time
	err := s.Pool.QueryRow(r.Context(), `SELECT step_up_at FROM sessions WHERE id = $1 AND user_id = $2`, p.SessionID, p.UserID).Scan(&stepUpAt)
	if err != nil || stepUpAt == nil || time.Since(*stepUpAt) > stepUpTTL {
		httpapi.WriteForbidden(w, r, "step_up_required", "请完成安全身份核验", "为保障您的账号与资产安全，继续前请先确认本人身份。")
		return false
	}
	return true
}

func (s *Service) enqueueMail(ctx context.Context, q outbox.Execer, wsID *uuid.UUID, templateKey, bizKey, toEmail, emailKey, actionURL string, vars map[string]string) error {
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := s.Cipher.Encrypt([]byte(toEmail), []byte(aad))
	if err != nil {
		return err
	}
	_, err = outbox.Enqueue(ctx, q, outbox.Event{
		WorkspaceID: wsID,
		Topic:       "mail.send",
		BusinessKey: bizKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
	return err
}

func (s *Service) issueFullSession(ctx context.Context, w http.ResponseWriter, r *http.Request, userID uuid.UUID, userEpoch int, displayName, emailAddr, timeZone, userState string) (map[string]any, error) {
	rawSession, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		return nil, err
	}
	sessID := id.NewV7()
	deviceLabel := truncateStr(strings.TrimSpace(r.UserAgent()), 80)
	if deviceLabel == "" {
		deviceLabel = "未知设备"
	}
	if userState == "active" {
		_ = tx.WithRetry(ctx, s.Pool, 3, func(pgtx pgx.Tx) error {
			_, _, _, err := workspaces.EnsurePersonalWorkspaceTx(ctx, pgtx, userID, s.Config.Region, emailAddr)
			return err
		})
	}
	var hadHistory, seenDevice bool
	_ = s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sessions WHERE user_id = $1)`, userID).Scan(&hadHistory)
	if hadHistory {
		_ = s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sessions WHERE user_id = $1 AND lower(btrim(device_label)) = lower(btrim($2)))`, userID, deviceLabel).Scan(&seenDevice)
	}
	// 仅对无密码且无 MFA 的纯社交账号预置初始 step_up_at 窗口（防首登设密/开 MFA 死锁）；
	// 其余账号仍须显式完成 step-up 再验证（AT-023）。
	var hasPwd, hasMFA bool
	if err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM credentials WHERE user_id = $1)`, userID).Scan(&hasPwd); err != nil {
		return nil, err
	}
	if err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM mfa_factors WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL)`, userID).Scan(&hasMFA); err != nil {
		return nil, err
	}
	var initStepUp *time.Time
	if !hasPwd && !hasMFA {
		now := time.Now().UTC()
		initStepUp = &now
	}
	if _, err := s.Pool.Exec(ctx, `
		INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, sessID, userID, sessDigest, userEpoch, deviceLabel, time.Now().UTC().Add(sessionAbsoluteTTL), initStepUp); err != nil {
		return nil, err
	}
	if hadHistory && !seenDevice && strings.TrimSpace(emailAddr) != "" {
		_, emailKey, ok := normalizeEmail(emailAddr)
		if !ok {
			emailKey = strings.ToLower(strings.TrimSpace(emailAddr))
		}
		secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
		_ = s.enqueueMail(ctx, s.Pool, nil, "device", "device:"+sessID.String(), emailAddr, emailKey, secURL, map[string]string{
			"device": deviceLabel,
			"time":   time.Now().UTC().Format(time.RFC3339),
		})
	}
	s.setCustomerSessionCookie(w, rawSession, int(sessionAbsoluteTTL.Seconds()))
	csrf, _ := s.ensureCSRFCookie(w, r, true)
	methods, mfa := s.loadUserAuthSummary(ctx, userID)
	return map[string]any{
		"next": "complete",
		"csrf": csrf,
		"user": UserDTO{
			ID:          userID.String(),
			DisplayName: displayName,
			Email:       emailAddr,
			TimeZone:    timeZone,
			Methods:     methods,
			MFA:         mfa,
			State:       userState,
		},
	}, nil
}

// ForgotPasswordInput 对应 ForgotPasswordInput。
type ForgotPasswordInput struct {
	Email   string              `json:"email"`
	Captcha *captcha.Submission `json:"captcha,omitempty"`
}

// HandleForgotPassword 处理 POST /api/v1/auth/password/forgot（中性响应防枚举）。
func (s *Service) HandleForgotPassword(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "forgot_ip", clientIPKey(r), 10, 5*time.Minute) {
		return
	}
	var input ForgotPasswordInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请求格式无效。", nil)
		return
	}
	displayEmail, emailKey, ok := normalizeEmail(input.Email)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请输入有效的邮箱地址。", map[string]string{"email": "邮箱格式无效"})
		return
	}
	if !s.checkRateLimit(w, r, "forgot_email", emailKey, 5, 10*time.Minute) {
		return
	}
	if s.Captcha != nil {
		if err := s.Captcha.Verify(r.Context(), captcha.SceneForgotPassword, input.Captcha, httpapi.ClientIP(r)); err != nil {
			s.writeCaptchaError(w, r, err)
			return
		}
	}

	var userID uuid.UUID
	var userState string
	err := s.Pool.QueryRow(r.Context(), `
		SELECT u.id, u.state
		FROM user_emails ue
		JOIN users u ON u.id = ue.user_id
		WHERE ue.email_key = $1 AND ue.verified_at IS NOT NULL AND ue.retired_at IS NULL AND ue.is_primary = true
	`, emailKey).Scan(&userID, &userState)
	if err != nil || userState == "suspended" || userState == "closed" {
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	var hasPassword bool
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM credentials WHERE user_id = $1)`, userID).Scan(&hasPassword)
	if !hasPassword {
		// 纯社交账号仅发送原登录方式帮助，不发重置链接（AT-013）
		var provider string
		_ = s.Pool.QueryRow(r.Context(), `SELECT provider FROM identities WHERE user_id = $1 ORDER BY created_at ASC LIMIT 1`, userID).Scan(&provider)
		if provider == "" {
			provider = "第三方账号"
		} else if provider == "google" {
			provider = "Google"
		} else if provider == "github" {
			provider = "GitHub"
		}
		_ = s.enqueueMail(
			r.Context(), s.Pool, nil,
			"social_help", "social_help:"+id.NewV7().String(),
			displayEmail, emailKey,
			strings.TrimRight(s.Config.AppOrigin, "/")+"/login",
			map[string]string{"provider": provider},
		)
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	rawTok, tokDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tokID := id.NewV7()
	resetURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/reset-password?token=" + rawTok
	_ = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE action_tokens SET used_at = now()
			WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL
		`, userID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, expires_at)
			VALUES ($1, 'reset_password', $2, $3, $4)
		`, tokID, tokDigest, userID, time.Now().UTC().Add(resetTokenTTL)); err != nil {
			return err
		}
		return s.enqueueMail(r.Context(), pgtx, nil, "reset", "reset:"+tokID.String(), displayEmail, emailKey, resetURL, map[string]string{"expires": "20 分钟"})
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ResetPasswordInput 对应 ResetPasswordInput。
type ResetPasswordInput struct {
	Token    string `json:"token"`
	Password string `json:"password"`
}

// HandleResetPassword 处理 POST /api/v1/auth/password/reset（递增 auth_epoch 撤销全部会话，保留 MFA，AT-014）。
func (s *Service) HandleResetPassword(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "reset_pw_ip", clientIPKey(r), 20, 5*time.Minute) {
		return
	}
	var input ResetPasswordInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "重置密码参数无效。", nil)
		return
	}
	rawToken := strings.TrimSpace(input.Token)
	if rawToken == "" {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "重置链接已失效", "该链接无效、已使用或已过期，请重新申请。", nil)
		return
	}
	minPwLen := password.DefaultMinPasswordLen
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(r.Context())
		if g.MinPasswordLength >= password.DefaultMinPasswordLen {
			minPwLen = g.MinPasswordLength
		}
	}
	if err := password.ValidatePolicyWithMin(input.Password, minPwLen); err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}
	// 先轻量校验重置令牌有效性，再执行高成本 Argon2id 哈希，防止随机 token CPU DoS。
	digest := crypto.SHA256Bytes([]byte(rawToken))
	var tokValid bool
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM action_tokens
			WHERE digest = $1 AND purpose = 'reset_password' AND used_at IS NULL AND expires_at > now()
		)
	`, digest).Scan(&tokValid); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if !tokValid {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "重置链接已失效", "该链接无效、已使用或已过期，请重新申请。", nil)
		return
	}
	pwHash, err := password.HashWithMin(input.Password, minPwLen)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}
	errExpired := errors.New("ticket_expired")
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var tokID, userID uuid.UUID
		var expiresAt time.Time
		var usedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, user_id, expires_at, used_at
			FROM action_tokens
			WHERE digest = $1 AND purpose = 'reset_password'
			FOR UPDATE
		`, digest).Scan(&tokID, &userID, &expiresAt, &usedAt); err != nil {
			return errExpired
		}
		if usedAt != nil || !expiresAt.After(time.Now().UTC()) {
			return errExpired
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE action_tokens SET used_at = now()
			WHERE user_id = $1 AND purpose = 'reset_password' AND used_at IS NULL
		`, userID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO credentials (user_id, password_hash, changed_at)
			VALUES ($1, $2, now())
			ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, changed_at = now()
		`, userID, pwHash); err != nil {
			return err
		}
		// 递增 auth_epoch 并撤销所有旧会话（保留 mfa_factors 不动）
		if _, err := pgtx.Exec(r.Context(), `UPDATE users SET auth_epoch = auth_epoch + 1 WHERE id = $1`, userID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, userID); err != nil {
			return err
		}
		var emailAddr, emailKey string
		_ = pgtx.QueryRow(r.Context(), `SELECT address, email_key FROM user_emails WHERE user_id = $1 AND is_primary = true`, userID).Scan(&emailAddr, &emailKey)
		if emailAddr != "" {
			_ = s.enqueueMail(r.Context(), pgtx, nil, "password_changed", "pwchg:"+tokID.String(), emailAddr, emailKey,
				strings.TrimRight(s.Config.AppOrigin, "/")+"/account/security",
				map[string]string{"time": time.Now().UTC().Format("2006-01-02 15:04 UTC")})
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "auth.password_reset",
			ObjectKind: "user",
			ObjectID:   &userID,
			RequestID:  reqID,
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errExpired) {
			httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "重置链接已失效", "该重置链接已使用或已过期，请重新申请找回密码。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	s.clearCustomerSessionCookie(w)
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// StepUpInput 对应 StepUpInput。
type StepUpInput struct {
	Method string `json:"method"`
	Proof  string `json:"proof"`
}

// HandleStepUp 处理 POST /api/v1/auth/step-up（10 分钟敏感操作再验证窗口）。
func (s *Service) HandleStepUp(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.checkRateLimit(w, r, "stepup_user", p.UserID.String(), 10, 5*time.Minute) {
		return
	}
	var input StepUpInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "再验证请求格式无效。", nil)
		return
	}
	switch input.Method {
	case "password":
		var pwHash string
		if err := s.Pool.QueryRow(r.Context(), `SELECT password_hash FROM credentials WHERE user_id = $1`, p.UserID).Scan(&pwHash); err != nil {
			httpapi.WriteUnauthorized(w, r, "当前账号尚未设置密码，请使用其他验证方式。")
			return
		}
		match, err := password.Verify(input.Proof, pwHash)
		if err != nil || !match {
			httpapi.WriteUnauthorized(w, r, "密码验证未通过，请重试。")
			return
		}
	case "totp":
		var factorID uuid.UUID
		var secretCipher []byte
		var lastStep *int64
		if err := s.Pool.QueryRow(r.Context(), `
			SELECT id, secret_cipher, last_step FROM mfa_factors
			WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
			LIMIT 1
		`, p.UserID).Scan(&factorID, &secretCipher, &lastStep); err != nil {
			httpapi.WriteBadRequest(w, r, "尚未启用动态口令验证。", nil)
			return
		}
		secretBytes, err := s.Cipher.Decrypt(secretCipher, []byte("mfa:"+factorID.String()))
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		step, ok := VerifyTOTP(string(secretBytes), input.Proof, lastStep, time.Now().UTC())
		if !ok {
			httpapi.WriteUnauthorized(w, r, "动态口令无效或已使用，请重试。")
			return
		}
		tag, err := s.Pool.Exec(r.Context(), `
			UPDATE mfa_factors SET last_step = $2
			WHERE id = $1 AND (last_step IS NULL OR last_step < $2)
		`, factorID, step)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if tag.RowsAffected() != 1 {
			httpapi.WriteUnauthorized(w, r, "动态口令无效或已使用，请重试。")
			return
		}
	case "social":
		proof := strings.TrimSpace(input.Proof)
		if proof == "" {
			httpapi.WriteUnauthorized(w, r, "请先完成第三方身份再验证。")
			return
		}
		proofDigest := crypto.SHA256Bytes([]byte(proof))
		tag, err := s.Pool.Exec(r.Context(), `
			UPDATE action_tokens
			SET used_at = now()
			WHERE digest = $1 AND purpose = 'social_reauth' AND user_id = $2
			  AND binding_id = $3 AND used_at IS NULL AND expires_at > now()
		`, proofDigest, p.UserID, p.SessionID)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if tag.RowsAffected() != 1 {
			httpapi.WriteUnauthorized(w, r, "第三方身份再验证凭证无效或已过期，请重试。")
			return
		}
	default:
		httpapi.WriteBadRequest(w, r, "不支持的再验证方式。", nil)
		return
	}

	if _, err := s.Pool.Exec(r.Context(), `UPDATE sessions SET step_up_at = now() WHERE id = $1`, p.SessionID); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"next": "complete"})
}

// HandleListSessions 处理 GET /api/v1/me/sessions。
func (s *Service) HandleListSessions(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, device_label, seen_at, expires_at
		FROM sessions
		WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND epoch = $2
		ORDER BY seen_at DESC
		LIMIT 100
	`, p.UserID, p.Epoch)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0)
	for rows.Next() {
		var sid uuid.UUID
		var device string
		var seenAt, expiresAt time.Time
		if err := rows.Scan(&sid, &device, &seenAt, &expiresAt); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		items = append(items, map[string]any{
			"id":         sid.String(),
			"device":     device,
			"current":    sid == p.SessionID,
			"seen_at":    seenAt.UTC().Format(time.RFC3339),
			"expires_at": expiresAt.UTC().Format(time.RFC3339),
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// HandleRevokeSession 处理 DELETE /api/v1/me/sessions/{id}。
func (s *Service) HandleRevokeSession(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	sid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2`, sid, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	if sid == p.SessionID {
		s.clearCustomerSessionCookie(w)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleLogoutAll 处理 POST /api/v1/auth/logout-all（递增 auth_epoch 撤销全部设备）。
func (s *Service) HandleLogoutAll(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `UPDATE users SET auth_epoch = auth_epoch + 1 WHERE id = $1`, p.UserID); err != nil {
			return err
		}
		_, err := pgtx.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, p.UserID)
		return err
	}); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	s.clearCustomerSessionCookie(w)
	s.setCookie(w, s.csrfCookieName(), "", -1, false)
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// EditMeInput 对应 EditMeInput。
type EditMeInput struct {
	DisplayName jsonx.OptionalNullable[string] `json:"display_name"`
	TimeZone    jsonx.OptionalNullable[string] `json:"time_zone"`
}

// HandleEditMe 处理 PATCH /api/v1/me。
func (s *Service) HandleEditMe(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input EditMeInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "个人资料格式无效。", nil)
		return
	}
	if !input.DisplayName.Set && !input.TimeZone.Set {
		httpapi.WriteBadRequest(w, r, "请至少提供一个待更新字段。", nil)
		return
	}
	var curName, curTZ, state string
	if err := s.Pool.QueryRow(r.Context(), `SELECT display_name, time_zone, state FROM users WHERE id = $1`, p.UserID).Scan(&curName, &curTZ, &state); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if input.DisplayName.Set && !input.DisplayName.Null {
		name := strings.TrimSpace(input.DisplayName.Value)
		if name == "" || utf8.RuneCountInString(name) > 80 {
			httpapi.WriteBadRequest(w, r, "显示名长度需在 1–80 个字符之间。", map[string]string{"display_name": "长度无效"})
			return
		}
		curName = name
	}
	if input.TimeZone.Set && !input.TimeZone.Null {
		tz := strings.TrimSpace(input.TimeZone.Value)
		if tz == "" || len(tz) > 64 {
			httpapi.WriteBadRequest(w, r, "时区格式无效。", map[string]string{"time_zone": "格式无效"})
			return
		}
		curTZ = tz
	}
	if _, err := s.Pool.Exec(r.Context(), `UPDATE users SET display_name = $2, time_zone = $3 WHERE id = $1`, p.UserID, curName, curTZ); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	methods, mfa := s.loadUserAuthSummary(r.Context(), p.UserID)
	httpx.WriteJSON(w, http.StatusOK, UserDTO{
		ID: p.UserID.String(), DisplayName: curName, Email: p.Email, TimeZone: curTZ, Methods: methods, MFA: mfa, State: state,
	})
}

// ChangeEmailInput 对应 ChangeEmailInput。
type ChangeEmailInput struct {
	Email string `json:"email"`
}

// HandleChangeEmail 处理 POST /api/v1/me/email（需 step-up，发送确认邮件到新邮箱）。
func (s *Service) HandleChangeEmail(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	if !s.checkRateLimit(w, r, "change_email_user", p.UserID.String(), 5, 10*time.Minute) {
		return
	}
	var input ChangeEmailInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "邮箱参数无效。", nil)
		return
	}
	displayEmail, emailKey, ok := normalizeEmail(input.Email)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请输入有效的邮箱地址。", map[string]string{"email": "邮箱格式无效"})
		return
	}
	var exists bool
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM user_emails WHERE email_key = $1 AND verified_at IS NOT NULL AND retired_at IS NULL)`, emailKey).Scan(&exists)
	if exists {
		httpapi.WriteConflict(w, r, "email_taken", "邮箱已被使用", "该邮箱已关联其他账号，请更换后重试。")
		return
	}

	rawTok, tokDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	emailID := id.NewV7()
	tokID := id.NewV7()
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
			VALUES ($1, $2, $3, $4, NULL, false)
		`, emailID, p.UserID, displayEmail, emailKey); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
			VALUES ($1, 'change_email', $2, $3, $4, $5)
		`, tokID, tokDigest, p.UserID, emailID, time.Now().UTC().Add(verifyTokenTTL)); err != nil {
			return err
		}
		verifyURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/verify-email?token=" + rawTok + "&purpose=change_email"
		return s.enqueueMail(r.Context(), pgtx, nil, "email_verify", "emailchg:"+tokID.String(), displayEmail, emailKey, verifyURL, map[string]string{"expires": "24 小时"})
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ChangePasswordInput 对应 ChangePasswordInput。
type ChangePasswordInput struct {
	Password string `json:"password"`
}

// HandleChangePassword 处理 POST /api/v1/me/password（需 step-up，须已有已验证邮箱）。
func (s *Service) HandleChangePassword(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input ChangePasswordInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "密码参数无效。", nil)
		return
	}
	minPwLen := password.DefaultMinPasswordLen
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(r.Context())
		if g.MinPasswordLength >= password.DefaultMinPasswordLen {
			minPwLen = g.MinPasswordLength
		}
	}
	if err := password.ValidatePolicyWithMin(input.Password, minPwLen); err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}
	pwHash, err := password.HashWithMin(input.Password, minPwLen)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}
	if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO credentials (user_id, password_hash, changed_at)
			VALUES ($1, $2, now())
			ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, changed_at = now()
		`, p.UserID, pwHash); err != nil {
			return err
		}
		// ENG-P2-08：修改密码后撤销除当前会话外的全部其他设备会话
		_, err := pgtx.Exec(r.Context(), `
			UPDATE sessions SET revoked_at = now()
			WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL
		`, p.UserID, p.SessionID)
		return err
	}); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if p.Email != "" {
		_, ek, _ := normalizeEmail(p.Email)
		_ = s.enqueueMail(r.Context(), s.Pool, nil, "password_changed", "pwupd:"+id.NewV7().String(), p.Email, ek,
			strings.TrimRight(s.Config.AppOrigin, "/")+"/account/security",
			map[string]string{"time": time.Now().UTC().Format("2006-01-02 15:04 UTC")})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// UnlinkInput 对应 UnlinkInput。
type UnlinkInput struct {
	Provider string `json:"provider"`
}

// HandleUnlinkIdentity 处理 POST /api/v1/me/identities/unlink（step-up + 禁移除最后一种主凭据 AT-022）。
func (s *Service) HandleUnlinkIdentity(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input UnlinkInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || (input.Provider != "google" && input.Provider != "github") {
		httpapi.WriteBadRequest(w, r, "请指定有效的第三方登录方式（google 或 github）。", nil)
		return
	}
	errLast := errors.New("last_credential")
	errNotFound := errors.New("not_found")
	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var locked int
		if err := pgtx.QueryRow(r.Context(), `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, p.UserID).Scan(&locked); err != nil {
			return err
		}
		total, err := s.countPrimaryCredentials(r.Context(), pgtx, p.UserID)
		if err != nil {
			return err
		}
		var exists bool
		if err := pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM identities WHERE user_id = $1 AND provider = $2)`, p.UserID, input.Provider).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return errNotFound
		}
		// AT-022：MFA 不算主凭据，必须保留至少一种主凭据
		if total <= 1 {
			return errLast
		}
		_, err = pgtx.Exec(r.Context(), `DELETE FROM identities WHERE user_id = $1 AND provider = $2`, p.UserID, input.Provider)
		if err != nil {
			return err
		}
		var primaryEmail, primaryEmailKey string
		if qErr := pgtx.QueryRow(r.Context(), `SELECT address, email_key FROM user_emails WHERE user_id = $1 AND is_primary = true AND retired_at IS NULL LIMIT 1`, p.UserID).Scan(&primaryEmail, &primaryEmailKey); qErr == nil && primaryEmail != "" {
			provLabel := "Google"
			if input.Provider == "github" {
				provLabel = "GitHub"
			}
			secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
			_ = s.enqueueMail(r.Context(), pgtx, nil, "identity_removed",
				fmt.Sprintf("identity_removed:%s:%s:%s", p.UserID.String(), input.Provider, id.NewV7().String()),
				primaryEmail, primaryEmailKey, secURL,
				map[string]string{"provider": provLabel, "time": time.Now().UTC().Format(time.RFC3339)})
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, errLast) {
			httpapi.WriteConflict(w, r, "last_credential", "无法解绑最后一种登录方式", "解绑后将无法登录账号，请先设置登录密码或绑定其他登录方式（两步验证不计为主凭据）。")
			return
		}
		if errors.Is(txErr, errNotFound) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleStartMFA 处理 POST /api/v1/me/mfa/start（需 step-up，生成待确认 TOTP 密钥与 otpauth URI）。
func (s *Service) HandleStartMFA(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	secret, err := GenerateTOTPSecret()
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	factorID := id.NewV7()
	sealed, err := s.Cipher.Encrypt([]byte(secret), []byte("mfa:"+factorID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO mfa_factors (id, user_id, kind, secret_cipher)
		VALUES ($1, $2, 'totp', $3)
	`, factorID, p.UserID, sealed); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"enrollment": factorID.String(),
		"setup_uri":  BuildTOTPSetupURI(s.effectiveBrandName(r.Context()), p.Email, secret),
	})
}

// ConfirmMfaInput 对应 ConfirmMfaInput。
type ConfirmMfaInput struct {
	Enrollment string `json:"enrollment"`
	Code       string `json:"code"`
}

// HandleConfirmMFA 处理 POST /api/v1/me/mfa/confirm（校验动态口令记录 last_step，生成 10 个单次恢复码仅本次返回）。
func (s *Service) HandleConfirmMFA(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input ConfirmMfaInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "确认参数无效。", nil)
		return
	}
	factorID, err := uuid.Parse(strings.TrimSpace(input.Enrollment))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var secretCipher []byte
	var confirmedAt *time.Time
	var lastStep *int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT secret_cipher, confirmed_at, last_step FROM mfa_factors
		WHERE id = $1 AND user_id = $2 AND disabled_at IS NULL
	`, factorID, p.UserID).Scan(&secretCipher, &confirmedAt, &lastStep); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if confirmedAt != nil {
		httpapi.WriteConflict(w, r, "mfa_already_confirmed", "两步验证已启用", "该验证器已完成绑定，如需更换请先关闭后再重新启用。")
		return
	}
	secretBytes, err := s.Cipher.Decrypt(secretCipher, []byte("mfa:"+factorID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	step, valid := VerifyTOTP(string(secretBytes), input.Code, lastStep, time.Now().UTC())
	if !valid {
		httpapi.WriteBadRequest(w, r, "动态口令不正确或已过期，请检查设备时间后重试。", map[string]string{"code": "动态口令无效"})
		return
	}
	codes, err := GenerateRecoveryCodes(10)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		// 停用旧因子
		if _, err := pgtx.Exec(r.Context(), `UPDATE mfa_factors SET disabled_at = now() WHERE user_id = $1 AND id <> $2 AND disabled_at IS NULL`, p.UserID, factorID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE mfa_factors SET confirmed_at = now(), last_step = $2 WHERE id = $1`, factorID, step); err != nil {
			return err
		}
		for _, code := range codes {
			digest := crypto.SHA256Bytes([]byte(strings.ToUpper(strings.ReplaceAll(code, "-", ""))))
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO recovery_codes (id, factor_id, digest) VALUES ($1, $2, $3)
			`, id.NewV7(), factorID, digest); err != nil {
				return err
			}
		}
		if strings.TrimSpace(p.Email) != "" {
			_, emailKey, ok := normalizeEmail(p.Email)
			if !ok {
				emailKey = strings.ToLower(strings.TrimSpace(p.Email))
			}
			secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
			_ = s.enqueueMail(r.Context(), pgtx, nil, "mfa_changed", "mfa_changed:confirm:"+factorID.String(), p.Email, emailKey, secURL, map[string]string{
				"time": time.Now().UTC().Format(time.RFC3339),
			})
		}
		return nil
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"codes": codes})
}

// HandleDisableMFA 处理 POST /api/v1/me/mfa/disable（需 step-up）。
func (s *Service) HandleDisableMFA(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `UPDATE mfa_factors SET disabled_at = now() WHERE user_id = $1 AND disabled_at IS NULL`, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() > 0 && strings.TrimSpace(p.Email) != "" {
		_, emailKey, ok := normalizeEmail(p.Email)
		if !ok {
			emailKey = strings.ToLower(strings.TrimSpace(p.Email))
		}
		secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
		_ = s.enqueueMail(r.Context(), s.Pool, nil, "mfa_changed", "mfa_changed:disable:"+p.UserID.String()+":"+id.NewV7().String(), p.Email, emailKey, secURL, map[string]string{
			"time": time.Now().UTC().Format(time.RFC3339),
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleRotateRecoveryCodes 处理 POST /api/v1/me/mfa/recovery（需 step-up，轮换并失效全部旧恢复码）。
func (s *Service) HandleRotateRecoveryCodes(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var factorID uuid.UUID
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT id FROM mfa_factors WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL LIMIT 1
	`, p.UserID).Scan(&factorID); err != nil {
		httpapi.WriteBadRequest(w, r, "尚未启用两步验证，无法轮换恢复码。", nil)
		return
	}
	codes, err := GenerateRecoveryCodes(10)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `DELETE FROM recovery_codes WHERE factor_id = $1`, factorID); err != nil {
			return err
		}
		for _, code := range codes {
			digest := crypto.SHA256Bytes([]byte(strings.ToUpper(strings.ReplaceAll(code, "-", ""))))
			if _, err := pgtx.Exec(r.Context(), `INSERT INTO recovery_codes (id, factor_id, digest) VALUES ($1, $2, $3)`, id.NewV7(), factorID, digest); err != nil {
				return err
			}
		}
		if strings.TrimSpace(p.Email) != "" {
			_, emailKey, ok := normalizeEmail(p.Email)
			if !ok {
				emailKey = strings.ToLower(strings.TrimSpace(p.Email))
			}
			secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
			_ = s.enqueueMail(r.Context(), pgtx, nil, "mfa_changed", "mfa_changed:rotate:"+factorID.String()+":"+id.NewV7().String(), p.Email, emailKey, secURL, map[string]string{
				"time": time.Now().UTC().Format(time.RFC3339),
			})
		}
		return nil
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"codes": codes})
}

// VerifyMfaInput 对应 VerifyMfaInput。
type VerifyMfaInput struct {
	Challenge string `json:"challenge"`
	Code      string `json:"code"`
}

// HandleVerifyMFA 处理 POST /api/v1/auth/mfa/verify（5m challenge，支持 6 位 TOTP 或单次恢复码 AT-023）。
// ENG-P1-02：将恢复码/TOTP 消耗与 action_tokens 核销合并至同一事务并 FOR UPDATE，防并发误烧恢复码。
// ENG-P0-02：核销通过后若用户处于 closing 状态，改为签发 closure_challenge 而非直接发正式会话。
func (s *Service) HandleVerifyMFA(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "mfa_ip", clientIPKey(r), 20, 5*time.Minute) {
		return
	}
	var input VerifyMfaInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "二次验证参数无效。", nil)
		return
	}
	chalStr := strings.TrimSpace(input.Challenge)
	if chalStr == "" {
		httpapi.WriteBadRequest(w, r, "缺少验证挑战令牌。", nil)
		return
	}
	if !s.checkRateLimit(w, r, "mfa_chal", chalStr, 5, 5*time.Minute) {
		return
	}
	chalDigest := crypto.SHA256Bytes([]byte(chalStr))
	cleanCode := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(input.Code), "-", ""))

	errExpired := errors.New("ticket_expired")
	errInvalidCode := errors.New("invalid_code")
	var userID uuid.UUID
	var displayName, emailAddr, timeZone, userState string
	var userEpoch int

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var tokID uuid.UUID
		var expiresAt time.Time
		var usedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, user_id, expires_at, used_at FROM action_tokens
			WHERE digest = $1 AND purpose = 'mfa_challenge'
			FOR UPDATE
		`, chalDigest).Scan(&tokID, &userID, &expiresAt, &usedAt); err != nil || usedAt != nil || !expiresAt.After(time.Now().UTC()) {
			return errExpired
		}

		var factorID uuid.UUID
		var secretCipher []byte
		var lastStep *int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, secret_cipher, last_step FROM mfa_factors
			WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
			LIMIT 1
			FOR UPDATE
		`, userID).Scan(&factorID, &secretCipher, &lastStep); err != nil {
			return errInvalidCode
		}

		verified := false
		if len(cleanCode) == 6 {
			if secretBytes, err := s.Cipher.Decrypt(secretCipher, []byte("mfa:"+factorID.String())); err == nil {
				if step, ok := VerifyTOTP(string(secretBytes), cleanCode, lastStep, time.Now().UTC()); ok {
					if _, err := pgtx.Exec(r.Context(), `UPDATE mfa_factors SET last_step = $2 WHERE id = $1`, factorID, step); err != nil {
						return err
					}
					verified = true
				}
			}
		}
		if !verified && len(cleanCode) >= 8 {
			rcDigest := crypto.SHA256Bytes([]byte(cleanCode))
			tag, err := pgtx.Exec(r.Context(), `
				UPDATE recovery_codes SET used_at = now()
				WHERE factor_id = $1 AND digest = $2 AND used_at IS NULL
			`, factorID, rcDigest)
			if err == nil && tag.RowsAffected() == 1 {
				verified = true
			}
		}
		if !verified {
			return errInvalidCode
		}

		tag, err := pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL`, tokID)
		if err != nil || tag.RowsAffected() != 1 {
			return errExpired
		}

		return pgtx.QueryRow(r.Context(), `
			SELECT u.display_name,
			       COALESCE((SELECT address FROM user_emails ue WHERE ue.user_id = u.id AND ue.is_primary = true LIMIT 1), ''),
			       u.time_zone, u.state, u.auth_epoch
			FROM users u WHERE u.id = $1
		`, userID).Scan(&displayName, &emailAddr, &timeZone, &userState, &userEpoch)
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errExpired):
			httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "验证会话已失效", "二次验证已过期或已使用，请重新登录。", nil)
		case errors.Is(txErr, errInvalidCode):
			httpapi.WriteUnauthorized(w, r, "动态口令或恢复码无效，或已被使用。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}

	if userState == "closing" {
		s.issueChallenge(w, r, userID, "closure_challenge", "closure_challenge")
		return
	}
	if userState != "active" {
		httpapi.WriteForbidden(w, r, "account_unavailable", "账号当前不可登录", "账号处于受限、待验证或关闭状态。")
		return
	}

	resp, err := s.issueFullSession(r.Context(), w, r, userID, userEpoch, displayName, emailAddr, timeZone, userState)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}
