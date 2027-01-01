package settings

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/version"
)

func openSettingsRemediationSvc(t *testing.T, cfg config.Config) *Service {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过系统设置集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 51)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(pool, cip, cfg)
	svc.MailDir = filepath.Join("..", "..", "product", "mail")
	svc.LegalDir = filepath.Join("..", "..", "product", "legal")
	return svc
}

func TestP0_03_RuntimeGuardsAndUnifiedVersion(t *testing.T) {
	ctx := context.Background()
	var sesHits atomic.Int32
	sesSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		sesHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer sesSrv.Close()

	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		BrandName:          "Linketic",
		WebOrigin:          "http://127.0.0.1:4321",
		AppOrigin:          "http://127.0.0.1:5173",
		StaffOrigin:        "http://127.0.0.1:5174",
		ShortHost:          "s.gojet.test",
		FileHost:           "f.content.test",
		MailMode:           "ses",
		AWSRegion:          "us-east-1",
		SESFromAddress:     "noreply@example.com",
		SESAccessKeyID:     "test-ak",
		SESSecretAccessKey: "test-sk",
		SESEndpointURL:     sesSrv.URL,
		AllowRealEmail:     false, // 环境总开关关闭！
		AllowPaidCheckout:  false, // 环境总开关关闭！
		BillingMode:        "stripe",
		StripeSecretKey:    "sk_test_fake",
	}
	svc := openSettingsRemediationSvc(t, cfg)
	// 跨包并行测试互斥锁：序列化对全局单例表 system_settings 的读写与清理（LIFO：先注册解锁，再注册 DELETE）
	lockConn, err := svc.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock(781234901234567)`); err != nil {
		lockConn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234567)`)
		lockConn.Release()
	})
	t.Cleanup(func() {
		_, _ = svc.Pool.Exec(context.Background(), `DELETE FROM system_settings WHERE key IN ('mail','payments')`)
	})

	// 1. 环境 ALLOW_REAL_EMAIL=false 时，即使 DB 配置为 ses 且带凭据，BuildEffectiveSender 必须返回 ErrRealEmailDisabled
	cat, err := svc.BuildCatalog(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, mode, err := svc.BuildEffectiveSender(ctx, cat); !errors.Is(err, mail.ErrRealEmailDisabled) {
		t.Fatalf("ALLOW_REAL_EMAIL=false 时严禁放行外部邮件发送器，期望 ErrRealEmailDisabled（实际 mode=%q, err=%v）", mode, err)
	}
	if sesHits.Load() != 0 {
		t.Fatalf("环境总开关关闭时 SES 替身命中必须为 0，实际 %d", sesHits.Load())
	}

	// 1b. DB 读取失败时绝不能静默回退默认值
	badPool, err := pgxpool.New(ctx, os.Getenv("POSTGRES_DSN"))
	if err != nil {
		t.Fatal(err)
	}
	badPool.Close()
	badSvc := NewService(badPool, svc.Cipher, cfg)
	badSvc.MailDir = svc.MailDir
	if _, _, _, _, err := badSvc.LoadMailStrict(ctx); err == nil || !strings.Contains(err.Error(), "mail_settings_load_failed") {
		t.Fatalf("DB 读失败时 LoadMailStrict 必须向上传播错误，实际 %v", err)
	}
	if _, _, err := badSvc.ResolveSender(ctx); err == nil || !strings.Contains(err.Error(), "mail_settings_load_failed") {
		t.Fatalf("DB 读失败时 ResolveSender 必须向上传播错误，实际 %v", err)
	}

	// 1c. 存储/域名/安全运行期元信息不得虚假宣称全字段即时生效
	stMeta := svc.BuildModuleRuntimeMeta(ctx, KeyStorage)
	if stMeta.ApplyMode != "restart_required" || strings.Contains(stMeta.EffectiveSummary, "分发参数即时生效") {
		t.Fatalf("storage RuntimeMeta 不真实: %+v", stMeta)
	}
	domMeta := svc.BuildModuleRuntimeMeta(ctx, KeyDomains)
	if !strings.Contains(domMeta.EffectiveSummary, "short_host") || !strings.Contains(domMeta.EffectiveSummary, "仅环境变量生效") {
		t.Fatalf("domains RuntimeMeta 未如实说明 env-only 字段: %+v", domMeta)
	}
	secMeta := svc.BuildModuleRuntimeMeta(ctx, KeySecurity)
	if !strings.Contains(secMeta.EffectiveSummary, "trusted_proxy_cidrs") || !strings.Contains(secMeta.EffectiveSummary, "仅环境变量生效") {
		t.Fatalf("security RuntimeMeta 未如实说明 env-only 字段: %+v", secMeta)
	}

	// 2. 环境 ALLOW_PAID_CHECKOUT=false 时，即使 DB 将 allow_paid_checkout 设为 true，EffectivePayments 必须锁死为 disabled
	_, _, err = svc.SavePayments(ctx, PaymentsValue{BillingMode: "stripe", AllowPaidCheckout: true, StripeEnabled: true}, nil, nil, nil, nil, false, false, false, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	payRT := svc.EffectivePayments(ctx)
	if payRT.EffectiveAllowPaid || payRT.EffectiveMode != "disabled" || !payRT.EnvLocked {
		t.Fatalf("ALLOW_PAID_CHECKOUT=false 时应锁死为 disabled: %+v", payRT)
	}

	// 3. RuntimeMeta 必须返回真实构建版本 version.Version（而非硬编码 1.0.1）
	meta := svc.RuntimeMeta(ctx)
	if got, _ := meta["version"].(string); got != version.Version {
		t.Fatalf("RuntimeMeta version 期望 %q，实际 %q", version.Version, got)
	}
	if got, _ := meta["billing_effective_mode"].(string); got != "disabled" {
		t.Fatalf("RuntimeMeta billing_effective_mode 期望 disabled，实际 %q", got)
	}
}
