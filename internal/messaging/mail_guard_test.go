package messaging

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/settings"
)

type countingFallbackSender struct {
	mode  string
	calls atomic.Int32
}

func (c *countingFallbackSender) Mode() string { return c.mode }
func (c *countingFallbackSender) Send(_ context.Context, _ mail.Message) (string, error) {
	c.calls.Add(1)
	return "should-never-happen", nil
}

func makeMailOutboxRecord(t *testing.T, cip *crypto.Cipher, keySuffix, toAddr string) (outbox.Record, string) {
	t.Helper()
	mailID := id.NewV7()
	aad := "mail:" + mailID.String()
	cipherBytes, err := cip.Encrypt([]byte(toAddr), []byte(aad))
	if err != nil {
		t.Fatal(err)
	}
	digestBytes := crypto.SHA256Bytes([]byte(strings.ToLower(strings.TrimSpace(toAddr))))
	dedupeKey := "mail-guard-" + keySuffix
	payload, err := json.Marshal(MailPayload{
		TemplateKey:     "verify",
		MailID:          mailID.String(),
		RecipientCipher: base64.StdEncoding.EncodeToString(cipherBytes),
		RecipientDigest: base64.StdEncoding.EncodeToString(digestBytes),
		AAD:             aad,
		ActionURL:       "http://127.0.0.1:5173/verify-email?token=tok-" + keySuffix,
		Vars:            map[string]string{"expires": "24 小时"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return outbox.Record{
		ID:          id.NewV7(),
		Topic:       "mail.send",
		BusinessKey: dedupeKey,
		Payload:     payload,
		Attempts:    1,
	}, dedupeKey
}

func TestMailGuard_DisabledReadFailInvalidAndMailpit(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过邮件守卫集成测试：未设置 POSTGRES_DSN")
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

	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 71)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	var extHits atomic.Int32
	extSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		extHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer extSrv.Close()

	runSuffix := strings.ReplaceAll(id.NewV7().String(), "-", "")[20:]
	var createdKeys []string
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'mail'`)
		if len(createdKeys) > 0 {
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key = ANY($1)`, createdKeys)
		}
	})

	baseCfg := config.Config{
		AppEnv:             "test",
		BrandName:          "Linketic",
		WebOrigin:          "http://127.0.0.1:4321",
		AppOrigin:          "http://127.0.0.1:5173",
		MailMode:           "ses",
		MailFrom:           "noreply@linketic.test",
		SMTPTestHost:       "127.0.0.1",
		SMTPTestPort:       10259,
		AWSRegion:          "us-east-1",
		SESFromAddress:     "noreply@example.com",
		SESAccessKeyID:     "fake-ak",
		SESSecretAccessKey: "fake-sk",
		SESEndpointURL:     extSrv.URL,
		AllowRealEmail:     false,
	}

	fallback := &countingFallbackSender{mode: "fake-external"}
	mailDir := filepath.Join("..", "..", "product", "mail")

	// 场景 1：环境总开关关闭（ALLOW_REAL_EMAIL=false），覆盖 ses/smtp 且连续两封验证 UNIQUE provider_ref 不冲突
	for idx, mode := range []string{"ses", "smtp"} {
		cfg := baseCfg
		cfg.MailMode = mode
		cfg.AllowRealEmail = false
		sSvc := settings.NewService(pool, cip, cfg)
		sSvc.MailDir = mailDir
		smtpPwd := "fake-pwd"
		ak, sk := "fake-ak", "fake-sk"
		if _, _, err := sSvc.SaveMail(ctx, settings.MailValue{
			MailMode:       mode,
			MailFrom:       "noreply@example.com",
			SMTPHost:       "127.0.0.1",
			SMTPPort:       1,
			SMTPUsername:   "noreply@example.com",
			AWSRegion:      "us-east-1",
			SESFromAddress: "noreply@example.com",
			SESEndpointURL: extSrv.URL,
		}, &smtpPwd, &ak, &sk, false, false, false, nil); err != nil {
			t.Fatal(err)
		}

		mw := &Worker{Pool: pool, Sender: fallback, SenderResolver: sSvc.ResolveSender, Cipher: cip}
		rec, dk := makeMailOutboxRecord(t, cip, runSuffix+"-dis-"+mode+"-"+string(rune('a'+idx)), "blocked@example.test")
		createdKeys = append(createdKeys, dk)
		err := mw.HandleOutbox(ctx, rec)
		if !errors.Is(err, mail.ErrRealEmailDisabled) {
			t.Fatalf("mode=%s 总开关关闭时期望 ErrRealEmailDisabled，实际 %v", mode, err)
		}
		var state, provRef string
		if qErr := pool.QueryRow(ctx, `SELECT state, COALESCE(provider_ref,'') FROM mail_messages WHERE dedupe_key=$1`, dk).Scan(&state, &provRef); qErr != nil {
			t.Fatalf("查询 mail_messages 失败: %v", qErr)
		}
		if state != "suppressed" || !strings.HasPrefix(provRef, "blocked:env_guard:") {
			t.Fatalf("mode=%s 期望 suppressed + blocked:env_guard:*，实际 state=%q ref=%q", mode, state, provRef)
		}
	}

	// 场景 2：DB 读取失败（已关闭的连接池），严禁回落启动 w.Sender
	closedPool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	closedPool.Close()
	brokenSettings := settings.NewService(closedPool, cip, baseCfg)
	brokenSettings.MailDir = mailDir
	mwBroken := &Worker{Pool: pool, Sender: fallback, SenderResolver: brokenSettings.ResolveSender, Cipher: cip}
	recBroken, dkBroken := makeMailOutboxRecord(t, cip, runSuffix+"-dbfail", "dbfail@example.test")
	createdKeys = append(createdKeys, dkBroken)
	err = mwBroken.HandleOutbox(ctx, recBroken)
	if err == nil || !strings.Contains(err.Error(), "mail_settings_load_failed") {
		t.Fatalf("DB 读失败时期望 mail_settings_load_failed，实际 %v", err)
	}
	var stBroken string
	_ = pool.QueryRow(ctx, `SELECT state FROM mail_messages WHERE dedupe_key=$1`, dkBroken).Scan(&stBroken)
	if stBroken != "failed" {
		t.Fatalf("DB 读失败时期望 mail_messages.state='failed'，实际 %q", stBroken)
	}

	// 场景 3：配置无效（ALLOW_REAL_EMAIL=true 但缺少 SMTP_HOST），返回 ErrMailConfigInvalid 且不回落 w.Sender
	cfgInvalid := baseCfg
	cfgInvalid.AllowRealEmail = true
	invSvc := settings.NewService(pool, cip, cfgInvalid)
	invSvc.MailDir = mailDir
	if _, _, err := invSvc.SaveMail(ctx, settings.MailValue{
		MailMode: "smtp",
		MailFrom: "noreply@example.com",
		SMTPHost: "", // 缺失主机
	}, nil, nil, nil, true, true, true, nil); err != nil {
		t.Fatal(err)
	}
	mwInv := &Worker{Pool: pool, Sender: fallback, SenderResolver: invSvc.ResolveSender, Cipher: cip}
	recInv, dkInv := makeMailOutboxRecord(t, cip, runSuffix+"-invalid", "invalid@example.test")
	createdKeys = append(createdKeys, dkInv)
	err = mwInv.HandleOutbox(ctx, recInv)
	if !errors.Is(err, mail.ErrMailConfigInvalid) {
		t.Fatalf("配置无效时期望 ErrMailConfigInvalid，实际 %v", err)
	}
	var stInv string
	_ = pool.QueryRow(ctx, `SELECT state FROM mail_messages WHERE dedupe_key=$1`, dkInv).Scan(&stInv)
	if stInv != "failed" {
		t.Fatalf("配置无效时期望 mail_messages.state='failed'，实际 %q", stInv)
	}

	// 严格断言：前三种异常场景下外部 HTTP 替身与启动 fallback Sender 调用次数均严格为 0
	if extHits.Load() != 0 || fallback.calls.Load() != 0 {
		t.Fatalf("外部调用泄漏！extHits=%d fallbackCalls=%d", extHits.Load(), fallback.calls.Load())
	}

	// 场景 4：允许的本地 Mailpit 通道仍可正常投递
	cfgMP := baseCfg
	cfgMP.AllowRealEmail = false
	cfgMP.MailMode = "mailpit"
	mpSvc := settings.NewService(pool, cip, cfgMP)
	mpSvc.MailDir = mailDir
	if _, _, err := mpSvc.SaveMail(ctx, settings.MailValue{
		MailMode:     "mailpit",
		MailFrom:     "noreply@linketic.test",
		SMTPTestHost: "127.0.0.1",
		SMTPTestPort: 10259,
	}, nil, nil, nil, true, true, true, nil); err != nil {
		t.Fatal(err)
	}
	mwMP := &Worker{Pool: pool, Sender: fallback, SenderResolver: mpSvc.ResolveSender, Cipher: cip}
	recipient := "guard-ok-" + runSuffix + "@linketic.test"
	recMP, dkMP := makeMailOutboxRecord(t, cip, runSuffix+"-mp", recipient)
	createdKeys = append(createdKeys, dkMP)
	if err := mwMP.HandleOutbox(ctx, recMP); err != nil {
		t.Fatalf("本地 Mailpit 正常投递失败: %v", err)
	}
	var stMP string
	_ = pool.QueryRow(ctx, `SELECT state FROM mail_messages WHERE dedupe_key=$1`, dkMP).Scan(&stMP)
	if stMP != "sent" {
		t.Fatalf("Mailpit 投递后期望 state='sent'，实际 %q", stMP)
	}
	if fallback.calls.Load() != 0 {
		t.Fatalf("Mailpit 正常投递不应调用 fallback Sender，实际 %d", fallback.calls.Load())
	}

	// 校验 Mailpit API 确实收到该邮件
	httpCli := &http.Client{Timeout: 5 * time.Second}
	resp, err := httpCli.Get("http://127.0.0.1:8025/api/v1/messages?limit=20")
	if err != nil {
		t.Fatalf("访问本地 Mailpit API 失败: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	var mpList struct {
		Messages []struct {
			To []struct {
				Address string `json:"Address"`
			} `json:"To"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&mpList); err != nil {
		t.Fatalf("解析 Mailpit API 响应失败: %v", err)
	}
	found := false
	for _, m := range mpList.Messages {
		for _, to := range m.To {
			if strings.EqualFold(to.Address, recipient) {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("Mailpit API 未查到刚发送的测试邮件 recipient=%s", recipient)
	}
}
