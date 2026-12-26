package moderation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
)

// DomainVerifyPayload 对应 outbox 中 topic="domain.verify" 的载荷结构。
type DomainVerifyPayload struct {
	DomainID        string `json:"domain_id"`
	WorkspaceID     string `json:"workspace_id"`
	Hostname        string `json:"hostname"`
	OwnershipRecord string `json:"ownership_record"`
	TargetCNAME     string `json:"target_cname"`
	ActorID         string `json:"actor_id"`
}

// DomainDetachPayload 对应 outbox 中 topic="domain.detach" 的载荷结构。
type DomainDetachPayload struct {
	JobID       string `json:"job_id"`
	DomainID    string `json:"domain_id"`
	WorkspaceID string `json:"workspace_id"`
	ActorID     string `json:"actor_id"`
	RequestID   string `json:"request_id"`
}

// DomainWorker 处理自定义域名验证/签发（domain.verify）与异步解绑释放（domain.detach）。
type DomainWorker struct {
	Pool     *pgxpool.Pool
	Redis    *goredis.Client
	Provider domainadapter.Provider
	Logger   *slog.Logger
}

// HandleVerify 处理单条 domain.verify 事件。
func (w *DomainWorker) HandleVerify(ctx context.Context, rec outbox.Record) error {
	var p DomainVerifyPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_domain_verify_payload: %w", err)
	}
	domID, err := uuid.Parse(p.DomainID)
	if err != nil {
		return errors.New("invalid_domain_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		return errors.New("invalid_workspace_id")
	}
	var actorPtr *uuid.UUID
	if p.ActorID != "" {
		if aid, err := uuid.Parse(p.ActorID); err == nil {
			actorPtr = &aid
		}
	}

	// 读取当前域名状态与历史失败次数（用于确定性重试场景 retry.*）
	var curState, curHost string
	var curOwnership *string
	err = w.Pool.QueryRow(ctx, `
		SELECT state, hostname, ownership_record
		FROM domains
		WHERE id = $1 AND workspace_id = $2
	`, domID, wsID).Scan(&curState, &curHost, &curOwnership)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	if curState == "released" || curState == "detaching" || curState == "suspended" {
		return nil
	}

	var priorFailures int
	_ = w.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM domain_checks
		WHERE domain_id = $1 AND result = 'failed'
	`, domID).Scan(&priorFailures)

	hostname := strings.ToLower(strings.TrimSpace(p.Hostname))
	if hostname == "" {
		hostname = curHost
	}
	ownership := strings.TrimSpace(p.OwnershipRecord)
	if ownership == "" && curOwnership != nil {
		ownership = *curOwnership
	}

	// 事务外调用外部/模拟域名适配器
	vCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	res, verifyErr := w.Provider.VerifyAndIssue(vCtx, domainadapter.VerifyRequest{
		DomainID:        domID.String(),
		Hostname:        hostname,
		OwnershipRecord: ownership,
		TargetCNAME:     p.TargetCNAME,
		Attempt:         priorFailures,
	})
	if verifyErr != nil && res.State == "" {
		res = domainadapter.VerifyResult{
			State:      "failed",
			ReasonCode: "provider_error",
			Message:    "域名验证服务暂时不可用，请稍后重试",
			Retryable:  true,
		}
	}

	var shouldWake bool
	txErr := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(ctx, pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
			Domains:    []uuid.UUID{domID},
		}); err != nil {
			return err
		}

		var lockedState string
		var lockedVer int64
		err := pgtx.QueryRow(ctx, `
			SELECT state, version FROM domains WHERE id = $1 AND workspace_id = $2
		`, domID, wsID).Scan(&lockedState, &lockedVer)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		if lockedState == "released" || lockedState == "detaching" || lockedState == "suspended" {
			return nil
		}

		// 记录阶段检查轨迹（pending -> verified -> issuing -> active/failed）
		if res.OwnershipOK && res.RoutingOK && lockedState == "pending" {
			d, _ := json.Marshal(map[string]any{
				"message":      "DNS 所有权与路由校验通过",
				"ownership_ok": true,
				"routing_ok":   true,
				"provider":     w.Provider.Mode(),
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO domain_checks (id, domain_id, kind, result, details)
				VALUES ($1, $2, 'dns_ownership', 'verified', $3)
			`, id.NewV7(), domID, d)
		}

		newState := "failed"
		effect := "invalidate"
		auditEvent := "domain.verify_failed"
		switch res.State {
		case "active":
			newState = "active"
			effect = "upsert"
			auditEvent = "domain.verified"
		case "issuing":
			newState = "issuing"
			effect = "invalidate"
			auditEvent = "domain.issuing"
		case "verified":
			newState = "verified"
			effect = "invalidate"
			auditEvent = "domain.verified"
		}

		details := map[string]any{
			"reason_code":  res.ReasonCode,
			"message":      res.Message,
			"ownership_ok": res.OwnershipOK,
			"routing_ok":   res.RoutingOK,
			"dcv_ok":       res.DCVOK,
			"retryable":    res.Retryable,
			"provider":     w.Provider.Mode(),
		}
		if newState != "active" && strings.TrimSpace(res.Message) != "" {
			details["reason"] = strings.TrimSpace(res.Message)
		}
		for k, v := range res.Details {
			details[k] = v
		}
		detailsJSON, _ := json.Marshal(details)

		if _, err := pgtx.Exec(ctx, `
			INSERT INTO domain_checks (id, domain_id, kind, result, details)
			VALUES ($1, $2, 'verify', $3, $4)
		`, id.NewV7(), domID, newState, detailsJSON); err != nil {
			return err
		}

		newVer := lockedVer + 1
		switch newState {
		case "active":
			if _, err := pgtx.Exec(ctx, `
				UPDATE domains
				SET state = 'active',
				    provider_ref = $3,
				    verified_at = COALESCE(verified_at, now()),
				    valid_until = $4,
				    version = $5
				WHERE id = $1 AND workspace_id = $2
			`, domID, wsID, res.ProviderRef, res.ValidUntil, newVer); err != nil {
				return err
			}
		case "issuing":
			if _, err := pgtx.Exec(ctx, `
				UPDATE domains
				SET state = 'issuing',
				    provider_ref = COALESCE(NULLIF($3, ''), provider_ref),
				    verified_at = COALESCE(verified_at, now()),
				    version = $4
				WHERE id = $1 AND workspace_id = $2
			`, domID, wsID, res.ProviderRef, newVer); err != nil {
				return err
			}
		case "verified":
			if _, err := pgtx.Exec(ctx, `
				UPDATE domains
				SET state = 'verified',
				    provider_ref = COALESCE(NULLIF($3, ''), provider_ref),
				    verified_at = COALESCE(verified_at, now()),
				    version = $4
				WHERE id = $1 AND workspace_id = $2
			`, domID, wsID, res.ProviderRef, newVer); err != nil {
				return err
			}
		default:
			if _, err := pgtx.Exec(ctx, `
				UPDATE domains
				SET state = 'failed',
				    version = $3
				WHERE id = $1 AND workspace_id = $2
			`, domID, wsID, newVer); err != nil {
				return err
			}
		}

		if _, err := pgtx.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, $2, $3)
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, domID, newVer, effect); err != nil {
			return err
		}
		shouldWake = true

		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "system",
			ActorID:     actorPtr,
			Event:       auditEvent,
			ObjectKind:  "domain",
			ObjectID:    &domID,
			RequestID:   rec.BusinessKey,
			Facts: map[string]any{
				"hostname":    hostname,
				"from_state":  lockedState,
				"to_state":    newState,
				"reason_code": res.ReasonCode,
				"version":     newVer,
			},
		})
		return nil
	})
	if txErr != nil {
		return txErr
	}

	if shouldWake && w.Redis != nil {
		_ = w.Redis.Publish(ctx, resources.EdgeWakeupChannel, "domain:"+domID.String()).Err()
	}
	if w.Logger != nil {
		w.Logger.Info("域名验证任务完成",
			slog.String("domain_id", domID.String()),
			slog.String("hostname", hostname),
			slog.String("result", res.State),
			slog.String("reason_code", res.ReasonCode),
		)
	}
	return nil
}

// HandleDetach 处理单条 domain.detach 事件：墓碑化全部关联地址、撤销授权、置 released 并清边缘缓存。
func (w *DomainWorker) HandleDetach(ctx context.Context, rec outbox.Record) error {
	var p DomainDetachPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_domain_detach_payload: %w", err)
	}
	domID, err := uuid.Parse(p.DomainID)
	if err != nil {
		return errors.New("invalid_domain_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		return errors.New("invalid_workspace_id")
	}
	var jobID uuid.UUID
	hasJob := false
	if parsed, err := uuid.Parse(p.JobID); err == nil {
		jobID = parsed
		hasJob = true
	}
	var actorPtr *uuid.UUID
	if p.ActorID != "" {
		if aid, err := uuid.Parse(p.ActorID); err == nil {
			actorPtr = &aid
		}
	}
	reqID := strings.TrimSpace(p.RequestID)
	if reqID == "" {
		reqID = rec.BusinessKey
	}

	if hasJob {
		_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET state = 'running', progress = 10, updated_at = now() WHERE id = $1`, jobID)
	}

	var curHost, curState string
	var curProviderRef *string
	err = w.Pool.QueryRow(ctx, `
		SELECT hostname, state, provider_ref FROM domains WHERE id = $1 AND workspace_id = $2
	`, domID, wsID).Scan(&curHost, &curState, &curProviderRef)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if hasJob {
				_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET state = 'failed', error_code = 'domain_not_found', updated_at = now() WHERE id = $1`, jobID)
			}
			return nil
		}
		return err
	}

	if curState != "released" {
		ref := ""
		if curProviderRef != nil {
			ref = *curProviderRef
		}
		dCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		dRes, dErr := w.Provider.Detach(dCtx, domainadapter.DetachRequest{
			DomainID:    domID.String(),
			Hostname:    curHost,
			ProviderRef: ref,
		})
		if dErr != nil || !dRes.Released {
			if hasJob {
				_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET error_code = 'provider_detach_failed', updated_at = now() WHERE id = $1`, jobID)
			}
			if dErr != nil {
				return dErr
			}
			return errors.New("provider_detach_failed")
		}
	}

	var tombstonedCount, revokedGrantsCount int64
	var shouldWake bool
	txErr := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		if err := tx.Acquire(ctx, pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
			Domains:    []uuid.UUID{domID},
		}); err != nil {
			return err
		}

		var lockedState string
		var lockedVer int64
		err := pgtx.QueryRow(ctx, `
			SELECT state, version FROM domains WHERE id = $1 AND workspace_id = $2
		`, domID, wsID).Scan(&lockedState, &lockedVer)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		if lockedState == "released" {
			if hasJob {
				_, _ = pgtx.Exec(ctx, `
					UPDATE jobs SET state = 'succeeded', progress = 100, result_key = '{"already_released":true}', updated_at = now()
					WHERE id = $1
				`, jobID)
			}
			return nil
		}

		// 将该域上所有非墓碑地址置为 tombstone（禁止重新分配）
		tag, err := pgtx.Exec(ctx, `
			UPDATE addresses
			SET status = 'tombstone'
			WHERE domain_id = $1 AND status <> 'tombstone'
		`, domID)
		if err != nil {
			return err
		}
		tombstonedCount = tag.RowsAffected()

		// 撤销绑定在该域名地址上的所有活跃短效访问授权
		gtag, err := pgtx.Exec(ctx, `
			UPDATE access_grants
			SET revoked_at = now()
			WHERE revoked_at IS NULL
			  AND resource_id IN (SELECT resource_id FROM addresses WHERE domain_id = $1)
		`, domID)
		if err != nil {
			return err
		}
		revokedGrantsCount = gtag.RowsAffected()

		newVer := lockedVer + 1
		if _, err := pgtx.Exec(ctx, `
			UPDATE domains
			SET state = 'released',
			    provider_ref = NULL,
			    valid_until = NULL,
			    version = $3
			WHERE id = $1 AND workspace_id = $2
		`, domID, wsID, newVer); err != nil {
			return err
		}

		if _, err := pgtx.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, domID, newVer); err != nil {
			return err
		}
		shouldWake = true

		summaryBytes, _ := json.Marshal(map[string]any{
			"tombstoned_addresses": tombstonedCount,
			"revoked_grants":       revokedGrantsCount,
			"domain_version":       newVer,
		})
		_, _ = pgtx.Exec(ctx, `
			INSERT INTO domain_checks (id, domain_id, kind, result, details)
			VALUES ($1, $2, 'detach', 'released', $3)
		`, id.NewV7(), domID, summaryBytes)

		if hasJob {
			_, _ = pgtx.Exec(ctx, `
				UPDATE jobs
				SET state = 'succeeded', progress = 100, result_key = $2, updated_at = now()
				WHERE id = $1
			`, jobID, string(summaryBytes))
		}

		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "user",
			ActorID:     actorPtr,
			Event:       "domain.detached",
			ObjectKind:  "domain",
			ObjectID:    &domID,
			RequestID:   reqID,
			Facts: map[string]any{
				"hostname":             curHost,
				"tombstoned_addresses": tombstonedCount,
				"revoked_grants":       revokedGrantsCount,
				"version":              newVer,
			},
		})
		return nil
	})
	if txErr != nil {
		return txErr
	}

	if shouldWake && w.Redis != nil {
		_ = w.Redis.Publish(ctx, resources.EdgeWakeupChannel, "domain:"+domID.String()).Err()
	}
	if w.Logger != nil {
		w.Logger.Info("域名解绑释放完成",
			slog.String("domain_id", domID.String()),
			slog.String("hostname", curHost),
			slog.Int64("tombstoned_addresses", tombstonedCount),
			slog.Int64("revoked_grants", revokedGrantsCount),
		)
	}
	return nil
}
