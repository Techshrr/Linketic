package edge

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/resources"
)

const (
	preferenceConsentCookieName       = "lk_pref_consent"
	preferenceConsentSecureCookieName = "__Host-lk_pref_consent"
	conversionCookieName              = "lk_cid"
	conversionSecureCookieName        = "__Host-lk_cid"
	stickyCookieMaxAgeSeconds         = 30 * 24 * 3600
	smartToggleCacheTTL               = 1 * time.Second
)

// RouteDecision 表示单次访客请求的路由选择结果（绝不跨访客缓存）。
type RouteDecision struct {
	TargetURL        string
	Kind             string // device | geo | ab | default
	Variant          string
	GeoIndex         int
	RuleVersion      uint64
	RedirectCode     int
	Bucket           *int
	UsedSmartRouting bool
	ConsentGranted   bool
}

// ToPayload 将边缘路由配置转换为 resources.RoutingRulesPayload 以统一复用 SelectReviewedRoute。
func (rc RoutingConfig) ToPayload() resources.RoutingRulesPayload {
	var st *int
	if rc.HTTPStatus != 0 {
		v := rc.HTTPStatus
		st = &v
	}
	var fb *string
	if rc.ExpirationFallbackURL != "" {
		v := rc.ExpirationFallbackURL
		fb = &v
	}
	var smart *bool
	if rc.SmartEnabled {
		v := true
		smart = &v
	}
	var aw *int
	if rc.AttributionWindowDays > 0 {
		v := rc.AttributionWindowDays
		aw = &v
	}
	return resources.RoutingRulesPayload{
		HTTPStatus:            st,
		ExpirationFallbackURL: fb,
		UTM:                   rc.UTM,
		PassthroughKeys:       rc.PassthroughKeys,
		MobileDeepLinks:       rc.MobileDeepLinks,
		GeoTargets:            rc.GeoTargets,
		ABTesting:             rc.ABTesting,
		SmartEnabled:          smart,
		RuleVersion:           rc.RuleVersion,
		AttributionWindowDays: aw,
	}
}

// detectRoutingDevice 从 UA 粗粒度提取路由设备标识（R02）。
// 铁律：仅返回 ios / android / desktop；tablet、iPad、空 UA 或未知设备一律返回 ""，
// 绝不把未知设备静默归类为 desktop！设备标识仅用于分流，原始 UA 绝不入库。
func detectRoutingDevice(ua string) string {
	lower := strings.ToLower(strings.TrimSpace(ua))
	if lower == "" {
		return ""
	}
	// 先排除平板与预览机器人，避免把 iPad/Android 平板误归为手机或桌面
	if strings.Contains(lower, "ipad") || strings.Contains(lower, "tablet") || strings.Contains(lower, "playbook") || strings.Contains(lower, "silk") {
		return ""
	}
	if strings.Contains(lower, "iphone") || strings.Contains(lower, "ipod") {
		return "ios"
	}
	if strings.Contains(lower, "android") {
		if strings.Contains(lower, "mobile") {
			return "android"
		}
		// 无 mobile 标记的 Android 多为平板，未知归属返回空串跳过设备规则
		return ""
	}
	if strings.Contains(lower, "windows nt") ||
		strings.Contains(lower, "macintosh") ||
		strings.Contains(lower, "mac os x") ||
		strings.Contains(lower, "x11") ||
		strings.Contains(lower, "cros") ||
		strings.Contains(lower, "linux") {
		return "desktop"
	}
	return ""
}

// resolveRoutingGeo 从可信代理头或纯内存 CIDR 表解析国家与可选地区（R03）。
func resolveRoutingGeo(r *http.Request) (country, region string) {
	ip := httpapi.ClientIP(r)
	geo := analytics.ResolveGeoFromRequest(r, ip)
	country = strings.ToUpper(strings.TrimSpace(geo.Country))
	if country == "UNKNOWN" || country == "LOCAL" {
		country = ""
	}
	region = strings.TrimSpace(geo.Region)
	if strings.EqualFold(region, "unknown") || region == "本地" {
		region = ""
	}
	return country, region
}

// hasPreferenceConsent 判定访客是否显式授予了偏好/追踪同意许可（R04 / R09）。
func hasPreferenceConsent(r *http.Request) (granted bool, explicitlyDenied bool) {
	if r == nil {
		return false, false
	}
	for _, name := range []string{preferenceConsentSecureCookieName, preferenceConsentCookieName} {
		c, err := r.Cookie(name)
		if err != nil {
			continue
		}
		v := strings.ToLower(strings.TrimSpace(c.Value))
		switch v {
		case "1", "true", "granted", "yes", "allow":
			return true, false
		case "0", "false", "denied", "no", "withdrawn", "revoke":
			return false, true
		}
	}
	return false, false
}

func (s *Service) stickyCookieName(resourceID string) string {
	sum := sha256.Sum256([]byte("lk-ab-sticky:" + resourceID))
	suffix := hex.EncodeToString(sum[:4])
	if s.Config.AppEnv == "production" || s.Config.CookieSecure {
		return "__Host-lk_ab_" + suffix
	}
	return "lk_ab_" + suffix
}

func (s *Service) conversionCookieName() string {
	if s.Config.AppEnv == "production" || s.Config.CookieSecure {
		return conversionSecureCookieName
	}
	return conversionCookieName
}

func (s *Service) readStickyBucket(r *http.Request, resourceID string, policyVersion, ruleVersion int64) (int, bool) {
	c, err := r.Cookie(s.stickyCookieName(resourceID))
	if err != nil || strings.TrimSpace(c.Value) == "" {
		return 0, false
	}
	parts := strings.Split(strings.TrimSpace(c.Value), ".")
	if len(parts) != 3 {
		return 0, false
	}
	if parts[0] != "v"+strconv.FormatInt(policyVersion, 10) || parts[1] != "r"+strconv.FormatInt(ruleVersion, 10) {
		return 0, false
	}
	b, err := strconv.Atoi(parts[2])
	if err != nil || b < 0 || b >= 100 {
		return 0, false
	}
	return b, true
}

func (s *Service) writeStickyBucket(w http.ResponseWriter, resourceID string, policyVersion, ruleVersion int64, bucket int) {
	if w == nil || bucket < 0 || bucket >= 100 {
		return
	}
	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	val := "v" + strconv.FormatInt(policyVersion, 10) + ".r" + strconv.FormatInt(ruleVersion, 10) + "." + strconv.Itoa(bucket)
	http.SetCookie(w, &http.Cookie{
		Name:     s.stickyCookieName(resourceID),
		Value:    val,
		Path:     "/", // host-only，兼容 __Host- 规范
		MaxAge:   stickyCookieMaxAgeSeconds,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) clearStickyBucket(w http.ResponseWriter, resourceID string) {
	if w == nil {
		return
	}
	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	http.SetCookie(w, &http.Cookie{
		Name:     s.stickyCookieName(resourceID),
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) clearConversionCookie(w http.ResponseWriter) {
	if w == nil {
		return
	}
	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	http.SetCookie(w, &http.Cookie{
		Name:     s.conversionCookieName(),
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// drawUniformBucket 使用 crypto/rand 在 [0, 99] 上均匀采样。
func drawUniformBucket() int {
	n, err := rand.Int(rand.Reader, big.NewInt(100))
	if err != nil {
		// 极罕见熵源错误退回确定性零风险分支
		return 0
	}
	return int(n.Int64())
}

// deterministicClaimBucket 基于 HMAC 计算限次 claim_key 的稳定分流桶，确保幂等重放选择完全一致（R05）。
func deterministicClaimBucket(key []byte, resourceID string, policyVersion, ruleVersion int64, claimKey string) int {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("lk-claim-bucket:"))
	mac.Write([]byte(resourceID))
	mac.Write([]byte(":"))
	mac.Write([]byte(strconv.FormatInt(policyVersion, 10)))
	mac.Write([]byte(":"))
	mac.Write([]byte(strconv.FormatInt(ruleVersion, 10)))
	mac.Write([]byte(":"))
	mac.Write([]byte(strings.TrimSpace(claimKey)))
	sum := mac.Sum(nil)
	return int(binary.BigEndian.Uint64(sum[:8]) % 100)
}

// isSmartRoutingEnabled 联合判定环境变量总开关与 DB system_settings('storage').enable_smart_routing（短 TTL 缓存）。
// 环境变量为硬上限：若 Config.EnableSmartRouting=false，则后台 DB 开关不能越权打开。
func (s *Service) isSmartRoutingEnabled(ctx context.Context) bool {
	if !s.Config.EnableSmartRouting {
		return false
	}
	now := time.Now().UTC()
	s.smartToggleMu.RLock()
	if now.Before(s.smartToggleExpires) {
		val := s.smartToggleCached
		s.smartToggleMu.RUnlock()
		return val
	}
	s.smartToggleMu.RUnlock()

	enabled := true
	if s.Pool != nil {
		qCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		var raw []byte
		err := s.Pool.QueryRow(qCtx, `SELECT value FROM system_settings WHERE key = 'storage'`).Scan(&raw)
		cancel()
		if err == nil && len(raw) > 0 {
			var doc struct {
				EnableSmartRouting *bool `json:"enable_smart_routing"`
			}
			if json.Unmarshal(raw, &doc) == nil && doc.EnableSmartRouting != nil {
				enabled = *doc.EnableSmartRouting
			}
		}
	}
	s.smartToggleMu.Lock()
	s.smartToggleCached = enabled
	s.smartToggleExpires = now.Add(smartToggleCacheTTL)
	s.smartToggleMu.Unlock()
	return enabled
}

// resetSmartToggleCache 仅供测试切换系统设置后立即刷新本地开关缓存。
func (s *Service) resetSmartToggleCache() {
	s.smartToggleMu.Lock()
	s.smartToggleExpires = time.Time{}
	s.smartToggleMu.Unlock()
}

// resolveRouteTarget 是边缘分发（普通 GET、限次领取 claim、密码解锁后重入 GET）的统一选路入口。
// 严格遵循：设备优先 -> 地域首条 -> A/B -> 默认；仅在已审核、开关开启、套餐有权益且显式 smart_enabled=true 时分流。
func (s *Service) resolveRouteTarget(
	r *http.Request,
	w http.ResponseWriter,
	entry RouteEntry,
	claimKey string,
	allowCookieWrite bool,
) RouteDecision {
	redirectCode := entry.Routing.HTTPStatus
	if redirectCode != http.StatusTemporaryRedirect {
		redirectCode = http.StatusFound
	}
	consentGranted, explicitlyDenied := hasPreferenceConsent(r)
	if allowCookieWrite && explicitlyDenied {
		s.clearStickyBucket(w, entry.ResourceID)
		s.clearConversionCookie(w)
	}

	// 双重安全保护：审核未通过、未启用或无权益一律回落默认地址 + 仅显式 UTM 合并（绝不透传访客 query）
	if entry.Review != "approved" || entry.State != "active" ||
		!entry.Routing.SmartEnabled || !entry.SmartAllowed || !s.isSmartRoutingEnabled(r.Context()) {
		if allowCookieWrite {
			// 策略关闭/降级时清理可能残留的旧黏性 Cookie
			if _, hasOldErr := r.Cookie(s.stickyCookieName(entry.ResourceID)); hasOldErr == nil {
				s.clearStickyBucket(w, entry.ResourceID)
			}
		}
		return RouteDecision{
			TargetURL:        resources.MergeUTM(entry.TargetURL, entry.Routing.UTM),
			Kind:             "default",
			GeoIndex:         -1,
			RuleVersion:      0,
			RedirectCode:     redirectCode,
			UsedSmartRouting: false,
			ConsentGranted:   consentGranted,
		}
	}

	payload := entry.Routing.ToPayload()
	device := detectRoutingDevice(r.UserAgent())
	country, region := resolveRoutingGeo(r)

	var bucketPtr *int
	stickyEnabled := payload.ABTesting != nil && payload.ABTesting.Enabled &&
		payload.ABTesting.StickyCookie != nil && *payload.ABTesting.StickyCookie

	if payload.ABTesting != nil && payload.ABTesting.Enabled {
		var b int
		var fromSticky bool
		if consentGranted && stickyEnabled {
			if existing, ok := s.readStickyBucket(r, entry.ResourceID, entry.PolicyVersion, entry.Routing.RuleVersion); ok {
				b = existing
				fromSticky = true
			}
		}
		if !fromSticky {
			if claimKey != "" {
				b = deterministicClaimBucket(s.challengeKey, entry.ResourceID, entry.PolicyVersion, entry.Routing.RuleVersion, claimKey)
			} else {
				b = drawUniformBucket()
			}
		}
		bucketPtr = &b
		// 仅在有偏好同意许可且规则开启黏性时写入 host-only 黏性 Cookie
		if allowCookieWrite && consentGranted && stickyEnabled && !fromSticky {
			s.writeStickyBucket(w, entry.ResourceID, entry.PolicyVersion, entry.Routing.RuleVersion, b)
		} else if allowCookieWrite && (!consentGranted || !stickyEnabled) {
			if _, hasOldErr := r.Cookie(s.stickyCookieName(entry.ResourceID)); hasOldErr == nil {
				s.clearStickyBucket(w, entry.ResourceID)
			}
		}
	}

	sel, err := resources.SelectReviewedRoute(entry.TargetURL, payload, resources.RouteContext{
		Device:  device,
		Country: country,
		Region:  region,
		Bucket:  bucketPtr,
	})
	if err != nil {
		// 规则异常 fail-safe 回落默认地址（仍不透传访客敏感参数）
		return RouteDecision{
			TargetURL:        resources.MergeUTM(entry.TargetURL, entry.Routing.UTM),
			Kind:             "default",
			GeoIndex:         -1,
			RuleVersion:      0,
			RedirectCode:     redirectCode,
			UsedSmartRouting: false,
			ConsentGranted:   consentGranted,
		}
	}

	var incoming url.Values
	if r != nil && r.URL != nil {
		incoming = r.URL.Query()
	}
	finalTarget := resources.MergeUTMAndPassthrough(sel.Target, entry.Routing.UTM, incoming, entry.Routing.PassthroughKeys)
	var rv uint64
	if entry.Routing.RuleVersion > 0 {
		rv = uint64(entry.Routing.RuleVersion)
	}
	return RouteDecision{
		TargetURL:        finalTarget,
		Kind:             sel.Kind,
		Variant:          sel.Variant,
		GeoIndex:         sel.GeoIndex,
		RuleVersion:      rv,
		RedirectCode:     redirectCode,
		Bucket:           bucketPtr,
		UsedSmartRouting: true,
		ConsentGranted:   consentGranted,
	}
}

func (s *Service) conversionHMACKey() []byte {
	for _, secret := range []string{s.Config.SessionSecret, s.Config.FieldEncryptionKey} {
		if strings.TrimSpace(secret) != "" {
			sum := sha256.Sum256([]byte("lk-conv-hmac:" + strings.TrimSpace(secret)))
			return sum[:]
		}
	}
	return s.challengeKey
}

// recordConversionClickIfConsented 仅在访客具备偏好同意许可时记录归因点击并签发 host-only 归因 Cookie（R09）。
// 若数据库写入失败，绝不阻塞或影响正常短链跳转。
func (s *Service) recordConversionClickIfConsented(r *http.Request, w http.ResponseWriter, entry RouteEntry, dec RouteDecision, isBot bool) string {
	if isBot || !dec.ConsentGranted || s.Pool == nil || entry.WorkspaceID == "" || entry.ResourceID == "" {
		return ""
	}
	wsID, err1 := uuid.Parse(entry.WorkspaceID)
	resID, err2 := uuid.Parse(entry.ResourceID)
	if err1 != nil || err2 != nil {
		return ""
	}
	var domID *uuid.UUID
	if parsed, err := uuid.Parse(entry.DomainID); err == nil {
		domID = &parsed
	}
	winDays := entry.Routing.AttributionWindowDays
	if winDays < 1 || winDays > resources.MaxAttributionWindowDays {
		winDays = resources.DefaultAttributionWindowDays
	}

	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return ""
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	digest := resources.ComputeConversionTokenDigest(s.conversionHMACKey(), token)
	clickID := id.NewV7()
	now := time.Now().UTC()
	exp := now.Add(time.Duration(winDays) * 24 * time.Hour)

	qCtx, cancel := context.WithTimeout(r.Context(), 300*time.Millisecond)
	defer cancel()
	if _, err := s.Pool.Exec(qCtx, `
		INSERT INTO conversion_clicks (
			id, workspace_id, resource_id, domain_id, token_digest,
			route_kind, variant, rule_version, attribution_window_days, clicked_at, expires_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
	`, clickID, wsID, resID, domID, digest, dec.Kind, dec.Variant, int64(dec.RuleVersion), winDays, now, exp); err != nil {
		return ""
	}

	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	http.SetCookie(w, &http.Cookie{
		Name:     s.conversionCookieName(),
		Value:    token,
		Path:     "/",
		Expires:  exp,
		MaxAge:   winDays * 24 * 3600,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
	return clickID.String()
}

// invalidateWorkspace 定向失效指定工作空间在 L1/L2 中缓存的全部路由快照（用于套餐降级/权益变更/空间挂起）。
func (s *Service) invalidateWorkspace(ctx context.Context, wsID string) {
	s.mu.Lock()
	keys := s.wsToKeys[wsID]
	delete(s.wsToKeys, wsID)
	for k := range keys {
		delete(s.l1, k)
	}
	s.mu.Unlock()

	if s.Redis != nil {
		for k := range keys {
			_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
		}
	}
	// 同时查询该空间所有绑定资源地址，确保未记录在 wsToKeys 中的 L2 键也同步清除
	if parsed, err := uuid.Parse(wsID); err == nil && s.Pool != nil {
		rows, err := s.Pool.Query(ctx, `
			SELECT d.hostname, a.slug
			FROM addresses a
			JOIN domains d ON d.id = a.domain_id
			WHERE a.workspace_id = $1
		`, parsed)
		if err == nil {
			defer rows.Close()
			var dbKeys []string
			for rows.Next() {
				var h, sl string
				if rows.Scan(&h, &sl) == nil {
					dbKeys = append(dbKeys, strings.ToLower(h)+"/"+strings.ToLower(sl))
				}
			}
			if len(dbKeys) > 0 {
				s.mu.Lock()
				for _, k := range dbKeys {
					delete(s.l1, k)
				}
				s.mu.Unlock()
				if s.Redis != nil {
					for _, k := range dbKeys {
						_ = s.Redis.Del(ctx, redisKeyPrefix+k).Err()
					}
				}
			}
		}
	}
}
