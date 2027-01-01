package staff

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
)

var validStaffRoles = map[string]bool{
	"support":     true,
	"review":      true,
	"finance":     true,
	"ops":         true,
	"security":    true,
	"super_admin": true,
}

func normalizeStaffEmail(raw string) (display, key string, ok bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 5 || len(s) > 254 || strings.ContainsAny(s, " \t\r\n") {
		return "", "", false
	}
	at := strings.LastIndex(s, "@")
	if at <= 0 || at >= len(s)-3 {
		return "", "", false
	}
	local := s[:at]
	domain := strings.ToLower(s[at+1:])
	if !strings.Contains(domain, ".") {
		return "", "", false
	}
	return local + "@" + domain, strings.ToLower(local) + "@" + domain, true
}

// EnsureBootstrapSuperAdmin 根据环境变量启动期幂等创建或补齐首个超级管理员账号（严禁硬编码密码）。
func EnsureBootstrapSuperAdmin(ctx context.Context, s *Service, emailAddr, plainPassword, displayName string) error {
	rawEmail := strings.TrimSpace(emailAddr)
	if rawEmail == "" || plainPassword == "" {
		return nil
	}
	displayEmail, emailKey, ok := normalizeStaffEmail(rawEmail)
	if !ok {
		return errors.New("STAFF_BOOTSTRAP_EMAIL 格式无效")
	}
	pwLen := utf8.RuneCountInString(plainPassword)
	if pwLen < password.DefaultMinPasswordLen || pwLen > password.MaxPasswordLen {
		return errors.New("STAFF_BOOTSTRAP_PASSWORD 长度需在 8–128 个字符之间")
	}
	name := strings.TrimSpace(displayName)
	if name == "" {
		name = "超级管理员"
	}

	var existingID uuid.UUID
	err := s.Pool.QueryRow(ctx, `SELECT id FROM staff WHERE email_key = $1`, emailKey).Scan(&existingID)
	if err == nil {
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}

	phc, err := password.Hash(plainPassword)
	if err != nil {
		return err
	}
	staffID := id.NewV7()
	subject := "local-admin:" + emailKey
	_, err = s.Pool.Exec(ctx, `
		INSERT INTO staff (id, sso_subject, role, active, email, email_key, display_name, password_hash, updated_at)
		VALUES ($1, $2, 'super_admin', true, $3, $4, $5, $6, now())
		ON CONFLICT (sso_subject) DO NOTHING
	`, staffID, subject, displayEmail, emailKey, name, phc)
	return err
}

func (s *Service) resolveStaffPrincipal(r *http.Request) (StaffPrincipal, bool) {
	var raw string
	if c, err := r.Cookie(s.staffSessionCookie()); err == nil && strings.TrimSpace(c.Value) != "" {
		raw = strings.TrimSpace(c.Value)
	}
	if raw == "" {
		return StaffPrincipal{}, false
	}
	digest := crypto.SHA256Bytes([]byte(raw))
	var sessID, staffID uuid.UUID
	var subj, role string
	var email, dispName *string
	var active bool
	var exp time.Time
	var revoked *time.Time
	err := s.Pool.QueryRow(r.Context(), `
		SELECT ss.id, ss.staff_id, ss.expires_at, ss.revoked_at,
		       st.sso_subject, st.role, st.active, st.email, st.display_name
		FROM staff_sessions ss JOIN staff st ON st.id = ss.staff_id
		WHERE ss.digest = $1
	`, digest).Scan(&sessID, &staffID, &exp, &revoked, &subj, &role, &active, &email, &dispName)
	if err != nil || !active || revoked != nil || !exp.After(time.Now().UTC()) {
		return StaffPrincipal{}, false
	}
	if s.Redis == nil {
		if !s.Config.IsDevOrTest() {
			return StaffPrincipal{}, false
		}
	} else {
		idleTTL, _, _ := s.effectiveStaffSessionPolicy(r.Context(), role)
		seenKey := "lk:staff:seen:" + sessID.String()
		exists, err := s.Redis.Exists(r.Context(), seenKey).Result()
		if err != nil || exists == 0 {
			return StaffPrincipal{}, false
		}
		_ = s.Redis.Expire(r.Context(), seenKey, idleTTL).Err()
	}
	p := StaffPrincipal{
		StaffID:   staffID,
		SessionID: sessID,
		Subject:   subj,
		Role:      role,
	}
	if email != nil {
		p.Email = *email
	}
	if dispName != nil {
		p.DisplayName = *dispName
	}
	return p, true
}

func (s *Service) ensureStaffCSRFCookie(w http.ResponseWriter, r *http.Request, rotate bool, sessionTTL time.Duration) string {
	if sessionTTL <= 0 {
		sessionTTL = staffSessionTTL
	}
	if !rotate {
		if c, err := r.Cookie(s.staffCSRFCookie()); err == nil && len(c.Value) >= 16 {
			return c.Value
		}
	}
	csrf, _, _ := crypto.RandomToken(32)
	http.SetCookie(w, &http.Cookie{
		Name: s.staffCSRFCookie(), Value: csrf, Path: "/", MaxAge: int(sessionTTL.Seconds()),
		HttpOnly: false, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	return csrf
}

func (s *Service) issueStaffSession(ctx context.Context, w http.ResponseWriter, staffID uuid.UUID, role string) (string, error) {
	idleTTL, sessionTTL, _ := s.effectiveStaffSessionPolicy(ctx, role)
	rawSess, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		return "", err
	}
	sessID := id.NewV7()
	if _, err := s.Pool.Exec(ctx, `
		INSERT INTO staff_sessions (id, staff_id, digest, mfa_at, expires_at)
		VALUES ($1, $2, $3, now(), $4)
	`, sessID, staffID, sessDigest, time.Now().UTC().Add(sessionTTL)); err != nil {
		return "", err
	}
	if s.Redis != nil {
		_ = s.Redis.Set(ctx, "lk:staff:seen:"+sessID.String(), "1", idleTTL).Err()
	}
	http.SetCookie(w, &http.Cookie{
		Name: s.staffSessionCookie(), Value: rawSess, Path: "/", MaxAge: int(sessionTTL.Seconds()),
		HttpOnly: true, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	return s.ensureStaffCSRFCookie(w, &http.Request{}, true, sessionTTL), nil
}

// HandlePublicBootstrap 处理 GET /staff/auth/bootstrap（公开 200，绝不未登录返 401）。
func (s *Service) HandlePublicBootstrap(w http.ResponseWriter, r *http.Request) {
	_, defaultSessionTTL, _ := s.effectiveStaffSessionPolicy(r.Context(), "")
	csrf := s.ensureStaffCSRFCookie(w, r, false, defaultSessionTTL)
	var capCfg any
	if s.Captcha != nil {
		if cfg, err := s.Captcha.GetPublicConfig(r.Context(), captcha.SceneStaffLogin); err == nil {
			capCfg = cfg
		}
	}
	resp := map[string]any{
		"authenticated":     false,
		"dev_login_enabled": s.Config.IsDevOrTest(),
		"csrf":              csrf,
		"staff":             nil,
		"role":              nil,
		"captcha":           capCfg,
	}
	if p, ok := s.resolveStaffPrincipal(r); ok {
		label := p.Subject
		if p.DisplayName != "" {
			label = p.DisplayName
		}
		resp["authenticated"] = true
		resp["role"] = p.Role
		resp["staff"] = map[string]any{
			"id":           p.StaffID.String(),
			"label":        label,
			"email":        p.Email,
			"display_name": p.DisplayName,
			"role":         p.Role,
			"state":        "active",
		}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// StaffLoginInput 为员工邮箱+密码+人机验证登录入参。
type StaffLoginInput struct {
	Email    string              `json:"email"`
	Password string              `json:"password"`
	Captcha  *captcha.Submission `json:"captcha,omitempty"`
}

// HandlePasswordLogin 处理 POST /staff/auth/login（全环境挂载，真实 Argon2id 校验 + 人机验证 + 独立员工会话）。
func (s *Service) HandlePasswordLogin(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "staff_login", 20, 5*time.Minute) {
		return
	}
	var input StaffLoginInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "登录参数格式无效。", nil)
		return
	}
	_, emailKey, ok := normalizeStaffEmail(input.Email)
	if !ok || strings.TrimSpace(input.Password) == "" {
		httpapi.WriteUnauthorized(w, r, "邮箱或密码不正确。")
		return
	}
	if !s.checkAccountRateLimit(w, r, "staff_login", emailKey, 10, 5*time.Minute) {
		return
	}

	if s.Captcha != nil {
		if err := s.Captcha.Verify(r.Context(), captcha.SceneStaffLogin, input.Captcha, httpapi.ClientIP(r)); err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"captcha": err.Error()})
			return
		}
	}

	var staffID uuid.UUID
	var subj, role string
	var email, dispName, pwHash *string
	var active bool
	err := s.Pool.QueryRow(r.Context(), `
		SELECT id, sso_subject, role, active, email, display_name, password_hash
		FROM staff
		WHERE email_key = $1
	`, emailKey).Scan(&staffID, &subj, &role, &active, &email, &dispName, &pwHash)
	if err != nil || !active || pwHash == nil || *pwHash == "" {
		httpapi.WriteUnauthorized(w, r, "邮箱或密码不正确，或账号已停用。")
		return
	}
	match, err := password.Verify(input.Password, *pwHash)
	if err != nil || !match {
		httpapi.WriteUnauthorized(w, r, "邮箱或密码不正确，或账号已停用。")
		return
	}

	csrf, err := s.issueStaffSession(r.Context(), w, staffID, role)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, StaffPrincipal{StaffID: staffID, Subject: subj, Role: role},
		"staff.login_succeeded", "staff", &staffID, logx.RequestIDFromContext(r.Context()),
		map[string]any{"role": role, "method": "password"})

	dn := ""
	if dispName != nil {
		dn = *dispName
	}
	em := ""
	if email != nil {
		em = *email
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"csrf": csrf,
		"role": role,
		"staff": map[string]any{
			"id":           staffID.String(),
			"label":        nonEmptyStr(dn, subj),
			"email":        em,
			"display_name": dn,
			"role":         role,
			"state":        "active",
		},
	})
}

// HandlePublicCaptchaConfig 处理 GET /staff/auth/captcha/config。
func (s *Service) HandlePublicCaptchaConfig(w http.ResponseWriter, r *http.Request) {
	if s.Captcha == nil {
		httpx.WriteJSON(w, http.StatusOK, captcha.PublicConfig{
			Provider:       captcha.ProviderNone,
			ActiveProvider: captcha.ProviderNone,
			Enabled:        false,
			Scenes:         map[string]bool{},
		})
		return
	}
	cfg, err := s.Captcha.GetPublicConfig(r.Context(), captcha.SceneStaffLogin)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, cfg)
}

// HandlePublicCaptchaChallenge 处理 POST /staff/auth/captcha/challenge。
func (s *Service) HandlePublicCaptchaChallenge(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "staff_captcha_chal", 60, time.Minute) {
		return
	}
	if s.Captcha == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	chal, err := s.Captcha.CreateBuiltinChallenge(r.Context(), captcha.SceneStaffLogin)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, chal)
}

// HandleGetCaptchaSettings 处理 GET /api/v1/staff/captcha（security / super_admin）。
func (s *Service) HandleGetCaptchaSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "security"); !ok {
		return
	}
	if s.Captcha == nil {
		httpapi.WriteInternal(w, r)
		return
	}
	view, err := s.Captcha.GetAdminSettings(r.Context())
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, view)
}

// HandleUpdateCaptchaSettings 处理 PUT /api/v1/staff/captcha（严格仅 super_admin + 乐观锁 + 审计）。
func (s *Service) HandleUpdateCaptchaSettings(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	if s.Captcha == nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var input captcha.UpdateSettingsInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "人机验证配置参数无效："+err.Error(), nil)
		return
	}
	view, err := s.Captcha.UpdateSettings(r.Context(), p.StaffID, input)
	if err != nil {
		switch {
		case errors.Is(err, captcha.ErrVersionConflict):
			httpapi.WriteConflict(w, r, "version_conflict", "配置版本冲突", err.Error())
		case errors.Is(err, captcha.ErrInvalidProvider), errors.Is(err, captcha.ErrValidation):
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.captcha_updated", "captcha_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"active_provider": view.ActiveProvider,
			"enable_login":    view.EnableLogin,
			"enable_register": view.EnableRegister,
			"enable_forgot":   view.EnableForgotPassword,
			"enable_staff":    view.EnableStaffLogin,
			"version":         view.Version,
		})
	httpx.WriteJSON(w, http.StatusOK, view)
}

// CreateStaffInput 为超级管理员新建员工账号入参。
type CreateStaffInput struct {
	Email       string `json:"email"`
	DisplayName string `json:"display_name"`
	Role        string `json:"role"`
	Password    string `json:"password"`
}

// HandleCreateStaff 处理 POST /api/v1/staff/staff（严格仅 super_admin 可创建员工）。
func (s *Service) HandleCreateStaff(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅超级管理员可创建员工账号。")
		return
	}
	var input CreateStaffInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "员工信息格式无效："+err.Error(), nil)
		return
	}
	displayEmail, emailKey, ok := normalizeStaffEmail(input.Email)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请输入有效的员工邮箱地址。", map[string]string{"email": "邮箱格式无效"})
		return
	}
	name := strings.TrimSpace(input.DisplayName)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		httpapi.WriteBadRequest(w, r, "员工显示名称需在 1–80 个字符之间。", map[string]string{"display_name": "名称无效"})
		return
	}
	role := strings.TrimSpace(input.Role)
	if !validStaffRoles[role] {
		httpapi.WriteBadRequest(w, r, "不支持的员工角色。", map[string]string{"role": "角色无效"})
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
	if password.ContainsEmailLocal(input.Password, displayEmail) {
		httpapi.WriteBadRequest(w, r, "密码不能包含员工邮箱用户名。", map[string]string{"password": "不能包含邮箱用户名"})
		return
	}
	phc, err := password.HashWithMin(input.Password, minPwLen)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}

	staffID := id.NewV7()
	subject := "local-admin:" + emailKey
	var createdAt time.Time
	errConflict := errors.New("staff_exists")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var exists bool
		_ = pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM staff WHERE email_key = $1 OR sso_subject = $2)`, emailKey, subject).Scan(&exists)
		if exists {
			return errConflict
		}
		if err := pgtx.QueryRow(r.Context(), `
			INSERT INTO staff (id, sso_subject, role, active, email, email_key, display_name, password_hash, updated_at)
			VALUES ($1, $2, $3, true, $4, $5, $6, $7, now())
			RETURNING created_at
		`, staffID, subject, role, displayEmail, emailKey, name, phc).Scan(&createdAt); err != nil {
			return err
		}
		return writeStaffAudit(r.Context(), pgtx, p, "staff.account_created", "staff", &staffID, logx.RequestIDFromContext(r.Context()),
			map[string]any{"role": role, "email_masked": maskEmailShort(displayEmail)})
	})
	if txErr != nil {
		if errors.Is(txErr, errConflict) {
			httpapi.WriteConflict(w, r, "staff_exists", "员工邮箱已存在", "请更换其他邮箱地址。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, StaffRow{
		ID:        staffID.String(),
		Label:     name,
		State:     "active",
		UpdatedAt: createdAt.UTC().Format(time.RFC3339),
		Facts: map[string]string{
			"role":         role,
			"email_masked": maskEmailShort(displayEmail),
			"display_name": name,
		},
	})
}

func nonEmptyStr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}
