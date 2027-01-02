package moderation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/webhooks"
)

const maxBatchResources = 100

// BatchPayload 对应 outbox 中 topic="resources.batch" 的载荷结构。
type BatchPayload struct {
	JobID       string   `json:"job_id"`
	WorkspaceID string   `json:"workspace_id"`
	ActorID     string   `json:"actor_id"`
	Action      string   `json:"action"` // pause | resume | delete
	ResourceIDs []string `json:"resource_ids"`
	RequestID   string   `json:"request_id"`
}

// BatchSummary 序列化写入 jobs.result_key，供控制台展示成功/跳过/失败统计。
type BatchSummary struct {
	Total     int `json:"total"`
	Succeeded int `json:"succeeded"`
	Skipped   int `json:"skipped"`
	Failed    int `json:"failed"`
}

// BatchWorker 执行异步批量暂停/恢复/删除任务（每批 ≤100 项）。
type BatchWorker struct {
	Pool           *pgxpool.Pool
	Redis          *goredis.Client
	EnableWebhooks bool
	Logger         *slog.Logger
}

// HandleOutbox 处理单条 resources.batch 事件。
func (w *BatchWorker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p BatchPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_batch_payload: %w", err)
	}
	jobID, err := uuid.Parse(p.JobID)
	if err != nil {
		return errors.New("invalid_job_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		w.failJob(ctx, jobID, "invalid_workspace_id")
		return errors.New("invalid_workspace_id")
	}
	action := strings.ToLower(strings.TrimSpace(p.Action))
	if action != "pause" && action != "resume" && action != "delete" {
		w.failJob(ctx, jobID, "invalid_batch_action")
		return errors.New("invalid_batch_action")
	}
	if len(p.ResourceIDs) == 0 || len(p.ResourceIDs) > maxBatchResources {
		w.failJob(ctx, jobID, "batch_limit_exceeded")
		return errors.New("batch_limit_exceeded")
	}

	var actorPtr *uuid.UUID
	if p.ActorID != "" {
		if aid, err := uuid.Parse(p.ActorID); err == nil {
			actorPtr = &aid
		}
	}
	reqID := strings.TrimSpace(p.RequestID)
	if reqID == "" {
		reqID = "batch:" + jobID.String()
	}

	// 去重资源列表，保持输入顺序
	seen := make(map[string]struct{}, len(p.ResourceIDs))
	uniqueIDs := make([]string, 0, len(p.ResourceIDs))
	for _, raw := range p.ResourceIDs {
		k := strings.TrimSpace(raw)
		if k == "" {
			continue
		}
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		uniqueIDs = append(uniqueIDs, k)
	}

	_, _ = w.Pool.Exec(ctx, `
		UPDATE jobs SET state = 'running', progress = 0, updated_at = now()
		WHERE id = $1
	`, jobID)

	summary := BatchSummary{Total: len(uniqueIDs)}
	var wakeIDs []string

	// 二次核验执行者空间权限与工作空间活跃状态（防止排队期间被降级、移除或空间被封禁/关停）
	actorAllowed := true
	actorRole := ""
	if actorPtr != nil {
		err := w.Pool.QueryRow(ctx, `
			SELECT m.role
			FROM members m
			JOIN workspaces w ON w.id = m.workspace_id
			WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.state = 'active'
		`, wsID, *actorPtr).Scan(&actorRole)
		if err != nil || (actorRole != "owner" && actorRole != "admin" && actorRole != "member") {
			actorAllowed = false
		}
	} else {
		actorAllowed = false
	}
	if !actorAllowed {
		summary.Failed = len(uniqueIDs)
		w.finishJobWithSummary(ctx, jobID, "failed", 100, summary, "permission_denied")
		return nil
	}

	for i, rawID := range uniqueIDs {
		resID, err := uuid.Parse(rawID)
		if err != nil {
			summary.Failed++
			w.updateJobProgress(ctx, jobID, i+1, len(uniqueIDs))
			continue
		}

		outcome, err := w.applyOne(ctx, wsID, resID, actorPtr, actorRole, action, reqID)
		if err != nil {
			summary.Failed++
			if w.Logger != nil {
				w.Logger.Warn("批量操作单项失败",
					slog.String("job_id", jobID.String()),
					slog.String("resource_id", resID.String()),
					slog.String("action", action),
					slog.String("error", err.Error()),
				)
			}
		} else if outcome == "succeeded" {
			summary.Succeeded++
			wakeIDs = append(wakeIDs, resID.String())
		} else {
			summary.Skipped++
		}
		w.updateJobProgress(ctx, jobID, i+1, len(uniqueIDs))
	}

	if w.Redis != nil {
		for _, rid := range wakeIDs {
			_ = w.Redis.Publish(ctx, resources.EdgeWakeupChannel, rid).Err()
		}
	}

	finalState := "succeeded"
	errCode := ""
	if summary.Total > 0 && summary.Succeeded == 0 && summary.Failed == summary.Total {
		finalState = "failed"
		errCode = "all_items_failed"
	}

	// 记录空间级批量审计
	_, _ = audit.Record(ctx, w.Pool, audit.Entry{
		WorkspaceID: &wsID,
		ActorKind:   "user",
		ActorID:     actorPtr,
		Event:       "resource.batch_" + action,
		ObjectKind:  "job",
		ObjectID:    &jobID,
		RequestID:   reqID,
		Facts: map[string]any{
			"total":     summary.Total,
			"succeeded": summary.Succeeded,
			"skipped":   summary.Skipped,
			"failed":    summary.Failed,
		},
	})

	w.finishJobWithSummary(ctx, jobID, finalState, 100, summary, errCode)
	return nil
}

func (w *BatchWorker) applyOne(ctx context.Context, wsID, resID uuid.UUID, actorPtr *uuid.UUID, role, action, reqID string) (string, error) {
	outcome := "skipped"
	err := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(ctx, pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
			Resources:  []uuid.UUID{resID},
		}); err != nil {
			return err
		}

		var wsState string
		if err := pgtx.QueryRow(ctx, `SELECT state FROM workspaces WHERE id = $1`, wsID).Scan(&wsState); err != nil {
			return err
		}
		if wsState != "active" {
			return errors.New("workspace_unavailable")
		}

		var curKind, curState, curReview string
		var curPolicyVer int64
		var createdBy uuid.UUID
		err := pgtx.QueryRow(ctx, `
			SELECT kind, state, review, policy_version, created_by
			FROM resources
			WHERE id = $1 AND workspace_id = $2
		`, resID, wsID).Scan(&curKind, &curState, &curReview, &curPolicyVer, &createdBy)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				outcome = "skipped"
				return nil
			}
			return err
		}
		if role == "member" && (actorPtr == nil || createdBy != *actorPtr) {
			return errors.New("permission_denied")
		}

		var newState string
		var effect string
		var revokeGrants bool
		var setDeleted bool

		switch action {
		case "pause":
			if curState == "deleted" || curState == "paused" {
				outcome = "skipped"
				return nil
			}
			newState = "paused"
			effect = "invalidate"
			revokeGrants = true
		case "resume":
			if curState == "deleted" || curState == "active" || curReview != "approved" {
				outcome = "skipped"
				return nil
			}
			newState = "active"
			effect = "upsert"
		case "delete":
			if curState == "deleted" {
				outcome = "skipped"
				return nil
			}
			newState = "deleted"
			effect = "invalidate"
			revokeGrants = true
			setDeleted = true
		default:
			return errors.New("unsupported_action")
		}

		newPolicyVer := curPolicyVer + 1
		if setDeleted {
			_, err = pgtx.Exec(ctx, `
				UPDATE resources
				SET state = 'deleted', deleted_at = now(), policy_version = $3, updated_at = now()
				WHERE id = $1 AND workspace_id = $2
			`, resID, wsID, newPolicyVer)
		} else {
			_, err = pgtx.Exec(ctx, `
				UPDATE resources
				SET state = $3, policy_version = $4, updated_at = now()
				WHERE id = $1 AND workspace_id = $2
			`, resID, wsID, newState, newPolicyVer)
		}
		if err != nil {
			return err
		}

		if revokeGrants {
			if _, err := pgtx.Exec(ctx, `
				UPDATE access_grants
				SET revoked_at = now()
				WHERE resource_id = $1 AND revoked_at IS NULL
			`, resID); err != nil {
				return err
			}
		}

		if _, err := pgtx.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, $3)
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, resID, newPolicyVer, effect); err != nil {
			return err
		}

		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "user",
			ActorID:     actorPtr,
			Event:       "resource." + action,
			ObjectKind:  "resource",
			ObjectID:    &resID,
			RequestID:   reqID,
			Facts: map[string]any{
				"from_state":     curState,
				"to_state":       newState,
				"policy_version": newPolicyVer,
			},
		})
		whEvent := webhooks.EventResourceUpdated
		whKey := webhooks.ResourceUpdatedPolicyKey(resID, newPolicyVer)
		if action == "delete" {
			whEvent = webhooks.EventResourceDeleted
			whKey = webhooks.ResourceDeletedKey(resID, newPolicyVer)
		}
		if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, whEvent, whKey, map[string]any{
			"event":          whEvent,
			"workspace_id":   wsID.String(),
			"resource_id":    resID.String(),
			"resource_type":  curKind,
			"status":         newState,
			"review":         curReview,
			"policy_version": newPolicyVer,
		}); err != nil {
			return err
		}
		outcome = "succeeded"
		return nil
	})
	return outcome, err
}

func (w *BatchWorker) updateJobProgress(ctx context.Context, jobID uuid.UUID, done, total int) {
	if total <= 0 {
		return
	}
	progress := done * 100 / total
	if progress > 99 && done < total {
		progress = 99
	}
	_, _ = w.Pool.Exec(ctx, `
		UPDATE jobs SET progress = $2, updated_at = now() WHERE id = $1
	`, jobID, progress)
}

func (w *BatchWorker) failJob(ctx context.Context, jobID uuid.UUID, errCode string) {
	_, _ = w.Pool.Exec(ctx, `
		UPDATE jobs SET state = 'failed', error_code = $2, updated_at = now() WHERE id = $1
	`, jobID, errCode)
}

func (w *BatchWorker) finishJobWithSummary(ctx context.Context, jobID uuid.UUID, state string, progress int, summary BatchSummary, errCode string) {
	b, _ := json.Marshal(summary)
	var ec any
	if errCode != "" {
		ec = errCode
	}
	_, _ = w.Pool.Exec(ctx, `
		UPDATE jobs
		SET state = $2, progress = $3, result_key = $4, error_code = $5, updated_at = now()
		WHERE id = $1
	`, jobID, state, progress, string(b), ec)
}
