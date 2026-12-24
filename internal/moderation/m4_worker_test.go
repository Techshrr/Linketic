package moderation

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestFileWorkerScanAndExpiredCleanup(t *testing.T) {
	pool, rdb, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()
	scanner, err := filescan.NewFixtureScanner("test")
	if err != nil {
		t.Fatal(err)
	}
	fw := &FileWorker{Pool: pool, Redis: rdb, Scanner: scanner}

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM scans WHERE file_id IN (SELECT id FROM files WHERE workspace_id = $1)`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM notifications WHERE user_id = $1`, userID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM files WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM uploads WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
	})

	// 1. clean 文件结算 lifetime bytes_stored
	up1, f1 := id.NewV7(), id.NewV7()
	_, _ = pool.Exec(ctx, `
		INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
		VALUES ($1, 'bytes_stored', 'lifetime', 0, 1000)
	`, wsID)
	_, _ = pool.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, 1000)
	`, id.NewV7(), wsID, "reserve_file:"+up1.String())
	k1 := "k/" + up1.String() + "/photo.png"
	_, err = pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'photo.png', $4, 1000, 'image/png', 'completed', now() + interval '1 day')
	`, up1, wsID, userID, k1)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan)
		VALUES ($1, $2, $3, 's3', 'linketic-dev-private', $4, $5, 'photo.png', 'image/png', 1000, 'pending')
	`, f1, wsID, up1, k1, crypto.SHA256Hex([]byte("photo")))
	if err != nil {
		t.Fatal(err)
	}
	p1, _ := json.Marshal(FileScanPayload{
		FileID: f1.String(), WorkspaceID: wsID.String(), Bucket: "linketic-dev-private",
		ObjectKey: "k/photo.png", Filename: "photo.png", MediaType: "image/png", SizeBytes: 1000,
	})
	if err := fw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "file.scan", BusinessKey: "file_scan:" + f1.String(), Payload: p1}); err != nil {
		t.Fatal(err)
	}
	var scan1 string
	var used1, res1 int64
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id = $1`, f1).Scan(&scan1)
	_ = pool.QueryRow(ctx, `SELECT used, reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID).Scan(&used1, &res1)
	if scan1 != "clean" || used1 != 1000 || res1 != 0 {
		t.Fatalf("clean 扫描结算异常: scan=%s used=%d reserved=%d", scan1, used1, res1)
	}

	// 2. rejected 文件释放预占
	up2, f2 := id.NewV7(), id.NewV7()
	_, _ = pool.Exec(ctx, `UPDATE usage_buckets SET reserved = reserved + 500 WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID)
	_, _ = pool.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, 500)
	`, id.NewV7(), wsID, "reserve_file:"+up2.String())
	k2 := "k/" + up2.String() + "/eicar.txt"
	_, _ = pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'eicar-bad.txt', $4, 500, 'text/plain', 'completed', now() + interval '1 day')
	`, up2, wsID, userID, k2)
	_, _ = pool.Exec(ctx, `
		INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan)
		VALUES ($1, $2, $3, 's3', 'linketic-dev-private', $4, $5, 'eicar-bad.txt', 'text/plain', 500, 'pending')
	`, f2, wsID, up2, k2, crypto.SHA256Hex([]byte("eicar")))
	p2, _ := json.Marshal(FileScanPayload{
		FileID: f2.String(), WorkspaceID: wsID.String(), Bucket: "linketic-dev-private",
		ObjectKey: "k/eicar.txt", Filename: "eicar-bad.txt", MediaType: "text/plain", SizeBytes: 500,
	})
	if err := fw.HandleOutbox(ctx, outbox.Record{ID: id.NewV7(), Topic: "file.scan", BusinessKey: "file_scan:" + f2.String(), Payload: p2}); err != nil {
		t.Fatal(err)
	}
	var scan2 string
	var res2 int64
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id = $1`, f2).Scan(&scan2)
	_ = pool.QueryRow(ctx, `SELECT reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID).Scan(&res2)
	if scan2 != "rejected" || res2 != 0 {
		t.Fatalf("rejected 扫描释放异常: scan=%s reserved=%d", scan2, res2)
	}

	// 3. 过期上传清理幂等释放（AT-037）
	upExp := id.NewV7()
	_, _ = pool.Exec(ctx, `UPDATE usage_buckets SET reserved = reserved + 300 WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID)
	_, _ = pool.Exec(ctx, `
		INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
		VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, 300)
	`, id.NewV7(), wsID, "reserve_file:"+upExp.String())
	kExp := "k/" + upExp.String() + "/stale.zip"
	_, _ = pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'stale.zip', $4, 300, 'application/zip', 'uploading', now() - interval '1 hour')
	`, upExp, wsID, userID, kExp)

	_, err = fw.CleanupExpiredUploads(ctx, 20)
	if err != nil {
		t.Fatal(err)
	}
	// 第二次运行应幂等无二次释放
	_, err = fw.CleanupExpiredUploads(ctx, 20)
	if err != nil {
		t.Fatal(err)
	}
	var expState string
	var resAfter int64
	_ = pool.QueryRow(ctx, `SELECT state FROM uploads WHERE id = $1`, upExp).Scan(&expState)
	_ = pool.QueryRow(ctx, `SELECT reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID).Scan(&resAfter)
	if expState != "expired" || resAfter != 0 {
		t.Fatalf("过期清理异常: state=%s reserved=%d", expState, resAfter)
	}
}

func TestCSVWorkerImportIdempotent(t *testing.T) {
	pool, _, userID, wsID := openWorkerTestDeps(t)
	ctx := context.Background()

	domID := id.NewV7()
	host := "csv-" + domID.String()[26:] + ".test"
	_, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state)
		VALUES ($1, $2, $3, 'short', 'global', 'cloudflare', 'active')
	`, domID, wsID, host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM outbox WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM resource_tags WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM tags WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
	})

	cw := &CSVWorker{Pool: pool, BlockedHosts: []string{"s.gojet.test"}}
	jobID := id.NewV7()
	_, _ = pool.Exec(ctx, `INSERT INTO jobs (id, workspace_id, user_id, kind, state) VALUES ($1, $2, $3, 'csv.import', 'queued')`, jobID, wsID, userID)
	payload, _ := json.Marshal(CSVImportPayload{
		JobID: jobID.String(), WorkspaceID: wsID.String(), ActorID: userID.String(),
		DomainID: domID.String(), PeriodKey: "2026-12", RequestID: "req-csv-1",
		Rows: []CSVImportRow{
			{RowNum: 1, TargetURL: "https://example.org/a", Title: "A", Slug: "csva1", Tags: []string{"营销"}},
			{RowNum: 2, TargetURL: "javascript:alert(1)", Title: "Bad"},
			{RowNum: 3, TargetURL: "https://example.org/b", Title: "B", Slug: "csvb2"},
		},
	})
	rec := outbox.Record{ID: id.NewV7(), Topic: "csv.import", BusinessKey: "csv_import:" + jobID.String(), Payload: payload}
	if err := cw.HandleOutbox(ctx, rec); err != nil {
		t.Fatal(err)
	}
	// 重放同一批不应重复建链
	if err := cw.HandleOutbox(ctx, rec); err != nil {
		t.Fatal(err)
	}

	var jState, resultKey string
	_ = pool.QueryRow(ctx, `SELECT state, result_key FROM jobs WHERE id = $1`, jobID).Scan(&jState, &resultKey)
	if jState != "succeeded" || !strings.Contains(resultKey, `"succeeded":2`) || !strings.Contains(resultKey, `"failed":1`) {
		t.Fatalf("CSV 导入结果不符: state=%s result=%s", jState, resultKey)
	}
	var resCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM resources WHERE workspace_id = $1`, wsID).Scan(&resCount)
	if resCount != 2 {
		t.Fatalf("CSV 重放应幂等只创建 2 条资源，实际 %d", resCount)
	}
}
