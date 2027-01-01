package staff

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	htmltpl "html"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/settings"
)

// publicMarketingPages 为官网对外公开且允许搜索引擎收录的核心页面清单（与 apps/web/src/pages/sitemap.xml.ts 保持一致）。
var publicMarketingPages = []struct {
	Path     string
	Title    string
	Summary  string
	Priority string
	Freq     string
}{
	{Path: "/", Title: "首页", Summary: "一个链接，分享网址、文件、文本和主页。", Priority: "1.0", Freq: "weekly"},
	{Path: "/products/links", Title: "短网址与二维码", Summary: "短网址、动态二维码、公开范围与别名管理。", Priority: "0.9", Freq: "weekly"},
	{Path: "/products/files", Title: "受控文件分发", Summary: "分片上传、安全扫描、断点续传与外链解耦机制。", Priority: "0.9", Freq: "weekly"},
	{Path: "/products/text", Title: "文本与阅后即焚", Summary: "加密文本分享、Markdown 安全渲染与防预取阅后即焚。", Priority: "0.9", Freq: "weekly"},
	{Path: "/products/bio", Title: "创作者主页 Bio", Summary: "草稿与发布分离、双套主题、键盘排序与自有域名根路径绑定。", Priority: "0.9", Freq: "weekly"},
	{Path: "/solutions/teams", Title: "团队协作方案", Summary: "多租户空间、品牌域名、4 角色权限、审计日志与离职交接。", Priority: "0.8", Freq: "weekly"},
	{Path: "/solutions/developers", Title: "开发者方案", Summary: "受控文件交付、一次性敏感文本与带幂等及强 ETag 的 REST API。", Priority: "0.8", Freq: "weekly"},
	{Path: "/solutions/creators", Title: "创作者方案", Summary: "移动端与键盘编排 Bio 聚合主页，分离草稿与线上版本。", Priority: "0.8", Freq: "weekly"},
	{Path: "/pricing", Title: "套餐与定价", Summary: "透明的多租户套餐配额、保留天数与企业定制说明。", Priority: "0.9", Freq: "weekly"},
	{Path: "/developers", Title: "开发者中心", Summary: "API 接入示例、请求签名与集成快速上手。", Priority: "0.8", Freq: "weekly"},
	{Path: "/docs", Title: "API 文档与规范", Summary: "REST API 鉴权、CSRF、幂等键、ETag 乐观锁、游标分页与错误码。", Priority: "0.8", Freq: "weekly"},
	{Path: "/help", Title: "帮助中心", Summary: "常见问题解答与快速上手指南。", Priority: "0.8", Freq: "weekly"},
	{Path: "/changelog", Title: "更新日志", Summary: "平台版本演进与能力发布记录。", Priority: "0.7", Freq: "weekly"},
	{Path: "/status", Title: "服务状态", Summary: "公开核心服务运行健康状态。", Priority: "0.6", Freq: "daily"},
	{Path: "/abuse", Title: "举报违规链接", Summary: "免登录提交滥用或违规内容举报。", Priority: "0.6", Freq: "monthly"},
	{Path: "/contact", Title: "联系我们", Summary: "技术支持、商业合作与投诉举报渠道。", Priority: "0.6", Freq: "monthly"},
}

type publishedLegalMeta struct {
	Slug      string
	Title     string
	UpdatedAt string
}

func (s *Service) seoCanonicalOrigin(v settings.SEOValue) string {
	cur := strings.TrimRight(strings.TrimSpace(s.Config.WebOrigin), "/")
	saved := strings.TrimRight(strings.TrimSpace(v.CanonicalOrigin), "/")
	if saved == "" || !v.CanonicalOriginCustom {
		if cur != "" {
			return cur
		}
	}
	return saved
}

func (s *Service) publishedLegalPages(ctx context.Context) []publishedLegalMeta {
	if s.Pool == nil {
		return nil
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT slug, title, updated_at
		FROM legal_doc_overrides
		WHERE published = true
		ORDER BY slug ASC
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := make([]publishedLegalMeta, 0, len(settings.LegalDocSlugs))
	for rows.Next() {
		var slug, title string
		var ts time.Time
		if rows.Scan(&slug, &title, &ts) == nil && settings.IsValidLegalSlug(slug) {
			out = append(out, publishedLegalMeta{
				Slug:      slug,
				Title:     nonEmptyStr(title, settings.DefaultLegalTitle(slug)),
				UpdatedAt: ts.UTC().Format("2006-01-02"),
			})
		}
	}
	return out
}

// BuildRobotsTXT 动态生成覆盖主流及 AI 爬虫策略的 robots.txt。
func (s *Service) BuildRobotsTXT(ctx context.Context) string {
	var v settings.SEOValue
	if s.Settings != nil {
		v, _, _ = s.Settings.GetSEO(ctx)
	} else {
		v.AllowIndexing = true
		v.AICrawlerPolicy = "allow_all"
	}
	origin := s.seoCanonicalOrigin(v)
	policy, _ := settings.NormalizeAICrawlerPolicy(v.AICrawlerPolicy, v.AllowAICrawlers)

	var b strings.Builder
	brand := nonEmptyStr(s.Config.BrandName, "Linketic")
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		brand = nonEmptyStr(g.BrandName, brand)
	}
	b.WriteString("# " + brand + " robots.txt (dynamic)\n")
	if !v.AllowIndexing {
		b.WriteString("User-agent: *\n")
		b.WriteString("Disallow: /\n\n")
	} else {
		b.WriteString("User-agent: *\n")
		b.WriteString("Allow: /\n")
		b.WriteString("Disallow: /api/\n")
		b.WriteString("Disallow: /_seo/\n")
		b.WriteString("Disallow: /callbacks/\n\n")

		for _, ua := range []string{"Googlebot", "Bingbot", "Baiduspider", "Sogou web spider", "Bytespider"} {
			b.WriteString("User-agent: " + ua + "\nAllow: /\n\n")
		}
	}

	aiSearchBots := []string{"OAI-SearchBot", "PerplexityBot", "Claude-SearchBot", "DuckAssistBot"}
	aiTrainingBots := []string{"GPTBot", "ClaudeBot", "Google-Extended", "Applebot-Extended", "CCBot", "Meta-ExternalAgent"}

	if !v.AllowIndexing || policy == "disallow_all" {
		for _, bot := range append(aiSearchBots, aiTrainingBots...) {
			b.WriteString("User-agent: " + bot + "\nDisallow: /\n\n")
		}
	} else if policy == "search_only" {
		for _, bot := range aiSearchBots {
			b.WriteString("User-agent: " + bot + "\nAllow: /\n\n")
		}
		for _, bot := range aiTrainingBots {
			b.WriteString("User-agent: " + bot + "\nDisallow: /\n\n")
		}
	} else {
		for _, bot := range append(aiSearchBots, aiTrainingBots...) {
			b.WriteString("User-agent: " + bot + "\nAllow: /\n\n")
		}
	}

	b.WriteString("Sitemap: " + origin + "/sitemap.xml\n")
	return b.String()
}

type sitemapURLSet struct {
	XMLName xml.Name     `xml:"urlset"`
	Xmlns   string       `xml:"xmlns,attr"`
	URLs    []sitemapURL `xml:"url"`
}

type sitemapURL struct {
	Loc        string `xml:"loc"`
	LastMod    string `xml:"lastmod,omitempty"`
	ChangeFreq string `xml:"changefreq,omitempty"`
	Priority   string `xml:"priority,omitempty"`
}

// BuildSitemapXML 动态生成包含公开页与已发布法律文档的 sitemap.xml。
func (s *Service) BuildSitemapXML(ctx context.Context) string {
	var v settings.SEOValue
	var updatedAt *time.Time
	if s.Settings != nil {
		v, _, updatedAt = s.Settings.GetSEO(ctx)
	} else {
		v.AllowIndexing = true
	}
	origin := s.seoCanonicalOrigin(v)
	defaultLastMod := time.Now().UTC().Format("2006-01-02")
	if updatedAt != nil {
		defaultLastMod = updatedAt.UTC().Format("2006-01-02")
	}

	urls := make([]sitemapURL, 0, len(publicMarketingPages)+len(settings.LegalDocSlugs))
	for _, p := range publicMarketingPages {
		urls = append(urls, sitemapURL{
			Loc:        origin + p.Path,
			LastMod:    defaultLastMod,
			ChangeFreq: p.Freq,
			Priority:   p.Priority,
		})
	}
	for _, doc := range s.publishedLegalPages(ctx) {
		urls = append(urls, sitemapURL{
			Loc:        origin + "/legal/" + doc.Slug,
			LastMod:    doc.UpdatedAt,
			ChangeFreq: "monthly",
			Priority:   "0.4",
		})
	}
	doc := sitemapURLSet{
		Xmlns: "http://www.sitemaps.org/schemas/sitemap/0.9",
		URLs:  urls,
	}
	raw, err := xml.MarshalIndent(doc, "", "  ")
	if err != nil {
		return xml.Header + `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>`
	}
	return xml.Header + string(raw) + "\n"
}

// BuildLLMSTXT 动态生成简洁版 llms.txt（符合 llms.txt 规范）。
func (s *Service) BuildLLMSTXT(ctx context.Context) string {
	brand := nonEmptyStr(s.Config.BrandName, "Linketic")
	var v settings.SEOValue
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(ctx)
		brand = nonEmptyStr(g.BrandName, brand)
		v, _, _ = s.Settings.GetSEO(ctx)
	}
	origin := s.seoCanonicalOrigin(v)
	summary := nonEmptyStr(v.LLMSSummary, v.MetaDescription)

	var b strings.Builder
	b.WriteString("# " + brand + "\n\n")
	if summary != "" {
		b.WriteString("> " + summary + "\n\n")
	}
	if strings.TrimSpace(v.GeoEntitySummary) != "" {
		b.WriteString("## 平台定位\n\n")
		b.WriteString(strings.TrimSpace(v.GeoEntitySummary) + "\n\n")
	}
	if strings.TrimSpace(v.GeoTargetAudience) != "" {
		b.WriteString("适用人群：" + strings.TrimSpace(v.GeoTargetAudience) + "\n\n")
	}
	if len(v.GeoKeyCapabilities) > 0 {
		b.WriteString("## 核心能力\n\n")
		for _, capItem := range v.GeoKeyCapabilities {
			b.WriteString("- " + capItem + "\n")
		}
		b.WriteString("\n")
	}
	b.WriteString("## 公开页面\n\n")
	for _, p := range publicMarketingPages {
		b.WriteString(fmt.Sprintf("- [%s](%s%s): %s\n", p.Title, origin, p.Path, p.Summary))
	}
	b.WriteString("\n")

	if legals := s.publishedLegalPages(ctx); len(legals) > 0 {
		b.WriteString("## 法律与合规文档\n\n")
		for _, doc := range legals {
			b.WriteString(fmt.Sprintf("- [%s](%s/legal/%s)（更新于 %s）\n", doc.Title, origin, doc.Slug, doc.UpdatedAt))
		}
		b.WriteString("\n")
	}
	b.WriteString("## 扩展文档\n\n")
	b.WriteString(fmt.Sprintf("- [完整说明 (llms-full.txt)](%s/llms-full.txt)\n", origin))
	b.WriteString(fmt.Sprintf("- [站点地图 (sitemap.xml)](%s/sitemap.xml)\n", origin))
	return b.String()
}

// BuildLLMSFullTXT 动态生成完整版 llms-full.txt（含 GEO 实体、FAQ、公开页面与已发布法律文档）。
func (s *Service) BuildLLMSFullTXT(ctx context.Context) string {
	var b strings.Builder
	b.WriteString(s.BuildLLMSTXT(ctx))
	b.WriteString("\n")

	if s.Settings != nil {
		v, _, _ := s.Settings.GetSEO(ctx)
		if len(v.GeoSameAs) > 0 {
			b.WriteString("## 官方链接与实体关联\n\n")
			for _, u := range v.GeoSameAs {
				b.WriteString("- " + u + "\n")
			}
			b.WriteString("\n")
		}
		if len(v.GeoFaqs) > 0 {
			b.WriteString("## 常见问题（FAQ）\n\n")
			for _, faq := range v.GeoFaqs {
				b.WriteString("### " + faq.Question + "\n\n")
				b.WriteString(faq.Answer + "\n\n")
			}
		}
		if len(v.PageOverrides) > 0 {
			origin := s.seoCanonicalOrigin(v)
			b.WriteString("## 页面说明覆盖\n\n")
			for _, ov := range v.PageOverrides {
				b.WriteString(fmt.Sprintf("- %s%s — %s：%s\n", origin, ov.Path, ov.Title, ov.Description))
			}
			b.WriteString("\n")
		}
	}
	return b.String()
}

// BuildSEOChecklist 生成 SEO 与 GEO 体检打分项（0-100）。
func (s *Service) BuildSEOChecklist(ctx context.Context) ([]map[string]any, int) {
	var v settings.SEOValue
	var ba settings.BrandAssetsPublic
	if s.Settings != nil {
		v, _, _ = s.Settings.GetSEO(ctx)
		ba = s.Settings.BuildBrandAssetsPublic(ctx)
	}
	effOG := v.OGImageURL
	if s.Settings != nil {
		effOG = s.Settings.ResolveEffectiveOGImage(ctx, v.OGImageURL, ba)
	}
	effCanonical := s.seoCanonicalOrigin(v)
	checks := []struct {
		key, label, hint string
		weight           int
		ok               bool
	}{
		{"site_title", "站点标题已填写且长度合理（1-60 字）", "建议控制在 60 字以内，避免搜索结果截断。", 15, len([]rune(strings.TrimSpace(v.SiteTitle))) > 0 && len([]rune(strings.TrimSpace(v.SiteTitle))) <= 60},
		{"meta_description", "Meta 描述完整（≥30 字）", "有助于搜索引擎与 AI 摘要准确理解站点定位。", 15, len([]rune(strings.TrimSpace(v.MetaDescription))) >= 30},
		{"canonical_origin", "规范站点域名（Canonical Origin）已配置", "用于生成 sitemap.xml、canonical 与 JSON-LD 绝对链接。", 15, strings.HasPrefix(effCanonical, "https://") || strings.HasPrefix(effCanonical, "http://")},
		{"og_image", "社交分享封面（OG Image）已配置或上传", "可在品牌资产中上传 og_image 或手动填写链接。", 10, strings.TrimSpace(effOG) != ""},
		{"favicon", "站点图标（Favicon）已上传品牌资产", "建议上传 PNG/ICO/SVG 格式的清晰图标。", 10, ba.FaviconURL != ""},
		{"brand_logo", "浅色主 Logo 已上传（用于 JSON-LD 与邮件）", "提升品牌在搜索富结果与邮件中的识别度。", 10, ba.LogoLightURL != ""},
		{"allow_indexing", "已开启允许搜索引擎收录", "若为正式上线站点，建议保持开启。", 5, v.AllowIndexing},
		{"geo_entity", "GEO 实体摘要与核心能力已完善", "填写实体简介与至少 2 项核心能力，便于 AI 搜索引擎引用。", 10, strings.TrimSpace(v.GeoEntitySummary) != "" && len(v.GeoKeyCapabilities) >= 2},
		{"geo_faqs", "GEO 常见问题（FAQPage JSON-LD）已配置", "至少配置 2 条结构化问答有助于生成 FAQPage Schema。", 10, len(v.GeoFaqs) >= 2},
	}
	score := 0
	items := make([]map[string]any, 0, len(checks))
	for _, c := range checks {
		if c.ok {
			score += c.weight
		}
		items = append(items, map[string]any{
			"key":    c.key,
			"label":  c.label,
			"hint":   c.hint,
			"weight": c.weight,
			"passed": c.ok,
		})
	}
	return items, score
}

// HandleRobotsTXT 处理 GET /robots.txt。
func (s *Service) HandleRobotsTXT(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=600")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(s.BuildRobotsTXT(r.Context())))
	}
}

// HandleSitemapXML 处理 GET /sitemap.xml。
func (s *Service) HandleSitemapXML(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=600")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(s.BuildSitemapXML(r.Context())))
	}
}

// HandleLLMSTXT 处理 GET /llms.txt。
func (s *Service) HandleLLMSTXT(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=600")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(s.BuildLLMSTXT(r.Context())))
	}
}

// HandleLLMSFullTXT 处理 GET /llms-full.txt。
func (s *Service) HandleLLMSFullTXT(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=600")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(s.BuildLLMSFullTXT(r.Context())))
	}
}

// HandleSEOPreview 处理 GET /api/v1/staff/settings/seo/preview。
func (s *Service) HandleSEOPreview(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops", "security"); !ok {
		return
	}
	if !s.ensureSettings(w, r) {
		return
	}
	checklist, score := s.BuildSEOChecklist(r.Context())
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"score":         score,
		"checklist":     checklist,
		"robots_txt":    s.BuildRobotsTXT(r.Context()),
		"sitemap_xml":   s.BuildSitemapXML(r.Context()),
		"llms_txt":      s.BuildLLMSTXT(r.Context()),
		"llms_full_txt": s.BuildLLMSFullTXT(r.Context()),
	})
}

var (
	htmlHeadSectionRe = regexp.MustCompile(`(?is)<head\b[^>]*>.*?</head>`)
	htmlTitleTagRe    = regexp.MustCompile(`(?is)<title>.*?</title>`)
	htmlHeadCloseRe   = regexp.MustCompile(`(?is)</head>`)
	htmlMetaTagRe     = regexp.MustCompile(`(?is)<meta\b[^>]*>[ \t]*\r?\n?`)
	htmlLinkTagRe     = regexp.MustCompile(`(?is)<link\b[^>]*>[ \t]*\r?\n?`)
	htmlScriptTagRe   = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>[ \t]*\r?\n?`)
	htmlAttrNameRe    = regexp.MustCompile(`(?i)\sname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))`)
	htmlAttrContentRe = regexp.MustCompile(`(?i)\scontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))`)
	htmlAttrPropRe    = regexp.MustCompile(`(?i)\sproperty\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))`)
	htmlAttrRelRe     = regexp.MustCompile(`(?i)\srel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))`)
	htmlAttrTypeRe    = regexp.MustCompile(`(?i)\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))`)
	seoInjectedStart  = "<!-- linketic-seo-start -->"
	seoInjectedEnd    = "<!-- linketic-seo-end -->"
	seoBlockRe        = regexp.MustCompile(`(?is)<!-- linketic-seo-start -->.*?<!-- linketic-seo-end -->[ \t]*\r?\n?`)
)

func extractHTMLAttrValue(re *regexp.Regexp, openTag string) string {
	m := re.FindStringSubmatch(openTag)
	if len(m) == 0 {
		return ""
	}
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			return strings.ToLower(strings.TrimSpace(m[i]))
		}
	}
	return ""
}

func scriptOpenTag(scriptElem string) string {
	if idx := strings.IndexByte(scriptElem, '>'); idx >= 0 {
		return scriptElem[:idx+1]
	}
	return scriptElem
}

func stripDuplicateSEOHeadTags(head string, removeMetaNames, removeMetaProps, removeLinkRels map[string]bool, removeLDJSON bool) string {
	out := htmlMetaTagRe.ReplaceAllStringFunc(head, func(tag string) string {
		if name := extractHTMLAttrValue(htmlAttrNameRe, tag); name != "" && removeMetaNames[name] {
			return ""
		}
		if prop := extractHTMLAttrValue(htmlAttrPropRe, tag); prop != "" && removeMetaProps[prop] {
			return ""
		}
		return tag
	})
	out = htmlLinkTagRe.ReplaceAllStringFunc(out, func(tag string) string {
		if rel := extractHTMLAttrValue(htmlAttrRelRe, tag); rel != "" && removeLinkRels[rel] {
			return ""
		}
		return tag
	})
	if removeLDJSON {
		out = htmlScriptTagRe.ReplaceAllStringFunc(out, func(elem string) string {
			typ := extractHTMLAttrValue(htmlAttrTypeRe, scriptOpenTag(elem))
			if typ == "application/ld+json" {
				return ""
			}
			return elem
		})
	}
	return out
}

// ResolveWebDistDir 返回官网静态产物目录（默认 /app/static/web，兼容 Docker 镜像 /app/static-src/web）。
func ResolveWebDistDir() string {
	if d := strings.TrimSpace(os.Getenv("WEB_DIST_DIR")); d != "" {
		return d
	}
	if _, err := os.Stat("/app/static/web"); err == nil {
		return "/app/static/web"
	}
	if _, err := os.Stat("/app/static-src/web"); err == nil {
		return "/app/static-src/web"
	}
	return "/app/static/web"
}

// resolveSafeWebHTMLPath 严格校验请求路径并定位官网静态 HTML 文件，杜绝路径穿越。
func resolveSafeWebHTMLPath(distDir, reqPath string) (string, bool) {
	cleanBase, err := filepath.Abs(distDir)
	if err != nil {
		return "", false
	}
	raw := strings.TrimSpace(reqPath)
	if raw == "" {
		raw = "/"
	}
	if strings.ContainsAny(raw, "\x00\r\n\\") || strings.Contains(raw, "..") {
		return "", false
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	rel := strings.TrimPrefix(filepath.Clean(raw), string(filepath.Separator))
	if rel == "." {
		rel = ""
	}
	// 白名单后缀检查：仅允许无后缀路由或 .html / .htm
	if ext := strings.ToLower(filepath.Ext(rel)); ext != "" && ext != ".html" && ext != ".htm" {
		return "", false
	}

	candidates := make([]string, 0, 4)
	if rel == "" {
		candidates = append(candidates, filepath.Join(cleanBase, "index.html"))
	} else if strings.HasSuffix(strings.ToLower(rel), ".html") || strings.HasSuffix(strings.ToLower(rel), ".htm") {
		candidates = append(candidates, filepath.Join(cleanBase, rel))
	} else {
		candidates = append(candidates,
			filepath.Join(cleanBase, rel, "index.html"),
			filepath.Join(cleanBase, rel+".html"),
		)
	}
	for _, cand := range candidates {
		absCand, err := filepath.Abs(cand)
		if err != nil {
			continue
		}
		if absCand != cleanBase && !strings.HasPrefix(absCand, cleanBase+string(filepath.Separator)) {
			continue
		}
		if info, err := os.Stat(absCand); err == nil && !info.IsDir() {
			return absCand, true
		}
	}
	return "", false
}

func extractRawHTMLAttrValue(re *regexp.Regexp, openTag string) string {
	m := re.FindStringSubmatch(openTag)
	if len(m) == 0 {
		return ""
	}
	for i := 1; i < len(m); i++ {
		if m[i] != "" {
			return strings.TrimSpace(htmltpl.UnescapeString(m[i]))
		}
	}
	return ""
}

func extractExistingTitleAndDesc(htmlContent string) (title, desc string) {
	if m := htmlTitleTagRe.FindString(htmlContent); m != "" {
		inner := strings.TrimPrefix(m, "<title>")
		inner = strings.TrimSuffix(inner, "</title>")
		if idx := strings.IndexByte(m, '>'); idx >= 0 {
			if end := strings.LastIndex(strings.ToLower(m), "</title>"); end > idx {
				inner = m[idx+1 : end]
			}
		}
		title = strings.TrimSpace(htmltpl.UnescapeString(inner))
	}
	for _, tag := range htmlMetaTagRe.FindAllString(htmlContent, -1) {
		if strings.EqualFold(extractHTMLAttrValue(htmlAttrNameRe, tag), "description") {
			desc = extractRawHTMLAttrValue(htmlAttrContentRe, tag)
			if desc != "" {
				break
			}
		}
	}
	return title, desc
}

// InjectSEOIntoHTML 动态向官网静态 HTML <head> 注入最新 Meta、站长验证、OG/Twitter、Favicon 及 JSON-LD。
// 对于非首页（normPath != "/"）且未配置单页 page_overrides 的内页，严格保留静态 HTML 原有的 <title> 和 <meta name="description">，避免全站内页被盖成首页标题。
func InjectSEOIntoHTML(htmlContent, pagePath, brandName string, v settings.SEOValue, ba settings.BrandAssetsPublic, origin string) string {
	return InjectSEOAndMetaIntoHTML(htmlContent, pagePath, brandName, v, ba, nil, origin)
}

// InjectSEOAndMetaIntoHTML 在 InjectSEOIntoHTML 基础上将完整公开运行态 meta 同步写入 window.__LINKETIC_META__。
func InjectSEOAndMetaIntoHTML(htmlContent, pagePath, brandName string, v settings.SEOValue, ba settings.BrandAssetsPublic, meta *metaBootstrapPayload, origin string) string {
	normPath := pagePath
	if normPath == "" {
		normPath = "/"
	}
	if len(normPath) > 1 {
		normPath = strings.TrimRight(normPath, "/")
	}

	origTitle, origDesc := extractExistingTitleAndDesc(htmlContent)
	isHome := normPath == "/"
	hasOverrideTitle := false
	hasOverrideDesc := false
	hasOverrideKeywords := false

	title := nonEmptyStr(v.SiteTitle, brandName)
	keywords := v.MetaKeywords
	description := v.MetaDescription
	for _, ov := range v.PageOverrides {
		if ov.Path == normPath {
			if strings.TrimSpace(ov.Title) != "" {
				title = strings.TrimSpace(ov.Title)
				hasOverrideTitle = true
			}
			if strings.TrimSpace(ov.Keywords) != "" {
				keywords = strings.TrimSpace(ov.Keywords)
				hasOverrideKeywords = true
			}
			if strings.TrimSpace(ov.Description) != "" {
				description = strings.TrimSpace(ov.Description)
				hasOverrideDesc = true
			}
			break
		}
	}
	// 非首页且无单页覆盖时，保留静态内页自身的 <title> 与 <meta name="description">
	if !isHome && !hasOverrideTitle && origTitle != "" {
		title = origTitle
	}
	if !isHome && !hasOverrideDesc && origDesc != "" {
		description = origDesc
	}
	if !isHome && !hasOverrideKeywords {
		keywords = ""
	}
	ogTitle := title
	if isHome || hasOverrideTitle {
		ogTitle = nonEmptyStr(v.OGTitle, title)
	}
	ogDesc := description
	if isHome || hasOverrideDesc {
		ogDesc = nonEmptyStr(v.OGDescription, description)
	}
	ogImage := strings.TrimSpace(v.OGImageURL)
	if settings.IsDefaultOGImage(ogImage, origin) && ba.OGImageURL != "" {
		ogImage = ba.OGImageURL
	}
	twitterCard := v.TwitterCard
	if twitterCard != "summary" && twitterCard != "summary_large_image" {
		twitterCard = "summary_large_image"
	}
	canonicalURL := origin + normPath
	if normPath == "/" {
		canonicalURL = origin + "/"
	}

	var head strings.Builder
	removeMetaNames := map[string]bool{
		"robots":        true,
		"twitter:card":  true,
		"twitter:title": true,
	}
	removeMetaProps := map[string]bool{
		"og:type":  true,
		"og:title": true,
		"og:url":   true,
	}
	removeLinkRels := map[string]bool{
		"canonical": true,
	}
	removeLDJSON := false

	head.WriteString(seoInjectedStart + "\n")
	if description != "" {
		removeMetaNames["description"] = true
		head.WriteString(fmt.Sprintf(`<meta name="description" content="%s">`+"\n", htmltpl.EscapeString(description)))
	}
	if keywords != "" {
		removeMetaNames["keywords"] = true
		head.WriteString(fmt.Sprintf(`<meta name="keywords" content="%s">`+"\n", htmltpl.EscapeString(keywords)))
	}
	if !v.AllowIndexing {
		head.WriteString(`<meta name="robots" content="noindex, nofollow">` + "\n")
	} else {
		head.WriteString(`<meta name="robots" content="index, follow">` + "\n")
	}
	head.WriteString(fmt.Sprintf(`<link rel="canonical" href="%s">`+"\n", htmltpl.EscapeString(canonicalURL)))
	if ba.FaviconURL != "" {
		removeLinkRels["icon"] = true
		head.WriteString(fmt.Sprintf(`<link rel="icon" href="%s">`+"\n", htmltpl.EscapeString(ba.FaviconURL)))
	}
	// SSR 零闪烁品牌引导：隐藏默认字标防闪、预加载自定义浅/深 Logo，并同步注入 window.__LINKETIC_BRAND__ 与 localStorage
	head.WriteString(`<style data-lk-brand-noflash>html[data-has-brand-logo="1"] .lk-brand-fallback,html[data-has-brand-logo="1"] [data-footer-brand-fallback]{display:none!important}</style>` + "\n")
	if lightLogo := strings.TrimSpace(ba.LogoLightURL); lightLogo != "" {
		head.WriteString(fmt.Sprintf(`<link rel="preload" as="image" href="%s">`+"\n", htmltpl.EscapeString(lightLogo)))
	}
	if darkLogo := strings.TrimSpace(ba.LogoDarkURL); darkLogo != "" && darkLogo != strings.TrimSpace(ba.LogoLightURL) {
		head.WriteString(fmt.Sprintf(`<link rel="preload" as="image" href="%s">`+"\n", htmltpl.EscapeString(darkLogo)))
	}
	head.WriteString(`<script data-lk-brand-ssr>` + buildBrandAndMetaBootstrapJS(brandName, ba, meta, false) + `</script>` + "\n")
	if strings.TrimSpace(v.GoogleSiteVerification) != "" {
		removeMetaNames["google-site-verification"] = true
		head.WriteString(fmt.Sprintf(`<meta name="google-site-verification" content="%s">`+"\n", htmltpl.EscapeString(v.GoogleSiteVerification)))
	}
	if strings.TrimSpace(v.BingSiteVerification) != "" {
		removeMetaNames["msvalidate.01"] = true
		head.WriteString(fmt.Sprintf(`<meta name="msvalidate.01" content="%s">`+"\n", htmltpl.EscapeString(v.BingSiteVerification)))
	}
	if strings.TrimSpace(v.BaiduSiteVerification) != "" {
		removeMetaNames["baidu-site-verification"] = true
		head.WriteString(fmt.Sprintf(`<meta name="baidu-site-verification" content="%s">`+"\n", htmltpl.EscapeString(v.BaiduSiteVerification)))
	}
	head.WriteString(`<meta property="og:type" content="website">` + "\n")
	head.WriteString(fmt.Sprintf(`<meta property="og:title" content="%s">`+"\n", htmltpl.EscapeString(ogTitle)))
	if ogDesc != "" {
		removeMetaProps["og:description"] = true
		head.WriteString(fmt.Sprintf(`<meta property="og:description" content="%s">`+"\n", htmltpl.EscapeString(ogDesc)))
	}
	head.WriteString(fmt.Sprintf(`<meta property="og:url" content="%s">`+"\n", htmltpl.EscapeString(canonicalURL)))
	if ogImage != "" {
		removeMetaProps["og:image"] = true
		head.WriteString(fmt.Sprintf(`<meta property="og:image" content="%s">`+"\n", htmltpl.EscapeString(ogImage)))
	}
	head.WriteString(fmt.Sprintf(`<meta name="twitter:card" content="%s">`+"\n", htmltpl.EscapeString(twitterCard)))
	head.WriteString(fmt.Sprintf(`<meta name="twitter:title" content="%s">`+"\n", htmltpl.EscapeString(ogTitle)))
	if ogDesc != "" {
		removeMetaNames["twitter:description"] = true
		head.WriteString(fmt.Sprintf(`<meta name="twitter:description" content="%s">`+"\n", htmltpl.EscapeString(ogDesc)))
	}
	if ogImage != "" {
		removeMetaNames["twitter:image"] = true
		head.WriteString(fmt.Sprintf(`<meta name="twitter:image" content="%s">`+"\n", htmltpl.EscapeString(ogImage)))
	}

	// JSON-LD: Organization + WebSite + SoftwareApplication + FAQPage
	org := map[string]any{
		"@type": "Organization",
		"name":  brandName,
		"url":   origin,
	}
	if ba.LogoLightURL != "" {
		org["logo"] = ba.LogoLightURL
	}
	if len(v.GeoSameAs) > 0 {
		org["sameAs"] = v.GeoSameAs
	}
	website := map[string]any{
		"@type":      "WebSite",
		"name":       brandName,
		"url":        origin,
		"inLanguage": "zh-CN",
	}
	app := map[string]any{
		"@type":               "SoftwareApplication",
		"name":                brandName,
		"applicationCategory": "BusinessApplication",
		"operatingSystem":     "Web",
		"url":                 origin,
		"description":         nonEmptyStr(v.GeoEntitySummary, description),
	}
	if len(v.GeoKeyCapabilities) > 0 {
		app["featureList"] = v.GeoKeyCapabilities
	}
	graph := []any{org, website, app}
	if len(v.GeoFaqs) > 0 {
		entities := make([]map[string]any, 0, len(v.GeoFaqs))
		for _, faq := range v.GeoFaqs {
			entities = append(entities, map[string]any{
				"@type": "Question",
				"name":  faq.Question,
				"acceptedAnswer": map[string]any{
					"@type": "Answer",
					"text":  faq.Answer,
				},
			})
		}
		graph = append(graph, map[string]any{
			"@type":      "FAQPage",
			"mainEntity": entities,
		})
	}
	ldPayload := map[string]any{
		"@context": "https://schema.org",
		"@graph":   graph,
	}
	if ldJSON, err := json.Marshal(ldPayload); err == nil {
		// 防止 </script> 闭合注入
		removeLDJSON = true
		safeLD := strings.ReplaceAll(string(ldJSON), "</", `<\/`)
		head.WriteString(`<script type="application/ld+json">` + safeLD + `</script>` + "\n")
	}
	head.WriteString(seoInjectedEnd + "\n")

	out := seoBlockRe.ReplaceAllStringFunc(htmlContent, func(string) string { return "" })
	titleTag := `<title>` + htmltpl.EscapeString(title) + `</title>`
	injectedHead := head.String()

	applyToHead := func(headSeg string) string {
		cleaned := stripDuplicateSEOHeadTags(headSeg, removeMetaNames, removeMetaProps, removeLinkRels, removeLDJSON)
		if htmlTitleTagRe.MatchString(cleaned) {
			cleaned = htmlTitleTagRe.ReplaceAllStringFunc(cleaned, func(string) string { return titleTag })
		} else {
			cleaned = htmlHeadCloseRe.ReplaceAllStringFunc(cleaned, func(closeTag string) string { return titleTag + "\n" + closeTag })
		}
		return htmlHeadCloseRe.ReplaceAllStringFunc(cleaned, func(closeTag string) string { return injectedHead + closeTag })
	}

	if htmlHeadSectionRe.MatchString(out) {
		out = htmlHeadSectionRe.ReplaceAllStringFunc(out, applyToHead)
	} else {
		if htmlTitleTagRe.MatchString(out) {
			out = htmlTitleTagRe.ReplaceAllStringFunc(out, func(string) string { return titleTag })
		} else {
			out = htmlHeadCloseRe.ReplaceAllStringFunc(out, func(closeTag string) string { return titleTag + "\n" + closeTag })
		}
		if htmlHeadCloseRe.MatchString(out) {
			out = htmlHeadCloseRe.ReplaceAllStringFunc(out, func(closeTag string) string { return injectedHead + closeTag })
		}
	}
	return out
}

// HandleSEOWebHTML 处理 GET /_seo/web{path:.*} 官网 HTML 动态 Meta & JSON-LD 注入端点。
func (s *Service) HandleSEOWebHTML(w http.ResponseWriter, r *http.Request) {
	reqPath := r.URL.Path
	reqPath = strings.TrimPrefix(reqPath, "/_seo/web")
	if reqPath == "" {
		reqPath = "/"
	}
	distDir := ResolveWebDistDir()
	filePath, ok := resolveSafeWebHTMLPath(distDir, reqPath)
	if !ok {
		httpapi.WriteNotFound(w, r)
		return
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}

	brand := nonEmptyStr(s.Config.BrandName, "Linketic")
	var v settings.SEOValue
	var ba settings.BrandAssetsPublic
	if s.Settings != nil {
		g, _, _, _ := s.Settings.LoadGeneral(r.Context())
		brand = nonEmptyStr(g.BrandName, brand)
		v, _, _ = s.Settings.GetSEO(r.Context())
		ba = s.Settings.BuildBrandAssetsPublic(r.Context())
	} else {
		v.AllowIndexing = true
	}
	origin := s.seoCanonicalOrigin(v)
	meta := s.buildMetaBootstrapPayload(r.Context(), brand, ba)
	injected := InjectSEOAndMetaIntoHTML(string(raw), reqPath, brand, v, ba, &meta, origin)

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store, max-age=0")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(injected))
	}
}
