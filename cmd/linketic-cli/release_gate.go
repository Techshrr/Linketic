package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/linketic/linketic/internal/platform/crypto"
	"github.com/linketic/linketic/internal/platform/version"
)

type gateFinding struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

type gateColumn struct {
	Name     string        `json:"name"`
	Passed   bool          `json:"passed"`
	Blockers []gateFinding `json:"blockers"`
	Warnings []gateFinding `json:"warnings"`
}

var (
	reLegalPlaceholder = regexp.MustCompile(`\{\{([a-z0-9_]+)\}\}`)
	reWeakSecretWord   = regexp.MustCompile(`(?i)changeme|example|test|dev|placeholder`)
	reLocalOrTestURL   = regexp.MustCompile(`(?i)\.test(/|$|:)|127\.0\.0\.1|localhost`)
	unsafeModes        = map[string]bool{
		"fixture":       true,
		"local_fixture": true,
		"mailpit":       true,
		"mock":          true,
		"fake":          true,
	}
)

func cmdReleaseGate(args []string) error {
	fs := flag.NewFlagSet("release-gate", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	rootDir := fs.String("root", ".", "发行包或安装根目录（如 /opt/linketic 或容器内 /app）")
	envFile := fs.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	mode := fs.String("mode", "all", "门禁判定口径：all | installable | staging | production")
	deployModeFlag := fs.String("deploy-mode", "", "部署模式：native | docker（省略时从 manifest.json 自动识别，默认 native）")
	effectiveVer := fs.String("effective-version", "", "当前实际生效版本（用于与 manifest.json 核对）")
	approved := fs.Bool("approved", false, "是否已取得正式生产开放批准（也可设 PRODUCTION_APPROVED=true）")
	asJSON := fs.Bool("json", false, "以 JSON 格式输出结果")
	outPath := fs.String("out", "", "可选：将 JSON 报告写入指定文件")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	switch *mode {
	case "all", "installable", "staging", "production":
	default:
		return fmt.Errorf("不支持的 --mode %q（仅支持 all/installable/staging/production）", *mode)
	}

	deployMode, err := resolveGateDeployMode(*rootDir, *deployModeFlag)
	if err != nil {
		return err
	}

	fileVals := map[string]string{}
	if strings.TrimSpace(*envFile) != "" {
		vals, err := loadEnvFile(*envFile)
		if err != nil {
			return err
		}
		fileVals = vals
	}
	getEnv := func(k string) string {
		if strings.TrimSpace(*envFile) != "" {
			return envLookupFileFirst(fileVals, k, "")
		}
		return strings.TrimSpace(os.Getenv(k))
	}

	installCol := checkInstallableWithMode(*rootDir, *effectiveVer, deployMode)
	stagingCol := checkStaging(getEnv)
	prodCol := checkProduction(*rootDir, getEnv, *effectiveVer, *approved || strings.EqualFold(getEnv("PRODUCTION_APPROVED"), "true"))

	report := map[string]any{
		"checked_at":      time.Now().UTC().Format(time.RFC3339),
		"root":            *rootDir,
		"env_file":        *envFile,
		"mode":            *mode,
		"deploy_mode":     deployMode,
		"cli_version":     version.Version,
		"expected_schema": version.ExpectedSchema,
		"installable":     installCol,
		"staging":         stagingCol,
		"production":      prodCol,
	}

	var overallPass bool
	switch *mode {
	case "installable":
		overallPass = installCol.Passed
	case "staging":
		overallPass = installCol.Passed && stagingCol.Passed
	case "production":
		overallPass = installCol.Passed && stagingCol.Passed && prodCol.Passed
	default:
		overallPass = installCol.Passed && stagingCol.Passed && prodCol.Passed
	}
	report["passed"] = overallPass

	if strings.TrimSpace(*outPath) != "" {
		b, _ := json.MarshalIndent(report, "", "  ")
		if err := os.MkdirAll(filepath.Dir(*outPath), 0o755); err != nil {
			return fmt.Errorf("创建报告目录失败: %w", err)
		}
		if err := os.WriteFile(*outPath, append(b, '\n'), 0o644); err != nil {
			return fmt.Errorf("写入报告文件失败: %w", err)
		}
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			return err
		}
	} else {
		fmt.Println("=== Linketic 独立发布门禁检查 ===")
		printGateColumn("1. 工程可安装", installCol)
		printGateColumn("2. 测试服可用", stagingCol)
		printGateColumn("3. 允许生产开放", prodCol)
		fmt.Printf("\n判定模式=%s | 部署模式=%s | 总结论=%s\n", *mode, deployMode, map[bool]string{true: "PASS", false: "BLOCKED"}[overallPass])
	}

	if !overallPass {
		if *asJSON {
			return errors.New("未通过所选发布门禁，请按 JSON 报告中的阻断项逐一补齐")
		}
		return errors.New("未通过所选发布门禁，请按上方阻断项逐一补齐")
	}
	return nil
}

func resolveGateDeployMode(rootDir, flagVal string) (string, error) {
	explicit := strings.ToLower(strings.TrimSpace(flagVal))
	if explicit != "" {
		switch explicit {
		case "native", "docker":
			return explicit, nil
		default:
			return "", fmt.Errorf("不支持的 --deploy-mode %q（仅支持 native/docker）", flagVal)
		}
	}
	rawManifest, err := os.ReadFile(filepath.Join(rootDir, "manifest.json"))
	if err == nil {
		var m struct {
			DeployMode string `json:"deploy_mode"`
		}
		if json.Unmarshal(rawManifest, &m) == nil {
			switch strings.ToLower(strings.TrimSpace(m.DeployMode)) {
			case "docker":
				return "docker", nil
			case "native":
				return "native", nil
			}
		}
	}
	return "native", nil
}

func printGateColumn(title string, col gateColumn) {
	status := "PASS"
	if !col.Passed {
		status = "BLOCKED"
	}
	fmt.Printf("\n[%s] %s（阻断 %d | 提示 %d）\n", status, title, len(col.Blockers), len(col.Warnings))
	for _, b := range col.Blockers {
		fmt.Printf("  [BLOCK] %s: %s\n", b.Code, b.Detail)
	}
	for _, w := range col.Warnings {
		fmt.Printf("  [WARN]  %s: %s\n", w.Code, w.Detail)
	}
}

func fileExistsNonEmpty(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir() && st.Size() > 0
}

func checkInstallable(rootDir, effectiveVer string) gateColumn {
	return checkInstallableWithMode(rootDir, effectiveVer, "native")
}

func checkInstallableWithMode(rootDir, effectiveVer, deployMode string) gateColumn {
	col := gateColumn{Name: "工程可安装", Blockers: []gateFinding{}, Warnings: []gateFinding{}}
	block := func(code, detail string) {
		col.Blockers = append(col.Blockers, gateFinding{Code: code, Detail: detail})
	}

	// 1. 必需二进制（5 个）
	for _, bin := range []string{"core-api", "worker", "edge-router", "analytics-worker", "linketic-cli"} {
		p := filepath.Join(rootDir, "bin", bin)
		if !fileExistsNonEmpty(p) && !fileExistsNonEmpty(p+".exe") {
			block("MISSING_BIN_"+strings.ToUpper(strings.ReplaceAll(bin, "-", "_")), fmt.Sprintf("缺少必需二进制文件: bin/%s", bin))
		}
	}

	// 2. manifest.json 与 schema 核对
	var manifest struct {
		Version             string   `json:"version"`
		TargetSchemaVersion int      `json:"target_schema_version"`
		ExpectedSchema      int      `json:"expected_schema"`
		DeployMode          string   `json:"deploy_mode"`
		Components          []string `json:"components"`
		Commit              string   `json:"commit"`
	}
	manifestPath := filepath.Join(rootDir, "manifest.json")
	rawManifest, err := os.ReadFile(manifestPath)
	if err != nil {
		block("MISSING_MANIFEST", "缺少发行包元数据 manifest.json")
	} else if json.Unmarshal(rawManifest, &manifest) != nil || strings.TrimSpace(manifest.Version) == "" {
		block("INVALID_MANIFEST", "manifest.json 格式无效或缺少 version")
	} else {
		if strings.TrimSpace(manifest.Commit) == "" {
			block("MANIFEST_MISSING_COMMIT", "manifest.json 缺少 commit 字段")
		}
		if effectiveVer != "" && manifest.Version != effectiveVer {
			block("MANIFEST_VERSION_MISMATCH", fmt.Sprintf("manifest 版本 (%s) 与生效版本 (%s) 不一致", manifest.Version, effectiveVer))
		}
		if manifest.TargetSchemaVersion > 0 && manifest.ExpectedSchema > 0 && manifest.TargetSchemaVersion != manifest.ExpectedSchema {
			block("SCHEMA_VERSION_MISMATCH", fmt.Sprintf("manifest target_schema_version=%d 与 expected_schema=%d 不一致", manifest.TargetSchemaVersion, manifest.ExpectedSchema))
		}
	}

	// 3. 数据库迁移文件（绝不跳过缺失目录）
	migs, err := loadMigrationFiles(filepath.Join(rootDir, "db", "postgres"))
	if err != nil || len(migs) == 0 {
		block("MISSING_PG_MIGRATIONS", "缺少 db/postgres/*.sql 迁移文件")
	} else {
		highest := migs[len(migs)-1].Version
		manifestSchema := manifest.TargetSchemaVersion
		if manifestSchema == 0 {
			manifestSchema = manifest.ExpectedSchema
		}
		if manifestSchema > 0 && manifestSchema != highest {
			block("SCHEMA_VERSION_MISMATCH", fmt.Sprintf("manifest target_schema_version=%d 与 db/postgres 最高编号 %d 不一致", manifestSchema, highest))
		}
		if highest < version.ExpectedSchema {
			block("MIGRATIONS_INCOMPLETE", fmt.Sprintf("db/postgres 最高编号 (%d) 低于程序期望 (%d)", highest, version.ExpectedSchema))
		}
	}
	if !fileExistsNonEmpty(filepath.Join(rootDir, "db", "clickhouse", "001_analytics.sql")) {
		block("MISSING_CH_MIGRATION", "缺少 db/clickhouse/001_analytics.sql")
	}
	if !fileExistsNonEmpty(filepath.Join(rootDir, "db", "clickhouse", "002_analytics_status_geo.sql")) {
		block("MISSING_CH_MIGRATION", "缺少 db/clickhouse/002_analytics_status_geo.sql")
	}

	// 4. 邮件模板、法律文档与套餐文件
	for _, rel := range []string{
		"product/mail/catalog.json",
		"product/mail/layout.html",
		"product/mail/layout.txt",
		"product/plans.json",
	} {
		if !fileExistsNonEmpty(filepath.Join(rootDir, filepath.FromSlash(rel))) {
			block("MISSING_PRODUCT_ASSET", fmt.Sprintf("缺少必需产品资产: %s", rel))
		}
	}
	legalDir := filepath.Join(rootDir, "product", "legal")
	legalEntries, lErr := os.ReadDir(legalDir)
	legalCount := 0
	if lErr == nil {
		for _, e := range legalEntries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".md") && e.Name() != "README.md" {
				legalCount++
			}
		}
	}
	if legalCount < 9 {
		block("MISSING_LEGAL_DOCS", fmt.Sprintf("product/legal/ 法律文档不足 9 份（当前=%d）", legalCount))
	}

	// 5. 三端静态产物（docker 模式优先检查镜像真实目录 static-src/<app>/index.html，兼容 static/<app>/index.html）
	for _, app := range []string{"web", "dashboard", "admin"} {
		if deployMode == "docker" {
			cands := []string{
				filepath.ToSlash(filepath.Join("static-src", app, "index.html")),
				filepath.ToSlash(filepath.Join("static", app, "index.html")),
			}
			found := false
			for _, rel := range cands {
				if fileExistsNonEmpty(filepath.Join(rootDir, filepath.FromSlash(rel))) {
					found = true
					break
				}
			}
			if !found {
				block("MISSING_STATIC_"+strings.ToUpper(app), fmt.Sprintf("缺少前端静态入口: %s", strings.Join(cands, " 或 ")))
			}
			continue
		}
		if !fileExistsNonEmpty(filepath.Join(rootDir, "static", app, "index.html")) {
			block("MISSING_STATIC_"+strings.ToUpper(app), fmt.Sprintf("缺少前端静态入口: static/%s/index.html", app))
		}
	}

	// 6. 原生运维脚本与模板（仅 native 模式校验，兼容打包目录 ops/* 与安装后根目录）
	if deployMode != "docker" {
		checkAny := func(code, label string, cands ...string) {
			for _, c := range cands {
				if fileExistsNonEmpty(filepath.Join(rootDir, filepath.FromSlash(c))) {
					return
				}
			}
			block(code, fmt.Sprintf("缺少运维组件 %s（检查路径: %s）", label, strings.Join(cands, " 或 ")))
		}
		checkAny("MISSING_INSTALL_SH", "install.sh", "ops/install.sh", "install.sh")
		checkAny("MISSING_LINKETICCTL", "linketicctl", "ops/linketicctl", "linketicctl")
		checkAny("MISSING_UPGRADE_SH", "linketic-upgrade.sh", "ops/upgrade/linketic-upgrade.sh", "upgrade/linketic-upgrade.sh")
		checkAny("MISSING_NATIVE_TEMPLATES", "README-站长必读.txt", "README-站长必读.txt", "ops/native/README-站长必读.txt")
	}

	col.Passed = len(col.Blockers) == 0
	return col
}

func checkStaging(getEnv func(string) string) gateColumn {
	col := gateColumn{Name: "测试服可用", Blockers: []gateFinding{}, Warnings: []gateFinding{}}
	block := func(code, detail string) {
		col.Blockers = append(col.Blockers, gateFinding{Code: code, Detail: detail})
	}
	warn := func(code, detail string) {
		col.Warnings = append(col.Warnings, gateFinding{Code: code, Detail: detail})
	}

	appEnv := getEnv("APP_ENV")
	if appEnv == "" {
		block("EMPTY_APP_ENV", "缺少 APP_ENV 配置")
	}
	if getEnv("DEV_SECRETS_PATH") != "" {
		block("DEV_SECRETS_PATH_SET", "测试/预发环境禁止设置 DEV_SECRETS_PATH")
	}
	for _, k := range []string{"POSTGRES_DSN", "REDIS_URL"} {
		if getEnv(k) == "" {
			block("MISSING_"+k, fmt.Sprintf("缺少必需依赖连接配置 %s", k))
		}
	}
	for _, k := range []string{"SESSION_SECRET", "ANALYTICS_DAILY_KEY"} {
		v := getEnv(k)
		if v == "" {
			block("MISSING_"+k, fmt.Sprintf("缺少必需密钥 %s", k))
		} else if len(v) < 32 {
			block("WEAK_"+k, fmt.Sprintf("%s 长度必须 >= 32", k))
		}
	}
	fk := getEnv("FIELD_ENCRYPTION_KEY")
	if fk == "" {
		block("MISSING_FIELD_ENCRYPTION_KEY", "缺少必需密钥 FIELD_ENCRYPTION_KEY")
	} else if kb, err := crypto.DecodeKey(fk); err != nil || len(kb) != 32 {
		block("INVALID_FIELD_ENCRYPTION_KEY", "FIELD_ENCRYPTION_KEY 必须为 32 字节（base64 或 64 位 hex）")
	}
	for _, k := range []string{"WEB_ORIGIN", "APP_ORIGIN", "STAFF_ORIGIN", "SHORT_HOST"} {
		if getEnv(k) == "" {
			block("MISSING_"+k, fmt.Sprintf("缺少必需域名配置 %s", k))
		}
	}
	if strings.EqualFold(getEnv("ALLOW_REAL_EMAIL"), "true") && appEnv != "production" {
		warn("STAGING_REAL_EMAIL_ENABLED", "非生产环境已开启 ALLOW_REAL_EMAIL=true，请确认仅在明确联调期内使用")
	}
	col.Passed = len(col.Blockers) == 0
	return col
}

func checkProduction(rootDir string, getEnv func(string) string, effectiveVer string, approved bool) gateColumn {
	col := gateColumn{Name: "允许生产开放", Blockers: []gateFinding{}, Warnings: []gateFinding{}}
	block := func(code, detail string) {
		col.Blockers = append(col.Blockers, gateFinding{Code: code, Detail: detail})
	}
	warn := func(code, detail string) {
		col.Warnings = append(col.Warnings, gateFinding{Code: code, Detail: detail})
	}

	if getEnv("APP_ENV") != "production" {
		block("APP_ENV_NOT_PRODUCTION", fmt.Sprintf("当前 APP_ENV=%q（生产开放必须为 production）", getEnv("APP_ENV")))
	}
	for _, key := range []string{"AUTH_MODE", "THREAT_MODE", "BILLING_MODE", "DOMAIN_MODE", "MAIL_MODE", "FILESCAN_MODE"} {
		val := strings.ToLower(getEnv(key))
		if val == "" {
			block("EMPTY_"+key, fmt.Sprintf("缺少必需适配器配置 %s", key))
		} else if unsafeModes[val] {
			block("UNSAFE_"+key, fmt.Sprintf("生产环境严禁使用模拟适配器 %s=%s", key, val))
		}
	}
	if getEnv("DEV_SECRETS_PATH") != "" {
		block("DEV_SECRETS_PATH_SET", "生产环境严禁设置 DEV_SECRETS_PATH")
	}
	for _, key := range []string{"SESSION_SECRET", "FIELD_ENCRYPTION_KEY", "ANALYTICS_DAILY_KEY"} {
		val := getEnv(key)
		if val == "" {
			block("MISSING_"+key, fmt.Sprintf("生产环境缺少必需密钥 %s", key))
		} else if len(val) < 32 || reWeakSecretWord.MatchString(val) {
			block("WEAK_"+key, fmt.Sprintf("%s 长度不足 32 或疑似占位/弱密钥", key))
		} else if key == "FIELD_ENCRYPTION_KEY" {
			if decoded, err := crypto.DecodeKey(val); err != nil || len(decoded) != 32 {
				block("INVALID_FIELD_ENCRYPTION_KEY", "FIELD_ENCRYPTION_KEY 必须解码为 32 字节（base64 或 64 位 hex）")
			}
		}
	}
	if !strings.EqualFold(getEnv("COOKIE_SECURE"), "true") {
		block("INSECURE_COOKIE", "生产环境必须设置 COOKIE_SECURE=true")
	}
	for _, key := range []string{"POSTGRES_DSN", "REDIS_URL", "SHORT_HOST"} {
		if getEnv(key) == "" {
			block("MISSING_"+key, fmt.Sprintf("生产环境缺少必需配置 %s", key))
		}
	}
	for _, key := range []string{"WEB_ORIGIN", "APP_ORIGIN", "STAFF_ORIGIN"} {
		val := getEnv(key)
		if val == "" {
			block("MISSING_"+key, fmt.Sprintf("缺少必需 Origin 配置 %s", key))
			continue
		}
		if !strings.HasPrefix(strings.ToLower(val), "https://") {
			block("NON_HTTPS_"+key, fmt.Sprintf("%s=%s 必须使用 https://", key, val))
		}
		if reLocalOrTestURL.MatchString(val) {
			block("TEST_ORIGIN_"+key, fmt.Sprintf("%s=%s 仍使用本地/测试域名", key, val))
		}
	}
	for _, key := range []string{"SHORT_HOST", "FILE_HOST", "SAAS_TARGET"} {
		val := getEnv(key)
		if val != "" && reLocalOrTestURL.MatchString(val) {
			block("TEST_HOST_"+key, fmt.Sprintf("%s=%s 仍使用本地或测试占位域名", key, val))
		}
	}

	// 法律草案占位符检查（文件缺失也必须失败，绝不跳过）
	legalDir := filepath.Join(rootDir, "product", "legal")
	entries, err := os.ReadDir(legalDir)
	if err != nil {
		block("LEGAL_DIR_MISSING", "无法读取 product/legal/ 目录")
	} else {
		unresolvedCount := 0
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") || e.Name() == "README.md" {
				continue
			}
			b, rErr := os.ReadFile(filepath.Join(legalDir, e.Name()))
			if rErr != nil {
				continue
			}
			if reLegalPlaceholder.Match(b) {
				unresolvedCount++
			}
		}
		if unresolvedCount > 0 {
			block("LEGAL_DRAFT_UNRESOLVED", fmt.Sprintf("仍有 %d 份法律文本含未确认占位符 ({{...}})，未经法务审签不得公开发布", unresolvedCount))
		}
	}

	// 套餐批准状态检查（文件缺失或非法必须失败）
	plansPath := filepath.Join(rootDir, "product", "plans.json")
	rawPlans, err := os.ReadFile(plansPath)
	if err != nil {
		block("PLANS_FILE_MISSING", "缺少 product/plans.json，无法校验套餐审批状态")
	} else {
		var plans []map[string]any
		if json.Unmarshal(rawPlans, &plans) != nil || len(plans) == 0 {
			block("PLANS_FILE_INVALID", "product/plans.json 格式无效或为空")
		} else {
			unpub := 0
			for _, p := range plans {
				pubAt, _ := p["published_at"].(string)
				appr, _ := p["approved"].(bool)
				if strings.TrimSpace(pubAt) == "" && !appr {
					unpub++
				}
			}
			if unpub > 0 {
				block("PLANS_DRAFT_ONLY", fmt.Sprintf("product/plans.json 中 %d 档套餐仍为未批准草案", unpub))
			}
		}
	}

	// 正式品牌母版 Logo
	brandOK := false
	for _, rel := range []string{
		"static/web/brand-logo.svg",
		"static/web/logo-master.svg",
		"static-src/web/brand-logo.svg",
		"static-src/web/logo-master.svg",
		"apps/web/public/brand-logo.svg",
		"apps/web/public/logo-master.svg",
		"product/ui/logo-master.svg",
	} {
		if fileExistsNonEmpty(filepath.Join(rootDir, filepath.FromSlash(rel))) {
			brandOK = true
			break
		}
	}
	if !brandOK {
		block("BRAND_MASTER_MISSING", "未检测到正式品牌母版 Logo 文件（当前仍为临时文字标）")
	}

	// 生效版本与生产审批
	if effectiveVer != "" {
		rawMan, mErr := os.ReadFile(filepath.Join(rootDir, "manifest.json"))
		if mErr == nil {
			var m struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(rawMan, &m) == nil && m.Version != "" && m.Version != effectiveVer {
				block("EFFECTIVE_VERSION_MISMATCH", fmt.Sprintf("生效版本 (%s) 与发行包版本 (%s) 不一致", effectiveVer, m.Version))
			}
		}
	}
	if !approved {
		block("PRODUCTION_NOT_APPROVED", "缺少正式生产开放批准（需设置 PRODUCTION_APPROVED=true 或传入 --approved）")
	}

	for _, key := range []string{"ALLOW_REAL_EMAIL", "ALLOW_EXTERNAL_PUBLISH", "ALLOW_PAID_CHECKOUT"} {
		if !strings.EqualFold(getEnv(key), "true") {
			warn("FLAG_DISABLED_"+key, fmt.Sprintf("%s 未开启（获准前应保持 false）", key))
		}
	}

	col.Passed = len(col.Blockers) == 0
	return col
}
