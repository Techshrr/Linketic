package staff

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
)

func buildTestTarGz(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for name, body := range entries {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o600,
			Size: int64(len(body)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	_ = tw.Close()
	_ = gw.Close()
	return buf.Bytes()
}

func makeMultipartUpload(t *testing.T, pkgBytes []byte, expectedSHA string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", "release.tar.gz")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(pkgBytes); err != nil {
		t.Fatal(err)
	}
	if expectedSHA != "" {
		_ = mw.WriteField("sha256", expectedSHA)
	}
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/staff/system/upgrade/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestV9OnlineUpgradeLifecycleAndSecurity(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()
	svc.Config.UpgradeDir = t.TempDir()

	superID, opsID := id.NewV7(), id.NewV7()
	// 跨包并行测试互斥锁：序列化对全局单例表 system_settings 的读写与清理（LIFO：先注册解锁，再注册 DELETE）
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
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM upgrade_runs WHERE started_by IN ($1, $2)`, superID, opsID)
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'upgrade'`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id IN ($1, $2)`, superID, opsID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id IN ($1, $2)`, superID, opsID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, 'UP超管')`, superID, "up-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'ops', true, 'UP运维')`, opsID, "up-ops-"+sfx); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "up-super-" + sfx}
	pOps := StaffPrincipal{StaffID: opsID, Role: "ops", Subject: "up-ops-" + sfx}

	// 1. ops 可读总览，不可写配置或执行
	recOv := httptest.NewRecorder()
	svc.HandleGetUpgradeOverview(recOv, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade", nil, pOps, nil))
	wantSchema := `"db_schema_expected":` + strconv.Itoa(version.ExpectedSchema)
	if recOv.Code != http.StatusOK || !strings.Contains(recOv.Body.String(), wantSchema) || !strings.Contains(recOv.Body.String(), `"deploy_mode":"`) {
		t.Fatalf("ops 读取升级总览失败: %d %s", recOv.Code, recOv.Body.String())
	}
	// 1b. docker 模式下禁止执行真实升级或回滚（提示改用面板/Docker Compose）
	t.Setenv("LINKETIC_DEPLOY_MODE", "docker")
	recDockerOv := httptest.NewRecorder()
	svc.HandleGetUpgradeOverview(recDockerOv, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade", nil, pOps, nil))
	if recDockerOv.Code != http.StatusOK || !strings.Contains(recDockerOv.Body.String(), `"deploy_mode":"docker"`) {
		t.Fatalf("docker 模式应返回 deploy_mode=docker: %d %s", recDockerOv.Code, recDockerOv.Body.String())
	}
	recDockerExec := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recDockerExec, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{"source": "upload", "dry_run": false}, pSuper, nil))
	if recDockerExec.Code != http.StatusConflict || !strings.Contains(recDockerExec.Body.String(), "docker_deploy_mode") {
		t.Fatalf("docker 模式真实 execute 应返 409 docker_deploy_mode，实际 %d %s", recDockerExec.Code, recDockerExec.Body.String())
	}
	recDockerRB := httptest.NewRecorder()
	svc.HandleRollbackUpgrade(recDockerRB, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/rollback", map[string]any{"run_id": id.NewV7().String()}, pSuper, nil))
	if recDockerRB.Code != http.StatusConflict || !strings.Contains(recDockerRB.Body.String(), "docker_deploy_mode") {
		t.Fatalf("docker 模式 rollback 应返 409 docker_deploy_mode，实际 %d %s", recDockerRB.Code, recDockerRB.Body.String())
	}
	t.Setenv("LINKETIC_DEPLOY_MODE", "native")
	recOpsDeny := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recOpsDeny, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{"channel": "stable", "keep_backups": 3}, pOps, nil))
	if recOpsDeny.Code != http.StatusForbidden {
		t.Fatalf("ops 修改升级配置应返 403，实际 %d", recOpsDeny.Code)
	}

	// 2. 配置加密 + SSRF 拒绝 loopback/私网/metadata IP
	recCfg := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recCfg, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"channel":      "stable",
		"feed_url":     "https://127.0.0.1/manifest.json",
		"keep_backups": 5,
		"feed_token":   "top-secret-feed-tok",
	}, pSuper, nil))
	if recCfg.Code != http.StatusOK || strings.Contains(recCfg.Body.String(), "top-secret-feed-tok") || !strings.Contains(recCfg.Body.String(), `"has_feed_token":true`) {
		t.Fatalf("升级配置加密脱敏失败: %d %s", recCfg.Code, recCfg.Body.String())
	}
	recSSRF := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recSSRF, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", nil, pSuper, nil))
	if recSSRF.Code != http.StatusBadRequest {
		t.Fatalf("SSRF 回环发布源应被拒绝 400，实际 %d %s", recSSRF.Code, recSSRF.Body.String())
	}
	if _, err := validateFeedURL(ctx, "https://169.254.169.254/latest/meta-data", false); err == nil {
		t.Fatal("云元数据 IP 必须被 SSRF 拦截")
	}

	// 3. Preflight 预检
	recPre := httptest.NewRecorder()
	svc.HandleUpgradePreflight(recPre, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/preflight", nil, pSuper, nil))
	if recPre.Code != http.StatusOK || !strings.Contains(recPre.Body.String(), `"postgres"`) {
		t.Fatalf("preflight 失败: %d %s", recPre.Code, recPre.Body.String())
	}

	// 4. Upload 安全校验：路径穿越拒绝、SHA 不一致拒绝、合法包通过
	evilTar := buildTestTarGz(t, map[string]string{"../evil.sh": "bad", "manifest.json": `{"version":"9.9.9"}`})
	recEvil := httptest.NewRecorder()
	reqEvil := makeMultipartUpload(t, evilTar, "").WithContext(withStaff(context.Background(), pSuper))
	svc.HandleUploadUpgrade(recEvil, reqEvil)
	if recEvil.Code != http.StatusBadRequest {
		t.Fatalf("含 .. 穿越的升级包应被拒绝 400，实际 %d %s", recEvil.Code, recEvil.Body.String())
	}

	goodTar := buildTestTarGz(t, map[string]string{
		"manifest.json": `{"version":"1.2.0","target_schema_version":7,"changelog_md":"修复若干问题"}`,
		"bin/core-api":  "stub",
	})
	sum := sha256.Sum256(goodTar)
	goodSHA := hex.EncodeToString(sum[:])

	recBadSHA := httptest.NewRecorder()
	reqBadSHA := makeMultipartUpload(t, goodTar, strings.Repeat("0", 64)).WithContext(withStaff(context.Background(), pSuper))
	svc.HandleUploadUpgrade(recBadSHA, reqBadSHA)
	if recBadSHA.Code != http.StatusBadRequest {
		t.Fatalf("SHA-256 不匹配的升级包应被拒绝 400，实际 %d", recBadSHA.Code)
	}

	recGood := httptest.NewRecorder()
	reqGood := makeMultipartUpload(t, goodTar, goodSHA).WithContext(withStaff(context.Background(), pSuper))
	svc.HandleUploadUpgrade(recGood, reqGood)
	if recGood.Code != http.StatusCreated || !strings.Contains(recGood.Body.String(), `"version":"1.2.0"`) {
		t.Fatalf("合法升级包上传失败: %d %s", recGood.Code, recGood.Body.String())
	}

	// 5. 未开启 UPGRADE_ALLOW_LIVE_EXEC 时拒真实执行 (409 upgrade_live_disabled)；开启但无 helper 时返 409 helper_not_configured；dry_run 完整流转至 succeeded
	if free := queryDiskFreeBytes(svc.Config.UpgradeDir); free <= 0 {
		t.Fatalf("queryDiskFreeBytes 必须返回真实可用字节数，实际 %d", free)
	}
	recGate := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recGate, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source": "upload", "to_version": "1.2.0", "dry_run": false,
	}, pSuper, nil))
	if recGate.Code != http.StatusConflict || !strings.Contains(recGate.Body.String(), "upgrade_live_disabled") {
		t.Fatalf("UPGRADE_ALLOW_LIVE_EXEC=false 执行真实升级应返 409 upgrade_live_disabled，实际 %d %s", recGate.Code, recGate.Body.String())
	}

	svc.Config.UpgradeAllowLiveExec = true
	recNoHelper := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recNoHelper, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source": "upload", "to_version": "1.2.0", "dry_run": false,
	}, pSuper, nil))
	if recNoHelper.Code != http.StatusConflict || !strings.Contains(recNoHelper.Body.String(), "helper_not_configured") {
		t.Fatalf("未配置 helper 执行真实升级应返 409，实际 %d %s", recNoHelper.Code, recNoHelper.Body.String())
	}

	recDry := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recDry, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source": "upload", "to_version": "1.2.0", "dry_run": true,
	}, pSuper, nil))
	if recDry.Code != http.StatusAccepted {
		t.Fatalf("dry_run 执行失败: %d %s", recDry.Code, recDry.Body.String())
	}
	var dryResp map[string]any
	_ = json.Unmarshal(recDry.Body.Bytes(), &dryResp)
	runID := dryResp["run_id"].(string)

	var finalState string
	for i := 0; i < 25; i++ {
		time.Sleep(120 * time.Millisecond)
		recRun := httptest.NewRecorder()
		svc.HandleGetUpgradeRun(recRun, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade/runs/"+runID, nil, pOps, map[string]string{"id": runID}))
		if recRun.Code == http.StatusOK {
			var rObj map[string]any
			_ = json.Unmarshal(recRun.Body.Bytes(), &rObj)
			finalState, _ = rObj["state"].(string)
			if finalState == "succeeded" || finalState == "failed" {
				break
			}
		}
	}
	if finalState != "succeeded" {
		t.Fatalf("dry_run 期望最终 succeeded，实际 %q", finalState)
	}
	_ = os.RemoveAll(svc.Config.UpgradeDir)
}

func TestV9UpgradeEarlyExitRecoveryAndStaleReconcile(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()
	svc.Config.UpgradeDir = t.TempDir()
	svc.Config.UpgradeAllowLiveExec = true
	svc.UpgradeStaleTimeout = 5 * time.Minute

	superID := id.NewV7()
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	stateDir := filepath.Join(svc.Config.UpgradeDir, "run-states")
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM upgrade_runs WHERE started_by = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
		_ = os.RemoveAll(svc.Config.UpgradeDir)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, 'UP恢复超管')`, superID, "up-rec-"+sfx); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "up-rec-" + sfx}

	// 场景 A：helper 提前退出且退出时 DB 暂不可达（仅写了状态文件），watcher / Reconcile 必须恢复终态为 failed 并允许立即重试 202（而非 409 upgrade_in_progress）
	var helperScript string
	if runtime.GOOS == "windows" {
		helperScript = filepath.Join(svc.Config.UpgradeDir, "fail-helper.cmd")
		body := "@echo off\r\nif not \"%LINKETIC_RUN_STATE_DIR%\"==\"\" (\r\n  mkdir \"%LINKETIC_RUN_STATE_DIR%\" 2>nul\r\n  echo {\"state\":\"failed\",\"step\":\"backup\",\"reason\":\"helper提前失败\",\"finished_at\":\"2026-12-26T12:00:00Z\"} > \"%LINKETIC_RUN_STATE_DIR%\\%2.status\"\r\n)\r\nexit /b 1\r\n"
		if err := os.WriteFile(helperScript, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		helperScript = filepath.Join(svc.Config.UpgradeDir, "fail-helper.sh")
		body := "#!/bin/sh\nif [ -n \"$LINKETIC_RUN_STATE_DIR\" ]; then\n  mkdir -p \"$LINKETIC_RUN_STATE_DIR\" 2>/dev/null || true\n  printf '%s\\n' '{\"state\":\"failed\",\"step\":\"backup\",\"reason\":\"helper提前失败\",\"finished_at\":\"2026-12-26T12:00:00Z\"}' > \"$LINKETIC_RUN_STATE_DIR/$2.status\"\nfi\nexit 1\n"
		if err := os.WriteFile(helperScript, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	svc.Config.UpgradeHelperCmd = helperScript

	recExec := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recExec, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source": "upload", "to_version": "1.2.1", "dry_run": false,
	}, pSuper, nil))
	if recExec.Code != http.StatusAccepted {
		t.Fatalf("首次启动升级失败: %d %s", recExec.Code, recExec.Body.String())
	}
	var execOut map[string]any
	_ = json.Unmarshal(recExec.Body.Bytes(), &execOut)
	firstRunID := execOut["run_id"].(string)

	var st1 string
	var fin1 string
	for i := 0; i < 30; i++ {
		time.Sleep(100 * time.Millisecond)
		recGet := httptest.NewRecorder()
		svc.HandleGetUpgradeRun(recGet, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade/runs/"+firstRunID, nil, pSuper, map[string]string{"id": firstRunID}))
		if recGet.Code == http.StatusOK {
			var obj map[string]any
			_ = json.Unmarshal(recGet.Body.Bytes(), &obj)
			st1, _ = obj["state"].(string)
			fin1, _ = obj["finished_at"].(string)
			if st1 == "failed" && fin1 != "" {
				break
			}
		}
	}
	if st1 != "failed" || fin1 == "" {
		t.Fatalf("helper 提前失败后未收敛为 failed + finished_at: state=%q finished_at=%q", st1, fin1)
	}

	// 立即可重试（不应再 409 upgrade_in_progress）
	recRetry := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recRetry, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source": "upload", "to_version": "1.2.2", "dry_run": true,
	}, pSuper, nil))
	if recRetry.Code != http.StatusAccepted {
		t.Fatalf("失败收敛后应立即可重试 202，实际 %d: %s", recRetry.Code, recRetry.Body.String())
	}
	// 等 dry_run 结束
	var retryOut map[string]any
	_ = json.Unmarshal(recRetry.Body.Bytes(), &retryOut)
	retryID := retryOut["run_id"].(string)
	for i := 0; i < 25; i++ {
		time.Sleep(120 * time.Millisecond)
		recG := httptest.NewRecorder()
		svc.HandleGetUpgradeRun(recG, reqWithStaff(http.MethodGet, "/api/v1/staff/system/upgrade/runs/"+retryID, nil, pSuper, map[string]string{"id": retryID}))
		var o map[string]any
		_ = json.Unmarshal(recG.Body.Bytes(), &o)
		if o["state"] == "succeeded" {
			break
		}
	}

	// 场景 B：模拟失联超时任务（preflight / backing_up）与新鲜任务 / 已完成任务（succeeded / rolled_back）共存
	stalePreflight := id.NewV7()
	staleBacking := id.NewV7()
	freshActive := id.NewV7()
	doneSucceeded := id.NewV7()
	doneRolledBack := id.NewV7()
	oldAt := time.Now().UTC().Add(-20 * time.Minute)
	nowAt := time.Now().UTC()
	for _, row := range []struct {
		rid   string
		state string
		start time.Time
		fin   *time.Time
	}{
		{stalePreflight.String(), "preflight", oldAt, nil},
		{staleBacking.String(), "backing_up", oldAt, nil},
		{freshActive.String(), "preflight", nowAt, nil},
		{doneSucceeded.String(), "succeeded", oldAt, &oldAt},
		{doneRolledBack.String(), "rolled_back", oldAt, &oldAt},
	} {
		if _, err := pool.Exec(ctx, `
			INSERT INTO upgrade_runs (id, from_version, to_version, source, state, started_by, started_at, finished_at)
			VALUES ($1, '1.1.2', '1.2.3', 'upload', $2, $3, $4, $5)
		`, row.rid, row.state, superID, row.start, row.fin); err != nil {
			t.Fatal(err)
		}
	}

	// 场景 C：为 staleBacking 写入状态文件 state=rolled_back，验证 Reconcile 优先回放状态文件而不误判为 failed
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, staleBacking.String()+".status"),
		[]byte(`{"state":"rolled_back","step":"rollback","reason":"db_blip_recovered","finished_at":"2026-12-26T12:05:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	svc.ReconcileStaleUpgradeRuns(ctx)

	checkState := func(rid string) (string, bool) {
		var st string
		var fin *time.Time
		if err := pool.QueryRow(ctx, `SELECT state, finished_at FROM upgrade_runs WHERE id = $1`, rid).Scan(&st, &fin); err != nil {
			t.Fatal(err)
		}
		return st, fin != nil
	}
	if st, hasFin := checkState(stalePreflight.String()); st != "failed" || !hasFin {
		t.Fatalf("超时无状态文件 preflight 应收敛为 failed+finished_at，实际 state=%q hasFin=%v", st, hasFin)
	}
	if st, hasFin := checkState(staleBacking.String()); st != "rolled_back" || !hasFin {
		t.Fatalf("有状态文件的 backing_up 应回放为 rolled_back+finished_at，实际 state=%q hasFin=%v", st, hasFin)
	}
	if st, hasFin := checkState(freshActive.String()); st != "preflight" || hasFin {
		t.Fatalf("新鲜活跃任务绝不能被误判，实际 state=%q hasFin=%v", st, hasFin)
	}
	if st, hasFin := checkState(doneSucceeded.String()); st != "succeeded" || !hasFin {
		t.Fatalf("已完成 succeeded 任务绝不能被覆盖，实际 state=%q hasFin=%v", st, hasFin)
	}
	if st, hasFin := checkState(doneRolledBack.String()); st != "rolled_back" || !hasFin {
		t.Fatalf("已完成 rolled_back 任务绝不能被覆盖，实际 state=%q hasFin=%v", st, hasFin)
	}
}

func TestStaffPrivacyForbidsManualExportComplete(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()

	userID, staffID, prID, expID := id.NewV7(), id.NewV7(), id.NewV7(), id.NewV7()
	sfx := strings.ReplaceAll(userID.String(), "-", "")[22:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM privacy_exports WHERE id = $1`, expID)
		_, _ = pool.Exec(bg, `DELETE FROM privacy_requests WHERE id = $1`, prID)
		_, _ = pool.Exec(bg, `DELETE FROM users WHERE id = $1`, userID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, staffID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO users (id, display_name, state) VALUES ($1, '导出后台测试用户', 'active')`, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'security', true, '隐私安全员')`, staffID, "priv-sec-"+sfx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO privacy_requests (id, user_id, kind, state) VALUES ($1, $2, 'export', 'pending')`, prID, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO privacy_exports (id, user_id, privacy_request_id, state, storage_backend, object_key) VALUES ($1, $2, $3, 'queued', 'local', 'privacy-exports/secret-should-not-leak')`, expID, userID, prID); err != nil {
		t.Fatal(err)
	}

	pSec := StaffPrincipal{StaffID: staffID, Role: "security", Subject: "priv-sec-" + sfx}

	// 1. 详情接口返回安全进度 facts，绝不泄露 object_key
	recGet := httptest.NewRecorder()
	svc.HandleGetPrivacy(recGet, reqWithStaff(http.MethodGet, "/api/v1/staff/privacy/"+prID.String(), nil, pSec, map[string]string{"id": prID.String()}))
	if recGet.Code != http.StatusOK {
		t.Fatalf("HandleGetPrivacy 失败: %d %s", recGet.Code, recGet.Body.String())
	}
	bodyGet := recGet.Body.String()
	if !strings.Contains(bodyGet, `"export_state":"queued"`) || strings.Contains(bodyGet, "secret-should-not-leak") {
		t.Fatalf("HandleGetPrivacy 进度或脱敏不符: %s", bodyGet)
	}

	// 2. 禁止人工 complete / resolve 无文件导出任务
	for _, act := range []string{"complete", "resolve"} {
		recAct := httptest.NewRecorder()
		svc.HandleActPrivacy(recAct, reqWithStaff(http.MethodPost, "/api/v1/staff/privacy/"+prID.String()+"/actions", map[string]any{
			"action": act,
			"reason": "尝试人工标记完成",
		}, pSec, map[string]string{"id": prID.String()}))
		if recAct.Code != http.StatusConflict || !strings.Contains(recAct.Body.String(), "export_manual_complete_forbidden") {
			t.Fatalf("action=%s 对导出任务必须返 409 export_manual_complete_forbidden，实际 %d %s", act, recAct.Code, recAct.Body.String())
		}
	}
}
