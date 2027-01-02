package resources

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// BioThemeGroup 表示个人主页主题分组。
type BioThemeGroup string

const (
	BioThemeGroupClassic  BioThemeGroup = "classic"
	BioThemeGroupFeatured BioThemeGroup = "featured"
	BioThemeGroupScene    BioThemeGroup = "scene"
)

// BioThemeSpec 为 21 套个人主页主题（T01–T21）的单一后端元数据来源。
type BioThemeSpec struct {
	Code              string
	ID                string
	Label             string
	Group             BioThemeGroup
	Free              bool
	RecommendedLayout string
	Summary           string
}

// BioValidationOptions 控制 Bio 文档校验时的套餐权益与草稿模式开关。
type BioValidationOptions struct {
	HideBrandAllowed     bool
	PremiumThemesAllowed bool
	BlockedHosts         []string
	DraftMode            bool
}

var bioThemeSpecs = []BioThemeSpec{
	// 基础经典（2 套，免费开放）
	{Code: "T01", ID: "minimal_light", Label: "简明白", Group: BioThemeGroupClassic, Free: true, RecommendedLayout: "list", Summary: "中性浅色画布与锐利单层卡片"},
	{Code: "T02", ID: "carbon_dark", Label: "深色碳黑", Group: BioThemeGroupClassic, Free: true, RecommendedLayout: "list", Summary: "低噪深色画布与高对比卡片层"},

	// 精选风格（6 套，套餐/权益开放）
	{Code: "T03", ID: "emerald_glow", Label: "翡翠微光", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "list", Summary: "深绿底、柔和光晕、细边界与光环头像"},
	{Code: "T04", ID: "glass_frost", Label: "磨砂玻璃", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "list", Summary: "分层半透明玻璃面板与实色无滤镜回退"},
	{Code: "T05", ID: "editorial_serif", Label: "杂志衬线", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "list", Summary: "系统中文衬线刊头、双线分隔与文章目录行"},
	{Code: "T06", ID: "bento_grid", Label: "便当网格", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "bento", Summary: "跨列模块网格、紧凑双栏卡片与手机单列自适应"},
	{Code: "T07", ID: "neo_brutal", Label: "新粗野主义", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "list", Summary: "硬边框、偏移硬阴影与零抖动按压反馈"},
	{Code: "T08", ID: "sunset_mesh", Label: "落日渐变", Group: BioThemeGroupFeatured, Free: false, RecommendedLayout: "list", Summary: "静态暖色网格背景、高对比文字与纯色回退"},

	// 场景专题（13 套，独立排版结构）
	{Code: "T09", ID: "paper_note", Label: "纸笺", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "信笺横线留白边框、右上签标头部与温和纸感"},
	{Code: "T10", ID: "gallery_frame", Label: "画廊", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "grid_2col", Summary: "宽幅展示框、双列展品画幅与居中极简题注"},
	{Code: "T11", ID: "business_card", Label: "名片", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "grid_2col", Summary: "横向双栏身份头图与紧凑联系方式条带"},
	{Code: "T12", ID: "podcast_show", Label: "播客", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "节目封面徽章头图与分集条纹播放清单"},
	{Code: "T13", ID: "product_catalog", Label: "产品目录", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "grid_2col", Summary: "电商陈列双列卡片墙与规格标签留白位"},
	{Code: "T14", ID: "photo_book", Label: "摄影集", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "grid_2col", Summary: "画册宽边距、胶片边框留白与低干扰题注"},
	{Code: "T15", ID: "reading_list", Label: "阅读清单", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "左对齐书签线、书单编号行与紧凑摘要"},
	{Code: "T16", ID: "event_schedule", Label: "日程", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "竖线节点时间轴与清晰徽标对齐列表"},
	{Code: "T17", ID: "resume_sheet", Label: "个人简历", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "A4 文档双栏摘要头与分节下划线排版"},
	{Code: "T18", ID: "music_album", Label: "音乐专辑", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "黑胶封面主视觉比例、曲目分隔行与袖套注脚"},
	{Code: "T19", ID: "works_index", Label: "作品索引", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "档案索引表头、等宽序号对齐与高密度目录"},
	{Code: "T20", ID: "club_notice", Label: "社团公告", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "公告板条纹顶栏、置顶强调边框与分区列表"},
	{Code: "T21", ID: "travel_journal", Label: "旅行手记", Group: BioThemeGroupScene, Free: false, RecommendedLayout: "list", Summary: "虚线邮戳分隔、章节段落与画幅留白框"},
}

var bioThemeByID = func() map[string]BioThemeSpec {
	m := make(map[string]BioThemeSpec, len(bioThemeSpecs))
	for _, spec := range bioThemeSpecs {
		m[spec.ID] = spec
	}
	return m
}()

// AllBioThemeSpecs 返回全部 21 套主题元数据副本。
func AllBioThemeSpecs() []BioThemeSpec {
	out := make([]BioThemeSpec, len(bioThemeSpecs))
	copy(out, bioThemeSpecs)
	return out
}

// LookupBioTheme 按 preset_id 查找主题定义。
func LookupBioTheme(presetID string) (BioThemeSpec, bool) {
	spec, ok := bioThemeByID[strings.TrimSpace(presetID)]
	return spec, ok
}

// IsFreeBioTheme 判断主题是否属于免费开放的基础经典主题。
func IsFreeBioTheme(presetID string) bool {
	spec, ok := LookupBioTheme(presetID)
	return ok && spec.Free
}

func isPaidBioThemeTier(tier string) bool {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "lite", "pro", "team", "business", "enterprise":
		return true
	default:
		return false
	}
}

func parseLimitBoolOrEnum(val any) (decided bool, allowed bool) {
	switch v := val.(type) {
	case bool:
		return true, v
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "all", "premium", "true", "enabled":
			return true, true
		case "free", "basic", "classic", "none", "false", "disabled":
			return true, false
		}
	}
	return false, false
}

// IsPremiumBioThemesAllowed 统一判断空间是否可使用 19 套扩展主题。
// 优先级：
//  1. 有效 entitlements 显式授权（bio_themes="all"/"premium"/true、premium_bio_themes=true 或 prepaid 付费套餐）
//  2. plan_versions.limits 中的显式字段（bio_themes / premium_bio_themes）
//  3. 套餐 tier IN ('lite','pro','team','business','enterprise')
func IsPremiumBioThemesAllowed(tier string, limitsRaw []byte, entitlementBenefits []json.RawMessage) bool {
	for _, raw := range entitlementBenefits {
		if len(raw) == 0 {
			continue
		}
		var b map[string]any
		if err := json.Unmarshal(raw, &b); err != nil {
			continue
		}
		if status, ok := b["status"].(string); ok {
			st := strings.ToLower(strings.TrimSpace(status))
			if st == "expired" || st == "refunded" || st == "revoked" {
				continue
			}
		}
		if decided, ok := parseLimitBoolOrEnum(b["bio_themes"]); decided && ok {
			return true
		}
		if decided, ok := parseLimitBoolOrEnum(b["premium_bio_themes"]); decided && ok {
			return true
		}
		if mode, _ := b["mode"].(string); strings.EqualFold(strings.TrimSpace(mode), "prepaid") {
			if entTier, _ := b["tier"].(string); isPaidBioThemeTier(entTier) {
				return true
			}
		}
	}

	if len(limitsRaw) > 0 {
		var limits map[string]any
		if err := json.Unmarshal(limitsRaw, &limits); err == nil {
			if raw, exists := limits["bio_themes"]; exists {
				if decided, ok := parseLimitBoolOrEnum(raw); decided {
					return ok
				}
			}
			if raw, exists := limits["premium_bio_themes"]; exists {
				if decided, ok := parseLimitBoolOrEnum(raw); decided {
					return ok
				}
			}
		}
	}

	return isPaidBioThemeTier(tier)
}

// CheckBioThemesEntitlementFromPool 实时查询数据库判断工作空间是否具备扩展主题权益。
func CheckBioThemesEntitlementFromPool(ctx context.Context, pool *pgxpool.Pool, wid uuid.UUID) bool {
	if pool == nil {
		return false
	}
	var tier string
	var limitsBytes []byte
	if err := pool.QueryRow(ctx, `
		SELECT p.tier, p.limits
		FROM workspaces w
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE w.id = $1
	`, wid).Scan(&tier, &limitsBytes); err != nil {
		return false
	}

	var benefits []json.RawMessage
	rows, err := pool.Query(ctx, `
		SELECT benefits
		FROM entitlements
		WHERE workspace_id = $1
		  AND starts_at <= now()
		  AND (ends_at IS NULL OR ends_at > now())
		  AND COALESCE(benefits->>'status', '') NOT IN ('expired', 'refunded', 'revoked')
	`, wid)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var raw json.RawMessage
			if scanErr := rows.Scan(&raw); scanErr == nil {
				benefits = append(benefits, raw)
			}
		}
	}
	return IsPremiumBioThemesAllowed(tier, limitsBytes, benefits)
}

func (s *Service) checkBioThemesEntitlement(r *http.Request, wid uuid.UUID) bool {
	return CheckBioThemesEntitlementFromPool(r.Context(), s.Pool, wid)
}
