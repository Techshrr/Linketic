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

	"github.com/linketic/linketic/internal/platform/config"
)

func TestSESSenderSigV4AndPayload(t *testing.T) {
	cat, err := LoadCatalog(filepath.Join("..", "..", "..", "product", "mail"), "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example", "app.linketic.example"})
	if err != nil {
		t.Fatal(err)
	}

	var gotAuth, gotAmzDate, gotPath, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAmzDate = r.Header.Get("X-Amz-Date")
		gotPath = r.URL.Path
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"MessageId": "ses-12345"})
	}))
	defer srv.Close()

	sender, err := NewSESSender(SESConfig{
		Region:           "us-east-1",
		FromAddress:      "noreply@linketic.example",
		AccessKeyID:      "AKIA_TEST_KEY",
		SecretAccessKey:  "SECRET_TEST_KEY",
		EndpointURL:      srv.URL,
		ConfigurationSet: "prod-config-set",
		Catalog:          cat,
		HTTPClient:       srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.Mode() != "ses" {
		t.Fatalf("期望 mode=ses，实际 %q", sender.Mode())
	}

	ref, err := sender.Send(context.Background(), Message{
		TemplateKey: "welcome",
		To:          "alice@example.org",
		ActionURL:   "https://app.linketic.example/w/demo",
		Vars:        map[string]string{"brand": "Linketic"},
	})
	if err != nil || ref != "ses-12345" {
		t.Fatalf("SES 发送失败: ref=%q err=%v", ref, err)
	}
	if gotPath != "/v2/email/outbound-emails" {
		t.Fatalf("SES 路径错误: %q", gotPath)
	}
	if !strings.HasPrefix(gotAuth, "AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/") || gotAmzDate == "" {
		t.Fatalf("缺少合法 SigV4 签名头: auth=%q date=%q", gotAuth, gotAmzDate)
	}
	if !strings.Contains(gotBody, `"ConfigurationSetName":"prod-config-set"`) || !strings.Contains(gotBody, `"alice@example.org"`) {
		t.Fatalf("SES 请求载荷错误: %s", gotBody)
	}

	// 生产模式拒绝 mailpit
	if _, err := NewSender(config.Config{AppEnv: "production", MailMode: "mailpit"}, cat); err == nil {
		t.Fatal("生产环境必须拒绝 mailpit")
	}
}
