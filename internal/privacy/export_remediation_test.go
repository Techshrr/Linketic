package privacy

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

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

	// O04-2：换桶且存储不支持跨桶删除时（退避到期后再次认领），同样保留 deleted_at 为 NULL
	otherBucket := &memBucketStore{bucket: "bucket-other", configured: true, objects: map[string][]byte{}}
	ewOther := &ExportWorker{Pool: pool, Store: otherBucket, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp.Add(2 * time.Minute) }}
	if n, _ := ewOther.CleanupExpiredExports(ctx, 20); n != 0 || otherBucket.deleteCalls != 0 {
		t.Fatalf("换桶不一致时不应误删或完成清理: n=%d calls=%d", n, otherBucket.deleteCalls)
	}

	// O04-3：原存储恢复且退避到期后再次清理，真正删除对象后才写 deleted_at 与审计
	ewRecover := &ExportWorker{Pool: pool, Store: origStore, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp.Add(10 * time.Minute) }}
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

type memScopedStore struct {
	mu          sync.Mutex
	backend     string
	bucket      string
	configured  bool
	objects     map[string][]byte
	failKeys    map[string]error
	deleteErr   error
	getCalls    int
	deleteCalls map[string]int
}

func newMemScopedStore(backend, bucket string) *memScopedStore {
	return &memScopedStore{
		backend:     backend,
		bucket:      bucket,
		configured:  true,
		objects:     map[string][]byte{},
		failKeys:    map[string]error{},
		deleteCalls: map[string]int{},
	}
}

func (m *memScopedStore) Configured() bool { return m.configured }
func (m *memScopedStore) Backend() string  { return m.backend }
func (m *memScopedStore) Bucket() string   { return m.bucket }

func (m *memScopedStore) Put(_ context.Context, key string, data []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.configured {
		return ErrExportUnavailable
	}
	m.objects[key] = append([]byte(nil), data...)
	return nil
}

func (m *memScopedStore) Get(_ context.Context, key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.getCalls++
	if !m.configured {
		return nil, ErrExportUnavailable
	}
	v, ok := m.objects[key]
	if !ok {
		return nil, ErrExportStoreNotFound
	}
	return append([]byte(nil), v...), nil
}

func (m *memScopedStore) Delete(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleteCalls[key]++
	if err, ok := m.failKeys[key]; ok && err != nil {
		return err
	}
	if m.deleteErr != nil {
		return m.deleteErr
	}
	if _, ok := m.objects[key]; !ok {
		return ErrExportStoreNotFound
	}
	delete(m.objects, key)
	return nil
}

func (m *memScopedStore) totalDeleteCalls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	total := 0
	for _, c := range m.deleteCalls {
		total += c
	}
	return total
}

func (m *memScopedStore) getCallCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.getCalls
}

func (m *memScopedStore) hasObject(key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.objects[key]
	return ok
}

func seedExportUser(t *testing.T, pool *pgxpool.Pool, tag string) (uuid.UUID, uuid.UUID) {
	t.Helper()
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
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1,$2,'active')`, userID, tag); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_emails (id, user_id, address, email_key, verified_at, is_primary) VALUES ($1,$2,$3,$3,now(),true)`, id.NewV7(), userID, tag+"-"+sfx+"@example.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, personal_for, plan_id, region, state) VALUES ($1,$2,$3,$4,$5,'global','active')`, wsID, tag+"空间", tag+"-"+sfx, userID, freeID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`, wsID, userID); err != nil {
		t.Fatal(err)
	}
	return userID, wsID
}

func countExportCleanupAudits(t *testing.T, pool *pgxpool.Pool, exportID uuid.UUID) int {
	t.Helper()
	var cnt int
	if err := pool.QueryRow(context.Background(), `
		SELECT COUNT(*) FROM audit_log
		WHERE object_kind='privacy_export' AND object_id=$1 AND event IN ('privacy.export_expired','privacy.export_deleted')
	`, exportID).Scan(&cnt); err != nil {
		t.Fatal(err)
	}
	return cnt
}

func TestO06ExportStorageBackendAndBucketOwnership(t *testing.T) {
	pool, cip := openExportTestDB(t)
	ctx := context.Background()
	userID, _ := seedExportUser(t, pool, "o06")
	policy := ExportPolicy{Enabled: true, TTLHours: 24, CooldownHours: 0, MaxBytes: 5 << 20, MaxAttempts: 2, LeaseSeconds: 60}
	baseNow := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	t.Run("S3转本地拒绝跨后端下载与误记已删除", func(t *testing.T) {
		s3Store := newMemScopedStore("s3", "bucket-a")
		localStore := newMemScopedStore("local", "")
		enq, err := EnqueueExport(ctx, pool, s3Store, cip, policy, userID, "o06-s3-to-local", baseNow)
		if err != nil {
			t.Fatal(err)
		}
		ewS3 := &ExportWorker{Pool: pool, Store: s3Store, Cipher: cip, Policy: policy, AppOrigin: "https://app.example.test", Now: func() time.Time { return baseNow }}
		if _, err := ewS3.ProcessOne(ctx, enq.ExportID); err != nil {
			t.Fatal(err)
		}
		key := ExportObjectKey(userID, enq.ExportID)
		// 同时在 local 放一个同名 key，验证严禁跨后端读错文件或误删
		_ = localStore.Put(ctx, key, []byte("wrong-backend-data"))

		if _, err := DownloadExport(ctx, pool, localStore, cip, userID, enq.ExportID, "o06-dl-wrong", baseNow.Add(time.Hour)); !errors.Is(err, ErrExportUnavailable) {
			t.Fatalf("S3→local 下载应返回 ErrExportUnavailable，实际 %v", err)
		}
		if localStore.getCallCount() != 0 {
			t.Fatalf("跨后端下载严禁读取目标存储，getCalls=%d", localStore.getCallCount())
		}

		afterExp := baseNow.Add(25 * time.Hour)
		ewLocal := &ExportWorker{Pool: pool, Store: localStore, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
		n, err := ewLocal.CleanupExpiredExports(ctx, 50)
		if err != nil || n != 0 {
			t.Fatalf("S3→local 清理应失败跳过: n=%d err=%v", n, err)
		}
		if localStore.totalDeleteCalls() != 0 {
			t.Fatalf("S3→local 严禁调用 local Delete: calls=%d", localStore.totalDeleteCalls())
		}
		if !s3Store.hasObject(key) || !localStore.hasObject(key) {
			t.Fatal("原 S3 对象与 local 同名对象都不应被删除")
		}
		var state, lastErr string
		var delAt, nextRetryAt *time.Time
		var attempts int
		if err := pool.QueryRow(ctx, `
			SELECT state, deleted_at, cleanup_attempts, cleanup_next_retry_at, cleanup_last_error
			FROM privacy_exports WHERE id=$1
		`, enq.ExportID).Scan(&state, &delAt, &attempts, &nextRetryAt, &lastErr); err != nil {
			t.Fatal(err)
		}
		if state != "expired" || delAt != nil || attempts != 1 || nextRetryAt == nil || !nextRetryAt.After(afterExp) || lastErr != "storage_backend_mismatch" {
			t.Fatalf("状态字段不符合预期: state=%s delAt=%v attempts=%d nextRetryAt=%v lastErr=%q", state, delAt, attempts, nextRetryAt, lastErr)
		}
		if got := countExportCleanupAudits(t, pool, enq.ExportID); got != 0 {
			t.Fatalf("后端不匹配时不应写完成审计，实际=%d", got)
		}

		// 推进时钟并恢复原 S3 后端后应真正删除并写精确 1 条审计
		recoverAt := nextRetryAt.Add(time.Second)
		ewS3Recover := &ExportWorker{Pool: pool, Store: s3Store, Cipher: cip, Policy: policy, Now: func() time.Time { return recoverAt }}
		if n, err := ewS3Recover.CleanupExpiredExports(ctx, 50); err != nil || n != 1 {
			t.Fatalf("恢复原 S3 后应完成清理: n=%d err=%v", n, err)
		}
		if s3Store.hasObject(key) {
			t.Fatal("原 S3 对象应已删除")
		}
		if got := countExportCleanupAudits(t, pool, enq.ExportID); got != 1 {
			t.Fatalf("完成审计应精确 1 条，实际=%d", got)
		}
		// 重复执行不应重复删除或重复写审计
		callsBefore := s3Store.totalDeleteCalls()
		if n, err := ewS3Recover.CleanupExpiredExports(ctx, 50); err != nil || n != 0 || s3Store.totalDeleteCalls() != callsBefore {
			t.Fatalf("重复清理应幂等无副作用: n=%d err=%v calls=%d->%d", n, err, callsBefore, s3Store.totalDeleteCalls())
		}
		if got := countExportCleanupAudits(t, pool, enq.ExportID); got != 1 {
			t.Fatalf("重复清理后审计仍应精确 1 条，实际=%d", got)
		}
	})

	t.Run("本地转S3拒绝跨后端下载与误记已删除", func(t *testing.T) {
		localStore := newMemScopedStore("local", "")
		s3Store := newMemScopedStore("s3", "bucket-a")
		enq, err := EnqueueExport(ctx, pool, localStore, cip, policy, userID, "o06-local-to-s3", baseNow)
		if err != nil {
			t.Fatal(err)
		}
		ewLocal := &ExportWorker{Pool: pool, Store: localStore, Cipher: cip, Policy: policy, AppOrigin: "https://app.example.test", Now: func() time.Time { return baseNow }}
		if _, err := ewLocal.ProcessOne(ctx, enq.ExportID); err != nil {
			t.Fatal(err)
		}
		key := ExportObjectKey(userID, enq.ExportID)
		_ = s3Store.Put(ctx, key, []byte("wrong-backend-data"))

		if _, err := DownloadExport(ctx, pool, s3Store, cip, userID, enq.ExportID, "o06-dl-local-to-s3", baseNow.Add(time.Hour)); !errors.Is(err, ErrExportUnavailable) {
			t.Fatalf("local→S3 下载应返回 ErrExportUnavailable，实际 %v", err)
		}
		if s3Store.getCallCount() != 0 {
			t.Fatalf("跨后端下载严禁读取 S3，getCalls=%d", s3Store.getCallCount())
		}

		afterExp := baseNow.Add(25 * time.Hour)
		ewS3 := &ExportWorker{Pool: pool, Store: s3Store, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
		if n, err := ewS3.CleanupExpiredExports(ctx, 50); err != nil || n != 0 || s3Store.totalDeleteCalls() != 0 {
			t.Fatalf("local→S3 严禁调用 S3 Delete: n=%d err=%v calls=%d", n, err, s3Store.totalDeleteCalls())
		}
		var delAt *time.Time
		var lastErr string
		_ = pool.QueryRow(ctx, `SELECT deleted_at, cleanup_last_error FROM privacy_exports WHERE id=$1`, enq.ExportID).Scan(&delAt, &lastErr)
		if delAt != nil || lastErr != "storage_backend_mismatch" {
			t.Fatalf("local→S3 应保留 deleted_at=NULL 且记录 storage_backend_mismatch: delAt=%v lastErr=%q", delAt, lastErr)
		}
		// 恢复原 local，但模拟原对象确实不存在（ErrExportStoreNotFound），应正常收口且审计精确 1 条
		delete(localStore.objects, key)
		recoverAt := afterExp.Add(2 * time.Minute)
		ewLocalRecover := &ExportWorker{Pool: pool, Store: localStore, Cipher: cip, Policy: policy, Now: func() time.Time { return recoverAt }}
		if n, err := ewLocalRecover.CleanupExpiredExports(ctx, 50); err != nil || n != 1 {
			t.Fatalf("原后端对象已不存在时应完成收口: n=%d err=%v", n, err)
		}
		if got := countExportCleanupAudits(t, pool, enq.ExportID); got != 1 {
			t.Fatalf("原对象不存在收口审计应精确 1 条，实际=%d", got)
		}
	})

	t.Run("S3换桶或当前桶为空拒绝误删与跨桶下载", func(t *testing.T) {
		bucketA := newMemScopedStore("s3", "bucket-a")
		bucketB := newMemScopedStore("s3", "bucket-b")
		bucketEmpty := newMemScopedStore("s3", "")
		enq, err := EnqueueExport(ctx, pool, bucketA, cip, policy, userID, "o06-bucket-switch", baseNow)
		if err != nil {
			t.Fatal(err)
		}
		ewA := &ExportWorker{Pool: pool, Store: bucketA, Cipher: cip, Policy: policy, AppOrigin: "https://app.example.test", Now: func() time.Time { return baseNow }}
		if _, err := ewA.ProcessOne(ctx, enq.ExportID); err != nil {
			t.Fatal(err)
		}
		if _, err := DownloadExport(ctx, pool, bucketB, cip, userID, enq.ExportID, "o06-dl-bucket-b", baseNow.Add(time.Hour)); !errors.Is(err, ErrExportUnavailable) {
			t.Fatalf("换桶下载应返回 ErrExportUnavailable，实际 %v", err)
		}
		if _, err := DownloadExport(ctx, pool, bucketEmpty, cip, userID, enq.ExportID, "o06-dl-bucket-empty", baseNow.Add(time.Hour)); !errors.Is(err, ErrExportUnavailable) {
			t.Fatalf("当前桶为空下载应返回 ErrExportUnavailable，实际 %v", err)
		}

		afterExp := baseNow.Add(25 * time.Hour)
		ewEmpty := &ExportWorker{Pool: pool, Store: bucketEmpty, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
		if n, err := ewEmpty.CleanupExpiredExports(ctx, 50); err != nil || n != 0 || bucketEmpty.totalDeleteCalls() != 0 {
			t.Fatalf("当前桶为空时严禁调用 Delete: n=%d err=%v calls=%d", n, err, bucketEmpty.totalDeleteCalls())
		}
		var delAt *time.Time
		_ = pool.QueryRow(ctx, `SELECT deleted_at FROM privacy_exports WHERE id=$1`, enq.ExportID).Scan(&delAt)
		if delAt != nil {
			t.Fatal("当前桶为空时 deleted_at 必须保持 NULL")
		}
		ewB := &ExportWorker{Pool: pool, Store: bucketB, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp.Add(2 * time.Minute) }}
		if n, err := ewB.CleanupExpiredExports(ctx, 50); err != nil || n != 0 || bucketB.totalDeleteCalls() != 0 {
			t.Fatalf("换桶不一致时严禁调用 Delete: n=%d err=%v calls=%d", n, err, bucketB.totalDeleteCalls())
		}
		if !bucketA.hasObject(ExportObjectKey(userID, enq.ExportID)) {
			t.Fatal("原 bucket-a 对象不应被删除")
		}
		// 恢复 bucket-a 后完成清理
		ewARecover := &ExportWorker{Pool: pool, Store: bucketA, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp.Add(10 * time.Minute) }}
		if n, err := ewARecover.CleanupExpiredExports(ctx, 50); err != nil || n != 1 {
			t.Fatalf("恢复 bucket-a 后应完成清理: n=%d err=%v", n, err)
		}
		if got := countExportCleanupAudits(t, pool, enq.ExportID); got != 1 {
			t.Fatalf("完成审计应精确 1 条，实际=%d", got)
		}
	})
}

func TestO07ExportCleanupStarvationBackoffAndConcurrentClaim(t *testing.T) {
	pool, _ := openExportTestDB(t)
	ctx := context.Background()
	userID, _ := seedExportUser(t, pool, "o07")
	policy := ExportPolicy{Enabled: true, TTLHours: 24, CooldownHours: 0, MaxBytes: 5 << 20, MaxAttempts: 2, LeaseSeconds: 60}
	baseNow := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	store := newMemScopedStore("s3", "bucket-o07")
	ids := make([]uuid.UUID, 51)
	keys := make([]string, 51)
	for i := 0; i < 51; i++ {
		eid := id.NewV7()
		ids[i] = eid
		keys[i] = fmt.Sprintf("privacy-exports/%s/%s.zip.enc", userID.String(), eid.String())
		_ = store.Put(ctx, keys[i], []byte("cipher"))
		if i < 50 {
			store.failKeys[keys[i]] = errors.New("temporary_storage_error")
		}
		createdAt := baseNow.Add(time.Duration(i) * time.Second)
		expAt := createdAt.Add(time.Hour)
		if _, err := pool.Exec(ctx, `
			INSERT INTO privacy_exports (
				id, user_id, state, storage_backend, storage_bucket, object_key,
				filename, created_at, updated_at, ready_at, expires_at
			) VALUES ($1,$2,'ready','s3','bucket-o07',$3,'exp.zip',$4,$4,$4,$5)
		`, eid, userID, keys[i], createdAt, expAt); err != nil {
			t.Fatal(err)
		}
	}

	cleanupNow := baseNow.Add(3 * time.Hour)
	ew := &ExportWorker{Pool: pool, Store: store, Policy: policy, Now: func() time.Time { return cleanupNow }}

	// 第 1 轮：前 50 条失败退避
	n1, err := ew.CleanupExpiredExports(ctx, 50)
	if err != nil || n1 != 0 {
		t.Fatalf("第 1 轮前 50 条应全部失败: n=%d err=%v", n1, err)
	}
	var backoffCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM privacy_exports
		WHERE id = ANY($1) AND state='expired' AND deleted_at IS NULL
		  AND cleanup_attempts = 1 AND cleanup_next_retry_at > $2 AND cleanup_lease_until IS NULL
	`, ids[:50], cleanupNow).Scan(&backoffCount); err != nil {
		t.Fatal(err)
	}
	if backoffCount != 50 {
		t.Fatalf("前 50 条应全部进入退避且释放租约，实际=%d", backoffCount)
	}

	// 第 2 轮（同一时刻）：第 51 条必须立刻被清除，不受前 50 条阻塞
	n2, err := ew.CleanupExpiredExports(ctx, 50)
	if err != nil || n2 != 1 {
		t.Fatalf("第 2 轮应立即清除第 51 条: n=%d err=%v", n2, err)
	}
	if store.hasObject(keys[50]) {
		t.Fatal("第 51 条对象应已删除")
	}
	if got := countExportCleanupAudits(t, pool, ids[50]); got != 1 {
		t.Fatalf("第 51 条审计应精确 1 条，实际=%d", got)
	}

	// 时钟推进且故障恢复后：前 50 条全部清除，每条审计精确 1 条
	for i := 0; i < 50; i++ {
		delete(store.failKeys, keys[i])
	}
	recoverAt := cleanupNow.Add(2 * time.Minute)
	ewRecover := &ExportWorker{Pool: pool, Store: store, Policy: policy, Now: func() time.Time { return recoverAt }}

	// 并发双 worker 跑批，验证无重复删除、无重复审计
	beforeRecoverCalls := make(map[string]int, 50)
	store.mu.Lock()
	for i := 0; i < 50; i++ {
		beforeRecoverCalls[keys[i]] = store.deleteCalls[keys[i]]
	}
	store.mu.Unlock()
	var wg sync.WaitGroup
	var mu sync.Mutex
	totalCleaned := 0
	for wIdx := 0; wIdx < 2; wIdx++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := ewRecover.CleanupExpiredExports(ctx, 50)
			if err != nil {
				t.Errorf("并发清理报错: %v", err)
				return
			}
			mu.Lock()
			totalCleaned += n
			mu.Unlock()
		}()
	}
	wg.Wait()
	if totalCleaned != 50 {
		t.Fatalf("并发双 worker 恢复清理总数应精确 50，实际=%d", totalCleaned)
	}
	for i := 0; i < 50; i++ {
		if store.hasObject(keys[i]) {
			t.Fatalf("第 %d 条对象未删除", i)
		}
		store.mu.Lock()
		delta := store.deleteCalls[keys[i]] - beforeRecoverCalls[keys[i]]
		store.mu.Unlock()
		if delta != 1 {
			t.Fatalf("并发双 worker 第 %d 条恢复后应仅删除 1 次，实际=%d", i, delta)
		}
		if got := countExportCleanupAudits(t, pool, ids[i]); got != 1 {
			t.Fatalf("第 %d 条完成审计应精确 1 条，实际=%d", i, got)
		}
	}
}

type memBackendRouterStore struct {
	*memScopedStore
	mu             sync.Mutex
	backendDeletes []string
	bucketDeletes  []string
}

func (r *memBackendRouterStore) DeleteInBackend(_ context.Context, backend, bucket, key string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.backendDeletes = append(r.backendDeletes, backend+"|"+bucket+"|"+key)
	return nil
}

type memBucketRouterStore struct {
	*memScopedStore
	mu            sync.Mutex
	bucketDeletes []string
}

func (r *memBucketRouterStore) DeleteInBucket(_ context.Context, bucket, key string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.bucketDeletes = append(r.bucketDeletes, bucket+"|"+key)
	return nil
}

func TestDefaultCleanupRetryBackoffSequence(t *testing.T) {
	cases := []struct {
		attempt int
		want    time.Duration
	}{
		{0, 1 * time.Minute},
		{1, 1 * time.Minute},
		{2, 5 * time.Minute},
		{3, 15 * time.Minute},
		{4, 30 * time.Minute},
		{5, 60 * time.Minute},
		{8, 60 * time.Minute},
	}
	for _, tc := range cases {
		if got := defaultCleanupRetryBackoff(tc.attempt); got != tc.want {
			t.Fatalf("defaultCleanupRetryBackoff(%d)=%v, want %v", tc.attempt, got, tc.want)
		}
	}
}

func TestO06ScopedInterfacesAndLeaseBehavior(t *testing.T) {
	pool, cip := openExportTestDB(t)
	ctx := context.Background()
	userID, _ := seedExportUser(t, pool, "o06scope")
	policy := ExportPolicy{Enabled: true, TTLHours: 24, CooldownHours: 0, MaxBytes: 5 << 20, MaxAttempts: 2, LeaseSeconds: 60}
	baseNow := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)

	t.Run("当前Store后端为空时严禁调用Delete", func(t *testing.T) {
		s3Store := newMemScopedStore("s3", "bucket-a")
		blankStore := newMemScopedStore("   ", "")
		enq, err := EnqueueExport(ctx, pool, s3Store, cip, policy, userID, "o06-blank-backend", baseNow)
		if err != nil {
			t.Fatal(err)
		}
		ewBuild := &ExportWorker{Pool: pool, Store: s3Store, Cipher: cip, Policy: policy, Now: func() time.Time { return baseNow }}
		if _, err := ewBuild.ProcessOne(ctx, enq.ExportID); err != nil {
			t.Fatal(err)
		}
		afterExp := baseNow.Add(25 * time.Hour)
		ewBlank := &ExportWorker{Pool: pool, Store: blankStore, Cipher: cip, Policy: policy, Now: func() time.Time { return afterExp }}
		if n, err := ewBlank.CleanupExpiredExports(ctx, 10); err != nil || n != 0 || blankStore.totalDeleteCalls() != 0 {
			t.Fatalf("Store.Backend() 为空时严禁调用 Delete: n=%d err=%v calls=%d", n, err, blankStore.totalDeleteCalls())
		}
		var delAt *time.Time
		var lastErr string
		_ = pool.QueryRow(ctx, `SELECT deleted_at, cleanup_last_error FROM privacy_exports WHERE id=$1`, enq.ExportID).Scan(&delAt, &lastErr)
		if delAt != nil || lastErr != "storage_backend_mismatch" {
			t.Fatalf("后端为空应保留 deleted_at=NULL 且记录 storage_backend_mismatch: delAt=%v lastErr=%q", delAt, lastErr)
		}
		// 清理掉该记录以免影响后续子测试
		_, _ = pool.Exec(ctx, `DELETE FROM privacy_exports WHERE id=$1`, enq.ExportID)
	})

	t.Run("BackendScopedExportStore按三元组删除且不调Delete", func(t *testing.T) {
		eid := id.NewV7()
		key := ExportObjectKey(userID, eid)
		expAt := baseNow.Add(-time.Hour)
		if _, err := pool.Exec(ctx, `
			INSERT INTO privacy_exports (id, user_id, state, storage_backend, storage_bucket, object_key, filename, created_at, updated_at, ready_at, expires_at)
			VALUES ($1,$2,'ready','s3','bucket-old',$3,'exp.zip',$4,$4,$4,$5)
		`, eid, userID, key, baseNow.Add(-2*time.Hour), expAt); err != nil {
			t.Fatal(err)
		}
		router := &memBackendRouterStore{memScopedStore: newMemScopedStore("local", "")}
		ew := &ExportWorker{Pool: pool, Store: router, Policy: policy, Now: func() time.Time { return baseNow }}
		if n, err := ew.CleanupExpiredExports(ctx, 10); err != nil || n != 1 {
			t.Fatalf("BackendScopedExportStore 应成功完成清理: n=%d err=%v", n, err)
		}
		if router.totalDeleteCalls() != 0 {
			t.Fatalf("不应回退调用 Delete: calls=%d", router.totalDeleteCalls())
		}
		if len(router.backendDeletes) != 1 || router.backendDeletes[0] != "s3|bucket-old|"+key {
			t.Fatalf("DeleteInBackend 调用参数不正确: %v", router.backendDeletes)
		}
		if got := countExportCleanupAudits(t, pool, eid); got != 1 {
			t.Fatalf("审计应精确 1 条，实际=%d", got)
		}
	})

	t.Run("BucketScopedExportStore在同后端换桶时按原桶删除", func(t *testing.T) {
		eid := id.NewV7()
		key := ExportObjectKey(userID, eid)
		expAt := baseNow.Add(-time.Hour)
		if _, err := pool.Exec(ctx, `
			INSERT INTO privacy_exports (id, user_id, state, storage_backend, storage_bucket, object_key, filename, created_at, updated_at, ready_at, expires_at)
			VALUES ($1,$2,'ready','s3','bucket-orig',$3,'exp.zip',$4,$4,$4,$5)
		`, eid, userID, key, baseNow.Add(-2*time.Hour), expAt); err != nil {
			t.Fatal(err)
		}
		router := &memBucketRouterStore{memScopedStore: newMemScopedStore("s3", "bucket-new")}
		ew := &ExportWorker{Pool: pool, Store: router, Policy: policy, Now: func() time.Time { return baseNow }}
		if n, err := ew.CleanupExpiredExports(ctx, 10); err != nil || n != 1 {
			t.Fatalf("BucketScopedExportStore 应按原桶完成清理: n=%d err=%v", n, err)
		}
		if router.totalDeleteCalls() != 0 {
			t.Fatalf("不应回退调用 Delete: calls=%d", router.totalDeleteCalls())
		}
		if len(router.bucketDeletes) != 1 || router.bucketDeletes[0] != "bucket-orig|"+key {
			t.Fatalf("DeleteInBucket 调用参数不正确: %v", router.bucketDeletes)
		}
		if got := countExportCleanupAudits(t, pool, eid); got != 1 {
			t.Fatalf("审计应精确 1 条，实际=%d", got)
		}
	})

	t.Run("自定义退避与清理租约生效", func(t *testing.T) {
		eid := id.NewV7()
		key := ExportObjectKey(userID, eid)
		if _, err := pool.Exec(ctx, `
			INSERT INTO privacy_exports (id, user_id, state, storage_backend, storage_bucket, object_key, filename, created_at, updated_at, ready_at, expires_at, cleanup_lease_until)
			VALUES ($1,$2,'ready','local','',$3,'exp.zip',$4,$4,$4,$5,$6)
		`, eid, userID, key, baseNow.Add(-2*time.Hour), baseNow.Add(-time.Hour), baseNow.Add(30*time.Second)); err != nil {
			t.Fatal(err)
		}
		localStore := newMemScopedStore("local", "")
		_ = localStore.Put(ctx, key, []byte("data"))
		localStore.failKeys[key] = errors.New("io_timeout")

		ew := &ExportWorker{
			Pool:                 pool,
			Store:                localStore,
			Policy:               policy,
			Now:                  func() time.Time { return baseNow },
			CleanupLeaseDuration: 10 * time.Second,
			CleanupRetryBackoff:  func(attempt int) time.Duration { return time.Duration(attempt) * 7 * time.Second },
		}
		// 租约未到期时应跳过
		if n, err := ew.CleanupExpiredExports(ctx, 10); err != nil || n != 0 || localStore.totalDeleteCalls() != 0 {
			t.Fatalf("活跃租约期内不应抢占: n=%d err=%v calls=%d", n, err, localStore.totalDeleteCalls())
		}
		// 租约过期后认领并按自定义退避 7s 设置 next_retry_at
		afterLease := baseNow.Add(31 * time.Second)
		ew.Now = func() time.Time { return afterLease }
		if n, err := ew.CleanupExpiredExports(ctx, 10); err != nil || n != 0 {
			t.Fatalf("故障期间应失败退避: n=%d err=%v", n, err)
		}
		var nextRetry *time.Time
		_ = pool.QueryRow(ctx, `SELECT cleanup_next_retry_at FROM privacy_exports WHERE id=$1`, eid).Scan(&nextRetry)
		if nextRetry == nil || !nextRetry.Equal(afterLease.Add(7*time.Second)) {
			t.Fatalf("自定义退避时间不正确: got=%v want=%v", nextRetry, afterLease.Add(7*time.Second))
		}
		// 恢复后推进 7s 完成清理
		delete(localStore.failKeys, key)
		ew.Now = func() time.Time { return afterLease.Add(7 * time.Second) }
		if n, err := ew.CleanupExpiredExports(ctx, 10); err != nil || n != 1 {
			t.Fatalf("退避到期恢复后应完成清理: n=%d err=%v", n, err)
		}
		if got := countExportCleanupAudits(t, pool, eid); got != 1 {
			t.Fatalf("审计应精确 1 条，实际=%d", got)
		}
	})
}
