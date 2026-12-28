package messaging

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestOptionalCategoryForTemplate(t *testing.T) {
	required := []string{
		"verify", "reset", "password_changed", "email_verify", "email_changed",
		"device", "mfa_changed", "identity_linked", "identity_removed", "social_help",
		"paid", "payment_failed", "downgrade", "cancelled", "refunded",
		"invoice_created", "invoice_waived", "credit_adjusted", "plan_assigned",
		"policy", "export", "closing", "closed", "report_received",
		"unknown_template_key", "",
	}
	for _, tpl := range required {
		if cat, opt := OptionalCategoryForTemplate(tpl); opt || cat != "" {
			t.Fatalf("必要或未知模板 %q 绝不能可退订，实际 cat=%q opt=%v", tpl, cat, opt)
		}
	}

	wantOptional := map[string]string{
		"invite":                   UnsubscribeCategoryWorkspaceInvite,
		"role_changed":             UnsubscribeCategoryWorkspaceInvite,
		"member_removed":           UnsubscribeCategoryWorkspaceInvite,
		"removed":                  UnsubscribeCategoryWorkspaceInvite,
		"owner_transfer":           UnsubscribeCategoryWorkspaceInvite,
		"transfer":                 UnsubscribeCategoryWorkspaceInvite,
		"approved":                 UnsubscribeCategoryResourceModeration,
		"rejected":                 UnsubscribeCategoryResourceModeration,
		"expiring":                 UnsubscribeCategoryResourceModeration,
		"detached":                 UnsubscribeCategoryResourceModeration,
		"file_rejected":            UnsubscribeCategoryResourceModeration,
		"scan_rejected":            UnsubscribeCategoryResourceModeration,
		"restricted":               UnsubscribeCategoryResourceModeration,
		"domain_verified":          UnsubscribeCategoryResourceModeration,
		"domain_ok":                UnsubscribeCategoryResourceModeration,
		"dns_error":                UnsubscribeCategoryResourceModeration,
		"cert_expiring":            UnsubscribeCategoryResourceModeration,
		"ticket_created":           UnsubscribeCategoryTicketUpdates,
		"ticket_replied":           UnsubscribeCategoryTicketUpdates,
		"ticket_resolved":          UnsubscribeCategoryTicketUpdates,
		"ticket_reply_reminder":    UnsubscribeCategoryTicketUpdates,
		"ticket_auto_closed":       UnsubscribeCategoryTicketUpdates,
		"renewal":                  UnsubscribeCategoryBillingReminders,
		"manual_renew":             UnsubscribeCategoryBillingReminders,
		"quota":                    UnsubscribeCategoryBillingReminders,
		"invoice_payment_reminder": UnsubscribeCategoryBillingReminders,
		"invoice_overdue":          UnsubscribeCategoryBillingReminders,
		"invoice_cancelled":        UnsubscribeCategoryBillingReminders,
		"welcome":                  UnsubscribeCategoryProductUpdates,
	}
	for tpl, wantCat := range wantOptional {
		gotCat, opt := OptionalCategoryForTemplate(tpl)
		if !opt || gotCat != wantCat {
			t.Fatalf("模板 %q 期望 (%q, true)，实际 (%q, %v)", tpl, wantCat, gotCat, opt)
		}
	}
}

func TestUnsubscribeTokenSignVerifyAndGuards(t *testing.T) {
	if got := DeriveUnsubscribeSecret(""); got != nil {
		t.Fatalf("空密钥应返回 nil，实际 %v", got)
	}
	rawKey := "base64-fake-field-encryption-key-material"
	secret := DeriveUnsubscribeSecret(rawKey)
	if len(secret) != 32 || bytes.Equal(secret, []byte(rawKey)) {
		t.Fatal("派生退订密钥应为独立的 32 字节摘要")
	}

	email := "sensitive.user@example.org"
	digest := crypto.SHA256Bytes([]byte(email))
	now := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)

	tok := SignUnsubscribeToken(secret, digest, UnsubscribeCategoryTicketUpdates, now)
	if tok == "" || strings.Contains(tok, email) || strings.Contains(tok, "=") {
		t.Fatalf("令牌格式无效或泄露明文邮箱: %q", tok)
	}

	gotDigest, gotCat, err := VerifyUnsubscribeToken(secret, tok, now.Add(24*time.Hour))
	if err != nil {
		t.Fatalf("有效令牌验签失败: %v", err)
	}
	if !bytes.Equal(gotDigest, digest) || gotCat != UnsubscribeCategoryTicketUpdates {
		t.Fatalf("令牌载荷不一致: digest=%x cat=%q", gotDigest, gotCat)
	}

	// 过期拒绝（>90天）
	if _, _, err := VerifyUnsubscribeToken(secret, tok, now.Add(DefaultUnsubscribeTTL+time.Second)); err == nil {
		t.Fatal("超过 90 天的令牌必须被拒绝")
	}

	// 篡改签名拒绝
	tampered := tok[:len(tok)-1] + "A"
	if tampered == tok {
		tampered = tok[:len(tok)-1] + "B"
	}
	if _, _, err := VerifyUnsubscribeToken(secret, tampered, now); err == nil {
		t.Fatal("篡改签名必须被拒绝")
	}

	// 错密钥拒绝
	if _, _, err := VerifyUnsubscribeToken(DeriveUnsubscribeSecret("other-key"), tok, now); err == nil {
		t.Fatal("错误密钥验签必须被拒绝")
	}

	// 非法分类不能签发
	if bad := SignUnsubscribeToken(secret, digest, "security", now); bad != "" {
		t.Fatalf("不允许为非可选分类签发退订令牌: %q", bad)
	}
}

type captureSender struct {
	msgs []mail.Message
}

func (c *captureSender) Mode() string { return "capture" }
func (c *captureSender) Send(_ context.Context, msg mail.Message) (string, error) {
	c.msgs = append(c.msgs, msg)
	return "cap-" + id.NewV7().String(), nil
}

func TestUnsubscribeHandlerAndWorkerEndToEnd(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过退订闭环集成测试：未设置 POSTGRES_DSN")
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
		key[i] = byte(i + 19)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	secret := DeriveUnsubscribeSecret("test-field-enc-key-for-unsubscribe")
	handler := &UnsubscribeHandler{Pool: pool, Secret: secret}

	// 1. 无效令牌返回 400 problem+json
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe", strings.NewReader(`{"token":"bad.tok"}`))
	badReq.Header.Set("Content-Type", "application/json")
	badRec := httptest.NewRecorder()
	handler.HandleUnsubscribe(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("无效令牌期望 400，实际 %d body=%s", badRec.Code, badRec.Body.String())
	}

	suffix := strings.ReplaceAll(id.NewV7().String(), "-", "")[20:]
	userID := id.NewV7()
	emailID := id.NewV7()
	regEmail := "unsub-reg-" + suffix + "@example.org"
	regDigest := crypto.SHA256Bytes([]byte(regEmail))
	extEmail := "unsub-ext-" + suffix + "@example.org"
	extDigest := crypto.SHA256Bytes([]byte(extEmail))
	hardBounceEmail := "unsub-hard-" + suffix + "@example.org"
	hardBounceDigest := crypto.SHA256Bytes([]byte(hardBounceEmail))

	var mailIDs []string
	t.Cleanup(func() {
		bg := context.Background()
		if len(mailIDs) > 0 {
			_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE id::text = ANY($1)`, mailIDs)
		}
		_, _ = pool.Exec(bg, `DELETE FROM notification_preferences WHERE user_id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE id = $1`, emailID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM suppressions WHERE recipient_digest = ANY($1)`, [][]byte{regDigest, extDigest, hardBounceDigest})
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, time_zone, state, auth_epoch) VALUES ($1, '退订测试', 'Asia/Shanghai', 'active', 1)`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1, $2, $3, $3, now(), true)`, emailID, userID, regEmail); err != nil {
		t.Fatal(err)
	}

	// 1.5 新注册用户（无 notification_preferences 记录）触发一次性 welcome 邮件：
	// 不得被默认未开启的 product_updates 偏好拦截，且必须注入退订链接与一键退订头。
	{
		welcomeCap := &captureSender{}
		welcomeWorker := &Worker{Pool: pool, Sender: welcomeCap, Cipher: cip, AppOrigin: "https://app.linketic.example", UnsubscribeSecret: secret}
		mid := id.NewV7()
		mailIDs = append(mailIDs, mid.String())
		aad := "mail:" + mid.String()
		ct, _ := cip.Encrypt([]byte(regEmail), []byte(aad))
		pl, _ := json.Marshal(MailPayload{
			TemplateKey:     "welcome",
			MailID:          mid.String(),
			RecipientCipher: base64.StdEncoding.EncodeToString(ct),
			RecipientDigest: base64.StdEncoding.EncodeToString(regDigest),
			AAD:             aad,
			ActionURL:       "https://app.linketic.example/console",
			Vars:            map[string]string{"name": "退订测试"},
		})
		if err := welcomeWorker.HandleOutbox(ctx, outbox.Record{
			ID:          id.NewV7(),
			Topic:       "mail.send",
			BusinessKey: "unsub-welcome-" + mid.String(),
			Payload:     pl,
		}); err != nil {
			t.Fatalf("HandleOutbox(welcome) 失败: %v", err)
		}
		if len(welcomeCap.msgs) != 1 || welcomeCap.msgs[0].TemplateKey != "welcome" {
			t.Fatalf("新注册用户无 notification_preferences 时必须收到一次性 welcome 邮件，实际 msgs=%+v", welcomeCap.msgs)
		}
		if welcomeCap.msgs[0].UnsubscribeURL == "" || welcomeCap.msgs[0].OneClickUnsubscribeURL == "" {
			t.Fatalf("welcome 邮件必须注入退订链接与一键退订头，实际 msg=%+v", welcomeCap.msgs[0])
		}
	}

	// 2. 已注册用户通过 RFC 8058 One-Click 退订 ticket_updates
	tokTicket := SignUnsubscribeToken(secret, regDigest, UnsubscribeCategoryTicketUpdates, time.Now().UTC())
	formReq := httptest.NewRequest(
		http.MethodPost,
		"/api/v1/mail/unsubscribe?token="+url.QueryEscape(tokTicket),
		strings.NewReader("List-Unsubscribe=One-Click"),
	)
	formReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	formRec := httptest.NewRecorder()
	handler.HandleUnsubscribe(formRec, formReq)
	if formRec.Code != http.StatusOK || !strings.Contains(formRec.Body.String(), `"ok":true`) {
		t.Fatalf("RFC 8058 One-Click 失败: %d %s", formRec.Code, formRec.Body.String())
	}

	var cats []string
	if err := pool.QueryRow(ctx, `SELECT optional_categories FROM notification_preferences WHERE user_id = $1`, userID).Scan(&cats); err != nil {
		t.Fatal(err)
	}
	for _, c := range cats {
		if c == UnsubscribeCategoryTicketUpdates {
			t.Fatalf("退订 ticket_updates 后不应仍保留该分类: %v", cats)
		}
	}
	if len(cats) != 3 {
		t.Fatalf("期望保留其余 3 个默认开启分类，实际 %v", cats)
	}

	// 3. JSON all_optional 退订清空所有可选分类
	jsonBody, _ := json.Marshal(map[string]string{"token": tokTicket, "scope": "all_optional"})
	jsonReq := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe", bytes.NewReader(jsonBody))
	jsonReq.Header.Set("Content-Type", "application/json")
	jsonRec := httptest.NewRecorder()
	handler.HandleUnsubscribe(jsonRec, jsonReq)
	if jsonRec.Code != http.StatusOK {
		t.Fatalf("JSON all_optional 失败: %d %s", jsonRec.Code, jsonRec.Body.String())
	}
	if err := pool.QueryRow(ctx, `SELECT optional_categories FROM notification_preferences WHERE user_id = $1`, userID).Scan(&cats); err != nil {
		t.Fatal(err)
	}
	if len(cats) != 0 {
		t.Fatalf("all_optional 应清空 optional_categories，实际 %v", cats)
	}

	// 4. 外部未注册邮箱退订写入 suppressions(optional_unsubscribe)
	tokExt := SignUnsubscribeToken(secret, extDigest, UnsubscribeCategoryWorkspaceInvite, time.Now().UTC())
	extBody, _ := json.Marshal(map[string]string{"token": tokExt, "scope": "category"})
	extReq := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe", bytes.NewReader(extBody))
	extReq.Header.Set("Content-Type", "application/json")
	extRec := httptest.NewRecorder()
	handler.HandleUnsubscribe(extRec, extReq)
	if extRec.Code != http.StatusOK {
		t.Fatalf("外部邮箱退订失败: %d %s", extRec.Code, extRec.Body.String())
	}
	var supCat string
	if err := pool.QueryRow(ctx, `SELECT category FROM suppressions WHERE recipient_digest = $1`, extDigest).Scan(&supCat); err != nil {
		t.Fatal(err)
	}
	if supCat != SuppressionCategoryOptionalUnsubscribe {
		t.Fatalf("期望 suppressions.category=optional_unsubscribe，实际 %q", supCat)
	}

	// 5. 不覆盖已有硬退信抑制记录
	if _, err := pool.Exec(ctx, `INSERT INTO suppressions (recipient_digest, category, reason) VALUES ($1, 'bounce', 'hard_bounce')`, hardBounceDigest); err != nil {
		t.Fatal(err)
	}
	tokHard := SignUnsubscribeToken(secret, hardBounceDigest, UnsubscribeCategoryWorkspaceInvite, time.Now().UTC())
	hardBody, _ := json.Marshal(map[string]string{"token": tokHard, "scope": "category"})
	hardReq := httptest.NewRequest(http.MethodPost, "/api/v1/mail/unsubscribe", bytes.NewReader(hardBody))
	hardReq.Header.Set("Content-Type", "application/json")
	hardRec := httptest.NewRecorder()
	handler.HandleUnsubscribe(hardRec, hardReq)
	if hardRec.Code != http.StatusOK {
		t.Fatalf("硬退信邮箱退订请求应幂等返回 200，实际 %d", hardRec.Code)
	}
	if err := pool.QueryRow(ctx, `SELECT category FROM suppressions WHERE recipient_digest = $1`, hardBounceDigest).Scan(&supCat); err != nil {
		t.Fatal(err)
	}
	if supCat != "bounce" {
		t.Fatalf("optional_unsubscribe 绝不能覆盖已有硬退信记录，实际 %q", supCat)
	}

	// 6. Worker 投递校验：optional_unsubscribe 阻断可选邮件但不阻断 verify 安全邮件
	cap := &captureSender{}
	w := &Worker{Pool: pool, Sender: cap, Cipher: cip, AppOrigin: "https://app.linketic.example", UnsubscribeSecret: secret}

	send := func(tpl, to string, dig []byte) string {
		mid := id.NewV7()
		mailIDs = append(mailIDs, mid.String())
		aad := "mail:" + mid.String()
		ct, _ := cip.Encrypt([]byte(to), []byte(aad))
		pl, _ := json.Marshal(MailPayload{
			TemplateKey:     tpl,
			MailID:          mid.String(),
			RecipientCipher: base64.StdEncoding.EncodeToString(ct),
			RecipientDigest: base64.StdEncoding.EncodeToString(dig),
			AAD:             aad,
			ActionURL:       "https://app.linketic.example/action",
			Vars:            map[string]string{"expires": "24 小时", "space": "测试空间", "inviter": "甲", "role": "成员"},
		})
		if err := w.HandleOutbox(ctx, outbox.Record{
			ID:          id.NewV7(),
			Topic:       "mail.send",
			BusinessKey: "unsub-e2e-" + mid.String(),
			Payload:     pl,
		}); err != nil {
			t.Fatalf("HandleOutbox(%s) 失败: %v", tpl, err)
		}
		return mid.String()
	}

	// 外部邮箱已 optional_unsubscribe：invite 应被阻断，verify 必须照常发送且不带退订 URL
	send("invite", extEmail, extDigest)
	if len(cap.msgs) != 0 {
		t.Fatalf("optional_unsubscribe 应阻断 invite 邮件，实际发送 %d", len(cap.msgs))
	}
	send("verify", extEmail, extDigest)
	if len(cap.msgs) != 1 || cap.msgs[0].TemplateKey != "verify" {
		t.Fatalf("optional_unsubscribe 绝不能阻断 verify 安全邮件，实际 msgs=%+v", cap.msgs)
	}
	if cap.msgs[0].UnsubscribeURL != "" || cap.msgs[0].OneClickUnsubscribeURL != "" {
		t.Fatalf("verify 安全邮件绝不能附带退订 URL: %+v", cap.msgs[0])
	}

	// 已注册用户已清空可选分类：invite 应被阻断
	send("invite", regEmail, regDigest)
	if len(cap.msgs) != 1 {
		t.Fatalf("已关闭通知偏好的注册用户不应收到 invite 邮件，实际 msgs=%d", len(cap.msgs))
	}
}
