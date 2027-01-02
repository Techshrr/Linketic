package resources

import (
	"bytes"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/audit"
	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/outbox"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/settings"
	"github.com/linketic/linketic/internal/webhooks"
)

// MaxTextRunes / MaxTextBytes 限制文本资源正文长度（docs/11-text.md）。
const (
	MaxTextRunes = 100000
	MaxTextBytes = 400 * 1024 // 400 KiB
	MaxCSVBytes  = 5 * 1024 * 1024
	MaxCSVRows   = 1000
)

// FileReader 抽象私有 S3 读取（供 CSV 导入从已审 clean 文件读取正文）。
type FileReader interface {
	GetObjectBytes(ctx http.Request, bucket, key string) ([]byte, error)
}

// ObjectFetcher 抽象简单私有 S3 字节读取。
type ObjectFetcher func(r *http.Request, bucket, key string) ([]byte, error)

// SetM4Deps 注入文本加密器与私有对象读取器。
func (s *Service) SetM4Deps(cipher *crypto.Cipher, fetcher ObjectFetcher) {
	s.Cipher = cipher
	s.FetchObject = fetcher
}

// FileMetaInput 对应 CreateFile.file_meta。
type FileMetaInput struct {
	Disposition      string  `json:"disposition"`
	DownloadFilename *string `json:"download_filename"`
}

// TextPayloadInput 对应 CreateText.content_payload。
type TextPayloadInput struct {
	Format   string  `json:"format"`
	Content  string  `json:"content"`
	Language *string `json:"language"`
	Editable bool    `json:"editable"`
	Burn     bool    `json:"burn"`
}

// CreateResourceDispatch 统一支持 url / file / text / bio 四类 CreateResource 互斥分支。
func (s *Service) handleCreateExtended(w http.ResponseWriter, r *http.Request, rawBody []byte, resourceType string) {
	switch resourceType {
	case "file":
		s.handleCreateFile(w, r, rawBody)
	case "text":
		s.handleCreateText(w, r, rawBody)
	case "bio":
		s.handleCreateBio(w, r, rawBody)
	default:
		httpapi.WriteBadRequest(w, r, "当前阶段仅支持 url、file、text 或 bio 资源类型。", map[string]string{"resource_type": "暂不支持"})
	}
}

type createFileRequest struct {
	DomainID     string        `json:"domain_id"`
	ResourceType string        `json:"resource_type"`
	Slug         *string       `json:"slug"`
	Title        *string       `json:"title"`
	Password     *string       `json:"password"`
	ActiveFrom   *string       `json:"active_from"`
	ExpiresAt    *string       `json:"expires_at"`
	MaxClicks    *int64        `json:"max_clicks"`
	Tags         []string      `json:"tags"`
	FolderID     *string       `json:"folder_id"`
	FileID       string        `json:"file_id"`
	FileMeta     FileMetaInput `json:"file_meta"`
}

// handleCreateFile 创建文件分享资源（AT-036：强制要求同空间 files.scan='clean'）。
func (s *Service) handleCreateFile(w http.ResponseWriter, r *http.Request, rawBody []byte) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok || p.State != "active" {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if !settings.IsFlagEnabled(r.Context(), s.Pool, settings.FlagFileSharingEnabled, true) {
		httpapi.WriteForbidden(w, r, "feature_disabled", "文件分享功能已关闭", "平台当前已暂停创建文件分享资源，请稍后再试。")
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" || role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "当前无权创建文件分享资源。")
		return
	}

	var input createFileRequest
	if err := jsonx.DecodeStrictBytes(rawBody, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "创建文件分享参数无效："+err.Error(), nil)
		return
	}
	if input.FileMeta.Disposition != "inline" && input.FileMeta.Disposition != "attachment" {
		httpapi.WriteBadRequest(w, r, "file_meta.disposition 仅支持 inline 或 attachment。", nil)
		return
	}
	domID, err := uuid.Parse(strings.TrimSpace(input.DomainID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请选择有效的域名。", nil)
		return
	}
	fileID, err := uuid.Parse(strings.TrimSpace(input.FileID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "文件编号无效。", nil)
		return
	}
	chosenSlug, customSlug, err := s.resolveCreateSlug(input.Slug)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), map[string]string{"slug": err.Error()})
		return
	}
	activeFrom, expiresAt, err := parseWindow(input.ActiveFrom, input.ExpiresAt)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	var accessHash *string
	if input.Password != nil && *input.Password != "" {
		h, err := hashAccessPassword(*input.Password)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		accessHash = &h
	}
	var folderID *uuid.UUID
	if input.FolderID != nil && strings.TrimSpace(*input.FolderID) != "" {
		fid, err := uuid.Parse(strings.TrimSpace(*input.FolderID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "文件夹编号无效。", nil)
			return
		}
		okFolder, fErr := s.verifyFolderInWorkspace(r.Context(), wid, fid)
		if fErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if !okFolder {
			httpapi.WriteBadRequest(w, r, "所选文件夹不存在或不属于当前工作空间。", map[string]string{"folder_id": "文件夹无效"})
			return
		}
		folderID = &fid
	}
	if input.MaxClicks != nil && *input.MaxClicks < 1 {
		httpapi.WriteBadRequest(w, r, "最大访问次数必须大于等于 1。", map[string]string{"max_clicks": "需 >= 1"})
		return
	}

	title := ""
	if input.Title != nil {
		title = strings.TrimSpace(*input.Title)
		if utf8.RuneCountInString(title) > 160 {
			httpapi.WriteBadRequest(w, r, "标题长度不能超过 160 个字符。", map[string]string{"title": "长度超限"})
			return
		}
	}
	payloadMap := map[string]any{"disposition": input.FileMeta.Disposition}
	if input.FileMeta.DownloadFilename != nil && strings.TrimSpace(*input.FileMeta.DownloadFilename) != "" {
		payloadMap["download_filename"] = strings.TrimSpace(*input.FileMeta.DownloadFilename)
	}
	payloadBytes, _ := json.Marshal(payloadMap)

	errFileNotReady := errors.New("file_not_ready")
	errFileNotFound := errors.New("file_not_found")
	errSlugTaken := errors.New("slug_taken")
	errDomainDenied := errors.New("domain_denied")
	var detail DetailDTO
	maxAttempts := 1
	if !customSlug {
		maxAttempts = 5
	}

	for attempt := 0; attempt < maxAttempts; attempt++ {
		if !customSlug {
			gen, err := GenerateRandomSlug()
			if err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			chosenSlug = gen
		}
		resID := id.NewV7()
		txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
			if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Domains: []uuid.UUID{domID}}); err != nil {
				return err
			}
			var domWS *uuid.UUID
			var domHost, domReg, domState, domPurpose string
			if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, hostname, region, state, purpose FROM domains WHERE id = $1`, domID).Scan(&domWS, &domHost, &domReg, &domState, &domPurpose); err != nil {
				return errDomainDenied
			}
			if domState != "active" || domReg != region || domPurpose == "bio" || (domWS != nil && *domWS != wid) {
				return errDomainDenied
			}

			// 严格校验文件归属同空间且 scan='clean'（AT-036）
			var scanState, fname string
			err := pgtx.QueryRow(r.Context(), `
				SELECT scan, filename FROM files
				WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
			`, fileID, wid).Scan(&scanState, &fname)
			if err != nil {
				return errFileNotFound
			}
			if scanState != "clean" {
				return errFileNotReady
			}
			if title == "" {
				title = fname
			}

			// AT-058：原子校验并消耗本月 creations 额度（含 80%/100% 提醒）
			periodKey := time.Now().UTC().Format("2006-01")
			if err := ensureAndLockCreationBucket(r.Context(), pgtx, wid, periodKey); err != nil {
				return err
			}
			if err := s.reserveOrConsumeCreationQuota(r.Context(), pgtx, wid, resID, periodKey, true); err != nil {
				return err
			}

			var createdAt, updatedAt time.Time
			if err := pgtx.QueryRow(r.Context(), `
				INSERT INTO resources (
					id, workspace_id, created_by, kind, title, file_id, payload, access_hash, folder_id,
					active_from, expires_at, max_clicks, state, review, version, policy_version
				) VALUES ($1,$2,$3,'file',$4,$5,$6,$7,$8,$9,$10,$11,'active','approved',1,1)
				RETURNING created_at, updated_at
			`, resID, wid, p.UserID, title, fileID, payloadBytes, accessHash, folderID, activeFrom, expiresAt, input.MaxClicks).Scan(&createdAt, &updatedAt); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
				VALUES ($1,$2,$3,$4,$5,'primary')
			`, id.NewV7(), wid, resID, domID, chosenSlug); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errSlugTaken
				}
				return err
			}
			if len(input.Tags) > 0 {
				if err := s.syncResourceTags(r.Context(), pgtx, wid, resID, input.Tags); err != nil {
					return err
				}
			}
			_, _ = pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, 1, 'upsert') ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, resID)
			_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "resource.file_created", ObjectKind: "resource", ObjectID: &resID,
				RequestID: logx.RequestIDFromContext(r.Context()),
				Facts:     map[string]any{"file_id": fileID.String(), "slug": chosenSlug},
			})
			if err := s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(resID), map[string]any{
				"event":         webhooks.EventResourceCreated,
				"workspace_id":  wid.String(),
				"resource_id":   resID.String(),
				"resource_type": "file",
				"file_id":       fileID.String(),
				"status":        "active",
				"review":        "approved",
				"version":       1,
				"slug":          chosenSlug,
				"occurred_at":   createdAt.UTC().Format(time.RFC3339),
			}); err != nil {
				return err
			}

			fidStr := fileID.String()
			_ = fidStr
			detail = DetailDTO{
				ResourceDTO: ResourceDTO{
					ID: resID.String(), WorkspaceID: wid.String(), ResourceType: "file", Title: title,
					DomainID: domID.String(), Slug: chosenSlug, ShortURL: s.buildShortURL(domHost, chosenSlug),
					Status: "active", Review: "approved", Version: 1, HasPassword: accessHash != nil,
					CreatedAt: createdAt.UTC().Format(time.RFC3339), UpdatedAt: updatedAt.UTC().Format(time.RFC3339),
					Tags: emptyIfNil(input.Tags), EffectiveStatus: "active",
				},
			}
			if accessHash != nil {
				detail.EffectiveStatus = "password_required"
			}
			return nil
		})
		if txErr == nil {
			if s.Redis != nil {
				_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, detail.ID).Err()
			}
			w.Header().Set("ETag", `"1"`)
			httpx.WriteJSON(w, http.StatusCreated, detail)
			return
		}
		if errors.Is(txErr, errSlugTaken) {
			if customSlug {
				httpapi.WriteConflict(w, r, "slug_taken", "短码已被占用", "请更换其他别名后重试。")
				return
			}
			continue
		}
		if errors.Is(txErr, errQuotaExceeded) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "本月创建额度已满", "当前工作空间本月创建配额已用尽，请升级套餐或下月再试。")
			return
		}
		if errors.Is(txErr, errFileNotFound) {
			httpapi.WriteNotFound(w, r)
			return
		}
		if errors.Is(txErr, errFileNotReady) {
			httpapi.WriteConflict(w, r, "file_not_clean", "文件尚未通过安全扫描", "仅已通过安全扫描（clean）的本空间文件允许创建公开分享。")
			return
		}
		if errors.Is(txErr, errDomainDenied) {
			httpapi.WriteBadRequest(w, r, "所选域名不可用或与资源类型不匹配。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpapi.WriteConflict(w, r, "slug_taken", "生成短码冲突", "请重试或指定自定义别名。")
}

type createTextRequest struct {
	DomainID       string           `json:"domain_id"`
	ResourceType   string           `json:"resource_type"`
	Slug           *string          `json:"slug"`
	Title          *string          `json:"title"`
	Password       *string          `json:"password"`
	ActiveFrom     *string          `json:"active_from"`
	ExpiresAt      *string          `json:"expires_at"`
	MaxClicks      *int64           `json:"max_clicks"`
	Tags           []string         `json:"tags"`
	FolderID       *string          `json:"folder_id"`
	ContentPayload TextPayloadInput `json:"content_payload"`
}

// handleCreateText 创建加密文本/代码/JSON/阅后即焚分享（AT-041/042）。
func (s *Service) handleCreateText(w http.ResponseWriter, r *http.Request, rawBody []byte) {
	p, ok := httpapi.AuthPrincipalFromContext(r.Context())
	if !ok || p.State != "active" {
		httpapi.WriteUnauthorized(w, r, "")
		return
	}
	if s.Cipher == nil {
		httpapi.WriteInternal(w, r)
		return
	}
	wid, err := uuid.Parse(chi.URLParam(r, "wid"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if wsState != "active" || role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "当前无权创建文本分享。")
		return
	}

	var input createTextRequest
	if err := jsonx.DecodeStrictBytes(rawBody, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "创建文本分享参数无效："+err.Error(), nil)
		return
	}
	tp := input.ContentPayload
	switch tp.Format {
	case "plain", "markdown", "code", "json":
	default:
		httpapi.WriteBadRequest(w, r, "文本格式仅支持 plain、markdown、code 或 json。", nil)
		return
	}
	if len(tp.Content) == 0 || utf8.RuneCountInString(tp.Content) > MaxTextRunes || len(tp.Content) > MaxTextBytes {
		httpapi.WriteBadRequest(w, r, "文本正文不能为空，且不超过 100,000 字符或 400 KiB。", map[string]string{"content_payload.content": "长度超出限制"})
		return
	}
	// JSON 严格语法校验（AT-042）
	if tp.Format == "json" && !json.Valid([]byte(tp.Content)) {
		httpapi.WriteBadRequest(w, r, "JSON 语法无效，请修正后重试（不会覆盖你的原稿）。", map[string]string{"content_payload.content": "JSON 语法错误"})
		return
	}

	// AT-041：burn=true 强制 editable=false 且 max_clicks=1
	if tp.Burn {
		if tp.Editable {
			httpapi.WriteBadRequest(w, r, "阅后即焚文本不允许开启可编辑。", map[string]string{"content_payload.editable": "阅后即焚必须关闭可编辑"})
			return
		}
		if input.MaxClicks != nil && *input.MaxClicks != 1 {
			httpapi.WriteBadRequest(w, r, "阅后即焚文本的最大访问次数必须为 1。", map[string]string{"max_clicks": "阅后即焚必须为 1"})
			return
		}
		one := int64(1)
		input.MaxClicks = &one
	}

	domID, err := uuid.Parse(strings.TrimSpace(input.DomainID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请选择有效的域名。", nil)
		return
	}
	chosenSlug, customSlug, err := s.resolveCreateSlug(input.Slug)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	activeFrom, expiresAt, err := parseWindow(input.ActiveFrom, input.ExpiresAt)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	var accessHash *string
	if input.Password != nil && *input.Password != "" {
		h, err := hashAccessPassword(*input.Password)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		accessHash = &h
	}
	var folderID *uuid.UUID
	if input.FolderID != nil && strings.TrimSpace(*input.FolderID) != "" {
		fid, err := uuid.Parse(strings.TrimSpace(*input.FolderID))
		if err != nil {
			httpapi.WriteBadRequest(w, r, "文件夹编号无效。", nil)
			return
		}
		okFolder, fErr := s.verifyFolderInWorkspace(r.Context(), wid, fid)
		if fErr != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		if !okFolder {
			httpapi.WriteBadRequest(w, r, "所选文件夹不存在或不属于当前工作空间。", map[string]string{"folder_id": "文件夹无效"})
			return
		}
		folderID = &fid
	}
	if input.MaxClicks != nil && *input.MaxClicks < 1 {
		httpapi.WriteBadRequest(w, r, "最大访问次数必须大于等于 1。", map[string]string{"max_clicks": "需 >= 1"})
		return
	}
	title := ""
	if input.Title != nil {
		title = strings.TrimSpace(*input.Title)
		if utf8.RuneCountInString(title) > 160 {
			httpapi.WriteBadRequest(w, r, "标题长度不能超过 160 个字符。", map[string]string{"title": "长度超限"})
			return
		}
	}

	errSlugTaken := errors.New("slug_taken")
	errDomainDenied := errors.New("domain_denied")
	var detail DetailDTO
	maxAttempts := 1
	if !customSlug {
		maxAttempts = 5
	}

	for attempt := 0; attempt < maxAttempts; attempt++ {
		if !customSlug {
			gen, err := GenerateRandomSlug()
			if err != nil {
				httpapi.WriteInternal(w, r)
				return
			}
			chosenSlug = gen
		}
		resID := id.NewV7()
		// AAD 统一约定："text:" + workspace_id + ":" + resource_id（已在 #88 与 @edge-worker 对齐）
		aad := []byte("text:" + wid.String() + ":" + resID.String())
		sealed, err := s.Cipher.Encrypt([]byte(tp.Content), aad)
		if err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		lang := ""
		if tp.Language != nil {
			lang = strings.TrimSpace(*tp.Language)
		}
		encPayload, _ := json.Marshal(map[string]any{
			"format":     tp.Format,
			"language":   lang,
			"editable":   tp.Editable,
			"burn":       tp.Burn,
			"consumed":   false,
			"cipher_b64": base64.StdEncoding.EncodeToString(sealed),
		})

		txErr := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
			if err := tx.Acquire(r.Context(), pgtx, tx.LockSet{Workspaces: []uuid.UUID{wid}, Domains: []uuid.UUID{domID}}); err != nil {
				return err
			}
			var domWS *uuid.UUID
			var domHost, domReg, domState, domPurpose string
			if err := pgtx.QueryRow(r.Context(), `SELECT workspace_id, hostname, region, state, purpose FROM domains WHERE id = $1`, domID).Scan(&domWS, &domHost, &domReg, &domState, &domPurpose); err != nil {
				return errDomainDenied
			}
			if domState != "active" || domReg != region || domPurpose != "short" || (domWS != nil && *domWS != wid) {
				return errDomainDenied
			}

			// AT-058：原子校验并消耗本月 creations 额度（含 80%/100% 提醒）
			periodKey := time.Now().UTC().Format("2006-01")
			if err := ensureAndLockCreationBucket(r.Context(), pgtx, wid, periodKey); err != nil {
				return err
			}
			if err := s.reserveOrConsumeCreationQuota(r.Context(), pgtx, wid, resID, periodKey, true); err != nil {
				return err
			}

			var createdAt, updatedAt time.Time
			if err := pgtx.QueryRow(r.Context(), `
				INSERT INTO resources (
					id, workspace_id, created_by, kind, title, payload, access_hash, folder_id,
					active_from, expires_at, max_clicks, burn, state, review, version, policy_version
				) VALUES ($1,$2,$3,'text',$4,$5,$6,$7,$8,$9,$10,$11,'active','approved',1,1)
				RETURNING created_at, updated_at
			`, resID, wid, p.UserID, title, encPayload, accessHash, folderID, activeFrom, expiresAt, input.MaxClicks, tp.Burn).Scan(&createdAt, &updatedAt); err != nil {
				return err
			}
			if _, err := pgtx.Exec(r.Context(), `
				INSERT INTO addresses (id, workspace_id, resource_id, domain_id, slug, status)
				VALUES ($1,$2,$3,$4,$5,'primary')
			`, id.NewV7(), wid, resID, domID, chosenSlug); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return errSlugTaken
				}
				return err
			}
			if len(input.Tags) > 0 {
				if err := s.syncResourceTags(r.Context(), pgtx, wid, resID, input.Tags); err != nil {
					return err
				}
			}
			// AT-041：阅后即焚绝不留含原文的 revisions 快照！
			if !tp.Burn {
				_ = saveRevision(r.Context(), pgtx, resID, 1, p.UserID, "approved", title, nil, json.RawMessage(`{}`))
			}
			_, _ = pgtx.Exec(r.Context(), `
				INSERT INTO edge_changes (entity, entity_id, version, effect)
				VALUES ('resource', $1, 1, 'upsert') ON CONFLICT (entity, entity_id, version) DO NOTHING
			`, resID)
			_, _ = audit.Record(r.Context(), pgtx, audit.Entry{
				WorkspaceID: &wid, ActorKind: "user", ActorID: &p.UserID,
				Event: "resource.text_created", ObjectKind: "resource", ObjectID: &resID,
				RequestID: logx.RequestIDFromContext(r.Context()),
				Facts:     map[string]any{"format": tp.Format, "burn": tp.Burn},
			})
			if err := s.emitResourceWebhook(r.Context(), pgtx, wid, webhooks.EventResourceCreated, webhooks.ResourceCreatedKey(resID), map[string]any{
				"event":         webhooks.EventResourceCreated,
				"workspace_id":  wid.String(),
				"resource_id":   resID.String(),
				"resource_type": "text",
				"status":        "active",
				"review":        "approved",
				"version":       1,
				"slug":          chosenSlug,
				"occurred_at":   createdAt.UTC().Format(time.RFC3339),
			}); err != nil {
				return err
			}

			eff := "active"
			if accessHash != nil {
				eff = "password_required"
			}
			detail = DetailDTO{
				ResourceDTO: ResourceDTO{
					ID: resID.String(), WorkspaceID: wid.String(), ResourceType: "text", Title: title,
					DomainID: domID.String(), Slug: chosenSlug, ShortURL: s.buildShortURL(domHost, chosenSlug),
					Status: "active", Review: "approved", Version: 1, HasPassword: accessHash != nil,
					CreatedAt: createdAt.UTC().Format(time.RFC3339), UpdatedAt: updatedAt.UTC().Format(time.RFC3339),
					Tags: emptyIfNil(input.Tags), EffectiveStatus: eff,
				},
				MaxClicks: input.MaxClicks,
			}
			return nil
		})
		if txErr == nil {
			if s.Redis != nil {
				_ = s.Redis.Publish(r.Context(), EdgeWakeupChannel, detail.ID).Err()
			}
			w.Header().Set("ETag", `"1"`)
			httpx.WriteJSON(w, http.StatusCreated, detail)
			return
		}
		if errors.Is(txErr, errSlugTaken) {
			if customSlug {
				httpapi.WriteConflict(w, r, "slug_taken", "短码已被占用", "请更换其他别名后重试。")
				return
			}
			continue
		}
		if errors.Is(txErr, errQuotaExceeded) {
			httpapi.WriteConflict(w, r, "quota_exceeded", "本月创建额度已满", "当前工作空间本月创建配额已用尽，请升级套餐或下月再试。")
			return
		}
		if errors.Is(txErr, errDomainDenied) {
			httpapi.WriteBadRequest(w, r, "所选域名不可用或与资源类型不匹配。", nil)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	httpapi.WriteConflict(w, r, "slug_taken", "生成短码冲突", "请重试或指定自定义别名。")
}

// --- CSV 批量导入（严格对齐 ImportCsvInput { file_id, dry_run } AT-040） ---

// ImportCSVInput 对应 contracts/openapi.yaml ImportCsvInput。
type ImportCSVInput struct {
	FileID string `json:"file_id"`
	DryRun bool   `json:"dry_run"`
}

// CSVRowItem 为预检与投递给 worker 的标准化 CSV 行。
type CSVRowItem struct {
	RowNum    int      `json:"row_num"`
	TargetURL string   `json:"target_url"`
	Title     string   `json:"title"`
	Slug      string   `json:"slug"`
	DomainID  string   `json:"domain_id"`
	Tags      []string `json:"tags"`
	ExpiresAt string   `json:"expires_at,omitempty"`
}

// CSVRowError 描述预检失败行。
type CSVRowError struct {
	Row    int    `json:"row"`
	Reason string `json:"reason"`
}

// ParseAndValidateCSV 解析 UTF-8 CSV（允许 BOM、≤5 MB、≤1000 行），供单测与 HandleImportCSV 共用。
func ParseAndValidateCSV(data []byte, defaultDomainID string, blockedHosts []string) ([]CSVRowItem, []CSVRowError, error) {
	if len(data) > MaxCSVBytes {
		return nil, nil, errors.New("CSV 文件超过 5 MB 上限")
	}
	// 允许 UTF-8 BOM
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	if !utf8.Valid(data) {
		return nil, nil, errors.New("CSV 文件必须使用 UTF-8 编码")
	}
	r := csv.NewReader(bytes.NewReader(data))
	r.FieldsPerRecord = -1
	header, err := r.Read()
	if err != nil {
		return nil, nil, errors.New("无法读取 CSV 表头")
	}
	colIdx := make(map[string]int, len(header))
	for i, h := range header {
		colIdx[strings.ToLower(strings.TrimSpace(h))] = i
	}
	if _, ok := colIdx["target_url"]; !ok {
		return nil, nil, errors.New("CSV 缺少必需列 target_url")
	}

	valid := make([]CSVRowItem, 0)
	rowErrs := make([]CSVRowError, 0)
	rowNum := 1
	for {
		rec, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		rowNum++
		if err != nil {
			rowErrs = append(rowErrs, CSVRowError{Row: rowNum, Reason: "CSV 行格式错误"})
			continue
		}
		if rowNum-1 > MaxCSVRows {
			return nil, nil, fmt.Errorf("CSV 数据行超过 %d 条上限", MaxCSVRows)
		}
		getCol := func(name string) string {
			idx, ok := colIdx[name]
			if !ok || idx >= len(rec) {
				return ""
			}
			return strings.TrimSpace(rec[idx])
		}
		rawTarget := getCol("target_url")
		normTarget, err := ValidateTargetURL(rawTarget, blockedHosts)
		if err != nil {
			rowErrs = append(rowErrs, CSVRowError{Row: rowNum, Reason: err.Error()})
			continue
		}
		slug := ""
		if rawSlug := getCol("slug"); rawSlug != "" {
			ns, err := NormalizeAndValidateSlug(rawSlug)
			if err != nil {
				rowErrs = append(rowErrs, CSVRowError{Row: rowNum, Reason: err.Error()})
				continue
			}
			slug = ns
		}
		domID := defaultDomainID
		if rawDom := getCol("domain_id"); rawDom != "" {
			if _, err := uuid.Parse(rawDom); err != nil {
				rowErrs = append(rowErrs, CSVRowError{Row: rowNum, Reason: "domain_id 格式无效"})
				continue
			}
			domID = rawDom
		}
		var tags []string
		if rawTags := getCol("tags"); rawTags != "" {
			for _, t := range strings.Split(rawTags, "|") {
				t = strings.TrimSpace(t)
				if t != "" {
					tags = append(tags, t)
				}
			}
		}
		expiresAt := getCol("expires_at")
		if expiresAt != "" {
			if _, err := time.Parse(time.RFC3339, expiresAt); err != nil {
				rowErrs = append(rowErrs, CSVRowError{Row: rowNum, Reason: "expires_at 需为 RFC 3339 UTC"})
				continue
			}
		}
		valid = append(valid, CSVRowItem{
			RowNum:    rowNum,
			TargetURL: normTarget,
			Title:     getCol("title"),
			Slug:      slug,
			DomainID:  domID,
			Tags:      tags,
			ExpiresAt: expiresAt,
		})
	}
	return valid, rowErrs, nil
}

// EscapeCSVFormula 防止导出的 CSV 在表格软件中被当作公式执行（AT-040）。
func EscapeCSVFormula(val string) string {
	if val == "" {
		return ""
	}
	switch val[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + val
	default:
		return val
	}
}

// HandleImportCSV 处理 POST /api/v1/workspaces/{wid}/resources/import。
func (s *Service) HandleImportCSV(w http.ResponseWriter, r *http.Request) {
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
	role, region, wsState, _, err := s.lookupMembership(r.Context(), wid, p.UserID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if role == "viewer" {
		httpapi.WriteForbidden(w, r, "forbidden", "权限不足", "只读成员无权批量导入。")
		return
	}
	if wsState != "active" {
		httpapi.WriteForbidden(w, r, "workspace_unavailable", "空间当前不可写入", "工作空间已暂停或关闭。")
		return
	}
	if s.FetchObject == nil {
		httpx.WriteProblem(w, r, http.StatusServiceUnavailable, "storage_unavailable", "存储服务暂不可用", "当前未配置对象存储读取服务。", nil)
		return
	}

	var input ImportCSVInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "导入参数无效。", nil)
		return
	}
	fileID, err := uuid.Parse(strings.TrimSpace(input.FileID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "文件编号无效。", nil)
		return
	}

	var bucket, objectKey, scanState string
	var sizeBytes int64
	if err := s.Pool.QueryRow(r.Context(), `
		SELECT bucket, object_key, scan, size_bytes FROM files
		WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
	`, fileID, wid).Scan(&bucket, &objectKey, &scanState, &sizeBytes); err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	if scanState != "clean" {
		httpapi.WriteConflict(w, r, "file_not_clean", "CSV 文件尚未通过安全扫描", "请等待安全扫描完成后再执行导入。")
		return
	}
	if sizeBytes > MaxCSVBytes {
		httpapi.WritePayloadTooLarge(w, r, "CSV 文件超过 5 MB 上限。")
		return
	}
	csvBytes, err := s.FetchObject(r, bucket, objectKey)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}

	var defaultDomID uuid.UUID
	_ = s.Pool.QueryRow(r.Context(), `
		SELECT id FROM domains
		WHERE region = $1 AND purpose = 'short' AND state = 'active' AND (workspace_id IS NULL OR workspace_id = $2)
		ORDER BY (workspace_id IS NULL) DESC LIMIT 1
	`, region, wid).Scan(&defaultDomID)

	validRows, rowErrs, err := ParseAndValidateCSV(csvBytes, defaultDomID.String(), s.BlockedHosts)
	if err != nil {
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}

	// 计算可用额度
	periodKey := time.Now().UTC().Format("2006-01")
	var limitsBytes []byte
	_ = s.Pool.QueryRow(r.Context(), `SELECT p.limits FROM workspaces w JOIN plan_versions p ON p.id = w.plan_id WHERE w.id = $1`, wid).Scan(&limitsBytes)
	var limits struct {
		Creations *int64 `json:"creations"`
	}
	_ = json.Unmarshal(limitsBytes, &limits)
	var used, reserved int64
	_ = s.Pool.QueryRow(r.Context(), `SELECT used, reserved FROM usage_buckets WHERE workspace_id=$1 AND metric='creations' AND period_key=$2`, wid, periodKey).Scan(&used, &reserved)
	var remaining int64 = -1
	if limits.Creations != nil {
		remaining = *limits.Creations - used - reserved
		if remaining < 0 {
			remaining = 0
		}
	}

	if input.DryRun {
		// 严格对齐 Job 响应，将预检结果摘要序列化于 result_url/或直接扩展错误说明；按 openapi.yaml 仅允许 Job 字段
		summaryJSON, _ := json.Marshal(map[string]any{
			"dry_run":    true,
			"valid_rows": len(validRows),
			"error_rows": len(rowErrs),
			"remaining":  remaining,
			"errors":     rowErrs,
		})
		jobID := id.NewV7()
		_, _ = s.Pool.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress, result_key)
			VALUES ($1,$2,$3,'csv.import.dry_run','succeeded',100,$4)
		`, jobID, wid, p.UserID, string(summaryJSON))
		httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
			"id":       jobID.String(),
			"kind":     "csv.import.dry_run",
			"state":    "succeeded",
			"progress": 100,
			"result":   json.RawMessage(summaryJSON),
		})
		return
	}

	if len(validRows) == 0 {
		httpapi.WriteBadRequest(w, r, "CSV 中没有可导入的合法行，请先修正预检错误。", nil)
		return
	}

	jobID := id.NewV7()
	reqID := logx.RequestIDFromContext(r.Context())
	if reqID == "" {
		reqID = id.NewV7().String()
	}
	err = tx.WithTx(r.Context(), s.Pool, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `
			INSERT INTO jobs (id, workspace_id, user_id, kind, state, progress)
			VALUES ($1,$2,$3,'csv.import','queued',0)
		`, jobID, wid, p.UserID); err != nil {
			return err
		}
		_, err := outbox.Enqueue(r.Context(), pgtx, outbox.Event{
			WorkspaceID: &wid,
			Topic:       "csv.import",
			BusinessKey: "csv_import:" + jobID.String(),
			Payload: map[string]any{
				"job_id":       jobID.String(),
				"workspace_id": wid.String(),
				"actor_id":     p.UserID.String(),
				"domain_id":    defaultDomID.String(),
				"period_key":   periodKey,
				"request_id":   reqID,
				"rows":         validRows,
			},
		})
		return err
	})
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{
		"id":       jobID.String(),
		"kind":     "csv.import",
		"state":    "queued",
		"progress": 0,
	})
}

func (s *Service) resolveCreateSlug(raw *string) (slug string, custom bool, err error) {
	if raw != nil && strings.TrimSpace(*raw) != "" {
		norm, err := NormalizeAndValidateSlug(*raw)
		if err != nil {
			return "", true, err
		}
		return norm, true, nil
	}
	return "", false, nil
}

func parseWindow(rawFrom, rawExp *string) (from, exp *time.Time, err error) {
	if rawFrom != nil && strings.TrimSpace(*rawFrom) != "" {
		t, e := time.Parse(time.RFC3339, strings.TrimSpace(*rawFrom))
		if e != nil {
			return nil, nil, errors.New("生效时间格式无效，请使用 RFC 3339 UTC")
		}
		tu := t.UTC()
		from = &tu
	}
	if rawExp != nil && strings.TrimSpace(*rawExp) != "" {
		t, e := time.Parse(time.RFC3339, strings.TrimSpace(*rawExp))
		if e != nil {
			return nil, nil, errors.New("过期时间格式无效，请使用 RFC 3339 UTC")
		}
		tu := t.UTC()
		exp = &tu
	}
	if from != nil && exp != nil && !from.Before(*exp) {
		return nil, nil, errors.New("生效时间必须早于过期时间")
	}
	return from, exp, nil
}

func emptyIfNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
