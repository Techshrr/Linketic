package edge

import (
	"context"
	"encoding/json"
	"fmt"
	htmltpl "html"
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// allExtendedBioThemeIDs 定义 T03–T21 扩展主题集合（与 internal/resources/bio_themes.go 严格对齐）。
var allExtendedBioThemeIDs = map[string]bool{
	"emerald_glow":    true,
	"glass_frost":     true,
	"editorial_serif": true,
	"bento_grid":      true,
	"neo_brutal":      true,
	"sunset_mesh":     true,
	"paper_note":      true,
	"gallery_frame":   true,
	"business_card":   true,
	"podcast_show":    true,
	"product_catalog": true,
	"photo_book":      true,
	"reading_list":    true,
	"event_schedule":  true,
	"resume_sheet":    true,
	"music_album":     true,
	"works_index":     true,
	"club_notice":     true,
	"travel_journal":  true,
}

func isValidBioPresetID(presetID string) bool {
	p := strings.TrimSpace(presetID)
	return p == "minimal_light" || p == "carbon_dark" || allExtendedBioThemeIDs[p]
}

func isFreeBioPresetID(presetID string) bool {
	p := strings.TrimSpace(presetID)
	return p == "minimal_light" || p == "carbon_dark"
}

func parseHexRGB(hex string) (uint8, uint8, uint8, bool) {
	s := strings.TrimPrefix(strings.TrimSpace(hex), "#")
	if len(s) != 6 {
		return 0, 0, 0, false
	}
	rv, err1 := strconv.ParseUint(s[0:2], 16, 8)
	gv, err2 := strconv.ParseUint(s[2:4], 16, 8)
	bv, err3 := strconv.ParseUint(s[4:6], 16, 8)
	if err1 != nil || err2 != nil || err3 != nil {
		return 0, 0, 0, false
	}
	return uint8(rv), uint8(gv), uint8(bv), true
}

func relativeLuminance(hex string) float64 {
	r, g, b, ok := parseHexRGB(hex)
	if !ok {
		return 0.5
	}
	lin := func(v uint8) float64 {
		c := float64(v) / 255.0
		if c <= 0.03928 {
			return c / 12.92
		}
		return math.Pow((c+0.055)/1.055, 2.4)
	}
	return 0.2126*lin(r) + 0.7152*lin(g) + 0.0722*lin(b)
}

func contrastRatio(fgHex, bgHex string) float64 {
	l1 := relativeLuminance(fgHex)
	l2 := relativeLuminance(bgHex)
	if l1 < l2 {
		l1, l2 = l2, l1
	}
	return (l1 + 0.05) / (l2 + 0.05)
}

// pickContrastForeground 为任意背景色选择对比度更高的深/浅文字色。
func pickContrastForeground(bgHex string) string {
	darkInk := "#0b1120"
	lightInk := "#ffffff"
	if contrastRatio(darkInk, bgHex) >= contrastRatio(lightInk, bgHex) {
		return darkInk
	}
	return lightInk
}

// ensureReadableAccent 若用户自定义品牌色相对画布对比度低于 4.5:1，则安全回退到主题高对比强调色。
func ensureReadableAccent(brandHex, bgHex, fallback string) string {
	candidate := strings.TrimSpace(brandHex)
	if !hexColorPattern.MatchString(candidate) {
		return fallback
	}
	if contrastRatio(candidate, bgHex) >= 4.5 {
		return candidate
	}
	return fallback
}

func isPaidTierEdge(tier string) bool {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "lite", "pro", "team", "business", "enterprise":
		return true
	default:
		return false
	}
}

func parseEdgeLimitFlag(val any) (decided bool, allowed bool) {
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

// hasPremiumBioThemesEntitlement 实时判断 Edge 端空间是否具备扩展主题权益。
func hasPremiumBioThemesEntitlement(ctx context.Context, pool *pgxpool.Pool, wsID uuid.UUID, tier string, limitsRaw []byte) bool {
	if pool != nil {
		rows, err := pool.Query(ctx, `
			SELECT benefits
			FROM entitlements
			WHERE workspace_id = $1
			  AND starts_at <= now()
			  AND (ends_at IS NULL OR ends_at > now())
			  AND COALESCE(benefits->>'status', '') NOT IN ('expired', 'refunded', 'revoked')
		`, wsID)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var raw json.RawMessage
				if rows.Scan(&raw) != nil || len(raw) == 0 {
					continue
				}
				var b map[string]any
				if json.Unmarshal(raw, &b) != nil {
					continue
				}
				if status, ok := b["status"].(string); ok {
					st := strings.ToLower(strings.TrimSpace(status))
					if st == "expired" || st == "refunded" || st == "revoked" {
						continue
					}
				}
				if d, ok := parseEdgeLimitFlag(b["bio_themes"]); d && ok {
					return true
				}
				if d, ok := parseEdgeLimitFlag(b["premium_bio_themes"]); d && ok {
					return true
				}
				if mode, _ := b["mode"].(string); strings.EqualFold(strings.TrimSpace(mode), "prepaid") {
					if entTier, _ := b["tier"].(string); isPaidTierEdge(entTier) {
						return true
					}
				}
			}
		}
	}

	if len(limitsRaw) > 0 {
		var limits map[string]any
		if json.Unmarshal(limitsRaw, &limits) == nil {
			if raw, exists := limits["bio_themes"]; exists {
				if d, ok := parseEdgeLimitFlag(raw); d {
					return ok
				}
			}
			if raw, exists := limits["premium_bio_themes"]; exists {
				if d, ok := parseEdgeLimitFlag(raw); d {
					return ok
				}
			}
		}
	}
	return isPaidTierEdge(tier)
}

type bioThemeVisual struct {
	scheme          string
	bg              string
	surface         string
	surfaceAlt      string
	surfaceHover    string
	ink             string
	muted           string
	border          string
	borderStrong    string
	accentDefault   string
	accentInkFallbk string
	focus           string
	ok              string
	fontFamily      string
	maxWidth        string
	cardRadius      string
	extraCSS        string
	headerStyle     string
	eyebrowLabel    string
	useIndexedRows  bool
	indexDigits     int
	showIndexHead   bool
	pinFirstCard    bool
	showCatalogTag  bool
	showPlayBadge   bool
	timelineRail    bool
}

const bioSystemSans = `system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif`
const bioSystemSerif = `"Songti SC","STSong","Noto Serif SC","Source Han Serif SC","SimSun",Georgia,serif`
const bioSystemMono = `ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace`

func getExtendedThemeVisual(themeID string) bioThemeVisual {
	switch themeID {
	case "emerald_glow":
		return bioThemeVisual{
			scheme: "dark", bg: "#06110e", surface: "#0d1f19", surfaceAlt: "#112921", surfaceHover: "#132d24",
			ink: "#ecfdf5", muted: "#86b6a5", border: "rgba(52,211,153,0.22)", borderStrong: "rgba(110,231,183,0.46)",
			accentDefault: "#10b981", accentInkFallbk: "#6ee7b7", focus: "#6ee7b7", ok: "#34d399",
			fontFamily: bioSystemSans, maxWidth: "560px", cardRadius: "14px",
			headerStyle: "centered_halo", eyebrowLabel: "精选主页",
			extraCSS: `body{background-image:radial-gradient(ellipse 80% 45% at 50% -10%,rgba(16,185,129,0.22),transparent 70%),radial-gradient(ellipse 55% 40% at 90% 95%,rgba(5,150,105,0.16),transparent 65%)}
.avatar-wrap{display:inline-flex;padding:5px;border-radius:50%;border:1px solid rgba(110,231,183,0.4);box-shadow:0 0 0 6px rgba(16,185,129,0.08)}
.profile-eyebrow{display:inline-block;padding:4px 12px;border-radius:999px;font-size:12px;color:var(--accent-ink);border:1px solid var(--border);background:rgba(16,185,129,0.1);margin-bottom:14px}
.card{box-shadow:inset 0 1px 0 rgba(167,243,208,0.08)}
@media(hover:hover) and (pointer:fine){.card:hover{box-shadow:0 0 0 1px rgba(110,231,183,0.24),inset 0 1px 0 rgba(167,243,208,0.14)}}`,
		}
	case "glass_frost":
		return bioThemeVisual{
			scheme: "light", bg: "#dfe9f5", surface: "#f8fbff", surfaceAlt: "#eef4fb", surfaceHover: "#ffffff",
			ink: "#0f172a", muted: "#475569", border: "rgba(15,23,42,0.12)", borderStrong: "rgba(15,23,42,0.28)",
			accentDefault: "#1d4ed8", accentInkFallbk: "#1e40af", focus: "#1d4ed8", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "580px", cardRadius: "16px",
			headerStyle: "glass_panel", eyebrowLabel: "磨砂视图",
			extraCSS: `body{background-color:#dfe9f5;background-image:radial-gradient(circle at 15% 18%,rgba(147,197,253,0.65),transparent 42%),radial-gradient(circle at 86% 24%,rgba(196,181,253,0.5),transparent 44%),radial-gradient(circle at 50% 88%,rgba(165,243,252,0.55),transparent 46%)}
.profile-panel{padding:28px 24px;border-radius:22px;background:#f4f8fd;border:1px solid rgba(15,23,42,0.12);box-shadow:0 12px 32px rgba(15,23,42,0.08),inset 0 1px 0 rgba(255,255,255,0.9);margin-bottom:20px}
.card{background:#f8fbff;box-shadow:0 6px 18px rgba(15,23,42,0.06),inset 0 1px 0 rgba(255,255,255,0.88)}
@supports (backdrop-filter:blur(14px)){.profile-panel,.card,.social-chip{background:rgba(255,255,255,0.66);backdrop-filter:blur(14px) saturate(140%);-webkit-backdrop-filter:blur(14px) saturate(140%);border-color:rgba(255,255,255,0.72)}}
@supports not (backdrop-filter:blur(1px)){.profile-panel{background:#f8fafc;border-color:#cbd5e1}.card,.social-chip{background:#ffffff;border-color:#cbd5e1}}`,
		}
	case "editorial_serif":
		return bioThemeVisual{
			scheme: "light", bg: "#f9f7f2", surface: "#f9f7f2", surfaceAlt: "#f1ede4", surfaceHover: "#efeae0",
			ink: "#1c1917", muted: "#57534e", border: "#d6d3c9", borderStrong: "#292524",
			accentDefault: "#7c2d12", accentInkFallbk: "#7c2d12", focus: "#7c2d12", ok: "#166534",
			fontFamily: bioSystemSerif, maxWidth: "620px", cardRadius: "2px",
			headerStyle: "masthead", eyebrowLabel: "刊头 · 专刊",
			extraCSS: `.wrap{background:#fdfcf9;border:1px solid var(--border);padding:36px 34px 40px}
@media(max-width:540px){.wrap{padding:24px 18px 28px}}
.profile{text-align:left;border-top:3px double var(--border-strong);border-bottom:1px solid var(--border-strong);padding:20px 0 22px;margin-bottom:26px}
.masthead-row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;font-size:12px;letter-spacing:0.14em;color:var(--muted);border-bottom:1px solid var(--border);padding-bottom:10px}
.masthead-main{display:flex;align-items:flex-start;gap:18px}
@media(max-width:480px){.masthead-main{flex-direction:column;gap:12px}}
.avatar{width:76px;height:76px;border-radius:4px;margin:0;flex-shrink:0}
h1{font-size:30px;font-weight:700;letter-spacing:-0.01em;margin:0 0 8px}
.bio-text{margin:0;border-left:2px solid var(--accent-ink);padding-left:12px;max-width:52ch}
.card{border-width:0 0 1px 0;border-color:var(--border);border-radius:0;padding:15px 4px;background:transparent;box-shadow:none}
.btn-outline{border:1px solid var(--border-strong);padding:14px 14px}
.btn-pill,.btn-rounded,.btn-sharp,.btn-shadow{border-radius:0}
.blk-heading{font-size:14px;font-weight:700;color:var(--ink);border-bottom:1px solid var(--border-strong);padding-bottom:6px;margin:22px 0 6px;letter-spacing:0.06em}
.social-bar{justify-content:flex-start}
.social-chip{border-radius:2px;background:transparent;border-color:var(--border-strong)}`,
		}
	case "bento_grid":
		return bioThemeVisual{
			scheme: "light", bg: "#eef0f4", surface: "#ffffff", surfaceAlt: "#e6eaf2", surfaceHover: "#f8fafc",
			ink: "#0f172a", muted: "#475569", border: "#dde2ea", borderStrong: "#94a3b8",
			accentDefault: "#2563eb", accentInkFallbk: "#1d4ed8", focus: "#1d4ed8", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "660px", cardRadius: "20px",
			headerStyle: "bento_hero", eyebrowLabel: "模块主页",
			extraCSS: `.profile-bento{display:grid;grid-template-columns:auto minmax(0,1fr);gap:18px;align-items:center;text-align:left;background:var(--surface);border:1px solid var(--border);border-radius:24px;padding:24px;margin-bottom:14px;box-shadow:0 2px 6px rgba(15,23,42,0.04)}
@media(max-width:520px){.profile-bento{grid-template-columns:1fr;text-align:center}.profile-bento .avatar{margin:0 auto}.profile-bento .bio-text{margin:0 auto}}
.avatar{width:76px;height:76px;border-radius:20px;margin:0}
h1{font-size:24px;margin:0 0 6px}
.bio-text{margin:0}
.grid{grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-flow:dense;gap:12px}
.grid.layout-list{grid-template-columns:1fr}
.grid.layout-bento>.link-card,.grid.layout-bento>.file-card{min-height:96px;flex-direction:column;align-items:flex-start;justify-content:space-between;padding:18px}
.grid.layout-bento>.card-item:last-child:nth-child(odd),.grid.layout-grid_2col>.card-item:last-child:nth-child(odd){grid-column:1 / -1}
@media(max-width:540px){.grid.layout-bento,.grid.layout-grid_2col{grid-template-columns:1fr}.grid.layout-bento>.link-card,.grid.layout-bento>.file-card{min-height:60px;flex-direction:row;align-items:center}}
.card{border-radius:20px;padding:16px 18px}
.btn-sharp{border-radius:8px}
.btn-pill{border-radius:999px}
.social-bar{background:var(--surface);border:1px solid var(--border);border-radius:20px;padding:14px}`,
		}
	case "neo_brutal":
		return bioThemeVisual{
			scheme: "light", bg: "#fff8db", surface: "#ffffff", surfaceAlt: "#ffe985", surfaceHover: "#fef08a",
			ink: "#111111", muted: "#3f3f46", border: "#111111", borderStrong: "#111111",
			accentDefault: "#1d4ed8", accentInkFallbk: "#1e3a8a", focus: "#111111", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "580px", cardRadius: "6px",
			headerStyle: "brutal_block", eyebrowLabel: "硬边档案",
			extraCSS: `.profile-brutal{text-align:left;background:#fde047;border:2.5px solid #111111;border-radius:6px;box-shadow:5px 5px 0 #111111;padding:22px 20px;margin-bottom:22px}
.brutal-top{display:flex;align-items:center;gap:16px}
@media(max-width:480px){.brutal-top{flex-direction:column;align-items:flex-start}}
.avatar{width:76px;height:76px;border-radius:6px;border:2.5px solid #111111;margin:0;box-shadow:3px 3px 0 #111111}
h1{font-size:26px;font-weight:800;margin:0 0 6px;color:#111111}
.bio-text{color:#18181b;margin:0;font-weight:500}
.card{border:2.5px solid #111111;border-radius:6px;font-weight:700;box-shadow:4px 4px 0 #111111;padding:14px 16px;transition:background-color 120ms ease-out,box-shadow 120ms ease-out}
.card:active{box-shadow:1px 1px 0 #111111;background:#fde047}
.btn-pill{border-radius:999px}
.btn-sharp{border-radius:0}
.btn-outline{background:#fff8db;border:2.5px solid #111111}
.blk-heading{display:inline-block;background:#111111;color:#fde047;padding:4px 10px;border-radius:4px;font-weight:700;margin:14px 0 4px}
.social-chip{border:2px solid #111111;box-shadow:2px 2px 0 #111111;border-radius:6px;font-weight:700}
.social-chip:active{box-shadow:0 0 0 #111111}
@media(hover:hover) and (pointer:fine){.card:hover{background:#fef9c3;box-shadow:4px 4px 0 #111111}}`,
		}
	case "sunset_mesh":
		return bioThemeVisual{
			scheme: "light", bg: "#fff3ea", surface: "#fffbf7", surfaceAlt: "#fde8d8", surfaceHover: "#fff5ec",
			ink: "#2b140d", muted: "#6b3e2e", border: "rgba(154,52,18,0.18)", borderStrong: "rgba(154,52,18,0.42)",
			accentDefault: "#c2410c", accentInkFallbk: "#9a3412", focus: "#9a3412", ok: "#166534",
			fontFamily: bioSystemSans, maxWidth: "580px", cardRadius: "16px",
			headerStyle: "sunset_banner", eyebrowLabel: "暖阳映色",
			extraCSS: `body{background-color:#fff3ea;background-image:radial-gradient(ellipse 75% 50% at 15% 0%,rgba(253,186,116,0.52),transparent 60%),radial-gradient(ellipse 65% 48% at 92% 18%,rgba(252,165,165,0.44),transparent 58%),radial-gradient(ellipse 80% 45% at 50% 100%,rgba(254,215,170,0.58),transparent 60%)}
.profile-sunset{background:#fffbf7;border:1px solid var(--border);border-radius:22px;overflow:hidden;margin-bottom:20px;box-shadow:0 8px 24px rgba(154,52,18,0.08)}
.sunset-bar{height:8px;background-color:#ea580c;background-image:linear-gradient(90deg,#fb923c,#f43f5e,#f59e0b)}
.sunset-body{padding:24px 20px 26px;text-align:center}
.avatar{width:84px;height:84px;border:3px solid #fff7ed;box-shadow:0 4px 12px rgba(154,52,18,0.16)}
.card{background:#fffbf7;border-color:rgba(154,52,18,0.18);box-shadow:0 3px 10px rgba(154,52,18,0.06)}
.social-chip{background:#fffbf7;border-color:rgba(154,52,18,0.22)}`,
		}
	case "paper_note":
		return bioThemeVisual{
			scheme: "light", bg: "#f4efe4", surface: "#fcfaf2", surfaceAlt: "#f3ecda", surfaceHover: "#f8f3e6",
			ink: "#292524", muted: "#61594f", border: "#ddd4c1", borderStrong: "#8b7355",
			accentDefault: "#9a3412", accentInkFallbk: "#9a3412", focus: "#7c2d12", ok: "#166534",
			fontFamily: bioSystemSerif, maxWidth: "600px", cardRadius: "4px",
			headerStyle: "stationery", eyebrowLabel: "信笺 · 精选",
			extraCSS: `.wrap{position:relative;background-color:#fcfaf2;background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 31px,rgba(139,115,85,0.12) 31px,rgba(139,115,85,0.12) 32px);border:1px solid var(--border-strong);border-radius:4px;padding:34px 30px 38px 46px;box-shadow:0 8px 24px rgba(41,37,36,0.08)}
.wrap::before{content:"";position:absolute;top:0;bottom:0;left:28px;width:1px;background:rgba(185,28,28,0.34)}
@media(max-width:520px){.wrap{padding:26px 18px 30px 28px}.wrap::before{left:14px}}
.profile-note{text-align:left;padding-bottom:18px;margin-bottom:20px;border-bottom:1px solid var(--border-strong)}
.note-stamp-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px}
.note-stamp{display:inline-flex;align-items:center;padding:3px 10px;border:1px dashed var(--border-strong);font-family:` + bioSystemMono + `;font-size:11px;color:var(--muted);letter-spacing:0.06em;background:#fcfaf2}
.avatar{width:64px;height:64px;border-radius:8px;margin:0}
h1{font-size:26px;margin:0 0 6px}
.bio-text{margin:0;max-width:48ch}
.card{background:rgba(252,250,242,0.92);border-width:0 0 1px 0;border-bottom-style:dashed;border-color:var(--border-strong);border-radius:0;padding:12px 4px;box-shadow:none}
.btn-outline,.btn-rounded,.btn-pill,.btn-sharp,.btn-shadow{border-radius:2px}
.blk-heading{color:var(--accent-ink);font-size:13px;letter-spacing:0.08em;margin:18px 0 4px}
.social-bar{justify-content:flex-start}
.social-chip{background:#fcfaf2;border-style:dashed;border-color:var(--border-strong);border-radius:3px}`,
		}
	case "gallery_frame":
		return bioThemeVisual{
			scheme: "light", bg: "#f2f2f0", surface: "#ffffff", surfaceAlt: "#f7f7f5", surfaceHover: "#fafaf8",
			ink: "#171717", muted: "#525252", border: "#d4d4d0", borderStrong: "#262626",
			accentDefault: "#171717", accentInkFallbk: "#171717", focus: "#171717", ok: "#166534",
			fontFamily: bioSystemSans, maxWidth: "720px", cardRadius: "0px",
			headerStyle: "gallery_plaque", eyebrowLabel: "EXHIBITION · 展厅",
			extraCSS: `.profile-gallery{text-align:center;margin-bottom:36px}
.gallery-mat{display:inline-block;padding:14px;background:#ffffff;border:1px solid var(--border);box-shadow:0 6px 20px rgba(0,0,0,0.06);margin-bottom:18px}
.avatar{width:112px;height:112px;border-radius:0;margin:0;border:1px solid var(--border)}
h1{font-size:24px;font-weight:500;letter-spacing:0.08em;margin:0 0 8px}
.bio-text{margin:0 auto;max-width:44ch;font-size:13px}
.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;grid-auto-flow:dense}
.grid.layout-list{grid-template-columns:1fr}
@media(max-width:560px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}}
.card{flex-direction:column;justify-content:center;text-align:center;padding:24px 18px;border:1px solid var(--border);outline:6px solid #ffffff;outline-offset:-7px;background:#ffffff;border-radius:0;min-height:112px;box-shadow:0 4px 14px rgba(0,0,0,0.04)}
.grid>.card-item:last-child:nth-child(odd){grid-column:1 / -1}
.btn-pill,.btn-rounded,.btn-sharp,.btn-outline,.btn-shadow{border-radius:0}
.card .link-ext{margin-top:6px}
.blk-heading{text-align:center;letter-spacing:0.14em;font-size:12px;margin:24px 0 4px}
.social-chip{border-radius:0;background:#ffffff;border-color:var(--border-strong)}`,
		}
	case "business_card":
		return bioThemeVisual{
			scheme: "light", bg: "#e8edf3", surface: "#ffffff", surfaceAlt: "#f1f5f9", surfaceHover: "#f8fafc",
			ink: "#0f172a", muted: "#475569", border: "#cbd5e1", borderStrong: "#334155",
			accentDefault: "#1e3a8a", accentInkFallbk: "#1e3a8a", focus: "#1e3a8a", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "600px", cardRadius: "8px",
			headerStyle: "business_split", eyebrowLabel: "数字名片",
			extraCSS: `.biz-deck{background:#ffffff;border:1px solid var(--border);border-top:5px solid var(--accent-ink);border-radius:10px;padding:26px 24px 20px;box-shadow:0 10px 28px rgba(15,23,42,0.08);margin-bottom:18px}
.biz-split{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:20px;align-items:center;text-align:left}
@media(max-width:480px){.biz-split{grid-template-columns:1fr;text-align:left}}
.avatar{width:76px;height:76px;border-radius:10px;margin:0}
h1{font-size:24px;font-weight:700;margin:0 0 6px}
.bio-text{margin:0;font-size:13px}
.biz-meta-line{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px;padding-top:14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
.card{border-radius:8px;border-color:var(--border);padding:12px 16px;box-shadow:none}
.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media(max-width:520px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}}
.social-bar{justify-content:flex-start;margin:6px 0}
.social-chip{border-radius:6px;background:#f8fafc}`,
		}
	case "podcast_show":
		return bioThemeVisual{
			scheme: "dark", bg: "#12131a", surface: "#1b1d28", surfaceAlt: "#222534", surfaceHover: "#262a3b",
			ink: "#f4f4f8", muted: "#a5a9c0", border: "rgba(255,255,255,0.1)", borderStrong: "rgba(192,132,252,0.48)",
			accentDefault: "#a855f7", accentInkFallbk: "#d8b4fe", focus: "#d8b4fe", ok: "#4ade80",
			fontFamily: bioSystemSans, maxWidth: "600px", cardRadius: "12px",
			headerStyle: "podcast_cover", eyebrowLabel: "播客节目单",
			useIndexedRows: true, indexDigits: 2, showPlayBadge: true,
			extraCSS: `.pod-head{display:grid;grid-template-columns:96px minmax(0,1fr);gap:18px;align-items:center;text-align:left;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:20px;margin-bottom:20px}
@media(max-width:480px){.pod-head{grid-template-columns:72px minmax(0,1fr);gap:14px;padding:16px}.pod-head .avatar{width:72px;height:72px}}
.avatar{width:96px;height:96px;border-radius:14px;margin:0;border:2px solid var(--border-strong)}
.pod-badge{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:600;color:var(--accent-ink);background:rgba(168,85,247,0.18);margin-bottom:8px}
h1{font-size:23px;margin:0 0 6px}
.bio-text{margin:0;font-size:13px}
.grid{gap:0;border:1px solid var(--border);border-radius:14px;overflow:hidden}
.card{border:none;border-bottom:1px solid var(--border);border-radius:0;background:var(--surface);box-shadow:none;padding:15px 16px}
.card-item:nth-child(even) .card,.card-item:nth-child(even).card{background:var(--surface-alt)}
.card-item:last-child .card,.card-item:last-child.card{border-bottom:none}
.row-idx{font-family:` + bioSystemMono + `;font-size:12px;font-weight:700;color:var(--accent-ink);background:rgba(168,85,247,0.14);width:32px;height:32px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.play-dot{width:30px;height:30px;border-radius:50%;border:1px solid var(--border-strong);display:inline-flex;align-items:center;justify-content:center;color:var(--accent-ink);flex-shrink:0}
.blk-heading,.blk-divider,.social-bar{padding:12px 16px;background:var(--bg);margin:0;border-bottom:1px solid var(--border)}
.social-bar{justify-content:flex-start}
.social-chip{background:var(--surface);border-color:var(--border)}`,
		}
	case "product_catalog":
		return bioThemeVisual{
			scheme: "light", bg: "#f6f6f4", surface: "#ffffff", surfaceAlt: "#efefeb", surfaceHover: "#fafaf8",
			ink: "#1c1917", muted: "#57534e", border: "#e2e2dc", borderStrong: "#44403c",
			accentDefault: "#0f766e", accentInkFallbk: "#0f766e", focus: "#0f766e", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "680px", cardRadius: "10px",
			headerStyle: "catalog_banner", eyebrowLabel: "商品与清单目录",
			showCatalogTag: true,
			extraCSS: `.cat-head{display:flex;align-items:center;justify-content:space-between;gap:16px;text-align:left;background:#ffffff;border:1px solid var(--border);border-radius:12px;padding:20px 22px;margin-bottom:18px}
@media(max-width:480px){.cat-head{flex-direction:column-reverse;align-items:flex-start}}
.avatar{width:68px;height:68px;border-radius:10px;margin:0}
h1{font-size:23px;margin:0 0 4px}
.bio-text{margin:0;font-size:13px}
.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;grid-auto-flow:dense}
.grid.layout-list{grid-template-columns:1fr}
@media(max-width:540px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}}
.card{flex-direction:column;align-items:stretch;justify-content:space-between;padding:12px;border-radius:10px;min-height:126px;box-shadow:none}
.catalog-slot{display:flex;align-items:center;justify-content:space-between;height:38px;padding:0 10px;border-radius:6px;background:var(--surface-alt);border:1px solid var(--border);font-size:11px;color:var(--muted);margin-bottom:10px}
.catalog-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;border-top:1px solid var(--border);margin-top:10px;font-size:12px;color:var(--accent-ink);font-weight:600}
.grid>.card-item:last-child:nth-child(odd){grid-column:1 / -1}
.social-bar{justify-content:flex-start}`,
		}
	case "photo_book":
		return bioThemeVisual{
			scheme: "light", bg: "#ebeae6", surface: "#f9f8f5", surfaceAlt: "#f1efe9", surfaceHover: "#ffffff",
			ink: "#1f1f1d", muted: "#5c5b56", border: "#d2d0c8", borderStrong: "#3f3f3b",
			accentDefault: "#2f2f2b", accentInkFallbk: "#2f2f2b", focus: "#1f1f1d", ok: "#166534",
			fontFamily: bioSystemSerif, maxWidth: "700px", cardRadius: "2px",
			headerStyle: "monograph_frame", eyebrowLabel: "摄影画册",
			extraCSS: `.wrap{background:#f9f8f5;padding:48px 46px 52px;border:1px solid var(--border);box-shadow:0 10px 30px rgba(0,0,0,0.06)}
@media(max-width:560px){.wrap{padding:28px 18px 34px}}
.mono-head{text-align:center;margin-bottom:36px}
.film-frame{display:inline-block;padding:12px 12px 26px;background:#ffffff;border:1px solid var(--border);box-shadow:0 4px 14px rgba(0,0,0,0.05);margin-bottom:18px}
.avatar{width:132px;height:98px;border-radius:0;margin:0;border:1px solid #e5e4df}
h1{font-size:24px;font-weight:600;letter-spacing:0.1em;margin:0 0 8px}
.bio-text{margin:0 auto;font-size:13px;max-width:42ch;color:var(--muted)}
.grid{gap:18px;grid-template-columns:repeat(2,minmax(0,1fr))}
.grid.layout-list{grid-template-columns:1fr}
@media(max-width:540px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}}
.card{padding:18px 16px;background:#ffffff;border:1px solid var(--border);border-radius:0;box-shadow:none;min-height:68px}
.btn-pill,.btn-rounded,.btn-sharp,.btn-outline,.btn-shadow{border-radius:0}
.blk-heading{text-align:center;font-size:12px;letter-spacing:0.18em;color:var(--muted);margin:20px 0 2px}`,
		}
	case "reading_list":
		return bioThemeVisual{
			scheme: "light", bg: "#f7f5f0", surface: "#ffffff", surfaceAlt: "#f1ede6", surfaceHover: "#fbfaf7",
			ink: "#1e2923", muted: "#516158", border: "#d8ddd6", borderStrong: "#2d4c3b",
			accentDefault: "#2d4c3b", accentInkFallbk: "#224030", focus: "#224030", ok: "#15803d",
			fontFamily: bioSystemSerif, maxWidth: "600px", cardRadius: "6px",
			headerStyle: "booklist_spine", eyebrowLabel: "阅读书单",
			useIndexedRows: true, indexDigits: 2,
			extraCSS: `.wrap{border-left:4px solid var(--accent-ink);padding-left:24px}
@media(max-width:520px){.wrap{padding-left:16px;border-left-width:3px}}
.book-head{text-align:left;padding-bottom:18px;margin-bottom:20px;border-bottom:1px solid var(--border-strong)}
.avatar{width:64px;height:64px;border-radius:6px;margin:0 0 12px}
h1{font-size:26px;font-weight:700;margin:0 0 6px}
.bio-text{margin:0;max-width:48ch;font-size:14px}
.grid{gap:10px}
.card{background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--accent-ink);border-radius:4px;padding:13px 15px;box-shadow:none}
.row-idx{font-family:` + bioSystemMono + `;font-size:12px;color:var(--accent-ink);font-weight:700;min-width:28px;flex-shrink:0}
.btn-rounded,.btn-pill,.btn-sharp,.btn-outline,.btn-shadow{border-radius:4px}
.blk-heading{font-size:13px;font-weight:700;color:var(--ink);margin:18px 0 4px}
.social-bar{justify-content:flex-start}`,
		}
	case "event_schedule":
		return bioThemeVisual{
			scheme: "light", bg: "#f4f6fb", surface: "#ffffff", surfaceAlt: "#ebf0fa", surfaceHover: "#f8faff",
			ink: "#0f172a", muted: "#475569", border: "#d6deec", borderStrong: "#3b5bdb",
			accentDefault: "#364fc7", accentInkFallbk: "#2b42a6", focus: "#2b42a6", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "640px", cardRadius: "10px",
			headerStyle: "schedule_header", eyebrowLabel: "活动日程",
			timelineRail: true, useIndexedRows: true, indexDigits: 2,
			extraCSS: `.sched-head{display:flex;align-items:center;gap:16px;text-align:left;background:#ffffff;border:1px solid var(--border);border-radius:12px;padding:20px;margin-bottom:22px}
@media(max-width:480px){.sched-head{flex-direction:column;align-items:flex-start}}
.avatar{width:68px;height:68px;border-radius:12px;margin:0}
h1{font-size:23px;margin:0 0 6px}
.bio-text{margin:0;font-size:13px}
.grid{position:relative;gap:12px;padding-left:28px}
.grid::before{content:"";position:absolute;top:14px;bottom:14px;left:9px;width:2px;background:var(--border)}
.tl-item{position:relative}
.tl-node{position:absolute;left:-24px;top:18px;width:12px;height:12px;border-radius:50%;background:#ffffff;border:3px solid var(--accent-ink)}
.row-idx{font-family:` + bioSystemMono + `;font-size:11px;font-weight:700;padding:3px 7px;border-radius:6px;background:var(--surface-alt);color:var(--accent-ink);border:1px solid var(--border);flex-shrink:0}
.window-tag{font-size:11px;color:var(--muted);border:1px solid var(--border);border-radius:999px;padding:2px 8px;white-space:nowrap}
.card{border-radius:10px;padding:13px 16px;box-shadow:none}
.blk-heading{margin:10px 0 2px;font-size:13px;color:var(--accent-ink)}
.social-bar{justify-content:flex-start}`,
		}
	case "resume_sheet":
		return bioThemeVisual{
			scheme: "light", bg: "#e5e7eb", surface: "#ffffff", surfaceAlt: "#f3f4f6", surfaceHover: "#f9fafb",
			ink: "#111827", muted: "#4b5563", border: "#d1d5db", borderStrong: "#111827",
			accentDefault: "#1f2937", accentInkFallbk: "#111827", focus: "#1f2937", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "720px", cardRadius: "2px",
			headerStyle: "resume_a4", eyebrowLabel: "个人履历 · RESUME",
			extraCSS: `.wrap{background:#ffffff;border:1px solid var(--border);padding:42px 44px 48px;box-shadow:0 8px 24px rgba(17,24,39,0.08)}
@media(max-width:560px){.wrap{padding:24px 18px 30px}}
.resume-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:24px;align-items:start;text-align:left;padding-bottom:20px;margin-bottom:24px;border-bottom:2px solid var(--border-strong)}
@media(max-width:480px){.resume-head{grid-template-columns:1fr;gap:14px}}
.avatar{width:84px;height:84px;border-radius:4px;margin:0;border:1px solid var(--border-strong)}
h1{font-size:28px;font-weight:700;margin:0 0 8px}
.bio-text{margin:0;max-width:56ch;font-size:13.5px}
.grid{gap:6px}
.card{border:none;border-bottom:1px solid #e5e7eb;border-radius:0;padding:10px 6px;box-shadow:none;min-height:42px;background:transparent}
.btn-pill,.btn-rounded,.btn-sharp,.btn-outline,.btn-shadow{border-radius:2px}
.blk-heading{font-size:14px;font-weight:700;color:var(--ink);border-bottom:1.5px solid var(--border-strong);padding-bottom:5px;margin:20px 0 6px}
.social-bar{justify-content:flex-start}
.social-chip{border-radius:3px;border-color:var(--border);background:#f9fafb;padding:4px 12px;min-height:32px}`,
		}
	case "music_album":
		return bioThemeVisual{
			scheme: "dark", bg: "#141118", surface: "#1d1824", surfaceAlt: "#262030", surfaceHover: "#2a2235",
			ink: "#f7f3fa", muted: "#b4a8c4", border: "rgba(255,255,255,0.12)", borderStrong: "rgba(251,191,36,0.5)",
			accentDefault: "#f59e0b", accentInkFallbk: "#fcd34d", focus: "#fcd34d", ok: "#4ade80",
			fontFamily: bioSystemSans, maxWidth: "600px", cardRadius: "4px",
			headerStyle: "vinyl_cover", eyebrowLabel: "ALBUM · 专辑页",
			useIndexedRows: true, indexDigits: 2,
			extraCSS: `.vinyl-head{display:flex;align-items:center;gap:20px;text-align:left;padding:22px;background:var(--surface);border:1px solid var(--border);border-radius:10px;margin-bottom:22px}
.sleeve-group{position:relative;display:inline-flex;align-items:center;flex-shrink:0}
.vinyl-disc{width:76px;height:76px;border-radius:50%;margin-left:-34px;border:1px solid rgba(255,255,255,0.16);background:repeating-radial-gradient(circle,#18181b 0 4px,#27272a 4px 6px);position:relative;z-index:0}
.vinyl-disc::after{content:"";position:absolute;inset:26px;border-radius:50%;background:var(--accent-ink)}
.sleeve-group .avatar{position:relative;z-index:1;width:90px;height:90px;border-radius:4px;margin:0;border:1px solid rgba(255,255,255,0.22)}
@media(max-width:480px){.vinyl-head{flex-direction:column;align-items:flex-start}}
h1{font-size:24px;font-weight:700;margin:0 0 6px}
.bio-text{margin:0;font-size:13px}
.grid{gap:0;border-top:1px solid var(--border);border-bottom:1px solid var(--border)}
.card{border:none;border-bottom:1px solid var(--border);border-radius:0;background:transparent;padding:13px 6px;box-shadow:none}
.card-item:last-child .card,.card-item:last-child.card{border-bottom:none}
.row-idx{font-family:` + bioSystemMono + `;font-size:12px;color:var(--accent-ink);min-width:26px;flex-shrink:0}
.track-kind{font-family:` + bioSystemMono + `;font-size:11px;color:var(--muted);letter-spacing:0.06em;flex-shrink:0}
.btn-pill,.btn-rounded,.btn-sharp,.btn-outline,.btn-shadow{border-radius:0}
.social-bar{justify-content:flex-start;padding-top:10px}
.social-chip{border-radius:4px;background:var(--surface)}`,
		}
	case "works_index":
		return bioThemeVisual{
			scheme: "light", bg: "#f4f5f6", surface: "#ffffff", surfaceAlt: "#ebedf0", surfaceHover: "#f8f9fa",
			ink: "#111315", muted: "#50565f", border: "#cfd4da", borderStrong: "#111315",
			accentDefault: "#111315", accentInkFallbk: "#111315", focus: "#1d4ed8", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "680px", cardRadius: "0px",
			headerStyle: "archive_head", eyebrowLabel: "INDEX · 作品档案",
			useIndexedRows: true, indexDigits: 3, showIndexHead: true,
			extraCSS: `.archive-head{display:flex;align-items:center;justify-content:space-between;gap:16px;text-align:left;padding-bottom:16px;margin-bottom:18px;border-bottom:2px solid var(--border-strong)}
.avatar{width:56px;height:56px;border-radius:0;margin:0;border:1px solid var(--border-strong)}
h1{font-size:22px;font-weight:700;margin:0 0 4px}
.bio-text{margin:0;font-size:13px}
.index-head-bar{display:grid;grid-template-columns:46px minmax(0,1fr) 68px;gap:10px;padding:7px 10px;background:var(--surface-alt);border:1px solid var(--border);border-bottom:none;font-family:` + bioSystemMono + `;font-size:11px;font-weight:600;color:var(--muted);letter-spacing:0.06em}
.grid{gap:0;border:1px solid var(--border)}
.card{border:none;border-bottom:1px solid var(--border);border-radius:0;background:#ffffff;padding:10px;min-height:42px;box-shadow:none;display:grid;grid-template-columns:46px minmax(0,1fr) auto;align-items:center;gap:10px}
.card-item:last-child .card,.card-item:last-child.card{border-bottom:none}
.row-idx{font-family:` + bioSystemMono + `;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.idx-kind{font-family:` + bioSystemMono + `;font-size:11px;color:var(--muted);white-space:nowrap}
.blk-heading,.blk-divider,.social-bar{padding:8px 10px;background:var(--surface-alt);border-bottom:1px solid var(--border);margin:0}
.social-bar{justify-content:flex-start}
.social-chip{border-radius:0;background:#ffffff;font-family:` + bioSystemMono + `;font-size:12px}`,
		}
	case "club_notice":
		return bioThemeVisual{
			scheme: "light", bg: "#f1f3f8", surface: "#ffffff", surfaceAlt: "#eef2ff", surfaceHover: "#f8fafc",
			ink: "#172554", muted: "#475569", border: "#cbd5e1", borderStrong: "#1e3a8a",
			accentDefault: "#1d4ed8", accentInkFallbk: "#1e3a8a", focus: "#1e3a8a", ok: "#15803d",
			fontFamily: bioSystemSans, maxWidth: "620px", cardRadius: "8px",
			headerStyle: "notice_board", eyebrowLabel: "社团公告板",
			pinFirstCard: true,
			extraCSS: `.wrap{background:#ffffff;border:1.5px solid var(--border-strong);border-radius:10px;overflow:hidden;box-shadow:0 8px 24px rgba(23,37,84,0.08)}
.board-stripe{height:12px;background-color:#1e3a8a;background-image:repeating-linear-gradient(-45deg,#1e3a8a 0,#1e3a8a 12px,#f59e0b 12px,#f59e0b 24px)}
.board-inner{padding:24px 22px 28px}
@media(max-width:500px){.board-inner{padding:18px 14px 22px}}
.notice-head{display:flex;align-items:center;gap:14px;text-align:left;padding-bottom:16px;margin-bottom:18px;border-bottom:1px solid var(--border)}
.avatar{width:64px;height:64px;border-radius:10px;margin:0}
h1{font-size:22px;font-weight:700;margin:0 0 4px}
.bio-text{margin:0;font-size:13px}
.card{border:1px solid var(--border);border-radius:8px;padding:13px 14px;box-shadow:none}
.card-pinned{border-color:#d97706;border-left:5px solid #d97706;background:#fffbeb}
.pin-tag{display:inline-flex;align-items:center;padding:2px 7px;border-radius:4px;font-size:11px;font-weight:700;color:#92400e;background:#fef3c7;border:1px solid #f59e0b;margin-right:6px;flex-shrink:0}
.blk-heading{font-size:13px;font-weight:700;color:var(--accent-ink);background:var(--surface-alt);padding:6px 10px;border-radius:6px;margin:14px 0 4px}
.social-bar{justify-content:flex-start}`,
		}
	case "travel_journal":
		return bioThemeVisual{
			scheme: "light", bg: "#f6f2eb", surface: "#fffdf9", surfaceAlt: "#efe8dc", surfaceHover: "#faf6ee",
			ink: "#2d261f", muted: "#6b5d4d", border: "#d4c8b6", borderStrong: "#7c5e3f",
			accentDefault: "#8f4b2f", accentInkFallbk: "#7d3e24", focus: "#7d3e24", ok: "#2f6b47",
			fontFamily: bioSystemSerif, maxWidth: "640px", cardRadius: "8px",
			headerStyle: "journal_stamp", eyebrowLabel: "旅行手记",
			extraCSS: `.journal-head{position:relative;display:grid;grid-template-columns:auto minmax(0,1fr);gap:18px;align-items:center;text-align:left;padding:20px 18px 22px;background:#fffdf9;border:1px dashed var(--border-strong);border-radius:8px;margin-bottom:22px}
@media(max-width:480px){.journal-head{grid-template-columns:1fr;text-align:center}.polaroid{margin:0 auto}}
.polaroid{padding:6px 6px 16px;background:#ffffff;border:1px solid var(--border);box-shadow:0 4px 12px rgba(45,38,31,0.08)}
.avatar{width:76px;height:66px;border-radius:2px;margin:0}
.postmark{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:50%;border:1.5px dashed var(--accent-ink);color:var(--accent-ink);font-size:11px;font-weight:700;position:absolute;top:12px;right:12px}
@media(max-width:480px){.postmark{position:static;margin:0 auto 8px}}
h1{font-size:24px;margin:0 0 6px;padding-right:46px}
@media(max-width:480px){h1{padding-right:0}}
.bio-text{margin:0;font-size:14px;line-height:1.8}
.card{border:1px solid var(--border);border-top:2px dashed var(--border-strong);border-radius:6px;background:#fffdf9;padding:14px 16px;box-shadow:none}
.blk-divider{border-top:1px dashed var(--border-strong);padding-top:10px}
.blk-divider::before,.blk-divider::after{display:none}
.blk-hr{border-top:1px dashed var(--border-strong)}
.social-bar{justify-content:flex-start}
.social-chip{border-style:dashed;border-color:var(--border-strong);background:#fffdf9}`,
		}
	default:
		return getExtendedThemeVisual("emerald_glow")
	}
}

func renderExtendedBioHTML(doc BioDoc, themeID, layout, brandColor, btnStyle string, hideBrand, protected bool, fileURLs map[string]string, now time.Time, brand, faviconTag string) string {
	v := getExtendedThemeVisual(themeID)

	displayName := strings.TrimSpace(doc.Profile.DisplayName)
	if displayName == "" {
		displayName = "个人主页"
	}
	titleText := displayName
	if !protected && doc.SEO != nil && strings.TrimSpace(doc.SEO.Title) != "" {
		titleText = strings.TrimSpace(doc.SEO.Title)
	}

	var metaBuilder strings.Builder
	if protected || (doc.SEO != nil && doc.SEO.NoIndex) {
		metaBuilder.WriteString(`<meta name="robots" content="noindex, nofollow, noarchive">` + "\n")
	} else if doc.SEO != nil {
		if desc := strings.TrimSpace(doc.SEO.Description); desc != "" {
			metaBuilder.WriteString(fmt.Sprintf(`<meta name="description" content="%s">`+"\n", htmltpl.EscapeString(desc)))
			metaBuilder.WriteString(fmt.Sprintf(`<meta property="og:description" content="%s">`+"\n", htmltpl.EscapeString(desc)))
		}
		metaBuilder.WriteString(fmt.Sprintf(`<meta property="og:title" content="%s">`+"\n", htmltpl.EscapeString(titleText)))
		if ogImg := safeHTTPSURL(doc.SEO.OGImageURL); ogImg != "" {
			metaBuilder.WriteString(fmt.Sprintf(`<meta property="og:image" content="%s">`+"\n", htmltpl.EscapeString(ogImg)))
		}
	}

	safeBrand := v.accentDefault
	if hexColorPattern.MatchString(strings.TrimSpace(brandColor)) {
		safeBrand = strings.TrimSpace(brandColor)
	}
	accentInk := ensureReadableAccent(safeBrand, v.surface, v.accentInkFallbk)
	focusColor := ensureReadableAccent(safeBrand, v.bg, v.focus)
	avatarFill := safeBrand
	if contrastRatio(avatarFill, v.surface) < 1.35 || contrastRatio(avatarFill, v.bg) < 1.35 {
		avatarFill = v.accentDefault
	}
	onBrand := pickContrastForeground(avatarFill)
	if contrastRatio(onBrand, avatarFill) < 4.5 {
		avatarFill = v.accentDefault
		onBrand = pickContrastForeground(avatarFill)
	}

	var avatarHTML string
	if !protected {
		if av := safeHTTPSURL(doc.Profile.AvatarURL); av != "" {
			avatarHTML = fmt.Sprintf(`<img class="avatar" src="%s" alt="%s 的头像" loading="lazy" referrerpolicy="no-referrer">`,
				htmltpl.EscapeString(av), htmltpl.EscapeString(displayName))
		}
	}
	if avatarHTML == "" {
		initial := "?"
		runes := []rune(displayName)
		if len(runes) > 0 {
			initial = string(runes[0])
		}
		avatarHTML = fmt.Sprintf(`<div class="avatar avatar-fallback" aria-hidden="true">%s</div>`, htmltpl.EscapeString(initial))
	}

	bioTextHTML := ""
	if strings.TrimSpace(doc.Profile.BioText) != "" {
		bioTextHTML = fmt.Sprintf(`<p class="bio-text">%s</p>`, htmltpl.EscapeString(strings.TrimSpace(doc.Profile.BioText)))
	}

	// 每套主题独立头部结构
	var headerHTML string
	escName := htmltpl.EscapeString(displayName)
	escEyebrow := htmltpl.EscapeString(v.eyebrowLabel)
	switch v.headerStyle {
	case "centered_halo":
		headerHTML = fmt.Sprintf(`<header class="profile"><div class="profile-eyebrow">%s</div><div style="margin-bottom:14px"><div class="avatar-wrap">%s</div></div><h1>%s</h1>%s</header>`, escEyebrow, avatarHTML, escName, bioTextHTML)
	case "glass_panel":
		headerHTML = fmt.Sprintf(`<header class="profile profile-panel"><div class="profile-eyebrow" style="font-size:12px;color:var(--accent-ink);margin-bottom:10px">%s</div>%s<h1>%s</h1>%s</header>`, escEyebrow, avatarHTML, escName, bioTextHTML)
	case "masthead":
		headerHTML = fmt.Sprintf(`<header class="profile"><div class="masthead-row"><span>%s</span><span>精选辑</span></div><div class="masthead-main">%s<div class="head-copy"><h1>%s</h1>%s</div></div></header>`, escEyebrow, avatarHTML, escName, bioTextHTML)
	case "bento_hero":
		headerHTML = fmt.Sprintf(`<header class="profile-bento">%s<div class="head-copy"><h1>%s</h1>%s</div></header>`, avatarHTML, escName, bioTextHTML)
	case "brutal_block":
		headerHTML = fmt.Sprintf(`<header class="profile-brutal"><div class="brutal-top">%s<div class="head-copy"><div style="display:inline-block;background:#111111;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;margin-bottom:8px">%s</div><h1>%s</h1>%s</div></div></header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "sunset_banner":
		headerHTML = fmt.Sprintf(`<header class="profile-sunset"><div class="sunset-bar" aria-hidden="true"></div><div class="sunset-body">%s<h1>%s</h1>%s</div></header>`, avatarHTML, escName, bioTextHTML)
	case "stationery":
		headerHTML = fmt.Sprintf(`<header class="profile-note"><div class="note-stamp-row">%s<span class="note-stamp">%s</span></div><h1>%s</h1>%s</header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "gallery_plaque":
		headerHTML = fmt.Sprintf(`<header class="profile-gallery"><div class="gallery-mat">%s</div><div style="font-size:11px;letter-spacing:0.18em;color:var(--muted);margin-bottom:8px">%s</div><h1>%s</h1>%s</header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "business_split":
		headerHTML = fmt.Sprintf(`<header class="biz-deck"><div class="biz-split"><div class="head-copy"><div style="font-size:11px;letter-spacing:0.12em;color:var(--accent-ink);font-weight:700;margin-bottom:6px">%s</div><h1>%s</h1>%s</div>%s</div><div class="biz-meta-line"><span>公开主页卡片</span><span aria-hidden="true">·</span><span>安全链接直达</span></div></header>`, escEyebrow, escName, bioTextHTML, avatarHTML)
	case "podcast_cover":
		headerHTML = fmt.Sprintf(`<header class="pod-head">%s<div class="head-copy"><span class="pod-badge">%s</span><h1>%s</h1>%s</div></header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "catalog_banner":
		headerHTML = fmt.Sprintf(`<header class="cat-head"><div class="head-copy"><div style="font-size:11px;color:var(--accent-ink);font-weight:700;letter-spacing:0.08em;margin-bottom:4px">%s</div><h1>%s</h1>%s</div>%s</header>`, escEyebrow, escName, bioTextHTML, avatarHTML)
	case "monograph_frame":
		headerHTML = fmt.Sprintf(`<header class="mono-head"><div class="film-frame">%s</div><div style="font-size:11px;letter-spacing:0.2em;color:var(--muted);margin-bottom:8px">%s</div><h1>%s</h1>%s</header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "booklist_spine":
		headerHTML = fmt.Sprintf(`<header class="book-head">%s<div style="font-size:11px;letter-spacing:0.14em;color:var(--accent-ink);font-weight:700;margin-bottom:6px">%s</div><h1>%s</h1>%s</header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "schedule_header":
		headerHTML = fmt.Sprintf(`<header class="sched-head">%s<div class="head-copy"><div style="display:inline-flex;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--surface-alt);color:var(--accent-ink);margin-bottom:6px">%s</div><h1>%s</h1>%s</div></header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "resume_a4":
		headerHTML = fmt.Sprintf(`<header class="resume-head"><div class="head-copy"><div style="font-size:11px;letter-spacing:0.14em;color:var(--muted);margin-bottom:6px">%s</div><h1>%s</h1>%s</div>%s</header>`, escEyebrow, escName, bioTextHTML, avatarHTML)
	case "vinyl_cover":
		headerHTML = fmt.Sprintf(`<header class="vinyl-head"><div class="sleeve-group">%s<div class="vinyl-disc" aria-hidden="true"></div></div><div class="head-copy"><div style="font-size:11px;letter-spacing:0.16em;color:var(--accent-ink);font-weight:700;margin-bottom:6px">%s</div><h1>%s</h1>%s</div></header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "archive_head":
		headerHTML = fmt.Sprintf(`<header class="archive-head"><div class="head-copy"><div style="font-family:%s;font-size:11px;color:var(--muted);letter-spacing:0.1em;margin-bottom:4px">%s</div><h1>%s</h1>%s</div>%s</header>`, bioSystemMono, escEyebrow, escName, bioTextHTML, avatarHTML)
	case "notice_board":
		headerHTML = fmt.Sprintf(`<header class="notice-head">%s<div class="head-copy"><div style="font-size:11px;color:var(--accent-ink);font-weight:700;margin-bottom:4px">%s</div><h1>%s</h1>%s</div></header>`, avatarHTML, escEyebrow, escName, bioTextHTML)
	case "journal_stamp":
		headerHTML = fmt.Sprintf(`<header class="journal-head"><div class="postmark" aria-hidden="true">手记</div><div class="polaroid">%s</div><div class="head-copy"><h1>%s</h1>%s</div></header>`, avatarHTML, escName, bioTextHTML)
	default:
		headerHTML = fmt.Sprintf(`<header class="profile">%s<h1>%s</h1>%s</header>`, avatarHTML, escName, bioTextHTML)
	}

	var blocksHTML strings.Builder
	// 预先过滤可见且处于时间窗内的块，用于在双列/便当布局下消除奇数块空洞且保持 DOM Tab 顺序完全一致
	visibleBlocks := make([]BioBlock, 0, len(doc.Blocks))
	for _, blk := range doc.Blocks {
		if blk.Visible && isBlockInWindow(blk, now) {
			visibleBlocks = append(visibleBlocks, blk)
		}
	}
	isFullRowBlock := func(blk BioBlock) bool {
		return blk.GridSpan == 2 || blk.Type == "heading" || blk.Type == "divider" || blk.Type == "social_bar"
	}
	autoSpanFull := make([]bool, len(visibleBlocks))
	if layout == "grid_2col" || layout == "bento" {
		runStart := -1
		for i, blk := range visibleBlocks {
			if isFullRowBlock(blk) {
				if runStart >= 0 && (i-runStart)%2 == 1 {
					autoSpanFull[i-1] = true
				}
				runStart = -1
			} else if runStart < 0 {
				runStart = i
			}
		}
		if runStart >= 0 && (len(visibleBlocks)-runStart)%2 == 1 {
			autoSpanFull[len(visibleBlocks)-1] = true
		}
	}

	visibleCardIdx := 0
	for bi, blk := range visibleBlocks {
		spanClass := ""
		if isFullRowBlock(blk) || autoSpanFull[bi] {
			spanClass = " span-2"
		}
		windowBadge := ""
		if strings.TrimSpace(blk.EndAt) != "" {
			if endT, err := time.Parse(time.RFC3339, strings.TrimSpace(blk.EndAt)); err == nil {
				windowBadge = fmt.Sprintf(`<span class="window-tag">截止 %s</span>`, endT.UTC().Format("01-02"))
			}
		}

		extIcon := `<svg class="link-ext" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`
		if v.showPlayBadge {
			extIcon = `<span class="play-dot" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>`
		}

		wrapStart := ""
		wrapEnd := ""
		if v.timelineRail && (blk.Type == "link" || blk.Type == "file_card" || blk.Type == "embed_media") {
			wrapStart = `<div class="tl-item` + spanClass + `"><span class="tl-node" aria-hidden="true"></span>`
			wrapEnd = `</div>`
			spanClass = ""
		}

		formatRowIdx := func(n int) string {
			if !v.useIndexedRows {
				return ""
			}
			if v.indexDigits == 3 {
				return fmt.Sprintf(`<span class="row-idx">%03d</span>`, n)
			}
			return fmt.Sprintf(`<span class="row-idx">%02d</span>`, n)
		}

		pinBadge := ""
		pinClass := ""
		if v.pinFirstCard && visibleCardIdx == 0 && (blk.Type == "link" || blk.Type == "file_card" || blk.Type == "embed_media") {
			pinBadge = `<span class="pin-tag">置顶</span>`
			pinClass = " card-pinned"
		}

		switch blk.Type {
		case "link":
			var d struct {
				Label string `json:"label"`
				URL   string `json:"url"`
				Icon  string `json:"icon"`
			}
			if err := json.Unmarshal(blk.Data, &d); err != nil {
				continue
			}
			href := safeHTTPOrHTTPSURL(d.URL)
			if href == "" {
				continue
			}
			visibleCardIdx++
			label := htmltpl.EscapeString(strings.TrimSpace(d.Label))
			idxHTML := formatRowIdx(visibleCardIdx)
			if themeID == "works_index" {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item link-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow">%s<span class="link-label">%s</span><span class="idx-kind">LINK</span></a>`+"\n",
					htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(href), idxHTML, label,
				))
			} else if v.showCatalogTag {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item link-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><div class="catalog-slot"><span>条目</span><span>外部直达</span></div><div class="link-label" style="font-weight:600">%s</div><div class="catalog-foot"><span>查看详情</span>%s</div></a>`+"\n",
					htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(href), label, extIcon,
				))
			} else if themeID == "music_album" {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item link-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><span class="card-main-row">%s<span class="link-label">%s</span></span><span class="track-kind">LINK</span></a>`+"\n",
					htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(href), idxHTML, label,
				))
			} else {
				extraRight := extIcon
				if v.timelineRail && windowBadge != "" {
					extraRight = `<span style="display:inline-flex;align-items:center;gap:8px;flex-shrink:0">` + windowBadge + extIcon + `</span>`
				}
				blocksHTML.WriteString(fmt.Sprintf(
					`%s<a class="card card-item link-card btn-%s%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><span class="card-main-row">%s%s<span class="link-label">%s</span></span>%s</a>%s`+"\n",
					wrapStart, htmltpl.EscapeString(btnStyle), pinClass, spanClass, htmltpl.EscapeString(href), idxHTML, pinBadge, label, extraRight, wrapEnd,
				))
			}

		case "heading":
			var d struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(blk.Data, &d); err != nil || strings.TrimSpace(d.Text) == "" {
				continue
			}
			blocksHTML.WriteString(fmt.Sprintf(`<h2 class="blk-heading%s">%s</h2>`+"\n", spanClass, htmltpl.EscapeString(strings.TrimSpace(d.Text))))

		case "divider":
			var d struct {
				Label string `json:"label"`
			}
			_ = json.Unmarshal(blk.Data, &d)
			if strings.TrimSpace(d.Label) != "" {
				blocksHTML.WriteString(fmt.Sprintf(`<div class="blk-divider%s" role="separator"><span>%s</span></div>`+"\n", spanClass, htmltpl.EscapeString(strings.TrimSpace(d.Label))))
			} else {
				blocksHTML.WriteString(fmt.Sprintf(`<hr class="blk-hr%s">`+"\n", spanClass))
			}

		case "social_bar":
			var d struct {
				Links []struct {
					Label   string `json:"label"`
					Network string `json:"network"`
					URL     string `json:"url"`
				} `json:"links"`
			}
			if err := json.Unmarshal(blk.Data, &d); err != nil || len(d.Links) == 0 {
				continue
			}
			blocksHTML.WriteString(fmt.Sprintf(`<nav class="social-bar%s" aria-label="社交链接">`, spanClass))
			for _, sl := range d.Links {
				href := safeHTTPSURL(sl.URL)
				if href == "" {
					continue
				}
				label := strings.TrimSpace(sl.Label)
				if label == "" {
					label = sl.Network
				}
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="social-chip" href="%s" target="_blank" rel="noopener noreferrer nofollow">%s</a>`,
					htmltpl.EscapeString(href), htmltpl.EscapeString(label),
				))
			}
			blocksHTML.WriteString("</nav>\n")

		case "file_card":
			var d struct {
				ResourceID string `json:"resource_id"`
				Label      string `json:"label"`
			}
			if err := json.Unmarshal(blk.Data, &d); err != nil {
				continue
			}
			visibleCardIdx++
			fURL, ok := fileURLs[strings.TrimSpace(d.ResourceID)]
			rawLabel := strings.TrimSpace(d.Label)
			if rawLabel == "" {
				rawLabel = "下载共享文件"
			}
			label := htmltpl.EscapeString(rawLabel)
			idxHTML := formatRowIdx(visibleCardIdx)
			if !ok {
				if themeID == "works_index" {
					blocksHTML.WriteString(fmt.Sprintf(
						`<div class="card card-item file-card file-disabled%s%s">%s<span class="link-label">%s</span><span class="idx-kind">暂不可用</span></div>`+"\n",
						pinClass, spanClass, idxHTML, label,
					))
				} else if v.showCatalogTag {
					blocksHTML.WriteString(fmt.Sprintf(
						`<div class="card card-item file-card file-disabled%s%s"><div class="catalog-slot"><span>文件</span><span>暂不可用</span></div><div class="link-label" style="font-weight:600">%s</div><div class="catalog-foot" style="color:var(--muted)"><span>当前不可访问</span><span class="dot" aria-hidden="true"></span></div></div>`+"\n",
						pinClass, spanClass, label,
					))
				} else {
					blocksHTML.WriteString(fmt.Sprintf(
						`%s<div class="card card-item file-card file-disabled%s%s"><span class="card-main-row">%s%s<span>%s</span></span><span class="pill-tag"><span class="dot" aria-hidden="true"></span>暂不可用</span></div>%s`+"\n",
						wrapStart, pinClass, spanClass, idxHTML, pinBadge, label, wrapEnd,
					))
				}
				continue
			}
			if themeID == "works_index" {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item file-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer">%s<span class="link-label">%s</span><span class="idx-kind">FILE</span></a>`+"\n",
					htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(fURL), idxHTML, label,
				))
			} else if v.showCatalogTag {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item file-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer"><div class="catalog-slot"><span>文件</span><span>可下载</span></div><div class="link-label" style="font-weight:600">%s</div><div class="catalog-foot"><span>获取文件</span><span class="dot dot-ok" aria-hidden="true"></span></div></a>`+"\n",
					htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(fURL), label,
				))
			} else {
				blocksHTML.WriteString(fmt.Sprintf(
					`%s<a class="card card-item file-card btn-%s%s%s" href="%s" target="_blank" rel="noopener noreferrer"><span class="card-main-row">%s%s<span class="link-label">%s</span></span><span class="pill-tag"><span class="dot dot-ok" aria-hidden="true"></span>文件</span></a>%s`+"\n",
					wrapStart, htmltpl.EscapeString(btnStyle), pinClass, spanClass, htmltpl.EscapeString(fURL), idxHTML, pinBadge, label, wrapEnd,
				))
			}

		case "embed_media":
			var d struct {
				Provider string `json:"provider"`
				VideoID  string `json:"video_id"`
			}
			if err := json.Unmarshal(blk.Data, &d); err != nil || !videoIDSafePattern.MatchString(d.VideoID) {
				continue
			}
			var providerName, watchURL string
			switch d.Provider {
			case "youtube":
				providerName = "YouTube"
				watchURL = "https://www.youtube.com/watch?v=" + url.QueryEscape(d.VideoID)
			case "vimeo":
				providerName = "Vimeo"
				watchURL = "https://vimeo.com/" + url.QueryEscape(d.VideoID)
			default:
				continue
			}
			visibleCardIdx++
			idxHTML := formatRowIdx(visibleCardIdx)
			if themeID == "works_index" {
				blocksHTML.WriteString(fmt.Sprintf(
					`<a class="card card-item media-card%s" href="%s" target="_blank" rel="noopener noreferrer nofollow">%s<span class="link-label">点击前往 %s 安全观看</span><span class="idx-kind">MEDIA</span></a>`+"\n",
					spanClass, htmltpl.EscapeString(watchURL), idxHTML, htmltpl.EscapeString(providerName),
				))
			} else {
				blocksHTML.WriteString(fmt.Sprintf(
					`%s<a class="card card-item media-card%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><div class="card-main-row" style="flex:1">%s%s<div class="media-copy"><div class="media-meta"><span class="dot" aria-hidden="true"></span>%s 外部视频</div><div class="media-title">点击前往 %s 安全观看</div><div class="media-sub">为保护隐私，本页不自动加载第三方播放器</div></div></div>%s</a>%s`+"\n",
					wrapStart, pinClass, spanClass, htmltpl.EscapeString(watchURL), idxHTML, pinBadge, htmltpl.EscapeString(providerName), htmltpl.EscapeString(providerName), extIcon, wrapEnd,
				))
			}
		}
	}

	if strings.TrimSpace(brand) == "" {
		brand = "Linketic"
	}
	footerClass := "bio-footer"
	if themeID == "music_album" {
		footerClass = "bio-footer bio-footer-mono"
	}
	footerInner := fmt.Sprintf(`<span>由 %s 强力驱动</span><span class="sep" aria-hidden="true">·</span><a href="/_lk/report">举报异常主页</a>`, htmltpl.EscapeString(brand))
	if hideBrand {
		footerInner = `<a href="/_lk/report">举报异常主页</a>`
	}
	footerHTML := fmt.Sprintf(`<footer class="%s">%s</footer>`, footerClass, footerInner)

	indexBarHTML := ""
	if v.showIndexHead {
		indexBarHTML = `<div class="index-head-bar"><span>序号</span><span>条目名称</span><span style="text-align:right">类型</span></div>` + "\n"
	}

	mainOpen := `<main class="wrap">`
	mainClose := `</main>`
	bodyInner := headerHTML + "\n" + indexBarHTML + fmt.Sprintf(`<section class="grid layout-%s" aria-label="主页内容">%s</section>`, htmltpl.EscapeString(layout), "\n"+blocksHTML.String()) + "\n" + footerHTML
	if themeID == "club_notice" {
		bodyInner = `<div class="board-stripe" aria-hidden="true"></div><div class="board-inner">` + bodyInner + `</div>`
	}

	return fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
%s%s<title>%s</title>
<style>
:root{color-scheme:%s;--bg:%s;--surface:%s;--surface-alt:%s;--surface-hover:%s;--ink:%s;--muted:%s;--border:%s;--border-strong:%s;--brand:%s;--accent-ink:%s;--focus:%s;--ok:%s;--on-brand:%s;--ease-out:cubic-bezier(0.23,1,0.32,1)}
*{box-sizing:border-box}
html{min-height:100%%}
body{margin:0;min-height:100vh;overflow-x:hidden;background-color:var(--bg);color:var(--ink);font:14px/1.68 %s;padding:44px 16px 56px}
.wrap{max-width:%s;margin:0 auto}
.profile{text-align:center;margin-bottom:28px;padding:0 6px}
.avatar{width:84px;height:84px;border-radius:50%%;object-fit:cover;display:block;margin:0 auto 14px;border:1px solid var(--border);background:var(--surface-alt)}
.avatar-fallback{display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:700;background:var(--brand);color:var(--on-brand);border:1px solid var(--border)}
h1{font-size:24px;font-weight:700;margin:0 0 8px;line-height:1.28;letter-spacing:-0.015em;word-break:break-word;text-wrap:balance;color:var(--ink)}
.bio-text{margin:0 auto;max-width:48ch;color:var(--muted);font-size:14px;line-height:1.68;white-space:pre-line;word-break:break-word}
.head-copy{min-width:0}
.grid{display:grid;gap:10px;grid-template-columns:1fr}
.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:repeat(2,minmax(0,1fr))}
.span-2{grid-column:1 / -1}
@media(max-width:520px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}body{padding:26px 12px 42px}h1{font-size:21px}}
.card{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:48px;padding:13px 16px;background:var(--surface);color:var(--ink);border:1px solid var(--border);border-radius:%s;text-decoration:none;font-weight:500;font-size:14px;line-height:1.5;transition:border-color 150ms var(--ease-out),background-color 150ms var(--ease-out),box-shadow 150ms var(--ease-out);word-break:break-word;min-width:0}
@media(hover:hover) and (pointer:fine){.card:hover{background:var(--surface-hover);border-color:var(--border-strong)}}
.card:focus-visible,.social-chip:focus-visible,.bio-footer a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.btn-pill{border-radius:999px;padding-left:20px;padding-right:18px}
.btn-rounded{border-radius:10px}
.btn-sharp{border-radius:2px}
.btn-outline{background:transparent;border:1.5px solid var(--ink);color:var(--ink);box-shadow:none}
.btn-shadow{box-shadow:0 6px 18px rgba(15,23,42,0.12)}
.card-main-row{display:inline-flex;align-items:center;gap:10px;min-width:0}
.link-label{min-width:0;overflow-wrap:anywhere}
.link-ext{color:var(--muted);flex-shrink:0}
@media(hover:hover) and (pointer:fine){.card:hover .link-ext{color:var(--ink)}}
.blk-heading{font-size:13px;font-weight:600;margin:16px 2px 2px;color:var(--muted);line-height:1.4;word-break:break-word}
.blk-divider{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:13px;line-height:1.5;margin:10px 0}
.blk-divider::before,.blk-divider::after{content:"";flex:1;height:1px;background:var(--border)}
.blk-hr{border:none;border-top:1px solid var(--border);margin:10px 0}
.social-bar{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:8px 0}
.social-chip{min-height:36px;display:inline-flex;align-items:center;padding:6px 14px;border-radius:999px;background:var(--surface);border:1px solid var(--border);color:var(--ink);text-decoration:none;font-size:13px;font-weight:500;line-height:1.4;transition:border-color 150ms var(--ease-out),background-color 150ms var(--ease-out)}
@media(hover:hover) and (pointer:fine){.social-chip:hover{background:var(--surface-hover);border-color:var(--border-strong)}}
.pill-tag{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;line-height:1;padding:5px 9px;border-radius:999px;background:var(--surface-alt);border:1px solid var(--border);color:var(--muted);flex-shrink:0;white-space:nowrap}
.dot{width:6px;height:6px;border-radius:50%%;background:var(--muted);flex-shrink:0}
.dot-ok{background:var(--ok)}
.file-disabled{opacity:.7;cursor:not-allowed}
.media-card{padding:14px 16px;align-items:center}
.media-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.media-meta{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);font-weight:500}
.media-title{font-size:14px;font-weight:600;color:var(--ink)}
.media-sub{font-size:12.5px;color:var(--muted)}
.bio-footer{margin-top:34px;padding-top:16px;border-top:1px solid var(--border);text-align:center;font-size:13px;line-height:1.55;color:var(--muted);display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px}
.bio-footer .sep{opacity:0.6}
.bio-footer a{color:var(--accent-ink);text-decoration:underline;text-underline-offset:3px}
.bio-footer-mono{font-family:`+bioSystemMono+`;font-size:12px;letter-spacing:0.04em}
%s
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none !important;transition-duration:0.01ms !important;scroll-behavior:auto !important}}
@media(forced-colors:active){.card,.social-chip,.profile-panel,.profile-bento,.profile-brutal,.biz-deck,.pod-head,.cat-head,.sched-head,.journal-head,.notice-head{background:Canvas;color:CanvasText;border:1px solid CanvasText;box-shadow:none}.card:focus-visible,.social-chip:focus-visible,.bio-footer a:focus-visible{outline:2px solid Highlight}.bio-footer a{color:LinkText}}
</style>
</head>
<body data-theme="%s" class="theme-%s">
%s
%s
%s
</body>
</html>`,
		faviconTag,
		metaBuilder.String(),
		htmltpl.EscapeString(titleText),
		v.scheme, v.bg, v.surface, v.surfaceAlt, v.surfaceHover, v.ink, v.muted, v.border, v.borderStrong, avatarFill, accentInk, focusColor, v.ok, onBrand,
		v.fontFamily,
		v.maxWidth,
		v.cardRadius,
		v.extraCSS,
		htmltpl.EscapeString(themeID), htmltpl.EscapeString(themeID),
		mainOpen, bodyInner, mainClose,
	)
}
