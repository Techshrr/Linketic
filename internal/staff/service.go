package staff

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/webhooks"
)

const (
	StaffSessionDevName          = "lk_dev_staff"
	staffSessionTTL              = 8 * time.Hour
	staffIdleTTL                 = 30 * time.Minute
	defaultSuperAdminIdleMinutes = 60
	defaultStaffIdleMinutes      = 30
	defaultStaffSessionTTLHours  = 8
)

// effectiveStaffSessionPolicy 按角色读取动态分级空闲超时与会话总有效期；
// 未注入 Settings 或读库失败时安全回退默认值（super_admin 60m / 普通员工 30m / 总有效期 8h）。
func (s *Service) effectiveStaffSessionPolicy(ctx context.Context, role string) (idleTTL, sessionTTL time.Duration, idleMinutes int) {
	superMins := defaultSuperAdminIdleMinutes
	staffMins := defaultStaffIdleMinutes
	ttlHours := defaultStaffSessionTTLHours
	if s.Settings != nil && s.Settings.Pool != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		if g.SuperAdminIdleMinutes >= settings.MinIdleMinutes && g.SuperAdminIdleMinutes <= settings.MaxSuperAdminIdleMinutes {
			superMins = g.SuperAdminIdleMinutes
		}
		if g.StaffIdleMinutes >= settings.MinIdleMinutes && g.StaffIdleMinutes <= settings.MaxStaffIdleMinutes {
			staffMins = g.StaffIdleMinutes
		}
		if g.StaffSessionTTLHours >= settings.MinStaffSessionTTLHours && g.StaffSessionTTLHours <= settings.MaxStaffSessionTTLHours {
			ttlHours = g.StaffSessionTTLHours
		}
		if staffMins > superMins {
			staffMins = superMins
		}
		if superMins > ttlHours*60 {
			superMins = ttlHours * 60
			if staffMins > superMins {
				staffMins = superMins
			}
		}
	}
	if role == "super_admin" {
		idleMinutes = superMins
	} else {
		idleMinutes = staffMins
	}
	return time.Duration(idleMinutes) * time.Minute, time.Duration(ttlHours) * time.Hour, idleMinutes
}

// StaffPrincipal 表示当前独立员工会话主体。
type StaffPrincipal struct {
	StaffID     uuid.UUID
	SessionID   uuid.UUID
	Subject     string
	Role        string
	Email       string
	DisplayName string
}

type staffCtxKey struct{}

func withStaff(ctx context.Context, p StaffPrincipal) context.Context {
	return context.WithValue(ctx, staffCtxKey{}, p)
}

func staffFrom(ctx context.Context) (StaffPrincipal, bool) {
	p, ok := ctx.Value(staffCtxKey{}).(StaffPrincipal)
	return p, ok
}

// Service 实现免登录举报（客户口 18080）与独立员工运营后台全量能力（18082）。
type Service struct {
	Pool                *pgxpool.Pool
	Redis               *goredis.Client
	Config              config.Config
	Cipher              *crypto.Cipher
	Captcha             *captcha.Service
	Settings            *settings.Service
	UpgradeStaleTimeout time.Duration
	UpgradeGitHubAPIURL string
	UpgradeHTTPClient   *http.Client
	StripeRefund        func(ctx context.Context, invoiceRef string, amountMinor int64, reason, idempKey string) (string, error)
	startedAt           time.Time
}

func (s *Service) checkRateLimit(w http.ResponseWriter, r *http.Request, bucket string, limit int64, window time.Duration) bool {
	if limit <= 0 || window <= 0 {
		return true
	}
	if s.Redis == nil {
		if !s.Config.IsDevOrTest() {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
			return false
		}
		return true
	}
	host := httpapi.ClientIP(r)
	if host == "" {
		host = r.RemoteAddr
	}
	now := time.Now().UTC()
	winSec := int64(window.Seconds())
	slot := now.Unix() / winSec
	key := fmt.Sprintf("lk:rl:staff:%s:%s:%d", bucket, crypto.SHA256Hex([]byte(host))[:24], slot)
	cnt, err := s.Redis.Incr(r.Context(), key).Result()
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
		return false
	}
	if cnt == 1 {
		_ = s.Redis.Expire(r.Context(), key, window+10*time.Second).Err()
	}
	if cnt > limit {
		retry := winSec - (now.Unix() % winSec)
		if retry < 1 {
			retry = 1
		}
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "操作过于频繁", "请求次数已超过安全限制，请稍后再试。", nil)
		return false
	}
	return true
}

func (s *Service) checkAccountRateLimit(w http.ResponseWriter, r *http.Request, bucket, subject string, limit int64, window time.Duration) bool {
	if limit <= 0 || window <= 0 || strings.TrimSpace(subject) == "" {
		return true
	}
	if s.Redis == nil {
		if !s.Config.IsDevOrTest() {
			httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
			return false
		}
		return true
	}
	now := time.Now().UTC()
	winSec := int64(window.Seconds())
	slot := now.Unix() / winSec
	key := fmt.Sprintf("lk:rl:staff:acct:%s:%s:%d", bucket, crypto.SHA256Hex([]byte(strings.ToLower(strings.TrimSpace(subject))))[:24], slot)
	cnt, err := s.Redis.Incr(r.Context(), key).Result()
	if err != nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "rate_limit_unavailable", "安全校验暂不可用", "限流服务暂时不可用，请稍后重试。", nil)
		return false
	}
	if cnt == 1 {
		_ = s.Redis.Expire(r.Context(), key, window+10*time.Second).Err()
	}
	if cnt > limit {
		retry := winSec - (now.Unix() % winSec)
		if retry < 1 {
			retry = 1
		}
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "操作过于频繁", "该账号尝试登录次数过多，请稍后再试。", nil)
		return false
	}
	return true
}

// NewService 创建举报与员工运营服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, cfg config.Config) (*Service, error) {
	c, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey)
	if err != nil {
		return nil, err
	}
	return &Service{Pool: pool, Redis: rdb, Config: cfg, Cipher: c, startedAt: time.Now().UTC()}, nil
}

func (s *Service) staffSessionCookie() string {
	if s.Config.CookieSecure {
		return httpapi.StaffSessionCookieName
	}
	return StaffSessionDevName
}

func (s *Service) staffCSRFCookie() string {
	if s.Config.CookieSecure {
		return httpapi.StaffCSRFCookieName
	}
	return httpapi.StaffCSRFDevCookieName
}

// --- 公共免登录举报接口（挂载在 18080 客户 API） ---

// CreateReportInput 对应 CreateReportInput。
type CreateReportInput struct {
	URL      string  `json:"url"`
	Category string  `json:"category"`
	Detail   string  `json:"detail"`
	Email    *string `json:"email"`
}

// HandleCreateReport 处理 POST /api/v1/reports（免登录，返回仅显示一次的高熵随机回执）。
func (s *Service) HandleCreateReport(w http.ResponseWriter, r *http.Request) {
	if !s.checkRateLimit(w, r, "report", 20, 10*time.Minute) {
		return
	}
	var input CreateReportInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "举报内容格式无效。", nil)
		return
	}
	validCats := map[string]bool{"phishing": true, "malware": true, "copyright": true, "spam": true, "privacy": true, "other": true}
	if !validCats[input.Category] {
		httpapi.WriteBadRequest(w, r, "请选择有效的举报类别。", map[string]string{"category": "类别无效"})
		return
	}
	u, err := url.Parse(strings.TrimSpace(input.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		httpapi.WriteBadRequest(w, r, "请填写有效的举报网址（http:// 或 https://）。", map[string]string{"url": "网址无效"})
		return
	}
	detail := strings.TrimSpace(input.Detail)
	if detail == "" || len([]rune(detail)) > 2000 {
		httpapi.WriteBadRequest(w, r, "请填写 1–2000 字的举报说明。", map[string]string{"detail": "说明长度无效"})
		return
	}

	reportID := id.NewV7()
	urlCipher, err := s.Cipher.Encrypt([]byte(u.String()), []byte("report-url:"+reportID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	bodyCipher, err := s.Cipher.Encrypt([]byte(detail), []byte("report-body:"+reportID.String()))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var reporterCipher []byte
	if input.Email != nil && strings.TrimSpace(*input.Email) != "" {
		reporterCipher, err = s.Cipher.Encrypt([]byte(strings.TrimSpace(*input.Email)), []byte("report-email:"+reportID.String()))
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
	}

	// 尝试关联本站短链资源 ID（仅基于域名+slug 精确匹配，不对外泄露）
	var linkedResID *uuid.UUID
	slug := strings.Trim(u.Path, "/")
	if slug != "" && !strings.Contains(slug, "/") {
		var rid uuid.UUID
		if err := s.Pool.QueryRow(r.Context(), `
			SELECT a.resource_id
			FROM addresses a JOIN domains d ON d.id = a.domain_id
			WHERE d.hostname = $1 AND a.slug = $2 AND a.status IN ('primary','alias')
			LIMIT 1
		`, strings.ToLower(u.Hostname()), strings.ToLower(slug)).Scan(&rid); err == nil {
			linkedResID = &rid
		}
	}

	rawReceipt, receiptDigest, err := crypto.RandomToken(24)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO reports (id, resource_id, url_cipher, category, body_cipher, reporter_cipher, receipt_digest, state)
		VALUES ($1, $2, $3, $4, $5, $6, $7, 'received')
	`, reportID, linkedResID, urlCipher, input.Category, bodyCipher, reporterCipher, receiptDigest); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if input.Email != nil && strings.Contains(strings.TrimSpace(*input.Email), "@") {
		reporterEmail := strings.TrimSpace(*input.Email)
		_, _ = messaging.EnqueueEmailMail(r.Context(), s.Pool, s.Cipher, reporterEmail, strings.ToLower(reporterEmail), messaging.MailRequest{
			TemplateKey: "report_received",
			BusinessKey: "report_received:" + reportID.String(),
			ActionURL:   s.webURL("/abuse"),
			Vars:        map[string]string{"ref": rawReceipt},
		})
	}

	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"id":      reportID.String(),
		"receipt": rawReceipt,
	})
}

// ReportStatusInput 对应 ReportStatusInput。
type ReportStatusInput struct {
	Receipt string `json:"receipt"`
}

// HandleReportStatus 处理 POST /api/v1/reports/status（仅按回执返回进度，不泄露内部/举报人信息）。
func (s *Service) HandleReportStatus(w http.ResponseWriter, r *http.Request) {
	var input ReportStatusInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Receipt) == "" {
		httpapi.WriteBadRequest(w, r, "请输入有效的回执编号。", nil)
		return
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Receipt)))
	var state string
	if err := s.Pool.QueryRow(r.Context(), `SELECT state FROM reports WHERE receipt_digest = $1`, digest).Scan(&state); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"state":  state,
		"reason": reportStateZH(state),
	})
}

func reportStateZH(st string) string {
	switch st {
	case "received":
		return "已受理，等待分派审核。"
	case "triaged", "investigating":
		return "审核人员正在调查处理中。"
	case "restricted":
		return "已采取限制访问措施。"
	case "dismissed":
		return "经核查暂未发现违规内容。"
	case "restored":
		return "经复核已解除平台限制。"
	case "closed":
		return "举报工单已办结。"
	default:
		return "处理中。"
	}
}

// --- 独立员工端认证与举报处置接口（仅挂载在 18082，绝不接受客户 Cookie） ---

// DevLoginInput 仅限本地开发环境员工模拟登录使用。
type DevLoginInput struct {
	Role string `json:"role"`
}

// HandleDevLogin 处理 POST /staff/auth/dev-login（严格仅 IsDevOrTest 挂载，生产模式绝不存在）。
func (s *Service) HandleDevLogin(w http.ResponseWriter, r *http.Request) {
	if !s.Config.IsDevOrTest() {
		httpapi.WriteNotFound(w, r)
		return
	}
	if !s.checkRateLimit(w, r, "dev_login", 30, 5*time.Minute) {
		return
	}
	var input DevLoginInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请选择有效的员工角色。", nil)
		return
	}
	role := strings.TrimSpace(input.Role)
	subject := "local-dev:" + role
	var staffID uuid.UUID
	var active bool
	if err := s.Pool.QueryRow(r.Context(), `SELECT id, active FROM staff WHERE sso_subject = $1 AND role = $2`, subject, role).Scan(&staffID, &active); err != nil || !active {
		httpapi.WriteUnauthorized(w, r, "未找到该本地测试员工账号或账号未启用。")
		return
	}
	rawSess, sessDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	idleTTL, sessionTTL, _ := s.effectiveStaffSessionPolicy(r.Context(), role)
	sessID := id.NewV7()
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO staff_sessions (id, staff_id, digest, mfa_at, expires_at)
		VALUES ($1, $2, $3, now(), $4)
	`, sessID, staffID, sessDigest, time.Now().UTC().Add(sessionTTL)); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Set(r.Context(), "lk:staff:seen:"+sessID.String(), "1", idleTTL).Err()
	}
	http.SetCookie(w, &http.Cookie{
		Name: s.staffSessionCookie(), Value: rawSess, Path: "/", MaxAge: int(sessionTTL.Seconds()),
		HttpOnly: true, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	csrf, _, _ := crypto.RandomToken(32)
	http.SetCookie(w, &http.Cookie{
		Name: s.staffCSRFCookie(), Value: csrf, Path: "/", MaxAge: int(sessionTTL.Seconds()),
		HttpOnly: false, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"csrf": csrf, "role": role})
}

// RequireStaff 中间件严格验证独立员工会话。
func (s *Service) RequireStaff(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var raw string
		if c, err := r.Cookie(s.staffSessionCookie()); err == nil && strings.TrimSpace(c.Value) != "" {
			raw = strings.TrimSpace(c.Value)
		}
		if raw == "" {
			httpapi.WriteUnauthorized(w, r, "请先通过员工身份验证后访问运营后台。")
			return
		}
		digest := crypto.SHA256Bytes([]byte(raw))
		var sessID, staffID uuid.UUID
		var subj, role, email, displayName string
		var active bool
		var exp time.Time
		var revoked *time.Time
		err := s.Pool.QueryRow(r.Context(), `
			SELECT ss.id, ss.staff_id, ss.expires_at, ss.revoked_at, st.sso_subject, st.role, st.active,
			       COALESCE(st.email, ''), COALESCE(st.display_name, '')
			FROM staff_sessions ss JOIN staff st ON st.id = ss.staff_id
			WHERE ss.digest = $1
		`, digest).Scan(&sessID, &staffID, &exp, &revoked, &subj, &role, &active, &email, &displayName)
		if err != nil || !active || revoked != nil || !exp.After(time.Now().UTC()) {
			httpapi.WriteUnauthorized(w, r, "员工会话已失效，请重新登录。")
			return
		}
		// 强制校验员工会话分级空闲超时（Redis 故障或生产缺失 Redis 时 fail-closed 拒绝放行）
		idleTTL, _, idleMinutes := s.effectiveStaffSessionPolicy(r.Context(), role)
		if s.Redis == nil {
			if !s.Config.IsDevOrTest() {
				httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "session_store_unavailable", "会话状态校验暂不可用", "请稍后重试。", nil)
				return
			}
		} else {
			seenKey := "lk:staff:seen:" + sessID.String()
			exists, err := s.Redis.Exists(r.Context(), seenKey).Result()
			if err != nil {
				httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "session_store_unavailable", "会话状态校验暂不可用", "请稍后重试。", nil)
				return
			}
			if exists == 0 {
				httpapi.WriteUnauthorized(w, r, fmt.Sprintf("员工会话已因 %d 分钟无操作过期，请重新登录。", idleMinutes))
				return
			}
			_ = s.Redis.Expire(r.Context(), seenKey, idleTTL).Err()
		}
		next.ServeHTTP(w, r.WithContext(withStaff(r.Context(), StaffPrincipal{
			StaffID: staffID, SessionID: sessID, Subject: subj, Role: role, Email: email, DisplayName: displayName,
		})))
	})
}

// HandleBootstrap 处理 GET /api/v1/staff/bootstrap。
func (s *Service) HandleBootstrap(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	csrf := ""
	if c, err := r.Cookie(s.staffCSRFCookie()); err == nil && len(c.Value) >= 16 {
		csrf = c.Value
	} else {
		_, sessionTTL, _ := s.effectiveStaffSessionPolicy(r.Context(), p.Role)
		csrf, _, _ = crypto.RandomToken(32)
		http.SetCookie(w, &http.Cookie{
			Name: s.staffCSRFCookie(), Value: csrf, Path: "/", MaxAge: int(sessionTTL.Seconds()),
			HttpOnly: false, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"csrf": csrf, "role": p.Role})
}

// HandleMe 处理 GET /api/v1/staff/me。
func (s *Service) HandleMe(w http.ResponseWriter, r *http.Request) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	label := p.Subject
	if p.DisplayName != "" {
		label = p.DisplayName
	}
	facts := map[string]string{"role": p.Role}
	if p.Email != "" {
		facts["email"] = p.Email
	}
	if p.DisplayName != "" {
		facts["display_name"] = p.DisplayName
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":         p.StaffID.String(),
		"label":      label,
		"state":      "active",
		"updated_at": time.Now().UTC().Format(time.RFC3339),
		"facts":      facts,
	})
}

// HandleLogout 处理 POST /api/v1/staff/logout（撤销会话、清理 Redis 活跃键并轮换下发新匿名 CSRF Cookie）。
func (s *Service) HandleLogout(w http.ResponseWriter, r *http.Request) {
	if p, ok := staffFrom(r.Context()); ok {
		if s.Pool != nil {
			_, _ = s.Pool.Exec(r.Context(), `UPDATE staff_sessions SET revoked_at = now() WHERE id = $1`, p.SessionID)
		}
		if s.Redis != nil {
			_ = s.Redis.Del(r.Context(), "lk:staff:seen:"+p.SessionID.String()).Err()
		}
	}
	http.SetCookie(w, &http.Cookie{Name: s.staffSessionCookie(), Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: s.Config.CookieSecure, SameSite: http.SameSiteLaxMode})
	_, defaultSessionTTL, _ := s.effectiveStaffSessionPolicy(r.Context(), "")
	csrf := s.ensureStaffCSRFCookie(w, r, true, defaultSessionTTL)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "csrf": csrf})
}

func requireReviewRole(w http.ResponseWriter, r *http.Request) (StaffPrincipal, bool) {
	p, ok := staffFrom(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return StaffPrincipal{}, false
	}
	if p.Role != "review" && p.Role != "security" && p.Role != "super_admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅审核、安全或超级管理员岗位可处理举报工单。")
		return StaffPrincipal{}, false
	}
	return p, true
}

// HandleListReports 处理 GET /api/v1/staff/reports（支持 state/q/cursor/limit 游标分页）。
func (s *Service) HandleListReports(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireReviewRole(w, r); !ok {
		return
	}
	q := r.URL.Query()
	conds := []string{"1=1"}
	args := make([]any, 0, 6)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if st := strings.TrimSpace(q.Get("state")); st != "" {
		conds = append(conds, "state = "+addArg(st))
	}
	if kw := strings.TrimSpace(q.Get("q")); kw != "" {
		ph := addArg("%" + strings.ToLower(kw) + "%")
		conds = append(conds, fmt.Sprintf("(LOWER(category) LIKE %s OR LOWER(state) LIKE %s OR LOWER(id::text) LIKE %s OR LOWER(COALESCE(resource_id::text, '')) LIKE %s)", ph, ph, ph, ph))
	}
	if curStr := strings.TrimSpace(q.Get("cursor")); curStr != "" {
		ct, cid, ok := decodeTimeIDCursor(curStr)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标（cursor）无效。", map[string]string{"cursor": "格式无效"})
			return
		}
		phT := addArg(ct)
		phID := addArg(cid)
		conds = append(conds, fmt.Sprintf("(created_at, id) < (%s, %s)", phT, phID))
	}
	limit := parsePageLimit(r)
	limitPH := addArg(limit + 1)

	rows, err := s.Pool.Query(r.Context(), fmt.Sprintf(`
		SELECT id, resource_id, category, state, created_at
		FROM reports
		WHERE %s
		ORDER BY created_at DESC, id DESC
		LIMIT %s
	`, strings.Join(conds, " AND "), limitPH), args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	type reportRow struct {
		id      uuid.UUID
		resID   *uuid.UUID
		cat, st string
		created time.Time
	}
	list := make([]reportRow, 0)
	for rows.Next() {
		var rr reportRow
		if rows.Scan(&rr.id, &rr.resID, &rr.cat, &rr.st, &rr.created) == nil {
			list = append(list, rr)
		}
	}
	var nextCursor any
	if len(list) > limit {
		list = list[:limit]
		last := list[len(list)-1]
		nextCursor = encodeTimeIDCursor(last.created, last.id)
	}
	items := make([]map[string]any, 0, len(list))
	for _, rr := range list {
		item := map[string]any{
			"id":         rr.id.String(),
			"category":   rr.cat,
			"state":      rr.st,
			"summary":    reportStateZH(rr.st),
			"created_at": rr.created.UTC().Format(time.RFC3339),
		}
		if rr.resID != nil {
			item["subject_id"] = rr.resID.String()
		}
		items = append(items, item)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

// HandleGetReport 处理 GET /api/v1/staff/reports/{id}（绝不暴露报告人邮箱明文，附脱敏历史处置 actions）。
func (s *Service) HandleGetReport(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireReviewRole(w, r); !ok {
		return
	}
	rid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var resID *uuid.UUID
	var cat, state string
	var urlCipher, bodyCipher []byte
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT resource_id, category, state, url_cipher, body_cipher, created_at
		FROM reports WHERE id = $1
	`, rid).Scan(&resID, &cat, &state, &urlCipher, &bodyCipher, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	host := ""
	if plainURL, err := s.Cipher.Decrypt(urlCipher, []byte("report-url:"+rid.String())); err == nil {
		if u, err := url.Parse(string(plainURL)); err == nil {
			host = u.Hostname()
		}
	}
	summary := reportStateZH(state)
	if host != "" {
		summary = "目标主机：" + host + " · " + summary
	}
	actions := make([]map[string]any, 0)
	if aRows, aErr := s.Pool.Query(r.Context(), `
		SELECT id, action, reason, agent_id, created_at
		FROM moderation_actions
		WHERE report_id = $1
		ORDER BY created_at ASC, id ASC
	`, rid); aErr == nil {
		defer aRows.Close()
		for aRows.Next() {
			var aid uuid.UUID
			var act, reason string
			var agentID *uuid.UUID
			var ats time.Time
			if aRows.Scan(&aid, &act, &reason, &agentID, &ats) == nil {
				actorStr := ""
				if agentID != nil {
					actorStr = agentID.String()
				}
				actions = append(actions, map[string]any{
					"id":         aid.String(),
					"action":     act,
					"reason":     reason,
					"actor_id":   actorStr,
					"created_at": ats.UTC().Format(time.RFC3339),
				})
			}
		}
	}
	resp := map[string]any{
		"id":         rid.String(),
		"category":   cat,
		"state":      state,
		"summary":    summary,
		"actions":    actions,
		"created_at": ts.UTC().Format(time.RFC3339),
	}
	if resID != nil {
		resp["subject_id"] = resID.String()
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// DecisionInput 对应 Decision。
type DecisionInput struct {
	Action          string  `json:"action"`
	Reason          string  `json:"reason"`
	EvidenceRef     *string `json:"evidence_ref"`
	ReviewOf        *string `json:"review_of"`
	ExpectedVersion *int64  `json:"expected_version"`
	Note            *string `json:"note"`
}

// HandleDecideReport 处理 POST /api/v1/staff/reports/{id}/decisions（含双人复核与安全恢复 AT-034）。
func (s *Service) HandleDecideReport(w http.ResponseWriter, r *http.Request) {
	p, ok := requireReviewRole(w, r)
	if !ok {
		return
	}
	rid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input DecisionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "处置参数无效。", nil)
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" {
		httpapi.WriteBadRequest(w, r, "请填写处置原因。", nil)
		return
	}

	var reviewOfID *uuid.UUID
	if input.ReviewOf != nil && strings.TrimSpace(*input.ReviewOf) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(*input.ReviewOf))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "复核原动作编号无效。", nil)
			return
		}
		reviewOfID = &parsed
	}

	var resID *uuid.UUID
	var reportState string
	if err := s.Pool.QueryRow(r.Context(), `SELECT resource_id, state FROM reports WHERE id = $1`, rid).Scan(&resID, &reportState); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}

	newState := reportState
	switch input.Action {
	case "assign":
		newState = "investigating"
	case "suspend":
		newState = "restricted"
	case "approve":
		newState = "approved"
	case "request_info":
		newState = "needs_info"
	case "reject":
		newState = "dismissed"
	case "restore":
		newState = "restored"
	case "resolve":
		newState = "closed"
	default:
		httpapi.WriteBadRequest(w, r, "不支持的举报处置动作。", nil)
		return
	}

	if input.Action == "restore" && reviewOfID == nil && p.Role != "super_admin" {
		httpapi.WriteConflict(w, r, "review_required", "恢复处置需双人复核", "非超级管理员执行恢复操作时必须关联原处置动作编号（review_of）完成复核。")
		return
	}

	errSelfReview := errors.New("self_review_forbidden")
	errSystemActionReview := errors.New("system_action_review_super_admin_only")
	errReviewTargetNotFound := errors.New("review_target_not_found")
	errReviewRequired := errors.New("review_required")
	errReviewActionInvalid := errors.New("review_action_invalid")
	var wakeResID uuid.UUID
	var superAdminOverride bool
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 先锁定关联资源（若存在），确保 blocked -> approved 无论走 approve 还是 restore 均严格强制双人复核。
		var curResKind, curResState, curResReview string
		var curResPolicyVer int64
		var resWSID, resCreatedBy uuid.UUID
		hasResource := false
		if resID != nil {
			resErr := pgtx.QueryRow(r.Context(), `
				SELECT workspace_id, created_by, kind, state, review, policy_version FROM resources WHERE id = $1 FOR UPDATE
			`, *resID).Scan(&resWSID, &resCreatedBy, &curResKind, &curResState, &curResReview, &curResPolicyVer)
			if resErr != nil && !errors.Is(resErr, pgx.ErrNoRows) {
				return resErr
			}
			if resErr == nil {
				hasResource = true
			}
		}
		isUnblock := hasResource && curResReview == "blocked" && (input.Action == "restore" || input.Action == "approve")
		if isUnblock && reviewOfID == nil && p.Role != "super_admin" {
			return errReviewRequired
		}

		// 若是双人复核（review_of），合并加锁读取原动作并校验归属同一举报单、原动作未复核且属于封禁/驳回类别。
		var origAgent *uuid.UUID
		if reviewOfID != nil {
			var origReportID *uuid.UUID
			var origAction string
			var origReviewedBy *uuid.UUID
			if err := pgtx.QueryRow(r.Context(), `
				SELECT agent_id, report_id, action, reviewed_by FROM moderation_actions WHERE id = $1 FOR UPDATE
			`, *reviewOfID).Scan(&origAgent, &origReportID, &origAction, &origReviewedBy); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return errReviewTargetNotFound
				}
				return err
			}
			if origReportID == nil || *origReportID != rid {
				return errReviewTargetNotFound
			}
			if origReviewedBy != nil || !isSuspendModerationAction(origAction) {
				return errReviewActionInvalid
			}
			if origAgent == nil {
				if p.Role != "super_admin" {
					return errSystemActionReview
				}
				superAdminOverride = true
			} else if *origAgent == p.StaffID {
				if p.Role != "super_admin" {
					return errSelfReview
				}
				superAdminOverride = true
			}
			revTag, err := pgtx.Exec(r.Context(), `UPDATE moderation_actions SET reviewed_by = $2 WHERE id = $1 AND reviewed_by IS NULL`, *reviewOfID, p.StaffID)
			if err != nil {
				return err
			}
			if revTag.RowsAffected() != 1 {
				return errReviewActionInvalid
			}
		} else if p.Role == "super_admin" && (input.Action == "restore" || input.Action == "approve") {
			superAdminOverride = true
		}

		// 若关联了资源，按动作同步更新 review（恢复/通过仅解除平台封禁，绝不覆盖用户原 paused/expired/password 态 AT-034！）
		if hasResource {
			newResReview := ""
			nextResState := curResState
			effect := ""
			switch input.Action {
			case "suspend":
				newResReview = "blocked"
				effect = "invalidate"
			case "restore", "approve":
				// P1-6 & AT-034：draft 审核通过自动上线为 active 并 upsert；用户原 paused 态绝不改为 active！
				newResReview = "approved"
				nextResState, effect = resolveResourceApproveTransition(curResState)
			}
			if newResReview != "" {
				newPolicyVer := curResPolicyVer + 1
				if _, err := pgtx.Exec(r.Context(), `UPDATE resources SET state = $2, review = $3, policy_version = $4, updated_at = now() WHERE id = $1`, *resID, nextResState, newResReview, newPolicyVer); err != nil {
					return err
				}
				_, _ = pgtx.Exec(r.Context(), `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, $3)
					ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, *resID, newPolicyVer, effect)
				if err := s.emitWebhook(r.Context(), pgtx, resWSID, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(*resID, newPolicyVer), map[string]any{
					"event":          webhooks.EventResourceUpdated,
					"workspace_id":   resWSID.String(),
					"resource_id":    resID.String(),
					"resource_type":  curResKind,
					"status":         nextResState,
					"review":         newResReview,
					"policy_version": newPolicyVer,
				}); err != nil {
					return err
				}
				wakeResID = *resID
				if input.Action == "suspend" {
					s.notifyResourceMail(r.Context(), pgtx, resWSID, resCreatedBy, "restricted",
						fmt.Sprintf("report_res_restricted:%s:%d", resID.String(), newPolicyVer),
						s.appURL("/appeals"),
						map[string]string{"ref": resID.String()[:8], "reason": reason},
					)
				} else if input.Action == "restore" || (input.Action == "approve" && curResReview == "blocked") {
					s.notifyResourceMail(r.Context(), pgtx, resWSID, resCreatedBy, "restored",
						fmt.Sprintf("report_res_restored:%s:%d", resID.String(), newPolicyVer),
						s.workspaceURL(r.Context(), pgtx, resWSID, "/resources"),
						map[string]string{"ref": resID.String()[:8]},
					)
				}
			}
		}

		if _, err := pgtx.Exec(r.Context(), `UPDATE reports SET state = $2, assigned_to = COALESCE(assigned_to, $3), updated_at = now() WHERE id = $1`, rid, newState, p.StaffID); err != nil {
			return err
		}
		objID := rid
		objKind := "report"
		if resID != nil {
			objID = *resID
			objKind = "resource"
		}
		var revBy *uuid.UUID
		var agentID = p.StaffID
		if reviewOfID != nil {
			revBy = &p.StaffID
			if origAgent != nil {
				agentID = *origAgent
			}
		}
		actID := id.NewV7()
		var evRef any = nil
		if input.EvidenceRef != nil {
			evRef = *input.EvidenceRef
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO moderation_actions (id, report_id, object_kind, object_id, action, reason, evidence_ref, agent_id, reviewed_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		`, actID, rid, objKind, objID, input.Action, reason, evRef, agentID, revBy); err != nil {
			return err
		}
		auditFacts := map[string]any{"action": input.Action, "state": newState, "reason": reason}
		if superAdminOverride {
			auditFacts["super_admin_override"] = true
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			ActorKind: "staff", ActorID: &p.StaffID, Event: "staff.report_" + input.Action,
			ObjectKind: "report", ObjectID: &rid, RequestID: reqID,
			Facts: auditFacts,
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errReviewRequired) {
			httpapi.WriteConflict(w, r, "review_required", "解除封禁需双人复核", "非超级管理员解除已封禁资源时必须关联原封禁动作编号（review_of）完成双人复核。")
			return
		}
		if errors.Is(txErr, errReviewActionInvalid) {
			httpapi.WriteConflict(w, r, "review_action_invalid", "复核原动作无效", "复核目标必须是尚未复核过的封禁（suspend）或驳回（reject）动作。")
			return
		}
		if errors.Is(txErr, errReviewTargetNotFound) {
			httpapi.WriteBadRequest(w, r, "复核原动作不存在或不属于当前举报单。", map[string]string{"review_of": "归属无效"})
			return
		}
		if errors.Is(txErr, errSystemActionReview) {
			httpapi.WriteForbidden(w, r, "system_action_review_super_admin_only", "系统自动处置需超管复核", "由系统自动生成的封禁或驳回动作仅允许超级管理员复核解除。")
			return
		}
		if errors.Is(txErr, errSelfReview) {
			httpapi.WriteConflict(w, r, "self_review_forbidden", "禁止自审自复核", "高影响处置必须由另一位有权员工完成复核。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wakeResID != uuid.Nil && s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, wakeResID.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"state": newState, "reason": reportStateZH(newState)})
}

func isSuspendModerationAction(action string) bool {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "suspend", "reject":
		return true
	default:
		return false
	}
}

func (s *Service) appURL(path string) string {
	base := strings.TrimRight(s.Config.AppOrigin, "/")
	if base == "" {
		base = "http://127.0.0.1:5173"
	}
	return base + path
}

func (s *Service) webURL(path string) string {
	base := strings.TrimRight(s.Config.WebOrigin, "/")
	if base == "" {
		base = "http://127.0.0.1:4321"
	}
	return base + path
}

func (s *Service) workspaceURL(ctx context.Context, q messaging.QueryExecer, wid uuid.UUID, suffix string) string {
	var slug string
	_ = q.QueryRow(ctx, `SELECT slug FROM workspaces WHERE id = $1`, wid).Scan(&slug)
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return s.appURL("/account/profile")
	}
	return s.appURL("/w/" + slug + suffix)
}

func (s *Service) notifyResourceMail(ctx context.Context, q messaging.QueryExecer, wid, createdBy uuid.UUID, templateKey, bizKey, actionURL string, vars map[string]string) {
	wsCopy := wid
	req := messaging.MailRequest{
		WorkspaceID: &wsCopy,
		TemplateKey: templateKey,
		BusinessKey: bizKey,
		ActionURL:   actionURL,
		Vars:        vars,
	}
	if createdBy != uuid.Nil {
		if sent, err := messaging.EnqueueUserMail(ctx, q, s.Cipher, createdBy, req); err == nil && sent {
			return
		}
	}
	_, _ = messaging.EnqueueWorkspaceOwnerMail(ctx, q, s.Cipher, wid, req)
}
