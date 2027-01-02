package resources

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestValidateBioDocumentRules(t *testing.T) {
	validMinimal := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试主页", "bio_text": "你好"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": [
			{"id": "01a2a900-0000-7000-8000-000000000001", "type": "link", "visible": true, "data": {"label": "官网", "url": "https://example.com"}},
			{"id": "01a2a900-0000-7000-8000-000000000002", "type": "social_bar", "visible": true, "data": {"links": [{"label": "GitHub", "network": "github", "url": "https://github.com/linketic"}]}}
		]
	}`)
	if _, st, _, msg := ValidateBioDocument(validMinimal, false, []string{"s.gojet.test"}); st != 0 {
		t.Fatalf("合法 minimal_light 应通过: st=%d msg=%s", st, msg)
	}

	// 扩展主题门禁：无主题权益时返回 403 feature_disabled；有套餐/权益时放行（B01）
	premiumTheme := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试"},
		"theme": {"preset_id": "emerald_glow", "layout": "list"},
		"blocks": []
	}`)
	if _, st, code, _ := ValidateBioDocumentWithOptions(premiumTheme, BioValidationOptions{
		HideBrandAllowed:     false,
		PremiumThemesAllowed: false,
	}); st != http.StatusForbidden || code != "feature_disabled" {
		t.Fatalf("无权益使用扩展主题应返回 403 feature_disabled，实际 %d %s", st, code)
	}
	if _, st, _, msg := ValidateBioDocumentWithOptions(premiumTheme, BioValidationOptions{
		HideBrandAllowed:     true,
		PremiumThemesAllowed: true,
	}); st != 0 {
		t.Fatalf("有权益使用扩展主题 emerald_glow 应放行: st=%d msg=%s", st, msg)
	}

	// 无权益去品牌 -> 403 feature_disabled (AT-045)
	hideBrand := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试"},
		"theme": {"preset_id": "carbon_dark", "layout": "list", "hide_platform_branding": true},
		"blocks": []
	}`)
	if _, st, _, _ := ValidateBioDocument(hideBrand, false, nil); st != http.StatusForbidden {
		t.Fatalf("Free 空间 hide_platform_branding 应拒绝 403，实际 %d", st)
	}
	if _, st, _, msg := ValidateBioDocument(hideBrand, true, nil); st != 0 {
		t.Fatalf("Pro 空间 hide_platform_branding 应允许: %s", msg)
	}

	// 伪造额外字段（如 verified badge）-> 拒绝
	extraField := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试", "verified": true},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": []
	}`)
	if _, st, _, _ := ValidateBioDocument(extraField, false, nil); st == 0 {
		t.Fatal("未知字段 verified 必须被拒绝")
	}

	// 社交链接主机不匹配 -> 拒绝
	badSocial := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "测试"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": [{"id": "01a2a900-0000-7000-8000-000000000003", "type": "social_bar", "visible": true, "data": {"links": [{"label": "GH", "network": "github", "url": "https://evil.example/u"}]}}]
	}`)
	if _, st, _, _ := ValidateBioDocument(badSocial, false, nil); st == 0 {
		t.Fatal("GitHub 主机不匹配应拒绝")
	}
}
