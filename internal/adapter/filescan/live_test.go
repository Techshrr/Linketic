package filescan

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
)

func startFakeClamAV(t *testing.T, reply string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		cmd := make([]byte, 10)
		_, _ = io.ReadFull(conn, cmd)
		var lenBuf [4]byte
		for {
			if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint32(lenBuf[:])
			if n == 0 {
				break
			}
			_, _ = io.CopyN(io.Discard, conn, int64(n))
		}
		_, _ = conn.Write([]byte(reply + "\x00"))
	}()
	return ln.Addr().String()
}

func TestClamAVAndHTTPScanners(t *testing.T) {
	// ClamAV clean
	addrClean := startFakeClamAV(t, "stream: OK")
	cs, err := NewClamAVScanner(addrClean)
	if err != nil {
		t.Fatal(err)
	}
	cs.Dialer = &net.Dialer{Timeout: 5 * time.Second}
	res, err := cs.Scan(context.Background(), ScanRequest{Filename: "ok.pdf", SampleBytes: []byte("%PDF-1.4 hello")})
	if err != nil || res.Verdict != VerdictClean {
		t.Fatalf("ClamAV OK 失败: res=%+v err=%v", res, err)
	}

	// ClamAV FOUND
	addrFound := startFakeClamAV(t, "stream: Eicar-Test-Signature FOUND")
	cs2, _ := NewClamAVScanner(addrFound)
	cs2.Dialer = &net.Dialer{Timeout: 5 * time.Second}
	res2, err := cs2.Scan(context.Background(), ScanRequest{Filename: "bad.txt", SampleBytes: bytes.Repeat([]byte("A"), 128)})
	if err != nil || res2.Verdict != VerdictRejected {
		t.Fatalf("ClamAV FOUND 失败: res=%+v err=%v", res2, err)
	}

	// HTTP scanner
	var gotBearer string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBearer = r.Header.Get("Authorization")
		_ = json.NewEncoder(w).Encode(map[string]string{"verdict": "clean", "reason": "ok"})
	}))
	defer srv.Close()

	hs, err := NewHTTPScanner(srv.URL, "secret-tok", srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	res3, err := hs.Scan(context.Background(), ScanRequest{FileID: "f1", Filename: "a.png"})
	if err != nil || res3.Verdict != VerdictClean || gotBearer != "Bearer secret-tok" {
		t.Fatalf("HTTP scanner 失败: res=%+v auth=%q err=%v", res3, gotBearer, err)
	}

	// 生产拒绝 fixture
	if _, err := NewScannerFromConfig(config.Config{AppEnv: "production", FilescanMode: "fixture"}); err == nil {
		t.Fatal("生产环境必须拒绝 fixture FILESCAN_MODE")
	}
	if _, err := NewScannerFromConfig(config.Config{AppEnv: "production", FilescanMode: ""}); err == nil {
		t.Fatal("生产环境必须拒绝空 FILESCAN_MODE")
	}
	if !strings.Contains(cs.Mode(), "clamav") {
		t.Fatalf("unexpected mode: %q", cs.Mode())
	}

	// P0-06：验证 200 KiB 文件全量流式扫描（绝非仅 64 KiB 头部样本）与 150 KiB 处恶意特征检出
	var receivedBytes int64
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		cmd := make([]byte, 10)
		_, _ = io.ReadFull(conn, cmd)
		var lenBuf [4]byte
		for {
			if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint32(lenBuf[:])
			if n == 0 {
				break
			}
			k, _ := io.CopyN(io.Discard, conn, int64(n))
			receivedBytes += k
		}
		_, _ = conn.Write([]byte("stream: OK\x00"))
	}()
	fullData := bytes.Repeat([]byte("Z"), 200*1024)
	csFull, _ := NewClamAVScanner(ln.Addr().String())
	csFull.Dialer = &net.Dialer{Timeout: 5 * time.Second}
	resFull, err := csFull.Scan(context.Background(), ScanRequest{
		Filename:    "big.bin",
		SizeBytes:   int64(len(fullData)),
		SampleBytes: fullData[:64*1024],
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(fullData)), int64(len(fullData)), nil
		},
	})
	if err != nil || resFull.Verdict != VerdictClean || !resFull.FullScan || resFull.BytesScanned != int64(len(fullData)) || receivedBytes != int64(len(fullData)) {
		t.Fatalf("ClamAV 全量流式扫描字节数不匹配: res=%+v received=%d err=%v", resFull, receivedBytes, err)
	}

	// 在 150 KiB 处埋入测试特征串（远超 64 KiB 头部样本）
	payloadMal := bytes.Repeat([]byte("B"), 200*1024)
	copy(payloadMal[150*1024:], []byte("LINKETIC-TEST-MALWARE"))
	fx, _ := NewFixtureScanner("test")
	resMal, err := fx.Scan(context.Background(), ScanRequest{
		Filename:    "clean-name.bin",
		SizeBytes:   int64(len(payloadMal)),
		SampleBytes: payloadMal[:64*1024],
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(payloadMal)), int64(len(payloadMal)), nil
		},
	})
	if err != nil || resMal.Verdict != VerdictRejected {
		t.Fatalf("全量扫描必须检出 150 KiB 处的测试恶意特征: res=%+v err=%v", resMal, err)
	}
}

type failingReader struct {
	data []byte
	pos  int
	err  error
}

func (f *failingReader) Read(p []byte) (int, error) {
	if f.pos < len(f.data) {
		n := copy(p, f.data[f.pos:])
		f.pos += n
		return n, nil
	}
	return 0, f.err
}

func TestHTTPScannerFullStreamVerification(t *testing.T) {
	data := bytes.Repeat([]byte("H"), 200*1024)
	sum := sha256.Sum256(data)
	wantSHA := hex.EncodeToString(sum[:])

	// 1. 正常全量流式扫描
	var gotCT, gotFileID, gotFilename, gotSHAHeader, gotFullHdr string
	var gotBytes int64
	srvOK := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCT = r.Header.Get("Content-Type")
		gotFileID = r.Header.Get("X-Linketic-File-Id")
		gotFilename = r.Header.Get("X-Linketic-Filename")
		gotSHAHeader = r.Header.Get("X-Linketic-SHA256")
		gotFullHdr = r.Header.Get("X-Linketic-Full-Scan")
		b, _ := io.ReadAll(r.Body)
		gotBytes = int64(len(b))
		s := sha256.Sum256(b)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"verdict":       "clean",
			"reason":        "all bytes clean",
			"bytes_scanned": gotBytes,
			"sha256":        hex.EncodeToString(s[:]),
		})
	}))
	defer srvOK.Close()

	hs, err := NewHTTPScanner(srvOK.URL, "tok-1", srvOK.Client())
	if err != nil {
		t.Fatal(err)
	}
	res, err := hs.Scan(context.Background(), ScanRequest{
		FileID:      "file-123",
		WorkspaceID: "ws-456",
		Filename:    "报告.pdf",
		MediaType:   "application/pdf",
		SizeBytes:   int64(len(data)),
		SHA256:      wantSHA,
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
		},
	})
	if err != nil || res.Verdict != VerdictClean || !res.FullScan || res.BytesScanned != int64(len(data)) {
		t.Fatalf("HTTP 全量扫描失败: res=%+v err=%v", res, err)
	}
	if gotCT != "application/octet-stream" || gotFileID != "file-123" || gotFullHdr != "true" || gotSHAHeader != wantSHA || gotBytes != int64(len(data)) || !strings.Contains(gotFilename, "%") {
		t.Fatalf("请求头或字节数不符: ct=%q fid=%q fname=%q sha=%q full=%q bytes=%d", gotCT, gotFileID, gotFilename, gotSHAHeader, gotFullHdr, gotBytes)
	}

	// 2. 流截断（Read 中途报错）-> VerdictError + FullScan=false
	resTrunc, err := hs.Scan(context.Background(), ScanRequest{
		FileID:    "file-trunc",
		Filename:  "trunc.bin",
		SizeBytes: int64(len(data)),
		SHA256:    wantSHA,
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(&failingReader{data: data[:32*1024], err: errors.New("stream truncated")}), int64(len(data)), nil
		},
	})
	if err == nil || resTrunc.Verdict != VerdictError || resTrunc.FullScan {
		t.Fatalf("流截断必须返回 VerdictError 且 FullScan=false: res=%+v err=%v", resTrunc, err)
	}

	// 3. 服务端少读（bytes_scanned < totalSent）-> VerdictError + FullScan=false
	srvShort := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.CopyN(io.Discard, r.Body, 1024)
		_, _ = io.Copy(io.Discard, r.Body)
		_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "bytes_scanned": 1024})
	}))
	defer srvShort.Close()
	hsShort, _ := NewHTTPScanner(srvShort.URL, "", srvShort.Client())
	resShort, err := hsShort.Scan(context.Background(), ScanRequest{
		FileID:    "file-short",
		Filename:  "short.bin",
		SizeBytes: int64(len(data)),
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
		},
	})
	if err == nil || resShort.Verdict != VerdictError || resShort.FullScan {
		t.Fatalf("服务端少读必须返回 VerdictError 且 FullScan=false: res=%+v err=%v", resShort, err)
	}

	// 4. 服务端缺少 bytes_scanned -> VerdictError + FullScan=false
	srvMissing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "reason": "no count"})
	}))
	defer srvMissing.Close()
	hsMissing, _ := NewHTTPScanner(srvMissing.URL, "", srvMissing.Client())
	resMissing, err := hsMissing.Scan(context.Background(), ScanRequest{
		FileID:    "file-missing",
		Filename:  "missing.bin",
		SizeBytes: int64(len(data)),
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
		},
	})
	if err == nil || resMissing.Verdict != VerdictError || resMissing.FullScan {
		t.Fatalf("缺少 bytes_scanned 必须返回 VerdictError 且 FullScan=false: res=%+v err=%v", resMissing, err)
	}

	// 5. 服务端 SHA-256 不匹配 -> VerdictError + FullScan=false
	srvBadSHA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "bytes_scanned": n, "sha256": strings.Repeat("0", 64)})
	}))
	defer srvBadSHA.Close()
	hsBadSHA, _ := NewHTTPScanner(srvBadSHA.URL, "", srvBadSHA.Client())
	resBadSHA, err := hsBadSHA.Scan(context.Background(), ScanRequest{
		FileID:    "file-badsha",
		Filename:  "badsha.bin",
		SizeBytes: int64(len(data)),
		SHA256:    wantSHA,
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
		},
	})
	if err == nil || resBadSHA.Verdict != VerdictError || resBadSHA.FullScan {
		t.Fatalf("SHA-256 不匹配必须返回 VerdictError 且 FullScan=false: res=%+v err=%v", resBadSHA, err)
	}

	// 6. 超时 -> VerdictError + FullScan=false
	srvSlow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(250 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(map[string]any{"verdict": "clean", "bytes_scanned": len(data)})
	}))
	defer srvSlow.Close()
	slowCli := srvSlow.Client()
	slowCli.Timeout = 50 * time.Millisecond
	hsSlow, _ := NewHTTPScanner(srvSlow.URL, "", slowCli)
	resSlow, err := hsSlow.Scan(context.Background(), ScanRequest{
		FileID:    "file-slow",
		Filename:  "slow.bin",
		SizeBytes: int64(len(data)),
		OpenContent: func(context.Context) (io.ReadCloser, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
		},
	})
	if err == nil || resSlow.Verdict != VerdictError || resSlow.FullScan {
		t.Fatalf("超时必须返回 VerdictError 且 FullScan=false: res=%+v err=%v", resSlow, err)
	}
}
