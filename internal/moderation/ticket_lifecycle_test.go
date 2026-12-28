package moderation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/settings"
)

func TestTicketLifecycleWorkerEndToEnd(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过工单生命周期集成测试：未设置 POSTGRES_DSN")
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

	// 与其他触碰全局 system_settings 的测试共享 advisory lock，避免并发相互覆盖。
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
		key[i] = byte(i + 29)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	settingsSvc := settings.NewService(pool, cip, config.Config{AppEnv: "test"})

	userID := id.NewV7()
	staffID := id.NewV7()
	email := "ticket-lc-" + userID.String()[26:] + "@example.org"
	tNo := func(tag string, tid uuid.UUID) string {
		return "LK-LC-" + tag + "-" + strings.ToUpper(tid.String()[28:])
	}

	var createdTickets []uuid.UUID
	t.Cleanup(func() {
		bg := context.Background()
		for _, tid := range createdTickets {
			_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic='mail.send' AND business_key LIKE $1`, "%"+tid.String()+"%")
			_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id = $1`, userID)
			_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE object_kind = 'ticket' AND object_id = $1`, tid)
			_, _ = pool.Exec(bg, `DELETE FROM tickets WHERE id = $1`, tid)
		}
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'operations'`)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, staffID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '工单测试客户', 'active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary)
		VALUES ($1, $2, $3, $4, now(), true)
	`, id.NewV7(), userID, email, strings.ToLower(email)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO staff (id, sso_subject, role, active)
		VALUES ($1, $2, 'support', true)
	`, staffID, "staff-lc-"+staffID.String()[26:]); err != nil {
		t.Fatal(err)
	}

	baseNow := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	worker := &TicketLifecycleWorker{
		Pool:      pool,
		Cipher:    cip,
		Settings:  settingsSvc,
		AppOrigin: "https://app.linketic.example",
		Now:       func() time.Time { return baseNow },
	}

	saveOps := func(autoClose bool, closeDays int, remind bool, remindHours int, notifyClosed bool) {
		t.Helper()
		_, _, err := settingsSvc.SaveOperations(ctx, settings.OperationsValue{
			TicketsEnabled:          true,
			TicketsRateLimitPer10m:  15,
			TicketsDefaultPriority:  "normal",
			TicketsAutoCloseEnabled: autoClose,
			TicketsAutoCloseDays:    closeDays,
			TicketsReminderEnabled:  remind,
			TicketsReminderHours:    remindHours,
			TicketsNotifyCreated:    true,
			TicketsNotifyReplied:    true,
			TicketsNotifyResolved:   true,
			TicketsNotifyAutoClosed: notifyClosed,
			TrashRetentionDays:      30,
			AnalyticsRetentionDays:  365,
			AuditRetentionDays:      1095,
		}, &staffID)
		if err != nil {
			t.Fatalf("保存 operations 设置失败: %v", err)
		}
	}

	insertTicket := func(tag string, uid *uuid.UUID, createdByKind string, createdByID uuid.UUID, status string, waiting *time.Time) uuid.UUID {
		t.Helper()
		tid := id.NewV7()
		createdTickets = append(createdTickets, tid)
		_, err := pool.Exec(ctx, `
			INSERT INTO tickets (
				id, ticket_no, user_id, category, priority, status,
				title, description, created_by_kind, created_by_id, waiting_customer_since
			) VALUES ($1, $2, $3, 'support', 'normal', $4, $5, '工单生命周期集成测试描述', $6, $7, $8)
		`, tid, tNo(tag, tid), uid, status, "测试工单-"+tag, createdByKind, createdByID, waiting)
		if err != nil {
			t.Fatalf("插入测试工单 %s 失败: %v", tag, err)
		}
		return tid
	}

	// 默认策略：auto_close=7d (168h), reminder=48h
	saveOps(true, 7, true, 48, true)

	tNotDueTime := baseNow.Add(-20 * time.Hour)
	tRemindTime := baseNow.Add(-50 * time.Hour) // 剩 118h = 4d22h
	tCloseTime := baseNow.Add(-170 * time.Hour)
	tStaffInternalTime := baseNow.Add(-200 * time.Hour)
	tRepliedLaterTime := baseNow.Add(-180 * time.Hour)

	tNotDue := insertTicket("NOTDUE", &userID, "user", userID, "in_progress", &tNotDueTime)
	tRemind := insertTicket("REMIND", &userID, "user", userID, "in_progress", &tRemindTime)
	tClose := insertTicket("CLOSE", &userID, "user", userID, "resolved", &tCloseTime)
	tWaitingStaff := insertTicket("WAITSTAFF", &userID, "user", userID, "open", nil)
	tInternal := insertTicket("INTERNAL", nil, "staff", staffID, "open", &tStaffInternalTime)
	tStaffForUser := insertTicket("STAFFUSER", &userID, "staff", staffID, "open", &tStaffInternalTime)
	tCustomerReplied := insertTicket("REPLIED", &userID, "user", userID, "in_progress", &tRepliedLaterTime)

	// 模拟客户已回复，清空等待计时与提醒标记
	if _, err := pool.Exec(ctx, `
		UPDATE tickets SET waiting_customer_since = NULL, reply_reminder_sent_at = NULL WHERE id = $1
	`, tCustomerReplied); err != nil {
		t.Fatal(err)
	}

	// 读取异常不可退回默认提醒或关单，恢复配置后仍须处理同一批工单。
	if _, err := pool.Exec(ctx, `UPDATE system_settings SET value=jsonb_set(value,'{tickets_auto_close_enabled}','"wrong"'::jsonb) WHERE key=$1`, settings.KeyOperations); err != nil {
		t.Fatal(err)
	}
	if r, c, err := worker.ProcessOnce(ctx); err == nil || r != 0 || c != 0 {
		t.Fatalf("无效配置仍处理工单: %d %d %v", r, c, err)
	}
	saveOps(true, 7, true, 48, true)

	// 第 1 轮：仅提醒 tRemind、自动关闭 tClose
	reminded, closed, err := worker.ProcessOnce(ctx)
	if err != nil {
		t.Fatalf("第 1 轮 ProcessOnce 失败: %v", err)
	}
	if reminded != 1 || closed != 1 {
		t.Fatalf("期望第 1 轮 reminded=1 closed=1，实际 reminded=%d closed=%d", reminded, closed)
	}

	// 第 2 轮幂等：不应重复提醒或关闭
	reminded2, closed2, err := worker.ProcessOnce(ctx)
	if err != nil {
		t.Fatalf("第 2 轮 ProcessOnce 失败: %v", err)
	}
	if reminded2 != 0 || closed2 != 0 {
		t.Fatalf("期望第 2 轮幂等 reminded=0 closed=0，实际 reminded=%d closed=%d", reminded2, closed2)
	}

	// 校验 tRemind 邮件与 action_hint
	var remindPayload []byte
	if err := pool.QueryRow(ctx, `
		SELECT payload FROM outbox WHERE topic = 'mail.send' AND business_key LIKE $1
	`, "ticket_reply_reminder:"+tRemind.String()+":%").Scan(&remindPayload); err != nil {
		t.Fatalf("未找到 tRemind 的提醒邮件 outbox 记录: %v", err)
	}
	var rp struct {
		TemplateKey     string            `json:"template_key"`
		RecipientCipher string            `json:"recipient_cipher"`
		AAD             string            `json:"aad"`
		ActionURL       string            `json:"action_url"`
		Vars            map[string]string `json:"vars"`
	}
	if err := json.Unmarshal(remindPayload, &rp); err != nil {
		t.Fatal(err)
	}
	if rp.TemplateKey != "ticket_reply_reminder" {
		t.Fatalf("提醒邮件模板键错误: %s", rp.TemplateKey)
	}
	if rp.ActionURL != "https://app.linketic.example/tickets/"+tRemind.String() {
		t.Fatalf("提醒邮件 action_url 错误: %s", rp.ActionURL)
	}
	if !strings.Contains(rp.Vars["action_hint"], "4 天 22 小时后自动关闭") {
		t.Fatalf("提醒邮件 action_hint 未包含准确倒计时: %q", rp.Vars["action_hint"])
	}
	rawCipher, err := base64.StdEncoding.DecodeString(rp.RecipientCipher)
	if err != nil {
		t.Fatal(err)
	}
	decEmail, err := cip.Decrypt(rawCipher, []byte(rp.AAD))
	if err != nil || string(decEmail) != email {
		t.Fatalf("提醒邮件收件人解密校验失败: got=%q want=%q err=%v", string(decEmail), email, err)
	}

	// 校验 tClose 状态、时间线、站内信、邮件与审计
	var closeStatus string
	var closeAt *time.Time
	var closeWaiting *time.Time
	if err := pool.QueryRow(ctx, `SELECT status, closed_at, waiting_customer_since FROM tickets WHERE id = $1`, tClose).Scan(&closeStatus, &closeAt, &closeWaiting); err != nil {
		t.Fatal(err)
	}
	if closeStatus != "closed" || closeAt == nil || closeWaiting != nil {
		t.Fatalf("tClose 状态不符合预期: status=%s closed_at=%v waiting=%v", closeStatus, closeAt, closeWaiting)
	}
	var sysCommentCount, notifCount, auditCount, closeMailCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM ticket_comments WHERE ticket_id = $1 AND author_kind = 'system' AND event_type = 'status_change'`, tClose).Scan(&sysCommentCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND template_key = 'ticket_auto_closed' AND params->>'ticket_id' = $2`, userID, tClose.String()).Scan(&notifCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE object_kind = 'ticket' AND object_id = $1 AND event = 'ticket.auto_closed' AND actor_kind = 'system'`, tClose).Scan(&auditCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE topic = 'mail.send' AND business_key LIKE $1`, "ticket_auto_closed:"+tClose.String()+":%").Scan(&closeMailCount)
	if sysCommentCount != 1 || notifCount != 1 || auditCount != 1 || closeMailCount != 1 {
		t.Fatalf("tClose 联动计数异常: comment=%d notif=%d audit=%d mail=%d", sysCommentCount, notifCount, auditCount, closeMailCount)
	}

	// 校验未到期、客服未回复、客户已回复、内部工单均未被误动
	for _, untouched := range []uuid.UUID{tNotDue, tWaitingStaff, tInternal, tStaffForUser, tCustomerReplied} {
		var st string
		if err := pool.QueryRow(ctx, `SELECT status FROM tickets WHERE id = $1`, untouched).Scan(&st); err != nil {
			t.Fatal(err)
		}
		if st == "closed" {
			t.Fatalf("工单 %s 不应被自动关闭", untouched)
		}
	}

	// 验证关闭自动关单开关时：1) 不关单 2) 提醒 action_hint 不包含“自动关闭”
	tNoAutoCloseTime := baseNow.Add(-100 * time.Hour)
	tNoAutoClose := insertTicket("NOAUTO", &userID, "user", userID, "in_progress", &tNoAutoCloseTime)
	saveOps(false, 2, true, 48, true)
	reminded3, closed3, err := worker.ProcessOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if reminded3 != 1 || closed3 != 0 {
		t.Fatalf("关闭自动关单时应仅提醒不关单: reminded=%d closed=%d", reminded3, closed3)
	}
	var noAutoHintPayload []byte
	if err := pool.QueryRow(ctx, `SELECT payload FROM outbox WHERE topic='mail.send' AND business_key LIKE $1`, "ticket_reply_reminder:"+tNoAutoClose.String()+":%").Scan(&noAutoHintPayload); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(noAutoHintPayload), "自动关闭") {
		t.Fatalf("未开启自动关单时，提醒文案不得误导会自动关闭: %s", string(noAutoHintPayload))
	}

	// 验证关闭 remind + 关闭 notify_auto_closed：仍自动关单但不入队邮件
	tSilentTime := baseNow.Add(-100 * time.Hour)
	tSilent := insertTicket("SILENT", &userID, "user", userID, "open", &tSilentTime)
	saveOps(true, 1, false, 12, false)
	reminded4, closed4, err := worker.ProcessOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if reminded4 != 0 || closed4 != 3 { // tRemind(50h) + tNoAutoClose(100h) + tSilent(100h)
		t.Fatalf("期望关闭提醒且 1 天自动关单时 reminded=0 closed=3，实际 reminded=%d closed=%d", reminded4, closed4)
	}
	var silentMailCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE topic='mail.send' AND business_key LIKE $1`, "ticket_auto_closed:"+tSilent.String()+":%").Scan(&silentMailCount)
	if silentMailCount != 0 {
		t.Fatalf("tickets_notify_auto_closed=false 时不应入队自动关闭邮件，实际 %d", silentMailCount)
	}
}
