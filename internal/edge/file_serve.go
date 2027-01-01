package edge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/linketic/linketic/internal/adapter/storage"
	"github.com/linketic/linketic/internal/platform/crypto"
)

const downloadGrantDuration = 5 * time.Minute

// FilePayload 对应 resources.payload（kind='file'）。
type FilePayload struct {
	Disposition      string `json:"disposition,omitempty"` // inline | attachment
	DownloadFilename string `json:"download_filename,omitempty"`
}

// 仅允许安全位图在 inline 模式下预览；严禁 SVG/HTML/JS 内联（docs/10-files.md）。
var inlineImageAllowlist = map[string]struct{}{
	"image/jpeg": {},
	"image/png":  {},
	"image/webp": {},
	"image/gif":  {},
	"image/avif": {},
}

func parseFilePayload(raw []byte) FilePayload {
	if len(raw) == 0 {
		return FilePayload{Disposition: "attachment"}
	}
	var fp FilePayload
	if err := json.Unmarshal(raw, &fp); err != nil {
		return FilePayload{Disposition: "attachment"}
	}
	if fp.Disposition != "inline" {
		fp.Disposition = "attachment"
	}
	return fp
}

func sanitizeDownloadFilename(name string) string {
	// 去除路径、控制符、引号与 CRLF，防止 Content-Disposition 头部注入
	cleaned := filepath.Base(strings.TrimSpace(name))
	var b strings.Builder
	for _, r := range cleaned {
		if r < 0x20 || r == 0x7f || r == '"' || r == '\\' || r == '/' || r == ';' {
			continue
		}
		b.WriteRune(r)
	}
	out := strings.TrimSpace(b.String())
	if out == "" || out == "." || out == ".." {
		return "download.bin"
	}
	if len([]rune(out)) > 120 {
		out = string([]rune(out)[:120])
	}
	return out
}

func buildContentDisposition(requestedDisposition, mediaType, filename string) string {
	disp := "attachment"
	lm := strings.ToLower(strings.TrimSpace(mediaType))
	if mt, _, err := mime.ParseMediaType(lm); err == nil {
		lm = mt
	}
	if requestedDisposition == "inline" {
		if _, ok := inlineImageAllowlist[lm]; ok {
			disp = "inline"
		}
	}
	safeName := sanitizeDownloadFilename(filename)
	asciiFallback := toASCIIFilename(safeName)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disp, asciiFallback, url.PathEscape(safeName))
}

func toASCIIFilename(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "download.bin"
	}
	return out
}

func isActiveScriptContentType(mediaType string) bool {
	lm := strings.ToLower(strings.TrimSpace(mediaType))
	if mt, _, err := mime.ParseMediaType(lm); err == nil {
		lm = mt
	}
	switch lm {
	case "text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript", "application/javascript":
		return true
	}
	return false
}

// isSingleByteRangeValid 仅允许单段 Range（如 bytes=0-99 / bytes=100- / bytes=-50），拒绝多段 Range。
func isSingleByteRangeValid(rangeHdr string, totalSize int64) (valid bool, start, end int64) {
	trimmed := strings.TrimSpace(rangeHdr)
	if trimmed == "" {
		return true, 0, totalSize - 1
	}
	if strings.Contains(trimmed, ",") {
		return false, 0, 0
	}
	if !strings.HasPrefix(strings.ToLower(trimmed), "bytes=") {
		return false, 0, 0
	}
	spec := strings.TrimSpace(trimmed[6:])
	dash := strings.IndexByte(spec, '-')
	if dash < 0 {
		return false, 0, 0
	}
	left := strings.TrimSpace(spec[:dash])
	right := strings.TrimSpace(spec[dash+1:])
	if left == "" && right == "" {
		return false, 0, 0
	}
	if totalSize <= 0 {
		return false, 0, 0
	}

	if left == "" {
		// suffix range: bytes=-N
		n, err := strconv.ParseInt(right, 10, 64)
		if err != nil || n <= 0 {
			return false, 0, 0
		}
		if n > totalSize {
			n = totalSize
		}
		return true, totalSize - n, totalSize - 1
	}

	s, err := strconv.ParseInt(left, 10, 64)
	if err != nil || s < 0 || s >= totalSize {
		return false, 0, 0
	}
	if right == "" {
		return true, s, totalSize - 1
	}
	e, err := strconv.ParseInt(right, 10, 64)
	if err != nil || e < s {
		return false, 0, 0
	}
	if e >= totalSize {
		e = totalSize - 1
	}
	return true, s, e
}

func (s *Service) downloadCookieName(resourceID string) string {
	sum := sha256.Sum256([]byte("lk-dl-cookie:" + resourceID))
	suffix := hex.EncodeToString(sum[:4])
	if s.Config.AppEnv == "production" || s.Config.CookieSecure {
		return "__Host-lk_dl_" + suffix
	}
	return "lk_dl_" + suffix
}

func (s *Service) setDownloadCookie(w http.ResponseWriter, resourceID, token string, expiresAt time.Time) {
	secure := s.Config.AppEnv == "production" || s.Config.CookieSecure
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     s.downloadCookieName(resourceID),
		Value:    token,
		Path:     "/",
		Expires:  expiresAt,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) hasValidDownloadSession(ctx context.Context, r *http.Request, resourceID string, policyVersion int64) (bool, error) {
	cookie, err := r.Cookie(s.downloadCookieName(resourceID))
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return false, nil
	}
	resUUID, err := uuid.Parse(resourceID)
	if err != nil {
		return false, nil
	}
	digest := crypto.SHA256Bytes([]byte(strings.TrimSpace(cookie.Value)))
	var ok bool
	err = s.Pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM access_grants
			WHERE digest = $1
			  AND resource_id = $2
			  AND policy_version = $3
			  AND purpose = 'download'
			  AND revoked_at IS NULL
			  AND expires_at > now()
		)
	`, digest, resUUID, policyVersion).Scan(&ok)
	return ok, err
}

func setSafeFileHeaders(w http.ResponseWriter, mediaType, dispHeader string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Accept-Ranges", "bytes")
	if isActiveScriptContentType(mediaType) {
		w.Header().Set("Content-Type", "application/octet-stream")
	} else if strings.TrimSpace(mediaType) != "" {
		w.Header().Set("Content-Type", mediaType)
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	w.Header().Set("Content-Disposition", dispHeader)
}

func (s *Service) serveFileResource(w http.ResponseWriter, r *http.Request, entry RouteEntry, slug string, isBot bool) {
	// 严格门禁：必须 scan=clean 且未删除
	if entry.FileDeleted {
		s.renderStatusPage(w, r, http.StatusGone, "文件已失效", "此文件已被删除，无法下载。")
		return
	}
	switch entry.FileScan {
	case "clean":
	case "pending":
		s.renderStatusPage(w, r, http.StatusLocked, "文件正在安全检查中", "文件正在进行安全检查，请稍后再试。")
		return
	case "rejected":
		s.emitStatusEvent(r, entry, http.StatusUnavailableForLegalReasons, "blocked", isBot)
		s.renderStatusPage(w, r, http.StatusUnavailableForLegalReasons, "文件已被限制访问", "此文件因安全原因已停止分享。")
		return
	case "error":
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "文件安全检查暂未完成", "文件安全检查暂未完成，请稍后再试。")
		return
	default:
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "文件暂不可用", "此文件当前暂不可用。")
		return
	}

	// 严格限次文件：先校验是否存在 5 分钟有效下载会话（AT-039）
	if entry.MaxClicks != nil {
		if r.Method == http.MethodHead || isBot {
			s.renderStatusPage(w, r, http.StatusOK, "需要确认下载", "此文件设有下载次数上限，请在浏览器中打开并确认。")
			return
		}
		hasSession, err := s.hasValidDownloadSession(r.Context(), r, entry.ResourceID, entry.PolicyVersion)
		if err != nil {
			s.renderServiceUnavailable(w, r)
			return
		}
		if !hasSession {
			// 若已达上限，直接 410；否则展示确认页防预取
			if entry.UsedCount >= *entry.MaxClicks {
				s.emitStatusEvent(r, entry, http.StatusGone, "exhausted", isBot)
				s.renderEffectiveDenied(w, r, "exhausted")
				return
			}
			ch, err := s.signChallenge(challengeClaims{
				DomainID:      entry.DomainID,
				ResourceID:    entry.ResourceID,
				Slug:          slug,
				PolicyVersion: entry.PolicyVersion,
				Purpose:       "claim",
			})
			if err != nil {
				s.renderServiceUnavailable(w, r)
				return
			}
			s.emitStatusEvent(r, entry, http.StatusOK, "confirm_required", isBot)
			s.renderConfirmClaimPage(w, r, ch, uuid.NewString())
			return
		}
	}

	if s.Storage == nil || !s.Storage.Configured() {
		s.renderStatusPage(w, r, http.StatusServiceUnavailable, "文件存储暂不可用", "文件服务暂未就绪，请稍后再试。")
		return
	}

	filename := entry.FileFilename
	if strings.TrimSpace(entry.DownloadFilename) != "" {
		filename = entry.DownloadFilename
	}
	disp := buildContentDisposition(entry.FileDisposition, entry.FileMediaType, filename)

	// HEAD 仅返回安全元信息，不拉流不扣次
	if r.Method == http.MethodHead {
		setSafeFileHeaders(w, entry.FileMediaType, disp)
		if entry.FileSizeBytes > 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(entry.FileSizeBytes, 10))
		}
		w.WriteHeader(http.StatusOK)
		return
	}

	// 单段 Range 解析与边界校验（206 / 416）
	rawRange := strings.TrimSpace(r.Header.Get("Range"))
	forwardRange := ""
	isRange := false
	if rawRange != "" {
		ok, start, end := isSingleByteRangeValid(rawRange, entry.FileSizeBytes)
		if !ok {
			setSafeVisitorHeaders(w)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", entry.FileSizeBytes))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		forwardRange = fmt.Sprintf("bytes=%d-%d", start, end)
		isRange = true
	}

	rc, meta, err := s.Storage.GetObject(r.Context(), entry.FileBucket, entry.FileObjectKey, forwardRange)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			s.renderStatusPage(w, r, http.StatusNotFound, "文件不存在", "找不到对应的文件。")
			return
		}
		if errors.Is(err, storage.ErrRangeNotSatisfiable) {
			setSafeVisitorHeaders(w)
			if meta.ContentRange != "" {
				w.Header().Set("Content-Range", meta.ContentRange)
			} else {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", entry.FileSizeBytes))
			}
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		s.renderStatusPage(w, r, http.StatusBadGateway, "文件读取失败", "读取文件失败，请稍后再试。")
		return
	}
	defer func() { _ = rc.Close() }()

	setSafeFileHeaders(w, entry.FileMediaType, disp)
	if meta.ETag != "" {
		w.Header().Set("ETag", meta.ETag)
	}
	if isRange && meta.StatusCode == http.StatusPartialContent {
		if meta.ContentRange != "" {
			w.Header().Set("Content-Range", meta.ContentRange)
		}
		if meta.ContentLength >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(meta.ContentLength, 10))
		}
		w.WriteHeader(http.StatusPartialContent)
	} else {
		if meta.ContentLength >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(meta.ContentLength, 10))
		} else if entry.FileSizeBytes > 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(entry.FileSizeBytes, 10))
		}
		w.WriteHeader(http.StatusOK)
	}
	// 大文件流式传输前解除 HTTP Server 全局 WriteTimeout（15s）硬中断
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	copied, _ := io.Copy(w, rc)
	var servedBytes uint64
	if copied > 0 {
		servedBytes = uint64(copied)
	}
	// 限次文件的后续 Range 续传只累计字节（download_bytes），不重复计 download 次数（AT-039 / ENG-P2-11）
	evType := "download"
	if entry.MaxClicks != nil {
		if cookie, cErr := r.Cookie(s.downloadCookieName(entry.ResourceID)); cErr == nil && s.Redis != nil && strings.TrimSpace(cookie.Value) != "" {
			sessSum := sha256.Sum256([]byte(cookie.Value))
			dedupeKey := "lk:dl:counted:" + hex.EncodeToString(sessSum[:8])
			// 仅会话首个有效响应计 download，后续重试或 Range 分段均仅计 download_bytes；Redis 报错时退回 Range 判定避免首次下载误记为 download_bytes
			okFirst, nxErr := s.Redis.SetNX(r.Context(), dedupeKey, "1", downloadGrantDuration).Result()
			if nxErr == nil {
				if !okFirst {
					evType = "download_bytes"
				}
			} else if isRange && !strings.HasPrefix(forwardRange, "bytes=0-") {
				evType = "download_bytes"
			}
		} else if isRange && !strings.HasPrefix(forwardRange, "bytes=0-") {
			evType = "download_bytes"
		}
	} else if isRange && !strings.HasPrefix(forwardRange, "bytes=0-") {
		evType = "download_bytes"
	}
	respStatus := uint16(http.StatusOK)
	if isRange && meta.StatusCode == http.StatusPartialContent {
		respStatus = http.StatusPartialContent
	}
	outcome := "ok_download"
	if evType == "download_bytes" {
		outcome = "ok_download_bytes"
	}
	s.emitAnalyticsEventWithOutcome(r, entry, evType, respStatus, outcome, isBot, servedBytes, "")
}
