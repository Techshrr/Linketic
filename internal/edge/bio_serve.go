package edge

import (
	"context"
	"encoding/json"
	"fmt"
	htmltpl "html"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

// BioDoc 对应线上已审通过的 resources.payload（contracts/schemas/Bio.json v1）。
type BioDoc struct {
	SchemaVersion int        `json:"schema_version"`
	Profile       BioProfile `json:"profile"`
	Theme         BioTheme   `json:"theme"`
	Blocks        []BioBlock `json:"blocks"`
	SEO           *BioSEO    `json:"seo,omitempty"`
}

type BioProfile struct {
	DisplayName string `json:"display_name"`
	BioText     string `json:"bio_text,omitempty"`
	AvatarURL   string `json:"avatar_url,omitempty"`
}

type BioTheme struct {
	PresetID             string `json:"preset_id"`
	Layout               string `json:"layout"`
	BrandColor           string `json:"brand_color,omitempty"`
	ButtonStyle          string `json:"button_style,omitempty"`
	HidePlatformBranding bool   `json:"hide_platform_branding,omitempty"`
}

type BioBlock struct {
	ID       string          `json:"id"`
	Type     string          `json:"type"`
	Visible  bool            `json:"visible"`
	Data     json.RawMessage `json:"data"`
	StartAt  string          `json:"start_at,omitempty"`
	EndAt    string          `json:"end_at,omitempty"`
	GridSpan int             `json:"grid_span,omitempty"`
}

type BioSEO struct {
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	OGImageURL  string `json:"og_image_url,omitempty"`
	NoIndex     bool   `json:"no_index,omitempty"`
}

var (
	hexColorPattern    = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	videoIDSafePattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{3,64}$`)
)

func (s *Service) serveBioResource(w http.ResponseWriter, r *http.Request, entry RouteEntry, protected bool) {
	if r.Method == http.MethodHead {
		setSafeVisitorHeaders(w)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		return
	}

	resUUID, err := uuid.Parse(entry.ResourceID)
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	// 每次实时回源读取线上快照、套餐 tier/limits 与扩展主题/去品牌权益（AT-045：绝不信任缓存或前端开关；封禁空间拒发 ENG-P0-03）
	var (
		wsID       uuid.UUID
		payloadRaw []byte
		limitsRaw  []byte
		tier       string
	)
	err = s.Pool.QueryRow(r.Context(), `
		SELECT r.workspace_id, r.payload, pv.limits, pv.tier
		FROM resources r
		JOIN workspaces w ON w.id = r.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE r.id = $1 AND w.state = 'active' AND w.region = $2
	`, resUUID, s.Config.Region).Scan(&wsID, &payloadRaw, &limitsRaw, &tier)
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	var doc BioDoc
	if err := json.Unmarshal(payloadRaw, &doc); err != nil || doc.SchemaVersion != 1 {
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "主页暂不可用", "该个人主页尚未完成发布或内容格式异常。")
		return
	}

	// 实时核验空间套餐 hide_brand 与扩展主题权益（无权益或未知主题安全回退至 minimal_light）
	hideBrand := doc.Theme.HidePlatformBranding && hasHideBrandEntitlement(limitsRaw)
	theme := "minimal_light"
	presetCandidate := strings.TrimSpace(doc.Theme.PresetID)
	if isFreeBioPresetID(presetCandidate) {
		theme = presetCandidate
	} else if isValidBioPresetID(presetCandidate) && hasPremiumBioThemesEntitlement(r.Context(), s.Pool, wsID, tier, limitsRaw) {
		theme = presetCandidate
	}

	// 预解析 file_card 对应的同空间合法共享地址（仍走文件域权限校验）
	fileURLs := s.resolveBioFileCardURLs(r.Context(), wsID, doc.Blocks)
	layout := "list"
	switch doc.Theme.Layout {
	case "grid_2col", "bento":
		layout = doc.Theme.Layout
	}
	brandColor := "#1649c6"
	if theme == "carbon_dark" {
		brandColor = "#60a5fa"
	} else if allExtendedBioThemeIDs[theme] {
		brandColor = ""
	}
	if hexColorPattern.MatchString(strings.TrimSpace(doc.Theme.BrandColor)) {
		brandColor = strings.TrimSpace(doc.Theme.BrandColor)
	}
	btnStyle := "rounded"
	switch doc.Theme.ButtonStyle {
	case "pill", "rounded", "sharp", "outline", "shadow":
		btnStyle = doc.Theme.ButtonStyle
	}

	pageHTML := renderBioHTMLWithBrandAndFavicon(doc, theme, layout, brandColor, btnStyle, hideBrand, protected, fileURLs, time.Now().UTC(), s.brandName(r), s.faviconLinkHTML(r))

	// 公开/已解锁 Bio 可见页面计入 view 事件（HEAD 不进入此处）
	entry.WorkspaceID = wsID.String()
	entry.RetentionDays = parseRetentionDays(limitsRaw)
	entry.Kind = "bio"
	s.emitAnalyticsEvent(r, entry, "view", isPreviewBotUA(r.UserAgent()), 0, "")

	// 安全 CSP：禁止任何脚本与任意第三方 iframe；允许 https 图片加载头像
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(pageHTML))
}

func hasHideBrandEntitlement(limitsRaw []byte) bool {
	if len(limitsRaw) == 0 {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal(limitsRaw, &m); err != nil {
		return false
	}
	v, ok := m["hide_brand"]
	if !ok {
		return false
	}
	b, ok := v.(bool)
	return ok && b
}

func (s *Service) resolveBioFileCardURLs(ctx context.Context, wsID uuid.UUID, blocks []BioBlock) map[string]string {
	result := make(map[string]string)
	var ids []uuid.UUID
	seen := make(map[uuid.UUID]struct{})
	for _, blk := range blocks {
		if blk.Type != "file_card" || !blk.Visible {
			continue
		}
		var d struct {
			ResourceID string `json:"resource_id"`
		}
		if err := json.Unmarshal(blk.Data, &d); err != nil {
			continue
		}
		uid, err := uuid.Parse(strings.TrimSpace(d.ResourceID))
		if err != nil {
			continue
		}
		if _, ok := seen[uid]; !ok {
			seen[uid] = struct{}{}
			ids = append(ids, uid)
		}
	}
	if len(ids) == 0 {
		return result
	}

	scheme := "https"
	if s.Config.IsDevOrTest() {
		scheme = "http"
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT r.id, d.hostname, a.slug
		FROM resources r
		JOIN addresses a ON a.resource_id = r.id AND a.status = 'primary'
		JOIN domains d ON d.id = a.domain_id AND d.state = 'active'
		JOIN files f ON f.id = r.file_id AND f.workspace_id = r.workspace_id
		WHERE r.workspace_id = $1
		  AND r.id = ANY($2)
		  AND r.kind = 'file'
		  AND r.state = 'active'
		  AND r.review = 'approved'
		  AND f.scan = 'clean'
		  AND f.deleted_at IS NULL
	`, wsID, ids)
	if err != nil {
		return result
	}
	defer rows.Close()
	for rows.Next() {
		var rid uuid.UUID
		var host, slug string
		if err := rows.Scan(&rid, &host, &slug); err == nil {
			result[rid.String()] = fmt.Sprintf("%s://%s/%s", scheme, host, slug)
		}
	}
	return result
}

func isBlockInWindow(b BioBlock, now time.Time) bool {
	if strings.TrimSpace(b.StartAt) != "" {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(b.StartAt)); err == nil && now.Before(t) {
			return false
		}
	}
	if strings.TrimSpace(b.EndAt) != "" {
		if t, err := time.Parse(time.RFC3339, strings.TrimSpace(b.EndAt)); err == nil && !now.Before(t) {
			return false
		}
	}
	return true
}

func safeHTTPSURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return ""
	}
	return u.String()
}

func safeHTTPOrHTTPSURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return ""
	}
	return u.String()
}

func renderBioHTML(doc BioDoc, theme, layout, brandColor, btnStyle string, hideBrand, protected bool, fileURLs map[string]string, now time.Time) string {
	return renderBioHTMLWithBrand(doc, theme, layout, brandColor, btnStyle, hideBrand, protected, fileURLs, now, "Linketic")
}

func renderBioHTMLWithBrand(doc BioDoc, theme, layout, brandColor, btnStyle string, hideBrand, protected bool, fileURLs map[string]string, now time.Time, brand string) string {
	return renderBioHTMLWithBrandAndFavicon(doc, theme, layout, brandColor, btnStyle, hideBrand, protected, fileURLs, now, brand, "")
}

func renderBioHTMLWithBrandAndFavicon(doc BioDoc, theme, layout, brandColor, btnStyle string, hideBrand, protected bool, fileURLs map[string]string, now time.Time, brand, faviconTag string) string {
	// T03–T21 扩展主题走独立结构渲染器；T01 minimal_light 与 T02 carbon_dark 保持 100% 回归一致。
	if allExtendedBioThemeIDs[theme] {
		return renderExtendedBioHTML(doc, theme, layout, brandColor, btnStyle, hideBrand, protected, fileURLs, now, brand, faviconTag)
	}
	displayName := strings.TrimSpace(doc.Profile.DisplayName)
	if displayName == "" {
		displayName = "个人主页"
	}
	titleText := displayName
	if !protected && doc.SEO != nil && strings.TrimSpace(doc.SEO.Title) != "" {
		titleText = strings.TrimSpace(doc.SEO.Title)
	}

	// 受保护或声明 no_index 时严禁输出公开 SEO/OG 且禁止抓取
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

	var blocksHTML strings.Builder
	for _, blk := range doc.Blocks {
		if !blk.Visible || !isBlockInWindow(blk, now) {
			continue
		}
		spanClass := ""
		if blk.GridSpan == 2 || blk.Type == "heading" || blk.Type == "divider" || blk.Type == "social_bar" {
			spanClass = " span-2"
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
			blocksHTML.WriteString(fmt.Sprintf(
				`<a class="card link-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><span class="link-label">%s</span><svg class="link-ext" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></a>`+"\n",
				htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(href), htmltpl.EscapeString(strings.TrimSpace(d.Label)),
			))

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
			fURL, ok := fileURLs[strings.TrimSpace(d.ResourceID)]
			label := strings.TrimSpace(d.Label)
			if label == "" {
				label = "下载共享文件"
			}
			if !ok {
				blocksHTML.WriteString(fmt.Sprintf(
					`<div class="card file-card file-disabled%s"><span class="card-main-row"><svg class="card-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg><span>%s</span></span><span class="pill-tag"><span class="dot" aria-hidden="true"></span>暂不可用</span></div>`+"\n",
					spanClass, htmltpl.EscapeString(label),
				))
				continue
			}
			blocksHTML.WriteString(fmt.Sprintf(
				`<a class="card file-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer"><span class="card-main-row"><svg class="card-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M12 12v6"/><path d="m9.5 15.5 2.5 2.5 2.5-2.5"/></svg><span>%s</span></span><span class="pill-tag"><span class="dot dot-ok" aria-hidden="true"></span>文件</span></a>`+"\n",
				htmltpl.EscapeString(btnStyle), spanClass, htmltpl.EscapeString(fURL), htmltpl.EscapeString(label),
			))

		case "embed_media":
			// 安全铁律：绝不自动加载第三方 iframe；仅渲染安全提示封面卡片，由用户主动点击前往外部视频站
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
			blocksHTML.WriteString(fmt.Sprintf(
				`<a class="card media-card%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><div class="media-copy"><div class="media-meta"><span class="dot" aria-hidden="true"></span>%s 外部视频</div><div class="media-title">点击前往 %s 安全观看</div><div class="media-sub">为保护隐私，本页不自动加载第三方播放器</div></div><svg class="link-ext" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></a>`+"\n",
				spanClass, htmltpl.EscapeString(watchURL), htmltpl.EscapeString(providerName), htmltpl.EscapeString(providerName),
			))
		}
	}

	if strings.TrimSpace(brand) == "" {
		brand = "Linketic"
	}
	footerHTML := fmt.Sprintf(`<footer class="bio-footer"><span>由 %s 强力驱动</span><span class="sep" aria-hidden="true">·</span><a href="/_lk/report">举报异常主页</a></footer>`, htmltpl.EscapeString(brand))
	if hideBrand {
		footerHTML = `<footer class="bio-footer"><a href="/_lk/report">举报异常主页</a></footer>`
	}

	// 明暗双主题：minimal_light / carbon_dark（干净中性画布 + 锐利单层卡片）
	scheme := "light"
	bg := "#f4f5f7"
	surface := "#ffffff"
	surfaceHover := "#f9fafb"
	ink := "#111827"
	muted := "#6b7280"
	border := "#e5e7eb"
	borderHover := "#d1d5db"
	accentInk := "#2563eb"
	focus := "#2563eb"
	ok := "#15803d"
	onBrand := "#ffffff"
	cardShadow := "0 1px 2px rgba(17,24,39,0.05)"
	cardShadowHover := "0 4px 12px rgba(17,24,39,0.08)"

	if theme == "carbon_dark" {
		scheme = "dark"
		bg = "#08090A"
		surface = "#111318"
		surfaceHover = "#171A21"
		ink = "#f3f4f6"
		muted = "#9ca3af"
		border = "rgba(255,255,255,0.08)"
		borderHover = "rgba(255,255,255,0.16)"
		accentInk = "#93c5fd"
		focus = "#60a5fa"
		ok = "#4ade80"
		onBrand = "#ffffff"
		cardShadow = "inset 0 1px 0 rgba(255,255,255,0.06),0 8px 24px rgba(0,0,0,0.36)"
		cardShadowHover = "inset 0 1px 0 rgba(255,255,255,0.1),0 12px 28px rgba(0,0,0,0.5)"
		if brandColor == "#60a5fa" || brandColor == "#1649c6" {
			brandColor = "#3b82f6"
		}
	} else if brandColor == "#1649c6" {
		brandColor = "#2563eb"
	}

	return fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
%s%s<title>%s</title>
<style>
:root{color-scheme:%s;--bg:%s;--surface:%s;--surface-hover:%s;--ink:%s;--muted:%s;--border:%s;--border-hover:%s;--brand:%s;--accent-ink:%s;--focus:%s;--ok:%s;--on-brand:%s;--shadow-card:%s;--shadow-hover:%s;--ease-out:cubic-bezier(0.23,1,0.32,1)}
*{box-sizing:border-box}
::selection{background:color-mix(in srgb,var(--focus) 16%%,transparent);color:var(--ink)}
html{min-height:100%%}
body{margin:0;min-height:100vh;overflow-x:hidden;background-color:var(--bg);color:var(--ink);font:14px/1.68 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif;padding:48px 16px 56px}
.wrap{max-width:580px;margin:0 auto;animation:lk-rise 180ms var(--ease-out) both}
.profile{text-align:center;margin-bottom:32px;padding:0 8px}
.avatar{width:88px;height:88px;border-radius:50%%;object-fit:cover;display:block;margin:0 auto 16px;border:1px solid var(--border);box-shadow:var(--shadow-card)}
.avatar-fallback{display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:600;background:var(--brand);color:var(--on-brand);border-color:transparent}
h1{font-size:24px;font-weight:650;margin:0 0 10px;line-height:1.28;letter-spacing:-0.02em;word-break:break-word;text-wrap:balance;color:var(--ink)}
.bio-text{margin:0 auto;max-width:46ch;color:var(--muted);font-size:14px;line-height:1.68;white-space:pre-line;word-break:break-word}
.grid{display:grid;gap:10px;grid-template-columns:1fr}
.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:repeat(2,minmax(0,1fr))}
.span-2{grid-column:1 / -1}
@media(max-width:520px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}body{padding:32px 14px 44px}.avatar{width:80px;height:80px}h1{font-size:21px}}
.card{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:50px;padding:13px 16px;background:var(--surface);color:var(--ink);border:1px solid var(--border);text-decoration:none;font-weight:500;font-size:14px;line-height:1.5;box-shadow:var(--shadow-card);transition:border-color 150ms var(--ease-out),background-color 150ms var(--ease-out),box-shadow 150ms var(--ease-out),transform 140ms var(--ease-out);word-break:break-word}
@media(hover:hover) and (pointer:fine){.card:hover{background:var(--surface-hover);border-color:var(--border-hover);box-shadow:var(--shadow-hover);transform:translateY(-1px)}}
.card:active{transform:scale(0.985)}
.card:focus-visible,.social-chip:focus-visible,.bio-footer a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.btn-pill{border-radius:999px;padding-left:20px;padding-right:18px}
.btn-rounded{border-radius:10px}
.btn-sharp{border-radius:4px}
.btn-outline{border-radius:10px;background:transparent;border:1px solid var(--ink);color:var(--ink);box-shadow:none}
.btn-shadow{border-radius:10px;box-shadow:var(--shadow-hover)}
.card-main-row{display:inline-flex;align-items:center;gap:10px;min-width:0}
.card-ico{color:var(--muted);flex-shrink:0}
.link-label{min-width:0}
.link-ext{color:var(--muted);flex-shrink:0;transition:color 150ms var(--ease-out)}
@media(hover:hover) and (pointer:fine){.card:hover .link-ext{color:var(--ink)}}
.blk-heading{font-size:13px;font-weight:600;margin:18px 2px 2px;color:var(--muted);line-height:1.4}
.blk-divider{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:13px;line-height:1.5;margin:12px 0}
.blk-divider::before,.blk-divider::after{content:"";flex:1;height:1px;background:var(--border)}
.blk-hr{border:none;border-top:1px solid var(--border);margin:12px 0}
.social-bar{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:8px 0}
.social-chip{min-height:36px;display:inline-flex;align-items:center;padding:6px 14px;border-radius:999px;background:var(--surface);border:1px solid var(--border);color:var(--ink);text-decoration:none;font-size:13px;font-weight:500;line-height:1.4;box-shadow:var(--shadow-card);transition:border-color 150ms var(--ease-out),background-color 150ms var(--ease-out),transform 140ms var(--ease-out)}
@media(hover:hover) and (pointer:fine){.social-chip:hover{background:var(--surface-hover);border-color:var(--border-hover);transform:translateY(-1px)}}
.social-chip:active{transform:scale(0.985)}
.pill-tag{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;line-height:1;padding:5px 9px;border-radius:999px;background:var(--surface);border:1px solid var(--border);color:var(--muted);flex-shrink:0;white-space:nowrap}
.dot{width:6px;height:6px;border-radius:50%%;background:var(--muted);flex-shrink:0}
.dot-ok{background:var(--ok)}
.file-disabled{opacity:.65;cursor:not-allowed}
.media-card{border-radius:10px;padding:14px 16px;align-items:center}
.media-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.media-meta{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);font-weight:500;line-height:1.4}
.media-title{font-size:14px;font-weight:600;color:var(--ink);line-height:1.45}
.media-sub{font-size:13px;color:var(--muted);font-weight:400;line-height:1.55}
.bio-footer{margin-top:40px;padding-top:18px;border-top:1px solid var(--border);text-align:center;font-size:13px;line-height:1.55;color:var(--muted);display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px}
.bio-footer .sep{opacity:0.6}
.bio-footer a{color:var(--accent-ink);text-decoration:underline;text-underline-offset:3px;transition:color 150ms var(--ease-out)}
@media(hover:hover) and (pointer:fine){.bio-footer a:hover{color:var(--ink)}}
@keyframes lk-rise{from{opacity:0.92;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
@media(prefers-reduced-motion:reduce){.wrap{animation:none}.card:hover,.card:active,.social-chip:hover,.social-chip:active{transform:none}.card,.social-chip,.link-ext,.bio-footer a{transition-duration:100ms;transition-property:opacity,color,background-color,border-color}}
</style>
</head>
<body>
<main class="wrap">
<header class="profile">
%s
<h1>%s</h1>
%s
</header>
<section class="grid layout-%s" aria-label="主页内容">
%s</section>
%s
</main>
</body>
</html>`,
		faviconTag,
		metaBuilder.String(),
		htmltpl.EscapeString(titleText),
		scheme, bg, surface, surfaceHover, ink, muted, border, borderHover, brandColor, accentInk, focus, ok, onBrand, cardShadow, cardShadowHover,
		avatarHTML,
		htmltpl.EscapeString(displayName),
		bioTextHTML,
		htmltpl.EscapeString(layout),
		blocksHTML.String(),
		footerHTML,
	)
}
