package privacy_test

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/linketic/linketic/internal/edge"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/privacy"
)

func openTestDeps(t *testing.T) (*pgxpool.Pool, *goredis.Client, *crypto.Cipher) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过隐私关户集成测试：未设置 POSTGRES_DSN")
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
		key[i] = byte(i + 91)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	return pool, rdb, cip
}

func deliverAndCountClosedMails(t *testing.T, pool *pgxpool.Pool, cip *crypto.Cipher, userID uuid.UUID, recipient string) int {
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
	type row struct {
		id  uuid.UUID
		bk  string
		raw []byte
	}
	var list []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.id, &r.bk, &r.raw) == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	for _, r := range list {
		if err := mw.HandleOutbox(ctx, outbox.Record{ID: r.id, Topic: "mail.send", BusinessKey: r.bk, Payload: r.raw}); err != nil {
			t.Fatalf("投递 closed 邮件失败: %v", err)
		}
		_ = outbox.MarkFinished(ctx, pool, r.id)
	}
	var sentCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM mail_messages WHERE dedupe_key = $1 AND state = 'sent'`, "account_closed:"+userID.String()).Scan(&sentCount)
	if sentCount > 0 && recipient != "" {
		cli := &http.Client{Timeout: 5 * time.Second}
		resp, err := cli.Get("http://127.0.0.1:8025/api/v1/messages?limit=30")
		if err != nil {
			t.Fatalf("访问 Mailpit API 失败: %v", err)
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
			t.Fatalf("Mailpit 未收到 closed 邮件: recipient=%s", recipient)
		}
	}
	return sentCount
}

func TestFinalizeCloseRequest_FullLifecycleAndEdgeInvalidation(t *testing.T) {
	pool, rdb, cip := openTestDeps(t)
	ctx := context.Background()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	proPlanID := uuid.MustParse("00000000-0000-4000-8000-000000000053")

	// 确保存在平台短链域名
	var platDomID uuid.UUID
	shortHost := "s.gojet.test"
	if err := pool.QueryRow(ctx, `SELECT id FROM domains WHERE hostname = $1 AND workspace_id IS NULL LIMIT 1`, shortHost).Scan(&platDomID); err != nil {
		platDomID = id.NewV7()
		_, err = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, version) VALUES ($1,NULL,$2,'short','global','platform','active',1)`, platDomID, shortHost)
		if err != nil {
			t.Fatal(err)
		}
	}

	cleanupUser := func(uid uuid.UUID, wsIDs []uuid.UUID, resIDs []uuid.UUID, domIDs []uuid.UUID, email string) {
		t.Cleanup(func() {
			bg := context.Background()
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key = $1`, "account_closed:"+uid.String())
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE business_key = $1`, "account_closed:"+uid.String())
			_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE object_id = $1 OR workspace_id = ANY($2)`, uid, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM appeals WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE object_id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM reports WHERE resource_id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = ANY($1) OR entity_id = ANY($2)`, resIDs, domIDs)
			_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE resource_id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = ANY($1)`, resIDs)
			_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = ANY($1)`, domIDs)
			_, _ = pool.Exec(bg, `DELETE FROM invoices WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM entitlements WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM invitations WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM api_keys WHERE workspace_id = ANY($1) OR created_by = $2`, wsIDs, uid)
			_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = ANY($1)`, wsIDs)
			_, _ = pool.Exec(bg, `DELETE FROM sessions WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, uid)
			_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uid)
			if rdb != nil && email != "" {
				_ = rdb.FlushDB(bg).Err()
			}
		})
	}

	// 场景 1：到期关户 + 双并发执行 + 个人空间关停 + 团队空间保留 + 真实 edge.Service 热/冷缓存失效
	uID, coOwnerID, pWS, tWS := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	pRes, tRes, pDom := id.NewV7(), id.NewV7(), id.NewV7()
	reqID, jobID, pKey, sessID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(uID.String(), "-", "")[20:]
	email := "close-ok-" + sfx + "@linketic.test"
	pSlug := "cp-" + sfx
	tSlug := "ct-" + sfx
	cleanupUser(uID, []uuid.UUID{pWS, tWS}, []uuid.UUID{pRes, tRes}, []uuid.UUID{pDom}, email)
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, coOwnerID)
	})

	_, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state, auth_epoch) VALUES ($1,'关户用户','closing',1), ($2,'协作业主','active',1)`, uID, coOwnerID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, email, email)
	if err != nil {
		t.Fatal(err)
	}
	_, sessDig, _ := crypto.RandomToken(32)
	_, err = pool.Exec(ctx, `INSERT INTO sessions (id, user_id, digest, epoch, device_label, expires_at) VALUES ($1,$2,$3,1,'UA',now()+interval '1 hour')`, sessID, uID, sessDig)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'个人空间',$2,$3,$4,'global','active')`, pWS, "p-"+sfx, uID, freePlanID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'团队空间',$2,NULL,$3,'global','active')`, tWS, "t-"+sfx, freePlanID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner'), ($3,$2,'member'), ($3,$4,'owner')`, pWS, uID, tWS, coOwnerID)
	if err != nil {
		t.Fatal(err)
	}
	_, keyDig, _ := crypto.RandomToken(32)
	_, err = pool.Exec(ctx, `INSERT INTO api_keys (id, workspace_id, created_by, label, prefix, digest, scopes, expires_at) VALUES ($1,$2,$3,'k','lk_test_',$4,ARRAY['resources.read'],now()+interval '1 day')`, pKey, pWS, uID, keyDig)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, version) VALUES ($1,$2,$3,'short','global','cloudflare','active',1)`, pDom, pWS, "pd-"+sfx+".example.test")
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version) VALUES ($1,$2,$3,'url','个人短链','https://example.com/personal','active','approved',1,1)`, pRes, pWS, uID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version) VALUES ($1,$2,$3,'url','团队短链','https://example.com/team','active','approved',1,1)`, tRes, tWS, coOwnerID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status) VALUES ($1,$2,$3,$4,$5,'primary'), ($6,$7,$8,$4,$9,'primary')`, id.NewV7(), pWS, pRes, platDomID, pSlug, id.NewV7(), tWS, tRes, tSlug)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO jobs (id, user_id, kind, state, progress) VALUES ($1,$2,'privacy.close','queued',0)`, jobID, uID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at) VALUES ($1,$2,'close','pending',$3,now()-interval '5 minutes')`, reqID, uID, jobID)
	if err != nil {
		t.Fatal(err)
	}

	// 关户前：预热真实 edge.Service（写入 L1 + L2 缓存）
	edgeCfg := config.Config{AppEnv: "test", Region: "global", ShortHost: shortHost}
	hotEdge := edge.NewService(pool, rdb, edgeCfg, nil)
	hotEdge.Cipher = cip
	hotRouter := edge.NewRouter(hotEdge, nil)

	hitEdge := func(h http.Handler, slug string) int {
		req := httptest.NewRequest(http.MethodGet, "http://"+shortHost+"/"+slug, nil)
		req.Host = shortHost
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := hitEdge(hotRouter, pSlug); code != http.StatusFound {
		t.Fatalf("关户前个人短链期望 302，实际 %d", code)
	}
	if code := hitEdge(hotRouter, tSlug); code != http.StatusFound {
		t.Fatalf("关户前团队短链期望 302，实际 %d", code)
	}

	// 双并发执行 FinalizeCloseRequest
	var wg sync.WaitGroup
	results := make([]privacy.CloseResult, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = privacy.FinalizeCloseRequest(ctx, pool, rdb, cip, privacy.CloseOptions{
				RequestID:  reqID,
				RequireDue: true,
				ActorKind:  "system",
				ActionURL:  "http://127.0.0.1:4321/contact",
			})
		}(i)
	}
	wg.Wait()
	completedHits := 0
	for i := 0; i < 2; i++ {
		if errs[i] != nil {
			t.Fatalf("并发 FinalizeCloseRequest[%d] 失败: %v", i, errs[i])
		}
		if results[i].Completed {
			completedHits++
		}
	}
	if completedHits != 1 {
		t.Fatalf("双并发执行期望精确 1 次完成，实际 %d (results=%+v)", completedHits, results)
	}

	// 核验：用户 closed、个人空间 closed、团队空间 active、资源/域名未物理删除、会话与 API Key 吊销
	var uState, pWSState, tWSState, prState, jState string
	var pResExists, domExists bool
	var liveSessions, liveKeys int
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, uID).Scan(&uState)
	_ = pool.QueryRow(ctx, `SELECT state FROM workspaces WHERE id=$1`, pWS).Scan(&pWSState)
	_ = pool.QueryRow(ctx, `SELECT state FROM workspaces WHERE id=$1`, tWS).Scan(&tWSState)
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, reqID).Scan(&prState)
	_ = pool.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jobID).Scan(&jState)
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM resources WHERE id=$1 AND deleted_at IS NULL)`, pRes).Scan(&pResExists)
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM domains WHERE id=$1)`, pDom).Scan(&domExists)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM sessions WHERE user_id=$1 AND revoked_at IS NULL`, uID).Scan(&liveSessions)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM api_keys WHERE id=$1 AND revoked_at IS NULL`, pKey).Scan(&liveKeys)
	if uState != "closed" || pWSState != "closed" || tWSState != "active" || prState != "completed" || jState != "succeeded" || !pResExists || !domExists || liveSessions != 0 || liveKeys != 0 {
		t.Fatalf("关户后状态不符合不变量: u=%s pWS=%s tWS=%s pr=%s job=%s res=%v dom=%v sess=%d key=%d",
			uState, pWSState, tWSState, prState, jState, pResExists, domExists, liveSessions, liveKeys)
	}

	// 验证 Mailpit 仅投递 1 封 closed 邮件
	if cnt := deliverAndCountClosedMails(t, pool, cip, uID, email); cnt != 1 {
		t.Fatalf("期望仅投递 1 封 closed 邮件，实际 %d", cnt)
	}

	// 关户后：同步热缓存 edge.Service 并核验个人短链拒发、团队短链正常
	if err := hotEdge.SyncChanges(ctx); err != nil {
		t.Fatalf("hotEdge.SyncChanges 失败: %v", err)
	}
	if code := hitEdge(hotRouter, pSlug); code == http.StatusFound {
		t.Fatalf("关户后热缓存 edge.Service 绝不能再 302 放行个人短链，实际 %d", code)
	}
	if code := hitEdge(hotRouter, tSlug); code != http.StatusFound {
		t.Fatalf("关户后热缓存 edge.Service 团队短链应保持 302，实际 %d", code)
	}

	// 全新冷启动 edge.Service 同样拒发个人短链、正常服务团队短链
	coldEdge := edge.NewService(pool, rdb, edgeCfg, nil)
	coldEdge.Cipher = cip
	coldRouter := edge.NewRouter(coldEdge, nil)
	if code := hitEdge(coldRouter, pSlug); code == http.StatusFound {
		t.Fatalf("关户后冷启动 edge.Service 绝不能再 302 放行个人短链，实际 %d", code)
	}
	if code := hitEdge(coldRouter, tSlug); code != http.StatusFound {
		t.Fatalf("关户后冷启动 edge.Service 团队短链应保持 302，实际 %d", code)
	}

	// 场景 2：已撤销关户（users.state='active'）-> privacy_requests 置 cancelled，0 封邮件
	uCancel, rCancel := id.NewV7(), id.NewV7()
	cleanupUser(uCancel, nil, nil, nil, "")
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'已撤销','active')`, uCancel)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, due_at) VALUES ($1,$2,'close','pending',now()-interval '1 minute')`, rCancel, uCancel)
	resCancel, err := privacy.FinalizeCloseRequest(ctx, pool, rdb, cip, privacy.CloseOptions{RequestID: rCancel, RequireDue: true, ActorKind: "system", ActionURL: "http://127.0.0.1:4321/contact"})
	if err != nil || !resCancel.Cancelled || resCancel.Completed {
		t.Fatalf("已撤销场景期望 Cancelled=true: res=%+v err=%v", resCancel, err)
	}
	var cState string
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, rCancel).Scan(&cState)
	if cState != "cancelled" {
		t.Fatalf("已撤销请求期望 cancelled，实际 %q", cState)
	}

	// 场景 3：有效订阅阻断 -> on_hold、不关户、0 封邮件
	uSub, wsSub, subID, rSub, jSub := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	cleanupUser(uSub, []uuid.UUID{wsSub}, nil, nil, "")
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'订阅阻断','closing')`, uSub)
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'订阅个人',$2,$3,$4,'global','active')`, wsSub, "ps-"+strings.ReplaceAll(wsSub.String(), "-", "")[20:], uSub, proPlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsSub, uSub)
	_, _ = pool.Exec(ctx, `INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end) VALUES ($1,$2,$3,'stripe',$4,'cus_b','active','recurring',now()-interval '1 day',now()+interval '20 days')`, subID, wsSub, proPlanID, "sub_blk_"+strings.ReplaceAll(subID.String(), "-", "")[20:])
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, user_id, kind, state, progress) VALUES ($1,$2,'privacy.close','queued',0)`, jSub, uSub)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, job_id, due_at) VALUES ($1,$2,'close','pending',$3,now()-interval '1 minute')`, rSub, uSub, jSub)
	resSub, err := privacy.FinalizeCloseRequest(ctx, pool, rdb, cip, privacy.CloseOptions{RequestID: rSub, RequireDue: true, ActorKind: "system", ActionURL: "http://127.0.0.1:4321/contact"})
	if err != nil || !resSub.Blocked || len(resSub.Blockers) == 0 {
		t.Fatalf("有效订阅必须阻断关户: res=%+v err=%v", resSub, err)
	}
	var subUState, subPRState, subJState string
	_ = pool.QueryRow(ctx, `SELECT state FROM users WHERE id=$1`, uSub).Scan(&subUState)
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, rSub).Scan(&subPRState)
	_ = pool.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jSub).Scan(&subJState)
	if subUState != "closing" || subPRState != "on_hold" || subJState != "failed" {
		t.Fatalf("订阅阻断后状态错误: u=%s pr=%s job=%s", subUState, subPRState, subJState)
	}
	if cnt := deliverAndCountClosedMails(t, pool, cip, uSub, ""); cnt != 0 {
		t.Fatalf("订阅阻断不应发送 closed 邮件，实际 %d", cnt)
	}

	// 场景 4：活跃团队 Owner 阻断 -> on_hold、0 封邮件
	uOwn, wsTeam, rOwn := id.NewV7(), id.NewV7(), id.NewV7()
	cleanupUser(uOwn, []uuid.UUID{wsTeam}, nil, nil, "")
	_, _ = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'团队业主','closing')`, uOwn)
	_, _ = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'业主团队',$2,NULL,$3,'global','active')`, wsTeam, "ot-"+strings.ReplaceAll(wsTeam.String(), "-", "")[20:], freePlanID)
	_, _ = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsTeam, uOwn)
	_, _ = pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state, due_at) VALUES ($1,$2,'close','pending',now()-interval '1 minute')`, rOwn, uOwn)
	resOwn, err := privacy.FinalizeCloseRequest(ctx, pool, rdb, cip, privacy.CloseOptions{RequestID: rOwn, RequireDue: true, ActorKind: "system", ActionURL: "http://127.0.0.1:4321/contact"})
	if err != nil || !resOwn.Blocked || len(resOwn.Blockers) == 0 {
		t.Fatalf("活跃团队 Owner 必须阻断关户: res=%+v err=%v", resOwn, err)
	}
	var ownPRState string
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, rOwn).Scan(&ownPRState)
	if ownPRState != "on_hold" {
		t.Fatalf("团队 Owner 阻断后期望 on_hold，实际 %q", ownPRState)
	}

	// 重复调用 ErrNotFound 检查
	if _, err := privacy.FinalizeCloseRequest(ctx, pool, rdb, cip, privacy.CloseOptions{RequestID: id.NewV7()}); !errors.Is(err, privacy.ErrCloseRequestNotFound) {
		t.Fatalf("不存在请求期望 ErrCloseRequestNotFound，实际 %v", err)
	}
}
