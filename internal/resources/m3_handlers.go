package resources

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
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
	"github.com/linketic/linketic/internal/platform/password"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/webhooks"
)

// hashAccessPassword 复用平台层统一 6–128 Unicode 字符 Argon2id PHC 实现（与 edge-router Verify 兼容）。
func hashAccessPassword(plain string) (string, error) {
	return password.HashAccessPassword(plain)
}

func saveRevision(ctx context.Context, pgtx pgx.Tx, resID uuid.UUID, version int64, authorID uuid.UUID, review string, title string, targetURL *string, routing json.RawMessage) error {
	// 严格排除 access_hash/密码/凭证等敏感字段
	snap := map[string]any{
		"title":      title,
		"target_url": targetURL,
		"routing":    routing,
	}
	snapBytes, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	_, err = pgtx.Exec(ctx, `
		INSERT INTO revisions (id, resource_id, version, snapshot, author_id, review)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (resource_id, version) DO NOTHING
	`, id.NewV7(), resID, version, snapBytes, authorID, review)
	return err
}

func (s *Service) syncResourceTags(ctx context.Context, pgtx pgx.Tx, wid, resID uuid.UUID, tagNames []string) error {
	if _, err := pgtx.Exec(ctx, `DELETE FROM resource_tags WHERE workspace_id = $1 AND resource_id = $2`, wid, resID); err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(tagNames))
	for _, raw := range tagNames {
		name := strings.TrimSpace(raw)
		if name == "" || utf8.RuneCountInString(name) > 48 {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		var tagID uuid.UUID
		err := pgtx.QueryRow(ctx, `
			INSERT INTO tags (id, workspace_id, name) VALUES ($1, $2, $3)
			ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
			RETURNING id
		`, id.NewV7(), wid, name).Scan(&tagID)
		if err != nil {
			return err
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO resource_tags (workspace_id, resource_id, tag_id)
			VALUES ($1, $2, $3) ON CONFLICT DO NOTHING
		`, wid, resID, tagID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) loadResourceTags(ctx context.Context, wid, resID uuid.UUID) []string {
	rows, err := s.Pool.Query(ctx, `
		SELECT t.name
		FROM resource_tags rt
		JOIN tags t ON t.id = rt.tag_id AND t.workspace_id = rt.workspace_id
		WHERE rt.workspace_id = $1 AND rt.resource_id = $2
		ORDER BY t.name ASC
	`, wid, resID)
	if err != nil {
		return []string{}
	}
	defer rows.Close()
	out := make([]string, 0)
	for rows.Next() {
		var name string
		if rows.Scan(&name) == nil {
			out = append(out, name)
		}
	}
	return out
}

// --- 标签 CRUD ---

// HandleListTags 处理 GET /api/v1/workspaces/{wid}/tags。
func (s *Service) HandleListTags(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `SELECT id, name FROM tags WHERE workspace_id = $1 ORDER BY name ASC LIMIT 100`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var tid uuid.UUID
		var name string
		if rows.Scan(&tid, &name) == nil {
			items = append(items, map[string]any{"id": tid.String(), "name": name})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// CreateTagInput 对应 CreateTagInput。
type CreateTagInput struct {
	Name string `json:"name"`
}

// HandleCreateTag 处理 POST /api/v1/workspaces/{wid}/tags。
func (s *Service) HandleCreateTag(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权创建标签。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var input CreateTagInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "标签名称格式无效。", nil)
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 48 {
		httpapi.WriteBadRequest(w, r, "标签名称需为 1–48 个字符。", nil)
		return
	}
	tid := id.NewV7()
	err = s.Pool.QueryRow(r.Context(), `
		INSERT INTO tags (id, workspace_id, name) VALUES ($1, $2, $3)
		ON CONFLICT (workspace_id, name) DO NOTHING
		RETURNING id
	`, tid, wid, name).Scan(&tid)
	if errors.Is(err, pgx.ErrNoRows) {
		httpapi.WriteConflict(w, r, "tag_exists", "标签已存在", "当前空间已存在同名标签。")
		return
	}
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"id": tid.String(), "name": name})
}

// HandleDeleteTag 处理 DELETE /api/v1/workspaces/{wid}/tags/{id}。
func (s *Service) HandleDeleteTag(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	if role != "owner" && role != "admin" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "仅所有者或管理员可删除标签。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	_ = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		_, _ = pgtx.Exec(r.Context(), `DELETE FROM resource_tags WHERE workspace_id = $1 AND tag_id = $2`, wid, tid)
		_, _ = pgtx.Exec(r.Context(), `DELETE FROM tags WHERE workspace_id = $1 AND id = $2`, wid, tid)
		return nil
	})
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// --- 文件夹树 CRUD（防祖先环、非空不可删） ---

// HandleListFolders 处理 GET /api/v1/workspaces/{wid}/folders。
func (s *Service) HandleListFolders(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `SELECT id, name, parent_id FROM folders WHERE workspace_id = $1 ORDER BY name ASC LIMIT 100`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var fid uuid.UUID
		var name string
		var pid *uuid.UUID
		if rows.Scan(&fid, &name, &pid) == nil {
			var pStr any = nil
			if pid != nil {
				pStr = pid.String()
			}
			items = append(items, map[string]any{"id": fid.String(), "name": name, "parent_id": pStr})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// CreateFolderInput 对应 CreateFolderInput。
type CreateFolderInput struct {
	Name     string  `json:"name"`
	ParentID *string `json:"parent_id"`
}

// HandleCreateFolder 处理 POST /api/v1/workspaces/{wid}/folders。
func (s *Service) HandleCreateFolder(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权创建文件夹。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var input CreateFolderInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "文件夹参数无效。", nil)
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		httpapi.WriteBadRequest(w, r, "文件夹名称需为 1–80 个字符。", nil)
		return
	}
	var parentUUID *uuid.UUID
	if input.ParentID != nil && strings.TrimSpace(*input.ParentID) != "" {
		pid, err := uuid.Parse(strings.TrimSpace(*input.ParentID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "父文件夹编号无效。", nil)
			return
		}
		var exists bool
		_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM folders WHERE id = $1 AND workspace_id = $2)`, pid, wid).Scan(&exists)
		if !exists {
			httpapi.WriteNotFound(w, r)
			return
		}
		parentUUID = &pid
	}
	fid := id.NewV7()
	if _, err := s.Pool.Exec(r.Context(), `INSERT INTO folders (id, workspace_id, name, parent_id) VALUES ($1, $2, $3, $4)`, fid, wid, name, parentUUID); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var pStr any = nil
	if parentUUID != nil {
		pStr = parentUUID.String()
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"id": fid.String(), "name": name, "parent_id": pStr})
}

// EditFolderInput 对应 EditFolderInput。
type EditFolderInput struct {
	Name     jsonx.OptionalNullable[string] `json:"name"`
	ParentID jsonx.OptionalNullable[string] `json:"parent_id"`
}

// HandleEditFolder 处理 PATCH /api/v1/workspaces/{wid}/folders/{id}（严格防祖先环）。
func (s *Service) HandleEditFolder(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	fid, err2 := uuid.Parse(chi.URLParam(r, "id"))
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
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权调整文件夹。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var input EditFolderInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "文件夹修改参数无效。", nil)
		return
	}
	var curName string
	var curParent *uuid.UUID
	if err := s.Pool.QueryRow(r.Context(), `SELECT name, parent_id FROM folders WHERE id = $1 AND workspace_id = $2`, fid, wid).Scan(&curName, &curParent); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if input.Name.Set && !input.Name.Null {
		n := strings.TrimSpace(input.Name.Value)
		if n == "" || utf8.RuneCountInString(n) > 80 {
			httpapi.WriteBadRequest(w, r, "文件夹名称需为 1–80 个字符。", nil)
			return
		}
		curName = n
	}
	if input.ParentID.Set {
		if input.ParentID.Null {
			curParent = nil
		} else {
			newPID, err := uuid.Parse(strings.TrimSpace(input.ParentID.Value))
			if err != nil {
				httpapi.WriteBadRequest(w, r, "父文件夹编号无效。", nil)
				return
			}
			if newPID == fid {
				httpapi.WriteBadRequest(w, r, "不能将文件夹设为自身的子文件夹。", nil)
				return
			}
			// 递归检测祖先环
			var hasCycle bool
			_ = s.Pool.QueryRow(r.Context(), `
				WITH RECURSIVE ancestors AS (
					SELECT id, parent_id FROM folders WHERE id = $1 AND workspace_id = $2
					UNION ALL
					SELECT f.id, f.parent_id FROM folders f JOIN ancestors a ON f.id = a.parent_id WHERE f.workspace_id = $2
				)
				SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = $3)
			`, newPID, wid, fid).Scan(&hasCycle)
			if hasCycle {
				httpapi.WriteConflict(w, r, "folder_cycle", "检测到文件夹循环嵌套", "不能把文件夹移动到自己的子目录下。")
				return
			}
			var exists bool
			_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM folders WHERE id = $1 AND workspace_id = $2)`, newPID, wid).Scan(&exists)
			if !exists {
				httpapi.WriteNotFound(w, r)
				return
			}
			curParent = &newPID
		}
	}
	if _, err := s.Pool.Exec(r.Context(), `UPDATE folders SET name = $3, parent_id = $4 WHERE id = $1 AND workspace_id = $2`, fid, wid, curName, curParent); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var pStr any = nil
	if curParent != nil {
		pStr = curParent.String()
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"id": fid.String(), "name": curName, "parent_id": pStr})
}

// HandleDeleteFolder 处理 DELETE /api/v1/workspaces/{wid}/folders/{id}（非空不可删）。
func (s *Service) HandleDeleteFolder(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	fid, err2 := uuid.Parse(chi.URLParam(r, "id"))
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
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权删除文件夹。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var childCount, resCount int
	_ = s.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM folders WHERE workspace_id = $1 AND parent_id = $2`, wid, fid).Scan(&childCount)
	_ = s.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM resources WHERE workspace_id = $1 AND folder_id = $2 AND deleted_at IS NULL`, wid, fid).Scan(&resCount)
	if childCount > 0 || resCount > 0 {
		httpapi.WriteConflict(w, r, "folder_not_empty", "文件夹非空", "请先移除该文件夹内的子文件夹与链接资源后再删除。")
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `DELETE FROM folders WHERE id = $1 AND workspace_id = $2`, fid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// --- 回收站软删与恢复 ---

// HandleDelete 处理 DELETE /api/v1/workspaces/{wid}/resources/{id}（移入 30 天回收站并失效边缘缓存）。
func (s *Service) HandleDelete(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权删除资源。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "删除资源必须携带 If-Match 请求头，请刷新后重试。", nil)
		return
	}
	expectedVer, err := parseETagVersion(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}
	errNotFound := errors.New("not_found")
	errForbidden := errors.New("forbidden")
	errVersionConflict := errors.New("version_conflict")
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Resources: []uuid.UUID{resID}}); err != nil {
			return err
		}
		var createdBy uuid.UUID
		var kind string
		var curVer, policyVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT created_by, kind, version, policy_version FROM resources
			WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		`, resID, wid).Scan(&createdBy, &kind, &curVer, &policyVer); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if role == "member" && createdBy != p.UserID {
			return errForbidden
		}
		if curVer != expectedVer {
			return errVersionConflict
		}
		newVer := curVer + 1
		newPolicyVer := policyVer + 1
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE resources
			SET state = 'deleted', deleted_at = now(), version = version + 1, policy_version = $3, updated_at = now()
			WHERE id = $1 AND workspace_id = $2
		`, resID, wid, newPolicyVer); err != nil {
			return err
		}
		// 撤销旧访问授权
		_, _ = pgtx.Exec(r.Context(), `UPDATE access_grants SET revoked_at = now() WHERE resource_id = $1 AND revoked_at IS NULL`, resID)
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer); err != nil {
			return err
		}
		if _, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "resource.deleted", ObjectKind: "resource", ObjectID: &resID, RequestID: reqID,
		}); err != nil {
			return err
		}
		return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceDeleted, webhooks.ResourceDeletedKey(resID, newPolicyVer), map[string]any{
			"event":          webhooks.EventResourceDeleted,
			"workspace_id":   wid.String(),
			"resource_id":    resID.String(),
			"resource_type":  kind,
			"status":         "deleted",
			"version":        newVer,
			"policy_version": newPolicyVer,
		})
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可删除自己创建的资源。")
		case errors.Is(txErr, errVersionConflict):
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "该资源已被更新，请刷新后重试。", nil)
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, resID.String()).Err()
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// HandleRestore 处理 POST /api/v1/workspaces/{wid}/resources/{id}/restore（恢复至 paused 态）。
func (s *Service) HandleRestore(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权恢复资源。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "恢复资源必须携带 If-Match 请求头，请刷新后重试。", nil)
		return
	}
	expectedVer, err := parseETagVersion(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}
	errNotFound := errors.New("not_found")
	errForbidden := errors.New("forbidden")
	errVersionConflict := errors.New("version_conflict")
	errFileUnavailable := errors.New("file_unavailable")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Resources: []uuid.UUID{resID}}); err != nil {
			return err
		}
		var createdBy uuid.UUID
		var kind string
		var fileID *uuid.UUID
		var curVer, policyVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT created_by, kind, file_id, version, policy_version FROM resources
			WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NOT NULL
		`, resID, wid).Scan(&createdBy, &kind, &fileID, &curVer, &policyVer); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if role == "member" && createdBy != p.UserID {
			return errForbidden
		}
		if curVer != expectedVer {
			return errVersionConflict
		}
		if kind == "file" {
			if fileID == nil {
				return errFileUnavailable
			}
			var fileScan string
			if err := pgtx.QueryRow(r.Context(), `
				SELECT scan FROM files WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
			`, *fileID, wid).Scan(&fileScan); err != nil || fileScan != "clean" {
				return errFileUnavailable
			}
		}
		newVer := curVer + 1
		newPolicyVer := policyVer + 1
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE resources
			SET state = 'paused', deleted_at = NULL, version = version + 1, policy_version = $3, updated_at = now()
			WHERE id = $1 AND workspace_id = $2
		`, resID, wid, newPolicyVer); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer); err != nil {
			return err
		}
		return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(resID, newPolicyVer), map[string]any{
			"event":          webhooks.EventResourceUpdated,
			"workspace_id":   wid.String(),
			"resource_id":    resID.String(),
			"resource_type":  kind,
			"status":         "paused",
			"version":        newVer,
			"policy_version": newPolicyVer,
		})
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可恢复自己创建的资源。")
		case errors.Is(txErr, errVersionConflict):
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "该资源已被更新，请刷新后重试。", nil)
		case errors.Is(txErr, errFileUnavailable):
			httpapi.WriteConflict(w, r, "file_not_clean", "关联文件已失效或未通过扫描", "无法恢复引用已删除或未通过安全扫描文件的资源。")
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	detail, _, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, detail.Version))
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// --- 更换地址（keep_old: alias vs tombstone） ---

// ChangeAddressInput 对应 ChangeAddressInput。
type ChangeAddressInput struct {
	DomainID string  `json:"domain_id"`
	Slug     *string `json:"slug"`
	KeepOld  bool    `json:"keep_old"`
}

// HandleChangeAddress 处理 POST /api/v1/workspaces/{wid}/resources/{id}/address。
func (s *Service) HandleChangeAddress(w http.ResponseWriter, r *http.Request) {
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
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权更换短链地址。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	if ifMatch == "" {
		httpx.WriteProblem(w, r, http.StatusPreconditionRequired, "version_required", "缺少版本标识", "更换短链地址必须携带 If-Match 请求头，请刷新后重试。", nil)
		return
	}
	expectedVer, err := parseETagVersion(ifMatch)
	if err != nil {
		httpapi.WriteBadRequest(w, r, "If-Match 请求头格式无效，示例：\"1\"。", nil)
		return
	}
	var input ChangeAddressInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "更换地址参数无效。", nil)
		return
	}
	domID, err := uuid.Parse(strings.TrimSpace(input.DomainID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "域名编号无效。", nil)
		return
	}
	var newSlug string
	if input.Slug != nil && strings.TrimSpace(*input.Slug) != "" {
		ns, err := NormalizeAndValidateSlug(*input.Slug)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"slug": err.Error()})
			return
		}
		newSlug = ns
	} else {
		gen, err := GenerateRandomSlug()
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		newSlug = gen
	}

	errSlugTaken := errors.New("slug_taken")
	errDomainDenied := errors.New("domain_denied")
	errNotFound := errors.New("not_found")
	errForbidden := errors.New("forbidden")
	errVersionConflict := errors.New("version_conflict")

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wid},
			Domains:    []uuid.UUID{domID},
			Resources:  []uuid.UUID{resID},
		}); err != nil {
			return err
		}
		var createdBy uuid.UUID
		var resKind, curState, curReview string
		var curVer, policyVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT created_by, kind, state, review, version, policy_version FROM resources
			WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		`, resID, wid).Scan(&createdBy, &resKind, &curState, &curReview, &curVer, &policyVer); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if role == "member" && createdBy != p.UserID {
			return errForbidden
		}
		if curVer != expectedVer {
			return errVersionConflict
		}
		var dWS *uuid.UUID
		var dRegion, dState, dPurpose string
		if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, region, state, purpose FROM domains WHERE id = $1`, domID).Scan(&dWS, &dRegion, &dState, &dPurpose); err != nil {
			return errDomainDenied
		}
		if dState != "active" || dRegion != region || (dWS != nil && *dWS != wid) {
			return errDomainDenied
		}
		switch resKind {
		case "file":
			if dPurpose == "bio" {
				return errDomainDenied
			}
		case "bio":
			if dPurpose != "short" && dPurpose != "bio" {
				return errDomainDenied
			}
		default: // url, text
			if dPurpose != "short" {
				return errDomainDenied
			}
		}

		// 旧主地址保留为 alias 或置 tombstone（墓碑永不重分配 AT-027）
		oldStatus := "tombstone"
		if input.KeepOld {
			oldStatus = "alias"
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE addresses SET status = $2
			WHERE resource_id = $1 AND status = 'primary'
		`, resID, oldStatus); err != nil {
			return err
		}
		// 插入新主地址（若目标已被占用/墓碑则 23505 冲突返回 409 slug_taken）
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
			VALUES ($1, $2, $3, $4, $5, 'primary')
		`, id.NewV7(), wid, resID, domID, newSlug); err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return errSlugTaken
			}
			return err
		}
		newVer := curVer + 1
		newPolicyVer := policyVer + 1
		if _, err := pgtx.Exec(r.Context(), `UPDATE resources SET version = version + 1, policy_version = $2, updated_at = now() WHERE id = $1`, resID, newPolicyVer); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer); err != nil {
			return err
		}
		return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(resID, newPolicyVer), map[string]any{
			"event":          webhooks.EventResourceUpdated,
			"workspace_id":   wid.String(),
			"resource_id":    resID.String(),
			"resource_type":  resKind,
			"status":         curState,
			"review":         curReview,
			"version":        newVer,
			"policy_version": newPolicyVer,
			"slug":           newSlug,
		})
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errSlugTaken):
			httpapi.WriteConflict(w, r, "slug_taken", "新地址已被占用或已作废", "该别名或历史墓碑地址不可重复使用，请更换其他别名。")
		case errors.Is(txErr, errDomainDenied):
			httpapi.WriteBadRequest(w, r, "所选域名不可用或未激活。", nil)
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可修改自己的资源地址。")
		case errors.Is(txErr, errVersionConflict):
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "版本已过期", "该资源已被更新，请刷新后重试。", nil)
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, resID.String()).Err()
	}
	detail, _, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, detail.Version))
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// --- 历史版本与回退 ---

// HandleListVersions 处理 GET /api/v1/workspaces/{wid}/resources/{id}/versions。
func (s *Service) HandleListVersions(w http.ResponseWriter, r *http.Request) {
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
	var owned bool
	_ = s.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM resources WHERE id = $1 AND workspace_id = $2)`, resID, wid).Scan(&owned)
	if !owned {
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, version, review, created_at
		FROM revisions
		WHERE resource_id = $1
		ORDER BY version DESC
		LIMIT 50
	`, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var rid uuid.UUID
		var ver int64
		var rev string
		var ts time.Time
		if rows.Scan(&rid, &ver, &rev, &ts) == nil {
			items = append(items, map[string]any{
				"id": rid.String(), "version": ver, "review": rev, "created_at": ts.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// RestoreVersionInput 对应 RestoreVersionInput。
type RestoreVersionInput struct {
	Version int64 `json:"version"`
}

// HandleRestoreVersion 处理 POST /api/v1/workspaces/{wid}/resources/{id}/restore-version。
func (s *Service) HandleRestoreVersion(w http.ResponseWriter, r *http.Request) {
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
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可编辑", "工作空间已暂停或关闭。")
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权回退版本。")
		return
	}
	var expectedVer *int64
	if ifMatch := strings.TrimSpace(r.Header.Get("If-Match")); ifMatch != "" {
		v, err := parseETagVersion(ifMatch)
		if err != nil {
			httpapi.WriteBadRequest(w, r, "If-Match 版本格式无效。", nil)
			return
		}
		expectedVer = &v
	}
	var input RestoreVersionInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || input.Version < 1 {
		httpapi.WriteBadRequest(w, r, "版本号无效。", nil)
		return
	}
	errNotFound := errors.New("not_found")
	errForbidden := errors.New("forbidden")
	errConflict := errors.New("version_conflict")
	errNotRestorable := errors.New("revision_not_restorable")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Resources: []uuid.UUID{resID}}); err != nil {
			return err
		}
		var kind, curState, curReview string
		var createdBy uuid.UUID
		var curVer, curPolicyVer int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT kind, state, review, created_by, version, policy_version
			FROM resources WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		`, resID, wid).Scan(&kind, &curState, &curReview, &createdBy, &curVer, &curPolicyVer); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if role == "member" && createdBy != p.UserID {
			return errForbidden
		}
		if expectedVer != nil && curVer != *expectedVer {
			return errConflict
		}
		var snapBytes []byte
		if err := pgtx.QueryRow(r.Context(), `
			SELECT rev.snapshot FROM revisions rev
			JOIN resources r ON r.id = rev.resource_id
			WHERE rev.resource_id = $1 AND rev.version = $2 AND r.workspace_id = $3 AND r.deleted_at IS NULL
		`, resID, input.Version, wid).Scan(&snapBytes); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		var snap struct {
			Title     string          `json:"title"`
			TargetURL *string         `json:"target_url"`
			Routing   json.RawMessage `json:"routing"`
			Bio       json.RawMessage `json:"bio"`
		}
		if err := json.Unmarshal(snapBytes, &snap); err != nil {
			return err
		}
		// 按资源类型严格分流：bio 缺 snapshots.bio 拒 409；file/text 仅恢复元数据不置 pending；url 走重审
		if kind == "bio" {
			if len(snap.Bio) == 0 || string(snap.Bio) == "null" {
				return errNotRestorable
			}
			_, err := pgtx.Exec(r.Context(), `
				UPDATE bio_drafts
				SET draft = $2, version = version + 1, edited_by = $3, updated_at = now()
				WHERE resource_id = $1
			`, resID, snap.Bio, p.UserID)
			return err
		}
		newVer := curVer + 1
		newPolicyVer := curPolicyVer + 1
		routing := snap.Routing
		if len(routing) == 0 {
			routing = json.RawMessage(`{}`)
		}
		if kind == "file" || kind == "text" {
			if _, err := pgtx.Exec(r.Context(), `
				UPDATE resources
				SET title = $2, routing = $3, version = $4, policy_version = $5, updated_at = now()
				WHERE id = $1
			`, resID, snap.Title, routing, newVer, newPolicyVer); err != nil {
				return err
			}
			_ = saveRevision(r.Context(), pgtx, resID, newVer, p.UserID, curReview, snap.Title, nil, routing)
			effect := "invalidate"
			if curState == "active" && curReview == "approved" {
				effect = "upsert"
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, $2, $3)
				ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, resID, newPolicyVer, effect); err != nil {
				return err
			}
			return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedKey(resID, newVer), map[string]any{
				"event":          webhooks.EventResourceUpdated,
				"workspace_id":   wid.String(),
				"resource_id":    resID.String(),
				"resource_type":  kind,
				"status":         curState,
				"review":         curReview,
				"version":        newVer,
				"policy_version": newPolicyVer,
			})
		}
		// url 资源恢复需校验高级路由权益门禁（防回滚绕过权益）并重新进入 draft + pending + resource.scan 审核
		routingCfg := parseRoutingPayloadSafe(routing)
		if HasAdvancedRoutingRules(routingCfg) {
			allowed, _, err := s.checkSmartRoutingAllowed(r.Context(), wid)
			if err != nil {
				return err
			}
			if !allowed {
				return errFeatureDisabled
			}
		}
		// 存量保护：仅当快照本身已显式 smart_enabled: true 时才保持启用，绝不将历史存档自动升级为生效态
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE resources
			SET title = $2, target_url = $3, routing = $4, state = 'draft', review = 'pending',
			    version = $5, policy_version = $6, updated_at = now()
			WHERE id = $1
		`, resID, snap.Title, snap.TargetURL, routing, newVer, newPolicyVer); err != nil {
			return err
		}
		_ = saveRevision(r.Context(), pgtx, resID, newVer, p.UserID, "pending", snap.Title, snap.TargetURL, routing)
		if snap.TargetURL != nil {
			scanPayload := map[string]any{
				"resource_id": resID.String(), "workspace_id": wid.String(), "version": newVer,
				"target_url": *snap.TargetURL, "created_by": p.UserID.String(), "rescan": true,
			}
			if extra := dedupExtraTargetURLs(*snap.TargetURL, extractRoutingTargetURLs(routing)); len(extra) > 0 {
				scanPayload["extra_target_urls"] = extra
			}
			if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
				WorkspaceID: &wid, Topic: "resource.scan", BusinessKey: fmt.Sprintf("%s:v%d", resID.String(), newVer),
				Payload: scanPayload,
			}); err != nil {
				return err
			}
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer); err != nil {
			return err
		}
		return s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedKey(resID, newVer), map[string]any{
			"event":          webhooks.EventResourceUpdated,
			"workspace_id":   wid.String(),
			"resource_id":    resID.String(),
			"resource_type":  kind,
			"status":         "draft",
			"review":         "pending",
			"version":        newVer,
			"policy_version": newPolicyVer,
		})
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errForbidden):
			httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "普通成员仅可回退自己创建的资源版本。")
		case errors.Is(txErr, errFeatureDisabled):
			httpapi.WriteForbidden(w, r, "feature_disabled", "智能分流未开启或套餐不支持", "当前环境未开启智能分流或工作空间套餐不含该权益，无法恢复含高级分流规则的版本。")
		case errors.Is(txErr, errConflict):
			httpx.WriteProblem(w, r, http.StatusPreconditionFailed, "version_conflict", "资源版本冲突", "该资源已被更新，请刷新后重试。", nil)
		case errors.Is(txErr, errNotRestorable):
			httpapi.WriteConflict(w, r, "revision_not_restorable", "该历史版本不支持恢复", "此个人主页历史记录缺少完整草稿快照，无法直接恢复。")
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	if s.Redis != nil {
		_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, resID.String()).Err()
	}
	detail, _, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, detail.Version))
	httpx.WriteJSON(w, http.StatusOK, detail)
}

// --- 模拟预览（不扣次数、不记流量） ---

// PreviewInput 对应 PreviewInput（扩展 region/bucket/query 支持 R01/R02/R03/R04/R07 命中解释模拟）。
type PreviewInput struct {
	Country *string             `json:"country,omitempty"`
	Region  *string             `json:"region,omitempty"`
	Device  *string             `json:"device,omitempty"`
	Bucket  *int                `json:"bucket,omitempty"`
	Query   map[string][]string `json:"query,omitempty"`
}

// HandlePreview 处理 POST /api/v1/workspaces/{wid}/resources/{id}/preview。
func (s *Service) HandlePreview(w http.ResponseWriter, r *http.Request) {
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
	role, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var input PreviewInput
	if r.ContentLength > 0 {
		if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
			httpapi.WriteBadRequest(w, r, "预览参数无效。", nil)
			return
		}
	}
	if input.Bucket != nil && (*input.Bucket < 0 || *input.Bucket >= 100) {
		httpapi.WriteBadRequest(w, r, "bucket 需为 0–99 之间的整数。", map[string]string{"bucket": "需在 0–99 之间"})
		return
	}
	detail, createdBy, err := s.loadDetail(r.Context(), wid, resID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	out := map[string]any{
		"outcome": detail.EffectiveStatus,
		"kind":    "default",
		"rule":    "default",
	}
	// ENG-P1-08：viewer 与非创建者 member 严禁通过预览接口窥探原始 target_url
	canSeeTarget := role == "owner" || role == "admin" || (role == "member" && createdBy == p.UserID)
	if canSeeTarget && detail.EffectiveStatus == "active" && detail.TargetURL != nil {
		if detail.ResourceType == "url" {
			parsed := parseRoutingPayloadSafe(detail.RoutingRules)
			smartAllowed, smartReason, _ := s.checkSmartRoutingAllowed(r.Context(), wid)
			smartActive := smartAllowed && parsed.SmartEnabled != nil && *parsed.SmartEnabled
			for k, v := range explainPreviewSelection(*detail.TargetURL, parsed, input, smartActive, smartReason) {
				out[k] = v
			}
		} else {
			out["url"] = *detail.TargetURL
			out["target_url"] = *detail.TargetURL
		}
	} else if detail.EffectiveStatus != "active" {
		out["reason"] = "当前资源非可分发状态（" + detail.EffectiveStatus + "），审核未通过、暂停或封禁前绝不执行分流。"
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// --- 批量操作（异步 jobs + outbox resources.batch） ---

// BatchResourcesInput 对应 BatchResourcesInput。
type BatchResourcesInput struct {
	IDs    []string `json:"ids"`
	Action string   `json:"action"`
}

// HandleBatch 处理 POST /api/v1/workspaces/{wid}/resources/batch（≤100 项，异步作业）。
func (s *Service) HandleBatch(w http.ResponseWriter, r *http.Request) {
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
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权执行批量操作。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	var input BatchResourcesInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "批量操作参数无效。", nil)
		return
	}
	if input.Action != "pause" && input.Action != "resume" && input.Action != "delete" {
		httpapi.WriteBadRequest(w, r, "action 仅支持 pause、resume 或 delete。", nil)
		return
	}
	if len(input.IDs) == 0 || len(input.IDs) > 100 {
		httpapi.WriteBadRequest(w, r, "单批操作数量需在 1–100 项之间。", nil)
		return
	}
	dedup := make([]string, 0, len(input.IDs))
	seen := make(map[string]struct{}, len(input.IDs))
	for _, raw := range input.IDs {
		uid, err := uuid.Parse(strings.TrimSpace(raw))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "资源编号格式无效。", nil)
			return
		}
		str := uid.String()
		if _, ok := seen[str]; !ok {
			seen[str] = struct{}{}
			dedup = append(dedup, str)
		}
	}

	jobID := id.NewV7()
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1, $2, $3, 'resources.batch', 'queued', 0)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			WorkspaceID: &wid,
			Topic:       "resources.batch",
			BusinessKey: "batch:" + jobID.String(),
			Payload: map[string]any{
				"job_id":       jobID.String(),
				"workspace_id": wid.String(),
				"actor_id":     p.UserID.String(),
				"action":       input.Action,
				"resource_ids": dedup,
				"request_id":   reqID,
			},
		})
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id": jobID.String(), "kind": "resources.batch", "state": "queued", "progress": 0,
	})
}

// HandleGetJob 处理 GET /api/v1/workspaces/{wid}/jobs/{id}。
func (s *Service) HandleGetJob(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	jid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, _, _, err := s.lookupMembership(r.Context(), wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var kind, state string
	var progress int
	var errCode, resultKey *string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT kind, state, progress, error_code, result_key FROM jobs
		WHERE id = $1 AND workspace_id = $2
	`, jid, wid).Scan(&kind, &state, &progress, &errCode, &resultKey); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	resp := map[string]any{
		"id": jid.String(), "kind": kind, "state": state, "progress": progress,
	}
	if errCode != nil && *errCode != "" {
		resp["error_code"] = *errCode
	}
	if resultKey != nil && *resultKey != "" && json.Valid([]byte(*resultKey)) {
		resp["result"] = json.RawMessage(*resultKey)
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}
