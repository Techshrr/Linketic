package mail

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestRenderAndHeadersWithoutUnsubscribeURL(t *testing.T) {
	cat, err := LoadCatalog(
		filepath.Join("..", "..", "..", "product", "mail"),
		"Linketic",
		"https://www.linketic.example/contact",
		[]string{"www.linketic.example", "app.linketic.example"},
	)
	if err != nil {
		t.Fatal(err)
	}

	rendered, err := cat.Render(Message{
		TemplateKey: "verify",
		To:          "u@example.org",
		ActionURL:   "https://app.linketic.example/verify-email?token=abc",
		Vars:        map[string]string{"expires": "24 小时"},
	})
	if err != nil {
		t.Fatalf("渲染失败: %v", err)
	}
	if strings.Contains(rendered.HTML, "退订此类提醒") || strings.Contains(rendered.Text, "退订此类提醒") {
		t.Fatal("未设置 UnsubscribeURL 时 HTML/Text 不应包含退订链接")
	}

	raw, err := buildMultipartMIME("Linketic", "noreply@linketic.example", "u@example.org", rendered.Subject, rendered.Text, rendered.HTML, "msg-1", "")
	if err != nil {
		t.Fatalf("构建 MIME 失败: %v", err)
	}
	rawStr := string(raw)
	if strings.Contains(rawStr, "List-Unsubscribe:") || strings.Contains(rawStr, "List-Unsubscribe-Post:") {
		t.Fatalf("未设置 OneClickUnsubscribeURL 时不应写入 RFC 8058 头:\n%s", rawStr)
	}

	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"MessageId": "ses-no-unsub"})
	}))
	defer srv.Close()

	sender, err := NewSESSender(SESConfig{
		Region:          "us-east-1",
		FromAddress:     "noreply@linketic.example",
		AccessKeyID:     "AKIA_TEST",
		SecretAccessKey: "SECRET_TEST",
		EndpointURL:     srv.URL,
		Catalog:         cat,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sender.Send(context.Background(), Message{
		TemplateKey: "verify",
		To:          "u@example.org",
		ActionURL:   "https://app.linketic.example/verify-email?token=abc",
		Vars:        map[string]string{"expires": "24 小时"},
	}); err != nil {
		t.Fatalf("SES 发送失败: %v", err)
	}
	content := gotBody["Content"].(map[string]any)
	simple := content["Simple"].(map[string]any)
	if _, exists := simple["Headers"]; exists {
		t.Fatalf("未设置 OneClickUnsubscribeURL 时 SES Simple 不应包含 Headers: %#v", simple["Headers"])
	}
}

func TestRenderAndHeadersWithUnsubscribeURLAndGuards(t *testing.T) {
	cat, err := LoadCatalog(
		filepath.Join("..", "..", "..", "product", "mail"),
		"Linketic",
		"https://www.linketic.example/contact",
		[]string{"www.linketic.example", "app.linketic.example"},
	)
	if err != nil {
		t.Fatal(err)
	}

	unsubURL := "https://app.linketic.example/unsubscribe?token=tok123&a=1"
	oneClickURL := "https://app.linketic.example/api/v1/mail/unsubscribe?token=tok123"

	rendered, err := cat.Render(Message{
		TemplateKey:            "ticket_reply_reminder",
		To:                     "u@example.org",
		ActionURL:              "https://app.linketic.example/tickets",
		Vars:                   map[string]string{"ticket_no": "TK-100", "title": "测试工单", "action_hint": "请尽快回复。"},
		UnsubscribeURL:         unsubURL,
		OneClickUnsubscribeURL: oneClickURL,
	})
	if err != nil {
		t.Fatalf("渲染失败: %v", err)
	}
	if !strings.Contains(rendered.HTML, `href="https://app.linketic.example/unsubscribe?token=tok123&amp;a=1"`) {
		t.Fatalf("HTML 页脚缺少正确转义的退订链接:\n%s", rendered.HTML)
	}
	if !strings.Contains(rendered.HTML, ">退订此类提醒</a>") {
		t.Fatal("HTML 页脚缺少退订文案")
	}
	if !strings.Contains(rendered.Text, "\n退订此类提醒："+unsubURL) {
		t.Fatalf("纯文本末尾缺少退订链接:\n%s", rendered.Text)
	}
	if strings.Contains(rendered.HTML, "{{") || strings.Contains(rendered.Text, "{{") {
		t.Fatal("渲染结果不应残留占位符")
	}

	raw, err := buildMultipartMIME("Linketic", "noreply@linketic.example", "u@example.org", rendered.Subject, rendered.Text, rendered.HTML, "msg-2", oneClickURL)
	if err != nil {
		t.Fatalf("构建 MIME 失败: %v", err)
	}
	rawStr := string(raw)
	if !strings.Contains(rawStr, "List-Unsubscribe: <"+oneClickURL+">\r\n") {
		t.Fatalf("MIME 缺少 RFC 8058 List-Unsubscribe 头:\n%s", rawStr)
	}
	if !strings.Contains(rawStr, "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n") {
		t.Fatalf("MIME 缺少 RFC 8058 List-Unsubscribe-Post 头:\n%s", rawStr)
	}

	// SES v2 Headers 检查
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"MessageId": "ses-with-unsub"})
	}))
	defer srv.Close()

	sender, err := NewSESSender(SESConfig{
		Region:          "us-east-1",
		FromAddress:     "noreply@linketic.example",
		AccessKeyID:     "AKIA_TEST",
		SecretAccessKey: "SECRET_TEST",
		EndpointURL:     srv.URL,
		Catalog:         cat,
		HTTPClient:      srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sender.Send(context.Background(), Message{
		TemplateKey:            "ticket_reply_reminder",
		To:                     "u@example.org",
		ActionURL:              "https://app.linketic.example/tickets",
		Vars:                   map[string]string{"ticket_no": "TK-100", "title": "测试工单", "action_hint": "请尽快回复。"},
		UnsubscribeURL:         unsubURL,
		OneClickUnsubscribeURL: oneClickURL,
	}); err != nil {
		t.Fatalf("SES 发送失败: %v", err)
	}
	headers := gotBody["Content"].(map[string]any)["Simple"].(map[string]any)["Headers"].([]any)
	if len(headers) != 2 {
		t.Fatalf("期望 2 个 SES RFC 8058 头，实际 %d: %#v", len(headers), headers)
	}
	h0 := headers[0].(map[string]any)
	h1 := headers[1].(map[string]any)
	if h0["Name"] != "List-Unsubscribe" || h0["Value"] != "<"+oneClickURL+">" {
		t.Fatalf("SES List-Unsubscribe 头错误: %#v", h0)
	}
	if h1["Name"] != "List-Unsubscribe-Post" || h1["Value"] != "List-Unsubscribe=One-Click" {
		t.Fatalf("SES List-Unsubscribe-Post 头错误: %#v", h1)
	}

	// 头注入与非法 URL 拦截
	for _, bad := range []string{
		"https://app.linketic.example/api/v1/mail/unsubscribe?token=a\r\nBcc: evil@example.org",
		"https://app.linketic.example/api/v1/mail/unsubscribe?token=a\nX-Evil: 1",
		"https://app.linketic.example/api/v1/mail/unsubscribe?token=a>evil",
		"javascript:alert(1)",
	} {
		if _, err := buildMultipartMIME("Linketic", "noreply@linketic.example", "u@example.org", "主题", "正文", "<p>正文</p>", "msg-bad", bad); err == nil {
			t.Fatalf("MIME 应拒绝非法退订头 URL: %q", bad)
		}
		if _, err := sender.Send(context.Background(), Message{
			TemplateKey:            "ticket_reply_reminder",
			To:                     "u@example.org",
			ActionURL:              "https://app.linketic.example/tickets",
			Vars:                   map[string]string{"ticket_no": "TK-100", "title": "测试工单", "action_hint": "请尽快回复。"},
			UnsubscribeURL:         unsubURL,
			OneClickUnsubscribeURL: bad,
		}); err == nil {
			t.Fatalf("SES 应拒绝非法退订头 URL: %q", bad)
		}
	}

	// HTML 页脚退订链接未登记主机拒绝
	if _, err := cat.Render(Message{
		TemplateKey:    "ticket_reply_reminder",
		To:             "u@example.org",
		ActionURL:      "https://app.linketic.example/tickets",
		Vars:           map[string]string{"ticket_no": "TK-100", "title": "测试工单", "action_hint": "请尽快回复。"},
		UnsubscribeURL: "https://evil.example/unsubscribe?token=x",
	}); err == nil {
		t.Fatal("未登记主机的 UnsubscribeURL 应被拒绝")
	}
}
