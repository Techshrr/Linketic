package resources

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/webhooks"
)

// Bio 相关常量与校验规则（严格对齐 contracts/schemas/Bio.json 与 docs/12-bio.md）。
var (
	hexColorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	videoIDRe  = regexp.MustCompile(`^[A-Za-z0-9_-]{3,64}$`)

	allowedLayouts      = map[string]bool{"list": true, "grid_2col": true, "bento": true}
	allowedButtonStyles = map[string]bool{"pill": true, "rounded": true, "sharp": true, "outline": true, "shadow": true}

	socialAllowedHosts = map[string][]string{
		"github":    {"github.com"},
		"youtube":   {"youtube.com", "youtu.be"},
		"x":         {"x.com", "twitter.com"},
		"linkedin":  {"linkedin.com"},
		"instagram": {"instagram.com"},
		"website":   nil, // 任意合法 https 主机（仍过内网/循环校验）
	}
)

// BioDocument 严格对应 contracts/schemas/Bio.json。
type BioDocument struct {
	SchemaVersion int        `json:"schema_version"`
	Profile       BioProfile `json:"profile"`
	Theme         BioTheme   `json:"theme"`
	Blocks        []BioBlock `json:"blocks"`
	SEO           *BioSEO    `json:"seo,omitempty"`
}

// BioProfile 对应 Profile。
type BioProfile struct {
	DisplayName string  `json:"display_name"`
	BioText     *string `json:"bio_text,omitempty"`
	AvatarURL   *string `json:"avatar_url,omitempty"`
}

// BioTheme 对应 Theme。
type BioTheme struct {
	PresetID             string  `json:"preset_id"`
	Layout               string  `json:"layout"`
	BrandColor           *string `json:"brand_color,omitempty"`
	ButtonStyle          *string `json:"button_style,omitempty"`
	HidePlatformBranding *bool   `json:"hide_platform_branding,omitempty"`
}

// BioSEO 对应 Seo。
type BioSEO struct {
	Title       *string `json:"title,omitempty"`
	Description *string `json:"description,omitempty"`
	OGImageURL  *string `json:"og_image_url,omitempty"`
	NoIndex     *bool   `json:"no_index,omitempty"`
}

// BioBlock 对应 Block（6 种互斥块）。
type BioBlock struct {
	ID       string          `json:"id"`
	Type     string          `json:"type"`
	Visible  bool            `json:"visible"`
	Data     json.RawMessage `json:"data"`
	StartAt  *string         `json:"start_at,omitempty"`
	EndAt    *string         `json:"end_at,omitempty"`
	GridSpan *int            `json:"grid_span,omitempty"`
}

// ValidateBioDocument 严格校验 Bio JSON（含 additionalProperties: false、6 种块、协议、HTTPS 主机、基础主题与去品牌权益）。
// 兼容既有签名：默认仅放行免费基础主题；需按工作空间权益放行 19 套扩展主题时请使用 ValidateBioDocumentWithOptions。
func ValidateBioDocument(raw json.RawMessage, hideBrandAllowed bool, blockedHosts []string, draftMode ...bool) (BioDocument, int, string, string) {
	isDraft := len(draftMode) > 0 && draftMode[0]
	return ValidateBioDocumentWithOptions(raw, BioValidationOptions{
		HideBrandAllowed:     hideBrandAllowed,
		PremiumThemesAllowed: false,
		BlockedHosts:         blockedHosts,
		DraftMode:            isDraft,
	})
}

// ValidateBioDocumentWithOptions 严格校验 Bio JSON，支持按套餐/权益动态控制 19 套扩展主题门禁。
// 返回 (statusCode, code, message, error)。若返回 statusCode==403，表示套餐/权益门禁拒绝。
func ValidateBioDocumentWithOptions(raw json.RawMessage, opts BioValidationOptions) (BioDocument, int, string, string) {
	isDraft := opts.DraftMode
	hideBrandAllowed := opts.HideBrandAllowed
	blockedHosts := opts.BlockedHosts
	var doc BioDocument
	if err := jsonx.DecodeStrictBytes(raw, &doc); err != nil {
		return doc, http.StatusUnprocessableEntity, "validation_error", "个人主页结构无效或包含未允许字段：" + err.Error()
	}
	if doc.SchemaVersion != 1 {
		return doc, http.StatusUnprocessableEntity, "validation_error", "个人主页 schema_version 必须为 1。"
	}
	name := strings.TrimSpace(doc.Profile.DisplayName)
	if name == "" || utf8.RuneCountInString(name) > 60 {
		return doc, http.StatusUnprocessableEntity, "validation_error", "显示名需在 1–60 个字符之间。"
	}
	if doc.Profile.BioText != nil && utf8.RuneCountInString(*doc.Profile.BioText) > 240 {
		return doc, http.StatusUnprocessableEntity, "validation_error", "简介长度不能超过 240 个字符。"
	}
	if doc.Profile.AvatarURL != nil && strings.TrimSpace(*doc.Profile.AvatarURL) != "" {
		if err := validateHTTPSURL(*doc.Profile.AvatarURL, blockedHosts); err != nil {
			return doc, http.StatusUnprocessableEntity, "validation_error", "头像地址无效：" + err.Error()
		}
	}

	// 主题校验（T01–T21：2 套基础经典免费，19 套扩展主题按套餐或权益门禁校验）
	themeSpec, themeExists := LookupBioTheme(doc.Theme.PresetID)
	if !themeExists {
		return doc, http.StatusUnprocessableEntity, "validation_error", "不支持的个人主页主题预设。"
	}
	if !themeSpec.Free && !opts.PremiumThemesAllowed {
		return doc, http.StatusForbidden, "feature_disabled", "该主题为扩展主题，当前空间仅可使用「简明白」与「深色碳黑」。请升级至 Lite 及以上套餐或开通主题权益后使用。"
	}
	if !allowedLayouts[doc.Theme.Layout] {
		return doc, http.StatusUnprocessableEntity, "validation_error", "布局仅支持 list、grid_2col 或 bento。"
	}
	if doc.Theme.BrandColor != nil && !hexColorRe.MatchString(*doc.Theme.BrandColor) {
		return doc, http.StatusUnprocessableEntity, "validation_error", "品牌色需为 6 位十六进制颜色（如 #1649c6）。"
	}
	if doc.Theme.ButtonStyle != nil && !allowedButtonStyles[*doc.Theme.ButtonStyle] {
		return doc, http.StatusUnprocessableEntity, "validation_error", "不支持的按钮样式。"
	}
	if doc.Theme.HidePlatformBranding != nil && *doc.Theme.HidePlatformBranding && !hideBrandAllowed {
		return doc, http.StatusForbidden, "feature_disabled", "当前套餐不支持隐藏底部平台品牌标识，请升级至 Lite 及以上套餐。"
	}

	// SEO 校验
	if doc.SEO != nil {
		if doc.SEO.Title != nil && utf8.RuneCountInString(*doc.SEO.Title) > 80 {
			return doc, http.StatusUnprocessableEntity, "validation_error", "SEO 标题不能超过 80 个字符。"
		}
		if doc.SEO.Description != nil && utf8.RuneCountInString(*doc.SEO.Description) > 200 {
			return doc, http.StatusUnprocessableEntity, "validation_error", "SEO 描述不能超过 200 个字符。"
		}
		if doc.SEO.OGImageURL != nil && strings.TrimSpace(*doc.SEO.OGImageURL) != "" {
			if err := validateHTTPSURL(*doc.SEO.OGImageURL, blockedHosts); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "SEO 封面图地址无效：" + err.Error()
			}
		}
	}

	if doc.Blocks == nil {
		doc.Blocks = []BioBlock{}
	}
	if len(doc.Blocks) > 60 {
		return doc, http.StatusUnprocessableEntity, "validation_error", "个人主页组件数量不能超过 60 个。"
	}

	seenIDs := make(map[string]struct{}, len(doc.Blocks))
	for i, blk := range doc.Blocks {
		uid, err := uuid.Parse(strings.TrimSpace(blk.ID))
		if err != nil {
			return doc, http.StatusUnprocessableEntity, "validation_error", fmt.Sprintf("第 %d 个组件 ID 必须是合法 UUID。", i+1)
		}
		if _, dup := seenIDs[uid.String()]; dup {
			return doc, http.StatusUnprocessableEntity, "validation_error", fmt.Sprintf("第 %d 个组件 ID 重复，必须唯一。", i+1)
		}
		seenIDs[uid.String()] = struct{}{}

		if blk.GridSpan != nil && *blk.GridSpan != 1 && *blk.GridSpan != 2 {
			return doc, http.StatusUnprocessableEntity, "validation_error", "组件跨列 grid_span 仅支持 1 或 2。"
		}
		if _, _, err := parseWindow(blk.StartAt, blk.EndAt); err != nil {
			return doc, http.StatusUnprocessableEntity, "validation_error", fmt.Sprintf("第 %d 个组件时间窗无效：%s", i+1, err.Error())
		}

		switch blk.Type {
		case "link":
			var d struct {
				Label string  `json:"label"`
				URL   string  `json:"url"`
				Icon  *string `json:"icon"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "链接组件数据无效：" + err.Error()
			}
			label := strings.TrimSpace(d.Label)
			urlStr := strings.TrimSpace(d.URL)
			if utf8.RuneCountInString(label) > 80 || (!isDraft && label == "") {
				return doc, http.StatusUnprocessableEntity, "validation_error", "链接文字需在 1–80 个字符之间。"
			}
			if !isDraft || urlStr != "" {
				if _, err := ValidateTargetURL(urlStr, blockedHosts); err != nil {
					return doc, http.StatusUnprocessableEntity, "validation_error", "链接地址无效：" + err.Error()
				}
			}
		case "heading":
			var d struct {
				Text string `json:"text"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "标题组件数据无效。"
			}
			txt := strings.TrimSpace(d.Text)
			if utf8.RuneCountInString(txt) > 100 || (!isDraft && txt == "") {
				return doc, http.StatusUnprocessableEntity, "validation_error", "标题组件文字需在 1–100 个字符之间。"
			}
		case "divider":
			var d struct {
				Label *string `json:"label"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "分隔组件数据无效。"
			}
			if d.Label != nil && utf8.RuneCountInString(*d.Label) > 60 {
				return doc, http.StatusUnprocessableEntity, "validation_error", "分隔标签不能超过 60 个字符。"
			}
		case "social_bar":
			var d struct {
				Links []struct {
					Label   string `json:"label"`
					Network string `json:"network"`
					URL     string `json:"url"`
				} `json:"links"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil || len(d.Links) > 12 || (!isDraft && len(d.Links) < 1) {
				return doc, http.StatusUnprocessableEntity, "validation_error", "社交图标栏需包含 1–12 个链接。"
			}
			for _, sl := range d.Links {
				hosts, known := socialAllowedHosts[sl.Network]
				if !known {
					return doc, http.StatusUnprocessableEntity, "validation_error", "不支持的社交平台：" + sl.Network
				}
				slLabel := strings.TrimSpace(sl.Label)
				slURL := strings.TrimSpace(sl.URL)
				if utf8.RuneCountInString(slLabel) > 40 || (!isDraft && slLabel == "") {
					return doc, http.StatusUnprocessableEntity, "validation_error", "社交链接文字替代 label 需在 1–40 字。"
				}
				if !isDraft || slURL != "" {
					if err := validateHTTPSURL(slURL, blockedHosts); err != nil {
						return doc, http.StatusUnprocessableEntity, "validation_error", "社交链接必须为合法 HTTPS 地址：" + err.Error()
					}
					if len(hosts) > 0 {
						u, _ := url.Parse(slURL)
						h := strings.ToLower(u.Hostname())
						matched := false
						for _, ah := range hosts {
							if h == ah || strings.HasSuffix(h, "."+ah) {
								matched = true
								break
							}
						}
						if !matched {
							return doc, http.StatusUnprocessableEntity, "validation_error", fmt.Sprintf("社交平台 %s 的链接主机不匹配。", sl.Network)
						}
					}
				}
			}
		case "file_card":
			var d struct {
				ResourceID string `json:"resource_id"`
				Label      string `json:"label"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "文件卡片组件数据无效。"
			}
			rfid := strings.TrimSpace(d.ResourceID)
			if !isDraft || rfid != "" {
				if _, err := uuid.Parse(rfid); err != nil {
					return doc, http.StatusUnprocessableEntity, "validation_error", "文件卡片 resource_id 必须是合法 UUID。"
				}
			}
			fcLabel := strings.TrimSpace(d.Label)
			if utf8.RuneCountInString(fcLabel) > 80 || (!isDraft && fcLabel == "") {
				return doc, http.StatusUnprocessableEntity, "validation_error", "文件卡片标签需在 1–80 个字符之间。"
			}
		case "embed_media":
			var d struct {
				Provider string `json:"provider"`
				VideoID  string `json:"video_id"`
			}
			if err := jsonx.DecodeStrictBytes(blk.Data, &d); err != nil {
				return doc, http.StatusUnprocessableEntity, "validation_error", "嵌入媒体组件数据无效。"
			}
			if d.Provider != "youtube" && d.Provider != "vimeo" {
				return doc, http.StatusUnprocessableEntity, "validation_error", "嵌入视频仅支持 youtube 或 vimeo。"
			}
			vid := strings.TrimSpace(d.VideoID)
			if !isDraft || vid != "" {
				if !videoIDRe.MatchString(vid) {
					return doc, http.StatusUnprocessableEntity, "validation_error", "视频标识 video_id 格式无效。"
				}
			}
		default:
			return doc, http.StatusUnprocessableEntity, "validation_error", "不支持的个人主页组件类型：" + blk.Type
		}
	}
	return doc, 0, "", ""
}

func validateHTTPSURL(raw string, blockedHosts []string) error {
	norm, err := ValidateTargetURL(raw, blockedHosts)
	if err != nil {
		return err
	}
	if !strings.HasPrefix(strings.ToLower(norm), "https://") {
		return errors.New("仅允许 https:// 协议")
	}
	return nil
}

type createBioRequest struct {
	DomainID       string          `json:"domain_id"`
	ResourceType   string          `json:"resource_type"`
	Slug           *string         `json:"slug"`
	Root           *bool           `json:"root"`
	Title          *string         `json:"title"`
	Password       *string         `json:"password"`
	ActiveFrom     *string         `json:"active_from"`
	ExpiresAt      *string         `json:"expires_at"`
	MaxClicks      *int64          `json:"max_clicks"`
	Tags           []string        `json:"tags"`
	FolderID       *string         `json:"folder_id"`
	ContentPayload json.RawMessage `json:"content_payload"`
}

func (s *Service) checkHideBrandEntitlement(r *http.Request, wid uuid.UUID) bool {
	var limitsBytes []byte
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT p.limits FROM workspaces w JOIN plan_versions p ON p.id = w.plan_id WHERE w.id = $1
	`, wid).Scan(&limitsBytes); err != nil {
		return false
	}
	var limits struct {
		HideBrand bool `json:"hide_brand"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)
	return limits.HideBrand
}

// handleCreateBio 创建 Bio 个人主页资源（draft+pending + bio_drafts v1 + 可选 root=true AT-045/046）。
func (s *Service) handleCreateBio(w http.ResponseWriter, r *http.Request, rawBody []byte) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok || p.State != "active" {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagBioPagesEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "个人主页功能已关闭", "平台当前已暂停创建新的个人主页，请稍后再试。")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" || role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "当前无权创建个人主页。")
		return
	}

	var input createBioRequest
	if err := jsonx.DecodeStrictBytes(rawBody, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "创建个人主页参数无效："+err.Error(), nil)
		return
	}

	isRoot := input.Root != nil && *input.Root
	if isRoot && input.Slug != nil && strings.TrimSpace(*input.Slug) != "" {
		httpapi.WriteBadRequest(w, r, "绑定根路径（root=true）时不能同时指定别名 slug。", map[string]string{"slug": "与 root=true 互斥"})
		return
	}

	hideBrandAllowed := s.checkHideBrandEntitlement(r, wid)
	premiumThemesAllowed := s.checkBioThemesEntitlement(r, wid)
	bioDoc, errStatus, errCode, errMsg := ValidateBioDocumentWithOptions(input.ContentPayload, BioValidationOptions{
		HideBrandAllowed:     hideBrandAllowed,
		PremiumThemesAllowed: premiumThemesAllowed,
		BlockedHosts:         s.BlockedHosts,
	})
	if errStatus != 0 {
		httpx.WriteProblem(w, r, errStatus, errCode, "个人主页校验未通过", errMsg, nil)
		return
	}

	// 若包含 file_card，验证目标 file 资源属于本空间
	for _, blk := range bioDoc.Blocks {
		if blk.Type == "file_card" {
			var d struct {
				ResourceID string `json:"resource_id"`
			}
			_ = json.Unmarshal(blk.Data, &d)
			var exists bool
			_ = s.Pool.QueryRow(r.Context(), `
				SELECT EXISTS(SELECT 1 FROM resources WHERE id = $1 AND workspace_id = $2 AND kind = 'file' AND deleted_at IS NULL)
			`, d.ResourceID, wid).Scan(&exists)
			if !exists {
				httpapi.WriteBadRequest(w, r, "文件卡片引用的资源不存在或不属于当前空间。", nil)
				return
			}
		}
	}

	domID, err := uuid.Parse(strings.TrimSpace(input.DomainID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请选择有效的域名。", nil)
		return
	}

	var chosenSlug string
	customSlug := false
	if isRoot {
		chosenSlug = ""
		customSlug = true
	} else {
		chosenSlug, customSlug, err = s.resolveCreateSlug(input.Slug)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
	}
	activeFrom, expiresAt, err := parseWindow(input.ActiveFrom, input.ExpiresAt)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	var accessHash *string
	if input.Password != nil && *input.Password != "" {
		h, err := hashAccessPassword(*input.Password)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		accessHash = &h
	}
	if input.MaxClicks != nil && *input.MaxClicks < 1 {
		httpapi.WriteBadRequest(w, r, "最大访问次数必须大于等于 1。", map[string]string{"max_clicks": "需 >= 1"})
		return
	}
	var folderID *uuid.UUID
	if input.FolderID != nil && strings.TrimSpace(*input.FolderID) != "" {
		fid, err := uuid.Parse(strings.TrimSpace(*input.FolderID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "文件夹编号无效。", map[string]string{"folder_id": "编号无效"})
			return
		}
		okFolder, fErr := s.verifyFolderInWorkspace(r.Context(), wid, fid)
		if fErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if !okFolder {
			httpapi.WriteBadRequest(w, r, "所选文件夹不存在或不属于当前工作空间。", map[string]string{"folder_id": "文件夹无效"})
			return
		}
		folderID = &fid
	}
	title := strings.TrimSpace(bioDoc.Profile.DisplayName)
	if input.Title != nil && strings.TrimSpace(*input.Title) != "" {
		title = strings.TrimSpace(*input.Title)
		if utf8.RuneCountInString(title) > 160 {
			httpapi.WriteBadRequest(w, r, "标题长度不能超过 160 个字符。", map[string]string{"title": "长度超限"})
			return
		}
	}
	bioJSON, _ := json.Marshal(bioDoc)

	errSlugTaken := errors.New("slug_taken")
	errRootDenied := errors.New("root_denied")
	errDomainDenied := errors.New("domain_denied")
	var detail DetailDTO
	periodKey := time.Now().UTC().Format("2006-01")
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	maxAttempts := 1
	if !customSlug {
		maxAttempts = 5
	}
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if !customSlug {
			gen, err := GenerateRandomSlug()
			if err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			chosenSlug = gen
		}
		resID := id.NewV7()
		txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
				VALUES ($1, 'creations', $2, 0, 0)
				ON CONFLICT (workspace_id, metric, period_key) DO NOTHING
			`, wid, periodKey); err != nil {
				return err
			}
			if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{
				Workspaces:   []uuid.UUID{wid},
				Domains:      []uuid.UUID{domID},
				UsageBuckets: []tx.UsageBucketKey{{WorkspaceID: wid, Metric: "creations", PeriodKey: periodKey}},
			}); err != nil {
				return err
			}
			var domWS *uuid.UUID
			var domHost, domReg, domState, domPurpose string
			var domDefaultURL *string
			if err := pgtx.QueryRow(r.Context(), `
				SELECT workspace_id, hostname, region, state, purpose, default_url FROM domains WHERE id = $1
			`, domID).Scan(&domWS, &domHost, &domReg, &domState, &domPurpose, &domDefaultURL); err != nil {
				return errDomainDenied
			}
			if domState != "active" || domReg != region || (domWS != nil && *domWS != wid) || (domPurpose == "file") {
				return errDomainDenied
			}
			// AT-046：根路径仅允许私有 bio 域且未设置 default_url
			if isRoot {
				if domPurpose != "bio" || domWS == nil || domDefaultURL != nil {
					return errRootDenied
				}
			}

			// AT-058：原子校验并预占本月 creations 额度（含 80%/100% 提醒）
			if err := s.reserveOrConsumeCreationQuota(r.Context(), pgtx, wid, resID, periodKey, false); err != nil {
				return err
			}

			var createdAt, updatedAt time.Time
			if err := pgtx.QueryRow(r.Context(), `
				INSERT INTO resources (
					id, workspace_id, created_by, kind, title, payload, access_hash, folder_id,
					active_from, expires_at, max_clicks, state, review, version, policy_version
				) VALUES ($1,$2,$3,'bio',$4,$5,$6,$7,$8,$9,$10,'draft','pending',1,1)
				RETURNING created_at, updated_at
			`, resID, wid, p.UserID, title, bioJSON, accessHash, folderID, activeFrom, expiresAt, input.MaxClicks).Scan(&createdAt, &updatedAt); err != nil {
				return err
			}
			if len(input.Tags) > 0 {
				if err := s.syncResourceTags(r.Context(), pgtx, wid, resID, input.Tags); err != nil {
					return err
				}
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
				VALUES ($1,$2,$3,$4,$5,'primary')
			`, id.NewV7(), wid, resID, domID, chosenSlug); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errSlugTaken
				}
				return err
			}
			// 建立初始草稿 v1
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO bio_drafts (resource_id, draft, version, edited_by)
				VALUES ($1, $2, 1, $3)
			`, resID, bioJSON, p.UserID); err != nil {
				return err
			}
			// 首次创建投递候选发布审核（审核通过后才公开分发）
			if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
				WorkspaceID: &wid,
				Topic:       "bio.publish",
				BusinessKey: fmt.Sprintf("bio_publish:%s:draft:1", resID.String()),
				Payload: map[string]any{
					"resource_id":               resID.String(),
					"workspace_id":              wid.String(),
					"draft_version":             1,
					"expected_resource_version": 1,
					"bio":                       bioDoc,
					"period_key":                periodKey,
					"actor_id":                  p.UserID.String(),
					"request_id":                reqID,
				},
			}); err != nil {
				return err
			}
			_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "bio.created", ObjectKind: "resource", ObjectID: &resID, RequestID: reqID,
				Facts: map[string]any{"root": isRoot, "preset": bioDoc.Theme.PresetID},
			})
			if err := s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(resID), map[string]any{
				"event":         webhooks.EventResourceCreated,
				"workspace_id":  wid.String(),
				"resource_id":   resID.String(),
				"resource_type": "bio",
				"status":        "draft",
				"review":        "pending",
				"version":       1,
				"slug":          chosenSlug,
				"occurred_at":   createdAt.UTC().Format(time.RFC3339),
			}); err != nil {
				return err
			}

			shortURL := s.buildShortURL(domHost, chosenSlug)
			if isRoot {
				shortURL = s.ShortScheme + "://" + domHost + "/"
			}
			var fStr *string
			if folderID != nil {
				fs := folderID.String()
				fStr = &fs
			}
			detail = DetailDTO{
				ResourceDTO: ResourceDTO{
					ID: resID.String(), WorkspaceID: wid.String(), ResourceType: "bio", Title: title,
					DomainID: domID.String(), Slug: chosenSlug, ShortURL: shortURL,
					Status: "draft", Review: "pending", Version: 1, HasPassword: accessHash != nil,
					CreatedAt: createdAt.UTC().Format(time.RFC3339), UpdatedAt: updatedAt.UTC().Format(time.RFC3339),
					Tags: emptyIfNil(input.Tags), FolderID: fStr, EffectiveStatus: "pending_review",
				},
			}
			return nil
		})
		if txErr == nil {
			w.Header().Set("ETag", `"1"`)
			httpx.WriteJSON(w, http.StatusCreated, detail)
			return
		}
		if errors.Is(txErr, errRootDenied) {
			httpapi.WriteConflict(w, r, "root_domain_conflict", "不能绑定为根路径主页", "根路径（/）仅支持私有 bio 域，且该域名不能同时设置 default_url。")
			return
		}
		if errors.Is(txErr, errQuotaExceeded) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "本月创建额度已满", "当前工作空间本月创建配额已用尽，请升级套餐或下月再试。")
			return
		}
		if errors.Is(txErr, errSlugTaken) {
			if customSlug {
				httpapi.WriteConflict(w, r, "slug_taken", "主页地址已被占用", "该别名或根路径已被占用，请更换后重试。")
				return
			}
			continue
		}
		if errors.Is(txErr, errDomainDenied) {
			httpapi.WriteBadRequest(w, r, "所选域名不可用或不支持个人主页。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpapi.WriteConflict(w, r, "slug_taken", "生成地址冲突", "请重试或指定别名。")
}

// HandleGetBioDraft 处理 GET /api/v1/workspaces/{wid}/resources/{id}/bio。
func (s *Service) HandleGetBioDraft(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	resID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var draftBytes json.RawMessage
	var ver int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT bd.draft, bd.version
		FROM bio_drafts bd
		JOIN resources r ON r.id = bd.resource_id
		WHERE bd.resource_id = $1 AND r.workspace_id = $2 AND r.kind = 'bio' AND r.deleted_at IS NULL
	`, resID, wid).Scan(&draftBytes, &ver); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, ver))
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"draft":   draftBytes,
		"version": ver,
	})
}

// HandleSaveBioDraft 处理 PUT /api/v1/workspaces/{wid}/resources/{id}/bio（If-Match 强校验，仅写草稿绝不改动线上 payload）。
func (s *Service) HandleSaveBioDraft(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	resID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权编辑主页草稿。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}

	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少草稿版本标识", "保存草稿必须携带 If-Match 请求头。", nil)
		return
	}
	expectedVer, err := parseETagVersion(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 版本格式无效。", nil)
		return
	}

	const maxBioDraftBytes = 512 * 1024
	limitedBody, err := io.ReadAll(io.LimitReader(r.Body, maxBioDraftBytes+1))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "读取草稿内容失败。", nil)
		return
	}
	if len(limitedBody) > maxBioDraftBytes {
		httpapi.WritePayloadTooLarge(w, r, "主页草稿体积超出 512 KiB 上限。")
		return
	}
	hideBrandAllowed := s.checkHideBrandEntitlement(r, wid)
	premiumThemesAllowed := s.checkBioThemesEntitlement(r, wid)
	bioDoc, errStatus, errCode, errMsg := ValidateBioDocumentWithOptions(limitedBody, BioValidationOptions{
		HideBrandAllowed:     hideBrandAllowed,
		PremiumThemesAllowed: premiumThemesAllowed,
		BlockedHosts:         s.BlockedHosts,
		DraftMode:            true,
	})
	if errStatus != 0 {
		httpx.WriteProblem(w, r, errStatus, errCode, "草稿校验未通过", errMsg, nil)
		return
	}
	// ENG-P1-09：校验所有 file_card 引用的文件分享资源归属当前工作空间且未删除
	for _, blk := range bioDoc.Blocks {
		if blk.Type == "file_card" && len(blk.Data) > 0 {
			var fc struct {
				ResourceID string `json:"resource_id"`
			}
			if err := json.Unmarshal(blk.Data, &fc); err != nil {
				httpapi.WriteBadRequest(w, r, "文件卡片组件数据无效。", nil)
				return
			}
			if strings.TrimSpace(fc.ResourceID) != "" {
				rfid, ferr := uuid.Parse(strings.TrimSpace(fc.ResourceID))
				if ferr != nil {
					httpapi.WriteBadRequest(w, r, "文件卡片引用的资源编号无效。", nil)
					return
				}
				var okFile bool
				_ = s.Pool.QueryRow(r.Context(), `
					SELECT EXISTS(
						SELECT 1 FROM resources
						WHERE id = $1 AND workspace_id = $2 AND kind = 'file' AND deleted_at IS NULL
					)
				`, rfid, wid).Scan(&okFile)
				if !okFile {
					httpapi.WriteBadRequest(w, r, "文件卡片只能引用当前工作空间内的有效文件分享资源。", nil)
					return
				}
			}
		}
	}
	bioJSON, _ := json.Marshal(bioDoc)

	var newVer int64
	errNotFound := errors.New("not_found")
	errConflict := errors.New("version_conflict")
	errForbidden := errors.New("forbidden")
	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var curVer int64
		var createdBy uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT bd.version, r.created_by
			FROM bio_drafts bd JOIN resources r ON r.id = bd.resource_id
			WHERE bd.resource_id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL
			FOR UPDATE OF bd
		`, resID, wid).Scan(&curVer, &createdBy); err != nil {
			return errNotFound
		}
		if role == "member" && createdBy != p.UserID {
			return errForbidden
		}
		if curVer != expectedVer {
			return errConflict
		}
		newVer = curVer + 1
		_, err := pgtx.Exec(r.Context(), `
			UPDATE bio_drafts SET draft = $2, version = $3, edited_by = $4, updated_at = now()
			WHERE resource_id = $1
		`, resID, bioJSON, newVer, p.UserID)
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errForbidden) {
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可编辑自己创建的主页草稿。")
			return
		}
		if errors.Is(txErr, errConflict) {
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "草稿版本冲突", "该主页草稿已在其他窗口更新，请先刷新对比并保留本地副本。", nil)
			return
		}
		if errors.Is(txErr, errNotFound) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, newVer))
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"draft":   json.RawMessage(bioJSON),
		"version": newVer,
	})
}

// PublishBioInput 对应 PublishBioInput。
type PublishBioInput struct {
	DraftVersion int64 `json:"draft_version"`
}

// HandlePublishBio 处理 POST /api/v1/workspaces/{wid}/resources/{id}/bio/publish（投递候选审核，通过前保留旧线上版 AT-044）。
func (s *Service) HandlePublishBio(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagBioPagesEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "个人主页功能已关闭", "平台当前已暂停发布个人主页，请稍后再试。")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	resID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权发布主页。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var input PublishBioInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || input.DraftVersion < 1 {
		httpapi.WriteBadRequest(w, r, "请指定要发布的有效草稿版本。", nil)
		return
	}

	var draftBytes json.RawMessage
	var curDraftVer, curResVer int64
	var createdBy uuid.UUID
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT bd.draft, bd.version, r.version, r.created_by
		FROM bio_drafts bd JOIN resources r ON r.id = bd.resource_id
		WHERE bd.resource_id = $1 AND r.workspace_id = $2 AND r.kind = 'bio' AND r.deleted_at IS NULL
	`, resID, wid).Scan(&draftBytes, &curDraftVer, &curResVer, &createdBy); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "member" && createdBy != p.UserID {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可发布自己创建的主页。")
		return
	}
	if curDraftVer != input.DraftVersion {
		httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "草稿版本已变化", "请先保存或刷新至最新草稿后再发布。", nil)
		return
	}
	hideBrandAllowed := s.checkHideBrandEntitlement(r, wid)
	premiumThemesAllowed := s.checkBioThemesEntitlement(r, wid)
	bioDoc, errStatus, errCode, errMsg := ValidateBioDocumentWithOptions(draftBytes, BioValidationOptions{
		HideBrandAllowed:     hideBrandAllowed,
		PremiumThemesAllowed: premiumThemesAllowed,
		BlockedHosts:         s.BlockedHosts,
	})
	if errStatus != 0 {
		httpx.WriteProblem(w, r, errStatus, errCode, "发布校验未通过", errMsg, nil)
		return
	}

	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	_, err = outbox.Enqueue(r.Context(), s.Pool, outbox.Event{
		WorkspaceID: &wid,
		Topic:       "bio.publish",
		BusinessKey: fmt.Sprintf("bio_publish:%s:draft:%d", resID.String(), curDraftVer),
		Payload: map[string]any{
			"resource_id":               resID.String(),
			"workspace_id":              wid.String(),
			"draft_version":             curDraftVer,
			"expected_resource_version": curResVer,
			"bio":                       bioDoc,
			"period_key":                time.Now().UTC().Format("2006-01"),
			"actor_id":                  p.UserID.String(),
			"request_id":                reqID,
		},
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	detail, _, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, detail.Version))
	httpx.WriteJSON(w, http.StatusAccepted, detail)
}

// formatPlanItem 将 plan_versions 记录格式化为对外 /api/v1/plans 响应项。
// 完整保留 prices.CNY / prices.USD（含 month/year），并向后兼容旧版 price_minor/currency/period。
func formatPlanItem(pid uuid.UUID, tier string, limitsRaw, pricesRaw []byte) map[string]any {
	var limitsAny map[string]any
	_ = json.Unmarshal(limitsRaw, &limitsAny)
	limitsStr := map[string]string{}
	for k, v := range limitsAny {
		if v == nil {
			limitsStr[k] = "unlimited"
		} else {
			limitsStr[k] = fmt.Sprint(v)
		}
	}
	pricesMap := map[string]any{}
	_ = json.Unmarshal(pricesRaw, &pricesMap)
	if pricesMap == nil {
		pricesMap = map[string]any{}
	}
	var prices struct {
		USD *struct {
			Month int64 `json:"month"`
			Year  int64 `json:"year"`
		} `json:"USD"`
		CNY *struct {
			Month int64 `json:"month"`
			Year  int64 `json:"year"`
		} `json:"CNY"`
	}
	_ = json.Unmarshal(pricesRaw, &prices)
	item := map[string]any{
		"id":     pid.String(),
		"tier":   tier,
		"limits": limitsStr,
		"prices": pricesMap,
	}
	if prices.USD != nil {
		item["price_minor"] = prices.USD.Month
		item["currency"] = "USD"
		item["period"] = "month"
	} else if prices.CNY != nil {
		item["price_minor"] = prices.CNY.Month
		item["currency"] = "CNY"
		item["period"] = "month"
	}
	return item
}

// HandleListPlans 处理公开接口 GET /api/v1/plans（返回草案套餐版本，对齐 PlanPage）。
func (s *Service) HandleListPlans(w http.ResponseWriter, r *http.Request) {
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, tier, limits, prices
		FROM plan_versions
		ORDER BY CASE tier
			WHEN 'free' THEN 1
			WHEN 'lite' THEN 2
			WHEN 'pro' THEN 3
			WHEN 'business' THEN 4
			WHEN 'enterprise' THEN 5
			ELSE 9
		END ASC
	`)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0, 5)
	for rows.Next() {
		var pid uuid.UUID
		var tier string
		var limitsRaw, pricesRaw []byte
		if err := rows.Scan(&pid, &tier, &limitsRaw, &pricesRaw); err != nil {
			continue
		}
		items = append(items, formatPlanItem(pid, tier, limitsRaw, pricesRaw))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nil,
	})
}
