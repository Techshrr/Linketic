package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/password"
)

var (
	adminStdin           io.Reader = os.Stdin
	adminStderr          io.Writer = os.Stderr
	isInteractiveStdin             = defaultIsInteractiveStdin
	hiddenPasswordReader           = promptHidden
)

func defaultIsInteractiveStdin() bool {
	fi, err := os.Stdin.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

func cmdAdmin(args []string) error {
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(`用法:
  linketic-cli admin init    [--env-file <path>] [--email <email>] [--display-name <name>] [--password-stdin|--password-file <path>|--password <pwd>]
  linketic-cli admin recover --env-file <path> --email <email> --reason <审计原因> [--reactivate] [--revoke-sessions=true] [--password-stdin|--password-file <path>]

安全约定:
  - 交互终端未传 --email 或密码参数时，admin init 会自动进入简体中文交互引导，并在输入密码时隐藏回显。
  - 自动化/非交互场景推荐使用 --password-stdin 或 --password-file（权限 0600），尽量避免 --password 明文留在 shell 历史。
  - admin init 仅允许首次创建首位 super_admin；若已存在任何 super_admin 将立即拒绝。
  - admin recover 仅允许恢复已有 super_admin，必须提供 --reason，默认撤销该账号全部旧会话并写入 audit_log。
  - 任何输出与审计记录均不包含明文口令。`)
		return nil
	}
	switch args[0] {
	case "init":
		return cmdAdminInit(args[1:])
	case "recover":
		return cmdAdminRecover(args[1:])
	default:
		return fmt.Errorf("未知 admin 子命令 %q（仅支持 init 或 recover）", args[0])
	}
}

func cmdAdminInit(args []string) error {
	fs := flag.NewFlagSet("admin init", flag.ContinueOnError)
	fs.SetOutput(adminStderr)
	envFile := fs.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	email := fs.String("email", "", "首位超级管理员邮箱（交互终端可省略并按提示输入）")
	displayName := fs.String("display-name", "超级管理员", "显示名称")
	pwFlag := fs.String("password", "", "超级管理员密码（非交互场景建议改用 --password-stdin 或 --password-file）")
	pwStdin := fs.Bool("password-stdin", false, "从标准输入读取密码（第一行，不回显）")
	pwFile := fs.String("password-file", "", "从受保护文件读取密码（建议权限 0600）")
	asJSON := fs.Bool("json", false, "以 JSON 格式输出结果")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	displayEmail, emailKey, plainPW, err := resolveAdminInitCredentials(*email, *pwFlag, *pwStdin, *pwFile)
	if err != nil {
		return err
	}
	fileVals, err := loadEnvFile(*envFile)
	if err != nil {
		return err
	}
	dsn := envLookupFileFirst(fileVals, "POSTGRES_DSN", "")
	if dsn == "" {
		return errors.New("缺少 POSTGRES_DSN，请通过 --env-file 或环境变量提供")
	}

	if err := password.ValidatePolicy(plainPW); err != nil {
		return err
	}
	if password.ContainsEmailLocal(plainPW, displayEmail) {
		return errors.New("密码不能包含邮箱本地部分，请更换更复杂的强密码")
	}
	phc, err := password.Hash(plainPW)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := openCLIDB(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("开启事务失败: %s", redactSensitive(err.Error()))
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 事务级咨询锁防并发二次初始化
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(72849103)`); err != nil {
		return fmt.Errorf("获取初始化锁失败: %s", redactSensitive(err.Error()))
	}

	var superCount int64
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM staff WHERE role = 'super_admin'`).Scan(&superCount); err != nil {
		return fmt.Errorf("查询现有管理员失败: %s", redactSensitive(err.Error()))
	}
	if superCount > 0 {
		return errors.New("已存在超级管理员，拒绝二次初始化；如需重置或恢复请使用 linketic-cli admin recover")
	}

	var emailExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM staff WHERE email_key = $1)`, emailKey).Scan(&emailExists); err != nil {
		return fmt.Errorf("检查邮箱唯一性失败: %s", redactSensitive(err.Error()))
	}
	if emailExists {
		return errors.New("该邮箱已绑定其他员工账号，拒绝覆盖")
	}

	name := strings.TrimSpace(*displayName)
	if name == "" {
		name = "超级管理员"
	}
	staffID := id.NewV7()
	subject := "local-admin:" + emailKey
	if _, err := tx.Exec(ctx, `
		INSERT INTO staff (id, sso_subject, role, active, email, email_key, display_name, password_hash, updated_at)
		VALUES ($1, $2, 'super_admin', true, $3, $4, $5, $6, now())
	`, staffID, subject, displayEmail, emailKey, name, phc); err != nil {
		return fmt.Errorf("创建超级管理员失败: %s", redactSensitive(err.Error()))
	}

	facts, _ := json.Marshal(map[string]any{
		"email_masked": maskEmail(displayEmail),
		"role":         "super_admin",
		"method":       "linketic-cli admin init",
	})
	if _, err := tx.Exec(ctx, `
		INSERT INTO audit_log (id, workspace_id, actor_kind, actor_id, event, object_kind, object_id, request_id, facts)
		VALUES ($1, NULL, 'cli', NULL, 'staff.super_admin_initialized', 'staff', $2, 'cli-admin-init', $3::jsonb)
	`, id.NewV7(), staffID, string(facts)); err != nil {
		return fmt.Errorf("写入初始化审计失败: %s", redactSensitive(err.Error()))
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("提交事务失败: %s", redactSensitive(err.Error()))
	}

	out := map[string]any{
		"ok":           true,
		"staff_id":     staffID.String(),
		"email_masked": maskEmail(displayEmail),
		"role":         "super_admin",
		"action":       "initialized",
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}
	fmt.Printf("首位超级管理员创建成功（ID=%s，邮箱=%s，角色=super_admin）。\n", staffID, maskEmail(displayEmail))
	fmt.Println("已记录审计事件 staff.super_admin_initialized（口令未打印、未落盘明文）。")
	return nil
}

func cmdAdminRecover(args []string) error {
	fs := flag.NewFlagSet("admin recover", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	envFile := fs.String("env-file", "", "环境配置文件路径（如 /opt/linketic/.env）")
	email := fs.String("email", "", "待恢复的超级管理员邮箱（必填）")
	reason := fs.String("reason", "", "受审计恢复原因（必填，至少 2 个字符）")
	reactivate := fs.Bool("reactivate", false, "同时重新启用被停用的账号")
	revokeSessions := fs.Bool("revoke-sessions", true, "撤销该管理员全部现有后台会话")
	pwStdin := fs.Bool("password-stdin", false, "从标准输入读取新密码（第一行，不回显）")
	pwFile := fs.String("password-file", "", "从受保护文件读取新密码（建议权限 0600）")
	asJSON := fs.Bool("json", false, "以 JSON 格式输出结果")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	displayEmail, emailKey, ok := normalizeEmail(*email)
	if !ok {
		return errors.New("请提供有效的超级管理员邮箱（--email）")
	}
	cleanReason := strings.TrimSpace(*reason)
	if len([]rune(cleanReason)) < 2 {
		return errors.New("请提供受审计恢复原因（--reason）")
	}
	fileVals, err := loadEnvFile(*envFile)
	if err != nil {
		return err
	}
	dsn := envLookupFileFirst(fileVals, "POSTGRES_DSN", "")
	if dsn == "" {
		return errors.New("缺少 POSTGRES_DSN，请通过 --env-file 或环境变量提供")
	}

	plainPW, err := readSecretPassword(*pwStdin, *pwFile, true)
	if err != nil {
		return err
	}
	if password.ContainsEmailLocal(plainPW, displayEmail) {
		return errors.New("新密码不能包含邮箱本地部分，请更换更复杂的强密码")
	}
	phc, err := password.Hash(plainPW)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := openCLIDB(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("开启事务失败: %s", redactSensitive(err.Error()))
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var staffID uuid.UUID
	var role string
	var wasActive bool
	err = tx.QueryRow(ctx, `
		SELECT id, role, active FROM staff WHERE email_key = $1 FOR UPDATE
	`, emailKey).Scan(&staffID, &role, &wasActive)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("未找到邮箱对应的管理员账号: %s", maskEmail(displayEmail))
	}
	if err != nil {
		return fmt.Errorf("查询管理员账号失败: %s", redactSensitive(err.Error()))
	}
	if role != "super_admin" {
		return errors.New("安全限制：admin recover 仅用于恢复 super_admin 账号，普通员工请在运营后台由超管重置")
	}

	newActive := wasActive || *reactivate
	if _, err := tx.Exec(ctx, `
		UPDATE staff
		SET password_hash = $2, active = $3, updated_at = now()
		WHERE id = $1
	`, staffID, phc, newActive); err != nil {
		return fmt.Errorf("更新超级管理员密码失败: %s", redactSensitive(err.Error()))
	}

	var revokedCount int64
	if *revokeSessions {
		tag, rErr := tx.Exec(ctx, `
			UPDATE staff_sessions SET revoked_at = now()
			WHERE staff_id = $1 AND revoked_at IS NULL
		`, staffID)
		if rErr != nil {
			return fmt.Errorf("撤销旧会话失败: %s", redactSensitive(rErr.Error()))
		}
		revokedCount = tag.RowsAffected()
	}

	facts, _ := json.Marshal(map[string]any{
		"email_masked":     maskEmail(displayEmail),
		"reason":           cleanReason,
		"reactivated":      !wasActive && newActive,
		"revoked_sessions": revokedCount,
		"method":           "linketic-cli admin recover",
	})
	if _, err := tx.Exec(ctx, `
		INSERT INTO audit_log (id, workspace_id, actor_kind, actor_id, event, object_kind, object_id, request_id, facts)
		VALUES ($1, NULL, 'cli', NULL, 'staff.super_admin_recovered', 'staff', $2, 'cli-admin-recover', $3::jsonb)
	`, id.NewV7(), staffID, string(facts)); err != nil {
		return fmt.Errorf("写入恢复审计失败: %s", redactSensitive(err.Error()))
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("提交事务失败: %s", redactSensitive(err.Error()))
	}

	out := map[string]any{
		"ok":               true,
		"staff_id":         staffID.String(),
		"email_masked":     maskEmail(displayEmail),
		"role":             role,
		"active":           newActive,
		"revoked_sessions": revokedCount,
		"action":           "recovered",
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}
	fmt.Printf("超级管理员恢复完成（ID=%s，邮箱=%s，已撤销旧会话=%d，启用状态=%v）。\n", staffID, maskEmail(displayEmail), revokedCount, newActive)
	fmt.Println("已记录审计事件 staff.super_admin_recovered（口令未打印、未落盘明文）。")
	return nil
}

func openCLIDB(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("解析 POSTGRES_DSN 失败: %s", redactSensitive(err.Error()))
	}
	cfg.MaxConns = 2
	if cfg.ConnConfig.RuntimeParams == nil {
		cfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	cfg.ConnConfig.RuntimeParams["TimeZone"] = "UTC"
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("连接 PostgreSQL 失败: %s", redactSensitive(err.Error()))
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("PostgreSQL 不可达: %s", redactSensitive(err.Error()))
	}
	return pool, nil
}

func normalizeEmail(raw string) (display, key string, ok bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 5 || len(s) > 254 || strings.ContainsAny(s, " \t\r\n") {
		return "", "", false
	}
	at := strings.LastIndex(s, "@")
	if at <= 0 || at >= len(s)-3 {
		return "", "", false
	}
	local := s[:at]
	domain := strings.ToLower(s[at+1:])
	if !strings.Contains(domain, ".") {
		return "", "", false
	}
	return local + "@" + domain, strings.ToLower(local) + "@" + domain, true
}

func maskEmail(email string) string {
	at := strings.IndexByte(email, '@')
	if at <= 1 {
		return "***" + email[at:]
	}
	if at == 2 {
		return email[:1] + "*" + email[at:]
	}
	return email[:1] + "***" + email[at-1:]
}

const adminInitNonInteractiveUsage = "用法示例：linketic-cli admin init --env-file /opt/linketic/.env --email admin@example.com --password-stdin（或使用 --password-file <path> / --password <pwd>）"

// resolveAdminInitCredentials 解析 admin init 所需的邮箱与密码：
// 1. 保持 --email / --password / --password-stdin / --password-file 完全向后兼容；
// 2. 交互终端下未传 --email 或未传密码来源时，优雅提供简体中文交互提示；
// 3. 非交互终端下缺参时返回清晰简体中文用法说明。
func resolveAdminInitCredentials(rawEmail, rawPassword string, pwStdin bool, pwFile string) (displayEmail, emailKey, plainPW string, err error) {
	sourceCount := 0
	if rawPassword != "" {
		sourceCount++
	}
	if pwStdin {
		sourceCount++
	}
	if strings.TrimSpace(pwFile) != "" {
		sourceCount++
	}
	if sourceCount > 1 {
		return "", "", "", errors.New("--password、--password-stdin 与 --password-file 仅能指定其中一种")
	}

	interactive := isInteractiveStdin()
	var lineReader *bufio.Reader
	getReader := func() *bufio.Reader {
		if lineReader == nil {
			lineReader = bufio.NewReader(adminStdin)
		}
		return lineReader
	}

	emailVal := strings.TrimSpace(rawEmail)
	if emailVal == "" {
		if !interactive {
			return "", "", "", errors.New("非交互模式必须提供 --email 超级管理员邮箱。" + adminInitNonInteractiveUsage)
		}
		fmt.Fprint(adminStderr, "请输入首位超级管理员邮箱（如 admin@example.com）: ")
		line, rErr := getReader().ReadString('\n')
		if rErr != nil && strings.TrimSpace(line) == "" {
			return "", "", "", fmt.Errorf("读取超级管理员邮箱失败: %w", rErr)
		}
		emailVal = strings.TrimSpace(line)
	}
	var ok bool
	displayEmail, emailKey, ok = normalizeEmail(emailVal)
	if !ok {
		return "", "", "", errors.New("超级管理员邮箱格式无效，请提供如 admin@example.com 的有效邮箱地址")
	}

	if rawPassword != "" {
		fmt.Fprintln(adminStderr, "提示：已通过 --password 接收密码；生产自动化脚本建议改用 --password-stdin 或 --password-file（权限 0600）以防明文留在命令行历史。")
		return displayEmail, emailKey, rawPassword, nil
	}

	plainPW, err = readSecretPasswordWithReader(pwStdin, pwFile, true, getReader)
	if err != nil {
		return "", "", "", err
	}
	return displayEmail, emailKey, plainPW, nil
}

func readSecretPassword(fromStdin bool, fromFile string, confirmIfTTY bool) (string, error) {
	return readSecretPasswordWithReader(fromStdin, fromFile, confirmIfTTY, nil)
}

func readSecretPasswordWithReader(fromStdin bool, fromFile string, confirmIfTTY bool, existingReader func() *bufio.Reader) (string, error) {
	if fromStdin && strings.TrimSpace(fromFile) != "" {
		return "", errors.New("--password-stdin 与 --password-file 不能同时指定")
	}
	if strings.TrimSpace(fromFile) != "" {
		st, err := os.Stat(fromFile)
		if err != nil {
			return "", fmt.Errorf("无法读取密码文件: %w", err)
		}
		if runtime.GOOS != "windows" && st.Mode().Perm()&0o077 != 0 {
			fmt.Fprintf(adminStderr, "警告：密码文件 %s 权限过于宽松（建议 chmod 0600）\n", fromFile)
		}
		raw, err := os.ReadFile(fromFile)
		if err != nil {
			return "", fmt.Errorf("读取密码文件失败: %w", err)
		}
		pw := strings.TrimRight(string(raw), "\r\n")
		if pw == "" {
			return "", errors.New("密码文件内容为空")
		}
		return pw, nil
	}
	if fromStdin {
		var r *bufio.Reader
		if existingReader != nil {
			r = existingReader()
		} else {
			r = bufio.NewReader(adminStdin)
		}
		line, err := r.ReadString('\n')
		if err != nil && line == "" {
			return "", errors.New("未能从标准输入读取到密码")
		}
		pw := strings.TrimRight(line, "\r\n")
		if pw == "" {
			return "", errors.New("输入的密码为空")
		}
		return pw, nil
	}

	if !isInteractiveStdin() {
		return "", errors.New("当前为非交互式终端，请通过 --password-stdin、--password-file 或 --password 提供密码。" + adminInitNonInteractiveUsage)
	}

	pw1, err := hiddenPasswordReader("请输入强密码（不回显，至少 8 位含大小写/数字/符号）: ")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(pw1) == "" {
		return "", errors.New("密码不能为空")
	}
	if confirmIfTTY {
		pw2, err := hiddenPasswordReader("请再次输入密码确认: ")
		if err != nil {
			return "", err
		}
		if pw1 != pw2 {
			return "", errors.New("两次输入的密码不一致")
		}
	}
	return pw1, nil
}

func promptHidden(prompt string) (string, error) {
	fmt.Fprint(adminStderr, prompt)
	if runtime.GOOS != "windows" {
		if err := exec.Command("stty", "-echo").Run(); err == nil {
			defer func() {
				_ = exec.Command("stty", "echo").Run()
				fmt.Fprintln(adminStderr)
			}()
		}
	}
	reader := bufio.NewReader(adminStdin)
	line, err := reader.ReadString('\n')
	if err != nil && line == "" {
		return "", fmt.Errorf("读取密码失败: %w", err)
	}
	if runtime.GOOS == "windows" {
		fmt.Fprintln(adminStderr)
	}
	return strings.TrimRight(line, "\r\n"), nil
}
