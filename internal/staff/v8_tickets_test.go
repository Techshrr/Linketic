package staff

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
)

func openStaffV8TestSvc(t *testing.T) (*Service, *pgxpool.Pool) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 V8 员工/工单集成测试：未设置 POSTGRES_DSN（请指向 linketic_test 库）")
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
		key[i] = byte(i + 11)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	return &Service{
		Pool:   pool,
		Cipher: cip,
		Config: config.Config{AppEnv: "test", AppOrigin: "http://127.0.0.1:5173", SaaSTarget: "edge.linketic.test"},
	}, pool
}

func reqWithStaff(method, target string, body any, p StaffPrincipal, urlParams map[string]string) *http.Request {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, target, &buf)
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(withStaff(req.Context(), p))
	if len(urlParams) > 0 {
		rctx := chi.NewRouteContext()
		for k, v := range urlParams {
			rctx.URLParams.Add(k, v)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	}
	return req
}

func reqWithUser(method, target string, body any, u httpapi.AuthPrincipal, remoteAddr string, headers map[string]string, urlParams map[string]string) *http.Request {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, target, &buf)
	req.Header.Set("Content-Type", "application/json")
	if remoteAddr != "" {
		req.RemoteAddr = remoteAddr
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), u))
	if len(urlParams) > 0 {
		rctx := chi.NewRouteContext()
		for k, v := range urlParams {
			rctx.URLParams.Add(k, v)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	}
	return req
}

func TestV8TicketsAndSuperAdminRoot(t *testing.T) {
	svc, pool := openStaffV8TestSvc(t)
	ctx := context.Background()

	// 创建隔离测试数据（两个客户、两名员工：一名普通 review，一名 super_admin）
	u1, u2 := id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(u1.String(), "-", "")[22:]
	revID, superID := id.NewV7(), id.NewV7()
	flagKey := "v8_test_flag_" + sfx

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic = 'mail.send' AND (business_key LIKE 'ticket_%') AND payload->>'vars' LIKE $1`, "%"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM tickets WHERE title LIKE $1`, "%"+sfx+"%")
		_, _ = pool.Exec(bg, `DELETE FROM flags WHERE key = $1`, flagKey)
		_, _ = pool.Exec(bg, `DELETE FROM moderation_actions WHERE agent_id IN ($1, $2) OR reviewed_by IN ($1, $2)`, revID, superID)
		_, _ = pool.Exec(bg, `DELETE FROM reports WHERE id IN (SELECT id FROM reports WHERE created_at > now() - interval '2 minutes' AND category = 'spam') AND resource_id IS NULL`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2, $3, $4)`, u1, u2, revID, superID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE user_id IN ($1, $2)`, u1, u2)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE personal_for IN ($1, $2)`, u1, u2)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id IN ($1, $2)`, u1, u2)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id IN ($1, $2)`, u1, u2)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1, $2)`, revID, superID)
	})

	for _, u := range []struct {
		id    uuid.UUID
		email string
		name  string
	}{
		{u1, "v8-u1-" + sfx + "@example.org", "客户甲"},
		{u2, "v8-u2-" + sfx + "@example.org", "客户乙"},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, $2, 'pending')`, u.id, u.name); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key) VALUES ($1, $2, $3, $4)`, id.NewV7(), u.id, u.email, strings.ToLower(u.email)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'review', true, '测试审核员')`, revID, "v8-rev-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, '测试超管')`, superID, "v8-super-"+sfx); err != nil {
		t.Fatal(err)
	}

	pRev := StaffPrincipal{StaffID: revID, Role: "review", Subject: "v8-rev-" + sfx, DisplayName: "测试审核员"}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "v8-super-" + sfx, DisplayName: "测试超管"}
	pUser1 := httpapi.AuthPrincipal{UserID: u1, SessionID: id.NewV7()}
	pUser2 := httpapi.AuthPrincipal{UserID: u2, SessionID: id.NewV7()}

	// 1. 客户提交工单：真实 ClientIP 记录（公网直连忽略伪造头）+ 回环反代识别
	recCreate := httptest.NewRecorder()
	svc.HandleCreateCustomerTicket(recCreate, reqWithUser(
		http.MethodPost, "/api/v1/tickets",
		map[string]any{"category": "support", "priority": "high", "title": "V8工单测试-" + sfx, "description": "请协助检查自定义域名解析问题。"},
		pUser1, "198.51.100.77:12345", map[string]string{"CF-Connecting-IP": "203.0.113.1"}, nil,
	))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("客户建单失败: code=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created map[string]any
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)
	tid := created["id"].(string)
	if created["created_ip"] != "198.51.100.77" {
		t.Fatalf("公网直连不应采用伪造 CF-Connecting-IP，期望 198.51.100.77，实际 %v", created["created_ip"])
	}

	// 2. 客户列表返回 client_ip；另一客户访问返回 404（防 IDOR）
	recList := httptest.NewRecorder()
	svc.HandleListCustomerTickets(recList, reqWithUser(http.MethodGet, "/api/v1/tickets", nil, pUser1, "127.0.0.1:1000", map[string]string{"X-Real-IP": "203.0.113.88"}, nil))
	if recList.Code != http.StatusOK || !strings.Contains(recList.Body.String(), `"client_ip":"203.0.113.88"`) {
		t.Fatalf("客户列表缺少正确 client_ip: %d %s", recList.Code, recList.Body.String())
	}
	recIDOR := httptest.NewRecorder()
	svc.HandleGetCustomerTicket(recIDOR, reqWithUser(http.MethodGet, "/api/v1/tickets/"+tid, nil, pUser2, "127.0.0.1:1000", nil, map[string]string{"id": tid}))
	if recIDOR.Code != http.StatusNotFound {
		t.Fatalf("其他用户读取他人工单应返回 404，实际 %d", recIDOR.Code)
	}

	// 3. 员工添加内部备注 & 公开回复：客户详情绝不泄露 internal_note
	recInt := httptest.NewRecorder()
	svc.HandleStaffTicketComment(recInt, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/comments", map[string]any{"body": "仅内部可见机密备注", "internal": true}, pRev, map[string]string{"id": tid}))
	if recInt.Code != http.StatusCreated {
		t.Fatalf("添加内部备注失败: %d %s", recInt.Code, recInt.Body.String())
	}
	recPub := httptest.NewRecorder()
	svc.HandleStaffTicketComment(recPub, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/comments", map[string]any{"body": "已收到您的工单，正在排查。", "internal": false}, pRev, map[string]string{"id": tid}))
	if recPub.Code != http.StatusCreated {
		t.Fatalf("添加公开回复失败: %d %s", recPub.Code, recPub.Body.String())
	}
	recDetail := httptest.NewRecorder()
	svc.HandleGetCustomerTicket(recDetail, reqWithUser(http.MethodGet, "/api/v1/tickets/"+tid, nil, pUser1, "127.0.0.1:1000", nil, map[string]string{"id": tid}))
	if strings.Contains(recDetail.Body.String(), "仅内部可见机密备注") || !strings.Contains(recDetail.Body.String(), "已收到您的工单") {
		t.Fatalf("客户详情泄露了内部备注或缺少公开回复: %s", recDetail.Body.String())
	}

	// 4. 审批流转防自批：普通员工不可自提自批，super_admin 直通
	recAppr := httptest.NewRecorder()
	svc.HandleCreateStaffTicket(recAppr, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets", map[string]any{
		"category": "approval", "priority": "normal", "title": "内部审批-" + sfx, "description": "申请调整测试策略开关。", "submit_approval": true,
	}, pRev, nil))
	if recAppr.Code != http.StatusCreated {
		t.Fatalf("创建内部审批单失败: %d %s", recAppr.Code, recAppr.Body.String())
	}
	var apprCreated map[string]any
	_ = json.Unmarshal(recAppr.Body.Bytes(), &apprCreated)
	atid := apprCreated["id"].(string)

	recSelfAppr := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recSelfAppr, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+atid+"/transition", map[string]any{"action": "approve", "note": "试图自批"}, pRev, map[string]string{"id": atid}))
	if recSelfAppr.Code != http.StatusConflict {
		t.Fatalf("普通员工自批审批单应返 409，实际 %d %s", recSelfAppr.Code, recSelfAppr.Body.String())
	}

	// 超管创建并直通审批自己发起的工单
	recSuperAppr := httptest.NewRecorder()
	svc.HandleCreateStaffTicket(recSuperAppr, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets", map[string]any{
		"category": "approval", "priority": "urgent", "title": "超管直通审批-" + sfx, "description": "紧急配置变更审批。", "submit_approval": true,
	}, pSuper, nil))
	var superAppr map[string]any
	_ = json.Unmarshal(recSuperAppr.Body.Bytes(), &superAppr)
	satid := superAppr["id"].(string)
	recSuperOK := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recSuperOK, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+satid+"/transition", map[string]any{"action": "approve", "note": "超管核准"}, pSuper, map[string]string{"id": satid}))
	if recSuperOK.Code != http.StatusOK || !strings.Contains(recSuperOK.Body.String(), `"status":"approved"`) {
		t.Fatalf("超管直通审批应成功: %d %s", recSuperOK.Code, recSuperOK.Body.String())
	}

	// 5. 普通员工删工单 / 建开关 / 改删用户 均 403；超管成功
	recDelDeny := httptest.NewRecorder()
	svc.HandleDeleteStaffTicket(recDelDeny, reqWithStaff(http.MethodDelete, "/api/v1/staff/tickets/"+tid, nil, pRev, map[string]string{"id": tid}))
	if recDelDeny.Code != http.StatusForbidden {
		t.Fatalf("普通员工删除工单应返 403，实际 %d", recDelDeny.Code)
	}
	recFlagDeny := httptest.NewRecorder()
	svc.HandleCreateFlag(recFlagDeny, reqWithStaff(http.MethodPost, "/api/v1/staff/flags", map[string]any{"key": flagKey, "enabled": true, "reason": "越权"}, pRev, nil))
	if recFlagDeny.Code != http.StatusForbidden {
		t.Fatalf("普通员工新建开关应返 403，实际 %d", recFlagDeny.Code)
	}

	recFlagOK := httptest.NewRecorder()
	svc.HandleCreateFlag(recFlagOK, reqWithStaff(http.MethodPost, "/api/v1/staff/flags", map[string]any{"key": flagKey, "enabled": false, "reason": "V8测试"}, pSuper, nil))
	if recFlagOK.Code != http.StatusCreated {
		t.Fatalf("超管新建开关失败: %d %s", recFlagOK.Code, recFlagOK.Body.String())
	}
	fid := flagIDFromKey(flagKey).String()
	// 超管免传 expected_version 直通启用
	recFlagToggle := httptest.NewRecorder()
	svc.HandleActFlag(recFlagToggle, reqWithStaff(http.MethodPost, "/api/v1/staff/flags/"+fid+"/actions", map[string]any{"action": "enable", "reason": "超管直通开启"}, pSuper, map[string]string{"id": fid}))
	if recFlagToggle.Code != http.StatusOK || !strings.Contains(recFlagToggle.Body.String(), `"state":"enabled"`) {
		t.Fatalf("超管免版本开启开关失败: %d %s", recFlagToggle.Code, recFlagToggle.Body.String())
	}
	recFlagDel := httptest.NewRecorder()
	svc.HandleDeleteFlag(recFlagDel, reqWithStaff(http.MethodDelete, "/api/v1/staff/flags/"+fid, nil, pSuper, map[string]string{"id": fid}))
	if recFlagDel.Code != http.StatusOK {
		t.Fatalf("超管删除开关失败: %d %s", recFlagDel.Code, recFlagDel.Body.String())
	}

	// 6. 超管手动验证用户邮箱（自动幂等创建默认个人工作空间） & 返回完整邮箱 & 改名
	recVerify := httptest.NewRecorder()
	svc.HandleActUser(recVerify, reqWithStaff(http.MethodPost, "/api/v1/staff/users/"+u1.String()+"/actions", map[string]any{"action": "verify_email", "reason": "人工核验"}, pSuper, map[string]string{"id": u1.String()}))
	if recVerify.Code != http.StatusOK || !strings.Contains(recVerify.Body.String(), `"state":"active"`) {
		t.Fatalf("超管手动验证邮箱失败: %d %s", recVerify.Code, recVerify.Body.String())
	}
	var autoPersonalWS uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM workspaces WHERE personal_for = $1`, u1).Scan(&autoPersonalWS); err != nil {
		t.Fatalf("超管 verify_email 应同事务自动创建默认个人工作空间，实际 err=%v", err)
	}
	recGetUser := httptest.NewRecorder()
	svc.HandleGetUser(recGetUser, reqWithStaff(http.MethodGet, "/api/v1/staff/users/"+u1.String(), nil, pSuper, map[string]string{"id": u1.String()}))
	if !strings.Contains(recGetUser.Body.String(), "v8-u1-"+sfx+"@example.org") {
		t.Fatalf("超管查看用户应返回完整 email: %s", recGetUser.Body.String())
	}

	// 7. 举报双人复核：普通员工禁自审，超管可直通自审（DB 迁移 004 已移除硬 CHECK）
	repID := id.NewV7()
	if _, err := pool.Exec(ctx, `
		INSERT INTO reports (id, url_cipher, category, body_cipher, receipt_digest, state)
		VALUES ($1, $2, 'spam', $3, $4, 'received')
	`, repID, []byte("u"), []byte("b"), []byte("rcpt-v8-"+sfx)); err != nil {
		t.Fatal(err)
	}
	recAct1 := httptest.NewRecorder()
	svc.HandleDecideReport(recAct1, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "suspend", "reason": "先冻结"}, pRev, map[string]string{"id": repID.String()}))
	if recAct1.Code != http.StatusOK {
		t.Fatalf("首次处置失败: %d %s", recAct1.Code, recAct1.Body.String())
	}
	var origActID string
	_ = pool.QueryRow(ctx, `SELECT id FROM moderation_actions WHERE report_id = $1 ORDER BY created_at DESC LIMIT 1`, repID).Scan(&origActID)
	recSelfRev := httptest.NewRecorder()
	svc.HandleDecideReport(recSelfRev, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "approve", "reason": "试图自复核", "review_of": origActID}, pRev, map[string]string{"id": repID.String()}))
	if recSelfRev.Code != http.StatusConflict {
		t.Fatalf("普通员工自复核举报应返 409，实际 %d %s", recSelfRev.Code, recSelfRev.Body.String())
	}

	// 超管自处置并自复核直通（使用合规的 suspend 动作，同时验证非 suspend 动作不可充数）
	recSuperInfo := httptest.NewRecorder()
	svc.HandleDecideReport(recSuperInfo, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "request_info", "reason": "要求补材料"}, pSuper, map[string]string{"id": repID.String()}))
	var superInfoActID string
	_ = pool.QueryRow(ctx, `SELECT id FROM moderation_actions WHERE report_id = $1 AND agent_id = $2 AND action = 'request_info' ORDER BY created_at DESC LIMIT 1`, repID, superID).Scan(&superInfoActID)
	recBadReviewOf := httptest.NewRecorder()
	svc.HandleDecideReport(recBadReviewOf, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "approve", "reason": "试图用补材料记录复核", "review_of": superInfoActID}, pSuper, map[string]string{"id": repID.String()}))
	if recBadReviewOf.Code != http.StatusConflict {
		t.Fatalf("非 suspend/reject 动作不可用于 review_of 复核，实际 %d %s", recBadReviewOf.Code, recBadReviewOf.Body.String())
	}
	recSuperAct1 := httptest.NewRecorder()
	svc.HandleDecideReport(recSuperAct1, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "suspend", "reason": "超管先冻结"}, pSuper, map[string]string{"id": repID.String()}))
	var superOrigActID string
	_ = pool.QueryRow(ctx, `SELECT id FROM moderation_actions WHERE report_id = $1 AND agent_id = $2 AND action = 'suspend' ORDER BY created_at DESC LIMIT 1`, repID, superID).Scan(&superOrigActID)
	recSuperSelfRev := httptest.NewRecorder()
	svc.HandleDecideReport(recSuperSelfRev, reqWithStaff(http.MethodPost, "/api/v1/staff/reports/"+repID.String()+"/decisions", map[string]any{"action": "approve", "reason": "超管直通核准", "review_of": superOrigActID}, pSuper, map[string]string{"id": repID.String()}))
	if recSuperSelfRev.Code != http.StatusOK {
		t.Fatalf("超管直通复核举报失败: %d %s", recSuperSelfRev.Code, recSuperSelfRev.Body.String())
	}

	// 8. 迁移 004 外键验证：超管删除员工后，moderation_actions 历史保留且 reviewed_by/agent_id 置 NULL
	recDelStaff := httptest.NewRecorder()
	svc.HandleActStaff(recDelStaff, reqWithStaff(http.MethodPost, "/api/v1/staff/staff/"+revID.String()+"/actions", map[string]any{"action": "delete", "reason": "清理测试员工"}, pSuper, map[string]string{"id": revID.String()}))
	if recDelStaff.Code != http.StatusOK {
		t.Fatalf("超管删除员工失败（应支持 ON DELETE SET NULL）: %d %s", recDelStaff.Code, recDelStaff.Body.String())
	}
	var keptCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM moderation_actions WHERE id = $1 AND agent_id IS NULL`, origActID).Scan(&keptCount)
	if keptCount != 1 {
		t.Fatalf("删除员工后 moderation_actions 应保留并置 NULL，实际 count=%d", keptCount)
	}

	// 9. V8-P1-02 / V8-P1-03 / V8-P2-01：状态机防重复发信、PATCH 长度校验、创建工单预检无效 FK
	recBadFK := httptest.NewRecorder()
	svc.HandleCreateStaffTicket(recBadFK, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets", map[string]any{
		"category": "ops", "title": "无效外键-" + sfx, "description": "预检不存在的工作空间编号。", "workspace_id": id.NewV7().String(),
	}, pSuper, nil))
	if recBadFK.Code != http.StatusBadRequest {
		t.Fatalf("不存在的 workspace_id 应返 400 而非 500，实际 %d %s", recBadFK.Code, recBadFK.Body.String())
	}
	recShortTitle := httptest.NewRecorder()
	svc.HandlePatchStaffTicket(recShortTitle, reqWithStaff(http.MethodPatch, "/api/v1/staff/tickets/"+tid, map[string]any{"title": "a"}, pSuper, map[string]string{"id": tid}))
	if recShortTitle.Code != http.StatusBadRequest {
		t.Fatalf("过短 title 应返 400，实际 %d %s", recShortTitle.Code, recShortTitle.Body.String())
	}
	recShortDesc := httptest.NewRecorder()
	svc.HandlePatchStaffTicket(recShortDesc, reqWithStaff(http.MethodPatch, "/api/v1/staff/tickets/"+tid, map[string]any{"description": "123"}, pSuper, map[string]string{"id": tid}))
	if recShortDesc.Code != http.StatusBadRequest {
		t.Fatalf("过短 description 应返 400，实际 %d %s", recShortDesc.Code, recShortDesc.Body.String())
	}
	recRes1 := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recRes1, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/transition", map[string]any{"action": "resolve", "note": "已解决"}, pSuper, map[string]string{"id": tid}))
	if recRes1.Code != http.StatusOK {
		t.Fatalf("首次 resolve 应成功，实际 %d %s", recRes1.Code, recRes1.Body.String())
	}
	recResDup := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recResDup, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/transition", map[string]any{"action": "resolve", "note": "重复"}, pSuper, map[string]string{"id": tid}))
	if recResDup.Code != http.StatusConflict {
		t.Fatalf("重复 resolve 应返 409 invalid_transition，实际 %d %s", recResDup.Code, recResDup.Body.String())
	}
	recClose := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recClose, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/transition", map[string]any{"action": "close", "note": "关闭"}, pSuper, map[string]string{"id": tid}))
	if recClose.Code != http.StatusOK {
		t.Fatalf("close 应成功，实际 %d %s", recClose.Code, recClose.Body.String())
	}
	recClosedApprove := httptest.NewRecorder()
	svc.HandleTransitionStaffTicket(recClosedApprove, reqWithStaff(http.MethodPost, "/api/v1/staff/tickets/"+tid+"/transition", map[string]any{"action": "approve", "note": "非法审批"}, pSuper, map[string]string{"id": tid}))
	if recClosedApprove.Code != http.StatusConflict {
		t.Fatalf("closed 状态直接 approve 应返 409 invalid_transition，实际 %d %s", recClosedApprove.Code, recClosedApprove.Body.String())
	}

	// 10. V8-P1-01：删除工作空间与用户时吊销 api_keys 与待接受 invitations，并下线资源
	// 复用第 6 步超管 verify_email 自动创建的默认个人空间
	wsID := autoPersonalWS
	keyID := id.NewV7()
	invID := id.NewV7()
	resID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = $1`, resID)
		_, _ = pool.Exec(bg, `DELETE FROM invitations WHERE id = $1`, invID)
		_, _ = pool.Exec(bg, `DELETE FROM api_keys WHERE id = $1`, keyID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO api_keys (id, workspace_id, created_by, label, prefix, digest, scopes, expires_at) VALUES ($1, $2, $3, 'k1', 'lk_v8', $4, ARRAY['resources.read'], now() + interval '30 days')`, keyID, wsID, u1, []byte("v8-key-digest-"+sfx)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO invitations (id, workspace_id, invited_by, email_key, role, expires_at) VALUES ($1, $2, $3, $4, 'member', now() + interval '7 days')`, invID, wsID, u1, "inv-"+sfx+"@example.org"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review) VALUES ($1, $2, $3, 'url', 'V8R', 'https://example.org', 'active', 'approved')`, resID, wsID, u1); err != nil {
		t.Fatal(err)
	}

	recDelUser := httptest.NewRecorder()
	svc.HandleActUser(recDelUser, reqWithStaff(http.MethodPost, "/api/v1/staff/users/"+u1.String()+"/actions", map[string]any{"action": "delete", "reason": "V8销户"}, pSuper, map[string]string{"id": u1.String()}))
	if recDelUser.Code != http.StatusOK {
		t.Fatalf("超管删除用户失败: %d %s", recDelUser.Code, recDelUser.Body.String())
	}
	var revokedKeys, revokedInvs int
	var wsState string
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM api_keys WHERE id = $1 AND revoked_at IS NOT NULL`, keyID).Scan(&revokedKeys)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM invitations WHERE id = $1 AND revoked_at IS NOT NULL`, invID).Scan(&revokedInvs)
	_ = pool.QueryRow(ctx, `SELECT state FROM workspaces WHERE id = $1`, wsID).Scan(&wsState)
	if revokedKeys != 1 || revokedInvs != 1 || wsState != "closed" {
		t.Fatalf("删除用户后未完整吊销关联资产: revokedKeys=%d revokedInvs=%d wsState=%s", revokedKeys, revokedInvs, wsState)
	}
}
