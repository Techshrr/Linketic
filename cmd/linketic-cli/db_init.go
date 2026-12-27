package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
)

type migrationFile struct {
	Version int
	Name    string
	Path    string
}

var (
	reMigPrefix   = regexp.MustCompile(`^([0-9]+)_`)
	reSafePGIdent = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
)

func cmdDBInit(args []string) error {
	fs := flag.NewFlagSet("db-init", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	envFile := fs.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	migDir := fs.String("migrations-dir", "db/postgres", "PostgreSQL 增量迁移目录")
	chDir := fs.String("clickhouse-dir", "db/clickhouse", "ClickHouse 迁移 SQL 目录")
	legalDir := fs.String("legal-dir", "product/legal", "法律条款源文件目录（用于写入占位摘要）")
	migrateDSN := fs.String("migrate-dsn", "", "迁移专用 PostgreSQL DSN（建议优先通过 POSTGRES_MIGRATE_DSN 或 .env 传入）")
	runtimeRole := fs.String("runtime-role", "", "服务运行专用数据库角色（最小权限授权，不授予超级权限）")
	skipCH := fs.Bool("skip-clickhouse", false, "跳过 ClickHouse 表初始化")
	dryRun := fs.Bool("dry-run", false, "仅校验与打印将要执行的步骤，不写入数据库")
	expectedEnv := fs.String("expected-env", "", "校验已有实例的 APP_ENV 是否一致（默认读取配置中的 APP_ENV）")
	expectedDB := fs.String("expected-db", "", "校验目标数据库名是否匹配")
	asJSON := fs.Bool("json", false, "以 JSON 格式输出结果")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	fileVals, err := loadEnvFile(*envFile)
	if err != nil {
		return err
	}

	appEnv := envLookupFileFirst(fileVals, "APP_ENV", "production")
	if strings.TrimSpace(*expectedEnv) != "" {
		appEnv = strings.TrimSpace(*expectedEnv)
	}
	region := envLookupFileFirst(fileVals, "REGION", "global")
	if region != "global" && region != "cn" {
		return fmt.Errorf("REGION 仅允许 global 或 cn，当前=%q", region)
	}
	shortHost := strings.ToLower(envLookupFileFirst(fileVals, "SHORT_HOST", ""))
	fileHost := strings.ToLower(envLookupFileFirst(fileVals, "FILE_HOST", ""))

	dsn := strings.TrimSpace(*migrateDSN)
	if dsn == "" {
		dsn = envLookupFileFirst(fileVals, "POSTGRES_MIGRATE_DSN", "")
	}
	if dsn == "" {
		dsn = envLookupFileFirst(fileVals, "POSTGRES_DSN", "")
	}
	if dsn == "" {
		return errors.New("缺少 POSTGRES_MIGRATE_DSN 或 POSTGRES_DSN")
	}

	rtRole := strings.TrimSpace(*runtimeRole)
	if rtRole == "" {
		rtRole = envLookupFileFirst(fileVals, "POSTGRES_RUNTIME_ROLE", "")
	}
	if rtRole != "" && !reSafePGIdent.MatchString(rtRole) {
		return fmt.Errorf("运行角色名不合法（仅允许小写字母、数字、下划线且不以数字开头）: %q", rtRole)
	}

	meta, err := parseDSNMeta(dsn)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*expectedDB) != "" && meta.Database != strings.TrimSpace(*expectedDB) {
		return fmt.Errorf("数据库名不匹配：目标=%q，期望=%q", meta.Database, *expectedDB)
	}

	migs, err := loadMigrationFiles(*migDir)
	if err != nil {
		return err
	}
	if len(migs) == 0 {
		return fmt.Errorf("迁移目录 %s 未找到任何 *.sql 文件", *migDir)
	}
	highestMig := migs[len(migs)-1].Version

	result := map[string]any{
		"project":         "linketic",
		"env":             appEnv,
		"region":          region,
		"host":            meta.Host,
		"port":            meta.Port,
		"database":        meta.Database,
		"migrate_role":    meta.User,
		"runtime_role":    rtRole,
		"highest_schema":  highestMig,
		"expected_schema": version.ExpectedSchema,
		"dry_run":         *dryRun,
		"applied":         []int{},
		"skipped":         []int{},
	}

	if *dryRun {
		chStatus := "skipped"
		if !*skipCH && (envLookupFileFirst(fileVals, "CLICKHOUSE_DSN", "") != "" || envLookupFileFirst(fileVals, "CLICKHOUSE_HTTP_URL", "") != "") {
			chStatus = "pending_dry_run"
		}
		result["clickhouse"] = chStatus
		result["ok"] = true
		return printDBInitResult(result, *asJSON)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	poolCfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return fmt.Errorf("解析数据库连接串失败: %s", redactSensitive(err.Error()))
	}
	poolCfg.MaxConns = 4
	if poolCfg.ConnConfig.RuntimeParams == nil {
		poolCfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	poolCfg.ConnConfig.RuntimeParams["TimeZone"] = "UTC"

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return fmt.Errorf("创建数据库连接池失败: %s", redactSensitive(err.Error()))
	}
	defer pool.Close()

	if err := pool.Ping(ctx); err != nil {
		return fmt.Errorf("无法连接 PostgreSQL (%s:%s/%s user=%s): %s", meta.Host, meta.Port, meta.Database, meta.User, redactSensitive(err.Error()))
	}

	// 检查非空库身份与安全性
	var curDB, curUser string
	if err := pool.QueryRow(ctx, `SELECT current_database(), current_user`).Scan(&curDB, &curUser); err != nil {
		return fmt.Errorf("查询数据库身份失败: %s", redactSensitive(err.Error()))
	}
	result["database"] = curDB
	result["migrate_role"] = curUser

	existingTables, err := listPublicTables(ctx, pool)
	if err != nil {
		return fmt.Errorf("检查 public 模式表失败: %s", redactSensitive(err.Error()))
	}
	if len(existingTables) > 0 {
		if err := validateExistingDB(ctx, pool, existingTables, appEnv, region, highestMig); err != nil {
			return err
		}
		result["non_empty_verified"] = true
	} else {
		result["non_empty_verified"] = false
	}

	// 确保 Goose 版本表存在
	if err := ensureGooseTable(ctx, pool); err != nil {
		return fmt.Errorf("初始化 goose_db_version 表失败: %s", redactSensitive(err.Error()))
	}

	appliedSet, maxApplied, err := readAppliedVersions(ctx, pool)
	if err != nil {
		return fmt.Errorf("读取 goose_db_version 失败: %s", redactSensitive(err.Error()))
	}
	if maxApplied > highestMig {
		return fmt.Errorf("目标库 schema 版本 (v%d) 高于当前工具迁移最高版本 (v%d)，拒绝降级操作", maxApplied, highestMig)
	}

	appliedList := make([]int, 0)
	skippedList := make([]int, 0)
	for _, mig := range migs {
		if appliedSet[mig.Version] {
			skippedList = append(skippedList, mig.Version)
			continue
		}
		rawSQL, rErr := os.ReadFile(mig.Path)
		if rErr != nil {
			return fmt.Errorf("读取迁移文件 %s 失败: %w", mig.Name, rErr)
		}
		upSQL := extractGooseUpSQL(string(rawSQL))
		if strings.TrimSpace(upSQL) == "" {
			return fmt.Errorf("迁移文件 %s 的 Up 部分为空", mig.Name)
		}
		if err := applyMigrationTx(ctx, pool, mig.Version, upSQL); err != nil {
			return fmt.Errorf("执行迁移 %s (v%d) 失败: %s", mig.Name, mig.Version, redactSensitive(err.Error()))
		}
		appliedList = append(appliedList, mig.Version)
	}
	result["applied"] = appliedList
	result["skipped"] = skippedList

	// 核验基础免费套餐存在（来自 002_plans.sql）
	var hasFreePlan bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM plan_versions WHERE tier = 'free')`).Scan(&hasFreePlan); err != nil {
		return fmt.Errorf("校验基础免费套餐失败: %s", redactSensitive(err.Error()))
	}
	if !hasFreePlan {
		return errors.New("未检测到基础 free 套餐记录，请确认 002_plans.sql 已正确执行")
	}

	// 幂等写入最小基础元数据（严禁写入测试用户、空间或演示订单）
	metaInserted, err := seedBootstrapMetadata(ctx, pool, appEnv, region, shortHost, fileHost, *legalDir)
	if err != nil {
		return fmt.Errorf("写入基础元数据失败: %s", redactSensitive(err.Error()))
	}
	result["bootstrap_meta"] = metaInserted

	// 若指定独立运行角色，授予最小 DML 权限（禁止 SUPERUSER）
	if rtRole != "" && rtRole != curUser {
		if err := grantRuntimeRole(ctx, pool, rtRole); err != nil {
			return fmt.Errorf("授予运行角色 %s 最小权限失败: %s", rtRole, redactSensitive(err.Error()))
		}
		result["runtime_role_granted"] = true
	}

	// 初始化 ClickHouse 分析表
	if *skipCH {
		result["clickhouse"] = "skipped_by_flag"
	} else {
		chStatus, chErr := initClickHouse(ctx, fileVals, *chDir)
		if chErr != nil {
			return fmt.Errorf("ClickHouse 初始化失败: %s", redactSensitive(chErr.Error()))
		}
		result["clickhouse"] = chStatus
	}

	result["ok"] = true
	return printDBInitResult(result, *asJSON)
}

func printDBInitResult(res map[string]any, asJSON bool) error {
	if asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	fmt.Printf("数据库初始化检查完成（项目=%v，环境=%v，区域=%v）\n", res["project"], res["env"], res["region"])
	fmt.Printf("  目标库: %v:%v/%v (迁移角色=%v)\n", res["host"], res["port"], res["database"], res["migrate_role"])
	if rt, _ := res["runtime_role"].(string); rt != "" {
		fmt.Printf("  运行角色: %s (最小权限授权=%v)\n", rt, res["runtime_role_granted"])
	}
	fmt.Printf("  PostgreSQL 迁移: 新应用=%v，已存在跳过=%v，当前最高=v%v\n", res["applied"], res["skipped"], res["highest_schema"])
	fmt.Printf("  ClickHouse 状态: %v\n", res["clickhouse"])
	if res["dry_run"] == true {
		fmt.Println("  模式: dry-run（未执行任何写入）")
	} else {
		fmt.Println("  说明: 仅初始化结构与基础元数据，未导入任何测试用户、空间或演示订单。")
	}
	return nil
}

func loadMigrationFiles(dir string) ([]migrationFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("无法读取迁移目录 %s: %w", dir, err)
	}
	var out []migrationFile
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".sql") {
			continue
		}
		m := reMigPrefix.FindStringSubmatch(e.Name())
		if len(m) != 2 {
			continue
		}
		ver, err := strconv.Atoi(m[1])
		if err != nil || ver <= 0 {
			continue
		}
		out = append(out, migrationFile{
			Version: ver,
			Name:    e.Name(),
			Path:    filepath.Join(dir, e.Name()),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Version != out[j].Version {
			return out[i].Version < out[j].Version
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// extractGooseUpSQL 提取 Goose 迁移文件的 Up 语句，去掉 Down 段与 Goose 注释标记。
func extractGooseUpSQL(content string) string {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	var buf []string
	inUp := true
	for _, line := range lines {
		trim := strings.TrimSpace(line)
		if strings.HasPrefix(trim, "-- +goose Down") {
			inUp = false
			break
		}
		if strings.HasPrefix(trim, "-- +goose Up") ||
			strings.HasPrefix(trim, "-- +goose StatementBegin") ||
			strings.HasPrefix(trim, "-- +goose StatementEnd") {
			continue
		}
		if inUp {
			buf = append(buf, line)
		}
	}
	return strings.Join(buf, "\n")
}

func listPublicTables(ctx context.Context, pool *pgxpool.Pool) (map[string]bool, error) {
	rows, err := pool.Query(ctx, `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]bool)
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func validateExistingDB(ctx context.Context, pool *pgxpool.Pool, tables map[string]bool, appEnv, region string, highestMig int) error {
	// 非空库必须含 Linketic 核心特征表之一，否则极可能是误指了其他项目的数据库。
	if !tables["goose_db_version"] && !tables["plan_versions"] && !tables["workspaces"] {
		return errors.New("安全拦截：目标库非空且不含 Linketic 核心表（goose_db_version/plan_versions/workspaces），疑似误连其他项目数据库，已中止初始化")
	}
	if tables["goose_db_version"] {
		var maxVer int64
		if err := pool.QueryRow(ctx, `SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = true`).Scan(&maxVer); err != nil {
			return fmt.Errorf("校验已有库 goose_db_version 失败: %s", redactSensitive(err.Error()))
		}
		if int(maxVer) > highestMig {
			return fmt.Errorf("安全拦截：目标库 schema 版本 v%d 高于安装包支持版本 v%d，拒绝继续", maxVer, highestMig)
		}
	}
	if tables["system_settings"] {
		var raw []byte
		err := pool.QueryRow(ctx, `SELECT value FROM system_settings WHERE key = 'instance_meta'`).Scan(&raw)
		if err == nil && len(raw) > 0 {
			var meta struct {
				Project string `json:"project"`
				Env     string `json:"env"`
				Region  string `json:"region"`
			}
			if json.Unmarshal(raw, &meta) == nil {
				if meta.Project != "" && meta.Project != "linketic" {
					return fmt.Errorf("安全拦截：已有库项目标识为 %q（期望 linketic）", meta.Project)
				}
				if meta.Env != "" && appEnv != "" && meta.Env != appEnv {
					return fmt.Errorf("安全拦截：已有库环境标识为 %q，与当前期望 APP_ENV=%q 不一致", meta.Env, appEnv)
				}
				if meta.Region != "" && region != "" && meta.Region != region {
					return fmt.Errorf("安全拦截：已有库区域标识为 %q，与当前 REGION=%q 不一致", meta.Region, region)
				}
			}
		} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("校验 instance_meta 失败: %s", redactSensitive(err.Error()))
		}
	}
	return nil
}

func ensureGooseTable(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS goose_db_version (
			id serial PRIMARY KEY,
			version_id bigint NOT NULL,
			is_applied boolean NOT NULL,
			tstamp timestamp NULL DEFAULT now()
		);
	`)
	if err != nil {
		return err
	}
	var cnt int64
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM goose_db_version`).Scan(&cnt); err != nil {
		return err
	}
	if cnt == 0 {
		_, err = pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES (0, true)`)
	}
	return err
}

func readAppliedVersions(ctx context.Context, pool *pgxpool.Pool) (map[int]bool, int, error) {
	rows, err := pool.Query(ctx, `SELECT version_id FROM goose_db_version WHERE is_applied = true`)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	applied := make(map[int]bool)
	maxVer := 0
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			return nil, 0, err
		}
		if v > 0 {
			applied[int(v)] = true
			if int(v) > maxVer {
				maxVer = int(v)
			}
		}
	}
	return applied, maxVer, rows.Err()
}

func applyMigrationTx(ctx context.Context, pool *pgxpool.Pool, ver int, upSQL string) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 使用 simple protocol 支持单文件多条 DDL 及 PL/pgSQL dollar-quoting
	if _, err := tx.Conn().Exec(ctx, upSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, ver); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func seedBootstrapMetadata(ctx context.Context, pool *pgxpool.Pool, appEnv, region, shortHost, fileHost, legalDir string) (map[string]any, error) {
	info := map[string]any{}

	// 1. 写入项目/环境/区域标识（仅首次写入，绝不覆盖已有环境标识）
	metaPayload, _ := json.Marshal(map[string]any{
		"project":         "linketic",
		"env":             appEnv,
		"region":          region,
		"initial_version": version.Version,
		"initialized_at":  time.Now().UTC().Format(time.RFC3339),
	})
	tag, err := pool.Exec(ctx, `
		INSERT INTO system_settings (key, value, version, updated_at)
		VALUES ('instance_meta', $1::jsonb, 1, now())
		ON CONFLICT (key) DO NOTHING
	`, string(metaPayload))
	if err != nil {
		return nil, err
	}
	info["instance_meta_created"] = tag.RowsAffected() > 0

	// 2. 写入系统平台短链/文件域名（仅在配置了合法域名时插入）
	domainsAdded := 0
	for _, d := range []struct {
		Host    string
		Purpose string
	}{
		{Host: shortHost, Purpose: "short"},
		{Host: fileHost, Purpose: "file"},
	} {
		h := strings.ToLower(strings.TrimSpace(d.Host))
		if h == "" || len(h) < 3 || len(h) > 253 {
			continue
		}
		t, dErr := pool.Exec(ctx, `
			INSERT INTO domains (id, workspace_id, hostname, purpose, region, provider, state, verified_at)
			VALUES ($1, NULL, $2, $3, $4, 'platform', 'active', now())
			ON CONFLICT (hostname) DO NOTHING
		`, id.NewV7(), h, d.Purpose, region)
		if dErr != nil {
			return nil, fmt.Errorf("写入系统域名 %s 失败: %w", h, dErr)
		}
		if t.RowsAffected() > 0 {
			domainsAdded++
		}
	}
	info["platform_domains_added"] = domainsAdded

	// 3. 写入法律条款占位版本记录（仅在该文档没有任何记录时写入，标记为 0.0.0-placeholder，非正式签审）
	legalAdded := 0
	for _, doc := range []string{"terms", "privacy", "aup"} {
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM legal_versions WHERE document = $1)`, doc).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			continue
		}
		contentKey := "product/legal/" + doc + ".md"
		body, rErr := os.ReadFile(filepath.Join(legalDir, doc+".md"))
		if rErr != nil {
			body = []byte("Linketic 初始占位法律条款（未经法务签审，禁止用于正式生产对外发布）：" + doc)
		}
		sum := sha256.Sum256(body)
		digestHex := hex.EncodeToString(sum[:])
		if _, iErr := pool.Exec(ctx, `
			INSERT INTO legal_versions (id, document, version, digest, content_key, effective_at)
			VALUES ($1, $2, '0.0.0-placeholder', $3, $4, now())
			ON CONFLICT (document, version) DO NOTHING
		`, id.NewV7(), doc, digestHex, contentKey); iErr != nil {
			return nil, iErr
		}
		legalAdded++
	}
	info["legal_placeholders_added"] = legalAdded

	return info, nil
}

func grantRuntimeRole(ctx context.Context, pool *pgxpool.Pool, role string) error {
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $1)`, role).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("PostgreSQL 角色 %q 不存在，请先创建非超级运行角色", role)
	}
	// 双重防护：绝不自动向运行角色授予 SUPERUSER；仅授最小 DML + 序列使用权
	quoted := `"` + role + `"`
	stmts := []string{
		fmt.Sprintf(`GRANT USAGE ON SCHEMA public TO %s`, quoted),
		fmt.Sprintf(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %s`, quoted),
		fmt.Sprintf(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %s`, quoted),
		fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %s`, quoted),
		fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %s`, quoted),
	}
	for _, stmt := range stmts {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

func initClickHouse(ctx context.Context, fileVals map[string]string, chDir string) (string, error) {
	rawURL := envLookupFileFirst(fileVals, "CLICKHOUSE_HTTP_URL", "")
	chDB := envLookupFileFirst(fileVals, "CLICKHOUSE_DB", "")
	chUser := envLookupFileFirst(fileVals, "CLICKHOUSE_USER", "")
	chPass := envLookupFileFirst(fileVals, "CLICKHOUSE_PASSWORD", "")

	if chDSN := envLookupFileFirst(fileVals, "CLICKHOUSE_DSN", ""); chDSN != "" && rawURL == "" {
		u, err := url.Parse(chDSN)
		if err != nil {
			return "", fmt.Errorf("解析 CLICKHOUSE_DSN 失败: %s", redactSensitive(err.Error()))
		}
		if u.Scheme == "clickhouse" {
			// clickhouse://user:pass@host:9000/db -> 推断 HTTP 8123（若未显式设 CLICKHOUSE_HTTP_URL）
			rawURL = "http://" + u.Hostname() + ":8123"
		} else {
			rawURL = u.Scheme + "://" + u.Host
		}
		if chDB == "" {
			chDB = strings.TrimPrefix(u.Path, "/")
		}
		if chUser == "" && u.User != nil {
			chUser = u.User.Username()
		}
		if chPass == "" && u.User != nil {
			chPass, _ = u.User.Password()
		}
	}

	if rawURL == "" {
		return "not_configured_skipped", nil
	}
	rawURL = strings.TrimRight(rawURL, "/")
	if chDB == "" {
		chDB = "linketic_analytics"
	}
	if !reSafePGIdent.MatchString(chDB) {
		return "", fmt.Errorf("ClickHouse 数据库名不合法: %q", chDB)
	}

	entries, err := os.ReadDir(chDir)
	if err != nil {
		return "", fmt.Errorf("无法读取 ClickHouse 迁移目录 %s: %w", chDir, err)
	}
	var sqlFiles []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			sqlFiles = append(sqlFiles, filepath.Join(chDir, e.Name()))
		}
	}
	sort.Strings(sqlFiles)
	if len(sqlFiles) == 0 {
		return "", fmt.Errorf("ClickHouse 迁移目录 %s 未找到任何 *.sql 文件", chDir)
	}

	client := &http.Client{Timeout: 15 * time.Second}
	execCH := func(targetURL, body string) (string, error) {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewBufferString(body))
		if rErr != nil {
			return "", rErr
		}
		if chUser != "" {
			req.SetBasicAuth(chUser, chPass)
		}
		resp, dErr := client.Do(req)
		if dErr != nil {
			return "", dErr
		}
		defer func() { _ = resp.Body.Close() }()
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return "", fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(redactSensitive(string(respBody))))
		}
		return strings.TrimSpace(string(respBody)), nil
	}

	if _, err := execCH(rawURL+"/", "CREATE DATABASE IF NOT EXISTS "+chDB); err != nil {
		return "", fmt.Errorf("创建 ClickHouse 数据库 %s 失败: %w", chDB, err)
	}
	for _, f := range sqlFiles {
		ddl, rErr := os.ReadFile(f)
		if rErr != nil {
			return "", rErr
		}
		// 逐条按 ; 分隔执行，避免 ClickHouse HTTP 单请求限制
		for _, stmt := range strings.Split(string(ddl), ";") {
			stmt = strings.TrimSpace(stmt)
			if stmt == "" {
				continue
			}
			qURL := fmt.Sprintf("%s/?database=%s", rawURL, url.QueryEscape(chDB))
			if _, err := execCH(qURL, stmt); err != nil {
				return "", fmt.Errorf("执行 ClickHouse %s 失败: %w", filepath.Base(f), err)
			}
		}
	}
	verifyURL := fmt.Sprintf("%s/?database=%s&query=%s", rawURL, url.QueryEscape(chDB), url.QueryEscape("EXISTS TABLE analytics_events"))
	flagStr, err := execCH(verifyURL, "")
	if err != nil || flagStr != "1" {
		return "", fmt.Errorf("ClickHouse analytics_events 表校验失败 (result=%q, err=%v)", flagStr, err)
	}
	if err := verifyClickHouseAnalyticsColumns(execCH, rawURL, chDB); err != nil {
		return "", err
	}
	return fmt.Sprintf("ok (%s, %d files)", chDB, len(sqlFiles)), nil
}

var requiredClickHouseColumns = map[string]string{
	"http_status": "UInt16",
	"outcome":     "LowCardinality(String)",
}

func verifyClickHouseAnalyticsColumns(execCH func(targetURL, body string) (string, error), rawURL, chDB string) error {
	q := fmt.Sprintf(
		"SELECT name, type FROM system.columns WHERE database = '%s' AND table = 'analytics_events' AND name IN ('http_status', 'outcome') FORMAT TabSeparated",
		chDB,
	)
	colURL := fmt.Sprintf("%s/?database=%s&query=%s", rawURL, url.QueryEscape(chDB), url.QueryEscape(q))
	rawCols, err := execCH(colURL, "")
	if err != nil {
		return fmt.Errorf("校验 ClickHouse analytics_events 列结构失败: %w", err)
	}
	found := make(map[string]string, 2)
	for _, line := range strings.Split(strings.TrimSpace(rawCols), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) != 2 {
			continue
		}
		found[strings.TrimSpace(parts[0])] = strings.TrimSpace(parts[1])
	}
	for col, wantType := range requiredClickHouseColumns {
		gotType, ok := found[col]
		if !ok {
			return fmt.Errorf("ClickHouse analytics_events 缺少必需列 %s（期望类型 %s），请检查并执行 002_analytics_status_geo.sql", col, wantType)
		}
		if gotType != wantType {
			return fmt.Errorf("ClickHouse analytics_events 列 %s 类型不匹配（实际 %q，期望 %q）", col, gotType, wantType)
		}
	}
	return nil
}

func cmdClickHouseMigrate(args []string) error {
	fs := flag.NewFlagSet("ch-migrate", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	envFile := fs.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	chDir := fs.String("clickhouse-dir", "db/clickhouse", "ClickHouse 迁移 SQL 目录")
	chDSN := fs.String("dsn", "", "ClickHouse DSN（优先于环境变量与 .env）")
	asJSON := fs.Bool("json", false, "以 JSON 格式输出结果")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}
	fileVals, err := loadEnvFile(*envFile)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*chDSN) != "" {
		if fileVals == nil {
			fileVals = make(map[string]string)
		}
		fileVals["CLICKHOUSE_DSN"] = strings.TrimSpace(*chDSN)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	status, err := initClickHouse(ctx, fileVals, *chDir)
	if err != nil {
		return err
	}
	res := map[string]any{
		"ok":         true,
		"clickhouse": status,
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	fmt.Printf("ClickHouse 迁移与列校验结果: %s\n", status)
	return nil
}
