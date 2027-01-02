package outbox

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/tx"
)

func openTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("POSTGRES_DSN")
	if dsn == "" {
		t.Fatal("缺少 POSTGRES_DSN 环境变量，拒绝静默跳过测试")
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatalf("连接测试数据库失败: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestClaimBatchTopicIsolationAndSkipLocked(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()

	tag := id.NewV7().String()
	coreTopic := "test.core." + tag
	whTopic := "test.webhook." + tag
	coreIDs := make([]uuid.UUID, 0, 2)
	whIDs := make([]uuid.UUID, 0, 3)

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM outbox WHERE topic = ANY($1)`, []string{coreTopic, whTopic})
	})

	for i := 0; i < 2; i++ {
		eid, err := Enqueue(ctx, pool, Event{
			Topic:       coreTopic,
			BusinessKey: tag + ":core:" + id.NewV7().String(),
			Payload:     map[string]any{"idx": i},
		})
		if err != nil {
			t.Fatalf("写入 core outbox 失败: %v", err)
		}
		coreIDs = append(coreIDs, eid)
	}
	for i := 0; i < 3; i++ {
		eid, err := Enqueue(ctx, pool, Event{
			Topic:       whTopic,
			BusinessKey: tag + ":wh:" + id.NewV7().String(),
			Payload:     map[string]any{"idx": i},
		})
		if err != nil {
			t.Fatalf("写入 webhook outbox 失败: %v", err)
		}
		whIDs = append(whIDs, eid)
	}

	// 验证 ExcludingTopics 只抢占 core，不碰 webhook。
	var excl []Record
	err := tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
		b, err := ClaimBatchExcludingTopics(ctx, pgtx, []string{whTopic}, 100, 30*time.Second)
		if err != nil {
			return err
		}
		excl = b
		return nil
	})
	if err != nil {
		t.Fatalf("ClaimBatchExcludingTopics 失败: %v", err)
	}
	exclSet := make(map[uuid.UUID]bool, len(excl))
	for _, r := range excl {
		if r.Topic == whTopic {
			t.Fatalf("ExcludingTopics 误抢占了被排除主题 %s", whTopic)
		}
		exclSet[r.ID] = true
		if r.CreatedAt.IsZero() {
			t.Fatalf("Record.CreatedAt 不应为零值")
		}
	}
	for _, cid := range coreIDs {
		if !exclSet[cid] {
			t.Fatalf("ExcludingTopics 漏抢占了 core 事件 %s", cid)
		}
	}

	// 并发双 worker 对 whTopic 调用 ClaimBatchForTopics，验证 SKIP LOCKED 零重复同时领取。
	var wg sync.WaitGroup
	results := make([][]Record, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			errs[idx] = tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
				b, err := ClaimBatchForTopics(ctx, pgtx, []string{whTopic}, 2, 30*time.Second)
				if err != nil {
					return err
				}
				results[idx] = b
				return nil
			})
		}(i)
	}
	wg.Wait()
	for i, e := range errs {
		if e != nil {
			t.Fatalf("并发 worker %d 抢占失败: %v", i, e)
		}
	}

	seen := make(map[uuid.UUID]int)
	for _, batch := range results {
		for _, r := range batch {
			if r.Topic != whTopic {
				t.Fatalf("ForTopics 返回了无关主题 %s", r.Topic)
			}
			seen[r.ID]++
			if seen[r.ID] > 1 {
				t.Fatalf("并发双 worker 重复领取了同一事件 %s", r.ID)
			}
		}
	}

	// 全部已领取数量至少为 2（并发情况下第一批拿 2 条，第二批拿剩余 1 条，共计 3 条）。
	if len(seen) != len(whIDs) {
		t.Fatalf("并发领取总数不符: got=%d want=%d", len(seen), len(whIDs))
	}

	// 验证租约过期后可重新抢占。
	_, err = pool.Exec(ctx, `UPDATE outbox SET lease_until = now() - interval '1 second' WHERE id = $1`, whIDs[0])
	if err != nil {
		t.Fatalf("模拟租约过期失败: %v", err)
	}
	var recovered []Record
	err = tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
		b, err := ClaimBatchForTopics(ctx, pgtx, []string{whTopic}, 10, 30*time.Second)
		if err != nil {
			return err
		}
		recovered = b
		return nil
	})
	if err != nil || len(recovered) != 1 || recovered[0].ID != whIDs[0] {
		t.Fatalf("租约过期恢复失败: len=%d err=%v", len(recovered), err)
	}
}
