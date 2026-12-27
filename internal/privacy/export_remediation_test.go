package privacy

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/platform/id"
)

type memBucketStore struct {
	bucket      string
	configured  bool
	objects     map[string][]byte
	deleteErr   error
	deleteCalls int
}

func (m *memBucketStore) Configured() bool { return m.configured }
func (m *memBucketStore) Backend() string  { return "s3" }
func (m *memBucketStore) Bucket() string   { return m.bucket }
func (m *memBucketStore) Put(_ context.Context, key string, data []byte) error {
	if !m.configured {
		return ErrExportUnavailable
	}
	if m.objects == nil {
		m.objects = map[string][]byte{}
	}
	m.objects[key] = append([]byte(nil), data...)
	return nil
}
func (m *memBucketStore) Get(_ context.Context, key string) ([]byte, error) {
	if !m.configured {
		return nil, ErrExportUnavailable
	}
	v, ok := m.objects[key]
	if !ok {
		return nil, ErrExportStoreNotFound
	}
	return v, nil
}
func (m *memBucketStore) Delete(_ context.Context, key string) error {
	m.deleteCalls++
	if m.deleteErr != nil {
		return m.deleteErr
	}
	if _, ok := m.objects[key]; !ok {
		return ErrExportStoreNotFound
	}
	delete(m.objects, key)
	return nil
}

func TestS3ExportStoreImplementsBucketScopedDelete(t *testing.T) {
	var _ BucketScopedExportStore = (*S3ExportStore)(nil)
}

func TestO04CleanupDeferredUntilStorageDeletesAndO05RejectGuard(t *testing.T) {
	pool, cip := openExportTestDB(t)
	ctx := context.Background()
	freeID := uuid.MustParse(freePlanID)
	userID := id.NewV7()
	wsID := id.NewV7()
	sfx := strings.ReplaceAll(userID.String(), "-", "")[20:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM outbox WHERE topic IN ('privacy.export','mail.send') AND (payload->>'export_id' IN (SELECT id::text FROM privacy_exports WHERE user_id=$1) OR business_key IN (SELECT 'privacy_export_ready:' || id::text FROM privacy_exports WHERE user_id=$1))`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id=$1 OR facts->>'user_id'=$2`, userID, userID.String())
		_, _ = pool.Exec(bg, `DELETE FROM privacy_exports WHERE user_id=$1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE user_id=$1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE user_id=$1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM user_emails WHERE user_id=$1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, userID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,'O04O05测试','active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$3,now(),true)`, id.NewV7(), userID, "o04-"+sfx+"@example.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,'O04空间',$2,$3,$4,'global','active')`, wsID, "o04-"+sfx, userID, freeID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	policy := ExportPolicy{Enabled: true, TTLHours: 24, CooldownHours: 0, MaxBytes: 5 << 20, MaxAttempts: 2, LeaseSeconds: 60}
	origStore := &memBucketStore{bucket: "bucket-orig", configured: true, objects: map[string][]byte{}}

	// O04-1：生成导出包并模拟过期
	enq, err := EnqueueExport(ctx, pool, origStore, cip, policy, userID, "o04-enq", now)
	if err != nil {
		t.Fatal(err)
	}
	ewBuild := &ExportWorker{Pool: pool, Store: origStore, Cipher: cip, Policy: policy, AppOrigin: "https://app.example.test", Now: func() time.Time { return now }}
	if _, err := ewBuild.ProcessOne(ctx, enq.ExportID); err != nil {
		t.Fatal(err)
	}
	afterExp := now.Add(25 * time.Hour)

	// 存储未配置时：下载立刻 410，Cleanup 置 state='expired' 但绝不写 deleted_at
	if _, err := DownloadExport(ctx, pool, nil, cip, userID, enq.ExportID, "o04-dl-nil", afterExp); !errors.Is(err, ErrExportExpired) {
		t.Fatalf("过期后即使 Store 为空也应返回 ErrExportExpired，实际 %v", err)
	}
	ewNil := &ExportWorker{Pool: pool, Store: nil, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
	cleaned, err := ewNil.CleanupExpiredExports(ctx, 20)
	if err != nil || cleaned != 0 {
		t.Fatalf("Store 未配置时不应完成物理清理: cleaned=%d err=%v", cleaned, err)
	}
	var st string
	var delAt *time.Time
	_ = pool.QueryRow(ctx, `SELECT state, deleted_at FROM privacy_exports WHERE id=$1`, enq.ExportID).Scan(&st, &delAt)
	if st != "expired" || delAt != nil {
		t.Fatalf("Store 未配置时应置 expired 且 deleted_at 为 NULL: state=%s delAt=%v", st, delAt)
	}

	// O04-2：换桶且存储不支持跨桶删除时，同样保留 deleted_at 为 NULL
	otherBucket := &memBucketStore{bucket: "bucket-other", configured: true, objects: map[string][]byte{}}
	ewOther := &ExportWorker{Pool: pool, Store: otherBucket, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
	if n, _ := ewOther.CleanupExpiredExports(ctx, 20); n != 0 || otherBucket.deleteCalls != 0 {
		t.Fatalf("换桶不一致时不应误删或完成清理: n=%d calls=%d", n, otherBucket.deleteCalls)
	}

	// O04-3：原存储恢复后再次清理，真正删除对象后才写 deleted_at 与审计
	ewRecover := &ExportWorker{Pool: pool, Store: origStore, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
	if n, err := ewRecover.CleanupExpiredExports(ctx, 20); err != nil || n != 1 {
		t.Fatalf("恢复原存储后应完成清理: n=%d err=%v", n, err)
	}
	_ = pool.QueryRow(ctx, `SELECT deleted_at FROM privacy_exports WHERE id=$1`, enq.ExportID).Scan(&delAt)
	if delAt == nil || len(origStore.objects) != 0 {
		t.Fatalf("物理删除成功后应写 deleted_at 并移除对象: delAt=%v objs=%d", delAt, len(origStore.objects))
	}

	// O05：历史已驳回隐私申请绝不被 Worker 覆盖为 ready 或发就绪邮件
	enq2, err := EnqueueExport(ctx, pool, origStore, cip, policy, userID, "o05-enq", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE privacy_requests SET state='rejected', finished_at=now() WHERE id=$1`, enq2.PrivacyRequestID); err != nil {
		t.Fatal(err)
	}
	if _, err := ewBuild.ProcessOne(ctx, enq2.ExportID); err != nil {
		t.Fatalf("处理历史已驳回任务不应报错: %v", err)
	}
	var st2, prSt2 string
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_exports WHERE id=$1`, enq2.ExportID).Scan(&st2)
	_ = pool.QueryRow(ctx, `SELECT state FROM privacy_requests WHERE id=$1`, enq2.PrivacyRequestID).Scan(&prSt2)
	if st2 == "ready" || prSt2 != "rejected" {
		t.Fatalf("已驳回任务被错误覆盖: export=%s req=%s", st2, prSt2)
	}
	var mailCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM outbox WHERE topic='mail.send' AND business_key=$1`, "privacy_export_ready:"+enq2.ExportID.String()).Scan(&mailCnt)
	if mailCnt != 0 {
		t.Fatalf("已驳回任务绝不能发送 export 就绪邮件，实际=%d", mailCnt)
	}
}
