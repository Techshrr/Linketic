package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func reqPrincipalEmpty() httpapi.AuthPrincipal {
	return httpapi.AuthPrincipal{}
}

func openV9SettingsTestSvc(t *testing.T) *Service {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 V9 系统设置集成测试：未设置 POSTGRES_DSN（请指向 linketic_test 库）")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	svc, pool := openStaffV8TestSvc(t)
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 23)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		AppEnv:       "test",
		BrandName:    "Linketic",
		WebOrigin:    "http://127.0.0.1:4321",
		AppOrigin:    "http://127.0.0.1:5173",
		StaffOrigin:  "http://127.0.0.1:5174",
		ShortHost:    "s.gojet.test",
		FileHost:     "f.content.test",
		MailMode:     "mailpit",
		SMTPTestHost: "127.0.0.1",
		SMTPTestPort: 10259,
		MailFrom:     "noreply@linketic.test",
		SupportEmail: "support@linketic.test",
		AbuseEmail:   "abuse@linketic.test",
		BillingMode:  "fixture",
	}
	svc.Cipher = cip
	svc.Config = cfg
	setSvc := settings.NewService(pool, cip, cfg)
	setSvc.MailDir = filepath.Join("..", "..", "product", "mail")
	setSvc.LegalDir = filepath.Join("..", "..", "product", "legal")
	svc.Settings = setSvc
	return svc
}

func TestV9OverviewAndSystemSettings(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	// 跨包并行测试互斥锁：序列化对全局单例表 system_settings 的读写与清理（LIFO：先注册解锁，再注册 DELETE）
	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock(781234901234567)`); err != nil {
		lockConn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234567)`)
		lockConn.Release()
	})

	superID, secID := id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	testDocVer := "v9-test-" + sfx

	// 保存原套餐 limits 便于测试后还原，不留脏数据
	var origPlanID string
	var origLimits, origPrices []byte
	if err := pool.QueryRow(ctx, `SELECT id, limits, prices FROM plan_versions WHERE tier = 'lite' ORDER BY revision DESC LIMIT 1`).Scan(&origPlanID, &origLimits, &origPrices); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key IN ('general','appearance','mail','payments','legal','seo','storage','domains','security','operations')`)
		_, _ = pool.Exec(bg, `DELETE FROM mail_template_overrides WHERE template_key = 'welcome'`)
		_, _ = pool.Exec(bg, `DELETE FROM legal_doc_overrides WHERE slug = 'privacy'`)
		_, _ = pool.Exec(bg, `DELETE FROM legal_versions WHERE version = $1`, testDocVer)
		_, _ = pool.Exec(bg, `UPDATE plan_versions SET limits = $2, prices = $3 WHERE id = $1`, origPlanID, origLimits, origPrices)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2)`, superID, secID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1, $2)`, superID, secID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, 'V9超管')`, superID, "v9-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'security', true, 'V9安全')`, secID, "v9-sec-"+sfx); err != nil {
		t.Fatal(err)
	}

	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "v9-super-" + sfx, DisplayName: "V9超管"}
	pSec := StaffPrincipal{StaffID: secID, Role: "security", Subject: "v9-sec-" + sfx, DisplayName: "V9安全"}

	// 1. 总览 KPI 所有员工可读
	recOv := httptest.NewRecorder()
	svc.HandleOverview(recOv, reqWithStaff(http.MethodGet, "/api/v1/staff/overview", nil, pSec, nil))
	if recOv.Code != http.StatusOK || !strings.Contains(recOv.Body.String(), `"settings_summary"`) {
		t.Fatalf("总览 KPI 读取失败: %d %s", recOv.Code, recOv.Body.String())
	}

	// 2. 非超管修改系统设置 -> 403
	recDeny := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recDeny, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{"brand_name": "Hack", "allow_registration": false}, pSec, nil))
	if recDeny.Code != http.StatusForbidden {
		t.Fatalf("非超管修改 general 设置应返 403，实际 %d", recDeny.Code)
	}

	// 3. 超管写入 general 含加密密钥 -> GET 仅返 has_* 布尔，绝不泄密文/明文；留空保留；clear 清空
	recPutGen := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recPutGen, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{
		"brand_name":           "Linketic 测试品牌",
		"support_email":        "help@linketic.test",
		"abuse_email":          "abuse@linketic.test",
		"allow_registration":   false,
		"auth_mode":            "live",
		"google_enabled":       true,
		"google_client_id":     "gid-123",
		"google_client_secret": "super-secret-oauth-value",
	}, pSuper, nil))
	if recPutGen.Code != http.StatusOK {
		t.Fatalf("保存 general 设置失败: %d %s", recPutGen.Code, recPutGen.Body.String())
	}
	if strings.Contains(recPutGen.Body.String(), "super-secret-oauth-value") || !strings.Contains(recPutGen.Body.String(), `"has_google_client_secret":true`) {
		t.Fatalf("general 设置响应泄漏明文或缺少 has_google_client_secret: %s", recPutGen.Body.String())
	}
	if svc.Settings.IsRegistrationAllowed(ctx) {
		t.Fatal("allow_registration=false 后 IsRegistrationAllowed 应返回 false")
	}

	// 空密码保留原密文
	recKeep := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recKeep, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{
		"brand_name":           "Linketic 测试品牌",
		"allow_registration":   true,
		"auth_mode":            "live",
		"google_enabled":       true,
		"google_client_id":     "gid-123",
		"google_client_secret": "",
	}, pSuper, nil))
	if !strings.Contains(recKeep.Body.String(), `"has_google_client_secret":true`) {
		t.Fatalf("空密钥提交应保留原密文: %s", recKeep.Body.String())
	}
	// clear_* 显式清空
	recClear := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recClear, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{
		"brand_name":                 "Linketic 测试品牌",
		"allow_registration":         true,
		"auth_mode":                  "live",
		"google_enabled":             false,
		"clear_google_client_secret": true,
	}, pSuper, nil))
	if !strings.Contains(recClear.Body.String(), `"has_google_client_secret":false`) {
		t.Fatalf("clear_google_client_secret 应清空密钥: %s", recClear.Body.String())
	}

	// 4. 邮件模板列表、覆盖、预览与重置
	recTplList := httptest.NewRecorder()
	svc.HandleListMailTemplates(recTplList, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/mail-templates", nil, pSuper, nil))
	if recTplList.Code != http.StatusOK || !strings.Contains(recTplList.Body.String(), `"ticket_created"`) {
		t.Fatalf("模板列表异常: %d", recTplList.Code)
	}
	recTplPut := httptest.NewRecorder()
	svc.HandleUpdateMailTemplate(recTplPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/mail-templates/welcome", map[string]any{
		"subject": "欢迎来到 {brand} 测试版",
		"body":    "你好，欢迎体验 {brand}。",
		"cta":     "立即进入",
	}, pSuper, map[string]string{"key": "welcome"}))
	if recTplPut.Code != http.StatusOK || !strings.Contains(recTplPut.Body.String(), `"customized":true`) {
		t.Fatalf("更新模板覆盖失败: %d %s", recTplPut.Code, recTplPut.Body.String())
	}
	recTplPrev := httptest.NewRecorder()
	svc.HandlePreviewMailTemplate(recTplPrev, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/mail-templates/welcome/preview", map[string]any{
		"subject": "预览 {brand}",
		"body":    "欢迎体验 {brand} 预览。",
		"cta":     "打开",
	}, pSuper, map[string]string{"key": "welcome"}))
	if recTplPrev.Code != http.StatusOK || !strings.Contains(recTplPrev.Body.String(), "Linketic 测试品牌") {
		t.Fatalf("模板预览失败: %d %s", recTplPrev.Code, recTplPrev.Body.String())
	}
	recTplReset := httptest.NewRecorder()
	svc.HandleResetMailTemplate(recTplReset, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/mail-templates/welcome/reset", nil, pSuper, map[string]string{"key": "welcome"}))
	if recTplReset.Code != http.StatusOK || !strings.Contains(recTplReset.Body.String(), `"customized":false`) {
		t.Fatalf("重置模板失败: %d %s", recTplReset.Code, recTplReset.Body.String())
	}

	// 5. 邮件设置写入 + 支付设置脱敏
	recMailPut := httptest.NewRecorder()
	svc.HandleUpdateMailSettings(recMailPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/mail", map[string]any{
		"mail_mode":      "smtp",
		"mail_from":      "noreply@example.com",
		"smtp_host":      "smtp.example.com",
		"smtp_port":      587,
		"smtp_username":  "user",
		"smtp_password":  "smtp-secret-xyz",
		"smtp_starttls":  true,
		"smtp_test_host": "127.0.0.1",
		"smtp_test_port": 10259,
	}, pSuper, nil))
	if recMailPut.Code != http.StatusOK || strings.Contains(recMailPut.Body.String(), "smtp-secret-xyz") || !strings.Contains(recMailPut.Body.String(), `"has_smtp_password":true`) {
		t.Fatalf("邮件设置脱敏异常: %d %s", recMailPut.Code, recMailPut.Body.String())
	}
	recPayPut := httptest.NewRecorder()
	svc.HandleUpdatePaymentSettings(recPayPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/payments", map[string]any{
		"billing_mode":        "sandbox",
		"allow_paid_checkout": false,
		"stripe_secret_key":   "sk_test_secret_abc",
		"stripe_price_map":    map[string]string{"pro:month": "price_123"},
	}, pSuper, nil))
	if recPayPut.Code != http.StatusOK || strings.Contains(recPayPut.Body.String(), "sk_test_secret_abc") || !strings.Contains(recPayPut.Body.String(), `"has_stripe_secret_key":true`) {
		t.Fatalf("支付设置脱敏异常: %d %s", recPayPut.Code, recPayPut.Body.String())
	}

	// 6. 套餐更新同步数据库
	var newLimits map[string]any
	_ = json.Unmarshal(origLimits, &newLimits)
	newLimits["domains"] = 5
	recPlan := httptest.NewRecorder()
	svc.HandleUpdateAdminPlan(recPlan, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/plans/"+origPlanID, map[string]any{
		"limits": newLimits,
		"prices": map[string]any{"CNY": map[string]any{"month": 4900, "year": 49000}},
	}, pSuper, map[string]string{"id": origPlanID}))
	if recPlan.Code != http.StatusOK || !strings.Contains(recPlan.Body.String(), `"domains":5`) {
		t.Fatalf("套餐修改失败: %d %s", recPlan.Code, recPlan.Body.String())
	}

	// 7. 法律主体变量 + 文档发布同步 legal_versions 与公开只读接口
	recLegalVars := httptest.NewRecorder()
	svc.HandleUpdateLegalSettings(recLegalVars, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal", map[string]any{
		"operator":        "测试运营主体有限公司",
		"effective_date":  "2026-12-26",
		"version":         "v0.9",
		"privacy_contact": "privacy@linketic.test",
	}, pSuper, nil))
	if recLegalVars.Code != http.StatusOK {
		t.Fatalf("更新法律主体变量失败: %d %s", recLegalVars.Code, recLegalVars.Body.String())
	}
	// 模拟本次校验上线前已经发布的历史快照，草稿不能覆盖官网当前正文。
	oldVer := testDocVer + "-old"
	oldID := id.NewV7()
	if _, err := pool.Exec(ctx, `INSERT INTO legal_versions (id,document,version,digest,content_key,title,rendered_markdown,is_immutable,effective_at) VALUES ($1,'privacy',$2,$3,$4,'隐私政策','联系 old@example.org',true,now())`, oldID, oldVer, strings.Repeat("a", 64), "legal:privacy:"+oldVer); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = pool.Exec(ctx, `DELETE FROM legal_versions WHERE id=$1`, oldID) }()
	checkWarning := func(want bool) {
		t.Helper()
		rec := httptest.NewRecorder()
		svc.HandleGetLegalSettings(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/legal", nil, pSuper, nil))
		var response struct {
			Warnings map[string]string `json:"published_warnings"`
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &response) != nil || response.Warnings == nil {
			t.Fatalf("读取快照检查失败: %d", rec.Code)
		}
		msg := response.Warnings["privacy"]
		if want && (!strings.Contains(msg, oldVer) || !strings.Contains(msg, "示例邮箱")) || !want && msg != "" {
			t.Fatalf("快照告警错误: %q", msg)
		}
	}
	recDraft := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recDraft, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal/docs/privacy", map[string]any{"title": "隐私政策", "version": testDocVer, "markdown": "联系 support@example.com", "published": false}, pSuper, map[string]string{"slug": "privacy"}))
	if recDraft.Code != 200 {
		t.Fatalf("未允许保存草稿: %d", recDraft.Code)
	}
	checkWarning(true)
	recExample := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recExample, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal/docs/privacy", map[string]any{
		"title": "隐私政策", "markdown": "联系 support@example.com", "version": testDocVer, "published": true,
	}, pSuper, map[string]string{"slug": "privacy"}))
	if recExample.Code != http.StatusBadRequest || !strings.Contains(recExample.Body.String(), "示例邮箱") {
		t.Fatalf("示例邮箱未被拦截: %s", recExample.Body.String())
	}
	checkWarning(true)
	recDocPub := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recDocPub, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal/docs/privacy", map[string]any{
		"title":     "隐私政策（V9测试）",
		"version":   testDocVer,
		"markdown":  "## 一、运营主体\n\n本服务由 {{operator}} 提供，联系邮箱 {{privacy_contact}}。版本 {{version}}。",
		"published": true,
	}, pSuper, map[string]string{"slug": "privacy"}))
	if recDocPub.Code != http.StatusOK || !strings.Contains(recDocPub.Body.String(), "测试运营主体有限公司") {
		t.Fatalf("发布法律文档失败: %d %s", recDocPub.Code, recDocPub.Body.String())
	}
	var verExists bool
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM legal_versions WHERE document = 'privacy' AND version = $1)`, testDocVer).Scan(&verExists)
	if !verExists {
		t.Fatal("发布法律文档后未同步写入 legal_versions")
	}
	recPublic := httptest.NewRecorder()
	svc.HandlePublicLegalDoc(recPublic, reqWithUser(http.MethodGet, "/api/v1/legal/public/privacy", nil, reqPrincipalEmpty(), "", nil, map[string]string{"slug": "privacy"}))
	if !strings.Contains(recPublic.Body.String(), "版本 "+testDocVer+"。") || recPublic.Code != http.StatusOK || !strings.Contains(recPublic.Body.String(), `"published":true`) || !strings.Contains(recPublic.Body.String(), "测试运营主体有限公司") {
		t.Fatalf("公开法律文档接口返回异常: %d %s", recPublic.Code, recPublic.Body.String())
	}
	checkWarning(false)
	var oldText string
	if err := pool.QueryRow(ctx, `SELECT rendered_markdown FROM legal_versions WHERE id=$1`, oldID).Scan(&oldText); err != nil || oldText != "联系 old@example.org" {
		t.Fatalf("历史快照未保留: %v", err)
	}
	// 7.1 未解析 {{...}} 占位符禁止正式发布 (400 unresolved_legal_tokens)
	recUnres := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recUnres, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal/docs/privacy", map[string]any{
		"title":     "含占位符",
		"version":   testDocVer + "-bad",
		"markdown":  "主体 {{unknown_legal_token}}。",
		"published": true,
	}, pSuper, map[string]string{"slug": "privacy"}))
	if recUnres.Code != http.StatusBadRequest || !strings.Contains(recUnres.Body.String(), "unresolved_legal_tokens") {
		t.Fatalf("含未解析占位符的文档必须拒绝发布 400: %d %s", recUnres.Code, recUnres.Body.String())
	}
	// 7.2 已发布版本不可原地篡改 (409 version_immutable)
	recMut := httptest.NewRecorder()
	svc.HandleUpdateLegalDoc(recMut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/legal/docs/privacy", map[string]any{
		"title":     "隐私政策（篡改尝试）",
		"version":   testDocVer,
		"markdown":  "## 被原地改写的正文",
		"published": true,
	}, pSuper, map[string]string{"slug": "privacy"}))
	if recMut.Code != http.StatusConflict || !strings.Contains(recMut.Body.String(), "version_immutable") {
		t.Fatalf("同版本号修改已发布法律正文应返 409 version_immutable: %d %s", recMut.Code, recMut.Body.String())
	}
	// 未发布文档返回 200 published:false
	recUnpub := httptest.NewRecorder()
	svc.HandlePublicLegalDoc(recUnpub, reqWithUser(http.MethodGet, "/api/v1/legal/public/sla", nil, reqPrincipalEmpty(), "", nil, map[string]string{"slug": "sla"}))
	if recUnpub.Code != http.StatusOK || !strings.Contains(recUnpub.Body.String(), `"published":false`) {
		t.Fatalf("未发布文档应返回 200 published:false，实际 %d %s", recUnpub.Code, recUnpub.Body.String())
	}

	// 8. 第 8 模块 SEO 与推广设置：非超管 403、非法路径 400、超管保存与公开 /api/v1/seo 同步
	recSEODeny := httptest.NewRecorder()
	svc.HandleUpdateSEOSettings(recSEODeny, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/seo", map[string]any{"site_title": "Hack", "twitter_card": "summary_large_image"}, pSec, nil))
	if recSEODeny.Code != http.StatusForbidden {
		t.Fatalf("非超管修改 SEO 设置应返 403，实际 %d", recSEODeny.Code)
	}
	recSEOBadPath := httptest.NewRecorder()
	svc.HandleUpdateSEOSettings(recSEOBadPath, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/seo", map[string]any{
		"site_title":     "Linketic SEO",
		"twitter_card":   "summary_large_image",
		"allow_indexing": true,
		"page_overrides": []map[string]string{{"path": "/../admin", "title": "非法"}},
	}, pSuper, nil))
	if recSEOBadPath.Code != http.StatusBadRequest {
		t.Fatalf("非法覆盖路径应返 400，实际 %d %s", recSEOBadPath.Code, recSEOBadPath.Body.String())
	}
	recSEOOK := httptest.NewRecorder()
	svc.HandleUpdateSEOSettings(recSEOOK, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/seo", map[string]any{
		"site_title":               "Linketic · V9 SEO 实测",
		"title_template":           "{title} · Linketic",
		"meta_keywords":            "短链接,V9,SEO",
		"meta_description":         "V9 SEO 实测描述",
		"og_image_url":             "/og-card.png",
		"twitter_card":             "summary_large_image",
		"canonical_origin":         "https://www.linketic.com",
		"allow_indexing":           true,
		"allow_ai_crawlers":        true,
		"google_site_verification": "g-verify-token",
		"page_overrides":           []map[string]string{{"path": "/pricing/", "title": "定价方案", "keywords": "定价", "description": "价格透明"}},
	}, pSuper, nil))
	if recSEOOK.Code != http.StatusOK || !strings.Contains(recSEOOK.Body.String(), `"path":"/pricing"`) {
		t.Fatalf("保存 SEO 设置失败: %d %s", recSEOOK.Code, recSEOOK.Body.String())
	}
	recPubSEO := httptest.NewRecorder()
	svc.HandlePublicSEO(recPubSEO, reqWithUser(http.MethodGet, "/api/v1/seo", nil, reqPrincipalEmpty(), "", nil, nil))
	if recPubSEO.Code != http.StatusOK || !strings.Contains(recPubSEO.Body.String(), "Linketic · V9 SEO 实测") || !strings.Contains(recPubSEO.Body.String(), "g-verify-token") {
		t.Fatalf("公开 /api/v1/seo 返回异常: %d %s", recPubSEO.Code, recPubSEO.Body.String())
	}
	recOv2 := httptest.NewRecorder()
	svc.HandleOverview(recOv2, reqWithStaff(http.MethodGet, "/api/v1/staff/overview", nil, pSec, nil))
	if !strings.Contains(recOv2.Body.String(), `"allow_indexing":true`) || !strings.Contains(recOv2.Body.String(), `"seo_title":"Linketic · V9 SEO 实测"`) {
		t.Fatalf("总览 settings_summary 缺少 SEO 字段: %s", recOv2.Body.String())
	}

	// 9. 其余 4 大模块（storage / domains / security / operations）读写脱敏与非超管 403
	recStDeny := httptest.NewRecorder()
	svc.HandleUpdateStorageSettings(recStDeny, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/storage", map[string]any{"default_redirect_code": "302"}, pSec, nil))
	if recStDeny.Code != http.StatusForbidden {
		t.Fatalf("非超管写 storage 应返 403，实际 %d", recStDeny.Code)
	}
	recStBadURL := httptest.NewRecorder()
	svc.HandleUpdateStorageSettings(recStBadURL, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/storage", map[string]any{
		"s3_endpoint":            "http://minio:9000",
		"s3_public_endpoint":     "ftp://bad.example.com",
		"s3_bucket":              "bucket-v9",
		"signed_url_ttl_seconds": 300,
		"max_upload_mb":          500,
		"default_redirect_code":  "302",
		"default_slug_length":    6,
	}, pSuper, nil))
	if recStBadURL.Code != http.StatusBadRequest {
		t.Fatalf("非法 s3_public_endpoint 应返 400，实际 %d %s", recStBadURL.Code, recStBadURL.Body.String())
	}
	recStOK := httptest.NewRecorder()
	svc.HandleUpdateStorageSettings(recStOK, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/storage", map[string]any{
		"s3_endpoint":            "http://minio:9000",
		"s3_public_endpoint":     "https://s3.example.com/",
		"s3_bucket":              "bucket-v9",
		"s3_region":              "us-east-1",
		"s3_secret_access_key":   "s3-super-secret",
		"signed_url_ttl_seconds": 600,
		"max_upload_mb":          250,
		"blocked_extensions":     []string{"exe", "bat"},
		"default_redirect_code":  "301",
		"default_slug_length":    7,
		"allow_custom_slug":      true,
		"enable_burn_after_read": true,
	}, pSuper, nil))
	if recStOK.Code != http.StatusOK || strings.Contains(recStOK.Body.String(), "s3-super-secret") || !strings.Contains(recStOK.Body.String(), `"has_s3_secret_access_key":true`) || !strings.Contains(recStOK.Body.String(), `"s3_public_endpoint":"https://s3.example.com"`) {
		t.Fatalf("storage 保存或脱敏异常: %d %s", recStOK.Code, recStOK.Body.String())
	}
	effS3, err := svc.Settings.EffectiveStorageConfig(ctx)
	if err != nil || effS3.Endpoint != "http://minio:9000" || effS3.PublicEndpoint != "https://s3.example.com" {
		t.Fatalf("EffectiveStorageConfig 应同时返回内网 Endpoint 与公网 PublicEndpoint: %+v err=%v", effS3, err)
	}

	recDomOK := httptest.NewRecorder()
	svc.HandleUpdateDomainsSettings(recDomOK, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/domains", map[string]any{
		"domain_mode":           "cloudflare",
		"short_host":            "s.example.com",
		"file_host":             "f.example.com",
		"saas_target":           "edge.example.com",
		"cloudflare_api_token":  "cf-secret-token",
		"reserved_root_domains": []string{"example.com"},
	}, pSuper, nil))
	if recDomOK.Code != http.StatusOK || strings.Contains(recDomOK.Body.String(), "cf-secret-token") || !strings.Contains(recDomOK.Body.String(), `"has_cloudflare_api_token":true`) {
		t.Fatalf("domains 保存或脱敏异常: %d %s", recDomOK.Code, recDomOK.Body.String())
	}

	recSecOK := httptest.NewRecorder()
	svc.HandleUpdateSecuritySettings(recSecOK, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/security", map[string]any{
		"threat_mode":                  "webrisk",
		"webrisk_api_key":              "wr-secret-key",
		"filescan_mode":                "http",
		"filescan_http_token":          "fs-secret-tok",
		"auto_review_on_create":        true,
		"auto_review_on_target_change": true,
		"blocked_domains":              []string{"evil.example"},
		"blocked_ips":                  []string{"203.0.113.9"},
	}, pSuper, nil))
	if recSecOK.Code != http.StatusOK || strings.Contains(recSecOK.Body.String(), "wr-secret-key") || strings.Contains(recSecOK.Body.String(), "fs-secret-tok") || !strings.Contains(recSecOK.Body.String(), `"has_webrisk_api_key":true`) {
		t.Fatalf("security 保存或脱敏异常: %d %s", recSecOK.Code, recSecOK.Body.String())
	}

	recOpsDeny := httptest.NewRecorder()
	svc.HandleUpdateOperationsSettings(recOpsDeny, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/operations", map[string]any{"tickets_enabled": false}, pSec, nil))
	if recOpsDeny.Code != http.StatusForbidden {
		t.Fatalf("非超管写 operations 应返 403，实际 %d", recOpsDeny.Code)
	}
	recOpsOK := httptest.NewRecorder()
	svc.HandleUpdateOperationsSettings(recOpsOK, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/operations", map[string]any{
		"tickets_enabled":            false,
		"tickets_rate_limit_per_10m": 10,
		"tickets_default_priority":   "high",
		"tickets_auto_close_days":    14,
		"tickets_notify_created":     false,
		"tickets_notify_replied":     true,
		"tickets_notify_resolved":    true,
		"trash_retention_days":       30,
		"analytics_retention_days":   365,
		"audit_retention_days":       1095,
	}, pSuper, nil))
	if recOpsOK.Code != http.StatusOK || !strings.Contains(recOpsOK.Body.String(), `"tickets_enabled":false`) {
		t.Fatalf("operations 保存失败: %d %s", recOpsOK.Code, recOpsOK.Body.String())
	}

	// 运行时对接：tickets_enabled=false 时客户提单返回 403 tickets_disabled
	recTicketBlocked := httptest.NewRecorder()
	svc.HandleCreateCustomerTicket(recTicketBlocked, reqWithUser(
		http.MethodPost, "/api/v1/tickets",
		map[string]any{"category": "support", "title": "停用测试", "description": "工单开关关闭后应被拒绝。"},
		reqPrincipalEmpty(), "127.0.0.1:1000", nil, nil,
	))
	if recTicketBlocked.Code != http.StatusForbidden || !strings.Contains(recTicketBlocked.Body.String(), "tickets_disabled") {
		t.Fatalf("tickets_enabled=false 时应返 403 tickets_disabled，实际 %d %s", recTicketBlocked.Code, recTicketBlocked.Body.String())
	}

	// 总览 settings_summary 含全部新字段
	recOv3 := httptest.NewRecorder()
	svc.HandleOverview(recOv3, reqWithStaff(http.MethodGet, "/api/v1/staff/overview", nil, pSec, nil))
	for _, want := range []string{`"domain_mode":"cloudflare"`, `"threat_mode":"webrisk"`, `"tickets_enabled":false`, `"maintenance_mode"`} {
		if !strings.Contains(recOv3.Body.String(), want) {
			t.Fatalf("总览 settings_summary 缺少 %s: %s", want, recOv3.Body.String())
		}
	}
}

func TestV160AppearanceAndOneTapHandlersUnit(t *testing.T) {
	cfg := config.Config{
		AppEnv:             "test",
		BrandName:          "Linketic",
		AuthMode:           "live",
		GoogleClientID:     "gid-handler-test",
		EnableGoogleOneTap: true,
	}
	svc := &Service{
		Config:   cfg,
		Settings: settings.NewService(nil, nil, cfg),
	}
	pOps := StaffPrincipal{StaffID: id.NewV7(), Role: "ops", Subject: "ops-ap"}
	pSec := StaffPrincipal{StaffID: id.NewV7(), Role: "security", Subject: "sec-ap"}
	pFin := StaffPrincipal{StaffID: id.NewV7(), Role: "finance", Subject: "fin-ap"}
	pSuper := StaffPrincipal{StaffID: id.NewV7(), Role: "super_admin", Subject: "super-ap"}

	// ops / security 可读，finance 403
	for _, p := range []StaffPrincipal{pOps, pSec, pSuper} {
		rec := httptest.NewRecorder()
		svc.HandleGetAppearanceSettings(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/appearance", nil, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("角色 %s 应可读外观设置: %d %s", p.Role, rec.Code, rec.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out["theme_default"] != "system" || out["allow_user_theme_switch"] != true {
			t.Fatalf("默认外观返回不符: %#v", out)
		}
		stage, ok := out["auth_stage"].(map[string]any)
		if !ok || stage["enabled"] != true {
			t.Fatalf("默认外观缺少 auth_stage.enabled=true: %#v", out["auth_stage"])
		}
	}
	recFin := httptest.NewRecorder()
	svc.HandleGetAppearanceSettings(recFin, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/appearance", nil, pFin, nil))
	if recFin.Code != http.StatusForbidden {
		t.Fatalf("finance 读取外观设置应返 403，实际 %d", recFin.Code)
	}

	// 非超管写入/重置 -> 403
	for _, p := range []StaffPrincipal{pOps, pSec, pFin} {
		recPut := httptest.NewRecorder()
		svc.HandleUpdateAppearanceSettings(recPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/appearance", map[string]any{"theme_default": "dark", "allow_user_theme_switch": false}, p, nil))
		if recPut.Code != http.StatusForbidden {
			t.Fatalf("非超管 %s 修改外观应返 403，实际 %d", p.Role, recPut.Code)
		}
		recReset := httptest.NewRecorder()
		svc.HandleResetAppearanceSettings(recReset, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/appearance/reset", nil, p, nil))
		if recReset.Code != http.StatusForbidden {
			t.Fatalf("非超管 %s 重置外观应返 403，实际 %d", p.Role, recReset.Code)
		}
	}

	// 超管提交未知字段/错误 JSON -> 400 且不透传英文 encoding/json 详情
	recBadJSON := httptest.NewRecorder()
	svc.HandleUpdateAppearanceSettings(recBadJSON, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/appearance", map[string]any{"unknown_field": 123}, pSuper, nil))
	if recBadJSON.Code != http.StatusBadRequest || strings.Contains(strings.ToLower(recBadJSON.Body.String()), "unknown field") {
		t.Fatalf("未知字段应返固定中文 400，实际 %d %s", recBadJSON.Code, recBadJSON.Body.String())
	}

	// 超管提交非法主题或超长/控制字符 auth_stage -> 400
	recBadTheme := httptest.NewRecorder()
	svc.HandleUpdateAppearanceSettings(recBadTheme, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/appearance", map[string]any{"theme_default": "purple", "allow_user_theme_switch": true}, pSuper, nil))
	if recBadTheme.Code != http.StatusBadRequest {
		t.Fatalf("非法 theme_default 应返 400，实际 %d %s", recBadTheme.Code, recBadTheme.Body.String())
	}
	recBadStage := httptest.NewRecorder()
	svc.HandleUpdateAppearanceSettings(recBadStage, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/appearance", map[string]any{
		"theme_default":           "light",
		"allow_user_theme_switch": true,
		"auth_stage":              map[string]any{"enabled": true, "badge": strings.Repeat("超", 41)},
	}, pSuper, nil))
	if recBadStage.Code != http.StatusBadRequest {
		t.Fatalf("超长 auth_stage.badge 应返 400，实际 %d %s", recBadStage.Code, recBadStage.Body.String())
	}
	recCtrlStage := httptest.NewRecorder()
	svc.HandleUpdateAppearanceSettings(recCtrlStage, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/appearance", map[string]any{
		"theme_default":           "light",
		"allow_user_theme_switch": true,
		"auth_stage":              map[string]any{"enabled": true, "preview_host": "go.test\nInjected"},
	}, pSuper, nil))
	if recCtrlStage.Code != http.StatusBadRequest {
		t.Fatalf("含控制字符 auth_stage.preview_host 应返 400，实际 %d %s", recCtrlStage.Code, recCtrlStage.Body.String())
	}

	// HandleGetGeneralSettings 返回有效注册开关与 One Tap 字段
	recGen := httptest.NewRecorder()
	svc.HandleGetGeneralSettings(recGen, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/general", nil, pSec, nil))
	if recGen.Code != http.StatusOK {
		t.Fatalf("读取 general 失败: %d %s", recGen.Code, recGen.Body.String())
	}
	var genOut map[string]any
	if err := json.Unmarshal(recGen.Body.Bytes(), &genOut); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"allow_registration", "effective_allow_registration", "public_registration_flag", "google_onetap_pages", "effective_google_onetap_pages"} {
		if _, ok := genOut[k]; !ok {
			t.Fatalf("general 响应缺少字段 %q: %#v", k, genOut)
		}
	}

	// bootstrap.js 输出 site_appearance
	router := mountPublicBrandAssetRouter(svc)
	recJS := httptest.NewRecorder()
	router.ServeHTTP(recJS, httptest.NewRequest(http.MethodGet, "/brand-assets/bootstrap.js", nil))
	if recJS.Code != http.StatusOK || !strings.Contains(recJS.Body.String(), `"site_appearance":{"theme_default":"system","allow_user_theme_switch":true,"auth_stage":{"enabled":true,"badge":"","headline":"","description":"","preview_host":"","preview_path":"","guarantees":[]}}`) {
		t.Fatalf("bootstrap.js 缺少完整 site_appearance（含 auth_stage）: code=%d body=%s", recJS.Code, recJS.Body.String())
	}
}
