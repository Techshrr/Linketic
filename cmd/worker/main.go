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

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/redis"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "worker 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	logger := logx.New("worker", cfg.AppEnv, slog.LevelInfo)

	if cfg.PostgresDSN == "" || cfg.RedisURL == "" {
		logger.Error("缺少必要依赖配置，拒绝启动", slog.Bool("has_postgres", cfg.PostgresDSN != ""), slog.Bool("has_redis", cfg.RedisURL != ""))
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

	rdb, err := redis.Open(ctx, cfg.RedisURL)
	if err != nil {
		logger.Error("初始化 Redis 失败", slog.String("error", "redis_connect_failed"))
		os.Exit(1)
	}
	defer func() { _ = rdb.Close() }()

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
			Critical: true,
			Check: func(c context.Context) (bool, string, error) {
				if err := redis.Ping(c, rdb); err != nil {
					return false, "Redis 不可达", err
				}
				return false, "正常", nil
			},
		},
	}

	srv := &http.Server{
		Addr: cfg.WorkerHealthAddr,
		Handler: httpapi.NewWorkerHealthRouter(httpapi.RouterDeps{
			Config:      cfg,
			Logger:      logger,
			Checks:      checks,
			ServiceName: "worker",
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("后台 worker 健康端已启动", slog.String("addr", cfg.WorkerHealthAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		logger.Info("收到停止信号，正在优雅关闭 worker")
	case err := <-errCh:
		logger.Error("worker 健康服务异常退出", slog.String("error", err.Error()))
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
