package privacy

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

	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

// ExportRecord 表示对外可见的个人数据导出任务视图（严格排除 object_key / bucket / AAD 等内部路径）。
type ExportRecord struct {
	ID              string  `json:"id"`
	JobID           *string `json:"job_id,omitempty"`
	State           string  `json:"state"`
	Filename        string  `json:"filename"`
	ContentType     string  `json:"content_type"`
	SizeBytes       int64   `json:"size_bytes"`
	SHA256          string  `json:"sha256"`
	Attempts        int     `json:"attempts"`
	MaxAttempts     int     `json:"max_attempts"`
	ErrorCode       string  `json:"error_code"`
	ErrorDetail     string  `json:"error_detail"`
	DownloadedCount int     `json:"downloaded_count"`
	CreatedAt       string  `json:"created_at"`
	ReadyAt         *string `json:"ready_at,omitempty"`
	ExpiresAt       *string `json:"expires_at,omitempty"`
	CanDownload     bool    `json:"can_download"`
	CanRetry        bool    `json:"can_retry"`
}

// ExportListResponse 对应 GET /api/v1/me/privacy/exports 响应体。
type ExportListResponse struct {
	Available         bool               `json:"available"`
	UnavailableReason string             `json:"unavailable_reason"`
	Policy            PublicExportPolicy `json:"policy"`
	Items             []ExportRecord     `json:"items"`
}

// EnqueueExportResult 返回新受理的导出任务标识。
type EnqueueExportResult struct {
	ExportID         uuid.UUID
	JobID            uuid.UUID
	PrivacyRequestID uuid.UUID
	State            string
}

// DownloadExportResult 返回经完整性与 AES-256-GCM 校验后的导出包字节。
type DownloadExportResult struct {
	Filename    string
	ContentType string
	SHA256      string
	SizeBytes   int64
	Data        []byte
}

// ExportWorker 异步消费个人数据导出任务并定时清理过期/已注销用户导出文件。
type ExportWorker struct {
	Pool                 *pgxpool.Pool
	Store                ExportStore
	Cipher               *crypto.Cipher
	Policy               ExportPolicy
	AppOrigin            string
	Logger               *slog.Logger
	Now                  func() time.Time
	CleanupRetryBackoff  func(attempt int) time.Duration
	CleanupLeaseDuration time.Duration
}

// defaultCleanupRetryBackoff 返回清理失败后的默认退避序列：1m, 5m, 15m, 30m, 60m。
func defaultCleanupRetryBackoff(attempt int) time.Duration {
	switch {
	case attempt <= 1:
		return 1 * time.Minute
	case attempt == 2:
		return 5 * time.Minute
	case attempt == 3:
		return 15 * time.Minute
	case attempt == 4:
		return 30 * time.Minute
	default:
		return 60 * time.Minute
	}
}

func (w *ExportWorker) cleanupBackoff(attempt int) time.Duration {
	if w != nil && w.CleanupRetryBackoff != nil {
		if d := w.CleanupRetryBackoff(attempt); d >= 0 {
			return d
		}
	}
	return defaultCleanupRetryBackoff(attempt)
}

func (w *ExportWorker) effectiveCleanupLease() time.Duration {
	if w != nil && w.CleanupLeaseDuration > 0 {
		return w.CleanupLeaseDuration
	}
	return 2 * time.Minute
}

func (w *ExportWorker) nowUTC() time.Time {
	if w != nil && w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *ExportWorker) effectivePolicy() ExportPolicy {
	if w == nil {
		return LoadExportPolicyFromEnv()
	}
	return w.Policy.Normalized()
}

// EnqueueExport 事务性创建个人数据导出申请（校验可用性、并发防重复、冷却限速；失败任务不锁定冷却）。
func EnqueueExport(ctx context.Context, pool *pgxpool.Pool, store ExportStore, cip *crypto.Cipher, policy ExportPolicy, userID uuid.UUID, reqIDStr string, now time.Time) (EnqueueExportResult, error) {
	policy = policy.Normalized()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if ok, reason := CheckExportAvailability(policy, store, cip); !ok {
		return EnqueueExportResult{}, fmt.Errorf("%w: %s", ErrExportUnavailable, reason)
	}
	if strings.TrimSpace(reqIDStr) == "" {
		reqIDStr = "privacy_export:" + id.NewV7().String()
	}

	var res EnqueueExportResult
	txErr := tx.WithRetry(ctx, pool, 3, func(pgtx pgx.Tx) error {
		var userState string
		if err := pgtx.QueryRow(ctx, `SELECT state FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userState); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrExportUserClosed
			}
			return err
		}
		if userState == "closed" {
			return ErrExportUserClosed
		}

		var hasActive bool
		if err := pgtx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM privacy_exports
				WHERE user_id = $1 AND state IN ('queued', 'running')
			)
		`, userID).Scan(&hasActive); err != nil {
			return err
		}
		if hasActive {
			return ErrExportAlreadyActive
		}

		// 频率冷却仅统计已成功生成过（ready_at IS NOT NULL）的导出任务；失败或取消任务绝不永久锁定用户！
		if policy.CooldownHours > 0 {
			cutoff := now.Add(-time.Duration(policy.CooldownHours) * time.Hour)
			var lastSuccessAt *time.Time
			if err := pgtx.QueryRow(ctx, `
				SELECT MAX(created_at)
				FROM privacy_exports
				WHERE user_id = $1
				  AND ready_at IS NOT NULL
				  AND state IN ('ready', 'expired', 'deleted')
				  AND created_at > $2
			`, userID, cutoff).Scan(&lastSuccessAt); err != nil {
				return err
			}
			if lastSuccessAt != nil {
				nextAt := lastSuccessAt.UTC().Add(time.Duration(policy.CooldownHours) * time.Hour)
				if nextAt.After(now) {
					return &RateLimitError{
						RetryAfter: nextAt.Sub(now),
						NextAt:     nextAt,
					}
				}
			}
		}

		exportID := id.NewV7()
		jobID := id.NewV7()
		prID := id.NewV7()
		dueAt := now.Add(time.Duration(policy.TTLHours) * time.Hour)
		objKey := ExportObjectKey(userID, exportID)
		aad := string(ExportAAD(exportID, userID))
		filename := ExportFilename(exportID)

		if _, err := pgtx.Exec(ctx, `
			INSERT INTO jobs (id, user_id, kind, state, progress, expires_at)
			VALUES ($1, $2, 'privacy.export', 'queued', 0, $3)
		`, jobID, userID, dueAt); err != nil {
			return err
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at)
			VALUES ($1, $2, 'export', 'pending', $3, $4)
		`, prID, userID, jobID, dueAt); err != nil {
			return err
		}
		if _, err := pgtx.Exec(ctx, `
			INSERT INTO privacy_exports (
				id, user_id, privacy_request_id, job_id, state,
				storage_backend, storage_bucket, object_key,
				content_type, filename, encryption_alg, encryption_aad,
				attempts, max_attempts, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, 'queued',
				$5, $6, $7,
				'application/zip', $8, 'AES-256-GCM', $9,
				0, $10, $11, $11
			)
		`, exportID, userID, prID, jobID, store.Backend(), store.Bucket(), objKey, filename, aad, policy.MaxAttempts, now); err != nil {
			return err
		}
		if _, err := outbox.Enqueue(ctx, pgtx, outbox.Event{
			Topic:       "privacy.export",
			BusinessKey: "privacy_export:" + exportID.String(),
			Payload:     map[string]any{"export_id": exportID.String()},
		}); err != nil {
			return err
		}
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "privacy.export_requested",
			ObjectKind: "privacy_export",
			ObjectID:   &exportID,
			RequestID:  reqIDStr,
			Facts: map[string]any{
				"job_id":    jobID.String(),
				"backend":   store.Backend(),
				"ttl_hours": policy.TTLHours,
				"max_bytes": policy.MaxBytes,
			},
		})
		res = EnqueueExportResult{
			ExportID:         exportID,
			JobID:            jobID,
			PrivacyRequestID: prID,
			State:            "queued",
		}
		return nil
	})
	if txErr != nil {
		// 若并发竞态命中部分唯一索引，归一化为 ErrExportAlreadyActive
		if strings.Contains(txErr.Error(), "privacy_exports_one_active_per_user") || strings.Contains(txErr.Error(), "23505") {
			return EnqueueExportResult{}, ErrExportAlreadyActive
		}
		return EnqueueExportResult{}, txErr
	}
	return res, nil
}

// ListExports 返回用户最近的个人数据导出记录与当前策略/可用性。
func ListExports(ctx context.Context, pool *pgxpool.Pool, store ExportStore, cip *crypto.Cipher, policy ExportPolicy, userID uuid.UUID, now time.Time) (ExportListResponse, error) {
	policy = policy.Normalized()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	avail, reason := CheckExportAvailability(policy, store, cip)
	out := ExportListResponse{
		Available:         avail,
		UnavailableReason: reason,
		Policy:            policy.Public(),
		Items:             make([]ExportRecord, 0),
	}

	rows, err := pool.Query(ctx, `
		SELECT id, job_id, state, filename, content_type, size_bytes, sha256,
		       attempts, max_attempts, error_code, error_detail,
		       downloaded_count, created_at, ready_at, expires_at, deleted_at
		FROM privacy_exports
		WHERE user_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT 20
	`, userID)
	if err != nil {
		return out, err
	}
	defer rows.Close()

	for rows.Next() {
		var eid uuid.UUID
		var jid *uuid.UUID
		var rec ExportRecord
		var createdAt time.Time
		var readyAt, expAt, delAt *time.Time
		if err := rows.Scan(
			&eid, &jid, &rec.State, &rec.Filename, &rec.ContentType, &rec.SizeBytes, &rec.SHA256,
			&rec.Attempts, &rec.MaxAttempts, &rec.ErrorCode, &rec.ErrorDetail,
			&rec.DownloadedCount, &createdAt, &readyAt, &expAt, &delAt,
		); err != nil {
			return out, err
		}
		rec.ID = eid.String()
		if jid != nil {
			s := jid.String()
			rec.JobID = &s
		}
		rec.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		rec.ReadyAt = fmtTSPtr(readyAt)
		rec.ExpiresAt = fmtTSPtr(expAt)
		if rec.State == "ready" && expAt != nil && !expAt.After(now) {
			rec.State = "expired"
		}
		rec.CanDownload = avail && rec.State == "ready" && delAt == nil && expAt != nil && expAt.After(now)
		rec.CanRetry = avail && rec.State == "failed"
		out.Items = append(out.Items, rec)
	}
	return out, rows.Err()
}

// RetryExport 允许本人重试失败（failed）的个人数据导出任务（不锁定冷却）。
func RetryExport(ctx context.Context, pool *pgxpool.Pool, store ExportStore, cip *crypto.Cipher, policy ExportPolicy, userID, exportID uuid.UUID, reqIDStr string, now time.Time) (ExportRecord, error) {
	policy = policy.Normalized()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if ok, reason := CheckExportAvailability(policy, store, cip); !ok {
		return ExportRecord{}, fmt.Errorf("%w: %s", ErrExportUnavailable, reason)
	}
	if strings.TrimSpace(reqIDStr) == "" {
		reqIDStr = "privacy_export_retry:" + exportID.String()
	}

	var rec ExportRecord
	err := tx.WithRetry(ctx, pool, 3, func(pgtx pgx.Tx) error {
		var userState string
		if err := pgtx.QueryRow(ctx, `SELECT state FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userState); err != nil {
			return ErrExportNotFound
		}
		if userState == "closed" {
			return ErrExportUserClosed
		}

		var ownerID uuid.UUID
		var state, filename, contentType string
		var prID, jobID *uuid.UUID
		var createdAt time.Time
		if err := pgtx.QueryRow(ctx, `
			SELECT user_id, state, privacy_request_id, job_id, filename, content_type, created_at
			FROM privacy_exports
			WHERE id = $1
			FOR UPDATE
		`, exportID).Scan(&ownerID, &state, &prID, &jobID, &filename, &contentType, &createdAt); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrExportNotFound
			}
			return err
		}
		if ownerID != userID {
			return ErrExportNotFound
		}
		if state != "failed" {
			return ErrExportNotRetryable
		}

		var hasActive bool
		if err := pgtx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM privacy_exports
				WHERE user_id = $1 AND state IN ('queued', 'running') AND id <> $2
			)
		`, userID, exportID).Scan(&hasActive); err != nil {
			return err
		}
		if hasActive {
			return ErrExportAlreadyActive
		}

		if _, err := pgtx.Exec(ctx, `
			UPDATE privacy_exports
			SET state = 'queued',
			    attempts = 0,
			    max_attempts = $2,
			    lease_until = NULL,
			    next_retry_at = NULL,
			    error_code = '',
			    error_detail = '',
			    storage_backend = $3,
			    storage_bucket = $4,
			    updated_at = $5
			WHERE id = $1
		`, exportID, policy.MaxAttempts, store.Backend(), store.Bucket(), now); err != nil {
			return err
		}
		if jobID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'queued', progress = 0, error_code = NULL, updated_at = $2 WHERE id = $1`, *jobID, now)
		}
		if prID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'pending', finished_at = NULL WHERE id = $1`, *prID)
		}
		if _, err := outbox.Enqueue(ctx, pgtx, outbox.Event{
			Topic:       "privacy.export",
			BusinessKey: fmt.Sprintf("privacy_export_retry:%s:%d", exportID.String(), now.UnixNano()),
			Payload:     map[string]any{"export_id": exportID.String()},
		}); err != nil {
			return err
		}
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			ActorKind:  "user",
			ActorID:    &userID,
			Event:      "privacy.export_retried",
			ObjectKind: "privacy_export",
			ObjectID:   &exportID,
			RequestID:  reqIDStr,
			Facts:      map[string]any{"previous_state": state},
		})
		rec = ExportRecord{
			ID:          exportID.String(),
			State:       "queued",
			Filename:    filename,
			ContentType: contentType,
			Attempts:    0,
			MaxAttempts: policy.MaxAttempts,
			CreatedAt:   createdAt.UTC().Format(time.RFC3339),
			CanDownload: false,
			CanRetry:    false,
		}
		if jobID != nil {
			s := jobID.String()
			rec.JobID = &s
		}
		return nil
	})
	if err != nil {
		if strings.Contains(err.Error(), "privacy_exports_one_active_per_user") || strings.Contains(err.Error(), "23505") {
			return ExportRecord{}, ErrExportAlreadyActive
		}
		return ExportRecord{}, err
	}
	return rec, nil
}

// DownloadExport 受控下载个人数据导出包（二次校验归属、账号未关闭、未过期、AES-256-GCM AAD 与 SHA-256 完整性）。
// 审计日志仅记录元数据，绝不写入任何文件内容。
func DownloadExport(ctx context.Context, pool *pgxpool.Pool, store ExportStore, cip *crypto.Cipher, userID, exportID uuid.UUID, reqIDStr string, now time.Time) (DownloadExportResult, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if strings.TrimSpace(reqIDStr) == "" {
		reqIDStr = "privacy_export_dl:" + exportID.String()
	}

	var userState string
	if err := pool.QueryRow(ctx, `SELECT state FROM users WHERE id = $1`, userID).Scan(&userState); err != nil {
		return DownloadExportResult{}, ErrExportNotFound
	}
	if userState == "closed" {
		return DownloadExportResult{}, ErrExportUserClosed
	}

	var ownerID uuid.UUID
	var state, storageBackend, storageBucket, objKey, expectedSHA, filename, contentType, aad string
	var sizeBytes int64
	var expAt, delAt *time.Time
	err := pool.QueryRow(ctx, `
		SELECT user_id, state, storage_backend, COALESCE(storage_bucket, ''), object_key, sha256, size_bytes, filename, content_type, encryption_aad, expires_at, deleted_at
		FROM privacy_exports
		WHERE id = $1
	`, exportID).Scan(&ownerID, &state, &storageBackend, &storageBucket, &objKey, &expectedSHA, &sizeBytes, &filename, &contentType, &aad, &expAt, &delAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return DownloadExportResult{}, ErrExportNotFound
		}
		return DownloadExportResult{}, err
	}
	if ownerID != userID {
		return DownloadExportResult{}, ErrExportNotFound
	}
	// O04：先严格校验过期与终态，即使对象存储暂不可用或尚未物理删除也立即拒绝下载（410）。
	if delAt != nil || state == "expired" || state == "deleted" || state == "cancelled" {
		return DownloadExportResult{}, ErrExportExpired
	}
	if expAt != nil && !expAt.After(now) {
		return DownloadExportResult{}, ErrExportExpired
	}
	if state != "ready" {
		return DownloadExportResult{}, ErrExportNotReady
	}
	if expAt == nil {
		return DownloadExportResult{}, ErrExportExpired
	}
	if store == nil || !store.Configured() || cip == nil {
		return DownloadExportResult{}, ErrExportUnavailable
	}
	// 06：严格校验记录的 storage_backend 与 storage_bucket 归属，绝不跨后端/跨桶读错文件。
	recBackend := strings.ToLower(strings.TrimSpace(storageBackend))
	curBackend := strings.ToLower(strings.TrimSpace(store.Backend()))
	if recBackend == "" || curBackend == "" || recBackend != curBackend {
		return DownloadExportResult{}, ErrExportUnavailable
	}
	if recBackend == "s3" {
		recBucket := strings.TrimSpace(storageBucket)
		curBucket := strings.TrimSpace(store.Bucket())
		if recBucket != "" && (curBucket == "" || curBucket != recBucket) {
			return DownloadExportResult{}, ErrExportUnavailable
		}
	}

	encrypted, err := store.Get(ctx, objKey)
	if err != nil {
		if errors.Is(err, ErrExportStoreNotFound) {
			return DownloadExportResult{}, ErrExportExpired
		}
		return DownloadExportResult{}, err
	}
	expectedAAD := ExportAAD(exportID, userID)
	if aad != "" && aad != string(expectedAAD) {
		return DownloadExportResult{}, ErrExportIntegrityFail
	}
	plain, err := cip.Decrypt(encrypted, expectedAAD)
	if err != nil {
		return DownloadExportResult{}, ErrExportIntegrityFail
	}
	if int64(len(plain)) != sizeBytes || crypto.SHA256Hex(plain) != expectedSHA {
		return DownloadExportResult{}, ErrExportIntegrityFail
	}

	_, _ = pool.Exec(ctx, `
		UPDATE privacy_exports
		SET downloaded_count = downloaded_count + 1,
		    last_downloaded_at = $2,
		    updated_at = $2
		WHERE id = $1 AND user_id = $3
	`, exportID, now, userID)
	_, _ = audit.Record(ctx, pool, audit.Entry{
		ActorKind:  "user",
		ActorID:    &userID,
		Event:      "privacy.export_downloaded",
		ObjectKind: "privacy_export",
		ObjectID:   &exportID,
		RequestID:  reqIDStr,
		Facts: map[string]any{
			"size_bytes": sizeBytes,
			"sha256":     expectedSHA,
		},
	})
	if filename == "" {
		filename = ExportFilename(exportID)
	}
	if contentType == "" {
		contentType = "application/zip"
	}
	return DownloadExportResult{
		Filename:    filename,
		ContentType: contentType,
		SHA256:      expectedSHA,
		SizeBytes:   sizeBytes,
		Data:        plain,
	}, nil
}

// HandleOutbox 处理 outbox 中的 topic="privacy.export" 事件。
func (w *ExportWorker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p struct {
		ExportID string `json:"export_id"`
	}
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return nil // 畸形载荷不再重试
	}
	eid, err := uuid.Parse(strings.TrimSpace(p.ExportID))
	if err != nil {
		return nil
	}
	_, err = w.ProcessOne(ctx, eid)
	return err
}

// ClaimAndProcessBatch 轮询抢占待执行或租约已过期的导出任务并处理。
func (w *ExportWorker) ClaimAndProcessBatch(ctx context.Context, limit int) (int, error) {
	if limit <= 0 {
		limit = 5
	}
	now := w.nowUTC()
	rows, err := w.Pool.Query(ctx, `
		SELECT id FROM privacy_exports
		WHERE (state = 'queued' AND (next_retry_at IS NULL OR next_retry_at <= $1))
		   OR (state = 'running' AND lease_until IS NOT NULL AND lease_until <= $1)
		ORDER BY created_at ASC, id ASC
		LIMIT $2
	`, now, limit)
	if err != nil {
		return 0, err
	}
	var ids []uuid.UUID
	for rows.Next() {
		var eid uuid.UUID
		if rows.Scan(&eid) == nil {
			ids = append(ids, eid)
		}
	}
	rows.Close()
	processed := 0
	for _, eid := range ids {
		ok, err := w.ProcessOne(ctx, eid)
		if err != nil && w.Logger != nil {
			w.Logger.Warn("处理个人数据导出任务失败", slog.String("export_id", eid.String()), slog.String("error", err.Error()))
		}
		if ok {
			processed++
		}
	}
	return processed, nil
}

// ProcessOne 原子抢占并执行单条个人数据导出任务（租约、生成 UTF-8 ZIP、AES-256-GCM 加密、上传私有存储、单次邮件通知）。
func (w *ExportWorker) ProcessOne(ctx context.Context, exportID uuid.UUID) (bool, error) {
	policy := w.effectivePolicy()
	now := w.nowUTC()
	leaseUntil := now.Add(time.Duration(policy.LeaseSeconds) * time.Second)

	var claimed bool
	var userID uuid.UUID
	var prID, jobID *uuid.UUID
	var objKey string
	var attempts, maxAttempts int

	// 1. 抢占租约（O05：拒绝领取对应 privacy_requests 已被驳回或取消的任务）
	err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
		err := pgtx.QueryRow(ctx, `
			UPDATE privacy_exports
			SET state = 'running',
			    lease_until = $2,
			    attempts = attempts + 1,
			    updated_at = $3
			WHERE id = $1
			  AND (
			      (state = 'queued' AND (next_retry_at IS NULL OR next_retry_at <= $3))
			      OR (state = 'running' AND lease_until IS NOT NULL AND lease_until <= $3)
			  )
			  AND NOT EXISTS (
			      SELECT 1 FROM privacy_requests pr
			      WHERE pr.id = privacy_exports.privacy_request_id
			        AND pr.state IN ('rejected', 'cancelled')
			  )
			RETURNING user_id, privacy_request_id, job_id, object_key, attempts, max_attempts
		`, exportID, leaseUntil, now).Scan(&userID, &prID, &jobID, &objKey, &attempts, &maxAttempts)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				// 历史已驳回但仍残留 queued/running 的导出任务在此收口为 failed，绝不再发邮件
				var prState string
				var curExpState string
				if qErr := pgtx.QueryRow(ctx, `
					SELECT e.state, COALESCE(pr.state, '')
					FROM privacy_exports e
					LEFT JOIN privacy_requests pr ON pr.id = e.privacy_request_id
					WHERE e.id = $1
					FOR UPDATE OF e
				`, exportID).Scan(&curExpState, &prState); qErr == nil && (prState == "rejected" || prState == "cancelled") && (curExpState == "queued" || curExpState == "running") {
					targetState := "failed"
					errCode := "rejected"
					if prState == "cancelled" {
						targetState = "cancelled"
						errCode = "cancelled"
					}
					_, _ = pgtx.Exec(ctx, `
						UPDATE privacy_exports
						SET state = $2, lease_until = NULL, next_retry_at = NULL, error_code = $3, updated_at = $4
						WHERE id = $1
					`, exportID, targetState, errCode, now)
				}
				return nil
			}
			return err
		}
		claimed = true
		if jobID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'running', progress = 25, updated_at = $2 WHERE id = $1`, *jobID, now)
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	if !claimed {
		return false, nil
	}

	failTask := func(code, detail string, permanent bool) error {
		if len(detail) > 240 {
			detail = detail[:240]
		}
		_ = tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			// O05：绝不覆盖已经被驳回/取消/删除的终态
			var curState string
			if err := pgtx.QueryRow(ctx, `SELECT state FROM privacy_exports WHERE id = $1 FOR UPDATE`, exportID).Scan(&curState); err != nil {
				return err
			}
			if curState == "cancelled" || curState == "deleted" || curState == "expired" || curState == "ready" {
				return nil
			}
			var prState string
			if prID != nil {
				_ = pgtx.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id = $1 FOR UPDATE`, *prID).Scan(&prState)
			}
			if prState == "rejected" || prState == "cancelled" {
				_, _ = pgtx.Exec(ctx, `
					UPDATE privacy_exports
					SET state = CASE WHEN $2 = 'cancelled' THEN 'cancelled' ELSE 'failed' END,
					    lease_until = NULL, next_retry_at = NULL, error_code = $2, updated_at = $3
					WHERE id = $1
				`, exportID, prState, now)
				return nil
			}
			if permanent || attempts >= maxAttempts {
				_, _ = pgtx.Exec(ctx, `
					UPDATE privacy_exports
					SET state = 'failed', lease_until = NULL, next_retry_at = NULL,
					    error_code = $2, error_detail = $3, updated_at = $4
					WHERE id = $1
				`, exportID, code, detail, now)
				if jobID != nil {
					_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'failed', error_code = $2, updated_at = $3 WHERE id = $1`, *jobID, code, now)
				}
				if prID != nil {
					_, _ = pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'on_hold' WHERE id = $1 AND state NOT IN ('rejected', 'cancelled', 'completed')`, *prID)
				}
				_, _ = audit.Record(ctx, pgtx, audit.Entry{
					ActorKind:  "system",
					Event:      "privacy.export_failed",
					ObjectKind: "privacy_export",
					ObjectID:   &exportID,
					RequestID:  "privacy_export:" + exportID.String(),
					Facts: map[string]any{
						"user_id":    userID.String(),
						"error_code": code,
						"attempts":   attempts,
					},
				})
				return nil
			}
			backoff := time.Duration(min(300, attempts*30)) * time.Second
			_, _ = pgtx.Exec(ctx, `
				UPDATE privacy_exports
				SET state = 'queued', lease_until = NULL, next_retry_at = $2,
				    error_code = $3, error_detail = $4, updated_at = $5
				WHERE id = $1
			`, exportID, now.Add(backoff), code, detail, now)
			return nil
		})
		return fmt.Errorf("%s: %s", code, detail)
	}

	if ok, reason := CheckExportAvailability(policy, w.Store, w.Cipher); !ok {
		return true, failTask("storage_unavailable", reason, true)
	}

	// 2. 构建白名单 UTF-8 ZIP 导出包
	expiresAt := now.Add(time.Duration(policy.TTLHours) * time.Hour)
	archive, err := BuildExportArchive(ctx, w.Pool, userID, exportID, now, expiresAt, policy.MaxBytes)
	if err != nil {
		if errors.Is(err, ErrExportUserClosed) {
			_ = tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
				_, _ = pgtx.Exec(ctx, `UPDATE privacy_exports SET state = 'cancelled', lease_until = NULL, deleted_at = $2, updated_at = $2 WHERE id = $1`, exportID, now)
				if jobID != nil {
					_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'cancelled', updated_at = $2 WHERE id = $1`, *jobID, now)
				}
				if prID != nil {
					_, _ = pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'cancelled', finished_at = $2 WHERE id = $1`, *prID, now)
				}
				return nil
			})
			return true, nil
		}
		if errors.Is(err, ErrExportSizeExceeded) {
			return true, failTask("export_size_exceeded", "导出数据超出系统允许的最大容量上限。", true)
		}
		if w.Logger != nil {
			w.Logger.Error("构建个人数据导出包失败", slog.String("export_id", exportID.String()), slog.String("error", err.Error()))
		}
		return true, failTask("export_build_failed", "生成导出包失败，请稍后重试或联系支持。", false)
	}

	// 3. AES-256-GCM 加密并写入私有存储
	if objKey == "" {
		objKey = ExportObjectKey(userID, exportID)
	}
	aad := ExportAAD(exportID, userID)
	encrypted, err := w.Cipher.Encrypt(archive.ZIPBytes, aad)
	if err != nil {
		return true, failTask("export_encrypt_failed", "导出包加密失败。", false)
	}
	if err := w.Store.Put(ctx, objKey, encrypted); err != nil {
		if w.Logger != nil {
			w.Logger.Error("写入个人数据导出包存储失败", slog.String("export_id", exportID.String()), slog.String("error", err.Error()))
		}
		return true, failTask("storage_write_failed", "保存导出文件失败，请稍后重试或联系支持。", false)
	}

	// 4. 事务提交 ready 状态 + 单次通知邮件（仅站内入口与有效期，无附件/直链）
	// O05：提交前严格锁检 privacy_exports 与 privacy_requests 终态；若已驳回/取消则中止并清理刚上传对象，绝不发就绪邮件。
	appOrigin := strings.TrimRight(strings.TrimSpace(w.AppOrigin), "/")
	if appOrigin == "" {
		appOrigin = "http://127.0.0.1:5173"
	}
	portalURL := appOrigin + "/account/privacy"
	abortedFinal := false
	err = tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
		var curState string
		var notifiedAt *time.Time
		if err := pgtx.QueryRow(ctx, `
			SELECT state, notified_at FROM privacy_exports WHERE id = $1 FOR UPDATE
		`, exportID).Scan(&curState, &notifiedAt); err != nil {
			return err
		}
		if curState == "cancelled" || curState == "deleted" || curState == "expired" || curState == "failed" {
			abortedFinal = true
			return nil
		}
		if prID != nil {
			var prState string
			if err := pgtx.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id = $1 FOR UPDATE`, *prID).Scan(&prState); err == nil {
				if prState == "rejected" || prState == "cancelled" {
					abortedFinal = true
					nextExpState := "failed"
					if prState == "cancelled" {
						nextExpState = "cancelled"
					}
					_, _ = pgtx.Exec(ctx, `
						UPDATE privacy_exports
						SET state = $2, lease_until = NULL, next_retry_at = NULL, error_code = $3, updated_at = $4
						WHERE id = $1
					`, exportID, nextExpState, prState, now)
					return nil
				}
			}
		}
		_, err := pgtx.Exec(ctx, `
			UPDATE privacy_exports
			SET state = 'ready',
			    storage_backend = $2,
			    storage_bucket = $3,
			    object_key = $4,
			    sha256 = $5,
			    size_bytes = $6,
			    uncompressed_bytes = $7,
			    encryption_alg = 'AES-256-GCM',
			    encryption_aad = $8,
			    lease_until = NULL,
			    next_retry_at = NULL,
			    error_code = '',
			    error_detail = '',
			    ready_at = $9,
			    expires_at = $10,
			    notified_at = COALESCE(notified_at, $9),
			    updated_at = $9
			WHERE id = $1
		`, exportID, w.Store.Backend(), w.Store.Bucket(), objKey, archive.SHA256Hex, archive.SizeBytes, archive.UncompressedBytes, string(aad), now, expiresAt)
		if err != nil {
			return err
		}
		if jobID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE jobs SET state = 'succeeded', progress = 100, expires_at = $2, error_code = NULL, updated_at = $3 WHERE id = $1`, *jobID, expiresAt, now)
		}
		if prID != nil {
			_, _ = pgtx.Exec(ctx, `UPDATE privacy_requests SET state = 'completed', finished_at = $2 WHERE id = $1 AND state NOT IN ('rejected', 'cancelled')`, *prID, now)
		}
		_, _ = audit.Record(ctx, pgtx, audit.Entry{
			ActorKind:  "system",
			Event:      "privacy.export_ready",
			ObjectKind: "privacy_export",
			ObjectID:   &exportID,
			RequestID:  "privacy_export:" + exportID.String(),
			Facts: map[string]any{
				"user_id":    userID.String(),
				"size_bytes": archive.SizeBytes,
				"sha256":     archive.SHA256Hex,
				"expires_at": expiresAt.UTC().Format(time.RFC3339),
			},
		})
		// 严格仅发送一次 export 通知邮件，且仅含登录后站内入口与有效期（绝无附件或签名直链）
		if notifiedAt == nil {
			if _, mErr := messaging.EnqueueUserMail(ctx, pgtx, w.Cipher, userID, messaging.MailRequest{
				TemplateKey: "export",
				BusinessKey: "privacy_export_ready:" + exportID.String(),
				ActionURL:   portalURL,
				Vars: map[string]string{
					"expires": expiresAt.UTC().Format("2006-01-02 15:04 UTC"),
				},
			}); mErr != nil {
				return mErr
			}
		}
		return nil
	})
	if err != nil {
		if w.Logger != nil {
			w.Logger.Error("提交个人数据导出任务结果失败", slog.String("export_id", exportID.String()), slog.String("error", err.Error()))
		}
		return true, failTask("export_commit_failed", "保存导出任务状态失败，请稍后重试或联系支持。", false)
	}
	if abortedFinal && objKey != "" && w.Store != nil && w.Store.Configured() {
		if delErr := w.Store.Delete(ctx, objKey); delErr != nil && !errors.Is(delErr, ErrExportStoreNotFound) && w.Logger != nil {
			w.Logger.Warn("清理已中止导出任务的残留对象失败", slog.String("export_id", exportID.String()), slog.String("error", delErr.Error()))
		}
	}
	return true, nil
}

// CleanupExpiredExports 清理已过期或所属账号已注销的导出密文对象并更新状态与审计。
// 06/O04：严格校验 storage_backend 与 storage_bucket 归属，绝不跨后端/跨桶误删或提前填 deleted_at；
// 07：事务内 FOR UPDATE OF e SKIP LOCKED 认领并设置租约，失败记录退避时间与错误原因，避免早年故障记录阻塞后续清理。
func (w *ExportWorker) CleanupExpiredExports(ctx context.Context, limit int) (int, error) {
	if limit <= 0 {
		limit = 50
	}
	now := w.nowUTC()
	leaseUntil := now.Add(w.effectiveCleanupLease())

	type target struct {
		id              uuid.UUID
		userID          uuid.UUID
		storageBackend  string
		storageBucket   string
		objKey          string
		curState        string
		userState       string
		cleanupAttempts int
	}
	var items []target

	// 1. 事务内按退避到期时间排序，FOR UPDATE OF e SKIP LOCKED 认领并写入清理租约。
	if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
		rows, err := pgtx.Query(ctx, `
			SELECT e.id, e.user_id, e.storage_backend, COALESCE(e.storage_bucket, ''), e.object_key, e.state, u.state, e.cleanup_attempts
			FROM privacy_exports e
			JOIN users u ON u.id = e.user_id
			WHERE e.deleted_at IS NULL
			  AND (
			      (e.state IN ('ready', 'expired') AND e.expires_at IS NOT NULL AND e.expires_at <= $1)
			      OR (u.state = 'closed' AND e.state IN ('queued', 'running', 'ready', 'expired', 'failed'))
			  )
			  AND (e.cleanup_next_retry_at IS NULL OR e.cleanup_next_retry_at <= $1)
			  AND (e.cleanup_lease_until IS NULL OR e.cleanup_lease_until <= $1)
			ORDER BY COALESCE(e.cleanup_next_retry_at, e.created_at) ASC, e.created_at ASC, e.id ASC
			LIMIT $2
			FOR UPDATE OF e SKIP LOCKED
		`, now, limit)
		if err != nil {
			return err
		}
		var claimedIDs []uuid.UUID
		for rows.Next() {
			var it target
			if err := rows.Scan(&it.id, &it.userID, &it.storageBackend, &it.storageBucket, &it.objKey, &it.curState, &it.userState, &it.cleanupAttempts); err != nil {
				rows.Close()
				return err
			}
			items = append(items, it)
			claimedIDs = append(claimedIDs, it.id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(claimedIDs) == 0 {
			return nil
		}
		_, err = pgtx.Exec(ctx, `
			UPDATE privacy_exports
			SET cleanup_lease_until = $2
			WHERE id = ANY($1)
		`, claimedIDs, leaseUntil)
		return err
	}); err != nil {
		return 0, err
	}

	if len(items) == 0 {
		return 0, nil
	}

	recordFailure := func(it target, errMsg string) {
		nextAttempt := it.cleanupAttempts + 1
		nextRetryAt := now.Add(w.cleanupBackoff(nextAttempt))
		if len(errMsg) > 240 {
			errMsg = errMsg[:240]
		}
		_, _ = w.Pool.Exec(ctx, `
			UPDATE privacy_exports
			SET state = CASE WHEN state IN ('ready', 'queued', 'running', 'failed') THEN 'expired' ELSE state END,
			    lease_until = NULL,
			    cleanup_attempts = cleanup_attempts + 1,
			    cleanup_next_retry_at = $2,
			    cleanup_lease_until = NULL,
			    cleanup_last_error = $3,
			    updated_at = $4
			WHERE id = $1 AND deleted_at IS NULL
		`, it.id, nextRetryAt, errMsg, now)
	}

	cleaned := 0
	for _, it := range items {
		recBackend := strings.ToLower(strings.TrimSpace(it.storageBackend))
		recBucket := strings.TrimSpace(it.storageBucket)
		if it.objKey != "" {
			if w.Store == nil || !w.Store.Configured() {
				recordFailure(it, "storage_unconfigured")
				if w.Logger != nil {
					w.Logger.Warn("导出存储未配置，已禁用下载但保留 deleted_at 待存储恢复后重试物理删除",
						slog.String("export_id", it.id.String()),
						slog.String("backend", recBackend),
						slog.String("bucket", recBucket),
					)
				}
				continue
			}
			curBackend := strings.ToLower(strings.TrimSpace(w.Store.Backend()))
			curBucket := strings.TrimSpace(w.Store.Bucket())
			if recBackend == "" {
				recordFailure(it, "storage_backend_mismatch")
				if w.Logger != nil {
					w.Logger.Warn("导出对象缺少存储后端记录，严禁调用当前 Store 删除并保留 deleted_at",
						slog.String("export_id", it.id.String()),
						slog.String("current_backend", curBackend),
					)
				}
				continue
			}
			var delErr error
			if bks, ok := w.Store.(BackendScopedExportStore); ok {
				delErr = bks.DeleteInBackend(ctx, recBackend, recBucket, it.objKey)
			} else if curBackend == "" || recBackend != curBackend {
				recordFailure(it, "storage_backend_mismatch")
				if w.Logger != nil {
					w.Logger.Warn("导出对象所属存储后端与当前配置不一致，严禁调用当前 Store 删除并保留 deleted_at",
						slog.String("export_id", it.id.String()),
						slog.String("recorded_backend", recBackend),
						slog.String("current_backend", curBackend),
					)
				}
				continue
			} else if recBackend == "s3" && recBucket != "" {
				if bs, ok := w.Store.(BucketScopedExportStore); ok {
					delErr = bs.DeleteInBucket(ctx, recBucket, it.objKey)
				} else if curBucket == "" || curBucket != recBucket {
					recordFailure(it, "storage_bucket_mismatch")
					if w.Logger != nil {
						w.Logger.Warn("导出对象所属存储桶与当前配置桶不一致且存储不支持按桶删除，保留 deleted_at 待人工或原桶恢复后清理",
							slog.String("export_id", it.id.String()),
							slog.String("recorded_bucket", recBucket),
							slog.String("current_bucket", curBucket),
						)
					}
					continue
				} else {
					delErr = w.Store.Delete(ctx, it.objKey)
				}
			} else {
				delErr = w.Store.Delete(ctx, it.objKey)
			}
			if delErr != nil && !errors.Is(delErr, ErrExportStoreNotFound) {
				recordFailure(it, delErr.Error())
				if w.Logger != nil {
					w.Logger.Warn("删除过期导出文件失败，已禁用下载并保留 deleted_at 待退避后重试",
						slog.String("export_id", it.id.String()),
						slog.String("backend", recBackend),
						slog.String("bucket", recBucket),
						slog.String("error", delErr.Error()),
					)
				}
				continue
			}
		}
		nextState := "expired"
		auditEvent := "privacy.export_expired"
		if it.userState == "closed" {
			nextState = "deleted"
			auditEvent = "privacy.export_deleted"
		}
		if err := tx.WithTx(ctx, w.Pool, func(pgtx pgx.Tx) error {
			tag, err := pgtx.Exec(ctx, `
				UPDATE privacy_exports
				SET state = $2,
				    lease_until = NULL,
				    cleanup_lease_until = NULL,
				    cleanup_next_retry_at = NULL,
				    cleanup_last_error = '',
				    deleted_at = $3,
				    updated_at = $3
				WHERE id = $1 AND deleted_at IS NULL
			`, it.id, nextState, now)
			if err != nil || tag.RowsAffected() != 1 {
				return err
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				ActorKind:  "system",
				Event:      auditEvent,
				ObjectKind: "privacy_export",
				ObjectID:   &it.id,
				RequestID:  "privacy_export_cleanup:" + it.id.String(),
				Facts: map[string]any{
					"user_id": it.userID.String(),
					"reason":  nextState,
					"backend": recBackend,
					"bucket":  recBucket,
				},
			})
			return nil
		}); err != nil {
			continue
		}
		cleaned++
	}
	return cleaned, nil
}
