package idempotency

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Status 表示幂等键预检查结果。
type Status int

const (
	StatusProceed  Status = iota // 首次请求，允许继续执行业务
	StatusReplay                 // 同键同体且已有结果，应重放结果
	StatusConflict               // 同键异体（返回 409 idempotency_conflict）
	StatusInFlight               // 同键同体仍在处理中
)

// Record 表示幂等表记录。
type Record struct {
	Principal    string
	Operation    string
	RequestKey   string
	BodyDigest   []byte
	ResultRef    string
	ResponseCode int
	ExpiresAt    time.Time
}

// Result 返回检查状态及已有记录（若存在）。
type Result struct {
	Status       Status
	ResultRef    string
	ResponseCode int
}

// DefaultTTL 是常规 API 幂等窗口（24 小时，见 docs/16-api.md）。
const DefaultTTL = 24 * time.Hour

// CheckOrReserve 原子占用或查询幂等键；若存在过期记录则覆盖占用。
func CheckOrReserve(ctx context.Context, tx pgx.Tx, principal, operation, requestKey string, bodyDigest []byte, ttl time.Duration) (Result, error) {
	if principal == "" || operation == "" || requestKey == "" {
		return Result{}, errors.New("幂等键上下文参数不能为空")
	}
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	expiresAt := time.Now().UTC().Add(ttl)

	tag, err := tx.Exec(ctx, `
		INSERT INTO idempotency (principal, operation, request_key, body_digest, expires_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (principal, operation, request_key) DO NOTHING
	`, principal, operation, requestKey, bodyDigest, expiresAt)
	if err != nil {
		return Result{}, fmt.Errorf("预占幂等键失败: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return Result{Status: StatusProceed}, nil
	}

	var storedDigest []byte
	var resultRef *string
	var respCode *int
	var exp time.Time
	err = tx.QueryRow(ctx, `
		SELECT body_digest, result_ref, response_code, expires_at
		FROM idempotency
		WHERE principal = $1 AND operation = $2 AND request_key = $3
		FOR UPDATE
	`, principal, operation, requestKey).Scan(&storedDigest, &resultRef, &respCode, &exp)
	if err != nil {
		return Result{}, fmt.Errorf("查询幂等记录失败: %w", err)
	}

	if exp.Before(time.Now().UTC()) {
		_, err = tx.Exec(ctx, `
			UPDATE idempotency
			SET body_digest = $4, result_ref = NULL, response_code = NULL, expires_at = $5
			WHERE principal = $1 AND operation = $2 AND request_key = $3
		`, principal, operation, requestKey, bodyDigest, expiresAt)
		if err != nil {
			return Result{}, fmt.Errorf("续期过期幂等键失败: %w", err)
		}
		return Result{Status: StatusProceed}, nil
	}

	if subtle.ConstantTimeCompare(storedDigest, bodyDigest) != 1 {
		return Result{Status: StatusConflict}, nil
	}
	if respCode != nil {
		ref := ""
		if resultRef != nil {
			ref = *resultRef
		}
		return Result{
			Status:       StatusReplay,
			ResultRef:    ref,
			ResponseCode: *respCode,
		}, nil
	}
	return Result{Status: StatusInFlight}, nil
}

// Complete 在业务事务内回填幂等键响应状态码与结果引用。
func Complete(ctx context.Context, q interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}, principal, operation, requestKey, resultRef string, responseCode int) error {
	_, err := q.Exec(ctx, `
		UPDATE idempotency
		SET result_ref = $4, response_code = $5
		WHERE principal = $1 AND operation = $2 AND request_key = $3
	`, principal, operation, requestKey, resultRef, responseCode)
	return err
}
