package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/privacy"
	"github.com/linketic/linketic/internal/settings"
)

// StartSocialInput 对应 StartSocialInput。
type StartSocialInput struct {
	Provider   string  `json:"provider"`
	Intent     string  `json:"intent"`
	ReturnPath *string `json:"return_path"`
}

func safeReturnPath(raw *string) string {
	if raw == nil {
		return "/"
	}
	p := strings.TrimSpace(*raw)
	if p == "" || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || strings.Contains(p, "\\") {
		return "/"
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "/"
		}
	}
	return p
}

// resolveOAuthProvider 优先从后台动态设置读取对应第三方登录适配器，无 Settings 时回退至启动期注入实例。
func (s *Service) resolveOAuthProvider(ctx context.Context, provider string) (oauth.Provider, bool) {
	if s.Settings != nil {
		p, ok, err := s.Settings.ResolveOAuthProvider(ctx, provider)
		if err != nil {
			return nil, false
		}
		if ok && p != nil {
			return p, true
		}
		// 若数据库已明确保存 general 设置或当前环境已禁用，严禁绕过回退到启动期实例
		return nil, false
	}
	if s.OAuth == nil {
		return nil, false
	}
	return s.OAuth, true
}

// HandleStartSocial 处理 POST /api/v1/auth/social/start（5m auth_transactions）。
func (s *Service) HandleStartSocial(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "social_start_ip", clientIPKey(r), 30, time.Minute) {
		return
	}
	var input StartSocialInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "社交登录请求格式无效。", nil)
		return
	}
	if input.Provider != "google" && input.Provider != "github" {
		httpapi.WriteBadRequest(w, r, "仅支持 google 或 github 登录。", nil)
		return
	}
	if input.Intent != "login" && input.Intent != "link" && input.Intent != "reauth" {
		httpapi.WriteBadRequest(w, r, "intent 仅支持 login、link 或 reauth。", nil)
		return
	}
	op, enabled := s.resolveOAuthProvider(r.Context(), input.Provider)
	if !enabled || op == nil {
		httpapi.WriteForbidden(w, r, "feature_disabled", "暂未启用第三方登录", "当前环境未启用或未配置该第三方身份服务。")
		return
	}

	var boundUserID *uuid.UUID
	if input.Intent == "link" || input.Intent == "reauth" {
		p, ok := s.ResolveSession(r.Context(), r)
		if !ok {
			httpapi.WriteUnauthorized(w, r, "请先登录后再发起此操作。")
			return
		}
		if input.Intent == "link" && !s.requireStepUp(w, r, p) {
			return
		}
		if input.Intent == "reauth" {
			var hasBound bool
			_ = s.Pool.QueryRow(r.Context(), `
				SELECT EXISTS(SELECT 1 FROM identities WHERE user_id = $1 AND provider = $2)
			`, p.UserID, input.Provider).Scan(&hasBound)
			if !hasBound {
				httpapi.WriteBadRequest(w, r, "当前账号未绑定该第三方身份，无法用于安全再验证。", nil)
				return
			}
		}
		boundUserID = &p.UserID
	}

	browserDigest, err := s.ensurePreCookie(w, r)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	txID := id.NewV7()
	stateRaw, stateDigest, err := crypto.RandomToken(24)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	nonceRaw, nonceDigest, err := crypto.RandomToken(24)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	pkceVerifier, _, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	pkceCipher, err := s.Cipher.Encrypt([]byte(pkceVerifier), []byte("social:"+txID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	ctxBytes, _ := json.Marshal(map[string]string{"nonce": nonceRaw, "state": stateRaw})
	ctxCipher, err := s.Cipher.Encrypt(ctxBytes, []byte("social-ctx:"+txID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO auth_transactions (
			id, intent, provider, user_id, browser_digest, state_digest, nonce_digest, pkce_cipher, context_cipher, return_path, expires_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
	`, txID, input.Intent, input.Provider, boundUserID, browserDigest, stateDigest, nonceDigest, pkceCipher, ctxCipher, safeReturnPath(input.ReturnPath), time.Now().UTC().Add(socialTxTTL)); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	authURL := oauth.BuildLocalAuthURL(input.Provider, stateRaw)
	if op.Mode() == "live" {
		if input.Provider == "google" {
			// live 模式下 Google 统一走 GIS ID Token（携带本事务 nonce），不再返回误导性的授权码跳转地址。
			authURL = ""
		} else if urlBuilder, ok := op.(interface {
			BuildAuthURL(provider, state, nonce, codeChallenge string) (string, error)
		}); ok {
			built, err := urlBuilder.BuildAuthURL(input.Provider, stateRaw, nonceRaw, oauth.PKCEChallengeS256(pkceVerifier))
			if err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			authURL = built
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"transaction":       txID.String(),
		"nonce":             nonceRaw,
		"authorization_url": authURL,
		"expires_in":        int(socialTxTTL.Seconds()),
	})
}

// GoogleCredentialInput 对应 GoogleCredentialInput。
type GoogleCredentialInput struct {
	Transaction string `json:"transaction"`
	Credential  string `json:"credential"`
	Entry       string `json:"entry"`
}

// HandleGoogleCredential 处理 POST /api/v1/auth/google/credential。
func (s *Service) HandleGoogleCredential(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "google_cred_ip", clientIPKey(r), 30, time.Minute) {
		return
	}
	op, enabled := s.resolveOAuthProvider(r.Context(), "google")
	if !enabled || op == nil {
		httpapi.WriteForbidden(w, r, "feature_disabled", "暂未启用 Google 登录", "当前环境未启用或未配置 Google 身份服务。")
		return
	}
	var input GoogleCredentialInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "Google 登录凭证格式无效。", nil)
		return
	}
	if input.Entry != "button" && input.Entry != "onetap" {
		httpapi.WriteBadRequest(w, r, "entry 仅支持 button 或 onetap。", nil)
		return
	}
	txID, err := uuid.Parse(strings.TrimSpace(input.Transaction))
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "登录事务无效", "请重新发起 Google 登录。", nil)
		return
	}
	browserDigest, ok := s.readPreCookieDigest(r)
	if !ok {
		httpapi.WriteForbidden(w, r, "browser_mismatch", "无法校验登录浏览器", "请在同一浏览器窗口中重试。")
		return
	}

	var intent, provider, returnPath string
	var boundUserID *uuid.UUID
	var ctxCipher []byte
	err = s.Pool.QueryRow(r.Context(), `
		UPDATE auth_transactions SET used_at = now()
		WHERE id = $1 AND provider = 'google' AND browser_digest = $2 AND used_at IS NULL AND expires_at > now()
		RETURNING intent, provider, user_id, context_cipher, return_path
	`, txID, browserDigest).Scan(&intent, &provider, &boundUserID, &ctxCipher, &returnPath)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "登录事务已失效", "该登录请求已使用或已过期，请重试。", nil)
		return
	}

	var txCtx map[string]string
	if plain, err := s.Cipher.Decrypt(ctxCipher, []byte("social-ctx:"+txID.String())); err == nil {
		_ = json.Unmarshal(plain, &txCtx)
	}
	expectedNonce := strings.TrimSpace(txCtx["nonce"])
	if op.Mode() == "live" && expectedNonce == "" {
		httpapi.WriteUnauthorized(w, r, "登录事务缺少有效 nonce，请重新发起。")
		return
	}
	ident, err := op.VerifyGoogle(r.Context(), input.Credential, expectedNonce)
	if err != nil {
		httpapi.WriteUnauthorized(w, r, "Google 身份验证未通过，请重试。")
		return
	}
	s.completeSocialIdentity(w, r, intent, boundUserID, returnPath, ident)
}

// GithubExchangeInput 对应 GithubExchangeInput。
type GithubExchangeInput struct {
	Code  string `json:"code"`
	State string `json:"state"`
}

// HandleGithubExchange 处理 POST /api/v1/auth/github/exchange。
func (s *Service) HandleGithubExchange(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "github_ex_ip", clientIPKey(r), 30, time.Minute) {
		return
	}
	op, enabled := s.resolveOAuthProvider(r.Context(), "github")
	if !enabled || op == nil {
		httpapi.WriteForbidden(w, r, "feature_disabled", "暂未启用 GitHub 登录", "当前环境未启用或未配置 GitHub 身份服务。")
		return
	}
	var input GithubExchangeInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "GitHub 授权参数格式无效。", nil)
		return
	}
	stateDigest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.State)))
	browserDigest, ok := s.readPreCookieDigest(r)
	if !ok {
		httpapi.WriteForbidden(w, r, "browser_mismatch", "无法校验登录浏览器", "请在同一浏览器窗口中重试。")
		return
	}

	var txID uuid.UUID
	var intent, returnPath string
	var boundUserID *uuid.UUID
	var pkceCipher []byte
	err := s.Pool.QueryRow(r.Context(), `
		UPDATE auth_transactions SET used_at = now()
		WHERE state_digest = $1 AND provider = 'github' AND browser_digest = $2 AND used_at IS NULL AND expires_at > now()
		RETURNING id, intent, user_id, pkce_cipher, return_path
	`, stateDigest, browserDigest).Scan(&txID, &intent, &boundUserID, &pkceCipher, &returnPath)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "授权状态已失效", "GitHub 授权已过期或被重放，请重新发起。", nil)
		return
	}
	verifierBytes, err := s.Cipher.Decrypt(pkceCipher, []byte("social:"+txID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	ident, err := op.ExchangeGitHub(r.Context(), input.Code, string(verifierBytes))
	if err != nil {
		httpapi.WriteUnauthorized(w, r, "GitHub 授权验证未通过，请重试。")
		return
	}
	s.completeSocialIdentity(w, r, intent, boundUserID, returnPath, ident)
}

func (s *Service) completeSocialIdentity(w http.ResponseWriter, r *http.Request, intent string, boundUserID *uuid.UUID, returnPath string, ident oauth.VerifiedIdentity) {
	// 0. 敏感操作社交再验证（解决无密码无 MFA 账号 step-up 死锁）
	if intent == "reauth" {
		p, ok := s.ResolveSession(r.Context(), r)
		if !ok || boundUserID == nil || p.UserID != *boundUserID {
			httpapi.WriteUnauthorized(w, r, "安全再验证需要保持当前登录会话。")
			return
		}
		var ownerID uuid.UUID
		if err := s.Pool.QueryRow(r.Context(), `
			SELECT user_id FROM identities WHERE provider = $1 AND subject = $2
		`, ident.Provider, ident.Subject).Scan(&ownerID); err != nil || ownerID != p.UserID {
			httpapi.WriteUnauthorized(w, r, "验证的第三方账号与当前登录账号不匹配。")
			return
		}
		rawProof, proofDigest, err := crypto.RandomToken(32)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
			if _, err := pgtx.Exec(r.Context(), `UPDATE sessions SET step_up_at = now() WHERE id = $1 AND user_id = $2`, p.SessionID, p.UserID); err != nil {
				return err
			}
			_, err := pgtx.Exec(r.Context(), `
				INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
				VALUES ($1, 'social_reauth', $2, $3, $4, $5)
			`, id.NewV7(), proofDigest, p.UserID, p.SessionID, time.Now().UTC().Add(socialTxTTL))
			return err
		}); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"next":         "complete",
			"reauth_proof": rawProof,
			"return_path":  returnPath,
		})
		return
	}

	// 1. 显式绑定意图（AT-021：必须已有会话+提权+归属匹配，严禁覆盖他人绑定）
	if intent == "link" {
		p, ok := s.ResolveSession(r.Context(), r)
		if !ok || boundUserID == nil || p.UserID != *boundUserID {
			httpapi.WriteUnauthorized(w, r, "绑定身份需要重新验证当前登录会话。")
			return
		}
		if !s.requireStepUp(w, r, p) {
			return
		}
		var ownerID uuid.UUID
		err := s.Pool.QueryRow(r.Context(), `SELECT user_id FROM identities WHERE provider = $1 AND subject = $2`, ident.Provider, ident.Subject).Scan(&ownerID)
		if err == nil && ownerID != p.UserID {
			httpapi.WriteConflict(w, r, "identity_in_use", "该第三方账号已被他人绑定", "不能将已属于其他账号的身份转让或合并。")
			return
		}
		if _, err := s.Pool.Exec(r.Context(), `
			INSERT INTO identities (id, user_id, provider, subject)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (user_id, provider) DO UPDATE SET subject = EXCLUDED.subject
		`, id.NewV7(), p.UserID, ident.Provider, ident.Subject); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		var primaryEmail, primaryEmailKey string
		_ = s.Pool.QueryRow(r.Context(), `SELECT address, email_key FROM user_emails WHERE user_id = $1 AND is_primary = true AND retired_at IS NULL LIMIT 1`, p.UserID).Scan(&primaryEmail, &primaryEmailKey)
		if primaryEmail != "" {
			provLabel := "Google"
			if ident.Provider == "github" {
				provLabel = "GitHub"
			}
			secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
			_ = s.enqueueMail(r.Context(), s.Pool, nil, "identity_linked",
				fmt.Sprintf("identity_linked:%s:%s", p.UserID.String(), id.NewV7().String()),
				primaryEmail, primaryEmailKey, secURL,
				map[string]string{"provider": provLabel, "time": time.Now().UTC().Format(time.RFC3339)})
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"next": "complete", "return_path": returnPath})
		return
	}

	// 2. 已绑定身份 -> 检查状态与 MFA -> 建会话
	var userID uuid.UUID
	var displayName, emailAddr, timeZone, userState string
	var userEpoch int
	err := s.Pool.QueryRow(r.Context(), `
		SELECT u.id, u.display_name,
		       COALESCE((SELECT address FROM user_emails ue WHERE ue.user_id = u.id AND ue.is_primary = true LIMIT 1), ''),
		       u.time_zone, u.state, u.auth_epoch
		FROM identities i
		JOIN users u ON u.id = i.user_id
		WHERE i.provider = $1 AND i.subject = $2
	`, ident.Provider, ident.Subject).Scan(&userID, &displayName, &emailAddr, &timeZone, &userState, &userEpoch)
	if err == nil {
		if userState != "active" && userState != "closing" {
			httpapi.WriteForbidden(w, r, "account_unavailable", "账号当前不可登录", "该账号已被限制或关闭。")
			return
		}
		var hasMFA bool
		_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM mfa_factors WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL)`, userID).Scan(&hasMFA)
		if hasMFA {
			s.issueChallenge(w, r, userID, "mfa_challenge", "mfa")
			return
		}
		if userState == "closing" {
			s.issueChallenge(w, r, userID, "closure_challenge", "closure_challenge")
			return
		}
		resp, err := s.issueFullSession(r.Context(), w, r, userID, userEpoch, displayName, emailAddr, timeZone, userState)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		resp["return_path"] = returnPath
		httpx.WriteJSON(w, http.StatusOK, resp)
		return
	}

	// 3. 未绑定且存在权威邮箱：检查是否命中已有已验证邮箱 -> 返回 link_required（绝不自动合并 AT-019）
	if ident.AuthoritativeEmail && ident.Email != "" {
		_, emailKey, ok := normalizeEmail(ident.Email)
		if ok {
			var hit bool
			_ = s.Pool.QueryRow(r.Context(), `
				SELECT EXISTS(
					SELECT 1 FROM user_emails
					WHERE email_key = $1 AND verified_at IS NOT NULL AND retired_at IS NULL
				)
			`, emailKey).Scan(&hit)
			if hit {
				httpx.WriteJSON(w, http.StatusOK, map[string]any{"next": "link_required"})
				return
			}
		}
	}

	// 4. 首次第三方登录：统一检查注册开关（老用户登录已在上方分支放行）
	if s.Settings != nil && !s.Settings.IsRegistrationAllowed(r.Context()) {
		httpapi.WriteForbidden(w, r, "registration_disabled", "暂未开放新用户注册", "管理员当前已暂停公开注册；已有账号仍可继续登录。")
		return
	}
	// 签发临时 signup challenge（consent 或 supply_email），确认前绝不建号（AT-015/016）
	browserDigest, _ := s.readPreCookieDigest(r)
	rawChal, chalDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	txID := id.NewV7()
	payload, _ := json.Marshal(ident)
	sealed, err := s.Cipher.Encrypt(payload, []byte("signup:"+txID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO auth_transactions (id, intent, provider, browser_digest, state_digest, context_cipher, return_path, expires_at)
		VALUES ($1, 'signup', $2, $3, $4, $5, $6, $7)
	`, txID, ident.Provider, browserDigest, chalDigest, sealed, returnPath, time.Now().UTC().Add(socialTxTTL)); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	next := "consent"
	if !ident.AuthoritativeEmail || ident.Email == "" {
		next = "supply_email"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"next":        next,
		"challenge":   rawChal,
		"return_path": returnPath,
	})
}

// FinishSignupInput 对应 FinishSignupInput。
type FinishSignupInput struct {
	Challenge string `json:"challenge"`
	Email     string `json:"email"`
	Legal     struct {
		TermsID     string `json:"terms_id"`
		PrivacyID   string `json:"privacy_id"`
		AcceptTerms bool   `json:"accept_terms"`
		Marketing   bool   `json:"marketing"`
	} `json:"legal"`
}

// HandleFinishSignup 处理 POST /api/v1/auth/social/finish（确认条款后才建号/空间/欢迎信）。
func (s *Service) HandleFinishSignup(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "finish_signup_ip", clientIPKey(r), 20, 5*time.Minute) {
		return
	}
	if s.Settings != nil && !s.Settings.IsRegistrationAllowed(r.Context()) {
		httpapi.WriteForbidden(w, r, "registration_disabled", "暂未开放新用户注册", "管理员当前已暂停公开注册；已有账号仍可继续登录。")
		return
	}
	var input FinishSignupInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "注册确认参数格式无效。", nil)
		return
	}
	if !input.Legal.AcceptTerms {
		httpapi.WriteBadRequest(w, r, "请先同意服务条款。", map[string]string{"legal.accept_terms": "必须同意服务条款"})
		return
	}
	termsID, err1 := uuid.Parse(strings.TrimSpace(input.Legal.TermsID))
	privacyID, err2 := uuid.Parse(strings.TrimSpace(input.Legal.PrivacyID))
	if err1 != nil || err2 != nil {
		httpapi.WriteBadRequest(w, r, "法律条款版本无效。", nil)
		return
	}
	var legalCount int
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*) FROM legal_versions
		WHERE (id = $1 AND document = 'terms') OR (id = $2 AND document = 'privacy')
	`, termsID, privacyID).Scan(&legalCount); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if legalCount != 2 {
		httpapi.WriteBadRequest(w, r, "法律条款版本无效或已失效，请刷新页面后重试。", map[string]string{"legal": "条款版本无效"})
		return
	}
	browserDigest, ok := s.readPreCookieDigest(r)
	if !ok {
		httpapi.WriteForbidden(w, r, "browser_mismatch", "无法校验注册浏览器", "请在同一浏览器窗口中完成注册确认。")
		return
	}
	chalDigest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Challenge)))
	var txID uuid.UUID
	var ctxCipher []byte
	var returnPath string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT id, context_cipher, return_path
		FROM auth_transactions
		WHERE state_digest = $1 AND intent = 'signup' AND browser_digest = $2 AND used_at IS NULL AND expires_at > now()
	`, chalDigest, browserDigest).Scan(&txID, &ctxCipher, &returnPath); err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "注册会话已失效", "请重新发起第三方登录。", nil)
		return
	}
	plain, err := s.Cipher.Decrypt(ctxCipher, []byte("signup:"+txID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var ident oauth.VerifiedIdentity
	if err := json.Unmarshal(plain, &ident); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	rawEmail := ident.Email
	needsEmailVerify := false
	if !ident.AuthoritativeEmail || rawEmail == "" {
		rawEmail = input.Email
		needsEmailVerify = true
	}
	// 先校验邮箱格式再消耗 challenge，避免用户输错邮箱导致一次性注册事务作废
	displayEmail, emailKey, ok := normalizeEmail(rawEmail)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请提供有效的邮箱地址。", map[string]string{"email": "邮箱格式无效"})
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE auth_transactions SET used_at = now()
		WHERE id = $1 AND intent = 'signup' AND browser_digest = $2 AND used_at IS NULL AND expires_at > now()
	`, txID, browserDigest)
	if err != nil || tag.RowsAffected() != 1 {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "注册会话已失效", "请重新发起第三方登录。", nil)
		return
	}

	var exists bool
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM user_emails WHERE email_key = $1 AND verified_at IS NOT NULL AND retired_at IS NULL)`, emailKey).Scan(&exists)
	if exists {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"next": "link_required"})
		return
	}

	userID := id.NewV7()
	emailID := id.NewV7()
	wsID := id.NewV7()
	wsSlug := settings.GetPersonalWorkspacePrefix(r.Context(), s.Pool) + strings.ReplaceAll(wsID.String()[:13], "-", "")
	displayName := ident.DisplayName
	if displayName == "" {
		displayName = strings.Split(displayEmail, "@")[0]
	}

	userState := "active"
	if needsEmailVerify {
		userState = "pending"
	}

	err = tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO users (id, display_name, time_zone, state, auth_epoch)
			VALUES ($1, $2, 'Asia/Shanghai', $3, 1)
		`, userID, displayName, userState); err != nil {
			return err
		}
		if needsEmailVerify {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
				VALUES ($1, $2, $3, $4, NULL, false)
			`, emailID, userID, displayEmail, emailKey); err != nil {
				return err
			}
		} else {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
				VALUES ($1, $2, $3, $4, now(), true)
			`, emailID, userID, displayEmail, emailKey); err != nil {
				return err
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO identities (id, user_id, provider, subject)
			VALUES ($1, $2, $3, $4)
		`, id.NewV7(), userID, ident.Provider, ident.Subject); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `INSERT INTO legal_events (id, user_id, version_id, source, action, purpose) VALUES ($1,$2,$3,'social_signup','accept','terms')`, id.NewV7(), userID, termsID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `INSERT INTO legal_events (id, user_id, version_id, source, action, purpose) VALUES ($1,$2,$3,'social_signup','notice','privacy')`, id.NewV7(), userID, privacyID); err != nil {
			return err
		}
		if input.Legal.Marketing {
			if _, err := pgtx.Exec(r.Context(), `INSERT INTO legal_events (id, user_id, version_id, source, action, purpose) VALUES ($1,$2,$3,'social_signup','consent','marketing')`, id.NewV7(), userID, privacyID); err != nil {
				return err
			}
		}

		if needsEmailVerify {
			rawTok, tokDigest, err := crypto.RandomToken(32)
			if err != nil {
				return err
			}
			tokID := id.NewV7()
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
				VALUES ($1, 'verify_email', $2, $3, $4, $5)
			`, tokID, tokDigest, userID, emailID, time.Now().UTC().Add(verifyTokenTTL)); err != nil {
				return err
			}
			verifyURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/verify-email?token=" + rawTok
			return s.enqueueMail(r.Context(), pgtx, nil, "verify", "verify:"+tokID.String(), displayEmail, emailKey, verifyURL, map[string]string{"expires": "24 小时"})
		}

		// 权威邮箱已确认，创建唯一个人空间并发送欢迎信
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state, billing_email)
			VALUES ($1, '个人空间', $2, $3, $4, $5, 'active', $6)
		`, wsID, wsSlug, userID, uuid.MustParse(FreePlanID), s.Config.Region, displayEmail); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
			return err
		}
		return s.enqueueMail(r.Context(), pgtx, &wsID, "welcome", "welcome:"+userID.String(), displayEmail, emailKey,
			strings.TrimRight(s.Config.AppOrigin, "/")+"/w/"+wsSlug+"/resources", map[string]string{"brand": s.effectiveBrandName(r.Context())})
	})
	if err != nil {
		httpapi.WriteConflict(w, r, "identity_exists", "账号或身份已存在", "请直接登录或更换其他方式。")
		return
	}

	if needsEmailVerify {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"next": "verify_email"})
		return
	}
	resp, err := s.issueFullSession(r.Context(), w, r, userID, 1, displayName, displayEmail, "Asia/Shanghai", "active")
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	resp["return_path"] = returnPath
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleListNotifications 处理 GET /api/v1/me/notifications。
func (s *Service) HandleListNotifications(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, template_key, params, read_at, created_at
		FROM notifications
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT 50
	`, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0)
	for rows.Next() {
		var nid uuid.UUID
		var tplKey string
		var paramsBytes []byte
		var readAt *time.Time
		var createdAt time.Time
		if err := rows.Scan(&nid, &tplKey, &paramsBytes, &readAt, &createdAt); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		var params map[string]string
		_ = json.Unmarshal(paramsBytes, &params)
		title, body := formatNoticeSummary(tplKey, params)
		item := map[string]any{
			"id":         nid.String(),
			"title":      title,
			"body":       body,
			"created_at": createdAt.UTC().Format(time.RFC3339),
		}
		if readAt != nil {
			item["read_at"] = readAt.UTC().Format(time.RFC3339)
		}
		items = append(items, item)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

func formatNoticeSummary(tplKey string, params map[string]string) (string, string) {
	switch tplKey {
	case "resource_approved":
		return "短链安全审核通过", "你提交的短链已通过安全检查，现在可以公开访问。"
	case "resource_blocked":
		return "短链未通过安全审核", "该短链命中风险规则，已暂时限制分发，如有异议可提交申诉。"
	case "resource_review_error":
		return "安全审核暂未完成", "审核服务暂时不可用，该短链保持未发布状态。"
	default:
		reason := ""
		if params != nil {
			reason = params["reason"]
		}
		if reason == "" {
			reason = "请查看详情。"
		}
		return "系统通知", reason
	}
}

// HandleReadNotification 处理 POST /api/v1/me/notifications/{id}/read。
func (s *Service) HandleReadNotification(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	nid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, _ = s.Pool.Exec(r.Context(), `UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2`, nid, p.UserID)
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleReadAllNotifications 处理 POST /api/v1/me/notifications/read-all。
func (s *Service) HandleReadAllNotifications(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE notifications
		SET read_at = now()
		WHERE user_id = $1 AND read_at IS NULL
	`, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"updated": tag.RowsAffected(),
	})
}

// HandleGetPreferences 处理 GET /api/v1/me/preferences。
func (s *Service) HandleGetPreferences(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var cats []string
	err := s.Pool.QueryRow(r.Context(), `SELECT optional_categories FROM notification_preferences WHERE user_id = $1`, p.UserID).Scan(&cats)
	if errors.Is(err, pgx.ErrNoRows) {
		// 未自定义偏好时返回产品默认开启的可选类别（与 messaging.ShouldSendOptional 保持一致）
		cats = messaging.DefaultOptionalCategoriesCopy()
	} else if cats == nil {
		cats = []string{}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"categories": cats})
}

// SettingsInput 对应 Settings。
type SettingsInput struct {
	Categories []string `json:"categories"`
}

// HandleUpdatePreferences 处理 PUT /api/v1/me/preferences。
func (s *Service) HandleUpdatePreferences(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input SettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "通知偏好格式无效。", nil)
		return
	}
	if input.Categories == nil {
		input.Categories = []string{}
	}
	filtered := make([]string, 0, len(input.Categories))
	seen := make(map[string]struct{}, len(input.Categories))
	for _, raw := range input.Categories {
		cat := strings.TrimSpace(raw)
		if !messaging.IsValidOptionalCategory(cat) {
			httpapi.WriteBadRequest(w, r, "包含不支持的通知偏好分类："+cat, map[string]string{"categories": "仅允许保存平台支持的通知分类"})
			return
		}
		if _, exists := seen[cat]; exists {
			continue
		}
		seen[cat] = struct{}{}
		filtered = append(filtered, cat)
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO notification_preferences (user_id, optional_categories, updated_at)
		VALUES ($1, $2, now())
		ON CONFLICT (user_id) DO UPDATE SET optional_categories = EXCLUDED.optional_categories, updated_at = now()
	`, p.UserID, filtered); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"categories": filtered})
}

// PreferenceInput 对应 Preference。
type PreferenceInput struct {
	PolicyID string `json:"policy_id"`
	Purpose  string `json:"purpose"`
	Choice   string `json:"choice"`
}

// HandleConsent 处理 POST /api/v1/me/consents。
func (s *Service) HandleConsent(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input PreferenceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "偏好参数无效。", nil)
		return
	}
	pid, err := uuid.Parse(strings.TrimSpace(input.PolicyID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "政策版本编号无效。", nil)
		return
	}
	_, _ = s.Pool.Exec(r.Context(), `
		INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
		VALUES ($1, $2, $3, 'account', $4, $5)
	`, id.NewV7(), p.UserID, pid, input.Choice, input.Purpose)
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// PrivacyRequestInput 对应 PrivacyRequestInput。
type PrivacyRequestInput struct {
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
}

// HandlePrivacyRequest 处理 POST /api/v1/me/privacy（step-up；唯一团队 Owner 禁直接注销 AT-024）。
func (s *Service) HandlePrivacyRequest(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input PrivacyRequestInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "隐私请求格式无效。", nil)
		return
	}
	if input.Kind != "export" && input.Kind != "close" && input.Kind != "correct" {
		httpapi.WriteBadRequest(w, r, "请求类型仅支持 export、close 或 correct。", nil)
		return
	}

	if input.Kind == "close" {
		blockers, err := privacy.CheckCloseBlockers(r.Context(), s.Pool, p.UserID)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		for _, b := range blockers {
			if b == "active_team_owner" {
				httpapi.WriteConflict(w, r, "last_owner", "仍担任团队所有者", "请先移交或关闭所有你负责的团队空间，再申请注销账号。")
				return
			}
		}
		if len(blockers) > 0 {
			httpx.WriteProblem(w, r, http.StatusConflict, "close_blocked", "当前无法提交注销申请",
				"请先处理完个人空间的有效订阅、付费权益、未结账单或未决申诉举报后再申请注销。", map[string]string{"blockers": strings.Join(blockers, ",")})
			return
		}
	}

	if input.Kind == "export" {
		policy, store, storeErr := s.resolvePrivacyExportDeps(r.Context())
		if storeErr != nil {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "export_unavailable", "个人数据导出暂不可用",
				"读取导出私有存储配置失败，请稍后再试或联系管理员通过工单处理。", nil)
			return
		}
		res, err := privacy.EnqueueExport(r.Context(), s.Pool, store, s.Cipher, policy, p.UserID, logx.RequestIDFromContext(r.Context()), time.Now().UTC())
		if err != nil {
			s.writePrivacyExportError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
			"id":        res.JobID.String(),
			"export_id": res.ExportID.String(),
			"kind":      "privacy.export",
			"state":     res.State,
			"progress":  0,
		})
		return
	}
	jobID := id.NewV7()
	state := "queued"
	progress := 0
	if input.Kind == "correct" {
		state = "queued"
		progress = 0
	}
	err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if input.Kind == "correct" && strings.TrimSpace(input.Detail) != "" {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, 'privacy_correct_received', $3)
			`, id.NewV7(), p.UserID, fmt.Sprintf(`{"job_id":%q,"note_len":%d}`, jobID.String(), len([]rune(strings.TrimSpace(input.Detail))))); err != nil {
				return err
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, $4, $5)
		`, jobID, p.UserID, "privacy."+input.Kind, state, progress); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at)
			VALUES ($1, $2, $3, 'pending', $4, now() + interval '30 days')
		`, id.NewV7(), p.UserID, input.Kind, jobID); err != nil {
			return err
		}
		if input.Kind == "close" {
			if _, err := pgtx.Exec(r.Context(), `UPDATE users SET state = 'closing', auth_epoch = auth_epoch + 1 WHERE id = $1`, p.UserID); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, p.UserID); err != nil {
				return err
			}
			var primaryEmail, primaryEmailKey string
			if qErr := pgtx.QueryRow(r.Context(), `SELECT address, email_key FROM user_emails WHERE user_id = $1 AND is_primary = true AND retired_at IS NULL LIMIT 1`, p.UserID).Scan(&primaryEmail, &primaryEmailKey); qErr == nil && primaryEmail != "" {
				dueStr := time.Now().UTC().Add(30 * 24 * time.Hour).Format("2006-01-02 15:04 UTC")
				privURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/privacy"
				if err := s.enqueueMail(r.Context(), pgtx, nil, "closing", "closing:"+jobID.String(), primaryEmail, primaryEmailKey, privURL, map[string]string{
					"expires": dueStr,
				}); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if input.Kind == "close" {
		s.clearCustomerSessionCookie(w)
		s.setCookie(w, s.csrfCookieName(), "", -1, false)
		httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
			"id":              jobID.String(),
			"kind":            "privacy." + input.Kind,
			"state":           state,
			"progress":        progress,
			"session_revoked": true,
		})
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id":       jobID.String(),
		"kind":     "privacy." + input.Kind,
		"state":    state,
		"progress": progress,
	})
}

// resolvePrivacyExportDeps 读取导出策略并解析私有对象存储（DB 存储设置优先、环境变量回退，绝不隐式创建虚假存储）。
func (s *Service) resolvePrivacyExportDeps(ctx context.Context) (privacy.ExportPolicy, privacy.ExportStore, error) {
	policy := privacy.LoadExportPolicyFromEnv()
	var s3Cfg storage.Config
	if s.Settings != nil {
		cfg, err := s.Settings.EffectiveStorageConfig(ctx)
		if err != nil {
			return policy, nil, err
		}
		s3Cfg = cfg
	} else {
		s3Cfg = storage.ConfigFromEnv(s.Config.S3Endpoint, s.Config.S3Bucket, s.Config.S3Region)
	}
	store, err := privacy.ResolveExportStore(ctx, policy, s3Cfg)
	if err != nil {
		return policy, nil, err
	}
	return policy, store, nil
}

func (s *Service) writePrivacyExportError(w http.ResponseWriter, r *http.Request, err error) {
	var rlErr *privacy.RateLimitError
	switch {
	case errors.Is(err, privacy.ErrExportUnavailable):
		detail := strings.TrimSpace(strings.TrimPrefix(err.Error(), privacy.ErrExportUnavailable.Error()+":"))
		if detail == "" {
			detail = "当前环境尚未配置导出私有存储，暂不支持自助导出；请通过工单中心提交人工申请。"
		}
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "export_unavailable", "个人数据导出暂不可用", detail, nil)
	case errors.As(err, &rlErr):
		secs := int(rlErr.RetryAfter.Seconds())
		if secs < 1 {
			secs = 1
		}
		w.Header().Set("Retry-After", strconv.Itoa(secs))
		httpx.WriteProblem(w, r, http.StatusTooManyRequests, "export_rate_limited", "导出请求过于频繁",
			fmt.Sprintf("已达到个人数据导出频率上限，请于 %s 后重试。", rlErr.NextAt.UTC().Format("2006-01-02 15:04 UTC")),
			map[string]string{"next_at": rlErr.NextAt.UTC().Format(time.RFC3339)})
	case errors.Is(err, privacy.ErrExportAlreadyActive):
		httpapi.WriteConflict(w, r, "export_in_progress", "已有进行中的导出任务", "请等待当前个人数据导出任务完成后再发起新的申请。")
	case errors.Is(err, privacy.ErrExportUserClosed):
		httpapi.WriteForbidden(w, r, "account_closed", "账号已关闭", "已注销的账号不可申请、重试或下载个人数据导出包。")
	case errors.Is(err, privacy.ErrExportNotFound):
		httpapi.WriteNotFound(w, r)
	case errors.Is(err, privacy.ErrExportNotReady):
		httpapi.WriteConflict(w, r, "export_not_ready", "导出包尚未就绪", "请等待后台任务生成完成后再下载。")
	case errors.Is(err, privacy.ErrExportExpired):
		httpx.WriteProblem(w, r, http.StatusGone, "export_expired", "导出包已过期或已清理", "该导出文件已超过保留期限或被系统安全清理，请重新发起导出申请。", nil)
	case errors.Is(err, privacy.ErrExportNotRetryable):
		httpapi.WriteConflict(w, r, "export_not_retryable", "当前状态不允许重试", "仅失败（failed）状态的导出任务支持手动重试。")
	case errors.Is(err, privacy.ErrExportIntegrityFail):
		httpx.WriteProblem(w, r, http.StatusInternalServerError, "export_integrity_failed", "导出包完整性校验失败", "为保护您的数据安全，已阻断本次下载，请联系管理员或重新生成导出包。", nil)
	default:
		httpapi.WriteInternal(w, r)
	}
}

// HandleListPrivacyExports 处理 GET /api/v1/me/privacy/exports。
func (s *Service) HandleListPrivacyExports(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	policy, store, storeErr := s.resolvePrivacyExportDeps(r.Context())
	if storeErr != nil {
		httpx.WriteJSON(w, http.StatusOK, privacy.ExportListResponse{
			Available:         false,
			UnavailableReason: "读取导出存储配置失败，暂不支持自助导出；请通过工单中心申请人工协助。",
			Policy:            policy.Public(),
			Items:             make([]privacy.ExportRecord, 0),
		})
		return
	}
	resp, err := privacy.ListExports(r.Context(), s.Pool, store, s.Cipher, policy, p.UserID, time.Now().UTC())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleDownloadPrivacyExport 处理 GET /api/v1/me/privacy/exports/{id}/download。
// 二次校验会话、step-up、账号未 closed、归属、未过期与 AES-256-GCM / SHA-256 完整性。
func (s *Service) HandleDownloadPrivacyExport(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	exportID, err := uuid.Parse(strings.TrimSpace(chi.URLParam(r, "id")))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, store, storeErr := s.resolvePrivacyExportDeps(r.Context())
	if storeErr != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "export_unavailable", "个人数据导出暂不可用",
			"读取导出私有存储配置失败，请稍后再试。", nil)
		return
	}
	res, err := privacy.DownloadExport(r.Context(), s.Pool, store, s.Cipher, p.UserID, exportID, logx.RequestIDFromContext(r.Context()), time.Now().UTC())
	if err != nil {
		s.writePrivacyExportError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", res.ContentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, res.Filename))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Export-SHA256", res.SHA256)
	w.Header().Set("Content-Length", strconv.FormatInt(res.SizeBytes, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(res.Data)
}

// HandleRetryPrivacyExport 处理 POST /api/v1/me/privacy/exports/{id}/retry。
func (s *Service) HandleRetryPrivacyExport(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	exportID, err := uuid.Parse(strings.TrimSpace(chi.URLParam(r, "id")))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	policy, store, storeErr := s.resolvePrivacyExportDeps(r.Context())
	if storeErr != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "export_unavailable", "个人数据导出暂不可用",
			"读取导出私有存储配置失败，请稍后再试。", nil)
		return
	}
	rec, err := privacy.RetryExport(r.Context(), s.Pool, store, s.Cipher, policy, p.UserID, exportID, logx.RequestIDFromContext(r.Context()), time.Now().UTC())
	if err != nil {
		s.writePrivacyExportError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, rec)
}

// HandlePersonalJob 处理 GET /api/v1/me/jobs/{id}。
func (s *Service) HandlePersonalJob(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	jid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var kind, state string
	var progress int
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT kind, state, progress FROM jobs WHERE id = $1 AND user_id = $2
	`, jid, p.UserID).Scan(&kind, &state, &progress); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id": jid.String(), "kind": kind, "state": state, "progress": progress,
	})
}

// HandleCancelClosure 处理 POST /api/v1/auth/closure/cancel（冷静期内凭受限挑战令牌恢复账号）。
// ENG-P0-02：在事务内 FOR UPDATE + AND used_at IS NULL 原子核销防并发重放。
func (s *Service) HandleCancelClosure(w http.ResponseWriter, r *http.Request) {
	var input VerifyEmailInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Token) == "" {
		httpapi.WriteBadRequest(w, r, "恢复令牌格式无效。", nil)
		return
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Token)))
	errExpired := errors.New("ticket_expired")
	var userID uuid.UUID
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var tokID uuid.UUID
		var expiresAt time.Time
		var usedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, user_id, expires_at, used_at FROM action_tokens
			WHERE digest = $1 AND purpose = 'closure_challenge'
			FOR UPDATE
		`, digest).Scan(&tokID, &userID, &expiresAt, &usedAt); err != nil || usedAt != nil || !expiresAt.After(time.Now().UTC()) {
			return errExpired
		}
		tag, err := pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL`, tokID)
		if err != nil || tag.RowsAffected() != 1 {
			return errExpired
		}
		// 先锁用户行核验处于 closing 状态，绝不误激活已关户账号
		var curUserState string
		if err := pgtx.QueryRow(r.Context(), `SELECT state FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&curUserState); err != nil || curUserState != "closing" {
			return errExpired
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE users SET state = 'active' WHERE id = $1 AND state = 'closing'`, userID); err != nil {
			return err
		}
		rows, err := pgtx.Query(r.Context(), `
			UPDATE privacy_requests
			SET state = 'cancelled', finished_at = now()
			WHERE user_id = $1 AND kind = 'close' AND state IN ('pending','on_hold')
			RETURNING job_id
		`, userID)
		if err != nil {
			return err
		}
		var jobIDs []uuid.UUID
		for rows.Next() {
			var jid *uuid.UUID
			if rows.Scan(&jid) == nil && jid != nil {
				jobIDs = append(jobIDs, *jid)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, jid := range jobIDs {
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE jobs SET state = 'cancelled', updated_at = now()
				WHERE id = $1 AND state NOT IN ('succeeded','cancelled')
			`, jid); err != nil {
				return err
			}
		}
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, errExpired) {
			httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "恢复凭证已失效", "请重新登录后重试撤销注销。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	var displayName, emailAddr, timeZone, userState string
	var userEpoch int
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT u.display_name,
		       COALESCE((SELECT address FROM user_emails ue WHERE ue.user_id = u.id AND ue.is_primary = true LIMIT 1), ''),
		       u.time_zone, u.state, u.auth_epoch
		FROM users u WHERE u.id = $1
	`, userID).Scan(&displayName, &emailAddr, &timeZone, &userState, &userEpoch)
	resp, err := s.issueFullSession(r.Context(), w, r, userID, userEpoch, displayName, emailAddr, timeZone, userState)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// AppealInput 对应 AppealInput。
type AppealInput struct {
	ActionID string `json:"action_id"`
	Detail   string `json:"detail"`
}

// HandleCreateAppeal 处理 POST /api/v1/me/appeals。
func (s *Service) HandleCreateAppeal(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input AppealInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "申诉参数无效。", nil)
		return
	}
	actionID, err := uuid.Parse(strings.TrimSpace(input.ActionID))
	detail := strings.TrimSpace(input.Detail)
	if err != nil || detail == "" {
		httpapi.WriteBadRequest(w, r, "请填写有效的处置编号与申诉说明。", nil)
		return
	}
	if len([]rune(detail)) > 4000 {
		httpapi.WriteBadRequest(w, r, "申诉说明不能超过 4000 个字符。", map[string]string{"detail": "超过长度限制"})
		return
	}
	// ENG-P1-04：严格校验处置动作归属当前用户或其所属工作空间，防 IDOR
	var owned bool
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM moderation_actions ma
			WHERE ma.id = $1
			  AND (
			    (ma.object_kind = 'user' AND ma.object_id = $2)
			    OR (ma.object_kind = 'workspace' AND EXISTS(SELECT 1 FROM members m WHERE m.workspace_id = ma.object_id AND m.user_id = $2))
			    OR (ma.object_kind = 'resource' AND EXISTS(SELECT 1 FROM resources res JOIN members m ON m.workspace_id = res.workspace_id WHERE res.id = ma.object_id AND m.user_id = $2))
			    OR (ma.object_kind = 'domain' AND EXISTS(SELECT 1 FROM domains d JOIN members m ON m.workspace_id = d.workspace_id WHERE d.id = ma.object_id AND m.user_id = $2))
			  )
		)
	`, actionID, p.UserID).Scan(&owned)
	if !owned {
		httpapi.WriteNotFound(w, r)
		return
	}
	appealID := id.NewV7()
	sealed, err := s.Cipher.Encrypt([]byte(detail), []byte("appeal:"+appealID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO appeals (id, action_id, user_id, body_cipher, state)
		VALUES ($1, $2, $3, $4, 'pending')
	`, appealID, actionID, p.UserID, sealed); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"state": "pending"})
}

// HandleListAppeals 处理 GET /api/v1/me/appeals。
func (s *Service) HandleListAppeals(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, action_id, state, COALESCE(resolution, ''), created_at
		FROM appeals
		WHERE user_id = $1
		ORDER BY created_at DESC
		LIMIT 50
	`, p.UserID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var aid, actID uuid.UUID
		var state, resolution string
		var createdAt time.Time
		if rows.Scan(&aid, &actID, &state, &resolution, &createdAt) == nil {
			summary := "申诉处理中"
			if resolution != "" {
				summary = resolution
			}
			items = append(items, map[string]any{
				"id":         aid.String(),
				"category":   "appeal",
				"state":      state,
				"subject_id": actID.String(),
				"summary":    summary,
				"created_at": createdAt.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}
