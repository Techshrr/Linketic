package analytics

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

// Consumer 从 Redis Streams 消费组批量读取分析事件，写入 ClickHouse 成功后才 XACK。
// 当 ClickHouse 不可达时消息保留在 Streams 中待退避重领，确保 AT-050 不丢消息。
type Consumer struct {
	Redis        *goredis.Client
	ClickHouse   *ClickHouseClient
	ConsumerName string
	BatchSize    int64
	ClaimIdle    time.Duration
	Logger       *slog.Logger
}

// EnsureGroup 幂等创建消费组（MKSTREAM）。
func (c *Consumer) EnsureGroup(ctx context.Context) error {
	if c.Redis == nil {
		return nil
	}
	err := c.Redis.XGroupCreateMkStream(ctx, StreamKey, ConsumerGroup, "0").Err()
	if err != nil && !strings.Contains(err.Error(), "BUSYGROUP") {
		return err
	}
	return nil
}

// Run 持续执行消费循环，ClickHouse 异常时自动退避并保留消息在 Streams。
func (c *Consumer) Run(ctx context.Context) {
	if c.BatchSize <= 0 {
		c.BatchSize = 200
	}
	if c.ClaimIdle <= 0 {
		c.ClaimIdle = 15 * time.Second
	}
	if c.ConsumerName == "" {
		c.ConsumerName = "worker-1"
	}

	_ = c.EnsureGroup(ctx)
	backoff := 1 * time.Second
	claimTicker := time.NewTicker(10 * time.Second)
	defer claimTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-claimTicker.C:
			if c.ClickHouse == nil {
				continue
			}
			_, _ = c.ReclaimAndProcess(ctx)
		default:
			if c.ClickHouse == nil {
				select {
				case <-ctx.Done():
					return
				case <-time.After(3 * time.Second):
				}
				continue
			}

			n, err := c.ProcessOnce(ctx)
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				if c.Logger != nil {
					c.Logger.Warn("分析事件批写失败，消息保留在 Redis Streams 等待重试",
						slog.String("error", err.Error()),
						slog.Duration("backoff", backoff),
					)
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(backoff):
				}
				if backoff < 15*time.Second {
					backoff *= 2
				}
				continue
			}
			backoff = 1 * time.Second
			if n == 0 {
				// ProcessOnce 已阻塞最多 1s
				continue
			}
		}
	}
}

// ProcessOnce 阻塞读取一批新消息并在 ClickHouse 写入成功后执行 XACK。
func (c *Consumer) ProcessOnce(ctx context.Context) (int, error) {
	if c.Redis == nil || c.ClickHouse == nil {
		return 0, nil
	}
	streams, err := c.Redis.XReadGroup(ctx, &goredis.XReadGroupArgs{
		Group:    ConsumerGroup,
		Consumer: c.ConsumerName,
		Streams:  []string{StreamKey, ">"},
		Count:    c.BatchSize,
		Block:    1 * time.Second,
	}).Result()
	if err != nil {
		if err == goredis.Nil {
			return 0, nil
		}
		if strings.Contains(err.Error(), "NOGROUP") {
			_ = c.EnsureGroup(ctx)
		}
		return 0, err
	}
	var msgs []goredis.XMessage
	for _, st := range streams {
		msgs = append(msgs, st.Messages...)
	}
	return c.flushMessages(ctx, msgs)
}

// ReclaimAndProcess 使用 XAUTOCLAIM 重领超时未 ACK 的待处理消息并重试写入（AT-050）。
func (c *Consumer) ReclaimAndProcess(ctx context.Context) (int, error) {
	if c.Redis == nil || c.ClickHouse == nil {
		return 0, nil
	}
	msgs, _, err := c.Redis.XAutoClaim(ctx, &goredis.XAutoClaimArgs{
		Stream:   StreamKey,
		Group:    ConsumerGroup,
		Consumer: c.ConsumerName,
		MinIdle:  c.ClaimIdle,
		Start:    "0-0",
		Count:    c.BatchSize,
	}).Result()
	if err != nil {
		if err == goredis.Nil {
			return 0, nil
		}
		return 0, err
	}
	return c.flushMessages(ctx, msgs)
}

func (c *Consumer) flushMessages(ctx context.Context, msgs []goredis.XMessage) (int, error) {
	if len(msgs) == 0 {
		return 0, nil
	}

	var events []Event
	var validIDs []string
	var invalidIDs []string

	for _, m := range msgs {
		raw, ok := m.Values["payload"].(string)
		if !ok || strings.TrimSpace(raw) == "" {
			invalidIDs = append(invalidIDs, m.ID)
			continue
		}
		var ev Event
		if err := json.Unmarshal([]byte(raw), &ev); err != nil || ev.EventID == "" || ev.WorkspaceID == "" {
			invalidIDs = append(invalidIDs, m.ID)
			continue
		}
		events = append(events, ev)
		validIDs = append(validIDs, m.ID)
	}

	// 仅损坏无法解析的消息先 ACK 避免毒消息阻塞
	if len(invalidIDs) > 0 {
		_ = c.Redis.XAck(ctx, StreamKey, ConsumerGroup, invalidIDs...).Err()
	}
	if len(events) == 0 {
		return 0, nil
	}

	if err := c.ClickHouse.InsertBatch(ctx, events); err != nil {
		return 0, err
	}
	// 批写成功后才 XACK
	if err := c.Redis.XAck(ctx, StreamKey, ConsumerGroup, validIDs...).Err(); err != nil {
		return len(events), err
	}
	return len(events), nil
}
