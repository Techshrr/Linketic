package filescan

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
)

// Verdict 表示文件安全扫描判定结果。
type Verdict string

const (
	VerdictClean    Verdict = "clean"
	VerdictRejected Verdict = "rejected"
	VerdictError    Verdict = "error"
)

// ScanRequest 描述一次物理文件扫描输入。
type ScanRequest struct {
	FileID      string
	WorkspaceID string
	Filename    string
	MediaType   string
	SizeBytes   int64
	SHA256      string
	// SampleBytes 可选的文件头部/样本字节（用于特征匹配；大文件不要求全量读入内存）。
	SampleBytes []byte
}

// ScanResult 表示扫描器返回值。
type ScanResult struct {
	Verdict  Verdict
	Provider string
	Reason   string
}

// Scanner 抽象独立文件安全扫描适配器。
type Scanner interface {
	Mode() string
	Scan(ctx context.Context, req ScanRequest) (ScanResult, error)
}

// NewScanner 按环境与模式创建扫描器；生产环境强制拒绝 fixture / mock 等测试适配器（AT-004）。
func NewScanner(appEnv, mode string) (Scanner, error) {
	lowerEnv := strings.ToLower(strings.TrimSpace(appEnv))
	lowerMode := strings.ToLower(strings.TrimSpace(mode))
	if lowerEnv == "production" {
		if lowerMode == "" || lowerMode == "fixture" || lowerMode == "mock" || lowerMode == "fake" || lowerMode == "local_fixture" {
			return nil, fmt.Errorf("生产环境禁止启用 %q 文件扫描适配器", mode)
		}
		return nil, fmt.Errorf("文件扫描适配器模式 %q 尚未接入真实供应商凭证", mode)
	}
	if lowerMode == "" || lowerMode == "fixture" {
		return NewFixtureScanner(appEnv)
	}
	return nil, fmt.Errorf("不支持的文件扫描适配器模式 %q", mode)
}

// FixtureScanner 为仅限 development/test 使用的确定性文件扫描模拟器：
// - 文件名或样本含 "eicar" / "virus" / "malware" -> rejected
// - 文件名含 "scanerr" -> error
// - 危险主动网页/可执行扩展名（.exe/.sh/.bat/.html/.htm/.svg）-> rejected
// - 其余合法文件 -> clean
type FixtureScanner struct{}

// NewFixtureScanner 创建本地模拟文件扫描器；生产环境拒绝启用（AT-004）。
func NewFixtureScanner(appEnv string) (*FixtureScanner, error) {
	if strings.ToLower(strings.TrimSpace(appEnv)) == "production" {
		return nil, errors.New("生产环境禁止启用 fixture 文件扫描适配器")
	}
	return &FixtureScanner{}, nil
}

func (f *FixtureScanner) Mode() string { return "fixture" }

// Scan 按确定性规则执行本地模拟文件安全扫描。
func (f *FixtureScanner) Scan(ctx context.Context, req ScanRequest) (ScanResult, error) {
	select {
	case <-ctx.Done():
		return ScanResult{Verdict: VerdictError, Provider: "fixture", Reason: "扫描请求已取消"}, ctx.Err()
	default:
	}

	lowerName := strings.ToLower(strings.TrimSpace(req.Filename))
	lowerMime := strings.ToLower(strings.TrimSpace(req.MediaType))

	// 模拟扫描服务异常
	if strings.Contains(lowerName, "scanerr") {
		return ScanResult{Verdict: VerdictError, Provider: "fixture", Reason: "模拟文件扫描引擎异常"}, errors.New("fixture_scan_error")
	}

	// 拒主动网页与可执行类型（纵深防御）
	for _, ext := range []string{".exe", ".dll", ".bat", ".cmd", ".ps1", ".sh", ".svg", ".html", ".htm", ".js"} {
		if strings.HasSuffix(lowerName, ext) {
			return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "不允许分发可执行或主动脚本文件类型"}, nil
		}
	}
	if lowerMime == "text/html" || lowerMime == "image/svg+xml" || lowerMime == "application/javascript" {
		return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "不支持主动网页或脚本 MIME 类型"}, nil
	}

	// 确定性恶意关键词
	for _, kw := range []string{"eicar", "virus", "malware"} {
		if strings.Contains(lowerName, kw) {
			return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "命中本地模拟恶意文件特征"}, nil
		}
	}

	// 检查样本字节特征（如 EICAR 测试字符串）
	if len(req.SampleBytes) > 0 {
		upper := bytes.ToUpper(req.SampleBytes)
		if bytes.Contains(upper, []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")) ||
			bytes.Contains(upper, []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR")) ||
			bytes.Contains(upper, []byte("LINKETIC-TEST-MALWARE")) {
			return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "文件内容命中恶意特征签名"}, nil
		}
	}

	return ScanResult{Verdict: VerdictClean, Provider: "fixture", Reason: "通过本地模拟文件安全检查"}, nil
}
