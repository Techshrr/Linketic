package resources

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateAndNormalizeRouting(t *testing.T) {
	// 1. 强制清空 social_og.approved = true，并保留合法 HTTPS 目标
	raw := json.RawMessage(`{
		"http_status": 307,
		"expiration_fallback_url": "https://fallback.example.org/expired",
		"social_og": {
			"title": "安全标题",
			"image_url": "https://cdn.example.org/og.png",
			"approved": true
		}
	}`)
	out, targets, err := validateAndNormalizeRouting(raw, []string{"s.gojet.test"})
	if err != nil {
		t.Fatalf("合法 routing 校验失败: %v", err)
	}
	if len(targets) != 1 || targets[0] != "https://fallback.example.org/expired" {
		t.Fatalf("目标 URL 提取异常: %v", targets)
	}
	var parsed RoutingRulesPayload
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.SocialOG == nil || parsed.SocialOG.Approved {
		t.Fatalf("social_og.approved 必须被服务端强制清空为 false: %s", string(out))
	}

	// 2. 拒绝非法状态码、HTTP 兜底、私网地址与未知字段
	badCases := []string{
		`{"http_status": 301}`,
		`{"expiration_fallback_url": "http://example.org/plain"}`,
		`{"expiration_fallback_url": "https://127.0.0.1/local"}`,
		`{"social_og": {"title": "t", "image_url": "http://cdn.example.org/a.png"}}`,
		`{"unknown_key": true}`,
	}
	for _, tc := range badCases {
		if _, _, err := validateAndNormalizeRouting(json.RawMessage(tc), []string{"s.gojet.test"}); err == nil {
			t.Fatalf("非法 routing 未被拒绝: %s", tc)
		}
	}
}

func TestValidateBioDocumentDraftMode(t *testing.T) {
	draftWithEmptyBlock := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "草稿主页"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": [
			{"id": "01950000-0000-7000-8000-000000000010", "type": "link", "visible": true, "data": {"label": "", "url": ""}},
			{"id": "01950000-0000-7000-8000-000000000011", "type": "heading", "visible": true, "data": {"text": ""}}
		]
	}`)
	if _, st, _, msg := ValidateBioDocument(draftWithEmptyBlock, false, []string{"s.gojet.test"}, true); st != 0 {
		t.Fatalf("draftMode=true 应允许空占位块: st=%d msg=%s", st, msg)
	}
	if _, st, _, _ := ValidateBioDocument(draftWithEmptyBlock, false, []string{"s.gojet.test"}, false); st == 0 {
		t.Fatal("发布模式必须拒绝空占位块")
	}

	// 即使在 draftMode=true，已填写的危险 URL 仍须拒绝
	draftWithXSS := json.RawMessage(`{
		"schema_version": 1,
		"profile": {"display_name": "草稿主页"},
		"theme": {"preset_id": "minimal_light", "layout": "list"},
		"blocks": [
			{"id": "01950000-0000-7000-8000-000000000012", "type": "link", "visible": true, "data": {"label": "危险", "url": "javascript:alert(1)"}}
		]
	}`)
	if _, st, _, _ := ValidateBioDocument(draftWithXSS, false, []string{"s.gojet.test"}, true); st == 0 {
		t.Fatal("draftMode=true 仍须拒绝 javascript: URL")
	}
}

func TestValidateUTMFields(t *testing.T) {
	src := "newsletter"
	if _, err := validateUTMFields(UTMFields{Source: &src}); err != nil {
		t.Fatalf("合法 UTM 校验失败: %v", err)
	}
	if _, err := validateUTMFields(UTMFields{}); err == nil {
		t.Fatal("全空 UTM 字段必须被拒绝")
	}
	tooLong := strings.Repeat("a", 129)
	if _, err := validateUTMFields(UTMFields{Source: &tooLong}); err == nil {
		t.Fatal("超过 128 字的 UTM 字段必须被拒绝")
	}
	badCtrl := "email\r\n"
	if _, err := validateUTMFields(UTMFields{Medium: &badCtrl}); err == nil {
		t.Fatal("含控制字符的 UTM 字段必须被拒绝")
	}
}

func TestParseAndValidateCSVNonNilErrors(t *testing.T) {
	valid, errs, err := ParseAndValidateCSV([]byte("target_url,title\nhttps://example.org,ok\n"), "01950000-0000-7000-8000-000000000001", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(valid) != 1 || len(errs) != 0 {
		t.Fatalf("解析结果异常: valid=%d errs=%d", len(valid), len(errs))
	}
	raw, _ := json.Marshal(errs)
	if string(raw) != "[]" {
		t.Fatalf("ParseAndValidateCSV 空错误列表应序列化为 []，实际 %s", string(raw))
	}
}
