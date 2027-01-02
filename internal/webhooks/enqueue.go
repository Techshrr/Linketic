package webhooks

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

// QueryExecer 同时兼容 pgx.Tx 与 *pgxpool.Pool，保证入队可与业务变更严格同事务提交/回滚。
type QueryExecer interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

// replayMeta 保存人工显式重放的最小控制元数据（绝不存密钥或敏感载荷）。
type replayMeta struct {
	IsReplay         bool   `json:"is_replay"`
	OriginalEventID  string `json:"original_event_id"`
	TargetEndpointID string `json:"target_endpoint_id"`
	AttemptID        string `json:"attempt_id"`
	ReplayedBy       string `json:"replayed_by,omitempty"`
	ReplayReason     string `json:"replay_reason,omitempty"`
}

// outboxPayload 为存入 outbox.payload 的最小脱敏事件载体。
type outboxPayload struct {
	Event       string         `json:"event"`
	WorkspaceID string         `json:"workspace_id"`
	OccurredAt  string         `json:"occurred_at"`
	Data        map[string]any `json:"data"`
	Replay      *replayMeta    `json:"replay,omitempty"`
}

// ReplayEnqueueRequest 描述一次人工显式重放请求（复用既有 webhook.dispatch 队列）。
type ReplayEnqueueRequest struct {
	WorkspaceID     uuid.UUID
	EndpointID      uuid.UUID
	OriginalEventID uuid.UUID
	AttemptID       uuid.UUID
	EventName       string
	OccurredAt      string
	Data            map[string]any
	ReplayedBy      uuid.UUID
	ReplayReason    string
}

// EnqueueReplayTx 在调用方事务内将人工显式重放写入既有 webhook.dispatch 队列，
// 并同步预建 deliveries 占位行（replayed_from_event_id 指向原事件，防双击与并发双发）。
func EnqueueReplayTx(ctx context.Context, q QueryExecer, req ReplayEnqueueRequest) (uuid.UUID, error) {
	if q == nil || req.WorkspaceID == uuid.Nil || req.EndpointID == uuid.Nil || req.OriginalEventID == uuid.Nil {
		return uuid.Nil, fmt.Errorf("重放参数不完整")
	}
	ev := strings.TrimSpace(req.EventName)
	if !AllowedEvents[ev] {
		return uuid.Nil, fmt.Errorf("不支持的重放事件：%s", ev)
	}
	attemptID := req.AttemptID
	if attemptID == uuid.Nil {
		attemptID = id.NewV7()
	}
	now := time.Now().UTC()
	cleanData := SanitizeData(req.Data)
	occurredAt := strings.TrimSpace(req.OccurredAt)
	if occurredAt == "" {
		if v, ok := cleanData["occurred_at"].(string); ok && v != "" {
			occurredAt = v
		} else {
			occurredAt = now.Format(time.RFC3339)
		}
	}
	cleanData["occurred_at"] = occurredAt

	reason := strings.TrimSpace(req.ReplayReason)
	if len([]rune(reason)) > 240 {
		reason = string([]rune(reason)[:240])
	}
	var replayedBy string
	if req.ReplayedBy != uuid.Nil {
		replayedBy = req.ReplayedBy.String()
	}
	payload := outboxPayload{
		Event:       ev,
		WorkspaceID: req.WorkspaceID.String(),
		OccurredAt:  occurredAt,
		Data:        cleanData,
		Replay: &replayMeta{
			IsReplay:         true,
			OriginalEventID:  req.OriginalEventID.String(),
			TargetEndpointID: req.EndpointID.String(),
			AttemptID:        attemptID.String(),
			ReplayedBy:       replayedBy,
			ReplayReason:     reason,
		},
	}
	bk := fmt.Sprintf("replay:%s:%s:%s", req.EndpointID.String(), req.OriginalEventID.String(), attemptID.String())
	replayEventID, err := outbox.Enqueue(ctx, q, outbox.Event{
		WorkspaceID: &req.WorkspaceID,
		Topic:       TopicDispatch,
		BusinessKey: bk,
		Payload:     payload,
		AvailableAt: now,
	})
	if err != nil {
		return uuid.Nil, fmt.Errorf("写入重放 outbox 失败: %w", err)
	}
	if _, err := q.Exec(ctx, `
		INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at, last_attempt_id, replayed_from_event_id)
		VALUES ($1, $2, 0, NULL, NULL, NULL, $3, $4)
		ON CONFLICT (endpoint_id, event_id) DO NOTHING
	`, req.EndpointID, replayEventID, attemptID, req.OriginalEventID); err != nil {
		return uuid.Nil, fmt.Errorf("写入重放 delivery 占位失败: %w", err)
	}
	return replayEventID, nil
}

// ResourceCreatedKey 返回 resource.created 的稳定幂等键。
func ResourceCreatedKey(resID uuid.UUID) string {
	return fmt.Sprintf("%s:%s:v1", EventResourceCreated, resID.String())
}

// ResourceUpdatedKey 返回 resource.updated 的稳定幂等键（按资源内容版本）。
func ResourceUpdatedKey(resID uuid.UUID, version int64) string {
	return fmt.Sprintf("%s:%s:v%d", EventResourceUpdated, resID.String(), version)
}

// ResourceUpdatedPolicyKey 返回 resource.updated 的稳定幂等键（按策略版本，覆盖 pause/resume/审核/申诉）。
func ResourceUpdatedPolicyKey(resID uuid.UUID, policyVersion int64) string {
	return fmt.Sprintf("%s:%s:pv%d", EventResourceUpdated, resID.String(), policyVersion)
}

// ResourceDeletedKey 返回 resource.deleted 的稳定幂等键。
func ResourceDeletedKey(resID uuid.UUID, policyVersion int64) string {
	return fmt.Sprintf("%s:%s:v%d", EventResourceDeleted, resID.String(), policyVersion)
}

// DomainVerifiedKey 返回 domain.verified 的稳定幂等键。
func DomainVerifiedKey(domID uuid.UUID, version int64) string {
	return fmt.Sprintf("%s:%s:v%d", EventDomainVerified, domID.String(), version)
}

// DomainActiveKey 返回 domain.active 的稳定幂等键。
func DomainActiveKey(domID uuid.UUID, version int64) string {
	return fmt.Sprintf("%s:%s:v%d", EventDomainActive, domID.String(), version)
}

// FileScannedKey 返回 file.scanned 的稳定幂等键。
func FileScannedKey(fileID uuid.UUID) string {
	return fmt.Sprintf("%s:%s", EventFileScanned, fileID.String())
}

// FileRejectedKey 返回 file.rejected 的稳定幂等键。
func FileRejectedKey(fileID uuid.UUID) string {
	return fmt.Sprintf("%s:%s", EventFileRejected, fileID.String())
}

// EnqueueEvent 将 Webhook 事件与业务变更同事务幂等写入 outbox。
// 若空间内无匹配活跃端点则直接返回 nil（零队列放大）。
// 若 enabled=false，直接写入已终结的 outbox 与 deliveries 记录，保证控制台可见「未外发」状态且绝不积压历史事件。
func EnqueueEvent(ctx context.Context, q QueryExecer, enabled bool, wsID uuid.UUID, eventName, businessKey string, data map[string]any) error {
	if q == nil || wsID == uuid.Nil {
		return nil
	}
	ev := strings.TrimSpace(eventName)
	bk := strings.TrimSpace(businessKey)
	if !AllowedEvents[ev] || bk == "" {
		return nil
	}

	// 先查匹配该事件的活跃端点（读完立即关闭 rows，兼容同事务后续 Exec）。
	rows, err := q.Query(ctx, `
		SELECT id
		FROM webhook_endpoints
		WHERE workspace_id = $1 AND active = true AND $2 = ANY(events)
		ORDER BY id
	`, wsID, ev)
	if err != nil {
		return fmt.Errorf("查询匹配 Webhook 端点失败: %w", err)
	}
	var endpointIDs []uuid.UUID
	for rows.Next() {
		var eid uuid.UUID
		if scanErr := rows.Scan(&eid); scanErr != nil {
			rows.Close()
			return fmt.Errorf("读取匹配 Webhook 端点失败: %w", scanErr)
		}
		endpointIDs = append(endpointIDs, eid)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	if len(endpointIDs) == 0 {
		return nil
	}

	now := time.Now().UTC()
	cleanData := SanitizeData(data)
	occurredAt := now.Format(time.RFC3339)
	if v, ok := cleanData["occurred_at"].(string); ok && v != "" {
		occurredAt = v
	} else {
		cleanData["occurred_at"] = occurredAt
	}
	payload := outboxPayload{
		Event:       ev,
		WorkspaceID: wsID.String(),
		OccurredAt:  occurredAt,
		Data:        cleanData,
	}

	if !enabled {
		payloadBytes, err := json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("序列化 Webhook 终结事件载荷失败: %w", err)
		}
		eventID := id.NewV7()
		tag, err := q.Exec(ctx, `
			INSERT INTO outbox (id, workspace_id, topic, business_key, payload, available_at, finished_at, last_error_code)
			VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
			ON CONFLICT (topic, business_key) DO NOTHING
		`, eventID, wsID, TopicDispatch, bk, payloadBytes, now, ErrDisabled.Error())
		if err != nil {
			return fmt.Errorf("写入终结 Webhook 事件失败: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		for _, eid := range endpointIDs {
			if _, err := q.Exec(ctx, `
				INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at, last_error_code, suppressed_reason)
				VALUES ($1, $2, 0, NULL, NULL, $3, $4, $4)
				ON CONFLICT (endpoint_id, event_id) DO NOTHING
			`, eid, eventID, now, ErrDisabled.Error()); err != nil {
				return fmt.Errorf("写入终结 Webhook 投递摘要失败: %w", err)
			}
		}
		return nil
	}

	_, err = outbox.Enqueue(ctx, q, outbox.Event{
		WorkspaceID: &wsID,
		Topic:       TopicDispatch,
		BusinessKey: bk,
		Payload:     payload,
		AvailableAt: now,
	})
	return err
}
