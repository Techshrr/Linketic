package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScanResidualsVendorLocalhostAndMixedLine(t *testing.T) {
	dir := t.TempDir()
	dashAssets := filepath.Join(dir, "dashboard", "assets")
	if err := os.MkdirAll(dashAssets, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. vendor- 分包中裸 http://localhost（符合 @tanstack/router-core origin 回退）应放行
	vendorOK := filepath.Join(dashAssets, "vendor-tanstack-ok.js")
	if err := os.WriteFile(vendorOK, []byte(`const base=window.origin!=='null'?window.origin:"http://localhost";export{base};`), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(dir, []string{filepath.Join(dir, "dashboard")}, defaultSourceHosts); len(hits) != 0 {
		t.Fatalf("vendor 裸 localhost origin 回退应放行，实际命中: %v", hits)
	}

	// 2. 同一行若混有 http://localhost:5173 或 http://127.0.0.1:8025 或 .test 邮箱或旧域名，必须严格拦截
	vendorMixed := filepath.Join(dashAssets, "vendor-tanstack-mixed.js")
	mixedLine := `const a=window.origin!=='null'?window.origin:"http://localhost",b="http://localhost:5173",c="http://127.0.0.1:8025",d="demo@linketic.test",e="https://admin.linketic.com";`
	if err := os.WriteFile(vendorMixed, []byte(mixedLine), 0o644); err != nil {
		t.Fatal(err)
	}
	hits := scanResiduals(dir, []string{filepath.Join(dir, "dashboard")}, defaultSourceHosts)
	joined := strings.Join(hits, "\n")
	for _, want := range []string{"http://localhost:5173", "http://127.0.0.1:8025", "@linketic.test", "admin.linketic.com"} {
		if !strings.Contains(joined, want) {
			t.Errorf("同行压缩 JS 漏扫 %q，实际命中: %v", want, hits)
		}
	}

	// 3. 非 vendor- 文件中的裸 http://localhost 必须拦截
	nonVendorDir := t.TempDir()
	nonVendorFile := filepath.Join(nonVendorDir, "index-abc.js")
	if err := os.WriteFile(nonVendorFile, []byte(`const base=window.origin!=='null'?window.origin:"http://localhost";`), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(nonVendorDir, []string{nonVendorDir}, nil); len(hits) == 0 {
		t.Fatal("非 vendor- 文件中的裸 http://localhost 必须拦截")
	}

	// 4. vendor- 文件中带端口/路径的 http://localhost/api 必须拦截
	vendorPathDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(vendorPathDir, "vendor-bad.js"), []byte(`const base=window.origin!=='null'?window.origin:"http://localhost/api";`), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(vendorPathDir, []string{vendorPathDir}, nil); len(hits) == 0 {
		t.Fatal("vendor- 中带路径的 http://localhost/api 必须拦截")
	}

	// 5. Vite 8 / Rolldown 反引号模板字面量正例放行 + 同行混入带端口反引号字面量负例拦截
	vendorTplDir := t.TempDir()
	tplOK := filepath.Join(vendorTplDir, "vendor-tanstack-tpl.js")
	if err := os.WriteFile(tplOK, []byte("origin||=window?.origin&&window.origin!==`null`?window.origin:`http://localhost`;"), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(vendorTplDir, []string{vendorTplDir}, defaultSourceHosts); len(hits) != 0 {
		t.Fatalf("vendor 反引号 localhost origin 回退应放行，实际命中: %v", hits)
	}
	tplMixed := filepath.Join(vendorTplDir, "vendor-tanstack-tpl-mixed.js")
	if err := os.WriteFile(tplMixed, []byte("origin||=window?.origin&&window.origin!==`null`?window.origin:`http://localhost`;const bad=`http://localhost:5173`;"), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(vendorTplDir, []string{vendorTplDir}, defaultSourceHosts); len(hits) != 1 || !strings.Contains(hits[0], "http://localhost:5173") {
		t.Fatalf("vendor 反引号同行混入 http://localhost:5173 必须拦截，实际命中: %v", hits)
	}

	// 6. JS/MJS 中 RegExp.prototype.test 引用应放行，但字符串域名 "foo.bar.test" 与 "RegExp.prototype.test" 混在 URL 中必须拦截
	jsProtoDir := t.TempDir()
	protoOK := filepath.Join(jsProtoDir, "vendor-md-ok.js")
	if err := os.WriteFile(protoOK, []byte(`var sf=RegExp.prototype.test,X=function(a){return sf.call(/abc/,a)};`), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(jsProtoDir, []string{jsProtoDir}, defaultSourceHosts); len(hits) != 0 {
		t.Fatalf("RegExp.prototype.test 引用应放行，实际命中: %v", hits)
	}
	protoMixed := filepath.Join(jsProtoDir, "vendor-md-mixed.js")
	if err := os.WriteFile(protoMixed, []byte(`var sf=RegExp.prototype.test,bad="https://evil.sub.test",bad2="app.linketic.test";`), 0o644); err != nil {
		t.Fatal(err)
	}
	if hits := scanResiduals(jsProtoDir, []string{jsProtoDir}, defaultSourceHosts); len(hits) != 2 {
		t.Fatalf("同行混入 .test 域名仍必须严格拦截，实际命中: %v", hits)
	}
}

func TestScanResidualsDataExampleScopedOnlyToTag(t *testing.T) {
	dir := t.TempDir()
	line := `<code data-example="true">http://127.0.0.1:8080</code><span>real=http://127.0.0.1:8025</span>`
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(line), 0o644); err != nil {
		t.Fatal(err)
	}
	hits := scanResiduals(dir, []string{dir}, nil)
	if len(hits) != 1 || !strings.Contains(hits[0], "http://127.0.0.1:8025") {
		t.Fatalf("data-example 仅应豁免所在标签，不能豁免同行 127.0.0.1:8025，实际命中: %v", hits)
	}
}

func TestRenderSiteExactTargetHostsNoOfficialExemption(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// 即使 saas-target=s3.linketic.com，也不得整组豁免 admin.linketic.com 或 ops 改名场景
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte(`<head></head><body><a href="https://ops.linketic.com">ok</a><span>leak=admin.linketic.com</span></body>`), 0o644); err != nil {
		t.Fatal(err)
	}
	// 这里直接用 --check 模式测残留（模拟已经渲染到 https://mybrand.cn --saas-target s3.linketic.com）
	err := cmdRenderSite([]string{
		"--check",
		"--static-dir", dir,
		"--web-origin", "https://mybrand.cn",
		"--app-origin", "https://app.mybrand.cn",
		"--staff-origin", "https://admin.mybrand.cn",
		"--short-host", "s.mybrand.cn",
		"--file-host", "f.mybrand.cn",
		"--saas-target", "s3.linketic.com",
	})
	if err == nil {
		t.Fatal("当 --saas-target s3.linketic.com 时，仍必须拦截残留的 admin.linketic.com")
	}

	// 官方把 admin.linketic.com 改 ops.linketic.com 时，也必须拦截残留的 admin.linketic.com
	err = cmdRenderSite([]string{
		"--check",
		"--static-dir", dir,
		"--web-origin", "https://www.linketic.com",
		"--app-origin", "https://app.linketic.com",
		"--staff-origin", "https://ops.linketic.com",
		"--short-host", "s.linketic.com",
		"--file-host", "f.linketic.com",
		"--saas-target", "cname.linketic.com",
	})
	if err == nil {
		t.Fatal("官方把 admin 改 ops 后，仍必须检测 admin.linketic.com 残留")
	}
}

func TestValidateSiteStateHostsAndLoopbacks(t *testing.T) {
	base := renderedState{
		WebOrigin:   "https://mybrand.cn",
		AppOrigin:   "https://app.mybrand.cn",
		APIOrigin:   "https://api.mybrand.cn",
		StaffOrigin: "https://admin.mybrand.cn",
		EdgeOrigin:  "https://s.mybrand.cn",
		ShortHost:   "s.mybrand.cn",
		FileHost:    "f.mybrand.cn",
		SaaSTarget:  "cname.mybrand.cn",
	}
	if err := validateSiteState(base, false); err != nil {
		t.Fatalf("合法站点配置应通过校验: %v", err)
	}
	for _, bad := range []string{"https://s.mybrand.cn", "s.mybrand.cn/path", "s.mybrand.cn:8443", "localhost", "foo.localhost", "127.0.0.2", "0.0.0.0", "::1", "[::1]"} {
		st := base
		st.ShortHost = bad
		if err := validateSiteState(st, false); err == nil {
			t.Errorf("SHORT_HOST=%q 应被拒绝", bad)
		}
		st = base
		st.FileHost = bad
		if err := validateSiteState(st, false); err == nil {
			t.Errorf("FILE_HOST=%q 应被拒绝", bad)
		}
		st = base
		st.SaaSTarget = bad
		if err := validateSiteState(st, false); err == nil {
			t.Errorf("SAAS_TARGET=%q 应被拒绝", bad)
		}
	}
	for _, badOrigin := range []string{"https://sub.localhost", "http://127.0.0.2:8080", "http://0.0.0.0:8080", "http://[::1]:8080"} {
		st := base
		st.WebOrigin = badOrigin
		if err := validateSiteState(st, false); err == nil {
			t.Errorf("WEB_ORIGIN=%q 应被拒绝", badOrigin)
		}
	}
}

func TestRenderSiteAToBSwitchAndApexBoundary(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	origHTML := `<head></head><body>
		<a href="https://brand-a.com.cn/go">web</a>
		<a href="https://api.brand-a.com.cn/v1">api</a>
		<span>apiHost="api.brand-a.com.cn" edgeHost="s.brand-a.com.cn"</span>
		<span>mail="info@brand-a.com.cn"</span>
		<span>word="mybrand-a.com.cn"</span>
	</body>`
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte(origHTML), 0o644); err != nil {
		t.Fatal(err)
	}
	// 先渲染到 A（多段后缀 Apex + 独立 apiOrigin）
	if err := cmdRenderSite([]string{
		"--static-dir", dir,
		"--web-origin", "https://brand-a.com.cn",
		"--app-origin", "https://app.brand-a.com.cn",
		"--api-origin", "https://api.brand-a.com.cn",
		"--staff-origin", "https://admin.brand-a.com.cn",
		"--short-host", "s.brand-a.com.cn",
		"--file-host", "f.brand-a.com.cn",
		"--saas-target", "edge.brand-a.com.cn",
	}); err != nil {
		t.Fatalf("首次渲染到 A 失败: %v", err)
	}
	// 再切换到 B（验证 apiHost 与 edgeHost 替换，且边界防护不误替 mybrand-a.com.cn 和 info@brand-a.com.cn）
	pairs := dedupAndSortPairs([][2]string{
		{"https://brand-a.com.cn", "https://brand-b.co.uk"},
		{"https://api.brand-a.com.cn", "https://api.brand-b.co.uk"},
		{"api.brand-a.com.cn", "api.brand-b.co.uk"},
		{"s.brand-a.com.cn", "s.brand-b.co.uk"},
		{"brand-a.com.cn", "brand-b.co.uk"},
	})
	got := applyReplacements(origHTML, pairs)
	if !strings.Contains(got, `href="https://brand-b.co.uk/go"`) || !strings.Contains(got, `apiHost="api.brand-b.co.uk"`) || !strings.Contains(got, `edgeHost="s.brand-b.co.uk"`) {
		t.Fatalf("A->B 替换不完整: %s", got)
	}
	if !strings.Contains(got, `mail="info@brand-a.com.cn"`) {
		t.Fatalf("Apex 替换不应误替邮箱地址: %s", got)
	}
	if !strings.Contains(got, `word="mybrand-a.com.cn"`) {
		t.Fatalf("Apex 替换不应误替无界子串: %s", got)
	}
}
