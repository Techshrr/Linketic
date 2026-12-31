package staff

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/config"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
)

func withNativeExecProbe(t *testing.T, fn func(helperCmd, installRoot string) nativeExecEnv) {
	t.Helper()
	nativeExecProbeMu.Lock()
	prev := nativeExecProbeFunc
	nativeExecProbeFunc = fn
	nativeExecProbeMu.Unlock()
	t.Cleanup(func() {
		nativeExecProbeMu.Lock()
		nativeExecProbeFunc = prev
		nativeExecProbeMu.Unlock()
	})
}

func TestV156ValidateStrictUpgradeTargetVersion(t *testing.T) {
	validCases := []struct {
		raw  string
		want string
	}{
		{"1.5.6", "1.5.6"},
		{"v1.5.6", "1.5.6"},
		{"V1.5.6", "1.5.6"},
		{"  v1.5.6  ", "1.5.6"},
		{"1.6.0-rc.1", "1.6.0-rc.1"},
		{"2.0.0-beta.2", "2.0.0-beta.2"},
	}
	for _, tc := range validCases {
		norm, status, reason := validateStrictUpgradeTargetVersion(tc.raw, "1.5.5")
		if status != "ok" || norm != tc.want || reason != "" {
			t.Fatalf("合法目标版本 %q 校验失败: norm=%q status=%q reason=%q", tc.raw, norm, status, reason)
		}
	}

	// 空值
	for _, raw := range []string{"", "   ", "\t\n"} {
		norm, status, reason := validateStrictUpgradeTargetVersion(raw, "1.5.5")
		if status != "empty" || norm != "" || reason == "" {
			t.Fatalf("空目标版本 %q 期望 status=empty，实际 norm=%q status=%q reason=%q", raw, norm, status, reason)
		}
	}

	// 非法格式 / dev / local / .. / Shell 元字符 / 构建元数据
	invalidCases := []string{
		"dev",
		"local",
		"1.5.6-dev",
		"1.5.6-local",
		"1.5.6-dev.1",
		"../1.5.6",
		"1.5..6",
		"1.5.6-alpha..1",
		"1.5.6-",
		"vv1.5.6",
		"1.5.6;rm -rf /",
		"1.5.6$(id)",
		"1.5.6`id`",
		"1.5.6 | cat /etc/passwd",
		"1.5.6 && echo hi",
		"1.5.6+build.1",
		"1.5",
		"abc",
		"1.5.6\n",
	}
	for _, raw := range invalidCases {
		norm, status, reason := validateStrictUpgradeTargetVersion(raw, "1.5.5")
		if status != "invalid" || norm != "" || reason == "" {
			t.Fatalf("非法目标版本 %q 期望 status=invalid，实际 norm=%q status=%q reason=%q", raw, norm, status, reason)
		}
	}

	// 同版
	if norm, status, reason := validateStrictUpgradeTargetVersion("1.5.5", "1.5.5"); status != "same" || norm != "" || !strings.Contains(reason, "相同") {
		t.Fatalf("同版校验异常: norm=%q status=%q reason=%q", norm, status, reason)
	}
	if norm, status, reason := validateStrictUpgradeTargetVersion("v1.5.5", "1.5.5"); status != "same" || norm != "" || reason == "" {
		t.Fatalf("带 v 同版校验异常: norm=%q status=%q reason=%q", norm, status, reason)
	}

	// 降级必须明确提示独立回滚流程
	norm, status, reason := validateStrictUpgradeTargetVersion("1.5.4", "1.5.5")
	if status != "downgrade" || norm != "" || !strings.Contains(reason, "docker-ctl.sh rollback <旧镜像标签>") {
		t.Fatalf("降级校验异常: norm=%q status=%q reason=%q", norm, status, reason)
	}

	// 当前运行版本非 SemVer（如 dev）时也必须安全拒绝，绝不误放行
	if norm, status, reason := validateStrictUpgradeTargetVersion("1.5.6", "dev"); status != "invalid" || norm != "" || reason == "" {
		t.Fatalf("currentVer=dev 应安全拒绝，实际 norm=%q status=%q reason=%q", norm, status, reason)
	}
}

func TestV156OfflineUpgradeCommandsAndNoFallback(t *testing.T) {
	// 1. 严禁在 targetVer 为空或非法时回退 version.Version 或 "1.0.0"
	for _, badTarget := range []string{"", "   ", "dev", "local", "../1.5.6", "1.5.6-dev", "1.5.6;id", "vv1.5.6"} {
		for _, mode := range []string{sourceModeOffline, sourceModeGitHubPublic, sourceModeGitHubPrivate, sourceModeCustomFeed} {
			gotMode, cmds := buildDockerUpgradeCommandsForSource(badTarget, mode, "Techshrr/Linketic", false, nil)
			if cmds != nil {
				t.Fatalf("target=%q mode=%q 必须返回 nil 命令，绝不得回退版本，实际 gotMode=%q cmds=%#v", badTarget, mode, gotMode, cmds)
			}
		}
		if cmds := buildDockerUpgradeCommands(badTarget); cmds != nil {
			t.Fatalf("buildDockerUpgradeCommands(%q) 必须返回 nil，实际 %#v", badTarget, cmds)
		}
	}

	// 2. 纯离线 1.5.5 -> 1.5.6 三路脚本核验
	mode, cmds := buildDockerUpgradeCommandsForSource("1.5.6", sourceModeOffline, "Techshrr/Linketic", false, nil)
	if mode != dockerUpgradeModeOfflineLocal || len(cmds) != 3 {
		t.Fatalf("offline 1.5.6 应返回 offline_local 和 3 路命令，实际 mode=%q len=%d", mode, len(cmds))
	}
	flavorDirs := map[string]string{
		"bt":       "bt",
		"onepanel": "1panel",
		"linux":    "linux",
	}
	for key, flavor := range flavorDirs {
		script, ok := cmds[key]
		if !ok {
			t.Fatalf("缺少 %s 路命令", key)
		}
		dir := "/opt/linketic-docker/" + flavor
		for _, needle := range []string{
			`VER="1.5.6"`,
			"cd /opt/linketic-docker",
			"verify_pair_strict",
			`linketic-v${VER}-docker-bundle.tar.gz`,
			`linketic-v${VER}-docker-images-amd64.tar.gz`,
			`STAGE_DIR="$(mktemp -d /opt/linketic-docker/.stage-ctl-XXXXXX)"`,
			`tar -xzf "linketic-v${VER}-docker-bundle.tar.gz" --no-same-owner -C "${STAGE_DIR}" "` + flavor + `/docker-ctl.sh"`,
			`cp -p "` + dir + `/docker-ctl.sh" "` + dir + `/docker-ctl.sh.bak.${VER}"`,
			`install -m 0755 "${STAGE_DIR}/` + flavor + `/docker-ctl.sh" "` + dir + `/docker-ctl.sh"`,
			`rm -rf "${STAGE_DIR}"`,
			`cd "` + dir + `"`,
			`bash ./docker-ctl.sh upgrade-local --version "${VER}" --dir /opt/linketic-docker`,
			"bash ./docker-ctl.sh version",
			"bash ./docker-ctl.sh status",
			"bash ./docker-ctl.sh release-gate --mode installable --json",
			"# 失败回滚参考",
		} {
			if !strings.Contains(script, needle) {
				t.Fatalf("offline[%s] 缺少关键指令 %q:\n%s", key, needle, script)
			}
		}
		for _, forbidden := range []string{"curl", "github.com", "--ignore-missing", "docker compose pull", "ghp_", "github_pat_", "Authorization"} {
			if strings.Contains(script, forbidden) {
				t.Fatalf("offline[%s] 不得包含 %q:\n%s", key, forbidden, script)
			}
		}
		if strings.Contains(script, `VER="1.5.5"`) || strings.Contains(script, `VER="1.0.0"`) {
			t.Fatalf("offline[%s] 不得回退旧版或 1.0.0:\n%s", key, script)
		}
	}

	// 3. github_private 查新成功仍返回 offline_local + VER="1.5.6"
	privMode, privCmds := buildDockerUpgradeCommandsForSource("1.5.6", sourceModeGitHubPrivate, "Techshrr/Linketic", false, &upgradeManifest{Version: "1.5.6"})
	if privMode != dockerUpgradeModeOfflineLocal || !strings.Contains(privCmds["linux"], `VER="1.5.6"`) || !strings.Contains(privCmds["linux"], "upgrade-local --version") {
		t.Fatalf("github_private 应返回 offline_local + VER=1.5.6 + upgrade-local，实际 mode=%q script:\n%s", privMode, privCmds["linux"])
	}

	// 4. 若本机有 bash，验证 1.5.6 offline_local 三路脚本语法
	bashBin := ""
	if runtime.GOOS == "windows" {
		if _, err := os.Stat(`D:\Git\usr\bin\bash.exe`); err == nil {
			bashBin = `D:\Git\usr\bin\bash.exe`
		}
	} else if p, err := exec.LookPath("bash"); err == nil {
		bashBin = p
	}
	if bashBin != "" {
		for key, script := range cmds {
			cmd := exec.Command(bashBin, "-n")
			cmd.Stdin = strings.NewReader(script)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("offline[%s] bash -n 语法检查失败: %v\n%s\n脚本:\n%s", key, err, string(out), script)
			}
		}
	}
}

func TestV156EvaluateNativeLiveExecReadiness(t *testing.T) {
	t.Setenv("LINKETIC_DEPLOY_MODE", "native")

	// 1. Docker 模式
	t.Setenv("LINKETIC_DEPLOY_MODE", "docker")
	svcDocker := &Service{Config: config.Config{UpgradeAllowLiveExec: true, UpgradeHelperCmd: "/opt/linketic/ops/upgrade/linketic-upgrade.sh"}}
	if r := svcDocker.evaluateNativeLiveExecReadiness(); r.Ready || r.Mode != "docker_cli_only" || r.BlockedCode != "docker_deploy_mode" {
		t.Fatalf("docker 模式探测结果异常: %+v", r)
	}
	t.Setenv("LINKETIC_DEPLOY_MODE", "native")

	// 2. 总开关关闭
	svcDisabled := &Service{Config: config.Config{UpgradeAllowLiveExec: false, UpgradeHelperCmd: "/opt/linketic/ops/upgrade/linketic-upgrade.sh"}}
	if r := svcDisabled.evaluateNativeLiveExecReadiness(); r.Ready || r.Mode != "ssh_cli_only" || r.BlockedCode != "upgrade_live_disabled" {
		t.Fatalf("upgrade_live_disabled 探测结果异常: %+v", r)
	}

	// 3. 未配置 helper
	svcNoHelper := &Service{Config: config.Config{UpgradeAllowLiveExec: true, UpgradeHelperCmd: "   "}}
	if r := svcNoHelper.evaluateNativeLiveExecReadiness(); r.Ready || r.Mode != "ssh_cli_only" || r.BlockedCode != "helper_not_configured" {
		t.Fatalf("helper_not_configured 探测结果异常: %+v", r)
	}

	// 4. 其余 Linux systemd 边界逐项验证
	baseCfg := config.Config{UpgradeAllowLiveExec: true, UpgradeHelperCmd: "/opt/linketic/ops/upgrade/linketic-upgrade.sh"}
	svc := &Service{Config: baseCfg}
	cases := []struct {
		name      string
		env       nativeExecEnv
		wantReady bool
		wantMode  string
		wantCode  string
	}{
		{
			name: "real_linketic_core_api_service_blocked",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     999,
				NoNewPrivs:               true,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: true,
				InstallRootWritable:      false,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_insufficient_privileges",
		},
		{
			name: "helper_not_exists",
			env: nativeExecEnv{
				GOOS:             "linux",
				HelperExists:     false,
				HelperExecutable: false,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_not_executable",
		},
		{
			name: "helper_not_executable",
			env: nativeExecEnv{
				GOOS:             "linux",
				HelperExists:     true,
				HelperExecutable: false,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_not_executable",
		},
		{
			name: "sandbox_restricted",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     0,
				NoNewPrivs:               true,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: true,
				InstallRootWritable:      true,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_sandbox_restricted",
		},
		{
			name: "install_root_readonly",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     0,
				NoNewPrivs:               false,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: true,
				InstallRootWritable:      false,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_install_root_readonly",
		},
		{
			name: "same_cgroup_unsafe",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     0,
				NoNewPrivs:               false,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: true,
				InstallRootWritable:      true,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_same_cgroup_unsafe",
		},
		{
			name: "external_executor_unverified",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     999,
				NoNewPrivs:               true,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: false,
				InstallRootWritable:      false,
				ExternalExecutorVerified: false,
			},
			wantReady: false,
			wantMode:  "ssh_cli_only",
			wantCode:  "helper_external_executor_unverified",
		},
		{
			name: "external_executor_verified_allowed",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     999,
				NoNewPrivs:               true,
				InSystemd:                true,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: false,
				InstallRootWritable:      false,
				ExternalExecutorVerified: true,
			},
			wantReady: true,
			wantMode:  "helper",
			wantCode:  "",
		},
		{
			name: "custom_stub_non_systemd_allowed",
			env: nativeExecEnv{
				GOOS:                     "linux",
				EUID:                     1000,
				NoNewPrivs:               false,
				InSystemd:                false,
				HelperExists:             true,
				HelperExecutable:         true,
				HelperTargetIsSelfScript: false,
				InstallRootWritable:      true,
				ExternalExecutorVerified: false,
			},
			wantReady: true,
			wantMode:  "helper",
			wantCode:  "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			withNativeExecProbe(t, func(helperCmd, installRoot string) nativeExecEnv {
				return tc.env
			})
			got := svc.evaluateNativeLiveExecReadiness()
			if got.Ready != tc.wantReady || got.Mode != tc.wantMode || got.BlockedCode != tc.wantCode {
				t.Fatalf("结果不符: got=%+v wantReady=%v wantMode=%q wantCode=%q", got, tc.wantReady, tc.wantMode, tc.wantCode)
			}
			if !tc.wantReady {
				if !strings.Contains(got.BlockedReason, "sudo /opt/linketic/ops/linketicctl upgrade / rollback") {
					t.Fatalf("拦截文案必须指引 SSH CLI: %q", got.BlockedReason)
				}
				for _, unsafeHint := range []string{"改为 root", "关闭 ProtectSystem", "NoNewPrivileges=false", "通用 sudo"} {
					if strings.Contains(got.BlockedReason, unsafeHint) {
						t.Fatalf("拦截文案包含危险建议 %q: %q", unsafeHint, got.BlockedReason)
					}
				}
			}
		})
	}
}

func TestV156DefaultNativeExecProbeSmoke(t *testing.T) {
	tmp := t.TempDir()
	missing := filepath.Join(tmp, "missing-helper.sh")
	envMissing := defaultNativeExecProbe(missing, tmp)
	if envMissing.HelperExists || envMissing.HelperExecutable {
		t.Fatalf("不存在的 helper 不得报存在或可执行: %+v", envMissing)
	}
	if !envMissing.InstallRootWritable {
		t.Fatalf("可写临时目录应探测为 InstallRootWritable=true: %+v", envMissing)
	}

	selfScript := filepath.Join(tmp, "linketic-upgrade.sh")
	if err := os.WriteFile(selfScript, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("UPGRADE_EXTERNAL_EXECUTOR_VERIFIED", "true")
	envSelf := defaultNativeExecProbe(selfScript, tmp)
	if !envSelf.HelperExists || !envSelf.HelperExecutable || !envSelf.HelperTargetIsSelfScript || !envSelf.ExternalExecutorVerified {
		t.Fatalf("selfScript 真实探测结果异常: %+v", envSelf)
	}
	if envSelf.GOOS != runtime.GOOS {
		t.Fatalf("GOOS 探测不符: got=%q want=%q", envSelf.GOOS, runtime.GOOS)
	}
}

func TestV156DBUpgradeCheckAndBoundaryHandlers(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()
	svc.Config.UpgradeDir = t.TempDir()
	svc.Config.UpgradeAllowLiveExec = true
	svc.Config.UpgradeHelperCmd = "/opt/linketic/ops/upgrade/linketic-upgrade.sh"
	t.Setenv("LINKETIC_DEPLOY_MODE", "native")

	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock(781234901234567)`); err != nil {
		lockConn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock(781234901234567)`)
		lockConn.Release()
	})

	superID, runWithBakID := id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM upgrade_runs WHERE started_by = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'upgrade'`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
		_ = os.RemoveAll(svc.Config.UpgradeDir)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, 'V156超管')`, superID, "v156-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO upgrade_runs (id, from_version, to_version, source, backup_path, state, started_by, finished_at) VALUES ($1, '1.5.4', '1.5.5', 'upload', '/opt/linketic/backups/b1', 'succeeded', $2, now())`, runWithBakID, superID); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "v156-super-" + sfx}

	// 模拟真实 linketic-core-api.service 受限环境
	withNativeExecProbe(t, func(helperCmd, installRoot string) nativeExecEnv {
		return nativeExecEnv{
			GOOS:                     "linux",
			EUID:                     999,
			NoNewPrivs:               true,
			InSystemd:                true,
			HelperExists:             true,
			HelperExecutable:         true,
			HelperTargetIsSelfScript: true,
			InstallRootWritable:      false,
		}
	})

	// 1. Overview 返回 live_exec_* 字段
	recOv := httptest.NewRecorder()
	svc.HandleGetUpgradeOverview(recOv, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade", nil, pSuper, nil))
	if recOv.Code != http.StatusOK {
		t.Fatalf("overview 失败: %d %s", recOv.Code, recOv.Body.String())
	}
	var ov map[string]any
	_ = json.Unmarshal(recOv.Body.Bytes(), &ov)
	if ov["live_exec_ready"] != false || ov["live_exec_mode"] != "ssh_cli_only" || ov["live_exec_blocked_code"] != "helper_insufficient_privileges" || ov["helper_configured"] != true || ov["upgrade_allow_live_exec"] != true {
		t.Fatalf("overview live_exec 字段异常: %#v", ov)
	}

	// 2. Preflight mode=env 第 5 项 helper 必须报 warn
	recPre := httptest.NewRecorder()
	svc.HandleUpgradePreflight(recPre, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/preflight", map[string]any{"mode": "env"}, pSuper, nil))
	if recPre.Code != http.StatusOK || !strings.Contains(recPre.Body.String(), `"key":"helper"`) || !strings.Contains(recPre.Body.String(), `"status":"warn"`) || !strings.Contains(recPre.Body.String(), "EUID=999") {
		t.Fatalf("preflight helper 项必须 warn 并附真实原因: %d %s", recPre.Code, recPre.Body.String())
	}

	// 3. Execute (!dry_run) 返 409 且零 DB 写入
	var beforeCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM upgrade_runs WHERE started_by = $1`, superID).Scan(&beforeCnt)
	recExec := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recExec, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source":     "upload",
		"to_version": "1.5.6",
		"dry_run":    false,
	}, pSuper, nil))
	if recExec.Code != http.StatusConflict || !strings.Contains(recExec.Body.String(), "helper_insufficient_privileges") {
		t.Fatalf("受限 systemd execute 必须返 409 helper_insufficient_privileges: %d %s", recExec.Code, recExec.Body.String())
	}

	// 4. Rollback 校验 backup_path 后返 409 且附 linketicctl rollback <BACKUP_DIR>，零 DB 写入
	recRB := httptest.NewRecorder()
	svc.HandleRollbackUpgrade(recRB, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/rollback", map[string]any{
		"run_id": runWithBakID.String(),
	}, pSuper, nil))
	var rbErr struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}
	_ = json.Unmarshal(recRB.Body.Bytes(), &rbErr)
	if recRB.Code != http.StatusConflict || rbErr.Code != "helper_insufficient_privileges" || !strings.Contains(rbErr.Detail, "sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>") {
		t.Fatalf("受限 systemd rollback 必须返 409 并指引 CLI: %d %s", recRB.Code, recRB.Body.String())
	}
	var afterCnt int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM upgrade_runs WHERE started_by = $1`, superID).Scan(&afterCnt)
	if afterCnt != beforeCnt {
		t.Fatalf("被拦截的 execute/rollback 绝不得写入 upgrade_runs: before=%d after=%d", beforeCnt, afterCnt)
	}

	// 5. dry_run=true 仍放行
	recDry := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recDry, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source":     "upload",
		"to_version": "1.5.6",
		"dry_run":    true,
	}, pSuper, nil))
	if recDry.Code != http.StatusAccepted {
		t.Fatalf("dry_run=true 应继续放行 202: %d %s", recDry.Code, recDry.Body.String())
	}
	var dryOut map[string]any
	_ = json.Unmarshal(recDry.Body.Bytes(), &dryOut)
	dryID, _ := dryOut["run_id"].(string)
	for i := 0; i < 25; i++ {
		time.Sleep(120 * time.Millisecond)
		var st string
		_ = pool.QueryRow(ctx, `SELECT state FROM upgrade_runs WHERE id = $1`, dryID).Scan(&st)
		if st == "succeeded" || st == "failed" {
			break
		}
	}

	// 6. CheckUpgrade 非法 JSON 与未知字段返 400
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/staff/system/upgrade/check", strings.NewReader("{bad"))
	badReq = badReq.WithContext(withStaff(badReq.Context(), pSuper))
	recBadJSON := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recBadJSON, badReq)
	if recBadJSON.Code != http.StatusBadRequest {
		t.Fatalf("非法 JSON 应返 400: %d %s", recBadJSON.Code, recBadJSON.Body.String())
	}
	recUnknownField := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recUnknownField, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", map[string]any{"extra": "x"}, pSuper, nil))
	if recUnknownField.Code != http.StatusBadRequest {
		t.Fatalf("未知字段应返 400: %d %s", recUnknownField.Code, recUnknownField.Body.String())
	}

	// 7. Offline check：空体 / 同版 / 降级 / 非法 / 合法
	recCfg := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recCfg, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":  "offline",
		"github_repo":  "Techshrr/Linketic",
		"channel":      "stable",
		"feed_url":     "",
		"keep_backups": 3,
	}, pSuper, nil))
	if recCfg.Code != http.StatusOK {
		t.Fatalf("保存 offline 配置失败: %d %s", recCfg.Code, recCfg.Body.String())
	}
	for _, tc := range []struct {
		name      string
		body      any
		wantReady bool
		wantVer   string
	}{
		{"empty_obj", map[string]any{}, false, ""},
		{"same_ver", map[string]any{"target_version": version.Version}, false, ""},
		{"downgrade", map[string]any{"target_version": "1.5.4"}, false, ""},
		{"invalid_dev", map[string]any{"target_version": "dev"}, false, ""},
		{"valid_upgrade", map[string]any{"target_version": "v9.9.9"}, true, "9.9.9"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			svc.HandleCheckUpgrade(rec, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", tc.body, pSuper, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("check 应返 200: %d %s", rec.Code, rec.Body.String())
			}
			var out map[string]any
			_ = json.Unmarshal(rec.Body.Bytes(), &out)
			if out["docker_commands_ready"] != tc.wantReady || out["docker_upgrade_target_version"] != tc.wantVer {
				t.Fatalf("offline check[%s] 响应不符: %#v", tc.name, out)
			}
			if !tc.wantReady {
				if out["docker_upgrade_commands"] != nil || strings.TrimSpace(out["docker_commands_blocked_reason"].(string)) == "" {
					t.Fatalf("offline check[%s] 阻断时必须 commands=nil 且有中文原因: %#v", tc.name, out)
				}
			} else if out["docker_commands_blocked_reason"] != "" || out["docker_upgrade_commands"] == nil {
				t.Fatalf("offline check[%s] 合法时必须下发命令: %#v", tc.name, out)
			}
		})
	}

	// 8. github_private 查新成功返回 offline_local + ready=true；查新失败返错误不退回匿名下载或旧版
	ghTok := "ghp_v156_private_check_secret"
	_, _, apiSrv, cdnSrv, _, _, _, _ := makeMockReleaseFixture(t, "9.9.9", "linux/amd64", 15, ghTok)
	svc.UpgradeGitHubAPIURL = apiSrv.URL + "/repos/Techshrr/Linketic/releases"
	svc.UpgradeHTTPClient = apiSrv.Client()
	recPrivCfg := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recPrivCfg, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":  "github_private",
		"github_repo":  "Techshrr/Linketic",
		"channel":      "stable",
		"feed_url":     "",
		"keep_backups": 3,
		"github_token": ghTok,
	}, pSuper, nil))
	if recPrivCfg.Code != http.StatusOK {
		t.Fatalf("设置 github_private 失败: %d %s", recPrivCfg.Code, recPrivCfg.Body.String())
	}
	reqPrivOK := reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", nil, pSuper, nil)
	reqPrivOK = reqPrivOK.WithContext(withUpgradeAllowTestHosts(withUpgradePlatform(reqPrivOK.Context(), "linux", "amd64"), apiSrv.URL, cdnSrv.URL))
	recPrivOK := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recPrivOK, reqPrivOK)
	if recPrivOK.Code != http.StatusOK {
		t.Fatalf("github_private 查新成功应返 200: %d %s", recPrivOK.Code, recPrivOK.Body.String())
	}
	var privOut map[string]any
	_ = json.Unmarshal(recPrivOK.Body.Bytes(), &privOut)
	if privOut["has_update"] != true || privOut["docker_upgrade_mode"] != dockerUpgradeModeOfflineLocal || privOut["docker_commands_ready"] != true || privOut["docker_upgrade_target_version"] != "9.9.9" {
		t.Fatalf("github_private 查新成功响应不符: %#v", privOut)
	}
	privCmdMap := privOut["docker_upgrade_commands"].(map[string]any)
	if strings.Contains(privCmdMap["linux"].(string), "curl") || strings.Contains(privCmdMap["linux"].(string), "github.com") {
		t.Fatalf("github_private 命令不得包含匿名下载: %s", privCmdMap["linux"].(string))
	}

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"message":"Bad credentials"}`))
	}))
	defer failSrv.Close()
	svc.UpgradeGitHubAPIURL = failSrv.URL
	svc.UpgradeHTTPClient = failSrv.Client()
	recPrivFail := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recPrivFail, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", nil, pSuper, nil))
	if recPrivFail.Code != http.StatusBadRequest || strings.Contains(recPrivFail.Body.String(), "docker_upgrade_commands") || strings.Contains(recPrivFail.Body.String(), ghTok) {
		t.Fatalf("github_private 查新失败不得回退或泄漏令牌: %d %s", recPrivFail.Code, recPrivFail.Body.String())
	}
}

func withDiskProbeHooks(t *testing.T, freeFn func(string) int64, mkdirFn func(string, os.FileMode) error) {
	t.Helper()
	diskProbeMu.Lock()
	prevFree := queryDiskFreeFunc
	prevMkdir := upgradeMkdirFunc
	if freeFn != nil {
		queryDiskFreeFunc = freeFn
	}
	if mkdirFn != nil {
		upgradeMkdirFunc = mkdirFn
	}
	diskProbeMu.Unlock()
	t.Cleanup(func() {
		diskProbeMu.Lock()
		queryDiskFreeFunc = prevFree
		upgradeMkdirFunc = prevMkdir
		diskProbeMu.Unlock()
	})
}

func TestV160UpgradeDiskProbeAndReadOnlyOverview(t *testing.T) {
	t.Run("first_and_second_preflight_leaf_missing_parent_writable", func(t *testing.T) {
		parent := t.TempDir()
		base := filepath.Join(parent, "upgrade")
		svc := &Service{Config: config.Config{UpgradeDir: base}}

		// 只读概览在叶子缺失时绝不创建目录，返回 -1 / unknown
		freeOv, statusOv := svc.readUpgradeDiskOverview()
		if freeOv != -1 || statusOv != "unknown" {
			t.Fatalf("叶子缺失时 overview 应返回 (-1, unknown)，实际 (%d, %q)", freeOv, statusOv)
		}
		if _, err := os.Stat(base); !os.IsNotExist(err) {
			t.Fatalf("只读 overview 不得创建升级目录: err=%v", err)
		}

		// 首次预检：父目录存在且可写 → 自动创建叶子目录并探测为 ok
		free1, st1, detail1, ready1 := svc.probeUpgradeDisk()
		if st1 != "ok" || !ready1 || free1 < minDiskFreeBytes {
			t.Fatalf("首次预检期望 ok: free=%d status=%q ready=%v detail=%q", free1, st1, ready1, detail1)
		}
		if info, err := os.Stat(base); err != nil || !info.IsDir() {
			t.Fatalf("首次预检应创建叶子目录: err=%v info=%v", err, info)
		}

		// 二次预检：目录已存在 → ok
		free2, st2, detail2, ready2 := svc.probeUpgradeDisk()
		if st2 != "ok" || !ready2 || free2 < minDiskFreeBytes {
			t.Fatalf("二次预检期望 ok: free=%d status=%q ready=%v detail=%q", free2, st2, ready2, detail2)
		}

		// 概览在目录存在且空间可读时返回实际字节数与 ok
		freeOv2, statusOv2 := svc.readUpgradeDiskOverview()
		if freeOv2 <= 0 || statusOv2 != "ok" {
			t.Fatalf("目录存在且可读时 overview 应返回 (>0, ok)，实际 (%d, %q)", freeOv2, statusOv2)
		}
	})

	t.Run("existing_dir_ok", func(t *testing.T) {
		base := t.TempDir()
		svc := &Service{Config: config.Config{UpgradeDir: base}}
		withDiskProbeHooks(t, func(string) int64 { return 2 << 30 }, nil)
		free, st, detail, ready := svc.probeUpgradeDisk()
		if st != "ok" || !ready || free != 2<<30 || !strings.Contains(detail, "2.0 GB") {
			t.Fatalf("目录已存在探测异常: free=%d status=%q ready=%v detail=%q", free, st, ready, detail)
		}
	})

	t.Run("permission_denied_or_readonly", func(t *testing.T) {
		parent := t.TempDir()
		base := filepath.Join(parent, "upgrade")
		svc := &Service{Config: config.Config{UpgradeDir: base}}
		withDiskProbeHooks(t, nil, func(string, os.FileMode) error { return os.ErrPermission })
		_, st, detail, ready := svc.probeUpgradeDisk()
		if st != "fail" || ready || !strings.Contains(detail, "权限") {
			t.Fatalf("权限不足或只读时应 fail 且 ready=false: status=%q ready=%v detail=%q", st, ready, detail)
		}
	})

	t.Run("insufficient_space_below_512mb", func(t *testing.T) {
		base := t.TempDir()
		svc := &Service{Config: config.Config{UpgradeDir: base}}
		withDiskProbeHooks(t, func(string) int64 { return 256 << 20 }, nil)
		free, st, detail, ready := svc.probeUpgradeDisk()
		if st != "fail" || !ready || free != 256<<20 || !strings.Contains(detail, "256 MB") {
			t.Fatalf("空间不足 <512MB 应 fail: free=%d status=%q ready=%v detail=%q", free, st, ready, detail)
		}
	})

	t.Run("unreadable_space_fail_and_overview_unknown", func(t *testing.T) {
		base := t.TempDir()
		svc := &Service{Config: config.Config{UpgradeDir: base}}
		withDiskProbeHooks(t, func(string) int64 { return 0 }, nil)
		_, st, detail, ready := svc.probeUpgradeDisk()
		if st != "fail" || !ready || !strings.Contains(detail, "无法探测") {
			t.Fatalf("无法读取空间时应 fail: status=%q ready=%v detail=%q", st, ready, detail)
		}
		freeOv, statusOv := svc.readUpgradeDiskOverview()
		if freeOv != -1 || statusOv != "unknown" {
			t.Fatalf("空间不可读时 overview 应返回 (-1, unknown)，实际 (%d, %q)", freeOv, statusOv)
		}
	})

	t.Run("missing_expected_parent_mount_does_not_create_dirs", func(t *testing.T) {
		root := t.TempDir()
		missingParent := filepath.Join(root, "unmounted-volume")
		base := filepath.Join(missingParent, "upgrade")
		svc := &Service{Config: config.Config{UpgradeDir: base}}

		_, st, detail, ready := svc.probeUpgradeDisk()
		if st != "fail" || ready || !strings.Contains(detail, "父目录不存在") {
			t.Fatalf("父挂载缺失应 fail 且 ready=false: status=%q ready=%v detail=%q", st, ready, detail)
		}
		if _, err := os.Stat(missingParent); !os.IsNotExist(err) {
			t.Fatalf("父挂载缺失时严禁创建父目录: err=%v", err)
		}
		if _, err := os.Stat(base); !os.IsNotExist(err) {
			t.Fatalf("父挂载缺失时严禁创建叶子目录: err=%v", err)
		}
	})
}
