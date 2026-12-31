package settings

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

// KeyAppearance 为系统设置表中的站点外观设置键名（独立键，避免旧客户端保存基础/导航设置时抹除）。
const KeyAppearance = "appearance"

// SiteAppearanceValue 表示全站默认主题与用户主题切换策略。
type SiteAppearanceValue struct {
	ThemeDefault         string `json:"theme_default"`
	AllowUserThemeSwitch bool   `json:"allow_user_theme_switch"`
}

// DefaultSiteAppearance 返回站点外观默认配置（跟随系统且允许用户切换）。
func DefaultSiteAppearance() SiteAppearanceValue {
	return SiteAppearanceValue{
		ThemeDefault:         "system",
		AllowUserThemeSwitch: true,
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

// ValidateSiteAppearance 严格校验站点外观写入参数。
func ValidateSiteAppearance(v SiteAppearanceValue) (SiteAppearanceValue, error) {
	theme := strings.ToLower(strings.TrimSpace(v.ThemeDefault))
	switch theme {
	case "system", "light", "dark":
	default:
		return SiteAppearanceValue{}, errors.New("默认主题仅支持 system、light 或 dark")
	}
	return SiteAppearanceValue{
		ThemeDefault:         theme,
		AllowUserThemeSwitch: v.AllowUserThemeSwitch,
	}, nil
}

// LoadSiteAppearance 读取站点外观配置（未落库返回默认值；未知主题枚举安全回落 system）。
func (s *Service) LoadSiteAppearance(ctx context.Context) (SiteAppearanceValue, int, *time.Time) {
	v := DefaultSiteAppearance()
	valBytes, _, ver, ts, exists, err := s.loadRow(ctx, KeyAppearance)
	if err == nil && exists && len(valBytes) > 0 {
		_ = json.Unmarshal(valBytes, &v)
	}
	v.ThemeDefault = normalizeThemeDefaultRead(v.ThemeDefault)
	return v, ver, ts
}

// SaveSiteAppearance 校验并持久化站点外观配置。
func (s *Service) SaveSiteAppearance(ctx context.Context, v SiteAppearanceValue, actorID *uuid.UUID) (int, time.Time, error) {
	clean, err := ValidateSiteAppearance(v)
	if err != nil {
		return 0, time.Time{}, err
	}
	return s.saveRow(ctx, KeyAppearance, clean, map[string]string{}, actorID)
}

// ResetSiteAppearance 将站点外观配置恢复为默认值并持久化。
func (s *Service) ResetSiteAppearance(ctx context.Context, actorID *uuid.UUID) (SiteAppearanceValue, int, time.Time, error) {
	def := DefaultSiteAppearance()
	ver, ts, err := s.saveRow(ctx, KeyAppearance, def, map[string]string{}, actorID)
	if err != nil {
		return SiteAppearanceValue{}, 0, time.Time{}, err
	}
	return def, ver, ts, nil
}
