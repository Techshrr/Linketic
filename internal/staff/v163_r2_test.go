package staff

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/billing"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestHandleRefundInvoiceTwoPhaseSafety(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	svc.Config.BillingMode = "stripe"
	svc.Config.AllowPaidCheckout = true
	svc.Settings.Config = svc.Config
	_, _, err := svc.Settings.SavePayments(ctx, settings.PaymentsValue{
		BillingMode:       "stripe",
		AllowPaidCheckout: true,
		StripeEnabled:     true,
		StripeAPIBaseURL:  "https://api.stripe.com",
	}, strPtrV163("sk_test_r2"), strPtrV163("whsec_test_r2"), nil, nil, false, false, false, false, nil)
	if err != nil {
		t.Fatal(err)
	}

	uID, wsID := id.NewV7(), id.NewV7()
	staffID := id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id=$1`, staffID)
		_, _ = pool.Exec(bg, `DELETE FROM credit_ledger WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM credit_accounts WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM refunds WHERE invoice_id IN (SELECT id FROM invoices WHERE workspace_id=$1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM staff_users WHERE id=$1`, staffID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'R2 Fin User','active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1,'R2 WS',$2,'global',$3,'active')`, wsID, "r2-ws-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO credit_accounts (user_id, currency, balance_minor) VALUES ($1,'USD',5000)`, uID); err != nil {
		t.Fatal(err)
	}

	invID := id.NewV7()
	if _, err := pool.Exec(ctx, `
		INSERT INTO invoices (id, workspace_id, invoice_no, invoice_type, provider_ref, charge_ref, subtotal_minor, amount_minor, paid_minor, currency, status, payment_method)
		VALUES ($1,$2,$3,'topup',$4,$5,5000,5000,5000,'USD','paid','card')
	`, invID, wsID, "INV-R2-"+sfx, "in_r2_"+sfx, "ch_r2_"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO credit_ledger (id, user_id, workspace_id, invoice_id, currency, delta_minor, balance_after_minor, kind, reason, actor_kind)
		VALUES ($1,$2,$3,$4,'USD',5000,5000,'topup','seed','system')
	`, id.NewV7(), uID, wsID, invID); err != nil {
		t.Fatal(err)
	}

	pFin := StaffPrincipal{StaffID: staffID, Role: "super_admin", Email: "fin-r2-" + sfx + "@example.org"}

	// 用例 1：Stripe 超时 -> 必须保持 refunds.status='pending' 且余额保持预扣冻结（0），绝不置 failed 或回补
	reqTimeout := id.NewV7().String()
	svc.StripeRefund = func(ctx context.Context, invoiceRef string, amountMinor int64, reason, idempKey string) (string, error) {
		return "", context.DeadlineExceeded
	}
	w1 := httptest.NewRecorder()
	svc.HandleRefundInvoice(w1, reqWithStaff(http.MethodPost, "/api/v1/staff/invoices/"+invID.String()+"/refund", map[string]any{
		"amount_minor": 2000, "reason": "超时核对", "destination": "original", "request_id": reqTimeout,
	}, pFin, map[string]string{"id": invID.String()}))
	if w1.Code != http.StatusConflict || !strings.Contains(w1.Body.String(), "refund_status_unknown") {
		t.Fatalf("超时应返 409 refund_status_unknown，实际 %d %s", w1.Code, w1.Body.String())
	}
	var st1 string
	_ = pool.QueryRow(ctx, `SELECT status FROM refunds WHERE idempotency_key=$1`, reqTimeout).Scan(&st1)
	var bal1 int64
	_ = pool.QueryRow(ctx, `SELECT balance_minor FROM credit_accounts WHERE user_id=$1 AND currency='USD'`, uID).Scan(&bal1)
	if st1 != "pending" || bal1 != 3000 {
		t.Fatalf("超时后应保持 pending 且预扣冻结至 3000，实际 status=%q bal=%d", st1, bal1)
	}

	// 用例 2：Stripe 明确返回 400 -> 置 failed 并自动 void_release 回补预扣余额
	reqFail := id.NewV7().String()
	svc.StripeRefund = func(ctx context.Context, invoiceRef string, amountMinor int64, reason, idempKey string) (string, error) {
		return "", &billing.StripeAPIError{StatusCode: 400, Code: "charge_already_refunded", Message: "已退"}
	}
	w2 := httptest.NewRecorder()
	svc.HandleRefundInvoice(w2, reqWithStaff(http.MethodPost, "/api/v1/staff/invoices/"+invID.String()+"/refund", map[string]any{
		"amount_minor": 1000, "reason": "明确拒绝", "destination": "original", "request_id": reqFail,
	}, pFin, map[string]string{"id": invID.String()}))
	if w2.Code != http.StatusBadGateway || !strings.Contains(w2.Body.String(), "refund_rejected_by_provider") {
		t.Fatalf("明确 400 应返 502 refund_rejected_by_provider，实际 %d %s", w2.Code, w2.Body.String())
	}
	var st2 string
	_ = pool.QueryRow(ctx, `SELECT status FROM refunds WHERE idempotency_key=$1`, reqFail).Scan(&st2)
	var bal2 int64
	_ = pool.QueryRow(ctx, `SELECT balance_minor FROM credit_accounts WHERE user_id=$1 AND currency='USD'`, uID).Scan(&bal2)
	if st2 != "failed" || bal2 != 3000 {
		t.Fatalf("明确 400 后应置 failed 并回补回 3000，实际 status=%q bal=%d", st2, bal2)
	}

	// 用例 3：Stripe 成功的同时请求 ctx 被取消 -> 阶段 3 仍脱离取消上下文成功落定 succeeded，且余额仅扣一次（3000->2000）
	reqOK := id.NewV7().String()
	req3 := reqWithStaff(http.MethodPost, "/api/v1/staff/invoices/"+invID.String()+"/refund", map[string]any{
		"amount_minor": 1000, "reason": "断连落定", "destination": "original", "request_id": reqOK,
	}, pFin, map[string]string{"id": invID.String()})
	cctx, cancel := context.WithCancel(req3.Context())
	svc.StripeRefund = func(_ context.Context, invoiceRef string, amountMinor int64, reason, idempKey string) (string, error) {
		cancel()
		return "re_ok_" + sfx, nil
	}
	req3 = req3.WithContext(cctx)
	w3 := httptest.NewRecorder()
	svc.HandleRefundInvoice(w3, req3)
	if w3.Code != http.StatusOK {
		t.Fatalf("Stripe 已成功返回时断连仍应落定 200，实际 %d %s", w3.Code, w3.Body.String())
	}
	var st3, ref3 string
	_ = pool.QueryRow(ctx, `SELECT status, provider_ref FROM refunds WHERE idempotency_key=$1`, reqOK).Scan(&st3, &ref3)
	var bal3 int64
	_ = pool.QueryRow(ctx, `SELECT balance_minor FROM credit_accounts WHERE user_id=$1 AND currency='USD'`, uID).Scan(&bal3)
	if st3 != "succeeded" || ref3 != "re_ok_"+sfx || bal3 != 2000 {
		t.Fatalf("成功落定异常: status=%q ref=%q bal=%d (want 2000)", st3, ref3, bal3)
	}
}

func TestDoubleReviewCoreDomainAndJobRetry(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	svc.Config.ShortHost = "s.r2.example"
	svc.Config.FileHost = "f.r2.example"
	svc.Config.WebOrigin = "https://www.new-b.example"
	svc.Settings.Config = svc.Config

	uID, wsID, resID, repID, actSysID, actOpsID, domID, jobID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	staffOps, staffRev, staffSuper := id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE id=$1`, jobID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id=$1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE report_id=$1`, repID)
		_, _ = pool.Exec(bg, `DELETE FROM reports WHERE id=$1`, repID)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN ($1,$2)`, resID, domID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id=$1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1,$2,$3)`, staffOps, staffRev, staffSuper)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1,$2,$3)`, staffOps, staffRev, staffSuper)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1,$2,'ops',true),($3,$4,'review',true),($5,$6,'super_admin',true)`,
		staffOps, "r2-ops-"+sfx, staffRev, "r2-rev-"+sfx, staffSuper, "r2-sup-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'R2 Sec User','active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, region, plan_id, state) VALUES ($1,'R2 Sec',$2,'global',$3,'active')`, wsID, "r2-sec-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review) VALUES ($1,$2,$3,'url','R2Res','https://example.org','active','blocked')`, resID, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO reports (id, resource_id, url_cipher, category, body_cipher, receipt_digest, state) VALUES ($1,$2,$3,'phishing',$4,$5,'received')`, repID, resID, []byte("u"), []byte("b"), []byte("r2-rep-"+sfx)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO moderation_actions (id, report_id, object_kind, object_id, action, reason, agent_id) VALUES ($1,$2,'resource',$3,'suspend','auto',NULL)`, actSysID, repID, resID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO moderation_actions (id, report_id, object_kind, object_id, action, reason, agent_id) VALUES ($1,$2,'resource',$3,'suspend','manual',$4)`, actOpsID, repID, resID, staffOps); err != nil {
		t.Fatal(err)
	}

	pOps := StaffPrincipal{StaffID: staffOps, Role: "ops", Subject: "r2-ops-" + sfx}
	pRev := StaffPrincipal{StaffID: staffRev, Role: "review", Subject: "r2-rev-" + sfx}
	pSuper := StaffPrincipal{StaffID: staffSuper, Role: "super_admin", Subject: "r2-sup-" + sfx}

	// 系统自动动作（agent_id IS NULL）：普通 review 禁止复核解除
	wSys := httptest.NewRecorder()
	svc.HandleDecideReport(wSys, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{
		"action": "restore", "reason": "尝试解除自动封禁", "review_of": actSysID.String(),
	}, pRev, map[string]string{"id": repID.String()}))
	if wSys.Code != http.StatusForbidden {
		t.Fatalf("普通 review 复核系统自动动作应返 403，实际 %d %s", wSys.Code, wSys.Body.String())
	}

	// 普通动作双人复核成功一次后，再次重放同一 review_of 必须返回 409 review_action_invalid
	wFirst := httptest.NewRecorder()
	svc.HandleDecideReport(wFirst, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{
		"action": "restore", "reason": "首次复核", "review_of": actOpsID.String(),
	}, pRev, map[string]string{"id": repID.String()}))
	if wFirst.Code != http.StatusOK {
		t.Fatalf("首次双人复核应成功，实际 %d %s", wFirst.Code, wFirst.Body.String())
	}
	wReplay := httptest.NewRecorder()
	svc.HandleDecideReport(wReplay, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{
		"action": "restore", "reason": "重放复核", "review_of": actOpsID.String(),
	}, pRev, map[string]string{"id": repID.String()}))
	if wReplay.Code != http.StatusConflict || !strings.Contains(wReplay.Body.String(), "review_action_invalid") {
		t.Fatalf("重放 review_of 必须返 409 review_action_invalid，实际 %d %s", wReplay.Code, wReplay.Body.String())
	}

	// 核心平台域保护：ops 不得 suspend s.r2.example
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, hostname, purpose, region, provider, state, ownership_record) VALUES ($1,$2,'short','global','platform','active','ok')`, domID, "s.r2.example"); err != nil {
		t.Fatal(err)
	}
	wDomOps := httptest.NewRecorder()
	svc.HandleActDomain(wDomOps, reqWithStaff(http.MethodPost, "/api/v1/staff/domains/"+domID.String()+"/actions", map[string]any{
		"action": "suspend", "reason": "误操作",
	}, pOps, map[string]string{"id": domID.String()}))
	if wDomOps.Code != http.StatusConflict || !strings.Contains(wDomOps.Body.String(), "platform_domain_protected") {
		t.Fatalf("ops 暂停核心平台域应被 409 拦截，实际 %d %s", wDomOps.Code, wDomOps.Body.String())
	}

	// 无关联 outbox 的任务执行 retry 必须返回 409 job_retry_unsupported
	if _, err := pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, kind, state, progress) VALUES ($1,$2,'custom.adhoc','failed',0)`, jobID, wsID); err != nil {
		t.Fatal(err)
	}
	wJob := httptest.NewRecorder()
	svc.HandleActJob(wJob, reqWithStaff(http.MethodPost, "/api/v1/staff/jobs/"+jobID.String()+"/actions", map[string]any{
		"action": "retry", "reason": "重试",
	}, pOps, map[string]string{"id": jobID.String()}))
	if wJob.Code != http.StatusConflict || !strings.Contains(wJob.Body.String(), "job_retry_unsupported") {
		t.Fatalf("无 outbox 任务 retry 应返 409 job_retry_unsupported，实际 %d %s", wJob.Code, wJob.Body.String())
	}

	// Legal 非法邮箱校验
	wLegal := httptest.NewRecorder()
	svc.HandleUpdateLegalSettings(wLegal, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal", map[string]any{
		"operator":        "测试公司",
		"support_contact": "a..bad@example.com",
	}, pSuper, nil))
	if wLegal.Code != http.StatusBadRequest {
		t.Fatalf("非法法律邮箱应返 400，实际 %d %s", wLegal.Code, wLegal.Body.String())
	}

	// SEO Canonical：模拟旧域 A 下未自定义的记录（canonical_origin_custom=false），切域 B 后跟随新主域并报告 mismatch
	rawOldSEO, _ := json.Marshal(settings.SEOValue{
		SiteTitle:             "R2 SEO",
		TwitterCard:           "summary_large_image",
		CanonicalOrigin:       "https://www.old-a.example",
		CanonicalOriginCustom: false,
	})
	_, _ = svc.Pool.Exec(ctx, `
		INSERT INTO system_settings (key, value, version, updated_at)
		VALUES ('seo', $1, 1, now())
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, version = system_settings.version + 1, updated_at = now()
	`, rawOldSEO)
	wSEO := httptest.NewRecorder()
	svc.HandleGetSEOSettings(wSEO, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/seo", nil, pSuper, nil))
	var seoResp map[string]any
	_ = json.Unmarshal(wSEO.Body.Bytes(), &seoResp)
	if seoResp["canonical_origin"] != "https://www.new-b.example" || seoResp["canonical_origin_mismatch"] != true {
		t.Fatalf("A->B 切域后 seoCanonicalOrigin 应跟随新域并告警 mismatch: %v", seoResp)
	}
}

func TestUpgradePackageSecurityChecks(t *testing.T) {
	dir := t.TempDir()
	// 1. 反斜杠穿越路径必须被拦截
	badTar := filepath.Join(dir, "bad.tar.gz")
	f, _ := os.Create(badTar)
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	_ = tw.WriteHeader(&tar.Header{Name: `..\evil.sh`, Mode: 0o644, Size: 2})
	_, _ = tw.Write([]byte("hi"))
	_ = tw.Close()
	_ = gw.Close()
	_ = f.Close()
	if _, err := inspectUpgradeTarGz(badTar); err == nil {
		t.Fatal("包含反斜杠穿越路径的升级包必须被拒绝")
	}

	// 2. symlink 暂存包必须被 verifyUploadedStagedPackage 拒绝
	target := filepath.Join(dir, "real.tar.gz")
	_ = os.WriteFile(target, []byte("x"), 0o600)
	linkPath := filepath.Join(dir, "link.tar.gz")
	if err := os.Symlink(target, linkPath); err == nil {
		if _, _, vErr := verifyUploadedStagedPackage(linkPath); vErr == nil {
			t.Fatal("symlink 暂存包必须被 Lstat 拒绝")
		}
	}

	// 3. SaveGeneral 切域后未修改旧 github_redirect_url 时不阻塞修改 BrandName
	svc := openV9SettingsTestSvc(t)
	ctx := context.Background()
	svc.Config.AppEnv = "production"
	svc.Config.AppOrigin = "https://app.old-a.example"
	svc.Settings.Config = svc.Config
	var prevGeneral []byte
	hadPrevGen := svc.Pool.QueryRow(ctx, `SELECT value FROM system_settings WHERE key='general'`).Scan(&prevGeneral) == nil
	t.Cleanup(func() {
		bg := context.Background()
		if hadPrevGen {
			_, _ = svc.Pool.Exec(bg, `UPDATE system_settings SET value=$1 WHERE key='general'`, prevGeneral)
		} else {
			_, _ = svc.Pool.Exec(bg, `DELETE FROM system_settings WHERE key='general'`)
		}
	})
	if _, _, err := svc.Settings.SaveGeneral(ctx, settings.GeneralValue{
		BrandName:         "OldBrand",
		AuthMode:          "live",
		GitHubEnabled:     true,
		GitHubClientID:    "gh_id",
		GitHubRedirectURL: "https://app.old-a.example/auth/github/callback",
	}, strPtrV163("g_sec"), strPtrV163("gh_sec"), false, false, nil); err != nil {
		t.Fatalf("旧域保存 GitHub 配置应成功: %v", err)
	}
	// 切域到 B 后，仅修改 BrandName 而不修改旧 github_redirect_url 不应被阻塞
	svc.Config.AppOrigin = "https://app.new-b.example"
	svc.Settings.Config = svc.Config
	if _, _, err := svc.Settings.SaveGeneral(ctx, settings.GeneralValue{
		BrandName:         "NewBrand",
		AuthMode:          "live",
		GitHubEnabled:     true,
		GitHubClientID:    "gh_id",
		GitHubRedirectURL: "https://app.old-a.example/auth/github/callback",
	}, nil, nil, false, false, nil); err != nil {
		t.Fatalf("切域后未改旧 github_redirect_url 时改 BrandName 不应被阻塞: %v", err)
	}
	_ = config.Config{}
}

func strPtrV163(s string) *string { return &s }
