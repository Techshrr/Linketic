package filescan

import (
	"context"
	"testing"
)

func TestFixtureScannerProductionDenied(t *testing.T) {
	if _, err := NewFixtureScanner("production"); err == nil {
		t.Fatal("生产环境必须拒绝 NewFixtureScanner")
	}
	if _, err := NewScanner("production", "fixture"); err == nil {
		t.Fatal("生产环境必须拒绝 fixture 扫描器")
	}
	if _, err := NewScanner("production", ""); err == nil {
		t.Fatal("生产环境必须拒绝空扫描模式")
	}
}

func TestFixtureScannerDeterministicVerdicts(t *testing.T) {
	s, err := NewFixtureScanner("test")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	cases := []struct {
		name string
		req  ScanRequest
		want Verdict
	}{
		{"正常PNG", ScanRequest{Filename: "photo.png", MediaType: "image/png"}, VerdictClean},
		{"正常PDF", ScanRequest{Filename: "guide.pdf", MediaType: "application/pdf"}, VerdictClean},
		{"文件名EICAR", ScanRequest{Filename: "eicar-test.txt", MediaType: "text/plain"}, VerdictRejected},
		{"文件名malware", ScanRequest{Filename: "my-malware.bin", MediaType: "application/octet-stream"}, VerdictRejected},
		{"样本EICAR", ScanRequest{Filename: "harmless.txt", MediaType: "text/plain", SampleBytes: []byte("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*")}, VerdictRejected},
		{"SVG主动拒绝", ScanRequest{Filename: "icon.svg", MediaType: "image/svg+xml"}, VerdictRejected},
		{"HTML主动拒绝", ScanRequest{Filename: "index.html", MediaType: "text/html"}, VerdictRejected},
		{"扫描异常", ScanRequest{Filename: "scanerr-doc.pdf", MediaType: "application/pdf"}, VerdictError},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, _ := s.Scan(ctx, tc.req)
			if res.Verdict != tc.want {
				t.Fatalf("期望 %q，实际 %q (reason=%s)", tc.want, res.Verdict, res.Reason)
			}
		})
	}
}
