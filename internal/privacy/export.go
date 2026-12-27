package privacy

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/version"
)

// 个人数据导出策略环境变量默认常量。
const (
	DefaultExportTTLHours      = 24
	DefaultExportCooldownHours = 24
	DefaultExportMaxBytes      = int64(50 << 20) // 50 MiB
	DefaultExportMaxAttempts   = 3
	DefaultExportLeaseSeconds  = 120
	MinExportMaxBytes          = int64(64 << 10)  // 64 KiB
	MaxExportMaxBytes          = int64(500 << 20) // 500 MiB
)

// 导出领域标准错误。
var (
	ErrExportUnavailable   = errors.New("privacy_export_unavailable")
	ErrExportAlreadyActive = errors.New("privacy_export_already_active")
	ErrExportRateLimited   = errors.New("privacy_export_rate_limited")
	ErrExportNotFound      = errors.New("privacy_export_not_found")
	ErrExportNotReady      = errors.New("privacy_export_not_ready")
	ErrExportExpired       = errors.New("privacy_export_expired")
	ErrExportNotRetryable  = errors.New("privacy_export_not_retryable")
	ErrExportUserClosed    = errors.New("privacy_export_user_closed")
	ErrExportSizeExceeded  = errors.New("privacy_export_size_exceeded")
	ErrExportIntegrityFail = errors.New("privacy_export_integrity_failed")
	ErrExportStoreNotFound = errors.New("privacy_export_object_not_found")
)

// RateLimitError 携带冷却期剩余秒数与下次可申请时间。
type RateLimitError struct {
	RetryAfter time.Duration
	NextAt     time.Time
}

func (e *RateLimitError) Error() string {
	return fmt.Sprintf("%s: next_at=%s", ErrExportRateLimited.Error(), e.NextAt.UTC().Format(time.RFC3339))
}

func (e *RateLimitError) Unwrap() error {
	return ErrExportRateLimited
}

// ExportPolicy 定义个人数据自助导出的可配置策略。
type ExportPolicy struct {
	Enabled       bool   `json:"enabled"`
	TTLHours      int    `json:"ttl_hours"`
	CooldownHours int    `json:"cooldown_hours"`
	MaxBytes      int64  `json:"max_bytes"`
	MaxAttempts   int    `json:"max_attempts"`
	LeaseSeconds  int    `json:"lease_seconds"`
	StoreDir      string `json:"-"`
}

// PublicExportPolicy 对外展示的非敏感策略摘要（对齐 OpenAPI PrivacyExportPolicy）。
type PublicExportPolicy struct {
	TTLHours      int   `json:"ttl_hours"`
	CooldownHours int   `json:"cooldown_hours"`
	MaxBytes      int64 `json:"max_bytes"`
	MaxAttempts   int   `json:"max_attempts"`
}

// Public 返回安全的对外策略视图。
func (p ExportPolicy) Public() PublicExportPolicy {
	np := p.Normalized()
	return PublicExportPolicy{
		TTLHours:      np.TTLHours,
		CooldownHours: np.CooldownHours,
		MaxBytes:      np.MaxBytes,
		MaxAttempts:   np.MaxAttempts,
	}
}

// Normalized 返回边界安全归一化后的策略副本。
func (p ExportPolicy) Normalized() ExportPolicy {
	out := p
	if out.TTLHours < 1 || out.TTLHours > 720 {
		out.TTLHours = DefaultExportTTLHours
	}
	if out.CooldownHours < 0 || out.CooldownHours > 720 {
		out.CooldownHours = DefaultExportCooldownHours
	}
	if out.MaxBytes < MinExportMaxBytes || out.MaxBytes > MaxExportMaxBytes {
		out.MaxBytes = DefaultExportMaxBytes
	}
	if out.MaxAttempts < 1 || out.MaxAttempts > 10 {
		out.MaxAttempts = DefaultExportMaxAttempts
	}
	if out.LeaseSeconds < 15 || out.LeaseSeconds > 1800 {
		out.LeaseSeconds = DefaultExportLeaseSeconds
	}
	out.StoreDir = strings.TrimSpace(out.StoreDir)
	return out
}

// LoadExportPolicyFromEnv 从环境变量加载个人数据导出策略。
func LoadExportPolicyFromEnv() ExportPolicy {
	enabled := true
	if raw := strings.ToLower(strings.TrimSpace(os.Getenv("PRIVACY_EXPORT_ENABLED"))); raw != "" {
		switch raw {
		case "0", "false", "no", "off":
			enabled = false
		case "1", "true", "yes", "on":
			enabled = true
		}
	}
	p := ExportPolicy{
		Enabled:       enabled,
		TTLHours:      parseEnvInt("PRIVACY_EXPORT_TTL_HOURS", DefaultExportTTLHours),
		CooldownHours: parseEnvInt("PRIVACY_EXPORT_COOLDOWN_HOURS", DefaultExportCooldownHours),
		MaxBytes:      parseEnvInt64("PRIVACY_EXPORT_MAX_BYTES", DefaultExportMaxBytes),
		MaxAttempts:   parseEnvInt("PRIVACY_EXPORT_MAX_ATTEMPTS", DefaultExportMaxAttempts),
		LeaseSeconds:  parseEnvInt("PRIVACY_EXPORT_LEASE_SECONDS", DefaultExportLeaseSeconds),
		StoreDir:      strings.TrimSpace(os.Getenv("PRIVACY_EXPORT_STORE_DIR")),
	}
	return p.Normalized()
}

func parseEnvInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return n
}

func parseEnvInt64(key string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return fallback
	}
	return n
}

// ExportStore 抽象个人数据导出密文文件的私有对象存储。
type ExportStore interface {
	Configured() bool
	Backend() string
	Bucket() string
	Put(ctx context.Context, key string, data []byte) error
	Get(ctx context.Context, key string) ([]byte, error)
	Delete(ctx context.Context, key string) error
}

// BucketScopedExportStore 为可选扩展接口：支持按导出记录原始 bucket 删除对象（换桶场景防误删/漏删）。
type BucketScopedExportStore interface {
	DeleteInBucket(ctx context.Context, bucket, key string) error
}

// BackendScopedExportStore 为可选扩展接口：支持按 (backend, bucket, key) 删除对象（多后端过渡与测试验证）。
type BackendScopedExportStore interface {
	DeleteInBackend(ctx context.Context, backend, bucket, key string) error
}

// LocalExportStore 提供受控本地私有目录加密文件存储（必须显式配置 PRIVACY_EXPORT_STORE_DIR）。
type LocalExportStore struct {
	RootDir string
}

// NewLocalExportStore 创建本地私有目录导出存储（严禁空目录隐式回落 /tmp）。
func NewLocalExportStore(dir string) *LocalExportStore {
	clean := strings.TrimSpace(dir)
	if clean == "" {
		return nil
	}
	return &LocalExportStore{RootDir: filepath.Clean(clean)}
}

func (l *LocalExportStore) Configured() bool {
	return l != nil && strings.TrimSpace(l.RootDir) != ""
}

func (l *LocalExportStore) Backend() string { return "local" }
func (l *LocalExportStore) Bucket() string  { return "" }

func (l *LocalExportStore) resolveKeyPath(key string) (string, error) {
	if !l.Configured() {
		return "", ErrExportUnavailable
	}
	cleanKey := filepath.ToSlash(strings.TrimSpace(key))
	if cleanKey == "" || strings.HasPrefix(cleanKey, "/") || strings.Contains(cleanKey, "..") {
		return "", errors.New("非法的导出存储对象键")
	}
	baseAbs, err := filepath.Abs(l.RootDir)
	if err != nil {
		return "", err
	}
	targetAbs, err := filepath.Abs(filepath.Join(baseAbs, filepath.FromSlash(cleanKey)))
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(baseAbs, targetAbs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errors.New("导出存储路径越界")
	}
	return targetAbs, nil
}

func (l *LocalExportStore) Put(_ context.Context, key string, data []byte) error {
	target, err := l.resolveKeyPath(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	tmp := target + ".tmp-" + uuid.NewString()
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (l *LocalExportStore) Get(_ context.Context, key string) ([]byte, error) {
	target, err := l.resolveKeyPath(key)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrExportStoreNotFound
		}
		return nil, err
	}
	return data, nil
}

func (l *LocalExportStore) Delete(_ context.Context, key string) error {
	target, err := l.resolveKeyPath(key)
	if err != nil {
		return err
	}
	if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// S3ExportStore 基于 AWS SDK v2 S3 客户端实现私有桶（S3 / R2 / MinIO）密文存储。
type S3ExportStore struct {
	client *s3.Client
	bucket string
}

// NewS3ExportStore 根据存储配置创建私有桶导出存储；任一必填项缺失返回 nil。
func NewS3ExportStore(ctx context.Context, cfg storage.Config) (*S3ExportStore, error) {
	ep := strings.TrimSpace(cfg.Endpoint)
	bucket := strings.TrimSpace(cfg.Bucket)
	ak := strings.TrimSpace(cfg.AccessKey)
	sk := strings.TrimSpace(cfg.SecretKey)
	if ep == "" || bucket == "" || ak == "" || sk == "" {
		return nil, nil
	}
	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "us-east-1"
	}
	awsCfg, err := awsconfig.LoadDefaultConfig(ctx,
		awsconfig.WithRegion(region),
		awsconfig.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(ak, sk, "")),
	)
	if err != nil {
		return nil, fmt.Errorf("初始化导出 S3 配置失败: %w", err)
	}
	cli := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(ep)
		o.UsePathStyle = true
	})
	return &S3ExportStore{client: cli, bucket: bucket}, nil
}

func (s *S3ExportStore) Configured() bool {
	return s != nil && s.client != nil && s.bucket != ""
}

func (s *S3ExportStore) Backend() string { return "s3" }
func (s *S3ExportStore) Bucket() string {
	if s == nil {
		return ""
	}
	return s.bucket
}

func (s *S3ExportStore) Put(ctx context.Context, key string, data []byte) error {
	if !s.Configured() {
		return ErrExportUnavailable
	}
	cleanKey := strings.TrimLeft(strings.TrimSpace(key), "/")
	_, err := s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(cleanKey),
		Body:        bytes.NewReader(data),
		ContentType: aws.String("application/octet-stream"),
	})
	return err
}

func (s *S3ExportStore) Get(ctx context.Context, key string) ([]byte, error) {
	if !s.Configured() {
		return nil, ErrExportUnavailable
	}
	cleanKey := strings.TrimLeft(strings.TrimSpace(key), "/")
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(cleanKey),
	})
	if err != nil {
		var apiErr smithy.APIError
		if errors.As(err, &apiErr) && (apiErr.ErrorCode() == "NoSuchKey" || apiErr.ErrorCode() == "NotFound") {
			return nil, ErrExportStoreNotFound
		}
		return nil, err
	}
	defer func() { _ = out.Body.Close() }()
	return io.ReadAll(out.Body)
}

func (s *S3ExportStore) Delete(ctx context.Context, key string) error {
	return s.DeleteInBucket(ctx, s.bucket, key)
}

func (s *S3ExportStore) DeleteInBucket(ctx context.Context, bucket, key string) error {
	if !s.Configured() {
		return ErrExportUnavailable
	}
	targetBucket := strings.TrimSpace(bucket)
	if targetBucket == "" {
		targetBucket = s.bucket
	}
	cleanKey := strings.TrimLeft(strings.TrimSpace(key), "/")
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(targetBucket),
		Key:    aws.String(cleanKey),
	})
	if err != nil {
		var apiErr smithy.APIError
		if errors.As(err, &apiErr) && (apiErr.ErrorCode() == "NoSuchKey" || apiErr.ErrorCode() == "NotFound") {
			return nil
		}
		return err
	}
	return nil
}

// ResolveExportStore 按优先级解析私有导出存储：S3 私有桶 -> 显式配置的 PRIVACY_EXPORT_STORE_DIR -> nil（明确不可用）。
func ResolveExportStore(ctx context.Context, policy ExportPolicy, s3Cfg storage.Config) (ExportStore, error) {
	if s3Store, err := NewS3ExportStore(ctx, s3Cfg); err != nil {
		return nil, err
	} else if s3Store != nil && s3Store.Configured() {
		return s3Store, nil
	}
	if strings.TrimSpace(policy.StoreDir) != "" {
		return NewLocalExportStore(policy.StoreDir), nil
	}
	return nil, nil
}

// CheckExportAvailability 判断当前运行环境是否具备执行个人数据自助导出的条件。
func CheckExportAvailability(policy ExportPolicy, store ExportStore, cip *crypto.Cipher) (bool, string) {
	if !policy.Enabled {
		return false, "当前已关闭个人数据自助导出功能（PRIVACY_EXPORT_ENABLED=false），如需获取个人数据副本，请通过工单中心申请人工协助。"
	}
	if cip == nil {
		return false, "当前环境未初始化字段加密密钥（FIELD_ENCRYPTION_KEY），无法对导出包进行 AES-256-GCM 加密，请稍后再试或联系管理员。"
	}
	if store == nil || !store.Configured() {
		return false, "当前环境尚未配置个人数据导出私有存储（请配置私有 S3 对象存储或 PRIVACY_EXPORT_STORE_DIR），暂不支持自助导出；请通过工单中心提交人工申请。"
	}
	return true, ""
}

// ExportObjectKey 返回私有存储中加密导出包的对象键（绝不暴露给前端）。
func ExportObjectKey(userID, exportID uuid.UUID) string {
	return fmt.Sprintf("privacy-exports/%s/%s.zip.enc", userID.String(), exportID.String())
}

// ExportAAD 返回与导出任务及归属用户强绑定的 AES-256-GCM 附加认证数据。
func ExportAAD(exportID, userID uuid.UUID) []byte {
	return []byte("privacy-export:" + exportID.String() + ":" + userID.String())
}

// ExportFilename 返回面向用户的安全下载文件名。
func ExportFilename(exportID uuid.UUID) string {
	raw := strings.ReplaceAll(exportID.String(), "-", "")
	if len(raw) > 8 {
		raw = raw[:8]
	}
	return "linketic-data-export-" + raw + ".zip"
}

// SanitizeCSVCell 对 CSV 单元格做公式注入防护（若导出模块附带 CSV，前置单引号转义）。
func SanitizeCSVCell(s string) string {
	if s == "" {
		return ""
	}
	first := s[0]
	if first == '=' || first == '+' || first == '-' || first == '@' || first == '\t' || first == '\r' {
		return "'" + s
	}
	return s
}

// ExportModuleManifest 描述单个导出模块的纳入/排除元数据。
type ExportModuleManifest struct {
	Module      string `json:"module"`
	Filename    string `json:"filename,omitempty"`
	Included    bool   `json:"included"`
	RecordCount int    `json:"record_count"`
	Reason      string `json:"reason"`
}

// ExportArchiveResult 包含生成完成的明文 UTF-8 ZIP 字节、摘要及容量统计。
type ExportArchiveResult struct {
	ZIPBytes          []byte
	SHA256Hex         string
	SizeBytes         int64
	UncompressedBytes int64
	Modules           []ExportModuleManifest
}

// exportProfilePayload 本人资料与邮箱验证状态（白名单）。
type exportProfilePayload struct {
	UserID      string             `json:"user_id"`
	DisplayName string             `json:"display_name"`
	TimeZone    string             `json:"time_zone"`
	State       string             `json:"state"`
	CreatedAt   string             `json:"created_at"`
	Emails      []exportEmailEntry `json:"emails"`
}

type exportEmailEntry struct {
	Address    string  `json:"address"`
	Verified   bool    `json:"verified"`
	VerifiedAt *string `json:"verified_at,omitempty"`
	IsPrimary  bool    `json:"is_primary"`
	Retired    bool    `json:"retired"`
	RetiredAt  *string `json:"retired_at,omitempty"`
}

// exportSecuritySummaryPayload 安全活动摘要（不含令牌摘要、哈希、种子、恢复码或 API 密钥）。
type exportSecuritySummaryPayload struct {
	MFAEnabled        bool                       `json:"mfa_enabled"`
	PasswordSet       bool                       `json:"password_set"`
	PasswordChangedAt *string                    `json:"password_changed_at,omitempty"`
	ActiveSessions    int                        `json:"active_sessions"`
	RecentSessions    []exportSessionSummaryItem `json:"recent_sessions"`
	LinkedIdentities  []exportIdentitySummary    `json:"linked_identities"`
}

type exportSessionSummaryItem struct {
	DeviceLabel string  `json:"device_label"`
	CreatedAt   string  `json:"created_at"`
	SeenAt      string  `json:"seen_at"`
	ExpiresAt   string  `json:"expires_at"`
	RevokedAt   *string `json:"revoked_at,omitempty"`
}

type exportIdentitySummary struct {
	Provider  string `json:"provider"`
	CreatedAt string `json:"created_at"`
}

// exportConsentsPayload 法律授权与同意记录及通知偏好。
type exportConsentsPayload struct {
	LegalEvents           []exportLegalEventItem `json:"legal_events"`
	OptionalNotifications []string               `json:"optional_notifications"`
	PreferencesUpdatedAt  *string                `json:"preferences_updated_at,omitempty"`
}

type exportLegalEventItem struct {
	Document   string `json:"document"`
	Version    string `json:"version"`
	Title      string `json:"title,omitempty"`
	Source     string `json:"source"`
	Action     string `json:"action"`
	Purpose    string `json:"purpose"`
	RecordedAt string `json:"recorded_at"`
}

// exportPersonalResourceItem 本人个人空间资源元数据（严禁团队私有资源、正文 payload、密码哈希、文件字节、访客明细）。
type exportPersonalResourceItem struct {
	ID         string  `json:"id"`
	Kind       string  `json:"kind"`
	Title      string  `json:"title"`
	State      string  `json:"state"`
	Review     string  `json:"review"`
	Burn       bool    `json:"burn"`
	MaxClicks  *int64  `json:"max_clicks,omitempty"`
	UsedCount  int64   `json:"used_count"`
	ActiveFrom *string `json:"active_from,omitempty"`
	ExpiresAt  *string `json:"expires_at,omitempty"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
	Address    string  `json:"address,omitempty"`
}

// exportTicketItem 本人提交工单及仅公开（internal=false）回复。
type exportTicketItem struct {
	TicketNo    string                `json:"ticket_no"`
	Category    string                `json:"category"`
	Priority    string                `json:"priority"`
	Status      string                `json:"status"`
	Title       string                `json:"title"`
	Description string                `json:"description"`
	CreatedAt   string                `json:"created_at"`
	UpdatedAt   string                `json:"updated_at"`
	ClosedAt    *string               `json:"closed_at,omitempty"`
	Comments    []exportTicketComment `json:"comments"`
}

type exportTicketComment struct {
	AuthorKind string `json:"author_kind"`
	EventType  string `json:"event_type"`
	Body       string `json:"body"`
	CreatedAt  string `json:"created_at"`
}

// exportBillingSummaryPayload 个人空间账单摘要（严禁卡号、Stripe/支付敏感凭证、签名链接、provider_ref）。
type exportBillingSummaryPayload struct {
	PersonalWorkspaceID   string                  `json:"personal_workspace_id,omitempty"`
	PersonalWorkspaceSlug string                  `json:"personal_workspace_slug,omitempty"`
	Invoices              []exportInvoiceSummary  `json:"invoices"`
	Refunds               []exportRefundSummary   `json:"refunds"`
	Entitlements          []exportEntitlementItem `json:"entitlements"`
}

type exportInvoiceSummary struct {
	ID          string `json:"id"`
	AmountMinor int64  `json:"amount_minor"`
	Currency    string `json:"currency"`
	Status      string `json:"status"`
	CreatedAt   string `json:"created_at"`
}

type exportRefundSummary struct {
	ID          string `json:"id"`
	InvoiceID   string `json:"invoice_id"`
	AmountMinor int64  `json:"amount_minor"`
	Reason      string `json:"reason"`
	Status      string `json:"status"`
	CreatedAt   string `json:"created_at"`
}

type exportEntitlementItem struct {
	Tier     string  `json:"tier,omitempty"`
	Period   string  `json:"period,omitempty"`
	Status   string  `json:"status,omitempty"`
	StartsAt string  `json:"starts_at"`
	EndsAt   *string `json:"ends_at,omitempty"`
}

func fmtTSPtr(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.UTC().Format(time.RFC3339)
	return &s
}

// BuildExportArchive 按严格字段白名单从 PostgreSQL 生成用户的 UTF-8 ZIP 导出包。
// 严禁包含：他人资料、团队私有数据、工单内部备注、原始上传文件、一次性正文、访客明细、密码散列、MFA 种子、恢复码、完整密钥、令牌、签名链接、支付敏感信息。
func BuildExportArchive(ctx context.Context, pool *pgxpool.Pool, userID, exportID uuid.UUID, generatedAt, expiresAt time.Time, maxBytes int64) (ExportArchiveResult, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultExportMaxBytes
	}
	var res ExportArchiveResult

	// 1. 本人资料与邮箱验证状态
	var prof exportProfilePayload
	var createdAt time.Time
	err := pool.QueryRow(ctx, `
		SELECT id::text, display_name, time_zone, state, created_at
		FROM users
		WHERE id = $1
	`, userID).Scan(&prof.UserID, &prof.DisplayName, &prof.TimeZone, &prof.State, &createdAt)
	if err != nil {
		return res, err
	}
	if prof.State == "closed" {
		return res, ErrExportUserClosed
	}
	prof.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	prof.Emails = make([]exportEmailEntry, 0)
	eRows, err := pool.Query(ctx, `
		SELECT address, verified_at, is_primary, retired_at
		FROM user_emails
		WHERE user_id = $1
		ORDER BY is_primary DESC, verified_at DESC NULLS LAST, id ASC
	`, userID)
	if err != nil {
		return res, err
	}
	for eRows.Next() {
		var addr string
		var verAt, retAt *time.Time
		var isPrimary bool
		if err := eRows.Scan(&addr, &verAt, &isPrimary, &retAt); err != nil {
			eRows.Close()
			return res, err
		}
		prof.Emails = append(prof.Emails, exportEmailEntry{
			Address:    addr,
			Verified:   verAt != nil,
			VerifiedAt: fmtTSPtr(verAt),
			IsPrimary:  isPrimary,
			Retired:    retAt != nil,
			RetiredAt:  fmtTSPtr(retAt),
		})
	}
	eRows.Close()
	if err := eRows.Err(); err != nil {
		return res, err
	}

	// 2. 安全活动摘要（不含密码散列、MFA 种子、恢复码、会话令牌摘要、OAuth subject）
	sec := exportSecuritySummaryPayload{
		RecentSessions:   make([]exportSessionSummaryItem, 0),
		LinkedIdentities: make([]exportIdentitySummary, 0),
	}
	_ = pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM mfa_factors
			WHERE user_id = $1 AND confirmed_at IS NOT NULL AND disabled_at IS NULL
		)
	`, userID).Scan(&sec.MFAEnabled)
	var pwdChanged *time.Time
	if err := pool.QueryRow(ctx, `SELECT changed_at FROM credentials WHERE user_id = $1`, userID).Scan(&pwdChanged); err == nil && pwdChanged != nil {
		sec.PasswordSet = true
		sec.PasswordChangedAt = fmtTSPtr(pwdChanged)
	}
	_ = pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM sessions
		WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
	`, userID).Scan(&sec.ActiveSessions)

	sRows, err := pool.Query(ctx, `
		SELECT device_label, created_at, seen_at, expires_at, revoked_at
		FROM sessions
		WHERE user_id = $1
		ORDER BY created_at DESC
		LIMIT 100
	`, userID)
	if err != nil {
		return res, err
	}
	for sRows.Next() {
		var label string
		var cAt, seenAt, expAt time.Time
		var revAt *time.Time
		if err := sRows.Scan(&label, &cAt, &seenAt, &expAt, &revAt); err != nil {
			sRows.Close()
			return res, err
		}
		sec.RecentSessions = append(sec.RecentSessions, exportSessionSummaryItem{
			DeviceLabel: label,
			CreatedAt:   cAt.UTC().Format(time.RFC3339),
			SeenAt:      seenAt.UTC().Format(time.RFC3339),
			ExpiresAt:   expAt.UTC().Format(time.RFC3339),
			RevokedAt:   fmtTSPtr(revAt),
		})
	}
	sRows.Close()
	if err := sRows.Err(); err != nil {
		return res, err
	}

	idRows, err := pool.Query(ctx, `
		SELECT provider, created_at
		FROM identities
		WHERE user_id = $1
		ORDER BY created_at ASC
	`, userID)
	if err != nil {
		return res, err
	}
	for idRows.Next() {
		var prov string
		var cAt time.Time
		if err := idRows.Scan(&prov, &cAt); err != nil {
			idRows.Close()
			return res, err
		}
		sec.LinkedIdentities = append(sec.LinkedIdentities, exportIdentitySummary{
			Provider:  prov,
			CreatedAt: cAt.UTC().Format(time.RFC3339),
		})
	}
	idRows.Close()
	if err := idRows.Err(); err != nil {
		return res, err
	}

	// 3. 授权与同意记录 + 通知偏好
	consents := exportConsentsPayload{
		LegalEvents:           make([]exportLegalEventItem, 0),
		OptionalNotifications: make([]string, 0),
	}
	leRows, err := pool.Query(ctx, `
		SELECT lv.document, lv.version, COALESCE(lv.title, ''), le.source, le.action, le.purpose, le.recorded_at
		FROM legal_events le
		JOIN legal_versions lv ON lv.id = le.version_id
		WHERE le.user_id = $1
		ORDER BY le.recorded_at DESC
		LIMIT 500
	`, userID)
	if err != nil {
		return res, err
	}
	for leRows.Next() {
		var item exportLegalEventItem
		var recAt time.Time
		if err := leRows.Scan(&item.Document, &item.Version, &item.Title, &item.Source, &item.Action, &item.Purpose, &recAt); err != nil {
			leRows.Close()
			return res, err
		}
		item.RecordedAt = recAt.UTC().Format(time.RFC3339)
		consents.LegalEvents = append(consents.LegalEvents, item)
	}
	leRows.Close()
	if err := leRows.Err(); err != nil {
		return res, err
	}

	var optCats []string
	var prefUpd *time.Time
	if err := pool.QueryRow(ctx, `
		SELECT optional_categories, updated_at
		FROM notification_preferences
		WHERE user_id = $1
	`, userID).Scan(&optCats, &prefUpd); err == nil {
		if optCats != nil {
			consents.OptionalNotifications = optCats
		}
		consents.PreferencesUpdatedAt = fmtTSPtr(prefUpd)
	}

	// 4. 本人可见的个人空间资源元数据（严格限定 personal_for = $1，绝不包含团队空间资源/正文 payload/密码散列/文件字节）
	personalResources := make([]exportPersonalResourceItem, 0)
	prRows, err := pool.Query(ctx, `
		SELECT r.id::text, r.kind, r.title, r.state, r.review, r.burn, r.max_clicks, r.used_count,
		       r.active_from, r.expires_at, r.created_at, r.updated_at,
		       COALESCE((
		           SELECT d.hostname || '/' || a.slug
		           FROM addresses a
		           JOIN domains d ON d.id = a.domain_id
		           WHERE a.resource_id = r.id AND a.status = 'primary'
		           LIMIT 1
		       ), '')
		FROM resources r
		JOIN workspaces w ON w.id = r.workspace_id
		WHERE w.personal_for = $1 AND r.deleted_at IS NULL
		ORDER BY r.created_at DESC, r.id DESC
		LIMIT 5000
	`, userID)
	if err != nil {
		return res, err
	}
	for prRows.Next() {
		var it exportPersonalResourceItem
		var af, exp *time.Time
		var cAt, uAt time.Time
		if err := prRows.Scan(&it.ID, &it.Kind, &it.Title, &it.State, &it.Review, &it.Burn, &it.MaxClicks, &it.UsedCount,
			&af, &exp, &cAt, &uAt, &it.Address); err != nil {
			prRows.Close()
			return res, err
		}
		it.ActiveFrom = fmtTSPtr(af)
		it.ExpiresAt = fmtTSPtr(exp)
		it.CreatedAt = cAt.UTC().Format(time.RFC3339)
		it.UpdatedAt = uAt.UTC().Format(time.RFC3339)
		personalResources = append(personalResources, it)
	}
	prRows.Close()
	if err := prRows.Err(); err != nil {
		return res, err
	}

	// 5. 本人提交的工单及公开回复（严格排除 internal=true 内部备注）
	tickets := make([]exportTicketItem, 0)
	tIDs := make([]uuid.UUID, 0)
	tRows, err := pool.Query(ctx, `
		SELECT id, ticket_no, category, priority, status, title, description, created_at, updated_at, closed_at
		FROM tickets
		WHERE user_id = $1 OR (created_by_kind = 'user' AND created_by_id = $1)
		ORDER BY created_at DESC, id DESC
		LIMIT 1000
	`, userID)
	if err != nil {
		return res, err
	}
	for tRows.Next() {
		var tid uuid.UUID
		var it exportTicketItem
		var cAt, uAt time.Time
		var clAt *time.Time
		if err := tRows.Scan(&tid, &it.TicketNo, &it.Category, &it.Priority, &it.Status, &it.Title, &it.Description, &cAt, &uAt, &clAt); err != nil {
			tRows.Close()
			return res, err
		}
		it.CreatedAt = cAt.UTC().Format(time.RFC3339)
		it.UpdatedAt = uAt.UTC().Format(time.RFC3339)
		it.ClosedAt = fmtTSPtr(clAt)
		it.Comments = make([]exportTicketComment, 0)
		tickets = append(tickets, it)
		tIDs = append(tIDs, tid)
	}
	tRows.Close()
	if err := tRows.Err(); err != nil {
		return res, err
	}
	for i, tid := range tIDs {
		cRows, err := pool.Query(ctx, `
			SELECT author_kind, event_type, body, created_at
			FROM ticket_comments
			WHERE ticket_id = $1 AND internal = false
			ORDER BY created_at ASC, id ASC
			LIMIT 500
		`, tid)
		if err != nil {
			return res, err
		}
		for cRows.Next() {
			var cm exportTicketComment
			var cAt time.Time
			if err := cRows.Scan(&cm.AuthorKind, &cm.EventType, &cm.Body, &cAt); err != nil {
				cRows.Close()
				return res, err
			}
			cm.CreatedAt = cAt.UTC().Format(time.RFC3339)
			tickets[i].Comments = append(tickets[i].Comments, cm)
		}
		cRows.Close()
		if err := cRows.Err(); err != nil {
			return res, err
		}
	}

	// 6. 本人账单摘要（仅个人空间，排除卡号、provider_ref、payment_intent_ref、charge_ref、签名链接）
	billing := exportBillingSummaryPayload{
		Invoices:     make([]exportInvoiceSummary, 0),
		Refunds:      make([]exportRefundSummary, 0),
		Entitlements: make([]exportEntitlementItem, 0),
	}
	var personalWSID *uuid.UUID
	var wsSlug string
	if err := pool.QueryRow(ctx, `SELECT id, slug FROM workspaces WHERE personal_for = $1`, userID).Scan(&personalWSID, &wsSlug); err == nil && personalWSID != nil {
		billing.PersonalWorkspaceID = personalWSID.String()
		billing.PersonalWorkspaceSlug = wsSlug

		invRows, err := pool.Query(ctx, `
			SELECT id::text, amount_minor, currency, status, created_at
			FROM invoices
			WHERE workspace_id = $1
			ORDER BY created_at DESC
			LIMIT 500
		`, *personalWSID)
		if err != nil {
			return res, err
		}
		for invRows.Next() {
			var it exportInvoiceSummary
			var cAt time.Time
			if err := invRows.Scan(&it.ID, &it.AmountMinor, &it.Currency, &it.Status, &cAt); err != nil {
				invRows.Close()
				return res, err
			}
			it.Currency = strings.TrimSpace(it.Currency)
			it.CreatedAt = cAt.UTC().Format(time.RFC3339)
			billing.Invoices = append(billing.Invoices, it)
		}
		invRows.Close()
		if err := invRows.Err(); err != nil {
			return res, err
		}

		refRows, err := pool.Query(ctx, `
			SELECT r.id::text, r.invoice_id::text, r.amount_minor, r.reason, r.status, r.created_at
			FROM refunds r
			JOIN invoices i ON i.id = r.invoice_id
			WHERE i.workspace_id = $1
			ORDER BY r.created_at DESC
			LIMIT 500
		`, *personalWSID)
		if err != nil {
			return res, err
		}
		for refRows.Next() {
			var it exportRefundSummary
			var cAt time.Time
			if err := refRows.Scan(&it.ID, &it.InvoiceID, &it.AmountMinor, &it.Reason, &it.Status, &cAt); err != nil {
				refRows.Close()
				return res, err
			}
			it.CreatedAt = cAt.UTC().Format(time.RFC3339)
			billing.Refunds = append(billing.Refunds, it)
		}
		refRows.Close()
		if err := refRows.Err(); err != nil {
			return res, err
		}

		entRows, err := pool.Query(ctx, `
			SELECT COALESCE(benefits->>'tier', ''), COALESCE(benefits->>'period', ''), COALESCE(benefits->>'status', ''),
			       starts_at, ends_at
			FROM entitlements
			WHERE workspace_id = $1
			ORDER BY starts_at DESC
			LIMIT 200
		`, *personalWSID)
		if err != nil {
			return res, err
		}
		for entRows.Next() {
			var it exportEntitlementItem
			var stAt time.Time
			var endAt *time.Time
			if err := entRows.Scan(&it.Tier, &it.Period, &it.Status, &stAt, &endAt); err != nil {
				entRows.Close()
				return res, err
			}
			it.StartsAt = stAt.UTC().Format(time.RFC3339)
			it.EndsAt = fmtTSPtr(endAt)
			billing.Entitlements = append(billing.Entitlements, it)
		}
		entRows.Close()
		if err := entRows.Err(); err != nil {
			return res, err
		}
	}

	// 构建包含与排除清单
	modules := []ExportModuleManifest{
		{Module: "profile", Filename: "profile.json", Included: true, RecordCount: 1 + len(prof.Emails), Reason: "纳入：本人账号基础资料与邮箱验证状态。"},
		{Module: "security_summary", Filename: "security_summary.json", Included: true, RecordCount: len(sec.RecentSessions) + len(sec.LinkedIdentities), Reason: "纳入：脱敏后的安全活动摘要（会话设备时间、MFA 状态、绑定方式）；排除密码散列、MFA 种子、恢复码与会话令牌。"},
		{Module: "consents", Filename: "consents.json", Included: true, RecordCount: len(consents.LegalEvents), Reason: "纳入：本人法律条款接受/同意记录与通知偏好。"},
		{Module: "personal_resources", Filename: "personal_resources.json", Included: true, RecordCount: len(personalResources), Reason: "纳入：本人个人空间资源元数据；排除团队空间资源、一次性正文 payload、访问密码散列与访客明细。"},
		{Module: "tickets", Filename: "tickets.json", Included: true, RecordCount: len(tickets), Reason: "纳入：本人提交的工单及公开回复；排除工作人员内部备注（internal=true）。"},
		{Module: "billing_summary", Filename: "billing_summary.json", Included: true, RecordCount: len(billing.Invoices) + len(billing.Refunds) + len(billing.Entitlements), Reason: "纳入：个人空间账单/退款/权益摘要；排除银行卡与支付网关敏感凭据及外部签名链接。"},
		{Module: "team_private_data", Included: false, RecordCount: 0, Reason: "排除：多成员团队空间私有数据及他人资料，涉及第三方隐私与团队隔离边界。"},
		{Module: "raw_uploaded_files", Included: false, RecordCount: 0, Reason: "排除：原始上传文件二进制内容，请通过对应空间文件管理页单独下载。"},
		{Module: "burn_text_and_secrets", Included: false, RecordCount: 0, Reason: "排除：阅后即焚一次性正文、访问密码散列、密码哈希、MFA 种子、恢复码、API 密钥与签名链接。"},
		{Module: "visitor_telemetry", Included: false, RecordCount: 0, Reason: "排除：访客点击明细与原始请求日志，避免暴露访客侧隐私信息。"},
	}

	dictionary := map[string]any{
		"encoding": "UTF-8",
		"format":   "JSON",
		"version":  "1.0",
		"fields": map[string]any{
			"profile.json": map[string]string{
				"user_id":      "账号唯一编号（UUID）",
				"display_name": "用户显示名称",
				"time_zone":    "账户时区",
				"state":        "账号状态",
				"emails":       "本人邮箱地址、验证状态、主邮箱标记及退役状态",
			},
			"security_summary.json": map[string]string{
				"mfa_enabled":       "是否已启用双重验证（不含种子与恢复码）",
				"password_set":      "是否已设置登录密码（不含散列）",
				"active_sessions":   "当前活跃会话数量",
				"recent_sessions":   "最近会话设备标签与时间摘要（不含会话令牌）",
				"linked_identities": "已绑定第三方登录平台及时间（不含 subject 明文）",
			},
			"consents.json": map[string]string{
				"legal_events":           "本人条款接受、隐私告知与可选同意历史",
				"optional_notifications": "可选通知类别开关",
			},
			"personal_resources.json": map[string]string{
				"id":      "资源唯一编号",
				"kind":    "资源类型（url/file/text/bio）",
				"title":   "资源标题",
				"state":   "发布状态",
				"review":  "审核状态",
				"address": "主短链地址元数据（不含访客明细与一次性正文）",
			},
			"tickets.json": map[string]string{
				"ticket_no":   "工单编号",
				"category":    "工单分类",
				"status":      "当前状态",
				"title":       "工单标题",
				"description": "工单正文",
				"comments":    "公开回复记录（不含内部备注）",
			},
			"billing_summary.json": map[string]string{
				"invoices":     "个人空间账单摘要（金额单位为最小货币单位）",
				"refunds":      "个人空间退款摘要",
				"entitlements": "个人空间权益周期摘要",
			},
		},
		"excluded_categories": []map[string]string{
			{"category": "他人资料与团队私有数据", "reason": "保护其他用户与团队协作空间数据隔离"},
			{"category": "工单内部备注", "reason": "内部运营协同记录不对外部用户导出"},
			{"category": "原始上传文件", "reason": "文件体积较大且受独立访问控制，请在对应空间下载"},
			{"category": "一次性正文与访问密码", "reason": "避免扩大阅后即焚与受限内容暴露面"},
			{"category": "访客明细", "reason": "保护访问短链的第三方访客隐私"},
			{"category": "密码散列 / MFA 种子 / 恢复码 / API 密钥 / 令牌 / 签名链接 / 支付敏感信息", "reason": "高危安全凭据，严禁出现在导出包中"},
		},
	}

	manifest := map[string]any{
		"export_id":      exportID.String(),
		"user_id":        userID.String(),
		"generated_at":   generatedAt.UTC().Format(time.RFC3339),
		"expires_at":     expiresAt.UTC().Format(time.RFC3339),
		"app_version":    version.Version,
		"app_stage":      version.Stage(),
		"schema_version": version.ExpectedSchema,
		"encoding":       "UTF-8",
		"modules":        modules,
	}

	cst := time.FixedZone("CST", 8*3600)
	readme := strings.Join([]string{
		"Linketic 个人数据导出说明",
		"========================",
		"",
		"导出编号：" + exportID.String(),
		"导出时间（UTC）：" + generatedAt.UTC().Format("2006-01-02 15:04:05 UTC"),
		"导出时间（北京时间）：" + generatedAt.In(cst).Format("2006-01-02 15:04:05 +08:00"),
		"下载有效期至（UTC）：" + expiresAt.UTC().Format("2006-01-02 15:04:05 UTC"),
		"系统版本：" + version.Stage(),
		"文件编码：UTF-8",
		"",
		"包内文件：",
		"- README.txt：本说明文件",
		"- dictionary.json：数据字典（字段含义与排除说明）",
		"- manifest.json：本次导出清单与各模块记录数",
		"- profile.json：本人资料与邮箱验证状态",
		"- security_summary.json：安全活动摘要（脱敏）",
		"- consents.json：授权与同意记录及通知偏好",
		"- personal_resources.json：个人空间资源元数据",
		"- tickets.json：本人提交的工单及公开回复",
		"- billing_summary.json：个人空间账单摘要",
		"",
		"安全排除说明：",
		"本导出包严禁包含他人资料、团队私有数据、工单内部备注、原始上传文件、",
		"一次性正文、访客明细、密码散列、MFA 种子、恢复码、完整密钥、令牌、",
		"签名链接及支付敏感信息。请妥善保管本文件，勿转发给他人。",
		"",
		"注：如本包未来附带 CSV 文件，将以单引号前置转义 = + - @ 等公式开头字符以防表格公式注入。",
		"",
	}, "\n")

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	var uncompressed int64

	writeEntry := func(name string, raw []byte) error {
		uncompressed += int64(len(raw))
		if uncompressed > maxBytes {
			return ErrExportSizeExceeded
		}
		fh := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: generatedAt.UTC(),
			NonUTF8:  false,
		}
		w, err := zw.CreateHeader(fh)
		if err != nil {
			return err
		}
		_, err = w.Write(raw)
		return err
	}

	writeJSONEntry := func(name string, v any) error {
		raw, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			return err
		}
		return writeEntry(name, append(raw, '\n'))
	}

	if err := writeEntry("README.txt", []byte(readme)); err != nil {
		return res, err
	}
	if err := writeJSONEntry("dictionary.json", dictionary); err != nil {
		return res, err
	}
	if err := writeJSONEntry("manifest.json", manifest); err != nil {
		return res, err
	}
	if err := writeJSONEntry("profile.json", prof); err != nil {
		return res, err
	}
	if err := writeJSONEntry("security_summary.json", sec); err != nil {
		return res, err
	}
	if err := writeJSONEntry("consents.json", consents); err != nil {
		return res, err
	}
	if err := writeJSONEntry("personal_resources.json", personalResources); err != nil {
		return res, err
	}
	if err := writeJSONEntry("tickets.json", tickets); err != nil {
		return res, err
	}
	if err := writeJSONEntry("billing_summary.json", billing); err != nil {
		return res, err
	}
	if err := zw.Close(); err != nil {
		return res, err
	}
	zipBytes := buf.Bytes()
	if int64(len(zipBytes)) > maxBytes {
		return res, ErrExportSizeExceeded
	}
	return ExportArchiveResult{
		ZIPBytes:          zipBytes,
		SHA256Hex:         crypto.SHA256Hex(zipBytes),
		SizeBytes:         int64(len(zipBytes)),
		UncompressedBytes: uncompressed,
		Modules:           modules,
	}, nil
}
