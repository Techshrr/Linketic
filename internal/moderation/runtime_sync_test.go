package moderation

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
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
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/settings"
)

func TestRuntimeSync_DomainGuardsHotSwitchAndStorage(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过运行期同步集成测试：未设置 POSTGRES_DSN")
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

	// 跨包并行测试互斥锁：序列化对全局单例表 system_settings 的读写与清理（LIFO：先注册解锁，再注册 DELETE）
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
		key[i] = byte(i + 83)
	}
	cip, err := crypto.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	// 本地 httptest 替身（分别计数 Cloudflare / WebRisk / HTTP FileScan）
	var cfHits, wrHits, fsHits atomic.Int32
	cfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cfHits.Add(1)
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": map[string]any{"id": "cf-1", "status": "active", "ssl": map[string]any{"status": "active"}}})
	}))
	defer cfSrv.Close()

	wrSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		wrHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer wrSrv.Close()

	const fileSize = 64 * 1024
	fileBytes := bytes.Repeat([]byte("R"), fileSize)
	fileSum := sha256.Sum256(fileBytes)
	fileSHA := hex.EncodeToString(fileSum[:])

	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Header.Get("Range"), "bytes=0-") {
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(fileBytes)
			return
		}
		w.Header().Set("Content-Length", "65536")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(fileBytes)
	}))
	defer s3Srv.Close()

	fsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fsHits.Add(1)
		n, _ := io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"verdict":       "clean",
			"reason":        "ok",
			"bytes_scanned": n,
			"sha256":        fileSHA,
		})
	}))
	defer fsSrv.Close()

	// 准备隔离测试数据
	uID, wsID, domID, jobID, resID, bioID, upID, fID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	host := "sync-" + sfx + ".example.test"

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key IN ('domains','security','storage')`)
		_, _ = pool.Exec(bg, `DELETE FROM notifications WHERE user_id=$1`, uID)
		_, _ = pool.Exec(bg, `DELETE FROM scans WHERE resource_id = ANY($1) OR file_id=$2`, []uuid.UUID{resID, bioID}, fID)
		_, _ = pool.Exec(bg, `DELETE FROM revisions WHERE resource_id = ANY($1)`, []uuid.UUID{resID, bioID})
		_, _ = pool.Exec(bg, `DELETE FROM edge_changes WHERE entity_id = ANY($1)`, []uuid.UUID{resID, bioID, domID})
		_, _ = pool.Exec(bg, `DELETE FROM domain_checks WHERE domain_id=$1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM jobs WHERE id=$1`, jobID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM resources WHERE id = ANY($1)`, []uuid.UUID{resID, bioID})
		_, _ = pool.Exec(bg, `DELETE FROM files WHERE id=$1`, fID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id=$1`, upID)
		_, _ = pool.Exec(bg, `DELETE FROM domains WHERE id=$1`, domID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id=$1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id=$1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '同步测试', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '同步空间', $2, $3, 'global')`, wsID, "ws-sync-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO domains (id, workspace_id, region, hostname, purpose, provider, state, ownership_record, provider_ref, version)
		VALUES ($1, $2, 'global', $3, 'short', 'cloudflare', 'active', 'tok-123', 'cf-ref-1', 1)
	`, domID, wsID, host); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO jobs (id, workspace_id, kind, state, progress)
		VALUES ($1, $2, 'domain.detach', 'queued', 0)
	`, jobID, wsID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, target_url, state, review, version, policy_version)
		VALUES ($1, $2, $3, 'url', '测试链接', 'https://safe.example.com/a', 'draft', 'pending', 1, 1)
	`, resID, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO resources (id, workspace_id, created_by, kind, title, payload, state, review, version, policy_version)
		VALUES ($1, $2, $3, 'bio', '测试主页', '{}'::jsonb, 'draft', 'pending', 1, 1)
	`, bioID, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, content_type, state, expires_at) VALUES ($1,$2,$3,'ok.bin',$4,$5,'application/octet-stream','completed',now()+interval '1 hour')`, upID, wsID, uID, "sync/"+sfx, fileSize); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan) VALUES ($1,$2,$3,'s3','test-bucket',$4,$5,'ok.bin','application/octet-stream',$6,'pending')`, fID, wsID, upID, "sync/"+sfx, fileSHA, fileSize); err != nil {
		t.Fatal(err)
	}

	// (a) ALLOW_EXTERNAL_PUBLISH=false 时 verify 与 detach 均 0 外部调用且解绑不释放域名
	cfgLocked := config.Config{
		AppEnv:               "test",
		AllowExternalPublish: false,
		S3Endpoint:           "http://127.0.0.1:9000",
		S3Bucket:             "env-bucket",
		S3Region:             "us-east-1",
	}
	svcLocked := settings.NewService(pool, cip, cfgLocked)
	cfTok := "fake-cf-token"
	if _, _, err := svcLocked.SaveDomains(ctx, settings.DomainsValue{
		DomainMode:           "cloudflare",
		CloudflareZoneID:     "zone-test",
		CloudflareAPIBaseURL: cfSrv.URL,
	}, &cfTok, false, nil); err != nil {
		t.Fatal(err)
	}
	dwLocked := &DomainWorker{Pool: pool, ProviderResolver: svcLocked.ResolveDomainProvider}
	vp, _ := json.Marshal(DomainVerifyPayload{DomainID: domID.String(), WorkspaceID: wsID.String(), Hostname: host, OwnershipRecord: "tok-123"})
	if err := dwLocked.HandleVerify(ctx, outbox.Record{BusinessKey: "dv-" + sfx, Payload: vp}); !errors.Is(err, settings.ErrExternalPublishDisabled) {
		t.Fatalf("HandleVerify 期望 ErrExternalPublishDisabled，实际 %v", err)
	}
	dp, _ := json.Marshal(DomainDetachPayload{JobID: jobID.String(), DomainID: domID.String(), WorkspaceID: wsID.String()})
	if err := dwLocked.HandleDetach(ctx, outbox.Record{BusinessKey: "dd-" + sfx, Payload: dp}); !errors.Is(err, settings.ErrExternalPublishDisabled) {
		t.Fatalf("HandleDetach 期望 ErrExternalPublishDisabled，实际 %v", err)
	}
	if cfHits.Load() != 0 {
		t.Fatalf("ALLOW_EXTERNAL_PUBLISH=false 时 Cloudflare 替身命中必须为 0，实际 %d", cfHits.Load())
	}
	var domState, jobState, jobErr string
	_ = pool.QueryRow(ctx, `SELECT state FROM domains WHERE id=$1`, domID).Scan(&domState)
	_ = pool.QueryRow(ctx, `SELECT state, COALESCE(error_code,'') FROM jobs WHERE id=$1`, jobID).Scan(&jobState, &jobErr)
	if domState != "active" || jobState != "failed" || jobErr != "external_publish_disabled" {
		t.Fatalf("解绑被阻断时绝不能释放域名：domState=%q jobState=%q jobErr=%q", domState, jobState, jobErr)
	}

	// (b) 后台修改 DB 设置后跑新任务立即切换适配器
	// b1. 允许外部发布后 detach 立即调用 Cloudflare httptest
	cfgOpen := cfgLocked
	cfgOpen.AllowExternalPublish = true
	svcOpen := settings.NewService(pool, cip, cfgOpen)
	dwOpen := &DomainWorker{Pool: pool, ProviderResolver: svcOpen.ResolveDomainProvider}
	if err := dwOpen.HandleDetach(ctx, outbox.Record{BusinessKey: "dd-open-" + sfx, Payload: dp}); err != nil {
		t.Fatalf("ALLOW_EXTERNAL_PUBLISH=true 时 HandleDetach 失败: %v", err)
	}
	if cfHits.Load() != 1 {
		t.Fatalf("期望 Cloudflare DELETE 被精确调用 1 次，实际 %d", cfHits.Load())
	}

	// b2. Security 切换至 webrisk + http 后，resource.scan / bio.publish / file.scan 立即命中本地 httptest
	wrKey := "fake-wr-key"
	fsTok := "fake-fs-tok"
	if _, _, err := svcOpen.SaveSecurity(ctx, settings.SecurityValue{
		ThreatMode:         "webrisk",
		WebRiskEndpointURL: wrSrv.URL,
		FilescanMode:       "http",
		FilescanHTTPURL:    fsSrv.URL,
	}, &wrKey, &fsTok, false, false, nil); err != nil {
		t.Fatal(err)
	}
	mw := &Worker{Pool: pool, ScannerResolver: svcOpen.ResolveThreatScanner}
	sp, _ := json.Marshal(ScanPayload{ResourceID: resID.String(), WorkspaceID: wsID.String(), Version: 1, TargetURL: "https://safe.example.com/a"})
	if err := mw.HandleOutbox(ctx, outbox.Record{BusinessKey: "rs-" + sfx, Payload: sp}); err != nil {
		t.Fatalf("resource.scan webrisk 失败: %v", err)
	}
	bw := &BioWorker{Pool: pool, ScannerResolver: svcOpen.ResolveThreatScanner}
	bioDoc := json.RawMessage(`{"schema_version":1,"profile":{"display_name":"测试"},"blocks":[{"id":"b1","type":"link","data":{"url":"https://safe.example.com/bio"}}]}`)
	bp, _ := json.Marshal(BioPublishPayload{ResourceID: bioID.String(), WorkspaceID: wsID.String(), ExpectedResourceVersion: 1, Bio: bioDoc})
	if err := bw.HandleOutbox(ctx, outbox.Record{BusinessKey: "bp-" + sfx, Payload: bp}); err != nil {
		t.Fatalf("bio.publish webrisk 失败: %v", err)
	}
	if wrHits.Load() != 2 {
		t.Fatalf("期望 WebRisk 被热切换并调用 2 次（url + bio），实际 %d", wrHits.Load())
	}

	s3Cli, err := storage.NewClient(storage.Config{Endpoint: s3Srv.URL, Region: "us-east-1", Bucket: "test-bucket", AccessKey: "ak", SecretKey: "sk"})
	if err != nil {
		t.Fatal(err)
	}
	fxFallback, _ := filescan.NewFixtureScanner("test")
	fw := &FileWorker{Pool: pool, Scanner: fxFallback, ScannerResolver: svcOpen.ResolveFileScanner, Storage: s3Cli}
	fp, _ := json.Marshal(FileScanPayload{FileID: fID.String(), WorkspaceID: wsID.String(), Bucket: "test-bucket", ObjectKey: "sync/" + sfx, Filename: "ok.bin", MediaType: "application/octet-stream", SizeBytes: fileSize, SHA256: fileSHA})
	if err := fw.HandleOutbox(ctx, outbox.Record{BusinessKey: "fs-" + sfx, Payload: fp}); err != nil {
		t.Fatalf("file.scan http 失败: %v", err)
	}
	if fsHits.Load() != 1 {
		t.Fatalf("期望 HTTP FileScan 被热切换并调用 1 次，实际 %d", fsHits.Load())
	}
	var fScan string
	_ = pool.QueryRow(ctx, `SELECT scan FROM files WHERE id=$1`, fID).Scan(&fScan)
	if fScan != "clean" {
		t.Fatalf("期望文件全量扫描后为 clean，实际 %q", fScan)
	}

	// b3. 切至 disabled 后，不再调用外部 httptest 且 fail-closed
	if _, _, err := svcOpen.SaveSecurity(ctx, settings.SecurityValue{
		ThreatMode:   "disabled",
		FilescanMode: "disabled",
	}, nil, nil, true, true, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE resources SET state='draft', review='pending' WHERE id=$1`, resID); err != nil {
		t.Fatal(err)
	}
	if err := mw.HandleOutbox(ctx, outbox.Record{BusinessKey: "rs-dis-" + sfx, Payload: sp}); err != nil {
		t.Fatalf("disabled 威胁扫描回写失败: %v", err)
	}
	var rReview string
	_ = pool.QueryRow(ctx, `SELECT review FROM resources WHERE id=$1`, resID).Scan(&rReview)
	if rReview != "error" || wrHits.Load() != 2 {
		t.Fatalf("threat_mode=disabled 必须 fail-closed（review='error'）且 0 新增调用，实际 review=%q wrHits=%d", rReview, wrHits.Load())
	}

	// (c) 存储配置构造器重启读取最新 DB 配置（DB 优先、环境变量兜底）
	newSK := "db-secret-key"
	if _, _, err := svcOpen.SaveStorage(ctx, settings.StorageValue{
		S3Endpoint:          "http://127.0.0.1:9999/",
		S3Bucket:            "db-priority-bucket",
		S3Region:            "ap-southeast-1",
		S3AccessKeyID:       "db-access-key",
		SignedURLTTLSeconds: 300,
		MaxUploadMB:         500,
		DefaultRedirectCode: "302",
		DefaultSlugLength:   6,
	}, &newSK, false, nil); err != nil {
		t.Fatal(err)
	}
	restartedSvc := settings.NewService(pool, cip, cfgLocked)
	eff, err := restartedSvc.EffectiveStorageConfig(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if eff.Endpoint != "http://127.0.0.1:9999" || eff.Bucket != "db-priority-bucket" || eff.Region != "ap-southeast-1" || eff.AccessKey != "db-access-key" || eff.SecretKey != "db-secret-key" {
		t.Fatalf("重启后 EffectiveStorageConfig 未读取到 DB 最新配置: %+v", eff)
	}
}
