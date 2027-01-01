package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/workspaces"
)

const (
	// FreePlanID 对应 db/postgres/002_plans.sql 中的 free 套餐版本 ID。
	FreePlanID = "00000000-0000-4000-8000-000000000051"

	sessionAbsoluteTTL = 30 * 24 * time.Hour
	sessionIdleTTL     = 7 * 24 * time.Hour
	stepUpTTL          = 10 * time.Minute
	verifyTokenTTL     = 24 * time.Hour
	resetTokenTTL      = 20 * time.Minute
	mfaChallengeTTL    = 5 * time.Minute
	socialTxTTL        = 5 * time.Minute
	resendCooldown     = 60 * time.Second
	handoffTTL         = 10 * time.Minute

	verifyWatchTTL           = 30 * time.Minute
	verifyWatchVerifiedTTL   = 5 * time.Minute
	verifyWatchKeyPrefix     = "lk:auth:verify_watch:"
	verifyWatchUserKeyPrefix = "lk:auth:verify_watch_user:"

	preCookieProd = "__Host-lk-pre"
	preCookieDev  = "lk_pre"

	authHintCookieName = "lk_logged_in"
)

func normalizeOriginHostname(raw string) string {
	return domainx.NormalizeOriginHostname(raw)
}

func registrableDomain(host string) string {
	return domainx.RegistrableDomain(host)
}

func (s *Service) sharedHintCookieDomain() string {
	webHost := normalizeOriginHostname(s.Config.WebOrigin)
	appHost := normalizeOriginHostname(s.Config.AppOrigin)
	if webHost == "" || appHost == "" || webHost == appHost {
		return ""
	}
	webRoot := registrableDomain(webHost)
	appRoot := registrableDomain(appHost)
	if webRoot == "" || appRoot == "" || webRoot != appRoot {
		return ""
	}
	return "." + webRoot
}

func (s *Service) setAuthHintCookie(w http.ResponseWriter, loggedIn bool) {
	value := ""
	maxAge := -1
	if loggedIn {
		value = "1"
		maxAge = int(sessionAbsoluteTTL.Seconds())
	}
	http.SetCookie(w, &http.Cookie{
		Name:     authHintCookieName,
		Value:    value,
		Path:     "/",
		Domain:   s.sharedHintCookieDomain(),
		MaxAge:   maxAge,
		HttpOnly: false,
		Secure:   s.Config.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) effectiveBrandName(ctx context.Context) string {
	if s.Settings != nil {
		if g, _, _, _, err := s.Settings.LoadGeneralStrict(ctx); err == nil {
			if b := strings.TrimSpace(g.BrandName); b != "" {
				return b
			}
		}
	}
	if b := strings.TrimSpace(s.Config.BrandName); b != "" {
		return b
	}
	return "Linketic"
}

func (s *Service) setCustomerSessionCookie(w http.ResponseWriter, rawSession string, maxAge int) {
	s.setCookie(w, s.sessionCookieName(), rawSession, maxAge, true)
	s.setAuthHintCookie(w, true)
}

func (s *Service) clearCustomerSessionCookie(w http.ResponseWriter) {
	s.setCookie(w, s.sessionCookieName(), "", -1, true)
	s.setAuthHintCookie(w, false)
}

// Service 实现 M1/M2/M6 身份认证、邮箱验证、会话管理、MFA、社交登录、API 密钥与通知/申诉。
type Service struct {
	Pool     *pgxpool.Pool
	Redis    *goredis.Client
	Config   config.Config
	Cipher   *crypto.Cipher
	OAuth    oauth.Provider
	Captcha  *captcha.Service
	Settings *settings.Service
}

// NewService 创建认证服务实例。
func NewService(pool *pgxpool.Pool, cfg config.Config, oauthProvider ...oauth.Provider) (*Service, error) {
	if cfg.FieldEncryptionKey == "" {
		return nil, errors.New("缺少 FIELD_ENCRYPTION_KEY，无法初始化认证加密器")
	}
	cipher, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey)
	if err != nil {
		return nil, fmt.Errorf("初始化 FIELD_ENCRYPTION_KEY 失败: %w", err)
	}
	var op oauth.Provider
	if len(oauthProvider) > 0 {
		op = oauthProvider[0]
	}
	return &Service{
		Pool:   pool,
		Config: cfg,
		Cipher: cipher,
		OAuth:  op,
	}, nil
}

func (s *Service) sessionCookieName() string {
	if s.Config.CookieSecure {
		return httpapi.CustomerSessionCookieName
	}
	return httpapi.CustomerSessionDevCookieName
}

func (s *Service) csrfCookieName() string {
	if s.Config.CookieSecure {
		return httpapi.CustomerCSRFCookieName
	}
	return httpapi.CustomerCSRFDevCookieName
}

func (s *Service) preCookieName() string {
	if s.Config.CookieSecure {
		return preCookieProd
	}
	return preCookieDev
}

func (s *Service) setCookie(w http.ResponseWriter, name, value string, maxAge int, httpOnly bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: httpOnly,
		Secure:   s.Config.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) ensurePreCookie(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	if c, err := r.Cookie(s.preCookieName()); err == nil && len(c.Value) >= 16 {
		return crypto.SHA256Bytes([]byte(c.Value)), nil
	}
	raw, digest, err := crypto.RandomToken(32)
	if err != nil {
		return nil, err
	}
	s.setCookie(w, s.preCookieName(), raw, int((24 * time.Hour).Seconds()), true)
	return digest, nil
}

func (s *Service) readPreCookieDigest(r *http.Request) ([]byte, bool) {
	c, err := r.Cookie(s.preCookieName())
	if err != nil || len(c.Value) < 16 {
		return nil, false
	}
	return crypto.SHA256Bytes([]byte(c.Value)), true
}

func (s *Service) ensureCSRFCookie(w http.ResponseWriter, r *http.Request, rotate bool) (string, error) {
	if !rotate {
		if c, err := r.Cookie(s.csrfCookieName()); err == nil && len(c.Value) >= 16 {
			return c.Value, nil
		}
	}
	raw, _, err := crypto.RandomToken(32)
	if err != nil {
		return "", err
	}
	// CSRF Cookie 设为 HttpOnly=false 以便同源前端读取或直接用 bootstrap 返回值（均支持双提交校验）
	s.setCookie(w, s.csrfCookieName(), raw, int((24 * time.Hour).Seconds()), false)
	return raw, nil
}

func (s *Service) readSessionToken(r *http.Request) string {
	if c, err := r.Cookie(s.sessionCookieName()); err == nil && strings.TrimSpace(c.Value) != "" {
		return strings.TrimSpace(c.Value)
	}
	return ""
}

func (s *Service) writeCaptchaError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, captcha.ErrCaptchaRequired),
		errors.Is(err, captcha.ErrCaptchaFailed),
		errors.Is(err, captcha.ErrInvalidScene),
		errors.Is(err, captcha.ErrInvalidProvider),
		errors.Is(err, captcha.ErrValidation):
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"captcha": err.Error()})
	default:
		httpapi.WriteInternal(w, r)
	}
}

// ResolveSession 校验客户会话 Cookie，返回已认证主体（严格核对撤销、过期、闲置、auth_epoch 与用户状态）。
func (s *Service) ResolveSession(ctx context.Context, r *http.Request) (httpapi.AuthPrincipal, bool) {
	raw := s.readSessionToken(r)
	if raw == "" {
		return httpapi.AuthPrincipal{}, false
	}
	digest := crypto.SHA256Bytes([]byte(raw))

	var sessID, userID uuid.UUID
	var sessEpoch, userEpoch int
	var state, email string
	var expiresAt, seenAt time.Time
	var revokedAt *time.Time

	err := s.Pool.QueryRow(ctx, `
		SELECT s.id, s.user_id, s.epoch, s.expires_at, s.seen_at, s.revoked_at,
		       u.auth_epoch, u.state,
		       COALESCE((SELECT address FROM user_emails ue WHERE ue.user_id = u.id AND ue.is_primary = true LIMIT 1), '')
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.digest = $1
	`, digest).Scan(&sessID, &userID, &sessEpoch, &expiresAt, &seenAt, &revokedAt, &userEpoch, &state, &email)
	if err != nil {
		return httpapi.AuthPrincipal{}, false
	}
	now := time.Now().UTC()
	if revokedAt != nil || !expiresAt.After(now) || seenAt.Add(sessionIdleTTL).Before(now) {
		return httpapi.AuthPrincipal{}, false
	}
	if sessEpoch != userEpoch || state != "active" {
		return httpapi.AuthPrincipal{}, false
	}

	// 异步或轻量刷新 seen_at（间隔超过 5 分钟才更新减少写放大）
	if now.Sub(seenAt) > 5*time.Minute {
		_, _ = s.Pool.Exec(ctx, `UPDATE sessions SET seen_at = now() WHERE id = $1`, sessID)
	}

	return httpapi.AuthPrincipal{
		UserID:    userID,
		SessionID: sessID,
		Email:     email,
		State:     state,
		Epoch:     userEpoch,
	}, true
}

// RequireSession 中间件保护需要登录的客户 API 路由。
func (s *Service) RequireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, ok := s.ResolveSession(r.Context(), r)
		if !ok {
			httpapi.WriteUnauthorized(w, r, "")
			return
		}
		next.ServeHTTP(w, r.WithContext(httpapi.WithAuthPrincipal(r.Context(), principal)))
	})
}

// UserDTO 对应 contracts/openapi.yaml User。
type UserDTO struct {
	ID          string   `json:"id"`
	DisplayName string   `json:"display_name"`
	Email       string   `json:"email"`
	TimeZone    string   `json:"time_zone"`
	Methods     []string `json:"methods"`
	MFA         bool     `json:"mfa"`
	State       string   `json:"state"`
}

// HandleBootstrap 处理 GET /api/v1/auth/bootstrap。
func (s *Service) HandleBootstrap(w http.ResponseWriter, r *http.Request) {
	if _, err := s.ensurePreCookie(w, r); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	csrf, err := s.ensureCSRFCookie(w, r, false)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_, googleEnabled := s.resolveOAuthProvider(r.Context(), "google")
	_, githubEnabled := s.resolveOAuthProvider(r.Context(), "github")
	providers := []map[string]any{
		{"method": "password", "enabled": true},
		{"method": "google", "enabled": googleEnabled},
		{"method": "github", "enabled": githubEnabled},
	}
	_, authenticated := s.ResolveSession(r.Context(), r)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"csrf":          csrf,
		"providers":     providers,
		"region":        s.Config.Region,
		"authenticated": authenticated,
	})
}

func resolveDisplayLegalVersion(ver, fallback string) string {
	v := strings.TrimSpace(ver)
	if v == "" || v == "0.0.0-placeholder" {
		if fb := strings.TrimSpace(fallback); fb != "" && fb != "0.0.0-placeholder" {
			return fb
		}
		return "v1.0"
	}
	return v
}

// HandleListPolicies 处理 GET /api/v1/legal。
func (s *Service) HandleListPolicies(w http.ResponseWriter, r *http.Request) {
	rows, err := s.Pool.Query(r.Context(), `
		SELECT DISTINCT ON (document) id, document, version, digest, effective_at
		FROM legal_versions
		ORDER BY document ASC, effective_at DESC
	`)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	fallbackVer := "v1.0"
	if s.Settings != nil {
		lv, _, _ := s.Settings.LoadLegal(r.Context())
		if fv := strings.TrimSpace(lv.Version); fv != "" && fv != "0.0.0-placeholder" {
			fallbackVer = fv
		}
	}

	baseWeb := strings.TrimRight(s.Config.WebOrigin, "/")
	items := make([]map[string]any, 0, 3)
	for rows.Next() {
		var vid uuid.UUID
		var doc, ver, digest string
		var eff time.Time
		if err := rows.Scan(&vid, &doc, &ver, &digest, &eff); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		items = append(items, map[string]any{
			"id":           vid.String(),
			"document":     doc,
			"version":      resolveDisplayLegalVersion(ver, fallbackVer),
			"digest":       digest,
			"url":          baseWeb + "/legal/" + doc,
			"effective_at": eff.UTC().Format(time.RFC3339),
		})
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}

// RegisterInput 对应 contracts/schemas/RegisterInput.json。
type RegisterInput struct {
	Email           string              `json:"email"`
	Password        string              `json:"password"`
	ConfirmPassword *string             `json:"confirm_password,omitempty"`
	Captcha         *captcha.Submission `json:"captcha,omitempty"`
	PlanIntent      string              `json:"plan_intent,omitempty"`
	Legal           struct {
		TermsID     string `json:"terms_id"`
		PrivacyID   string `json:"privacy_id"`
		AcceptTerms bool   `json:"accept_terms"`
		Marketing   bool   `json:"marketing"`
	} `json:"legal"`
}

func isValidPlanIntentToken(raw string) bool {
	if len(raw) < 16 || len(raw) > 256 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func buildVerifyEmailURL(appOrigin, rawToken, planIntent string) string {
	u := strings.TrimRight(appOrigin, "/") + "/verify-email?token=" + rawToken
	if trimmed := strings.TrimSpace(planIntent); isValidPlanIntentToken(trimmed) {
		u += "&plan_intent=" + url.QueryEscape(trimmed)
	}
	return u
}

func normalizeEmail(raw string) (display, key string, ok bool) {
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
	// 保留展示原文，登录键仅大小写不敏感（不删加号、点号，见 docs/07-identity.md）
	return local + "@" + domain, strings.ToLower(local) + "@" + domain, true
}

type verifyWatchPayload struct {
	UserID string `json:"user_id"`
	State  string `json:"state"`
	Decoy  bool   `json:"decoy"`
}

func isValidWatchToken(raw string) bool {
	if len(raw) < 32 || len(raw) > 128 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// issueVerifyWatch 为跨设备邮件激活自动同步生成 32 字节随机 watch_token 并写入 Redis。
// decoy=true 用于已存在活跃邮箱的反枚举中性分支，状态恒保持 pending 且不写入反向索引。
func (s *Service) issueVerifyWatch(ctx context.Context, userID uuid.UUID, decoy bool) string {
	rawWatch, watchDigest, err := crypto.RandomToken(32)
	if err != nil {
		return ""
	}
	if s.Redis == nil {
		return rawWatch
	}
	digestHex := hex.EncodeToString(watchDigest)
	payload := verifyWatchPayload{
		State: "pending",
		Decoy: decoy,
	}
	if !decoy && userID != uuid.Nil {
		payload.UserID = userID.String()
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return rawWatch
	}
	_ = s.Redis.Set(ctx, verifyWatchKeyPrefix+digestHex, encoded, verifyWatchTTL).Err()
	if !decoy && userID != uuid.Nil {
		_ = s.Redis.Set(ctx, verifyWatchUserKeyPrefix+userID.String(), digestHex, verifyWatchTTL).Err()
	}
	return rawWatch
}

func (s *Service) markVerifyWatchVerified(ctx context.Context, userID uuid.UUID) {
	if s.Redis == nil || userID == uuid.Nil {
		return
	}
	userKey := verifyWatchUserKeyPrefix + userID.String()
	digestHex, err := s.Redis.Get(ctx, userKey).Result()
	if err != nil || len(digestHex) != 64 {
		return
	}
	watchKey := verifyWatchKeyPrefix + digestHex
	raw, err := s.Redis.Get(ctx, watchKey).Result()
	if err != nil {
		return
	}
	var payload verifyWatchPayload
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return
	}
	if payload.Decoy || payload.UserID != userID.String() || payload.State != "pending" {
		return
	}
	payload.State = "verified"
	updated, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.Redis.Set(ctx, watchKey, updated, verifyWatchVerifiedTTL).Err()
	_ = s.Redis.Expire(ctx, userKey, verifyWatchVerifiedTTL).Err()
}

func (s *Service) refreshVerifyWatchTTL(ctx context.Context, userID uuid.UUID) {
	if s.Redis == nil || userID == uuid.Nil {
		return
	}
	userKey := verifyWatchUserKeyPrefix + userID.String()
	digestHex, err := s.Redis.Get(ctx, userKey).Result()
	if err != nil || len(digestHex) != 64 {
		return
	}
	watchKey := verifyWatchKeyPrefix + digestHex
	raw, err := s.Redis.Get(ctx, watchKey).Result()
	if err != nil {
		return
	}
	var payload verifyWatchPayload
	if err := json.Unmarshal([]byte(raw), &payload); err != nil || payload.Decoy || payload.State != "pending" {
		return
	}
	_ = s.Redis.Expire(ctx, watchKey, verifyWatchTTL).Err()
	_ = s.Redis.Expire(ctx, userKey, verifyWatchTTL).Err()
}

// CheckEmailVerifyStatusInput 对应 POST /api/v1/auth/email/verify-status 请求体。
type CheckEmailVerifyStatusInput struct {
	WatchToken string `json:"watch_token"`
}

// HandleCheckEmailVerifyStatus 处理 POST /api/v1/auth/email/verify-status。
// 严格从 JSON body 读取 watch_token（绝不读取 URL query），单次消费防重放，防枚举 decoy 恒返回 pending。
func (s *Service) HandleCheckEmailVerifyStatus(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "verify_status_ip", clientIPKey(r), 60, time.Minute) {
		return
	}
	var input CheckEmailVerifyStatusInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请求格式无效。", nil)
		return
	}
	rawWatch := strings.TrimSpace(input.WatchToken)
	if !isValidWatchToken(rawWatch) || s.Redis == nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}

	digestHex := crypto.SHA256Hex([]byte(rawWatch))
	watchKey := verifyWatchKeyPrefix + digestHex
	rawVal, err := s.Redis.Get(r.Context(), watchKey).Result()
	if err != nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}
	var payload verifyWatchPayload
	if err := json.Unmarshal([]byte(rawVal), &payload); err != nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}
	if payload.Decoy || payload.State != "verified" {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "pending"})
		return
	}

	// 原子单次消费，防并发重放
	consumedVal, err := s.Redis.GetDel(r.Context(), watchKey).Result()
	if err != nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}
	var consumed verifyWatchPayload
	if err := json.Unmarshal([]byte(consumedVal), &consumed); err != nil || consumed.Decoy || consumed.State != "verified" {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}
	userID, err := uuid.Parse(consumed.UserID)
	if err != nil || userID == uuid.Nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}
	// 若反向索引仍指向当前 watch_token 则一并清理
	userKey := verifyWatchUserKeyPrefix + userID.String()
	if cur, getErr := s.Redis.Get(r.Context(), userKey).Result(); getErr == nil && cur == digestHex {
		_ = s.Redis.Del(r.Context(), userKey).Err()
	}

	// 核对 DB 中用户仍为 active 且存在已验证主邮箱
	var displayName, emailAddr, timeZone, userState string
	var userEpoch int
	err = s.Pool.QueryRow(r.Context(), `
		SELECT u.display_name, ue.address, u.time_zone, u.state, u.auth_epoch
		FROM users u
		JOIN user_emails ue ON ue.user_id = u.id
		WHERE u.id = $1
		  AND u.state = 'active'
		  AND ue.is_primary = true
		  AND ue.verified_at IS NOT NULL
		  AND ue.retired_at IS NULL
		LIMIT 1
	`, userID).Scan(&displayName, &emailAddr, &timeZone, &userState, &userEpoch)
	if err != nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"status": "expired"})
		return
	}

	rawSession, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	sessID := id.NewV7()
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at)
			VALUES ($1, $2, $3, $4, $5, $6, now())
		`, sessID, userID, sessDigest, userEpoch, truncateStr(r.UserAgent(), 80), time.Now().UTC().Add(sessionAbsoluteTTL)); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "auth.email_verified_synced",
			ObjectKind: "session",
			ObjectID:   &sessID,
			RequestID:  reqID,
		})
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	// 查询该用户当前区域可见工作空间列表
	wsItems := make([]workspaces.WorkspaceDTO, 0)
	rows, err := s.Pool.Query(r.Context(), `
		SELECT w.id, w.name, w.slug, m.role, w.region, p.tier, w.state, (w.personal_for IS NOT NULL)
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE m.user_id = $1 AND w.state <> 'closed' AND w.region = $2
		ORDER BY (w.personal_for IS NOT NULL) DESC, w.created_at ASC, w.id ASC
		LIMIT 100
	`, userID, s.Config.Region)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var dto workspaces.WorkspaceDTO
			var wid uuid.UUID
			if scanErr := rows.Scan(&wid, &dto.Name, &dto.Slug, &dto.Role, &dto.Region, &dto.Tier, &dto.State, &dto.IsPersonal); scanErr == nil {
				dto.ID = wid.String()
				wsItems = append(wsItems, dto)
			}
		}
	}

	s.setCustomerSessionCookie(w, rawSession, int(sessionAbsoluteTTL.Seconds()))
	csrf, _ := s.ensureCSRFCookie(w, r, true)

	methods, mfa := s.loadUserAuthSummary(r.Context(), userID)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"status":        "verified",
		"authenticated": true,
		"csrf":          csrf,
		"user": UserDTO{
			ID:          userID.String(),
			DisplayName: displayName,
			Email:       emailAddr,
			TimeZone:    timeZone,
			Methods:     methods,
			MFA:         mfa,
			State:       userState,
		},
		"workspaces": wsItems,
	})
}

// HandleRegister 处理 POST /api/v1/auth/register。
// 始终返回中性下一步 verify_email（防止枚举已注册邮箱）。
func (s *Service) HandleRegister(w http.ResponseWriter, r *http.Request) {
	if s.Settings != nil && !s.Settings.IsRegistrationAllowed(r.Context()) {
		httpapi.WriteForbidden(w, r, "registration_disabled", "暂未开放新用户注册", "管理员当前已暂停公开注册，如需开通请联系支持团队。")
		return
	}
	if !s.checkRateLimit(w, r, "register_ip", clientIPKey(r), 20, time.Minute) {
		return
	}
	var input RegisterInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "注册信息格式不正确或包含未知字段。", nil)
		return
	}
	displayEmail, emailKey, ok := normalizeEmail(input.Email)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请输入有效的邮箱地址。", map[string]string{"email": "邮箱格式无效"})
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
		httpapi.WriteBadRequest(w, r, "密码不能包含您的邮箱用户名，请更换其他组合。", map[string]string{"password": "不能包含邮箱用户名"})
		return
	}
	if input.ConfirmPassword != nil && *input.ConfirmPassword != input.Password {
		httpapi.WriteBadRequest(w, r, "两次输入的密码不一致，请重新核对。", map[string]string{"confirm_password": "两次密码不一致"})
		return
	}
	if !input.Legal.AcceptTerms {
		httpapi.WriteBadRequest(w, r, "请先阅读并同意服务条款。", map[string]string{"legal.accept_terms": "必须同意服务条款"})
		return
	}
	if s.Captcha != nil {
		if err := s.Captcha.Verify(r.Context(), captcha.SceneRegister, input.Captcha, httpapi.ClientIP(r)); err != nil {
			s.writeCaptchaError(w, r, err)
			return
		}
	}
	termsID, err1 := uuid.Parse(strings.TrimSpace(input.Legal.TermsID))
	privacyID, err2 := uuid.Parse(strings.TrimSpace(input.Legal.PrivacyID))
	if err1 != nil || err2 != nil {
		httpapi.WriteBadRequest(w, r, "法律条款版本无效，请刷新页面后重试。", map[string]string{"legal": "条款版本无效"})
		return
	}

	pwHash, err := password.HashWithMin(input.Password, minPwLen)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
		return
	}

	// 核验条款版本存在且匹配类型
	var legalCount int
	err = s.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*) FROM legal_versions
		WHERE (id = $1 AND document = 'terms') OR (id = $2 AND document = 'privacy')
	`, termsID, privacyID).Scan(&legalCount)
	if err != nil || legalCount != 2 {
		httpapi.WriteBadRequest(w, r, "当前法律条款版本已更新或无效，请刷新页面。", map[string]string{"legal": "条款版本无效"})
		return
	}

	// 检查是否已有已验证主邮箱（若已存在则不泄露、不覆盖，返回中性 verify_email）
	var verifiedExists bool
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM user_emails
			WHERE email_key = $1 AND verified_at IS NOT NULL AND retired_at IS NULL
		)
	`, emailKey).Scan(&verifiedExists); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if verifiedExists {
		watchToken := s.issueVerifyWatch(r.Context(), uuid.Nil, true)
		httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
			"next":        "verify_email",
			"watch_token": watchToken,
		})
		return
	}

	rawToken, tokenDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	userID := id.NewV7()
	emailID := id.NewV7()
	tokID := id.NewV7()
	expiresAt := time.Now().UTC().Add(verifyTokenTTL)

	displayName := strings.Split(displayEmail, "@")[0]
	if len([]rune(displayName)) > 80 {
		displayName = string([]rune(displayName)[:80])
	}

	recipientCipher, err := s.Cipher.Encrypt([]byte(displayEmail), []byte("mail:"+tokID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	verifyURL := buildVerifyEmailURL(s.Config.AppOrigin, rawToken, input.PlanIntent)
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 创建 pending 用户（未验证邮箱不永久占位）
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO users (id, display_name, time_zone, state, auth_epoch)
			VALUES ($1, $2, 'Asia/Shanghai', 'pending', 1)
		`, userID, displayName); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
			VALUES ($1, $2, $3, $4, NULL, false)
		`, emailID, userID, displayEmail, emailKey); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO credentials (user_id, password_hash)
			VALUES ($1, $2)
		`, userID, pwHash); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
			VALUES ($1, 'verify_email', $2, $3, $4, $5)
		`, tokID, tokenDigest, userID, emailID, expiresAt); err != nil {
			return err
		}
		// 记录法律同意事件
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
			VALUES ($1, $2, $3, 'register', 'accept', 'terms')
		`, id.NewV7(), userID, termsID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
			VALUES ($1, $2, $3, 'register', 'notice', 'privacy')
		`, id.NewV7(), userID, privacyID); err != nil {
			return err
		}
		if input.Legal.Marketing {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO legal_events (id, user_id, version_id, source, action, purpose)
				VALUES ($1, $2, $3, 'register', 'consent', 'marketing')
			`, id.NewV7(), userID, privacyID); err != nil {
				return err
			}
		}

		// 入队验证邮件（收件人加密存储，不把明文邮箱放进 outbox）
		if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			Topic:       "mail.send",
			BusinessKey: "verify:" + tokID.String(),
			Payload: map[string]any{
				"template_key":     "verify",
				"mail_id":          tokID.String(),
				"recipient_cipher": base64.StdEncoding.EncodeToString(recipientCipher),
				"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
				"aad":              "mail:" + tokID.String(),
				"action_url":       verifyURL,
				"vars": map[string]string{
					"expires": "24 小时",
				},
			},
		}); err != nil {
			return err
		}

		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "auth.register_requested",
			ObjectKind: "user",
			ObjectID:   &userID,
			RequestID:  reqID,
			Facts:      map[string]any{"region": s.Config.Region},
		})
		return err
	})
	if txErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	watchToken := s.issueVerifyWatch(r.Context(), userID, false)
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"next":        "verify_email",
		"watch_token": watchToken,
	})
}

// VerifyEmailInput 对应 VerifyEmailInput。
type VerifyEmailInput struct {
	Token string `json:"token"`
}

// HandleVerifyEmail 处理 POST /api/v1/auth/email/verify（仅 POST 消费，单次有效，原子激活用户与唯一个人空间）。
func (s *Service) HandleVerifyEmail(w http.ResponseWriter, r *http.Request) {
	var input VerifyEmailInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Token) == "" {
		httpapi.WriteBadRequest(w, r, "验证令牌格式无效。", map[string]string{"token": "不能为空"})
		return
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Token)))
	errExpired := errors.New("ticket_expired")
	errConflict := errors.New("email_already_verified")
	errAccountUnavailable := errors.New("account_unavailable")
	curPrincipal, hasCurSession := s.ResolveSession(r.Context(), r)
	var issuedSession bool

	var userID, wsID, sessID uuid.UUID
	var displayName, emailAddr, timeZone, userState, verifiedPurpose string
	var userEpoch int
	var rawSession string
	var sessDigest []byte

	rawSession, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var tokID, emailID uuid.UUID
		var purpose string
		var usedAt *time.Time
		var expiresAt time.Time
		err := pgtx.QueryRow(r.Context(), `
			SELECT id, purpose, user_id, binding_id, expires_at, used_at
			FROM action_tokens
			WHERE digest = $1 AND purpose IN ('verify_email', 'change_email')
			FOR UPDATE
		`, digest).Scan(&tokID, &purpose, &userID, &emailID, &expiresAt, &usedAt)
		if err != nil {
			return errExpired
		}
		if usedAt != nil || !expiresAt.After(time.Now().UTC()) {
			return errExpired
		}
		verifiedPurpose = purpose

		// 立即消费令牌，防并发重放（AT-006/007）
		if _, err := pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE id = $1`, tokID); err != nil {
			return err
		}

		var emailKey string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT address, email_key FROM user_emails WHERE id = $1 AND user_id = $2
		`, emailID, userID).Scan(&emailAddr, &emailKey); err != nil {
			return errExpired
		}

		// 确保该已验证邮箱未被其他账号先一步激活
		var taken bool
		if err := pgtx.QueryRow(r.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM user_emails
				WHERE email_key = $1 AND verified_at IS NOT NULL AND retired_at IS NULL AND user_id <> $2
			)
		`, emailKey, userID).Scan(&taken); err != nil {
			return err
		}
		if taken {
			return errConflict
		}

		if purpose == "change_email" {
			if err := pgtx.QueryRow(r.Context(), `
				SELECT display_name, time_zone, state, auth_epoch FROM users WHERE id = $1 FOR UPDATE
			`, userID).Scan(&displayName, &timeZone, &userState, &userEpoch); err != nil {
				return errExpired
			}
			if userState != "active" {
				return errAccountUnavailable
			}
			// 记录原主邮箱并通知变更
			var oldAddr, oldKey string
			_ = pgtx.QueryRow(r.Context(), `
				SELECT address, email_key FROM user_emails WHERE user_id = $1 AND is_primary = true
			`, userID).Scan(&oldAddr, &oldKey)
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE user_emails SET is_primary = false, retired_at = now()
				WHERE user_id = $1 AND is_primary = true
			`, userID); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE user_emails SET verified_at = now(), is_primary = true, retired_at = NULL
				WHERE id = $1
			`, emailID); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE action_tokens SET used_at = now()
				WHERE user_id = $1 AND purpose = 'change_email' AND used_at IS NULL
			`, userID); err != nil {
				return err
			}
			if oldAddr != "" {
				_ = s.enqueueMail(r.Context(), pgtx, nil, "email_changed", "emailchg-done:"+tokID.String(), oldAddr, oldKey,
					strings.TrimRight(s.Config.AppOrigin, "/")+"/account/security",
					map[string]string{"time": time.Now().UTC().Format("2006-01-02 15:04 UTC")})
			}
			var hasMFA bool
			_ = pgtx.QueryRow(r.Context(), `
				SELECT EXISTS(
					SELECT 1 FROM mfa_factors
					WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
				)
			`, userID).Scan(&hasMFA)
			// 已开启 MFA 或无本人有效会话时仅完成换邮，严禁免 MFA 签发新会话
			if !hasMFA && hasCurSession && curPrincipal.UserID == userID {
				issuedSession = false
			}
			_, err = audit.Record(r.Context(), pgtx, audit.Entry{
				ActorKind: "user", ActorID: &userID, Event: "auth.email_changed",
				ObjectKind: "user", ObjectID: &userID, RequestID: reqID,
			})
			return err
		}

		// 激活邮箱与用户
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE user_emails SET verified_at = now(), is_primary = true, retired_at = NULL
			WHERE id = $1
		`, emailID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE users SET state = 'active' WHERE id = $1 AND state = 'pending'
		`, userID); err != nil {
			return err
		}

		if err := pgtx.QueryRow(r.Context(), `
			SELECT display_name, time_zone, state, auth_epoch FROM users WHERE id = $1
		`, userID).Scan(&displayName, &timeZone, &userState, &userEpoch); err != nil {
			return err
		}
		if userState != "active" {
			return errExpired
		}

		// 幂等创建唯一个人空间（personal_for 唯一约束保证不会重复创建）
		err = pgtx.QueryRow(r.Context(), `SELECT id FROM workspaces WHERE personal_for = $1`, userID).Scan(&wsID)
		if errors.Is(err, pgx.ErrNoRows) {
			wsID = id.NewV7()
			prefix := settings.GetPersonalWorkspacePrefix(r.Context(), pgtx)
			wsSlug := prefix + strings.ReplaceAll(wsID.String()[:13], "-", "")
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state, billing_email)
				VALUES ($1, '个人空间', $2, $3, $4, $5, 'active', $6)
			`, wsID, wsSlug, userID, uuid.MustParse(FreePlanID), s.Config.Region, emailAddr); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO members (workspace_id, user_id, role)
				VALUES ($1, $2, 'owner')
			`, wsID, userID); err != nil {
				return err
			}
			// 发送欢迎邮件
			brand := s.effectiveBrandName(r.Context())
			welcomeID := id.NewV7()
			rc, err := s.Cipher.Encrypt([]byte(emailAddr), []byte("mail:"+welcomeID.String()))
			if err != nil {
				return err
			}
			if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
				WorkspaceID: &wsID,
				Topic:       "mail.send",
				BusinessKey: "welcome:" + userID.String(),
				Payload: map[string]any{
					"template_key":     "welcome",
					"mail_id":          welcomeID.String(),
					"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
					"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
					"aad":              "mail:" + welcomeID.String(),
					"action_url":       strings.TrimRight(s.Config.AppOrigin, "/") + "/w/" + wsSlug + "/resources",
					"vars": map[string]string{
						"brand": brand,
					},
				},
			}); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}

		// 使该用户其余未消费的 verify_email 令牌失效
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE action_tokens SET used_at = now()
			WHERE user_id = $1 AND purpose = 'verify_email' AND used_at IS NULL
		`, userID); err != nil {
			return err
		}

		// 签发正式会话（刚完成强验证，赋予初始 step_up_at 窗口）
		sessID = id.NewV7()
		issuedSession = true
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at)
			VALUES ($1, $2, $3, $4, $5, $6, now())
		`, sessID, userID, sessDigest, userEpoch, truncateStr(r.UserAgent(), 80), time.Now().UTC().Add(sessionAbsoluteTTL)); err != nil {
			return err
		}

		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "user",
			ActorID:     &userID,
			Event:       "auth.email_verified",
			ObjectKind:  "user",
			ObjectID:    &userID,
			RequestID:   reqID,
			Facts:       map[string]any{"workspace_created": true},
		})
		return err
	})

	if txErr != nil {
		switch {
		case errors.Is(txErr, errExpired):
			httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "验证链接已失效", "该验证链接已使用或已过期，请重新发送验证邮件。", nil)
		case errors.Is(txErr, errConflict):
			httpapi.WriteConflict(w, r, "email_already_verified", "邮箱已被验证", "该邮箱已关联其他有效账号，请直接登录。")
		case errors.Is(txErr, errAccountUnavailable):
			httpapi.WriteForbidden(w, r, "account_unavailable", "账号当前不可用", "账号处于受限、待关闭或已关闭状态。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}

	if verifiedPurpose == "change_email" && !issuedSession {
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	if verifiedPurpose == "verify_email" {
		s.markVerifyWatchVerified(r.Context(), userID)
	}

	s.setCustomerSessionCookie(w, rawSession, int(sessionAbsoluteTTL.Seconds()))
	csrf, _ := s.ensureCSRFCookie(w, r, true)

	methods, mfa := s.loadUserAuthSummary(r.Context(), userID)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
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
	})
}

// ResendVerificationInput 对应 ResendVerificationInput。
type ResendVerificationInput struct {
	Email string `json:"email"`
}

// HandleResendVerification 处理 POST /api/v1/auth/email/resend（60s 冷却 + 中性响应）。
func (s *Service) HandleResendVerification(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "resend_verify_ip", clientIPKey(r), 10, 5*time.Minute) {
		return
	}
	var input ResendVerificationInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请求格式无效。", nil)
		return
	}
	displayEmail, emailKey, ok := normalizeEmail(input.Email)
	if !ok {
		httpapi.WriteBadRequest(w, r, "请输入有效的邮箱地址。", map[string]string{"email": "邮箱格式无效"})
		return
	}
	if !s.checkRateLimit(w, r, "resend_verify_email", emailKey, 5, 10*time.Minute) {
		return
	}

	// 查询最近一个 pending 注册记录；无论是否存在均返回中性 ok 避免账号枚举
	var userID, emailID uuid.UUID
	err := s.Pool.QueryRow(r.Context(), `
		SELECT u.id, ue.id
		FROM user_emails ue
		JOIN users u ON u.id = ue.user_id
		WHERE ue.email_key = $1 AND ue.verified_at IS NULL AND u.state = 'pending'
		ORDER BY u.created_at DESC
		LIMIT 1
	`, emailKey).Scan(&userID, &emailID)
	if err != nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	rawToken, tokenDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tokID := id.NewV7()
	rc, err := s.Cipher.Encrypt([]byte(displayEmail), []byte("mail:"+tokID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	verifyURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/verify-email?token=" + rawToken

	var enqueued bool
	if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var uState string
		if err := pgtx.QueryRow(r.Context(), `SELECT state FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&uState); err != nil {
			return nil
		}
		if uState != "pending" {
			return nil
		}
		// 锁用户行后同事务复检 60s 冷却，彻底阻断并发重发
		var recent bool
		if err := pgtx.QueryRow(r.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM action_tokens
				WHERE user_id = $1 AND purpose = 'verify_email' AND created_at > $2
			)
		`, userID, time.Now().UTC().Add(-resendCooldown)).Scan(&recent); err != nil {
			return err
		}
		if recent {
			return nil
		}
		// 旧同目的令牌失效
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE action_tokens SET used_at = now()
			WHERE user_id = $1 AND purpose = 'verify_email' AND used_at IS NULL
		`, userID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
			VALUES ($1, 'verify_email', $2, $3, $4, $5)
		`, tokID, tokenDigest, userID, emailID, time.Now().UTC().Add(verifyTokenTTL)); err != nil {
			return err
		}
		_, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			Topic:       "mail.send",
			BusinessKey: "verify:" + tokID.String(),
			Payload: map[string]any{
				"template_key":     "verify",
				"mail_id":          tokID.String(),
				"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
				"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
				"aad":              "mail:" + tokID.String(),
				"action_url":       verifyURL,
				"vars": map[string]string{
					"expires": "24 小时",
				},
			},
		})
		if err == nil {
			enqueued = true
		}
		return err
	}); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	if enqueued {
		s.refreshVerifyWatchTTL(r.Context(), userID)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// LoginInput 对应 LoginInput。
type LoginInput struct {
	Email      string              `json:"email"`
	Password   string              `json:"password"`
	ReturnPath *string             `json:"return_path"`
	Captcha    *captcha.Submission `json:"captcha,omitempty"`
}

// HandleLogin 处理 POST /api/v1/auth/login（统一错误文案、轮换会话与 CSRF）。
func (s *Service) HandleLogin(w http.ResponseWriter, r *http.Request) {
	var input LoginInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "登录信息格式无效。", nil)
		return
	}
	if !s.checkRateLimit(w, r, "login_ip", clientIPKey(r), 30, time.Minute) {
		return
	}
	_, emailKey, ok := normalizeEmail(input.Email)
	if !ok || input.Password == "" {
		httpapi.WriteInvalidCredentials(w, r, "邮箱或密码不正确。")
		return
	}
	if !s.checkRateLimit(w, r, "login_email", emailKey, 15, 5*time.Minute) {
		return
	}
	if s.Captcha != nil {
		if err := s.Captcha.Verify(r.Context(), captcha.SceneLogin, input.Captcha, httpapi.ClientIP(r)); err != nil {
			s.writeCaptchaError(w, r, err)
			return
		}
	}

	var userID uuid.UUID
	var displayName, emailAddr, timeZone, userState, pwHash string
	var userEpoch int

	err := s.Pool.QueryRow(r.Context(), `
		SELECT u.id, u.display_name, ue.address, u.time_zone, u.state, u.auth_epoch, c.password_hash
		FROM user_emails ue
		JOIN users u ON u.id = ue.user_id
		JOIN credentials c ON c.user_id = u.id
		WHERE ue.email_key = $1 AND ue.verified_at IS NOT NULL AND ue.retired_at IS NULL AND ue.is_primary = true
	`, emailKey).Scan(&userID, &displayName, &emailAddr, &timeZone, &userState, &userEpoch, &pwHash)
	if err != nil {
		httpapi.WriteInvalidCredentials(w, r, "邮箱或密码不正确。")
		return
	}
	match, err := password.Verify(input.Password, pwHash)
	if err != nil || !match {
		httpapi.WriteInvalidCredentials(w, r, "邮箱或密码不正确。")
		return
	}
	// 先查 MFA，再判断 closing（ENG-P0-02：已启用 MFA 的 closing 账号必须先通过 MFA，严禁直接签发 closure_challenge）
	if userState != "active" && userState != "closing" {
		httpapi.WriteForbidden(w, r, "account_unavailable", "账号当前不可登录", "账号处于受限、待验证或关闭状态。")
		return
	}
	var hasMFA bool
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM mfa_factors
			WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
		)
	`, userID).Scan(&hasMFA)
	if hasMFA {
		s.issueChallenge(w, r, userID, "mfa_challenge", "mfa")
		return
	}
	if userState == "closing" {
		s.issueChallenge(w, r, userID, "closure_challenge", "closure_challenge")
		return
	}

	rawSession, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	sessID := id.NewV7()
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	deviceLabel := truncateStr(strings.TrimSpace(r.UserAgent()), 80)
	if deviceLabel == "" {
		deviceLabel = "未知设备"
	}

	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if userState == "active" {
			if _, _, _, err := workspaces.EnsurePersonalWorkspaceTx(r.Context(), pgtx, userID, s.Config.Region, emailAddr); err != nil {
				return err
			}
		}
		var hadHistory, seenDevice bool
		_ = pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM sessions WHERE user_id = $1)`, userID).Scan(&hadHistory)
		if hadHistory {
			_ = pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM sessions WHERE user_id = $1 AND lower(btrim(device_label)) = lower(btrim($2)))`, userID, deviceLabel).Scan(&seenDevice)
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at)
			VALUES ($1, $2, $3, $4, $5, $6, now())
		`, sessID, userID, sessDigest, userEpoch, deviceLabel, time.Now().UTC().Add(sessionAbsoluteTTL)); err != nil {
			return err
		}
		if hadHistory && !seenDevice {
			secURL := strings.TrimRight(s.Config.AppOrigin, "/") + "/account/security"
			_ = s.enqueueMail(r.Context(), pgtx, nil, "device", "device:"+sessID.String(), emailAddr, emailKey, secURL, map[string]string{
				"device": deviceLabel,
				"time":   time.Now().UTC().Format(time.RFC3339),
			})
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "auth.login_succeeded",
			ObjectKind: "session",
			ObjectID:   &sessID,
			RequestID:  reqID,
		})
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	s.setCustomerSessionCookie(w, rawSession, int(sessionAbsoluteTTL.Seconds()))
	csrf, _ := s.ensureCSRFCookie(w, r, true)

	methods, mfaEnabled := s.loadUserAuthSummary(r.Context(), userID)
	resp := map[string]any{
		"next": "complete",
		"csrf": csrf,
		"user": UserDTO{
			ID:          userID.String(),
			DisplayName: displayName,
			Email:       emailAddr,
			TimeZone:    timeZone,
			Methods:     methods,
			MFA:         mfaEnabled,
			State:       userState,
		},
	}
	if rp := safeReturnPath(input.ReturnPath); input.ReturnPath != nil && strings.TrimSpace(*input.ReturnPath) != "" && rp == strings.TrimSpace(*input.ReturnPath) {
		resp["return_path"] = rp
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleLogout 处理 POST /api/v1/auth/logout。
func (s *Service) HandleLogout(w http.ResponseWriter, r *http.Request) {
	if raw := s.readSessionToken(r); raw != "" {
		digest := crypto.SHA256Bytes([]byte(raw))
		_, _ = s.Pool.Exec(r.Context(), `UPDATE sessions SET revoked_at = now() WHERE digest = $1`, digest)
	}
	s.clearCustomerSessionCookie(w)
	s.setCookie(w, s.csrfCookieName(), "", -1, false)
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleGetMe 处理 GET /api/v1/me。
func (s *Service) HandleGetMe(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var dto UserDTO
	var uid uuid.UUID
	err := s.Pool.QueryRow(r.Context(), `
		SELECT u.id, u.display_name,
		       COALESCE((SELECT address FROM user_emails ue WHERE ue.user_id = u.id AND ue.is_primary = true LIMIT 1), ''),
		       u.time_zone, u.state
		FROM users u WHERE u.id = $1
	`, principal.UserID).Scan(&uid, &dto.DisplayName, &dto.Email, &dto.TimeZone, &dto.State)
	if err != nil {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	dto.ID = uid.String()
	dto.Methods, dto.MFA = s.loadUserAuthSummary(r.Context(), uid)
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// CreateHandoffInput 严格匹配 contracts/openapi.yaml CreateHandoffInput。
type CreateHandoffInput struct {
	TargetURL string `json:"target_url"`
}

// HandleCreateHandoff 处理 POST /api/v1/handoffs（10 分钟加密草稿票据绑定浏览器事务，URL 绝不带原始输入）。
func (s *Service) HandleCreateHandoff(w http.ResponseWriter, r *http.Request) {
	var input CreateHandoffInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "草稿交接参数格式无效。", nil)
		return
	}
	normURL, err := resources.ValidateTargetURL(input.TargetURL, []string{s.Config.ShortHost, s.Config.FileHost})
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"target_url": err.Error()})
		return
	}
	browserDigest, err := s.ensurePreCookie(w, r)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	handoffID := id.NewV7()
	secret, secretDigest, err := crypto.RandomToken(16)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	payloadBytes, _ := json.Marshal(map[string]string{"target_url": normURL})
	aad := handoffAAD(handoffID, secretDigest)
	sealed, err := s.Cipher.Encrypt(payloadBytes, aad)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	expiresAt := time.Now().UTC().Add(handoffTTL)

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO handoffs (id, browser_digest, payload_cipher, expires_at)
		VALUES ($1, $2, $3, $4)
	`, handoffID, browserDigest, sealed, expiresAt); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	ticket := handoffID.String() + "." + secret
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"ticket":     ticket,
		"expires_at": expiresAt.Format(time.RFC3339),
	})
}

// RedeemHandoffInput 严格匹配 contracts/openapi.yaml RedeemHandoffInput。
type RedeemHandoffInput struct {
	Ticket string `json:"ticket"`
}

// HandleRedeemHandoff 处理 POST /api/v1/handoffs/redeem（需登录 + 浏览器事务绑定 + 原子单次消费）。
func (s *Service) HandleRedeemHandoff(w http.ResponseWriter, r *http.Request) {
	if _, ok := httpapi.AuthPrincipalFromContext(r.Context()); !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input RedeemHandoffInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "交接票据格式无效。", nil)
		return
	}
	parts := strings.SplitN(strings.TrimSpace(input.Ticket), ".", 2)
	if len(parts) != 2 {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "草稿票据无效", "交接票据格式无效或已过期。", nil)
		return
	}
	handoffID, err := uuid.Parse(parts[0])
	if err != nil || len(parts[1]) < 16 {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "草稿票据无效", "交接票据格式无效或已过期。", nil)
		return
	}
	browserDigest, ok := s.readPreCookieDigest(r)
	if !ok {
		httpapi.WriteForbidden(w, r, "browser_mismatch", "无法校验来源浏览器", "请回到发起交接的同一浏览器窗口重试。")
		return
	}

	var sealed []byte
	err = s.Pool.QueryRow(r.Context(), `
		UPDATE handoffs
		SET consumed_at = now()
		WHERE id = $1 AND browser_digest = $2 AND consumed_at IS NULL AND expires_at > now()
		RETURNING payload_cipher
	`, handoffID, browserDigest).Scan(&sealed)
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "草稿票据已失效", "该草稿票据已被使用、来源不匹配或已过期。", nil)
		return
	}

	secretDigest := crypto.SHA256Bytes([]byte(parts[1]))
	plain, err := s.Cipher.Decrypt(sealed, handoffAAD(handoffID, secretDigest))
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "草稿票据校验失败", "无法验证该交接票据，请重新从官网提交。", nil)
		return
	}
	var data map[string]string
	if err := json.Unmarshal(plain, &data); err != nil || data["target_url"] == "" {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{
		"target_url": data["target_url"],
	})
}

func handoffAAD(handoffID uuid.UUID, secretDigest []byte) []byte {
	h := sha256.New()
	h.Write(handoffID[:])
	h.Write(secretDigest)
	return h.Sum(nil)
}

func truncateStr(s string, max int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return "未知设备"
	}
	r := []rune(s)
	if len(r) > max {
		return string(r[:max])
	}
	return s
}
