package moderation

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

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
