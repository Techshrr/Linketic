package webhooks_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/threat"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/moderation"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/staff"
	"github.com/linketic/linketic/internal/webhooks"
)

// drainResourceScans 消费指定工作空间的 resource.scan outbox 任务（不消费 webhook.dispatch）。
func drainResourceScans(t *testing.T, env *testEnv, wsID uuid.UUID, modW *moderation.Worker) int {
	t.Helper()
	ctx := context.Background()
	handled := 0
	for {
		var recs []outbox.Record
		err := tx.WithTx(ctx, env.pool, func(pgtx pgx.Tx) error {
			b, err := outbox.ClaimBatchForTopics(ctx, pgtx, []string{"resource.scan"}, 20, 30*time.Second)
			if err != nil {
				return err
			}
			recs = b
			return nil
		})
		if err != nil {
			t.Fatalf("抢占 resource.scan 失败: %v", err)
		}
		if len(recs) == 0 {
			return handled
		}
		for _, r := range recs {
			if r.WorkspaceID != nil && *r.WorkspaceID == wsID {
				if err := modW.HandleOutbox(ctx, r); err != nil {
					t.Fatalf("moderation.Worker.HandleOutbox 失败: %v", err)
				}
				handled++
			}
			if err := outbox.MarkFinished(ctx, env.pool, r.ID); err != nil {
				t.Fatalf("标记 resource.scan 完成失败: %v", err)
			}
		}
	}
}

// TestV167FullURLAndAllSevenEventsDelivery 端到端覆盖：
//   - URL 完整生命周期：HandleCreate -> moderation.Worker -> HandlePatch(仅改标题/UTM)
//     -> HandlePatch(改 target_url 触发重审) -> moderation.Worker -> HandleChangeAddress
//     -> HandleRestoreVersion -> moderation.Worker -> HandleDelete -> HandleRestore
//   - staff.Service.HandleDecideReport 举报封禁触发 resource.updated
//   - 其余全部 7 类事件齐聚：domain.verified、domain.active、file.scanned、file.rejected
//   - 全部事件经真实 outbox + Dispatcher 投递、HMAC-SHA256 验签通过
//   - 载荷严禁包含 target_url、签名密钥 secret、用户邮箱
//   - 冲突回滚零事件写入 & EnableWebhooks=false 时写入终结 suppressed 记录不外发
func TestV167FullURLAndAllSevenEventsDelivery(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	ws := env.newWorkspace(t, "v167-full")

	const secret = "whsec_v167_full_flow_secret_123456"
	const targetV1 = "https://destination-v1.example.org/landing?ref=secret_target_token"
	const targetV2 = "https://destination-v2.example.org/updated?ref=second_secret_token"

	allEvents := []string{
		webhooks.EventResourceCreated,
		webhooks.EventResourceUpdated,
		webhooks.EventResourceDeleted,
		webhooks.EventDomainVerified,
		webhooks.EventDomainActive,
		webhooks.EventFileScanned,
		webhooks.EventFileRejected,
	}
	hookID := env.addHook(t, ws.wsID, "https://hooks.receiver.example/v167-all", secret, allEvents, true)

	mr := newMockReceiver(t, nil)
	disp := &webhooks.Dispatcher{Pool: env.pool, Cipher: env.cipher, Enabled: true, HTTPClient: mr.client}

	resSvc := resources.NewService(env.pool, env.rdb, "s.test.example", "f.test.example", "test")
	resSvc.Region = "global"
	resSvc.Cipher = env.cipher
	resSvc.SetEnableWebhooks(true)

	threatScanner, err := threat.NewFixtureScanner("test")
	if err != nil {
		t.Fatalf("初始化 threat fixture 失败: %v", err)
	}
	modW := &moderation.Worker{
		Pool:           env.pool,
		Redis:          env.rdb,
		Scanner:        threatScanner,
		EnableWebhooks: true,
	}

	callRes := func(method, path string, handler http.HandlerFunc, resID, ifMatch, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if ifMatch != "" {
			req.Header.Set("If-Match", ifMatch)
		}
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", ws.wsID.String())
		if resID != "" {
			rctx.URLParams.Add("id", resID)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: ws.userID, State: "active"}))
		rec := httptest.NewRecorder()
		handler(rec, req)
		return rec
	}

	// 1. HandleCreate (URL) -> resource.created (draft/pending, v1)
	slugInit := "v167-" + id.NewV7().String()[24:]
	createBody := fmt.Sprintf(`{"domain_id":"%s","resource_type":"url","slug":"%s","title":"V167 Link","target_url":"%s","routing_rules":{"utm":{"source":"newsletter","term":"hero","content":"btn"}}}`,
		env.shortDomID, slugInit, targetV1)
	createRec := callRes(http.MethodPost, "/resources", resSvc.HandleCreate, "", "", createBody)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("HandleCreate 失败: code=%d body=%s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("解析 HandleCreate 响应失败: %v body=%s", err, createRec.Body.String())
	}
	resUUID := uuid.MustParse(created.ID)

	// 1b. 重复 slug 冲突应事务回滚，绝不多出任何 webhook.dispatch 事件
	beforeRollback := len(env.allEvents(t, ws.wsID))
	dupRec := callRes(http.MethodPost, "/resources", resSvc.HandleCreate, "", "", createBody)
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("重复 slug 预期 409，实得 %d body=%s", dupRec.Code, dupRec.Body.String())
	}
	if afterRollback := len(env.allEvents(t, ws.wsID)); afterRollback != beforeRollback {
		t.Fatalf("事务回滚后不应新增 Webhook 事件: before=%d after=%d", beforeRollback, afterRollback)
	}

	// 2. moderation.Worker 首审通过 -> resource.updated (active/approved, pv2)
	if n := drainResourceScans(t, env, ws.wsID, modW); n != 1 {
		t.Fatalf("首审预期处理 1 条 resource.scan，实得 %d", n)
	}

	// 3. HandlePatch 仅改标题与 UTM -> resource.updated (v2, 仍 active/approved)
	patchMetaRec := callRes(http.MethodPatch, "/resources/"+created.ID, resSvc.HandlePatch, created.ID, `"1"`,
		`{"title":"V167 Link Renamed","routing_rules":{"utm":{"source":"email","medium":"social","campaign":"spring","term":"top","content":"cta"}}}`)
	if patchMetaRec.Code != http.StatusOK {
		t.Fatalf("HandlePatch(meta) 失败: code=%d body=%s", patchMetaRec.Code, patchMetaRec.Body.String())
	}

	// 4. HandlePatch 改 target_url -> resource.updated (v3, draft/pending) + 重审
	patchTargetRec := callRes(http.MethodPatch, "/resources/"+created.ID, resSvc.HandlePatch, created.ID, `"2"`,
		fmt.Sprintf(`{"target_url":"%s"}`, targetV2))
	if patchTargetRec.Code != http.StatusOK {
		t.Fatalf("HandlePatch(target_url) 失败: code=%d body=%s", patchTargetRec.Code, patchTargetRec.Body.String())
	}
	if n := drainResourceScans(t, env, ws.wsID, modW); n != 1 {
		t.Fatalf("改目标后预期重审 1 条 resource.scan，实得 %d", n)
	}

	// 5. HandleChangeAddress -> resource.updated (含新 slug)
	newSlug := "v167-new-" + id.NewV7().String()[24:]
	addrRec := callRes(http.MethodPost, "/resources/"+created.ID+"/address", resSvc.HandleChangeAddress, created.ID, `"3"`,
		fmt.Sprintf(`{"domain_id":"%s","slug":"%s","keep_old":true}`, env.shortDomID, newSlug))
	if addrRec.Code != http.StatusOK {
		t.Fatalf("HandleChangeAddress 失败: code=%d body=%s", addrRec.Code, addrRec.Body.String())
	}

	// 6. HandleRestoreVersion 回退到 v1 (url) -> resource.updated (draft/pending, v5) + 重审
	rvRec := callRes(http.MethodPost, "/resources/"+created.ID+"/restore-version", resSvc.HandleRestoreVersion, created.ID, `"4"`, `{"version":1}`)
	if rvRec.Code != http.StatusOK {
		t.Fatalf("HandleRestoreVersion 失败: code=%d body=%s", rvRec.Code, rvRec.Body.String())
	}
	if n := drainResourceScans(t, env, ws.wsID, modW); n != 1 {
		t.Fatalf("版本回退后预期重审 1 条 resource.scan，实得 %d", n)
	}

	// 7. staff.Service.HandleDecideReport 举报封禁 -> resource.updated (review=blocked)
	staffID := id.NewV7()
	staffSessID := id.NewV7()
	rawSess := "stf_v167_" + staffSessID.String()
	sessDigest := crypto.SHA256Bytes([]byte(rawSess))
	reportID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = env.pool.Exec(bg, `DELETE FROM moderation_actions WHERE report_id = $1`, reportID)
		_, _ = env.pool.Exec(bg, `DELETE FROM reports WHERE id = $1`, reportID)
		_, _ = env.pool.Exec(bg, `DELETE FROM staff_sessions WHERE id = $1`, staffSessID)
		_, _ = env.pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, staffID)
		_, _ = env.pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, staffID)
	})
	if _, err := env.pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, email, display_name, active) VALUES ($1, $2, 'super_admin', $3, 'Ops', true)`,
		staffID, "sub-"+staffID.String(), "ops-"+staffID.String()[:8]+"@example.org"); err != nil {
		t.Fatalf("插入 staff 失败: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO staff_sessions (id, staff_id, digest, mfa_at, expires_at) VALUES ($1, $2, $3, now(), now() + interval '1 hour')`,
		staffSessID, staffID, sessDigest); err != nil {
		t.Fatalf("插入 staff_sessions 失败: %v", err)
	}
	urlCipher, _ := env.cipher.Encrypt([]byte("https://s.test.example/"+newSlug), []byte("report-url:"+reportID.String()))
	bodyCipher, _ := env.cipher.Encrypt([]byte("reported test"), []byte("report-body:"+reportID.String()))
	_, receiptDigest, _ := crypto.RandomToken(24)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO reports (id, resource_id, url_cipher, category, body_cipher, receipt_digest, state)
		VALUES ($1, $2, $3, 'phishing', $4, $5, 'received')
	`, reportID, resUUID, urlCipher, bodyCipher, receiptDigest); err != nil {
		t.Fatalf("插入 report 失败: %v", err)
	}
	staffSvc, err := staff.NewService(env.pool, nil, config.Config{
		AppEnv: "test", Region: "global", FieldEncryptionKey: env.encKeyB64, ShortHost: "s.test.example", FileHost: "f.test.example",
	})
	if err != nil {
		t.Fatalf("创建 staff.Service 失败: %v", err)
	}
	staffSvc.SetEnableWebhooks(true)
	repReq := httptest.NewRequest(http.MethodPost, "/reports/"+reportID.String()+"/decisions", strings.NewReader(`{"action":"suspend","reason":"v167 report suspend"}`))
	repReq.AddCookie(&http.Cookie{Name: staff.StaffSessionDevName, Value: rawSess})
	repRctx := chi.NewRouteContext()
	repRctx.URLParams.Add("id", reportID.String())
	repReq = repReq.WithContext(context.WithValue(repReq.Context(), chi.RouteCtxKey, repRctx))
	repRec := httptest.NewRecorder()
	staffSvc.RequireStaff(http.HandlerFunc(staffSvc.HandleDecideReport)).ServeHTTP(repRec, repReq)
	if repRec.Code != http.StatusOK {
		t.Fatalf("staff HandleDecideReport 失败: code=%d body=%s", repRec.Code, repRec.Body.String())
	}

	// 8. HandleDelete -> resource.deleted (v6) & HandleRestore -> resource.updated (paused, v7)
	delRec := callRes(http.MethodDelete, "/resources/"+created.ID, resSvc.HandleDelete, created.ID, `"5"`, "")
	if delRec.Code != http.StatusOK {
		t.Fatalf("HandleDelete 失败: code=%d body=%s", delRec.Code, delRec.Body.String())
	}
	restoreRec := callRes(http.MethodPost, "/resources/"+created.ID+"/restore", resSvc.HandleRestore, created.ID, `"6"`, "")
	if restoreRec.Code != http.StatusOK {
		t.Fatalf("HandleRestore 失败: code=%d body=%s", restoreRec.Code, restoreRec.Body.String())
	}

	// 9. DomainWorker pending -> active (domain.verified + domain.active)
	customDomID := id.NewV7()
	customHost := "v167-" + customDomID.String()[24:] + ".example.org"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, region, purpose, state, ownership_record, provider, version)
		VALUES ($1, $2, $3, 'global', 'short', 'pending', 'lk-v167-verify', 'cloudflare', 1)
	`, customDomID, ws.wsID, customHost); err != nil {
		t.Fatalf("插入自定义域名失败: %v", err)
	}
	domProv, err := domainadapter.NewFixtureProvider("test")
	if err != nil {
		t.Fatalf("初始化 domain fixture 失败: %v", err)
	}
	dp, _ := json.Marshal(moderation.DomainVerifyPayload{
		DomainID:        customDomID.String(),
		WorkspaceID:     ws.wsID.String(),
		Hostname:        customHost,
		OwnershipRecord: "lk-v167-verify",
		TargetCNAME:     "edge.test.example",
		ActorID:         ws.userID.String(),
	})
	domW := &moderation.DomainWorker{Pool: env.pool, Redis: env.rdb, Provider: domProv, Cipher: env.cipher, EnableWebhooks: true}
	if err := domW.HandleVerify(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.verify", BusinessKey: "dv:" + customDomID.String(), Payload: dp}); err != nil {
		t.Fatalf("DomainWorker 失败: %v", err)
	}

	// 10. FileWorker clean -> file.scanned, rejected -> file.rejected
	fsScanner, err := filescan.NewFixtureScanner("test")
	if err != nil {
		t.Fatalf("初始化 filescan fixture 失败: %v", err)
	}
	fileW := &moderation.FileWorker{Pool: env.pool, Redis: env.rdb, Scanner: fsScanner, Cipher: env.cipher, EnableWebhooks: true}
	insertPendingFile := func(filename string) uuid.UUID {
		uid := id.NewV7()
		fid := id.NewV7()
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, content_type, declared_bytes, state, expires_at)
			VALUES ($1, $2, $3, $4, $5, 'application/octet-stream', 100, 'completed', now() + interval '1 hour')
		`, uid, ws.wsID, ws.userID, filename, "test/"+uid.String()); err != nil {
			t.Fatalf("插入 upload 失败: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, filename, media_type, size_bytes, sha256, scan)
			VALUES ($1, $2, $3, 's3', 'test-bucket', $4, $5, 'application/octet-stream', 100, $6, 'pending')
		`, fid, ws.wsID, uid, "test/"+uid.String(), filename, strings.Repeat("c", 64)); err != nil {
			t.Fatalf("插入 file 失败: %v", err)
		}
		return fid
	}
	for _, fid := range []uuid.UUID{insertPendingFile("v167-ok.pdf"), insertPendingFile("eicar-v167.exe")} {
		fp, _ := json.Marshal(moderation.FileScanPayload{FileID: fid.String(), WorkspaceID: ws.wsID.String()})
		if err := fileW.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "file.scan", BusinessKey: "fs:" + fid.String(), Payload: fp}); err != nil {
			t.Fatalf("FileWorker 失败: %v", err)
		}
	}

	// 统一经真实 outbox + Dispatcher 投递
	env.drainWebhooks(t, disp)
	got := mr.snapshot()
	counts := make(map[string]int)
	sawNewSlug := false
	sawReportBlocked := false
	sawRestorePaused := false

	for _, r := range got {
		mr.verifySig(t, r, secret)
		rawBody := string(r.Body)
		for _, forbidden := range []string{targetV1, targetV2, "destination-v1.example.org", "destination-v2.example.org", "secret_target_token", "second_secret_token", secret, ws.email} {
			if strings.Contains(rawBody, forbidden) {
				t.Fatalf("出站载荷泄漏敏感字段 %q: event=%s body=%s", forbidden, r.Event, rawBody)
			}
		}
		if _, hasTargetKey := r.Envelope.Data["target_url"]; hasTargetKey {
			t.Fatalf("出站载荷 data 不应含 target_url 字段: event=%s body=%s", r.Event, rawBody)
		}
		if r.Event == webhooks.EventResourceUpdated {
			if s, _ := r.Envelope.Data["slug"].(string); s == newSlug {
				sawNewSlug = true
			}
			if rev, _ := r.Envelope.Data["review"].(string); rev == "blocked" {
				sawReportBlocked = true
			}
			if st, _ := r.Envelope.Data["status"].(string); st == "paused" {
				sawRestorePaused = true
			}
		}
		counts[r.Event]++
	}

	// 预期精确计数：
	// resource.created: HandleCreate(1)
	// resource.updated: modW首审(1) + patchMeta(1) + patchTarget(1) + modW重审(1) + changeAddr(1)
	//                 + restoreVersion(1) + modW三审(1) + reportSuspend(1) + restore(1) = 9
	// resource.deleted: HandleDelete(1)
	// domain.verified:  DomainWorker(1)
	// domain.active:    DomainWorker(1)
	// file.scanned:     v167-ok.pdf(1)
	// file.rejected:    eicar-v167.exe(1)
	want := map[string]int{
		webhooks.EventResourceCreated: 1,
		webhooks.EventResourceUpdated: 9,
		webhooks.EventResourceDeleted: 1,
		webhooks.EventDomainVerified:  1,
		webhooks.EventDomainActive:    1,
		webhooks.EventFileScanned:     1,
		webhooks.EventFileRejected:    1,
	}
	for ev, wCount := range want {
		if counts[ev] != wCount {
			t.Fatalf("事件 %s 投递次数不符: got=%d want=%d (全部计数: %+v)", ev, counts[ev], wCount, counts)
		}
	}
	if !sawNewSlug || !sawReportBlocked || !sawRestorePaused {
		t.Fatalf("缺少关键状态事件断言: sawNewSlug=%v sawReportBlocked=%v sawRestorePaused=%v", sawNewSlug, sawReportBlocked, sawRestorePaused)
	}

	// 11. 关闭 EnableWebhooks 时，HandleCreate 应写入已终结 suppressed 记录且绝不再投递到接收器
	resSvc.SetEnableWebhooks(false)
	deliveredBefore := len(mr.snapshot())
	slugOff := "v167-off-" + id.NewV7().String()[24:]
	offRec := callRes(http.MethodPost, "/resources", resSvc.HandleCreate, "", "",
		fmt.Sprintf(`{"domain_id":"%s","resource_type":"url","slug":"%s","title":"Off Link","target_url":"https://off.example.org/"}`, env.shortDomID, slugOff))
	if offRec.Code != http.StatusCreated {
		t.Fatalf("EnableWebhooks=false 时 HandleCreate 失败: code=%d body=%s", offRec.Code, offRec.Body.String())
	}
	env.drainWebhooks(t, disp)
	if len(mr.snapshot()) != deliveredBefore {
		t.Fatalf("EnableWebhooks=false 时不应再投递新事件: before=%d after=%d", deliveredBefore, len(mr.snapshot()))
	}
	var lastErr string
	var finished bool
	if err := env.pool.QueryRow(ctx, `
		SELECT COALESCE(o.last_error_code, ''), (d.finished_at IS NOT NULL)
		FROM deliveries d
		JOIN outbox o ON o.id = d.event_id
		WHERE d.endpoint_id = $1
		ORDER BY o.created_at DESC, o.id DESC
		LIMIT 1
	`, hookID).Scan(&lastErr, &finished); err != nil {
		t.Fatalf("查询最新 suppressed 摘要失败: %v", err)
	}
	if lastErr != webhooks.ErrDisabled.Error() || !finished {
		t.Fatalf("预期终结 suppressed 记录，实得 last_error_code=%q finished=%v", lastErr, finished)
	}
}
