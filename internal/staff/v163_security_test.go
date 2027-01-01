package staff

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func buildV163TestTarGz(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for name, body := range entries {
		if err := tw.WriteHeader(&tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(body)),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestUpgradePackageDotDotAndServerSHA256(t *testing.T) {
	dir := t.TempDir()
	// 1. 合法包含 ".." 的普通文件名应允许；真实 "../" 路径段必须拒绝
	okTar := buildV163TestTarGz(t, map[string]string{
		"manifest.json":    `{"version":"1.6.3","target_schema_version":15}`,
		"docs/foo..bar.md": "hello",
	})
	okPath := filepath.Join(dir, "ok.tar.gz")
	if err := os.WriteFile(okPath, okTar, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(okTar)
	wantSHA := hex.EncodeToString(sum[:])
	gotSHA, manifest, err := verifyUploadedStagedPackage(okPath)
	if err != nil {
		t.Fatalf("合法文件名 foo..bar.md 不应被误拦: %v", err)
	}
	if gotSHA != wantSHA || manifest.Version != "1.6.3" {
		t.Fatalf("服务端重算摘要或清单不符: sha=%s want=%s ver=%s", gotSHA, wantSHA, manifest.Version)
	}

	evilTar := buildV163TestTarGz(t, map[string]string{
		"manifest.json": `{"version":"1.6.3"}`,
		"a/../b/evil":   "boom",
	})
	evilPath := filepath.Join(dir, "evil.tar.gz")
	if err := os.WriteFile(evilPath, evilTar, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := verifyUploadedStagedPackage(evilPath); err == nil {
		t.Fatal("真实 .. 路径段穿越必须被拒绝")
	}
}

func TestUpgradeHTTPClientSSRFBlocked(t *testing.T) {
	c := newUpgradeHTTPClient(nil, 2*time.Second, "", nil)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://127.0.0.1:80/test", nil)
	if _, err := c.Do(req); err == nil {
		t.Fatal("升级 HTTP client 必须通过 Dialer.Control 拦截 127.0.0.1")
	}
}

func TestSecurityHelpersV163(t *testing.T) {
	// 双人复核原动作类别判定
	if !isSuspendModerationAction("suspend") || !isSuspendModerationAction("reject") || isSuspendModerationAction("assign") {
		t.Fatal("isSuspendModerationAction 仅允许 suspend/reject")
	}
	// HandleActJob 状态机白名单
	if !isAllowedJobTransition("failed", "retry") || !isAllowedJobTransition("canceled", "retry") || isAllowedJobTransition("succeeded", "retry") {
		t.Fatal("retry 状态机白名单异常")
	}
	if !isAllowedJobTransition("queued", "cancel") || !isAllowedJobTransition("running", "cancel") || isAllowedJobTransition("succeeded", "cancel") {
		t.Fatal("cancel 状态机白名单异常")
	}
	// RBAC 精确邮箱查询判定
	if !isExactEmailQuery("alice@mybrand.cn") || isExactEmailQuery("alice%") || isExactEmailQuery("alice") {
		t.Fatal("isExactEmailQuery 判定异常")
	}
	// 账单前缀正则与 settings 对齐：拒绝 . 和 /
	if _, err := normalizeBillingConfig(billingConfigDTO{InvoicePrefixFormat: "INV/2026-"}); err == nil {
		t.Fatal("normalizeBillingConfig 应拒绝 /")
	}
	if _, err := normalizeBillingConfig(billingConfigDTO{InvoicePrefixFormat: "INV.2026-"}); err == nil {
		t.Fatal("normalizeBillingConfig 应拒绝 .")
	}
}
