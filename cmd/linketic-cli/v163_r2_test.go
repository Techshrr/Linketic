package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
)

func TestRegistrableDomainCLI(t *testing.T) {
	cases := map[string]string{
		"portal.brand.co.za":       "brand.co.za",
		"portal.brand.com.tr":      "brand.com.tr",
		"portal.brand.co.id":       "brand.co.id",
		"portal.brand.com.my":      "brand.com.my",
		"portal.brand.com.vn":      "brand.com.vn",
		"portal.brand.sh.cn":       "brand.sh.cn",
		"portal.brand.me.uk":       "brand.me.uk",
		"portal.brand.co.il":       "brand.co.il",
		"portal.univ.ac.jp":        "univ.ac.jp",
		"myorg.github.io":          "myorg.github.io",
		"https://app.brand.co.uk/": "brand.co.uk",
	}
	for input, want := range cases {
		oldStdout := os.Stdout
		r, w, _ := os.Pipe()
		os.Stdout = w
		err := cmdRegistrableDomain([]string{"--json", input})
		_ = w.Close()
		os.Stdout = oldStdout
		if err != nil {
			t.Fatalf("registrable-domain %q 失败: %v", input, err)
		}
		var buf bytes.Buffer
		_, _ = io.Copy(&buf, r)
		var out map[string]string
		if err := json.Unmarshal(buf.Bytes(), &out); err != nil {
			t.Fatalf("JSON 解析失败: %v (%s)", err, buf.String())
		}
		if out["registrable_domain"] != want {
			t.Errorf("%q -> got %q, want %q", input, out["registrable_domain"], want)
		}
	}
}

func TestRenderSiteBoundaryHardening(t *testing.T) {
	// 1. 前 160 字节内出现合法回退，但后面紧跟非法裸 http://localhost 必须拦截
	line := `const a = window.origin !== "null" ? window.origin : "http://localhost"; const bad = "http://localhost";`
	first := strings.Index(line, "http://localhost")
	second := strings.LastIndex(line, "http://localhost")
	if !isAllowedVendorLocalhostFallback("vendor-router.js", ".js", line, first, first+len("http://localhost")) {
		t.Fatal("首个合法 @tanstack/router-core 回退应放行")
	}
	if isAllowedVendorLocalhostFallback("vendor-router.js", ".js", line, second, second+len("http://localhost")) {
		t.Fatal("紧随的非法裸 http://localhost 必须被拦截")
	}
	// 引号不配对必须拦截
	badQuote := `window.origin !== "null' ? window.origin : "http://localhost'`
	qi := strings.Index(badQuote, "http://localhost")
	if isAllowedVendorLocalhostFallback("vendor-router.js", ".js", badQuote, qi, qi+len("http://localhost")) {
		t.Fatal("引号不配对的回退必须被拦截")
	}

	// 2. reResidualForbidden 补拦 IPv6 映射回环、127.1、裸 linketic.test
	for _, bad := range []string{"http://[::ffff:127.0.0.1]/x", "http://127.1:8080", "linketic.test", "foo.bar.test"} {
		if !reResidualForbidden.MatchString(bad) {
			t.Errorf("reResidualForbidden 应匹配 %q", bad)
		}
	}

	// 3. replaceHostToken 大小写不敏感且不误替路径 /brand.com
	out, changed := replaceHostToken(`https://BRAND.COM/path /brand.com brand.com`, "brand.com", "__TOK__")
	if !changed || out != `https://__TOK__/path /brand.com __TOK__` {
		t.Fatalf("replaceHostToken 行为不符合预期: %q", out)
	}

	// 4. applyReplacements 对 :// 源加主机结束边界
	rep := applyReplacements(`https://a.com/x https://a.com.evil.com/y`, [][2]string{{"https://a.com", "https://b.com"}})
	if rep != `https://b.com/x https://a.com.evil.com/y` {
		t.Fatalf("applyReplacements 误替换了子域/钓鱼域: %q", rep)
	}

	// 5. validatePureHost / validateSiteState 拦纯 IP、单标签与含 path/query/userinfo 的 Origin
	st := renderedState{
		WebOrigin:   "https://www.b.com",
		AppOrigin:   "https://app.b.com",
		APIOrigin:   "https://app.b.com",
		StaffOrigin: "https://admin.b.com",
		EdgeOrigin:  "https://s.b.com",
		ShortHost:   "1.2.3.4",
		FileHost:    "f.b.com",
		SaaSTarget:  "s.b.com",
	}
	if err := validateSiteState(st, false); err == nil {
		t.Fatal("纯 IP SHORT_HOST 应被拒绝")
	}
	st.ShortHost = "singlelabel"
	if err := validateSiteState(st, false); err == nil {
		t.Fatal("单标签 SHORT_HOST 应被拒绝")
	}
	st.ShortHost = "s.b.com"
	st.WebOrigin = "https://www.b.com/sub"
	if err := validateSiteState(st, false); err == nil {
		t.Fatal("含 path 的 WEB_ORIGIN 应被拒绝")
	}
	st.WebOrigin = "https://user:pass@www.b.com"
	if err := validateSiteState(st, false); err == nil {
		t.Fatal("含 userinfo 的 WEB_ORIGIN 应被拒绝")
	}
}
