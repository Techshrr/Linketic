package audit

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/platform/id"
)

// Execer 同时兼容 pgx.Tx 与 *pgxpool.Pool。
type Execer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

// Entry 表示一条不可篡改的审计日志记录（对应 audit_log 表）。
type Entry struct {
	WorkspaceID *uuid.UUID
	ActorKind   string // user / staff / system / api_key / anonymous
	ActorID     *uuid.UUID
	Event       string
	ObjectKind  string
	ObjectID    *uuid.UUID
	RequestID   string
	Facts       map[string]any
}

// Record 写入审计记录（严禁在 Facts 中传入明文密码、令牌或敏感隐私）。
func Record(ctx context.Context, q Execer, e Entry) (uuid.UUID, error) {
	if e.ActorKind == "" || e.Event == "" || e.ObjectKind == "" || e.RequestID == "" {
		return uuid.Nil, fmt.Errorf("审计字段 actor_kind/event/object_kind/request_id 不能为空")
	}
	facts := e.Facts
	if facts == nil {
		facts = map[string]any{}
	}
	factsBytes, err := json.Marshal(facts)
	if err != nil {
		return uuid.Nil, fmt.Errorf("序列化审计 facts 失败: %w", err)
	}
	auditID := id.NewV7()
	var ws, actorID, objID any
	if e.WorkspaceID != nil {
		ws = *e.WorkspaceID
	}
	if e.ActorID != nil {
		actorID = *e.ActorID
	}
	if e.ObjectID != nil {
		objID = *e.ObjectID
	}
	_, err = q.Exec(ctx, `
		INSERT INTO audit_log (id, workspace_id, actor_kind, actor_id, event, object_kind, object_id, request_id, facts)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
	`, auditID, ws, e.ActorKind, actorID, e.Event, e.ObjectKind, objID, e.RequestID, factsBytes)
	if err != nil {
		return uuid.Nil, fmt.Errorf("写入审计日志失败: %w", err)
	}
	return auditID, nil
}
