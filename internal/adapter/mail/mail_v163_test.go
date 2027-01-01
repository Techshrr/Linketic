package mail

import (
	"strings"
	"testing"
)

func TestReplaceLayoutSinglePassNoDoubleExpansion(t *testing.T) {
	got := replaceLayout("<div>{{body}}</div><a href=\"{{action_url}}\">go</a>", map[string]string{
		"body":       "用户原文包含 {{action_url}}",
		"action_url": "https://app.mybrand.cn/secret",
	})
	if strings.Contains(got, "用户原文包含 https://app.mybrand.cn/secret") {
		t.Fatalf("replaceLayout 发生了二次展开: %s", got)
	}
	if !strings.Contains(got, "用户原文包含 {{action_url}}") || !strings.Contains(got, `href="https://app.mybrand.cn/secret"`) {
		t.Fatalf("replaceLayout 输出异常: %s", got)
	}
}

func TestNewMailpitSenderDefaultFromNeutral(t *testing.T) {
	cat := &Catalog{Brand: "MyBrand"}
	s, err := NewMailpitSender("development", "", 0, "", cat)
	if err != nil {
		t.Fatalf("构造 MailpitSender 失败: %v", err)
	}
	if strings.Contains(s.From, "linketic") {
		t.Fatalf("默认发件地址不应硬编码 linketic: %s", s.From)
	}
	if got := extractEmailDomain("invalid"); got != "localhost" {
		t.Fatalf("extractEmailDomain 回落应为 localhost，实际=%s", got)
	}
}
