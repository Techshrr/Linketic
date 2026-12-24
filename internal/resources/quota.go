package resources

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

var errQuotaExceeded = errors.New("quota_exceeded")

// ensureAndLockCreationBucket 初始化并按固定锁序锁定当月 creations 用量桶（调用前已锁 workspace 与 domain）。
func ensureAndLockCreationBucket(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, periodKey string) error {
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
		VALUES ($1, 'creations', $2, 0, 0)
		ON CONFLICT (workspace_id, metric, period_key) DO NOTHING
	`, wid, periodKey); err != nil {
		return err
	}
	return tx.Acquire(ctx, pgtx, tx.LockSet{
		UsageBuckets: []tx.UsageBucketKey{
			{WorkspaceID: wid, Metric: "creations", PeriodKey: periodKey},
		},
	})
}

// reserveOrConsumeCreationQuota 在 usage_buckets 行锁下原子校验 used + reserved + 1 <= limit，
// 写入 usage_ledger，并在达到 80% / 100% 时幂等触发站内通知与 mail.send 提醒（AT-058）。
// 调用方须已持有 workspace -> domain -> usage_bucket 锁序（或直接使用本函数的 ensureBucket）。
func (s *Service) reserveOrConsumeCreationQuota(
	ctx context.Context,
	pgtx pgx.Tx,
	wid, resID uuid.UUID,
	periodKey string,
	settleImmediate bool,
) error {
	var limitsBytes []byte
	var wsName string
	if err := pgtx.QueryRow(ctx, `
		SELECT w.name, p.limits
		FROM workspaces w
		JOIN plan_versions p ON p.id = w.plan_id
		WHERE w.id = $1
	`, wid).Scan(&wsName, &limitsBytes); err != nil {
		return err
	}
	var limits struct {
		Creations *int64 `json:"creations"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)

	var used, reserved int64
	if err := pgtx.QueryRow(ctx, `
		SELECT used, reserved FROM usage_buckets
		WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
	`, wid, periodKey).Scan(&used, &reserved); err != nil {
		return err
	}

	if limits.Creations != nil && used+reserved+1 > *limits.Creations {
		return errQuotaExceeded
	}

	var delta, reservedDelta int64
	var eventKey string
	if settleImmediate {
		delta = 1
		eventKey = "create:" + resID.String()
		if _, err := pgtx.Exec(ctx, `
			UPDATE usage_buckets SET used = used + 1
			WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
		`, wid, periodKey); err != nil {
			return err
		}
	} else {
		reservedDelta = 1
		eventKey = "reserve:" + resID.String()
		if _, err := pgtx.Exec(ctx, `
			UPDATE usage_buckets SET reserved = reserved + 1
			WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
		`, wid, periodKey); err != nil {
			return err
		}
	}

	if _, err := pgtx.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'creations', $3, $4, $5, $6)
	`, id.NewV7(), wid, periodKey, eventKey, delta, reservedDelta); err != nil {
		return err
	}

	// AT-058：达 80% 与 100% 时按指标+周期幂等提醒空间所有者（站内通知 + mail.send）
	if limits.Creations != nil && *limits.Creations > 0 {
		newTotal := used + reserved + 1
		prevTotal := used + reserved
		limit := *limits.Creations
		for _, threshold := range []int64{80, 100} {
			hitNow := newTotal*100 >= limit*threshold
			hitPrev := prevTotal*100 >= limit*threshold
			if hitNow && !hitPrev {
				if err := s.emitQuotaAlert(ctx, pgtx, wid, wsName, "creations", periodKey, threshold); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (s *Service) emitQuotaAlert(ctx context.Context, pgtx pgx.Tx, wid uuid.UUID, wsName, metric, periodKey string, threshold int64) error {
	pctLabel := fmt.Sprintf("%d%%", threshold)
	bizKey := fmt.Sprintf("quota:%s:%s:%s:%d", wid.String(), metric, periodKey, threshold)

	var ownerID uuid.UUID
	var ownerEmail, emailKey string
	err := pgtx.QueryRow(ctx, `
		SELECT m.user_id, ue.address, ue.email_key
		FROM members m
		JOIN user_emails ue ON ue.user_id = m.user_id AND ue.is_primary = true
		WHERE m.workspace_id = $1 AND m.role = 'owner'
		LIMIT 1
	`, wid).Scan(&ownerID, &ownerEmail, &emailKey)
	if err != nil {
		// 空间若无已验证主邮箱所有者则跳过发信，不阻断主事务
		return nil
	}

	// 幂等检查：相同业务键的站内通知若已存在则不重复写入
	var exists bool
	_ = pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM notifications
			WHERE user_id = $1 AND template_key = 'quota'
			  AND params->>'dedupe_key' = $2
		)
	`, ownerID, bizKey).Scan(&exists)
	if !exists {
		paramsBytes, _ := json.Marshal(map[string]any{
			"metric":     "本月创建量",
			"percent":    pctLabel,
			"space":      wsName,
			"period_key": periodKey,
			"dedupe_key": bizKey,
		})
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO notifications (id, user_id, template_key, params)
			VALUES ($1, $2, 'quota', $3)
		`, id.NewV7(), ownerID, paramsBytes); err != nil {
			return err
		}
	}

	if s.Cipher != nil {
		mailID := id.NewV7()
		aad := "mail:" + mailID.String()
		rc, err := s.Cipher.Encrypt([]byte(ownerEmail), []byte(aad))
		if err == nil {
			wsCopy := wid
			_, _ = outbox.Enqueue(ctx, pgtx, outbox.Event{
				WorkspaceID: &wsCopy,
				Topic:       "mail.send",
				BusinessKey: bizKey,
				Payload: map[string]any{
					"template_key":     "quota",
					"mail_id":          mailID.String(),
					"recipient_cipher": base64.StdEncoding.EncodeToString(rc),
					"recipient_digest": base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte(emailKey))),
					"aad":              aad,
					"action_url":       "",
					"vars": map[string]string{
						"metric":  "本月创建量",
						"percent": pctLabel,
						"space":   wsName,
					},
				},
			})
		}
	}
	return nil
}
