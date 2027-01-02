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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/webhooks"
)

const maxCSVImportRows = 1000

// CSVImportRow 描述 CSV 导入作业的单行记录。
type CSVImportRow struct {
	RowNum    int      `json:"row_num"`
	TargetURL string   `json:"target_url"`
	Title     string   `json:"title,omitempty"`
	Slug      string   `json:"slug,omitempty"`
	DomainID  string   `json:"domain_id,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	ExpiresAt string   `json:"expires_at,omitempty"`
}

// CSVImportPayload 对应 outbox 中 topic="csv.import" 的载荷结构。
type CSVImportPayload struct {
	JobID       string         `json:"job_id"`
	WorkspaceID string         `json:"workspace_id"`
	ActorID     string         `json:"actor_id"`
	DomainID    string         `json:"domain_id"`
	PeriodKey   string         `json:"period_key,omitempty"`
	RequestID   string         `json:"request_id"`
	Rows        []CSVImportRow `json:"rows"`
}

// CSVRowError 记录单行导入失败原因。
type CSVRowError struct {
	RowNum  int    `json:"row_num"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// CSVImportSummary 序列化写入 jobs.result_key。
type CSVImportSummary struct {
	Total     int           `json:"total"`
	Succeeded int           `json:"succeeded"`
	Failed    int           `json:"failed"`
	Errors    []CSVRowError `json:"errors,omitempty"`
}

// CSVWorker 执行异步 CSV 批量建链导入（≤1000 行，逐行幂等，失败行不阻塞合法行）。
type CSVWorker struct {
	Pool           *pgxpool.Pool
	BlockedHosts   []string
	EnableWebhooks bool
	Logger         *slog.Logger
}

// HandleOutbox 处理单条 csv.import 事件。
func (w *CSVWorker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p CSVImportPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_csv_import_payload: %w", err)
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
	actorID, err := uuid.Parse(p.ActorID)
	if err != nil {
		w.failJob(ctx, jobID, "invalid_actor_id")
		return errors.New("invalid_actor_id")
	}
	if len(p.Rows) == 0 || len(p.Rows) > maxCSVImportRows {
		w.failJob(ctx, jobID, "csv_limit_exceeded")
		return errors.New("csv_limit_exceeded")
	}

	var defaultDomID uuid.UUID
	if strings.TrimSpace(p.DomainID) != "" {
		if parsed, err := uuid.Parse(p.DomainID); err == nil {
			defaultDomID = parsed
		}
	}
	periodKey := strings.TrimSpace(p.PeriodKey)
	if periodKey == "" {
		periodKey = time.Now().UTC().Format("2006-01")
	}
	reqID := strings.TrimSpace(p.RequestID)
	if reqID == "" {
		reqID = "csv_import:" + jobID.String()
	}

	_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET state = 'running', progress = 0, updated_at = now() WHERE id = $1`, jobID)

	// 二次核验操作者空间权限与套餐 creations 上限
	var role, wsRegion string
	var limitsRaw []byte
	err = w.Pool.QueryRow(ctx, `
		SELECT m.role, w.region, pv.limits
		FROM members m
		JOIN workspaces w ON w.id = m.workspace_id
		JOIN plan_versions pv ON pv.id = w.plan_id
		WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.state = 'active'
	`, wsID, actorID).Scan(&role, &wsRegion, &limitsRaw)
	if err != nil || (role != "owner" && role != "admin" && role != "member") {
		w.finishSummary(ctx, jobID, "failed", 100, CSVImportSummary{Total: len(p.Rows), Failed: len(p.Rows)}, "permission_denied")
		return nil
	}
	monthlyLimit := parseCreationsLimit(limitsRaw)

	summary := CSVImportSummary{Total: len(p.Rows)}
	for i, row := range p.Rows {
		rowNum := row.RowNum
		if rowNum <= 0 {
			rowNum = i + 1
		}
		domID := defaultDomID
		if strings.TrimSpace(row.DomainID) != "" {
			parsed, pErr := uuid.Parse(strings.TrimSpace(row.DomainID))
			if pErr != nil {
				summary.Failed++
				appendRowErr(&summary, rowNum, "invalid_domain_id", "域名 ID 格式无效")
				w.updateProgress(ctx, jobID, i+1, len(p.Rows))
				continue
			}
			domID = parsed
		}

		rowErr := w.importOneRow(ctx, wsID, actorID, wsRegion, domID, jobID, rowNum, periodKey, monthlyLimit, reqID, row)
		if rowErr != nil {
			summary.Failed++
			appendRowErr(&summary, rowNum, rowErr.code, rowErr.msg)
		} else {
			summary.Succeeded++
		}
		w.updateProgress(ctx, jobID, i+1, len(p.Rows))
	}

	finalState := "succeeded"
	errCode := ""
	if summary.Total > 0 && summary.Succeeded == 0 && summary.Failed == summary.Total {
		finalState = "failed"
		errCode = "all_rows_failed"
	}

	_, _ = audit.Record(ctx, w.Pool, audit.Entry{
		WorkspaceID: &wsID,
		ActorKind:   "user",
		ActorID:     &actorID,
		Event:       "resource.csv_imported",
		ObjectKind:  "job",
		ObjectID:    &jobID,
		RequestID:   reqID,
		Facts: map[string]any{
			"total":     summary.Total,
			"succeeded": summary.Succeeded,
			"failed":    summary.Failed,
		},
	})

	w.finishSummary(ctx, jobID, finalState, 100, summary, errCode)
	if w.Logger != nil {
		w.Logger.Info("CSV 批量导入任务完成",
			slog.String("job_id", jobID.String()),
			slog.Int("total", summary.Total),
			slog.Int("succeeded", summary.Succeeded),
			slog.Int("failed", summary.Failed),
		)
	}
	return nil
}

type csvImportErr struct {
	code string
	msg  string
}

func (w *CSVWorker) importOneRow(
	ctx context.Context,
	wsID, actorID uuid.UUID,
	wsRegion string,
	domID, jobID uuid.UUID,
	rowNum int,
	periodKey string,
	monthlyLimit int64,
	reqID string,
	row CSVImportRow,
) *csvImportErr {
	if domID == uuid.Nil {
		return &csvImportErr{code: "missing_domain", msg: "缺少有效域名 ID"}
	}

	cleanURL, err := resources.ValidateTargetURL(row.TargetURL, w.BlockedHosts)
	if err != nil {
		return &csvImportErr{code: "invalid_url", msg: err.Error()}
	}

	var expiresAt *time.Time
	if strings.TrimSpace(row.ExpiresAt) != "" {
		t, pErr := time.Parse(time.RFC3339, strings.TrimSpace(row.ExpiresAt))
		if pErr != nil {
			return &csvImportErr{code: "invalid_expires_at", msg: "过期时间格式需为 RFC3339"}
		}
		utc := t.UTC()
		expiresAt = &utc
	}

	title := strings.TrimSpace(row.Title)
	if len([]rune(title)) > 160 {
		title = string([]rune(title)[:160])
	}

	customSlug := strings.TrimSpace(row.Slug) != ""
	var slug string
	if customSlug {
		s, sErr := resources.NormalizeAndValidateSlug(row.Slug)
		if sErr != nil {
			return &csvImportErr{code: "invalid_slug", msg: sErr.Error()}
		}
		slug = s
	}

	// 行级幂等键：确保 outbox 重试时不会为同一批次同一行创建重复资源
	scanBizKey := fmt.Sprintf("csv:%s:row:%d", jobID.String(), rowNum)
	var alreadyDone bool
	_ = w.Pool.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM outbox WHERE topic = 'resource.scan' AND business_key = $1)
	`, scanBizKey).Scan(&alreadyDone)
	if alreadyDone {
		return nil
	}

	var resultErr *csvImportErr
	txErr := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		resultErr = nil
		// 固定锁序：workspace -> domain -> usage_bucket
		if err := tx.Acquire(ctx, pgtx, tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
			Domains:    []uuid.UUID{domID},
		}); err != nil {
			return err
		}

		// 校验域名归属、区域与 active 状态
		var domState, domRegion, domPurpose string
		var domWS *uuid.UUID
		if err := pgtx.QueryRow(ctx, `
			SELECT state, region, purpose, workspace_id FROM domains WHERE id = $1
		`, domID).Scan(&domState, &domRegion, &domPurpose, &domWS); err != nil {
			resultErr = &csvImportErr{code: "domain_not_found", msg: "目标域名不存在"}
			return nil
		}
		if domState != "active" || domRegion != wsRegion || (domPurpose != "short") || (domWS != nil && *domWS != wsID) {
			resultErr = &csvImportErr{code: "domain_unavailable", msg: "目标域名当前不可用于创建短链"}
			return nil
		}

		// 初始化并锁定用量桶，校验月度创建配额
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
			VALUES ($1, 'creations', $2, 0, 0)
			ON CONFLICT (workspace_id, metric, period_key) DO NOTHING
		`, wsID, periodKey); err != nil {
			return err
		}
		var used, reserved int64
		if err := pgtx.QueryRow(ctx, `
			SELECT used, reserved FROM usage_buckets
			WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
			FOR UPDATE
		`, wsID, periodKey).Scan(&used, &reserved); err != nil {
			return err
		}
		if monthlyLimit > 0 && used+reserved >= monthlyLimit {
			resultErr = &csvImportErr{code: "quota_exceeded", msg: "已超出当前套餐月度创建额度"}
			return nil
		}

		resID := id.NewV7()
		var chosenSlug string
		if customSlug {
			chosenSlug = slug
			if err := insertCSVResourceAndAddress(ctx, pgtx, resID, wsID, actorID, domID, title, cleanURL, chosenSlug, expiresAt); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					resultErr = &csvImportErr{code: "slug_taken", msg: "短码已被占用或属于历史墓碑"}
					return nil
				}
				return err
			}
		} else {
			var inserted bool
			for attempt := 0; attempt < 5; attempt++ {
				cand, gErr := resources.GenerateRandomSlug()
				if gErr != nil {
					return gErr
				}
				if _, err := pgtx.Exec(ctx, `SAVEPOINT csv_slug_try`); err != nil {
					return err
				}
				err := insertCSVResourceAndAddress(ctx, pgtx, resID, wsID, actorID, domID, title, cleanURL, cand, expiresAt)
				if err == nil {
					_, _ = pgtx.Exec(ctx, `RELEASE SAVEPOINT csv_slug_try`)
					chosenSlug = cand
					inserted = true
					break
				}
				_, _ = pgtx.Exec(ctx, `ROLLBACK TO SAVEPOINT csv_slug_try`)
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					continue
				}
				return err
			}
			if !inserted {
				resultErr = &csvImportErr{code: "slug_allocation_failed", msg: "生成随机短码冲突，请重试"}
				return nil
			}
		}

		// 预占 creations 额度
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
			VALUES ($1, $2, 'creations', $3, $4, 0, 1)
			ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
		`, id.NewV7(), wsID, periodKey, "reserve:"+resID.String()); err != nil {
			return err
		}
		if _, err := pgtx.Exec(ctx, `
			UPDATE usage_buckets SET reserved = reserved + 1
			WHERE workspace_id = $1 AND metric = 'creations' AND period_key = $2
		`, wsID, periodKey); err != nil {
			return err
		}

		// 关联标签（按空间幂等创建）
		for _, rawTag := range row.Tags {
			tname := strings.TrimSpace(rawTag)
			if tname == "" || len([]rune(tname)) > 48 {
				continue
			}
			var tagID uuid.UUID
			err := pgtx.QueryRow(ctx, `
				INSERT INTO tags (id, workspace_id, name)
				VALUES ($1, $2, $3)
				ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name
				RETURNING id
			`, id.NewV7(), wsID, tname).Scan(&tagID)
			if err == nil {
				_, _ = pgtx.Exec(ctx, `
					INSERT INTO resource_tags (workspace_id, resource_id, tag_id)
					VALUES ($1, $2, $3)
					ON CONFLICT DO NOTHING
				`, wsID, resID, tagID)
			}
		}

		// 投递异步安全扫描任务（使用行级幂等 business_key）
		scanPayload := ScanPayload{
			ResourceID:  resID.String(),
			WorkspaceID: wsID.String(),
			Version:     1,
			TargetURL:   cleanURL,
			PeriodKey:   periodKey,
			CreatedBy:   actorID.String(),
			Rescan:      false,
		}
		if _, err := outbox.Enqueue(ctx, pgtx, outbox.Event{
			WorkspaceID: &wsID,
			Topic:       "resource.scan",
			BusinessKey: scanBizKey,
			Payload:     scanPayload,
		}); err != nil {
			return err
		}

		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			WorkspaceID: &wsID,
			ActorKind:   "user",
			ActorID:     &actorID,
			Event:       "resource.created",
			ObjectKind:  "resource",
			ObjectID:    &resID,
			RequestID:   reqID,
			Facts: map[string]any{
				"source":  "csv_import",
				"job_id":  jobID.String(),
				"row_num": rowNum,
				"slug":    chosenSlug,
			},
		})
		if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(resID), map[string]any{
			"event":         webhooks.EventResourceCreated,
			"workspace_id":  wsID.String(),
			"resource_id":   resID.String(),
			"resource_type": "url",
			"status":        "draft",
			"review":        "pending",
			"version":       1,
			"slug":          chosenSlug,
			"source":        "csv_import",
		}); err != nil {
			return err
		}
		return nil
	})
	if txErr != nil {
		return &csvImportErr{code: "db_error", msg: "保存导入行失败，请稍后重试"}
	}
	return resultErr
}

func insertCSVResourceAndAddress(ctx context.Context, pgtx pgx.Tx, resID, wsID, actorID, domID uuid.UUID, title, targetURL, slug string, expiresAt *time.Time) error {
	if _, err := pgtx.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, expires_at, state, review, version, policy_version)
		VALUES ($1, $2, $3, 'url', $4, $5, $6, 'draft', 'pending', 1, 1)
	`, resID, wsID, actorID, title, targetURL, expiresAt); err != nil {
		return err
	}
	_, err := pgtx.Exec(ctx, `
		INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
		VALUES ($1, $2, $3, $4, $5, 'primary')
	`, id.NewV7(), wsID, resID, domID, slug)
	return err
}

func parseCreationsLimit(raw []byte) int64 {
	if len(raw) == 0 {
		return 0
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return 0
	}
	for _, k := range []string{"creations", "monthly_creations", "resources_per_month"} {
		if v, ok := m[k]; ok {
			switch n := v.(type) {
			case float64:
				return int64(n)
			case int64:
				return n
			}
		}
	}
	return 0
}

func appendRowErr(s *CSVImportSummary, rowNum int, code, msg string) {
	if len(s.Errors) < 200 {
		s.Errors = append(s.Errors, CSVRowError{RowNum: rowNum, Code: code, Message: msg})
	}
}

func (w *CSVWorker) updateProgress(ctx context.Context, jobID uuid.UUID, done, total int) {
	if total <= 0 {
		return
	}
	progress := done * 100 / total
	if progress > 99 && done < total {
		progress = 99
	}
	_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET progress = $2, updated_at = now() WHERE id = $1`, jobID, progress)
}

func (w *CSVWorker) failJob(ctx context.Context, jobID uuid.UUID, errCode string) {
	_, _ = w.Pool.Exec(ctx, `UPDATE jobs SET state = 'failed', error_code = $2, updated_at = now() WHERE id = $1`, jobID, errCode)
}

func (w *CSVWorker) finishSummary(ctx context.Context, jobID uuid.UUID, state string, progress int, summary CSVImportSummary, errCode string) {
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
