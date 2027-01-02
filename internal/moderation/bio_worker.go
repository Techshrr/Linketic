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
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/webhooks"
)

// BioPublishPayload 对应 outbox 中 topic="bio.publish" 的载荷结构（与 #110 对齐）。
type BioPublishPayload struct {
	ResourceID              string          `json:"resource_id"`
	WorkspaceID             string          `json:"workspace_id"`
	DraftVersion            int64           `json:"draft_version"`
	ExpectedResourceVersion int64           `json:"expected_resource_version"`
	Bio                     json.RawMessage `json:"bio"`
	PeriodKey               string          `json:"period_key,omitempty"`
	ActorID                 string          `json:"actor_id,omitempty"`
	RequestID               string          `json:"request_id,omitempty"`
}

type bioCandidateDoc struct {
	SchemaVersion int `json:"schema_version"`
	Profile       struct {
		DisplayName string `json:"display_name"`
		AvatarURL   string `json:"avatar_url"`
	} `json:"profile"`
	Theme struct {
		PresetID             string `json:"preset_id"`
		HidePlatformBranding bool   `json:"hide_platform_branding"`
	} `json:"theme"`
	Blocks []bioCandidateBlock `json:"blocks"`
	SEO    *struct {
		OGImageURL string `json:"og_image_url"`
	} `json:"seo"`
}

type bioCandidateBlock struct {
	ID   string          `json:"id"`
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

// BioWorker 处理异步 Bio 候选发布审核（topic="bio.publish"）。
// 核心不变量（AT-044）：
//   - 事务外逐一扫描全部外链（avatar_url、og_image_url、link.url、social_bar.links[].url）
//   - 仅当全部 approved 且版本未过期时，原子切换 resources.payload、写入 revisions 与 edge_changes
//   - 任一外链 blocked/error 时，若此前已有已审线上版本，绝不覆盖 resources.payload / review / state
type BioWorker struct {
	Pool            *pgxpool.Pool
	Redis           *goredis.Client
	Scanner         threat.Scanner
	ScannerResolver func(ctx context.Context) (threat.Scanner, string, error)
	EnableWebhooks  bool
	Logger          *slog.Logger
}

// extractBioExternalURLs 提取候选 Bio 中所有需安全扫描的去重外部 URL。
func extractBioExternalURLs(raw json.RawMessage) ([]string, error) {
	var doc bioCandidateDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("malformed_bio_json: %w", err)
	}
	seen := make(map[string]struct{})
	var urls []string
	add := func(u string) {
		trimmed := strings.TrimSpace(u)
		if trimmed == "" {
			return
		}
		if _, ok := seen[trimmed]; ok {
			return
		}
		seen[trimmed] = struct{}{}
		urls = append(urls, trimmed)
	}

	add(doc.Profile.AvatarURL)
	if doc.SEO != nil {
		add(doc.SEO.OGImageURL)
	}
	for _, blk := range doc.Blocks {
		switch blk.Type {
		case "link":
			var d struct {
				URL string `json:"url"`
			}
			if err := json.Unmarshal(blk.Data, &d); err == nil {
				add(d.URL)
			}
		case "social_bar":
			var d struct {
				Links []struct {
					URL string `json:"url"`
				} `json:"links"`
			}
			if err := json.Unmarshal(blk.Data, &d); err == nil {
				for _, l := range d.Links {
					add(l.URL)
				}
			}
		}
	}
	return urls, nil
}

// HandleOutbox 处理单条 bio.publish 事件。
func (w *BioWorker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p BioPublishPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_bio_publish_payload: %w", err)
	}
	resID, err := uuid.Parse(p.ResourceID)
	if err != nil {
		return errors.New("invalid_resource_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		return errors.New("invalid_workspace_id")
	}
	if len(p.Bio) == 0 {
		return errors.New("empty_bio_candidate")
	}

	urls, err := extractBioExternalURLs(p.Bio)
	if err != nil {
		return err
	}

	var docMeta bioCandidateDoc
	_ = json.Unmarshal(p.Bio, &docMeta)

	// 1. 事务外动态解析扫描器并逐一执行安全扫描（禁止失败回落启动 w.Scanner）
	activeScanner := w.Scanner
	activeMode := ""
	if w.ScannerResolver != nil {
		resolved, mode, rErr := w.ScannerResolver(ctx)
		if rErr != nil {
			return fmt.Errorf("bio_threat_scanner_resolve_failed: %w", rErr)
		}
		activeMode = mode
		activeScanner = resolved
	} else if activeScanner != nil {
		activeMode = activeScanner.Mode()
	}
	if activeMode == "" {
		activeMode = "disabled"
	}

	type urlScanOutcome struct {
		url     string
		digest  []byte
		verdict threat.Verdict
		reason  string
	}
	outcomes := make([]urlScanOutcome, 0, len(urls))
	finalVerdict := threat.VerdictApproved
	var failedURL, failedReason string

	if activeScanner == nil || activeMode == "disabled" {
		finalVerdict = threat.VerdictError
		failedReason = "后台已停用威胁检测，主页变更保持待审核状态"
	} else {
		activeMode = activeScanner.Mode()
		for _, u := range urls {
			scanCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			res, scanErr := activeScanner.ScanURL(scanCtx, u)
			cancel()
			if scanErr != nil && res.Verdict == "" {
				res = threat.Result{Verdict: threat.VerdictError, Provider: activeMode, Reason: "扫描服务暂时异常"}
			}
			outcomes = append(outcomes, urlScanOutcome{
				url:     u,
				digest:  crypto.SHA256Bytes([]byte(u)),
				verdict: res.Verdict,
				reason:  res.Reason,
			})
			if res.Verdict == threat.VerdictBlocked {
				finalVerdict = threat.VerdictBlocked
				failedURL = u
				failedReason = res.Reason
				break
			}
			if res.Verdict != threat.VerdictApproved && finalVerdict == threat.VerdictApproved {
				finalVerdict = threat.VerdictError
				failedURL = u
				failedReason = res.Reason
			}
		}
	}

	// 若 Bio 无任何外链，也记录一条整体 approved 扫描痕迹
	overallDigest := crypto.SHA256Bytes(p.Bio)

	// 预查原始预占 period_key（确保固定锁序）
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
	var preservedLive bool

	var actorPtr *uuid.UUID
	if p.ActorID != "" {
		if aid, aErr := uuid.Parse(p.ActorID); aErr == nil {
			actorPtr = &aid
		}
	}
	reqID := strings.TrimSpace(p.RequestID)
	if reqID == "" {
		reqID = rec.BusinessKey
	}

	// 2. 短事务核验版本并切换/保留快照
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

		// 记录每个已扫描外链的审计痕迹
		if len(outcomes) == 0 {
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO scans (id, resource_id, version, target_digest, provider, verdict)
				VALUES ($1, $2, $3, $4, $5, $6)
			`, id.NewV7(), resID, max(1, p.ExpectedResourceVersion), overallDigest, activeMode, string(finalVerdict)); err != nil {
				return err
			}
		} else {
			for _, o := range outcomes {
				if _, err := pgtx.Exec(ctx, `
					INSERT INTO scans (id, resource_id, version, target_digest, provider, verdict)
					VALUES ($1, $2, $3, $4, $5, $6)
				`, id.NewV7(), resID, max(1, p.ExpectedResourceVersion), o.digest, activeMode, string(o.verdict)); err != nil {
					return err
				}
			}
		}

		var (
			curKind      string
			curTitle     string
			curState     string
			curReview    string
			curVersion   int64
			curPolicyVer int64
			createdBy    uuid.UUID
		)
		err := pgtx.QueryRow(ctx, `
			SELECT kind, title, state, review, version, policy_version, created_by
			FROM resources
			WHERE id = $1 AND workspace_id = $2
		`, resID, wsID).Scan(&curKind, &curTitle, &curState, &curReview, &curVersion, &curPolicyVer, &createdBy)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				staleDropped = true
				return nil
			}
			return err
		}
		if curKind != "bio" || curState == "deleted" {
			staleDropped = true
			return nil
		}

		// 校验 draft_version 与 expected_resource_version，过期候选直接丢弃不覆盖线上版本
		if p.ExpectedResourceVersion > 0 && curVersion != p.ExpectedResourceVersion {
			staleDropped = true
			return nil
		}
		if p.DraftVersion > 0 {
			var curDraftVer int64
			dErr := pgtx.QueryRow(ctx, `SELECT version FROM bio_drafts WHERE resource_id = $1`, resID).Scan(&curDraftVer)
			if dErr == nil && curDraftVer != p.DraftVersion {
				staleDropped = true
				return nil
			}
		}

		// 判断是否已存在已审通过的有效线上快照
		var hasApprovedRevision bool
		_ = pgtx.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM revisions WHERE resource_id = $1 AND review = 'approved')
		`, resID).Scan(&hasApprovedRevision)
		hadLive := curReview == "approved" || hasApprovedRevision

		switch finalVerdict {
		case threat.VerdictApproved:
			newState := curState
			edgeEffect := "invalidate"
			if curState == "draft" {
				newState = "active"
				edgeEffect = "upsert"
			} else if curState == "active" {
				edgeEffect = "upsert"
			}
			newVersion := curVersion + 1
			newPolicyVer := curPolicyVer + 1
			newTitle := curTitle
			if strings.TrimSpace(docMeta.Profile.DisplayName) != "" {
				newTitle = strings.TrimSpace(docMeta.Profile.DisplayName)
				if len([]rune(newTitle)) > 160 {
					newTitle = string([]rune(newTitle)[:160])
				}
			}

			if _, err := pgtx.Exec(ctx, `
				UPDATE resources
				SET title = $3,
				    payload = $4,
				    state = $5,
				    review = 'approved',
				    version = $6,
				    policy_version = $7,
				    updated_at = now()
				WHERE id = $1 AND workspace_id = $2
			`, resID, wsID, newTitle, []byte(p.Bio), newState, newVersion, newPolicyVer); err != nil {
				return err
			}

			if reservePeriodKey != "" {
				if err := finalizeReservation(ctx, pgtx, wsID, resID, reservePeriodKey, true); err != nil {
					return err
				}
			}

			snapBytes, _ := json.Marshal(map[string]any{
				"title":         newTitle,
				"draft_version": p.DraftVersion,
				"bio":           json.RawMessage(p.Bio),
			})
			author := createdBy
			if actorPtr != nil {
				author = *actorPtr
			}
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO revisions (id, resource_id, version, snapshot, author_id, review)
				VALUES ($1, $2, $3, $4, $5, 'approved')
				ON CONFLICT (resource_id, version) DO NOTHING
			`, id.NewV7(), resID, newVersion, snapBytes, author); err != nil {
				return err
			}

			if _, err := pgtx.Exec(ctx, `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, $2, $3)
				ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, resID, newPolicyVer, edgeEffect); err != nil {
				return err
			}
			shouldWakeEdge = true

			noticeParams, _ := json.Marshal(map[string]any{
				"resource_id":   resID.String(),
				"draft_version": p.DraftVersion,
				"reason":        "个人主页审核通过并已发布上线",
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, 'resource_approved', $3)
			`, id.NewV7(), createdBy, noticeParams)

			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wsID,
				ActorKind:   "system",
				ActorID:     actorPtr,
				Event:       "bio.published",
				ObjectKind:  "resource",
				ObjectID:    &resID,
				RequestID:   reqID,
				Facts: map[string]any{
					"draft_version": p.DraftVersion,
					"version":       newVersion,
					"preset_id":     docMeta.Theme.PresetID,
					"scanned_urls":  len(outcomes),
				},
			})
			if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, webhooks.EventResourceUpdated, webhooks.ResourceUpdatedPolicyKey(resID, newPolicyVer), map[string]any{
				"event":          webhooks.EventResourceUpdated,
				"workspace_id":   wsID.String(),
				"resource_id":    resID.String(),
				"resource_type":  "bio",
				"status":         newState,
				"review":         "approved",
				"version":        newVersion,
				"policy_version": newPolicyVer,
			}); err != nil {
				return err
			}

		case threat.VerdictBlocked:
			if hadLive {
				// AT-044 关键不变量：二次发布被拦截绝不覆盖已有线上有效版本！
				preservedLive = true
			} else {
				newState := curState
				if curState != "deleted" {
					newState = "paused"
				}
				newPolicyVer := curPolicyVer + 1
				if _, err := pgtx.Exec(ctx, `
					UPDATE resources
					SET state = $3, review = 'blocked', policy_version = $4, updated_at = now()
					WHERE id = $1 AND workspace_id = $2
				`, resID, wsID, newState, newPolicyVer); err != nil {
					return err
				}
				if reservePeriodKey != "" {
					if err := finalizeReservation(ctx, pgtx, wsID, resID, reservePeriodKey, false); err != nil {
						return err
					}
				}
				_, _ = pgtx.Exec(ctx, `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, 'invalidate')
					ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, resID, newPolicyVer)
				shouldWakeEdge = true
			}

			noticeParams, _ := json.Marshal(map[string]any{
				"resource_id":    resID.String(),
				"draft_version":  p.DraftVersion,
				"blocked_url":    failedURL,
				"preserved_live": hadLive,
				"reason":         failedReason,
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, 'bio_publish_blocked', $3)
			`, id.NewV7(), createdBy, noticeParams)

			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wsID,
				ActorKind:   "system",
				ActorID:     actorPtr,
				Event:       "bio.publish_blocked",
				ObjectKind:  "resource",
				ObjectID:    &resID,
				RequestID:   reqID,
				Facts: map[string]any{
					"draft_version":  p.DraftVersion,
					"preserved_live": hadLive,
					"reason":         failedReason,
				},
			})

		default:
			if hadLive {
				preservedLive = true
			} else {
				newPolicyVer := curPolicyVer + 1
				if _, err := pgtx.Exec(ctx, `
					UPDATE resources
					SET review = 'error', policy_version = $3, updated_at = now()
					WHERE id = $1 AND workspace_id = $2
				`, resID, wsID, newPolicyVer); err != nil {
					return err
				}
				_, _ = pgtx.Exec(ctx, `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, 'invalidate')
					ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, resID, newPolicyVer)
				shouldWakeEdge = true
			}
			noticeParams, _ := json.Marshal(map[string]any{
				"resource_id":    resID.String(),
				"draft_version":  p.DraftVersion,
				"preserved_live": hadLive,
				"reason":         failedReason,
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, 'bio_publish_error', $3)
			`, id.NewV7(), createdBy, noticeParams)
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
		w.Logger.Info("Bio 发布审核完成",
			slog.String("resource_id", resID.String()),
			slog.Int64("draft_version", p.DraftVersion),
			slog.String("verdict", string(finalVerdict)),
			slog.Bool("stale_dropped", staleDropped),
			slog.Bool("preserved_live", preservedLive),
		)
	}
	return nil
}
