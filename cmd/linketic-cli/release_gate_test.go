package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/linketic/linketic/internal/platform/version"
)

func makeFakeDockerRoot(t *testing.T, root string, withProdSignoff bool) {
	t.Helper()
	mustWrite := func(rel, content string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, b := range []string{"core-api", "worker", "edge-router", "analytics-worker", "linketic-cli"} {
		mustWrite("bin/"+b, "stub-bin")
	}
	schemaVer := version.ExpectedSchema
	for i := 1; i <= schemaVer; i++ {
		mustWrite(fmt.Sprintf("db/postgres/%03d_m.sql", i), "-- +goose Up\nSELECT 1;\n")
	}
	mustWrite("db/clickhouse/001_analytics.sql", "CREATE TABLE analytics_events (x UInt8) ENGINE=Memory;")
	mustWrite("db/clickhouse/002_analytics_status_geo.sql", "ALTER TABLE analytics_events ADD COLUMN http_status UInt16;")
	mustWrite("product/mail/catalog.json", "{}")
	mustWrite("product/mail/layout.html", "<html></html>")
	mustWrite("product/mail/layout.txt", "mail")
	if withProdSignoff {
		mustWrite("product/plans.json", `[{"tier":"free","published_at":"2026-12-27T00:00:00Z","approved":true}]`)
		mustWrite("static-src/web/logo-master.svg", `<svg xmlns="http://www.w3.org/2000/svg"></svg>`)
	} else {
		mustWrite("product/plans.json", `[{"tier":"free"}]`)
	}
	legalContent := "正式条款正文"
	if !withProdSignoff {
		legalContent = "草案 {{company_name}}"
	}
	for _, doc := range []string{"abuse", "aup", "billing", "cookies", "dpa", "privacy", "retention", "sla", "terms"} {
		mustWrite("product/legal/"+doc+".md", legalContent)
	}
	for _, app := range []string{"web", "dashboard", "admin"} {
		mustWrite("static-src/"+app+"/index.html", "<html></html>")
	}
	manifest, _ := json.Marshal(map[string]any{
		"version":               version.Version,
		"stage":                 version.Stage(),
		"commit":                "abc1234",
		"built_at":              "2026-12-30T00:00:00Z",
		"expected_schema":       schemaVer,
		"target_schema_version": schemaVer,
		"deploy_mode":           "docker",
		"platform":              "linux/amd64",
		"components":            []string{"core-api", "worker", "edge-router", "analytics-worker", "linketic-cli"},
	})
	mustWrite("manifest.json", string(manifest))
}

func captureRunStreams(t *testing.T, args []string) (int, string, string) {
	t.Helper()
	origStdout := os.Stdout
	origStderr := os.Stderr
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = outW
	os.Stderr = errW

	var outBytes, errBytes []byte
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		outBytes, _ = io.ReadAll(outR)
	}()
	go func() {
		defer wg.Done()
		errBytes, _ = io.ReadAll(errR)
	}()

	code := run(args)

	_ = outW.Close()
	_ = errW.Close()
	os.Stdout = origStdout
	os.Stderr = origStderr

	wg.Wait()
	_ = outR.Close()
	_ = errR.Close()
	return code, string(outBytes), string(errBytes)
}

func TestReleaseGateDockerModeAndAutoDetect(t *testing.T) {
	root := t.TempDir()
	makeFakeDockerRoot(t, root, false)

	// 1. 显式 --deploy-mode docker，缺失原生脚本应通过且 stdout 保持纯 JSON
	code, stdout, stderr := captureRunStreams(t, []string{"release-gate", "--root", root, "--deploy-mode", "docker", "--mode", "installable", "--json"})
	if code != 0 {
		t.Fatalf("docker 模式 installable 应通过，实际 code=%d stderr=%s stdout=%s", code, stderr, stdout)
	}
	if strings.TrimSpace(stderr) != "" {
		t.Fatalf("通过时 stderr 应为空，实际=%q", stderr)
	}
	var report map[string]any
	if err := json.Unmarshal([]byte(stdout), &report); err != nil {
		t.Fatalf("stdout 必须为纯合法 JSON: %v\nstdout=%s", err, stdout)
	}
	if report["passed"] != true || report["deploy_mode"] != "docker" {
		t.Fatalf("报告字段异常: passed=%v deploy_mode=%v", report["passed"], report["deploy_mode"])
	}

	// 2. 省略 --deploy-mode 时自动从 manifest.json 识别 docker
	codeAuto, stdoutAuto, stderrAuto := captureRunStreams(t, []string{"release-gate", "--root", root, "--mode", "installable", "--json"})
	if codeAuto != 0 || stderrAuto != "" {
		t.Fatalf("自动识别 docker 模式应通过，实际 code=%d stderr=%s", codeAuto, stderrAuto)
	}
	var autoReport map[string]any
	if err := json.Unmarshal([]byte(stdoutAuto), &autoReport); err != nil {
		t.Fatalf("自动识别模式 stdout 必须为纯 JSON: %v", err)
	}
	if autoReport["deploy_mode"] != "docker" {
		t.Fatalf("应从 manifest.json 自动识别为 docker，实际=%v", autoReport["deploy_mode"])
	}

	// 3. 强行指定 --deploy-mode native 时必须阻断缺失原生脚本与 static/*
	codeNative, stdoutNative, stderrNative := captureRunStreams(t, []string{"release-gate", "--root", root, "--deploy-mode", "native", "--mode", "installable", "--json"})
	if codeNative != 1 {
		t.Fatalf("native 模式下缺少原生脚本必须返回 1，实际=%d", codeNative)
	}
	var nativeReport struct {
		Passed      bool       `json:"passed"`
		DeployMode  string     `json:"deploy_mode"`
		Installable gateColumn `json:"installable"`
	}
	if err := json.Unmarshal([]byte(stdoutNative), &nativeReport); err != nil {
		t.Fatalf("阻断时 --json stdout 仍必须为纯合法 JSON，无尾部错误行污染: %v\nstdout=%s", err, stdoutNative)
	}
	if nativeReport.Passed || nativeReport.DeployMode != "native" {
		t.Fatalf("native 阻断结果异常: %+v", nativeReport)
	}
	if !strings.Contains(stderrNative, "未通过所选发布门禁") {
		t.Fatalf("阻断错误提示必须写入 stderr，实际=%q", stderrNative)
	}
	codes := map[string]bool{}
	for _, b := range nativeReport.Installable.Blockers {
		codes[b.Code] = true
	}
	for _, want := range []string{"MISSING_INSTALL_SH", "MISSING_LINKETICCTL", "MISSING_UPGRADE_SH", "MISSING_NATIVE_TEMPLATES", "MISSING_STATIC_WEB"} {
		if !codes[want] {
			t.Errorf("native 模式缺少预期阻断项 %s，实际=%v", want, codes)
		}
	}
}

func TestReleaseGateDockerMissingAssetsBlockedWithPureJSON(t *testing.T) {
	root := t.TempDir()
	makeFakeDockerRoot(t, root, false)
	for _, rel := range []string{"manifest.json", "product/plans.json", "static-src/web/index.html"} {
		if err := os.Remove(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Fatal(err)
		}
	}

	code, stdout, stderr := captureRunStreams(t, []string{"release-gate", "--root", root, "--deploy-mode", "docker", "--mode", "installable", "--json"})
	if code != 1 {
		t.Fatalf("缺少 Docker 关键资产必须返回 1，实际=%d", code)
	}
	if !strings.Contains(stderr, "未通过所选发布门禁") {
		t.Fatalf("stderr 应包含阻断摘要，实际=%q", stderr)
	}
	var report struct {
		Passed      bool       `json:"passed"`
		Installable gateColumn `json:"installable"`
	}
	if err := json.Unmarshal([]byte(stdout), &report); err != nil {
		t.Fatalf("stdout 必须为纯合法 JSON: %v\nstdout=%s", err, stdout)
	}
	if report.Passed {
		t.Fatal("缺少资产时 passed 必须为 false")
	}
	got := map[string]bool{}
	for _, b := range report.Installable.Blockers {
		got[b.Code] = true
	}
	for _, want := range []string{"MISSING_MANIFEST", "MISSING_PRODUCT_ASSET", "MISSING_STATIC_WEB"} {
		if !got[want] {
			t.Errorf("缺少预期阻断项 %s，实际=%v", want, got)
		}
	}
}

func TestReleaseGateDockerProductionLogoAndInvalidDeployMode(t *testing.T) {
	root := t.TempDir()
	makeFakeDockerRoot(t, root, true)
	encKey := base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	prodEnv := filepath.Join(root, "prod.env")
	if err := os.WriteFile(prodEnv, []byte(strings.Join([]string{
		"APP_ENV=production",
		"POSTGRES_DSN=postgres://u:p@db.internal:5432/lk_prod",
		"REDIS_URL=redis://redis.internal:6379/0",
		"SESSION_SECRET=prod-s3ss10n-k3y-9876543210-zyxwvutsrq",
		"FIELD_ENCRYPTION_KEY=" + encKey,
		"ANALYTICS_DAILY_KEY=prod-4n4lyt1cs-k3y-9876543210-zyxwvuts",
		"COOKIE_SECURE=true",
		"AUTH_MODE=oidc",
		"THREAT_MODE=web_risk",
		"BILLING_MODE=stripe",
		"DOMAIN_MODE=cloudflare",
		"MAIL_MODE=ses",
		"FILESCAN_MODE=clamav",
		"WEB_ORIGIN=https://www.real-brand.example",
		"APP_ORIGIN=https://app.real-brand.example",
		"STAFF_ORIGIN=https://ops.real-brand.example",
		"SHORT_HOST=s.real-brand.example",
		"FILE_HOST=f.real-brand.example",
		"SAAS_TARGET=cname.real-brand.example",
		"PRODUCTION_APPROVED=true",
	}, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := cmdReleaseGate([]string{"--root", root, "--env-file", prodEnv, "--deploy-mode", "docker", "--mode", "all", "--effective-version", version.Version}); err != nil {
		t.Fatalf("合法 Docker 生产布局 --mode all 应通过，实际=%v", err)
	}
	if err := cmdReleaseGate([]string{"--root", root, "--deploy-mode", "k8s", "--mode", "installable"}); err == nil {
		t.Fatal("非法 --deploy-mode 必须报错")
	}
}
