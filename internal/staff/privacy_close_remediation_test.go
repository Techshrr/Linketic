package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/auth"
	"github.com/linketic/linketic/internal/edge"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func openPrivacyRemDeps(t *testing.T) (*pgxpool.Pool, *goredis.Client, *crypto.Cipher) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过注销挂起补修测试：未设置 POSTGRES_DSN")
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

	var rdb *goredis.Client
	if rurl := strings.TrimSpace(os.Getenv("REDIS_URL")); rurl != "" {
		opt, pErr := goredis.ParseURL(rurl)
		if pErr != nil {
			t.Fatal(pErr)
		}
		rdb = goredis.NewClient(opt)
		if err := rdb.Ping(ctx).Err(); err != nil {
			t.Fatalf("连接 Redis 失败: %v", err)
		}
		t.Cleanup(func() { _ = rdb.Close() })
	}

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 111)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	return pool, rdb, cip
}

func deliverClosedMailpitCount(t *testing.T, pool *pgxpool.Pool, cip *crypto.Cipher, userID uuid.UUID, recipient string) int {
	t.Helper()
	ctx := context.Background()
	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	mw := &messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}
	rows, err := pool.Query(ctx, `
		SELECT id, business_key, payload
		FROM outbox
		WHERE topic = 'mail.send'
		  AND business_key = $1
		  AND finished_at IS NULL
	`, "account_closed:"+userID.String())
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
	for _, e := range list {
		if err := mw.HandleOutbox(ctx, outbox.Record{ID: e.id, Topic: "mail.send", BusinessKey: e.bk, Payload: e.raw}); err != nil {
			t.Fatalf("投递 closed 邮件失败: %v", err)
		}
		_ = outbox.MarkFinished(ctx, pool, e.id)
	}
	var sent int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM mail_messages WHERE dedupe_key = $1 AND state = 'sent'`, "account_closed:"+userID.String()).Scan(&sent)
	if sent > 0 && recipient != "" {
		cli := &http.Client{Timeout: 5 * time.Second}
		resp, err := cli.Get("http://127.0.0.1:8025/api/v1/messages?limit=40")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var body struct {
			Messages []struct {
				To []struct {
					Address string `json:"Address"`
				} `json:"To"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, m := range body.Messages {
			for _, to := range m.To {
				if strings.EqualFold(to.Address, recipient) {
					found = true
				}
			}
		}
		if !found {
			t.Fatalf("Mailpit API 未收到 closed 邮件 recipient=%s", recipient)
		}
	}
	return sent
}

func TestPrivacyCloseOnHoldRetryCancelAndConsistency(t *testing.T) {
	pool, rdb, cip := openPrivacyRemDeps(t)
	ctx := context.Background()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")

	var platDomID uuid.UUID
	shortHost := "s.gojet.test"
	if err := pool.QueryRow(ctx, `SELECT id FROM domains WHERE hostname = $1 AND workspace_id IS NULL LIMIT 1`, shortHost).Scan(&platDomID); err != nil {
		platDomID = id.NewV7()
		if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, version) VALUES ($1,NULL,$2,'short','global','platform','active',1)`, platDomID, shortHost); err != nil {
			t.Fatal(err)
		}
	}

	staffID := id.NewV7()
	staffSubj := "priv-rem-" + strings.ReplaceAll(staffID.String(), "-", "")[20:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, staffID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, staffID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1,$2,'security',true)`, staffID, staffSubj); err != nil {
		t.Fatal(err)
	}
	stSvc := &Service{
		Pool:   pool,
		Redis:  rdb,
		Cipher: cip,
		Config: config.Config{AppEnv: "test", Region: "global", WebOrigin: "http://127.0.0.1:4321", AppOrigin: "http://127.0.0.1:5173"},
	}
	sp := StaffPrincipal{StaffID: staffID, Subject: staffSubj, Role: "security"}

	authSvc := &auth.Service{
		Pool:   pool,
		Cipher: cip,
		Config: config.Config{AppEnv: "test", Region: "global", WebOrigin: "http://127.0.0.1:4321", AppOrigin: "http://127.0.0.1:5173"},
	}

	cleanupCase := func(uID uuid.UUID, wsIDs, resIDs, domIDs []uuid.UUID) {
		t.Cleanup(func() {
			bg := context.Background()
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key = $1`, "account_closed:"+uID.String())
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE business_key = $1`, "account_closed:"+uID.String())
			_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE object_id = $1 OR workspace_id = ANY($2)`, uID, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM action_tokens WHERE user_id = $1`, uID)
			_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE user_id = $1`, uID)
			_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE user_id = $1`, uID)
			_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = ANY($1) OR entity_id = ANY($2)`, resIDs, domIDs)
			_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE resource_id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = ANY($1)`, domIDs)
			_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM invitations WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM api_keys WHERE workspace_id = ANY($1) OR created_by = $2`, wsIDs, uID)
			_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id = $1`, uID)
			_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, uID)
			_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
		})
	}

	actPrivacy := func(prID uuid.UUID, action, reason string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := reqWithStaff(http.MethodPost, "/api/v1/staff/privacy/"+prID.String()+"/act", map[string]string{"action": action, "reason": reason}, sp, map[string]string{"id": prID.String()})
		stSvc.HandleActPrivacy(rec, req)
		return rec
	}

	// 场景 1 & 2 & 3：到期有阻断 -> 多次 complete/retry 均 409 close_blocked 且 on_hold -> 解除阻断 -> retry 成功（并发双击仅 1 次 completed）+ 热/冷 edge 失效 + Mailpit 1 封
	u1, co1, pWS1, tWS1, pRes1, tRes1, pDom1, sub1, inv1, key1, j1, r1 := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	sfx1 := strings.ReplaceAll(u1.String(), "-", "")[20:]
	email1 := "privrem1-" + sfx1 + "@linketic.test"
	pSlug1, tSlug1 := "prp-"+sfx1, "prt-"+sfx1
	cleanupCase(u1, []uuid.UUID{pWS1, tWS1}, []uuid.UUID{pRes1, tRes1}, []uuid.UUID{pDom1})
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, co1) })

	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state, auth_epoch) VALUES ($1,'挂起重试用户','closing',1), ($2,'团队协作主','active',1)`, u1, co1)
	_, _ = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), u1, email1, email1)
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'个人',$2,$3,$4,'global','active')`, pWS1, "p1-"+sfx1, u1, proPlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'团队',$2,NULL,$3,'global','active')`, tWS1, "t1-"+sfx1, freePlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'), ($3,$2,'member'), ($3,$4,'owner')`, pWS1, u1, tWS1, co1)
	_, kdig1, _ := crypto.RandomToken(32)
	_, _ = pool.Exec(ctx, `INSERT INTO api_keys (id, workspace_id, created_by, label, prefix, digest, scopes, expires_at) VALUES ($1,$2,$3,'k','lk_test_',$4,ARRAY['resources.read'],now()+interval '1 day')`, key1, pWS1, u1, kdig1)
	_, _ = pool.Exec(ctx, `INSERT INTO invitations (id, workspace_id, invited_by, email_key, role, expires_at) VALUES ($1,$2,$3,$4,'viewer',now()+interval '7 days')`, inv1, pWS1, u1, "inv-"+sfx1+"@linketic.test")
	_, _ = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, version) VALUES ($1,$2,$3,'short','global','cloudflare','active',1)`, pDom1, pWS1, "pr-"+sfx1+".example.test")
	_, _ = pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version) VALUES ($1,$2,$3,'url','个人链','https://example.com/p1','active','approved',1,1)`, pRes1, pWS1, u1)
	_, _ = pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version) VALUES ($1,$2,$3,'url','团队链','https://example.com/t1','active','approved',1,1)`, tRes1, tWS1, co1)
	_, _ = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1,$2,$3,$4,$5,'primary'), ($6,$7,$8,$4,$9,'primary')`, id.NewV7(), pWS1, pRes1, platDomID, pSlug1, id.NewV7(), tWS1, tRes1, tSlug1)
	_, _ = pool.Exec(ctx, `INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end) VALUES ($1,$2,$3,'stripe',$4,'cus_1','active','recurring',now()-interval '1 day',now()+interval '10 days')`, sub1, pWS1, proPlanID, "sub_pr_"+sfx1)
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, user_id, kind, state, progress) VALUES ($1,$2,'privacy.close','queued',0)`, j1, u1)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at) VALUES ($1,$2,'close','pending',$3,now()-interval '1 minute')`, r1, u1, j1)

	// 1a. 第 1 次 complete -> 409 close_blocked
	rec1 := actPrivacy(r1, "complete", "首次检查")
	if rec1.Code != http.StatusConflict || !strings.Contains(rec1.Body.String(), "close_blocked") {
		t.Fatalf("第 1 次 complete 有阻断时期望 409 close_blocked，实际 %d %s", rec1.Code, rec1.Body.String())
	}
	// 1b. 第 2 次 complete（on_hold 状态）-> 仍须 409 close_blocked，严禁误返 200 completed！
	rec2 := actPrivacy(r1, "complete", "再次检查")
	if rec2.Code != http.StatusConflict || !strings.Contains(rec2.Body.String(), "close_blocked") {
		t.Fatalf("第 2 次 complete（on_hold）严禁误返 200，期望 409 close_blocked，实际 %d %s", rec2.Code, rec2.Body.String())
	}
	// 1c. retry（仍有阻断）-> 仍 409 close_blocked
	rec3 := actPrivacy(r1, "retry", "阻断未解除重试")
	if rec3.Code != http.StatusConflict || !strings.Contains(rec3.Body.String(), "close_blocked") {
		t.Fatalf("阻断未解除时 retry 期望 409 close_blocked，实际 %d %s", rec3.Code, rec3.Body.String())
	}
	var prState string
	var finAt *time.Time
	_ = pool.QueryRow(ctx, `SELECT state, finished_at FROM privacy_requests WHERE id=$1`, r1).Scan(&prState, &finAt)
	if prState != "on_hold" || finAt != nil {
		t.Fatalf("阻断期间期望 state=on_hold 且 finished_at=nil，实际 state=%q fin=%v", prState, finAt)
	}
	var closedAuditCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE event='privacy.account_closed' AND object_id=$1`, u1).Scan(&closedAuditCnt)
	if closedAuditCnt != 0 || deliverClosedMailpitCount(t, pool, cip, u1, "") != 0 {
		t.Fatalf("阻断期间严禁写入 account_closed 审计或发信: audit=%d", closedAuditCnt)
	}

	// 预热 edge.Service
	edgeCfg := config.Config{AppEnv: "test", Region: "global", ShortHost: shortHost}
	hotEdge := edge.NewService(pool, rdb, edgeCfg, nil)
	hotEdge.Cipher = cip
	hotRouter := edge.NewRouter(hotEdge, nil)
	hitEdge := func(h http.Handler, slug string) int {
		rq := httptest.NewRequest(http.MethodGet, "http://"+shortHost+"/"+slug, nil)
		rq.Host = shortHost
		rw := httptest.NewRecorder()
		h.ServeHTTP(rw, rq)
		return rw.Code
	}
	if code := hitEdge(hotRouter, pSlug1); code != http.StatusFound {
		t.Fatalf("关户前个人短链期望 302，实际 %d", code)
	}

	// 2 & 3. 解除阻断后：2 并发 retry + 再次提交
	_, _ = pool.Exec(ctx, `UPDATE subscriptions SET status='canceled', period_end=now()-interval '1 minute' WHERE id=$1`, sub1)
	var wg sync.WaitGroup
	concRecs := make([]*httptest.ResponseRecorder, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			concRecs[idx] = actPrivacy(r1, "retry", "解除阻断并发重试")
		}(i)
	}
	wg.Wait()
	freshCompleted, alreadyCompleted := 0, 0
	for i, rr := range concRecs {
		if rr.Code != http.StatusOK {
			t.Fatalf("并发 retry[%d] 失败: %d %s", i, rr.Code, rr.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		switch out["outcome"] {
		case "completed":
			freshCompleted++
		case "already_completed":
			alreadyCompleted++
		default:
			t.Fatalf("并发 retry[%d] 未知 outcome: %s", i, rr.Body.String())
		}
	}
	if freshCompleted != 1 || alreadyCompleted != 1 {
		t.Fatalf("并发双击期望 1 completed + 1 already_completed，实际 %d + %d", freshCompleted, alreadyCompleted)
	}
	recAgain := actPrivacy(r1, "complete", "完成后重复提交")
	if recAgain.Code != http.StatusOK || !strings.Contains(recAgain.Body.String(), "already_completed") {
		t.Fatalf("已完成请求再提交期望 200 already_completed，实际 %d %s", recAgain.Code, recAgain.Body.String())
	}
	// 已完成请求不可再 reject
	recRejDone := actPrivacy(r1, "reject", "试图驳回已完成")
	if recRejDone.Code != http.StatusConflict || !strings.Contains(recRejDone.Body.String(), "privacy_request_finalized") {
		t.Fatalf("已完成请求 reject 期望 409 privacy_request_finalized，实际 %d %s", recRejDone.Code, recRejDone.Body.String())
	}

	var u1State, j1State, pWS1State, tWS1State string
	var u1ClosedAt *time.Time
	var liveInv, liveKeys int
	_ = pool.QueryRow(ctx, `SELECT state, closed_at FROM users WHERE id=$1`, u1).Scan(&u1State, &u1ClosedAt)
	_ = pool.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, j1).Scan(&j1State)
	_ = pool.QueryRow(ctx, `SELECT state FROM workspaces WHERE id=$1`, pWS1).Scan(&pWS1State)
	_ = pool.QueryRow(ctx, `SELECT state FROM workspaces WHERE id=$1`, tWS1).Scan(&tWS1State)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM api_keys WHERE id=$1 AND revoked_at IS NULL`, key1).Scan(&liveKeys)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM invitations WHERE id=$1 AND revoked_at IS NULL`, inv1).Scan(&liveInv)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE event='privacy.account_closed' AND object_id=$1`, u1).Scan(&closedAuditCnt)
	if u1State != "closed" || u1ClosedAt == nil || j1State != "succeeded" || pWS1State != "closed" || tWS1State != "active" || liveKeys != 0 || liveInv != 0 || closedAuditCnt != 1 {
		t.Fatalf("关户后状态异常: u=%s closedAt=%v job=%s pWS=%s tWS=%s keys=%d inv=%d audit=%d", u1State, u1ClosedAt, j1State, pWS1State, tWS1State, liveKeys, liveInv, closedAuditCnt)
	}
	if sent := deliverClosedMailpitCount(t, pool, cip, u1, email1); sent != 1 {
		t.Fatalf("Mailpit 期望恰 1 封 closed 邮件，实际 %d", sent)
	}
	// 热/冷 edge 均拒发个人短链、团队保留 302
	_ = hotEdge.SyncChanges(ctx)
	if code := hitEdge(hotRouter, pSlug1); code == http.StatusFound {
		t.Fatalf("热缓存 edge 仍放行个人短链: %d", code)
	}
	if code := hitEdge(hotRouter, tSlug1); code != http.StatusFound {
		t.Fatalf("热缓存 edge 团队短链应保持 302，实际 %d", code)
	}
	coldEdge := edge.NewService(pool, rdb, edgeCfg, nil)
	coldEdge.Cipher = cip
	coldRouter := edge.NewRouter(coldEdge, nil)
	if code := hitEdge(coldRouter, pSlug1); code == http.StatusFound {
		t.Fatalf("冷启动 edge 仍放行个人短链: %d", code)
	}
	if code := hitEdge(coldRouter, tSlug1); code != http.StatusFound {
		t.Fatalf("冷启动 edge 团队短链应保持 302，实际 %d", code)
	}

	// 场景 4：未到期冷静期 409 close_not_due / rejected 409 privacy_request_rejected
	uDue, rDue, rRej := id.NewV7(), id.NewV7(), id.NewV7()
	cleanupCase(uDue, nil, nil, nil)
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'未到期','closing')`, uDue)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, due_at) VALUES ($1,$2,'close','pending',now()+interval '20 days')`, rDue, uDue)
	recDue := actPrivacy(rDue, "complete", "提前操作")
	if recDue.Code != http.StatusConflict || !strings.Contains(recDue.Body.String(), "close_not_due") {
		t.Fatalf("未到期冷静期 complete 期望 409 close_not_due，实际 %d %s", recDue.Code, recDue.Body.String())
	}
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, due_at) VALUES ($1,$2,'close','rejected',now()-interval '1 day')`, rRej, uDue)
	recRej := actPrivacy(rRej, "retry", "试图重试已驳回")
	if recRej.Code != http.StatusConflict || !strings.Contains(recRej.Body.String(), "privacy_request_rejected") {
		t.Fatalf("rejected 请求 retry 期望 409 privacy_request_rejected，实际 %d %s", recRej.Code, recRej.Body.String())
	}

	// 场景 5：on_hold 状态下用户通过真实 auth.Service.HandleCancelClosure 撤销
	uCan, jCan, rCan := id.NewV7(), id.NewV7(), id.NewV7()
	cleanupCase(uCan, nil, nil, nil)
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state, auth_epoch) VALUES ($1,'挂起撤销','closing',1)`, uCan)
	_, _ = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uCan, "can-"+strings.ReplaceAll(uCan.String(), "-", "")[20:]+"@linketic.test", "can-"+strings.ReplaceAll(uCan.String(), "-", "")[20:]+"@linketic.test")
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, user_id, kind, state, progress) VALUES ($1,$2,'privacy.close','failed',0)`, jCan, uCan)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at) VALUES ($1,$2,'close','on_hold',$3,now()-interval '1 day')`, rCan, uCan, jCan)
	rawTok, tokDig, _ := crypto.RandomToken(32)
	_, _ = pool.Exec(ctx, `INSERT INTO action_tokens (id, purpose, digest, user_id, expires_at) VALUES ($1,'closure_challenge',$2,$3,now()+interval '10 minutes')`, id.NewV7(), tokDig, uCan)

	canBody, _ := json.Marshal(map[string]string{"token": rawTok})
	canRec := httptest.NewRecorder()
	authSvc.HandleCancelClosure(canRec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/closure/cancel", strings.NewReader(string(canBody))))
	if canRec.Code != http.StatusOK {
		t.Fatalf("HandleCancelClosure 失败: %d %s", canRec.Code, canRec.Body.String())
	}
	var cuState, cprState, cjState string
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, uCan).Scan(&cuState)
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, rCan).Scan(&cprState)
	_ = pool.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jCan).Scan(&cjState)
	if cuState != "active" || cprState != "cancelled" || cjState != "cancelled" {
		t.Fatalf("on_hold 撤销后状态错误: user=%s pr=%s job=%s", cuState, cprState, cjState)
	}
	// 撤销后后台 complete/retry 均返 409 privacy_request_cancelled 且不关户
	recAfterCan := actPrivacy(rCan, "retry", "撤销后再试")
	if recAfterCan.Code != http.StatusConflict || !strings.Contains(recAfterCan.Body.String(), "privacy_request_cancelled") {
		t.Fatalf("撤销后 retry 期望 409 privacy_request_cancelled，实际 %d %s", recAfterCan.Code, recAfterCan.Body.String())
	}
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, uCan).Scan(&cuState)
	if cuState != "active" {
		t.Fatalf("撤销后用户必须保持 active，实际 %q", cuState)
	}
}
