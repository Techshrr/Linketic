package domains

import (
	"testing"

	"github.com/google/uuid"
)

func TestNormalizeHostname(t *testing.T) {
	got, err := NormalizeHostname("Go.Brand.Example.", "s.gojet.test", "linketic.test")
	if err != nil || got != "go.brand.example" {
		t.Fatalf("规范化失败: %q err=%v", got, err)
	}
	bad := []string{
		"127.0.0.1",
		"localhost",
		"*.example.com",
		"https://go.example.com",
		"s.gojet.test",
		"sub.linketic.test",
		"bad host.example",
		"nodot",
	}
	for _, h := range bad {
		if _, err := NormalizeHostname(h, "s.gojet.test", "linketic.test"); err == nil {
			t.Fatalf("非法域名 %q 应被拒绝", h)
		}
	}
}

func TestProviderNameAndBuildRecords(t *testing.T) {
	s := NewService(nil, nil, "global", "edge.linketic.com", "s.linketic.com", "f.linketic.com")
	if s.BrandDomain != "" {
		t.Fatalf("NewService 不应硬编码 BrandDomain，实际 %q", s.BrandDomain)
	}
	s.DomainMode = "fixture"
	if got := s.providerName(); got != "caddy" {
		t.Fatalf("fixture 应归一化为 caddy 以满足 SQL CHECK，实际 %q", got)
	}
	s.DomainMode = "cloudflare"
	if got := s.providerName(); got != "cloudflare" {
		t.Fatalf("cloudflare 期望返回 cloudflare，实际 %q", got)
	}
	s.DomainMode = "caddy"

	wsID := uuid.New()
	domID := uuid.New()
	tok := "linketic-verify=tok123"

	// pending 无检查记录：不提前标记 verified，无 problem
	pendingDTO := s.domainToDTO(domID, &wsID, "go.brand.example", "short", "global", "pending", &tok, nil, nil, nil, 1, nil)
	if _, has := pendingDTO["problem"]; has {
		t.Fatalf("pending 无记录不应返回 problem: %+v", pendingDTO)
	}
	pendingRecs := pendingDTO["records"].([]map[string]any)
	for _, r := range pendingRecs {
		if _, has := r["verified"]; has {
			t.Fatalf("pending 无记录不应提前设置 verified: %+v", r)
		}
	}

	// txt_mismatch：TXT 标 false 并带原因，CNAME 不误标 false
	txtFail := &domainCheckSnapshot{
		Result: "failed",
		Details: map[string]any{
			"ownership_ok": false,
			"routing_ok":   false,
			"reason_code":  "txt_mismatch",
			"message":      "未检测到匹配的 TXT 所有权记录",
		},
	}
	dtoTxt := s.domainToDTO(domID, &wsID, "go.brand.example", "short", "global", "failed", &tok, nil, nil, nil, 2, txtFail)
	if dtoTxt["problem"] != "未检测到匹配的 TXT 所有权记录" {
		t.Fatalf("TXT 失败 problem 不符: %+v", dtoTxt["problem"])
	}
	recsTxt := dtoTxt["records"].([]map[string]any)
	if _, has := recsTxt[0]["verified"]; has {
		t.Fatalf("所有权未过时不应误标 CNAME verified: %+v", recsTxt[0])
	}
	if recsTxt[1]["verified"] != false || recsTxt[1]["reason"] != "未检测到匹配的 TXT 所有权记录" {
		t.Fatalf("TXT 失败映射不符: %+v", recsTxt[1])
	}

	// cname_conflict：TXT 为 true，CNAME 为 false 并带原因
	cnameFail := &domainCheckSnapshot{
		Result: "failed",
		Details: map[string]any{
			"ownership_ok": true,
			"routing_ok":   false,
			"reason_code":  "cname_conflict",
			"message":      "CNAME 或解析 IP 未指向目标地址",
		},
	}
	dtoCname := s.domainToDTO(domID, &wsID, "go.brand.example", "short", "global", "failed", &tok, nil, nil, nil, 3, cnameFail)
	recsCname := dtoCname["records"].([]map[string]any)
	if recsCname[0]["verified"] != false || recsCname[0]["reason"] != "CNAME 或解析 IP 未指向目标地址" {
		t.Fatalf("CNAME 失败映射不符: %+v", recsCname[0])
	}
	if recsCname[1]["verified"] != true {
		t.Fatalf("CNAME 失败时 TXT 应保持 verified=true: %+v", recsCname[1])
	}

	// issuing：DNS 均通过，保留签发中提示
	issuingCheck := &domainCheckSnapshot{
		Result: "issuing",
		Details: map[string]any{
			"ownership_ok": true,
			"routing_ok":   true,
			"reason_code":  "ssl_issuing",
			"message":      "域名已登记，等待 TLS 证书签发完成",
		},
	}
	dtoIss := s.domainToDTO(domID, &wsID, "go.brand.example", "short", "global", "issuing", &tok, nil, nil, nil, 4, issuingCheck)
	if dtoIss["problem"] != "域名已登记，等待 TLS 证书签发完成" {
		t.Fatalf("issuing 提示丢失: %+v", dtoIss["problem"])
	}
	recsIss := dtoIss["records"].([]map[string]any)
	if recsIss[0]["verified"] != true || recsIss[1]["verified"] != true {
		t.Fatalf("issuing 阶段 DNS 记录应均为 verified=true: %+v", recsIss)
	}

	// active：两条均为 true，且不返回 problem
	activeCheck := &domainCheckSnapshot{
		Result: "active",
		Details: map[string]any{
			"ownership_ok": true,
			"routing_ok":   true,
			"message":      "DNS 所有权与路由校验通过",
		},
	}
	dtoAct := s.domainToDTO(domID, &wsID, "go.brand.example", "short", "global", "active", &tok, nil, nil, nil, 5, activeCheck)
	if _, has := dtoAct["problem"]; has {
		t.Fatalf("active 状态不应返回 problem: %+v", dtoAct["problem"])
	}
}
