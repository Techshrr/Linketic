package filescan

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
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
	// SampleBytes 可选的文件头部字节（仅用于魔数/格式识别，不能代表全量扫描）。
	SampleBytes []byte
	// OpenContent 可选的全量流读取器；提供时适配器必须流式扫描完整内容。
	OpenContent func(ctx context.Context) (io.ReadCloser, int64, error)
}

// ScanResult 表示扫描器返回值。
type ScanResult struct {
	Verdict      Verdict
	Provider     string
	Reason       string
	BytesScanned int64
	FullScan     bool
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
	if matchFixtureMalware(req.SampleBytes) {
		return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "文件内容命中恶意特征签名"}, nil
	}

	var scanned int64
	fullScan := false
	if req.OpenContent != nil {
		rc, _, err := req.OpenContent(ctx)
		if err != nil {
			return ScanResult{Verdict: VerdictError, Provider: "fixture", Reason: "打开文件流进行全量扫描失败"}, err
		}
		defer func() { _ = rc.Close() }()
		buf := make([]byte, 64*1024)
		var overlap []byte
		for {
			n, rErr := rc.Read(buf)
			if n > 0 {
				scanned += int64(n)
				chunk := buf[:n]
				window := chunk
				if len(overlap) > 0 {
					window = make([]byte, 0, len(overlap)+len(chunk))
					window = append(window, overlap...)
					window = append(window, chunk...)
				}
				if matchFixtureMalware(window) {
					return ScanResult{Verdict: VerdictRejected, Provider: "fixture", Reason: "文件全量扫描命中恶意特征签名", BytesScanned: scanned, FullScan: true}, nil
				}
				if len(window) > 128 {
					overlap = append(overlap[:0], window[len(window)-128:]...)
				} else {
					overlap = append(overlap[:0], window...)
				}
			}
			if rErr == io.EOF {
				break
			}
			if rErr != nil {
				return ScanResult{Verdict: VerdictError, Provider: "fixture", Reason: "读取文件流中断", BytesScanned: scanned}, rErr
			}
		}
		if req.SizeBytes > 0 && scanned != req.SizeBytes {
			return ScanResult{Verdict: VerdictError, Provider: "fixture", Reason: fmt.Sprintf("全量扫描字节数不完整（已读 %d / 期望 %d）", scanned, req.SizeBytes), BytesScanned: scanned}, errors.New("incomplete_scan_stream")
		}
		fullScan = true
	}

	return ScanResult{Verdict: VerdictClean, Provider: "fixture", Reason: "通过本地模拟文件安全检查", BytesScanned: scanned, FullScan: fullScan}, nil
}

func matchFixtureMalware(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	upper := bytes.ToUpper(data)
	return bytes.Contains(upper, []byte("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")) ||
		bytes.Contains(upper, []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR")) ||
		bytes.Contains(upper, []byte("LINKETIC-TEST-MALWARE"))
}
