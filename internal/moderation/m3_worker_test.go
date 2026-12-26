package moderation

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	goredis "github.com/redis/go-redis/v9"

	domainadapter "github.com/linketic/linketic/internal/adapter/domain"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func openWorkerTestDeps(t *testing.T) (*pgxpool.Pool, *goredis.Client, uuid.UUID, uuid.UUID) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 Worker 集成测试：未设置 POSTGRES_DSN（请指向 linketic_test 库）")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：集成测试仅允许使用 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("连接测试库失败: %v", err)
	}
	t.Cleanup(pool.Close)

	var rdb *goredis.Client
	if rurl := strings.TrimSpace(os.Getenv("REDIS_URL")); rurl != "" {
		opt, err := goredis.ParseURL(rurl)
		if err == nil {
			rdb = goredis.NewClient(opt)
			t.Cleanup(func() { _ = rdb.Close() })
		}
	}

	var planID uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM plan_versions ORDER BY revision ASC LIMIT 1`).Scan(&planID); err != nil {
		t.Fatalf("未找到 plan_versions: %v", err)
	}
	userID := id.NewV7()
	wsID := id.NewV7()
	rawUID := strings.ReplaceAll(userID.String(), "-", "")
	sfx := rawUID[len(rawUID)-10:]
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'ModTest', 'active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state)
		VALUES ($1, 'ModTestWS', $2, $3, $4, 'global', 'active')
	`, wsID, "mod-ws-"+sfx, userID, planID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM access_grants WHERE resource_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM addresses WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN (SELECT id FROM resources WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id IN (SELECT id FROM domains WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domain_checks WHERE domain_id IN (SELECT id FROM domains WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
	})
	return pool, rdb, userID, wsID
}

func TestBatchWorkerPauseResumeDelete(t *testing.T) {
	pool, rdb, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()
	bw := &BatchWorker{Pool: pool, Redis: rdb}

	r1, r2, r3 := id.NewV7(), id.NewV7(), id.NewV7()
	// r1: approved active; r2: pending draft (resume 不得激活); r3: approved paused
	_, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review) VALUES
		($1, $4, $5, 'url', 'R1', 'https://example.org/1', 'active', 'approved'),
		($2, $4, $5, 'url', 'R2', 'https://example.org/2', 'draft', 'pending'),
		($3, $4, $5, 'url', 'R3', 'https://example.org/3', 'paused', 'approved')
	`, r1, r2, r3, wsID, userID)
	if err != nil {
		t.Fatal(err)
	}

	// 批量暂停
	jPause := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'resources.batch', 'queued')`, jPause, wsID, userID)
	payload, _ := json.Marshal(BatchPayload{
		JobID: jPause.String(), WorkspaceID: wsID.String(), ActorID: userID.String(),
		Action: "pause", ResourceIDs: []string{r1.String(), r2.String(), r3.String()}, RequestID: "req-batch-1",
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "resources.batch", BusinessKey: "batch:" + jPause.String(), Payload: payload}); err != nil {
		t.Fatal(err)
	}
	var jState, resultKey string
	var progress int
	_ = pool.QueryRow(ctx, `SELECT state, progress, result_key FROM jobs WHERE id = $1`, jPause).Scan(&jState, &progress, &resultKey)
	if jState != "succeeded" || progress != 100 || !strings.Contains(resultKey, `"succeeded":2`) || !strings.Contains(resultKey, `"skipped":1`) {
		t.Fatalf("批量暂停结果不符: state=%s progress=%d result=%s", jState, progress, resultKey)
	}

	// 批量恢复（r2 未审必须跳过！）
	jRes := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'resources.batch', 'queued')`, jRes, wsID, userID)
	payload2, _ := json.Marshal(BatchPayload{
		JobID: jRes.String(), WorkspaceID: wsID.String(), ActorID: userID.String(),
		Action: "resume", ResourceIDs: []string{r1.String(), r2.String(), r3.String()}, RequestID: "req-batch-2",
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "resources.batch", BusinessKey: "batch:" + jRes.String(), Payload: payload2}); err != nil {
		t.Fatal(err)
	}
	var r2State string
	_ = pool.QueryRow(ctx, `SELECT state FROM resources WHERE id = $1`, r2).Scan(&r2State)
	if r2State == "active" {
		t.Fatal("未审核资源绝不能被批量恢复激活")
	}

	// 批量删除
	jDel := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'resources.batch', 'queued')`, jDel, wsID, userID)
	payload3, _ := json.Marshal(BatchPayload{
		JobID: jDel.String(), WorkspaceID: wsID.String(), ActorID: userID.String(),
		Action: "delete", ResourceIDs: []string{r1.String(), r3.String()}, RequestID: "req-batch-3",
	})
	if err := bw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "resources.batch", BusinessKey: "batch:" + jDel.String(), Payload: payload3}); err != nil {
		t.Fatal(err)
	}
	var delCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM resources WHERE id IN ($1, $2) AND state = 'deleted' AND deleted_at IS NOT NULL`, r1, r3).Scan(&delCount)
	if delCount != 2 {
		t.Fatalf("期望 2 条被软删除，实际 %d", delCount)
	}
}

func TestDomainWorkerVerifyRetryAndDetach(t *testing.T) {
	pool, rdb, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()
	provider, err := domainadapter.NewFixtureProvider("test")
	if err != nil {
		t.Fatal(err)
	}
	dw := &DomainWorker{Pool: pool, Redis: rdb, Provider: provider}

	domID := id.NewV7()
	rawDom := strings.ReplaceAll(domID.String(), "-", "")
	host := fmt.Sprintf("retry-%s.brand.test", rawDom[len(rawDom)-10:])
	_, err = pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, ownership_record)
		VALUES ($1, $2, $3, 'short', 'global', 'cloudflare', 'pending', 'lk-txt-token')
	`, domID, wsID, host)
	if err != nil {
		t.Fatal(err)
	}

	vp, _ := json.Marshal(DomainVerifyPayload{
		DomainID: domID.String(), WorkspaceID: wsID.String(), Hostname: host,
		OwnershipRecord: "lk-txt-token", TargetCNAME: "cname.edge.test", ActorID: userID.String(),
	})

	// 第 1 次检查：retry.* 应失败 (issuing_timeout)
	if err := dw.HandleVerify(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.verify", BusinessKey: "dv:1:" + domID.String(), Payload: vp}); err != nil {
		t.Fatal(err)
	}
	var state1 string
	_ = pool.QueryRow(ctx, `SELECT state FROM domains WHERE id = $1`, domID).Scan(&state1)
	if state1 != "failed" {
		t.Fatalf("retry.* 首次验证期望 failed，实际 %s", state1)
	}

	// 第 2 次复查：retry.* 应通过 (active)
	if err := dw.HandleVerify(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.verify", BusinessKey: "dv:2:" + domID.String(), Payload: vp}); err != nil {
		t.Fatal(err)
	}
	var state2 string
	var ver2 int64
	_ = pool.QueryRow(ctx, `SELECT state, version FROM domains WHERE id = $1`, domID).Scan(&state2, &ver2)
	if state2 != "active" || ver2 < 3 {
		t.Fatalf("retry.* 二次复查期望 active 且 version>=3，实际 state=%s ver=%d", state2, ver2)
	}

	// 创建关联地址与授权，再执行 detach
	resID := id.NewV7()
	_, err = pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
		VALUES ($1, $2, $3, 'url', 'DomRes', 'https://example.org/dom', 'active', 'approved')
	`, resID, wsID, userID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
		VALUES ($1, $2, $3, $4, 'domslug', 'primary')
	`, id.NewV7(), wsID, resID, domID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO access_grants (id, resource_id, policy_version, digest, purpose, expires_at)
		VALUES ($1, $2, 1, $3, 'unlock', now() + interval '30 minutes')
	`, id.NewV7(), resID, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}

	jDet := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'domain.detach', 'queued')`, jDet, wsID, userID)
	dp, _ := json.Marshal(DomainDetachPayload{
		JobID: jDet.String(), DomainID: domID.String(), WorkspaceID: wsID.String(),
		ActorID: userID.String(), RequestID: "req-detach-1",
	})
	if err := dw.HandleDetach(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.detach", BusinessKey: "dd:" + jDet.String(), Payload: dp}); err != nil {
		t.Fatal(err)
	}

	var domState, addrStatus, jobState string
	var domVer int64
	var activeGrants int
	_ = pool.QueryRow(ctx, `SELECT state, version FROM domains WHERE id = $1`, domID).Scan(&domState, &domVer)
	_ = pool.QueryRow(ctx, `SELECT status FROM addresses WHERE domain_id = $1 AND slug = 'domslug'`, domID).Scan(&addrStatus)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM access_grants WHERE resource_id = $1 AND revoked_at IS NULL`, resID).Scan(&activeGrants)
	_ = pool.QueryRow(ctx, `SELECT state FROM jobs WHERE id = $1`, jDet).Scan(&jobState)

	if domState != "released" || domVer <= ver2 || addrStatus != "tombstone" || activeGrants != 0 || jobState != "succeeded" {
		t.Fatalf("解绑断言失败: domState=%s domVer=%d(prev %d) addr=%s activeGrants=%d job=%s",
			domState, domVer, ver2, addrStatus, activeGrants, jobState)
	}
}

type staticDomainProvider struct {
	res domainadapter.VerifyResult
}

func (p staticDomainProvider) Mode() string { return "cloudflare" }

func (p staticDomainProvider) VerifyAndIssue(_ context.Context, _ domainadapter.VerifyRequest) (domainadapter.VerifyResult, error) {
	return p.res, nil
}

func (p staticDomainProvider) Detach(_ context.Context, _ domainadapter.DetachRequest) (domainadapter.DetachResult, error) {
	return domainadapter.DetachResult{Released: true}, nil
}

func TestDomainWorkerIssuingStatePreserved(t *testing.T) {
	pool, rdb, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()
	dw := &DomainWorker{
		Pool:  pool,
		Redis: rdb,
		Provider: staticDomainProvider{
			res: domainadapter.VerifyResult{
				State:       "issuing",
				ReasonCode:  "ssl_issuing",
				Message:     "域名已登记，等待 TLS 证书签发完成",
				OwnershipOK: true,
				RoutingOK:   true,
				DCVOK:       false,
				ProviderRef: "cf-issuing-1",
				Retryable:   true,
			},
		},
	}

	domID := id.NewV7()
	rawDom := strings.ReplaceAll(domID.String(), "-", "")
	host := fmt.Sprintf("iss-%s.brand.test", rawDom[len(rawDom)-10:])
	_, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, ownership_record)
		VALUES ($1, $2, $3, 'short', 'global', 'cloudflare', 'pending', 'lk-txt-token')
	`, domID, wsID, host)
	if err != nil {
		t.Fatal(err)
	}

	vp, _ := json.Marshal(DomainVerifyPayload{
		DomainID: domID.String(), WorkspaceID: wsID.String(), Hostname: host,
		OwnershipRecord: "lk-txt-token", TargetCNAME: "edge.linketic.com", ActorID: userID.String(),
	})
	if err := dw.HandleVerify(ctx, outbox.Record{ID: id.NewV7(), Topic: "domain.verify", BusinessKey: "dv:iss:" + domID.String(), Payload: vp}); err != nil {
		t.Fatal(err)
	}

	var state, provRef string
	_ = pool.QueryRow(ctx, `SELECT state, COALESCE(provider_ref, '') FROM domains WHERE id = $1`, domID).Scan(&state, &provRef)
	if state != "issuing" || provRef != "cf-issuing-1" {
		t.Fatalf("期望 issuing 与 provider_ref=cf-issuing-1，实际 state=%s ref=%s", state, provRef)
	}
	var chkResult string
	var chkDetails []byte
	if err := pool.QueryRow(ctx, `
		SELECT result, details FROM domain_checks WHERE domain_id = $1 AND kind = 'verify' ORDER BY checked_at DESC, id DESC LIMIT 1
	`, domID).Scan(&chkResult, &chkDetails); err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(chkDetails, &parsed); err != nil {
		t.Fatalf("domain_checks details 不是合法 JSON: %v", err)
	}
	if chkResult != "issuing" || parsed["ownership_ok"] != true || parsed["routing_ok"] != true || parsed["dcv_ok"] != false || parsed["reason"] != "域名已登记，等待 TLS 证书签发完成" {
		t.Fatalf("domain_checks 记录不符: result=%s details=%s", chkResult, string(chkDetails))
	}
}
