package resources

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/webhooks"
)

// EdgeWakeupChannel 是通知 edge-router 增量拉取 edge_changes 的 Redis Pub/Sub 频道。
const EdgeWakeupChannel = "linketic:edge_changes"

// ResourceDTO 对应列表接口 Resource（不包含 target_url，防止向 Viewer 泄露私密目标）。
type ResourceDTO struct {
	ID              string   `json:"id"`
	WorkspaceID     string   `json:"workspace_id"`
	ResourceType    string   `json:"resource_type"`
	Title           string   `json:"title"`
	DomainID        string   `json:"domain_id"`
	Slug            string   `json:"slug"`
	ShortURL        string   `json:"short_url"`
	Status          string   `json:"status"`
	Review          string   `json:"review"`
	Version         int64    `json:"version"`
	HasPassword     bool     `json:"has_password"`
	CreatedAt       string   `json:"created_at"`
	UpdatedAt       string   `json:"updated_at"`
	Tags            []string `json:"tags"`
	FolderID        *string  `json:"folder_id"`
	EffectiveStatus string   `json:"effective_status"`
}

// DetailDTO 对应详情接口 Detail（包含 target_url、时间窗口与基础路由策略）。
type DetailDTO struct {
	ResourceDTO
	TargetURL    *string         `json:"target_url"`
	ActiveFrom   *string         `json:"active_from"`
	ExpiresAt    *string         `json:"expires_at"`
	MaxClicks    *int64          `json:"max_clicks"`
	UsedCount    int64           `json:"used_count"`
	RoutingRules json.RawMessage `json:"routing_rules,omitempty"`
}

// CreateURLInput 对应 CreateUrl 请求体（严格 JSON，拒未知字段与重复键）。
type CreateURLInput struct {
	DomainID     string          `json:"domain_id"`
	ResourceType string          `json:"resource_type"`
	Slug         *string         `json:"slug"`
	Title        *string         `json:"title"`
	Password     *string         `json:"password"`
	ActiveFrom   *string         `json:"active_from"`
	ExpiresAt    *string         `json:"expires_at"`
	MaxClicks    *int64          `json:"max_clicks"`
	Tags         []string        `json:"tags"`
	FolderID     *string         `json:"folder_id"`
	TargetURL    string          `json:"target_url"`
	RoutingRules json.RawMessage `json:"routing_rules"`
}

// PatchResourceInput 对应 PatchResource 请求体（三态 OptionalNullable 区分省略/null/值）。
type PatchResourceInput struct {
	Title          jsonx.OptionalNullable[string]          `json:"title"`
	Status         jsonx.OptionalNullable[string]          `json:"status"`
	TargetURL      jsonx.OptionalNullable[string]          `json:"target_url"`
	Password       jsonx.OptionalNullable[string]          `json:"password"`
	ActiveFrom     jsonx.OptionalNullable[string]          `json:"active_from"`
	ExpiresAt      jsonx.OptionalNullable[string]          `json:"expires_at"`
	MaxClicks      jsonx.OptionalNullable[int64]           `json:"max_clicks"`
	FolderID       jsonx.OptionalNullable[string]          `json:"folder_id"`
	Tags           jsonx.OptionalNullable[[]string]        `json:"tags"`
	RoutingRules   jsonx.OptionalNullable[json.RawMessage] `json:"routing_rules"`
	FileMeta       jsonx.OptionalNullable[FileMetaInput]   `json:"file_meta"`
	ContentPayload jsonx.OptionalNullable[json.RawMessage] `json:"content_payload"`
}

// RoutingRulesPayload 严格白名单解析 resources.routing（对齐 OpenAPI Routing，扩展 R01/R09 显式启用与策略版本）。
type RoutingRulesPayload struct {
	HTTPStatus            *int              `json:"http_status,omitempty"`
	ExpirationFallbackURL *string           `json:"expiration_fallback_url,omitempty"`
	SocialOG              *RoutingSocialOG  `json:"social_og,omitempty"`
	UTM                   *UTMFields        `json:"utm,omitempty"`
	PassthroughKeys       []string          `json:"passthrough_keys,omitempty"`
	MobileDeepLinks       *RoutingDevices   `json:"mobile_deep_links,omitempty"`
	GeoTargets            []RoutingGeo      `json:"geo_targets,omitempty"`
	ABTesting             *RoutingABTesting `json:"ab_testing,omitempty"`
	SmartEnabled          *bool             `json:"smart_enabled,omitempty"`
	RuleVersion           int64             `json:"rule_version,omitempty"`
	AttributionWindowDays *int              `json:"attribution_window_days,omitempty"`
}

var errFeatureDisabled = errors.New("feature_disabled")

// RoutingSocialOG 严格白名单解析 social_og，approved 字段始终被服务端强制清空/置 false。
type RoutingSocialOG struct {
	Title       string  `json:"title"`
	Description *string `json:"description,omitempty"`
	ImageURL    *string `json:"image_url,omitempty"`
	Approved    bool    `json:"approved,omitempty"`
}

// RoutingDevices 对应 Devices。
type RoutingDevices struct {
	IOS     *string `json:"ios,omitempty"`
	Android *string `json:"android,omitempty"`
	Desktop *string `json:"desktop,omitempty"`
}

// RoutingGeo 对应 Geo。
type RoutingGeo struct {
	Countries []string `json:"countries"`
	Regions   []string `json:"regions,omitempty"`
	URL       string   `json:"url"`
}

// RoutingVariant 对应 Variant。
type RoutingVariant struct {
	Key    string `json:"key"`
	Weight int    `json:"weight"`
	URL    string `json:"url"`
}

// RoutingABTesting 对应 AB。
type RoutingABTesting struct {
	Enabled      bool             `json:"enabled"`
	Variants     []RoutingVariant `json:"variants,omitempty"`
	StickyCookie *bool            `json:"sticky_cookie,omitempty"`
}

// validateAndNormalizeRouting 使用严格白名单解析 routing_rules，返回规范化 JSON 及所有目标 URL 集合。
func validateAndNormalizeRouting(raw json.RawMessage, blockedHosts []string) (json.RawMessage, []string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || trimmed == "{}" {
		return json.RawMessage(`{}`), nil, nil
	}
	var cfg RoutingRulesPayload
	if err := jsonx.DecodeStrictBytes(raw, &cfg); err != nil {
		return nil, nil, errors.New("routing_rules 格式无效或包含未允许字段：" + err.Error())
	}
	if cfg.HTTPStatus != nil && *cfg.HTTPStatus != http.StatusFound && *cfg.HTTPStatus != http.StatusTemporaryRedirect {
		return nil, nil, errors.New("routing_rules.http_status 仅支持 302 或 307")
	}
	var targetURLs []string
	if cfg.ExpirationFallbackURL != nil {
		v := strings.TrimSpace(*cfg.ExpirationFallbackURL)
		if v == "" {
			cfg.ExpirationFallbackURL = nil
		} else {
			norm, err := ValidateTargetURL(v, blockedHosts)
			if err != nil {
				return nil, nil, errors.New("expiration_fallback_url 无效：" + err.Error())
			}
			if !strings.HasPrefix(strings.ToLower(norm), "https://") {
				return nil, nil, errors.New("expiration_fallback_url 必须使用 https:// 协议")
			}
			cfg.ExpirationFallbackURL = &norm
			targetURLs = append(targetURLs, norm)
		}
	}
	if cfg.SocialOG != nil {
		title := strings.TrimSpace(cfg.SocialOG.Title)
		if title == "" || len([]rune(title)) > 120 {
			return nil, nil, errors.New("social_og.title 需在 1–120 个字符之间")
		}
		cfg.SocialOG.Title = title
		if cfg.SocialOG.Description != nil {
			d := strings.TrimSpace(*cfg.SocialOG.Description)
			if len([]rune(d)) > 300 {
				return nil, nil, errors.New("social_og.description 不能超过 300 个字符")
			}
			if d == "" {
				cfg.SocialOG.Description = nil
			} else {
				cfg.SocialOG.Description = &d
			}
		}
		if cfg.SocialOG.ImageURL != nil {
			img := strings.TrimSpace(*cfg.SocialOG.ImageURL)
			if img == "" {
				cfg.SocialOG.ImageURL = nil
			} else {
				norm, err := ValidateTargetURL(img, blockedHosts)
				if err != nil {
					return nil, nil, errors.New("social_og.image_url 无效：" + err.Error())
				}
				if !strings.HasPrefix(strings.ToLower(norm), "https://") {
					return nil, nil, errors.New("social_og.image_url 必须使用 https:// 协议")
				}
				cfg.SocialOG.ImageURL = &norm
			}
		}
		// 强制清空用户提交的 approved 标记，杜绝绕过审核伪造已通过 OG 预览
		cfg.SocialOG.Approved = false
	}
	if cfg.UTM != nil {
		cleanUTM, err := validateUTMFields(*cfg.UTM)
		if err != nil {
			return nil, nil, errors.New("routing_rules.utm 无效：" + err.Error())
		}
		cfg.UTM = &cleanUTM
	}
	cleanPT, err := ValidatePassthroughKeys(cfg.PassthroughKeys)
	if err != nil {
		return nil, nil, err
	}
	cfg.PassthroughKeys = cleanPT
	if cfg.AttributionWindowDays != nil {
		if *cfg.AttributionWindowDays < 1 || *cfg.AttributionWindowDays > MaxAttributionWindowDays {
			return nil, nil, errors.New("attribution_window_days 需在 1–365 天之间")
		}
	}
	if cfg.MobileDeepLinks != nil {
		hasOne := false
		checkDev := func(name string, p *string) (*string, error) {
			if p == nil || strings.TrimSpace(*p) == "" {
				return nil, nil
			}
			norm, err := ValidateTargetURL(*p, blockedHosts)
			if err != nil {
				return nil, errors.New("mobile_deep_links." + name + " 无效：" + err.Error())
			}
			if !strings.HasPrefix(strings.ToLower(norm), "https://") {
				return nil, errors.New("mobile_deep_links." + name + " 必须使用 https:// 协议")
			}
			hasOne = true
			targetURLs = append(targetURLs, norm)
			return &norm, nil
		}
		var err error
		if cfg.MobileDeepLinks.IOS, err = checkDev("ios", cfg.MobileDeepLinks.IOS); err != nil {
			return nil, nil, err
		}
		if cfg.MobileDeepLinks.Android, err = checkDev("android", cfg.MobileDeepLinks.Android); err != nil {
			return nil, nil, err
		}
		if cfg.MobileDeepLinks.Desktop, err = checkDev("desktop", cfg.MobileDeepLinks.Desktop); err != nil {
			return nil, nil, err
		}
		if !hasOne {
			return nil, nil, errors.New("mobile_deep_links 至少需配置一个平台链接")
		}
	}
	if len(cfg.GeoTargets) > 50 {
		return nil, nil, errors.New("geo_targets 数量不能超过 50")
	}
	for i := range cfg.GeoTargets {
		if len(cfg.GeoTargets[i].Countries) == 0 || len(cfg.GeoTargets[i].Countries) > 100 {
			return nil, nil, errors.New("geo_targets.countries 需包含 1–100 个国家代码")
		}
		for _, cc := range cfg.GeoTargets[i].Countries {
			if len(cc) != 2 || cc[0] < 'A' || cc[0] > 'Z' || cc[1] < 'A' || cc[1] > 'Z' {
				return nil, nil, errors.New("geo_targets.countries 需使用 2 位大写 ISO 国家代码")
			}
		}
		cleanRegs, err := validateGeoRegions(cfg.GeoTargets[i].Regions)
		if err != nil {
			return nil, nil, err
		}
		cfg.GeoTargets[i].Regions = cleanRegs
		norm, err := ValidateTargetURL(cfg.GeoTargets[i].URL, blockedHosts)
		if err != nil {
			return nil, nil, errors.New("geo_targets.url 无效：" + err.Error())
		}
		cfg.GeoTargets[i].URL = norm
		targetURLs = append(targetURLs, norm)
	}
	if cfg.ABTesting != nil && cfg.ABTesting.Enabled {
		if err := validateWeights(cfg.ABTesting.Variants); err != nil {
			return nil, nil, err
		}
		for i := range cfg.ABTesting.Variants {
			v := &cfg.ABTesting.Variants[i]
			v.Key = strings.TrimSpace(v.Key)
			norm, err := ValidateTargetURL(v.URL, blockedHosts)
			if err != nil {
				return nil, nil, errors.New("ab_testing 变体 URL 无效：" + err.Error())
			}
			v.URL = norm
			targetURLs = append(targetURLs, norm)
		}
	}
	outBytes, err := json.Marshal(cfg)
	if err != nil {
		return nil, nil, err
	}
	return outBytes, targetURLs, nil
}

func extractRoutingTargetURLs(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var cfg RoutingRulesPayload
	if json.Unmarshal(raw, &cfg) != nil {
		return nil
	}
	var out []string
	if cfg.ExpirationFallbackURL != nil && strings.TrimSpace(*cfg.ExpirationFallbackURL) != "" {
		out = append(out, strings.TrimSpace(*cfg.ExpirationFallbackURL))
	}
	if cfg.MobileDeepLinks != nil {
		for _, p := range []*string{cfg.MobileDeepLinks.IOS, cfg.MobileDeepLinks.Android, cfg.MobileDeepLinks.Desktop} {
			if p != nil && strings.TrimSpace(*p) != "" {
				out = append(out, strings.TrimSpace(*p))
			}
		}
	}
	for _, g := range cfg.GeoTargets {
		if strings.TrimSpace(g.URL) != "" {
			out = append(out, strings.TrimSpace(g.URL))
		}
	}
	if cfg.ABTesting != nil {
		for _, v := range cfg.ABTesting.Variants {
			if strings.TrimSpace(v.URL) != "" {
				out = append(out, strings.TrimSpace(v.URL))
			}
		}
	}
	return out
}

func dedupExtraTargetURLs(primary string, candidates []string) []string {
	primaryTrim := strings.TrimSpace(primary)
	seen := make(map[string]struct{}, len(candidates)+1)
	if primaryTrim != "" {
		seen[primaryTrim] = struct{}{}
	}
	var out []string
	for _, raw := range candidates {
		u := strings.TrimSpace(raw)
		if u == "" {
			continue
		}
		if _, dup := seen[u]; dup {
			continue
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	return out
}

func stringSlicesEqualSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	m := make(map[string]int, len(a))
	for _, s := range a {
		m[s]++
	}
	for _, s := range b {
		m[s]--
		if m[s] < 0 {
			return false
		}
	}
	return true
}

// Service 提供资源库列表、创建（url/file/text）、详情与 PATCH 更新能力。
type Service struct {
	Pool                   *pgxpool.Pool
	Redis                  *goredis.Client
	Cipher                 *crypto.Cipher
	FetchObject            ObjectFetcher
	ShortHost              string
	FileHost               string
	AppOrigin              string
	Region                 string
	ShortScheme            string // 开发默认 http，生产强制 https
	BlockedHosts           []string
	EnableSmartRouting     bool
	smartRoutingConfigured bool
	ConversionHMACKey      []byte
}

// NewService 创建资源服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, shortHost, fileHost, appEnv string) *Service {
	scheme := "https"
	if appEnv == "development" || appEnv == "test" {
		scheme = "http"
	}
	return &Service{
		Pool:         pool,
		Redis:        rdb,
		ShortHost:    shortHost,
		FileHost:     fileHost,
		ShortScheme:  scheme,
		BlockedHosts: []string{shortHost, fileHost},
	}
}

func (s *Service) buildShortURL(hostname, slug string) string {
	return s.ShortScheme + "://" + hostname + "/" + slug
}

// resolveListKindFilter 优先读取 resource_type，为空时兼容读取 kind。
func resolveListKindFilter(values url.Values) string {
	if v := strings.TrimSpace(values.Get("resource_type")); v != "" {
		return v
	}
	return strings.TrimSpace(values.Get("kind"))
}

func (s *Service) lookupMembership(ctx context.Context, wid, userID uuid.UUID) (role, region, wsState string, planID uuid.UUID, err error) {
	if s.Region != "" {
		err = s.Pool.QueryRow(ctx, `
			SELECT m.role, w.region, w.state, w.plan_id
			FROM members m
			JOIN workspaces w ON w.id = m.workspace_id
			WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
		`, wid, userID, s.Region).Scan(&role, &region, &wsState, &planID)
		return
	}
	err = s.Pool.QueryRow(ctx, `
		SELECT m.role, w.region, w.state, w.plan_id
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2
	`, wid, userID).Scan(&role, &region, &wsState, &planID)
	return
}

// HandleList 处理 GET /api/v1/workspaces/{wid}/resources。
// 游标按 (updated_at DESC, id DESC) 稳定翻页，绑定 workspace_id 防止跨租户复用。
func (s *Service) HandleList(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, principal.UserID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	limit := 20
	if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
		if n, err := strconv.Atoi(rawLimit); err == nil && n >= 1 && n <= 100 {
			limit = n
		}
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	kindFilter := resolveListKindFilter(r.URL.Query())
	statusFilter := strings.TrimSpace(r.URL.Query().Get("status"))
	tagIDFilter := strings.TrimSpace(r.URL.Query().Get("tag_id"))
	tagNameFilter := strings.TrimSpace(r.URL.Query().Get("tag"))
	folderIDFilter := strings.TrimSpace(r.URL.Query().Get("folder_id"))
	domainIDFilter := strings.TrimSpace(r.URL.Query().Get("domain_id"))
	deletedMode := strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("deleted")), "true")
	cursor := strings.TrimSpace(r.URL.Query().Get("cursor"))

	args := []any{wid}
	clauses := []string{"r.workspace_id = $1"}
	if deletedMode {
		clauses = append(clauses, "r.deleted_at IS NOT NULL")
	} else {
		clauses = append(clauses, "r.deleted_at IS NULL")
	}
	argIdx := 2

	if kindFilter != "" {
		clauses = append(clauses, fmt.Sprintf("r.kind = $%d", argIdx))
		args = append(args, kindFilter)
		argIdx++
	}
	if statusFilter != "" {
		clauses = append(clauses, fmt.Sprintf("r.state = $%d", argIdx))
		args = append(args, statusFilter)
		argIdx++
	}
	if tagIDFilter != "" {
		if tid, err := uuid.Parse(tagIDFilter); err == nil {
			clauses = append(clauses, fmt.Sprintf("EXISTS(SELECT 1 FROM resource_tags rt WHERE rt.workspace_id = r.workspace_id AND rt.resource_id = r.id AND rt.tag_id = $%d)", argIdx))
			args = append(args, tid)
			argIdx++
		}
	}
	if tagNameFilter != "" {
		clauses = append(clauses, fmt.Sprintf("EXISTS(SELECT 1 FROM resource_tags rt JOIN tags t ON t.id = rt.tag_id AND t.workspace_id = rt.workspace_id WHERE rt.workspace_id = r.workspace_id AND rt.resource_id = r.id AND t.name = $%d)", argIdx))
		args = append(args, tagNameFilter)
		argIdx++
	}
	if folderIDFilter != "" {
		if fid, err := uuid.Parse(folderIDFilter); err == nil {
			clauses = append(clauses, fmt.Sprintf("r.folder_id = $%d", argIdx))
			args = append(args, fid)
			argIdx++
		}
	}
	if domainIDFilter != "" {
		if did, err := uuid.Parse(domainIDFilter); err == nil {
			clauses = append(clauses, fmt.Sprintf("a.domain_id = $%d", argIdx))
			args = append(args, did)
			argIdx++
		}
	}
	if q != "" {
		clauses = append(clauses, fmt.Sprintf("(r.title ILIKE $%d OR a.slug ILIKE $%d)", argIdx, argIdx))
		args = append(args, "%"+q+"%")
		argIdx++
	}
	if cursor != "" {
		curTime, curID, ok := decodeCursor(wid, cursor)
		if !ok {
			httpapi.WriteBadRequest(w, r, "分页游标无效，请刷新列表后重试。", map[string]string{"cursor": "游标无效"})
			return
		}
		clauses = append(clauses, fmt.Sprintf("(r.updated_at, r.id) < ($%d, $%d)", argIdx, argIdx+1))
		args = append(args, curTime, curID)
		argIdx += 2
	}

	sql := fmt.Sprintf(`
		SELECT r.id, r.workspace_id, r.kind, r.title, a.domain_id, a.slug, d.hostname, d.state,
		       r.state, r.review, r.version, (r.access_hash IS NOT NULL AND r.access_hash <> ''),
		       r.created_at, r.updated_at, r.folder_id, r.active_from, r.expires_at, r.max_clicks, r.used_count, r.consumed_at
		FROM resources r
		JOIN addresses a ON a.resource_id = r.id AND a.status = 'primary'
		JOIN domains d ON d.id = a.domain_id
		WHERE %s
		ORDER BY r.updated_at DESC, r.id DESC
		LIMIT %d
	`, strings.Join(clauses, " AND "), limit+1)

	rows, err := s.Pool.Query(r.Context(), sql, args...)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	now := time.Now().UTC()
	items := make([]ResourceDTO, 0, limit)
	var lastUpdated time.Time
	var lastID uuid.UUID
	hasMore := false

	for rows.Next() {
		if len(items) == limit {
			hasMore = true
			break
		}
		var rID, wID, dID uuid.UUID
		var kind, title, slug, hostname, domState, state, review string
		var version, usedCount int64
		var hasPass bool
		var createdAt, updatedAt time.Time
		var folderID *uuid.UUID
		var activeFrom, expiresAt, consumedAt *time.Time
		var maxClicks *int64

		if err := rows.Scan(&rID, &wID, &kind, &title, &dID, &slug, &hostname, &domState,
			&state, &review, &version, &hasPass, &createdAt, &updatedAt, &folderID,
			&activeFrom, &expiresAt, &maxClicks, &usedCount, &consumedAt); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		var fStr *string
		if folderID != nil {
			s := folderID.String()
			fStr = &s
		}
		dto := ResourceDTO{
			ID:           rID.String(),
			WorkspaceID:  wID.String(),
			ResourceType: kind,
			Title:        title,
			DomainID:     dID.String(),
			Slug:         slug,
			ShortURL:     s.buildShortURL(hostname, slug),
			Status:       state,
			Review:       review,
			Version:      version,
			HasPassword:  hasPass,
			CreatedAt:    createdAt.UTC().Format(time.RFC3339),
			UpdatedAt:    updatedAt.UTC().Format(time.RFC3339),
			Tags:         []string{},
			FolderID:     fStr,
			EffectiveStatus: ComputeEffectiveStatus(EffectiveStatusInput{
				DomainState: domState,
				State:       state,
				Review:      review,
				ActiveFrom:  activeFrom,
				ExpiresAt:   expiresAt,
				MaxClicks:   maxClicks,
				UsedCount:   usedCount,
				ConsumedAt:  consumedAt,
				HasPassword: hasPass,
				Now:         now,
			}),
		}
		items = append(items, dto)
		lastUpdated = updatedAt.UTC()
		lastID = rID
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	var nextCursor any = nil
	if hasMore {
		nextCursor = encodeCursor(wid, lastUpdated, lastID)
	}
	for i := range items {
		if rid, err := uuid.Parse(items[i].ID); err == nil {
			items[i].Tags = s.loadResourceTags(r.Context(), wid, rid)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
	})
}

// HandleCreate 处理 POST /api/v1/workspaces/{wid}/resources（M1 支持 CreateUrl）。
// 严格执行：权限 -> 校验 -> 锁序 workspace -> domain -> usage_bucket -> 预占额度 -> draft+pending -> addresses -> outbox(resource.scan)。
func (s *Service) HandleCreate(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if principal.State != "active" {
		httpapi.WriteForbidden(w, r, "email_not_verified", "账号尚未完成验证", "请先验证邮箱后再创建或发布链接。")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, principal.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "该工作空间处于暂停或关闭状态。")
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权创建链接。")
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, httpapi.MaxJSONBodyBytes+1))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "读取请求体失败。", nil)
		return
	}
	if len(rawBody) > httpapi.MaxJSONBodyBytes {
		httpapi.WritePayloadTooLarge(w, r, "")
		return
	}
	var peek struct {
		ResourceType string `json:"resource_type"`
	}
	_ = json.Unmarshal(rawBody, &peek)
	if peek.ResourceType == "file" || peek.ResourceType == "text" || peek.ResourceType == "bio" {
		s.handleCreateExtended(w, r, rawBody, peek.ResourceType)
		return
	}

	var input CreateURLInput
	if err := jsonx.DecodeStrictBytes(rawBody, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请求体格式无效或包含未允许字段："+err.Error(), nil)
		return
	}
	if input.ResourceType != "url" {
		httpapi.WriteBadRequest(w, r, "当前阶段仅支持创建 url、file 或 text 资源。", map[string]string{"resource_type": "不支持的资源类型"})
		return
	}
	domainID, err := uuid.Parse(strings.TrimSpace(input.DomainID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请选择有效的短链域名。", map[string]string{"domain_id": "域名编号无效"})
		return
	}
	targetURL, err := ValidateTargetURL(input.TargetURL, s.BlockedHosts)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"target_url": err.Error()})
		return
	}

	customSlug := false
	var chosenSlug string
	if input.Slug != nil && strings.TrimSpace(*input.Slug) != "" {
		customSlug = true
		norm, err := NormalizeAndValidateSlug(*input.Slug)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"slug": err.Error()})
			return
		}
		chosenSlug = norm
	}

	title := ""
	if input.Title != nil {
		title = strings.TrimSpace(*input.Title)
		if len([]rune(title)) > 160 {
			httpapi.WriteBadRequest(w, r, "标题长度不能超过 160 个字符。", map[string]string{"title": "长度超限"})
			return
		}
	}

	var activeFrom, expiresAt *time.Time
	if input.ActiveFrom != nil && strings.TrimSpace(*input.ActiveFrom) != "" {
		t, err := time.Parse(time.RFC3339, strings.TrimSpace(*input.ActiveFrom))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "生效时间格式无效，请使用 RFC 3339 UTC。", map[string]string{"active_from": "格式无效"})
			return
		}
		tu := t.UTC()
		activeFrom = &tu
	}
	if input.ExpiresAt != nil && strings.TrimSpace(*input.ExpiresAt) != "" {
		t, err := time.Parse(time.RFC3339, strings.TrimSpace(*input.ExpiresAt))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "过期时间格式无效，请使用 RFC 3339 UTC。", map[string]string{"expires_at": "格式无效"})
			return
		}
		tu := t.UTC()
		expiresAt = &tu
	}
	if activeFrom != nil && expiresAt != nil && !activeFrom.Before(*expiresAt) {
		httpapi.WriteBadRequest(w, r, "生效时间必须早于过期时间。", map[string]string{"expires_at": "需晚于生效时间"})
		return
	}
	if input.MaxClicks != nil && *input.MaxClicks < 1 {
		httpapi.WriteBadRequest(w, r, "最大访问次数必须大于等于 1。", map[string]string{"max_clicks": "需 >= 1"})
		return
	}

	var accessHash *string
	if input.Password != nil && *input.Password != "" {
		h, err := hashAccessPassword(*input.Password)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"password": err.Error()})
			return
		}
		accessHash = &h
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
	var routingTargetURLs []string
	routingBytes := json.RawMessage(`{}`)
	if len(input.RoutingRules) > 0 {
		validated, rTargets, err := validateAndNormalizeRouting(input.RoutingRules, s.BlockedHosts)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"routing_rules": err.Error()})
			return
		}
		rCfg := parseRoutingPayloadSafe(validated)
		if HasAdvancedRoutingRules(rCfg) {
			allowed, reason, aErr := s.checkSmartRoutingAllowed(r.Context(), wid)
			if aErr != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			if !allowed {
				httpapi.WriteForbidden(w, r, "feature_disabled", "智能分流未开启或套餐不支持", reason)
				return
			}
		}
		// 服务端掌控 rule_version：仅显式 smart_enabled=true 时赋予初始版本 1
		if rCfg.SmartEnabled != nil && *rCfg.SmartEnabled {
			rCfg.RuleVersion = 1
		} else {
			rCfg.RuleVersion = 0
		}
		if reEncoded, mErr := json.Marshal(rCfg); mErr == nil {
			validated = reEncoded
		}
		routingBytes = validated
		routingTargetURLs = rTargets
	}

	periodKey := time.Now().UTC().Format("2006-01")
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	var detail DetailDTO
	errSlugTaken := errors.New("slug_taken")
	errDomainDenied := errors.New("domain_denied")

	maxSlugAttempts := 1
	if !customSlug {
		maxSlugAttempts = 5
	}

	for attempt := 0; attempt < maxSlugAttempts; attempt++ {
		if !customSlug {
			gen, err := GenerateRandomSlug()
			if err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			chosenSlug = gen
		}

		resID := id.NewV7()
		addrID := id.NewV7()

		txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
			// 确保当月 creations 用量桶存在，随后按固定锁序加锁。
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
				VALUES ($1, 'creations', $2, 0, 0)
				ON CONFLICT (workspace_id, metric, period_key) DO NOTHING
			`, wid, periodKey); err != nil {
				return err
			}

			// 固定锁序：workspace -> domain -> usage_bucket
			if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{
				Workspaces: []uuid.UUID{wid},
				Domains:    []uuid.UUID{domainID},
				UsageBuckets: []tx.UsageBucketKey{
					{WorkspaceID: wid, Metric: "creations", PeriodKey: periodKey},
				},
			}); err != nil {
				return err
			}

			// 二次核查域名与空间套餐额度
			var domHost, domRegion, domState, domPurpose string
			var domWS *uuid.UUID
			err := pgtx.QueryRow(r.Context(), `
				SELECT workspace_id, hostname, region, state, purpose
				FROM domains WHERE id = $1
			`, domainID).Scan(&domWS, &domHost, &domRegion, &domState, &domPurpose)
			if err != nil {
				return errDomainDenied
			}
			if domState != "active" || domRegion != region || domPurpose != "short" || (domWS != nil && *domWS != wid) {
				return errDomainDenied
			}

			if err := s.reserveOrConsumeCreationQuota(r.Context(), pgtx, wid, resID, periodKey, false); err != nil {
				return err
			}

			// 写入资源（draft + pending，审核通过前不可访问）
			var createdAt, updatedAt time.Time
			err = pgtx.QueryRow(r.Context(), `
				INSERT INTO resources (
					id, workspace_id, created_by, kind, title, target_url, routing, access_hash, folder_id,
					active_from, expires_at, max_clicks, state, review, version, policy_version
				) VALUES ($1, $2, $3, 'url', $4, $5, $6, $7, $8, $9, $10, $11, 'draft', 'pending', 1, 1)
				RETURNING created_at, updated_at
			`, resID, wid, principal.UserID, title, targetURL, routingBytes, accessHash, folderID, activeFrom, expiresAt, input.MaxClicks).Scan(&createdAt, &updatedAt)
			if err != nil {
				return err
			}
			if len(input.Tags) > 0 {
				if err := s.syncResourceTags(r.Context(), pgtx, wid, resID, input.Tags); err != nil {
					return err
				}
			}
			if err := saveRevision(r.Context(), pgtx, resID, 1, principal.UserID, "pending", title, &targetURL, routingBytes); err != nil {
				return err
			}

			// 写入主地址（slug 唯一冲突返回 409 或重试随机码）
			_, err = pgtx.Exec(r.Context(), `
				INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
				VALUES ($1, $2, $3, $4, $5, 'primary')
			`, addrID, wid, resID, domainID, chosenSlug)
			if err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errSlugTaken
				}
				return err
			}

			// 写入扫描 outbox（异步审核通过后再激活并结算额度，含全部备用/分流目标 URL）
			scanPayload := map[string]any{
				"resource_id":  resID.String(),
				"workspace_id": wid.String(),
				"version":      1,
				"target_url":   targetURL,
				"period_key":   periodKey,
				"created_by":   principal.UserID.String(),
			}
			if extra := dedupExtraTargetURLs(targetURL, routingTargetURLs); len(extra) > 0 {
				scanPayload["extra_target_urls"] = extra
			}
			if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
				WorkspaceID: &wid,
				Topic:       "resource.scan",
				BusinessKey: resID.String() + ":v1",
				Payload:     scanPayload,
			}); err != nil {
				return err
			}

			if _, err := audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid,
				ActorKind:   "user",
				ActorID:     &principal.UserID,
				Event:       "resource.created",
				ObjectKind:  "resource",
				ObjectID:    &resID,
				RequestID:   reqID,
				Facts: map[string]any{
					"resource_type": "url",
					"slug":          chosenSlug,
					"domain":        domHost,
				},
			}); err != nil {
				return err
			}
			if err := s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(resID), map[string]any{
				"event":         webhooks.EventResourceCreated,
				"workspace_id":  wid.String(),
				"resource_id":   resID.String(),
				"resource_type": "url",
				"status":        "draft",
				"review":        "pending",
				"version":       1,
				"slug":          chosenSlug,
			}); err != nil {
				return err
			}

			tURL := targetURL
			var afStr, exStr *string
			if activeFrom != nil {
				s := activeFrom.Format(time.RFC3339)
				afStr = &s
			}
			if expiresAt != nil {
				s := expiresAt.Format(time.RFC3339)
				exStr = &s
			}
			var fStr *string
			if folderID != nil {
				fs := folderID.String()
				fStr = &fs
			}
			tagsOut := input.Tags
			if tagsOut == nil {
				tagsOut = []string{}
			}
			detail = DetailDTO{
				ResourceDTO: ResourceDTO{
					ID:              resID.String(),
					WorkspaceID:     wid.String(),
					ResourceType:    "url",
					Title:           title,
					DomainID:        domainID.String(),
					Slug:            chosenSlug,
					ShortURL:        s.buildShortURL(domHost, chosenSlug),
					Status:          "draft",
					Review:          "pending",
					Version:         1,
					HasPassword:     accessHash != nil,
					CreatedAt:       createdAt.UTC().Format(time.RFC3339),
					UpdatedAt:       updatedAt.UTC().Format(time.RFC3339),
					Tags:            tagsOut,
					FolderID:        fStr,
					EffectiveStatus: "pending_review",
				},
				TargetURL:    &tURL,
				ActiveFrom:   afStr,
				ExpiresAt:    exStr,
				MaxClicks:    input.MaxClicks,
				UsedCount:    0,
				RoutingRules: routingBytes,
			}
			return nil
		})

		if txErr == nil {
			w.Header().Set("ETag", `"1"`)
			httpx.WriteJSON(w, http.StatusCreated, detail)
			return
		}
		if errors.Is(txErr, errSlugTaken) {
			if customSlug {
				httpapi.WriteConflict(w, r, "slug_taken", "短码已被占用", "该别名在此域名下已被使用，请更换其他短码后重试。")
				return
			}
			continue
		}
		if errors.Is(txErr, errQuotaExceeded) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "本月创建额度已满", "当前工作空间本月短链创建配额已用尽，请升级套餐或下月再试。")
			return
		}
		if errors.Is(txErr, errDomainDenied) {
			httpapi.WriteBadRequest(w, r, "所选域名不存在、未激活或不可用于短链。", map[string]string{"domain_id": "域名不可用"})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpapi.WriteConflict(w, r, "slug_taken", "生成短码冲突", "暂时无法分配唯一短码，请稍后重试或指定自定义别名。")
}

// HandleGet 处理 GET /api/v1/workspaces/{wid}/resources/{id}。
// 返回强 ETag "<version>"；跨租户与不存在统一 404；Viewer 不可查看私密目标。
func (s *Service) HandleGet(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	resID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, _, _, err := s.lookupMembership(r.Context(), wid, principal.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	detail, createdBy, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	// 权限矩阵（docs/08-workspaces.md）：Viewer 不可查看私密目标；Member 仅可看本人创建的目标详情
	if role == "viewer" || (role == "member" && createdBy != principal.UserID) {
		detail.TargetURL = nil
	}

	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, detail.Version))
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// HandlePatch 处理 PATCH /api/v1/workspaces/{wid}/resources/{id}。
// 强制校验 If-Match（缺 428 / 不匹配 412）；改 target_url 立即停发（draft+pending）并触发重审。
func (s *Service) HandlePatch(w http.ResponseWriter, r *http.Request) {
	principal, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	resID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, principal.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "该工作空间处于暂停或关闭状态。")
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权修改链接。")
		return
	}

	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "更新资源必须携带 If-Match 请求头，请先重新读取最新详情。", nil)
		return
	}
	expectedVersion, err := parseETagVersion(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}

	var input PatchResourceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "请求体格式无效或包含未允许字段："+err.Error(), nil)
		return
	}
	if !input.Title.Set && !input.Status.Set && !input.TargetURL.Set &&
		!input.Password.Set && !input.ActiveFrom.Set && !input.ExpiresAt.Set &&
		!input.MaxClicks.Set && !input.FolderID.Set && !input.Tags.Set && !input.RoutingRules.Set &&
		!input.FileMeta.Set && !input.ContentPayload.Set {
		httpapi.WriteBadRequest(w, r, "请至少提供一个待更新字段。", nil)
		return
	}

	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	var updatedVersion int64
	var errNotFound = errors.New("not_found")
	var errForbidden = errors.New("forbidden")
	var errVersionConflict = errors.New("version_conflict")
	var errBadTransition = errors.New("bad_transition")

	var badMsg string
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		// 固定锁序：workspace -> resource
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wid},
			Resources:  []uuid.UUID{resID},
		}); err != nil {
			return err
		}

		var createdBy uuid.UUID
		var kind, title, curState, curReview string
		var curTarget, curAccessHash *string
		var curRouting, curPayload json.RawMessage
		var curBurn bool
		var curFolderID *uuid.UUID
		var curActiveFrom, curExpiresAt *time.Time
		var curMaxClicks *int64
		var curVersion, curPolicyVer int64

		err := pgtx.QueryRow(r.Context(), `
			SELECT created_by, kind, title, target_url, routing, payload, burn, access_hash, folder_id, active_from, expires_at, max_clicks,
			       state, review, version, policy_version
			FROM resources
			WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		`, resID, wid).Scan(&createdBy, &kind, &title, &curTarget, &curRouting, &curPayload, &curBurn, &curAccessHash, &curFolderID, &curActiveFrom, &curExpiresAt, &curMaxClicks,
			&curState, &curReview, &curVersion, &curPolicyVer)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if role == "member" && createdBy != principal.UserID {
			return errForbidden
		}
		if curVersion != expectedVersion {
			return errVersionConflict
		}

		newTitle := title
		if input.Title.Set {
			if input.Title.Null {
				newTitle = ""
			} else {
				newTitle = strings.TrimSpace(input.Title.Value)
				if len([]rune(newTitle)) > 160 {
					badMsg = "标题长度不能超过 160 个字符。"
					return errBadTransition
				}
			}
		}

		targetChanged := false
		newTarget := curTarget
		if input.TargetURL.Set {
			if kind != "url" {
				badMsg = "仅短网址资源支持修改 target_url。"
				return errBadTransition
			}
			if input.TargetURL.Null {
				badMsg = "target_url 不能为空。"
				return errBadTransition
			}
			norm, err := ValidateTargetURL(input.TargetURL.Value, s.BlockedHosts)
			if err != nil {
				badMsg = err.Error()
				return errBadTransition
			}
			if curTarget == nil || *curTarget != norm {
				newTarget = &norm
				targetChanged = true
			}
		}

		newActiveFrom := curActiveFrom
		if input.ActiveFrom.Set {
			if input.ActiveFrom.Null {
				newActiveFrom = nil
			} else {
				t, err := time.Parse(time.RFC3339, strings.TrimSpace(input.ActiveFrom.Value))
				if err != nil {
					badMsg = "active_from 时间格式无效。"
					return errBadTransition
				}
				tu := t.UTC()
				newActiveFrom = &tu
			}
		}
		newExpiresAt := curExpiresAt
		if input.ExpiresAt.Set {
			if input.ExpiresAt.Null {
				newExpiresAt = nil
			} else {
				t, err := time.Parse(time.RFC3339, strings.TrimSpace(input.ExpiresAt.Value))
				if err != nil {
					badMsg = "expires_at 时间格式无效。"
					return errBadTransition
				}
				tu := t.UTC()
				newExpiresAt = &tu
			}
		}
		if newActiveFrom != nil && newExpiresAt != nil && !newActiveFrom.Before(*newExpiresAt) {
			badMsg = "生效时间必须早于过期时间。"
			return errBadTransition
		}

		newMaxClicks := curMaxClicks
		if input.MaxClicks.Set {
			if input.MaxClicks.Null {
				newMaxClicks = nil
			} else {
				if input.MaxClicks.Value < 1 {
					badMsg = "max_clicks 必须大于等于 1。"
					return errBadTransition
				}
				v := input.MaxClicks.Value
				newMaxClicks = &v
			}
		}

		newAccessHash := curAccessHash
		passwordChanged := false
		if input.Password.Set {
			passwordChanged = true
			if input.Password.Null {
				newAccessHash = nil
			} else {
				h, err := hashAccessPassword(input.Password.Value)
				if err != nil {
					badMsg = err.Error()
					return errBadTransition
				}
				newAccessHash = &h
			}
		}

		newFolderID := curFolderID
		if input.FolderID.Set {
			if input.FolderID.Null {
				newFolderID = nil
			} else {
				fid, err := uuid.Parse(strings.TrimSpace(input.FolderID.Value))
				if err != nil {
					badMsg = "文件夹编号无效。"
					return errBadTransition
				}
				var folderOK bool
				if err := pgtx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM folders WHERE id = $1 AND workspace_id = $2)`, fid, wid).Scan(&folderOK); err != nil {
					return err
				}
				if !folderOK {
					badMsg = "所选文件夹不存在或不属于当前工作空间。"
					return errBadTransition
				}
				newFolderID = &fid
			}
		}

		newRouting := curRouting
		routingTargetsChanged := false
		routingRulesChanged := false
		if input.RoutingRules.Set {
			curCfg := parseRoutingPayloadSafe(curRouting)
			if input.RoutingRules.Null || len(input.RoutingRules.Value) == 0 {
				newRouting = json.RawMessage(`{}`)
			} else {
				validated, newTargets, err := validateAndNormalizeRouting(input.RoutingRules.Value, s.BlockedHosts)
				if err != nil {
					badMsg = err.Error()
					return errBadTransition
				}
				newCfg := parseRoutingPayloadSafe(validated)
				curSig := advancedRoutingSignature(curCfg)
				newSig := advancedRoutingSignature(newCfg)
				advChanged := curSig != newSig
				tryingEnable := newCfg.SmartEnabled != nil && *newCfg.SmartEnabled

				if (advChanged && HasAdvancedRoutingRules(newCfg)) || (tryingEnable && (curCfg.SmartEnabled == nil || !*curCfg.SmartEnabled)) {
					allowed, reason, aErr := s.checkSmartRoutingAllowed(r.Context(), wid)
					if aErr != nil {
						return aErr
					}
					if !allowed {
						badMsg = reason
						return errFeatureDisabled
					}
				}
				if advChanged {
					newCfg.RuleVersion = curCfg.RuleVersion + 1
					routingRulesChanged = true
				} else {
					// 保留服务端权威版本号，不允许客户端伪造覆写
					newCfg.RuleVersion = curCfg.RuleVersion
				}
				if reEncoded, mErr := json.Marshal(newCfg); mErr == nil {
					validated = reEncoded
				}
				oldTargets := extractRoutingTargetURLs(curRouting)
				if !stringSlicesEqualSet(oldTargets, newTargets) {
					routingTargetsChanged = true
				}
				newRouting = validated
			}
		}
		if len(newRouting) == 0 {
			newRouting = json.RawMessage(`{}`)
		}

		newPayload := curPayload
		if input.FileMeta.Set {
			if kind != "file" || input.FileMeta.Null {
				badMsg = "仅文件分享资源支持修改 file_meta。"
				return errBadTransition
			}
			fm := input.FileMeta.Value
			if fm.Disposition != "inline" && fm.Disposition != "attachment" {
				badMsg = "file_meta.disposition 仅支持 inline 或 attachment。"
				return errBadTransition
			}
			pm := map[string]any{"disposition": fm.Disposition}
			if fm.DownloadFilename != nil && strings.TrimSpace(*fm.DownloadFilename) != "" {
				pm["download_filename"] = strings.TrimSpace(*fm.DownloadFilename)
			}
			b, err := json.Marshal(pm)
			if err != nil {
				return err
			}
			newPayload = b
		}
		if input.ContentPayload.Set {
			if kind != "text" || input.ContentPayload.Null {
				badMsg = "仅可编辑的文本资源支持修改 content_payload。"
				return errBadTransition
			}
			if curBurn {
				badMsg = "阅后即焚文本不允许编辑正文。"
				return errBadTransition
			}
			var existingMeta map[string]any
			_ = json.Unmarshal(curPayload, &existingMeta)
			if ed, _ := existingMeta["editable"].(bool); !ed {
				badMsg = "该文本资源未开启可编辑模式，无法修改正文。"
				return errBadTransition
			}
			var tp TextPayloadInput
			if err := jsonx.DecodeStrictBytes(input.ContentPayload.Value, &tp); err != nil {
				badMsg = "文本正文参数无效：" + err.Error()
				return errBadTransition
			}
			if tp.Burn {
				badMsg = "已创建的普通文本不能切换为阅后即焚。"
				return errBadTransition
			}
			switch tp.Format {
			case "plain", "markdown", "code", "json":
			default:
				badMsg = "文本格式仅支持 plain、markdown、code 或 json。"
				return errBadTransition
			}
			if len(tp.Content) == 0 || len([]rune(tp.Content)) > MaxTextRunes || len(tp.Content) > MaxTextBytes {
				badMsg = "文本正文不能为空，且不超过 100,000 字符或 400 KiB。"
				return errBadTransition
			}
			if tp.Format == "json" && !json.Valid([]byte(tp.Content)) {
				badMsg = "JSON 语法无效，请修正后重试。"
				return errBadTransition
			}
			if s.Cipher == nil {
				return errors.New("cipher_unavailable")
			}
			aad := []byte("text:" + wid.String() + ":" + resID.String())
			sealed, err := s.Cipher.Encrypt([]byte(tp.Content), aad)
			if err != nil {
				return err
			}
			lang := ""
			if tp.Language != nil {
				lang = strings.TrimSpace(*tp.Language)
			}
			b, err := json.Marshal(map[string]any{
				"format":     tp.Format,
				"language":   lang,
				"editable":   tp.Editable,
				"burn":       false,
				"consumed":   false,
				"cipher_b64": base64.StdEncoding.EncodeToString(sealed),
			})
			if err != nil {
				return err
			}
			newPayload = b
		}

		newState := curState
		newReview := curReview

		if input.Status.Set {
			if input.Status.Null {
				badMsg = "status 不能为空。"
				return errBadTransition
			}
			want := input.Status.Value
			switch want {
			case "paused":
				newState = "paused"
			case "active":
				if curReview == "blocked" {
					badMsg = "该资源因安全限制被拦截，无法直接恢复。"
					return errBadTransition
				}
				if curReview != "approved" {
					badMsg = "该资源尚未通过安全审核，暂不可恢复为公开访问状态。"
					return errBadTransition
				}
				newState = "active"
			default:
				badMsg = "仅允许将状态切换为 active 或 paused。"
				return errBadTransition
			}
		}

		// 修改目标网址、分流/到期兜底目标 URL 或实质变更高级分流规则后立即停发并重新送审（docs/09-links.md / R01）
		needsRescan := targetChanged || routingTargetsChanged || routingRulesChanged
		if needsRescan {
			newState = "draft"
			newReview = "pending"
		}

		newVersion := curVersion + 1
		newPolicyVer := curPolicyVer + 1
		updatedVersion = newVersion

		if _, err := pgtx.Exec(r.Context(), `
			UPDATE resources
			SET title = $3,
			    target_url = $4,
			    routing = $5,
			    payload = $6,
			    access_hash = $7,
			    folder_id = $8,
			    active_from = $9,
			    expires_at = $10,
			    max_clicks = $11,
			    state = $12,
			    review = $13,
			    version = $14,
			    policy_version = $15,
			    updated_at = now()
			WHERE id = $1 AND workspace_id = $2
		`, resID, wid, newTitle, newTarget, newRouting, newPayload, newAccessHash, newFolderID, newActiveFrom, newExpiresAt, newMaxClicks,
			newState, newReview, newVersion, newPolicyVer); err != nil {
			return err
		}

		if passwordChanged {
			// 修改或清除访问密码立即吊销所有旧的访客解锁授权
			_, _ = pgtx.Exec(r.Context(), `UPDATE access_grants SET revoked_at = now() WHERE resource_id = $1 AND revoked_at IS NULL`, resID)
		}
		if input.Tags.Set {
			var tags []string
			if !input.Tags.Null {
				tags = input.Tags.Value
			}
			if err := s.syncResourceTags(r.Context(), pgtx, wid, resID, tags); err != nil {
				return err
			}
		}
		if err := saveRevision(r.Context(), pgtx, resID, newVersion, principal.UserID, newReview, newTitle, newTarget, newRouting); err != nil {
			return err
		}

		// 写入 edge_changes 驱动边缘网关缓存失效（统一使用严格单调递增的 policy_version）
		effect := "invalidate"
		if newState == "active" && newReview == "approved" {
			effect = "upsert"
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, $3)
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer, effect); err != nil {
			return err
		}

		if needsRescan {
			allRoutingTargets := extractRoutingTargetURLs(newRouting)
			scanTarget := ""
			if newTarget != nil && strings.TrimSpace(*newTarget) != "" {
				scanTarget = strings.TrimSpace(*newTarget)
			} else if len(allRoutingTargets) > 0 {
				scanTarget = strings.TrimSpace(allRoutingTargets[0])
			}
			if scanTarget != "" {
				scanPayload := map[string]any{
					"resource_id":  resID.String(),
					"workspace_id": wid.String(),
					"version":      newVersion,
					"target_url":   scanTarget,
					"created_by":   createdBy.String(),
					"rescan":       true,
				}
				if extra := dedupExtraTargetURLs(scanTarget, allRoutingTargets); len(extra) > 0 {
					scanPayload["extra_target_urls"] = extra
				}
				if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
					WorkspaceID: &wid,
					Topic:       "resource.scan",
					BusinessKey: fmt.Sprintf("%s:v%d", resID.String(), newVersion),
					Payload:     scanPayload,
				}); err != nil {
					return err
				}
			}
		}

		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid,
			ActorKind:   "user",
			ActorID:     &principal.UserID,
			Event:       "resource.updated",
			ObjectKind:  "resource",
			ObjectID:    &resID,
			RequestID:   reqID,
			Facts: map[string]any{
				"version":        newVersion,
				"state":          newState,
				"review":         newReview,
				"target_changed": targetChanged,
			},
		})
		if err != nil {
			return err
		}
		return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedKey(resID, newVersion), map[string]any{
			"event":          webhooks.EventResourceUpdated,
			"workspace_id":   wid.String(),
			"resource_id":    resID.String(),
			"resource_type":  kind,
			"status":         newState,
			"review":         newReview,
			"version":        newVersion,
			"policy_version": newPolicyVer,
		})
	})

	if txErr != nil {
		switch {
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可修改自己创建的资源。")
		case errors.Is(txErr, errFeatureDisabled):
			httpapi.WriteForbidden(w, r, "feature_disabled", "智能分流未开启或套餐不支持", badMsg)
		case errors.Is(txErr, errVersionConflict):
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "该资源已被其他人或审核流程更新，请重新加载后再提交。", nil)
		case errors.Is(txErr, errBadTransition):
			httpapi.WriteBadRequest(w, r, badMsg, nil)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}

	// 提交成功后通过 Redis Pub/Sub 唤醒边缘网关立即同步（失败不影响主事务，边缘有定时拉取兜底）
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, resID.String()).Err()
	}

	detail, _, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, updatedVersion))
	httpx.WriteJSON(w, http.StatusOK, detail)
}

func (s *Service) loadDetail(ctx context.Context, wid, resID uuid.UUID) (DetailDTO, uuid.UUID, error) {
	var d DetailDTO
	var rID, wID, dID, createdBy uuid.UUID
	var kind, title, slug, hostname, domState, state, review string
	var version, usedCount int64
	var hasPass bool
	var createdAt, updatedAt time.Time
	var folderID *uuid.UUID
	var activeFrom, expiresAt, consumedAt *time.Time
	var maxClicks *int64
	var targetURL *string

	var routingBytes json.RawMessage
	err := s.Pool.QueryRow(ctx, `
		SELECT r.id, r.workspace_id, r.created_by, r.kind, r.title, a.domain_id, a.slug, d.hostname, d.state,
		       r.state, r.review, r.version, (r.access_hash IS NOT NULL AND r.access_hash <> ''),
		       r.created_at, r.updated_at, r.folder_id, r.target_url, r.routing, r.active_from, r.expires_at, r.max_clicks, r.used_count, r.consumed_at
		FROM resources r
		JOIN addresses a ON a.resource_id = r.id AND a.status = 'primary'
		JOIN domains d ON d.id = a.domain_id
		WHERE r.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL
	`, resID, wid).Scan(&rID, &wID, &createdBy, &kind, &title, &dID, &slug, &hostname, &domState,
		&state, &review, &version, &hasPass, &createdAt, &updatedAt, &folderID, &targetURL, &routingBytes,
		&activeFrom, &expiresAt, &maxClicks, &usedCount, &consumedAt)
	if err != nil {
		return d, uuid.Nil, err
	}

	var fStr, afStr, exStr *string
	if folderID != nil {
		s := folderID.String()
		fStr = &s
	}
	if activeFrom != nil {
		s := activeFrom.UTC().Format(time.RFC3339)
		afStr = &s
	}
	if expiresAt != nil {
		s := expiresAt.UTC().Format(time.RFC3339)
		exStr = &s
	}
	d = DetailDTO{
		ResourceDTO: ResourceDTO{
			ID:           rID.String(),
			WorkspaceID:  wID.String(),
			ResourceType: kind,
			Title:        title,
			DomainID:     dID.String(),
			Slug:         slug,
			ShortURL:     s.buildShortURL(hostname, slug),
			Status:       state,
			Review:       review,
			Version:      version,
			HasPassword:  hasPass,
			CreatedAt:    createdAt.UTC().Format(time.RFC3339),
			UpdatedAt:    updatedAt.UTC().Format(time.RFC3339),
			Tags:         s.loadResourceTags(ctx, wid, rID),
			FolderID:     fStr,
			EffectiveStatus: ComputeEffectiveStatus(EffectiveStatusInput{
				DomainState: domState,
				State:       state,
				Review:      review,
				ActiveFrom:  activeFrom,
				ExpiresAt:   expiresAt,
				MaxClicks:   maxClicks,
				UsedCount:   usedCount,
				ConsumedAt:  consumedAt,
				HasPassword: hasPass,
				Now:         time.Now().UTC(),
			}),
		},
		TargetURL:    targetURL,
		ActiveFrom:   afStr,
		ExpiresAt:    exStr,
		MaxClicks:    maxClicks,
		UsedCount:    usedCount,
		RoutingRules: routingBytes,
	}
	return d, createdBy, nil
}

func parseETagVersion(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	s = strings.Trim(s, `"`)
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil || v < 1 {
		return 0, errors.New("invalid etag")
	}
	return v, nil
}

func encodeCursor(wid uuid.UUID, ts time.Time, id uuid.UUID) string {
	raw := fmt.Sprintf("%s|%d|%s", wid.String(), ts.UnixNano(), id.String())
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func decodeCursor(expectedWID uuid.UUID, cursor string) (time.Time, uuid.UUID, bool) {
	b, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	parts := strings.Split(string(b), "|")
	if len(parts) != 3 {
		return time.Time{}, uuid.Nil, false
	}
	if parts[0] != expectedWID.String() {
		return time.Time{}, uuid.Nil, false
	}
	nanos, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	uid, err := uuid.Parse(parts[2])
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	return time.Unix(0, nanos).UTC(), uid, true
}
