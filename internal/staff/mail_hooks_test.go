package staff

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/secrets"
	"github.com/linketic/linketic/internal/settings"
)

// TestStaffMailHooksAndPolicyBroadcast 验证举报回执、资源限制/恢复、申诉裁决、
// 财务退款、账号关闭、隐私关户以及 legal policy 默认不发 / 显式勾选发送全部走 outbox -> Mailpit（零 SKIP）。
func TestStaffMailHooksAndPolicyBroadcast(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Fatal("必须设置 POSTGRES_DSN 指向 linketic_test（零 SKIP）")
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

	ds, _, err := secrets.EnsureDevSecretsFile(t.TempDir()+"/dev.json", "test", "2026-12-26T00:00:00Z", nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:             "test",
		Region:             "global",
		AppOrigin:          "http://127.0.0.1:5173",
		WebOrigin:          "http://127.0.0.1:4321",
		StaffOrigin:        "http://127.0.0.1:5174",
		BillingMode:        "sandbox",
		AllowPaidCheckout:  false,
		SessionSecret:      ds.SessionSecret,
		FieldEncryptionKey: ds.FieldEncryptionKey,
		AnalyticsDailyKey:  ds.AnalyticsDailyKey,
	}
	svc, err := NewService(pool, nil, cfg)
	if err != nil {
		t.Fatal(err)
	}
	svc.Settings = settings.NewService(pool, svc.Cipher, cfg)

	sfx := strings.ReplaceAll(id.NewV7().String(), "-", "")[20:]
	staffID := id.NewV7()
	staffSessID := id.NewV7()
	userID := id.NewV7()
	wsID := id.NewV7()
	resID := id.NewV7()
	invID := id.NewV7()
	privID := id.NewV7()
	closeUserID := id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	userEmail := "staff-mail-" + sfx + "@example.org"
	reporterEmail := "reporter-" + sfx + "@example.org"
	closeEmail := "closing-" + sfx + "@example.org"
	legalVerNo := "v-mailtest-" + sfx

	var reportID uuid.UUID
	var actionID uuid.UUID
	var appealID uuid.UUID
	var bizKeys []string
	t.Cleanup(func() {
		bg := context.Background()
		for _, bk := range bizKeys {
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key=$1`, bk)
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic='mail.send' AND business_key=$1`, bk)
		}
		_, _ = pool.Exec(bg, `DELETE FROM legal_events WHERE version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$1)`, legalVerNo)
		_, _ = pool.Exec(bg, `DELETE FROM legal_events WHERE version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$1)`, legalVerNo+"-b")
		_, _ = pool.Exec(bg, `DELETE FROM legal_versions WHERE document='terms' AND version IN ($1,$2)`, legalVerNo, legalVerNo+"-b")
		_, _ = pool.Exec(bg, `DELETE FROM legal_doc_overrides WHERE slug='terms' AND version IN ($1,$2)`, legalVerNo, legalVerNo+"-b")
		if appealID != uuid.Nil {
			_, _ = pool.Exec(bg, `DELETE FROM appeals WHERE id=$1`, appealID)
		}
		if actionID != uuid.Nil {
			_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE id=$1`, actionID)
		}
		if reportID != uuid.Nil {
			_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE report_id=$1`, reportID)
			_, _ = pool.Exec(bg, `DELETE FROM reports WHERE id=$1`, reportID)
		}
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE id=$1`, privID)
		_, _ = pool.Exec(bg, `DELETE FROM refunds WHERE invoice_id=$1`, invID)
		_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE id=$1`, invID)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity='resource' AND entity_id=$1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id=$1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id=$1 OR workspace_id=$2`, staffID, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id IN ($1,$2)`, userID, closeUserID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1,$2)`, userID, closeUserID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id=$1`, staffID)
	})

	// 准备合成数据
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1, $2, 'super_admin', true)`, staffID, "test-mail:"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '后台邮件用户', 'active'), ($2, '待关闭用户', 'closing')`, userID, closeUserID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, is_primary, verified_at)
		VALUES ($1, $2, $3, $4, true, now()), ($5, $6, $7, $8, true, now())
	`, id.NewV7(), userID, userEmail, strings.ToLower(userEmail), id.NewV7(), closeUserID, closeEmail, strings.ToLower(closeEmail)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '后台邮件空间', $2, $3, 'global')`, wsID, "ws-staff-mail-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
		VALUES ($1, $2, $3, 'url', '测试短链', 'https://example.org', 'active', 'approved')
	`, resID, wsID, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO invoices (id, workspace_id, provider_ref, amount_minor, currency, status)
		VALUES ($1, $2, $3, 5900, 'CNY', 'paid')
	`, invID, wsID, "in_staff_mail_"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO privacy_requests (id, user_id, kind, state)
		VALUES ($1, $2, 'close', 'pending')
	`, privID, closeUserID); err != nil {
		t.Fatal(err)
	}

	sp := StaffPrincipal{StaffID: staffID, SessionID: staffSessID, Subject: "test-mail:" + sfx, Role: "super_admin"}
	makeStaffReq := func(method, target string, paramKey, paramVal string, bodyObj any) *http.Request {
		b, _ := json.Marshal(bodyObj)
		req := httptest.NewRequest(method, target, bytes.NewReader(b))
		rctx := chi.NewRouteContext()
		if paramKey != "" {
			rctx.URLParams.Add(paramKey, paramVal)
		}
		return req.WithContext(context.WithValue(withStaff(req.Context(), sp), chi.RouteCtxKey, rctx))
	}

	// 1. report_received
	repBody, _ := json.Marshal(map[string]any{
		"url": "https://example.org/suspicious", "category": "phishing",
		"detail": "测试举报说明内容", "email": reporterEmail,
	})
	repRec := httptest.NewRecorder()
	svc.HandleCreateReport(repRec, httptest.NewRequest(http.MethodPost, "/api/v1/reports", bytes.NewReader(repBody)))
	if repRec.Code != http.StatusCreated {
		t.Fatalf("HandleCreateReport 失败: %d %s", repRec.Code, repRec.Body.String())
	}
	var repResp struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(repRec.Body.Bytes(), &repResp)
	reportID, _ = uuid.Parse(repResp.ID)
	bizKeys = append(bizKeys, "report_received:"+reportID.String())

	// 2. HandleActResource suspend -> restricted, restore -> restored
	recSus := httptest.NewRecorder()
	svc.HandleActResource(recSus, makeStaffReq(http.MethodPost, "/api/v1/staff/resources/"+resID.String()+"/actions", "id", resID.String(), map[string]any{
		"action": "suspend", "reason": "命中恶意链接测试",
	}))
	if recSus.Code != http.StatusOK {
		t.Fatalf("HandleActResource suspend 失败: %d %s", recSus.Code, recSus.Body.String())
	}
	recRes := httptest.NewRecorder()
	svc.HandleActResource(recRes, makeStaffReq(http.MethodPost, "/api/v1/staff/resources/"+resID.String()+"/actions", "id", resID.String(), map[string]any{
		"action": "restore", "reason": "人工复核误判恢复",
	}))
	if recRes.Code != http.StatusOK {
		t.Fatalf("HandleActResource restore 失败: %d %s", recRes.Code, recRes.Body.String())
	}

	// 3. HandleDecideAppeal -> appeal_result + restored
	actionID = id.NewV7()
	appealID = id.NewV7()
	if _, err := pool.Exec(ctx, `
		INSERT INTO moderation_actions (id, object_kind, object_id, action, reason)
		VALUES ($1, 'resource', $2, 'suspend', '初始限制测试')
	`, actionID, resID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO appeals (id, action_id, user_id, body_cipher, state)
		VALUES ($1, $2, $3, $4, 'pending')
	`, appealID, actionID, userID, []byte("cipher")); err != nil {
		t.Fatal(err)
	}
	recApp := httptest.NewRecorder()
	svc.HandleDecideAppeal(recApp, makeStaffReq(http.MethodPost, "/api/v1/staff/appeals/"+appealID.String()+"/decisions", "id", appealID.String(), map[string]any{
		"action": "approve", "reason": "申诉证据充分",
	}))
	if recApp.Code != http.StatusOK {
		t.Fatalf("HandleDecideAppeal 失败: %d %s", recApp.Code, recApp.Body.String())
	}

	// 4. HandleRefundInvoice -> refunded
	recRef := httptest.NewRecorder()
	svc.HandleRefundInvoice(recRef, makeStaffReq(http.MethodPost, "/api/v1/staff/invoices/"+invID.String()+"/refund", "id", invID.String(), map[string]any{
		"amount_minor": 1000, "request_id": id.NewV7().String(), "reason": "后台部分退款测试",
	}))
	if recRef.Code != http.StatusOK {
		t.Fatalf("HandleRefundInvoice 失败: %d %s", recRef.Code, recRef.Body.String())
	}

	// 5. HandleActPrivacy (close completed) -> closed
	recPriv := httptest.NewRecorder()
	svc.HandleActPrivacy(recPriv, makeStaffReq(http.MethodPost, "/api/v1/staff/privacy/"+privID.String()+"/actions", "id", privID.String(), map[string]any{
		"action": "complete", "reason": "确认完成注销",
	}))
	if recPriv.Code != http.StatusOK {
		t.Fatalf("HandleActPrivacy 失败: %d %s", recPriv.Code, recPriv.Body.String())
	}
	var closedState string
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, closeUserID).Scan(&closedState)
	if closedState != "closed" {
		t.Fatalf("完成关户隐私请求后用户状态应为 closed，实际 %q", closedState)
	}

	// 6. policy 默认关闭严禁群发；显式勾选 notify_users=true 才发送
	recNoNotify := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recNoNotify, makeStaffReq(http.MethodPut, "/api/v1/staff/settings/legal/docs/terms", "slug", "terms", map[string]any{
		"title": "服务条款", "markdown": "正式测试条款正文（无占位符）。", "version": legalVerNo, "published": true,
	}))
	if recNoNotify.Code != http.StatusOK {
		t.Fatalf("HandleUpdateLegalDoc (默认不通知) 失败: %d %s", recNoNotify.Code, recNoNotify.Body.String())
	}
	var noNotifyCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE topic='mail.send' AND business_key LIKE $1`, "policy:terms:"+legalVerNo+":%").Scan(&noNotifyCnt)
	if noNotifyCnt != 0 {
		t.Fatalf("未勾选 notify_users 时严禁发送 policy 邮件，实际 count=%d", noNotifyCnt)
	}

	recNotify := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recNotify, makeStaffReq(http.MethodPut, "/api/v1/staff/settings/legal/docs/terms", "slug", "terms", map[string]any{
		"title": "服务条款", "markdown": "正式测试条款正文更新版（无占位符）。", "version": legalVerNo + "-b", "published": true, "notify_users": true,
	}))
	if recNotify.Code != http.StatusOK {
		t.Fatalf("HandleUpdateLegalDoc (notify_users=true) 失败: %d %s", recNotify.Code, recNotify.Body.String())
	}
	var notifyCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE topic='mail.send' AND business_key=$1`, "policy:terms:"+legalVerNo+"-b:"+userID.String()).Scan(&notifyCnt)
	if notifyCnt != 1 {
		t.Fatalf("显式勾选 notify_users=true 时应给活跃已验证用户入队 policy 邮件，实际 %d", notifyCnt)
	}
	// 同版本连续第二次保存 notify_users=true：必须严格去重，已通知用户无重复 legal_events，且审计 enqueued_users == 实际新增 legal_events 行数
	var leBefore int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM legal_events WHERE version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$1)`, legalVerNo+"-b").Scan(&leBefore)
	var selfBefore int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM legal_events WHERE user_id=$1 AND version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$2)`, userID, legalVerNo+"-b").Scan(&selfBefore)
	recNotifyDup := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recNotifyDup, makeStaffReq(http.MethodPut, "/api/v1/staff/settings/legal/docs/terms", "slug", "terms", map[string]any{
		"title": "服务条款", "markdown": "正式测试条款正文更新版（无占位符）。", "version": legalVerNo + "-b", "published": true, "notify_users": true,
	}))
	if recNotifyDup.Code != http.StatusOK {
		t.Fatalf("同版本二次保存 notify_users=true 失败: %d %s", recNotifyDup.Code, recNotifyDup.Body.String())
	}
	var leAfter int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM legal_events WHERE version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$1)`, legalVerNo+"-b").Scan(&leAfter)
	var dupRows int
	_ = pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM (
			SELECT user_id FROM legal_events
			WHERE version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$1)
			GROUP BY user_id HAVING COUNT(*) > 1
		) d
	`, legalVerNo+"-b").Scan(&dupRows)
	if dupRows != 0 {
		t.Fatalf("同版本二次保存产生重复 legal_events（同一用户多条）: dup_users=%d", dupRows)
	}
	var selfAfter int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM legal_events WHERE user_id=$1 AND version_id IN (SELECT id FROM legal_versions WHERE document='terms' AND version=$2)`, userID, legalVerNo+"-b").Scan(&selfAfter)
	if selfBefore != 1 || selfAfter != 1 {
		t.Fatalf("已通知测试用户 legal_events 必须恒为 1: before=%d after=%d", selfBefore, selfAfter)
	}
	var enqUsers, notifiedUsers, dedupUsers int
	if err := pool.QueryRow(ctx, `
		SELECT (facts->>'enqueued_users')::int, (facts->>'notified_users')::int, (facts->>'deduped_users')::int
		FROM audit_log
		WHERE event='staff.legal_doc_updated' AND facts->>'version'=$1
		ORDER BY created_at DESC LIMIT 1
	`, legalVerNo+"-b").Scan(&enqUsers, &notifiedUsers, &dedupUsers); err != nil {
		t.Fatalf("读取二次广播审计事实失败: %v", err)
	}
	// 并行跑测时可能恰好有其他包新插入临时用户，此时仅允许新增用户计入 enqueued_users/legal_events，已通知用户必为 deduped
	if enqUsers != notifiedUsers || enqUsers != (leAfter-leBefore) || dedupUsers < 1 {
		t.Fatalf("二次广播审计计数与实际新增 legal_events 不一致: enqueued=%d notified=%d deduped=%d delta_le=%d", enqUsers, notifiedUsers, dedupUsers, leAfter-leBefore)
	}
	// 收集本测试产生的 policy bizKeys 以便清理
	pRows, _ := pool.Query(ctx, `SELECT business_key FROM outbox WHERE topic='mail.send' AND business_key LIKE $1`, "policy:terms:"+legalVerNo+"-b:%")
	for pRows.Next() {
		var bk string
		if pRows.Scan(&bk) == nil {
			bizKeys = append(bizKeys, bk)
		}
	}
	pRows.Close()

	// 收集并验证全部期望模板已入队
	bizKeys = append(bizKeys,
		"appeal_result:"+appealID.String()+":approved",
		"account_closed:"+closeUserID.String(),
	)
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload FROM outbox
		WHERE topic='mail.send'
		  AND (business_key = ANY($1)
		       OR workspace_id = $2
		       OR business_key LIKE 'staff_res_%' || $3 || '%'
		       OR business_key LIKE 'appeal_restored:' || $3 || '%')
	`, bizKeys, wsID, resID.String())
	if err != nil {
		t.Fatal(err)
	}
	var records []outbox.Record
	tplSeen := map[string]int{}
	for rows.Next() {
		var rid uuid.UUID
		var bk string
		var raw []byte
		if err := rows.Scan(&rid, &bk, &raw); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		var mp struct {
			TemplateKey string `json:"template_key"`
		}
		_ = json.Unmarshal(raw, &mp)
		tplSeen[mp.TemplateKey]++
		bizKeys = append(bizKeys, bk)
		records = append(records, outbox.Record{ID: rid, Topic: "mail.send", BusinessKey: bk, Payload: raw})
	}
	rows.Close()

	for _, wantTpl := range []string{"report_received", "restricted", "restored", "appeal_result", "refunded", "closed", "policy"} {
		if tplSeen[wantTpl] == 0 {
			t.Fatalf("缺少期望的后台入队邮件模板 %s (seen=%v)", wantTpl, tplSeen)
		}
	}

	// 经 messaging.Worker -> 本地 Mailpit 投递验证
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:4321", "127.0.0.1:5173"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	worker := &messaging.Worker{Pool: pool, Sender: sender, Cipher: svc.Cipher}
	for _, rec := range records {
		if err := worker.HandleOutbox(ctx, rec); err != nil {
			t.Fatalf("Mailpit 投递 %s 失败: %v", rec.BusinessKey, err)
		}
	}
	t.Logf("后台邮件钩子 Mailpit 实测通过: %v (总投递 %d 条)", tplSeen, len(records))
}
