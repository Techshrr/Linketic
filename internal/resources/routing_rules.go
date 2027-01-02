package resources

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
)

const (
	// DefaultAttributionWindowDays 是默认转化归因窗口天数（R09）。
	DefaultAttributionWindowDays = 30
	// MaxAttributionWindowDays 是最大允许配置的转化归因窗口天数。
	MaxAttributionWindowDays = 365
	// MaxPassthroughKeys 是单条短链允许白名单透传的查询键数量上限。
	MaxPassthroughKeys = 20
)

var safeQueryKeyPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`)

// sensitiveQuerySubstrings 覆盖 R07 明确禁止透传的所有敏感查询参数关键字。
var sensitiveQueryExactOrParts = map[string]bool{
	"token":         true,
	"accesstoken":   true,
	"refreshtoken":  true,
	"idtoken":       true,
	"password":      true,
	"passwd":        true,
	"pwd":           true,
	"secret":        true,
	"session":       true,
	"sessionid":     true,
	"sess":          true,
	"sid":           true,
	"cookie":        true,
	"cookies":       true,
	"key":           true,
	"apikey":        true,
	"accesskey":     true,
	"secretkey":     true,
	"privatekey":    true,
	"code":          true,
	"auth":          true,
	"authorization": true,
	"bearer":        true,
	"jwt":           true,
	"csrf":          true,
	"xsrf":          true,
	"sig":           true,
	"signature":     true,
	"hmac":          true,
	"nonce":         true,
	"state":         true,
	"credential":    true,
	"credentials":   true,
	"email":         true,
	"phone":         true,
	"mobile":        true,
	"otp":           true,
	"totp":          true,
	"pin":           true,
	"ssn":           true,
}

var sensitiveQuerySubstrings = []string{
	"token", "password", "passwd", "secret", "session", "cookie",
	"apikey", "accesskey", "privatekey", "signature", "authorization",
	"credential", "bearer", "csrf", "xsrf",
}

// IsSensitiveQueryKey 判断查询参数键是否属于敏感或受保护参数（R07 防泄露）。
func IsSensitiveQueryKey(raw string) bool {
	k := strings.ToLower(strings.TrimSpace(raw))
	if k == "" {
		return true
	}
	compact := strings.ReplaceAll(strings.ReplaceAll(k, "_", ""), "-", "")
	if sensitiveQueryExactOrParts[k] || sensitiveQueryExactOrParts[compact] {
		return true
	}
	// 按下划线/连字符分词后检查敏感词元（如 user_token、reset_code、url_sig、auth_id、api_key）
	parts := strings.FieldsFunc(k, func(r rune) bool {
		return r == '_' || r == '-'
	})
	for _, p := range parts {
		if sensitiveQueryExactOrParts[p] {
			return true
		}
	}
	for _, sub := range sensitiveQuerySubstrings {
		if strings.Contains(compact, sub) {
			return true
		}
	}
	return false
}

// ValidatePassthroughKeys 严格校验并去重 passthrough_keys 白名单（默认不透传）。
func ValidatePassthroughKeys(keys []string) ([]string, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	if len(keys) > MaxPassthroughKeys {
		return nil, errors.New("passthrough_keys 数量不能超过 20")
	}
	seen := make(map[string]bool, len(keys))
	out := make([]string, 0, len(keys))
	for _, raw := range keys {
		kk := strings.TrimSpace(raw)
		if kk == "" || len([]rune(kk)) > 48 {
			return nil, errors.New("passthrough_keys 单项需在 1–48 个字符之间")
		}
		if !safeQueryKeyPattern.MatchString(kk) {
			return nil, errors.New("passthrough_keys 仅允许字母、数字、下划线或连字符，且须以字母或数字开头")
		}
		if IsSensitiveQueryKey(kk) {
			return nil, errors.New("passthrough_keys 不允许包含敏感参数键：" + kk)
		}
		lower := strings.ToLower(kk)
		if seen[lower] {
			continue
		}
		seen[lower] = true
		out = append(out, kk)
	}
	return out, nil
}

// HasAdvancedRoutingRules 判断路由规则对象是否包含任何需要智能分流开关与套餐权益的高级字段。
func HasAdvancedRoutingRules(cfg RoutingRulesPayload) bool {
	if cfg.SmartEnabled != nil && *cfg.SmartEnabled {
		return true
	}
	if cfg.MobileDeepLinks != nil {
		if (cfg.MobileDeepLinks.IOS != nil && strings.TrimSpace(*cfg.MobileDeepLinks.IOS) != "") ||
			(cfg.MobileDeepLinks.Android != nil && strings.TrimSpace(*cfg.MobileDeepLinks.Android) != "") ||
			(cfg.MobileDeepLinks.Desktop != nil && strings.TrimSpace(*cfg.MobileDeepLinks.Desktop) != "") {
			return true
		}
	}
	if len(cfg.GeoTargets) > 0 {
		return true
	}
	if cfg.ABTesting != nil && cfg.ABTesting.Enabled {
		return true
	}
	if len(cfg.PassthroughKeys) > 0 {
		return true
	}
	return false
}

func parseRoutingPayloadSafe(raw json.RawMessage) RoutingRulesPayload {
	if len(raw) == 0 {
		return RoutingRulesPayload{}
	}
	var cfg RoutingRulesPayload
	_ = json.Unmarshal(raw, &cfg)
	return cfg
}

// advancedRoutingSignature 将会影响分流结果的字段序列化为规范 JSON，用于判断规则是否实质变化。
func advancedRoutingSignature(cfg RoutingRulesPayload) string {
	type sigObj struct {
		SmartEnabled    bool              `json:"smart_enabled"`
		PassthroughKeys []string          `json:"passthrough_keys,omitempty"`
		MobileDeepLinks *RoutingDevices   `json:"mobile_deep_links,omitempty"`
		GeoTargets      []RoutingGeo      `json:"geo_targets,omitempty"`
		ABTesting       *RoutingABTesting `json:"ab_testing,omitempty"`
	}
	enabled := cfg.SmartEnabled != nil && *cfg.SmartEnabled
	b, _ := json.Marshal(sigObj{
		SmartEnabled:    enabled,
		PassthroughKeys: cfg.PassthroughKeys,
		MobileDeepLinks: cfg.MobileDeepLinks,
		GeoTargets:      cfg.GeoTargets,
		ABTesting:       cfg.ABTesting,
	})
	return string(b)
}

func isSmartRoutingEnvEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("ENABLE_SMART_ROUTING")))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

// SetEnableSmartRouting 显式设置资源服务的智能分流环境总开关。
func (s *Service) SetEnableSmartRouting(enabled bool) {
	s.smartRoutingConfigured = true
	s.EnableSmartRouting = enabled
}

// SetConversionHMACKey 设置转化归因令牌 HMAC 签名密钥（严禁硬编码，未配置时回退环境密钥派生）。
func (s *Service) SetConversionHMACKey(secret string) {
	if strings.TrimSpace(secret) != "" {
		sum := sha256.Sum256([]byte("lk-conv-hmac:" + strings.TrimSpace(secret)))
		s.ConversionHMACKey = sum[:]
	}
}

func (s *Service) conversionHMACKey() []byte {
	if len(s.ConversionHMACKey) > 0 {
		return s.ConversionHMACKey
	}
	// 与 edge.Service 使用同一环境变量派生约定，确保跨进程令牌校验一致
	for _, envName := range []string{"SESSION_SECRET", "FIELD_ENCRYPTION_KEY"} {
		if v := strings.TrimSpace(os.Getenv(envName)); v != "" {
			sum := sha256.Sum256([]byte("lk-conv-hmac:" + v))
			return sum[:]
		}
	}
	return nil
}

// ComputeConversionTokenDigest 计算归因令牌的 HMAC-SHA256 摘要（仅存摘要，禁存明文令牌）。
func ComputeConversionTokenDigest(key []byte, rawToken string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(strings.TrimSpace(rawToken)))
	return mac.Sum(nil)
}

// isSmartRoutingEnabled 联合判定环境变量总开关与 DB system_settings('storage').enable_smart_routing。
// 铁律：环境变量为硬上限；若未显式调用 SetEnableSmartRouting，则回落读取 ENABLE_SMART_ROUTING 环境变量。
func (s *Service) isSmartRoutingEnabled(ctx context.Context) (envEnabled bool, dbEnabled bool) {
	if s.smartRoutingConfigured {
		envEnabled = s.EnableSmartRouting
	} else {
		envEnabled = isSmartRoutingEnvEnabled()
	}
	if !envEnabled {
		return false, false
	}
	dbEnabled = true
	if s.Pool != nil {
		var raw []byte
		if err := s.Pool.QueryRow(ctx, `SELECT value FROM system_settings WHERE key = 'storage'`).Scan(&raw); err == nil && len(raw) > 0 {
			var doc struct {
				EnableSmartRouting *bool `json:"enable_smart_routing"`
			}
			if json.Unmarshal(raw, &doc) == nil && doc.EnableSmartRouting != nil {
				dbEnabled = *doc.EnableSmartRouting
			}
		}
	}
	return envEnabled, dbEnabled
}

// WorkspaceHasSmartRouting 核实工作空间套餐或有效 entitlements 是否包含 smart 路由权益。
func (s *Service) WorkspaceHasSmartRouting(ctx context.Context, wid uuid.UUID) (bool, error) {
	if s.Pool == nil {
		return false, nil
	}
	var allowed bool
	err := s.Pool.QueryRow(ctx, `
		SELECT COALESCE(
			(pv.limits->>'smart')::boolean, false
		) OR EXISTS (
			SELECT 1 FROM entitlements e
			WHERE e.workspace_id = w.id
			  AND e.starts_at <= now()
			  AND (e.ends_at IS NULL OR e.ends_at > now())
			  AND COALESCE((e.benefits->>'smart')::boolean, false)
		)
		FROM workspaces w
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE w.id = $1
	`, wid).Scan(&allowed)
	if err != nil {
		return false, err
	}
	return allowed, nil
}

// checkSmartRoutingAllowed 检查当前平台开关与空间套餐权益是否允许创建/修改/启用高级路由规则。
func (s *Service) checkSmartRoutingAllowed(ctx context.Context, wid uuid.UUID) (allowed bool, reason string, err error) {
	envEnabled, dbEnabled := s.isSmartRoutingEnabled(ctx)
	if !envEnabled {
		return false, "当前部署环境未开启智能分流功能（ENABLE_SMART_ROUTING=false）。", nil
	}
	if !dbEnabled {
		return false, "平台运营后台已关闭智能分流总开关。", nil
	}
	planOK, err := s.WorkspaceHasSmartRouting(ctx, wid)
	if err != nil {
		return false, "", err
	}
	if !planOK {
		return false, "当前工作空间套餐不含智能分流权益，请升级至 Pro 或更高套餐。", nil
	}
	return true, "", nil
}

// HandleRoutingCapabilities 处理 GET /api/v1/workspaces/{wid}/routing/capabilities。
func (s *Service) HandleRoutingCapabilities(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	envEnabled, dbEnabled := s.isSmartRoutingEnabled(r.Context())
	planOK, err := s.WorkspaceHasSmartRouting(r.Context(), wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	reason := ""
	switch {
	case !envEnabled:
		reason = "当前部署环境未开启智能分流功能（ENABLE_SMART_ROUTING=false）。"
	case !dbEnabled:
		reason = "平台运营后台已关闭智能分流总开关。"
	case !planOK:
		reason = "当前工作空间套餐不含智能分流权益，请升级至 Pro 或更高套餐。"
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"smart_routing_enabled":           envEnabled && dbEnabled && planOK,
		"env_enabled":                     envEnabled,
		"platform_enabled":                dbEnabled,
		"plan_allows_smart":               planOK,
		"default_attribution_window_days": DefaultAttributionWindowDays,
		"max_passthrough_keys":            MaxPassthroughKeys,
		"reason":                          reason,
	})
}

// validateGeoRegions 校验可选的地域细分数组，保留顺序并去重。
func validateGeoRegions(regions []string) ([]string, error) {
	if len(regions) == 0 {
		return nil, nil
	}
	if len(regions) > 50 {
		return nil, errors.New("geo_targets.regions 单条规则最多包含 50 个地区")
	}
	seen := make(map[string]bool, len(regions))
	out := make([]string, 0, len(regions))
	for _, raw := range regions {
		reg := strings.TrimSpace(raw)
		if reg == "" || utf8.RuneCountInString(reg) > 32 {
			return nil, errors.New("geo_targets.regions 单项需在 1–32 个字符之间")
		}
		if strings.ContainsAny(reg, "\r\n\t\x00") {
			return nil, errors.New("geo_targets.regions 不能包含控制字符")
		}
		lower := strings.ToLower(reg)
		if seen[lower] {
			continue
		}
		seen[lower] = true
		out = append(out, reg)
	}
	return out, nil
}

// explainPreviewSelection 基于已审核策略快照解释命中原因（R01 / R05）。
func explainPreviewSelection(base string, cfg RoutingRulesPayload, input PreviewInput, smartActive bool, smartReason string) map[string]any {
	incoming := url.Values{}
	for k, vals := range input.Query {
		for _, v := range vals {
			incoming.Add(k, v)
		}
	}
	out := map[string]any{
		"smart_active": smartActive,
		"rule_version": cfg.RuleVersion,
		"geo_index":    -1,
	}
	hasArchived := HasAdvancedRoutingRules(cfg) && (cfg.SmartEnabled == nil || !*cfg.SmartEnabled)
	if !smartActive {
		merged := MergeUTM(base, cfg.UTM)
		out["kind"] = "default"
		if hasArchived {
			out["rule"] = "legacy_archived_rules"
			out["reason"] = "检测到历史存档规则但尚未显式启用，当前回落默认目标地址。"
		} else if smartReason != "" {
			out["rule"] = "smart_disabled_fallback"
			out["reason"] = smartReason
		} else {
			out["rule"] = "default"
			out["reason"] = "未启用智能分流，使用默认目标地址。"
		}
		out["target_url"] = merged
		out["url"] = merged
		return out
	}

	dev := ""
	if input.Device != nil {
		dev = strings.TrimSpace(*input.Device)
	}
	country := ""
	if input.Country != nil {
		country = strings.TrimSpace(*input.Country)
	}
	region := ""
	if input.Region != nil {
		region = strings.TrimSpace(*input.Region)
	}
	rc := RouteContext{
		Device:  dev,
		Country: country,
		Region:  region,
		Bucket:  input.Bucket,
	}

	sel, err := SelectReviewedRoute(base, cfg, rc)
	if err != nil {
		if cfg.ABTesting != nil && cfg.ABTesting.Enabled && input.Bucket == nil {
			out["kind"] = "ab"
			out["rule"] = "ab_bucket_required"
			out["reason"] = "当前规则已开启 A/B 权重分流，请填写 0–99 的模拟桶号以查看命中的分支。"
			return out
		}
		out["kind"] = "default"
		out["rule"] = "selection_error"
		out["reason"] = "模拟预览规则校验失败：" + err.Error()
		return out
	}
	merged := MergeUTMAndPassthrough(sel.Target, cfg.UTM, incoming, cfg.PassthroughKeys)
	out["kind"] = sel.Kind
	out["geo_index"] = sel.GeoIndex
	out["target_url"] = merged
	out["url"] = merged
	if sel.Variant != "" {
		out["variant"] = sel.Variant
	}
	switch sel.Kind {
	case "device":
		out["rule"] = "device:" + strings.ToLower(dev)
		out["reason"] = "命中设备规则（" + strings.ToLower(dev) + "）。"
	case "geo":
		out["rule"] = "geo:" + strconv.Itoa(sel.GeoIndex)
		label := strings.ToUpper(country)
		if region != "" {
			label += " / " + region
		}
		out["reason"] = "命中第 " + strconv.Itoa(sel.GeoIndex+1) + " 条地域规则（" + label + "）。"
	case "ab":
		out["rule"] = "ab:" + sel.Variant
		bucketText := ""
		if input.Bucket != nil {
			bucketText = "（桶号 " + strconv.Itoa(*input.Bucket) + "）"
		}
		out["reason"] = "命中 A/B 分支「" + sel.Variant + "」" + bucketText + "。"
	default:
		out["rule"] = "default"
		out["reason"] = "未命中设备、地域或 A/B 规则，回落默认目标地址。"
	}
	return out
}
