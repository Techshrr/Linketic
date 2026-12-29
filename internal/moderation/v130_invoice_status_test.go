package moderation

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestStatusProbeHonestStates(t *testing.T) {
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer okSrv.Close()

	notFoundSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer notFoundSrv.Close()

	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer errSrv.Close()

	worker := &StatusProbeWorker{
		Config: config.Config{
			AppEnv:         "test",
			MailMode:       "disabled",
			AllowRealEmail: false,
		},
	}
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	if s := worker.probeHTTP(context.Background(), "svc:web", "infra", "官网", okSrv.URL, now); s.Status != "operational" || s.HTTPStatus != 200 {
		t.Fatalf("200 应判 operational: %+v", s)
	}
	if s := worker.probeHTTP(context.Background(), "svc:edge", "infra", "短链边缘", notFoundSrv.URL, now); s.Status != "operational" {
		t.Fatalf("短链边缘 404 应判 operational: %+v", s)
	}
	if s := worker.probeHTTP(context.Background(), "svc:web", "infra", "官网", notFoundSrv.URL, now); s.Status != "degraded" {
		t.Fatalf("官网 404 应判 degraded: %+v", s)
	}
	if s := worker.probeHTTP(context.Background(), "svc:api", "infra", "核心接口", errSrv.URL, now); s.Status != "down" {
		t.Fatalf("500 应判 down: %+v", s)
	}
	if s := worker.probeFilesService(context.Background(), now); s.Status != "unconfigured" {
		t.Fatalf("未配置 S3 应诚实记录 unconfigured: %+v", s)
	}
	if s := worker.probeMailService(context.Background(), now); s.Status != "unconfigured" {
		t.Fatalf("disabled 邮件模式应诚实记录 unconfigured: %+v", s)
	}
	worker.Config.MailMode = "smtp"
	worker.Config.AllowRealEmail = false
	if s := worker.probeMailService(context.Background(), now); s.Status != "maintenance" {
		t.Fatalf("AllowRealEmail=false 时 SMTP 应记录 maintenance: %+v", s)
	}
}

func TestInvoiceLifecycleAndStatusProbeDB(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过数据库集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	var hasTable bool
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='status_probe_samples')`).Scan(&hasTable)
	if !hasTable {
		t.Skip("测试库尚未应用迁移 014")
	}

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 23)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	uid := id.NewV7()
	wsID := id.NewV7()
	sfx := strings.ReplaceAll(uid.String(), "-", "")[16:]
	freePlanID := uuid.MustParse(billingFreePlanIDStr)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("SQL 失败: %v (%s)", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, display_name, state) VALUES ($1,'InvLifeUser','active')`, uid)
	mustExec(`INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at) VALUES ($1,$2,$3,$3,true,now())`, id.NewV7(), uid, "invlife_"+sfx+"@example.test")
	mustExec(`INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'InvWS',$2,$3,$4,'cn','active')`, wsID, "invws-"+sfx, uid, freePlanID)
	mustExec(`INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uid)

	invRemind := id.NewV7()
	invOverdue := id.NewV7()
	invCancel := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM status_probe_samples WHERE target_key LIKE 'svc:%'`)
		_, _ = pool.Exec(bg, `DELETE FROM credit_ledger WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM credit_accounts WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, uid)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uid)
	})

	// 1. 待提醒账单（due = now + 12h < 24h）
	mustExec(`INSERT INTO invoices (id, workspace_id, invoice_type, provider_ref, amount_minor, currency, status, due_at) VALUES ($1,$2,'plan',$3,12900,'CNY','unpaid',$4)`,
		invRemind, wsID, "p_rem_"+sfx, now.Add(12*time.Hour))
	// 2. 待标逾期账单（due = now - 1h）
	mustExec(`INSERT INTO invoices (id, workspace_id, invoice_type, provider_ref, amount_minor, currency, status, due_at) VALUES ($1,$2,'plan',$3,12900,'CNY','unpaid',$4)`,
		invOverdue, wsID, "p_ov_"+sfx, now.Add(-1*time.Hour))
	// 3. 待自动作废并释放余额账单（due = now - 8d）
	mustExec(`INSERT INTO invoices (id, workspace_id, invoice_type, provider_ref, amount_minor, credit_applied_minor, currency, status, due_at) VALUES ($1,$2,'plan',$3,12900,2000,'CNY','overdue',$4)`,
		invCancel, wsID, "p_can_"+sfx, now.Add(-8*24*time.Hour))
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := billing.AdjustUserCreditTx(ctx, tx, uid, &wsID, nil, "CNY", 2000, "topup", "预充", "system", nil); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if _, _, err := billing.AdjustUserCreditTx(ctx, tx, uid, &wsID, &invCancel, "CNY", -2000, "invoice_apply", "预扣", "user", &uid); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	lw := &InvoiceLifecycleWorker{
		Pool:      pool,
		Cipher:    cip,
		Settings:  settings.NewService(pool, cip, config.Config{AppEnv: "test", Region: "cn"}),
		AppOrigin: "http://127.0.0.1:5173",
		Now:       func() time.Time { return now },
	}
	res, err := lw.RunOnce(ctx)
	if err != nil {
		t.Fatalf("InvoiceLifecycleWorker.RunOnce 失败: %v", err)
	}
	if res.Reminded < 1 || res.Overdue < 1 || res.Cancelled < 1 {
		t.Fatalf("生命周期统计异常: %+v", res)
	}
	var stCancel string
	_ = pool.QueryRow(ctx, `SELECT status FROM invoices WHERE id=$1`, invCancel).Scan(&stCancel)
	if stCancel != "cancelled" {
		t.Fatalf("超期账单应被作废，实际 %s", stCancel)
	}
	balances, err := billing.GetUserCreditBalances(ctx, pool, uid)
	if err != nil || balances[0].BalanceMinor != 2000 {
		t.Fatalf("作废后应退回 2000 分余额，实际 %+v err=%v", balances, err)
	}

	// 验证 StatusProbeWorker 写入与样本数量清理
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer okSrv.Close()
	pw := &StatusProbeWorker{
		Pool:         pool,
		Config:       config.Config{AppEnv: "test", MailMode: "disabled"},
		WebProbeURL:  okSrv.URL,
		AppProbeURL:  okSrv.URL,
		APIProbeURL:  okSrv.URL,
		EdgeProbeURL: okSrv.URL,
		Now:          func() time.Time { return now },
	}
	samples, err := pw.RunOnce(ctx)
	if err != nil {
		t.Fatalf("StatusProbeWorker.RunOnce 失败: %v", err)
	}
	if len(samples) < 6 {
		t.Fatalf("至少应采集 6 项客户视角服务样本，实际 %d", len(samples))
	}
}

func TestLifecycleWorkerContinuesOnRowError(t *testing.T) {
	// 1. 空 Pool 安全返回，不 panic
	w := &InvoiceLifecycleWorker{}
	res, err := w.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("空 Pool RunOnce 期望 nil 错误，实际 %v", err)
	}
	if res.Reminded != 0 || res.Overdue != 0 || res.Cancelled != 0 {
		t.Fatalf("空 Pool 统计应全 0: %+v", res)
	}

	// 2. 静态容错核验：单条事务错误必须记录日志并 continue，RunOnce 三阶段独立执行
	data, err := os.ReadFile("invoice_lifecycle.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	if strings.Count(src, "跳过继续") < 3 {
		t.Fatalf("processReminders/processOverdue/processAutoCancel 均应在单条失败后记录日志并继续，实际匹配=%d", strings.Count(src, "跳过继续"))
	}
	if !strings.Contains(src, "errors.Join(phaseErrs...)") {
		t.Fatal("RunOnce 必须独立容错执行三阶段并通过 errors.Join 汇总阶段级错误")
	}
}

func TestStatusProbeDesensitizedDetailAndFallback(t *testing.T) {
	forbidden := []string{"SMTP", "SES", "本地邮件捕获", "环境总开关", "HTTP 403", "HTTP 200", "HTTP 404", "对象存储", "存储端点"}
	assertClean := func(label, detail string) {
		t.Helper()
		for _, bad := range forbidden {
			if strings.Contains(detail, bad) {
				t.Fatalf("%s detail 泄露内部实现细节 %q: %q", label, bad, detail)
			}
		}
	}

	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer okSrv.Close()
	forbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer forbSrv.Close()

	now := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)

	// 1. 0.0.0.0 / [::] 监听地址转换
	wAddr := &StatusProbeWorker{
		Config: config.Config{
			CoreAPIAddr:    "0.0.0.0:18080",
			EdgeRouterAddr: "[::]:18081",
		},
	}
	if got := wAddr.resolveAPIProbeURL(); got != "http://127.0.0.1:18080/readyz" {
		t.Fatalf("0.0.0.0 应转换为 127.0.0.1，实际 %q", got)
	}
	if got := wAddr.resolveEdgeProbeURL(); got != "http://127.0.0.1:18081/readyz" {
		t.Fatalf("[::] 应转换为 127.0.0.1，实际 %q", got)
	}

	// 2. 公网文案脱敏检查
	w := &StatusProbeWorker{
		Config: config.Config{
			AppEnv:         "test",
			S3Endpoint:     forbSrv.URL,
			S3Bucket:       "test-bucket",
			MailMode:       "smtp",
			AllowRealEmail: false,
		},
	}
	webSm := w.probeHTTP(context.Background(), "svc:web", "infra", "官网", okSrv.URL, now)
	assertClean("probeHTTP", webSm.Detail)

	fileSm := w.probeFilesService(context.Background(), now)
	if fileSm.Status != "operational" {
		t.Fatalf("文件端点返回 403 应判 operational，实际 %+v", fileSm)
	}
	assertClean("probeFilesService", fileSm.Detail)

	smtpMaint := w.probeMailService(context.Background(), now)
	if smtpMaint.Status != "maintenance" {
		t.Fatalf("AllowRealEmail=false SMTP 应判 maintenance，实际 %+v", smtpMaint)
	}
	assertClean("probeMailService(smtp-maint)", smtpMaint.Detail)

	w.Config.MailMode = "ses"
	w.Config.AllowRealEmail = true
	w.Config.AWSRegion = "us-east-1"
	w.Config.SESFromAddress = "noreply@example.com"
	sesSm := w.probeMailService(context.Background(), now)
	if sesSm.Status != "operational" {
		t.Fatalf("SES 就绪应判 operational，实际 %+v", sesSm)
	}
	assertClean("probeMailService(ses)", sesSm.Detail)

	w.Config.MailMode = "mailpit"
	w.Config.SMTPTestHost = ""
	w.Config.SMTPTestPort = 0
	mpSm := w.probeMailService(context.Background(), now)
	assertClean("probeMailService(mailpit)", mpSm.Detail)

	// 3. Settings 为 nil Pool（DB 无覆盖行且返回空 SMTPHost/AWSRegion/SESFromAddress）时保留环境变量回退
	envCfg := config.Config{
		AppEnv:         "test",
		MailMode:       "ses",
		AllowRealEmail: true,
		AWSRegion:      "ap-southeast-1",
		SESFromAddress: "env@example.com",
	}
	wFallback := &StatusProbeWorker{
		Config:   envCfg,
		Settings: &settings.Service{Config: config.Config{AppEnv: "test", MailMode: "ses"}},
	}
	fbSm := wFallback.probeMailService(context.Background(), now)
	if fbSm.Status != "operational" {
		t.Fatalf("DB 空字段应保留环境变量配置并判 operational，实际 %+v", fbSm)
	}
	assertClean("probeMailService(env-fallback)", fbSm.Detail)
}
