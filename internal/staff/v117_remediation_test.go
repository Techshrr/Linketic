package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	goredis "github.com/redis/go-redis/v9"

	"github.com/linketic/linketic/internal/domains"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/resources"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/workspaces"
)

func TestP0_4_VerifyEmailAndWorkspaceListFallback(t *testing.T) {
	svc, pool := openStaffV8TestSvc(t)
	svc.Config.Region = "global"
	ctx := context.Background()

	superID := id.NewV7()
	uPending := id.NewV7()
	uLegacy := id.NewV7()
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2, $3)`, superID, uPending, uLegacy)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE user_id IN ($1, $2)`, uPending, uLegacy)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE personal_for IN ($1, $2)`, uPending, uLegacy)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id IN ($1, $2)`, uPending, uLegacy)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1, $2)`, uPending, uLegacy)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1, $2, 'super_admin', true)`, superID, "p04-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '待验证用户', 'pending'), ($2, '历史漏空间用户', 'active')`, uPending, uLegacy); err != nil {
		t.Fatal(err)
	}
	pendingEmail := "alice-p04-" + sfx + "@gmail.com"
	legacyEmail := "bob-p04-" + sfx + "@gmail.com"
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
		VALUES ($1, $2, $3, $3, NULL, false), ($4, $5, $6, $6, now(), true)
	`, id.NewV7(), uPending, pendingEmail, id.NewV7(), uLegacy, legacyEmail); err != nil {
		t.Fatal(err)
	}

	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "p04-super-" + sfx}

	// 1. P2-7 同步验证：pending（is_primary=false）用户在 /api/v1/staff/users 列表中也能正确显示脱敏邮箱，绝非 ***
	recList := httptest.NewRecorder()
	svc.HandleListUsers(recList, reqWithStaff(http.MethodGet, "/api/v1/staff/users?limit=100", nil, pSuper, nil))
	if recList.Code != http.StatusOK {
		t.Fatalf("HandleListUsers 失败: %d %s", recList.Code, recList.Body.String())
	}
	var listResp struct {
		Items []StaffRow `json:"items"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	var foundPending, foundLegacy bool
	for _, item := range listResp.Items {
		if item.ID == uPending.String() {
			foundPending = true
			if item.Facts["email_masked"] != "a***@gmail.com" || item.Facts["email"] != pendingEmail {
				t.Fatalf("pending 用户列表邮箱脱敏错误，期望 a***@gmail.com，实际=%+v", item.Facts)
			}
		}
		if item.ID == uLegacy.String() {
			foundLegacy = true
			if item.Facts["email_masked"] != "b***@gmail.com" || item.Facts["email"] != legacyEmail {
				t.Fatalf("active 用户列表邮箱脱敏错误，期望 b***@gmail.com，实际=%+v", item.Facts)
			}
		}
	}
	if !foundPending || !foundLegacy {
		t.Fatalf("用户列表未命中测试用户: pending=%v legacy=%v", foundPending, foundLegacy)
	}

	// 2. P0-4：超管人工 verify_email 在同一事务内自动创建个人工作空间与 owner 成员
	recVer := httptest.NewRecorder()
	svc.HandleActUser(recVer, reqWithStaff(http.MethodPost, "/api/v1/staff/users/"+uPending.String()+"/actions", map[string]any{
		"action": "verify_email",
		"reason": "手工核验测试",
	}, pSuper, map[string]string{"id": uPending.String()}))
	if recVer.Code != http.StatusOK {
		t.Fatalf("verify_email 失败: %d %s", recVer.Code, recVer.Body.String())
	}

	var wsID, planID uuid.UUID
	var wsName, wsSlug, wsRegion, wsState, role string
	if err := pool.QueryRow(ctx, `
		SELECT w.id, w.name, w.slug, w.plan_id, w.region, w.state, m.role
		FROM workspaces w JOIN members m ON m.workspace_id = w.id AND m.user_id = $1
		WHERE w.personal_for = $1
	`, uPending).Scan(&wsID, &wsName, &wsSlug, &planID, &wsRegion, &wsState, &role); err != nil {
		t.Fatalf("verify_email 未自动创建默认个人工作空间: %v", err)
	}
	if wsName != "个人空间" || !strings.HasPrefix(wsSlug, "p-") || planID.String() != workspaces.FreePlanID || wsRegion != "global" || wsState != "active" || role != "owner" {
		t.Fatalf("默认个人空间字段不符合规范: name=%q slug=%q plan=%s region=%q state=%q role=%q", wsName, wsSlug, planID, wsRegion, wsState, role)
	}

	// 二次 verify_email 幂等不报错且不重复创建
	recVer2 := httptest.NewRecorder()
	svc.HandleActUser(recVer2, reqWithStaff(http.MethodPost, "/api/v1/staff/users/"+uPending.String()+"/actions", map[string]any{
		"action": "verify_email",
		"reason": "幂等复验",
	}, pSuper, map[string]string{"id": uPending.String()}))
	if recVer2.Code != http.StatusOK {
		t.Fatalf("重复 verify_email 应幂等成功: %d %s", recVer2.Code, recVer2.Body.String())
	}

	// 3. 历史缺失个人空间的 active 用户访问 GET /api/v1/workspaces 自动安全兜底创建
	wsSvc := workspaces.NewService(pool, "global")
	recWSList := httptest.NewRecorder()
	wsSvc.HandleList(recWSList, reqWithUser(http.MethodGet, "/api/v1/workspaces", nil, httpapi.AuthPrincipal{
		UserID: uLegacy,
		Email:  legacyEmail,
		State:  "active",
	}, "", nil, nil))
	if recWSList.Code != http.StatusOK {
		t.Fatalf("workspaces.HandleList 失败: %d %s", recWSList.Code, recWSList.Body.String())
	}
	var wsResp struct {
		Items []workspaces.WorkspaceDTO `json:"items"`
	}
	if err := json.Unmarshal(recWSList.Body.Bytes(), &wsResp); err != nil {
		t.Fatal(err)
	}
	if len(wsResp.Items) != 1 || wsResp.Items[0].Name != "个人空间" || wsResp.Items[0].Role != "owner" {
		t.Fatalf("历史缺失个人空间的用户应自动兜底返回默认个人空间，实际=%+v", wsResp.Items)
	}
}

func TestP1_6_ApproveDraftActivatesAndPausedStaysPausedAT034(t *testing.T) {
	svc, pool := openStaffV8TestSvc(t)
	ctx := context.Background()

	revID := id.NewV7()
	rev2ID := id.NewV7()
	uID := id.NewV7()
	wsID := id.NewV7()
	resDraftAct := id.NewV7()
	resPausedAct := id.NewV7()
	resDraftRep := id.NewV7()
	resPausedRep := id.NewV7()
	resDraftApp := id.NewV7()
	resPausedApp := id.NewV7()
	repDraft := id.NewV7()
	repPaused := id.NewV7()
	actDraft := id.NewV7()
	actPaused := id.NewV7()
	appDraft := id.NewV7()
	appPaused := id.NewV7()
	freePlanID := uuid.MustParse(workspaces.FreePlanID)
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[22:]

	t.Cleanup(func() {
		bg := context.Background()
		resIDs := []uuid.UUID{resDraftAct, resPausedAct, resDraftRep, resPausedRep, resDraftApp, resPausedApp}
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM appeals WHERE id IN ($1, $2)`, appDraft, appPaused)
		_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE report_id IN ($1, $2) OR id IN ($3, $4)`, repDraft, repPaused, actDraft, actPaused)
		_, _ = pool.Exec(bg, `DELETE FROM reports WHERE id IN ($1, $2)`, repDraft, repPaused)
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = ANY($1)`, resIDs)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = ANY($1)`, resIDs)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2)`, revID, rev2ID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1, $2)`, revID, rev2ID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1, $2, 'review', true), ($3, $4, 'review', true)`, revID, "p16-rev1-"+sfx, rev2ID, "p16-rev2-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '资源主人', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, 'P16空间', $2, $3, 'global')`, wsID, "ws-p16-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}

	insertRes := func(rid uuid.UUID, st, rev string) {
		if _, err := pool.Exec(ctx, `
			INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review)
			VALUES ($1, $2, $3, 'url', 'P16Link', 'https://example.org', $4, $5)
		`, rid, wsID, uID, st, rev); err != nil {
			t.Fatal(err)
		}
	}
	insertRes(resDraftAct, "draft", "pending")
	insertRes(resPausedAct, "paused", "blocked")
	insertRes(resDraftRep, "draft", "pending")
	insertRes(resPausedRep, "paused", "blocked")
	insertRes(resDraftApp, "draft", "blocked")
	insertRes(resPausedApp, "paused", "blocked")

	pRev := StaffPrincipal{StaffID: revID, Role: "review", Subject: "p16-rev1-" + sfx}
	pRev2 := StaffPrincipal{StaffID: rev2ID, Role: "review", Subject: "p16-rev2-" + sfx}

	assertResourceEdge := func(label string, rid uuid.UUID, wantState, wantReview, wantEffect string) {
		t.Helper()
		var gotState, gotReview, gotEffect string
		if err := pool.QueryRow(ctx, `SELECT state, review FROM resources WHERE id = $1`, rid).Scan(&gotState, &gotReview); err != nil {
			t.Fatalf("%s 查询资源失败: %v", label, err)
		}
		if err := pool.QueryRow(ctx, `SELECT effect FROM edge_changes WHERE entity = 'resource' AND entity_id = $1 ORDER BY version DESC LIMIT 1`, rid).Scan(&gotEffect); err != nil {
			t.Fatalf("%s 查询 edge_changes 失败: %v", label, err)
		}
		if gotState != wantState || gotReview != wantReview || gotEffect != wantEffect {
			t.Fatalf("%s 状态/推送不符: got=(state=%s, review=%s, effect=%s) want=(%s, %s, %s)", label, gotState, gotReview, gotEffect, wantState, wantReview, wantEffect)
		}
	}

	// 1. HandleActResource: draft -> active+upsert; paused -> 保持 paused+invalidate (AT-034)
	rec1 := httptest.NewRecorder()
	svc.HandleActResource(rec1, reqWithStaff(http.MethodPost, "/api/v1/staff/resources/"+resDraftAct.String()+"/actions", map[string]any{"action": "approve", "reason": "通过草稿上线"}, pRev, map[string]string{"id": resDraftAct.String()}))
	if rec1.Code != http.StatusOK {
		t.Fatalf("HandleActResource(draft) 失败: %d %s", rec1.Code, rec1.Body.String())
	}
	assertResourceEdge("HandleActResource(draft)", resDraftAct, "active", "approved", "upsert")

	// 非超管对 blocked 资源无 review_of 直接 approve 必须被 409 拦截；关联他人 suspend 动作后复核通过并保持 paused+invalidate
	rec2NoRev := httptest.NewRecorder()
	svc.HandleActResource(rec2NoRev, reqWithStaff(http.MethodPost, "/api/v1/staff/resources/"+resPausedAct.String()+"/actions", map[string]any{"action": "approve", "reason": "AT-034无复核"}, pRev, map[string]string{"id": resPausedAct.String()}))
	if rec2NoRev.Code != http.StatusConflict {
		t.Fatalf("HandleActResource(paused) 无 review_of 应返 409，实际 %d %s", rec2NoRev.Code, rec2NoRev.Body.String())
	}
	resPausedActSusID := id.NewV7()
	if _, err := pool.Exec(ctx, `INSERT INTO moderation_actions (id, object_kind, object_id, action, reason, agent_id) VALUES ($1,'resource',$2,'suspend','初审冻结',$3)`,
		resPausedActSusID, resPausedAct, rev2ID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM moderation_actions WHERE id = $1`, resPausedActSusID)
	})
	rec2 := httptest.NewRecorder()
	svc.HandleActResource(rec2, reqWithStaff(http.MethodPost, "/api/v1/staff/resources/"+resPausedAct.String()+"/actions", map[string]any{"action": "approve", "reason": "AT-034恢复", "review_of": resPausedActSusID.String()}, pRev, map[string]string{"id": resPausedAct.String()}))
	if rec2.Code != http.StatusOK {
		t.Fatalf("HandleActResource(paused) 失败: %d %s", rec2.Code, rec2.Body.String())
	}
	assertResourceEdge("HandleActResource(paused AT-034)", resPausedAct, "paused", "approved", "invalidate")

	// 2. HandleDecideReport: draft -> active+upsert; paused -> 保持 paused+invalidate
	if _, err := pool.Exec(ctx, `INSERT INTO reports (id, resource_id, url_cipher, category, body_cipher, receipt_digest, state) VALUES ($1,$2,$3,'spam',$4,$5,'received'), ($6,$7,$3,'spam',$4,$8,'received')`,
		repDraft, resDraftRep, []byte("u"), []byte("b"), []byte("p16-rep-d-"+sfx), repPaused, resPausedRep, []byte("p16-rep-p-"+sfx)); err != nil {
		t.Fatal(err)
	}
	recRepD := httptest.NewRecorder()
	svc.HandleDecideReport(recRepD, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repDraft.String()+"/decisions", map[string]any{"action": "approve", "reason": "举报核实正常"}, pRev, map[string]string{"id": repDraft.String()}))
	if recRepD.Code != http.StatusOK {
		t.Fatalf("HandleDecideReport(draft) 失败: %d %s", recRepD.Code, recRepD.Body.String())
	}
	assertResourceEdge("HandleDecideReport(draft)", resDraftRep, "active", "approved", "upsert")

	origSusActID := id.NewV7()
	otherRevID := id.NewV7()
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'review', true, '初审员工')`, otherRevID, "p16-rev3-"+sfx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE id = $1`, origSusActID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, otherRevID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO moderation_actions (id, report_id, object_kind, object_id, action, reason, agent_id) VALUES ($1,$2,'resource',$3,'suspend','初审冻结',$4)`,
		origSusActID, repPaused, resPausedRep, otherRevID); err != nil {
		t.Fatal(err)
	}
	recRepPNoRev := httptest.NewRecorder()
	svc.HandleDecideReport(recRepPNoRev, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repPaused.String()+"/decisions", map[string]any{"action": "restore", "reason": "缺少复核引用"}, pRev, map[string]string{"id": repPaused.String()}))
	if recRepPNoRev.Code != http.StatusConflict {
		t.Fatalf("非超管无 review_of 恢复应返 409，实际 %d %s", recRepPNoRev.Code, recRepPNoRev.Body.String())
	}
	recRepP := httptest.NewRecorder()
	svc.HandleDecideReport(recRepP, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repPaused.String()+"/decisions", map[string]any{"action": "restore", "reason": "举报解除封禁", "review_of": origSusActID.String()}, pRev, map[string]string{"id": repPaused.String()}))
	if recRepP.Code != http.StatusOK {
		t.Fatalf("HandleDecideReport(paused) 失败: %d %s", recRepP.Code, recRepP.Body.String())
	}
	assertResourceEdge("HandleDecideReport(paused AT-034)", resPausedRep, "paused", "approved", "invalidate")

	// 3. HandleDecideAppeal: draft -> active+upsert; paused -> 保持 paused+invalidate
	if _, err := pool.Exec(ctx, `INSERT INTO moderation_actions (id, object_kind, object_id, action, reason, agent_id) VALUES ($1,'resource',$2,'suspend','原处置',$3), ($4,'resource',$5,'suspend','原处置',$3)`,
		actDraft, resDraftApp, revID, actPaused, resPausedApp); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO appeals (id, action_id, user_id, body_cipher, state) VALUES ($1,$2,$3,$4,'submitted'), ($5,$6,$3,$4,'submitted')`,
		appDraft, actDraft, uID, []byte("appeal"), appPaused, actPaused); err != nil {
		t.Fatal(err)
	}
	recAppD := httptest.NewRecorder()
	svc.HandleDecideAppeal(recAppD, reqWithStaff(http.MethodPost, "/api/v1/staff/appeals/"+appDraft.String()+"/decisions", map[string]any{"action": "approve", "reason": "申诉通过"}, pRev2, map[string]string{"id": appDraft.String()}))
	if recAppD.Code != http.StatusOK {
		t.Fatalf("HandleDecideAppeal(draft) 失败: %d %s", recAppD.Code, recAppD.Body.String())
	}
	assertResourceEdge("HandleDecideAppeal(draft)", resDraftApp, "active", "approved", "upsert")

	recAppP := httptest.NewRecorder()
	svc.HandleDecideAppeal(recAppP, reqWithStaff(http.MethodPost, "/api/v1/staff/appeals/"+appPaused.String()+"/decisions", map[string]any{"action": "approve", "reason": "申诉通过"}, pRev2, map[string]string{"id": appPaused.String()}))
	if recAppP.Code != http.StatusOK {
		t.Fatalf("HandleDecideAppeal(paused) 失败: %d %s", recAppP.Code, recAppP.Body.String())
	}
	assertResourceEdge("HandleDecideAppeal(paused AT-034)", resPausedApp, "paused", "approved", "invalidate")
}

func TestV117_CreatePlatformDomainAndPublicStatusSync(t *testing.T) {
	svc, pool := openStaffV8TestSvc(t)
	ctx := context.Background()

	svc.Config = config.Config{
		AppEnv:      "test",
		Region:      "global",
		WebOrigin:   "https://www.linketic.com",
		AppOrigin:   "https://app.linketic.com",
		StaffOrigin: "https://admin.linketic.com",
		ShortHost:   "s.gojet.test",
		FileHost:    "f.content.test",
		SaaSTarget:  "cname.edge.test",
	}
	svc.Settings = settings.NewService(pool, svc.Cipher, svc.Config)

	if redisURL := strings.TrimSpace(os.Getenv("REDIS_URL")); redisURL != "" {
		if opt, err := goredis.ParseURL(redisURL); err == nil {
			rdb := goredis.NewClient(opt)
			if rdb.Ping(ctx).Err() == nil {
				svc.Redis = rdb
				t.Cleanup(func() { _ = rdb.Close() })
			}
		}
	}

	superID, opsID, uID, wsID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	customDomID := id.NewV7()
	freePlanID := uuid.MustParse(workspaces.FreePlanID)
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	newHost := "go-v117-" + sfx + ".example"
	customHost := "priv-v117-" + sfx + ".example"
	var createdDomID uuid.UUID

	t.Cleanup(func() {
		bg := context.Background()
		if createdDomID != uuid.Nil {
			_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = $1`, createdDomID)
			_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = $1`, createdDomID)
		}
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id = $1`, customDomID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2)`, superID, opsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1, $2)`, superID, opsID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active) VALUES ($1,$2,'super_admin',true), ($3,$4,'ops',true)`, superID, "v117-super-"+sfx, opsID, "v117-ops-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '域名测试用户', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '域名测试空间', $2, $3, 'global')`, wsID, "ws-dom-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	// 插入一个活跃租户自定义域名，验证 /api/v1/status 仅计数绝不泄露主机名
	if _, err := pool.Exec(ctx, `INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, verified_at) VALUES ($1,$2,$3,'short','global','caddy','active',now())`, customDomID, wsID, customHost); err != nil {
		t.Fatal(err)
	}

	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "v117-super-" + sfx}
	pOps := StaffPrincipal{StaffID: opsID, Role: "ops", Subject: "v117-ops-" + sfx}

	// 1. 非超管创建平台共享域名 -> 403
	recDeny := httptest.NewRecorder()
	svc.HandleCreateDomain(recDeny, reqWithStaff(http.MethodPost, "/api/v1/staff/domains", map[string]any{"hostname": newHost, "purpose": "short"}, pOps, nil))
	if recDeny.Code != http.StatusForbidden {
		t.Fatalf("非超管添加平台共享域名应返 403，实际 %d", recDeny.Code)
	}

	// 2. 控制面域名 / 非法主机名 -> 400
	for _, badHost := range []string{"www.linketic.com", "app.linketic.com", "admin.linketic.com", "127.0.0.1", "localhost", "*.evil.example"} {
		recBad := httptest.NewRecorder()
		svc.HandleCreateDomain(recBad, reqWithStaff(http.MethodPost, "/api/v1/staff/domains", map[string]any{"hostname": badHost, "purpose": "short"}, pSuper, nil))
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("非法或控制面域名 %q 应返 400，实际 %d %s", badHost, recBad.Code, recBad.Body.String())
		}
	}

	// 订阅 Redis EdgeWakeupChannel 验证实时唤醒
	var wakeCh <-chan *goredis.Message
	if svc.Redis != nil {
		sub := svc.Redis.Subscribe(ctx, resources.EdgeWakeupChannel)
		t.Cleanup(func() { _ = sub.Close() })
		_, _ = sub.ReceiveTimeout(ctx, time.Second)
		wakeCh = sub.Channel()
	}

	// 3. 超管成功添加平台共享短链域 -> 201 + edge_changes + audit + Redis wakeup
	recCreate := httptest.NewRecorder()
	svc.HandleCreateDomain(recCreate, reqWithStaff(http.MethodPost, "/api/v1/staff/domains", map[string]any{
		"hostname":    strings.ToUpper(newHost),
		"purpose":     "short",
		"region":      "global",
		"default_url": "https://www.linketic.com",
		"reason":      "新增测试共享短链域",
	}, pSuper, nil))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("超管创建平台共享域名失败: %d %s", recCreate.Code, recCreate.Body.String())
	}
	var createdRow StaffRow
	if err := json.Unmarshal(recCreate.Body.Bytes(), &createdRow); err != nil {
		t.Fatal(err)
	}
	parsedID, err := uuid.Parse(createdRow.ID)
	if err != nil {
		t.Fatal(err)
	}
	createdDomID = parsedID
	if createdRow.Label != newHost || createdRow.State != "active" || createdRow.Facts["scope"] != "platform" || createdRow.Facts["purpose"] != "short" || createdRow.Facts["region"] != "global" {
		t.Fatalf("创建返回 StaffRow 不符: %+v", createdRow)
	}

	// 验证 edge_changes 与审计日志
	var edgeEff string
	if err := pool.QueryRow(ctx, `SELECT effect FROM edge_changes WHERE entity = 'domain' AND entity_id = $1 AND version = 1`, createdDomID).Scan(&edgeEff); err != nil || edgeEff != "upsert" {
		t.Fatalf("缺少 edge_changes domain upsert 记录: effect=%q err=%v", edgeEff, err)
	}
	var auditCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE event = 'staff.domain_created' AND object_id = $1`, createdDomID).Scan(&auditCnt)
	if auditCnt != 1 {
		t.Fatalf("缺少 staff.domain_created 审计记录，实际=%d", auditCnt)
	}
	if wakeCh != nil {
		select {
		case msg := <-wakeCh:
			if msg.Payload != createdDomID.String() {
				t.Fatalf("Redis 唤醒 payload 不符: got=%q want=%q", msg.Payload, createdDomID.String())
			}
		case <-time.After(2 * time.Second):
			t.Fatal("添加平台共享域名后未在 2s 内收到 Redis EdgeWakeupChannel 通知")
		}
	}

	// 4. 重复域名 -> 409 domain_exists
	recDup := httptest.NewRecorder()
	svc.HandleCreateDomain(recDup, reqWithStaff(http.MethodPost, "/api/v1/staff/domains", map[string]any{"hostname": newHost, "purpose": "short"}, pSuper, nil))
	if recDup.Code != http.StatusConflict || !strings.Contains(recDup.Body.String(), "domain_exists") {
		t.Fatalf("重复域名期望 409 domain_exists，实际 %d %s", recDup.Code, recDup.Body.String())
	}

	// 5. 立即出现在 /api/v1/staff/domains（含 scope=platform / custom）与工作空间 /domains
	recStaffList := httptest.NewRecorder()
	svc.HandleListDomains(recStaffList, reqWithStaff(http.MethodGet, "/api/v1/staff/domains?limit=100", nil, pOps, nil))
	if recStaffList.Code != http.StatusOK || !strings.Contains(recStaffList.Body.String(), newHost) || !strings.Contains(recStaffList.Body.String(), `"scope":"platform"`) {
		t.Fatalf("staff 域名列表未包含新增平台共享域或缺少 scope: %d %s", recStaffList.Code, recStaffList.Body.String())
	}

	domSvc := domains.NewService(pool, svc.Redis, "global", "cname.edge.test", "s.gojet.test", "f.content.test")
	recWSDom := httptest.NewRecorder()
	domSvc.HandleList(recWSDom, reqWithUser(http.MethodGet, "/api/v1/workspaces/"+wsID.String()+"/domains", nil, httpapi.AuthPrincipal{UserID: uID, State: "active"}, "", nil, map[string]string{"wid": wsID.String()}))
	if recWSDom.Code != http.StatusOK || !strings.Contains(recWSDom.Body.String(), newHost) {
		t.Fatalf("工作空间 /domains 未即时可见新增平台共享域: %d %s", recWSDom.Code, recWSDom.Body.String())
	}

	// 6. 公开实时状态接口 GET /api/v1/status 立即同步展示新增平台共享域，且不泄露租户私域主机名
	fetchStatus := func() PublicStatusResponse {
		rec := httptest.NewRecorder()
		svc.HandlePublicStatus(rec, httptest.NewRequest(http.MethodGet, "/api/v1/status", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/v1/status 失败: %d %s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), customHost) {
			t.Fatalf("公开 /api/v1/status 严禁泄露租户自定义域名主机名 %s", customHost)
		}
		var out PublicStatusResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	st1 := fetchStatus()
	if st1.CheckedAt == "" || st1.Version == "" || len(st1.Components) < 5 || st1.CustomDomainsActive < 1 {
		t.Fatalf("/api/v1/status 基础字段异常: %+v", st1)
	}
	foundInStatus := false
	for _, d := range st1.Domains {
		if d.Hostname == newHost && d.State == "active" && d.Purpose == "short" && d.Region == "global" && d.VerifiedAt != nil && d.UpdatedAt != "" {
			foundInStatus = true
		}
	}
	if !foundInStatus {
		t.Fatalf("/api/v1/status 未即时包含新增平台共享域 %s: %+v", newHost, st1.Domains)
	}

	// 7. 停用 -> /api/v1/status 同步变为 suspended；恢复 -> 回到 active；删除（无引用非核心平台域）-> released 并从 /status 消失
	recSus := httptest.NewRecorder()
	svc.HandleActDomain(recSus, reqWithStaff(http.MethodPost, "/api/v1/staff/domains/"+createdDomID.String()+"/actions", map[string]any{"action": "suspend", "reason": "临时维护"}, pOps, map[string]string{"id": createdDomID.String()}))
	if recSus.Code != http.StatusOK {
		t.Fatalf("停用平台共享域失败: %d %s", recSus.Code, recSus.Body.String())
	}
	st2 := fetchStatus()
	susMatch := false
	for _, d := range st2.Domains {
		if d.Hostname == newHost && d.State == "suspended" {
			susMatch = true
		}
	}
	if !susMatch {
		t.Fatalf("停用后 /api/v1/status 未同步为 suspended: %+v", st2.Domains)
	}

	recRes := httptest.NewRecorder()
	svc.HandleActDomain(recRes, reqWithStaff(http.MethodPost, "/api/v1/staff/domains/"+createdDomID.String()+"/actions", map[string]any{"action": "restore", "reason": "维护完成"}, pOps, map[string]string{"id": createdDomID.String()}))
	if recRes.Code != http.StatusOK {
		t.Fatalf("恢复平台共享域失败: %d %s", recRes.Code, recRes.Body.String())
	}

	recDel := httptest.NewRecorder()
	svc.HandleActDomain(recDel, reqWithStaff(http.MethodPost, "/api/v1/staff/domains/"+createdDomID.String()+"/actions", map[string]any{"action": "delete", "reason": "下线测试共享域"}, pSuper, map[string]string{"id": createdDomID.String()}))
	if recDel.Code != http.StatusOK || !strings.Contains(recDel.Body.String(), `"state":"released"`) {
		t.Fatalf("删除无引用非核心平台共享域失败: %d %s", recDel.Code, recDel.Body.String())
	}
	st3 := fetchStatus()
	for _, d := range st3.Domains {
		if d.Hostname == newHost {
			t.Fatalf("已 released 的共享域不应再出现在 /api/v1/status: %+v", d)
		}
	}
}
