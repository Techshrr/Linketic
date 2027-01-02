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

// outboxPayload 为存入 outbox.payload 的最小脱敏事件载体。
type outboxPayload struct {
	Event       string         `json:"event"`
	WorkspaceID string         `json:"workspace_id"`
	OccurredAt  string         `json:"occurred_at"`
	Data        map[string]any `json:"data"`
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
				INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at)
				VALUES ($1, $2, 0, NULL, NULL, $3)
				ON CONFLICT (endpoint_id, event_id) DO NOTHING
			`, eid, eventID, now); err != nil {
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
