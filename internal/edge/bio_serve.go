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

	// 每次实时回源读取线上快照与套餐 hide_brand 权益（AT-045：绝不信任缓存或前端开关；封禁空间拒发 ENG-P0-03）
	var (
		wsID       uuid.UUID
		payloadRaw []byte
		limitsRaw  []byte
	)
	err = s.Pool.QueryRow(r.Context(), `
		SELECT r.workspace_id, r.payload, pv.limits
		FROM resources r
		JOIN workspaces w ON w.id = r.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE r.id = $1 AND w.state = 'active' AND w.region = $2
	`, resUUID, s.Config.Region).Scan(&wsID, &payloadRaw, &limitsRaw)
	if err != nil {
		s.renderServiceUnavailable(w, r)
		return
	}

	var doc BioDoc
	if err := json.Unmarshal(payloadRaw, &doc); err != nil || doc.SchemaVersion != 1 {
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "主页暂不可用", "该个人主页尚未完成发布或内容格式异常。")
		return
	}

	// 实时核验空间套餐 hide_brand 权益
	hideBrand := doc.Theme.HidePlatformBranding && hasHideBrandEntitlement(limitsRaw)

	// 预解析 file_card 对应的同空间合法共享地址（仍走文件域权限校验）
	fileURLs := s.resolveBioFileCardURLs(r.Context(), wsID, doc.Blocks)

	// 主题严格收敛到 V1 已发布的两套主题
	theme := "minimal_light"
	if doc.Theme.PresetID == "carbon_dark" {
		theme = "carbon_dark"
	}
	layout := "list"
	switch doc.Theme.Layout {
	case "grid_2col", "bento":
		layout = doc.Theme.Layout
	}
	brandColor := "#1649c6"
	if theme == "carbon_dark" {
		brandColor = "#60a5fa"
	}
	if hexColorPattern.MatchString(strings.TrimSpace(doc.Theme.BrandColor)) {
		brandColor = strings.TrimSpace(doc.Theme.BrandColor)
	}
	btnStyle := "rounded"
	switch doc.Theme.ButtonStyle {
	case "pill", "rounded", "sharp", "outline", "shadow":
		btnStyle = doc.Theme.ButtonStyle
	}

	pageHTML := renderBioHTML(doc, theme, layout, brandColor, btnStyle, hideBrand, protected, fileURLs, time.Now().UTC())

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
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; frame-ancestors 'none'")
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
				`<a class="card link-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><span class="link-label">%s</span><svg class="link-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg></a>`+"\n",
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
					`<div class="card file-card file-disabled%s"><span>%s</span><span class="badge-muted">暂不可用</span></div>`+"\n",
					spanClass, htmltpl.EscapeString(label),
				))
				continue
			}
			blocksHTML.WriteString(fmt.Sprintf(
				`<a class="card file-card btn-%s%s" href="%s" target="_blank" rel="noopener noreferrer"><span>%s</span><span class="badge-file">文件</span></a>`+"\n",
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
				`<a class="card media-card%s" href="%s" target="_blank" rel="noopener noreferrer nofollow"><div class="media-badge">%s 外部视频</div><div class="media-title">点击前往 %s 安全观看</div><div class="media-sub">为保护隐私，本页不自动加载第三方播放器</div></a>`+"\n",
				spanClass, htmltpl.EscapeString(watchURL), htmltpl.EscapeString(providerName), htmltpl.EscapeString(providerName),
			))
		}
	}

	footerHTML := `<footer class="bio-footer"><span>由 Linketic 强力驱动</span> · <a href="/_lk/report">举报异常主页</a></footer>`
	if hideBrand {
		footerHTML = `<footer class="bio-footer"><a href="/_lk/report">举报异常主页</a></footer>`
	}

	bg, surface, ink, muted, border := "#f4f6fa", "#ffffff", "#172033", "#475569", "#dce1e9"
	if theme == "carbon_dark" {
		// 统一对齐主站 tokens.css 暗色高对比色板（>8:1）
		bg, surface, ink, muted, border = "#10141c", "#171e2a", "#f2f5fa", "#b6c3d6", "#2b3547"
		if brandColor == "#60a5fa" || brandColor == "#1649c6" {
			brandColor = "#a0bbff"
		}
	}

	return fmt.Sprintf(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
%s<title>%s</title>
<style>
:root{--bg:%s;--surface:%s;--ink:%s;--muted:%s;--border:%s;--brand:%s}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:24px 16px 40px}
.wrap{max-width:640px;margin:0 auto}
.profile{text-align:center;margin-bottom:24px}
.avatar{width:88px;height:88px;border-radius:50%%;object-fit:cover;border:2px solid var(--border);margin:0 auto 14px;display:block}
.avatar-fallback{display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:700;background:var(--brand);color:#fff;border-color:transparent}
h1{font-size:24px;margin:0 0 8px;word-break:break-word}
.bio-text{margin:0 auto;max-width:480px;color:var(--muted);font-size:15px;white-space:pre-line;word-break:break-word}
.grid{display:grid;gap:12px;grid-template-columns:1fr}
.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:repeat(2,minmax(0,1fr))}
.span-2{grid-column:1 / -1}
@media(max-width:520px){.grid.layout-grid_2col,.grid.layout-bento{grid-template-columns:1fr}.wrap{padding:0}body{padding:20px 12px 32px}}
.card{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;background:var(--surface);color:var(--ink);border:1px solid var(--border);text-decoration:none;font-weight:600;transition:transform 140ms cubic-bezier(0.23,1,0.32,1),border-color 140ms cubic-bezier(0.23,1,0.32,1);word-break:break-word}
@media(hover:hover) and (pointer:fine){.card:hover{border-color:var(--brand);transform:translateY(-1px)}}
.card:active{transform:scale(0.98)}
.card:focus-visible,.social-chip:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.btn-pill{border-radius:999px}
.btn-rounded{border-radius:12px}
.btn-sharp{border-radius:2px}
.btn-outline{border-radius:12px;background:transparent;border:2px solid var(--brand);color:var(--ink)}
.btn-shadow{border-radius:12px;box-shadow:3px 3px 0 var(--brand)}
.link-arrow{color:var(--brand);flex-shrink:0}
.blk-heading{font-size:15px;font-weight:700;margin:12px 2px 2px;color:var(--muted)}
.blk-divider{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:13px;margin:8px 0}
.blk-divider::before,.blk-divider::after{content:"";flex:1;height:1px;background:var(--border)}
.blk-hr{border:none;border-top:1px solid var(--border);margin:10px 0}
.social-bar{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:4px 0}
.social-chip{padding:7px 14px;border-radius:999px;background:var(--surface);border:1px solid var(--border);color:var(--ink);text-decoration:none;font-size:14px;font-weight:500;transition:transform 140ms cubic-bezier(0.23,1,0.32,1),border-color 140ms cubic-bezier(0.23,1,0.32,1),color 140ms cubic-bezier(0.23,1,0.32,1)}
@media(hover:hover) and (pointer:fine){.social-chip:hover{border-color:var(--brand);color:var(--brand)}}
.social-chip:active{transform:scale(0.97)}
.badge-file,.badge-muted{font-size:12px;padding:2px 8px;border-radius:999px;flex-shrink:0}
.badge-file{background:var(--brand);color:#fff}
.badge-muted{background:var(--border);color:var(--muted)}
.file-disabled{opacity:.65;cursor:not-allowed}
.media-card{flex-direction:column;align-items:flex-start;gap:4px;border-radius:12px}
.media-badge{font-size:12px;color:var(--brand);font-weight:700}
.media-title{font-size:15px;font-weight:600}
.media-sub{font-size:13px;color:var(--muted);font-weight:400}
.bio-footer{margin-top:32px;padding-top:14px;border-top:1px solid var(--border);text-align:center;font-size:13px;color:var(--muted)}
.bio-footer a{color:var(--brand);text-decoration:underline;text-underline-offset:3px}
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
		metaBuilder.String(),
		htmltpl.EscapeString(titleText),
		bg, surface, ink, muted, border, brandColor,
		avatarHTML,
		htmltpl.EscapeString(displayName),
		bioTextHTML,
		htmltpl.EscapeString(layout),
		blocksHTML.String(),
		footerHTML,
	)
}
