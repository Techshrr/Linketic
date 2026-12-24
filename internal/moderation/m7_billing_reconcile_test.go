package moderation

import (
	"context"
	"testing"

	"github.com/linketic/linketic/internal/platform/id"
)

func TestBillingReconcilerIdempotentGraceNotice(t *testing.T) {
	pool, _, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()

	var planID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM plan_versions ORDER BY revision ASC LIMIT 1`).Scan(&planID); err != nil {
		t.Fatal(err)
	}
	subID := id.NewV7()
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM subscriptions WHERE id = $1`, subID)
	})

	_, err := pool.Exec(ctx, `
		INSERT INTO subscriptions (id, workspace_id, plan_id, provider, external_id, customer_ref, status, mode, period_start, period_end, cancel_at_end)
		VALUES ($1, $2, $3::uuid, 'stripe', $4, 'cus_test', 'active', 'recurring', now() - interval '28 days', now() + interval '2 days', true)
	`, subID, wsID, planID, "sub_ext_"+subID.String())
	if err != nil {
		t.Fatal(err)
	}

	r := &BillingReconciler{Pool: pool}
	n1, err := r.ReconcileOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n1 < 1 {
		t.Fatalf("期望首次对账至少产生 1 条降级宽限提醒，实际 %d", n1)
	}

	// 第二次运行必须幂等不重复写入
	if _, err := r.ReconcileOnce(ctx); err != nil {
		t.Fatal(err)
	}
	var count int
	_ = pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM notifications
		WHERE user_id = $1 AND template_key = 'downgrade_grace_notice' AND params->>'workspace_id' = $2
	`, userID, wsID.String()).Scan(&count)
	if count != 1 {
		t.Fatalf("AT-057：降级宽限提醒必须幂等去重为 1 条，实际 %d", count)
	}
}
