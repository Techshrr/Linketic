package files

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
)

const (
	storagePeriodKey = "lifetime"
	uploadTTL        = 24 * time.Hour
	presignTTL       = 10 * time.Minute
)

// Service 提供 S3 Multipart 私有分片上传、断点续传、取消释放与文件对象管理。
type Service struct {
	Pool      *pgxpool.Pool
	S3        *s3.Client
	Presigner *s3.PresignClient
	Bucket    string
	AppRegion string
}

// NewServiceFromStorageConfig 根据合并后的存储配置构造文件服务：
// 服务端内网操作（Create/Complete/Abort/Head/Get）继续走内网 s3Cfg.Endpoint，
// 浏览器直传预签名客户端 Presigner 优先使用公网 s3Cfg.PublicEndpoint（未配置时兼容回退 s3Cfg.Endpoint），始终启用 path-style。
func NewServiceFromStorageConfig(ctx context.Context, pool *pgxpool.Pool, appRegion string, s3Cfg storage.Config) (*Service, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(s3Cfg.Endpoint), "/")
	bucket := strings.TrimSpace(s3Cfg.Bucket)
	if endpoint == "" || bucket == "" {
		return &Service{Pool: pool, AppRegion: appRegion}, nil
	}
	if strings.TrimSpace(s3Cfg.AccessKey) == "" || strings.TrimSpace(s3Cfg.SecretKey) == "" {
		return nil, errors.New("s3_credentials_missing")
	}
	region := strings.TrimSpace(s3Cfg.Region)
	if region == "" {
		region = "us-east-1"
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(ctx,
		awsconfig.WithRegion(region),
		awsconfig.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(s3Cfg.AccessKey, s3Cfg.SecretKey, "")),
	)
	if err != nil {
		return nil, fmt.Errorf("初始化 S3 配置失败: %w", err)
	}
	internalClient := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
	})

	presignEndpoint := s3Cfg.EffectivePresignEndpoint()
	presignSourceClient := internalClient
	if presignEndpoint != "" && presignEndpoint != endpoint {
		presignSourceClient = s3.NewFromConfig(awsCfg, func(o *s3.Options) {
			o.BaseEndpoint = aws.String(presignEndpoint)
			o.UsePathStyle = true
		})
	}
	return &Service{
		Pool:      pool,
		S3:        internalClient,
		Presigner: s3.NewPresignClient(presignSourceClient),
		Bucket:    bucket,
		AppRegion: appRegion,
	}, nil
}

// NewService 从环境配置初始化 S3/MinIO 客户端（无配置时返回 nil S3 优雅禁用上传）。
func NewService(ctx context.Context, pool *pgxpool.Pool, cfg config.Config) (*Service, error) {
	if strings.TrimSpace(cfg.S3Endpoint) == "" || strings.TrimSpace(cfg.S3Bucket) == "" {
		return &Service{Pool: pool, AppRegion: cfg.Region}, nil
	}
	accessKey := strings.TrimSpace(os.Getenv("S3_ACCESS_KEY_ID"))
	if accessKey == "" {
		accessKey = strings.TrimSpace(os.Getenv("S3_ACCESS_KEY"))
	}
	if accessKey == "" {
		accessKey = strings.TrimSpace(os.Getenv("MINIO_ROOT_USER"))
	}
	secretKey := strings.TrimSpace(os.Getenv("S3_SECRET_ACCESS_KEY"))
	if secretKey == "" {
		secretKey = strings.TrimSpace(os.Getenv("S3_SECRET_KEY"))
	}
	if secretKey == "" {
		secretKey = strings.TrimSpace(os.Getenv("MINIO_ROOT_PASSWORD"))
	}
	if accessKey == "" || secretKey == "" {
		return nil, errors.New("缺少 S3_ACCESS_KEY / S3_SECRET_KEY（或 MINIO_ROOT_USER / MINIO_ROOT_PASSWORD）")
	}
	return NewServiceFromStorageConfig(ctx, pool, cfg.Region, storage.Config{
		Endpoint:       cfg.S3Endpoint,
		PublicEndpoint: cfg.S3PublicEndpoint,
		Region:         cfg.S3Region,
		Bucket:         cfg.S3Bucket,
		AccessKey:      accessKey,
		SecretKey:      secretKey,
	})
}

// FetchObjectBytes 流式读取私有对象字节（供 CSV 导入使用，强制 5 MiB 上限）。
func (s *Service) FetchObjectBytes(r *http.Request, bucket, key string) ([]byte, error) {
	if s.S3 == nil {
		return nil, errors.New("对象存储未初始化")
	}
	out, err := s.S3.GetObject(r.Context(), &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		return nil, err
	}
	defer func() { _ = out.Body.Close() }()
	const maxRead = 5*1024*1024 + 1
	return io.ReadAll(io.LimitReader(out.Body, maxRead))
}

func (s *Service) requireStorageReady(w http.ResponseWriter, r *http.Request) bool {
	if s.S3 == nil || s.Presigner == nil || s.Bucket == "" {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "storage_unavailable", "对象存储暂未配置", "当前环境未启用私有对象存储服务。", nil)
		return false
	}
	return true
}

func (s *Service) membership(r *http.Request, wid, uid uuid.UUID) (role, wsState string, err error) {
	if s.AppRegion != "" {
		err = s.Pool.QueryRow(r.Context(), `
			SELECT m.role, w.state FROM members m JOIN workspaces w ON w.id = m.workspace_id
			WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.region = $3
		`, wid, uid, s.AppRegion).Scan(&role, &wsState)
		return
	}
	err = s.Pool.QueryRow(r.Context(), `
		SELECT m.role, w.state FROM members m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.workspace_id = $1 AND m.user_id = $2
	`, wid, uid).Scan(&role, &wsState)
	return
}

func writeWorkspaceUnavailable(w http.ResponseWriter, r *http.Request) {
	httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写", "当前工作空间已被限制或正在关闭，无法执行修改操作。")
}

// CreateUploadInput 对应 CreateUploadInput。
type CreateUploadInput struct {
	Filename  string  `json:"filename"`
	SizeBytes int64   `json:"size_bytes"`
	MIMEType  string  `json:"mime_type"`
	SHA256    *string `json:"sha256"`
}

// HandleCreateUpload 处理 POST /api/v1/workspaces/{wid}/uploads。
func (s *Service) HandleCreateUpload(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagFileSharingEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "文件分享功能已关闭", "平台当前已暂停文件上传与分享功能，请稍后再试。")
		return
	}
	if !s.requireStorageReady(w, r) {
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权上传文件。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input CreateUploadInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "上传初始化参数无效："+err.Error(), nil)
		return
	}
	var expSHA *string
	if input.SHA256 != nil && strings.TrimSpace(*input.SHA256) != "" {
		sh := strings.ToLower(strings.TrimSpace(*input.SHA256))
		if len(sh) != 64 {
			httpapi.WriteBadRequest(w, r, "sha256 需为 64 位十六进制摘要。", nil)
			return
		}
		if _, err := hex.DecodeString(sh); err != nil {
			httpapi.WriteBadRequest(w, r, "sha256 格式无效。", nil)
			return
		}
		expSHA = &sh
	}

	// 读取空间套餐上限
	var limitsBytes []byte
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT p.limits FROM workspaces w JOIN plan_versions p ON p.id = w.plan_id WHERE w.id = $1
	`, wid).Scan(&limitsBytes); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var limits struct {
		BytesFile   *int64 `json:"bytes_file"`
		BytesStored *int64 `json:"bytes_stored"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)

	cleanName, normMIME, err := ValidateUploadMeta(input.Filename, input.SizeBytes, input.MIMEType, limits.BytesFile)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	uploadID := id.NewV7()
	// 随机私有键，不含用户原始文件名防路径注入/编码混淆
	objectKey := fmt.Sprintf("ws/%s/%s", wid.String(), uploadID.String())
	expiresAt := time.Now().UTC().Add(uploadTTL)

	// 1. 原子预占存储额度（锁序 workspace -> usage_bucket）
	errQuota := errors.New("quota_exceeded")
	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO usage_buckets (workspace_id, metric, period_key, used, reserved)
			VALUES ($1, 'bytes_stored', $2, 0, 0)
			ON CONFLICT (workspace_id, metric, period_key) DO NOTHING
		`, wid, storagePeriodKey); err != nil {
			return err
		}
		if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{
			Workspaces:   []uuid.UUID{wid},
			UsageBuckets: []tx.UsageBucketKey{{WorkspaceID: wid, Metric: "bytes_stored", PeriodKey: storagePeriodKey}},
		}); err != nil {
			return err
		}
		var used, reserved int64
		if err := pgtx.QueryRow(r.Context(), `
			SELECT used, reserved FROM usage_buckets
			WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
		`, wid, storagePeriodKey).Scan(&used, &reserved); err != nil {
			return err
		}
		if limits.BytesStored != nil && used+reserved+input.SizeBytes > *limits.BytesStored {
			return errQuota
		}
		if _, err := pgtx.Exec(r.Context(), `
			UPDATE usage_buckets SET reserved = reserved + $3
			WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
		`, wid, storagePeriodKey, input.SizeBytes); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
			VALUES ($1, $2, 'bytes_stored', $3, $4, 0, $5)
		`, id.NewV7(), wid, storagePeriodKey, "reserve_file:"+uploadID.String(), input.SizeBytes); err != nil {
			return err
		}
		_, err := pgtx.Exec(r.Context(), `
			INSERT INTO uploads (id, workspace_id, created_by, filename, object_key, declared_bytes, expected_sha256, content_type, state, expires_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'initiating',$9)
		`, uploadID, wid, p.UserID, cleanName, objectKey, input.SizeBytes, expSHA, normMIME, expiresAt)
		return err
	})
	if txErr != nil {
		if errors.Is(txErr, errQuota) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "存储空间不足", "当前套餐可用存储容量已满，请清理文件或升级套餐。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}

	// 2. 事务外向 S3/MinIO 申请 Multipart Upload
	mpOut, err := s.S3.CreateMultipartUpload(r.Context(), &s3.CreateMultipartUploadInput{
		Bucket:      aws.String(s.Bucket),
		Key:         aws.String(objectKey),
		ContentType: aws.String(normMIME),
	})
	if err != nil || mpOut.UploadId == nil {
		// 初始化失败立即回滚释放预占，绝不滞留额度
		s.releaseUploadReservation(r.Context(), wid, uploadID, input.SizeBytes, "failed")
		httpapi.WriteInternal(w, r)
		return
	}

	if _, uErr := s.Pool.Exec(r.Context(), `
		UPDATE uploads SET provider_upload = $2, state = 'uploading' WHERE id = $1
	`, uploadID, *mpOut.UploadId); uErr != nil {
		// DB 回写失败时立即中止 S3 分片上传并释放额度，避免产生孤儿 multipart upload
		_, _ = s.S3.AbortMultipartUpload(context.WithoutCancel(r.Context()), &s3.AbortMultipartUploadInput{
			Bucket:   aws.String(s.Bucket),
			Key:      aws.String(objectKey),
			UploadId: mpOut.UploadId,
		})
		s.releaseUploadReservation(context.WithoutCancel(r.Context()), wid, uploadID, input.SizeBytes, "failed")
		httpapi.WriteInternal(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"id":         uploadID.String(),
		"state":      "uploading",
		"part_size":  DefaultPartSize,
		"expires_at": expiresAt.Format(time.RFC3339),
	})
}

func (s *Service) releaseUploadReservation(ctx context.Context, wid, uploadID uuid.UUID, declaredBytes int64, nextState string) {
	_ = tx.WithRetry(ctx, s.Pool, 3, func(pgtx pgx.Tx) error {
		// 严格遵循固定锁序：workspace -> usage_bucket，防止与并发上传或过期清理竞态
		if err := tx.Acquire(ctx, pgtx, tx.LockSet{
			Workspaces:   []uuid.UUID{wid},
			UsageBuckets: []tx.UsageBucketKey{{WorkspaceID: wid, Metric: "bytes_stored", PeriodKey: storagePeriodKey}},
		}); err != nil {
			return err
		}
		var alreadyFinalized bool
		if err := pgtx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM usage_ledger
				WHERE workspace_id = $1 AND metric = 'bytes_stored'
				  AND event_key = ANY($2)
			)
		`, wid, []string{
			"release_file:" + uploadID.String(),
			"settle_file:" + uploadID.String(),
			"release:upload:" + uploadID.String(),
			"settle:upload:" + uploadID.String(),
		}).Scan(&alreadyFinalized); err != nil {
			return err
		}
		if !alreadyFinalized {
			tag, err := pgtx.Exec(ctx, `
				INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
				VALUES ($1, $2, 'bytes_stored', $3, $4, 0, $5)
				ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
			`, id.NewV7(), wid, storagePeriodKey, "release_file:"+uploadID.String(), -declaredBytes)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 1 {
				if _, err := pgtx.Exec(ctx, `
					UPDATE usage_buckets SET reserved = GREATEST(0, reserved - $3)
					WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
				`, wid, storagePeriodKey, declaredBytes); err != nil {
					return err
				}
			}
		}
		if nextState != "" {
			_, _ = pgtx.Exec(ctx, `UPDATE uploads SET state = $2 WHERE id = $1 AND state <> 'completed'`, uploadID, nextState)
		}
		return nil
	})
}

// HandleGetUpload 处理 GET /api/v1/workspaces/{wid}/uploads/{id}。
func (s *Service) HandleGetUpload(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	uid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, err := s.membership(r, wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var state string
	var exp time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT state, expires_at FROM uploads WHERE id = $1 AND workspace_id = $2
	`, uid, wid).Scan(&state, &exp); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	resp := map[string]any{
		"id": uid.String(), "state": state, "part_size": DefaultPartSize, "expires_at": exp.UTC().Format(time.RFC3339),
	}
	var fileID uuid.UUID
	if err := s.Pool.QueryRow(r.Context(), `SELECT id FROM files WHERE upload_id = $1 AND workspace_id = $2`, uid, wid).Scan(&fileID); err == nil {
		resp["file_id"] = fileID.String()
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// HandleListParts 处理 GET /api/v1/workspaces/{wid}/uploads/{id}/parts（断点续传查询已完成分片 AT-035）。
func (s *Service) HandleListParts(w http.ResponseWriter, r *http.Request) {
	if !s.requireStorageReady(w, r) {
		return
	}
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	uid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, err := s.membership(r, wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var objectKey string
	var providerUpload *string
	var state string
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT object_key, provider_upload, state FROM uploads WHERE id = $1 AND workspace_id = $2
	`, uid, wid).Scan(&objectKey, &providerUpload, &state); err != nil || providerUpload == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if state != "uploading" {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": []any{}, "next_cursor": nil})
		return
	}
	out, err := s.S3.ListParts(r.Context(), &s3.ListPartsInput{
		Bucket:   aws.String(s.Bucket),
		Key:      aws.String(objectKey),
		UploadId: providerUpload,
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	items := make([]map[string]any, 0, len(out.Parts))
	for _, pt := range out.Parts {
		if pt.PartNumber != nil && pt.ETag != nil {
			items = append(items, map[string]any{
				"part_number": *pt.PartNumber,
				"etag":        strings.Trim(*pt.ETag, `"`),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// SignPartInput 对应 SignPartInput。
type SignPartInput struct {
	PartNumber int32 `json:"part_number"`
}

// HandleSignPart 处理 POST /api/v1/workspaces/{wid}/uploads/{id}/parts（签发 10m 预签名 PUT URL）。
func (s *Service) HandleSignPart(w http.ResponseWriter, r *http.Request) {
	if !s.requireStorageReady(w, r) {
		return
	}
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	uid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权上传分片。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input SignPartInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || input.PartNumber < 1 || input.PartNumber > 10000 {
		httpapi.WriteBadRequest(w, r, "分片序号需在 1–10000 之间。", nil)
		return
	}
	var objectKey, state string
	var providerUpload *string
	var exp time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT object_key, provider_upload, state, expires_at FROM uploads WHERE id = $1 AND workspace_id = $2
	`, uid, wid).Scan(&objectKey, &providerUpload, &state, &exp); err != nil || providerUpload == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if state != "uploading" || !exp.After(time.Now().UTC()) {
		httpapi.WriteConflict(w, r, "upload_closed", "上传会话已结束或已过期", "请重新发起上传。")
		return
	}
	presigned, err := s.Presigner.PresignUploadPart(r.Context(), &s3.UploadPartInput{
		Bucket:     aws.String(s.Bucket),
		Key:        aws.String(objectKey),
		UploadId:   providerUpload,
		PartNumber: aws.Int32(input.PartNumber),
	}, s3.WithPresignExpires(presignTTL))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	headers := map[string]string{}
	for k, vals := range presigned.SignedHeader {
		if len(vals) > 0 {
			headers[k] = vals[0]
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"url":        presigned.URL,
		"headers":    headers,
		"expires_at": time.Now().UTC().Add(presignTTL).Format(time.RFC3339),
	})
}

// HandleAbortUpload 处理 DELETE /api/v1/workspaces/{wid}/uploads/{id}（幂等取消并释放预占 AT-037）。
func (s *Service) HandleAbortUpload(w http.ResponseWriter, r *http.Request) {
	if !s.requireStorageReady(w, r) {
		return
	}
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	uid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权取消上传。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var objectKey, state string
	var providerUpload *string
	var declared int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT object_key, provider_upload, state, declared_bytes FROM uploads WHERE id = $1 AND workspace_id = $2
	`, uid, wid).Scan(&objectKey, &providerUpload, &state, &declared); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	// 已完成不允许取消，已取消/已过期/已失败幂等确保预占已释放并返回 ok
	if state == "completed" {
		httpapi.WriteConflict(w, r, "upload_completed", "上传已完成", "已完成的文件请前往文件管理删除。")
		return
	}
	if state == "aborted" || state == "expired" || state == "failed" {
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "")
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if state == "completing" {
		httpapi.WriteConflict(w, r, "upload_completing", "上传正在合并校验中", "请稍候重试或等待合并完成。")
		return
	}
	tag, err := s.Pool.Exec(r.Context(), `
		UPDATE uploads SET state = 'aborted'
		WHERE id = $1 AND workspace_id = $2 AND state = 'uploading'
	`, uid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if tag.RowsAffected() == 0 {
		httpapi.WriteConflict(w, r, "upload_state_changed", "上传状态已变更", "请刷新后重试。")
		return
	}
	if providerUpload != nil {
		_, _ = s.S3.AbortMultipartUpload(r.Context(), &s3.AbortMultipartUploadInput{
			Bucket:   aws.String(s.Bucket),
			Key:      aws.String(objectKey),
			UploadId: providerUpload,
		})
	}
	s.releaseUploadReservation(r.Context(), wid, uid, declared, "aborted")
	httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// CompleteUploadInput 对应 CompleteUploadInput。
type CompleteUploadInput struct {
	Parts []struct {
		PartNumber int32  `json:"part_number"`
		ETag       string `json:"etag"`
	} `json:"parts"`
}

// HandleCompleteUpload 处理 POST /api/v1/workspaces/{wid}/uploads/{id}/complete（HEAD 校验大小+SHA256+入队 file.scan，禁返回公开 URL）。
func (s *Service) HandleCompleteUpload(w http.ResponseWriter, r *http.Request) {
	if !s.requireStorageReady(w, r) {
		return
	}
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	uid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权完成上传。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}
	var input CompleteUploadInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil || len(input.Parts) == 0 {
		httpapi.WriteBadRequest(w, r, "分片清单无效。", nil)
		return
	}
	sort.Slice(input.Parts, func(i, j int) bool { return input.Parts[i].PartNumber < input.Parts[j].PartNumber })
	completedParts := make([]types.CompletedPart, len(input.Parts))
	for i, pt := range input.Parts {
		if pt.PartNumber < 1 || strings.TrimSpace(pt.ETag) == "" {
			httpapi.WriteBadRequest(w, r, "分片序号或 ETag 无效。", nil)
			return
		}
		if i > 0 && pt.PartNumber == input.Parts[i-1].PartNumber {
			httpapi.WriteBadRequest(w, r, "存在重复的分片序号。", nil)
			return
		}
		etag := strings.Trim(strings.TrimSpace(pt.ETag), `"`)
		completedParts[i] = types.CompletedPart{
			PartNumber: aws.Int32(pt.PartNumber),
			ETag:       aws.String(`"` + etag + `"`),
		}
	}

	var filename, objectKey, contentType, state string
	var providerUpload, expectedSHA *string
	var declared int64
	var exp time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT filename, object_key, content_type, provider_upload, expected_sha256, declared_bytes, state, expires_at
		FROM uploads WHERE id = $1 AND workspace_id = $2
	`, uid, wid).Scan(&filename, &objectKey, &contentType, &providerUpload, &expectedSHA, &declared, &state, &exp); err != nil || providerUpload == nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if state == "completed" {
		var fid uuid.UUID
		_ = s.Pool.QueryRow(r.Context(), `SELECT id FROM files WHERE upload_id = $1`, uid).Scan(&fid)
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"id": uid.String(), "state": "completed", "part_size": DefaultPartSize, "expires_at": exp.UTC().Format(time.RFC3339), "file_id": fid.String(),
		})
		return
	}
	if state != "uploading" || !exp.After(time.Now().UTC()) {
		httpapi.WriteConflict(w, r, "upload_closed", "上传会话已过期或已关闭", "请重新发起上传。")
		return
	}

	// 原子抢占 uploading -> completing 状态机，防止并发 Abort 释放预占导致配额白嫖
	claimTag, err := s.Pool.Exec(r.Context(), `
		UPDATE uploads SET state = 'completing'
		WHERE id = $1 AND workspace_id = $2 AND state = 'uploading' AND expires_at > now()
	`, uid, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if claimTag.RowsAffected() != 1 {
		httpapi.WriteConflict(w, r, "upload_closed", "上传会话正在处理或已关闭", "请刷新上传状态后重试。")
		return
	}

	// 1. 合并分片
	if _, err := s.S3.CompleteMultipartUpload(r.Context(), &s3.CompleteMultipartUploadInput{
		Bucket:          aws.String(s.Bucket),
		Key:             aws.String(objectKey),
		UploadId:        providerUpload,
		MultipartUpload: &types.CompletedMultipartUpload{Parts: completedParts},
	}); err != nil {
		_, _ = s.Pool.Exec(r.Context(), `UPDATE uploads SET state = 'uploading' WHERE id = $1 AND state = 'completing'`, uid)
		httpapi.WriteBadRequest(w, r, "合并分片失败，请核对已上传分片后重试。", nil)
		return
	}

	// 2. HEAD 核验真实字节数（防虚报大小绕过配额 AT-038）
	headOut, err := s.S3.HeadObject(r.Context(), &s3.HeadObjectInput{
		Bucket: aws.String(s.Bucket),
		Key:    aws.String(objectKey),
	})
	if err != nil || headOut.ContentLength == nil || *headOut.ContentLength != declared {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "failed")
		httpapi.WriteConflict(w, r, "size_mismatch", "文件实际大小与声明不符", "上传文件已被拒绝并清理，请重试。")
		return
	}

	// 3. 流式计算真实 SHA-256（不整文件入内存防 OOM）
	getOut, err := s.S3.GetObject(r.Context(), &s3.GetObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
	if err != nil {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "failed")
		httpapi.WriteInternal(w, r)
		return
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(hasher, getOut.Body)
	_ = getOut.Body.Close()
	if copyErr != nil {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "failed")
		httpapi.WriteInternal(w, r)
		return
	}
	if written != declared {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "failed")
		httpapi.WriteConflict(w, r, "size_mismatch", "文件实际大小与声明不符", "上传文件已被拒绝并清理，请重试。")
		return
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA != nil && *expectedSHA != "" && actualSHA != *expectedSHA {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(r.Context(), wid, uid, declared, "failed")
		httpapi.WriteConflict(w, r, "sha256_mismatch", "文件完整性校验未通过", "实际摘要与上传声明不一致，请重新上传。")
		return
	}

	// 4. 事务内写入 files(scan='pending') 并投递 file.scan outbox（严禁提前返公开 URL）
	fileID := id.NewV7()
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO files (id, workspace_id, upload_id, provider, bucket, object_key, sha256, filename, media_type, size_bytes, scan)
			VALUES ($1,$2,$3,'s3',$4,$5,$6,$7,$8,$9,'pending')
		`, fileID, wid, uid, s.Bucket, objectKey, actualSHA, filename, contentType, written); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE uploads SET state = 'completed' WHERE id = $1 AND state = 'completing'`, uid); err != nil {
			return err
		}
		if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			WorkspaceID: &wid,
			Topic:       "file.scan",
			BusinessKey: "file_scan:" + fileID.String(),
			Payload: map[string]any{
				"file_id":      fileID.String(),
				"upload_id":    uid.String(),
				"workspace_id": wid.String(),
				"bucket":       s.Bucket,
				"object_key":   objectKey,
				"filename":     filename,
				"media_type":   contentType,
				"size_bytes":   written,
				"sha256":       actualSHA,
				"created_by":   p.UserID.String(),
			},
		}); err != nil {
			return err
		}
		_, err := audit.Record(r.Context(), pgtx, audit.Entry{
			WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
			Event: "file.uploaded", ObjectKind: "file", ObjectID: &fileID,
			RequestID: logx.RequestIDFromContext(r.Context()),
			Facts:     map[string]any{"size_bytes": written, "media_type": contentType},
		})
		return err
	})
	if err != nil {
		// 事务失败必须补偿删除已合并 S3 对象并释放存储额度预占，防止孤儿对象与永久锁额
		bgCtx := context.WithoutCancel(r.Context())
		_, _ = s.S3.DeleteObject(bgCtx, &s3.DeleteObjectInput{Bucket: aws.String(s.Bucket), Key: aws.String(objectKey)})
		s.releaseUploadReservation(bgCtx, wid, uid, declared, "failed")
		httpapi.WriteInternal(w, r)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id":         uid.String(),
		"state":      "completed",
		"part_size":  DefaultPartSize,
		"expires_at": exp.UTC().Format(time.RFC3339),
		"file_id":    fileID.String(),
	})
}

// HandleListFiles 处理 GET /api/v1/workspaces/{wid}/files（严格租户隔离）。
func (s *Service) HandleListFiles(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, err := s.membership(r, wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	rows, err := s.Pool.Query(r.Context(), `
		SELECT id, filename, size_bytes, media_type, scan, created_at
		FROM files
		WHERE workspace_id = $1 AND deleted_at IS NULL
		ORDER BY created_at DESC
		LIMIT 100
	`, wid)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var fid uuid.UUID
		var fname, mtype, scan string
		var sz int64
		var ts time.Time
		if rows.Scan(&fid, &fname, &sz, &mtype, &scan, &ts) == nil {
			items = append(items, map[string]any{
				"id": fid.String(), "filename": fname, "size_bytes": sz,
				"media_type": mtype, "scan": scan, "created_at": ts.UTC().Format(time.RFC3339),
			})
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"items": items, "next_cursor": nil})
}

// HandleGetFile 处理 GET /api/v1/workspaces/{wid}/files/{id}（跨租户统一 404 AT-036）。
func (s *Service) HandleGetFile(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	fid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if _, _, err := s.membership(r, wid, p.UserID); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	var fname, mtype, scan string
	var sz int64
	var ts time.Time
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT filename, size_bytes, media_type, scan, created_at
		FROM files WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
	`, fid, wid).Scan(&fname, &sz, &mtype, &scan, &ts); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"id": fid.String(), "filename": fname, "size_bytes": sz,
		"media_type": mtype, "scan": scan, "created_at": ts.UTC().Format(time.RFC3339),
	})
}

// HandlePurgeFile 处理 DELETE /api/v1/workspaces/{wid}/files/{id}（仅未引用文件可删，释放存储额度）。
// ENG-P1-10：事务内锁行校验含 Bio file_card 在内全部引用，先提交软删与 outbox 异步删除任务，严禁先删 S3 且吞错。
func (s *Service) HandlePurgeFile(w http.ResponseWriter, r *http.Request) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	wid, err1 := uuid.Parse(chi.URLParam(r, "wid"))
	fid, err2 := uuid.Parse(chi.URLParam(r, "id"))
	if err1 != nil || err2 != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, wsState, err := s.membership(r, wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权删除文件。")
		return
	}
	if wsState != "active" {
		writeWorkspaceUnavailable(w, r)
		return
	}

	errInUse := errors.New("file_in_use")
	errScanning := errors.New("file_scanning")
	errNotFound := errors.New("not_found")
	jobID := id.NewV7()
	var bucket, objectKey string

	txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		var sz int64
		var scanState string
		if err := pgtx.QueryRow(r.Context(), `
			SELECT bucket, object_key, size_bytes, scan FROM files
			WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
			FOR UPDATE
		`, fid, wid).Scan(&bucket, &objectKey, &sz, &scanState); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if scanState == "pending" {
			return errScanning
		}
		// 引用检查包含回收站资源（防恢复后产生死链）及 Bio 草稿/正文引用
		var refCount int
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM resources
			WHERE workspace_id = $1
			  AND (
			    file_id = $2
			    OR (kind = 'bio' AND payload::text LIKE '%' || $3 || '%')
			  )
		`, wid, fid, fid.String()).Scan(&refCount); err != nil {
			return err
		}
		var draftRefCount int
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM bio_drafts bd
			JOIN resources r ON r.id = bd.resource_id
			WHERE r.workspace_id = $1
			  AND bd.draft::text LIKE '%' || $2 || '%'
		`, wid, fid.String()).Scan(&draftRefCount); err != nil {
			return err
		}
		if refCount+draftRefCount > 0 {
			return errInUse
		}
		if _, err := pgtx.Exec(r.Context(), `UPDATE files SET deleted_at = now() WHERE id = $1 AND workspace_id = $2`, fid, wid); err != nil {
			return err
		}
		// 仅 scan == 'clean' 的文件曾计入 used，rejected/error 不应扣减 used
		if scanState == "clean" {
			tag, err := pgtx.Exec(r.Context(), `
				INSERT INTO usage_ledger (id, workspace_id, metric, period_key, event_key, delta, reserved_delta)
				VALUES ($1, $2, 'bytes_stored', $3, $4, $5, 0)
				ON CONFLICT (workspace_id, metric, event_key) DO NOTHING
			`, id.NewV7(), wid, storagePeriodKey, "purge_file:"+fid.String(), -sz)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 1 {
				if _, err := pgtx.Exec(r.Context(), `
					UPDATE usage_buckets SET used = GREATEST(0, used - $3)
					WHERE workspace_id = $1 AND metric = 'bytes_stored' AND period_key = $2
				`, wid, storagePeriodKey, sz); err != nil {
					return err
				}
			}
		}
		if _, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			WorkspaceID: &wid,
			Topic:       "file.purge",
			BusinessKey: "purge:" + fid.String(),
			Payload: map[string]any{
				"file_id":      fid.String(),
				"workspace_id": wid.String(),
				"bucket":       bucket,
				"object_key":   objectKey,
			},
		}); err != nil {
			return err
		}
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1,$2,$3,'file.purge','succeeded',100)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		return nil
	})
	if txErr != nil {
		switch {
		case errors.Is(txErr, errNotFound):
			httpapi.WriteNotFound(w, r)
		case errors.Is(txErr, errScanning):
			httpapi.WriteConflict(w, r, "file_scanning", "文件正在安全扫描中", "请等待安全扫描完成后再删除文件。")
		case errors.Is(txErr, errInUse):
			httpapi.WriteConflict(w, r, "file_in_use", "文件仍被分享或主页引用", "请先将引用该文件的分享资源或主页卡片移除后再删除。")
		default:
			httpapi.WriteInternal(w, r)
		}
		return
	}
	// DB 提交后再尽力清理对象存储（失败留 outbox/对账补偿，不影响一致性）
	if s.S3 != nil && bucket != "" && objectKey != "" {
		_, _ = s.S3.DeleteObject(r.Context(), &s3.DeleteObjectInput{Bucket: aws.String(bucket), Key: aws.String(objectKey)})
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{"id": jobID.String(), "kind": "file.purge", "state": "succeeded", "progress": 100})
}
