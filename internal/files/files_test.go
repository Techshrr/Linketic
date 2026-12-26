package files

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/id"
)

func TestValidateUploadMetaAndGuards(t *testing.T) {
	name, mime, err := ValidateUploadMeta("../../dir/report\"2026.pdf", 1024, "application/pdf; charset=binary", nil)
	if err != nil || name != "report2026.pdf" || mime != "application/pdf" {
		t.Fatalf("净化失败: name=%q mime=%q err=%v", name, mime, err)
	}

	// 拒绝 SVG / HTML / 可执行文件
	for _, tc := range []struct {
		fn   string
		mime string
	}{
		{"evil.svg", "image/svg+xml"},
		{"xss.html", "text/html"},
		{"run.exe", "application/x-msdownload"},
		{"script.sh", "text/plain"},
		{"spoof.png", "image/svg+xml"},
	} {
		if _, _, err := ValidateUploadMeta(tc.fn, 100, tc.mime, nil); err == nil {
			t.Fatalf("危险文件 %s (%s) 应被拒绝", tc.fn, tc.mime)
		}
	}

	// AT-038：严格 int64 检查 5 GiB+1 超限与套餐上限（不发生 int32 溢出绕过）
	overHard := int64(5*1024*1024*1024) + 1
	if _, _, err := ValidateUploadMeta("big.zip", overHard, "application/zip", nil); err == nil {
		t.Fatal("超过 5 GiB 硬上限应被拒绝")
	}
	planCap := int64(25_000_000)
	if _, _, err := ValidateUploadMeta("big.zip", 26_000_000, "application/zip", &planCap); err == nil {
		t.Fatal("超过套餐单文件上限应被拒绝")
	}
	if SafeInlineMIME("image/svg+xml") || SafeInlineMIME("text/html") || !SafeInlineMIME("image/png") {
		t.Fatal("SafeInlineMIME 判定有误")
	}
}

func TestP0_2_PresignUsesPublicEndpointAndSignsPublicHost(t *testing.T) {
	ctx := context.Background()
	svc, err := NewServiceFromStorageConfig(ctx, nil, "global", storage.Config{
		Endpoint:       "http://minio:9000",
		PublicEndpoint: "https://s3.linketic.com",
		Region:         "us-east-1",
		Bucket:         "linketic-private",
		AccessKey:      "test-access-key",
		SecretKey:      "test-secret-key",
	})
	if err != nil {
		t.Fatalf("构造文件服务失败: %v", err)
	}
	if svc.S3 == nil || svc.Presigner == nil {
		t.Fatal("S3 与 Presigner 均不应为空")
	}

	presigned, err := svc.Presigner.PresignUploadPart(ctx, &s3.UploadPartInput{
		Bucket:     aws.String(svc.Bucket),
		Key:        aws.String("ws/demo/obj1"),
		UploadId:   aws.String("upload-id-1"),
		PartNumber: aws.Int32(1),
	}, s3.WithPresignExpires(10*time.Minute))
	if err != nil {
		t.Fatalf("签发分片预签名 URL 失败: %v", err)
	}

	u, err := url.Parse(presigned.URL)
	if err != nil {
		t.Fatalf("解析预签名 URL 失败: %v", err)
	}
	if u.Scheme != "https" || u.Host != "s3.linketic.com" {
		t.Fatalf("预签名 URL 必须指向公网 HTTPS 端点 s3.linketic.com，实际=%s", presigned.URL)
	}
	if strings.Contains(presigned.URL, "minio") || strings.Contains(presigned.URL, "9000") {
		t.Fatalf("预签名 URL 严禁泄漏内网端点: %s", presigned.URL)
	}
	if !strings.HasPrefix(u.Path, "/linketic-private/ws/demo/obj1") {
		t.Fatalf("预签名必须启用 path-style 路径，实际=%q", u.Path)
	}
	if signedHost := presigned.SignedHeader.Get("Host"); signedHost != "" && signedHost != "s3.linketic.com" {
		t.Fatalf("签名 Host 头期望 s3.linketic.com，实际=%q", signedHost)
	}
	if !strings.Contains(u.Query().Get("X-Amz-SignedHeaders"), "host") {
		t.Fatalf("预签名查询参数缺少 host 签名头: %s", presigned.URL)
	}

	// 未配置 PublicEndpoint 时兼容回退内网 Endpoint
	fallbackSvc, err := NewServiceFromStorageConfig(ctx, nil, "global", storage.Config{
		Endpoint:  "http://127.0.0.1:9000",
		Region:    "us-east-1",
		Bucket:    "linketic-dev",
		AccessKey: "test-access-key",
		SecretKey: "test-secret-key",
	})
	if err != nil {
		t.Fatal(err)
	}
	fb, err := fallbackSvc.Presigner.PresignUploadPart(ctx, &s3.UploadPartInput{
		Bucket:     aws.String(fallbackSvc.Bucket),
		Key:        aws.String("ws/demo/obj2"),
		UploadId:   aws.String("upload-id-2"),
		PartNumber: aws.Int32(1),
	}, s3.WithPresignExpires(10*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	fbu, _ := url.Parse(fb.URL)
	if fbu.Host != "127.0.0.1:9000" {
		t.Fatalf("未配 PublicEndpoint 时应回退 S3Endpoint，实际=%s", fb.URL)
	}
}

func TestP0_2_HandleAbortUploadReleasesReservedBytesIdempotently(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("跳过上传取消配额集成测试：未设置 POSTGRES_DSN")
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

	s3Mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer s3Mock.Close()

	svc, err := NewServiceFromStorageConfig(ctx, pool, "global", storage.Config{
		Endpoint:       s3Mock.URL,
		PublicEndpoint: "https://s3.linketic.com",
		Region:         "us-east-1",
		Bucket:         "linketic-test",
		AccessKey:      "test-ak",
		SecretKey:      "test-sk",
	})
	if err != nil {
		t.Fatal(err)
	}

	uID, wsID, upID := id.NewV7(), id.NewV7(), id.NewV7()
	freePlanID := uuid.MustParse("00000000-0000-4000-8000-000000000051")
	sfx := strings.ReplaceAll(wsID.String(), "-", "")[20:]
	const declared int64 = 4096

	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM usage_ledger WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM usage_buckets WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM uploads WHERE id = $1`, upID)
		_, _ = pool.Exec(bg, `DELETE FROM members WHERE workspace_id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM workspaces WHERE id = $1`, wsID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, uID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '上传取消测', 'active')`, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO workspaces (id, name, slug, plan_id, region) VALUES ($1, '取消空间', $2, $3, 'global')`, wsID, "ws-abort-"+sfx, freePlanID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, wsID, uID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved) VALUES ($1, 'bytes_stored', 'lifetime', 0, $2)`, wsID, declared); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta) VALUES ($1, $2, 'bytes_stored', 'lifetime', $3, 0, $4)`, id.NewV7(), wsID, "reserve_file:"+upID.String(), declared); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, provider_upload, declared_bytes, content_type, state, expires_at)
		VALUES ($1, $2, $3, 'demo.bin', $4, 'up-1', $5, 'application/octet-stream', 'uploading', now() + interval '1 hour')
	`, upID, wsID, uID, "ws/"+wsID.String()+"/"+upID.String(), declared); err != nil {
		t.Fatal(err)
	}

	makeAbortReq := func() *http.Request {
		req := httptest.NewRequest(http.MethodDelete, "/api/v1/workspaces/"+wsID.String()+"/uploads/"+upID.String(), nil)
		req = req.WithContext(httpapi.WithAuthPrincipal(req.Context(), httpapi.AuthPrincipal{UserID: uID, State: "active"}))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("wid", wsID.String())
		rctx.URLParams.Add("id", upID.String())
		return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	}

	rec1 := httptest.NewRecorder()
	svc.HandleAbortUpload(rec1, makeAbortReq())
	if rec1.Code != http.StatusOK {
		t.Fatalf("取消上传期望 200，实际 %d %s", rec1.Code, rec1.Body.String())
	}
	var reserved int64
	_ = pool.QueryRow(ctx, `SELECT reserved FROM usage_buckets WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = 'lifetime'`, wsID).Scan(&reserved)
	if reserved != 0 {
		t.Fatalf("取消上传后 bytes_stored.reserved 应释放为 0，实际=%d", reserved)
	}

	// 二次取消幂等
	rec2 := httptest.NewRecorder()
	svc.HandleAbortUpload(rec2, makeAbortReq())
	if rec2.Code != http.StatusOK {
		t.Fatalf("二次取消上传应幂等返回 200，实际 %d", rec2.Code)
	}
}
