package outbox

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/platform/id"
)

// Execer 同时兼容 pgx.Tx 与 *pgxpool.Pool。
type Execer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

// Event 表示待写入事务发件箱的事件。
type Event struct {
	WorkspaceID *uuid.UUID
	Topic       string
	BusinessKey string
	Payload     any
	AvailableAt time.Time
}

// Record 表示从 outbox 抢占出的待处理事件。
type Record struct {
	ID          uuid.UUID
	WorkspaceID *uuid.UUID
	Topic       string
	BusinessKey string
	Payload     json.RawMessage
	Attempts    int
	CreatedAt   time.Time
}

// EnqueueWithInserted 幂等插入 outbox 记录，并返回本次是否真实新增行（inserted=false 表示命中 topic+business_key 去重）。
func EnqueueWithInserted(ctx context.Context, q Execer, ev Event) (uuid.UUID, bool, error) {
	if ev.Topic == "" || ev.BusinessKey == "" {
		return uuid.Nil, false, fmt.Errorf("outbox topic 与 business_key 不能为空")
	}
	payloadBytes, err := json.Marshal(ev.Payload)
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("序列化 outbox payload 失败: %w", err)
	}
	avail := ev.AvailableAt
	if avail.IsZero() {
		avail = time.Now().UTC()
	}
	eventID := id.NewV7()
	var ws any
	if ev.WorkspaceID != nil {
		ws = *ev.WorkspaceID
	}
	tag, err := q.Exec(ctx, `
		INSERT INTO outbox (id, workspace_id, topic, business_key, payload, available_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (topic, business_key) DO NOTHING
	`, eventID, ws, ev.Topic, ev.BusinessKey, payloadBytes, avail)
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("写入 outbox 失败: %w", err)
	}
	return eventID, tag.RowsAffected() > 0, nil
}

// Enqueue 幂等插入 outbox 记录（按 topic+business_key 去重，见 docs/17-data.md）。
func Enqueue(ctx context.Context, q Execer, ev Event) (uuid.UUID, error) {
	eventID, _, err := EnqueueWithInserted(ctx, q, ev)
	return eventID, err
}

// ClaimBatch 使用 FOR UPDATE SKIP LOCKED 短租约抢占一批可执行事件。
func ClaimBatch(ctx context.Context, tx pgx.Tx, limit int, lease time.Duration) ([]Record, error) {
	return claimBatchFiltered(ctx, tx, nil, nil, limit, lease)
}

// ClaimBatchExcludingTopics 抢占不属于 excludeTopics 的可执行事件，用于将慢通道与核心通道隔离。
func ClaimBatchExcludingTopics(ctx context.Context, tx pgx.Tx, excludeTopics []string, limit int, lease time.Duration) ([]Record, error) {
	return claimBatchFiltered(ctx, tx, nil, excludeTopics, limit, lease)
}

// ClaimBatchForTopics 仅抢占属于 includeTopics 的可执行事件，供独立消费循环使用。
func ClaimBatchForTopics(ctx context.Context, tx pgx.Tx, includeTopics []string, limit int, lease time.Duration) ([]Record, error) {
	if len(includeTopics) == 0 {
		return nil, nil
	}
	return claimBatchFiltered(ctx, tx, includeTopics, nil, limit, lease)
}

func claimBatchFiltered(ctx context.Context, tx pgx.Tx, includeTopics, excludeTopics []string, limit int, lease time.Duration) ([]Record, error) {
	if limit <= 0 {
		limit = 20
	}
	if lease <= 0 {
		lease = 30 * time.Second
	}
	leaseUntil := time.Now().UTC().Add(lease)

	var (
		rows pgx.Rows
		err  error
	)
	switch {
	case len(includeTopics) > 0:
		rows, err = tx.Query(ctx, `
			WITH cte AS (
				SELECT id
				FROM outbox
				WHERE finished_at IS NULL
				  AND available_at <= now()
				  AND (lease_until IS NULL OR lease_until < now())
				  AND topic = ANY($3)
				ORDER BY available_at, id
				LIMIT $1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE outbox o
			SET lease_until = $2,
			    attempts = o.attempts + 1
			FROM cte
			WHERE o.id = cte.id
			RETURNING o.id, o.workspace_id, o.topic, o.business_key, o.payload, o.attempts, o.created_at
		`, limit, leaseUntil, includeTopics)
	case len(excludeTopics) > 0:
		rows, err = tx.Query(ctx, `
			WITH cte AS (
				SELECT id
				FROM outbox
				WHERE finished_at IS NULL
				  AND available_at <= now()
				  AND (lease_until IS NULL OR lease_until < now())
				  AND NOT (topic = ANY($3))
				ORDER BY available_at, id
				LIMIT $1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE outbox o
			SET lease_until = $2,
			    attempts = o.attempts + 1
			FROM cte
			WHERE o.id = cte.id
			RETURNING o.id, o.workspace_id, o.topic, o.business_key, o.payload, o.attempts, o.created_at
		`, limit, leaseUntil, excludeTopics)
	default:
		rows, err = tx.Query(ctx, `
			WITH cte AS (
				SELECT id
				FROM outbox
				WHERE finished_at IS NULL
				  AND available_at <= now()
				  AND (lease_until IS NULL OR lease_until < now())
				ORDER BY available_at, id
				LIMIT $1
				FOR UPDATE SKIP LOCKED
			)
			UPDATE outbox o
			SET lease_until = $2,
			    attempts = o.attempts + 1
			FROM cte
			WHERE o.id = cte.id
			RETURNING o.id, o.workspace_id, o.topic, o.business_key, o.payload, o.attempts, o.created_at
		`, limit, leaseUntil)
	}
	if err != nil {
		return nil, fmt.Errorf("抢占 outbox 失败: %w", err)
	}
	defer rows.Close()

	var out []Record
	for rows.Next() {
		var r Record
		if err := rows.Scan(&r.ID, &r.WorkspaceID, &r.Topic, &r.BusinessKey, &r.Payload, &r.Attempts, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("读取 outbox 记录失败: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// MarkFinished 标记事件处理完成。
func MarkFinished(ctx context.Context, q Execer, eventID uuid.UUID) error {
	_, err := q.Exec(ctx, `UPDATE outbox SET finished_at = now(), lease_until = NULL WHERE id = $1`, eventID)
	return err
}

// MarkFailed 记录失败错误码并设置退避重放时间。
func MarkFailed(ctx context.Context, q Execer, eventID uuid.UUID, errCode string, retryAfter time.Duration) error {
	nextAt := time.Now().UTC().Add(retryAfter)
	_, err := q.Exec(ctx, `
		UPDATE outbox
		SET last_error_code = $2,
		    lease_until = NULL,
		    available_at = $3
		WHERE id = $1
	`, eventID, errCode, nextAt)
	return err
}
