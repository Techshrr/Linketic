package tx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// WithTx 在单个事务中执行 fn，发生错误或 panic 时自动回滚。
func WithTx(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx) error) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("开启事务失败: %w", err)
	}
	defer func() {
		if r := recover(); r != nil {
			_ = tx.Rollback(context.Background())
			panic(r)
		}
	}()
	if err := fn(tx); err != nil {
		_ = tx.Rollback(context.Background())
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("提交事务失败: %w", err)
	}
	return nil
}

// WithRetry 对死锁(40P01)和序列化冲突(40001)执行最多 maxRetries 次带抖动重试（见 docs/17-data.md）。
func WithRetry(ctx context.Context, pool *pgxpool.Pool, maxRetries int, fn func(tx pgx.Tx) error) error {
	if maxRetries <= 0 {
		maxRetries = 3
	}
	var lastErr error
	for attempt := 0; attempt < maxRetries; attempt++ {
		err := WithTx(ctx, pool, fn)
		if err == nil {
			return nil
		}
		if !IsRetryable(err) || attempt == maxRetries-1 {
			return err
		}
		lastErr = err
		backoff := time.Duration(15*(attempt+1)+rand.IntN(25)) * time.Millisecond
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
	}
	return lastErr
}

// IsRetryable 判断是否为 PostgreSQL 可重试的并发错误（40P01 / 40001）。
func IsRetryable(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code == "40P01" || pgErr.Code == "40001"
	}
	return false
}

// SortUUIDs 复制并按字节序升序排列 UUID（去重），避免多行加锁交叉死锁。
func SortUUIDs(ids []uuid.UUID) []uuid.UUID {
	if len(ids) == 0 {
		return nil
	}
	out := make([]uuid.UUID, len(ids))
	copy(out, ids)
	sort.Slice(out, func(i, j int) bool {
		return bytes.Compare(out[i][:], out[j][:]) < 0
	})
	// 原地去重
	n := 0
	for _, id := range out {
		if n == 0 || out[n-1] != id {
			out[n] = id
			n++
		}
	}
	return out[:n]
}

// LockSet 定义固定加锁顺序（docs/17-data.md）：workspace -> domain -> resource -> usage_bucket。
type LockSet struct {
	Workspaces   []uuid.UUID
	Domains      []uuid.UUID
	Resources    []uuid.UUID
	UsageBuckets []UsageBucketKey
}

// UsageBucketKey 标识 usage_buckets 复合主键。
type UsageBucketKey struct {
	WorkspaceID uuid.UUID
	Metric      string
	PeriodKey   string
}

// Acquire 按固定顺序获取行锁（FOR UPDATE），防止并发事务死锁。
func Acquire(ctx context.Context, t pgx.Tx, ls LockSet) error {
	for _, id := range SortUUIDs(ls.Workspaces) {
		if _, err := t.Exec(ctx, "SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", id); err != nil {
			return fmt.Errorf("锁定工作空间失败: %w", err)
		}
	}
	for _, id := range SortUUIDs(ls.Domains) {
		if _, err := t.Exec(ctx, "SELECT id FROM domains WHERE id = $1 FOR UPDATE", id); err != nil {
			return fmt.Errorf("锁定域名失败: %w", err)
		}
	}
	for _, id := range SortUUIDs(ls.Resources) {
		if _, err := t.Exec(ctx, "SELECT id FROM resources WHERE id = $1 FOR UPDATE", id); err != nil {
			return fmt.Errorf("锁定资源失败: %w", err)
		}
	}
	if len(ls.UsageBuckets) > 0 {
		buckets := make([]UsageBucketKey, len(ls.UsageBuckets))
		copy(buckets, ls.UsageBuckets)
		sort.Slice(buckets, func(i, j int) bool {
			if cmp := bytes.Compare(buckets[i].WorkspaceID[:], buckets[j].WorkspaceID[:]); cmp != 0 {
				return cmp < 0
			}
			if buckets[i].Metric != buckets[j].Metric {
				return buckets[i].Metric < buckets[j].Metric
			}
			return buckets[i].PeriodKey < buckets[j].PeriodKey
		})
		for _, b := range buckets {
			if _, err := t.Exec(ctx,
				"SELECT workspace_id FROM usage_buckets WHERE workspace_id = $1 AND metric = $2 AND period_key = $3 FOR UPDATE",
				b.WorkspaceID, b.Metric, b.PeriodKey,
			); err != nil {
				return fmt.Errorf("锁定用量桶失败: %w", err)
			}
		}
	}
	return nil
}
