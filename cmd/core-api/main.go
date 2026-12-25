package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/analyticsapi"
	"github.com/linketic/linketic/internal/auth"
	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/domains"
	"github.com/linketic/linketic/internal/files"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/redis"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/staff"
	"github.com/linketic/linketic/internal/workspaces"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "core-api 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	httpx.SetErrorBaseURL(cfg.ErrorBaseURL)
	logger := logx.New("core-api", cfg.AppEnv, slog.LevelInfo)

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

	var oauthProvider oauth.Provider
	switch {
	case cfg.IsDevOrTest() && cfg.AuthMode == "local_fixture":
		op, err := oauth.NewLocalFixtureProvider(cfg.AppEnv)
		if err != nil {
			logger.Error("初始化本地社交登录适配器失败", slog.String("error", "oauth_init_failed"))
			os.Exit(1)
		}
		oauthProvider = op
	case cfg.AuthMode == "live":
		op, err := oauth.NewLiveProvider(oauth.LiveConfig{
			GoogleClientID:     cfg.GoogleClientID,
			GoogleJWKSURL:      cfg.GoogleJWKSURL,
			GitHubClientID:     cfg.GitHubClientID,
			GitHubClientSecret: cfg.GitHubClientSecret,
			GitHubRedirectURL:  cfg.GitHubRedirectURL,
		})
		if err != nil {
			logger.Error("初始化真实 OAuth 适配器失败", slog.String("error", "oauth_live_init_failed"))
			os.Exit(1)
		}
		oauthProvider = op
	}

	authSvc, err := auth.NewService(pool, cfg, oauthProvider)
	if err != nil {
		logger.Error("初始化认证服务失败", slog.String("error", "auth_init_failed"))
		os.Exit(1)
	}
	authSvc.SetRedis(rdb)
	analyticsSvc := analyticsapi.NewService(pool, cfg)
	if analyticsSvc.CHEndpoint == "" {
		logger.Warn("未配置 CLICKHOUSE_HTTP_URL，统计查询接口将返回 503 analytics_delayed")
	}
	billingSvc, err := billing.NewService(pool, cfg)
	if err != nil {
		logger.Error("初始化计费服务失败", slog.String("error", "billing_init_failed"))
		os.Exit(1)
	}
	sesSecret := cfg.SESWebhookSecret
	if sesSecret == "" {
		sesSecret = os.Getenv("SES_WEBHOOK_SECRET")
	}
	if !cfg.IsDevOrTest() && sesSecret == "" && cfg.SNSTopicARNAllowlist == "" {
		logger.Error("非开发模式缺少 SES_WEBHOOK_SECRET 与 SNS_TOPIC_ARN_ALLOWLIST，拒绝启动")
		os.Exit(1)
	}
	if sesSecret == "" && cfg.IsDevOrTest() {
		sesSecret = cfg.SessionSecret
	}
	sesCallback := messaging.NewSESCallbackHandler(pool, sesSecret, cfg.AppEnv, logger)
	wsSvc := workspaces.NewService(pool, cfg.Region)
	wsSvc.SetSecurityDeps(authSvc.Cipher, cfg.AppOrigin)
	domSvc := domains.NewService(pool, rdb, cfg.Region, cfg.SaaSTarget, cfg.ShortHost, cfg.FileHost)
	fileSvc, err := files.NewService(ctx, pool, cfg)
	if err != nil {
		logger.Warn("对象存储初始化跳过，文件上传接口将返回 503", slog.String("error", "s3_init_skipped"))
		fileSvc = &files.Service{Pool: pool}
	}
	resSvc := resources.NewService(pool, rdb, cfg.ShortHost, cfg.FileHost, cfg.AppEnv)
	resSvc.Region = cfg.Region
	resSvc.SetM4Deps(authSvc.Cipher, fileSvc.FetchObjectBytes)
	staffSvc, err := staff.NewService(pool, rdb, cfg)
	if err != nil {
		logger.Error("初始化举报与员工运营服务失败", slog.String("error", "staff_init_failed"))
		os.Exit(1)
	}
	if billingSvc.Stripe != nil {
		staffSvc.StripeRefund = billingSvc.Stripe.CreateRefund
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
			Critical: true,
			Check: func(c context.Context) (bool, string, error) {
				if err := redis.Ping(c, rdb); err != nil {
					return false, "Redis 不可达", err
				}
				return false, "正常", nil
			},
		},
	}

	idempStore := httpapi.NewPostgresIdempotencyStore(pool, rdb)

	customerSrv := &http.Server{
		Addr: cfg.CoreAPIAddr,
		Handler: httpapi.NewCustomerRouter(httpapi.RouterDeps{
			Config:           cfg,
			Logger:           logger,
			Checks:           checks,
			IdempotencyStore: idempStore,
			ServiceName:      "core-api-customer",
			Auth:             authSvc,
			Workspaces:       wsSvc,
			Domains:          domSvc,
			Files:            fileSvc,
			Resources:        resSvc,
			Analytics:        analyticsSvc,
			Billing:          billingSvc,
			SESCallback:      sesCallback,
			Reports:          staffSvc,
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	staffSrv := &http.Server{
		Addr: cfg.StaffAPIAddr,
		Handler: httpapi.NewStaffRouter(httpapi.RouterDeps{
			Config:           cfg,
			Logger:           logger,
			Checks:           checks,
			IdempotencyStore: idempStore,
			ServiceName:      "core-api-staff",
			Staff:            staffSvc,
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 2)
	go func() {
		logger.Info("客户 API 服务已启动", slog.String("addr", cfg.CoreAPIAddr))
		if err := customerSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("customer server: %w", err)
		}
	}()
	go func() {
		logger.Info("独立员工 API 服务已启动", slog.String("addr", cfg.StaffAPIAddr))
		if err := staffSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("staff server: %w", err)
		}
	}()

	select {
	case <-ctx.Done():
		logger.Info("收到停止信号，正在优雅关闭 core-api")
	case err := <-errCh:
		logger.Error("HTTP 服务异常退出", slog.String("error", err.Error()))
		stop()
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for _, srv := range []*http.Server{customerSrv, staffSrv} {
		srv := srv
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = srv.Shutdown(shutdownCtx)
		}()
	}
	wg.Wait()
}
