package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func loadTestMailCatalog(t *testing.T) *mail.Catalog {
	t.Helper()
	mailDir := filepath.Join("..", "..", "product", "mail")
	cat, err := mail.LoadCatalog(mailDir, "Linketic", "https://www.example.com/contact", []string{"www.example.com", "app.example.com"})
	if err != nil {
		t.Fatalf("加载测试邮件模板失败: %v", err)
	}
	return cat
}

func TestP0_1_InitStartupMailSenderAllowsMissingEnvForDBResolve(t *testing.T) {
	cat := loadTestMailCatalog(t)

	// 1. ALLOW_REAL_EMAIL=true + smtp 缺 SMTP_HOST -> 返回 nil, nil 且打印中文 Warn
	var smtpLog bytes.Buffer
	smtpLogger := logx.NewWriter(&smtpLog, "worker", "production", slog.LevelInfo)
	sender, err := initStartupMailSender(config.Config{
		AppEnv:         "production",
		MailMode:       "smtp",
		AllowRealEmail: true,
		SMTPHost:       "",
		MailFrom:       "noreply@example.com",
	}, cat, smtpLogger)
	if err != nil {
		t.Fatalf("缺 env SMTP_HOST 启动不应报错崩溃，实际 err=%v", err)
	}
	if sender != nil {
		t.Fatalf("缺 env SMTP_HOST 时启动期 sender 应置空，实际=%v", sender)
	}
	if !strings.Contains(smtpLog.String(), "WARN") || !strings.Contains(smtpLog.String(), "启动期邮件发送器已置空") {
		t.Fatalf("缺 env SMTP_HOST 时应输出简体中文 Warn 日志，实际=%s", smtpLog.String())
	}

	// 2. ALLOW_REAL_EMAIL=true + ses 缺 SES 凭据 -> 返回 nil, nil 且打印中文 Warn
	var sesLog bytes.Buffer
	sesLogger := logx.NewWriter(&sesLog, "worker", "production", slog.LevelInfo)
	sesSender, err := initStartupMailSender(config.Config{
		AppEnv:         "production",
		MailMode:       "ses",
		AllowRealEmail: true,
		AWSRegion:      "us-east-1",
	}, cat, sesLogger)
	if err != nil || sesSender != nil {
		t.Fatalf("缺 env SES 凭据启动不应报错，期望 (nil, nil)，实际 (%v, %v)", sesSender, err)
	}
	if !strings.Contains(sesLog.String(), "WARN") {
		t.Fatalf("缺 env SES 凭据时应输出 Warn 日志，实际=%s", sesLog.String())
	}

	// 3. ALLOW_REAL_EMAIL=false + smtp -> 返回 BlockedSender（安全锁保持不变）
	blocked, err := initStartupMailSender(config.Config{
		AppEnv:         "production",
		MailMode:       "smtp",
		AllowRealEmail: false,
	}, cat, smtpLogger)
	if err != nil || blocked == nil || !strings.HasPrefix(blocked.Mode(), "blocked:") {
		t.Fatalf("ALLOW_REAL_EMAIL=false 应返回 BlockedSender，实际 (%v, %v)", blocked, err)
	}

	// 4. 生产模式禁止 mailpit 仍严格拦截
	if _, err := initStartupMailSender(config.Config{
		AppEnv:         "production",
		MailMode:       "mailpit",
		AllowRealEmail: true,
	}, cat, smtpLogger); err == nil {
		t.Fatal("生产环境 MAIL_MODE=mailpit 必须严格拒绝")
	}
}

type fakeRuntimeMailSender struct {
	sent int
}

func (f *fakeRuntimeMailSender) Mode() string { return "smtp" }
func (f *fakeRuntimeMailSender) Send(_ context.Context, msg mail.Message) (string, error) {
	f.sent++
	return "db-resolved-" + msg.MessageID, nil
}

func TestP0_1_WorkerConsumeWithNilStartupSenderUsesResolverAndFailClosed(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 worker 邮件消费集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 71)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	buildRec := func(bizKey string) outbox.Record {
		mailID := id.NewV7()
		aad := "mail:" + mailID.String()
		rc, err := cip.Encrypt([]byte("worker-p01@example.com"), []byte(aad))
		if err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(messaging.MailPayload{
			TemplateKey:     "welcome",
			MailID:          mailID.String(),
			RecipientCipher: base64.StdEncoding.EncodeToString(rc),
			RecipientDigest: base64.StdEncoding.EncodeToString(crypto.SHA256Bytes([]byte("worker-p01@example.com"))),
			AAD:             aad,
			ActionURL:       "https://app.example.com/w/demo/resources",
			Vars:            map[string]string{"brand": "Linketic"},
		})
		return outbox.Record{
			Topic:       "mail.send",
			BusinessKey: bizKey,
			Payload:     payload,
		}
	}

	bizFail := "p01-fail-" + id.NewV7().String()
	bizOK := "p01-ok-" + id.NewV7().String()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM mail_messages WHERE dedupe_key IN ($1, $2)`, bizFail, bizOK)
	})

	// 1. 启动期 Sender=nil 且 DB 也没配置 -> 严格 fail-closed 拦截
	mwFail := &messaging.Worker{
		Pool:   pool,
		Sender: nil,
		SenderResolver: func(context.Context) (mail.Sender, string, error) {
			return nil, "smtp", mail.ErrMailConfigInvalid
		},
		Cipher: cip,
	}
	if err := mwFail.HandleOutbox(ctx, buildRec(bizFail)); !errors.Is(err, mail.ErrMailConfigInvalid) {
		t.Fatalf("DB 无配置时必须 fail-closed 返回 ErrMailConfigInvalid，实际=%v", err)
	}

	// 2. 启动期 Sender=nil 但 DB 已配置 -> 消费期通过 SenderResolver 成功投递
	fakeSender := &fakeRuntimeMailSender{}
	mwOK := &messaging.Worker{
		Pool:   pool,
		Sender: nil,
		SenderResolver: func(context.Context) (mail.Sender, string, error) {
			return fakeSender, "smtp", nil
		},
		Cipher: cip,
	}
	if err := mwOK.HandleOutbox(ctx, buildRec(bizOK)); err != nil {
		t.Fatalf("通过 DB SenderResolver 消费应成功，实际=%v", err)
	}
	if fakeSender.sent != 1 {
		t.Fatalf("期望发送 1 封邮件，实际=%d", fakeSender.sent)
	}
}
