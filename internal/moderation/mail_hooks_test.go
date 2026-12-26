package moderation

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/secrets"
)

func TestModerationAndScheduledMailHooks(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 moderation 邮件钩子测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 61)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	uID, uCloseID, wsID := id.NewV7(), id.NewV7(), id.NewV7()
	resID, upID, fID := id.NewV7(), id.NewV7(), id.NewV7()
	domOKID, domBadID, domExpID, domDetID, jobDetID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	subRecID, subDownID, privReqID, privJobID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	ownerEmail := "modmail-" + sfx + "@linketic.test"
	closeEmail := "modclose-" + sfx + "@linketic.test"
	preCS := "cs_modpre_" + sfx

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM provider_events WHERE event_id LIKE $1`, "evt_modpre_"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE recipient_digest = ANY($1)`, [][]byte{crypto.SHA256Bytes([]byte(ownerEmail)), crypto.SHA256Bytes([]byte(closeEmail))})
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1 OR business_key = $2`, wsID, "account_closed:"+uCloseID.String())
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id = ANY($1)`, []uuid.UUID{uID, uCloseID})
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1 OR object_id = $2`, wsID, uCloseID)
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE id = $1`, privReqID)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE id = ANY($1)`, []uuid.UUID{jobDetID, privJobID})
		_, _ = pool.Exec(bg, `DELETE FROM refunds WHERE invoice_id IN (SELECT id FROM invoices WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM billing_checkout_sessions WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE id = ANY($1)`, []uuid.UUID{subRecID, subDownID})
		_, _ = pool.Exec(bg, `DELETE FROM domain_checks WHERE domain_id = ANY($1)`, []uuid.UUID{domOKID, domBadID, domExpID, domDetID})
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = ANY($1)`, []uuid.UUID{resID, domOKID, domBadID, domExpID, domDetID})
		_, _ = pool.Exec(bg, `DELETE FROM scans WHERE resource_id = $1 OR file_id = $2`, resID, fID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = ANY($1)`, []uuid.UUID{domOKID, domBadID, domExpID, domDetID})
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM files WHERE id = $1`, fID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id = $1`, upID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM notification_preferences WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = ANY($1)`, []uuid.UUID{uID, uCloseID})
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = ANY($1)`, []uuid.UUID{uID, uCloseID})
	})

	for _, u := range []struct {
		id    uuid.UUID
		name  string
		email string
		state string
	}{
		{uID, "审核测试用户", ownerEmail, "active"},
		{uCloseID, "待关闭用户", closeEmail, "closing"},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,$2,$3)`, u.id, u.name, u.state); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), u.id, u.email, u.email); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'审核邮件空间',$2,$3,'global')`, wsID, "ws-mod-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version) VALUES ($1,$2,$3,'url','拦截链接','https://blocked.test/bad','draft','pending',1,1)`, resID, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1,$2,$3,'malware.txt',$4,1024,'text/plain','completed',now()+interval '1 hour')`, upID, wsID, uID, "modmail/"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'malware.txt','text/plain',1024,'pending')`, fID, wsID, upID, "modmail/"+sfx, strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}
	for _, d := range []struct {
		id         uuid.UUID
		host       string
		state      string
		validUntil *time.Time
	}{
		{domOKID, "ok-" + sfx + ".example.test", "pending", nil},
		{domBadID, "badtxt-" + sfx + ".example.test", "pending", nil},
		{domDetID, "det-" + sfx + ".example.test", "active", nil},
		{domExpID, "exp-" + sfx + ".example.test", "active", ptrTime(time.Now().UTC().Add(5 * 24 * time.Hour))},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, region, hostname, purpose, provider, state, ownership_record, valid_until, version) VALUES ($1,$2,'global',$3,'short','cloudflare',$4,'tok-123',$5,1)`, d.id, wsID, d.host, d.state, d.validUntil); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, kind, state, progress) VALUES ($1,$2,'domain.detach','queued',0)`, jobDetID, wsID); err != nil {
		t.Fatal(err)
	}
	for _, s := range []struct {
		id     uuid.UUID
		ext    string
		mode   string
		cancel bool
	}{
		{subRecID, "rec-" + sfx, "recurring", false},
		{subDownID, "dwn-" + sfx, "recurring", true},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end) VALUES ($1,$2,$3,'stripe',$4,'cus_test','active',$5,now()-interval '25 days',now()+interval '2 days',$6)`, s.id, wsID, proPlanID, s.ext, s.mode, s.cancel); err != nil {
			t.Fatal(err)
		}
	}
	// 通过真实 Stripe 回调创建预付订单与权益（绝不手工插 subscriptions）
	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", "2026-12-26T00:00:00Z", nil)
	if err != nil {
		t.Fatal(err)
	}
	billSvc, err := billing.NewService(pool, config.Config{
		AppEnv: "test", Region: "global", AppOrigin: "http://127.0.0.1:5173",
		BillingMode: "stripe", AllowPaidCheckout: true,
		StripeSecretKey: "sk_test_mod_123", StripeWebhookSecret: "whsec_test_mod_123",
		SessionSecret: ds.SessionSecret, FieldEncryptionKey: ds.FieldEncryptionKey, AnalyticsDailyKey: ds.AnalyticsDailyKey,
	})
	if err != nil {
		t.Fatal(err)
	}
	billSvc.Cipher = cip
	postTestStripeEvent(t, billSvc, map[string]any{
		"id": "evt_modpre_" + sfx + "_cs", "type": "checkout.session.completed",
		"api_version": billing.StripeAPIVersion, "created": time.Now().UTC().Unix(),
		"data": map[string]any{
			"object": map[string]any{
				"id": preCS, "client_reference_id": wsID.String(), "customer": "cus_modpre_" + sfx,
				"payment_intent": "pi_modpre_" + sfx, "charge": "ch_modpre_" + sfx, "payment_status": "paid",
				"mode": "payment", "amount_total": 12900, "currency": "cny",
				"metadata": map[string]string{"workspace_id": wsID.String(), "plan_id": proPlanID.String(), "mode": "prepaid", "period": "month"},
			},
		},
	})
	// 将预付权益到期时间调入 2 天窗口以便触发 manual_renew 提醒
	if _, err := pool.Exec(ctx, `UPDATE entitlements SET ends_at = now() + interval '2 days' WHERE workspace_id = $1 AND source_key = $2`, wsID, "stripe:cs:"+preCS); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO jobs (id, user_id, kind, state, progress) VALUES ($1,$2,'privacy.close','queued',0)`, privJobID, uCloseID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at) VALUES ($1,$2,'close','pending',$3,now()-interval '1 hour')`, privReqID, uCloseID, privJobID); err != nil {
		t.Fatal(err)
	}

	appOrigin := "http://127.0.0.1:5173"
	webOrigin := "http://127.0.0.1:4321"
	fxThreat, _ := threat.NewFixtureScanner("test")
	fxFile, _ := filescan.NewFixtureScanner("test")
	fxDom, _ := domainadapter.NewFixtureProvider("test")

	// 1. scan_rejected
	fw := &FileWorker{Pool: pool, Scanner: fxFile, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	fp, _ := json.Marshal(FileScanPayload{FileID: fID.String(), WorkspaceID: wsID.String(), Filename: "malware.txt", MediaType: "text/plain", SizeBytes: 1024, SHA256: strings.Repeat("b", 64)})
	if err := fw.HandleOutbox(ctx, outbox.Record{BusinessKey: "fs-rej-" + sfx, Payload: fp}); err != nil {
		t.Fatalf("FileWorker 失败: %v", err)
	}
	// 2. restricted
	mw := &Worker{Pool: pool, Scanner: fxThreat, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	rp, _ := json.Marshal(ScanPayload{ResourceID: resID.String(), WorkspaceID: wsID.String(), Version: 1, TargetURL: "https://blocked.test/bad"})
	if err := mw.HandleOutbox(ctx, outbox.Record{BusinessKey: "rs-blk-" + sfx, Payload: rp}); err != nil {
		t.Fatalf("Worker 失败: %v", err)
	}
	// 3. domain_ok / dns_error / detached
	dw := &DomainWorker{Pool: pool, Provider: fxDom, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	pOK, _ := json.Marshal(DomainVerifyPayload{DomainID: domOKID.String(), WorkspaceID: wsID.String(), Hostname: "ok-" + sfx + ".example.test", OwnershipRecord: "tok-123"})
	if err := dw.HandleVerify(ctx, outbox.Record{BusinessKey: "dv-ok-" + sfx, Payload: pOK}); err != nil {
		t.Fatalf("DomainWorker OK 失败: %v", err)
	}
	pBad, _ := json.Marshal(DomainVerifyPayload{DomainID: domBadID.String(), WorkspaceID: wsID.String(), Hostname: "badtxt-" + sfx + ".example.test", OwnershipRecord: "tok-123"})
	if err := dw.HandleVerify(ctx, outbox.Record{BusinessKey: "dv-bad-" + sfx, Payload: pBad}); err != nil {
		t.Fatalf("DomainWorker Bad 失败: %v", err)
	}
	pDet, _ := json.Marshal(DomainDetachPayload{JobID: jobDetID.String(), DomainID: domDetID.String(), WorkspaceID: wsID.String()})
	if err := dw.HandleDetach(ctx, outbox.Record{BusinessKey: "dd-ok-" + sfx, Payload: pDet}); err != nil {
		t.Fatalf("DomainWorker Detach 失败: %v", err)
	}
	// 4. cert_expiring（重复跑仍幂等）
	cc := &DomainCertChecker{Pool: pool, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	if n, err := cc.CheckExpiringOnce(ctx); err != nil || n == 0 {
		t.Fatalf("DomainCertChecker 失败: n=%d err=%v", n, err)
	}
	// 5. renewal / manual_renew / downgrade
	br := &BillingReconciler{Pool: pool, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	if n, err := br.ReconcileOnce(ctx); err != nil || n < 3 {
		t.Fatalf("BillingReconciler 失败: n=%d err=%v", n, err)
	}
	// 6. closed
	pc := &PrivacyCloser{Pool: pool, Cipher: cip, AppOrigin: appOrigin, WebOrigin: webOrigin}
	if n, err := pc.FinalizeDueClosuresOnce(ctx); err != nil || n == 0 {
		t.Fatalf("PrivacyCloser 失败: n=%d err=%v", n, err)
	}
	var uState string
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, uCloseID).Scan(&uState)
	if uState != "closed" {
		t.Fatalf("期望 users.state=closed，实际 %q", uState)
	}

	// 7. 通过 Mailpit 真实投递校验全部 10 种模板
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", webOrigin+"/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	mailW := &messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload
		FROM outbox
		WHERE topic = 'mail.send'
		  AND (workspace_id = $1 OR business_key = $2)
	`, wsID, "account_closed:"+uCloseID.String())
	if err != nil {
		t.Fatal(err)
	}
	type ev struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var list []ev
	for rows.Next() {
		var e ev
		if rows.Scan(&e.id, &e.bk, &e.raw) == nil {
			list = append(list, e)
		}
	}
	rows.Close()
	gotTpls := map[string]int{}
	for _, e := range list {
		var mp messaging.MailPayload
		_ = json.Unmarshal(e.raw, &mp)
		if err := mailW.HandleOutbox(ctx, outbox.Record{ID: e.id, Topic: "mail.send", BusinessKey: e.bk, Payload: e.raw}); err != nil {
			t.Fatalf("投递 %s 失败: %v", mp.TemplateKey, err)
		}
		gotTpls[mp.TemplateKey]++
	}
	for _, want := range []string{"scan_rejected", "restricted", "domain_ok", "dns_error", "detached", "cert_expiring", "renewal", "manual_renew", "downgrade", "closed"} {
		if gotTpls[want] == 0 {
			t.Fatalf("缺少预期邮件模板 %s (got=%v)", want, gotTpls)
		}
	}

	// 8. 验证偏好抑制：关闭 resource_moderation 后，新的 cert_expiring 不再入队邮件
	_, _ = pool.Exec(ctx, `INSERT INTO notification_preferences (user_id, optional_categories) VALUES ($1, '{}')`, uID)
	domExp2 := id.NewV7()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM domain_checks WHERE domain_id=$1`, domExp2)
		_, _ = pool.Exec(context.Background(), `DELETE FROM domains WHERE id=$1`, domExp2)
	})
	_, _ = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, region, hostname, purpose, provider, state, ownership_record, valid_until, version) VALUES ($1,$2,'global',$3,'short','cloudflare','active','tok-123',$4,1)`, domExp2, wsID, "exp2-"+sfx+".example.test", time.Now().UTC().Add(3*24*time.Hour))
	_, _ = cc.CheckExpiringOnce(ctx)
	var supCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE workspace_id=$1 AND payload->>'template_key'='cert_expiring' AND business_key LIKE 'cert_expiring:' || $2 || '%'`, wsID, domExp2.String()).Scan(&supCnt)
	if supCnt != 0 {
		t.Fatalf("关闭 resource_moderation 偏好后不应入队 cert_expiring 邮件，实际 %d", supCnt)
	}
}

func ptrTime(t time.Time) *time.Time { return &t }
