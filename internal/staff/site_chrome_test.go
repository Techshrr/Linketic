package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func newSiteChromeUnitService() *Service {
	cfg := config.Config{
		AppEnv:       "test",
		BrandName:    "Linketic",
		WebOrigin:    "https://www.linketic.example",
		AppOrigin:    "https://app.linketic.example",
		StaffOrigin:  "https://admin.linketic.example",
		SupportEmail: "support@linketic.example",
		AbuseEmail:   "abuse@linketic.example",
	}
	setSvc := settings.NewService(nil, nil, cfg)
	setSvc.LegalDir = filepath.Join("..", "..", "product", "legal")
	return &Service{
		Config:   cfg,
		Settings: setSvc,
	}
}

func TestSiteChromeHandlersPermissionsAndDefaults(t *testing.T) {
	svc := newSiteChromeUnitService()
	pOps := StaffPrincipal{StaffID: id.NewV7(), Role: "ops", Subject: "ops-u"}
	pSec := StaffPrincipal{StaffID: id.NewV7(), Role: "security", Subject: "sec-u"}
	pFin := StaffPrincipal{StaffID: id.NewV7(), Role: "finance", Subject: "fin-u"}
	pSuper := StaffPrincipal{StaffID: id.NewV7(), Role: "super_admin", Subject: "super-u"}

	// ops 与 security 可读导航设置
	for _, p := range []StaffPrincipal{pOps, pSec, pSuper} {
		rec := httptest.NewRecorder()
		svc.HandleGetNavigationSettings(rec, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/navigation", nil, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("角色 %s 应可读导航设置，实际=%d body=%s", p.Role, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body["site_mode"] != "live" {
			t.Fatalf("默认 site_mode 应为 live，实际=%v", body["site_mode"])
		}
		if _, hasMeta := body["runtime_meta"]; !hasMeta {
			t.Fatalf("响应应包含 runtime_meta: %s", rec.Body.String())
		}
		if _, hasICP := body["icp_number"]; !hasICP {
			t.Fatalf("响应应包含 icp_number: %s", rec.Body.String())
		}
		if _, hasPS := body["public_security_beian"]; !hasPS {
			t.Fatalf("响应应包含 public_security_beian: %s", rec.Body.String())
		}
		if _, hasTL := body["telecom_license"]; !hasTL {
			t.Fatalf("响应应包含 telecom_license: %s", rec.Body.String())
		}
		footerMap, ok := body["footer"].(map[string]any)
		if !ok {
			t.Fatalf("响应 footer 应为对象: %s", rec.Body.String())
		}
		if _, hasTLU := footerMap["telecom_license_url"]; !hasTLU {
			t.Fatalf("footer 响应应包含 telecom_license_url: %s", rec.Body.String())
		}
	}

	// finance 无权读取导航设置
	recFin := httptest.NewRecorder()
	svc.HandleGetNavigationSettings(recFin, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/navigation", nil, pFin, nil))
	if recFin.Code != http.StatusForbidden {
		t.Fatalf("finance 无权读取导航设置应返 403，实际=%d", recFin.Code)
	}

	// 非 super_admin 修改与恢复默认均返 403
	for _, p := range []StaffPrincipal{pOps, pSec, pFin} {
		recPut := httptest.NewRecorder()
		svc.HandleUpdateNavigationSettings(recPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/navigation", settings.DefaultSiteChrome("Linketic"), p, nil))
		if recPut.Code != http.StatusForbidden {
			t.Fatalf("非超管 %s 修改导航应返 403，实际=%d", p.Role, recPut.Code)
		}
		recReset := httptest.NewRecorder()
		svc.HandleResetNavigationSettings(recReset, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/navigation/reset", nil, p, nil))
		if recReset.Code != http.StatusForbidden {
			t.Fatalf("非超管 %s 重置导航应返 403，实际=%d", p.Role, recReset.Code)
		}
	}

	// super_admin 提交危险链接应在参数校验层返回 400
	bad := settings.DefaultSiteChrome("Linketic")
	bad.HeaderNav.Links = []settings.NavLinkItem{{Label: "恶意", Href: "javascript:alert(1)", Visible: true}}
	recBad := httptest.NewRecorder()
	svc.HandleUpdateNavigationSettings(recBad, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/navigation", bad, pSuper, nil))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("javascript: 协议应返回 400，实际=%d body=%s", recBad.Code, recBad.Body.String())
	}

	// telecom_license_url 危险协议校验与合法地址校验
	badTL := settings.DefaultSiteChrome("Linketic")
	badTL.Footer.TelecomLicenseURL = "javascript:alert(1)"
	recBadTL := httptest.NewRecorder()
	svc.HandleUpdateNavigationSettings(recBadTL, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/navigation", badTL, pSuper, nil))
	if recBadTL.Code != http.StatusBadRequest {
		t.Fatalf("telecom_license_url 使用 javascript: 协议应返回 400，实际=%d body=%s", recBadTL.Code, recBadTL.Body.String())
	}
	goodTL := settings.DefaultSiteChrome("Linketic")
	goodTL.Footer.TelecomLicenseURL = "  https://tsm.miit.gov.cn/example  "
	validatedTL, err := settings.ValidateSiteChrome(goodTL)
	if err != nil {
		t.Fatalf("合法 telecom_license_url 校验失败: %v", err)
	}
	if validatedTL.Footer.TelecomLicenseURL != "https://tsm.miit.gov.cn/example" {
		t.Fatalf("telecom_license_url 应 trim，实际=%q", validatedTL.Footer.TelecomLicenseURL)
	}

	// GeneralValue.TelecomLicense 校验：超 120 字符与控制字符拒绝，正常值可 JSON 往返
	var gv settings.GeneralValue
	if err := json.Unmarshal([]byte(`{"brand_name":"Linketic"}`), &gv); err != nil {
		t.Fatal(err)
	}
	if gv.TelecomLicense != "" {
		t.Fatalf("旧行缺少 telecom_license 时应默认为空字符串，实际=%q", gv.TelecomLicense)
	}
	if _, _, err := svc.Settings.SaveGeneral(context.Background(), settings.GeneralValue{
		BrandName:      "Linketic",
		TelecomLicense: "京B2-2026\n0001",
	}, nil, nil, false, false, nil); err == nil {
		t.Fatalf("包含控制字符的 telecom_license 应被拒绝")
	}
	if _, _, err := svc.Settings.SaveGeneral(context.Background(), settings.GeneralValue{
		BrandName:      "Linketic",
		TelecomLicense: strings.Repeat("许", 121),
	}, nil, nil, false, false, nil); err == nil {
		t.Fatalf("超过 120 个字符的 telecom_license 应被拒绝")
	}

	// 法律默认模板：ops 无权（403），security 可读（200），非法 slug 返 404
	recTplDeny := httptest.NewRecorder()
	svc.HandleGetLegalTemplateDefault(recTplDeny, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/legal/docs/terms/default", nil, pOps, map[string]string{"slug": "terms"}))
	if recTplDeny.Code != http.StatusForbidden {
		t.Fatalf("ops 无权读取法律默认模板应返 403，实际=%d", recTplDeny.Code)
	}
	recTpl404 := httptest.NewRecorder()
	svc.HandleGetLegalTemplateDefault(recTpl404, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/legal/docs/nope/default", nil, pSec, map[string]string{"slug": "nope"}))
	if recTpl404.Code != http.StatusNotFound {
		t.Fatalf("非法 slug 应返 404，实际=%d", recTpl404.Code)
	}
	recTplOK := httptest.NewRecorder()
	svc.HandleGetLegalTemplateDefault(recTplOK, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/legal/docs/billing/default", nil, pSec, map[string]string{"slug": "billing"}))
	if recTplOK.Code != http.StatusOK {
		t.Fatalf("security 读取 billing 默认模板失败: %d %s", recTplOK.Code, recTplOK.Body.String())
	}
	var tplResp map[string]any
	if err := json.Unmarshal(recTplOK.Body.Bytes(), &tplResp); err != nil {
		t.Fatal(err)
	}
	if tplResp["slug"] != "billing" || tplResp["suggested_version"] != "v1.1" || tplResp["current_version"] != "v1.0" {
		t.Fatalf("默认模板响应元数据异常: %+v", tplResp)
	}
	if strings.Contains(tplResp["markdown"].(string), "审阅稿") || strings.Contains(tplResp["markdown"].(string), "沙箱草案") {
		t.Fatalf("默认模板不应含草稿词: %s", tplResp["markdown"])
	}
	if strings.Contains(tplResp["rendered_markdown"].(string), "{{") {
		t.Fatalf("rendered_markdown 不应裸露占位符: %s", tplResp["rendered_markdown"])
	}
}

func TestSiteChromeHandlersRoundTripDB(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	// 序列化对 system_settings 的读写与清理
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
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'site_chrome'`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, '导航超管')`, superID, "sc-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "sc-super-" + sfx, DisplayName: "导航超管"}

	// 保存自定义 preview 配置（含 telecom_license_url）
	custom := settings.DefaultSiteChrome("Linketic")
	custom.SiteMode = "preview"
	custom.PricingBadgeText = "内测阶段"
	custom.Footer.EnvNote = "当前为受邀测试环境"
	custom.Footer.TelecomLicenseURL = "https://tsm.miit.gov.cn/dxxzsp/xkz/example"
	custom.HeaderNav.Links = []settings.NavLinkItem{{Label: "帮助", Href: "/help", Visible: true}}

	recPut := httptest.NewRecorder()
	svc.HandleUpdateNavigationSettings(recPut, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/navigation", custom, pSuper, nil))
	if recPut.Code != http.StatusOK {
		t.Fatalf("保存导航配置失败: %d %s", recPut.Code, recPut.Body.String())
	}
	var saved map[string]any
	if err := json.Unmarshal(recPut.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if saved["site_mode"] != "preview" || saved["pricing_badge_text"] != "内测阶段" {
		t.Fatalf("保存后读取结果不符: %+v", saved)
	}
	savedFooter, _ := saved["footer"].(map[string]any)
	if savedFooter["telecom_license_url"] != custom.Footer.TelecomLicenseURL {
		t.Fatalf("保存后 telecom_license_url 不符: %+v", savedFooter)
	}

	// 验证 telecom_license 通过 general 设置持久化并在 navigation 与 RuntimeMeta 中暴露
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM system_settings WHERE key = 'general'`)
	})
	recGen := httptest.NewRecorder()
	svc.HandleUpdateGeneralSettings(recGen, reqWithStaff(http.MethodPut, "/api/v1/staff/settings/general", map[string]any{
		"brand_name":      "Linketic",
		"telecom_license": "  京B2-20260001  ",
	}, pSuper, nil))
	if recGen.Code != http.StatusOK {
		t.Fatalf("保存 general telecom_license 失败: %d %s", recGen.Code, recGen.Body.String())
	}
	var genBody map[string]any
	if err := json.Unmarshal(recGen.Body.Bytes(), &genBody); err != nil {
		t.Fatal(err)
	}
	if genBody["telecom_license"] != "京B2-20260001" {
		t.Fatalf("general 响应 telecom_license 未按预期 trim/回读: %v", genBody["telecom_license"])
	}
	if gotMeta := svc.Settings.RuntimeMeta(ctx)["telecom_license"]; gotMeta != "京B2-20260001" {
		t.Fatalf("RuntimeMeta telecom_license 不符: %v", gotMeta)
	}
	recNavAfterGen := httptest.NewRecorder()
	svc.HandleGetNavigationSettings(recNavAfterGen, reqWithStaff(http.MethodGet, "/api/v1/staff/settings/navigation", nil, pSuper, nil))
	if recNavAfterGen.Code != http.StatusOK {
		t.Fatalf("读取 navigation 失败: %d %s", recNavAfterGen.Code, recNavAfterGen.Body.String())
	}
	var navAfterGen map[string]any
	if err := json.Unmarshal(recNavAfterGen.Body.Bytes(), &navAfterGen); err != nil {
		t.Fatal(err)
	}
	if navAfterGen["telecom_license"] != "京B2-20260001" {
		t.Fatalf("navigation 响应未包含 telecom_license: %+v", navAfterGen)
	}

	// 恢复默认
	recReset := httptest.NewRecorder()
	svc.HandleResetNavigationSettings(recReset, reqWithStaff(http.MethodPost, "/api/v1/staff/settings/navigation/reset", nil, pSuper, nil))
	if recReset.Code != http.StatusOK {
		t.Fatalf("恢复默认失败: %d %s", recReset.Code, recReset.Body.String())
	}
	var afterReset map[string]any
	if err := json.Unmarshal(recReset.Body.Bytes(), &afterReset); err != nil {
		t.Fatal(err)
	}
	if afterReset["site_mode"] != "live" || afterReset["pricing_badge_text"] != "" {
		t.Fatalf("恢复默认后应回到 live 空徽章状态: %+v", afterReset)
	}
}
