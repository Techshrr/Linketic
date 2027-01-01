package privacy

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
)

const freePlanID = "00000000-0000-4000-8000-000000000051"

// ErrCloseRequestNotFound 表示未找到对应的注销申请记录。
var ErrCloseRequestNotFound = errors.New("privacy_close_request_not_found")

// CloseOptions 描述统一关户执行参数。
type CloseOptions struct {
	RequestID    uuid.UUID
	RequireDue   bool
	AllowOnHold  bool
	ActorKind    string // system | staff
	ActorID      *uuid.UUID
	RequestIDStr string
	ActionURL    string
}

// CloseAssetsResult 记录个人空间关停与边缘失效 ID 集合（事务提交后用于 Redis 唤醒）。
type CloseAssetsResult struct {
	PersonalWorkspaceID *uuid.UUID
	ClosedWorkspace     bool
	WakeResourceIDs     []uuid.UUID
	WakeDomainIDs       []uuid.UUID
}

// CloseResult 表示统一关户事务结果。
type CloseResult struct {
	Completed     bool
	AlreadyClosed bool
	Cancelled     bool
	Rejected      bool
	OnHold        bool
	Blocked       bool
	Blockers      []string
	NotDue        bool
	State         string
	DueAt         *time.Time
	UserID        uuid.UUID
	JobID         *uuid.UUID
	Assets        CloseAssetsResult
}

// Queryer 抽象单行查询能力（*pgxpool.Pool 与 pgx.Tx 均满足）。
type Queryer interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// CheckCloseBlockers 检查账号注销前的全部业务阻断条件：
// 1. active_team_owner：仍是活跃非个人团队 Owner
// 2. active_subscription：个人空间存在未到期有效订阅
// 3. active_entitlement：个人空间存在未到期付费权益
// 4. open_invoice：个人空间存在未结/争议/逾期账单
// 5. pending_appeal_or_report：存在未决申诉或个人空间资源未决举报
func CheckCloseBlockers(ctx context.Context, q Queryer, userID uuid.UUID) ([]string, error) {
	var blockers []string

	// (a) 活跃、封禁或只读状态团队 Owner 严禁注销（已通过关闭校验进入 closing 或已 closed 的团队除外）
	var cnt int
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.user_id = $1 AND m.role = 'owner' AND w.personal_for IS NULL AND w.state NOT IN ('closing', 'closed')
	`, userID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "active_team_owner")
	}

	// (b) 个人空间有效订阅
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM subscriptions s
		JOIN workspaces w ON w.id = s.workspace_id
		WHERE w.personal_for = $1
		  AND s.status IN ('active','trialing','past_due')
		  AND s.period_end > now()
	`, userID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "active_subscription")
	}

	// (c) 个人空间未到期付费权益
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM entitlements e
		JOIN workspaces w ON w.id = e.workspace_id
		WHERE w.personal_for = $1
		  AND (e.ends_at IS NULL OR e.ends_at > now())
		  AND COALESCE(e.benefits->>'status','') NOT IN ('expired','refunded')
		  AND COALESCE(e.benefits->>'plan_id','') NOT IN ('', $2)
	`, userID, freePlanID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "active_entitlement")
	}

	// (d) 个人空间未结/争议/逾期账单（兼容 WHMCS 实际状态 unpaid/overdue 与历史 open/disputed/past_due）
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM invoices i
		JOIN workspaces w ON w.id = i.workspace_id
		WHERE w.personal_for = $1
		  AND i.status IN ('unpaid','overdue','open','disputed','past_due')
	`, userID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "open_invoice")
	}

	// (e) 未决申诉或个人空间资源未决举报
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM appeals WHERE user_id = $1 AND state IN ('received','pending','needs_info')
	`, userID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "pending_appeal")
	}
	if err := q.QueryRow(ctx, `
		SELECT COUNT(*) FROM reports rp
		JOIN resources r ON r.id = rp.resource_id
		JOIN workspaces w ON w.id = r.workspace_id
		WHERE w.personal_for = $1
		  AND rp.state IN ('received','triaged','investigating','needs_info','open','in_review','pending')
	`, userID).Scan(&cnt); err != nil {
		return nil, err
	}
	if cnt > 0 {
		blockers = append(blockers, "pending_report")
	}

	return blockers, nil
}

// ClosePersonalWorkspaceAndAssets 在事务内仅关停用户个人空间（绝不物理删除存量资产，团队空间保持不变）：
// 吊销会话、个人创建密钥、个人空间密钥与待接受邀请；递增资源 policy_version 与域名 version 并写 edge_changes。
func ClosePersonalWorkspaceAndAssets(ctx context.Context, pgtx pgx.Tx, userID uuid.UUID) (CloseAssetsResult, error) {
	var res CloseAssetsResult

	if _, err := pgtx.Exec(ctx, `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, userID); err != nil {
		return res, err
	}
	if _, err := pgtx.Exec(ctx, `UPDATE api_keys SET revoked_at = now() WHERE created_by = $1 AND revoked_at IS NULL`, userID); err != nil {
		return res, err
	}
	// 移除该用户在其他非个人空间的成员关系（前面已校验不担任任何非 closed 团队 Owner）
	if _, err := pgtx.Exec(ctx, `
		DELETE FROM members m
		USING workspaces w
		WHERE m.workspace_id = w.id
		  AND m.user_id = $1
		  AND w.personal_for IS NULL
	`, userID); err != nil {
		return res, err
	}

	var personalWSID uuid.UUID
	err := pgtx.QueryRow(ctx, `SELECT id FROM workspaces WHERE personal_for = $1 FOR UPDATE`, userID).Scan(&personalWSID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return res, nil
		}
		return res, err
	}
	res.PersonalWorkspaceID = &personalWSID

	var otherOwners int
	if err := pgtx.QueryRow(ctx, `
		SELECT COUNT(*) FROM members
		WHERE workspace_id = $1 AND role = 'owner' AND user_id <> $2
	`, personalWSID, userID).Scan(&otherOwners); err != nil {
		return res, err
	}
	if otherOwners > 0 {
		return res, nil
	}

	if _, err := pgtx.Exec(ctx, `UPDATE workspaces SET state = 'closed' WHERE id = $1`, personalWSID); err != nil {
		return res, err
	}
	res.ClosedWorkspace = true
	if _, err := pgtx.Exec(ctx, `UPDATE api_keys SET revoked_at = now() WHERE workspace_id = $1 AND revoked_at IS NULL`, personalWSID); err != nil {
		return res, err
	}
	if _, err := pgtx.Exec(ctx, `
		UPDATE invitations SET revoked_at = now()
		WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
	`, personalWSID); err != nil {
		return res, err
	}

	// 失效个人空间下全部未删除资源（绝不物理删除）
	rRows, err := pgtx.Query(ctx, `
		SELECT id, policy_version FROM resources
		WHERE workspace_id = $1 AND deleted_at IS NULL
		FOR UPDATE
	`, personalWSID)
	if err != nil {
		return res, err
	}
	type verItem struct {
		id  uuid.UUID
		ver int64
	}
	var resList []verItem
	for rRows.Next() {
		var it verItem
		if sErr := rRows.Scan(&it.id, &it.ver); sErr != nil {
			rRows.Close()
			return res, sErr
		}
		resList = append(resList, it)
	}
	rRows.Close()
	if err := rRows.Err(); err != nil {
		return res, err
	}
	for _, it := range resList {
		newPV := it.ver + 1
		if _, err := pgtx.Exec(ctx, `UPDATE resources SET policy_version = $2, updated_at = now() WHERE id = $1`, it.id, newPV); err != nil {
			return res, err
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('resource', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, it.id, newPV); err != nil {
			return res, err
		}
		res.WakeResourceIDs = append(res.WakeResourceIDs, it.id)
	}

	// 失效个人空间下全部未释放域名（绝不物理删除）；非平台域同步置 detaching 并入队 domain.detach
	dRows, err := pgtx.Query(ctx, `
		SELECT id, version, state, provider FROM domains
		WHERE workspace_id = $1 AND state <> 'released'
		FOR UPDATE
	`, personalWSID)
	if err != nil {
		return res, err
	}
	type domItem struct {
		id       uuid.UUID
		ver      int64
		state    string
		provider string
	}
	var domList []domItem
	for dRows.Next() {
		var it domItem
		if sErr := dRows.Scan(&it.id, &it.ver, &it.state, &it.provider); sErr != nil {
			dRows.Close()
			return res, sErr
		}
		domList = append(domList, it)
	}
	dRows.Close()
	if err := dRows.Err(); err != nil {
		return res, err
	}
	for _, it := range domList {
		newVer := it.ver + 1
		if it.provider != "platform" && it.state != "detaching" {
			if _, err := pgtx.Exec(ctx, `UPDATE domains SET state = 'detaching', version = $2 WHERE id = $1`, it.id, newVer); err != nil {
				return res, err
			}
			if _, err := outbox.Enqueue(ctx, pgtx, outbox.Event{
				WorkspaceID: &personalWSID,
				Topic:       "domain.detach",
				BusinessKey: "privacy_close_domain_detach:" + it.id.String(),
				Payload: map[string]any{
					"job_id":       "",
					"domain_id":    it.id.String(),
					"workspace_id": personalWSID.String(),
					"actor_id":     userID.String(),
					"request_id":   "privacy_close:" + userID.String(),
				},
			}); err != nil {
				return res, err
			}
		} else {
			if _, err := pgtx.Exec(ctx, `UPDATE domains SET version = $2 WHERE id = $1`, it.id, newVer); err != nil {
				return res, err
			}
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO edge_changes (entity, entity_id, version, effect)
			VALUES ('domain', $1, $2, 'invalidate')
			ON CONFLICT (entity, entity_id, version) DO NOTHING
		`, it.id, newVer); err != nil {
			return res, err
		}
		res.WakeDomainIDs = append(res.WakeDomainIDs, it.id)
	}

	return res, nil
}

// PublishEdgeInvalidations 事务提交后唤醒边缘节点刷新失效资源与域名缓存。
func PublishEdgeInvalidations(ctx context.Context, rdb *goredis.Client, assets CloseAssetsResult) {
	if rdb == nil {
		return
	}
	for _, rid := range assets.WakeResourceIDs {
		_ = rdb.Publish(ctx, resources.EdgeWakeupChannel, rid.String()).Err()
	}
	for _, did := range assets.WakeDomainIDs {
		_ = rdb.Publish(ctx, resources.EdgeWakeupChannel, "domain:"+did.String()).Err()
	}
}

// FinalizeCloseRequest 在单事务内统一处理自动到期与手工完成的账号注销请求。
// 严格遵循：锁 privacy_requests + users -> 核验状态与到期 -> 阻断检查 -> 个人空间关停与边缘失效 -> 规范业务键发 1 封 closed 邮件 -> 提交后 Redis 唤醒。
func FinalizeCloseRequest(ctx context.Context, pool *pgxpool.Pool, rdb *goredis.Client, cip *crypto.Cipher, opts CloseOptions) (CloseResult, error) {
	var out CloseResult
	if opts.RequestID == uuid.Nil {
		return out, ErrCloseRequestNotFound
	}
	actorKind := strings.TrimSpace(opts.ActorKind)
	if actorKind == "" {
		actorKind = "system"
	}
	actionURL := strings.TrimSpace(opts.ActionURL)
	if actionURL == "" {
		actionURL = "http://127.0.0.1:4321/contact"
	}
	reqIDStr := strings.TrimSpace(opts.RequestIDStr)
	if reqIDStr == "" {
		reqIDStr = "account_close:" + opts.RequestID.String()
	}

	err := tx.WithRetry(ctx, pool, 3, func(pgtx pgx.Tx) error {
		out = CloseResult{}
		var kind, prState string
		var userID uuid.UUID
		var jobID *uuid.UUID
		var dueAt *time.Time
		if err := pgtx.QueryRow(ctx, `
			SELECT kind, state, user_id, job_id, due_at
			FROM privacy_requests
			WHERE id = $1
			FOR UPDATE
		`, opts.RequestID).Scan(&kind, &prState, &userID, &jobID, &dueAt); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrCloseRequestNotFound
			}
			return err
		}
		out.UserID = userID
		out.JobID = jobID
		out.State = prState
		out.DueAt = dueAt

		if kind != "close" {
			return ErrCloseRequestNotFound
		}
		switch prState {
		case "completed":
			out.AlreadyClosed = true
			return nil
		case "cancelled":
			out.Cancelled = true
			return nil
		case "rejected":
			out.Rejected = true
			return nil
		case "on_hold":
			if !opts.AllowOnHold {
				out.OnHold = true
				out.Blocked = true
				return nil
			}
		case "pending":
			// 正常进入冷静期与阻断校验
		default:
			return nil
		}
		if opts.RequireDue && dueAt == nil {
			out.NotDue = true
			return nil
		}
		if dueAt != nil && dueAt.After(time.Now().UTC()) {
			out.NotDue = true
			return nil
		}

		var userState string
		if err := pgtx.QueryRow(ctx, `SELECT state FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userState); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrCloseRequestNotFound
			}
			return err
		}
		switch userState {
		case "closed":
			out.AlreadyClosed = true
			return nil
		case "active":
			if _, err := pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'cancelled', finished_at = now() WHERE id = $1 AND state IN ('pending','on_hold')`, opts.RequestID); err != nil {
				return err
			}
			if jobID != nil {
				_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'cancelled', updated_at = now() WHERE id = $1 AND state NOT IN ('succeeded','cancelled')`, *jobID)
			}
			out.Cancelled = true
			out.State = "cancelled"
			return nil
		case "closing":
			// 继续执行阻断校验与关户
		default:
			if _, err := pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'on_hold', finished_at = NULL WHERE id = $1 AND state IN ('pending','on_hold')`, opts.RequestID); err != nil {
				return err
			}
			if jobID != nil {
				_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'failed', error_code = $2, updated_at = now() WHERE id = $1`, *jobID, "user_state_"+userState)
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				ActorKind:  actorKind,
				ActorID:    opts.ActorID,
				Event:      "privacy.account_close_blocked",
				ObjectKind: "user",
				ObjectID:   &userID,
				RequestID:  reqIDStr,
				Facts: map[string]any{
					"privacy_request_id": opts.RequestID.String(),
					"blockers":           []string{"user_state_" + userState},
				},
			})
			out.OnHold = true
			out.Blocked = true
			out.State = "on_hold"
			out.Blockers = []string{"user_state_" + userState}
			return nil
		}

		blockers, err := CheckCloseBlockers(ctx, pgtx, userID)
		if err != nil {
			return err
		}
		if len(blockers) > 0 {
			if _, err := pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'on_hold', finished_at = NULL WHERE id = $1 AND state IN ('pending','on_hold')`, opts.RequestID); err != nil {
				return err
			}
			if jobID != nil {
				_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'failed', error_code = $2, updated_at = now() WHERE id = $1`, *jobID, strings.Join(blockers, ","))
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				ActorKind:  actorKind,
				ActorID:    opts.ActorID,
				Event:      "privacy.account_close_blocked",
				ObjectKind: "user",
				ObjectID:   &userID,
				RequestID:  reqIDStr,
				Facts: map[string]any{
					"privacy_request_id": opts.RequestID.String(),
					"blockers":           blockers,
				},
			})
			out.OnHold = true
			out.Blocked = true
			out.State = "on_hold"
			out.Blockers = blockers
			return nil
		}

		tag, err := pgtx.Exec(ctx, `
			UPDATE privacy_requests
			SET state = 'completed', finished_at = now()
			WHERE id = $1 AND state IN ('pending','on_hold')
		`, opts.RequestID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			out.AlreadyClosed = true
			out.State = "completed"
			return nil
		}
		if jobID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'succeeded', progress = 100, error_code = NULL, updated_at = now() WHERE id = $1`, *jobID)
		}
		uTag, err := pgtx.Exec(ctx, `
			UPDATE users
			SET state = 'closed', closed_at = COALESCE(closed_at, now()), auth_epoch = auth_epoch + 1
			WHERE id = $1 AND state = 'closing'
		`, userID)
		if err != nil {
			return err
		}
		if uTag.RowsAffected() == 0 {
			out.AlreadyClosed = true
			out.State = "completed"
			return nil
		}

		assets, err := ClosePersonalWorkspaceAndAssets(ctx, pgtx, userID)
		if err != nil {
			return err
		}
		out.Assets = assets

		nowStr := time.Now().UTC().Format("2006-01-02 15:04 UTC")
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			ActorKind:  actorKind,
			ActorID:    opts.ActorID,
			Event:      "privacy.account_closed",
			ObjectKind: "user",
			ObjectID:   &userID,
			RequestID:  reqIDStr,
			Facts: map[string]any{
				"privacy_request_id": opts.RequestID.String(),
				"closed_at":          nowStr,
				"closed_workspace":   assets.ClosedWorkspace,
				"invalidated_res":    len(assets.WakeResourceIDs),
				"invalidated_dom":    len(assets.WakeDomainIDs),
			},
		})
		if cip != nil {
			if _, mErr := messaging.EnqueueUserMail(ctx, pgtx, cip, userID, messaging.MailRequest{
				TemplateKey: "closed",
				BusinessKey: "account_closed:" + userID.String(),
				ActionURL:   actionURL,
				Vars:        map[string]string{"time": nowStr},
			}); mErr != nil {
				return mErr
			}
		}
		out.Completed = true
		out.State = "completed"
		return nil
	})
	if err != nil {
		return out, err
	}
	if out.Completed {
		PublishEdgeInvalidations(ctx, rdb, out.Assets)
	}
	return out, nil
}
