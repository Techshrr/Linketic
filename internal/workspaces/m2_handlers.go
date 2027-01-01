package workspaces

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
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

const (
	freePlanID     = "00000000-0000-4000-8000-000000000051"
	inviteTTL      = 7 * 24 * time.Hour
	transferTTL    = 24 * time.Hour
	stepUpDuration = 10 * time.Minute
)

var wsSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,63}$`)

// SetSecurityDeps 为工作空间服务注入邮件加密与前端 origin 配置。
func (s *Service) SetSecurityDeps(cipher *crypto.Cipher, appOrigin string) {
	s.Cipher = cipher
	s.AppOrigin = appOrigin
}

func (s *Service) supportContactURL() string {
	base := strings.TrimRight(strings.TrimSpace(s.WebOrigin), "/")
	if base == "" {
		base = strings.TrimRight(strings.TrimSpace(s.AppOrigin), "/")
	}
	if base == "" {
		base = "http://127.0.0.1:4321"
	}
	return base + "/contact"
}

func (s *Service) membersURL(slug string) string {
	base := strings.TrimRight(strings.TrimSpace(s.AppOrigin), "/")
	if base == "" {
		base = "http://127.0.0.1:5173"
	}
	if strings.TrimSpace(slug) == "" {
		return base + "/account/profile"
	}
	return base + "/w/" + strings.TrimSpace(slug) + "/members"
}

func (s *Service) requireStepUp(w http.ResponseWriter, r *http.Request, p httpapi.AuthPrincipal) bool {
	var stepUpAt *time.Time
	err := s.Pool.QueryRow(r.Context(), `SELECT step_up_at FROM sessions WHERE id = $1 AND user_id = $2`, p.SessionID, p.UserID).Scan(&stepUpAt)
	if err != nil || stepUpAt == nil || time.Since(*stepUpAt) > stepUpDuration {
		httpapi.WriteForbidden(w, r, "step_up_required", "需要近期身份验证", "此操作涉及团队权限或所有权变更，请先完成二次身份验证。")
		return false
	}
	return true
}

func (s *Service) enqueueMail(ctx context.Context, q outbox.Execer, wsID *uuid.UUID, templateKey, bizKey, toEmail, emailKey, actionURL string, vars map[string]string) error {
	if s.Cipher == nil || toEmail == "" {
		return nil
	}
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	rc, err := s.Cipher.Encrypt([]byte(toEmail), []byte(aad))
	if err != nil {
		return err
	}
	_, err = outbox.Enqueue(ctx, q, outbox.Event{
		WorkspaceID: wsID,
		Topic:       "mail.send",
		BusinessKey: bizKey,
		Payload: map[string]any{
			"template_key":     templateKey,
			"mail_id":          mailID.String(),
			"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
			"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
			"aad":              aad,
			"action_url":       actionURL,
			"vars":             vars,
		},
	})
	return err
}

func normEmailKey(raw string) (display, key string, ok bool) {
	s := strings.TrimSpace(raw)
	at := strings.LastIndex(s, "@")
	if at <= 0 || at >= len(s)-3 || strings.ContainsAny(s, " \t\r\n") {
		return "", "", false
	}
	local := s[:at]
	dom := strings.ToLower(s[at+1:])
	if !strings.Contains(dom, ".") {
		return "", "", false
	}
	return local + "@" + dom, strings.ToLower(local) + "@" + dom, true
}

func reqIDFrom(r *http.Request) string {
	v := logx.RequestIDFromContext(r.Context())
	if v == "" {
		return id.NewV7().String()
	}
	return v
}

// CreateWorkspaceInput 对应 CreateWorkspaceInput。
type CreateWorkspaceInput struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// HandleCreate 处理 POST /api/v1/workspaces。
func (s *Service) HandleCreate(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input CreateWorkspaceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "创建空间参数无效。", nil)
		return
	}
	name := strings.TrimSpace(input.Name)
	slug := strings.ToLower(strings.TrimSpace(input.Slug))
	if name == "" || utf8.RuneCountInString(name) > 100 {
		httpapi.WriteBadRequest(w, r, "空间名称需在 1–100 个字符之间。", map[string]string{"name": "名称无效"})
		return
	}
	if !wsSlugRe.MatchString(slug) {
		httpapi.WriteBadRequest(w, r, "空间标识需为 2–64 位小写字母、数字、下划线或连字符。", map[string]string{"slug": "标识无效"})
		return
	}

	wsID := id.NewV7()
	err := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state, billing_email)
			VALUES ($1, $2, $3, NULL, $4, $5, 'active', $6)
		`, wsID, name, slug, uuid.MustParse(freePlanID), s.Region, p.Email); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')
		`, wsID, p.UserID); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "user",
			ActorID:     &p.UserID,
			Event:       "workspace.created",
			ObjectKind:  "workspace",
			ObjectID:    &wsID,
			RequestID:   reqIDFrom(r),
			Facts:       map[string]any{"slug": slug},
		})
		return err
	})
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			httpapi.WriteConflict(w, r, "slug_taken", "空间标识已被占用", "请更换其他标识后重试。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, WorkspaceDTO{
		ID: wsID.String(), Name: name, Slug: slug, Role: "owner", Region: s.Region, Tier: "free", State: "active", IsPersonal: false,
	})
}

// EditWorkspaceInput 对应 EditWorkspaceInput。
type EditWorkspaceInput struct {
	Name string `json:"name"`
}

func writeWorkspaceUnavailable(w http.ResponseWriter, r *http.Request) {
	httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，暂时无法执行修改操作。")
}

// HandleEdit 处理 PATCH /api/v1/workspaces/{wid}。
func (s *Service) HandleEdit(w http.ResponseWriter, r *http.Request) {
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
	role, region, state, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者或管理员可修改空间设置。")
		return
	}
	if state != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input EditWorkspaceInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "修改参数无效。", nil)
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 100 {
		httpapi.WriteBadRequest(w, r, "空间名称需在 1–100 个字符之间。", nil)
		return
	}
	var slug, tier string
	var isPersonal bool
	if err := s.Pool.QueryRow(r.Context(), `
		UPDATE workspaces w SET name = $2
		FROM plan_versions pv
		WHERE w.id = $1 AND w.state = 'active' AND pv.id = w.plan_id
		RETURNING w.slug, pv.tier, (w.personal_for IS NOT NULL)
	`, wid, name).Scan(&slug, &tier, &isPersonal); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeWorkspaceUnavailable(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, WorkspaceDTO{
		ID: wid.String(), Name: name, Slug: slug, Role: role, Region: region, Tier: tier, State: state, IsPersonal: isPersonal,
	})
}

// ConfirmationInput 对应 CloseWorkspaceInput（用于 convert 与 close）。
type ConfirmationInput struct {
	Confirmation string `json:"confirmation"`
}

// HandleConvert 处理 POST /api/v1/workspaces/{wid}/convert（个人空间转团队：保留 ID/资产，补建空个人空间）。
func (s *Service) HandleConvert(w http.ResponseWriter, r *http.Request) {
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
	role, region, state, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅个人空间所有者可执行转团队操作。")
		return
	}
	if state != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input ConfirmationInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Confirmation) == "" {
		httpapi.WriteBadRequest(w, r, "请填写确认名称。", nil)
		return
	}
	newName := strings.TrimSpace(input.Confirmation)
	if utf8.RuneCountInString(newName) > 100 {
		httpapi.WriteBadRequest(w, r, "团队空间名称不能超过 100 个字符。", map[string]string{"confirmation": "名称过长"})
		return
	}
	jobID := id.NewV7()
	errNotPersonal := errors.New("not_personal")
	errWSUnavailable := errors.New("workspace_unavailable")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var personalFor *uuid.UUID
		var curState string
		if err := pgtx.QueryRow(r.Context(), `SELECT personal_for, state FROM workspaces WHERE id = $1`, wid).Scan(&personalFor, &curState); err != nil {
			return err
		}
		if curState != "active" {
			return errWSUnavailable
		}
		if personalFor == nil || *personalFor != p.UserID {
			return errNotPersonal
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE workspaces SET personal_for = NULL, name = $2 WHERE id = $1`, wid, newName); err != nil {
			return err
		}
		// 补建新的空个人空间
		newPersonalID := id.NewV7()
		newSlug := settings.GetPersonalWorkspacePrefix(r.Context(), pgtx) + strings.ReplaceAll(newPersonalID.String()[:13], "-", "")
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state, billing_email)
			VALUES ($1, '个人空间', $2, $3, $4, $5, 'active', $6)
		`, newPersonalID, newSlug, p.UserID, uuid.MustParse(freePlanID), region, p.Email); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, newPersonalID, p.UserID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, 'workspace.convert', 'succeeded', 100)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "workspace.converted_to_team", ObjectKind: "workspace", ObjectID: &wid, RequestID: reqIDFrom(r),
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errWSUnavailable) {
			writeWorkspaceUnavailable(w, r)
			return
		}
		if errors.Is(txErr, errNotPersonal) {
			httpapi.WriteConflict(w, r, "already_team", "已是团队空间", "当前空间已是团队空间，无需重复转换。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{"id": jobID.String(), "kind": "workspace.convert", "state": "succeeded", "progress": 100})
}

// HandleClose 处理 POST /api/v1/workspaces/{wid}/close（owner+stepup）。
func (s *Service) HandleClose(w http.ResponseWriter, r *http.Request) {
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
	role, _, state, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可关闭团队空间。")
		return
	}
	if state != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input ConfirmationInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Confirmation) == "" {
		httpapi.WriteBadRequest(w, r, "请填写空间标识以确认关闭。", nil)
		return
	}
	jobID := id.NewV7()
	errNotTeam := errors.New("cannot_close_personal")
	errWSUnavailable := errors.New("workspace_unavailable")
	errConfirmMismatch := errors.New("confirmation_mismatch")
	errCloseBlocked := errors.New("close_blocked")
	var blockers []string
	var wakeIDs []uuid.UUID
	var wakeDomIDs []uuid.UUID
	txErr := tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		var personalFor *uuid.UUID
		var wsName, wsSlug, wsState string
		if err := pgtx.QueryRow(r.Context(), `SELECT personal_for, name, slug, state FROM workspaces WHERE id = $1 AND region = $2 FOR UPDATE`, wid, s.Region).Scan(&personalFor, &wsName, &wsSlug, &wsState); err != nil {
			return err
		}
		if wsState != "active" {
			return errWSUnavailable
		}
		if personalFor != nil {
			return errNotTeam
		}
		conf := strings.TrimSpace(input.Confirmation)
		if !strings.EqualFold(conf, wsSlug) && conf != strings.TrimSpace(wsName) {
			return errConfirmMismatch
		}
		var cnt int
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM subscriptions
			WHERE workspace_id = $1 AND status IN ('active','trialing','past_due') AND period_end > now()
		`, wid).Scan(&cnt); err != nil {
			return err
		}
		if cnt > 0 {
			blockers = append(blockers, "active_subscription")
		}
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM invoices
			WHERE workspace_id = $1 AND status IN ('unpaid','overdue','open','disputed','past_due')
		`, wid).Scan(&cnt); err != nil {
			return err
		}
		if cnt > 0 {
			blockers = append(blockers, "open_invoice")
		}
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM reports rp
			JOIN resources r ON r.id = rp.resource_id
			WHERE r.workspace_id = $1
			  AND rp.state IN ('received','triaged','investigating','needs_info','open','in_review','pending')
		`, wid).Scan(&cnt); err != nil {
			return err
		}
		if cnt > 0 {
			blockers = append(blockers, "pending_report")
		}
		if len(blockers) > 0 {
			return errCloseBlocked
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE workspaces SET state = 'closing' WHERE id = $1`, wid); err != nil {
			return err
		}
		// ENG-P1-05：撤销全部 API 密钥、未接受邀请，并写入资源与域名 edge_changes 立即停发
		if _, err := pgtx.Exec(r.Context(), `UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1 AND revoked_at IS NULL`, wid); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE invitations SET revoked_at = now() WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`, wid); err != nil {
			return err
		}
		resRows, err := pgtx.Query(r.Context(), `
			SELECT id, policy_version FROM resources WHERE workspace_id = $1 AND deleted_at IS NULL FOR UPDATE
		`, wid)
		if err != nil {
			return err
		}
		type rv struct {
			id  uuid.UUID
			ver int64
		}
		var rvs []rv
		for resRows.Next() {
			var item rv
			if sErr := resRows.Scan(&item.id, &item.ver); sErr != nil {
				resRows.Close()
				return sErr
			}
			rvs = append(rvs, item)
		}
		resRows.Close()
		if err := resRows.Err(); err != nil {
			return err
		}
		for _, item := range rvs {
			newPV := item.ver + 1
			if _, err := pgtx.Exec(r.Context(), `UPDATE resources SET policy_version = $2, updated_at = now() WHERE id = $1`, item.id, newPV); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, $2, 'invalidate') ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, item.id, newPV); err != nil {
				return err
			}
			wakeIDs = append(wakeIDs, item.id)
		}
		domRows, err := pgtx.Query(r.Context(), `
			SELECT id, version FROM domains WHERE workspace_id = $1 AND state <> 'released' FOR UPDATE
		`, wid)
		if err != nil {
			return err
		}
		var dvs []rv
		for domRows.Next() {
			var item rv
			if sErr := domRows.Scan(&item.id, &item.ver); sErr != nil {
				domRows.Close()
				return sErr
			}
			dvs = append(dvs, item)
		}
		domRows.Close()
		if err := domRows.Err(); err != nil {
			return err
		}
		for _, item := range dvs {
			newVer := item.ver + 1
			if _, err := pgtx.Exec(r.Context(), `UPDATE domains SET version = $2 WHERE id = $1`, item.id, newVer); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('domain', $1, $2, 'invalidate') ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, item.id, newVer); err != nil {
				return err
			}
			wakeDomIDs = append(wakeDomIDs, item.id)
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, 'workspace.close', 'succeeded', 100)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err = audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "workspace.closing", ObjectKind: "workspace", ObjectID: &wid, RequestID: reqIDFrom(r),
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errWSUnavailable) {
			writeWorkspaceUnavailable(w, r)
			return
		}
		if errors.Is(txErr, errNotTeam) {
			httpapi.WriteConflict(w, r, "cannot_close_personal", "不可单独关闭个人空间", "如需停用个人空间，请前往账号隐私页申请注销账号。")
			return
		}
		if errors.Is(txErr, errCloseBlocked) {
			httpx.WriteProblem(w, r, http.StatusConflict, "close_blocked", "当前无法关闭团队空间",
				"请先处理完活跃订阅、未结账单或未决举报后再关闭团队空间。", map[string]string{"blockers": strings.Join(blockers, ",")})
			return
		}
		if errors.Is(txErr, errConfirmMismatch) {
			httpapi.WriteBadRequest(w, r, "确认内容与空间名称或标识不一致，请重新输入。", map[string]string{"confirmation": "与空间标识不匹配"})
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if s.Redis != nil {
		for _, rid := range wakeIDs {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, rid.String()).Err()
		}
		for _, did := range wakeDomIDs {
			_ = s.Redis.Publish(r.Context(), resources.EdgeWakeupChannel, "domain:"+did.String()).Err()
		}
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{"id": jobID.String(), "kind": "workspace.close", "state": "succeeded", "progress": 100})
}

// HandleListMembers 处理 GET /api/v1/workspaces/{wid}/members。
func (s *Service) HandleListMembers(w http.ResponseWriter, r *http.Request) {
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
	if _, _, _, err := s.Membership(r.Context(), wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT m.user_id, u.display_name, m.role, m.joined_at
		FROM members m JOIN users u ON u.id = m.user_id
		WHERE m.workspace_id = $1
		ORDER BY (m.role = 'owner') DESC, m.joined_at ASC
		LIMIT 100
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var uid uuid.UUID
		var name, role string
		var joinedAt time.Time
		if rows.Scan(&uid, &name, &role, &joinedAt) == nil {
			items = append(items, map[string]any{
				"user_id":   uid.String(),
				"name":      name,
				"role":      role,
				"joined_at": joinedAt.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// EditMemberInput 对应 EditMemberInput。
type EditMemberInput struct {
	Role string `json:"role"`
}

// HandleEditMember 处理 PATCH /api/v1/workspaces/{wid}/members/{id}。
func (s *Service) HandleEditMember(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	targetUID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	actorRole, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if actorRole != "owner" && actorRole != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可调整成员角色。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input EditMemberInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || (input.Role != "admin" && input.Role != "member" && input.Role != "viewer") {
		httpapi.WriteBadRequest(w, r, "角色仅支持 admin、member 或 viewer。", nil)
		return
	}
	// Admin 不可提升或管理 Admin/Owner（docs/08-workspaces.md）
	if actorRole == "admin" && input.Role == "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "管理员不能将成员提升为管理员。")
		return
	}

	var targetRole, name string
	var joinedAt time.Time
	err = s.Pool.QueryRow(r.Context(), `
		SELECT m.role, u.display_name, m.joined_at
		FROM members m JOIN users u ON u.id = m.user_id
		WHERE m.workspace_id = $1 AND m.user_id = $2
	`, wid, targetUID).Scan(&targetRole, &name, &joinedAt)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if targetRole == "owner" {
		httpapi.WriteConflict(w, r, "last_owner", "不能直接修改所有者角色", "请使用「移交所有权」流程更换空间所有者。")
		return
	}
	if actorRole == "admin" && targetRole == "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "管理员不能调整其他管理员的角色。")
		return
	}
	if _, err := s.Pool.Exec(r.Context(), `UPDATE members SET role = $3 WHERE workspace_id = $1 AND user_id = $2`, wid, targetUID, input.Role); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if targetRole != input.Role {
		var wsName, wsSlug string
		_ = s.Pool.QueryRow(r.Context(), `SELECT name, slug FROM workspaces WHERE id = $1`, wid).Scan(&wsName, &wsSlug)
		wsCopy := wid
		_, _ = messaging.EnqueueUserMail(r.Context(), s.Pool, s.Cipher, targetUID, messaging.MailRequest{
			WorkspaceID:      &wsCopy,
			TemplateKey:      "role_changed",
			BusinessKey:      "role_changed:" + wid.String() + ":" + targetUID.String() + ":" + id.NewV7().String(),
			ActionURL:        s.membersURL(wsSlug),
			OptionalCategory: "workspace_invite",
			Vars: map[string]string{
				"role":  roleLabelZH(input.Role),
				"space": wsName,
			},
		})
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
		Event: "member.role_updated", ObjectKind: "user", ObjectID: &targetUID, RequestID: reqIDFrom(r),
		Facts: map[string]any{"from": targetRole, "to": input.Role},
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"user_id": targetUID.String(), "name": name, "role": input.Role, "joined_at": joinedAt.UTC().Format(time.RFC3339),
	})
}

// HandleRemoveMember 处理 DELETE /api/v1/workspaces/{wid}/members/{id}（唯一 Owner 禁离开 AT-024）。
func (s *Service) HandleRemoveMember(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	targetUID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	actorRole, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	targetRole, _, _, err := s.Membership(r.Context(), wid, targetUID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if targetRole == "owner" {
		httpapi.WriteConflict(w, r, "last_owner", "唯一所有者不可离开", "请先将所有权移交给其他成员，再移除或退出。")
		return
	}
	// 非本人操作需 owner/admin 权限；admin 不能移除 admin
	if p.UserID != targetUID {
		if actorRole != "owner" && actorRole != "admin" {
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可移除成员。")
			return
		}
		if actorRole == "admin" && targetRole == "admin" {
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "管理员不能移除其他管理员。")
			return
		}
	}

	var wsName string
	_ = s.Pool.QueryRow(r.Context(), `SELECT name FROM workspaces WHERE id = $1`, wid).Scan(&wsName)
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `DELETE FROM members WHERE workspace_id = $1 AND user_id = $2`, wid, targetUID); err != nil {
			return err
		}
		// 移除立即撤销该成员签发的开发者密钥
		if _, err := pgtx.Exec(r.Context(), `UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1 AND created_by = $2 AND revoked_at IS NULL`, wid, targetUID); err != nil {
			return err
		}
		wsCopy := wid
		_, _ = messaging.EnqueueUserMail(r.Context(), pgtx, s.Cipher, targetUID, messaging.MailRequest{
			WorkspaceID:      &wsCopy,
			TemplateKey:      "removed",
			BusinessKey:      "removed:" + wid.String() + ":" + targetUID.String() + ":" + id.NewV7().String(),
			ActionURL:        s.supportContactURL(),
			OptionalCategory: "workspace_invite",
			Vars: map[string]string{
				"space": wsName,
			},
		})
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "member.removed", ObjectKind: "user", ObjectID: &targetUID, RequestID: reqIDFrom(r),
		})
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleListInvitations 处理 GET /api/v1/workspaces/{wid}/invitations。
func (s *Service) HandleListInvitations(w http.ResponseWriter, r *http.Request) {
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
	role, _, _, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可查看邀请。")
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, email_key, role, expires_at
		FROM invitations
		WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
		ORDER BY created_at DESC
		LIMIT 100
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var iid uuid.UUID
		var email, irole string
		var exp time.Time
		if rows.Scan(&iid, &email, &irole, &exp) == nil {
			items = append(items, map[string]any{
				"id": iid.String(), "email": email, "role": irole, "expires_at": exp.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// CreateInviteInput 对应 CreateInviteInput。
type CreateInviteInput struct {
	Email string `json:"email"`
	Role  string `json:"role"`
}

// HandleCreateInvitation 处理 POST /api/v1/workspaces/{wid}/invitations（7 天锁席位 + Admin 禁邀 Admin）。
func (s *Service) HandleCreateInvitation(w http.ResponseWriter, r *http.Request) {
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
	actorRole, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if actorRole != "owner" && actorRole != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可发送邀请。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input CreateInviteInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "邀请参数无效。", nil)
		return
	}
	displayEmail, emailKey, ok := normEmailKey(input.Email)
	if !ok || (input.Role != "admin" && input.Role != "member" && input.Role != "viewer") {
		httpapi.WriteBadRequest(w, r, "请填写有效邮箱及角色（admin/member/viewer）。", nil)
		return
	}
	if actorRole == "admin" && input.Role == "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "管理员不能邀请管理员角色。")
		return
	}

	invID := id.NewV7()
	tokID := id.NewV7()
	rawTok, tokDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	expiresAt := time.Now().UTC().Add(inviteTTL)
	errSeatsFull := errors.New("seats_exceeded")
	errPersonal := errors.New("personal_workspace")
	errDuplicate := errors.New("invite_exists")
	errAlreadyMember := errors.New("already_member")

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var personalFor *uuid.UUID
		var wsName string
		var limitsBytes []byte
		if err := pgtx.QueryRow(r.Context(), `
			SELECT w.personal_for, w.name, p.limits
			FROM workspaces w JOIN plan_versions p ON p.id = w.plan_id
			WHERE w.id = $1 AND w.state = 'active'
		`, wid).Scan(&personalFor, &wsName, &limitsBytes); err != nil {
			return err
		}
		if personalFor != nil {
			return errPersonal
		}
		var isMember bool
		if err := pgtx.QueryRow(r.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM members m
				JOIN user_emails ue ON ue.user_id = m.user_id
				WHERE m.workspace_id = $1 AND ue.email_key = $2 AND ue.retired_at IS NULL
			)
		`, wid, emailKey).Scan(&isMember); err != nil {
			return err
		}
		if isMember {
			return errAlreadyMember
		}
		// 清理该邮箱已过期的旧待处理邀请，允许重邀
		_, _ = pgtx.Exec(r.Context(), `
			UPDATE invitations SET revoked_at = now()
			WHERE workspace_id = $1 AND email_key = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= now()
		`, wid, emailKey)

		// 检查套餐席位上限（已加入 + 有效待处理）
		var limits struct {
			Seats *int `json:"seats"`
		}
		_ = json.Unmarshal(limitsBytes, &limits)
		var memberCount, pendingCount int
		_ = pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM members WHERE workspace_id = $1`, wid).Scan(&memberCount)
		_ = pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, wid).Scan(&pendingCount)
		if limits.Seats != nil && memberCount+pendingCount >= *limits.Seats {
			return errSeatsFull
		}

		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO invitations (id, workspace_id, invited_by, email_key, role, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, invID, wid, p.UserID, emailKey, input.Role, expiresAt); err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return errDuplicate
			}
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
			VALUES ($1, 'workspace_invite', $2, $3, $4, $5)
		`, tokID, tokDigest, p.UserID, invID, expiresAt); err != nil {
			return err
		}
		inviteURL := strings.TrimRight(s.AppOrigin, "/") + "/invitations/accept?token=" + rawTok
		if err := s.enqueueMail(r.Context(), pgtx, &wid, "invite", "invite:"+tokID.String(), displayEmail, emailKey, inviteURL, map[string]string{
			"space":   wsName,
			"inviter": p.Email,
			"role":    roleLabelZH(input.Role),
			"expires": expiresAt.Format("2006-01-02 15:04 UTC"),
		}); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "invitation.created", ObjectKind: "invitation", ObjectID: &invID, RequestID: reqIDFrom(r),
			Facts: map[string]any{"role": input.Role},
		})
		return err
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errPersonal):
			httpapi.WriteConflict(w, r, "personal_workspace", "个人空间不支持邀请成员", "如需协作，请先将个人空间转为团队或新建团队。")
		case errors.Is(txErr, errAlreadyMember):
			httpapi.WriteConflict(w, r, "already_member", "该用户已是空间成员", "请勿重复邀请已在当前团队中的成员。")
		case errors.Is(txErr, errSeatsFull):
			httpapi.WriteConflict(w, r, "quota_exceeded", "席位已满", "当前套餐席位已用尽（含待接受邀请），请升级套餐或撤销旧邀请。")
		case errors.Is(txErr, errDuplicate):
			httpapi.WriteConflict(w, r, "invite_exists", "该邮箱已有待处理邀请", "请勿重复发送，可在列表中重发或撤销原邀请。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"id": invID.String(), "email": displayEmail, "role": input.Role, "expires_at": expiresAt.Format(time.RFC3339),
	})
}

// HandleResendInvitation 处理 POST /api/v1/workspaces/{wid}/invitations/{id}/resend。
func (s *Service) HandleResendInvitation(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	invID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	actorRole, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil || (actorRole != "owner" && actorRole != "admin") {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var emailKey, irole, wsName string
	var limitsBytes []byte
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT i.email_key, i.role, w.name, pv.limits
		FROM invitations i
		JOIN workspaces w ON w.id = i.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE i.id = $1 AND i.workspace_id = $2 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND w.state = 'active'
	`, invID, wid).Scan(&emailKey, &irole, &wsName, &limitsBytes); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var limits struct {
		Seats *int `json:"seats"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)
	if limits.Seats != nil {
		var memberCnt, pendingCnt int
		_ = s.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM members WHERE workspace_id = $1`, wid).Scan(&memberCnt)
		_ = s.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() AND id <> $2`, wid, invID).Scan(&pendingCnt)
		if memberCnt+pendingCnt+1 > *limits.Seats {
			httpapi.WriteConflict(w, r, "seat_limit_reached", "席位已满", "当前空间席位已达套餐上限，无法重发该邀请。")
			return
		}
	}
	rawTok, tokDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tokID := id.NewV7()
	expiresAt := time.Now().UTC().Add(inviteTTL)
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		_, _ = pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE binding_id = $1 AND purpose = 'workspace_invite' AND used_at IS NULL`, invID)
		_, _ = pgtx.Exec(r.Context(), `UPDATE invitations SET expires_at = $2 WHERE id = $1`, invID, expiresAt)
		if _, err := pgtx.Exec(r.Context(), `INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at) VALUES ($1,'workspace_invite',$2,$3,$4,$5)`,
			tokID, tokDigest, p.UserID, invID, expiresAt); err != nil {
			return err
		}
		inviteURL := strings.TrimRight(s.AppOrigin, "/") + "/invitations/accept?token=" + rawTok
		return s.enqueueMail(r.Context(), pgtx, &wid, "invite", "invite:"+tokID.String(), emailKey, emailKey, inviteURL, map[string]string{
			"space": wsName, "inviter": p.Email, "role": roleLabelZH(irole), "expires": expiresAt.Format("2006-01-02 15:04 UTC"),
		})
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id": invID.String(), "email": emailKey, "role": irole, "expires_at": expiresAt.Format(time.RFC3339),
	})
}

// HandleRevokeInvitation 处理 DELETE /api/v1/workspaces/{wid}/invitations/{id}。
func (s *Service) HandleRevokeInvitation(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	invID, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	actorRole, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil || (actorRole != "owner" && actorRole != "admin") {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var invEmailKey, wsName string
	err = s.Pool.QueryRow(r.Context(), `
		SELECT i.email_key, w.name
		FROM invitations i
		JOIN workspaces w ON w.id = i.workspace_id
		WHERE i.id = $1 AND i.workspace_id = $2 AND i.accepted_at IS NULL AND i.revoked_at IS NULL
	`, invID, wid).Scan(&invEmailKey, &wsName)
	if err == nil && invEmailKey != "" {
		_ = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
			tag, uErr := pgtx.Exec(r.Context(), `UPDATE invitations SET revoked_at = now() WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`, invID, wid)
			if uErr != nil || tag.RowsAffected() == 0 {
				return uErr
			}
			_, _ = pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE binding_id = $1 AND purpose = 'workspace_invite' AND used_at IS NULL`, invID)
			wsCopy := wid
			_, _ = messaging.EnqueueEmailMail(r.Context(), pgtx, s.Cipher, invEmailKey, invEmailKey, messaging.MailRequest{
				WorkspaceID: &wsCopy,
				TemplateKey: "invite_cancelled",
				BusinessKey: "invite_cancelled:" + invID.String(),
				ActionURL:   s.supportContactURL(),
				Vars: map[string]string{
					"space": wsName,
				},
			})
			return nil
		})
	} else {
		_, _ = s.Pool.Exec(r.Context(), `UPDATE invitations SET revoked_at = now() WHERE id = $1 AND workspace_id = $2`, invID, wid)
		_, _ = s.Pool.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE binding_id = $1 AND purpose = 'workspace_invite' AND used_at IS NULL`, invID)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// AcceptInviteInput 对应 AcceptInviteInput。
type AcceptInviteInput struct {
	Token string `json:"token"`
}

// HandleAcceptInvitation 处理 POST /api/v1/invitations/accept（验证目标邮箱与当前登录账号匹配）。
func (s *Service) HandleAcceptInvitation(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	var input AcceptInviteInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Token) == "" {
		httpapi.WriteBadRequest(w, r, "邀请令牌格式无效。", nil)
		return
	}
	_, myEmailKey, _ := normEmailKey(p.Email)
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Token)))

	errExpired := errors.New("ticket_expired")
	errMismatch := errors.New("email_mismatch")
	var dto WorkspaceDTO

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var tokID, invID uuid.UUID
		var expiresAt time.Time
		var usedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, binding_id, expires_at, used_at FROM action_tokens
			WHERE digest = $1 AND purpose = 'workspace_invite' FOR UPDATE
		`, digest).Scan(&tokID, &invID, &expiresAt, &usedAt); err != nil || usedAt != nil || !expiresAt.After(time.Now().UTC()) {
			return errExpired
		}
		var wid uuid.UUID
		var invEmailKey, irole string
		var acceptedAt, revokedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT i.workspace_id, i.email_key, i.role, i.accepted_at, i.revoked_at
			FROM invitations i
			JOIN workspaces w ON w.id = i.workspace_id
			WHERE i.id = $1 AND w.state = 'active'
			FOR UPDATE OF i
		`, invID).Scan(&wid, &invEmailKey, &irole, &acceptedAt, &revokedAt); err != nil || acceptedAt != nil || revokedAt != nil {
			return errExpired
		}
		if invEmailKey != myEmailKey {
			return errMismatch
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE id = $1`, tokID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE invitations SET accepted_at = now() WHERE id = $1`, invID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO members (workspace_id, user_id, role)
			VALUES ($1, $2, $3)
			ON CONFLICT (workspace_id, user_id) DO NOTHING
		`, wid, p.UserID, irole); err != nil {
			return err
		}
		var wsID uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `
			SELECT w.id, w.name, w.slug, w.region, pv.tier, w.state, (w.personal_for IS NOT NULL)
			FROM workspaces w JOIN plan_versions pv ON pv.id = w.plan_id
			WHERE w.id = $1
		`, wid).Scan(&wsID, &dto.Name, &dto.Slug, &dto.Region, &dto.Tier, &dto.State, &dto.IsPersonal); err != nil {
			return err
		}
		dto.ID = wsID.String()
		dto.Role = irole
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, errMismatch) {
			httpapi.WriteForbidden(w, r, "email_mismatch", "受邀邮箱与当前账号不符", "请使用收到邀请邮件的邮箱账号登录后再接受邀请。")
			return
		}
		httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "邀请已失效", "该邀请已使用、已撤销或已过期。", nil)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, dto)
}

// TransferOwnershipInput 对应 TransferOwnershipInput。
type TransferOwnershipInput struct {
	UserID string `json:"user_id"`
}

// HandleTransferOwnership 处理 POST /api/v1/workspaces/{wid}/transfer（owner+stepup，发起双步移交 AT-025）。
func (s *Service) HandleTransferOwnership(w http.ResponseWriter, r *http.Request) {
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
	role, _, wsState, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅空间所有者可发起所有权移交。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input TransferOwnershipInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "移交目标无效。", nil)
		return
	}
	targetUID, err := uuid.Parse(strings.TrimSpace(input.UserID))
	if err != nil || targetUID == p.UserID {
		httpapi.WriteBadRequest(w, r, "请选择空间内其他在任成员作为新所有者。", nil)
		return
	}
	var targetEmail, targetEmailKey, wsName, wsSlug string
	err = s.Pool.QueryRow(r.Context(), `
		SELECT ue.address, ue.email_key, w.name, w.slug
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN user_emails ue ON ue.user_id = m.user_id AND ue.is_primary = true AND ue.verified_at IS NOT NULL
		WHERE m.workspace_id = $1 AND m.user_id = $2
	`, wid, targetUID).Scan(&targetEmail, &targetEmailKey, &wsName, &wsSlug)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "目标用户不是该空间成员或尚无已验证主邮箱。", nil)
		return
	}

	rawTok, tokDigest, err := crypto.RandomToken(32)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tokID := id.NewV7()
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		_, _ = pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE binding_id = $1 AND purpose = 'transfer_ownership' AND used_at IS NULL`, wid)
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO action_tokens (id, purpose, digest, user_id, binding_id, expires_at)
			VALUES ($1, 'transfer_ownership', $2, $3, $4, $5)
		`, tokID, tokDigest, targetUID, wid, time.Now().UTC().Add(transferTTL)); err != nil {
			return err
		}
		transferURL := strings.TrimRight(s.AppOrigin, "/") + "/w/" + wsSlug + "/settings?transfer=" + rawTok
		return s.enqueueMail(r.Context(), pgtx, &wid, "transfer", "transfer-req:"+tokID.String(), targetEmail, targetEmailKey, transferURL, map[string]string{
			"space": wsName,
			"time":  time.Now().UTC().Format("2006-01-02 15:04 UTC"),
		})
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleAcceptTransfer 处理 POST /api/v1/workspaces/{wid}/transfer/accept（member+stepup，锁空间确保唯一 Owner 并撤销旧密钥）。
func (s *Service) HandleAcceptTransfer(w http.ResponseWriter, r *http.Request) {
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
	if _, _, wsState, err := s.Membership(r.Context(), wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	} else if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	if !s.requireStepUp(w, r, p) {
		return
	}
	var input AcceptInviteInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || strings.TrimSpace(input.Token) == "" {
		httpapi.WriteBadRequest(w, r, "移交确认令牌无效。", nil)
		return
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(input.Token)))
	errExpired := errors.New("ticket_expired")

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}}); err != nil {
			return err
		}
		var tokID, targetUID uuid.UUID
		var expiresAt time.Time
		var usedAt *time.Time
		if err := pgtx.QueryRow(r.Context(), `
			SELECT id, user_id, expires_at, used_at FROM action_tokens
			WHERE digest = $1 AND purpose = 'transfer_ownership' AND binding_id = $2 FOR UPDATE
		`, digest, wid).Scan(&tokID, &targetUID, &expiresAt, &usedAt); err != nil || usedAt != nil || !expiresAt.After(time.Now().UTC()) || targetUID != p.UserID {
			return errExpired
		}
		var oldOwnerID uuid.UUID
		if err := pgtx.QueryRow(r.Context(), `SELECT user_id FROM members WHERE workspace_id = $1 AND role = 'owner' FOR UPDATE`, wid).Scan(&oldOwnerID); err != nil {
			return err
		}
		// 顺序：先降原 Owner 为 admin，再升新 Owner（满足 one_owner 唯一索引约束）
		if _, err := pgtx.Exec(r.Context(), `UPDATE members SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2`, wid, oldOwnerID); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`, wid, p.UserID); err != nil {
			return err
		}
		// 提交前核对恰有一位 Owner
		var ownerCount int
		if err := pgtx.QueryRow(r.Context(), `SELECT COUNT(*) FROM members WHERE workspace_id = $1 AND role = 'owner'`, wid).Scan(&ownerCount); err != nil || ownerCount != 1 {
			return errors.New("owner_invariant_violated")
		}
		// 撤销旧 Owner 在本空间的开发者密钥与待处理邀请
		_, _ = pgtx.Exec(r.Context(), `UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1 AND created_by = $2 AND revoked_at IS NULL`, wid, oldOwnerID)
		_, _ = pgtx.Exec(r.Context(), `UPDATE action_tokens SET used_at = now() WHERE id = $1`, tokID)
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "workspace.ownership_transferred", ObjectKind: "workspace", ObjectID: &wid, RequestID: reqIDFrom(r),
			Facts: map[string]any{"from_owner": oldOwnerID.String(), "to_owner": p.UserID.String()},
		})
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errExpired) {
			httpx.WriteProblem(w, r, http.StatusGone, "ticket_expired", "移交确认凭证已失效", "请让原所有者重新发起移交。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleListAudit 处理 GET /api/v1/workspaces/{wid}/audit（Admin/Owner 只读）。
func (s *Service) HandleListAudit(w http.ResponseWriter, r *http.Request) {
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
	role, _, _, err := s.Membership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可查阅空间审计日志。")
		return
	}
	limit := 50
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, convErr := strconv.Atoi(rawLim)
		if convErr != nil || n < 1 || n > 100 {
			httpapi.WriteBadRequest(w, r, "limit 需为 1–100 之间的整数。", nil)
			return
		}
		limit = n
	}
	var cursorTime *time.Time
	var cursorID *uuid.UUID
	if rawCur := strings.TrimSpace(r.URL.Query().Get("cursor")); rawCur != "" {
		decoded, decErr := base64.RawURLEncoding.DecodeString(rawCur)
		parts := strings.SplitN(string(decoded), "|", 2)
		if decErr != nil || len(parts) != 2 {
			httpapi.WriteBadRequest(w, r, "分页游标无效。", nil)
			return
		}
		ct, tErr := time.Parse(time.RFC3339Nano, parts[0])
		cid, uErr := uuid.Parse(parts[1])
		if tErr != nil || uErr != nil {
			httpapi.WriteBadRequest(w, r, "分页游标无效。", nil)
			return
		}
		ct = ct.UTC()
		cursorTime = &ct
		cursorID = &cid
	}

	var rows pgx.Rows
	if cursorTime != nil && cursorID != nil {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT id, actor_kind, actor_id, event, object_id, request_id, created_at
			FROM audit_log
			WHERE workspace_id = $1 AND (created_at, id) < ($2, $3)
			ORDER BY created_at DESC, id DESC
			LIMIT $4
		`, wid, *cursorTime, *cursorID, limit+1)
	} else {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT id, actor_kind, actor_id, event, object_id, request_id, created_at
			FROM audit_log
			WHERE workspace_id = $1
			ORDER BY created_at DESC, id DESC
			LIMIT $2
		`, wid, limit+1)
	}
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]map[string]any, 0)
	var lastTime time.Time
	var lastID uuid.UUID
	for rows.Next() {
		var aid uuid.UUID
		var actorKind, event, requestID string
		var actorID, objID *uuid.UUID
		var createdAt time.Time
		if rows.Scan(&aid, &actorKind, &actorID, &event, &objID, &requestID, &createdAt) == nil {
			actor := actorKind
			if actorID != nil {
				actor = actorKind + ":" + actorID.String()[:8]
			}
			item := map[string]any{
				"id":         aid.String(),
				"actor":      actor,
				"event":      event,
				"created_at": createdAt.UTC().Format(time.RFC3339),
				"request_id": requestID,
			}
			if objID != nil {
				item["object_id"] = objID.String()
			}
			items = append(items, item)
			lastTime = createdAt
			lastID = aid
		}
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		lastTime = lastTime.UTC()
		if s, ok := items[limit-1]["id"].(string); ok {
			if uid, parseErr := uuid.Parse(s); parseErr == nil {
				lastID = uid
			}
		}
		if tStr, ok := items[limit-1]["created_at"].(string); ok {
			if pt, parseErr := time.Parse(time.RFC3339, tStr); parseErr == nil {
				lastTime = pt.UTC()
			}
		}
		nextCursor = base64.RawURLEncoding.EncodeToString([]byte(lastTime.Format(time.RFC3339Nano) + "|" + lastID.String()))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nextCursor})
}

func roleLabelZH(role string) string {
	switch role {
	case "owner":
		return "所有者"
	case "admin":
		return "管理员"
	case "member":
		return "成员"
	case "viewer":
		return "只读"
	default:
		return role
	}
}
