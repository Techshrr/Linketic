package resources

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/mail"
	"github.com/linketic/linketic/internal/messaging"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
)

func TestQuotaMailActionURLAndMailpitDelivery(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 quota 邮件测试：未设置 POSTGRES_DSN")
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
		key[i] = byte(i + 21)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	uID, wsID, resID := id.NewV7(), id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	wsSlug := "ws-quota-" + sfx
	ownerEmail := "quota-" + sfx + "@linketic.test"
	periodKey := "2026-12"
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	bizKey := "quota:" + wsID.String() + ":creations:" + periodKey + ":80"

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM mail_messages WHERE dedupe_key = $1`, bizKey)
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE business_key = $1`, bizKey)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '配额测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$4,now(),true)`, id.NewV7(), uID, ownerEmail, ownerEmail); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1,'配额空间',$2,$3,'global')`, wsID, wsSlug, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	// free 套餐 creations=50，预置 used=39，再创建 1 条触发 80% 阈值
	if _, err := pool.Exec(ctx, `INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved) VALUES ($1,'creations',$2,39,0)`, wsID, periodKey); err != nil {
		t.Fatal(err)
	}

	svc := &Service{
		Pool:      pool,
		Cipher:    cip,
		AppOrigin: "http://127.0.0.1:5173",
	}
	if err := tx.WithTx(ctx, pool, func(pgtx pgx.Tx) error {
		return svc.reserveOrConsumeCreationQuota(ctx, pgtx, wsID, resID, periodKey, true)
	}); err != nil {
		t.Fatalf("reserveOrConsumeCreationQuota 失败: %v", err)
	}

	var outID uuid.UUID
	var rawPayload []byte
	if err := pool.QueryRow(ctx, `SELECT id, payload FROM outbox WHERE topic='mail.send' AND business_key=$1`, bizKey).Scan(&outID, &rawPayload); err != nil {
		t.Fatalf("未查到 quota outbox 事件: %v", err)
	}
	var mp messaging.MailPayload
	if err := json.Unmarshal(rawPayload, &mp); err != nil {
		t.Fatal(err)
	}
	wantURL := "http://127.0.0.1:5173/w/" + wsSlug + "/billing"
	if mp.ActionURL != wantURL {
		t.Fatalf("quota action_url 错误: got=%q want=%q", mp.ActionURL, wantURL)
	}

	cat, err := mail.LoadCatalog(filepath.Join("..", "..", "product", "mail"), "Linketic", "http://127.0.0.1:4321/contact", []string{"127.0.0.1:5173", "127.0.0.1:4321"})
	if err != nil {
		t.Fatal(err)
	}
	sender, err := mail.NewMailpitSender("test", "127.0.0.1", 10259, "noreply@linketic.test", cat)
	if err != nil {
		t.Fatal(err)
	}
	mw := &messaging.Worker{Pool: pool, Sender: sender, Cipher: cip}
	if err := mw.HandleOutbox(ctx, outbox.Record{ID: outID, Topic: "mail.send", BusinessKey: bizKey, Payload: rawPayload}); err != nil {
		t.Fatalf("quota 邮件投递 Mailpit 失败: %v", err)
	}

	var msgState string
	_ = pool.QueryRow(ctx, `SELECT state FROM mail_messages WHERE dedupe_key=$1`, bizKey).Scan(&msgState)
	if msgState != "sent" {
		t.Fatalf("期望 mail_messages.state=sent，实际 %q", msgState)
	}

	cli := &http.Client{Timeout: 5 * time.Second}
	resp, err := cli.Get("http://127.0.0.1:8025/api/v1/messages?limit=30")
	if err != nil {
		t.Fatalf("访问 Mailpit API 失败: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	var list struct {
		Messages []struct {
			To []struct {
				Address string `json:"Address"`
			} `json:"To"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range list.Messages {
		for _, to := range m.To {
			if strings.EqualFold(to.Address, ownerEmail) {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("Mailpit API 未找到 quota 邮件 recipient=%s", ownerEmail)
	}
}
