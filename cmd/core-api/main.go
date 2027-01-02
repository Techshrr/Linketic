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
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/oauth"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/analyticsapi"
	"github.com/linketic/linketic/internal/auth"
	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/captcha"
	"github.com/linketic/linketic/internal/domains"
	"github.com/linketic/linketic/internal/files"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/redis"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/staff"
	"github.com/linketic/linketic/internal/workspaces"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "core-api 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	httpx.SetErrorBaseURL(httpx.ResolveErrorBaseURL(cfg.ErrorBaseURL, cfg.WebOrigin))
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
		if cfg.GoogleClientID == "" && cfg.GitHubClientID == "" && cfg.GitHubClientSecret == "" {
			logger.Warn("未配置 Google/GitHub OAuth 环境变量，第三方登录启动期保持关闭，可在运营后台系统设置随时配置")
		} else {
			ghRedirect := strings.TrimSpace(cfg.GitHubRedirectURL)
			if ghRedirect == "" && strings.TrimSpace(cfg.AppOrigin) != "" {
				ghRedirect = strings.TrimRight(strings.TrimSpace(cfg.AppOrigin), "/") + "/auth/github/callback"
			}
			op, err := oauth.NewLiveProvider(oauth.LiveConfig{
				GoogleClientID:     cfg.GoogleClientID,
				GoogleJWKSURL:      cfg.GoogleJWKSURL,
				GitHubClientID:     cfg.GitHubClientID,
				GitHubClientSecret: cfg.GitHubClientSecret,
				GitHubRedirectURL:  ghRedirect,
			})
			if err != nil {
				logger.Error("初始化真实 OAuth 适配器失败", slog.String("error", "oauth_live_init_failed"))
				os.Exit(1)
			}
			oauthProvider = op
		}
	}

	authSvc, err := auth.NewService(pool, cfg, oauthProvider)
	if err != nil {
		logger.Error("初始化认证服务失败", slog.String("error", "auth_init_failed"))
		os.Exit(1)
	}
	authSvc.SetRedis(rdb)
	settingsSvc := settings.NewService(pool, authSvc.Cipher, cfg)
	authSvc.Settings = settingsSvc
	captchaSvc := captcha.NewService(pool, authSvc.Cipher)
	authSvc.Captcha = captchaSvc
	analyticsSvc := analyticsapi.NewService(pool, cfg)
	if analyticsSvc.CHEndpoint == "" {
		logger.Warn("未配置 CLICKHOUSE_HTTP_URL，统计查询接口将返回 503 analytics_delayed")
	}
	billingSvc, err := billing.NewService(pool, cfg)
	if err != nil {
		logger.Error("初始化计费服务失败", slog.String("error", "billing_init_failed"))
		os.Exit(1)
	}
	billingSvc.Settings = settingsSvc
	sesSecret := cfg.SESWebhookSecret
	if sesSecret == "" {
		sesSecret = os.Getenv("SES_WEBHOOK_SECRET")
	}
	if !cfg.IsDevOrTest() && strings.EqualFold(cfg.MailMode, "ses") && cfg.AllowRealEmail && sesSecret == "" && cfg.SNSTopicARNAllowlist == "" {
		logger.Error("已启用真实 SES 发信但缺少 SES_WEBHOOK_SECRET 与 SNS_TOPIC_ARN_ALLOWLIST，拒绝启动")
		os.Exit(1)
	}
	if !cfg.IsDevOrTest() && sesSecret == "" && cfg.SNSTopicARNAllowlist == "" {
		logger.Warn("未配置 SES_WEBHOOK_SECRET 与 SNS_TOPIC_ARN_ALLOWLIST，/callbacks/ses 将保持 503 fail-closed 待后台或环境变量配置")
	}
	if sesSecret == "" && cfg.IsDevOrTest() {
		sesSecret = cfg.SessionSecret
	}
	sesCallback := messaging.NewSESCallbackHandlerWithSNS(pool, sesSecret, splitCSVAllowlist(cfg.SNSTopicARNAllowlist), cfg.AppEnv, logger)
	unsubHandler := &messaging.UnsubscribeHandler{
		Pool:   pool,
		Secret: messaging.DeriveUnsubscribeSecret(cfg.FieldEncryptionKey),
	}
	wsSvc := workspaces.NewService(pool, cfg.Region)
	wsSvc.Redis = rdb
	wsSvc.SetSecurityDeps(authSvc.Cipher, cfg.AppOrigin)
	wsSvc.WebOrigin = cfg.WebOrigin
	domSvc := domains.NewService(pool, rdb, cfg.Region, cfg.SaaSTarget, cfg.ShortHost, cfg.FileHost)
	domSvc.DomainMode = cfg.DomainMode
	brandDomain, reservedHosts := deriveDomainConfig(cfg)
	domSvc.BrandDomain = brandDomain
	domSvc.ReservedHosts = reservedHosts
	fileSvc, err := initFilesServiceFromSettings(ctx, pool, cfg, settingsSvc, logger)
	if err != nil {
		logger.Warn("对象存储初始化跳过，文件上传接口将返回 503", slog.String("error", err.Error()))
		fileSvc = &files.Service{Pool: pool, AppRegion: cfg.Region}
	}
	resSvc := resources.NewService(pool, rdb, cfg.ShortHost, cfg.FileHost, cfg.AppEnv)
	resSvc.Region = cfg.Region
	resSvc.AppOrigin = cfg.AppOrigin
	resSvc.SetM4Deps(authSvc.Cipher, fileSvc.FetchObjectBytes)
	resSvc.SetEnableWebhooks(cfg.EnableWebhooks)
	resSvc.SetEnableSmartRouting(cfg.EnableSmartRouting)
	convHMACSecret := cfg.SessionSecret
	if strings.TrimSpace(convHMACSecret) == "" {
		convHMACSecret = cfg.FieldEncryptionKey
	}
	resSvc.SetConversionHMACKey(convHMACSecret)
	staffSvc, err := staff.NewService(pool, rdb, cfg)
	if err != nil {
		logger.Error("初始化举报与员工运营服务失败", slog.String("error", "staff_init_failed"))
		os.Exit(1)
	}
	staffSvc.Captcha = captchaSvc
	staffSvc.Settings = settingsSvc
	staffSvc.SetEnableWebhooks(cfg.EnableWebhooks)
	if err := staff.EnsureBootstrapSuperAdmin(ctx, staffSvc, cfg.StaffBootstrapEmail, cfg.StaffBootstrapPassword, cfg.StaffBootstrapName); err != nil {
		logger.Error("引导初始化超级管理员失败", slog.String("error", err.Error()))
		os.Exit(1)
	}
	staffSvc.StripeRefund = billingSvc.RefundViaActiveStripe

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
			MailUnsubscribe:  unsubHandler.HandleUnsubscribe,
			Reports:          staffSvc,
			MetaProvider:     func(r *http.Request) map[string]any { return settingsSvc.RuntimeMeta(r.Context()) },
			MaintenanceProvider: func(r *http.Request) (bool, string) {
				g, _, _, _ := settingsSvc.LoadGeneral(r.Context())
				return g.MaintenanceMode, g.MaintenanceMessage
			},
			StatusHandler: staffSvc.HandlePublicStatus,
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

// initFilesServiceFromSettings 按 DB 优先、环境变量兜底读取 S3 连接配置（重启生效，不回写进程环境变量）。
func initFilesServiceFromSettings(ctx context.Context, pool *pgxpool.Pool, cfg config.Config, settingsSvc *settings.Service, logger *slog.Logger) (*files.Service, error) {
	s3Cfg, err := settingsSvc.EffectiveStorageConfig(ctx)
	if err != nil {
		return nil, fmt.Errorf("storage_settings_load_failed: %w", err)
	}
	if strings.TrimSpace(s3Cfg.Endpoint) == "" || strings.TrimSpace(s3Cfg.Bucket) == "" {
		return &files.Service{Pool: pool, AppRegion: cfg.Region}, nil
	}
	if s3Cfg.AccessKey == "" || s3Cfg.SecretKey == "" {
		return nil, errors.New("s3_credentials_missing")
	}
	return buildFilesService(ctx, pool, cfg.Region, s3Cfg, logger)
}

func buildFilesService(ctx context.Context, pool *pgxpool.Pool, appRegion string, s3Cfg storage.Config, logger *slog.Logger) (*files.Service, error) {
	svc, err := files.NewServiceFromStorageConfig(ctx, pool, appRegion, s3Cfg)
	if err != nil {
		return nil, err
	}
	if logger != nil {
		region := strings.TrimSpace(s3Cfg.Region)
		if region == "" {
			region = "us-east-1"
		}
		logger.Info("已加载对象存储启动配置",
			slog.String("bucket", s3Cfg.Bucket),
			slog.String("region", region),
			slog.Bool("has_public_presign_endpoint", strings.TrimSpace(s3Cfg.PublicEndpoint) != ""),
		)
	}
	return svc, nil
}

// deriveDomainConfig 从运行配置中的 Origin / Host 自动解析平台根域与保留主机清单，消除硬编码。
func deriveDomainConfig(cfg config.Config) (string, []string) {
	seen := make(map[string]struct{})
	reserved := make([]string, 0, 8)
	addHost := func(h string) {
		h = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if h == "" || net.ParseIP(h) != nil || h == "localhost" || strings.HasSuffix(h, ".localhost") || !strings.Contains(h, ".") {
			return
		}
		if _, ok := seen[h]; ok {
			return
		}
		seen[h] = struct{}{}
		reserved = append(reserved, h)
	}
	originHost := func(raw string) string {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil {
			return ""
		}
		return u.Hostname()
	}

	candidates := []string{
		originHost(cfg.WebOrigin),
		originHost(cfg.AppOrigin),
		originHost(cfg.StaffOrigin),
		cfg.ShortHost,
		cfg.FileHost,
		cfg.SaaSTarget,
	}
	brandDomain := ""
	for _, c := range candidates {
		addHost(c)
		if brandDomain == "" {
			if root := extractRootDomain(c); root != "" {
				brandDomain = root
			}
		}
	}
	if brandDomain != "" {
		addHost(brandDomain)
	}
	return brandDomain, reserved
}

func extractRootDomain(host string) string {
	return domainx.RegistrableDomain(host)
}

func splitCSVAllowlist(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}
