package files

import (
	"testing"
)

func TestValidateUploadMetaAndGuards(t *testing.T) {
	name, mime, err := ValidateUploadMeta("../../dir/report\"2026.pdf", 1024, "application/pdf; charset=binary", nil)
	if err != nil || name != "report2026.pdf" || mime != "application/pdf" {
		t.Fatalf("净化失败: name=%q mime=%q err=%v", name, mime, err)
	}

	// 拒绝 SVG / HTML / 可执行文件
	for _, tc := range []struct {
		fn   string
		mime string
	}{
		{"evil.svg", "image/svg+xml"},
		{"xss.html", "text/html"},
		{"run.exe", "application/x-msdownload"},
		{"script.sh", "text/plain"},
		{"spoof.png", "image/svg+xml"},
	} {
		if _, _, err := ValidateUploadMeta(tc.fn, 100, tc.mime, nil); err == nil {
			t.Fatalf("危险文件 %s (%s) 应被拒绝", tc.fn, tc.mime)
		}
	}

	// AT-038：严格 int64 检查 5 GiB+1 超限与套餐上限（不发生 int32 溢出绕过）
	overHard := int64(5*1024*1024*1024) + 1
	if _, _, err := ValidateUploadMeta("big.zip", overHard, "application/zip", nil); err == nil {
		t.Fatal("超过 5 GiB 硬上限应被拒绝")
	}
	planCap := int64(25_000_000)
	if _, _, err := ValidateUploadMeta("big.zip", 26_000_000, "application/zip", &planCap); err == nil {
		t.Fatal("超过套餐单文件上限应被拒绝")
	}
	if SafeInlineMIME("image/svg+xml") || SafeInlineMIME("text/html") || !SafeInlineMIME("image/png") {
		t.Fatal("SafeInlineMIME 判定有误")
	}
}
