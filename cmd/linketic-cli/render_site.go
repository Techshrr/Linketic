package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/version"
)

const renderedStateFilename = ".linketic-rendered.json"

type renderedState struct {
	BrandName   string `json:"brand_name"`
	WebOrigin   string `json:"web_origin"`
	AppOrigin   string `json:"app_origin"`
	APIOrigin   string `json:"api_origin"`
	StaffOrigin string `json:"staff_origin"`
	EdgeOrigin  string `json:"edge_origin"`
	ShortHost   string `json:"short_host"`
	FileHost    string `json:"file_host"`
	SaaSTarget  string `json:"saas_target"`
	Version     string `json:"version"`
	Stage       string `json:"stage"`
	DeployMode  string `json:"deploy_mode"`
	RenderedAt  string `json:"rendered_at"`
}

// knownLegacyOrigins 是历史开发/预览/模板里可能出现的旧地址，首次 render-site 时统一替换。
var defaultLegacyPairs = func(st renderedState) [][2]string {
	return [][2]string{
		{"https://www.linketic.com", st.WebOrigin},
		{"https://app.linketic.com", st.AppOrigin},
		{"https://admin.linketic.com", st.StaffOrigin},
		{"https://s.linketic.com", st.EdgeOrigin},
		{"https://f.linketic.com", schemeOf(st.EdgeOrigin) + "://" + st.FileHost},
		{"http://f.linketic.com", schemeOf(st.EdgeOrigin) + "://" + st.FileHost},
		{"https://www.linketic.test", st.WebOrigin},
		{"https://app.linketic.test", st.AppOrigin},
		{"https://admin.linketic.test", st.StaffOrigin},
		{"http://www.linketic.test", st.WebOrigin},
		{"http://app.linketic.test", st.AppOrigin},
		{"http://admin.linketic.test", st.StaffOrigin},
		{"https://127.0.0.1:4321", st.WebOrigin},
		{"https://127.0.0.1:5173", st.AppOrigin},
		{"https://127.0.0.1:5174", st.StaffOrigin},
		{"https://127.0.0.1:18080", st.APIOrigin},
		{"https://127.0.0.1:18081", st.EdgeOrigin},
		{"https://127.0.0.1:18082", st.StaffOrigin},
		{"http://127.0.0.1:4321", st.WebOrigin},
		{"http://127.0.0.1:5173", st.AppOrigin},
		{"http://127.0.0.1:5174", st.StaffOrigin},
		{"http://127.0.0.1:18080", st.APIOrigin},
		{"http://127.0.0.1:18081", st.EdgeOrigin},
		{"http://127.0.0.1:18082", st.StaffOrigin},
		{"https://localhost:4321", st.WebOrigin},
		{"https://localhost:5173", st.AppOrigin},
		{"https://localhost:5174", st.StaffOrigin},
		{"https://localhost:18080", st.APIOrigin},
		{"https://localhost:18081", st.EdgeOrigin},
		{"https://localhost:18082", st.StaffOrigin},
		{"http://localhost:4321", st.WebOrigin},
		{"http://localhost:5173", st.AppOrigin},
		{"http://localhost:5174", st.StaffOrigin},
		{"http://localhost:18080", st.APIOrigin},
		{"http://localhost:18081", st.EdgeOrigin},
		{"http://localhost:18082", st.StaffOrigin},
		{"https://s.gojet.test", st.EdgeOrigin},
		{"http://s.gojet.test", st.EdgeOrigin},
		{"s.gojet.test", st.ShortHost},
		{"f.content.test", st.FileHost},
		{"cname.edge.test", st.SaaSTarget},
		{"www.linketic.test", hostOnly(st.WebOrigin)},
		{"app.linketic.test", hostOnly(st.AppOrigin)},
		{"admin.linketic.test", hostOnly(st.StaffOrigin)},
		{"www.linketic.com", hostOnly(st.WebOrigin)},
		{"app.linketic.com", hostOnly(st.AppOrigin)},
		{"admin.linketic.com", hostOnly(st.StaffOrigin)},
		{"s.linketic.com", st.ShortHost},
		{"f.linketic.com", st.FileHost},
	}
}

var (
	defaultSourceHosts = []string{
		"www.linketic.com",
		"app.linketic.com",
		"admin.linketic.com",
		"s.linketic.com",
		"f.linketic.com",
	}
	textSiteExts = map[string]bool{
		".html":        true,
		".htm":         true,
		".js":          true,
		".mjs":         true,
		".css":         true,
		".xml":         true,
		".txt":         true,
		".json":        true,
		".webmanifest": true,
	}
	// 仅封禁本地回环与 .test 占位域名；绝不硬编码封禁正式域名 *.linketic.com。
	reResidualForbidden = regexp.MustCompile(`(?i)(https?://(?:localhost|127\.0\.0\.1)(?::\d+)?|\b(?:www|app|admin)\.linketic\.test\b|\bs\.gojet\.test\b|\bf\.content\.test\b|\bcname\.edge\.test\b|https?://[a-z0-9.-]+\.test\b)`)
	reRelativeAppHref   = regexp.MustCompile(`href="/(register|login|forgot-password|reset-password|verify-email|tickets)([/?#"'])`)
)

// resolveStaticScanRoots 在传入安装根目录（如 /opt/linketic）时仅返回存在的 web/dashboard/admin 静态子目录，
// 避免误扫 bak-*、ops、product、db、bin 等非静态目录；若子目录均不存在则回退扫描 staticDir 本身。
func resolveStaticScanRoots(staticDir string) []string {
	roots := make([]string, 0, 3)
	for _, app := range []string{"web", "dashboard", "admin"} {
		candidate := filepath.Join(staticDir, app)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			roots = append(roots, candidate)
		}
	}
	if len(roots) == 0 {
		return []string{staticDir}
	}
	return roots
}

func cmdRenderSite(args []string) error {
	fset := flag.NewFlagSet("render-site", flag.ContinueOnError)
	fset.SetOutput(os.Stderr)
	envFile := fset.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	staticDir := fset.String("static-dir", "static", "三端静态资源根目录（含 web/、dashboard/、admin/）")
	webOrigin := fset.String("web-origin", "", "官网 Origin（覆盖 WEB_ORIGIN）")
	appOrigin := fset.String("app-origin", "", "控制台 Origin（覆盖 APP_ORIGIN）")
	apiOrigin := fset.String("api-origin", "", "客户 API Origin（默认同 APP_ORIGIN）")
	staffOrigin := fset.String("staff-origin", "", "运营后台 Origin（覆盖 STAFF_ORIGIN）")
	shortHost := fset.String("short-host", "", "短链公共域名（覆盖 SHORT_HOST）")
	fileHost := fset.String("file-host", "", "文件分发域名（覆盖 FILE_HOST）")
	saasTarget := fset.String("saas-target", "", "自定义域名 CNAME 目标（覆盖 SAAS_TARGET）")
	brandName := fset.String("brand-name", "", "站点品牌名（覆盖 BRAND_NAME）")
	allowTest := fset.Bool("allow-test-hosts", false, "允许 localhost/.test 等开发测试域名（生产严禁开启）")
	checkOnly := fset.Bool("check", false, "仅校验是否残留旧站/localhost/.test 链接，不修改文件")
	asJSON := fset.Bool("json", false, "以 JSON 格式输出结果")
	if err := fset.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	fileVals, err := loadEnvFile(*envFile)
	if err != nil {
		return err
	}

	pick := func(flagVal, envKey, fallback string) string {
		if strings.TrimSpace(flagVal) != "" {
			return strings.TrimSpace(flagVal)
		}
		return envLookupFileFirst(fileVals, envKey, fallback)
	}

	st := renderedState{
		BrandName:   pick(*brandName, "BRAND_NAME", "Linketic"),
		WebOrigin:   normalizeOrigin(pick(*webOrigin, "WEB_ORIGIN", "")),
		AppOrigin:   normalizeOrigin(pick(*appOrigin, "APP_ORIGIN", "")),
		StaffOrigin: normalizeOrigin(pick(*staffOrigin, "STAFF_ORIGIN", "")),
		ShortHost:   strings.ToLower(pick(*shortHost, "SHORT_HOST", "")),
		FileHost:    strings.ToLower(pick(*fileHost, "FILE_HOST", "")),
		SaaSTarget:  strings.ToLower(pick(*saasTarget, "SAAS_TARGET", "")),
		Version:     version.Version,
		Stage:       version.Stage(),
		DeployMode:  version.DeployMode(),
		RenderedAt:  time.Now().UTC().Format(time.RFC3339),
	}
	st.APIOrigin = normalizeOrigin(pick(*apiOrigin, "API_ORIGIN", st.AppOrigin))
	if st.ShortHost == "" && st.WebOrigin != "" {
		return errors.New("缺少 SHORT_HOST")
	}
	if st.WebOrigin == "" || st.AppOrigin == "" || st.StaffOrigin == "" {
		return errors.New("缺少必需 Origin 配置（WEB_ORIGIN / APP_ORIGIN / STAFF_ORIGIN）")
	}
	scheme := "https"
	if strings.HasPrefix(strings.ToLower(st.WebOrigin), "http://") {
		scheme = "http"
	}
	st.EdgeOrigin = scheme + "://" + st.ShortHost
	if st.FileHost == "" {
		st.FileHost = st.ShortHost
	}
	if st.SaaSTarget == "" {
		st.SaaSTarget = st.ShortHost
	}

	if err := validateSiteState(st, *allowTest); err != nil {
		return err
	}

	info, err := os.Stat(*staticDir)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("静态资源目录不存在: %s", *staticDir)
	}

	// 读取上次渲染记录以支持两套域名重复切换（如 Domain A -> Domain B）
	statePath := filepath.Join(*staticDir, renderedStateFilename)
	var prev renderedState
	hasPrev := false
	if raw, rErr := os.ReadFile(statePath); rErr == nil {
		if json.Unmarshal(raw, &prev) == nil && prev.WebOrigin != "" {
			hasPrev = true
		}
	}

	pairs := make([][2]string, 0, 48)
	if hasPrev {
		addPair := func(oldVal, newVal string) {
			if oldVal != "" && newVal != "" && oldVal != newVal {
				pairs = append(pairs, [2]string{oldVal, newVal})
			}
		}
		addPair(prev.WebOrigin, st.WebOrigin)
		addPair(prev.AppOrigin, st.AppOrigin)
		addPair(prev.APIOrigin, st.APIOrigin)
		addPair(prev.StaffOrigin, st.StaffOrigin)
		addPair(prev.EdgeOrigin, st.EdgeOrigin)
		addPair(prev.ShortHost, st.ShortHost)
		addPair(prev.FileHost, st.FileHost)
		addPair(prev.SaaSTarget, st.SaaSTarget)
		addPair(hostOnly(prev.WebOrigin), hostOnly(st.WebOrigin))
		addPair(hostOnly(prev.AppOrigin), hostOnly(st.AppOrigin))
		addPair(hostOnly(prev.StaffOrigin), hostOnly(st.StaffOrigin))
	}
	pairs = append(pairs, defaultLegacyPairs(st)...)

	// 过滤掉旧值等于新值或其子串冲突项，按旧字符串长度降序替换避免部分覆盖
	filteredPairs := dedupAndSortPairs(pairs)

	runtimeJS := buildRuntimeConfigJS(st)
	scanRoots := resolveStaticScanRoots(*staticDir)
	filesScanned := 0
	filesUpdated := 0

	if !*checkOnly {
		for _, rootDir := range scanRoots {
			err = filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, walkErr error) error {
				if walkErr != nil {
					return walkErr
				}
				if d.IsDir() {
					return nil
				}
				base := d.Name()
				if base == renderedStateFilename || base == "runtime-config.js" {
					return nil
				}
				ext := strings.ToLower(filepath.Ext(base))
				if !textSiteExts[ext] {
					return nil
				}
				raw, rErr := os.ReadFile(path)
				if rErr != nil {
					return rErr
				}
				filesScanned++
				orig := string(raw)
				updated := applyReplacements(orig, filteredPairs)
				if ext == ".html" || ext == ".htm" {
					if st.AppOrigin != "" {
						updated = reRelativeAppHref.ReplaceAllString(updated, `href="`+st.AppOrigin+`/$1$2`)
					}
					updated = ensureRuntimeConfigScript(updated)
					updated = updateHTMLMetaData(updated, st)
				}
				if updated != orig {
					if wErr := os.WriteFile(path, []byte(updated), 0o644); wErr != nil {
						return wErr
					}
					filesUpdated++
				}
				return nil
			})
			if err != nil {
				return fmt.Errorf("刷新静态资源失败: %w", err)
			}
		}

		// 写入三端 runtime-config.js（存在对应子目录则写入）
		runtimeTargets := 0
		for _, app := range []string{"web", "dashboard", "admin"} {
			appDir := filepath.Join(*staticDir, app)
			if stDir, sErr := os.Stat(appDir); sErr == nil && stDir.IsDir() {
				if wErr := os.WriteFile(filepath.Join(appDir, "runtime-config.js"), []byte(runtimeJS), 0o644); wErr != nil {
					return fmt.Errorf("写入 %s/runtime-config.js 失败: %w", app, wErr)
				}
				runtimeTargets++
			}
		}
		if runtimeTargets == 0 {
			if wErr := os.WriteFile(filepath.Join(*staticDir, "runtime-config.js"), []byte(runtimeJS), 0o644); wErr != nil {
				return fmt.Errorf("写入 runtime-config.js 失败: %w", wErr)
			}
		}

		// 记录本次渲染域名用于下次切换
		stateBytes, _ := json.MarshalIndent(st, "", "  ")
		if wErr := os.WriteFile(statePath, append(stateBytes, '\n'), 0o644); wErr != nil {
			return fmt.Errorf("写入渲染状态记录失败: %w", wErr)
		}
	}

	// 自检残留旧站、localhost、127.0.0.1、.test 链接（仅扫静态子目录，且目标主机自身永不误报）
	residuals := make([]string, 0)
	if !*allowTest {
		targetHosts := make(map[string]bool)
		for _, h := range []string{
			hostOnly(st.WebOrigin),
			hostOnly(st.AppOrigin),
			hostOnly(st.APIOrigin),
			hostOnly(st.StaffOrigin),
			hostOnly(st.EdgeOrigin),
			strings.ToLower(st.ShortHost),
			strings.ToLower(st.FileHost),
			strings.ToLower(st.SaaSTarget),
		} {
			if h != "" {
				targetHosts[h] = true
			}
		}
		// 若部署目标位于 *.linketic.com（官方域名），不将任何 *.linketic.com 子域视作旧占位残留
		isOfficialLinketic := false
		for h := range targetHosts {
			if h == "linketic.com" || strings.HasSuffix(h, ".linketic.com") {
				isOfficialLinketic = true
				break
			}
		}
		seenOld := make(map[string]bool)
		oldHosts := make([]string, 0)
		addOld := func(h string) {
			hl := strings.ToLower(strings.TrimSpace(h))
			if hl == "" || targetHosts[hl] || seenOld[hl] {
				return
			}
			seenOld[hl] = true
			oldHosts = append(oldHosts, hl)
		}
		if hasPrev {
			for _, h := range []string{hostOnly(prev.WebOrigin), hostOnly(prev.AppOrigin), hostOnly(prev.StaffOrigin), prev.ShortHost, prev.FileHost, prev.SaaSTarget} {
				addOld(h)
			}
		}
		if !isOfficialLinketic {
			for _, h := range defaultSourceHosts {
				addOld(h)
			}
		}
		residuals = scanResiduals(*staticDir, scanRoots, oldHosts)
	}

	res := map[string]any{
		"ok":            len(residuals) == 0,
		"static_dir":    *staticDir,
		"web_origin":    st.WebOrigin,
		"app_origin":    st.AppOrigin,
		"api_origin":    st.APIOrigin,
		"staff_origin":  st.StaffOrigin,
		"edge_origin":   st.EdgeOrigin,
		"short_host":    st.ShortHost,
		"file_host":     st.FileHost,
		"saas_target":   st.SaaSTarget,
		"version":       st.Version,
		"files_scanned": filesScanned,
		"files_updated": filesUpdated,
		"residuals":     residuals,
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(res); err != nil {
			return err
		}
	} else {
		fmt.Printf("静态站点域名刷新完成：扫描 %d 个文件，更新 %d 个文件\n", filesScanned, filesUpdated)
		fmt.Printf("  官网=%s | 控制台=%s | 后台=%s | 短链=%s | 文件=%s\n", st.WebOrigin, st.AppOrigin, st.StaffOrigin, st.ShortHost, st.FileHost)
		if len(residuals) > 0 {
			fmt.Fprintf(os.Stderr, "发现 %d 处残留旧站或本地/测试域名引用:\n", len(residuals))
			for _, item := range residuals {
				fmt.Fprintf(os.Stderr, "  - %s\n", item)
			}
		}
	}
	if len(residuals) > 0 {
		return fmt.Errorf("检测到 %d 处旧站/localhost/.test 域名残留", len(residuals))
	}
	return nil
}

func normalizeOrigin(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func schemeOf(origin string) string {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(origin)), "http://") {
		return "http"
	}
	return "https"
}

func hostOnly(origin string) string {
	u, err := url.Parse(origin)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Host)
}

func validateSiteState(st renderedState, allowTest bool) error {
	for k, v := range map[string]string{
		"WEB_ORIGIN":   st.WebOrigin,
		"APP_ORIGIN":   st.AppOrigin,
		"API_ORIGIN":   st.APIOrigin,
		"STAFF_ORIGIN": st.StaffOrigin,
		"EDGE_ORIGIN":  st.EdgeOrigin,
	} {
		u, err := url.Parse(v)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("%s 格式无效: %q", k, v)
		}
		if !allowTest {
			h := strings.ToLower(u.Hostname())
			if h == "localhost" || h == "127.0.0.1" || strings.HasSuffix(h, ".test") {
				return fmt.Errorf("%s 禁止使用本地或 .test 域名: %q（本地预览请显式传 --allow-test-hosts）", k, v)
			}
		}
	}
	if !allowTest {
		for k, h := range map[string]string{
			"SHORT_HOST":  st.ShortHost,
			"FILE_HOST":   st.FileHost,
			"SAAS_TARGET": st.SaaSTarget,
		} {
			if h == "localhost" || h == "127.0.0.1" || strings.HasSuffix(h, ".test") {
				return fmt.Errorf("%s 禁止使用本地或 .test 域名: %q", k, h)
			}
		}
	}
	return nil
}

func dedupAndSortPairs(in [][2]string) [][2]string {
	seen := make(map[string]bool)
	out := make([][2]string, 0, len(in))
	for _, p := range in {
		if p[0] == "" || p[1] == "" || p[0] == p[1] || seen[p[0]] {
			continue
		}
		seen[p[0]] = true
		out = append(out, p)
	}
	// 按旧串长度降序替换，防止先替换域名子串破坏完整 URL
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if len(out[j][0]) > len(out[i][0]) {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func applyReplacements(content string, pairs [][2]string) string {
	// 使用占位符两阶段替换，避免 A->B 后再被 B->C 链式误替换
	type tokenPair struct {
		token string
		newV  string
	}
	var tokens []tokenPair
	out := content
	for i, p := range pairs {
		if !strings.Contains(out, p[0]) {
			continue
		}
		tok := fmt.Sprintf("__LK_RENDER_TOK_%d__", i)
		out = strings.ReplaceAll(out, p[0], tok)
		tokens = append(tokens, tokenPair{token: tok, newV: p[1]})
	}
	for _, tp := range tokens {
		out = strings.ReplaceAll(out, tp.token, tp.newV)
	}
	return out
}

func ensureRuntimeConfigScript(html string) string {
	if strings.Contains(html, "/runtime-config.js") {
		return html
	}
	tag := `<script src="/runtime-config.js"></script>`
	if idx := strings.Index(strings.ToLower(html), "</head>"); idx >= 0 {
		return html[:idx] + "    " + tag + "\n  " + html[idx:]
	}
	return html
}

func updateHTMLMetaData(html string, st renderedState) string {
	out := html
	// 确保 data-api-origin 指向新的 APIOrigin（空串或旧值）
	reDataAPI := regexp.MustCompile(`data-api-origin="[^"]*"`)
	out = reDataAPI.ReplaceAllString(out, fmt.Sprintf(`data-api-origin="%s"`, st.APIOrigin))
	return out
}

func buildRuntimeConfigJS(st renderedState) string {
	payload := map[string]string{
		"brandName":   st.BrandName,
		"webOrigin":   st.WebOrigin,
		"appOrigin":   st.AppOrigin,
		"apiOrigin":   st.APIOrigin,
		"staffOrigin": st.StaffOrigin,
		"edgeOrigin":  st.EdgeOrigin,
		"shortHost":   st.ShortHost,
		"fileHost":    st.FileHost,
		"saasTarget":  st.SaaSTarget,
		"version":     st.Version,
		"stage":       st.Stage,
		"deployMode":  st.DeployMode,
		"renderedAt":  st.RenderedAt,
	}
	b, _ := json.MarshalIndent(payload, "", "  ")
	return fmt.Sprintf("window.__LINKETIC_CONFIG__ = Object.freeze(%s);\n", string(b))
}

func scanResiduals(baseRoot string, scanRoots []string, oldHosts []string) []string {
	var hits []string
	var oldHostRegs []*regexp.Regexp
	for _, h := range oldHosts {
		oldHostRegs = append(oldHostRegs, regexp.MustCompile(`(?i)\b`+regexp.QuoteMeta(h)+`\b`))
	}
	for _, root := range scanRoots {
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			base := d.Name()
			if base == renderedStateFilename {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(base))
			if ext != ".html" && ext != ".htm" && ext != ".xml" && ext != ".txt" && ext != ".webmanifest" && base != "runtime-config.js" {
				return nil
			}
			raw, rErr := os.ReadFile(path)
			if rErr != nil {
				return nil
			}
			rel, _ := filepath.Rel(baseRoot, path)
			rel = filepath.ToSlash(rel)
			lines := strings.Split(string(raw), "\n")
			for idx, line := range lines {
				if m := reResidualForbidden.FindString(line); m != "" {
					if !strings.Contains(line, `data-example="true"`) {
						hits = append(hits, fmt.Sprintf("%s:%d -> %s", rel, idx+1, m))
					}
				}
				for _, re := range oldHostRegs {
					if m := re.FindString(line); m != "" {
						hits = append(hits, fmt.Sprintf("%s:%d -> 旧域名 %s", rel, idx+1, m))
					}
				}
				if len(hits) >= 50 {
					return errors.New("stop")
				}
			}
			return nil
		})
		if len(hits) >= 50 {
			break
		}
	}
	return hits
}
