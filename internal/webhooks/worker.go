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

// Dispatcher 消费 webhook.dispatch 队列并维护每端点独立的重试与终态状态机。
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
	endpointID   uuid.UUID
	url          string
	secretCipher []byte
	active       bool
	attempts     int
	nextAt       *time.Time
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

// HandleOutbox 处理单条 webhook.dispatch 事件。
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

	// 3. 陈旧历史事件丢弃（防重开开关或长期故障恢复时群发历史事件）。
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

	// 4. 首次领取时登记当前匹配且活跃的端点；后续重试/租约恢复仅处理已登记未完结行，绝不补发给新建端点。
	if err := d.ensureInitialDeliveries(ctx, rec.ID, wsID, eventName); err != nil {
		return err
	}

	// 5. 加载本事件尚未终结的投递行。
	pending, err := d.loadPendingDeliveries(ctx, rec.ID)
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		return d.finishOutboxOnly(ctx, rec.ID, now)
	}

	// 6. 构造顶层带稳定 id 的脱敏 JSON 载荷（与 X-Linketic-Delivery 严格一致，供接收方去重）。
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
		ID:          rec.ID.String(),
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
			if err := d.finishDeliveryRow(ctx, row.endpointID, rec.ID, now); err != nil {
				return err
			}
			continue
		}
		if row.nextAt != nil && row.nextAt.After(now) {
			recordNext(row.nextAt.UTC())
			continue
		}

		if d.Cipher == nil {
			code := "decrypt_failed"
			lastErrCode = code
			nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, row.attempts+1, maxAtt, nil, now)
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
			lastErrCode = "decrypt_failed"
			nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, row.attempts+1, maxAtt, nil, now)
			if !exhausted {
				recordNext(nextAt)
			}
			if d.Logger != nil {
				d.Logger.Warn("Webhook 端点密钥解密失败",
					slog.String("endpoint_id", row.endpointID.String()),
					slog.String("event_id", rec.ID.String()),
				)
			}
			continue
		}
		secret := string(secretBytes)
		clear(secretBytes)

		reqTimeout := defaultRequestTimeout
		if client.Timeout > 0 {
			reqTimeout = client.Timeout
		}
		sendCtx, cancel := context.WithTimeout(ctx, reqTimeout)
		statusCode, sendErr := DeliverSigned(sendCtx, client, DeliveryRequest{
			EndpointID: row.endpointID,
			EventID:    rec.ID,
			EventName:  eventName,
			TargetURL:  row.url,
			Secret:     secret,
			Payload:    bodyBytes,
			Now:        now,
		})
		cancel()

		if sendErr == nil && statusCode >= 200 && statusCode < 300 {
			if _, err := d.Pool.Exec(ctx, `
				UPDATE deliveries
				SET attempts = $3, http_status = $4, next_at = NULL, finished_at = $5
				WHERE endpoint_id = $1 AND event_id = $2
			`, row.endpointID, rec.ID, row.attempts+1, statusCode, now); err != nil {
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
		nextAt, exhausted := d.recordDeliveryFailure(ctx, row.endpointID, rec.ID, newAttempts, maxAtt, httpStatus, now)
		if !exhausted {
			recordNext(nextAt)
		}
		if d.Logger != nil {
			d.Logger.Warn("Webhook 投递未成功",
				slog.String("endpoint_id", row.endpointID.String()),
				slog.String("event_id", rec.ID.String()),
				slog.String("event", eventName),
				slog.Int("attempts", newAttempts),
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
		SELECT d.endpoint_id, e.url, e.secret_cipher, e.active, d.attempts, d.next_at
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
		if err := rows.Scan(&r.endpointID, &r.url, &r.secretCipher, &r.active, &r.attempts, &r.nextAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (d *Dispatcher) finishDeliveryRow(ctx context.Context, endpointID, eventID uuid.UUID, now time.Time) error {
	_, err := d.Pool.Exec(ctx, `
		UPDATE deliveries
		SET next_at = NULL, finished_at = $3
		WHERE endpoint_id = $1 AND event_id = $2
	`, endpointID, eventID, now)
	return err
}

func (d *Dispatcher) recordDeliveryFailure(ctx context.Context, endpointID, eventID uuid.UUID, newAttempts, maxAtt int, httpStatus *int, now time.Time) (time.Time, bool) {
	var statusArg any
	if httpStatus != nil {
		statusArg = *httpStatus
	}
	if newAttempts >= maxAtt {
		_, _ = d.Pool.Exec(ctx, `
			UPDATE deliveries
			SET attempts = $3, http_status = $4, next_at = NULL, finished_at = $5
			WHERE endpoint_id = $1 AND event_id = $2
		`, endpointID, eventID, newAttempts, statusArg, now)
		return time.Time{}, true
	}
	nextAt := now.Add(d.backoffForAttempt(newAttempts))
	_, _ = d.Pool.Exec(ctx, `
		UPDATE deliveries
		SET attempts = $3, http_status = $4, next_at = $5
		WHERE endpoint_id = $1 AND event_id = $2
	`, endpointID, eventID, newAttempts, statusArg, nextAt)
	return nextAt, false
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
		// 终结全部已登记但未完结的 deliveries。
		if _, err := pgtx.Exec(ctx, `
			UPDATE deliveries
			SET next_at = NULL, finished_at = $2
			WHERE event_id = $1 AND finished_at IS NULL
		`, rec.ID, now); err != nil {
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
							INSERT INTO deliveries (endpoint_id, event_id, attempts, http_status, next_at, finished_at)
							VALUES ($1, $2, 0, NULL, NULL, $3)
							ON CONFLICT (endpoint_id, event_id) DO NOTHING
						`, eid, rec.ID, now)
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
