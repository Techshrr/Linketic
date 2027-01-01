package domains

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"
	"golang.org/x/net/idna"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
)

const stepUpDuration = 10 * time.Minute

// Service 提供自定义域名绑定、DNS 记录生成、主动复查与安全解绑（docs/14-domains.md）。
type Service struct {
	Pool          *pgxpool.Pool
	Redis         *goredis.Client
	Region        string
	SaaSTarget    string
	ShortHost     string
	FileHost      string
	BrandDomain   string
	DomainMode    string
	ReservedHosts []string
}

// NewService 创建自定义域名服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, region, saasTarget, shortHost, fileHost string) *Service {
	return &Service{
		Pool:       pool,
		Redis:      rdb,
		Region:     region,
		SaaSTarget: strings.TrimSpace(saasTarget),
		ShortHost:  strings.TrimSpace(shortHost),
		FileHost:   strings.TrimSpace(fileHost),
	}
}

// providerName 返回符合数据库 CHECK 约束（'cloudflare' | 'caddy'）的域名适配器名称。
// 说明：db/postgres/001_core.sql 约束 domains.provider 仅允许 platform/cloudflare/caddy，
// 其中 platform 仅限共享域名（workspace_id IS NULL），因此开发态 fixture 归一化为 caddy。
func (s *Service) providerName() string {
	switch strings.ToLower(strings.TrimSpace(s.DomainMode)) {
	case "cloudflare":
		return "cloudflare"
	case "caddy":
		return "caddy"
	default:
		return "caddy"
	}
}

func (s *Service) reservedHosts() []string {
	seen := make(map[string]struct{})
	out := make([]string, 0, 3+len(s.ReservedHosts))
	add := func(h string) {
		h = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if h == "" {
			return
		}
		if _, ok := seen[h]; ok {
			return
		}
		seen[h] = struct{}{}
		out = append(out, h)
	}
	add(s.ShortHost)
	add(s.FileHost)
	add(s.BrandDomain)
	for _, h := range s.ReservedHosts {
		add(h)
	}
	return out
}

func (s *Service) reservedHostsCtx(ctx context.Context) []string {
	out := s.reservedHosts()
	if s.Pool == nil {
		return out
	}
	var raw []byte
	if err := s.Pool.QueryRow(ctx, `SELECT value FROM system_settings WHERE key = 'domains'`).Scan(&raw); err != nil || len(raw) == 0 {
		return out
	}
	var cfg struct {
		ReservedRootDomains []string `json:"reserved_root_domains"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return out
	}
	seen := make(map[string]struct{}, len(out)+len(cfg.ReservedRootDomains))
	for _, h := range out {
		seen[h] = struct{}{}
	}
	for _, h := range cfg.ReservedRootDomains {
		hl := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if hl == "" {
			continue
		}
		if _, ok := seen[hl]; ok {
			continue
		}
		seen[hl] = struct{}{}
		out = append(out, hl)
	}
	return out
}

// domainCheckSnapshot 表示最近一次 verify 检查记录。
type domainCheckSnapshot struct {
	Result  string
	Details map[string]any
}

func parseDomainCheck(result *string, rawDetails []byte) *domainCheckSnapshot {
	if result == nil || strings.TrimSpace(*result) == "" {
		return nil
	}
	snap := &domainCheckSnapshot{
		Result:  strings.TrimSpace(*result),
		Details: map[string]any{},
	}
	if len(rawDetails) > 0 {
		_ = json.Unmarshal(rawDetails, &snap.Details)
	}
	return snap
}

func detailString(details map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := details[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func detailBool(details map[string]any, key string) (bool, bool) {
	if v, ok := details[key]; ok {
		if b, ok := v.(bool); ok {
			return b, true
		}
	}
	return false, false
}

func (s *Service) extractProblem(state string, check *domainCheckSnapshot) string {
	if check == nil || state == "active" || state == "released" {
		return ""
	}
	if check.Result == "ok" || check.Result == "active" || check.Result == "verified" {
		return ""
	}
	return detailString(check.Details, "reason", "message", "reason_code")
}

// NormalizeHostname 规范化域名为 ASCII 小写 FQDN，拒绝 IP、通配符、本机/内网及平台保留域。
func NormalizeHostname(raw string, reservedHosts ...string) (string, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimSuffix(s, ".")
	if s == "" {
		return "", errors.New("域名不能为空")
	}
	if strings.ContainsAny(s, "/\\?# \t\r\n:*@") {
		return "", errors.New("域名格式无效，不允许包含协议、路径、端口或通配符")
	}
	ascii, err := idna.Lookup.ToASCII(strings.ToLower(s))
	if err != nil {
		return "", errors.New("域名无法转换为合法 ASCII 主机名")
	}
	ascii = strings.ToLower(strings.TrimSuffix(ascii, "."))
	if len(ascii) < 3 || len(ascii) > 253 || !strings.Contains(ascii, ".") {
		return "", errors.New("请输入完整的有效域名（如 go.example.com）")
	}
	if net.ParseIP(ascii) != nil {
		return "", errors.New("不支持绑定 IP 地址")
	}
	if ascii == "localhost" || strings.HasSuffix(ascii, ".localhost") || strings.HasSuffix(ascii, ".internal") {
		return "", errors.New("不支持绑定本机或内网域名")
	}
	for _, r := range reservedHosts {
		r = strings.ToLower(strings.TrimSpace(r))
		if r != "" && (ascii == r || strings.HasSuffix(ascii, "."+r)) {
			return "", fmt.Errorf("不能绑定平台保留域名 %s", r)
		}
	}
	return ascii, nil
}

func (s *Service) membership(r *http.Request, wid, uid uuid.UUID) (role, region, wsState string, err error) {
	err = s.Pool.QueryRow(r.Context(), `
		SELECT m.role, w.region, w.state
		FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, uid, s.Region).Scan(&role, &region, &wsState)
	return
}

func writeWorkspaceUnavailable(w http.ResponseWriter, r *http.Request) {
	httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法执行修改操作。")
}

func (s *Service) requireStepUp(w http.ResponseWriter, r *http.Request, p httpapi.AuthPrincipal) bool {
	var stepUpAt *time.Time
	err := s.Pool.QueryRow(r.Context(), `SELECT step_up_at FROM sessions WHERE id = $1 AND user_id = $2`, p.SessionID, p.UserID).Scan(&stepUpAt)
	if err != nil || stepUpAt == nil || time.Since(*stepUpAt) > stepUpDuration {
		httpapi.WriteForbidden(w, r, "step_up_required", "需要近期身份验证", "解绑自定义域名涉及全站流量，请先完成二次身份验证。")
		return false
	}
	return true
}

func (s *Service) buildRecords(hostname, ownershipRecord string, isShared bool, state string, check *domainCheckSnapshot) []map[string]any {
	if isShared {
		return []map[string]any{}
	}
	routingRec := map[string]any{
		"record_type": "CNAME",
		"host":        hostname,
		"value":       s.SaaSTarget,
		"purpose":     "routing",
	}
	var txtRec map[string]any
	if ownershipRecord != "" {
		txtRec = map[string]any{
			"record_type": "TXT",
			"host":        "_linketic-verify." + hostname,
			"value":       ownershipRecord,
			"purpose":     "ownership",
		}
	}

	if check != nil && state != "released" {
		msg := detailString(check.Details, "reason", "message", "reason_code")
		if ownershipOK, hasOwn := detailBool(check.Details, "ownership_ok"); hasOwn {
			if txtRec != nil {
				txtRec["verified"] = ownershipOK
				if !ownershipOK && msg != "" {
					txtRec["reason"] = msg
				}
			}
			// 仅在所有权已通过或检查结果显式包含 routing_ok=true 时标定路由记录状态，
			// 避免所有权未过导致尚未执行 CNAME 校验时被误报为 CNAME 错误。
			if routingOK, hasRoute := detailBool(check.Details, "routing_ok"); hasRoute && (ownershipOK || routingOK) {
				routingRec["verified"] = routingOK
				if !routingOK && msg != "" {
					routingRec["reason"] = msg
				}
			} else if ownershipOK && (state == "active" || state == "issuing" || state == "verified") {
				routingRec["verified"] = true
			}
		} else if state == "active" {
			routingRec["verified"] = true
			if txtRec != nil {
				txtRec["verified"] = true
			}
		}
	} else if state == "active" {
		routingRec["verified"] = true
		if txtRec != nil {
			txtRec["verified"] = true
		}
	}

	records := []map[string]any{routingRec}
	if txtRec != nil {
		records = append(records, txtRec)
	}
	return records
}

func (s *Service) domainToDTO(id uuid.UUID, wsID *uuid.UUID, hostname, purpose, region, state string, ownRec, defaultURL, notFoundURL *string, validUntil *time.Time, version int64, check *domainCheckSnapshot) map[string]any {
	own := ""
	if ownRec != nil {
		own = *ownRec
	}
	shared := wsID == nil
	dto := map[string]any{
		"id":            id.String(),
		"hostname":      hostname,
		"purpose":       purpose,
		"region":        region,
		"state":         state,
		"records":       s.buildRecords(hostname, own, shared, state, check),
		"default_url":   defaultURL,
		"not_found_url": notFoundURL,
		"version":       version,
		"shared":        shared,
	}
	if validUntil != nil {
		dto["valid_until"] = validUntil.UTC().Format(time.RFC3339)
	}
	if problem := s.extractProblem(state, check); problem != "" {
		dto["problem"] = problem
	}
	return dto
}

// HandleList 处理 GET /api/v1/workspaces/{wid}/domains。
func (s *Service) HandleList(w http.ResponseWriter, r *http.Request) {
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
	_, region, _, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT d.id, d.workspace_id, d.hostname, d.purpose, d.region, d.state,
		       d.ownership_record, d.default_url, d.not_found_url, d.valid_until, d.version,
		       lc.result, lc.details
		FROM domains d
		LEFT JOIN LATERAL (
			SELECT dc.result, dc.details
			FROM domain_checks dc
			WHERE dc.domain_id = d.id AND dc.kind = 'verify' AND dc.checked_at >= d.created_at
			ORDER BY dc.checked_at DESC, dc.id DESC
			LIMIT 1
		) lc ON true
		WHERE d.region = $1
		  AND (d.workspace_id = $2 OR (d.workspace_id IS NULL AND d.provider = 'platform' AND d.state = 'active'))
		ORDER BY (d.workspace_id IS NULL) DESC, d.created_at DESC
		LIMIT 100
	`, region, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0)
	for rows.Next() {
		var did uuid.UUID
		var wsID *uuid.UUID
		var host, purpose, reg, state string
		var own, defURL, nfURL, checkResult *string
		var validUntil *time.Time
		var ver int64
		var checkDetails []byte
		if rows.Scan(&did, &wsID, &host, &purpose, &reg, &state, &own, &defURL, &nfURL, &validUntil, &ver, &checkResult, &checkDetails) == nil {
			check := parseDomainCheck(checkResult, checkDetails)
			items = append(items, s.domainToDTO(did, wsID, host, purpose, reg, state, own, defURL, nfURL, validUntil, ver, check))
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// CreateDomainInput 对应 CreateDomainInput。
type CreateDomainInput struct {
	Hostname string `json:"hostname"`
	Purpose  string `json:"purpose"`
}

// HandleCreate 处理 POST /api/v1/workspaces/{wid}/domains（admin+，校验套餐额度，生成唯一 TXT 令牌）。
func (s *Service) HandleCreate(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagCustomDomainsEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "自定义域名功能已关闭", "平台当前已暂停绑定新的自定义域名，请稍后再试。")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可绑定自定义域名。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input CreateDomainInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "域名绑定参数无效。", nil)
		return
	}
	if input.Purpose != "short" && input.Purpose != "file" && input.Purpose != "bio" {
		httpapi.WriteBadRequest(w, r, "域名用途仅支持 short、file 或 bio。", nil)
		return
	}
	host, err := NormalizeHostname(input.Hostname, s.reservedHostsCtx(r.Context())...)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"hostname": err.Error()})
		return
	}
	provider := s.providerName()

	rawTok, _, err := crypto.RandomToken(16)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	txtValue := "linketic-verify=" + rawTok

	errQuota := errors.New("quota_exceeded")
	errInUse := errors.New("domain_in_use")
	errPlatformReserved := errors.New("domain_reserved_platform")
	var domID uuid.UUID
	var version int64 = 1

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var limitsBytes []byte
		if err := pgtx.QueryRow(r.Context(), `
			SELECT p.limits FROM workspaces w JOIN plan_versions p ON p.id = w.plan_id WHERE w.id = $1
		`, wid).Scan(&limitsBytes); err != nil {
			return err
		}
		var limits struct {
			Domains *int `json:"domains"`
		}
		_ = json.Unmarshal(limitsBytes, &limits)

		var activeCount int
		_ = pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM domains
			WHERE workspace_id = $1 AND state NOT IN ('released')
		`, wid).Scan(&activeCount)
		if limits.Domains != nil && activeCount >= *limits.Domains {
			return errQuota
		}

		// 检查域名是否已存在（禁止认领 provider='platform' 域名；released 域名需同 region 隔离，生成全新 TXT 并重新验证）
		var existID uuid.UUID
		var existState, existProvider, existRegion string
		var existVer int64
		err := pgtx.QueryRow(r.Context(), `
			SELECT id, state, version, COALESCE(provider, ''), COALESCE(region, '')
			FROM domains WHERE hostname = $1 FOR UPDATE
		`, host).Scan(&existID, &existState, &existVer, &existProvider, &existRegion)
		if err == nil {
			if strings.EqualFold(existProvider, "platform") {
				return errPlatformReserved
			}
			if existState != "released" {
				return errInUse
			}
			if existRegion != "" && existRegion != region {
				return errInUse
			}
			domID = existID
			version = existVer + 1
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE domains
				SET workspace_id = $2, purpose = $3, region = $4, provider = $7, state = 'pending',
				    ownership_record = $5, provider_ref = NULL, verified_at = NULL, valid_until = NULL,
				    default_url = NULL, not_found_url = NULL, version = $6, created_at = now()
				WHERE id = $1
			`, domID, wid, input.Purpose, region, txtValue, version, provider); err != nil {
				return err
			}
		} else if errors.Is(err, pgx.ErrNoRows) {
			domID = id.NewV7()
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, ownership_record, version)
				VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, 1)
			`, domID, wid, host, input.Purpose, region, provider, txtValue); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errInUse
				}
				return err
			}
		} else {
			return err
		}

		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "domain.created", ObjectKind: "domain", ObjectID: &domID,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"hostname": host, "purpose": input.Purpose},
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errQuota) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "自定义域名配额已满", "当前套餐已达到可绑定自定义域名上限，请升级套餐后重试。")
			return
		}
		if errors.Is(txErr, errPlatformReserved) {
			httpapi.WriteConflict(w, r, "domain_reserved_platform", "平台域名不可认领", "该域名为平台保留或共享域名，禁止普通工作空间绑定认领。")
			return
		}
		if errors.Is(txErr, errInUse) {
			httpapi.WriteConflict(w, r, "domain_in_use", "域名已被占用", "该域名已绑定到其他空间或正在处理中。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, version))
	httpx.WriteJSON(w, http.StatusCreated, s.domainToDTO(domID, &wid, host, input.Purpose, region, "pending", &txtValue, nil, nil, nil, version, nil))
}

// HandleGet 处理 GET /api/v1/workspaces/{wid}/domains/{id}。
func (s *Service) HandleGet(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	domID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, region, _, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	dto, ver, err := s.loadDomain(r, wid, region, domID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, ver))
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// EditDomainInput 对应 EditDomainInput。
type EditDomainInput struct {
	DefaultURL  jsonx.OptionalNullable[string] `json:"default_url"`
	NotFoundURL jsonx.OptionalNullable[string] `json:"not_found_url"`
}

// HandleEdit 处理 PATCH /api/v1/workspaces/{wid}/domains/{id}。
func (s *Service) HandleEdit(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	domID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可修改域名兜底设置。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "修改域名兜底设置必须携带 If-Match 请求头，请先重新读取最新详情。", nil)
		return
	}
	expectedVer, err := parseDomainETag(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}
	var input EditDomainInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "修改参数无效。", nil)
		return
	}
	if !input.DefaultURL.Set && !input.NotFoundURL.Set {
		httpapi.WriteBadRequest(w, r, "请至少提供 default_url 或 not_found_url 之一。", nil)
		return
	}
	var selfHost string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT hostname FROM domains WHERE id = $1 AND workspace_id = $2
	`, domID, wid).Scan(&selfHost); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	reserved := append(s.reservedHostsCtx(r.Context()), selfHost)
	var validatedDef, validatedNF *string
	if input.DefaultURL.Set && !input.DefaultURL.Null {
		u, err := resources.ValidateTargetURL(input.DefaultURL.Value, reserved)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"default_url": err.Error()})
			return
		}
		validatedDef = &u
	}
	if input.NotFoundURL.Set && !input.NotFoundURL.Null {
		u, err := resources.ValidateTargetURL(input.NotFoundURL.Value, reserved)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"not_found_url": err.Error()})
			return
		}
		validatedNF = &u
	}

	errNotFound := errors.New("not_found")
	errVersionConflict := errors.New("version_conflict")
	errUnavailable := errors.New("domain_unavailable")
	var newVer int64
	if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var curDef, curNF *string
		var curVer int64
		var curState string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT default_url, not_found_url, version, state
			FROM domains WHERE id = $1 AND workspace_id = $2
			FOR UPDATE
		`, domID, wid).Scan(&curDef, &curNF, &curVer, &curState); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if curState == "released" || curState == "detaching" {
			return errUnavailable
		}
		if curVer != expectedVer {
			return errVersionConflict
		}
		if input.DefaultURL.Set {
			if input.DefaultURL.Null {
				curDef = nil
			} else {
				curDef = validatedDef
			}
		}
		if input.NotFoundURL.Set {
			if input.NotFoundURL.Null {
				curNF = nil
			} else {
				curNF = validatedNF
			}
		}
		if err := pgtx.QueryRow(r.Context(), `
			UPDATE domains SET default_url = $3, not_found_url = $4, version = version + 1
			WHERE id = $1 AND workspace_id = $2 AND version = $5
			RETURNING version
		`, domID, wid, curDef, curNF, expectedVer).Scan(&newVer); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, $2, 'upsert')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, domID, newVer); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "domain.edited", ObjectKind: "domain", ObjectID: &domID,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"version": newVer},
		})
		return err
	}); err != nil {
		if errors.Is(err, errNotFound) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(err, errUnavailable) {
			httpapi.WriteConflict(w, r, "domain_unavailable", "域名当前不可编辑", "解绑中或已释放的域名不能修改兜底设置。")
			return
		}
		if errors.Is(err, errVersionConflict) {
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "域名配置已被其他人更新，请刷新后重试。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, domID.String()).Err()
	}
	dto, ver, err := s.loadDomain(r, wid, region, domID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, ver))
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// HandleVerify 处理 POST /api/v1/workspaces/{wid}/domains/{id}/verify（投递 domain.verify 异步复查）。
func (s *Service) HandleVerify(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	domID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可发起域名验证。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var host, state string
	var ownRec *string
	var ver int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT hostname, state, ownership_record, version
		FROM domains WHERE id = $1 AND workspace_id = $2
	`, domID, wid).Scan(&host, &state, &ownRec, &ver); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if state == "detaching" || state == "released" {
		httpapi.WriteConflict(w, r, "domain_unavailable", "域名当前不可验证", "解绑中或已释放的域名不能发起验证。")
		return
	}
	// 单域名 30 秒验证冷却限流（防滥用 DNS/证书外部查询）
	if s.Redis != nil {
		rlKey := "lk:rl:dom_verify:" + domID.String()
		okSet, rErr := s.Redis.SetNX(r.Context(), rlKey, "1", 30*time.Second).Result()
		if rErr == nil && !okSet {
			w.Header().Set("Retry-After", "30")
			httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "验证过于频繁", "同一域名每 30 秒仅可发起一次验证，请稍后重试。", nil)
			return
		}
	} else {
		var recent bool
		_ = s.Pool.QueryRow(r.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM outbox
				WHERE topic = 'domain.verify'
				  AND workspace_id = $1
				  AND payload->>'domain_id' = $2
				  AND created_at > now() - interval '30 seconds'
			)
		`, wid, domID.String()).Scan(&recent)
		if recent {
			w.Header().Set("Retry-After", "30")
			httpx.WriteProblem(w, r, http.StatusTooManyRequests, "rate_limited", "验证过于频繁", "同一域名每 30 秒仅可发起一次验证，请稍后重试。", nil)
			return
		}
	}
	own := ""
	if ownRec != nil {
		own = *ownRec
	}
	_, err = outbox.Enqueue(r.Context(), s.Pool, outbox.Event{
		WorkspaceID: &wid,
		Topic:       "domain.verify",
		BusinessKey: fmt.Sprintf("domain_verify:%s:%d", domID.String(), id.NewV7().Time()),
		Payload: map[string]any{
			"domain_id":        domID.String(),
			"workspace_id":     wid.String(),
			"hostname":         host,
			"ownership_record": own,
			"target_cname":     s.SaaSTarget,
			"actor_id":         p.UserID.String(),
		},
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	dto, newVer, err := s.loadDomain(r, wid, region, domID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, newVer))
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// HandleDetach 处理 DELETE /api/v1/workspaces/{wid}/domains/{id}（admin+stepup，推进 detaching 并异步清墓碑释放 AT-032）。
func (s *Service) HandleDetach(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	domID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可解绑域名。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "解绑自定义域名必须携带 If-Match 请求头，请刷新后重试。", nil)
		return
	}
	expectedVer, err := parseDomainETag(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}
	jobID := id.NewV7()
	errNotFound := errors.New("not_found")
	errVersionConflict := errors.New("version_conflict")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Domains: []uuid.UUID{domID}}); err != nil {
			return err
		}
		var curVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT version FROM domains WHERE id = $1 AND workspace_id = $2 AND state <> 'released'
		`, domID, wid).Scan(&curVer); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if curVer != expectedVer {
			return errVersionConflict
		}
		newVer := curVer + 1
		if _, err := pgtx.Exec(r.Context(), `UPDATE domains SET state = 'detaching', version = $2 WHERE id = $1`, domID, newVer); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, domID, newVer); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, 'domain.detach', 'queued', 0)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			WorkspaceID: &wid,
			Topic:       "domain.detach",
			BusinessKey: "domain_detach:" + jobID.String(),
			Payload: map[string]any{
				"job_id":       jobID.String(),
				"domain_id":    domID.String(),
				"workspace_id": wid.String(),
				"actor_id":     p.UserID.String(),
				"request_id":   logx.RequestIDFromContext(r.Context()),
			},
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errVersionConflict) {
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "域名配置已被其他人更新，请刷新后重试。", nil)
			return
		}
		if errors.Is(txErr, errNotFound) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, domID.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id": jobID.String(), "kind": "domain.detach", "state": "queued", "progress": 0,
	})
}

func parseDomainETag(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	s = strings.Trim(s, `"`)
	var ver int64
	if _, err := fmt.Sscanf(s, "%d", &ver); err != nil || ver < 1 {
		return 0, errors.New("invalid etag")
	}
	return ver, nil
}

func (s *Service) loadDomain(r *http.Request, wid uuid.UUID, region string, domID uuid.UUID) (map[string]any, int64, error) {
	var wsID *uuid.UUID
	var host, purpose, reg, state string
	var own, defURL, nfURL, checkResult *string
	var validUntil *time.Time
	var ver int64
	var checkDetails []byte
	err := s.Pool.QueryRow(r.Context(), `
		SELECT d.workspace_id, d.hostname, d.purpose, d.region, d.state,
		       d.ownership_record, d.default_url, d.not_found_url, d.valid_until, d.version,
		       lc.result, lc.details
		FROM domains d
		LEFT JOIN LATERAL (
			SELECT dc.result, dc.details
			FROM domain_checks dc
			WHERE dc.domain_id = d.id AND dc.kind = 'verify' AND dc.checked_at >= d.created_at
			ORDER BY dc.checked_at DESC, dc.id DESC
			LIMIT 1
		) lc ON true
		WHERE d.id = $1 AND d.region = $2 AND (d.workspace_id = $3 OR (d.workspace_id IS NULL AND d.provider = 'platform' AND d.state = 'active'))
	`, domID, region, wid).Scan(&wsID, &host, &purpose, &reg, &state, &own, &defURL, &nfURL, &validUntil, &ver, &checkResult, &checkDetails)
	if err != nil {
		return nil, 0, err
	}
	check := parseDomainCheck(checkResult, checkDetails)
	return s.domainToDTO(domID, wsID, host, purpose, reg, state, own, defURL, nfURL, validUntil, ver, check), ver, nil
}
