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

	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/webhooks"
)

// ScanPayload 对应 outbox 中 topic="resource.scan" 的载荷结构。
type ScanPayload struct {
	ResourceID      string   `json:"resource_id"`
	WorkspaceID     string   `json:"workspace_id"`
	Version         int64    `json:"version"`
	TargetURL       string   `json:"target_url"`
	ExtraTargetURLs []string `json:"extra_target_urls,omitempty"`
	PeriodKey       string   `json:"period_key"`
	CreatedBy       string   `json:"created_by"`
	Rescan          bool     `json:"rescan"`
}

func collectScanTargets(primary string, extras []string) []string {
	seen := make(map[string]struct{}, len(extras)+1)
	out := make([]string, 0, len(extras)+1)
	add := func(raw string) {
		u := strings.TrimSpace(raw)
		if u == "" {
			return
		}
		if _, dup := seen[u]; dup {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	add(primary)
	for _, e := range extras {
		add(e)
	}
	return out
}

// Worker 执行异步资源安全审核：
//   - 外网/模拟扫描不持数据库锁
//   - 回写时锁定 resource 校验 version，旧版本扫描结果直接丢弃不覆盖（AT-011）
//   - 若用户已暂停或删除，不强行恢复为 active
//   - 幂等结算/释放预占额度（基于 usage_ledger 中 reserve:<resID> 权威原 period_key，
//     即使 v1 首审完成前即修改为 v2 触发 rescan，也绝不滞留 reserved 或重复扣减）
type Worker struct {
	Pool            *pgxpool.Pool
	Redis           *goredis.Client
	Scanner         threat.Scanner
	ScannerResolver func(ctx context.Context) (threat.Scanner, string, error)
	Cipher          *crypto.Cipher
	AppOrigin       string
	WebOrigin       string
	EnableWebhooks  bool
	Logger          *slog.Logger
}

// HandleOutbox 处理单条 resource.scan 事件。
func (w *Worker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p ScanPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_scan_payload: %w", err)
	}
	resID, err := uuid.Parse(p.ResourceID)
	if err != nil {
		return errors.New("invalid_resource_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		return errors.New("invalid_workspace_id")
	}

	// 1. 事务外动态解析并执行安全扫描（若注入 ScannerResolver，失败绝不回落启动 w.Scanner）
	activeScanner := w.Scanner
	activeMode := ""
	if w.ScannerResolver != nil {
		resolved, mode, rErr := w.ScannerResolver(ctx)
		if rErr != nil {
			return fmt.Errorf("threat_scanner_resolve_failed: %w", rErr)
		}
		activeMode = mode
		activeScanner = resolved
	} else if activeScanner != nil {
		activeMode = activeScanner.Mode()
	}

	targets := collectScanTargets(p.TargetURL, p.ExtraTargetURLs)
	if len(targets) == 0 {
		targets = []string{p.TargetURL}
	}

	var scanRes threat.Result
	if activeMode == "disabled" || activeScanner == nil {
		if activeMode == "" {
			activeMode = "disabled"
		}
		scanRes = threat.Result{Verdict: threat.VerdictError, Provider: activeMode, Reason: "后台已停用威胁检测，资源保持未发布待人工审核"}
	} else {
		var firstErr *threat.Result
		var lastApproved *threat.Result
		for _, target := range targets {
			r, scanErr := func() (threat.Result, error) {
				scanCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
				defer cancel()
				return activeScanner.ScanURL(scanCtx, target)
			}()
			if scanErr != nil && (r.Verdict == "" || r.Verdict == threat.VerdictApproved) {
				r = threat.Result{Verdict: threat.VerdictError, Provider: activeScanner.Mode(), Reason: "扫描器异常"}
			}
			if r.Verdict == threat.VerdictBlocked {
				scanRes = r
				firstErr = nil
				break
			}
			if r.Verdict != threat.VerdictApproved {
				if firstErr == nil {
					if r.Verdict == "" {
						r.Verdict = threat.VerdictError
						if r.Provider == "" {
							r.Provider = activeScanner.Mode()
						}
						if r.Reason == "" {
							r.Reason = "扫描器异常"
						}
					}
					cp := r
					firstErr = &cp
				}
				continue
			}
			cp := r
			lastApproved = &cp
		}
		if scanRes.Verdict == "" {
			if firstErr != nil {
				scanRes = *firstErr
			} else if lastApproved != nil {
				scanRes = *lastApproved
			} else {
				scanRes = threat.Result{Verdict: threat.VerdictError, Provider: activeScanner.Mode(), Reason: "扫描器异常"}
			}
		}
	}
	digestInput := p.TargetURL
	if len(targets) > 1 {
		digestInput = strings.Join(targets, "\n")
	}
	targetDigest := crypto.SHA256Bytes([]byte(digestInput))

	// 预查该资源的原始预占 period_key（不可变事实），确保固定锁序 workspace -> resource -> usage_bucket
	reserveKey := "reserve:" + resID.String()
	var reservePeriodKey string
	err = w.Pool.QueryRow(ctx, `
		SELECT period_key
		FROM usage_ledger
		WHERE workspace_id = $1 AND metric = 'creations' AND event_key = $2
		LIMIT 1
	`, wsID, reserveKey).Scan(&reservePeriodKey)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}

	var shouldWakeEdge bool
	var staleDropped bool

	// 2. 短事务回写判定
	txErr := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		ls := tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
			Resources:  []uuid.UUID{resID},
		}
		if reservePeriodKey != "" {
			ls.UsageBuckets = []tx.UsageBucketKey{
				{WorkspaceID: wsID, Metric: "creations", PeriodKey: reservePeriodKey},
			}
		}
		if err := tx.Acquire(ctx, pgtx, ls); err != nil {
			return err
		}

		// 始终保留 scans 审计痕迹
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO scans (id, resource_id, version, target_digest, provider, verdict)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, id.NewV7(), resID, p.Version, targetDigest, scanRes.Provider, string(scanRes.Verdict)); err != nil {
			return err
		}

		var curKind, curState, curReview string
		var curVersion, curPolicyVer int64
		var createdBy uuid.UUID
		err := pgtx.QueryRow(ctx, `
			SELECT kind, state, review, version, policy_version, created_by
			FROM resources
			WHERE id = $1 AND workspace_id = $2
		`, resID, wsID).Scan(&curKind, &curState, &curReview, &curVersion, &curPolicyVer, &createdBy)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				staleDropped = true
				return nil
			}
			return err
		}

		// AT-011 关键防线：旧版本扫描结果严禁覆盖新版本！
		if curVersion != p.Version {
			staleDropped = true
			return nil
		}

		newState := curState
		newReview := string(scanRes.Verdict)
		edgeEffect := "invalidate"
		noticeKey := "resource_approved"

		switch scanRes.Verdict {
		case threat.VerdictApproved:
			// 若用户已暂停或删除，不强行激活
			if curState == "draft" {
				newState = "active"
				edgeEffect = "upsert"
			}
			if reservePeriodKey != "" {
				if err := finalizeReservation(ctx, pgtx, wsID, resID, reservePeriodKey, true); err != nil {
					return err
				}
			}
		case threat.VerdictBlocked:
			noticeKey = "resource_blocked"
			if curState != "deleted" {
				newState = "paused"
			}
			if reservePeriodKey != "" {
				if err := finalizeReservation(ctx, pgtx, wsID, resID, reservePeriodKey, false); err != nil {
					return err
				}
			}
			if w.Cipher != nil {
				appealBase := strings.TrimRight(strings.TrimSpace(w.AppOrigin), "/")
				if appealBase == "" {
					appealBase = "http://127.0.0.1:5173"
				}
				reasonText := strings.TrimSpace(scanRes.Reason)
				if reasonText == "" {
					reasonText = "目标地址未通过安全策略校验"
				}
				wsCopy := wsID
				_, _ = messaging.EnqueueUserMail(ctx, pgtx, w.Cipher, createdBy, messaging.MailRequest{
					WorkspaceID:      &wsCopy,
					TemplateKey:      "restricted",
					BusinessKey:      fmt.Sprintf("restricted:scan:%s:%d", resID.String(), p.Version),
					ActionURL:        appealBase + "/appeals",
					OptionalCategory: "resource_moderation",
					Vars: map[string]string{
						"reason": reasonText,
						"ref":    resID.String(),
					},
				})
			}
		default:
			// 超时/故障：保持未发布（draft/error），绝不自动判安全
			newReview = "error"
			noticeKey = "resource_review_error"
		}

		// 若状态或审核结果发生变化，推进 policy_version 并写 edge_changes（统一使用严格单调递增的 policy_version）
		if newState != curState || newReview != curReview {
			newPolicyVer := curPolicyVer + 1
			if _, err := pgtx.Exec(ctx, `
				UPDATE resources
				SET state = $3, review = $4, policy_version = $5, updated_at = now()
				WHERE id = $1 AND workspace_id = $2
			`, resID, wsID, newState, newReview, newPolicyVer); err != nil {
				return err
			}
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, $2, $3)
				ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, resID, newPolicyVer, edgeEffect); err != nil {
				return err
			}
			if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(resID, newPolicyVer), map[string]any{
				"event":          webhooks.EventResourceUpdated,
				"workspace_id":   wsID.String(),
				"resource_id":    resID.String(),
				"resource_type":  curKind,
				"status":         newState,
				"review":         newReview,
				"version":        curVersion,
				"policy_version": newPolicyVer,
			}); err != nil {
				return err
			}
			shouldWakeEdge = true

			// 写脱敏站内通知
			paramsBytes, _ := json.Marshal(map[string]string{
				"resource_id": resID.String(),
				"reason":      scanRes.Reason,
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, $3, $4)
			`, id.NewV7(), createdBy, noticeKey, paramsBytes)
		}
		return nil
	})
	if txErr != nil {
		return txErr
	}

	if shouldWakeEdge && w.Redis != nil {
		_ = w.Redis.Publish(ctx, resources.EdgeWakeupChannel, resID.String()).Err()
	}

	if w.Logger != nil {
		w.Logger.Info("资源安全扫描完成",
			slog.String("resource_id", resID.String()),
			slog.Int64("version", p.Version),
			slog.Int("target_count", len(targets)),
			slog.String("verdict", string(scanRes.Verdict)),
			slog.Bool("stale_dropped", staleDropped),
		)
	}
	return nil
}

// finalizeReservation 幂等结算（approved=true -> used+1, reserved-1）或释放（approved=false -> reserved-1）预占额度。
// 仅当存在 reserve:<resID> 且尚无 settle:<resID> 与 release:<resID> 时执行一次，确保账本严格守恒。
func finalizeReservation(ctx context.Context, pgtx pgx.Tx, wsID, resID uuid.UUID, periodKey string, approved bool) error {
	settleKey := "settle:" + resID.String()
	releaseKey := "release:" + resID.String()

	var alreadyFinalized bool
	if err := pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM usage_ledger
			WHERE workspace_id = $1 AND metric = 'creations'
			  AND event_key IN ($2, $3)
		)
	`, wsID, settleKey, releaseKey).Scan(&alreadyFinalized); err != nil {
		return err
	}
	if alreadyFinalized {
		return nil
	}

	if approved {
		tag, err := pgtx.Exec(ctx, `
			INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
			VALUES ($1, $2, 'creations', $3, $4, 1, -1)
			ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
		`, id.NewV7(), wsID, periodKey, settleKey)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 1 {
			_, err = pgtx.Exec(ctx, `
				UPDATE usage_buckets
				SET used = used + 1,
				    reserved = GREATEST(0, reserved - 1)
				WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
			`, wsID, periodKey)
			return err
		}
		return nil
	}

	tag, err := pgtx.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'creations', $3, $4, 0, -1)
		ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
	`, id.NewV7(), wsID, periodKey, releaseKey)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		_, err = pgtx.Exec(ctx, `
			UPDATE usage_buckets
			SET reserved = GREATEST(0, reserved - 1)
			WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
		`, wsID, periodKey)
		return err
	}
	return nil
}
