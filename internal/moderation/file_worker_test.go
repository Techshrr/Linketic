package moderation

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/filescan"
	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
)

func TestP0_06_FileWorkerFullStreamAndRetryOnReadError(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 FileWorker 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	const fileSize = 200 * 1024
	content := bytes.Repeat([]byte("M"), fileSize)
	var failStorage atomic.Bool

	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failStorage.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=0-") {
			w.Header().Set("Content-Type", "application/octet-stream")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(content[:64*1024])
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", "204800")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(content)
	}))
	defer s3Srv.Close()

	var clamReceived atomic.Int64
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer func() { _ = c.Close() }()
				cmd := make([]byte, 10)
				_, _ = io.ReadFull(c, cmd)
				var lenBuf [4]byte
				for {
					if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
						return
					}
					n := binary.BigEndian.Uint32(lenBuf[:])
					if n == 0 {
						break
					}
					k, _ := io.CopyN(io.Discard, c, int64(n))
					clamReceived.Add(k)
				}
				_, _ = c.Write([]byte("stream: OK\x00"))
			}(conn)
		}
	}()

	s3Cli, err := storage.NewClient(storage.Config{
		Endpoint:  s3Srv.URL,
		Region:    "us-east-1",
		Bucket:    "test-bucket",
		AccessKey: "test-ak",
		SecretKey: "test-sk",
	})
	if err != nil {
		t.Fatal(err)
	}
	clamScanner, err := filescan.NewClamAVScanner(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	clamScanner.Dialer = &net.Dialer{Timeout: 5 * time.Second}

	ctx := context.Background()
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

	_, err = pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '扫描测试', 'active')`, uID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '扫描空间', $2, $3, 'global')`, wsID, "ws-scan-"+sfx, freePlanID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1,$2,$3,'big.bin',$4,$5,'application/octet-stream','completed',now()+interval '1 hour')`, upID, wsID, uID, "obj/"+sfx, fileSize)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'big.bin','application/octet-stream',$6,'pending')`, fID, wsID, upID, "obj/"+sfx, strings.Repeat("a", 64), fileSize)
	if err != nil {
		t.Fatal(err)
	}

	fw := &FileWorker{Pool: pool, Scanner: clamScanner, Storage: s3Cli}
	payload, _ := json.Marshal(FileScanPayload{
		FileID: fID.String(), WorkspaceID: wsID.String(), Bucket: "test-bucket", ObjectKey: "obj/" + sfx,
		Filename: "big.bin", MediaType: "application/octet-stream", SizeBytes: fileSize, SHA256: strings.Repeat("a", 64),
	})
	rec := outbox.Record{BusinessKey: "scan-" + sfx, Payload: payload}

	// 1. S3 500 读取失败时必须返回错误且 files.scan 严格保持 pending（绝不误标 clean）
	failStorage.Store(true)
	if err := fw.HandleOutbox(ctx, rec); err == nil {
		t.Fatal("S3 500 读取失败时 HandleOutbox 必须返回错误以触发重试")
	}
	var stAfterErr string
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&stAfterErr)
	if stAfterErr != "pending" {
		t.Fatalf("读取失败后 files.scan 必须保持 pending，实际 %q", stAfterErr)
	}

	// 2. 恢复 S3 后全量扫描 200 KiB：ClamAV 收到精确 204800 字节且标记 clean
	failStorage.Store(false)
	if err := fw.HandleOutbox(ctx, rec); err != nil {
		t.Fatalf("正常 200 KiB 全量扫描失败: %v", err)
	}
	var stClean string
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&stClean)
	if stClean != "clean" || clamReceived.Load() != fileSize {
		t.Fatalf("期望 scan=clean 且全量扫描 %d 字节，实际 scan=%q received=%d", fileSize, stClean, clamReceived.Load())
	}
}

func TestHTTPFileScannerFullStreamRetryLifecycle(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过 HTTP FileWorker 集成测试：未设置 POSTGRES_DSN")
	}
	if !strings.Contains(dsn, "linketic_test") {
		t.Fatalf("安全拦截：仅允许 linketic_test 库，当前 DSN=%q", dsn)
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	const fileSize = 180 * 1024
	content := bytes.Repeat([]byte("Q"), fileSize)
	sum := sha256.Sum256(content)
	fileSHA := hex.EncodeToString(sum[:])

	var truncateS3 atomic.Bool
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=0-") {
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(content[:64*1024])
			return
		}
		w.Header().Set("Content-Length", "184320")
		w.WriteHeader(http.StatusOK)
		if truncateS3.Load() {
			_, _ = w.Write(content[:40*1024])
			return
		}
		_, _ = w.Write(content)
	}))
	defer s3Srv.Close()

	// mode: 0=short_read, 1=timeout, 2=ok
	var scanMode atomic.Int32
	scanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch scanMode.Load() {
		case 0:
			_, _ = io.Copy(io.Discard, r.Body)
			_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "bytes_scanned": 1024})
		case 1:
			time.Sleep(250 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "bytes_scanned": fileSize})
		default:
			b, _ := io.ReadAll(r.Body)
			bs := sha256.Sum256(b)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"verdict":       "clean",
				"reason":        "full stream verified",
				"bytes_scanned": len(b),
				"sha256":        hex.EncodeToString(bs[:]),
			})
		}
	}))
	defer scanSrv.Close()

	s3Cli, err := storage.NewClient(storage.Config{
		Endpoint:  s3Srv.URL,
		Region:    "us-east-1",
		Bucket:    "test-bucket",
		AccessKey: "test-ak",
		SecretKey: "test-sk",
	})
	if err != nil {
		t.Fatal(err)
	}
	httpCli := scanSrv.Client()
	httpCli.Timeout = 80 * time.Millisecond
	httpScanner, err := filescan.NewHTTPScanner(scanSrv.URL, "tok-http", httpCli)
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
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

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, 'HTTP扫描测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, 'HTTP扫描空间', $2, $3, 'global')`, wsID, "ws-hscan-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1,$2,$3,'doc.pdf',$4,$5,'application/pdf','completed',now()+interval '1 hour')`, upID, wsID, uID, "hobj/"+sfx, fileSize); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'doc.pdf','application/pdf',$6,'pending')`, fID, wsID, upID, "hobj/"+sfx, fileSHA, fileSize); err != nil {
		t.Fatal(err)
	}

	fw := &FileWorker{Pool: pool, Scanner: httpScanner, Storage: s3Cli}
	payload, _ := json.Marshal(FileScanPayload{
		FileID: fID.String(), WorkspaceID: wsID.String(), Bucket: "test-bucket", ObjectKey: "hobj/" + sfx,
		Filename: "doc.pdf", MediaType: "application/pdf", SizeBytes: fileSize, SHA256: fileSHA,
	})
	rec := outbox.Record{BusinessKey: "hscan-" + sfx, Payload: payload}

	// 1. 流截断 -> 保持 pending 且返回可重试错误
	truncateS3.Store(true)
	scanMode.Store(2)
	if err := fw.HandleOutbox(ctx, rec); err == nil {
		t.Fatal("流截断必须返回可重试错误")
	}
	var st string
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&st)
	if st != "pending" {
		t.Fatalf("流截断后必须保持 pending，实际 %q", st)
	}

	// 2. 服务端少读 -> 保持 pending 且返回可重试错误
	truncateS3.Store(false)
	scanMode.Store(0)
	if err := fw.HandleOutbox(ctx, rec); err == nil {
		t.Fatal("服务端少读必须返回可重试错误")
	}
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&st)
	if st != "pending" {
		t.Fatalf("服务端少读后必须保持 pending，实际 %q", st)
	}

	// 3. 服务端超时 -> 保持 pending 且返回可重试错误
	scanMode.Store(1)
	if err := fw.HandleOutbox(ctx, rec); err == nil {
		t.Fatal("扫描超时必须返回可重试错误")
	}
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&st)
	if st != "pending" {
		t.Fatalf("扫描超时后必须保持 pending，实际 %q", st)
	}

	// 4. 第二次重试恢复正常全量扫描 -> clean
	scanMode.Store(2)
	if err := fw.HandleOutbox(ctx, rec); err != nil {
		t.Fatalf("恢复后全量扫描重试失败: %v", err)
	}
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&st)
	if st != "clean" {
		t.Fatalf("恢复全量扫描后期望 clean，实际 %q", st)
	}
}

func TestP0_2_CleanupExpiredUploadsHandlesInitiatingAndUploading(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过过期上传清理集成测试：未设置 POSTGRES_DSN")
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

	uID, wsID, upInit, upUploading := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id IN ($1, $2)`, upInit, upUploading)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '过期清理测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '清理空间', $2, $3, 'global')`, wsID, "ws-exp-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved) VALUES ($1, 'bytes_stored', 'lifetime', 0, 3072)`, wsID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta) VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, 1024)`, id.NewV7(), wsID, "reserve_file:"+upInit.String()); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta) VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, 2048)`, id.NewV7(), wsID, "reserve_file:"+upUploading.String()); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'init.bin', $4, 1024, 'application/octet-stream', 'initiating', now() - interval '10 minutes')
	`, upInit, wsID, uID, "exp-init/"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'up.bin', $4, 2048, 'application/octet-stream', 'uploading', now() - interval '10 minutes')
	`, upUploading, wsID, uID, "exp-up/"+sfx); err != nil {
		t.Fatal(err)
	}

	fw := &FileWorker{Pool: pool}
	cleaned, err := fw.CleanupExpiredUploads(ctx, 50)
	if err != nil {
		t.Fatalf("CleanupExpiredUploads 失败: %v", err)
	}
	if cleaned < 2 {
		t.Fatalf("期望至少清理 2 条过期上传（含 initiating 与 uploading），实际=%d", cleaned)
	}
	var stInit, stUp string
	_ = pool.QueryRow(ctx, `SELECT state FROM uploads WHERE id = $1`, upInit).Scan(&stInit)
	_ = pool.QueryRow(ctx, `SELECT state FROM uploads WHERE id = $1`, upUploading).Scan(&stUp)
	if stInit != "expired" || stUp != "expired" {
		t.Fatalf("initiating 与 uploading 过期记录都应转为 expired，实际 %q / %q", stInit, stUp)
	}
	var reserved int64
	_ = pool.QueryRow(ctx, `SELECT reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID).Scan(&reserved)
	if reserved != 0 {
		t.Fatalf("清理过期上传后 bytes_stored.reserved 必须释放回 0，实际=%d", reserved)
	}
}
