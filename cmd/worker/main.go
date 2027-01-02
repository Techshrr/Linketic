package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/analyticsapi"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/moderation"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/db"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/redis"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/privacy"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/webhooks"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "worker 启动被拒绝: %v\n", err)
		os.Exit(1)
	}
	httpx.SetErrorBaseURL(httpx.ResolveErrorBaseURL(cfg.ErrorBaseURL, cfg.WebOrigin))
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

	// 初始化加密器与 M1 本地适配器（production 下已在 config 与适配器构造器强制拒绝）
	cipher, err := crypto.NewCipherFromEncoded(cfg.FieldEncryptionKey)
	if err != nil {
		logger.Error("初始化 FIELD_ENCRYPTION_KEY 失败", slog.String("error", "cipher_init_failed"))
		os.Exit(1)
	}

	mailDir := filepath.Join("product", "mail")
	allowedHosts := extractHosts(cfg.WebOrigin, cfg.AppOrigin)
	supportURL := strings.TrimRight(cfg.WebOrigin, "/") + "/contact"
	cat, err := mail.LoadCatalog(mailDir, cfg.BrandName, supportURL, allowedHosts)
	if err != nil {
		logger.Error("加载邮件模板目录失败", slog.String("error", err.Error()))
		os.Exit(1)
	}
	mailSender, err := initStartupMailSender(cfg, cat, logger)
	if err != nil {
		logger.Error("初始化邮件适配器失败", slog.String("error", err.Error()))
		os.Exit(1)
	}
	var scanner threat.Scanner
	threatModeLower := strings.ToLower(strings.TrimSpace(cfg.ThreatMode))
	if (threatModeLower == "webrisk" || threatModeLower == "web_risk") && strings.TrimSpace(cfg.WebRiskAPIKey) == "" {
		logger.Warn("未配置 WEBRISK_API_KEY，URL 威胁检测启动期保持未配置关闭状态（待运营后台配置，资源保持待审核 fail-closed）")
	} else {
		var sErr error
		scanner, sErr = threat.NewScanner(cfg)
		if sErr != nil {
			logger.Error("初始化安全扫描适配器失败", slog.String("error", sErr.Error()))
			os.Exit(1)
		}
	}

	settingsSvc := settings.NewService(pool, cipher, cfg)
	mailWorker := &messaging.Worker{
		Pool:              pool,
		Sender:            mailSender,
		SenderResolver:    settingsSvc.ResolveSender,
		Cipher:            cipher,
		AppOrigin:         cfg.AppOrigin,
		UnsubscribeSecret: messaging.DeriveUnsubscribeSecret(cfg.FieldEncryptionKey),
		Logger:            logger,
	}
	modWorker := &moderation.Worker{
		Pool:            pool,
		Redis:           rdb,
		Scanner:         scanner,
		ScannerResolver: settingsSvc.ResolveThreatScanner,
		Cipher:          cipher,
		AppOrigin:       cfg.AppOrigin,
		WebOrigin:       cfg.WebOrigin,
		EnableWebhooks:  cfg.EnableWebhooks,
		Logger:          logger,
	}
	domainProvider, err := domain.NewProviderFromConfig(cfg)
	if err != nil {
		logger.Error("初始化域名适配器失败", slog.String("error", err.Error()))
		os.Exit(1)
	}
	batchWorker := &moderation.BatchWorker{
		Pool:           pool,
		Redis:          rdb,
		EnableWebhooks: cfg.EnableWebhooks,
		Logger:         logger,
	}
	domainWorker := &moderation.DomainWorker{
		Pool:             pool,
		Redis:            rdb,
		Provider:         domainProvider,
		ProviderResolver: settingsSvc.ResolveDomainProvider,
		Cipher:           cipher,
		AppOrigin:        cfg.AppOrigin,
		WebOrigin:        cfg.WebOrigin,
		EnableWebhooks:   cfg.EnableWebhooks,
		Logger:           logger,
	}
	var fileScanner filescan.Scanner
	fsModeLower := strings.ToLower(strings.TrimSpace(cfg.FilescanMode))
	if (fsModeLower == "clamav" && strings.TrimSpace(cfg.ClamAVAddr) == "") ||
		(fsModeLower == "http" && strings.TrimSpace(cfg.FilescanHTTPURL) == "") {
		logger.Warn("未配置文件安全扫描服务端地址，文件扫描启动期保持未配置关闭状态（待运营后台配置，文件保持 pending fail-closed）",
			slog.String("filescan_mode", fsModeLower))
	} else {
		var fErr error
		fileScanner, fErr = filescan.NewScannerFromConfig(cfg)
		if fErr != nil {
			logger.Error("初始化文件扫描适配器失败", slog.String("error", fErr.Error()))
			os.Exit(1)
		}
	}
	var s3Client *storage.Client
	s3Cfg, s3Err := settingsSvc.EffectiveStorageConfig(ctx)
	if s3Err != nil {
		logger.Warn("读取对象存储配置失败，文件扫描将保持 fail-closed 待处理状态", slog.String("error", s3Err.Error()))
	} else if s3Cfg.Endpoint != "" {
		if c, sErr := storage.NewClient(s3Cfg); sErr == nil {
			s3Client = c
		} else {
			logger.Warn("初始化 S3/MinIO 客户端失败，文件扫描将仅执行元数据规则校验", slog.String("error", sErr.Error()))
		}
	}
	fileWorker := &moderation.FileWorker{
		Pool:            pool,
		Redis:           rdb,
		Scanner:         fileScanner,
		ScannerResolver: settingsSvc.ResolveFileScanner,
		Storage:         s3Client,
		Cipher:          cipher,
		AppOrigin:       cfg.AppOrigin,
		WebOrigin:       cfg.WebOrigin,
		EnableWebhooks:  cfg.EnableWebhooks,
		Logger:          logger,
	}
	csvWorker := &moderation.CSVWorker{
		Pool:           pool,
		BlockedHosts:   []string{cfg.ShortHost, cfg.FileHost},
		EnableWebhooks: cfg.EnableWebhooks,
		Logger:         logger,
	}
	bioWorker := &moderation.BioWorker{
		Pool:            pool,
		Redis:           rdb,
		Scanner:         scanner,
		ScannerResolver: settingsSvc.ResolveThreatScanner,
		EnableWebhooks:  cfg.EnableWebhooks,
		Logger:          logger,
	}
	webhookDispatcher := &webhooks.Dispatcher{
		Pool:    pool,
		Cipher:  cipher,
		Enabled: cfg.EnableWebhooks,
		Logger:  logger,
	}
	billingReconciler := &moderation.BillingReconciler{
		Pool:      pool,
		Cipher:    cipher,
		AppOrigin: cfg.AppOrigin,
		WebOrigin: cfg.WebOrigin,
		Logger:    logger,
	}
	domainCertChecker := &moderation.DomainCertChecker{
		Pool:      pool,
		Cipher:    cipher,
		AppOrigin: cfg.AppOrigin,
		WebOrigin: cfg.WebOrigin,
		Logger:    logger,
	}
	privacyCloser := &moderation.PrivacyCloser{
		Pool:      pool,
		Redis:     rdb,
		Cipher:    cipher,
		AppOrigin: cfg.AppOrigin,
		WebOrigin: cfg.WebOrigin,
		Logger:    logger,
	}
	exportPolicy := privacy.LoadExportPolicyFromEnv()
	exportStore, expStoreErr := privacy.ResolveExportStore(ctx, exportPolicy, s3Cfg)
	if expStoreErr != nil {
		logger.Warn("初始化个人数据导出存储失败，导出任务将返回不可用状态", slog.String("error", expStoreErr.Error()))
	}
	exportWorker := &privacy.ExportWorker{
		Pool:      pool,
		Store:     exportStore,
		Cipher:    cipher,
		Policy:    exportPolicy,
		AppOrigin: cfg.AppOrigin,
		Logger:    logger,
	}
	ticketLifecycleWorker := &moderation.TicketLifecycleWorker{
		Pool:      pool,
		Cipher:    cipher,
		Settings:  settingsSvc,
		AppOrigin: cfg.AppOrigin,
		Logger:    logger,
	}
	invoiceLifecycleWorker := &moderation.InvoiceLifecycleWorker{
		Pool:      pool,
		Cipher:    cipher,
		Settings:  settingsSvc,
		AppOrigin: cfg.AppOrigin,
		Logger:    logger,
	}
	statusProbeWorker := &moderation.StatusProbeWorker{
		Pool:         pool,
		Settings:     settingsSvc,
		Config:       cfg,
		Logger:       logger,
		WebProbeURL:  strings.TrimSpace(os.Getenv("STATUS_PROBE_WEB_URL")),
		AppProbeURL:  strings.TrimSpace(os.Getenv("STATUS_PROBE_APP_URL")),
		APIProbeURL:  strings.TrimSpace(os.Getenv("STATUS_PROBE_API_URL")),
		EdgeProbeURL: strings.TrimSpace(os.Getenv("STATUS_PROBE_EDGE_URL")),
	}

	// 启动 outbox 核心异步消费循环（排除 webhook.dispatch，与外部回调投递隔离）
	go runOutboxLoop(ctx, pool, mailWorker, modWorker, batchWorker, domainWorker, fileWorker, csvWorker, bioWorker, billingReconciler, exportWorker, logger)
	// 启动独立 Webhook 投递消费循环（每端点独立重试与退避，绝不阻塞邮件/审核等核心任务）
	go runWebhookDispatchLoop(ctx, pool, webhookDispatcher, logger)
	go runWebhookPrevSecretCleanupLoop(ctx, pool, logger)
	go runExpiredUploadCleanupLoop(ctx, fileWorker, logger)
	go runBillingReconcileLoop(ctx, billingReconciler, logger)
	go runDomainCertCheckLoop(ctx, domainCertChecker, logger)
	go runPrivacyCloseLoop(ctx, privacyCloser, logger)
	go runPrivacyExportLoop(ctx, exportWorker, logger)
	go runExpiredAnalyticsExportCleanupLoop(ctx, pool, logger)
	go runTicketLifecycleLoop(ctx, ticketLifecycleWorker, logger)
	go runInvoiceLifecycleLoop(ctx, invoiceLifecycleWorker, logger)
	go runStatusProbeLoop(ctx, statusProbeWorker, logger)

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
		logger.Info("后台 worker 服务已启动", slog.String("addr", cfg.WorkerHealthAddr))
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

func runOutboxLoop(ctx context.Context, pool *pgxpool.Pool, mailW *messaging.Worker, modW *moderation.Worker, batchW *moderation.BatchWorker, domainW *moderation.DomainWorker, fileW *moderation.FileWorker, csvW *moderation.CSVWorker, bioW *moderation.BioWorker, billingR *moderation.BillingReconciler, exportW *privacy.ExportWorker, logger *slog.Logger) {
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var records []outbox.Record
			err := tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
				batch, err := outbox.ClaimBatchExcludingTopics(ctx, pgtx, []string{webhooks.TopicDispatch}, 20, 30*time.Second)
				if err != nil {
					return err
				}
				records = batch
				return nil
			})
			if err != nil {
				if ctx.Err() == nil {
					logger.Warn("抢占 outbox 批次失败", slog.String("error", err.Error()))
				}
				continue
			}

			for _, rec := range records {
				var handleErr error
				switch rec.Topic {
				case "mail.send":
					handleErr = mailW.HandleOutbox(ctx, rec)
				case "resource.scan":
					handleErr = modW.HandleOutbox(ctx, rec)
				case "resources.batch":
					handleErr = batchW.HandleOutbox(ctx, rec)
				case "domain.verify":
					handleErr = domainW.HandleVerify(ctx, rec)
				case "domain.detach":
					handleErr = domainW.HandleDetach(ctx, rec)
				case "file.scan":
					handleErr = fileW.HandleOutbox(ctx, rec)
				case "file.purge":
					var p struct {
						Bucket    string `json:"bucket"`
						ObjectKey string `json:"object_key"`
					}
					if err := json.Unmarshal(rec.Payload, &p); err != nil {
						logger.Warn("file.purge 载荷无效，跳过", slog.String("error", err.Error()))
					} else if fileW.Storage != nil && fileW.Storage.Configured() && p.Bucket != "" && p.ObjectKey != "" {
						handleErr = fileW.Storage.DeleteObject(ctx, p.Bucket, p.ObjectKey)
					} else {
						logger.Warn("file.purge 缺少对象存储客户端或键值，已记录待人工对账",
							slog.String("business_key", rec.BusinessKey))
					}
				case "csv.import":
					handleErr = csvW.HandleOutbox(ctx, rec)
				case "bio.publish":
					handleErr = bioW.HandleOutbox(ctx, rec)
				case "billing.reconcile":
					_, handleErr = billingR.ReconcileOnce(ctx)
				case "privacy.export":
					handleErr = exportW.HandleOutbox(ctx, rec)
				default:
					// 未知主题标记完成避免死循环堵塞队列
					logger.Warn("忽略未知 outbox 主题", slog.String("topic", rec.Topic))
				}

				if handleErr != nil {
					if rec.Topic == "mail.send" && errors.Is(handleErr, mail.ErrRealEmailDisabled) {
						_ = outbox.MarkFinished(ctx, pool, rec.ID)
						logger.Warn("邮件任务被环境总开关阻断，已结束 outbox 不再重试",
							slog.String("business_key", rec.BusinessKey),
							slog.String("error", truncateErr(handleErr.Error())),
						)
						continue
					}
					if (rec.Topic == "domain.verify" || rec.Topic == "domain.detach") && errors.Is(handleErr, settings.ErrExternalPublishDisabled) {
						_ = outbox.MarkFinished(ctx, pool, rec.ID)
						logger.Warn("域名外部发布任务被环境总开关阻断，已结束 outbox 不再重试",
							slog.String("topic", rec.Topic),
							slog.String("business_key", rec.BusinessKey),
							slog.String("error", truncateErr(handleErr.Error())),
						)
						continue
					}
					var retryAfter time.Duration
					if rec.Topic == "mail.send" {
						var ok bool
						retryAfter, ok = messaging.MailRetryDelay(rec.Attempts)
						if !ok {
							messaging.MarkExhausted(ctx, pool, rec)
							_ = outbox.MarkFinished(ctx, pool, rec.ID)
							logger.Warn("邮件重试次数耗尽，转入人工排查队列",
								slog.String("business_key", rec.BusinessKey),
								slog.Int("attempts", rec.Attempts),
							)
							continue
						}
					} else {
						retryAfter = time.Duration(min(60, rec.Attempts*5)) * time.Second
					}
					_ = outbox.MarkFailed(ctx, pool, rec.ID, truncateErr(handleErr.Error()), retryAfter)
					logger.Warn("outbox 事件处理失败，已调度重试",
						slog.String("topic", rec.Topic),
						slog.Int("attempts", rec.Attempts),
						slog.String("error", truncateErr(handleErr.Error())),
					)
					continue
				}
				_ = outbox.MarkFinished(ctx, pool, rec.ID)
			}
		}
	}
}

func extractHosts(origins ...string) []string {
	var hosts []string
	for _, raw := range origins {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err == nil && u.Host != "" {
			hosts = append(hosts, u.Host)
		}
	}
	return hosts
}

func runWebhookDispatchLoop(ctx context.Context, pool *pgxpool.Pool, dispatcher *webhooks.Dispatcher, logger *slog.Logger) {
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var records []outbox.Record
			err := tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
				batch, err := outbox.ClaimBatchForTopics(ctx, pgtx, []string{webhooks.TopicDispatch}, 20, 30*time.Second)
				if err != nil {
					return err
				}
				records = batch
				return nil
			})
			if err != nil {
				if ctx.Err() == nil {
					logger.Warn("抢占 Webhook outbox 批次失败", slog.String("error", err.Error()))
				}
				continue
			}

			for _, rec := range records {
				if handleErr := dispatcher.HandleOutbox(ctx, rec); handleErr != nil {
					_ = outbox.MarkFailed(ctx, pool, rec.ID, "dispatch_internal_error", 5*time.Second)
					logger.Warn("Webhook 投递调度异常，已安排重试",
						slog.String("event_id", rec.ID.String()),
						slog.String("business_key", rec.BusinessKey),
						slog.Int("attempts", rec.Attempts),
						slog.String("error", truncateErr(handleErr.Error())),
					)
				}
			}
		}
	}
}

func runWebhookPrevSecretCleanupLoop(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) {
	if n, err := webhooks.CleanupExpiredPreviousSecrets(ctx, pool, time.Now().UTC()); err != nil {
		logger.Warn("启动清理过期 Webhook 旧密钥密文失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动已清理过期 Webhook 旧密钥密文", slog.Int64("count", n))
	}

	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := webhooks.CleanupExpiredPreviousSecrets(ctx, pool, time.Now().UTC()); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时清理过期 Webhook 旧密钥密文失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时已清理过期 Webhook 旧密钥密文", slog.Int64("count", n))
			}
		}
	}
}

func runExpiredUploadCleanupLoop(ctx context.Context, fileW *moderation.FileWorker, logger *slog.Logger) {
	// 启动时先清理一次，之后每 5 分钟扫描一次过期未完成分片上传
	if n, err := fileW.CleanupExpiredUploads(ctx, 50); err != nil {
		logger.Warn("启动清理过期上传失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("已清理过期分片上传", slog.Int("count", n))
	}

	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := fileW.CleanupExpiredUploads(ctx, 50); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时清理过期上传失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("已清理过期分片上传", slog.Int("count", n))
			}
		}
	}
}

func runBillingReconcileLoop(ctx context.Context, reconciler *moderation.BillingReconciler, logger *slog.Logger) {
	if n, err := reconciler.ReconcileOnce(ctx); err != nil {
		logger.Warn("启动执行账单对账失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动执行账单宽限提醒", slog.Int("count", n))
	}

	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := reconciler.ReconcileOnce(ctx); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时执行账单对账失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时执行账单宽限提醒", slog.Int("count", n))
			}
		}
	}
}

func runDomainCertCheckLoop(ctx context.Context, checker *moderation.DomainCertChecker, logger *slog.Logger) {
	if n, err := checker.CheckExpiringOnce(ctx); err != nil {
		logger.Warn("启动执行域名证书到期检查失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动执行域名证书到期提醒", slog.Int("count", n))
	}

	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := checker.CheckExpiringOnce(ctx); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时执行域名证书到期检查失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时执行域名证书到期提醒", slog.Int("count", n))
			}
		}
	}
}

func runPrivacyCloseLoop(ctx context.Context, closer *moderation.PrivacyCloser, logger *slog.Logger) {
	if n, err := closer.FinalizeDueClosuresOnce(ctx); err != nil {
		logger.Warn("启动执行到期注销清理失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动完成到期注销请求", slog.Int("count", n))
	}

	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := closer.FinalizeDueClosuresOnce(ctx); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时执行到期注销清理失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时完成到期注销请求", slog.Int("count", n))
			}
		}
	}
}

func runPrivacyExportLoop(ctx context.Context, exportW *privacy.ExportWorker, logger *slog.Logger) {
	if n, err := exportW.CleanupExpiredExports(ctx, 50); err != nil {
		logger.Warn("启动清理过期个人数据导出文件失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动已清理过期个人数据导出文件", slog.Int("count", n))
	}

	claimTicker := time.NewTicker(15 * time.Second)
	cleanupTicker := time.NewTicker(10 * time.Minute)
	defer claimTicker.Stop()
	defer cleanupTicker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-claimTicker.C:
			if n, err := exportW.ClaimAndProcessBatch(ctx, 5); err != nil {
				if ctx.Err() == nil {
					logger.Warn("轮询个人数据导出任务失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("已处理个人数据导出任务", slog.Int("count", n))
			}
		case <-cleanupTicker.C:
			if n, err := exportW.CleanupExpiredExports(ctx, 50); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时清理过期个人数据导出文件失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时已清理过期个人数据导出文件", slog.Int("count", n))
			}
		}
	}
}

func runExpiredAnalyticsExportCleanupLoop(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) {
	exportDir := strings.TrimSpace(os.Getenv("EXPORT_DIR"))
	if n, err := analyticsapi.CleanupExpiredExports(ctx, pool, exportDir, 100); err != nil {
		logger.Warn("启动清理过期统计导出文件失败", slog.String("error", err.Error()))
	} else if n > 0 {
		logger.Info("启动已清理过期统计导出文件", slog.Int("count", n))
	}

	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if n, err := analyticsapi.CleanupExpiredExports(ctx, pool, exportDir, 100); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时清理过期统计导出文件失败", slog.String("error", err.Error()))
				}
			} else if n > 0 {
				logger.Info("定时已清理过期统计导出文件", slog.Int("count", n))
			}
		}
	}
}

func runTicketLifecycleLoop(ctx context.Context, w *moderation.TicketLifecycleWorker, logger *slog.Logger) {
	// 启动 10 秒后首轮巡检，之后每 1 分钟巡检一次
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		if reminded, closed, err := w.ProcessOnce(ctx); err != nil {
			if ctx.Err() == nil {
				logger.Warn("启动执行工单生命周期巡检失败", slog.String("error", err.Error()))
			}
		} else if reminded > 0 || closed > 0 {
			logger.Info("启动执行工单生命周期巡检", slog.Int("reminded", reminded), slog.Int("closed", closed))
		}
	}

	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if reminded, closed, err := w.ProcessOnce(ctx); err != nil {
				if ctx.Err() == nil {
					logger.Warn("定时执行工单生命周期巡检失败", slog.String("error", err.Error()))
				}
			} else if reminded > 0 || closed > 0 {
				logger.Info("定时执行工单生命周期巡检", slog.Int("reminded", reminded), slog.Int("closed", closed))
			}
		}
	}
}

func runInvoiceLifecycleLoop(ctx context.Context, w *moderation.InvoiceLifecycleWorker, logger *slog.Logger) {
	// 启动 15 秒后首轮巡检，之后每 2 分钟巡检一次
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		if _, err := w.RunOnce(ctx); err != nil && ctx.Err() == nil {
			logger.Warn("启动执行账单生命周期巡检失败", slog.String("error", err.Error()))
		}
	}

	ticker := time.NewTicker(2 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := w.RunOnce(ctx); err != nil && ctx.Err() == nil {
				logger.Warn("定时执行账单生命周期巡检失败", slog.String("error", err.Error()))
			}
		}
	}
}

func runStatusProbeLoop(ctx context.Context, w *moderation.StatusProbeWorker, logger *slog.Logger) {
	// 启动 5 秒后执行首轮真实探测，之后每 60 秒探测一次
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		if _, err := w.RunOnce(ctx); err != nil && ctx.Err() == nil {
			logger.Warn("启动执行服务状态探针失败", slog.String("error", err.Error()))
		}
	}

	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := w.RunOnce(ctx); err != nil && ctx.Err() == nil {
				logger.Warn("定时执行服务状态探针失败", slog.String("error", err.Error()))
			}
		}
	}
}

func truncateErr(s string) string {
	if len(s) > 120 {
		return s[:120]
	}
	return s
}

// initStartupMailSender 初始化启动期邮件适配器。
// 当 ALLOW_REAL_EMAIL=true 且 MAIL_MODE 为 smtp/ses，但环境变量尚未配置 SMTP_HOST 或 SES 凭据时，
// 不阻断 worker 启动，而是打印简体中文 Warn 日志并将启动期 mailSender 置为 nil，
// 运行时由 settingsSvc.ResolveSender 按数据库系统设置实时解析（DB 也未配置则严格 fail-closed 拦截）。
func initStartupMailSender(cfg config.Config, cat *mail.Catalog, logger *slog.Logger) (mail.Sender, error) {
	sender, err := mail.NewSender(cfg, cat)
	if err == nil {
		return sender, nil
	}
	mode := strings.ToLower(strings.TrimSpace(cfg.MailMode))
	if cfg.AllowRealEmail && (mode == "smtp" || mode == "ses") && isMissingEnvMailCredentials(cfg, mode) {
		if logger != nil {
			logger.Warn("环境变量未配置外部邮件参数，启动期邮件发送器已置空；运行时将按运营后台系统设置实时解析（若后台也未配置将严格 fail-closed 拦截）",
				slog.String("mail_mode", mode),
				slog.String("detail", err.Error()),
			)
		}
		return nil, nil
	}
	return nil, err
}

func isMissingEnvMailCredentials(cfg config.Config, mode string) bool {
	switch mode {
	case "smtp":
		if strings.TrimSpace(cfg.SMTPHost) == "" {
			return true
		}
		if strings.TrimSpace(cfg.SMTPUsername) != "" && cfg.SMTPPassword == "" {
			return true
		}
		from := strings.TrimSpace(cfg.MailFrom)
		if from == "" || !strings.Contains(from, "@") {
			return true
		}
		return false
	case "ses":
		return strings.TrimSpace(cfg.AWSRegion) == "" ||
			strings.TrimSpace(cfg.SESFromAddress) == "" ||
			strings.TrimSpace(cfg.SESAccessKeyID) == "" ||
			strings.TrimSpace(cfg.SESSecretAccessKey) == ""
	default:
		return false
	}
}
