package edge

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
)

const (
	challengeTTL     = 15 * time.Minute
	grantMaxDuration = 30 * time.Minute
)

type challengeClaims struct {
	DomainID      string `json:"d"`
	ResourceID    string `json:"r"`
	Slug          string `json:"s"`
	PolicyVersion int64  `json:"pv"`
	Purpose       string `json:"p"` // unlock | claim
	Exp           int64  `json:"e"`
}

func (s *Service) signChallenge(c challengeClaims) (string, error) {
	if c.Exp == 0 {
		c.Exp = time.Now().UTC().Add(challengeTTL).Unix()
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, s.challengeKey)
	mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig, nil
}

func (s *Service) verifyChallenge(token, expectedPurpose string) (challengeClaims, error) {
	var c challengeClaims
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 {
		return c, errors.New("challenge 格式无效")
	}
	mac := hmac.New(sha256.New, s.challengeKey)
	mac.Write([]byte(parts[0]))
	expectedSig := mac.Sum(nil)
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(expectedSig, gotSig) {
		return c, errors.New("challenge 签名无效")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return c, errors.New("challenge 载荷解码失败")
	}
	if err := json.Unmarshal(raw, &c); err != nil {
		return c, errors.New("challenge 载荷无效")
	}
	if c.Purpose != expectedPurpose {
		return c, errors.New("challenge 用途不匹配")
	}
	if time.Now().UTC().Unix() > c.Exp {
		return c, errors.New("challenge 已过期，请刷新页面后重试")
	}
	return c, nil
}

// grantCookieName 生成资源隔离且符合 __Host- 规范的 host-only Cookie 名。
// 生产或启用 Secure 时强制 __Host-lk_g_<digest8>；开发 HTTP 使用 lk_g_<digest8>。
func (s *Service) grantCookieName(resourceID string) string {
	sum := sha256.Sum256([]byte("lk-grant-cookie:" + resourceID))
	suffix := hex.EncodeToString(sum[:4])
	if s.Config.AppEnv == "production" || s.Config.CookieSecure {
		return "__Host-lk_g_" + suffix
	}
	return "lk_g_" + suffix
}

func (s *Service) hasValidGrant(ctx context.Context, r *http.Request, resourceID string, policyVersion int64) (bool, error) {
	cookie, err := r.Cookie(s.grantCookieName(resourceID))
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return false, nil
	}
	resUUID, err := uuid.Parse(resourceID)
	if err != nil {
		return false, nil
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(cookie.Value)))
	var ok bool
	err = s.Pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM access_grants
			WHERE digest = $1
			  AND resource_id = $2
			  AND policy_version = $3
			  AND purpose = 'unlock'
			  AND revoked_at IS NULL
			  AND expires_at > now()
		)
	`, digest, resUUID, policyVersion).Scan(&ok)
	return ok, err
}

func (s *Service) setGrantCookie(w http.ResponseWriter, resourceID, token string, expiresAt time.Time) {
	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     s.grantCookieName(resourceID),
		Value:    token,
		Path:     "/", // __Host- 强制 Path=/ 且绝不设置 Domain（host-only）
		Expires:  expiresAt,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func parseUnlockRequest(r *http.Request) (challenge, pwd string, err error) {
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var body struct {
			Challenge string `json:"challenge"`
			Password  string `json:"password"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4096))
		if err := dec.Decode(&body); err != nil {
			return "", "", err
		}
		return strings.TrimSpace(body.Challenge), body.Password, nil
	}
	if err := r.ParseForm(); err != nil {
		return "", "", err
	}
	return strings.TrimSpace(r.FormValue("challenge")), r.FormValue("password"), nil
}

func parseClaimRequest(r *http.Request) (challenge, claimKey string, err error) {
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var body struct {
			Challenge string `json:"challenge"`
			ClaimKey  string `json:"claim_key"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4096))
		if err := dec.Decode(&body); err != nil {
			return "", "", err
		}
		return strings.TrimSpace(body.Challenge), strings.TrimSpace(body.ClaimKey), nil
	}
	if err := r.ParseForm(); err != nil {
		return "", "", err
	}
	return strings.TrimSpace(r.FormValue("challenge")), strings.TrimSpace(r.FormValue("claim_key")), nil
}

func checkSameHostOrigin(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	if strings.EqualFold(origin, "null") {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || strings.TrimSpace(r.Host) == "" {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

func stripPort(host string) string {
	h := strings.ToLower(strings.TrimSpace(host))
	if idx := strings.LastIndex(h, ":"); idx > 0 && !strings.Contains(h[idx:], "]") {
		h = h[:idx]
	}
	return strings.TrimSuffix(h, ".")
}

// HandleUnlock 处理 POST /_lk/unlock 访问密码解锁。
// 校验通过后签发资源隔离短效授权（host-only、HttpOnly、SameSite=Lax、生产 Secure、≤30 分钟且不越过到期），303 跳回无口令原路径。
func (s *Service) HandleUnlock(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		s.renderStatusPage(w, r, http.StatusMethodNotAllowed, "不支持的请求方式", "请通过访问密码表单提交验证。")
		return
	}
	if !checkSameHostOrigin(r) {
		s.renderStatusPage(w, r, http.StatusForbidden, "请求来源无效", "检测到跨站提交，请刷新访问页面后重试。")
		return
	}
	if err := s.ensurePolicyFresh(r.Context()); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	challengeToken, pwd, err := parseUnlockRequest(r)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "请求参数无效", "无法解析提交的验证信息，请返回原链接重试。")
		return
	}
	claims, err := s.verifyChallenge(challengeToken, "unlock")
	if err != nil {
		s.renderStatusPage(w, r, http.StatusForbidden, "验证页面已过期", "请重新打开原分享链接后再输入访问密码。")
		return
	}

	host := s.resolveRequestHost(r.Host)
	domID, err := uuid.Parse(claims.DomainID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusForbidden, "验证信息无效", "请重新打开原分享链接。")
		return
	}
	resID, err := uuid.Parse(claims.ResourceID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusForbidden, "验证信息无效", "请重新打开原分享链接。")
		return
	}

	// 解锁强制回源主库，严禁信任缓存中的旧密码策略或旧状态
	var domHost, domState, addrStatus, resState, resReview string
	var accessHash *string
	var activeFrom, expiresAt, consumedAt *time.Time
	var maxClicks *int64
	var usedCount, policyVer int64
	err = s.Pool.QueryRow(r.Context(), `
		SELECT d.hostname, d.state, a.status, r.state, r.review, r.access_hash,
		       r.active_from, r.expires_at, r.max_clicks, r.used_count, r.consumed_at, r.policy_version
		FROM addresses a
		JOIN domains d ON d.id = a.domain_id
		JOIN resources r ON r.id = a.resource_id
		JOIN workspaces w ON w.id = r.workspace_id
		WHERE d.id = $1 AND r.id = $2 AND a.slug = $3 AND d.region = $4 AND w.state = 'active'
	`, domID, resID, claims.Slug, s.Config.Region).Scan(
		&domHost, &domState, &addrStatus, &resState, &resReview, &accessHash,
		&activeFrom, &expiresAt, &maxClicks, &usedCount, &consumedAt, &policyVer,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			s.renderStatusPage(w, r, http.StatusNotFound, "链接不存在", "未找到对应的短链或内容。")
			return
		}
		s.renderServiceUnavailable(w, r)
		return
	}
	if !strings.EqualFold(domHost, host) {
		s.renderStatusPage(w, r, http.StatusMisdirectedRequest, "域名不匹配", "验证请求与当前访问域名不一致。")
		return
	}
	if addrStatus == "tombstone" {
		s.renderStatusPage(w, r, http.StatusGone, "链接已失效", "该地址已被停用或更换，不再提供访问。")
		return
	}

	hasPassword := accessHash != nil && strings.TrimSpace(*accessHash) != ""
	now := time.Now().UTC()
	effective := resources.ComputeEffectiveStatus(resources.EffectiveStatusInput{
		DomainState: domState,
		State:       resState,
		Review:      resReview,
		ActiveFrom:  activeFrom,
		ExpiresAt:   expiresAt,
		MaxClicks:   maxClicks,
		UsedCount:   usedCount,
		ConsumedAt:  consumedAt,
		HasPassword: hasPassword,
		Now:         now,
	})
	if effective != "password_required" {
		if effective == "active" {
			redirectPath := "/" + claims.Slug
			if claims.Slug == "" {
				redirectPath = "/"
			}
			setSafeVisitorHeaders(w)
			http.Redirect(w, r, redirectPath, http.StatusSeeOther)
			return
		}
		s.renderEffectiveDenied(w, r, effective)
		return
	}

	if policyVer != claims.PolicyVersion {
		// 策略已变更，重新颁发 challenge 让用户按新口令输入
		newCh, _ := s.signChallenge(challengeClaims{
			DomainID:      domID.String(),
			ResourceID:    resID.String(),
			Slug:          claims.Slug,
			PolicyVersion: policyVer,
			Purpose:       "unlock",
		})
		s.renderPasswordPage(w, r, http.StatusForbidden, newCh, "访问策略已更新，请重新输入当前访问密码。")
		return
	}

	// ENG-P1-01：解锁防暴力破解限流（按 resource_id + ClientIP 摘要，5 分钟最多 10 次）
	unlockIP := httpapi.ClientIP(r)
	if unlockIP == "" {
		unlockIP = r.RemoteAddr
	}
	if s.checkUnlockRateLimited(r.Context(), resID.String(), unlockIP) {
		w.Header().Set("Retry-After", "60")
		s.renderPasswordPage(w, r, http.StatusTooManyRequests, challengeToken, "密码尝试次数过多，请稍后再试。")
		return
	}

	if len(pwd) < 1 || len(pwd) > 128 {
		s.renderPasswordPage(w, r, http.StatusForbidden, challengeToken, "访问密码不正确，请重新输入。")
		return
	}
	matched, verr := password.Verify(pwd, *accessHash)
	if verr != nil || !matched {
		s.renderPasswordPage(w, r, http.StatusForbidden, challengeToken, "访问密码不正确，请重新输入。")
		return
	}
	// 解锁成功清空失败计数
	s.resetUnlockRateLimit(r.Context(), resID.String(), unlockIP)

	// 签发 30 分钟且不超过资源 expires_at 的短效资源隔离授权
	grantExp := now.Add(grantMaxDuration)
	if expiresAt != nil && expiresAt.Before(grantExp) {
		grantExp = *expiresAt
	}
	if !grantExp.After(now) {
		s.renderStatusPage(w, r, http.StatusGone, "链接已过期", "该链接已超过有效访问时间。")
		return
	}

	rawToken := make([]byte, 32)
	if _, err := rand.Read(rawToken); err != nil {
		s.renderStatusPage(w, r, http.StatusInternalServerError, "暂时无法完成验证", "请稍后重试。")
		return
	}
	grantToken := base64.RawURLEncoding.EncodeToString(rawToken)
	grantDigest := crypto.SHA256Bytes([]byte(grantToken))

	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO access_grants (id, resource_id, policy_version, digest, purpose, expires_at)
		VALUES ($1, $2, $3, $4, 'unlock', $5)
	`, id.NewV7(), resID, policyVer, grantDigest, grantExp); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	s.setGrantCookie(w, resID.String(), grantToken, grantExp)
	setSafeVisitorHeaders(w)
	redirectPath := "/" + claims.Slug
	if claims.Slug == "" {
		redirectPath = "/"
	}
	http.Redirect(w, r, redirectPath, http.StatusSeeOther)
}

// HandleClaim 处理 POST /_lk/claim 严格限次访问。
// 在主库事务内锁定 domain -> resource，复核最新状态、域名、时间窗与密码授权，
// 按 access_claims(resource_id, claim_key) 去重，并条件更新 used_count = used_count + 1 WHERE used_count < max_clicks。
func (s *Service) HandleClaim(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		s.renderStatusPage(w, r, http.StatusMethodNotAllowed, "不支持的请求方式", "请通过确认页面点击访问。")
		return
	}
	if !checkSameHostOrigin(r) {
		s.renderStatusPage(w, r, http.StatusForbidden, "请求来源无效", "检测到跨站提交，请刷新访问页面后重试。")
		return
	}
	if err := s.ensurePolicyFresh(r.Context()); err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	challengeToken, claimKeyStr, err := parseClaimRequest(r)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "请求参数无效", "无法解析访问确认信息。")
		return
	}
	claims, err := s.verifyChallenge(challengeToken, "claim")
	if err != nil {
		s.renderStatusPage(w, r, http.StatusForbidden, "确认页面已过期", "请重新打开原分享链接后再确认访问。")
		return
	}
	claimKey, err := uuid.Parse(claimKeyStr)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "访问凭证无效", "请重新打开原分享链接后再确认访问。")
		return
	}
	domID, err := uuid.Parse(claims.DomainID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "访问凭证无效", "请重新打开原分享链接。")
		return
	}
	resID, err := uuid.Parse(claims.ResourceID)
	if err != nil {
		s.renderStatusPage(w, r, http.StatusBadRequest, "访问凭证无效", "请重新打开原分享链接。")
		return
	}

	host := s.resolveRequestHost(r.Host)

	var (
		outcomeStatus int
		outcomeTitle  string
		outcomeDetail string
		redirectURL   string
		redirectCode  int
		dlToken       string
		dlExp         time.Time
		shouldWake    bool
		claimDecision RouteDecision
		claimEntry    RouteEntry
		claimWasNew   bool
	)

	err = tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 严格遵循固定锁序：domain -> resource
		if _, err := pgtx.Exec(r.Context(), `SELECT id FROM domains WHERE id = $1 FOR SHARE`, domID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `SELECT id FROM resources WHERE id = $1 FOR UPDATE`, resID); err != nil {
			return err
		}

		var domHost, domState, addrStatus, resKind, resState, resReview string
		var targetURL *string
		var routingRaw []byte
		var wsID uuid.UUID
		var limitsRaw []byte
		var smartAllowed bool
		var activeFrom, expiresAt, consumedAt *time.Time
		var maxClicks *int64
		var usedCount, policyVer int64
		var hasPassword bool
		qErr := pgtx.QueryRow(r.Context(), `
			SELECT d.hostname, d.state, a.status, r.workspace_id, pv.limits,
			       COALESCE((pv.limits->>'smart')::boolean, false) OR EXISTS (
			           SELECT 1 FROM entitlements ent
			           WHERE ent.workspace_id = w.id
			             AND ent.starts_at <= now()
			             AND (ent.ends_at IS NULL OR ent.ends_at > now())
			             AND COALESCE((ent.benefits->>'smart')::boolean, false)
			       ) AS smart_allowed,
			       r.kind, r.state, r.review, r.target_url, r.routing,
			       r.active_from, r.expires_at, r.max_clicks, r.used_count, r.consumed_at,
			       (r.access_hash IS NOT NULL AND r.access_hash <> ''), r.policy_version
			FROM addresses a
			JOIN domains d ON d.id = a.domain_id
			JOIN resources r ON r.id = a.resource_id
			JOIN workspaces w ON w.id = r.workspace_id
			JOIN plan_versions pv ON pv.id = w.plan_id
			WHERE d.id = $1 AND r.id = $2 AND a.slug = $3 AND d.region = $4 AND w.state = 'active'
		`, domID, resID, claims.Slug, s.Config.Region).Scan(
			&domHost, &domState, &addrStatus, &wsID, &limitsRaw, &smartAllowed,
			&resKind, &resState, &resReview, &targetURL, &routingRaw,
			&activeFrom, &expiresAt, &maxClicks, &usedCount, &consumedAt, &hasPassword, &policyVer,
		)
		if qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusNotFound, "链接不存在", "未找到对应的短链或内容。"
				return nil
			}
			return qErr
		}
		if !strings.EqualFold(domHost, host) {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusMisdirectedRequest, "域名不匹配", "请求与当前访问域名不一致。"
			return nil
		}
		if domState != "active" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusMisdirectedRequest, "域名不可用", "该域名当前未启用或已解绑。"
			return nil
		}
		if addrStatus == "tombstone" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已失效", "该地址已被停用或更换，不再提供访问。"
			return nil
		}
		if resReview == "blocked" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusUnavailableForLegalReasons, "链接已被限制访问", "该链接因违反平台安全或使用规范已被停用。"
			return nil
		}
		if resState == "deleted" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已失效", "该链接已删除。"
			return nil
		}
		if resReview == "pending" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusLocked, "链接正在安全审核中", "该链接尚未通过安全检查，暂时无法访问。"
			return nil
		}
		if resReview == "error" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusServiceUnavailable, "安全审核暂未完成", "该链接当前无法确认安全性，已暂时停止分发。"
			return nil
		}
		if resState == "paused" || resState == "draft" {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已暂停", "该链接已由发布者暂停访问。"
			return nil
		}
		now := time.Now().UTC()
		if activeFrom != nil && now.Before(*activeFrom) {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusNotFound, "链接尚未生效", "该链接尚未到可访问时间，请稍后再试。"
			return nil
		}
		if expiresAt != nil && !now.Before(*expiresAt) {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已过期", "该链接已超过有效访问时间。"
			return nil
		}
		if consumedAt != nil {
			outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已达访问上限", "该链接的可用访问次数已全部消耗。"
			return nil
		}

		// 若设置了访问密码，必须在事务内重新核验最新 policy_version 的短效授权
		exhaustedRetryOnly := false
		if hasPassword {
			ok, gErr := s.hasValidGrantTx(r.Context(), pgtx, r, resID, policyVer)
			if gErr != nil {
				return gErr
			}
			if !ok {
				// 达到 max_clicks 时首次 claim 会立即吊销 unlock 授权；对携带同 policy_version 未过期授权 cookie 的客户端：
				// - 相同 claim_key 允许幂等返回原目标 Location（不重复扣次、不重开访问）
				// - 新 claim_key 返回 410 已达访问上限（不泄露目标）
				// 无 cookie、伪造或改密后的旧 cookie 仍严格返回 403。
				if maxClicks != nil && usedCount >= *maxClicks {
					hadGrant, hgErr := s.hasUnexpiredGrantTx(r.Context(), pgtx, r, resID, policyVer)
					if hgErr != nil {
						return hgErr
					}
					if hadGrant {
						exhaustedRetryOnly = true
					}
				}
				if !exhaustedRetryOnly {
					outcomeStatus, outcomeTitle, outcomeDetail = http.StatusForbidden, "需要访问密码", "访问授权已失效或过期，请重新输入访问密码。"
					return nil
				}
			}
		}

		isFile := resKind == "file"
		if isFile {
			redirectCode = http.StatusSeeOther
			dest := "/" + claims.Slug
			if claims.Slug == "" {
				dest = "/"
			}
			// 检查文件本身仍处于 clean 且未删态
			var fScan string
			var fDel *time.Time
			fErr := pgtx.QueryRow(r.Context(), `
				SELECT f.scan, f.deleted_at
				FROM resources r
				JOIN files f ON f.id = r.file_id AND f.workspace_id = r.workspace_id
				WHERE r.id = $1
			`, resID).Scan(&fScan, &fDel)
			if fErr != nil || fDel != nil || fScan != "clean" {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "文件不可用", "该文件尚未通过安全检查或已失效。"
				return nil
			}
			targetVal := dest
			targetURL = &targetVal
		} else {
			parsedRouting := parseRoutingConfig(routingRaw)
			if targetURL == nil || strings.TrimSpace(*targetURL) == "" {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusNotFound, "链接不可用", "目标地址暂不可用。"
				return nil
			}
			claimEntry = RouteEntry{
				Found:         true,
				ResourceID:    resID.String(),
				WorkspaceID:   wsID.String(),
				DomainID:      domID.String(),
				Kind:          "url",
				State:         resState,
				Review:        resReview,
				TargetURL:     *targetURL,
				Routing:       parsedRouting,
				PolicyVersion: policyVer,
				RetentionDays: parseRetentionDays(limitsRaw),
				SmartAllowed:  smartAllowed,
			}
			// 统一调用 SelectReviewedRoute；使用基于 claim_key 的确定性桶保证幂等重放选择一致（R05）
			claimDecision = s.resolveRouteTarget(r, nil, claimEntry, claimKey.String(), false)
			redirectCode = claimDecision.RedirectCode
			resolved := claimDecision.TargetURL
			targetURL = &resolved
		}

		// 若未设置 max_clicks（例如事务期间分享者刚移除了限次），直接放行跳转
		if maxClicks == nil {
			redirectURL = *targetURL
			return nil
		}

		// 若授权仅因达到 max_clicks 被吊销，只允许既有相同 claim_key 幂等重放，绝不插入新记录
		if exhaustedRetryOnly {
			var claimedPV int64
			err := pgtx.QueryRow(r.Context(), `
				SELECT policy_version FROM access_claims WHERE resource_id = $1 AND claim_key = $2
			`, resID, claimKey).Scan(&claimedPV)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已达访问上限", "该链接的可用访问次数已全部消耗。"
					return nil
				}
				return err
			}
			if claimedPV != policyVer {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "访问凭证已失效", "链接策略已更新，请重新打开原链接。"
				return nil
			}
			redirectURL = *targetURL
			return nil
		}

		// 按 access_claims(resource_id, claim_key) 去重
		tag, err := pgtx.Exec(r.Context(), `
			INSERT INTO access_claims (resource_id, claim_key, policy_version)
			VALUES ($1, $2, $3)
			ON CONFLICT (resource_id, claim_key) DO NOTHING
		`, resID, claimKey, policyVer)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			// 重复 claim_key：检查归属策略版本一致后幂等放行，不重复扣减 used_count
			var claimedPV int64
			if err := pgtx.QueryRow(r.Context(), `
				SELECT policy_version FROM access_claims WHERE resource_id = $1 AND claim_key = $2
			`, resID, claimKey).Scan(&claimedPV); err != nil {
				return err
			}
			if claimedPV != policyVer {
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "访问凭证已失效", "链接策略已更新，请重新打开原链接。"
				return nil
			}
			redirectURL = *targetURL
			return nil
		}

		// 严格条件更新 used_count < max_clicks，确保高并发严格放行 max_clicks 次
		var newUsed int64
		var curMax int64
		err = pgtx.QueryRow(r.Context(), `
			UPDATE resources
			SET used_count = used_count + 1,
			    updated_at = now()
			WHERE id = $1 AND used_count < max_clicks
			RETURNING used_count, max_clicks
		`, resID).Scan(&newUsed, &curMax)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				// 删除本次插入的未成功 claim_key，避免占坑
				_, _ = pgtx.Exec(r.Context(), `DELETE FROM access_claims WHERE resource_id = $1 AND claim_key = $2`, resID, claimKey)
				outcomeStatus, outcomeTitle, outcomeDetail = http.StatusGone, "链接已达访问上限", "该链接的可用访问次数已全部消耗。"
				return nil
			}
			return err
		}

		if isFile {
			// AT-039：签发 5 分钟资源隔离下载会话（不越过expires_at），支持同客户端 Range 续传不重复扣次
			exp := now.Add(downloadGrantDuration)
			if expiresAt != nil && expiresAt.Before(exp) {
				exp = *expiresAt
			}
			rawTok := make([]byte, 32)
			if _, rErr := rand.Read(rawTok); rErr != nil {
				return rErr
			}
			dlToken = base64.RawURLEncoding.EncodeToString(rawTok)
			dlExp = exp
			dlDigest := crypto.SHA256Bytes([]byte(dlToken))
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO access_grants (id, resource_id, policy_version, digest, purpose, expires_at)
				VALUES ($1, $2, $3, $4, 'download', $5)
			`, id.NewV7(), resID, policyVer, dlDigest, exp); err != nil {
				return err
			}
		}

		if newUsed >= curMax {
			// 达到上限立即撤销未用 unlock 授权并清理边缘缓存（保留刚签发的 5 分钟 download 会话）
			_, _ = pgtx.Exec(r.Context(), `
				UPDATE access_grants SET revoked_at = now()
				WHERE resource_id = $1 AND purpose = 'unlock' AND revoked_at IS NULL
			`, resID)
			shouldWake = true
		}
		claimWasNew = true
		redirectURL = *targetURL
		return nil
	})
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	if shouldWake {
		s.invalidateResource(r.Context(), resID.String())
		if s.Redis != nil {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, resID.String()).Err()
		}
	}

	if redirectURL != "" {
		if _, denied := hasPreferenceConsent(r); denied && claimEntry.ResourceID != "" {
			s.clearStickyBucket(w, claimEntry.ResourceID)
			s.clearConversionCookie(w)
		}
		if dlToken != "" {
			s.setDownloadCookie(w, resID.String(), dlToken, dlExp)
		} else if claimWasNew {
			// 严限次 URL 领取成功后记录一次 click（文件则在 serveFileResource 实际传输后记录）
			isBot := isPreviewBotUA(r.UserAgent())
			s.emitRoutingAnalyticsEvent(r, claimEntry, "click", uint16(redirectCode), "ok_redirect", isBot, 0, claimDecision.Variant, claimDecision.Kind, claimDecision.RuleVersion)
			if !isBot {
				s.recordConversionClickIfConsented(r, w, claimEntry, claimDecision, isBot)
			}
			// 若首次领取且具备偏好同意，同步写入黏性 Cookie
			if claimDecision.ConsentGranted && claimDecision.Bucket != nil &&
				claimEntry.Routing.ABTesting != nil && claimEntry.Routing.ABTesting.Enabled &&
				claimEntry.Routing.ABTesting.StickyCookie != nil && *claimEntry.Routing.ABTesting.StickyCookie {
				s.writeStickyBucket(w, claimEntry.ResourceID, claimEntry.PolicyVersion, claimEntry.Routing.RuleVersion, *claimDecision.Bucket)
			}
		}
		setSafeVisitorHeaders(w)
		w.Header().Set("Location", redirectURL)
		w.WriteHeader(redirectCode)
		return
	}
	s.renderStatusPage(w, r, outcomeStatus, outcomeTitle, outcomeDetail)
}

func (s *Service) hasValidGrantTx(ctx context.Context, pgtx pgx.Tx, r *http.Request, resUUID uuid.UUID, policyVersion int64) (bool, error) {
	cookie, err := r.Cookie(s.grantCookieName(resUUID.String()))
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return false, nil
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(cookie.Value)))
	var ok bool
	err = pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM access_grants
			WHERE digest = $1
			  AND resource_id = $2
			  AND policy_version = $3
			  AND purpose = 'unlock'
			  AND revoked_at IS NULL
			  AND expires_at > now()
		)
	`, digest, resUUID, policyVersion).Scan(&ok)
	return ok, err
}

func (s *Service) hasUnexpiredGrantTx(ctx context.Context, pgtx pgx.Tx, r *http.Request, resUUID uuid.UUID, policyVersion int64) (bool, error) {
	cookie, err := r.Cookie(s.grantCookieName(resUUID.String()))
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return false, nil
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(cookie.Value)))
	var ok bool
	err = pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM access_grants
			WHERE digest = $1
			  AND resource_id = $2
			  AND policy_version = $3
			  AND purpose = 'unlock'
			  AND expires_at > now()
		)
	`, digest, resUUID, policyVersion).Scan(&ok)
	return ok, err
}

func (s *Service) unlockRateLimitKey(resID, remoteAddr string) string {
	ip := stripPort(remoteAddr)
	sum := sha256.Sum256([]byte("lk-unlock-rl:" + resID + ":" + ip))
	return "lk:rl:unlock:" + hex.EncodeToString(sum[:8])
}

type localRLBucket struct {
	count   int64
	resetAt time.Time
}

var (
	localUnlockRLMu sync.Mutex
	localUnlockRL   = make(map[string]localRLBucket)
)

const maxLocalUnlockRLKeys = 10000

func checkLocalUnlockRateLimited(key string) bool {
	now := time.Now().UTC()
	localUnlockRLMu.Lock()
	defer localUnlockRLMu.Unlock()
	if len(localUnlockRL) >= maxLocalUnlockRLKeys {
		for k, b := range localUnlockRL {
			if !now.Before(b.resetAt) {
				delete(localUnlockRL, k)
			}
		}
		if len(localUnlockRL) >= maxLocalUnlockRLKeys {
			for k := range localUnlockRL {
				delete(localUnlockRL, k)
				if len(localUnlockRL) < maxLocalUnlockRLKeys/2 {
					break
				}
			}
		}
	}
	b, ok := localUnlockRL[key]
	if !ok || !now.Before(b.resetAt) {
		localUnlockRL[key] = localRLBucket{count: 1, resetAt: now.Add(5 * time.Minute)}
		return false
	}
	b.count++
	localUnlockRL[key] = b
	return b.count > 10
}

func resetLocalUnlockRateLimit(key string) {
	localUnlockRLMu.Lock()
	delete(localUnlockRL, key)
	localUnlockRLMu.Unlock()
}

func (s *Service) checkUnlockRateLimited(ctx context.Context, resID, remoteAddr string) bool {
	key := s.unlockRateLimitKey(resID, remoteAddr)
	if s.Redis != nil {
		count, err := s.Redis.Incr(ctx, key).Result()
		if err == nil {
			if count == 1 {
				_ = s.Redis.Expire(ctx, key, 5*time.Minute).Err()
			}
			return count > 10
		}
	}
	// Redis 不可用或报错时启用本地进程兜底限流，防暴力破解退化为无防护
	return checkLocalUnlockRateLimited(key)
}

func (s *Service) resetUnlockRateLimit(ctx context.Context, resID, remoteAddr string) {
	key := s.unlockRateLimitKey(resID, remoteAddr)
	if s.Redis != nil {
		_ = s.Redis.Del(ctx, key).Err()
	}
	resetLocalUnlockRateLimit(key)
}

func (s *Service) emitEffectiveDeniedStatus(r *http.Request, entry RouteEntry, effective string, isBot bool) {
	switch effective {
	case "paused":
		s.emitStatusEvent(r, entry, http.StatusGone, "paused", isBot)
	case "blocked":
		s.emitStatusEvent(r, entry, http.StatusUnavailableForLegalReasons, "blocked", isBot)
	case "scheduled":
		s.emitStatusEvent(r, entry, http.StatusNotFound, "scheduled", isBot)
	case "expired":
		s.emitStatusEvent(r, entry, http.StatusGone, "expired", isBot)
	case "exhausted":
		s.emitStatusEvent(r, entry, http.StatusGone, "exhausted", isBot)
	case "deleted":
		s.emitStatusEvent(r, entry, http.StatusGone, "deleted", isBot)
	case "pending_review":
		s.emitStatusEvent(r, entry, http.StatusLocked, "pending_review", isBot)
	case "review_error":
		s.emitStatusEvent(r, entry, http.StatusServiceUnavailable, "review_error", isBot)
	default:
		s.emitStatusEvent(r, entry, http.StatusNotFound, "not_found", isBot)
	}
}

func (s *Service) renderEffectiveDenied(w http.ResponseWriter, r *http.Request, effective string) {
	switch effective {
	case "pending_review":
		s.renderStatusPage(w, r, http.StatusLocked, "链接正在安全审核中", "该链接尚未通过安全检查，暂时无法访问，请稍后再试。")
	case "review_error":
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "安全审核暂未完成", "该链接当前无法确认安全性，已暂时停止分发。")
	case "paused":
		s.renderStatusPage(w, r, http.StatusGone, "链接已暂停", "该链接已由发布者暂停访问。")
	case "blocked":
		s.renderStatusPage(w, r, http.StatusUnavailableForLegalReasons, "链接已被限制访问", "该链接因违反平台安全或使用规范已被停用。")
	case "deleted":
		s.renderStatusPage(w, r, http.StatusGone, "链接已失效", "该链接已被删除。")
	case "scheduled":
		s.renderStatusPage(w, r, http.StatusNotFound, "链接尚未生效", "该链接尚未到可访问时间，请稍后再试。")
	case "expired":
		s.renderStatusPage(w, r, http.StatusGone, "链接已过期", "该链接已超过有效访问时间。")
	case "exhausted":
		s.renderStatusPage(w, r, http.StatusGone, "链接已达访问上限", "该链接的可用访问次数已全部消耗。")
	case "domain_unavailable":
		s.renderStatusPage(w, r, http.StatusMisdirectedRequest, "域名不可用", "该域名当前未启用或已解绑，无法访问。")
	default:
		s.renderStatusPage(w, r, http.StatusNotFound, "链接不可用", "该链接当前无法访问。")
	}
}
