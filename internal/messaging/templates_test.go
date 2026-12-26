package messaging

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestAll40ChineseMailTemplates(t *testing.T) {
	mailDir := filepath.Join("..", "..", "product", "mail")
	cat, err := mail.LoadCatalog(mailDir, "Linketic", "https://www.linketic.example/contact", []string{"www.linketic.example", "app.linketic.example"})
	if err != nil {
		t.Fatalf("加载 catalog 失败: %v", err)
	}
	if len(cat.Templates) != 40 {
		t.Fatalf("期望 40 类简体中文邮件模板，实际 %d", len(cat.Templates))
	}

	for key, tpl := range cat.Templates {
		t.Run("tpl_"+key, func(t *testing.T) {
			vars := make(map[string]string, len(tpl.Variables))
			for _, v := range tpl.Variables {
				// 故意注入 HTML/脚本标签校验转义防 XSS
				vars[v] = `<script>alert("` + v + `")</script>安全值`
			}

			rendered, err := cat.Render(mail.Message{
				TemplateKey: key,
				To:          "user@example.org",
				ActionURL:   "https://app.linketic.example/action?ref=test",
				Vars:        vars,
			})
			if err != nil {
				t.Fatalf("模板 %s 渲染失败: %v", key, err)
			}
			if strings.ContainsAny(rendered.Subject, "\r\n") {
				t.Fatalf("模板 %s 主题包含换行符", key)
			}
			if strings.Contains(rendered.HTML, "<script>") {
				t.Fatalf("模板 %s HTML 未转义脚本标签", key)
			}
			if strings.Contains(strings.ToLower(rendered.HTML), "<img") || strings.Contains(strings.ToLower(rendered.HTML), "pixel") {
				t.Fatalf("模板 %s 绝不能包含追踪像素", key)
			}
			if strings.TrimSpace(rendered.Text) == "" {
				t.Fatalf("模板 %s 纯文本版本为空", key)
			}

			// 缺变量必须失败
			if len(tpl.Variables) > 0 {
				if _, err := cat.Render(mail.Message{
					TemplateKey: key,
					To:          "user@example.org",
					ActionURL:   "https://app.linketic.example/action",
					Vars:        map[string]string{},
				}); err == nil {
					t.Fatalf("模板 %s 缺少变量时应拒绝渲染", key)
				}
			}

			// 非官方域名必须拒绝
			if _, err := cat.Render(mail.Message{
				TemplateKey: key,
				To:          "user@example.org",
				ActionURL:   "https://evil.example.org/phish",
				Vars:        vars,
			}); err == nil {
				t.Fatalf("模板 %s 应拒绝非官方操作域名", key)
			}

			// javascript: 伪协议必须拒绝
			if _, err := cat.Render(mail.Message{
				TemplateKey: key,
				To:          "user@example.org",
				ActionURL:   "javascript:alert(1)",
				Vars:        vars,
			}); err == nil {
				t.Fatalf("模板 %s 应拒绝 javascript: 伪协议", key)
			}

			// 主题换行注入必须拒绝
			if len(tpl.Variables) > 0 && strings.Contains(tpl.Subject, "{"+tpl.Variables[0]+"}") {
				badVars := make(map[string]string, len(vars))
				for k, v := range vars {
					badVars[k] = v
				}
				badVars[tpl.Variables[0]] = "evil\r\nBcc: victim@example.org"
				if _, err := cat.Render(mail.Message{
					TemplateKey: key,
					To:          "user@example.org",
					ActionURL:   "https://app.linketic.example/action",
					Vars:        badVars,
				}); err == nil {
					t.Fatalf("模板 %s 应拒绝主题 CR/LF 注入", key)
				}
			}
		})
	}
}

type fakeMailSender struct {
	sent int
}

func (f *fakeMailSender) Mode() string { return "fake" }
func (f *fakeMailSender) Send(_ context.Context, _ mail.Message) (string, error) {
	f.sent++
	return "fake-ref-" + id.NewV7().String(), nil
}

func TestSESCallbackSuppressionAndDedup(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 SES 回调集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 %q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 7)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	msgID := id.NewV7()
	provRef := "ses-msg-" + msgID.String()
	dedupeKey := "ses-dedupe-" + msgID.String()
	email := "bounce-" + msgID.String()[26:] + "@example.org"
	recDigest := crypto.SHA256Bytes([]byte(email))
	aad := "mail:" + msgID.String()
	recCipher, err := cip.Encrypt([]byte(email), []byte(aad))
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_events WHERE message_id = $1`, msgID)
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE id = $1 OR recipient_digest = $2`, msgID, recDigest)
		_, _ = pool.Exec(bg, `DELETE FROM suppressions WHERE recipient_digest = $1`, recDigest)
	})

	_, err = pool.Exec(ctx, `
		INSERT INTO mail_messages (id, template_key, recipient_cipher, recipient_digest, dedupe_key, provider_ref, state, expires_at)
		VALUES ($1, 'welcome', $2, $3, $4, $5, 'sent', now() + interval '24 hours')
	`, msgID, recCipher, recDigest, dedupeKey, provRef)
	if err != nil {
		t.Fatal(err)
	}

	const secret = "test-ses-hmac-secret"
	handler := NewSESCallbackHandler(pool, secret, "test", nil)

	body, _ := json.Marshal(SESCallbackEvent{
		ProviderEvent: "evt-perm-" + msgID.String(),
		ProviderRef:   provRef,
		EventType:     "Bounce",
		BounceType:    "Permanent",
		ReasonCode:    "user_unknown",
		Category:      "marketing",
	})

	// 1. 错签拒绝 401
	badReq := httptest.NewRequest(http.MethodPost, "/callbacks/ses", strings.NewReader(string(body)))
	badReq.Header.Set("X-Linketic-SES-Signature", "deadbeef")
	badRec := httptest.NewRecorder()
	handler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("错签应返回 401，实际 %d", badRec.Code)
	}

	// 2. 合法永久退信 -> 写入 suppressions 并标记 suppressed
	sig := ComputeSESSignature(secret, body)
	req := httptest.NewRequest(http.MethodPost, "/callbacks/ses", strings.NewReader(string(body)))
	req.Header.Set("X-Linketic-SES-Signature", sig)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"action":"suppressed"`) {
		t.Fatalf("永久退信处理失败: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. 重复回调幂等忽略
	dupReq := httptest.NewRequest(http.MethodPost, "/callbacks/ses", strings.NewReader(string(body)))
	dupReq.Header.Set("X-Linketic-SES-Signature", sig)
	dupRec := httptest.NewRecorder()
	handler.ServeHTTP(dupRec, dupReq)
	if dupRec.Code != http.StatusOK || !strings.Contains(dupRec.Body.String(), `"duplicate":true`) {
		t.Fatalf("重复回调应幂等返回 duplicate=true，实际 %d %s", dupRec.Code, dupRec.Body.String())
	}

	// 4. AT-060：后续向同一邮箱发信必须自动抑制跳过，不调用 SMTP
	fake := &fakeMailSender{}
	w := &Worker{Pool: pool, Sender: fake, Cipher: cip}
	newMailID := id.NewV7()
	newAAD := "mail:" + newMailID.String()
	newCipher, _ := cip.Encrypt([]byte(email), []byte(newAAD))
	mp, _ := json.Marshal(MailPayload{
		TemplateKey:     "welcome",
		MailID:          newMailID.String(),
		RecipientCipher: base64.StdEncoding.EncodeToString(newCipher),
		RecipientDigest: base64.StdEncoding.EncodeToString(recDigest),
		AAD:             newAAD,
		ActionURL:       "https://app.linketic.example",
		Vars:            map[string]string{"brand": "Linketic"},
	})
	if err := w.HandleOutbox(ctx, outbox.Record{
		ID:          id.NewV7(),
		Topic:       "mail.send",
		BusinessKey: "mail-suppressed-" + newMailID.String(),
		Payload:     mp,
	}); err != nil {
		t.Fatal(err)
	}
	if fake.sent != 0 {
		t.Fatalf("AT-060：受抑制收件人绝不能触发实际发送，实际 sent=%d", fake.sent)
	}
	var savedState string
	_ = pool.QueryRow(ctx, `SELECT state FROM mail_messages WHERE id = $1`, newMailID).Scan(&savedState)
	if savedState != "suppressed" {
		t.Fatalf("期望 mail_messages.state='suppressed'，实际 %q", savedState)
	}
	_ = time.Second
}
