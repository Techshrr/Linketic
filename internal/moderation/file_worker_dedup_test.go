package moderation

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestFileWorkerDisabledScannerDedupAndCompletes(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 FileWorker 停用去重集成测试：未设置 POSTGRES_DSN")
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

	uID, wsID, upID, fID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM scans WHERE file_id=$1`, fID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM files WHERE id=$1`, fID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id=$1`, upID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '去重测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '去重空间', $2, $3, 'global')`, wsID, "ws-dedup-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1,$2,$3,'a.bin',$4,12,'application/octet-stream','completed',now()+interval '1 hour')`, upID, wsID, uID, "dedup/"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'a.bin','application/octet-stream',12,'pending')`, fID, wsID, upID, "dedup/"+sfx, strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}

	fw := &FileWorker{
		Pool: pool,
		ScannerResolver: func(context.Context) (filescan.Scanner, string, error) {
			return nil, "disabled", nil
		},
	}
	payload, _ := json.Marshal(FileScanPayload{
		FileID: fID.String(), WorkspaceID: wsID.String(), Bucket: "test-bucket", ObjectKey: "dedup/" + sfx,
		Filename: "a.bin", MediaType: "application/octet-stream", SizeBytes: 12, SHA256: strings.Repeat("b", 64),
	})
	rec := outbox.Record{BusinessKey: "dedup-" + sfx, Payload: payload}

	// 连续调用两次：都必须返回 nil（完结 outbox），保持 pending，且仅 1 条通知与 1 条审计
	for i := 0; i < 2; i++ {
		if err := fw.HandleOutbox(ctx, rec); err != nil {
			t.Fatalf("停用扫描器第 %d 次应返回 nil 完结 outbox, 实际=%v", i+1, err)
		}
	}
	var st string
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&st)
	if st != "pending" {
		t.Fatalf("停用时必须保持 pending, 实际=%q", st)
	}
	var noticeCnt, auditCnt, scanCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM notifications WHERE user_id=$1 AND template_key='file_scan_error'`, uID).Scan(&noticeCnt)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE workspace_id=$1 AND event='file.scanned' AND object_id=$2`, wsID, fID).Scan(&auditCnt)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM scans WHERE file_id=$1 AND provider='disabled' AND verdict='error'`, fID).Scan(&scanCnt)
	if noticeCnt != 1 || auditCnt != 1 || scanCnt != 1 {
		t.Fatalf("期望仅 1 条通知、1 条审计与 1 条 scans 记录, 实际 notice=%d audit=%d scans=%d", noticeCnt, auditCnt, scanCnt)
	}
}
