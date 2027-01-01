package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/redis"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "analytics-worker 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	httpx.SetErrorBaseURL(httpx.ResolveErrorBaseURL(cfg.ErrorBaseURL, cfg.WebOrigin))
	logger := logx.New("analytics-worker", cfg.AppEnv, slog.LevelInfo)

	if cfg.PostgresDSN == "" {
		logger.Error("缺少必要依赖配置 POSTGRES_DSN，拒绝启动")
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := db.Open(ctx, cfg.PostgresDSN)
	if err != nil {
		logger.Error("初始化 PostgreSQL 失败", slog.String("error", "database_connect_failed"))
		os.Exit(1)
	}
	defer pool.Close()

	var rdb *goredis.Client
	if cfg.RedisURL != "" {
		if c, rErr := redis.Open(ctx, cfg.RedisURL); rErr == nil {
			rdb = c
			defer func() { _ = rdb.Close() }()
		} else {
			logger.Warn("Redis 暂不可达，analytics-worker 暂无法消费分析事件流", slog.String("error", rErr.Error()))
		}
	}

	chClient := analytics.NewClickHouseClientFromConfig(cfg.ClickHouseDSN)
	if chClient == nil {
		logger.Warn("未配置 CLICKHOUSE_HTTP_URL / CLICKHOUSE_DSN，analytics-worker 以优雅降级模式运行")
	}

	if rdb != nil {
		consumer := &analytics.Consumer{
			Redis:        rdb,
			ClickHouse:   chClient,
			ConsumerName: "analytics-worker:" + cfg.Region + ":1",
			BatchSize:    200,
			ClaimIdle:    15 * time.Second,
			Logger:       logger,
		}
		go consumer.Run(ctx)
		logger.Info("已启动 Redis Streams -> ClickHouse 分析事件消费组",
			slog.String("stream", analytics.StreamKey),
			slog.String("group", analytics.ConsumerGroup),
		)
	}

	checks := []httpapi.DependencyCheck{
		{
			Name:     "postgres",
			Critical: true,
			Check: func(c context.Context) (bool, string, error) {
				if err := db.Ping(c, pool); err != nil {
					return false, "PostgreSQL 不可达", err
				}
				return false, "正常", nil
			},
		},
		{
			Name:     "redis",
			Critical: false,
			Check: func(c context.Context) (bool, string, error) {
				if rdb == nil {
					return true, "未配置或暂不可达", nil
				}
				if err := redis.Ping(c, rdb); err != nil {
					return true, "Redis 不可达", err
				}
				return false, "正常", nil
			},
		},
		{
			Name:     "clickhouse",
			Critical: false, // 允许无 ClickHouse 优雅降级并明确标注状态
			Check: func(c context.Context) (bool, string, error) {
				if chClient == nil {
					return true, "未配置 CLICKHOUSE_HTTP_URL/DSN，统计写入已优雅降级（不影响普通跳转）", nil
				}
				if err := chClient.Ping(c); err != nil {
					return true, "ClickHouse 暂不可达，事件保留在 Redis Streams 等待恢复", err
				}
				return false, "正常", nil
			},
		},
	}

	srv := &http.Server{
		Addr: cfg.AnalyticsWorkerHealthAddr,
		Handler: httpapi.NewWorkerHealthRouter(httpapi.RouterDeps{
			Config:      cfg,
			Logger:      logger,
			Checks:      checks,
			ServiceName: "analytics-worker",
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("统计 analytics-worker 健康端已启动", slog.String("addr", cfg.AnalyticsWorkerHealthAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		logger.Info("收到停止信号，正在优雅关闭 analytics-worker")
	case err := <-errCh:
		logger.Error("analytics-worker 健康服务异常退出", slog.String("error", err.Error()))
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
