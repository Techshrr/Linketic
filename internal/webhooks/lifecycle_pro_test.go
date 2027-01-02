package webhooks_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/webhooks"
)

func TestWebhookDeadLetterAttemptsAndSuppressionNoRevive(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	ws := env.newWorkspace(t, "w02-dlq")

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

	sec := "whsec_w02_dead_letter_secret"
	epID := env.addHook(t, ws.wsID, "https://hooks.receiver.example/dlq", sec, []string{webhooks.EventResourceCreated}, true)

	mr := newMockReceiver(t, func(path string, attempt int, r *http.Request) int {
		return http.StatusInternalServerError
	})

	now := time.Now().UTC()
	disp := &webhooks.Dispatcher{
		Pool:            env.pool,
		Cipher:          env.cipher,
		Enabled:         true,
		HTTPClient:      mr.client,
		BackoffSchedule: []time.Duration{120 * time.Millisecond, 120 * time.Millisecond},
		MaxAttempts:     3,
		Logger:          logger,
		Now:             func() time.Time { return now },
	}

	resID := id.NewV7()
	key := webhooks.ResourceCreatedKey(resID)
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, ws.wsID, webhooks.EventResourceCreated, key, map[string]any{
		"resource_id": resID.String(),
		"status":      "active",
	}); err != nil {
		t.Fatalf("入队失败: %v", err)
	}

	// 推进 3 轮触发耗尽进入死信（dead_letter）。
	for i := 0; i < 3; i++ {
		env.drainWebhooks(t, disp)
		if i < 2 {
			now = now.Add(500 * time.Millisecond)
			_, _ = env.pool.Exec(ctx, `UPDATE outbox SET available_at = now() - interval '1 second' WHERE topic = $1 AND business_key = $2`, webhooks.TopicDispatch, key)
		}
	}

	var eventID uuid.UUID
	var attempts int
	var httpStatus *int
	var lastErrCode string
	var deadLetterAt *time.Time
	var lastAttemptID *uuid.UUID
	if err := env.pool.QueryRow(ctx, `
		SELECT d.event_id, d.attempts, d.http_status, COALESCE(d.last_error_code, ''), d.dead_letter_at, d.last_attempt_id
		FROM deliveries d
		JOIN outbox o ON o.id = d.event_id
		WHERE d.endpoint_id = $1 AND o.business_key = $2
	`, epID, key).Scan(&eventID, &attempts, &httpStatus, &lastErrCode, &deadLetterAt, &lastAttemptID); err != nil {
		t.Fatalf("查询死信行失败: %v", err)
	}
	if attempts != 3 || httpStatus == nil || *httpStatus != 500 || lastErrCode != "http_5xx" || deadLetterAt == nil || lastAttemptID == nil {
		t.Fatalf("死信状态不符: att=%d status=%v err=%q dlq=%v lastAtt=%v", attempts, httpStatus, lastErrCode, deadLetterAt, lastAttemptID)
	}

	// 核对 webhook_delivery_attempts 含 3 条独立 attempt_id，且与 HTTP X-Linketic-Attempt 头一致。
	var attCount int
	if err := env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM webhook_delivery_attempts WHERE endpoint_id = $1 AND event_id = $2`, epID, eventID).Scan(&attCount); err != nil || attCount != 3 {
		t.Fatalf("尝试明细记录数不符: count=%d err=%v", attCount, err)
	}
	calls := mr.snapshot()
	if len(calls) != 3 {
		t.Fatalf("预期实际外发 3 次，实得 %d", len(calls))
	}
	seenAttempts := make(map[string]struct{})
	for _, c := range calls {
		if c.DeliveryID != eventID.String() {
			t.Fatalf("自动重试必须保留原 X-Linketic-Delivery: got=%s want=%s", c.DeliveryID, eventID.String())
		}
		if c.AttemptID == "" {
			t.Fatal("每次投递尝试必须携带 X-Linketic-Attempt")
		}
		if _, dup := seenAttempts[c.AttemptID]; dup {
			t.Fatalf("重试尝试的 X-Linketic-Attempt 必须唯一: %s", c.AttemptID)
		}
		seenAttempts[c.AttemptID] = struct{}{}
	}
	if _, ok := seenAttempts[lastAttemptID.String()]; !ok {
		t.Fatalf("deliveries.last_attempt_id=%s 未出现在实际发出的 Attempt 头集合中", lastAttemptID.String())
	}

	// 验证再次 drain 绝不自动复活死信或抑制任务。
	if n := env.drainWebhooks(t, disp); n != 0 {
		t.Fatalf("死信终态绝不应被自动复活，实得 %d", n)
	}
	if strings.Contains(logBuf.String(), sec) {
		t.Fatal("日志中泄漏了明文签名密钥")
	}

	// 端到端验证重放排队后取消订阅/停用端点会被 Dispatcher 二次复核抑制且绝不外发。
	replayAttID := id.NewV7()
	if _, err := webhooks.EnqueueReplayTx(ctx, env.pool, webhooks.ReplayEnqueueRequest{
		WorkspaceID:     ws.wsID,
		EndpointID:      epID,
		OriginalEventID: eventID,
		AttemptID:       replayAttID,
		EventName:       webhooks.EventResourceCreated,
		Data:            map[string]any{"resource_id": resID.String()},
		ReplayedBy:      ws.userID,
		ReplayReason:    "排队后取消订阅验证",
	}); err != nil {
		t.Fatalf("EnqueueReplayTx 失败: %v", err)
	}
	_, _ = env.pool.Exec(ctx, `UPDATE webhook_endpoints SET events = ARRAY['domain.active']::text[] WHERE id = $1`, epID)
	beforeUnsub := len(mr.snapshot())
	env.drainWebhooks(t, disp)
	if len(mr.snapshot()) != beforeUnsub {
		t.Fatal("取消订阅后排队的重放绝不应外发")
	}
	var supReason string
	if err := env.pool.QueryRow(ctx, `
		SELECT COALESCE(suppressed_reason, '')
		FROM deliveries
		WHERE endpoint_id = $1 AND replayed_from_event_id = $2
	`, epID, eventID).Scan(&supReason); err != nil || supReason != "event_unsubscribed" {
		t.Fatalf("取消订阅重放抑制原因不符: reason=%q err=%v", supReason, err)
	}
}

func TestWebhookDualSignatureRotationAndCleanup(t *testing.T) {
	env := setupTestEnv(t)
	ctx := context.Background()
	ws := env.newWorkspace(t, "w04-rot")

	oldSecret := "whsec_old_rotation_test_aaa"
	newSecret := "whsec_new_rotation_test_bbb"
	epID := env.addHook(t, ws.wsID, "https://hooks.receiver.example/rot", newSecret, []string{webhooks.EventResourceCreated}, true)

	// 写入仍在过渡期内的旧密钥密文。
	oldCipher, err := env.cipher.Encrypt([]byte(oldSecret), webhooks.AAD(epID))
	if err != nil {
		t.Fatalf("加密旧密钥失败: %v", err)
	}
	now := time.Now().UTC()
	exp := now.Add(24 * time.Hour)
	if _, err := env.pool.Exec(ctx, `
		UPDATE webhook_endpoints
		SET prev_secret_cipher = $2,
		    prev_secret_expires_at = $3,
		    rotated_at = $4,
		    key_version = 2
		WHERE id = $1
	`, epID, oldCipher, exp, now); err != nil {
		t.Fatalf("更新轮换字段失败: %v", err)
	}

	var (
		gotSig     string
		gotSigVer  string
		gotKeyVer  string
		gotAttempt string
		gotBody    []byte
		hitCount   int32
	)
	mr := newMockReceiver(t, func(path string, attempt int, r *http.Request) int {
		atomic.AddInt32(&hitCount, 1)
		gotSigVer = r.Header.Get("X-Linketic-Signature-Version")
		gotKeyVer = r.Header.Get("X-Linketic-Key-Version")
		gotAttempt = r.Header.Get("X-Linketic-Attempt")
		return http.StatusNoContent
	})

	disp := &webhooks.Dispatcher{
		Pool:       env.pool,
		Cipher:     env.cipher,
		Enabled:    true,
		HTTPClient: mr.client,
		Now:        func() time.Time { return now },
	}

	// 1. 过渡期内：必须输出双签，新钥和旧钥各自验签均通过，错签/超窗拒绝。
	res1 := id.NewV7()
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, ws.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(res1), map[string]any{"resource_id": res1.String()}); err != nil {
		t.Fatalf("入队过渡期事件失败: %v", err)
	}
	env.drainWebhooks(t, disp)
	calls := mr.snapshot()
	if len(calls) != 1 || gotSigVer != "v1" || gotKeyVer != "2" || gotAttempt == "" {
		t.Fatalf("双签头不符: calls=%d sigVer=%q keyVer=%q attempt=%q", len(calls), gotSigVer, gotKeyVer, gotAttempt)
	}
	gotSig = calls[0].Signature
	gotBody = calls[0].Body
	if strings.Count(gotSig, ",v1=") != 2 {
		t.Fatalf("过渡期内应包含两个 v1 签名，实得 %q", gotSig)
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{newSecret}, now, webhooks.DefaultSignatureMaxSkew); err != nil {
		t.Fatalf("过渡期双签用新密钥验签失败: %v", err)
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{oldSecret}, now, webhooks.DefaultSignatureMaxSkew); err != nil {
		t.Fatalf("过渡期双签用旧密钥验签失败: %v", err)
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{"whsec_wrong"}, now, webhooks.DefaultSignatureMaxSkew); err == nil {
		t.Fatal("错误密钥不应通过双签验签")
	}
	if err := webhooks.VerifySignature(gotSig, gotBody, []string{newSecret}, now.Add(301*time.Second), webhooks.DefaultSignatureMaxSkew); err == nil {
		t.Fatal("超窗时间戳不应通过验签")
	}

	// 2. 过渡期结束后（清理前将旧密钥到期时间调至过去 1 分钟，模拟时钟到达过渡终点）：绝不再输出旧签。
	if _, err := env.pool.Exec(ctx, `UPDATE webhook_endpoints SET prev_secret_expires_at = $2 WHERE id = $1`, epID, now.Add(-time.Minute)); err != nil {
		t.Fatalf("模拟旧密钥过期失败: %v", err)
	}
	res2 := id.NewV7()
	if err := webhooks.EnqueueEvent(ctx, env.pool, true, ws.wsID, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(res2), map[string]any{"resource_id": res2.String()}); err != nil {
		t.Fatalf("入队过渡后事件失败: %v", err)
	}
	env.drainWebhooks(t, disp)
	calls = mr.snapshot()
	if len(calls) != 2 {
		t.Fatalf("预期累计 2 次投递，实得 %d", len(calls))
	}
	afterSig := calls[1].Signature
	afterBody := calls[1].Body
	if strings.Count(afterSig, ",v1=") != 1 {
		t.Fatalf("过渡期结束后仅应输出单新签，实得 %q", afterSig)
	}
	if err := webhooks.VerifySignature(afterSig, afterBody, []string{newSecret}, now, webhooks.DefaultSignatureMaxSkew); err != nil {
		t.Fatalf("过渡后新密钥验签失败: %v", err)
	}
	if err := webhooks.VerifySignature(afterSig, afterBody, []string{oldSecret}, now, webhooks.DefaultSignatureMaxSkew); err == nil {
		t.Fatal("过渡后旧密钥必须拒绝")
	}

	// 3. 定时清理函数清除过期旧密钥密文。
	cleaned, err := webhooks.CleanupExpiredPreviousSecrets(ctx, env.pool, now)
	if err != nil || cleaned != 1 {
		t.Fatalf("CleanupExpiredPreviousSecrets 异常: cleaned=%d err=%v", cleaned, err)
	}
	var stillHasPrev bool
	_ = env.pool.QueryRow(ctx, `SELECT prev_secret_cipher IS NOT NULL FROM webhook_endpoints WHERE id = $1`, epID).Scan(&stillHasPrev)
	if stillHasPrev {
		t.Fatal("过期旧密钥密文应已被置 NULL")
	}
}
