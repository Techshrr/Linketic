package filescan

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/domainx"
)

const clamChunkSize = 64 * 1024

// ClamAVScanner 实现标准 ClamAV clamd TCP zINSTREAM 协议客户端。
type ClamAVScanner struct {
	Addr    string
	Timeout time.Duration
	Dialer  *net.Dialer
}

// NewClamAVScanner 创建 ClamAV TCP 客户端（默认使用防 SSRF/DNS 重绑定拨号器；Docker 内网或测试需显式注入 Dialer）。
func NewClamAVScanner(addr string) (*ClamAVScanner, error) {
	a := strings.TrimSpace(addr)
	if a == "" {
		return nil, errors.New("缺少 CLAMAV_ADDR")
	}
	return &ClamAVScanner{
		Addr:    a,
		Timeout: 15 * time.Second,
		Dialer:  domainx.NewSSRFSafeDialer(15*time.Second, nil),
	}, nil
}

func (c *ClamAVScanner) Mode() string { return "clamav" }

// Scan 发送 zINSTREAM\0 + 4字节大端长度分块 + 0长度结束符，解析 OK / FOUND。
func (c *ClamAVScanner) Scan(ctx context.Context, req ScanRequest) (ScanResult, error) {
	d := c.Dialer
	if d == nil {
		d = domainx.NewSSRFSafeDialer(c.Timeout, nil)
	}
	conn, err := d.DialContext(ctx, "tcp", c.Addr)
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "连接 ClamAV 失败"}, err
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(c.Timeout))

	if _, err := conn.Write([]byte("zINSTREAM\x00")); err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "发送 ClamAV 指令失败"}, err
	}

	var lenBuf [4]byte
	var totalSent int64
	fullScan := false
	sendChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		binary.BigEndian.PutUint32(lenBuf[:], uint32(len(chunk)))
		if _, err := conn.Write(lenBuf[:]); err != nil {
			return err
		}
		if _, err := conn.Write(chunk); err != nil {
			return err
		}
		totalSent += int64(len(chunk))
		return nil
	}

	if req.OpenContent != nil {
		rc, _, err := req.OpenContent(ctx)
		if err != nil {
			return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "打开文件流进行 ClamAV 全量扫描失败"}, err
		}
		defer func() { _ = rc.Close() }()
		buf := make([]byte, clamChunkSize)
		for {
			n, rErr := rc.Read(buf)
			if n > 0 {
				if wErr := sendChunk(buf[:n]); wErr != nil {
					return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "发送全量文件字节失败", BytesScanned: totalSent}, wErr
				}
			}
			if rErr == io.EOF {
				break
			}
			if rErr != nil {
				return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "读取文件流中断", BytesScanned: totalSent}, rErr
			}
		}
		if req.SizeBytes > 0 && totalSent != req.SizeBytes {
			return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: fmt.Sprintf("全量扫描字节数不完整（已扫 %d / 期望 %d）", totalSent, req.SizeBytes), BytesScanned: totalSent}, errors.New("incomplete_scan_stream")
		}
		fullScan = true
	} else {
		data := req.SampleBytes
		for offset := 0; offset < len(data); offset += clamChunkSize {
			end := offset + clamChunkSize
			if end > len(data) {
				end = len(data)
			}
			if err := sendChunk(data[offset:end]); err != nil {
				return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "发送样本字节失败", BytesScanned: totalSent}, err
			}
		}
	}
	// 发送 0 长度结束帧
	binary.BigEndian.PutUint32(lenBuf[:], 0)
	if _, err := conn.Write(lenBuf[:]); err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "发送结束帧失败", BytesScanned: totalSent}, err
	}

	respBytes, err := io.ReadAll(io.LimitReader(conn, 4096))
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "读取 ClamAV 响应失败", BytesScanned: totalSent}, err
	}
	reply := strings.TrimSpace(strings.TrimRight(string(respBytes), "\x00"))
	upper := strings.ToUpper(reply)
	if strings.HasSuffix(upper, "FOUND") {
		return ScanResult{Verdict: VerdictRejected, Provider: "clamav", Reason: "ClamAV 检测到恶意特征：" + reply, BytesScanned: totalSent, FullScan: fullScan}, nil
	}
	if strings.HasSuffix(upper, "OK") {
		return ScanResult{Verdict: VerdictClean, Provider: "clamav", Reason: "通过 ClamAV 安全扫描", BytesScanned: totalSent, FullScan: fullScan}, nil
	}
	return ScanResult{Verdict: VerdictError, Provider: "clamav", Reason: "ClamAV 返回异常：" + reply, BytesScanned: totalSent}, fmt.Errorf("clamav unexpected reply: %s", reply)
}

// HTTPScanner 实现外部 HTTP 文件安全扫描网关客户端。
type HTTPScanner struct {
	Endpoint   string
	Token      string
	HTTPClient *http.Client
}

// NewHTTPScanner 创建外部 HTTP 文件扫描客户端。
func NewHTTPScanner(endpoint, token string, client *http.Client) (*HTTPScanner, error) {
	ep := strings.TrimSpace(endpoint)
	if ep == "" {
		return nil, errors.New("缺少 FILESCAN_HTTP_URL")
	}
	if client == nil {
		client = domainx.NewSSRFSafeHTTPClient(nil, 15*time.Second, nil)
	}
	return &HTTPScanner{
		Endpoint:   ep,
		Token:      strings.TrimSpace(token),
		HTTPClient: client,
	}, nil
}

func (h *HTTPScanner) Mode() string { return "http" }

// Scan 将文件发送至外部 HTTP 扫描服务。
// 当 req.OpenContent != nil 时，以 application/octet-stream 流式上传完整字节并附带 X-Linketic-* 元数据头，
// 客户端精确计数发送字节与计算 SHA-256；仅在服务端明确返回匹配的 bytes_scanned（及可选 sha256）且流完整读至 EOF 时才标记 FullScan=true。
func (h *HTTPScanner) Scan(ctx context.Context, req ScanRequest) (ScanResult, error) {
	if req.OpenContent != nil {
		return h.scanFullStream(ctx, req)
	}
	body, err := json.Marshal(map[string]any{
		"file_id":      req.FileID,
		"workspace_id": req.WorkspaceID,
		"filename":     req.Filename,
		"media_type":   req.MediaType,
		"size_bytes":   req.SizeBytes,
		"sha256":       req.SHA256,
		"sample_bytes": req.SampleBytes,
	})
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "序列化扫描请求失败"}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, h.Endpoint, bytes.NewReader(body))
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "构造 HTTP 扫描请求失败"}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if h.Token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+h.Token)
	}
	resp, err := h.HTTPClient.Do(httpReq)
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "HTTP 扫描服务请求失败"}, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: fmt.Sprintf("HTTP 扫描返回 %d", resp.StatusCode)},
			fmt.Errorf("http filescan status=%d", resp.StatusCode)
	}
	var out struct {
		Verdict string `json:"verdict"`
		Reason  string `json:"reason"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024)).Decode(&out); err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "解析 HTTP 扫描响应失败"}, err
	}
	switch strings.ToLower(strings.TrimSpace(out.Verdict)) {
	case "clean":
		// 仅样本模式绝不标记 FullScan=true
		return ScanResult{Verdict: VerdictClean, Provider: "http", Reason: out.Reason, FullScan: false}, nil
	case "rejected", "blocked", "infected":
		return ScanResult{Verdict: VerdictRejected, Provider: "http", Reason: out.Reason, FullScan: false}, nil
	default:
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: out.Reason, FullScan: false}, fmt.Errorf("http filescan unknown verdict=%q", out.Verdict)
	}
}

func (h *HTTPScanner) scanFullStream(ctx context.Context, req ScanRequest) (ScanResult, error) {
	rc, _, err := req.OpenContent(ctx)
	if err != nil {
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "打开文件流进行 HTTP 全量扫描失败", FullScan: false}, err
	}

	reqCtx, cancelReq := context.WithCancel(ctx)
	defer cancelReq()

	pr, pw := io.Pipe()
	var totalSent atomic.Int64
	var readErr, pipeErr error
	hasher := sha256.New()
	doneCh := make(chan struct{})

	go func() {
		defer close(doneCh)
		defer func() { _ = rc.Close() }()
		buf := make([]byte, clamChunkSize)
		for {
			n, rErr := rc.Read(buf)
			if n > 0 {
				chunk := buf[:n]
				_, _ = hasher.Write(chunk)
				written, wErr := pw.Write(chunk)
				totalSent.Add(int64(written))
				if wErr != nil {
					pipeErr = wErr
					_ = pw.CloseWithError(wErr)
					return
				}
			}
			if rErr == io.EOF {
				_ = pw.Close()
				return
			}
			if rErr != nil {
				readErr = rErr
				_ = pw.CloseWithError(rErr)
				return
			}
		}
	}()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, h.Endpoint, pr)
	if err != nil {
		cancelReq()
		_ = pr.CloseWithError(err)
		<-doneCh
		return ScanResult{Verdict: VerdictError, Provider: "http", Reason: "构造 HTTP 全量扫描请求失败", FullScan: false}, err
	}
	if req.SizeBytes > 0 {
		httpReq.ContentLength = req.SizeBytes
	}
	httpReq.Header.Set("Content-Type", "application/octet-stream")
	httpReq.Header.Set("X-Linketic-File-Id", strings.TrimSpace(req.FileID))
	httpReq.Header.Set("X-Linketic-Workspace-Id", strings.TrimSpace(req.WorkspaceID))
	httpReq.Header.Set("X-Linketic-Filename", url.QueryEscape(req.Filename))
	httpReq.Header.Set("X-Linketic-Media-Type", strings.TrimSpace(req.MediaType))
	httpReq.Header.Set("X-Linketic-Size-Bytes", strconv.FormatInt(req.SizeBytes, 10))
	httpReq.Header.Set("X-Linketic-Full-Scan", "true")
	if expSHA := strings.ToLower(strings.TrimSpace(req.SHA256)); expSHA != "" {
		httpReq.Header.Set("X-Linketic-SHA256", expSHA)
	}
	if h.Token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+h.Token)
	}

	resp, doErr := h.HTTPClient.Do(httpReq)
	if doErr != nil {
		cancelReq()
		_ = pr.CloseWithError(doErr)
		<-doneCh
		sent := totalSent.Load()
		return ScanResult{
			Verdict:      VerdictError,
			Provider:     "http",
			Reason:       "HTTP 全量扫描请求失败或流传输未完成",
			BytesScanned: sent,
			FullScan:     false,
		}, doErr
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	cancelReq()
	_ = pr.Close()
	<-doneCh

	sent := totalSent.Load()
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if resp.StatusCode != http.StatusOK {
		return ScanResult{
			Verdict:      VerdictError,
			Provider:     "http",
			Reason:       fmt.Sprintf("HTTP 扫描返回 %d", resp.StatusCode),
			BytesScanned: sent,
			FullScan:     false,
		}, fmt.Errorf("http filescan status=%d", resp.StatusCode)
	}

	var out struct {
		Verdict      string `json:"verdict"`
		Reason       string `json:"reason"`
		BytesScanned *int64 `json:"bytes_scanned"`
		SHA256       string `json:"sha256"`
	}
	if err := json.Unmarshal(respBody, &out); err != nil {
		return ScanResult{
			Verdict:      VerdictError,
			Provider:     "http",
			Reason:       "解析 HTTP 扫描响应失败",
			BytesScanned: sent,
			FullScan:     false,
		}, err
	}

	switch strings.ToLower(strings.TrimSpace(out.Verdict)) {
	case "rejected", "blocked", "infected":
		verifiedFull := readErr == nil && pipeErr == nil &&
			(req.SizeBytes <= 0 || sent == req.SizeBytes) &&
			out.BytesScanned != nil && *out.BytesScanned == sent
		reported := sent
		if out.BytesScanned != nil {
			reported = *out.BytesScanned
		}
		return ScanResult{
			Verdict:      VerdictRejected,
			Provider:     "http",
			Reason:       out.Reason,
			BytesScanned: reported,
			FullScan:     verifiedFull,
		}, nil
	case "clean":
		if readErr != nil {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       "读取待扫描文件流中断，禁止放行",
				BytesScanned: sent,
				FullScan:     false,
			}, readErr
		}
		if pipeErr != nil {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       "上传全量扫描流中断，禁止放行",
				BytesScanned: sent,
				FullScan:     false,
			}, pipeErr
		}
		if req.SizeBytes > 0 && sent != req.SizeBytes {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       fmt.Sprintf("HTTP 全量扫描发送字节不完整（已发 %d / 期望 %d）", sent, req.SizeBytes),
				BytesScanned: sent,
				FullScan:     false,
			}, errors.New("incomplete_scan_stream")
		}
		if expSHA := strings.ToLower(strings.TrimSpace(req.SHA256)); expSHA != "" && actualSHA != expSHA {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       "HTTP 全量扫描内容 SHA-256 与预期不一致",
				BytesScanned: sent,
				FullScan:     false,
			}, errors.New("scan_sha256_mismatch")
		}
		if out.BytesScanned == nil {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       "HTTP 扫描响应缺少 bytes_scanned 确认字段，禁止放行",
				BytesScanned: 0,
				FullScan:     false,
			}, errors.New("missing_bytes_scanned")
		}
		if *out.BytesScanned != sent {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       fmt.Sprintf("HTTP 扫描确认字节数不匹配（服务端 %d / 已发 %d）", *out.BytesScanned, sent),
				BytesScanned: *out.BytesScanned,
				FullScan:     false,
			}, errors.New("bytes_scanned_mismatch")
		}
		if respSHA := strings.ToLower(strings.TrimSpace(out.SHA256)); respSHA != "" && respSHA != actualSHA {
			return ScanResult{
				Verdict:      VerdictError,
				Provider:     "http",
				Reason:       "HTTP 扫描响应 SHA-256 与实发字节不匹配",
				BytesScanned: *out.BytesScanned,
				FullScan:     false,
			}, errors.New("response_sha256_mismatch")
		}
		return ScanResult{
			Verdict:      VerdictClean,
			Provider:     "http",
			Reason:       out.Reason,
			BytesScanned: sent,
			FullScan:     true,
		}, nil
	default:
		return ScanResult{
			Verdict:      VerdictError,
			Provider:     "http",
			Reason:       out.Reason,
			BytesScanned: sent,
			FullScan:     false,
		}, fmt.Errorf("http filescan unknown verdict=%q", out.Verdict)
	}
}

// NewScannerFromConfig 根据 config.Config 工厂化构造文件扫描器（production 强制拒绝 fixture）。
func NewScannerFromConfig(cfg config.Config) (Scanner, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.FilescanMode))
	switch mode {
	case "disabled":
		return nil, nil
	case "clamav":
		return NewClamAVScanner(cfg.ClamAVAddr)
	case "http":
		return NewHTTPScanner(cfg.FilescanHTTPURL, cfg.FilescanHTTPToken, nil)
	case "fixture", "":
		return NewScanner(cfg.AppEnv, mode)
	default:
		return nil, fmt.Errorf("不支持的 FILESCAN_MODE=%q", cfg.FilescanMode)
	}
}
