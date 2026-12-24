package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/logx"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "analytics-worker 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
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
			Name:     "clickhouse",
			Critical: false, // 允许无 ClickHouse 优雅降级并明确标注状态
			Check: func(c context.Context) (bool, string, error) {
				if strings.TrimSpace(cfg.ClickHouseDSN) == "" {
					return true, "未配置 CLICKHOUSE_DSN，统计写入已优雅降级（不影响普通跳转）", nil
				}
				if err := probeClickHouse(c, cfg.ClickHouseDSN); err != nil {
					return true, "ClickHouse 暂不可达，统计写入已优雅降级", err
				}
				return false, "正常", nil
			},
		},
	}

	if strings.TrimSpace(cfg.ClickHouseDSN) == "" {
		logger.Warn("未配置 CLICKHOUSE_DSN，analytics-worker 以优雅降级模式运行")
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

func probeClickHouse(ctx context.Context, rawDSN string) error {
	u, err := url.Parse(rawDSN)
	if err != nil {
		return err
	}
	if u.Scheme == "http" || u.Scheme == "https" {
		pingURL := strings.TrimRight(rawDSN, "/") + "/ping"
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, pingURL, nil)
		if err != nil {
			return err
		}
		client := &http.Client{Timeout: 2 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("clickhouse ping status %d", resp.StatusCode)
		}
		return nil
	}
	host := u.Host
	if host == "" {
		return errors.New("invalid clickhouse host")
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", host)
	if err != nil {
		return err
	}
	_ = conn.Close()
	return nil
}
