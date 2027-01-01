package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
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
	// 拦截本地回环（localhost、*.localhost、127.0.0.0/8、127.1 简写、0.0.0.0、::1、[ ::1 ]、[::ffff:127.x.x.x]）与 .test 占位域名/邮箱；
	// 不硬编码封禁官方正式域名 *.linketic.com（历史占位源主机通过 oldHosts 精确判定）。
	reResidualForbidden = regexp.MustCompile(`(?i)(https?://(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost|127(?:\.\d{1,3}){1,3}|0\.0\.0\.0|\[::1\]|::1|\[::ffff:127(?:\.\d{1,3}){3}\]|::ffff:127(?:\.\d{1,3}){3})(?::\d+)?|\b(?:www|app|admin|api|s|f|cname)\.linketic\.test\b|\blinketic\.test\b|\bs\.gojet\.test\b|\bf\.content\.test\b|\bcname\.edge\.test\b|https?://[a-z0-9.-]+\.test\b|@[a-z0-9.-]*\.test\b|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.test\b)`)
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
		addPair(hostOnly(prev.APIOrigin), hostOnly(st.APIOrigin))
		addPair(hostOnly(prev.StaffOrigin), hostOnly(st.StaffOrigin))
		addPair(hostOnly(prev.EdgeOrigin), hostOnly(st.EdgeOrigin))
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
			for _, h := range []string{
				hostOnly(prev.WebOrigin),
				hostOnly(prev.AppOrigin),
				hostOnly(prev.APIOrigin),
				hostOnly(prev.StaffOrigin),
				hostOnly(prev.EdgeOrigin),
				prev.ShortHost,
				prev.FileHost,
				prev.SaaSTarget,
			} {
				addOld(h)
			}
		}
		// 移除 isOfficialLinketic 整组豁免：逐一检查所有历史默认源主机，仅排除精确命中 targetHosts 的主机。
		for _, h := range defaultSourceHosts {
			addOld(h)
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

func validatePureHost(key, raw string, allowTest bool) error {
	h := strings.TrimSpace(raw)
	if h == "" {
		return nil
	}
	if strings.Contains(h, "://") || strings.ContainsAny(h, "/\\?# \t\r\n@:") {
		return fmt.Errorf("%s 格式无效，须为不含协议、路径或端口的纯主机名: %q", key, raw)
	}
	if strings.HasPrefix(h, "[") || strings.HasSuffix(h, "]") {
		return fmt.Errorf("%s 格式无效，不支持括号 IPv6 或端口形式: %q", key, raw)
	}
	if strings.HasPrefix(h, ".") || strings.HasSuffix(h, ".") {
		return fmt.Errorf("%s 格式无效，首尾不能包含点号: %q", key, raw)
	}
	for _, label := range strings.Split(h, ".") {
		if label == "" || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return fmt.Errorf("%s 主机名标签格式无效: %q", key, raw)
		}
		for _, r := range label {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-') {
				return fmt.Errorf("%s 包含非法字符: %q", key, raw)
			}
		}
	}
	if !allowTest {
		if domainx.IsLocalOrTestHost(h) {
			return fmt.Errorf("%s 禁止使用本地、回环或 .test 域名: %q", key, h)
		}
		if net.ParseIP(h) != nil {
			return fmt.Errorf("%s 禁止使用纯 IP 地址，请填写公网域名: %q", key, h)
		}
		if !strings.Contains(h, ".") {
			return fmt.Errorf("%s 禁止使用单标签主机名，请填写完整域名: %q", key, h)
		}
	}
	return nil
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
		if u.User != nil {
			return fmt.Errorf("%s 不允许包含认证信息: %q", k, v)
		}
		if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
			return fmt.Errorf("%s 必须为纯 Origin（不含路径、查询参数或片段）: %q", k, v)
		}
		if !allowTest {
			h := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
			if domainx.IsLocalOrTestHost(h) {
				return fmt.Errorf("%s 禁止使用本地、回环或 .test 域名: %q（本地预览请显式传 --allow-test-hosts）", k, v)
			}
			if net.ParseIP(h) != nil {
				return fmt.Errorf("%s 禁止使用纯 IP 地址: %q", k, v)
			}
			if !strings.Contains(h, ".") {
				return fmt.Errorf("%s 禁止使用单标签主机名: %q", k, v)
			}
		}
	}
	for k, h := range map[string]string{
		"SHORT_HOST":  st.ShortHost,
		"FILE_HOST":   st.FileHost,
		"SAAS_TARGET": st.SaaSTarget,
	} {
		if err := validatePureHost(k, h, allowTest); err != nil {
			return err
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

func isHostWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '-' || b == '_'
}

func isAlphaNumByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

// replaceHostToken 仅在 URL/主机边界处（大小写不敏感）替换纯主机名，防止将 Apex 根域作为无界子串误替正文单词、URL 路径段（/brand.com）、邮箱地址或无关域名。
func replaceHostToken(content, oldHost, token string) (string, bool) {
	lowerContent := strings.ToLower(content)
	lowerOld := strings.ToLower(oldHost)
	if !strings.Contains(lowerContent, lowerOld) {
		return content, false
	}
	var b strings.Builder
	b.Grow(len(content))
	i := 0
	replaced := false
	n := len(content)
	m := len(lowerOld)
	for i < n {
		idx := strings.Index(lowerContent[i:], lowerOld)
		if idx < 0 {
			b.WriteString(content[i:])
			break
		}
		pos := i + idx
		end := pos + m

		okBefore := true
		if pos > 0 {
			prev := content[pos-1]
			if isHostWordByte(prev) || prev == '@' {
				okBefore = false
			} else if prev == '/' {
				// 仅允许协议双斜杠 "//host"，拒绝替换路径段 "/brand.com"
				if pos < 2 || content[pos-2] != '/' {
					okBefore = false
				}
			} else if prev == '.' && pos >= 2 && isAlphaNumByte(content[pos-2]) {
				// 跳过如 foo.<oldHost> 的子域后缀误替换，但允许 ".<oldHost>" 字符串字面量
				okBefore = false
			}
		}
		okAfter := true
		if end < n {
			next := content[end]
			if isHostWordByte(next) || next == '@' {
				okAfter = false
			} else if next == '.' && end+1 < n && isAlphaNumByte(content[end+1]) {
				okAfter = false
			}
		}
		if okBefore && okAfter {
			b.WriteString(content[i:pos])
			b.WriteString(token)
			replaced = true
			i = end
		} else {
			b.WriteString(content[i : pos+1])
			i = pos + 1
		}
	}
	if !replaced {
		return content, false
	}
	return b.String(), true
}

// replaceOriginToken 对含 "://" 的 Origin/URL 前缀执行大小写不敏感且带主机结束边界的替换，防止 https://a.com 误替 https://a.com.evil.com。
func replaceOriginToken(content, oldOrigin, token string) (string, bool) {
	lowerContent := strings.ToLower(content)
	lowerOld := strings.ToLower(oldOrigin)
	if !strings.Contains(lowerContent, lowerOld) {
		return content, false
	}
	var b strings.Builder
	b.Grow(len(content))
	i := 0
	replaced := false
	n := len(content)
	m := len(lowerOld)
	for i < n {
		idx := strings.Index(lowerContent[i:], lowerOld)
		if idx < 0 {
			b.WriteString(content[i:])
			break
		}
		pos := i + idx
		end := pos + m
		okAfter := true
		if end < n {
			next := content[end]
			if isHostWordByte(next) || next == '@' {
				okAfter = false
			} else if next == '.' && end+1 < n && isAlphaNumByte(content[end+1]) {
				okAfter = false
			}
		}
		if okAfter {
			b.WriteString(content[i:pos])
			b.WriteString(token)
			replaced = true
			i = end
		} else {
			b.WriteString(content[i : pos+1])
			i = pos + 1
		}
	}
	if !replaced {
		return content, false
	}
	return b.String(), true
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
		tok := fmt.Sprintf("__LK_RENDER_TOK_%d__", i)
		if strings.Contains(p[0], "://") {
			if next, changed := replaceOriginToken(out, p[0], tok); changed {
				out = next
				tokens = append(tokens, tokenPair{token: tok, newV: p[1]})
			}
		} else if next, changed := replaceHostToken(out, p[0], tok); changed {
			out = next
			tokens = append(tokens, tokenPair{token: tok, newV: p[1]})
		}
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

// isInDataExampleTag 仅判定匹配区间是否位于含 data-example="true" 的当前 HTML 标签或紧邻短元素内，杜绝豁免整行。
func isInDataExampleTag(line string, start, end int) bool {
	const marker = `data-example="true"`
	if !strings.Contains(line, marker) {
		return false
	}
	// 1. 匹配位于开始标签属性内：<... data-example="true" ...>
	openLT := strings.LastIndexByte(line[:start], '<')
	if openLT >= 0 {
		between := line[openLT:start]
		if !strings.ContainsRune(between, '>') {
			closeGT := strings.IndexByte(line[end:], '>')
			if closeGT >= 0 {
				tag := line[openLT : end+closeGT+1]
				if strings.Contains(tag, marker) {
					return true
				}
			}
		}
	}
	// 2. 匹配位于自包含短标签正文内：<code data-example="true">...</code>
	if openLT >= 0 {
		prevGT := strings.IndexByte(line[openLT:start], '>')
		if prevGT >= 0 {
			openTag := line[openLT : openLT+prevGT+1]
			if !strings.HasPrefix(openTag, "</") && strings.Contains(openTag, marker) {
				innerStart := openLT + prevGT + 1
				if !strings.Contains(line[innerStart:start], "<") && end-innerStart <= 240 {
					closeLT := strings.Index(line[end:], "</")
					if closeLT >= 0 && !strings.Contains(line[end:end+closeLT], "<") && closeLT <= 120 {
						return true
					}
				}
			}
		}
	}
	return false
}

var reTanstackPrefix = regexp.MustCompile("(?i)window\\.origin\\s*!==?\\s*(['\"`])null(['\"`])\\s*\\?\\s*window\\.origin\\s*:\\s*(['\"`])$")

// isAllowedVendorLocalhostFallback 仅放行文件名以 vendor- 开头的 .js/.mjs 分包中
// 紧邻 start 锚定的 @tanstack/router-core 裸无端口无路径 http://localhost origin 回退字面量（校验引号成对匹配）。
func isAllowedVendorLocalhostFallback(baseName, ext, line string, start, end int) bool {
	if (ext != ".js" && ext != ".mjs") || !strings.HasPrefix(strings.ToLower(baseName), "vendor-") {
		return false
	}
	matched := line[start:end]
	if !strings.EqualFold(matched, "http://localhost") {
		return false
	}
	if start == 0 || end >= len(line) {
		return false
	}
	openQ := line[start-1]
	closeQ := line[end]
	if (openQ != '\'' && openQ != '"' && openQ != '`') || openQ != closeQ {
		return false
	}
	ctxStart := start - 160
	if ctxStart < 0 {
		ctxStart = 0
	}
	prefix := line[ctxStart:start]
	m := reTanstackPrefix.FindStringSubmatch(prefix)
	if len(m) != 4 {
		return false
	}
	// 严格校验 "null" 两侧引号成对匹配，且末尾引号与 http://localhost 两侧引号一致
	return m[1] == m[2] && m[3] == string(openQ)
}

func scanResiduals(baseRoot string, scanRoots []string, oldHosts []string) []string {
	var hits []string
	var oldHostRegs []*regexp.Regexp
	for _, h := range oldHosts {
		oldHostRegs = append(oldHostRegs, regexp.MustCompile(`(?i)(?:^|[^a-z0-9-])`+regexp.QuoteMeta(h)+`(?:$|[^a-z0-9-])`))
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
			switch ext {
			case ".html", ".htm", ".xml", ".txt", ".webmanifest", ".js", ".mjs", ".css", ".json":
			default:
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
				for _, loc := range reResidualForbidden.FindAllStringIndex(line, -1) {
					matched := line[loc[0]:loc[1]]
					// 放行 JS/MJS 中的正则/对象方法引用（如 obj.prop.test(x) 或 RegExp.prototype.test），不误伤正常脚本代码
					if (ext == ".js" || ext == ".mjs") && strings.HasSuffix(strings.ToLower(matched), ".test") && !strings.Contains(matched, "://") && !strings.Contains(matched, "@") {
						if loc[1] < len(line) && line[loc[1]] == '(' {
							continue
						}
						if strings.EqualFold(matched, "RegExp.prototype.test") {
							continue
						}
						// 裸 JS 成员引用：若未处于字符串引号（'/"/`）起始位置且为标准 identifier.prototype.test / RegExp... 等引用
						// 更严格：仅当 matched 前紧邻非引号字符且非主机起始，且为已知 JS 内建原型属性引用时放行
						prevCh := byte(0)
						if loc[0] > 0 {
							prevCh = line[loc[0]-1]
						}
						nextCh := byte(0)
						if loc[1] < len(line) {
							nextCh = line[loc[1]]
						}
						if strings.Contains(strings.ToLower(matched), ".prototype.test") && prevCh != '\'' && prevCh != '"' && prevCh != '`' && nextCh != '/' && nextCh != ':' {
							continue
						}
					}
					if isInDataExampleTag(line, loc[0], loc[1]) {
						continue
					}
					if isAllowedVendorLocalhostFallback(base, ext, line, loc[0], loc[1]) {
						continue
					}
					hits = append(hits, fmt.Sprintf("%s:%d -> %s", rel, idx+1, matched))
					if len(hits) >= 50 {
						return errors.New("stop")
					}
				}
				for i, re := range oldHostRegs {
					lowerOld := strings.ToLower(oldHosts[i])
					for _, loc := range re.FindAllStringIndex(line, -1) {
						mStart, mEnd := loc[0], loc[1]
						if sub := strings.Index(strings.ToLower(line[loc[0]:loc[1]]), lowerOld); sub >= 0 {
							mStart = loc[0] + sub
							mEnd = mStart + len(oldHosts[i])
						}
						if isInDataExampleTag(line, mStart, mEnd) {
							continue
						}
						hits = append(hits, fmt.Sprintf("%s:%d -> 旧域名 %s", rel, idx+1, oldHosts[i]))
						if len(hits) >= 50 {
							return errors.New("stop")
						}
					}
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
