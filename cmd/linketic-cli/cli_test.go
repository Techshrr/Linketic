package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/linketic/linketic/internal/platform/version"
)

func TestRedactSensitiveAndParseDSNMeta(t *testing.T) {
	rawErr := "dial failed postgres://lk_app:SYNTH_SECRET_98765@127.0.0.1:5432/linketic_prod?sslmode=disable password=MY_PASS_XYZ token=TOK_ABC"
	redacted := redactSensitive(rawErr)
	for _, secret := range []string{"SYNTH_SECRET_98765", "MY_PASS_XYZ", "TOK_ABC"} {
		if strings.Contains(redacted, secret) {
			t.Fatalf("脱敏失败，残留敏感标记 %s: %s", secret, redacted)
		}
	}
	meta, err := parseDSNMeta("postgres://lk_mig:SYNTH_PASS@db.internal:5433/linketic_prod?sslmode=require")
	if err != nil {
		t.Fatalf("parseDSNMeta 失败: %v", err)
	}
	if meta.Host != "db.internal" || meta.Port != "5433" || meta.User != "lk_mig" || meta.Database != "linketic_prod" {
		t.Fatalf("DSN 解析字段错误: %+v", meta)
	}
	kvMeta, err := parseDSNMeta("host=10.0.0.5 port=5432 user=lk_app password=NEVER_RETURN dbname=lk_db")
	if err != nil {
		t.Fatalf("KV DSN 解析失败: %v", err)
	}
	if kvMeta.Host != "10.0.0.5" || kvMeta.User != "lk_app" || kvMeta.Database != "lk_db" {
		t.Fatalf("KV DSN 解析错误: %+v", kvMeta)
	}
}

func TestExtractGooseUpSQL(t *testing.T) {
	src := `-- +goose Up
CREATE TABLE foo (id int);
-- +goose StatementBegin
DO $$ BEGIN PERFORM 1; END $$;
-- +goose StatementEnd
-- +goose Down
DROP TABLE foo;
`
	got := extractGooseUpSQL(src)
	if !strings.Contains(got, "CREATE TABLE foo") || !strings.Contains(got, "DO $$") {
		t.Fatalf("Up SQL 缺失: %s", got)
	}
	if strings.Contains(got, "DROP TABLE foo") || strings.Contains(got, "StatementBegin") || strings.Contains(got, "StatementEnd") {
		t.Fatalf("未正确剔除 Down 或 Goose 注释: %s", got)
	}
}

func TestRenderSiteTwoDomainSwitchesZeroResiduals(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	dashDir := filepath.Join(dir, "dashboard")
	adminDir := filepath.Join(dir, "admin")
	legalDir := filepath.Join(webDir, "legal")
	for _, d := range []string{webDir, dashDir, adminDir, legalDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	write := func(rel, content string) {
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("web/index.html", `<!doctype html><html lang="zh-CN" data-api-origin="http://127.0.0.1:18080"><head>
<link rel="canonical" href="https://www.linketic.com/" />
<meta property="og:url" content="https://www.linketic.com/" />
<meta property="og:image" content="https://www.linketic.com/og-card.png" />
<script type="application/ld+json">{"url":"https://www.linketic.com/"}</script>
</head><body><a href="http://127.0.0.1:5173/login">登录</a><a href="https://s.gojet.test/demo">示例</a></body></html>`)
	write("web/legal/terms.html", `<!doctype html><html lang="zh-CN"><head><link rel="canonical" href="https://www.linketic.test/legal/terms" /></head><body><a href="https://app.linketic.test/register">注册</a></body></html>`)
	write("web/robots.txt", "User-agent: *\nSitemap: https://www.linketic.com/sitemap.xml\n")
	write("web/sitemap.xml", "<urlset><url><loc>https://www.linketic.com/</loc></url></urlset>\n")
	write("web/llms.txt", "官方地址：https://www.linketic.com\n")
	write("dashboard/index.html", `<!doctype html><html lang="zh-CN"><head><title>控制台</title></head><body><a href="http://localhost:4321">官网</a></body></html>`)
	write("admin/index.html", `<!doctype html><html lang="zh-CN"><head><title>后台</title></head><body></body></html>`)

	// 拒绝未带 --allow-test-hosts 的 .test 域名
	if err := cmdRenderSite([]string{
		"--static-dir", dir,
		"--web-origin", "https://www.bad.test",
		"--app-origin", "https://app.bad.test",
		"--staff-origin", "https://admin.bad.test",
		"--short-host", "s.bad.test",
	}); err == nil {
		t.Fatal("未传 --allow-test-hosts 时必须拒绝 .test 域名")
	}

	// 第一次切换：域名套 A
	if err := cmdRenderSite([]string{
		"--static-dir", dir,
		"--web-origin", "https://www.alpha-links.example",
		"--app-origin", "https://app.alpha-links.example",
		"--staff-origin", "https://ops.alpha-links.example",
		"--short-host", "s.alpha-go.example",
		"--file-host", "f.alpha-dl.example",
		"--saas-target", "edge.alpha-go.example",
		"--brand-name", "AlphaLinks",
	}); err != nil {
		t.Fatalf("第一次 render-site (Alpha) 失败: %v", err)
	}

	// 验证 runtime-config.js 无敏感信息且脚本标签只注入一次
	for _, app := range []string{"web", "dashboard", "admin"} {
		rcBytes, err := os.ReadFile(filepath.Join(dir, app, "runtime-config.js"))
		if err != nil {
			t.Fatalf("缺少 %s/runtime-config.js: %v", app, err)
		}
		rc := string(rcBytes)
		if !strings.Contains(rc, "https://www.alpha-links.example") || !strings.Contains(rc, "s.alpha-go.example") {
			t.Fatalf("%s/runtime-config.js 缺少 Alpha 域名: %s", app, rc)
		}
		if strings.Contains(rc, "POSTGRES") || strings.Contains(rc, "SECRET") || strings.Contains(rc, "PASSWORD") {
			t.Fatalf("runtime-config.js 严禁包含密钥字段: %s", rc)
		}
	}

	// 第二次切换：域名套 B（必须完整替换 Alpha，零残留！）
	if err := cmdRenderSite([]string{
		"--static-dir", dir,
		"--web-origin", "https://www.beta-share.example",
		"--app-origin", "https://console.beta-share.example",
		"--staff-origin", "https://staff.beta-share.example",
		"--short-host", "go.beta-s.example",
		"--file-host", "dl.beta-f.example",
		"--saas-target", "cname.beta-edge.example",
		"--brand-name", "BetaShare",
	}); err != nil {
		t.Fatalf("第二次 render-site (Beta) 失败: %v", err)
	}

	checkFiles := []string{"web/index.html", "web/legal/terms.html", "web/robots.txt", "web/sitemap.xml", "web/llms.txt", "dashboard/index.html", "admin/index.html"}
	for _, rel := range checkFiles {
		b, err := os.ReadFile(filepath.Join(dir, rel))
		if err != nil {
			t.Fatal(err)
		}
		txt := string(b)
		for _, forbidden := range []string{"alpha-links.example", "alpha-go.example", "localhost", "127.0.0.1", "gojet.test", "linketic.test", "www.linketic.com"} {
			if strings.Contains(txt, forbidden) {
				t.Errorf("%s 残留旧域名或本地地址 %q:\n%s", rel, forbidden, txt)
			}
		}
		if strings.HasSuffix(rel, ".html") {
			if cnt := strings.Count(txt, "/runtime-config.js"); cnt != 1 {
				t.Errorf("%s 中 /runtime-config.js 注入次数应为 1，实际=%d", rel, cnt)
			}
		}
	}

	// 单独 --check 也必须通过
	if err := cmdRenderSite([]string{
		"--static-dir", dir,
		"--check",
		"--web-origin", "https://www.beta-share.example",
		"--app-origin", "https://console.beta-share.example",
		"--staff-origin", "https://staff.beta-share.example",
		"--short-host", "go.beta-s.example",
		"--file-host", "dl.beta-f.example",
		"--saas-target", "cname.beta-edge.example",
	}); err != nil {
		t.Fatalf("render-site --check 失败: %v", err)
	}
}

func TestRenderSiteOfficialLinketicDomainPasses(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{"web", "dashboard", "admin", "bak-v113/web"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(rel, content string) {
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("web/index.html", `<!doctype html><html lang="zh-CN"><head><link rel="canonical" href="https://www.linketic.com/" /></head><body><a href="https://app.linketic.com/login">登录</a><a href="https://s.linketic.com/abc">短链</a><a href="https://f.linketic.com/file">文件</a></body></html>`)
	write("dashboard/index.html", `<!doctype html><html lang="zh-CN"><head><title>控制台</title></head><body><a href="https://www.linketic.com">官网</a></body></html>`)
	write("admin/index.html", `<!doctype html><html lang="zh-CN"><head><title>后台</title></head><body><a href="https://admin.linketic.com">后台</a></body></html>`)
	bakOrig := `<!doctype html><html><body>http://127.0.0.1:4321 www.linketic.test</body></html>`
	write("bak-v113/web/index.html", bakOrig)

	args := []string{
		"--static-dir", dir,
		"--web-origin", "https://www.linketic.com",
		"--app-origin", "https://app.linketic.com",
		"--staff-origin", "https://admin.linketic.com",
		"--short-host", "s.linketic.com",
		"--file-host", "f.linketic.com",
		"--saas-target", "s3.linketic.com",
	}
	if err := cmdRenderSite(args); err != nil {
		t.Fatalf("正式域名 *.linketic.com 执行 render-site 必须成功，实际失败: %v", err)
	}
	if err := cmdRenderSite(append([]string{"--check"}, args...)); err != nil {
		t.Fatalf("正式域名 *.linketic.com 执行 render-site --check 必须成功，实际失败: %v", err)
	}
	for _, app := range []string{"web", "dashboard", "admin"} {
		rc, err := os.ReadFile(filepath.Join(dir, app, "runtime-config.js"))
		if err != nil {
			t.Fatalf("缺少 %s/runtime-config.js: %v", app, err)
		}
		txt := string(rc)
		for _, want := range []string{"https://www.linketic.com", "https://app.linketic.com", "https://admin.linketic.com", "s.linketic.com", "f.linketic.com", "s3.linketic.com"} {
			if !strings.Contains(txt, want) {
				t.Errorf("%s/runtime-config.js 缺少 %q: %s", app, want, txt)
			}
		}
	}
	bakAfter, err := os.ReadFile(filepath.Join(dir, "bak-v113/web/index.html"))
	if err != nil || string(bakAfter) != bakOrig {
		t.Fatalf("render-site 不得修改或扫描 bak-* 备份目录")
	}
}

func makeFakePackage(t *testing.T, root string, withProdSignoff bool) {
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
	if schemaVer < 8 {
		schemaVer = 8
	}
	for i := 1; i <= schemaVer; i++ {
		name := fmt.Sprintf("db/postgres/%03d_m.sql", i)
		mustWrite(name, "-- +goose Up\nSELECT 1;\n")
	}
	mustWrite("db/clickhouse/001_analytics.sql", "CREATE TABLE analytics_events (x UInt8) ENGINE=Memory;")
	mustWrite("db/clickhouse/002_analytics_status_geo.sql", "ALTER TABLE analytics_events ADD COLUMN http_status UInt16;")
	mustWrite("product/mail/catalog.json", "{}")
	mustWrite("product/mail/layout.html", "<html></html>")
	mustWrite("product/mail/layout.txt", "mail")
	if withProdSignoff {
		mustWrite("product/plans.json", `[{"tier":"free","published_at":"2026-12-27T00:00:00Z","approved":true}]`)
		mustWrite("product/ui/logo-master.svg", `<svg xmlns="http://www.w3.org/2000/svg"></svg>`)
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
		mustWrite("static/"+app+"/index.html", "<html></html>")
	}
	mustWrite("ops/install.sh", "#!/usr/bin/env bash\n")
	mustWrite("ops/linketicctl", "#!/usr/bin/env bash\n")
	mustWrite("ops/upgrade/linketic-upgrade.sh", "#!/usr/bin/env bash\n")
	mustWrite("README-站长必读.txt", "说明")
	manifest, _ := json.Marshal(map[string]any{
		"version":               version.Version,
		"target_schema_version": schemaVer,
		"commit":                "abc1234",
		"components":            []string{"core-api"},
	})
	mustWrite("manifest.json", string(manifest))
}

func TestReleaseGateThreeColumnsAndMissingAssetFails(t *testing.T) {
	// 1. 空目录必须失败（绝不跳过缺失资产）
	emptyDir := t.TempDir()
	colEmpty := checkInstallable(emptyDir, "")
	if colEmpty.Passed || len(colEmpty.Blockers) < 5 {
		t.Fatalf("空目录必须阻断「工程可安装」，实际 passed=%v blockers=%d", colEmpty.Passed, len(colEmpty.Blockers))
	}

	// 2. 完整未签审包：installable 通过，production 阻断
	pkgDir := t.TempDir()
	makeFakePackage(t, pkgDir, false)
	envFile := filepath.Join(pkgDir, "staging.env")
	encKey := base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	_ = os.WriteFile(envFile, []byte(strings.Join([]string{
		"APP_ENV=staging",
		"POSTGRES_DSN=postgres://u:p@127.0.0.1:5432/lk_staging",
		"REDIS_URL=redis://127.0.0.1:6379/0",
		"SESSION_SECRET=staging-session-secret-0123456789abcdef",
		"FIELD_ENCRYPTION_KEY=" + encKey,
		"ANALYTICS_DAILY_KEY=staging-analytics-key-0123456789abcdef",
		"WEB_ORIGIN=https://www.stg.example",
		"APP_ORIGIN=https://app.stg.example",
		"STAFF_ORIGIN=https://ops.stg.example",
		"SHORT_HOST=s.stg.example",
		"ALLOW_REAL_EMAIL=true",
	}, "\n")+"\n"), 0o600)

	if err := cmdReleaseGate([]string{"--root", pkgDir, "--env-file", envFile, "--mode", "installable"}); err != nil {
		t.Fatalf("完整包 --mode installable 应通过，实际=%v", err)
	}
	if err := cmdReleaseGate([]string{"--root", pkgDir, "--env-file", envFile, "--mode", "staging"}); err != nil {
		t.Fatalf("测试服完整配置 --mode staging 应通过，实际=%v", err)
	}
	if err := cmdReleaseGate([]string{"--root", pkgDir, "--env-file", envFile, "--mode", "production"}); err == nil {
		t.Fatal("未签审包 + staging 环境 --mode production 必须失败")
	}

	// 3. 完整签审 + 合法 production 配置 + 批准标志：三栏全过
	prodDir := t.TempDir()
	makeFakePackage(t, prodDir, true)
	prodEnv := filepath.Join(prodDir, "prod.env")
	_ = os.WriteFile(prodEnv, []byte(strings.Join([]string{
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
	}, "\n")+"\n"), 0o600)
	if err := cmdReleaseGate([]string{"--root", prodDir, "--env-file", prodEnv, "--mode", "all", "--effective-version", version.Version}); err != nil {
		t.Fatalf("合法签审生产配置 --mode all 应通过，实际=%v", err)
	}
}

func TestVersionStageAndEmailHelpers(t *testing.T) {
	orig := version.Version
	t.Cleanup(func() { version.Version = orig })
	version.Version = "1.1.4"
	if got := version.Stage(); got != "V1.1.4" {
		t.Fatalf("version.Stage() 错误: %s", got)
	}
	version.Version = "9.8.7"
	if got := version.Stage(); got != "V9.8.7" {
		t.Fatalf("version.Stage() 动态版本错误: %s", got)
	}
	if masked := maskEmail("owner@example.com"); masked != "o***r@example.com" {
		t.Fatalf("maskEmail 错误: %s", masked)
	}
	if err := cmdAdminRecover([]string{"--email", "owner@example.com"}); err == nil {
		t.Fatal("admin recover 缺少 --reason 必须报错")
	}
}

func TestP2_8_AdminInitInteractiveAndCompatibility(t *testing.T) {
	origStdin := adminStdin
	origStderr := adminStderr
	origInteractive := isInteractiveStdin
	origHidden := hiddenPasswordReader
	t.Cleanup(func() {
		adminStdin = origStdin
		adminStderr = origStderr
		isInteractiveStdin = origInteractive
		hiddenPasswordReader = origHidden
	})

	// 1. 非交互模式缺 --email -> 返回明确中文用法说明
	isInteractiveStdin = func() bool { return false }
	var errBuf bytes.Buffer
	adminStderr = &errBuf
	if _, _, _, err := resolveAdminInitCredentials("", "", false, ""); err == nil || !strings.Contains(err.Error(), "--email") || !strings.Contains(err.Error(), "linketic-cli admin init") {
		t.Fatalf("非交互模式缺 --email 应返回中文用法说明，实际 err=%v", err)
	}

	// 2. 非交互模式缺密码参数 -> 返回明确中文用法说明
	if _, _, _, err := resolveAdminInitCredentials("admin@example.com", "", false, ""); err == nil || !strings.Contains(err.Error(), "--password-stdin") {
		t.Fatalf("非交互模式缺密码应返回中文用法说明，实际 err=%v", err)
	}

	// 3. 向后兼容 --email + --password 与 --password-stdin
	disp, key, pw, err := resolveAdminInitCredentials("Admin@Example.com", "Strong#Pass123", false, "")
	if err != nil || disp != "Admin@example.com" || key != "admin@example.com" || pw != "Strong#Pass123" {
		t.Fatalf("--email/--password 兼容失败: disp=%q key=%q err=%v", disp, key, err)
	}
	adminStdin = strings.NewReader("Stdin#Pass456\n")
	_, _, pw2, err := resolveAdminInitCredentials("admin@example.com", "", true, "")
	if err != nil || pw2 != "Stdin#Pass456" {
		t.Fatalf("--password-stdin 兼容失败: pw=%q err=%v", pw2, err)
	}

	// 4. 同时指定多个密码来源 -> 拒绝
	if _, _, _, err := resolveAdminInitCredentials("admin@example.com", "Strong#Pass123", true, ""); err == nil {
		t.Fatal("同时传 --password 与 --password-stdin 必须报错")
	}

	// 5. 交互终端未传 --email 与 --password -> 优雅中文交互提示并校验两次密码一致
	isInteractiveStdin = func() bool { return true }
	errBuf.Reset()
	adminStdin = strings.NewReader("ops@example.com\n")
	calls := 0
	hiddenPasswordReader = func(prompt string) (string, error) {
		calls++
		errBuf.WriteString(prompt)
		return "Interactive#Pass789", nil
	}
	disp, key, pw3, err := resolveAdminInitCredentials("", "", false, "")
	if err != nil || disp != "ops@example.com" || key != "ops@example.com" || pw3 != "Interactive#Pass789" || calls != 2 {
		t.Fatalf("交互模式输入失败: disp=%q pw=%q calls=%d err=%v", disp, pw3, calls, err)
	}
	if !strings.Contains(errBuf.String(), "请输入首位超级管理员邮箱") || !strings.Contains(errBuf.String(), "请再次输入密码确认") {
		t.Fatalf("缺少优雅中文交互提示: %s", errBuf.String())
	}

	// 6. 交互模式两次密码不一致 -> 返回中文错误
	adminStdin = strings.NewReader("ops@example.com\n")
	mismatchCalls := 0
	hiddenPasswordReader = func(prompt string) (string, error) {
		mismatchCalls++
		if mismatchCalls == 1 {
			return "First#Pass123", nil
		}
		return "Second#Pass456", nil
	}
	if _, _, _, err := resolveAdminInitCredentials("", "", false, ""); err == nil || !strings.Contains(err.Error(), "两次输入的密码不一致") {
		t.Fatalf("两次密码不一致应报错，实际 err=%v", err)
	}
}

func TestN01_RenderSiteBodyLinksAndIdempotentRerender(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{"web", "dashboard", "admin"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	homeHTML := `<!doctype html><html lang="zh-CN" data-api-origin="http://127.0.0.1:18080"><head>
<link rel="canonical" href="https://www.linketic.com/" />
</head><body>
<header><a data-role="header-register" href="http://127.0.0.1:5173/register">免费注册</a><a href="http://127.0.0.1:5173/login">登录</a></header>
<main>
<a data-role="body-cta-1" href="http://127.0.0.1:5173/register">创建免费工作空间</a>
<a data-role="body-cta-2" href="http://127.0.0.1:5173/register">立即开始使用</a>
<a data-role="tickets" href="http://127.0.0.1:5173/tickets">工单支持</a>
</main>
<footer><a href="https://www.linketic.com/pricing">定价</a><a href="http://127.0.0.1:5173/register">注册</a><a href="https://127.0.0.1:5173/login">HTTPS登录</a></footer>
</body></html>`
	if err := os.WriteFile(filepath.Join(dir, "web/index.html"), []byte(homeHTML), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "dashboard/index.html"), []byte(`<!doctype html><html><head></head><body><a href="http://127.0.0.1:4321">回官网</a></body></html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "admin/index.html"), []byte(`<!doctype html><html><head></head><body><a href="http://127.0.0.1:5174">后台</a></body></html>`), 0o644); err != nil {
		t.Fatal(err)
	}

	// 域名组 A 首次渲染
	argsA := []string{
		"--static-dir", dir,
		"--web-origin", "https://www.lab-a.example.org",
		"--app-origin", "https://app.lab-a.example.org",
		"--staff-origin", "https://admin.lab-a.example.org",
		"--short-host", "s.lab-a.example.org",
		"--file-host", "f.lab-a.example.org",
	}
	if err := cmdRenderSite(argsA); err != nil {
		t.Fatalf("域名组 A 渲染失败: %v", err)
	}
	afterA1, _ := os.ReadFile(filepath.Join(dir, "web/index.html"))
	txtA1 := string(afterA1)
	if strings.Contains(txtA1, "127.0.0.1") || strings.Contains(txtA1, "localhost") {
		t.Fatalf("域名组 A 仍残留本机占位: %s", txtA1)
	}
	if got := strings.Count(txtA1, "https://app.lab-a.example.org/register"); got != 4 {
		t.Fatalf("预期 4 个注册链接（页眉/正文1/正文2/页脚）均指向 app.lab-a.example.org，实际=%d\n%s", got, txtA1)
	}
	if !strings.Contains(txtA1, "https://app.lab-a.example.org/tickets") || !strings.Contains(txtA1, "https://app.lab-a.example.org/login") {
		t.Fatalf("工单或登录链接未正确替换: %s", txtA1)
	}

	// 同域名组 A 幂等重渲染
	if err := cmdRenderSite(argsA); err != nil {
		t.Fatalf("域名组 A 幂等重渲染失败: %v", err)
	}
	afterA2, _ := os.ReadFile(filepath.Join(dir, "web/index.html"))
	if string(afterA2) != txtA1 {
		t.Fatalf("同域名幂等重渲染前后内容不一致:\n---1---\n%s\n---2---\n%s", txtA1, string(afterA2))
	}

	// 切换至官方域名 *.linketic.com（不得误报 *.linketic.com，且不得残留 A 或 127.0.0.1）
	argsOfficial := []string{
		"--static-dir", dir,
		"--web-origin", "https://www.linketic.com",
		"--app-origin", "https://app.linketic.com",
		"--staff-origin", "https://admin.linketic.com",
		"--short-host", "s.linketic.com",
		"--file-host", "f.linketic.com",
	}
	if err := cmdRenderSite(argsOfficial); err != nil {
		t.Fatalf("切换至官方 *.linketic.com 失败: %v", err)
	}
	afterOfficial, _ := os.ReadFile(filepath.Join(dir, "web/index.html"))
	txtOff := string(afterOfficial)
	if strings.Contains(txtOff, "lab-a.example.org") || strings.Contains(txtOff, "127.0.0.1") {
		t.Fatalf("切换至官方域名后残留旧域名或本机占位: %s", txtOff)
	}
	if got := strings.Count(txtOff, "https://app.linketic.com/register"); got != 4 {
		t.Fatalf("切换至官方域名后注册链接数应为 4，实际=%d", got)
	}
}

func TestN02_ClickHouseMigrateAndColumnVerification(t *testing.T) {
	// 1. 未配置 CLICKHOUSE_DSN 时安全跳过
	chDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(chDir, "001_analytics.sql"), []byte("CREATE TABLE IF NOT EXISTS analytics_events (event_id UUID) ENGINE=Memory;"), 0o644)
	status, err := initClickHouse(context.Background(), map[string]string{}, chDir)
	if err != nil || status != "not_configured_skipped" {
		t.Fatalf("未配置 ClickHouse 时应返回 not_configured_skipped，实际 status=%q err=%v", status, err)
	}

	// 模拟 ClickHouse HTTP 协议服务
	var mu sync.Mutex
	tableExists := false
	cols := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		stmt := strings.TrimSpace(string(bodyBytes))
		q := strings.TrimSpace(r.URL.Query().Get("query"))

		mu.Lock()
		defer mu.Unlock()
		switch {
		case strings.HasPrefix(q, "EXISTS TABLE analytics_events"):
			if tableExists {
				_, _ = w.Write([]byte("1\n"))
			} else {
				_, _ = w.Write([]byte("0\n"))
			}
		case strings.Contains(q, "FROM system.columns"):
			var lines []string
			for _, name := range []string{"http_status", "outcome"} {
				if tp, ok := cols[name]; ok {
					lines = append(lines, name+"\t"+tp)
				}
			}
			_, _ = w.Write([]byte(strings.Join(lines, "\n")))
		case strings.HasPrefix(stmt, "CREATE DATABASE"):
			w.WriteHeader(http.StatusOK)
		case strings.Contains(stmt, "CREATE TABLE IF NOT EXISTS analytics_events"):
			tableExists = true
			w.WriteHeader(http.StatusOK)
		case strings.Contains(stmt, "ADD COLUMN IF NOT EXISTS http_status"):
			if _, ok := cols["http_status"]; !ok {
				cols["http_status"] = "UInt16"
			}
			w.WriteHeader(http.StatusOK)
		case strings.Contains(stmt, "ADD COLUMN IF NOT EXISTS outcome"):
			if _, ok := cols["outcome"]; !ok {
				cols["outcome"] = "LowCardinality(String)"
			}
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	// 2. 仅有 001（缺少 http_status/outcome）时必须报错
	cfg := map[string]string{"CLICKHOUSE_DSN": srv.URL + "/linketic_analytics"}
	if _, err := initClickHouse(context.Background(), cfg, chDir); err == nil || !strings.Contains(err.Error(), "http_status") && !strings.Contains(err.Error(), "outcome") {
		t.Fatalf("缺列时必须报错，实际 err=%v", err)
	}

	// 3. 加入 002 后应补齐两列并通过校验（且可幂等重跑）
	_ = os.WriteFile(filepath.Join(chDir, "002_analytics_status_geo.sql"), []byte(
		"ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS http_status UInt16 DEFAULT 200;\n"+
			"ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS outcome LowCardinality(String) DEFAULT 'ok';\n",
	), 0o644)
	if st, err := initClickHouse(context.Background(), cfg, chDir); err != nil || !strings.Contains(st, "2 files") {
		t.Fatalf("执行 001+002 应通过，实际 status=%q err=%v", st, err)
	}
	if st, err := initClickHouse(context.Background(), cfg, chDir); err != nil || !strings.Contains(st, "2 files") {
		t.Fatalf("幂等重跑 001+002 应通过，实际 status=%q err=%v", st, err)
	}

	// 4. 若列类型错误（如 http_status 为 String）必须报错
	mu.Lock()
	cols["http_status"] = "String"
	mu.Unlock()
	if _, err := initClickHouse(context.Background(), cfg, chDir); err == nil || !strings.Contains(err.Error(), "类型不匹配") {
		t.Fatalf("列类型不匹配时必须报错，实际 err=%v", err)
	}
}
