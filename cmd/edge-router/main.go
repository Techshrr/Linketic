package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/analytics"
	"github.com/linketic/linketic/internal/edge"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/redis"
	"github.com/linketic/linketic/internal/settings"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "edge-router 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	httpx.SetErrorBaseURL(httpx.ResolveErrorBaseURL(cfg.ErrorBaseURL, cfg.WebOrigin))
	logger := logx.New("edge-router", cfg.AppEnv, slog.LevelInfo)

	if cfg.PostgresDSN == "" {
		logger.Error("缺少必要依赖配置 POSTGRES_DSN，拒绝启动")
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := db.Open(ctx, cfg.PostgresDSN)
	if err != nil {
		logger.Error("初始化 PostgreSQL 只读连接失败", slog.String("error", "database_connect_failed"))
		os.Exit(1)
	}
	defer pool.Close()

	var redisClient *goredis.Client
	if cfg.RedisURL != "" {
		if rdb, err := redis.Open(ctx, cfg.RedisURL); err == nil {
			redisClient = rdb
			defer func() { _ = redisClient.Close() }()
		} else {
			logger.Warn("Redis 暂不可达，边缘网关将使用 L1+主库兜底模式运行")
		}
	}

	edgeSvc := edge.NewService(pool, redisClient, cfg, logger)
	var cipher *crypto.Cipher
	if cfg.FieldEncryptionKey != "" {
		if c, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey); err == nil {
			cipher = c
			edgeSvc.Cipher = c
		} else {
			logger.Error("初始化 FIELD_ENCRYPTION_KEY 失败", slog.String("error", "cipher_init_failed"))
			os.Exit(1)
		}
	}
	if strings.TrimSpace(cfg.TrustedProxyCIDRs) != "" {
		httpapi.SetTrustedProxyCIDRs(cfg.TrustedProxyCIDRs)
		analytics.SetGeoTrustedProxyCIDRs(cfg.TrustedProxyCIDRs)
	}
	settingsSvc := settings.NewService(pool, cipher, cfg)
	edgeSvc.BrandNameProvider = func(c context.Context) string {
		g, _, _, _ := settingsSvc.LoadGeneral(c)
		return g.BrandName
	}
	edgeSvc.BrandLogoPairProvider = func(c context.Context) (string, string) {
		ba := settingsSvc.BuildBrandAssetsPublic(c)
		return ba.LogoLightURL, ba.LogoDarkURL
	}
	edgeSvc.BrandLogoProvider = func(c context.Context) string {
		ba := settingsSvc.BuildBrandAssetsPublic(c)
		if ba.LogoLightURL != "" {
			return ba.LogoLightURL
		}
		return ba.LogoDarkURL
	}
	edgeSvc.BrandFaviconProvider = func(c context.Context) string {
		return settingsSvc.BuildBrandAssetsPublic(c).FaviconURL
	}
	s3Cfg, s3Err := settingsSvc.EffectiveStorageConfig(ctx)
	if s3Err != nil {
		logger.Warn("读取对象存储启动配置失败，文件代理将返回 503", slog.String("error", s3Err.Error()))
	} else if s3Cfg.Endpoint != "" {
		if sc, err := storage.NewClient(s3Cfg); err == nil {
			edgeSvc.Storage = sc
		} else {
			logger.Warn("初始化 S3/MinIO 客户端失败，文件代理将返回 503", slog.String("error", err.Error()))
		}
	}
	if redisClient != nil {
		edgeSvc.Analytics = analytics.NewProducer(ctx, redisClient, 4096, logger)
	}
	go edgeSvc.StartSyncLoop(ctx)

	checks := []httpapi.DependencyCheck{
		{
			Name:     "self",
			Critical: true,
			Check: func(context.Context) (bool, string, error) {
				return false, "正常", nil
			},
		},
		{
			Name:     "postgres",
			Critical: true,
			Check: func(c context.Context) (bool, string, error) {
				if err := db.Ping(c, pool); err != nil {
					return false, "PostgreSQL 不可读", err
				}
				return false, "可读", nil
			},
		},
	}

	srv := &http.Server{
		Addr:              cfg.EdgeRouterAddr,
		Handler:           edge.NewRouter(edgeSvc, checks),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("访客边缘网关已启动", slog.String("addr", cfg.EdgeRouterAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		logger.Info("收到停止信号，正在优雅关闭 edge-router")
	case err := <-errCh:
		logger.Error("边缘网关异常退出", slog.String("error", err.Error()))
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}
