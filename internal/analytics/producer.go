package analytics

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync/atomic"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

const defaultBufferSize = 4096

// Producer 为非阻塞有界异步分析事件采集器。
// 队列满或 Redis 不可达时直接丢弃并累加 Dropped，绝不阻塞 edge-router 请求路径。
type Producer struct {
	Redis   *goredis.Client
	Logger  *slog.Logger
	ch      chan Event
	dropped atomic.Int64
	sent    atomic.Int64
}

// NewProducer 创建异步事件生产者并启动后台 flush 协程。
func NewProducer(ctx context.Context, rdb *goredis.Client, bufferSize int, logger *slog.Logger) *Producer {
	if bufferSize <= 0 {
		bufferSize = defaultBufferSize
	}
	p := &Producer{
		Redis:  rdb,
		Logger: logger,
		ch:     make(chan Event, bufferSize),
	}
	go p.run(ctx)
	return p
}

// Enqueue 非阻塞投递分析事件；缓冲满时立即丢弃并计数。
func (p *Producer) Enqueue(ev Event) bool {
	if p == nil || p.Redis == nil {
		return false
	}
	select {
	case p.ch <- ev:
		return true
	default:
		p.dropped.Add(1)
		return false
	}
}

// Dropped 返回累计丢弃事件数。
func (p *Producer) Dropped() int64 {
	if p == nil {
		return 0
	}
	return p.dropped.Load()
}

// Sent 返回累计成功 XADD 的事件数。
func (p *Producer) Sent() int64 {
	if p == nil {
		return 0
	}
	return p.sent.Load()
}

func (p *Producer) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			// 尽力清空已入队事件（短超时）
			drainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			for {
				select {
				case ev := <-p.ch:
					p.xadd(drainCtx, ev)
				default:
					cancel()
					return
				}
			}
		case ev := <-p.ch:
			p.xadd(ctx, ev)
		}
	}
}

func (p *Producer) xadd(ctx context.Context, ev Event) {
	b, err := json.Marshal(ev)
	if err != nil {
		p.dropped.Add(1)
		return
	}
	addCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := p.Redis.XAdd(addCtx, &goredis.XAddArgs{
		Stream: StreamKey,
		MaxLen: 200000,
		Approx: true,
		Values: map[string]any{
			"payload": string(b),
		},
	}).Err(); err != nil {
		p.dropped.Add(1)
		return
	}
	p.sent.Add(1)
}
