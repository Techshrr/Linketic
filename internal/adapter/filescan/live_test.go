package filescan

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
	res, err := cs.Scan(context.Background(), ScanRequest{Filename: "ok.pdf", SampleBytes: []byte("%PDF-1.4 hello")})
	if err != nil || res.Verdict != VerdictClean {
		t.Fatalf("ClamAV OK 失败: res=%+v err=%v", res, err)
	}

	// ClamAV FOUND
	addrFound := startFakeClamAV(t, "stream: Eicar-Test-Signature FOUND")
	cs2, _ := NewClamAVScanner(addrFound)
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
}
