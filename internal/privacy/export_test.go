package privacy

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
)

func openExportTestDB(t *testing.T) (*pgxpool.Pool, *crypto.Cipher) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Fatal("必须设置 POSTGRES_DSN 指向 linketic_test（零 SKIP）")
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
		key[i] = byte(i + 41)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	return pool, cip
}

func readZipFiles(t *testing.T, raw []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("解压 ZIP 失败: %v", err)
	}
	files := make(map[string]string, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("打开 ZIP 条目 %s 失败: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("读取 ZIP 条目 %s 失败: %v", f.Name, err)
		}
		files[f.Name] = string(data)
	}
	return files
}

func TestSanitizeCSVCell(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"=CMD|' /C calc'!A0", "'=CMD|' /C calc'!A0"},
		{"+SUM(A1:A2)", "'+SUM(A1:A2)"},
		{"-1+2", "'-1+2"},
		{"@evil", "'@evil"},
		{"\tleading", "'\tleading"},
		{"\rleading", "'\rleading"},
		{"正常中文内容", "正常中文内容"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := SanitizeCSVCell(tc.in); got != tc.want {
			t.Fatalf("SanitizeCSVCell(%q)=%q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestPrivacyExportFullLifecycleIsolationAndSecurity(t *testing.T) {
	pool, cip := openExportTestDB(t)
	ctx := context.Background()
	store := NewLocalExportStore(t.TempDir())
	freeID := uuid.MustParse(freePlanID)

	userA, userB := id.NewV7(), id.NewV7()
	wsAPersonal, wsATeam, wsBPersonal := id.NewV7(), id.NewV7(), id.NewV7()
	resAPersonal, resATeam := id.NewV7(), id.NewV7()
	ticketA, ticketB := id.NewV7(), id.NewV7()
	invAPersonal, invATeam := id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(userA.String(), "-", "")[20:]

	secretPasswordHash := "$argon2id$SECRET_HASH_" + sfx
	secretMFASeed := "MFA_SEED_SECRET_" + sfx
	secretRecoveryCode := "RECOVERY_CODE_SECRET_" + sfx
	secretBurnPayload := "BURN_ONE_TIME_TEXT_" + sfx
	secretAccessHash := "ACCESS_HASH_SECRET_" + sfx
	secretInternalNote := "STAFF_INTERNAL_NOTE_" + sfx
	secretStripeRef := "in_STRIPE_SECRET_REF_" + sfx

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE business_key LIKE $1`, "%"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic IN ('privacy.export','mail.send') AND (payload->>'export_id' IN (SELECT id::text FROM privacy_exports WHERE user_id IN ($1,$2)) OR business_key IN (SELECT 'privacy_export_ready:' || id::text FROM privacy_exports WHERE user_id IN ($1,$2)))`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1,$2) OR facts->>'user_id' IN ($3,$4)`, userA, userB, userA.String(), userB.String())
		_, _ = pool.Exec(bg, `DELETE FROM privacy_exports WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM ticket_comments WHERE ticket_id IN ($1,$2)`, ticketA, ticketB)
		_, _ = pool.Exec(bg, `DELETE FROM tickets WHERE id IN ($1,$2)`, ticketA, ticketB)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE id IN ($1,$2)`, invAPersonal, invATeam)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id IN ($1,$2)`, resAPersonal, resATeam)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id IN ($1,$2,$3)`, wsAPersonal, wsATeam, wsBPersonal)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id IN ($1,$2,$3)`, wsAPersonal, wsATeam, wsBPersonal)
		_, _ = pool.Exec(bg, `DELETE FROM recovery_codes WHERE factor_id IN (SELECT id FROM mfa_factors WHERE user_id IN ($1,$2))`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM mfa_factors WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM credentials WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id IN ($1,$2)`, userA, userB)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1,$2)`, userA, userB)
	})

	// 准备用户 A 与 B 及各自隐私/敏感字段
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, time_zone, state) VALUES ($1,'用户甲导出测试','Asia/Shanghai','active'), ($2,'用户乙导出测试','UTC','active')`, userA, userB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$3,now(),true), ($4,$5,$6,$6,now(),true)`,
		id.NewV7(), userA, "exp-a-"+sfx+"@example.test", id.NewV7(), userB, "exp-b-"+sfx+"@example.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO credentials (user_id, password_hash) VALUES ($1,$2)`, userA, secretPasswordHash); err != nil {
		t.Fatal(err)
	}
	factorID := id.NewV7()
	if _, err := pool.Exec(ctx, `INSERT INTO mfa_factors (id, user_id, kind, secret_cipher, confirmed_at) VALUES ($1,$2,'totp',$3,now())`, factorID, userA, []byte(secretMFASeed)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO recovery_codes (id, factor_id, digest) VALUES ($1,$2,$3)`, id.NewV7(), factorID, crypto.SHA256Bytes([]byte(secretRecoveryCode))); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at, step_up_at) VALUES ($1,$2,$3,1,'Chrome/Windows 测试', now() + interval '7 days', now())`,
		id.NewV7(), userA, crypto.SHA256Bytes([]byte("session-secret-"+sfx))); err != nil {
		t.Fatal(err)
	}

	// 准备 A 的个人空间、A 的团队空间、B 的个人空间
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES
		($1,'A个人空间',$2,$3,$4,'global','active'),
		($5,'A团队私有空间',$6,NULL,$4,'global','active'),
		($7,'B个人空间',$8,$9,$4,'global','active')
	`, wsAPersonal, "exp-ap-"+sfx, userA, freeID, wsATeam, "exp-at-"+sfx, wsBPersonal, "exp-bp-"+sfx, userB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'), ($3,$2,'owner'), ($4,$5,'owner')`, wsAPersonal, userA, wsATeam, wsBPersonal, userB); err != nil {
		t.Fatal(err)
	}
	// A 个人空间资源（含阅后即焚敏感 payload 与 access_hash，元数据可导出、正文/哈希绝不可导出）
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, access_hash, burn, max_clicks, state, review)
		VALUES ($1,$2,$3,'text','A个人可见标题', $4::jsonb, $5, true, 1, 'active', 'approved')
	`, resAPersonal, wsAPersonal, userA, `{"body":"`+secretBurnPayload+`"}`, secretAccessHash); err != nil {
		t.Fatal(err)
	}
	// A 团队空间资源（严禁出现在个人数据导出！）
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
		VALUES ($1,$2,$3,'url','TEAM_PRIVATE_RES_TITLE_`+sfx+`','https://team-secret.example.org','active','approved')
	`, resATeam, wsATeam, userA); err != nil {
		t.Fatal(err)
	}
	// 工单：A 含一条公开回复与一条内部备注；B 另有一条工单
	if _, err := pool.Exec(ctx, `
		INSERT INTO tickets (id, ticket_no, workspace_id, user_id, category, status, title, description, created_by_kind, created_by_id) VALUES
		($1,$2,$3,$4,'support','open','A工单标题','A工单说明','user',$4),
		($5,$6,$7,$8,'support','open','B工单严禁泄露','B工单内容','user',$8)
	`, ticketA, "TK-A-"+sfx, wsAPersonal, userA, ticketB, "TK-B-"+sfx, wsBPersonal, userB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO ticket_comments (id, ticket_id, author_kind, author_label, event_type, internal, body) VALUES
		($1,$2,'staff','客服','comment',false,'公开回复_PUBLIC_OK'),
		($3,$2,'staff','安全','internal_note',true,$4)
	`, id.NewV7(), ticketA, id.NewV7(), secretInternalNote); err != nil {
		t.Fatal(err)
	}
	// 账单：个人空间账单摘要可导出，团队账单与 provider_ref 严禁导出
	if _, err := pool.Exec(ctx, `
		INSERT INTO invoices (id, workspace_id, provider_ref, amount_minor, currency, status) VALUES
		($1,$2,$3,1900,'USD','paid'),
		($4,$5,$6,9900,'USD','paid')
	`, invAPersonal, wsAPersonal, secretStripeRef, invATeam, wsATeam, "in_TEAM_REF_"+sfx); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	policy := ExportPolicy{Enabled: true, TTLHours: 24, CooldownHours: 24, MaxBytes: 5 << 20, MaxAttempts: 2, LeaseSeconds: 60}

	// 1. 存储未配置或策略关闭 -> 明确返回 ErrExportUnavailable，禁止虚假排队
	if _, err := EnqueueExport(ctx, pool, nil, cip, policy, userA, "unavail-1", now); !errors.Is(err, ErrExportUnavailable) {
		t.Fatalf("未配置存储时期望 ErrExportUnavailable，实际 %v", err)
	}
	disPolicy := policy
	disPolicy.Enabled = false
	if _, err := EnqueueExport(ctx, pool, store, cip, disPolicy, userA, "unavail-2", now); !errors.Is(err, ErrExportUnavailable) {
		t.Fatalf("关闭开关时期望 ErrExportUnavailable，实际 %v", err)
	}
	var fakeJobCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM privacy_exports WHERE user_id=$1`, userA).Scan(&fakeJobCnt)
	if fakeJobCnt != 0 {
		t.Fatalf("不可用时绝不能创建虚假排队任务，实际=%d", fakeJobCnt)
	}

	// 2. 并发请求幂等防重（双 goroutine 仅 1 个成功，另一个返回 ErrExportAlreadyActive）
	var wg sync.WaitGroup
	errsCh := make(chan error, 2)
	idsCh := make(chan EnqueueExportResult, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, e := EnqueueExport(ctx, pool, store, cip, policy, userA, "conc-"+sfx, now)
			if e != nil {
				errsCh <- e
				return
			}
			idsCh <- r
		}()
	}
	wg.Wait()
	close(errsCh)
	close(idsCh)
	if len(idsCh) != 1 || len(errsCh) != 1 {
		t.Fatalf("并发请求应恰 1 成功 1 冲突，实际 ok=%d err=%d", len(idsCh), len(errsCh))
	}
	if gotErr := <-errsCh; !errors.Is(gotErr, ErrExportAlreadyActive) {
		t.Fatalf("并发重复请求期望 ErrExportAlreadyActive，实际 %v", gotErr)
	}
	enq := <-idsCh

	// 3. 模拟动态版本注入 9.8.7 验证无硬编码，由 Worker 执行导出并单次发送 export 邮件
	origVer := version.Version
	version.Version = "9.8.7"
	t.Cleanup(func() { version.Version = origVer })

	ew := &ExportWorker{
		Pool:      pool,
		Store:     store,
		Cipher:    cip,
		Policy:    policy,
		AppOrigin: "https://app.example.org",
		Now:       func() time.Time { return now },
	}
	ok, err := ew.ProcessOne(ctx, enq.ExportID)
	if !ok || err != nil {
		t.Fatalf("ExportWorker.ProcessOne 失败: ok=%v err=%v", ok, err)
	}
	// 幂等二次执行不重复发邮件
	if _, err := ew.ProcessOne(ctx, enq.ExportID); err != nil {
		t.Fatalf("二次 ProcessOne 不应报错: %v", err)
	}
	var mailCnt int
	var mailActionURL string
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*), COALESCE(MAX(payload->>'action_url'), '')
		FROM outbox
		WHERE topic='mail.send' AND business_key=$1
	`, "privacy_export_ready:"+enq.ExportID.String()).Scan(&mailCnt, &mailActionURL); err != nil {
		t.Fatal(err)
	}
	if mailCnt != 1 || mailActionURL != "https://app.example.org/account/privacy" {
		t.Fatalf("export 通知邮件必须恰 1 封且仅含站内登录入口，实际 cnt=%d url=%q", mailCnt, mailActionURL)
	}

	// 4. 冷却限速（24h 内再次申请必须返回 ErrExportRateLimited）
	if _, err := EnqueueExport(ctx, pool, store, cip, policy, userA, "cool-"+sfx, now.Add(2*time.Hour)); !errors.Is(err, ErrExportRateLimited) {
		t.Fatalf("冷却期内再次申请期望 ErrExportRateLimited，实际 %v", err)
	}

	// 5. A/B 隔离：B 无法下载或看到 A 的导出包
	if _, err := DownloadExport(ctx, pool, store, cip, userB, enq.ExportID, "idor-b", now); !errors.Is(err, ErrExportNotFound) {
		t.Fatalf("用户 B 下载用户 A 导出包必须返 ErrExportNotFound，实际 %v", err)
	}
	listB, err := ListExports(ctx, pool, store, cip, policy, userB, now)
	if err != nil || len(listB.Items) != 0 {
		t.Fatalf("用户 B 列表严禁含用户 A 记录: err=%v len=%d", err, len(listB.Items))
	}

	// 6. 本人下载校验并解压检查 UTF-8 内容、字段白名单、版本注入与严格排除项
	dl, err := DownloadExport(ctx, pool, store, cip, userA, enq.ExportID, "dl-a", now)
	if err != nil {
		t.Fatalf("用户 A 下载本人导出包失败: %v", err)
	}
	files := readZipFiles(t, dl.Data)
	for _, required := range []string{"README.txt", "dictionary.json", "manifest.json", "profile.json", "security_summary.json", "consents.json", "personal_resources.json", "tickets.json", "billing_summary.json"} {
		if _, ok := files[required]; !ok {
			t.Fatalf("导出 ZIP 缺少必要文件: %s", required)
		}
	}
	if !strings.Contains(files["README.txt"], "Linketic 个人数据导出说明") || !strings.Contains(files["README.txt"], "V9.8.7") {
		t.Fatalf("README.txt 缺少中文说明或未反映动态版本 V9.8.7: %s", files["README.txt"])
	}
	var manifest map[string]any
	if err := json.Unmarshal([]byte(files["manifest.json"]), &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest["app_stage"] != "V9.8.7" || manifest["app_version"] != "9.8.7" {
		t.Fatalf("manifest.json 版本未从 version.Version 动态派生: %+v", manifest)
	}
	allContent := strings.Join([]string{
		files["README.txt"], files["dictionary.json"], files["manifest.json"],
		files["profile.json"], files["security_summary.json"], files["consents.json"],
		files["personal_resources.json"], files["tickets.json"], files["billing_summary.json"],
	}, "\n")
	for _, forbidden := range []string{
		secretPasswordHash, secretMFASeed, secretRecoveryCode, secretBurnPayload,
		secretAccessHash, secretInternalNote, secretStripeRef,
		"TEAM_PRIVATE_RES_TITLE_" + sfx, "in_TEAM_REF_" + sfx, "B工单严禁泄露", "exp-b-" + sfx,
	} {
		if strings.Contains(allContent, forbidden) {
			t.Fatalf("导出包泄露了严禁包含的敏感/团队/他人数据: %s", forbidden)
		}
	}
	if !strings.Contains(files["personal_resources.json"], "A个人可见标题") {
		t.Fatalf("个人空间资源元数据缺失: %s", files["personal_resources.json"])
	}
	if !strings.Contains(files["tickets.json"], "公开回复_PUBLIC_OK") {
		t.Fatalf("本人公开工单回复缺失: %s", files["tickets.json"])
	}
	if !strings.Contains(files["billing_summary.json"], `"amount_minor": 1900`) {
		t.Fatalf("个人空间账单摘要缺失: %s", files["billing_summary.json"])
	}
	// 审计日志绝不包含文件内容
	var auditFacts string
	_ = pool.QueryRow(ctx, `SELECT facts::text FROM audit_log WHERE event='privacy.export_downloaded' AND object_id=$1 ORDER BY created_at DESC LIMIT 1`, enq.ExportID).Scan(&auditFacts)
	if strings.Contains(auditFacts, "A个人可见标题") || strings.Contains(auditFacts, "公开回复_PUBLIC_OK") || !strings.Contains(auditFacts, "sha256") {
		t.Fatalf("下载审计异常或疑似泄露内容: %s", auditFacts)
	}

	// 7. 过期拒下 + 清理删除加密文件 + 失败任务重试不锁定
	afterExpire := now.Add(25 * time.Hour)
	if _, err := DownloadExport(ctx, pool, store, cip, userA, enq.ExportID, "dl-exp", afterExpire); !errors.Is(err, ErrExportExpired) {
		t.Fatalf("过期后下载期望 ErrExportExpired，实际 %v", err)
	}
	ewExp := &ExportWorker{Pool: pool, Store: store, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExpire }}
	cleaned, err := ewExp.CleanupExpiredExports(ctx, 20)
	if err != nil || cleaned < 1 {
		t.Fatalf("清理过期导出包失败: cleaned=%d err=%v", cleaned, err)
	}
	if _, err := store.Get(ctx, ExportObjectKey(userA, enq.ExportID)); !errors.Is(err, ErrExportStoreNotFound) {
		t.Fatalf("清理后加密对象应已删除，实际 %v", err)
	}

	// 8. 失败任务不锁定冷却 + 重试可成功（用户 B）+ 容量上限拦截验证
	if _, err := BuildExportArchive(ctx, pool, userB, id.NewV7(), now, now.Add(24*time.Hour), 10); !errors.Is(err, ErrExportSizeExceeded) {
		t.Fatalf("超限导出归档必须返回 ErrExportSizeExceeded，实际 %v", err)
	}
	enqBPolicy := policy
	enqBPolicy.MaxAttempts = 1
	enqB, err := EnqueueExport(ctx, pool, store, cip, enqBPolicy, userB, "b-fail", now)
	if err != nil {
		t.Fatal(err)
	}
	failStore := &failingExportStore{inner: store, failPut: true}
	ewFail := &ExportWorker{Pool: pool, Store: failStore, Cipher: cip, Policy: enqBPolicy, Now: func() time.Time { return now }}
	if _, err := ewFail.ProcessOne(ctx, enqB.ExportID); err == nil {
		t.Fatal("存储写入失败的导出任务应进入 failed")
	}
	// 重试（恢复正常存储）必须成功且未被冷却锁死
	if _, err := RetryExport(ctx, pool, store, cip, policy, userB, enqB.ExportID, "b-retry", now); err != nil {
		t.Fatalf("失败任务重试不应被锁定: %v", err)
	}
	ewOK := &ExportWorker{Pool: pool, Store: store, Cipher: cip, Policy: policy, AppOrigin: "https://app.example.org", Now: func() time.Time { return now }}
	if _, err := ewOK.ProcessOne(ctx, enqB.ExportID); err != nil {
		t.Fatalf("重试后生成导出包失败: %v", err)
	}
	// 注销账号后拒绝下载
	if _, err := pool.Exec(ctx, `UPDATE users SET state='closed' WHERE id=$1`, userB); err != nil {
		t.Fatal(err)
	}
	if _, err := DownloadExport(ctx, pool, store, cip, userB, enqB.ExportID, "b-closed-dl", now); !errors.Is(err, ErrExportUserClosed) {
		t.Fatalf("已注销账号下载必须返 ErrExportUserClosed，实际 %v", err)
	}
}

type failingExportStore struct {
	inner   ExportStore
	failPut bool
}

func (f *failingExportStore) Configured() bool { return f.inner != nil && f.inner.Configured() }
func (f *failingExportStore) Backend() string  { return f.inner.Backend() }
func (f *failingExportStore) Bucket() string   { return f.inner.Bucket() }
func (f *failingExportStore) Put(ctx context.Context, key string, data []byte) error {
	if f.failPut {
		return errors.New("simulated_storage_write_failure")
	}
	return f.inner.Put(ctx, key, data)
}
func (f *failingExportStore) Get(ctx context.Context, key string) ([]byte, error) {
	return f.inner.Get(ctx, key)
}
func (f *failingExportStore) Delete(ctx context.Context, key string) error {
	return f.inner.Delete(ctx, key)
}
