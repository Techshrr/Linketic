package staff

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestRBACSeparationAndSuperAdminOnlyWrites(t *testing.T) {
	svc := &Service{
		Settings: &settings.Service{},
	}
	roles := []string{"support", "review", "finance", "ops", "security"}

	makeMultipartAsset := func(role string) *http.Request {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		fw, _ := mw.CreateFormFile("file", "qr.png")
		_, _ = fw.Write([]byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D})
		_ = mw.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/staff/settings/brand-assets/footer_qr_1", &body)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		p := StaffPrincipal{StaffID: id.NewV7(), Role: role, Subject: "rbac-" + role}
		req = req.WithContext(withStaff(req.Context(), p))
		return req
	}

	type endpointCase struct {
		name string
		call func(role string, w http.ResponseWriter)
	}
	cases := []endpointCase{
		{"基础设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateGeneralSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{"brand_name": "Hack"}, p, nil))
		}},
		{"邮件设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateMailSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/mail", map[string]any{"mail_mode": "disabled"}, p, nil))
		}},
		{"支付设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdatePaymentSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/payments", map[string]any{"billing_mode": "disabled"}, p, nil))
		}},
		{"域名设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateDomainsSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/domains", map[string]any{"domain_mode": "fake"}, p, nil))
		}},
		{"存储设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateStorageSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/storage", map[string]any{"default_redirect_code": "302"}, p, nil))
		}},
		{"SEO 设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateSEOSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/seo", map[string]any{"site_title": "Hack"}, p, nil))
		}},
		{"法律主体设置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateLegalSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal", map[string]any{"operator": "Hack"}, p, nil))
		}},
		{"导航配置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateNavigationSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/navigation", map[string]any{"site_mode": "live"}, p, nil))
		}},
		{"人机验证配置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateCaptchaSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/captcha", map[string]any{"active_provider": "none"}, p, nil))
		}},
		{"工单运营配置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateOperationsSettings(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/operations", map[string]any{"tickets_enabled": false}, p, nil))
		}},
		{"升级配置 PUT", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateUpgradeConfig(w, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{"channel": "stable", "keep_backups": 3}, p, nil))
		}},
		{"升级执行 POST", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleExecuteUpgrade(w, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{"source": "upload", "dry_run": true}, p, nil))
		}},
		{"品牌资产上传 POST", func(role string, w http.ResponseWriter) {
			svc.HandleUploadBrandAsset(w, makeMultipartAsset(role))
		}},
		{"品牌资产删除 DELETE", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleDeleteBrandAsset(w, reqWithStaff(http.MethodDelete, "/api/v1/staff/settings/brand-assets/footer_qr_1", nil, p, map[string]string{"slot": "footer_qr_1"}))
		}},
		{"新建员工 POST", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleCreateStaff(w, reqWithStaff(http.MethodPost, "/api/v1/staff/staff", map[string]any{"email": "x@example.com", "display_name": "X", "role": "ops", "password": "StrongPassword!123"}, p, nil))
		}},
		{"客户余额调整 POST credits", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			uid := id.NewV7().String()
			svc.HandleAdjustUserCredit(w, reqWithStaff(http.MethodPost, "/api/v1/staff/users/"+uid+"/credits", map[string]any{"currency": "CNY", "delta_minor": 1000, "reason": "补偿"}, p, map[string]string{"id": uid}))
		}},
		{"空间套餐指派 POST assign-plan", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			wid := id.NewV7().String()
			svc.HandleAssignWorkspacePlan(w, reqWithStaff(http.MethodPost, "/api/v1/staff/workspaces/"+wid+"/assign-plan", map[string]any{"plan_tier": "pro", "mode": "set", "reason": "开通"}, p, map[string]string{"id": wid}))
		}},
		{"修改空间 Slug POST set_slug", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			wid := id.NewV7().String()
			svc.HandleActWorkspace(w, reqWithStaff(http.MethodPost, "/api/v1/staff/workspaces/"+wid+"/actions", map[string]any{"action": "set_slug", "slug": "new-brand", "reason": "更名"}, p, map[string]string{"id": wid}))
		}},
		{"账单豁免 POST waive", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			iid := id.NewV7().String()
			svc.HandleActInvoice(w, reqWithStaff(http.MethodPost, "/api/v1/staff/invoices/"+iid+"/actions", map[string]any{"action": "waive", "reason": "测试豁免"}, p, map[string]string{"id": iid}))
		}},
		{"账单配置 PUT billing-config", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateBillingConfig(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/billing-config", map[string]any{"usd_to_cny_rate": 7.2}, p, nil))
		}},
		{"节日活动 PUT promos", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleUpdateAdminPromos(w, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/promos", map[string]any{"items": []any{}}, p, nil))
		}},
		{"活动导航切换 POST promos/header-nav", func(role string, w http.ResponseWriter) {
			p := StaffPrincipal{StaffID: id.NewV7(), Role: role}
			svc.HandleTogglePromoHeaderNav(w, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/promos/618/header-nav", map[string]any{"enabled": true}, p, map[string]string{"slug": "618"}))
		}},
	}

	for _, role := range roles {
		for _, tc := range cases {
			rec := httptest.NewRecorder()
			tc.call(role, rec)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("角色 %s 调用 %s 应返 403 Forbidden，实际 %d: %s", role, tc.name, rec.Code, rec.Body.String())
			}
		}
	}

	// 验证 GET /api/v1/staff/captcha 保留 security 只读权限（越过 RBAC 进入 svc.Captcha == nil 的 500 而非 403）
	recSecRead := httptest.NewRecorder()
	svc.HandleGetCaptchaSettings(recSecRead, reqWithStaff(http.MethodGet, "/api/v1/staff/captcha", nil, StaffPrincipal{StaffID: id.NewV7(), Role: "security"}, nil))
	if recSecRead.Code == http.StatusForbidden {
		t.Fatalf("security 读取 captcha 配置不应被 403 拒绝")
	}
	// 非 security/super_admin 读取 captcha 配置应被 403
	recOpsRead := httptest.NewRecorder()
	svc.HandleGetCaptchaSettings(recOpsRead, reqWithStaff(http.MethodGet, "/api/v1/staff/captcha", nil, StaffPrincipal{StaffID: id.NewV7(), Role: "ops"}, nil))
	if recOpsRead.Code != http.StatusForbidden {
		t.Fatalf("ops 读取 captcha 配置应返 403，实际 %d", recOpsRead.Code)
	}
}

func TestTieredStaffSessionPolicyAndValidation(t *testing.T) {
	// 1. 无 Settings / 无 Pool 时安全回退默认策略
	svcNil := &Service{}
	idleSA, ttlSA, minSA := svcNil.effectiveStaffSessionPolicy(context.Background(), "super_admin")
	if idleSA != 60*time.Minute || ttlSA != 8*time.Hour || minSA != 60 {
		t.Fatalf("super_admin 默认策略不符: idle=%v ttl=%v min=%d", idleSA, ttlSA, minSA)
	}
	idleStaff, ttlStaff, minStaff := svcNil.effectiveStaffSessionPolicy(context.Background(), "support")
	if idleStaff != 30*time.Minute || ttlStaff != 8*time.Hour || minStaff != 30 {
		t.Fatalf("普通员工默认策略不符: idle=%v ttl=%v min=%d", idleStaff, ttlStaff, minStaff)
	}

	// 2. SaveGeneral 边界校验
	ss := &settings.Service{}
	badCases := []struct {
		name string
		val  settings.GeneralValue
	}{
		{"超管超时过小", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 10, StaffIdleMinutes: 15, StaffSessionTTLHours: 8}},
		{"超管超时过大", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 500, StaffIdleMinutes: 30, StaffSessionTTLHours: 12}},
		{"员工超时过小", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 60, StaffIdleMinutes: 5, StaffSessionTTLHours: 8}},
		{"员工超时过大", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 300, StaffIdleMinutes: 260, StaffSessionTTLHours: 8}},
		{"会话有效期过小", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 60, StaffIdleMinutes: 30, StaffSessionTTLHours: 1}},
		{"会话有效期过大", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 60, StaffIdleMinutes: 30, StaffSessionTTLHours: 96}},
		{"员工超时大于超管", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 30, StaffIdleMinutes: 45, StaffSessionTTLHours: 8}},
		{"超管超时大于总有效期", settings.GeneralValue{BrandName: "L", SuperAdminIdleMinutes: 180, StaffIdleMinutes: 30, StaffSessionTTLHours: 2}},
	}
	for _, tc := range badCases {
		if _, _, err := ss.SaveGeneral(context.Background(), tc.val, nil, nil, false, false, nil); err == nil {
			t.Fatalf("用例 %s 应被拒绝", tc.name)
		}
	}

	// 3. 测试 DB 持久化与分级策略动态生效
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock(781234901234568)`); err != nil {
		lockConn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234568)`)
		lockConn.Release()
	})
	superID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'general'`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, '超时测试超管')`, superID, "idle-sa-"+superID.String()[:8]); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin"}

	recPut := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{
		"brand_name":               "Linketic",
		"super_admin_idle_minutes": 120,
		"staff_idle_minutes":       45,
		"staff_session_ttl_hours":  12,
	}, pSuper, nil))
	if recPut.Code != http.StatusOK {
		t.Fatalf("保存分级超时设置失败: %d %s", recPut.Code, recPut.Body.String())
	}
	var got map[string]any
	_ = json.Unmarshal(recPut.Body.Bytes(), &got)
	if got["super_admin_idle_minutes"] != float64(120) || got["staff_idle_minutes"] != float64(45) || got["staff_session_ttl_hours"] != float64(12) {
		t.Fatalf("返回的分级超时字段不符: %#v", got)
	}

	iSA, tSA, mSA := svc.effectiveStaffSessionPolicy(ctx, "super_admin")
	iSt, tSt, mSt := svc.effectiveStaffSessionPolicy(ctx, "ops")
	if iSA != 120*time.Minute || tSA != 12*time.Hour || mSA != 120 {
		t.Fatalf("super_admin 动态策略未生效: %v %v %d", iSA, tSA, mSA)
	}
	if iSt != 45*time.Minute || tSt != 12*time.Hour || mSt != 45 {
		t.Fatalf("ops 动态策略未生效: %v %v %d", iSt, tSt, mSt)
	}
}

func TestV130StaffRBACAndValidators(t *testing.T) {
	svc := &Service{Settings: &settings.Service{}}

	// 1. validatePlanPricesSanity 防倒挂校验
	if err := validatePlanPricesSanity(map[string]any{"CNY": map[string]any{"month": float64(12900), "year": float64(10000)}}); err == nil {
		t.Fatal("年付低于月付应被拦截")
	}
	if err := validatePlanPricesSanity(map[string]any{"USD": map[string]any{"month": float64(1900), "year": float64(25000)}}); err == nil {
		t.Fatal("年付高于月付×12应被拦截")
	}
	if err := validatePlanPricesSanity(map[string]any{"CNY": map[string]any{"month": float64(12900), "year": float64(123840)}}); err != nil {
		t.Fatalf("合理年付价格不应被拦截: %v", err)
	}

	// 2. formatInvoiceNumber 占位符格式化
	ts := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	if got := formatInvoiceNumber("LK-{YYYY}{MM}{DD}-", ts, 10042); got != "LK-20261229-10042" {
		t.Fatalf("账单编号格式化不符: got=%s", got)
	}

	// 3. Slug 校验与保留词
	for _, bad := range []string{"a", "ab", "-abc", "abc-", "ABC", "a_b", "a/b"} {
		if isValidWorkspaceSlug(bad) {
			t.Fatalf("非法 slug %q 不应通过校验", bad)
		}
	}
	for _, okSlug := range []string{"p-abc123", "acme-team", "studio2026"} {
		if !isValidWorkspaceSlug(okSlug) {
			t.Fatalf("合法 slug %q 应通过校验", okSlug)
		}
	}
	for _, rw := range []string{"admin", "api", "billing", "status", "promo", "settings", "new"} {
		if !reservedWorkspaceSlugs[rw] {
			t.Fatalf("保留词 %q 必须被拦截", rw)
		}
	}

	// 4. 客户视角公开状态页不泄露内部基础设施组件名
	recPub := httptest.NewRecorder()
	svc.HandlePublicStatus(recPub, httptest.NewRequest(http.MethodGet, "/api/v1/status", nil))
	if recPub.Code != http.StatusOK {
		t.Fatalf("HandlePublicStatus 返回码异常: %d", recPub.Code)
	}
	var pubStatus PublicStatusResponse
	if err := json.Unmarshal(recPub.Body.Bytes(), &pubStatus); err != nil {
		t.Fatalf("解析公开状态 JSON 失败: %v", err)
	}
	if len(pubStatus.Components) != 6 {
		t.Fatalf("客户视角状态页应包含 6 项核心服务，实际 %d", len(pubStatus.Components))
	}
	for _, c := range pubStatus.Components {
		if c.Key == "postgres" || c.Key == "redis" || c.Key == "storage" || c.Key == "worker" {
			t.Fatalf("公开状态页严禁泄露内部组件 key=%s", c.Key)
		}
		if len(c.Heartbeats) != 1 {
			t.Fatalf("无历史探针记录时应诚实仅返回 1 条当前状态，组件 %s 实际 %d", c.Key, len(c.Heartbeats))
		}
	}

	// 5. 内部健康检查接口权限隔离
	for _, denied := range []string{"support", "review", "finance"} {
		rec := httptest.NewRecorder()
		svc.HandleStaffSystemHealth(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/system/health", nil, StaffPrincipal{StaffID: id.NewV7(), Role: denied}, nil))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("角色 %s 访问 system/health 应返 403，实际 %d", denied, rec.Code)
		}
	}
	recHealthOps := httptest.NewRecorder()
	svc.HandleStaffSystemHealth(recHealthOps, reqWithStaff(http.MethodGet, "/api/v1/staff/system/health", nil, StaffPrincipal{StaffID: id.NewV7(), Role: "ops"}, nil))
	if recHealthOps.Code != http.StatusOK {
		t.Fatalf("ops 访问 system/health 应返 200，实际 %d", recHealthOps.Code)
	}

	// 6. bill-config 只读权限隔离
	for _, denied := range []string{"support", "review", "ops", "security"} {
		rec := httptest.NewRecorder()
		svc.HandleGetBillingConfig(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/billing-config", nil, StaffPrincipal{StaffID: id.NewV7(), Role: denied}, nil))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("角色 %s 读取 billing-config 应返 403，实际 %d", denied, rec.Code)
		}
	}

	// 7. HandleGetUserProfile 非法 role 拦截
	for _, denied := range []string{"ops", "review"} {
		rec := httptest.NewRecorder()
		uid := id.NewV7().String()
		svc.HandleGetUserProfile(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/users/"+uid+"/profile", nil, StaffPrincipal{StaffID: id.NewV7(), Role: denied}, map[string]string{"id": uid}))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("角色 %s 读取用户 360 档案应返 403，实际 %d", denied, rec.Code)
		}
	}

	// 8. 预置 9 个开关均具有中文 label/category 元数据
	for _, k := range []string{
		"public_registration", "credit_topup_enabled", "credit_auto_apply",
		"invoice_auto_cancel_overdue", "custom_domains_enabled", "file_sharing_enabled",
		"bio_pages_enabled", "api_keys_enabled", "promo_campaigns_enabled",
	} {
		label, facts := buildFlagFacts(k, "测试", 1)
		if label == k || facts["category"] == "自定义开关" || facts["key"] != k || facts["version"] != "1" {
			t.Fatalf("开关 %s 元数据异常: label=%q facts=%v", k, label, facts)
		}
	}
}

func TestStaffLogoutRotatesCSRF(t *testing.T) {
	svc := &Service{}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/staff/logout", nil)
	rec := httptest.NewRecorder()
	svc.HandleLogout(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleLogout 应返回 200，实际 %d", rec.Code)
	}
	var body struct {
		OK   bool   `json:"ok"`
		CSRF string `json:"csrf"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析响应失败: %v", err)
	}
	if !body.OK || len(body.CSRF) < 16 {
		t.Fatalf("退出登录应返回 ok=true 且下发新 csrf，实际 %+v", body)
	}
	var hasExpiredSession, hasFreshCSRF bool
	for _, c := range rec.Result().Cookies() {
		if c.Name == svc.staffSessionCookie() && c.MaxAge < 0 {
			hasExpiredSession = true
		}
		if c.Name == svc.staffCSRFCookie() && c.Value == body.CSRF && c.MaxAge > 0 && !c.HttpOnly {
			hasFreshCSRF = true
		}
	}
	if !hasExpiredSession {
		t.Fatal("退出登录必须清除员工会话 Cookie")
	}
	if !hasFreshCSRF {
		t.Fatal("退出登录必须同步下发与响应体一致的新匿名 CSRF Cookie")
	}
}

func TestPromoValidateNormalizesThemeAndCurrency(t *testing.T) {
	clean, err := validatePromoCampaign(promoCampaignDTO{
		Slug:        "Double-11",
		Name:        "双十一",
		Enabled:     true,
		Theme:       "",
		DiscountPct: 80,
		PlanPrices: map[string]map[string]map[string]int64{
			"PRO": {
				"cny": {"MONTH": 9900, "year": 99000},
				"usd": {"month": 1500},
			},
		},
	})
	if err != nil {
		t.Fatalf("规范化活动校验失败: %v", err)
	}
	if clean.Theme != "double-11" {
		t.Fatalf("空 theme 应回填默认 double-11，实际 %q", clean.Theme)
	}
	if clean.PlanPrices["pro"]["CNY"]["month"] != 9900 || clean.PlanPrices["pro"]["CNY"]["year"] != 99000 || clean.PlanPrices["pro"]["USD"]["month"] != 1500 {
		t.Fatalf("币种/档位/周期大小写未正确规范化: %+v", clean.PlanPrices)
	}
}

func TestStaffSystemHealthContainsLatestTargetStats(t *testing.T) {
	svc := &Service{Settings: &settings.Service{}}
	rec := httptest.NewRecorder()
	svc.HandleStaffSystemHealth(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/system/health", nil, StaffPrincipal{StaffID: id.NewV7(), Role: "ops"}, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("HandleStaffSystemHealth 应返 200，实际 %d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("JSON 解析失败: %v", err)
	}
	probes, ok := payload["probes"].(map[string]any)
	if !ok {
		t.Fatalf("缺少 probes 对象: %+v", payload)
	}
	for _, key := range []string{"total_samples", "target_count", "total", "targets_total", "targets_healthy", "targets_degraded", "targets_down"} {
		if _, exists := probes[key]; !exists {
			t.Fatalf("probes 缺少字段 %q: %+v", key, probes)
		}
	}
}
