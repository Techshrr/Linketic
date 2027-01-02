package webhooks

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

const (
	defaultMaxAttempts    = 5
	defaultMaxEventAge    = 24 * time.Hour
	defaultRequestTimeout = 5 * time.Second
	minRetryDelay         = 100 * time.Millisecond
)

var defaultBackoffSchedule = []time.Duration{
	5 * time.Second,
	30 * time.Second,
	2 * time.Minute,
	10 * time.Minute,
}

// Dispatcher 消费 webhook.dispatch 队列并维护每端点独立的重试、死信、重放与双签轮换状态机。
type Dispatcher struct {
	Pool            *pgxpool.Pool
	Cipher          *crypto.Cipher
	Enabled         bool
	HTTPClient      *http.Client
	BackoffSchedule []time.Duration
	MaxAttempts     int
	MaxEventAge     time.Duration
	Logger          *slog.Logger
	Now             func() time.Time
}

type deliveryRow struct {
	endpointID          uuid.UUID
	url                 string
	secretCipher        []byte
	prevSecretCipher    []byte
	prevSecretExpiresAt *time.Time
	keyVersion          int
	events              []string
	active              bool
	attempts            int
	nextAt              *time.Time
}

type attemptRecord struct {
	AttemptID    uuid.UUID
	EndpointID   uuid.UUID
	EventID      uuid.UUID
	HTTPStatus   *int
	ErrorCode    string
	IsReplay     bool
	ReplayedBy   uuid.UUID
	ReplayReason string
	AttemptedAt  time.Time
}

func (d *Dispatcher) nowUTC() time.Time {
	if d.Now != nil {
		return d.Now().UTC()
	}
	return time.Now().UTC()
}

func (d *Dispatcher) maxAttempts() int {
	if d.MaxAttempts > 0 {
		return d.MaxAttempts
	}
	return defaultMaxAttempts
}

func (d *Dispatcher) maxEventAge() time.Duration {
	if d.MaxEventAge > 0 {
		return d.MaxEventAge
	}
	return defaultMaxEventAge
}

func (d *Dispatcher) backoffForAttempt(attempt int) time.Duration {
	sched := d.BackoffSchedule
	if len(sched) == 0 {
		sched = defaultBackoffSchedule
	}
	idx := attempt - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sched) {
		idx = len(sched) - 1
	}
	delay := sched[idx]
	if delay < minRetryDelay {
		return minRetryDelay
	}
	return delay
}

func (d *Dispatcher) httpClient() *http.Client {
	if d.HTTPClient != nil {
		return d.HTTPClient
	}
	return NewSafeHTTPClient(defaultRequestTimeout)
}

func containsEvent(events []string, target string) bool {
	for _, ev := range events {
		if strings.TrimSpace(ev) == target {
			return true
		}
	}
	return false
}

// CleanupExpiredPreviousSecrets 清理已过过渡期的旧密钥密文，减少历史密钥留存面。
func CleanupExpiredPreviousSecrets(ctx context.Context, pool *pgxpool.Pool, now time.Time) (int64, error) {
	if pool == nil {
		return 0, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	tag, err := pool.Exec(ctx, `
		UPDATE webhook_endpoints
		SET prev_secret_cipher = NULL,
		    prev_secret_expires_at = NULL
		WHERE prev_secret_cipher IS NOT NULL
		  AND prev_secret_expires_at IS NOT NULL
		  AND prev_secret_expires_at <= $1
	`, now.UTC())
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// HandleOutbox 处理单条 webhook.dispatch 事件（同时承载常规事件与人工显式重放，零第二套调度器）。
// 内部自主维护 outbox 终态与精准退避 available_at；仅在数据库异常等需兜底重放的场景返回非 nil error。
func (d *Dispatcher) HandleOutbox(ctx context.Context, rec outbox.Record) error {
	now := d.nowUTC()

	// 解析最小载荷（用于校验与必要时补充 suppressed 终态摘要）
	var p outboxPayload
	parseErr := json.Unmarshal(rec.Payload, &p)

	// 1. 总开关关闭：绝不外发，并彻底清空遗留未完结积压。
	if !d.Enabled {
		if err := d.finalizeEvent(ctx, rec, now, ErrDisabled.Error(), parseErr == nil, p); err != nil {
			return err
		}
		if d.Logger != nil {
			d.Logger.Info("Webhook 投递总开关已关闭，已终结遗留任务避免积压",
				slog.String("event_id", rec.ID.String()),
				slog.String("business_key", rec.BusinessKey),
			)
		}
		return nil
	}

	// 2. 载荷合法性校验。
	if parseErr != nil {
		return d.finalizeEvent(ctx, rec, now, "webhook_invalid_payload", false, p)
	}
	eventName := strings.TrimSpace(p.Event)
	if !AllowedEvents[eventName] {
		return d.finalizeEvent(ctx, rec, now, "webhook_invalid_event", false, p)
	}
	wsID, err := uuid.Parse(strings.TrimSpace(p.WorkspaceID))
	if err != nil && rec.WorkspaceID != nil {
		wsID = *rec.WorkspaceID
		err = nil
	}
	if err != nil || wsID == uuid.Nil {
		return d.finalizeEvent(ctx, rec, now, "webhook_invalid_workspace", false, p)
	}

	// 2b. 若为人工显式重放，解析重放控制元数据（严格锁定目标端点与原事件 ID）。
	var (
		isReplay         bool
		originalEventID  = rec.ID
		targetEndpointID uuid.UUID
		presetAttemptID  uuid.UUID
		replayedBy       uuid.UUID
		replayReason     string
	)
	if p.Replay != nil && p.Replay.IsReplay {
		isReplay = true
		origParsed, err1 := uuid.Parse(strings.TrimSpace(p.Replay.OriginalEventID))
		epParsed, err2 := uuid.Parse(strings.TrimSpace(p.Replay.TargetEndpointID))
		if err1 != nil || err2 != nil || origParsed == uuid.Nil || epParsed == uuid.Nil {
			return d.finalizeEvent(ctx, rec, now, "webhook_invalid_payload", false, p)
		}
		originalEventID = origParsed
		targetEndpointID = epParsed
		if rawAtt := strings.TrimSpace(p.Replay.AttemptID); rawAtt != "" {
			if parsedAtt, aErr := uuid.Parse(rawAtt); aErr == nil {
				presetAttemptID = parsedAtt
			}
		}
		if rawActor := strings.TrimSpace(p.Replay.ReplayedBy); rawActor != "" {
			if parsedActor, uErr := uuid.Parse(rawActor); uErr == nil {
				replayedBy = parsedActor
			}
		}
		replayReason = strings.TrimSpace(p.Replay.ReplayReason)
	}

	// 3. 陈旧队列记录丢弃（防重开开关或长期故障恢复时群发历史事件）。
	// 人工显式重放以重放任务自身的 created_at 判断排队超时，原事件 7 天保留期已在 API 层把关。
	if !rec.CreatedAt.IsZero() && now.Sub(rec.CreatedAt) > d.maxEventAge() {
		if err := d.finalizeEvent(ctx, rec, now, "webhook_event_expired", false, p); err != nil {
			return err
		}
		if d.Logger != nil {
			d.Logger.Warn("Webhook 事件超出最大允许龄期，已标终态放弃投递",
				slog.String("event_id", rec.ID.String()),
				slog.String("event", eventName),
				slog.String("business_key", rec.BusinessKey),
			)
		}
		return nil
	}

	// 4. 首次领取时登记当前匹配且活跃的端点；重放仅确保单一目标端点行存在，绝不扇出给其他端点。
	if isReplay {
		if err := d.ensureInitialReplayDelivery(ctx, targetEndpointID, rec.ID, originalEventID, presetAttemptID); err != nil {
			return err
		}
	} else {
		if err := d.ensureInitialDeliveries(ctx, rec.ID, wsID, eventName); err != nil {
			return err
		}
	}

	// 5. 加载本事件尚未终结的投递行。
	pending, err := d.loadPendingDeliveries(ctx, rec.ID)
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		return d.finishOutboxOnly(ctx, rec.ID, now)
	}

	// 6. 构造顶层带稳定原事件 id 的脱敏 JSON 载荷（与 X-Linketic-Delivery 严格一致，供接收方去重）。
	occurredAt := strings.TrimSpace(p.OccurredAt)
	if occurredAt == "" {
		if !rec.CreatedAt.IsZero() {
			occurredAt = rec.CreatedAt.UTC().Format(time.RFC3339)
		} else {
			occurredAt = now.Format(time.RFC3339)
		}
	}
	cleanData := SanitizeData(p.Data)
	cleanData["occurred_at"] = occurredAt
	env := Envelope{
		ID:          originalEventID.String(),
		Event:       eventName,
		OccurredAt:  occurredAt,
		WorkspaceID: wsID.String(),
		Data:        cleanData,
	}
	bodyBytes, err := json.Marshal(env)
	if err != nil {
		return d.finalizeEvent(ctx, rec, now, "webhook_marshal_failed", false, p)
	}

	client := d.httpClient()
	maxAtt := d.maxAttempts()
	var (
		minNextAt   time.Time
		hasRetry    bool
		lastErrCode string
	)
	recordNext := func(t time.Time) {
		if !hasRetry || t.Before(minNextAt) {
			minNextAt = t
			hasRetry = true
		}
	}

	for _, row := range pending {
		if !row.active {
			if err := d.finishSuppressedRow(ctx, row.endpointID, rec.ID, "endpoint_inactive", now); err != nil {
				return err
			}
			continue
		}
		// 人工重放在实际外发前再次复核端点仍订阅该事件（防止排队期间取消订阅仍被外发）。
		if isReplay && !containsEvent(row.events, eventName) {
			if err := d.finishSuppressedRow(ctx, row.endpointID, rec.ID, "event_unsubscribed", now); err != nil {
				return err
			}
			continue
		}
		if row.nextAt != nil && row.nextAt.After(now) {
			recordNext(row.nextAt.UTC())
			continue
		}

		// 首次人工重放尝试沿用 API 返回与审计记录的 attempt_id；后续重试生成全新 attempt_id。
		attemptID := id.NewV7()
		if isReplay && row.attempts == 0 && presetAttemptID != uuid.Nil {
			attemptID = presetAttemptID
		}

		if d.Cipher == nil {
			code := "decrypt_failed"
			lastErrCode = code
			nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, originalEventID, attemptID, row.attempts+1, maxAtt, nil, code, isReplay, replayedBy, replayReason, now)
			if !exhausted {
				recordNext(nextAt)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			continue
		}

		secretBytes, decErr := d.Cipher.Decrypt(row.secretCipher, AAD(row.endpointID))
		if decErr != nil || len(secretBytes) == 0 {
			code := "decrypt_failed"
			lastErrCode = code
			nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, originalEventID, attemptID, row.attempts+1, maxAtt, nil, code, isReplay, replayedBy, replayReason, now)
			if !exhausted {
				recordNext(nextAt)
			}
			if d.Logger != nil {
				d.Logger.Warn("Webhook 端点密钥解密失败",
					slog.String("endpoint_id", row.endpointID.String()),
					slog.String("event_id", originalEventID.String()),
					slog.String("attempt_id", attemptID.String()),
				)
			}
			continue
		}
		secret := string(secretBytes)
		clear(secretBytes)

		// 仅在旧密钥存在且仍在过渡有效期内时解密并附加双签。
		prevSecret := ""
		if len(row.prevSecretCipher) > 0 && row.prevSecretExpiresAt != nil && now.Before(row.prevSecretExpiresAt.UTC()) {
			prevBytes, pErr := d.Cipher.Decrypt(row.prevSecretCipher, AAD(row.endpointID))
			if pErr == nil && len(prevBytes) > 0 {
				prevSecret = string(prevBytes)
				clear(prevBytes)
			} else if d.Logger != nil {
				d.Logger.Warn("Webhook 端点旧密钥解密失败，仅使用当前主密钥签名",
					slog.String("endpoint_id", row.endpointID.String()),
					slog.String("event_id", originalEventID.String()),
				)
			}
		}

		reqTimeout := defaultRequestTimeout
		if client.Timeout > 0 {
			reqTimeout = client.Timeout
		}
		sendCtx, cancel := context.WithTimeout(ctx, reqTimeout)
		statusCode, sendErr := DeliverSigned(sendCtx, client, DeliveryRequest{
			EndpointID:     row.endpointID,
			EventID:        originalEventID,
			AttemptID:      attemptID,
			EventName:      eventName,
			TargetURL:      row.url,
			Secret:         secret,
			PreviousSecret: prevSecret,
			KeyVersion:     row.keyVersion,
			Payload:        bodyBytes,
			Now:            now,
		})
		cancel()

		if sendErr == nil && statusCode >= 200 && statusCode < 300 {
			sc := statusCode
			if err := d.recordDeliverySuccess(ctx, row.endpointID, rec.ID, originalEventID, attemptID, row.attempts+1, sc, isReplay, replayedBy, replayReason, now); err != nil {
				return err
			}
			continue
		}

		var httpStatus *int
		code := classifyDeliveryError(sendErr, statusCode)
		if sendErr == nil && statusCode > 0 {
			sc := statusCode
			httpStatus = &sc
		}
		lastErrCode = code
		newAttempts := row.attempts + 1
		nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, originalEventID, attemptID, newAttempts, maxAtt, httpStatus, code, isReplay, replayedBy, replayReason, now)
		if !exhausted {
			recordNext(nextAt)
		}
		if d.Logger != nil {
			d.Logger.Warn("Webhook 投递未成功",
				slog.String("endpoint_id", row.endpointID.String()),
				slog.String("event_id", originalEventID.String()),
				slog.String("attempt_id", attemptID.String()),
				slog.String("event", eventName),
				slog.Int("attempts", newAttempts),
				slog.Bool("is_replay", isReplay),
				slog.Bool("dead_letter", exhausted),
				slog.String("error_code", code),
			)
		}
	}

	// 7. 依据本事件剩余未完结端点决定 outbox 终态或精确退避重放。
	var remaining int
	if err := d.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM deliveries WHERE event_id = $1 AND finished_at IS NULL
	`, rec.ID).Scan(&remaining); err != nil {
		return err
	}
	if remaining == 0 {
		return d.finishOutboxOnly(ctx, rec.ID, now)
	}

	retryAfter := d.backoffForAttempt(1)
	if hasRetry {
		diff := minNextAt.Sub(now)
		if diff < minRetryDelay {
			diff = minRetryDelay
		}
		retryAfter = diff
	}
	if lastErrCode == "" {
		lastErrCode = "webhook_retry_pending"
	}
	return outbox.MarkFailed(ctx, d.Pool, rec.ID, lastErrCode, retryAfter)
}

func classifyDeliveryError(err error, statusCode int) string {
	if err != nil {
		if errors.Is(err, ErrUnsafeURL) {
			return "unsafe_url"
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return "request_timeout"
		}
		return "delivery_error"
	}
	switch {
	case statusCode >= 500:
		return "http_5xx"
	case statusCode >= 400:
		return "http_4xx"
	case statusCode >= 300:
		return "http_3xx"
	default:
		return "http_unexpected"
	}
}

func (d *Dispatcher) ensureInitialReplayDelivery(ctx context.Context, endpointID, replayEventID, originalEventID, presetAttemptID uuid.UUID) error {
	var attArg any
	if presetAttemptID != uuid.Nil {
		attArg = presetAttemptID
	}
	_, err := d.Pool.Exec(ctx, `
		INSERT INTO deliveries (endpoint_id, event_id, attempts, last_attempt_id, replayed_from_event_id)
		VALUES ($1, $2, 0, $3, $4)
		ON CONFLICT (endpoint_id, event_id) DO NOTHING
	`, endpointID, replayEventID, attArg, originalEventID)
	return err
}

func (d *Dispatcher) ensureInitialDeliveries(ctx context.Context, eventID, wsID uuid.UUID, eventName string) error {
	return tx.WithTx(ctx, d.Pool, func(pgtx pgx.Tx) error {
		var existing int
		if err := pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM deliveries WHERE event_id = $1`, eventID).Scan(&existing); err != nil {
			return err
		}
		if existing > 0 {
			return nil
		}
		rows, err := pgtx.Query(ctx, `
			SELECT id
			FROM webhook_endpoints
			WHERE workspace_id = $1 AND active = true AND $2 = ANY(events)
			ORDER BY id
		`, wsID, eventName)
		if err != nil {
			return err
		}
		var eids []uuid.UUID
		for rows.Next() {
			var eid uuid.UUID
			if scanErr := rows.Scan(&eid); scanErr != nil {
				rows.Close()
				return scanErr
			}
			eids = append(eids, eid)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, eid := range eids {
			if _, err := pgtx.Exec(ctx, `
				INSERT INTO deliveries (endpoint_id, event_id, attempts)
				VALUES ($1, $2, 0)
				ON CONFLICT (endpoint_id, event_id) DO NOTHING
			`, eid, eventID); err != nil {
				return err
			}
		}
		return nil
	})
}

func (d *Dispatcher) loadPendingDeliveries(ctx context.Context, eventID uuid.UUID) ([]deliveryRow, error) {
	rows, err := d.Pool.Query(ctx, `
		SELECT d.endpoint_id, e.url, e.secret_cipher, e.prev_secret_cipher, e.prev_secret_expires_at,
		       e.key_version, e.events, e.active, d.attempts, d.next_at
		FROM deliveries d
		JOIN webhook_endpoints e ON e.id = d.endpoint_id
		WHERE d.event_id = $1 AND d.finished_at IS NULL
		ORDER BY d.endpoint_id
	`, eventID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []deliveryRow
	for rows.Next() {
		var r deliveryRow
		if err := rows.Scan(
			&r.endpointID,
			&r.url,
			&r.secretCipher,
			&r.prevSecretCipher,
			&r.prevSecretExpiresAt,
			&r.keyVersion,
			&r.events,
			&r.active,
			&r.attempts,
			&r.nextAt,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (d *Dispatcher) finishSuppressedRow(ctx context.Context, endpointID, eventID uuid.UUID, reason string, now time.Time) error {
	_, err := d.Pool.Exec(ctx, `
		UPDATE deliveries
		SET next_at = NULL,
		    finished_at = $3,
		    last_error_code = $4,
		    suppressed_reason = $4
		WHERE endpoint_id = $1 AND event_id = $2
	`, endpointID, eventID, now, reason)
	return err
}

func (d *Dispatcher) insertAttemptTx(ctx context.Context, pgtx pgx.Tx, att attemptRecord) error {
	var statusArg any
	if att.HTTPStatus != nil {
		statusArg = *att.HTTPStatus
	}
	var errArg any
	if att.ErrorCode != "" {
		errArg = att.ErrorCode
	}
	var actorArg any
	if att.ReplayedBy != uuid.Nil {
		actorArg = att.ReplayedBy
	}
	var reasonArg any
	if att.ReplayReason != "" {
		r := att.ReplayReason
		if len([]rune(r)) > 500 {
			r = string([]rune(r)[:500])
		}
		reasonArg = r
	}
	var nextNo int
	if err := pgtx.QueryRow(ctx, `
		SELECT COALESCE(MAX(attempt_no), 0) + 1
		FROM webhook_delivery_attempts
		WHERE endpoint_id = $1 AND event_id = $2
	`, att.EndpointID, att.EventID).Scan(&nextNo); err != nil {
		return err
	}
	_, err := pgtx.Exec(ctx, `
		INSERT INTO webhook_delivery_attempts (
			attempt_id, endpoint_id, event_id, attempt_no, http_status, error_code,
			is_replay, replayed_by, replay_reason, attempted_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (attempt_id) DO NOTHING
	`, att.AttemptID, att.EndpointID, att.EventID, nextNo, statusArg, errArg, att.IsReplay, actorArg, reasonArg, att.AttemptedAt)
	return err
}

func (d *Dispatcher) recordDeliverySuccess(ctx context.Context, endpointID, deliveryEventID, originalEventID, attemptID uuid.UUID, newAttempts, statusCode int, isReplay bool, replayedBy uuid.UUID, replayReason string, now time.Time) error {
	return tx.WithTx(ctx, d.Pool, func(pgtx pgx.Tx) error {
		sc := statusCode
		if err := d.insertAttemptTx(ctx, pgtx, attemptRecord{
			AttemptID:    attemptID,
			EndpointID:   endpointID,
			EventID:      originalEventID,
			HTTPStatus:   &sc,
			IsReplay:     isReplay,
			ReplayedBy:   replayedBy,
			ReplayReason: replayReason,
			AttemptedAt:  now,
		}); err != nil {
			return err
		}
		_, err := pgtx.Exec(ctx, `
			UPDATE deliveries
			SET attempts = $3,
			    http_status = $4,
			    last_error_code = NULL,
			    suppressed_reason = NULL,
			    dead_letter_at = NULL,
			    last_attempt_id = $5,
			    next_at = NULL,
			    finished_at = $6
			WHERE endpoint_id = $1 AND event_id = $2
		`, endpointID, deliveryEventID, newAttempts, statusCode, attemptID, now)
		return err
	})
}

func (d *Dispatcher) recordDeliveryFailure(ctx context.Context, endpointID, deliveryEventID, originalEventID, attemptID uuid.UUID, newAttempts, maxAtt int, httpStatus *int, errCode string, isReplay bool, replayedBy uuid.UUID, replayReason string, now time.Time) (time.Time, bool) {
	var statusArg any
	if httpStatus != nil {
		statusArg = *httpStatus
	}
	exhausted := newAttempts >= maxAtt
	var nextAt time.Time
	if !exhausted {
		nextAt = now.Add(d.backoffForAttempt(newAttempts))
	}
	_ = tx.WithTx(ctx, d.Pool, func(pgtx pgx.Tx) error {
		if err := d.insertAttemptTx(ctx, pgtx, attemptRecord{
			AttemptID:    attemptID,
			EndpointID:   endpointID,
			EventID:      originalEventID,
			HTTPStatus:   httpStatus,
			ErrorCode:    errCode,
			IsReplay:     isReplay,
			ReplayedBy:   replayedBy,
			ReplayReason: replayReason,
			AttemptedAt:  now,
		}); err != nil {
			return err
		}
		if exhausted {
			_, err := pgtx.Exec(ctx, `
				UPDATE deliveries
				SET attempts = $3,
				    http_status = $4,
				    last_error_code = $5,
				    last_attempt_id = $6,
				    next_at = NULL,
				    finished_at = $7,
				    dead_letter_at = $7
				WHERE endpoint_id = $1 AND event_id = $2
			`, endpointID, deliveryEventID, newAttempts, statusArg, errCode, attemptID, now)
			return err
		}
		_, err := pgtx.Exec(ctx, `
			UPDATE deliveries
			SET attempts = $3,
			    http_status = $4,
			    last_error_code = $5,
			    last_attempt_id = $6,
			    next_at = $7
			WHERE endpoint_id = $1 AND event_id = $2
		`, endpointID, deliveryEventID, newAttempts, statusArg, errCode, attemptID, nextAt)
		return err
	})
	return nextAt, exhausted
}

func (d *Dispatcher) finishOutboxOnly(ctx context.Context, eventID uuid.UUID, now time.Time) error {
	_, err := d.Pool.Exec(ctx, `
		UPDATE outbox
		SET finished_at = $2, lease_until = NULL
		WHERE id = $1
	`, eventID, now)
	return err
}

func (d *Dispatcher) finalizeEvent(ctx context.Context, rec outbox.Record, now time.Time, errCode string, hasPayload bool, p outboxPayload) error {
	return tx.WithTx(ctx, d.Pool, func(pgtx pgx.Tx) error {
		// 终结全部已登记但未完结的 deliveries 并记录脱敏抑制原因（绝不自动复活）。
		if _, err := pgtx.Exec(ctx, `
			UPDATE deliveries
			SET next_at = NULL,
			    finished_at = $2,
			    last_error_code = $3,
			    suppressed_reason = $3
			WHERE event_id = $1 AND finished_at IS NULL
		`, rec.ID, now, errCode); err != nil {
			return err
		}

		// 若总开关关闭且该遗留队列行尚无 deliveries 记录，补写已终结的 suppressed 摘要方便控制台排查。
		if errCode == ErrDisabled.Error() && hasPayload && AllowedEvents[strings.TrimSpace(p.Event)] {
			wsID := uuid.Nil
			if parsed, err := uuid.Parse(strings.TrimSpace(p.WorkspaceID)); err == nil {
				wsID = parsed
			} else if rec.WorkspaceID != nil {
				wsID = *rec.WorkspaceID
			}
			if wsID != uuid.Nil {
				var count int
				if err := pgtx.QueryRow(ctx, `SELECT COUNT(*) FROM deliveries WHERE event_id = $1`, rec.ID).Scan(&count); err != nil {
					return err
				}
				if count == 0 {
					rows, err := pgtx.Query(ctx, `
						SELECT id FROM webhook_endpoints
						WHERE workspace_id = $1 AND active = true AND $2 = ANY(events)
					`, wsID, strings.TrimSpace(p.Event))
					if err != nil {
						return err
					}
					var eids []uuid.UUID
					for rows.Next() {
						var eid uuid.UUID
						if scanErr := rows.Scan(&eid); scanErr == nil {
							eids = append(eids, eid)
						}
					}
					rows.Close()
					for _, eid := range eids {
						_, _ = pgtx.Exec(ctx, `
							INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at, last_error_code, suppressed_reason)
							VALUES ($1, $2, 0, NULL, NULL, $3, $4, $4)
							ON CONFLICT (endpoint_id, event_id) DO NOTHING
						`, eid, rec.ID, now, ErrDisabled.Error())
					}
				}
			}
		}

		_, err := pgtx.Exec(ctx, `
			UPDATE outbox
			SET finished_at = $2, lease_until = NULL, last_error_code = $3
			WHERE id = $1
		`, rec.ID, now, errCode)
		return err
	})
}
