package resources

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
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
)

// UTMFields 严格对齐 contracts/openapi.yaml Utm。
type UTMFields struct {
	Source   *string `json:"source,omitempty"`
	Medium   *string `json:"medium,omitempty"`
	Campaign *string `json:"campaign,omitempty"`
	Term     *string `json:"term,omitempty"`
	Content  *string `json:"content,omitempty"`
}

// UTMTemplateDTO 严格对齐 contracts/openapi.yaml Template。
type UTMTemplateDTO struct {
	ID     string    `json:"id"`
	Name   string    `json:"name"`
	Fields UTMFields `json:"fields"`
}

// CreateUTMInput 严格对齐 contracts/openapi.yaml CreateUtmInput。
type CreateUTMInput struct {
	Name   string    `json:"name"`
	Fields UTMFields `json:"fields"`
}

func validateUTMFields(raw UTMFields) (UTMFields, error) {
	clean := func(label string, p *string) (*string, error) {
		if p == nil {
			return nil, nil
		}
		if strings.ContainsAny(*p, "\r\n\t\x00") {
			return nil, errors.New(label + " 不能包含控制字符")
		}
		v := strings.TrimSpace(*p)
		if v == "" {
			return nil, errors.New(label + " 不能为空字符串")
		}
		if utf8.RuneCountInString(v) > 128 {
			return nil, errors.New(label + " 长度不能超过 128 个字符")
		}
		return &v, nil
	}
	var out UTMFields
	var err error
	if out.Source, err = clean("source", raw.Source); err != nil {
		return out, err
	}
	if out.Medium, err = clean("medium", raw.Medium); err != nil {
		return out, err
	}
	if out.Campaign, err = clean("campaign", raw.Campaign); err != nil {
		return out, err
	}
	if out.Term, err = clean("term", raw.Term); err != nil {
		return out, err
	}
	if out.Content, err = clean("content", raw.Content); err != nil {
		return out, err
	}
	if out.Source == nil && out.Medium == nil && out.Campaign == nil && out.Term == nil && out.Content == nil {
		return out, errors.New("请至少填写一个 UTM 参数字段（source/medium/campaign/term/content）")
	}
	return out, nil
}

func parseUTMListParams(r *http.Request) (limit int, afterID *uuid.UUID, err error) {
	limit = 50
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, convErr := strconv.Atoi(rawLim)
		if convErr != nil || n < 1 || n > 100 {
			return 0, nil, errors.New("limit 需为 1–100 之间的整数。")
		}
		limit = n
	}
	if rawCur := strings.TrimSpace(r.URL.Query().Get("cursor")); rawCur != "" {
		decoded, decErr := base64.RawURLEncoding.DecodeString(rawCur)
		if decErr != nil {
			return 0, nil, errors.New("分页游标无效。")
		}
		uid, parseErr := uuid.Parse(string(decoded))
		if parseErr != nil {
			return 0, nil, errors.New("分页游标无效。")
		}
		afterID = &uid
	}
	return limit, afterID, nil
}

// HandleListUTM 处理 GET /api/v1/workspaces/{wid}/utm（member，cursor/limit 分页）。
func (s *Service) HandleListUTM(w http.ResponseWriter, r *http.Request) {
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
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	limit, afterID, err := parseUTMListParams(r)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	var rows pgx.Rows
	if afterID != nil {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT id, name, fields
			FROM utm_templates
			WHERE workspace_id = $1 AND id < $2
			ORDER BY id DESC
			LIMIT $3
		`, wid, *afterID, limit+1)
	} else {
		rows, err = s.Pool.Query(r.Context(), `
			SELECT id, name, fields
			FROM utm_templates
			WHERE workspace_id = $1
			ORDER BY id DESC
			LIMIT $2
		`, wid, limit+1)
	}
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()

	items := make([]UTMTemplateDTO, 0)
	for rows.Next() {
		var tid uuid.UUID
		var name string
		var rawFields []byte
		if scanErr := rows.Scan(&tid, &name, &rawFields); scanErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		var fields UTMFields
		if len(rawFields) > 0 {
			_ = json.Unmarshal(rawFields, &fields)
		}
		items = append(items, UTMTemplateDTO{
			ID:     tid.String(),
			Name:   name,
			Fields: fields,
		})
	}
	if err := rows.Err(); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var nextCursor any
	if len(items) > limit {
		items = items[:limit]
		lastID := items[len(items)-1].ID
		nextCursor = base64.RawURLEncoding.EncodeToString([]byte(lastID))
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
	})
}

// HandleCreateUTM 处理 POST /api/v1/workspaces/{wid}/utm（member 非 viewer，active 空间，201）。
func (s *Service) HandleCreateUTM(w http.ResponseWriter, r *http.Request) {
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
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权创建 UTM 模板。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "当前工作空间已被限制或正在关闭。")
		return
	}

	var input CreateUTMInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "UTM 模板参数格式无效："+err.Error(), nil)
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		httpapi.WriteBadRequest(w, r, "模板名称需在 1–80 个字符之间。", map[string]string{"name": "长度无效"})
		return
	}
	fields, err := validateUTMFields(input.Fields)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"fields": err.Error()})
		return
	}
	fieldsJSON, err := json.Marshal(fields)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tplID := id.NewV7()
	if _, err := s.Pool.Exec(r.Context(), `
		INSERT INTO utm_templates (id, workspace_id, name, fields)
		VALUES ($1, $2, $3, $4)
	`, tplID, wid, name, fieldsJSON); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			httpapi.WriteConflict(w, r, "utm_template_exists", "模板名称已存在", "当前工作空间已存在同名 UTM 模板，请更换名称。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid,
		ActorKind:   "user",
		ActorID:     &p.UserID,
		Event:       "utm_template.created",
		ObjectKind:  "utm_template",
		ObjectID:    &tplID,
		RequestID:   logx.RequestIDFromContext(r.Context()),
		Facts:       map[string]any{"name": name},
	})
	httpx.WriteJSON(w, http.StatusCreated, UTMTemplateDTO{
		ID:     tplID.String(),
		Name:   name,
		Fields: fields,
	})
}

// HandleDeleteUTM 处理 DELETE /api/v1/workspaces/{wid}/utm/{id}（member 非 viewer，active 空间，200）。
func (s *Service) HandleDeleteUTM(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	tid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, _, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权删除 UTM 模板。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "当前工作空间已被限制或正在关闭。")
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		DELETE FROM utm_templates
		WHERE id = $1 AND workspace_id = $2
	`, tid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	_, _ = audit.Record(r.Context(), s.Pool, audit.Entry{
		WorkspaceID: &wid,
		ActorKind:   "user",
		ActorID:     &p.UserID,
		Event:       "utm_template.deleted",
		ObjectKind:  "utm_template",
		ObjectID:    &tid,
		RequestID:   logx.RequestIDFromContext(r.Context()),
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) verifyFolderInWorkspace(ctx context.Context, wid, folderID uuid.UUID) (bool, error) {
	var exists bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM folders WHERE id = $1 AND workspace_id = $2)`, folderID, wid).Scan(&exists)
	return exists, err
}
