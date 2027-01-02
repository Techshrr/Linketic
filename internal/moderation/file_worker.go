package moderation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/webhooks"
)

const fileScanSampleBytes = 64 * 1024

// FileScanPayload 对应 outbox 中 topic="file.scan" 的载荷结构。
type FileScanPayload struct {
	FileID      string `json:"file_id"`
	WorkspaceID string `json:"workspace_id"`
	Bucket      string `json:"bucket"`
	ObjectKey   string `json:"object_key"`
	Filename    string `json:"filename,omitempty"`
	MediaType   string `json:"media_type"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256"`
	ResourceID  string `json:"resource_id,omitempty"`
	CreatedBy   string `json:"created_by,omitempty"`
}

// FileWorker 处理物理文件扫描（file.scan）与过期分片上传清理。
type FileWorker struct {
	Pool            *pgxpool.Pool
	Redis           *goredis.Client
	Scanner         filescan.Scanner
	ScannerResolver func(ctx context.Context) (filescan.Scanner, string, error)
	Storage         *storage.Client
	Cipher          *crypto.Cipher
	AppOrigin       string
	WebOrigin       string
	EnableWebhooks  bool
	Logger          *slog.Logger
}

// HandleOutbox 处理单条 file.scan 事件。
func (w *FileWorker) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	var p FileScanPayload
	if err := json.Unmarshal(rec.Payload, &p); err != nil {
		return fmt.Errorf("malformed_file_scan_payload: %w", err)
	}
	fileID, err := uuid.Parse(p.FileID)
	if err != nil {
		return errors.New("invalid_file_id")
	}
	wsID, err := uuid.Parse(p.WorkspaceID)
	if err != nil {
		return errors.New("invalid_workspace_id")
	}

	// 从库中补齐权威文件元信息（避免信任可能缺省的 payload 字段）
	var (
		dbUploadID  uuid.UUID
		dbBucket    string
		dbObjectKey string
		dbFilename  string
		dbMediaType string
		dbSize      int64
		dbSHA256    string
		dbScan      string
		createdBy   uuid.UUID
	)
	err = w.Pool.QueryRow(ctx, `
		SELECT f.upload_id, f.bucket, f.object_key, f.filename, f.media_type, f.size_bytes, f.sha256, f.scan, u.created_by
		FROM files f
		JOIN uploads u ON u.id = f.upload_id AND u.workspace_id = f.workspace_id
		WHERE f.id = $1 AND f.workspace_id = $2
	`, fileID, wsID).Scan(&dbUploadID, &dbBucket, &dbObjectKey, &dbFilename, &dbMediaType, &dbSize, &dbSHA256, &dbScan, &createdBy)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	if dbScan == "clean" || dbScan == "rejected" {
		return nil
	}

	// 动态解析文件扫描器（若注入 ScannerResolver，解析失败严禁回落启动 w.Scanner，保持 pending 等待重试）
	activeScanner := w.Scanner
	activeMode := ""
	if w.ScannerResolver != nil {
		resolved, mode, rErr := w.ScannerResolver(ctx)
		if rErr != nil {
			return fmt.Errorf("file_scanner_resolve_failed: %w", rErr)
		}
		activeMode = mode
		activeScanner = resolved
	} else if activeScanner != nil {
		activeMode = activeScanner.Mode()
	}
	if activeScanner != nil {
		activeMode = activeScanner.Mode()
	}
	if activeMode == "" {
		activeMode = "disabled"
	}

	// 1. 头部 ≤64 KiB 仅用于快速魔数/主动网页格式识别；2. 若有对象存储则通过 OpenContent 流式全量扫描完整字节（P0-06）。
	var sample []byte
	var storageReadFailed bool
	var openContentFn func(context.Context) (io.ReadCloser, int64, error)
	if w.Storage != nil && w.Storage.Configured() {
		rCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		rc, _, gErr := w.Storage.GetObject(rCtx, dbBucket, dbObjectKey, fmt.Sprintf("bytes=0-%d", fileScanSampleBytes-1))
		if gErr == nil {
			sample, _ = io.ReadAll(io.LimitReader(rc, fileScanSampleBytes))
			_ = rc.Close()
		} else {
			storageReadFailed = true
			if w.Logger != nil {
				w.Logger.Warn("读取文件头部魔数样本失败，禁止放行",
					slog.String("file_id", fileID.String()),
					slog.String("error", gErr.Error()),
				)
			}
		}
		cancel()
		openContentFn = func(sctx context.Context) (io.ReadCloser, int64, error) {
			rcFull, meta, err := w.Storage.GetObject(sctx, dbBucket, dbObjectKey, "")
			if err != nil {
				return nil, 0, err
			}
			return rcFull, meta.ContentLength, nil
		}
	} else if dbSize > 0 && activeScanner != nil && activeMode != "fixture" {
		// 非 fixture 真实扫描模式下缺少对象存储读取能力时严禁假定 clean
		storageReadFailed = true
	}

	var scanRes filescan.ScanResult
	var scanErr error
	scannerDisabled := activeScanner == nil || activeMode == "disabled"
	if scannerDisabled {
		scanRes = filescan.ScanResult{Verdict: filescan.VerdictError, Provider: activeMode, Reason: "后台已停用或未配置文件安全扫描，保持待处理状态"}
	} else if storageReadFailed {
		scanRes = filescan.ScanResult{Verdict: filescan.VerdictError, Provider: activeMode, Reason: "无法完整读取待扫描对象，保持待处理状态等待重试"}
	} else {
		scanRes, scanErr = activeScanner.Scan(ctx, filescan.ScanRequest{
			FileID:      fileID.String(),
			WorkspaceID: wsID.String(),
			Filename:    dbFilename,
			MediaType:   dbMediaType,
			SizeBytes:   dbSize,
			SHA256:      dbSHA256,
			SampleBytes: sample,
			OpenContent: openContentFn,
		})
		if scanErr != nil && scanRes.Verdict == "" {
			scanRes = filescan.ScanResult{Verdict: filescan.VerdictError, Provider: activeMode, Reason: "文件扫描服务异常"}
		}
		// 若配置了对象存储且有非零字节，但未完成全量字节扫描，绝不标记 clean
		if scanRes.Verdict == filescan.VerdictClean && openContentFn != nil && dbSize > 0 && (!scanRes.FullScan || scanRes.BytesScanned != dbSize) {
			scanRes = filescan.ScanResult{
				Verdict:      filescan.VerdictError,
				Provider:     activeMode,
				Reason:       fmt.Sprintf("文件全量扫描未完成（已扫 %d / 期望 %d）", scanRes.BytesScanned, dbSize),
				BytesScanned: scanRes.BytesScanned,
			}
		}
	}
	// 纵深防御：即使扩展名被伪装，也拦截常见主动网页与可执行魔数
	if scanRes.Verdict == filescan.VerdictClean && hasDangerousMagicBytes(sample) {
		scanRes = filescan.ScanResult{Verdict: filescan.VerdictRejected, Provider: activeMode, Reason: "文件内容魔数命中危险可执行或主动网页类型", BytesScanned: scanRes.BytesScanned, FullScan: scanRes.FullScan}
	}

	// 预查该上传/文件的 bytes_stored 权威预占记录（若有）
	reserveKey, reservePeriod := w.findBytesReservation(ctx, wsID, dbUploadID, fileID)

	var wakeResIDs []string
	targetDigest := crypto.SHA256Bytes([]byte(dbSHA256))

	txErr := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
		wakeResIDs = wakeResIDs[:0]
		ls := tx.LockSet{
			Workspaces: []uuid.UUID{wsID},
		}
		if reservePeriod != "" {
			ls.UsageBuckets = []tx.UsageBucketKey{
				{WorkspaceID: wsID, Metric: "bytes_stored", PeriodKey: reservePeriod},
			}
		}
		if err := tx.Acquire(ctx, pgtx, ls); err != nil {
			return err
		}

		shouldInsertScan := true
		if scannerDisabled {
			var hasDisabledScan bool
			_ = pgtx.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM scans
					WHERE file_id = $1 AND provider = $2 AND verdict = 'error'
				)
			`, fileID, scanRes.Provider).Scan(&hasDisabledScan)
			shouldInsertScan = !hasDisabledScan
		}
		if shouldInsertScan {
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO scans (id, file_id, version, target_digest, provider, verdict)
				VALUES ($1, $2, 1, $3, $4, $5)
			`, id.NewV7(), fileID, targetDigest, scanRes.Provider, string(scanRes.Verdict)); err != nil {
				return err
			}
		}

		var curScan string
		if err := pgtx.QueryRow(ctx, `
			SELECT scan FROM files WHERE id = $1 AND workspace_id = $2 FOR UPDATE
		`, fileID, wsID).Scan(&curScan); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		if curScan == "clean" || curScan == "rejected" {
			return nil
		}

		newScan := string(scanRes.Verdict)
		if scanRes.Verdict != filescan.VerdictError {
			if _, err := pgtx.Exec(ctx, `
				UPDATE files SET scan = $3 WHERE id = $1 AND workspace_id = $2
			`, fileID, wsID, newScan); err != nil {
				return err
			}
		} else {
			// P0-06：读取或扫描异常保持 files.scan='pending'（绝不放行），并在事务后返回错误触发 outbox 重试
			newScan = "pending"
		}

		noticeKey := "file_scan_clean"
		switch scanRes.Verdict {
		case filescan.VerdictClean:
			if reserveKey != "" && reservePeriod != "" {
				if err := finalizeBytesReservation(ctx, pgtx, wsID, dbUploadID, fileID, reservePeriod, dbSize, true); err != nil {
					return err
				}
			}
			if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, webhooks.EventFileScanned, webhooks.FileScannedKey(fileID), map[string]any{
				"event":        webhooks.EventFileScanned,
				"workspace_id": wsID.String(),
				"file_id":      fileID.String(),
				"media_type":   dbMediaType,
				"size_bytes":   dbSize,
				"scan":         "clean",
			}); err != nil {
				return err
			}
		case filescan.VerdictRejected:
			noticeKey = "file_scan_rejected"
			if reserveKey != "" && reservePeriod != "" {
				if err := finalizeBytesReservation(ctx, pgtx, wsID, dbUploadID, fileID, reservePeriod, dbSize, false); err != nil {
					return err
				}
			}
			if err := webhooks.EnqueueEvent(ctx, pgtx, w.EnableWebhooks, wsID, webhooks.EventFileRejected, webhooks.FileRejectedKey(fileID), map[string]any{
				"event":        webhooks.EventFileRejected,
				"workspace_id": wsID.String(),
				"file_id":      fileID.String(),
				"media_type":   dbMediaType,
				"size_bytes":   dbSize,
				"scan":         "rejected",
			}); err != nil {
				return err
			}
			// 校验可选通知偏好（resource_moderation）并幂等入队 scan_rejected 邮件
			if w.Cipher != nil {
				appealBase := strings.TrimRight(strings.TrimSpace(w.AppOrigin), "/")
				if appealBase == "" {
					appealBase = "http://127.0.0.1:5173"
				}
				reasonText := strings.TrimSpace(scanRes.Reason)
				if reasonText == "" {
					reasonText = "未通过安全策略校验"
				}
				wsCopy := wsID
				_, _ = messaging.EnqueueUserMail(ctx, pgtx, w.Cipher, createdBy, messaging.MailRequest{
					WorkspaceID:      &wsCopy,
					TemplateKey:      "scan_rejected",
					BusinessKey:      "scan_rejected:" + fileID.String(),
					ActionURL:        appealBase + "/appeals",
					OptionalCategory: "resource_moderation",
					Vars: map[string]string{
						"reason": reasonText,
						"ref":    fileID.String(),
					},
				})
			}
			// 若已有资源引用该文件，立即暂停并写 edge_changes 撤下
			rows, err := pgtx.Query(ctx, `
				UPDATE resources
				SET state = CASE WHEN state <> 'deleted' THEN 'paused' ELSE state END,
				    review = 'blocked',
				    policy_version = policy_version + 1,
				    updated_at = now()
				WHERE file_id = $1 AND workspace_id = $2
				RETURNING id, policy_version
			`, fileID, wsID)
			if err != nil {
				return err
			}
			type resBump struct {
				id uuid.UUID
				pv int64
			}
			var bumped []resBump
			for rows.Next() {
				var rb resBump
				if err := rows.Scan(&rb.id, &rb.pv); err == nil {
					bumped = append(bumped, rb)
				}
			}
			rows.Close()
			for _, rb := range bumped {
				_, _ = pgtx.Exec(ctx, `
					INSERT INTO edge_changes (entity, entity_id, version, effect)
					VALUES ('resource', $1, $2, 'invalidate')
					ON CONFLICT (entity, entity_id, version) DO NOTHING
				`, rb.id, rb.pv)
				wakeResIDs = append(wakeResIDs, rb.id.String())
			}
		default:
			noticeKey = "file_scan_error"
		}

		shouldNotify := true
		shouldAudit := true
		if scanRes.Verdict == filescan.VerdictError {
			if scannerDisabled {
				// filescan 停用/未配置：同 file_id 最多写一次通知与审计，防止刷屏
				var hasNotice bool
				_ = pgtx.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM notifications
						WHERE user_id = $1 AND template_key = 'file_scan_error'
						  AND params->>'file_id' = $2
					)
				`, createdBy, fileID.String()).Scan(&hasNotice)
				shouldNotify = !hasNotice
				var hasAudit bool
				_ = pgtx.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM audit_log
						WHERE workspace_id = $1 AND event = 'file.scanned'
						  AND object_kind = 'file' AND object_id = $2
					)
				`, wsID, fileID).Scan(&hasAudit)
				shouldAudit = !hasAudit
			} else {
				// 瞬时故障：10 分钟内对同 file_id 去重通知与审计，避免每分钟刷屏
				var hasRecentNotice bool
				_ = pgtx.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM notifications
						WHERE user_id = $1 AND template_key = 'file_scan_error'
						  AND params->>'file_id' = $2
						  AND created_at >= now() - interval '10 minutes'
					)
				`, createdBy, fileID.String()).Scan(&hasRecentNotice)
				shouldNotify = !hasRecentNotice
				var hasRecentAudit bool
				_ = pgtx.QueryRow(ctx, `
					SELECT EXISTS(
						SELECT 1 FROM audit_log
						WHERE workspace_id = $1 AND event = 'file.scanned'
						  AND object_kind = 'file' AND object_id = $2
						  AND created_at >= now() - interval '10 minutes'
					)
				`, wsID, fileID).Scan(&hasRecentAudit)
				shouldAudit = !hasRecentAudit
			}
		}

		if shouldNotify {
			paramsBytes, _ := json.Marshal(map[string]string{
				"file_id":  fileID.String(),
				"filename": dbFilename,
				"reason":   scanRes.Reason,
			})
			_, _ = pgtx.Exec(ctx, `
				INSERT INTO notifications (id, user_id, template_key, params)
				VALUES ($1, $2, $3, $4)
			`, id.NewV7(), createdBy, noticeKey, paramsBytes)
		}

		if shouldAudit {
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &wsID,
				ActorKind:   "system",
				Event:       "file.scanned",
				ObjectKind:  "file",
				ObjectID:    &fileID,
				RequestID:   rec.BusinessKey,
				Facts: map[string]any{
					"verdict":       newScan,
					"provider":      scanRes.Provider,
					"bytes":         dbSize,
					"bytes_scanned": scanRes.BytesScanned,
					"full_scan":     scanRes.FullScan,
				},
			})
		}
		return nil
	})
	if txErr != nil {
		return txErr
	}
	if scannerDisabled {
		// 停用或未配置文件扫描时保持 pending，写完一次提示后直接完结 outbox 任务避免无限重试刷屏
		return nil
	}
	if scanRes.Verdict == filescan.VerdictError {
		return fmt.Errorf("file_scan_retryable: %s", scanRes.Reason)
	}

	if w.Redis != nil {
		for _, rid := range wakeResIDs {
			_ = w.Redis.Publish(ctx, resources.EdgeWakeupChannel, rid).Err()
		}
	}
	if w.Logger != nil {
		w.Logger.Info("文件安全扫描完成",
			slog.String("file_id", fileID.String()),
			slog.String("verdict", string(scanRes.Verdict)),
			slog.Int64("size_bytes", dbSize),
		)
	}
	return nil
}

// CleanupExpiredUploads 定时扫描并清理已过期的未完成分片上传及超时僵死 completing 记录，幂等释放预占额度（AT-037）。
func (w *FileWorker) CleanupExpiredUploads(ctx context.Context, limit int) (int, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := w.Pool.Query(ctx, `
		SELECT id, workspace_id, object_key, provider_upload, declared_bytes, state
		FROM uploads
		WHERE (expires_at < now() AND state IN ('initiating', 'initiated', 'uploading'))
		   OR (expires_at < now() - interval '15 minutes' AND state = 'completing')
		ORDER BY expires_at ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return 0, err
	}
	type expiredRow struct {
		id             uuid.UUID
		wsID           uuid.UUID
		objectKey      string
		providerUpload *string
		declaredBytes  int64
		state          string
	}
	var list []expiredRow
	for rows.Next() {
		var r expiredRow
		if err := rows.Scan(&r.id, &r.wsID, &r.objectKey, &r.providerUpload, &r.declaredBytes, &r.state); err == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	cleaned := 0
	for _, up := range list {
		// 先在事务外幂等终止 S3 Multipart 上传；僵死 completing 记录同时清理可能已合并的孤儿对象
		if w.Storage != nil && w.Storage.Configured() {
			if up.providerUpload != nil && strings.TrimSpace(*up.providerUpload) != "" {
				aCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				err := w.Storage.AbortMultipartUpload(aCtx, w.Storage.DefaultBucket(), up.objectKey, *up.providerUpload)
				cancel()
				if err != nil && up.state != "completing" && w.Logger != nil {
					w.Logger.Warn("终止过期分片上传失败，将在后续周期重试",
						slog.String("upload_id", up.id.String()),
						slog.String("error", err.Error()),
					)
					continue
				}
			}
			if up.state == "completing" {
				dCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				_ = w.Storage.DeleteObject(dCtx, w.Storage.DefaultBucket(), up.objectKey)
				cancel()
			}
		}

		reserveKey, reservePeriod := w.findBytesReservation(ctx, up.wsID, up.id, uuid.Nil)
		var didClean bool
		err := tx.WithRetry(ctx, w.Pool, 3, func(pgtx pgx.Tx) error {
			ls := tx.LockSet{Workspaces: []uuid.UUID{up.wsID}}
			if reservePeriod != "" {
				ls.UsageBuckets = []tx.UsageBucketKey{
					{WorkspaceID: up.wsID, Metric: "bytes_stored", PeriodKey: reservePeriod},
				}
			}
			if err := tx.Acquire(ctx, pgtx, ls); err != nil {
				return err
			}
			tag, err := pgtx.Exec(ctx, `
				UPDATE uploads SET state = 'expired'
				WHERE id = $1 AND workspace_id = $2
				  AND (
				    (expires_at < now() AND state IN ('initiating', 'initiated', 'uploading'))
				    OR (expires_at < now() - interval '15 minutes' AND state = 'completing')
				  )
			`, up.id, up.wsID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return nil
			}
			if reserveKey != "" && reservePeriod != "" {
				if err := finalizeBytesReservation(ctx, pgtx, up.wsID, up.id, uuid.Nil, reservePeriod, up.declaredBytes, false); err != nil {
					return err
				}
			}
			_, _ = audit.Record(ctx, pgtx, audit.Entry{
				WorkspaceID: &up.wsID,
				ActorKind:   "system",
				Event:       "upload.expired",
				ObjectKind:  "upload",
				ObjectID:    &up.id,
				RequestID:   "upload_cleanup:" + up.id.String(),
				Facts: map[string]any{
					"declared_bytes": up.declaredBytes,
				},
			})
			didClean = true
			return nil
		})
		if err != nil && w.Logger != nil {
			w.Logger.Warn("清理过期上传记录事务失败", slog.String("upload_id", up.id.String()), slog.String("error", err.Error()))
			continue
		}
		if didClean {
			cleaned++
		}
	}
	return cleaned, nil
}

func (w *FileWorker) findBytesReservation(ctx context.Context, wsID, uploadID, fileID uuid.UUID) (eventKey, periodKey string) {
	candidates := []string{
		"reserve_file:" + uploadID.String(),
		"reserve:upload:" + uploadID.String(),
		"reserve:" + uploadID.String(),
	}
	if fileID != uuid.Nil {
		candidates = append(candidates, "reserve_file:"+fileID.String(), "reserve:"+fileID.String())
	}
	err := w.Pool.QueryRow(ctx, `
		SELECT event_key, period_key
		FROM usage_ledger
		WHERE workspace_id = $1 AND metric = 'bytes_stored'
		  AND event_key = ANY($2)
		LIMIT 1
	`, wsID, candidates).Scan(&eventKey, &periodKey)
	if err != nil {
		return "", ""
	}
	return eventKey, periodKey
}

func finalizeBytesReservation(ctx context.Context, pgtx pgx.Tx, wsID, uploadID, fileID uuid.UUID, periodKey string, sizeBytes int64, settle bool) error {
	baseID := uploadID.String()
	settleKey := "settle_file:" + baseID
	if fileID != uuid.Nil {
		settleKey = "settle_file:" + fileID.String()
	}
	releaseKey := "release_file:" + baseID
	checkKeys := []string{
		settleKey,
		releaseKey,
		"settle_file:" + baseID,
		"settle:upload:" + baseID,
		"release:upload:" + baseID,
		"settle:" + baseID,
		"release:" + baseID,
	}
	if fileID != uuid.Nil {
		checkKeys = append(checkKeys, "settle:"+fileID.String(), "release:"+fileID.String(), "release_file:"+fileID.String())
	}

	var exists bool
	if err := pgtx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM usage_ledger
			WHERE workspace_id = $1 AND metric = 'bytes_stored'
			  AND event_key = ANY($2)
		)
	`, wsID, checkKeys).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}

	if settle {
		tag, err := pgtx.Exec(ctx, `
			INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
			VALUES ($1, $2, 'bytes_stored', $3, $4, $5, $6)
			ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
		`, id.NewV7(), wsID, periodKey, settleKey, sizeBytes, -sizeBytes)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		_, err = pgtx.Exec(ctx, `
			UPDATE usage_buckets
			SET used = used + $3,
			    reserved = GREATEST(0, reserved - $3)
			WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
		`, wsID, periodKey, sizeBytes)
		return err
	}

	tag, err := pgtx.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'bytes_stored', $3, $4, 0, $5)
		ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
	`, id.NewV7(), wsID, periodKey, releaseKey, -sizeBytes)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	_, err = pgtx.Exec(ctx, `
		UPDATE usage_buckets
		SET reserved = GREATEST(0, reserved - $3)
		WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
	`, wsID, periodKey, sizeBytes)
	return err
}

func hasDangerousMagicBytes(sample []byte) bool {
	if len(sample) == 0 {
		return false
	}
	// PE 可执行文件 ("MZ") 或 ELF 可执行文件
	if len(sample) >= 2 && sample[0] == 'M' && sample[1] == 'Z' {
		return true
	}
	if len(sample) >= 4 && sample[0] == 0x7f && sample[1] == 'E' && sample[2] == 'L' && sample[3] == 'F' {
		return true
	}
	if len(sample) >= 2 && sample[0] == '#' && sample[1] == '!' {
		return true
	}
	head := strings.ToLower(strings.TrimSpace(string(bytes.TrimPrefix(sample, []byte{0xef, 0xbb, 0xbf}))))
	if len(head) > 512 {
		head = head[:512]
	}
	if strings.HasPrefix(head, "<!doctype html") || strings.HasPrefix(head, "<html") || strings.HasPrefix(head, "<svg") || strings.HasPrefix(head, "<script") {
		return true
	}
	if strings.HasPrefix(head, "<?xml") && strings.Contains(head, "<svg") {
		return true
	}
	return false
}
