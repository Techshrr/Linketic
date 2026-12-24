package files

import (
	"errors"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// DefaultPartSize 为 S3 Multipart 默认分片大小（8 MiB，满足 AWS/MinIO >=5 MiB 规则）。
const DefaultPartSize int64 = 8 * 1024 * 1024

// HardMaxFileBytes 为平台单文件物理上限（5 GiB，防 int32 溢出 AT-038）。
const HardMaxFileBytes int64 = 5 * 1024 * 1024 * 1024

var blockedExts = map[string]bool{
	".exe": true, ".dll": true, ".bat": true, ".cmd": true, ".com": true, ".msi": true,
	".sh": true, ".bash": true, ".ps1": true, ".vbs": true, ".js": true, ".mjs": true,
	".svg": true, ".svgz": true, ".html": true, ".htm": true, ".xhtml": true, ".xml": true,
	".php": true, ".jsp": true, ".asp": true, ".aspx": true, ".swf": true, ".hta": true,
}

var blockedMIMEs = map[string]bool{
	"text/html":                     true,
	"application/xhtml+xml":         true,
	"image/svg+xml":                 true,
	"application/javascript":        true,
	"text/javascript":               true,
	"application/x-msdownload":      true,
	"application/x-executable":      true,
	"application/x-dosexec":         true,
	"application/x-sh":              true,
	"application/x-shellscript":     true,
	"application/x-msdos-program":   true,
	"application/x-httpd-php":       true,
	"application/x-shockwave-flash": true,
}

// SanitizeFilename 去除路径前缀、控制字符与危险引号，防止 Content-Disposition 头注入。
func SanitizeFilename(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("文件名不能为空")
	}
	// 统一斜杠取基名
	s = strings.ReplaceAll(s, "\\", "/")
	s = filepath.Base(s)
	var b strings.Builder
	for _, r := range s {
		if unicode.IsControl(r) || r == '"' || r == '\'' || r == '/' || r == '\\' || r == ';' {
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	if clean == "" || clean == "." || clean == ".." {
		return "", errors.New("文件名无效")
	}
	if utf8.RuneCountInString(clean) > 255 {
		clean = string([]rune(clean)[:255])
	}
	return clean, nil
}

// ValidateUploadMeta 校验上传文件名、MIME 与 int64 大小（严禁 SVG/HTML/可执行文件 AT-036/038）。
func ValidateUploadMeta(filename string, sizeBytes int64, mimeType string, planMaxFile *int64) (cleanName string, normMIME string, err error) {
	cleanName, err = SanitizeFilename(filename)
	if err != nil {
		return "", "", err
	}
	ext := strings.ToLower(filepath.Ext(cleanName))
	if blockedExts[ext] {
		return "", "", errors.New("出于安全原因，禁止上传可执行脚本、HTML 或 SVG 文件")
	}

	normMIME = strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	if normMIME == "" {
		normMIME = "application/octet-stream"
	}
	if blockedMIMEs[normMIME] {
		return "", "", errors.New("不支持或禁止上传该文件类型")
	}

	if sizeBytes <= 0 {
		return "", "", errors.New("文件大小必须大于 0 字节")
	}
	if sizeBytes > HardMaxFileBytes {
		return "", "", errors.New("文件大小超过系统单文件上限（5 GiB）")
	}
	if planMaxFile != nil && *planMaxFile > 0 && sizeBytes > *planMaxFile {
		return "", "", errors.New("文件大小超过当前套餐的单文件上限，请升级套餐后重试")
	}
	return cleanName, normMIME, nil
}

// SafeInlineMIME 判断该 MIME 是否允许浏览器内联预览（仅安全图片/PDF/纯文本，其余强制 attachment）。
func SafeInlineMIME(mimeType string) bool {
	m := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch m {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "application/pdf":
		return true
	default:
		return false
	}
}
