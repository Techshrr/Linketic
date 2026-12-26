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
	"strings"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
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
	if recOv.Code != http.StatusOK || !strings.Contains(recOv.Body.String(), `"db_schema_expected":7`) {
		t.Fatalf("ops 读取升级总览失败: %d %s", recOv.Code, recOv.Body.String())
	}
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
