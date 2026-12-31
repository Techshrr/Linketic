package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// KeyAppearance 为系统设置表中的站点外观设置键名（独立键，避免旧客户端保存基础/导航设置时抹除）。
const KeyAppearance = "appearance"

// AuthStageGuarantee 表示认证页右侧展示区的单条保障说明项。
type AuthStageGuarantee struct {
	Title string `json:"title"`
	Desc  string `json:"desc"`
}

// AuthStageConfig 表示登录/注册等认证页右侧展示区配置（字段留空时前端回落默认文案或 short_host）。
type AuthStageConfig struct {
	Enabled     bool                 `json:"enabled"`
	Badge       string               `json:"badge"`
	Headline    string               `json:"headline"`
	Description string               `json:"description"`
	PreviewHost string               `json:"preview_host"`
	PreviewPath string               `json:"preview_path"`
	Guarantees  []AuthStageGuarantee `json:"guarantees"`
}

// SiteAppearanceValue 表示全站默认主题、用户主题切换策略与认证页展示区配置。
type SiteAppearanceValue struct {
	ThemeDefault         string          `json:"theme_default"`
	AllowUserThemeSwitch bool            `json:"allow_user_theme_switch"`
	AuthStage            AuthStageConfig `json:"auth_stage"`
}

// DefaultAuthStage 返回认证页右侧展示区默认配置（默认启用，文案与域名留空由前端按品牌及 short_host 回落）。
func DefaultAuthStage() AuthStageConfig {
	return AuthStageConfig{
		Enabled:    true,
		Guarantees: []AuthStageGuarantee{},
	}
}

// DefaultSiteAppearance 返回站点外观默认配置（跟随系统、允许用户切换且启用认证页展示区）。
func DefaultSiteAppearance() SiteAppearanceValue {
	return SiteAppearanceValue{
		ThemeDefault:         "system",
		AllowUserThemeSwitch: true,
		AuthStage:            DefaultAuthStage(),
	}
}

func normalizeThemeDefaultRead(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "system", "light", "dark":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "system"
	}
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return true
		}
	}
	return false
}

func stripControlAndClip(raw string, maxRunes int) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			continue
		}
		b.WriteRune(r)
	}
	s := strings.TrimSpace(b.String())
	if maxRunes > 0 && utf8.RuneCountInString(s) > maxRunes {
		return string([]rune(s)[:maxRunes])
	}
	return s
}

func isValidPreviewHost(host string) bool {
	if host == "" {
		return true
	}
	lower := strings.ToLower(host)
	if strings.Contains(lower, "://") || strings.ContainsAny(host, "/\\?# \t@'\"<>") {
		return false
	}
	if strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "vbscript:") || strings.HasPrefix(lower, "data:") {
		return false
	}
	if !strings.Contains(host, ".") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return false
		}
		for _, r := range label {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == ':') {
				return false
			}
		}
	}
	return true
}

func isValidPreviewPath(p string) bool {
	if p == "" {
		return true
	}
	lower := strings.ToLower(p)
	if strings.HasPrefix(p, "//") || strings.ContainsAny(p, "\\ \t'\"<>") || strings.Contains(lower, "://") {
		return false
	}
	if strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "vbscript:") || strings.HasPrefix(lower, "data:") {
		return false
	}
	return true
}

func validateAuthStageText(field, raw string, maxRunes int) (string, error) {
	s := strings.TrimSpace(raw)
	if hasControlRune(s) {
		return "", fmt.Errorf("%s不能包含控制字符或换行符", field)
	}
	if utf8.RuneCountInString(s) > maxRunes {
		return "", fmt.Errorf("%s长度不能超过 %d 个字符", field, maxRunes)
	}
	return s, nil
}

// NormalizeAuthStageRead 对从数据库旧/新 JSONB 读取的 auth_stage 做安全兜底归一化。
func NormalizeAuthStageRead(in AuthStageConfig) AuthStageConfig {
	out := AuthStageConfig{
		Enabled:     in.Enabled,
		Badge:       stripControlAndClip(in.Badge, 40),
		Headline:    stripControlAndClip(in.Headline, 80),
		Description: stripControlAndClip(in.Description, 200),
		PreviewHost: stripControlAndClip(in.PreviewHost, 120),
		PreviewPath: stripControlAndClip(in.PreviewPath, 80),
		Guarantees:  []AuthStageGuarantee{},
	}
	if !isValidPreviewHost(out.PreviewHost) {
		out.PreviewHost = ""
	}
	if !isValidPreviewPath(out.PreviewPath) {
		out.PreviewPath = ""
	}
	limit := len(in.Guarantees)
	if limit > 3 {
		limit = 3
	}
	for i := 0; i < limit; i++ {
		title := stripControlAndClip(in.Guarantees[i].Title, 40)
		desc := stripControlAndClip(in.Guarantees[i].Desc, 140)
		if title == "" && desc == "" {
			continue
		}
		out.Guarantees = append(out.Guarantees, AuthStageGuarantee{
			Title: title,
			Desc:  desc,
		})
	}
	return out
}

// ValidateAuthStage 严格校验认证页右侧展示区写入参数。
func ValidateAuthStage(in AuthStageConfig) (AuthStageConfig, error) {
	badge, err := validateAuthStageText("认证页展示区徽章文案", in.Badge, 40)
	if err != nil {
		return AuthStageConfig{}, err
	}
	headline, err := validateAuthStageText("认证页展示区主标题", in.Headline, 80)
	if err != nil {
		return AuthStageConfig{}, err
	}
	desc, err := validateAuthStageText("认证页展示区描述文案", in.Description, 200)
	if err != nil {
		return AuthStageConfig{}, err
	}
	host, err := validateAuthStageText("认证页预览域名", in.PreviewHost, 120)
	if err != nil {
		return AuthStageConfig{}, err
	}
	if !isValidPreviewHost(host) {
		return AuthStageConfig{}, errors.New("认证页预览域名格式无效，请填写纯主机名且不含协议或路径")
	}
	previewPath, err := validateAuthStageText("认证页预览路径", in.PreviewPath, 80)
	if err != nil {
		return AuthStageConfig{}, err
	}
	if !isValidPreviewPath(previewPath) {
		return AuthStageConfig{}, errors.New("认证页预览路径格式无效，不允许包含协议、反斜杠或危险前缀")
	}
	if len(in.Guarantees) > 3 {
		return AuthStageConfig{}, errors.New("认证页保障说明最多支持 3 条")
	}
	guarantees := make([]AuthStageGuarantee, 0, len(in.Guarantees))
	for i, g := range in.Guarantees {
		gt, err := validateAuthStageText(fmt.Sprintf("第 %d 条保障标题", i+1), g.Title, 40)
		if err != nil {
			return AuthStageConfig{}, err
		}
		gd, err := validateAuthStageText(fmt.Sprintf("第 %d 条保障说明", i+1), g.Desc, 140)
		if err != nil {
			return AuthStageConfig{}, err
		}
		if gt == "" && gd == "" {
			continue
		}
		guarantees = append(guarantees, AuthStageGuarantee{
			Title: gt,
			Desc:  gd,
		})
	}
	return AuthStageConfig{
		Enabled:     in.Enabled,
		Badge:       badge,
		Headline:    headline,
		Description: desc,
		PreviewHost: host,
		PreviewPath: previewPath,
		Guarantees:  guarantees,
	}, nil
}

// ValidateSiteAppearance 严格校验站点外观写入参数。
func ValidateSiteAppearance(v SiteAppearanceValue) (SiteAppearanceValue, error) {
	theme := strings.ToLower(strings.TrimSpace(v.ThemeDefault))
	switch theme {
	case "system", "light", "dark":
	default:
		return SiteAppearanceValue{}, errors.New("默认主题仅支持 system、light 或 dark")
	}
	stage, err := ValidateAuthStage(v.AuthStage)
	if err != nil {
		return SiteAppearanceValue{}, err
	}
	return SiteAppearanceValue{
		ThemeDefault:         theme,
		AllowUserThemeSwitch: v.AllowUserThemeSwitch,
		AuthStage:            stage,
	}, nil
}

// UnmarshalSiteAppearanceCompat 安全反序列化站点外观 JSONB，兼容旧库缺失 auth_stage 或 enabled 的历史数据。
func UnmarshalSiteAppearanceCompat(valBytes []byte) SiteAppearanceValue {
	v := DefaultSiteAppearance()
	if len(valBytes) == 0 {
		return v
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(valBytes, &raw); err != nil {
		return v
	}
	if err := json.Unmarshal(valBytes, &v); err != nil {
		return DefaultSiteAppearance()
	}
	v.ThemeDefault = normalizeThemeDefaultRead(v.ThemeDefault)
	stageRaw, hasStage := raw["auth_stage"]
	if !hasStage || len(stageRaw) == 0 || string(stageRaw) == "null" {
		v.AuthStage = DefaultAuthStage()
	} else {
		var stageMap map[string]json.RawMessage
		if err := json.Unmarshal(stageRaw, &stageMap); err != nil {
			v.AuthStage = DefaultAuthStage()
		} else {
			if _, hasEnabled := stageMap["enabled"]; !hasEnabled {
				v.AuthStage.Enabled = true
			}
			v.AuthStage = NormalizeAuthStageRead(v.AuthStage)
		}
	}
	return v
}

// LoadSiteAppearance 读取站点外观配置（未落库或旧库缺 auth_stage 字段时自动回填默认值；未知主题枚举安全回落 system）。
func (s *Service) LoadSiteAppearance(ctx context.Context) (SiteAppearanceValue, int, *time.Time) {
	v := DefaultSiteAppearance()
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeyAppearance)
	if err == nil && exists && len(valBytes) > 0 {
		v = UnmarshalSiteAppearanceCompat(valBytes)
	}
	return v, ver, ts
}

// SaveSiteAppearance 校验并持久化站点外观配置，返回清洗规范化后的值与版本信息。
func (s *Service) SaveSiteAppearance(ctx context.Context, v SiteAppearanceValue, actorID *uuid.UUID) (SiteAppearanceValue, int, time.Time, error) {
	clean, err := ValidateSiteAppearance(v)
	if err != nil {
		return SiteAppearanceValue{}, 0, time.Time{}, err
	}
	ver, ts, err := s.saveRow(ctx, KeyAppearance, clean, map[string]string{}, actorID)
	if err != nil {
		return SiteAppearanceValue{}, 0, time.Time{}, err
	}
	return clean, ver, ts, nil
}

// ResetSiteAppearance 将站点外观配置（含 auth_stage）恢复为默认值并持久化。
func (s *Service) ResetSiteAppearance(ctx context.Context, actorID *uuid.UUID) (SiteAppearanceValue, int, time.Time, error) {
	def := DefaultSiteAppearance()
	ver, ts, err := s.saveRow(ctx, KeyAppearance, def, map[string]string{}, actorID)
	if err != nil {
		return SiteAppearanceValue{}, 0, time.Time{}, err
	}
	return def, ver, ts, nil
}
