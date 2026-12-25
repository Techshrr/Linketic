package domains

import (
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
)

const stepUpDuration = 10 * time.Minute

// Service 提供自定义域名绑定、DNS 记录生成、主动复查与安全解绑（docs/14-domains.md）。
type Service struct {
	Pool        *pgxpool.Pool
	Redis       *goredis.Client
	Region      string
	SaaSTarget  string
	ShortHost   string
	FileHost    string
	BrandDomain string
}

// NewService 创建自定义域名服务。
func NewService(pool *pgxpool.Pool, rdb *goredis.Client, region, saasTarget, shortHost, fileHost string) *Service {
	if saasTarget == "" {
		saasTarget = "cname.edge.test"
	}
	return &Service{
		Pool:        pool,
		Redis:       rdb,
		Region:      region,
		SaaSTarget:  saasTarget,
		ShortHost:   shortHost,
		FileHost:    fileHost,
		BrandDomain: "linketic.test",
	}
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

func (s *Service) membership(r *http.Request, wid, uid uuid.UUID) (role, region string, err error) {
	err = s.Pool.QueryRow(r.Context(), `
		SELECT m.role, w.region
		FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
	`, wid, uid, s.Region).Scan(&role, &region)
	return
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

func (s *Service) buildRecords(hostname, ownershipRecord string, isShared bool) []map[string]string {
	if isShared {
		return []map[string]string{}
	}
	records := []map[string]string{
		{
			"record_type": "CNAME",
			"host":        hostname,
			"value":       s.SaaSTarget,
			"purpose":     "routing",
		},
	}
	if ownershipRecord != "" {
		records = append(records, map[string]string{
			"record_type": "TXT",
			"host":        "_linketic-verify." + hostname,
			"value":       ownershipRecord,
			"purpose":     "ownership",
		})
	}
	return records
}

func (s *Service) domainToDTO(id uuid.UUID, wsID *uuid.UUID, hostname, purpose, region, state string, ownRec, defaultURL, notFoundURL *string, validUntil *time.Time, version int64, problem string) map[string]any {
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
		"records":       s.buildRecords(hostname, own, shared),
		"default_url":   defaultURL,
		"not_found_url": notFoundURL,
		"version":       version,
		"shared":        shared,
	}
	if validUntil != nil {
		dto["valid_until"] = validUntil.UTC().Format(time.RFC3339)
	}
	if problem != "" {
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
	_, region, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, workspace_id, hostname, purpose, region, state, ownership_record, default_url, not_found_url, valid_until, version
		FROM domains
		WHERE region = $1
		  AND (workspace_id = $2 OR (workspace_id IS NULL AND provider = 'platform' AND state = 'active'))
		ORDER BY (workspace_id IS NULL) DESC, created_at DESC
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
		var own, defURL, nfURL *string
		var validUntil *time.Time
		var ver int64
		if rows.Scan(&did, &wsID, &host, &purpose, &reg, &state, &own, &defURL, &nfURL, &validUntil, &ver) == nil {
			items = append(items, s.domainToDTO(did, wsID, host, purpose, reg, state, own, defURL, nfURL, validUntil, ver, ""))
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
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可绑定自定义域名。")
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
	host, err := NormalizeHostname(input.Hostname, s.ShortHost, s.FileHost, s.BrandDomain)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"hostname": err.Error()})
		return
	}

	rawTok, _, err := crypto.RandomToken(16)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	txtValue := "linketic-verify=" + rawTok

	errQuota := errors.New("quota_exceeded")
	errInUse := errors.New("domain_in_use")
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

		// 检查域名是否已存在（released 域名允许重新认领，必须生成全新 TXT 并重新验证！）
		var existID uuid.UUID
		var existState string
		var existVer int64
		err := pgtx.QueryRow(r.Context(), `SELECT id, state, version FROM domains WHERE hostname = $1 FOR UPDATE`, host).Scan(&existID, &existState, &existVer)
		if err == nil {
			if existState != "released" {
				return errInUse
			}
			domID = existID
			version = existVer + 1
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE domains
				SET workspace_id = $2, purpose = $3, region = $4, state = 'pending',
				    ownership_record = $5, verified_at = NULL, valid_until = NULL, version = $6
				WHERE id = $1
			`, domID, wid, input.Purpose, region, txtValue, version); err != nil {
				return err
			}
		} else if errors.Is(err, pgx.ErrNoRows) {
			domID = id.NewV7()
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, ownership_record, version)
				VALUES ($1, $2, $3, $4, $5, 'cloudflare', 'pending', $6, 1)
			`, domID, wid, host, input.Purpose, region, txtValue); err != nil {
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
		if errors.Is(txErr, errInUse) {
			httpapi.WriteConflict(w, r, "domain_in_use", "域名已被占用", "该域名已绑定到其他空间或正在处理中。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, version))
	httpx.WriteJSON(w, http.StatusCreated, s.domainToDTO(domID, &wid, host, input.Purpose, region, "pending", &txtValue, nil, nil, nil, version, ""))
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
	_, region, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	dto, ver, err := s.loadDomain(r, wid, region, domID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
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
	role, region, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可修改域名兜底设置。")
		return
	}
	var input EditDomainInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "修改参数无效。", nil)
		return
	}
	var curDef, curNF *string
	if err := s.Pool.QueryRow(r.Context(), `SELECT default_url, not_found_url FROM domains WHERE id = $1 AND workspace_id = $2`, domID, wid).Scan(&curDef, &curNF); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if input.DefaultURL.Set {
		if input.DefaultURL.Null {
			curDef = nil
		} else {
			u, err := resources.ValidateTargetURL(input.DefaultURL.Value, []string{s.ShortHost, s.FileHost})
			if err != nil {
				httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"default_url": err.Error()})
				return
			}
			curDef = &u
		}
	}
	if input.NotFoundURL.Set {
		if input.NotFoundURL.Null {
			curNF = nil
		} else {
			u, err := resources.ValidateTargetURL(input.NotFoundURL.Value, []string{s.ShortHost, s.FileHost})
			if err != nil {
				httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"not_found_url": err.Error()})
				return
			}
			curNF = &u
		}
	}
	var newVer int64
	if err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if err := pgtx.QueryRow(r.Context(), `
			UPDATE domains SET default_url = $3, not_found_url = $4, version = version + 1
			WHERE id = $1 AND workspace_id = $2
			RETURNING version
		`, domID, wid, curDef, curNF).Scan(&newVer); err != nil {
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
	role, region, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可发起域名验证。")
		return
	}
	var host, state string
	var ownRec *string
	var ver int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT hostname, state, ownership_record, version
		FROM domains WHERE id = $1 AND workspace_id = $2
	`, domID, wid).Scan(&host, &state, &ownRec, &ver); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if state == "detaching" || state == "released" {
		httpapi.WriteConflict(w, r, "domain_unavailable", "域名当前不可验证", "解绑中或已释放的域名不能发起验证。")
		return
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
	role, _, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可解绑域名。")
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	jobID := id.NewV7()
	errNotFound := errors.New("not_found")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Domains: []uuid.UUID{domID}}); err != nil {
			return err
		}
		var curVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT version FROM domains WHERE id = $1 AND workspace_id = $2 AND state <> 'released'
		`, domID, wid).Scan(&curVer); err != nil {
			return errNotFound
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
		httpapi.WriteNotFound(w, r)
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, domID.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id": jobID.String(), "kind": "domain.detach", "state": "queued", "progress": 0,
	})
}

func (s *Service) loadDomain(r *http.Request, wid uuid.UUID, region string, domID uuid.UUID) (map[string]any, int64, error) {
	var wsID *uuid.UUID
	var host, purpose, reg, state string
	var own, defURL, nfURL *string
	var validUntil *time.Time
	var ver int64
	err := s.Pool.QueryRow(r.Context(), `
		SELECT workspace_id, hostname, purpose, region, state, ownership_record, default_url, not_found_url, valid_until, version
		FROM domains
		WHERE id = $1 AND region = $2 AND (workspace_id = $3 OR workspace_id IS NULL)
	`, domID, region, wid).Scan(&wsID, &host, &purpose, &reg, &state, &own, &defURL, &nfURL, &validUntil, &ver)
	if err != nil {
		return nil, 0, err
	}
	var problem string
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT COALESCE(details->>'reason', details->>'message', details->>'reason_code', '') FROM domain_checks
		WHERE domain_id = $1 AND result <> 'ok'
		ORDER BY checked_at DESC LIMIT 1
	`, domID).Scan(&problem)
	return s.domainToDTO(domID, wsID, host, purpose, reg, state, own, defURL, nfURL, validUntil, ver, problem), ver, nil
}
