package staff

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/linketic/linketic/internal/httpapi"
	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/jsonx"
	"github.com/linketic/linketic/internal/platform/logx"
	"github.com/linketic/linketic/internal/platform/tx"
	"github.com/linketic/linketic/internal/platform/version"
)

const (
	upgradeSettingsKey = "upgrade"
	defaultGitHubRepo  = "Techshrr/Linketic"
	maxUpgradeBytes    = 300 << 20 // 300 MiB
	minDiskFreeBytes   = 512 << 20 // 512 MiB
)

// UpgradeConfigValue 为在线升级源非敏感配置。
type UpgradeConfigValue struct {
	SourceMode      string `json:"source_mode,omitempty"` // github_public | github_private | custom_feed | offline
	GitHubRepo      string `json:"github_repo,omitempty"`
	Channel         string `json:"channel"` // stable | beta
	FeedURL         string `json:"feed_url"`
	AutoCheck       bool   `json:"auto_check"`
	KeepBackups     int    `json:"keep_backups"`
	AllowPrerelease bool   `json:"allow_prerelease"`
}

type upgradeConfigSecrets struct {
	GitHubToken string `json:"github_token,omitempty"`
	FeedToken   string `json:"feed_token,omitempty"`
}

type upgradeReleaseAsset struct {
	ID                 int64  `json:"id,omitempty"`
	Name               string `json:"name"`
	URL                string `json:"url,omitempty"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
}

type githubReleaseAsset = upgradeReleaseAsset

type upgradeManifest struct {
	Version               string                `json:"version"`
	TargetSchemaVersion   int                   `json:"target_schema_version"`
	SchemaStatus          string                `json:"schema_status,omitempty"` // pending_verify | verified
	Channel               string                `json:"channel,omitempty"`
	ChangelogMD           string                `json:"changelog_md,omitempty"`
	Notes                 string                `json:"notes,omitempty"`
	DownloadURL           string                `json:"download_url,omitempty"`
	ReleaseURL            string                `json:"release_url,omitempty"`
	SHA256                string                `json:"sha256,omitempty"`
	SHA256VerifiedFrom    string                `json:"sha256_verified_from,omitempty"`
	AssetName             string                `json:"asset_name,omitempty"`
	AssetID               int64                 `json:"asset_id,omitempty"`
	Arch                  string                `json:"arch,omitempty"`
	DownloadReady         bool                  `json:"download_ready"`
	DownloadBlockedReason string                `json:"download_blocked_reason,omitempty"`
	DockerBundleURL       string                `json:"docker_bundle_url,omitempty"`
	DockerImagesURL       string                `json:"docker_images_url,omitempty"`
	ChecksumsURL          string                `json:"checksums_url,omitempty"`
	ReleasedAt            string                `json:"released_at,omitempty"`
	PublishedAt           string                `json:"published_at,omitempty"`
	MinVersion            string                `json:"min_version,omitempty"`
	Assets                []upgradeReleaseAsset `json:"assets,omitempty"`
}

type githubReleasePayload struct {
	TagName     string                `json:"tag_name"`
	Name        string                `json:"name"`
	Body        string                `json:"body"`
	HTMLURL     string                `json:"html_url"`
	PublishedAt string                `json:"published_at"`
	Draft       bool                  `json:"draft"`
	Prerelease  bool                  `json:"prerelease"`
	Assets      []upgradeReleaseAsset `json:"assets"`
}

var safeReleaseVerRe = regexp.MustCompile(`^[0-9A-Za-z._-]+$`)

func normalizeSemverString(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	return s
}

// compareSemver 按 SemVer 2.0 规则比较版本号，返回 -1 / 0 / 1。
func compareSemver(a, b string) int {
	na := normalizeSemverString(a)
	nb := normalizeSemverString(b)
	if na == nb {
		return 0
	}
	coreA, preA := splitSemverCorePre(na)
	coreB, preB := splitSemverCorePre(nb)

	partsA := strings.Split(coreA, ".")
	partsB := strings.Split(coreB, ".")
	maxLen := len(partsA)
	if len(partsB) > maxLen {
		maxLen = len(partsB)
	}
	if maxLen < 3 {
		maxLen = 3
	}
	for i := 0; i < maxLen; i++ {
		pa, pb := "0", "0"
		if i < len(partsA) && partsA[i] != "" {
			pa = partsA[i]
		}
		if i < len(partsB) && partsB[i] != "" {
			pb = partsB[i]
		}
		ia, ea := strconv.Atoi(pa)
		ib, eb := strconv.Atoi(pb)
		if ea == nil && eb == nil {
			if ia < ib {
				return -1
			}
			if ia > ib {
				return 1
			}
			continue
		}
		if pa < pb {
			return -1
		}
		if pa > pb {
			return 1
		}
	}

	if preA == "" && preB == "" {
		return 0
	}
	if preA == "" {
		return 1
	}
	if preB == "" {
		return -1
	}
	prePartsA := strings.Split(preA, ".")
	prePartsB := strings.Split(preB, ".")
	minPre := len(prePartsA)
	if len(prePartsB) < minPre {
		minPre = len(prePartsB)
	}
	for i := 0; i < minPre; i++ {
		pa, pb := prePartsA[i], prePartsB[i]
		if pa == pb {
			continue
		}
		ia, ea := strconv.Atoi(pa)
		ib, eb := strconv.Atoi(pb)
		switch {
		case ea == nil && eb == nil:
			if ia < ib {
				return -1
			}
			return 1
		case ea == nil:
			return -1
		case eb == nil:
			return 1
		default:
			if pa < pb {
				return -1
			}
			return 1
		}
	}
	if len(prePartsA) < len(prePartsB) {
		return -1
	}
	if len(prePartsA) > len(prePartsB) {
		return 1
	}
	return 0
}

func splitSemverCorePre(v string) (string, string) {
	if idx := strings.IndexByte(v, '-'); idx >= 0 {
		return v[:idx], v[idx+1:]
	}
	return v, ""
}

func truncateReleaseNotes(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max])
}

func buildDockerUpgradeCommands(targetVer string) map[string]string {
	_, cmds := buildDockerUpgradeCommandsForSource(targetVer, sourceModeGitHubPublic, defaultGitHubRepo, false, nil)
	return cmds
}

func requiredReleaseAssetNames(ver string) []string {
	v := normalizeSemverString(ver)
	return []string{
		"linketic-v" + v + "-linux-amd64.tar.gz",
		"linketic-v" + v + "-docker-bundle.tar.gz",
		"linketic-v" + v + "-docker-images-amd64.tar.gz",
		"Linketic-v" + v + "-operator-manual-zh.html",
		"SHA256SUMS",
	}
}

func missingReleaseAssets(rel githubReleasePayload) []string {
	ver := normalizeSemverString(rel.TagName)
	if ver == "" {
		ver = normalizeSemverString(rel.Name)
	}
	required := requiredReleaseAssetNames(ver)
	if ver == "" {
		return required
	}
	ready := make(map[string]bool, len(rel.Assets))
	for _, a := range rel.Assets {
		name := strings.TrimSpace(a.Name)
		if name != "" && a.Size > 0 && (strings.TrimSpace(a.BrowserDownloadURL) != "" || strings.TrimSpace(a.URL) != "") {
			ready[name] = true
		}
	}
	missing := make([]string, 0, len(required))
	for _, name := range required {
		if !ready[name] {
			missing = append(missing, name)
		}
	}
	return missing
}

func (s *Service) upgradeManifestFromGitHub(rel githubReleasePayload) upgradeManifest {
	ver := normalizeSemverString(rel.TagName)
	if ver == "" {
		ver = normalizeSemverString(rel.Name)
	}
	ch := "stable"
	if rel.Prerelease {
		ch = "beta"
	}
	notes := truncateReleaseNotes(rel.Body, 2000)
	assets := make([]upgradeReleaseAsset, 0, len(rel.Assets))
	for _, a := range rel.Assets {
		assets = append(assets, upgradeReleaseAsset{
			ID:                 a.ID,
			Name:               a.Name,
			URL:                a.URL,
			BrowserDownloadURL: a.BrowserDownloadURL,
			Size:               a.Size,
		})
	}
	return upgradeManifest{
		Version:             ver,
		TargetSchemaVersion: 0,
		SchemaStatus:        "pending_verify",
		Channel:             ch,
		ChangelogMD:         notes,
		Notes:               notes,
		ReleaseURL:          rel.HTMLURL,
		ReleasedAt:          rel.PublishedAt,
		PublishedAt:         rel.PublishedAt,
		Assets:              assets,
	}
}

type upgradeStepLog struct {
	Step   string `json:"step"`
	Status string `json:"status"` // ok | running | warn | error
	Detail string `json:"detail"`
	At     string `json:"at"`
}

func (s *Service) upgradeBaseDir() string {
	if strings.TrimSpace(s.Config.UpgradeDir) != "" {
		return strings.TrimSpace(s.Config.UpgradeDir)
	}
	return filepath.Join(".local", "upgrade")
}

var (
	diskProbeMu       sync.Mutex
	queryDiskFreeFunc = queryDiskFreeBytes
	upgradeMkdirFunc  = os.Mkdir
)

func readDiskFreeBytes(path string) int64 {
	diskProbeMu.Lock()
	fn := queryDiskFreeFunc
	diskProbeMu.Unlock()
	if fn == nil {
		return 0
	}
	return fn(path)
}

func makeUpgradeLeafDir(path string, perm os.FileMode) error {
	diskProbeMu.Lock()
	fn := upgradeMkdirFunc
	diskProbeMu.Unlock()
	if fn == nil {
		return os.Mkdir(path, perm)
	}
	return fn(path, perm)
}

// readUpgradeDiskOverview 保持严格只读：绝不创建任何目录；目录缺失或探测失败时返回 (-1, "unknown")。
func (s *Service) readUpgradeDiskOverview() (int64, string) {
	baseDir := filepath.Clean(s.upgradeBaseDir())
	if st, err := os.Stat(baseDir); err == nil && st.IsDir() {
		if free := readDiskFreeBytes(baseDir); free > 0 {
			return free, "ok"
		}
	}
	return -1, "unknown"
}

// probeUpgradeDisk 在预检阶段安全检查挂载父目录与磁盘剩余空间：
// 仅当预期父挂载目录存在且为目录时才创建叶子目录（0o700），禁止用 os.MkdirAll 落盘到系统分区。
func (s *Service) probeUpgradeDisk() (freeBytes int64, status, detail string, dirReady bool) {
	baseDir := filepath.Clean(s.upgradeBaseDir())
	st, err := os.Stat(baseDir)
	if err != nil {
		if !os.IsNotExist(err) {
			return 0, "fail", fmt.Sprintf("无法访问升级目录（%s），权限不足或路径异常，已按安全默认阻断正式升级", baseDir), false
		}
		parent := filepath.Dir(baseDir)
		parentStat, pErr := os.Stat(parent)
		if pErr != nil {
			if os.IsNotExist(pErr) {
				return 0, "fail", fmt.Sprintf("升级目录的预期挂载父目录不存在（%s），已禁止自动创建目录以免落盘到系统分区，请先挂载或创建父目录后重试", parent), false
			}
			return 0, "fail", fmt.Sprintf("无法访问升级目录父路径（%s），权限不足或路径异常，已按安全默认阻断正式升级", parent), false
		}
		if !parentStat.IsDir() {
			return 0, "fail", fmt.Sprintf("升级目录父路径不是有效目录（%s），已按安全默认阻断正式升级", parent), false
		}
		if mkErr := makeUpgradeLeafDir(baseDir, 0o700); mkErr != nil {
			if os.IsExist(mkErr) {
				if reStat, reErr := os.Stat(baseDir); reErr == nil && reStat.IsDir() {
					goto probeSpace
				}
			}
			return 0, "fail", fmt.Sprintf("无法创建升级目录（%s），请检查挂载目录权限或是否为只读文件系统", baseDir), false
		}
	} else if !st.IsDir() {
		return 0, "fail", fmt.Sprintf("升级路径不是有效目录（%s），已按安全默认阻断正式升级", baseDir), false
	}

probeSpace:
	free := readDiskFreeBytes(baseDir)
	if free <= 0 {
		return 0, "fail", "无法探测挂载目录剩余磁盘空间，已按安全默认阻断正式升级", true
	}
	if free < minDiskFreeBytes {
		return free, "fail", fmt.Sprintf("可用空间仅 %d MB（要求 >= 512 MB）", free/(1<<20)), true
	}
	return free, "ok", fmt.Sprintf("剩余可用空间约 %.1f GB", float64(free)/(1<<30)), true
}

func (s *Service) upgradeStagingDir() string {
	return filepath.Join(s.upgradeBaseDir(), "staging")
}

func (s *Service) upgradeBackupDir() string {
	return filepath.Join(s.upgradeBaseDir(), "backups")
}

// upgradeAdvisoryLockKey 串行化 upgrade_runs 并发检查与创建，避免修改 006_online_upgrade.sql 历史迁移。
const upgradeAdvisoryLockKey int64 = 728341905123456

func (s *Service) loadUpgradeConfigStrict(ctx context.Context) (UpgradeConfigValue, upgradeConfigSecrets, int, error) {
	v := UpgradeConfigValue{
		Channel:         "stable",
		FeedURL:         "",
		AutoCheck:       false,
		KeepBackups:     3,
		AllowPrerelease: false,
	}
	var sec upgradeConfigSecrets
	var valBytes, secBytes []byte
	var ver int
	err := s.Pool.QueryRow(ctx, `SELECT value, secrets_cipher, version FROM system_settings WHERE key = $1`, upgradeSettingsKey).Scan(&valBytes, &secBytes, &ver)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			return v, sec, 0, fmt.Errorf("upgrade_config_load_failed: %w", err)
		}
	} else {
		if len(valBytes) > 0 {
			if err := json.Unmarshal(valBytes, &v); err != nil {
				return v, sec, ver, fmt.Errorf("upgrade_config_invalid: %w", err)
			}
		}
		if len(secBytes) > 0 {
			if s.Cipher == nil {
				return v, sec, ver, errors.New("加密器未初始化，无法解密升级配置密钥")
			}
			plain, dErr := s.Cipher.Decrypt(secBytes, []byte("system-settings:"+upgradeSettingsKey))
			if dErr != nil {
				return v, sec, ver, fmt.Errorf("upgrade_config_decrypt_failed: %w", dErr)
			}
			if len(plain) > 0 {
				if err := json.Unmarshal(plain, &sec); err != nil {
					return v, sec, ver, fmt.Errorf("upgrade_config_secrets_invalid: %w", err)
				}
			}
		}
	}
	if v.Channel != "beta" {
		v.Channel = "stable"
	}
	if v.KeepBackups < 1 || v.KeepBackups > 20 {
		v.KeepBackups = 3
	}
	return v, sec, ver, nil
}

func (s *Service) loadUpgradeConfig(ctx context.Context) (UpgradeConfigValue, upgradeConfigSecrets, int) {
	v, sec, ver, _ := s.loadUpgradeConfigStrict(ctx)
	return v, sec, ver
}

func (s *Service) currentDBSchema(ctx context.Context) int {
	var ver int
	_ = s.Pool.QueryRow(ctx, `SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = true`).Scan(&ver)
	return ver
}

func (s *Service) fetchUpgradeRun(ctx context.Context, runID uuid.UUID) (map[string]any, error) {
	var fromVer, toVer, channel, source, sha, bakPath, state, errMsg string
	var pkgURL *string
	var fromSchema, toSchema int
	var logsBytes []byte
	var startedBy *uuid.UUID
	var startedAt time.Time
	var finishedAt *time.Time
	err := s.Pool.QueryRow(ctx, `
		SELECT from_version, to_version, from_schema, to_schema, channel, source,
		       package_url, package_sha256, backup_path, state, step_logs, error_message,
		       started_by, started_at, finished_at
		FROM upgrade_runs WHERE id = $1
	`, runID).Scan(&fromVer, &toVer, &fromSchema, &toSchema, &channel, &source,
		&pkgURL, &sha, &bakPath, &state, &logsBytes, &errMsg,
		&startedBy, &startedAt, &finishedAt)
	if err != nil {
		return nil, err
	}
	logs := make([]upgradeStepLog, 0)
	_ = json.Unmarshal(logsBytes, &logs)
	item := map[string]any{
		"id":             runID.String(),
		"from_version":   fromVer,
		"to_version":     toVer,
		"from_schema":    fromSchema,
		"to_schema":      toSchema,
		"channel":        channel,
		"source":         source,
		"package_sha256": sha,
		"backup_path":    bakPath,
		"state":          state,
		"step_logs":      logs,
		"error_message":  errMsg,
		"started_at":     startedAt.UTC().Format(time.RFC3339),
	}
	if pkgURL != nil {
		item["package_url"] = *pkgURL
	}
	if startedBy != nil {
		item["started_by"] = startedBy.String()
	}
	if finishedAt != nil {
		item["finished_at"] = finishedAt.UTC().Format(time.RFC3339)
	}
	return item, nil
}

// isBlockedSSRFFeedHost 严格校验升级源 URL 防止 SSRF（仅允许 https:// 且解析出的全部 IP 均为公网 IP）。
func validateFeedURL(ctx context.Context, raw string, allowHTTPInTest bool) (*url.URL, error) {
	return domainx.ValidateExternalURL(ctx, raw, allowHTTPInTest, "发布源")
}

func isPrivateOrUnsafeIP(addr netip.Addr) bool {
	return domainx.IsPrivateOrUnsafeIP(addr)
}

// HandleGetUpgradeOverview 处理 GET /api/v1/staff/system/upgrade（ops / super_admin）。
func (s *Service) HandleGetUpgradeOverview(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	ctx := r.Context()
	s.ReconcileStaleUpgradeRuns(ctx)
	cfgVal, cfgSec, _, cfgErr := s.loadUpgradeConfigStrict(ctx)
	if cfgErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var activeRun map[string]any
	recentRuns := make([]map[string]any, 0, 15)
	availableBackups := make([]map[string]any, 0, 10)

	rows, err := s.Pool.Query(ctx, `SELECT id FROM upgrade_runs ORDER BY started_at DESC, id DESC LIMIT 15`)
	if err == nil {
		var ids []uuid.UUID
		for rows.Next() {
			var rid uuid.UUID
			if rows.Scan(&rid) == nil {
				ids = append(ids, rid)
			}
		}
		rows.Close()
		for _, rid := range ids {
			if item, fErr := s.fetchUpgradeRun(ctx, rid); fErr == nil {
				st := item["state"].(string)
				if activeRun == nil && (st == "pending" || st == "preflight" || st == "backing_up" || st == "migrating" || st == "swapping" || st == "verifying") {
					activeRun = item
				}
				recentRuns = append(recentRuns, item)
			}
		}
	}

	// 读取已完成且具备备份路径的可回滚记录
	for _, rItem := range recentRuns {
		if bp, _ := rItem["backup_path"].(string); bp != "" {
			if rItem["state"] == "succeeded" || rItem["state"] == "rolled_back" || rItem["state"] == "failed" {
				availableBackups = append(availableBackups, map[string]any{
					"run_id":       rItem["id"],
					"from_version": rItem["from_version"],
					"to_version":   rItem["to_version"],
					"backup_path":  bp,
					"created_at":   rItem["started_at"],
				})
			}
		}
	}

	diskFree, diskFreeStatus := s.readUpgradeDiskOverview()
	readiness := s.evaluateNativeLiveExecReadiness()
	effectiveMode := effectiveSourceMode(cfgVal)
	effectiveRepo := effectiveGitHubRepo(cfgVal)
	hasGHToken := effectiveGitHubToken(cfgVal, cfgSec) != ""
	hasFeedToken := strings.TrimSpace(cfgSec.FeedToken) != ""
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"version":                  version.Version,
		"stage":                    version.Stage(),
		"deploy_mode":              version.DeployMode(),
		"commit":                   version.GitCommit,
		"build_time":               version.BuildTime,
		"os":                       runtime.GOOS,
		"arch":                     runtime.GOARCH,
		"db_schema_applied":        s.currentDBSchema(ctx),
		"db_schema_expected":       version.ExpectedSchema,
		"disk_free_bytes":          diskFree,
		"disk_free_status":         diskFreeStatus,
		"helper_configured":        strings.TrimSpace(s.Config.UpgradeHelperCmd) != "",
		"upgrade_allow_live_exec":  s.Config.UpgradeAllowLiveExec,
		"live_exec_ready":          readiness.Ready,
		"live_exec_mode":           readiness.Mode,
		"live_exec_blocked_code":   readiness.BlockedCode,
		"live_exec_blocked_reason": readiness.BlockedReason,
		"default_github_repo":      defaultGitHubRepo,
		"upgrade_config": map[string]any{
			"source_mode":      effectiveMode,
			"github_repo":      effectiveRepo,
			"channel":          cfgVal.Channel,
			"feed_url":         cfgVal.FeedURL,
			"auto_check":       cfgVal.AutoCheck,
			"keep_backups":     cfgVal.KeepBackups,
			"allow_prerelease": cfgVal.AllowPrerelease,
			"has_github_token": hasGHToken,
			"has_feed_token":   hasFeedToken,
		},
		"active_run":        activeRun,
		"recent_runs":       recentRuns,
		"available_backups": availableBackups,
	})
}

type updateUpgradeConfigInput struct {
	SourceMode       string  `json:"source_mode,omitempty"`
	GitHubRepo       *string `json:"github_repo,omitempty"`
	Channel          string  `json:"channel"`
	FeedURL          string  `json:"feed_url"`
	AutoCheck        bool    `json:"auto_check"`
	KeepBackups      int     `json:"keep_backups"`
	AllowPrerelease  bool    `json:"allow_prerelease"`
	GitHubToken      *string `json:"github_token,omitempty"`
	ClearGitHubToken bool    `json:"clear_github_token,omitempty"`
	FeedToken        *string `json:"feed_token,omitempty"`
	ClearFeedToken   bool    `json:"clear_feed_token,omitempty"`
}

// HandleUpdateUpgradeConfig 处理 PUT /api/v1/staff/system/upgrade/config（仅 super_admin）。
func (s *Service) HandleUpdateUpgradeConfig(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input updateUpgradeConfigInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "升级配置参数无效："+err.Error(), nil)
		return
	}
	if input.Channel != "stable" && input.Channel != "beta" {
		httpapi.WriteBadRequest(w, r, "升级通道仅支持 stable 或 beta。", nil)
		return
	}
	if input.KeepBackups < 1 || input.KeepBackups > 20 {
		httpapi.WriteBadRequest(w, r, "保留备份份数需在 1–20 之间。", nil)
		return
	}
	rawFeedURL := strings.TrimSpace(input.FeedURL)
	if rawFeedURL != "" {
		u, err := url.Parse(rawFeedURL)
		if err != nil || strings.ToLower(u.Scheme) != "https" || u.Host == "" || u.User != nil {
			httpapi.WriteBadRequest(w, r, "发布源地址必须为有效的 https:// URL 且不允许包含用户信息。", nil)
			return
		}
	}
	rawMode := strings.TrimSpace(input.SourceMode)
	if rawMode != "" && !isValidSourceMode(rawMode) {
		httpapi.WriteBadRequest(w, r, "升级源模式仅支持 github_public、github_private、custom_feed 或 offline。", nil)
		return
	}
	sourceMode := rawMode
	if sourceMode == "" {
		if rawFeedURL != "" {
			sourceMode = sourceModeCustomFeed
		} else {
			sourceMode = sourceModeGitHubPublic
		}
	}
	if sourceMode == sourceModeCustomFeed && rawFeedURL == "" {
		httpapi.WriteBadRequest(w, r, "自定义发布源模式必须填写有效的 https:// feed_url。", nil)
		return
	}

	curVal, curSec, _, cfgErr := s.loadUpgradeConfigStrict(r.Context())
	if cfgErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	githubRepo := effectiveGitHubRepo(curVal)
	if input.GitHubRepo != nil {
		validatedRepo, err := validateGitHubRepo(*input.GitHubRepo)
		if err != nil {
			httpapi.WriteBadRequest(w, r, err.Error(), nil)
			return
		}
		githubRepo = validatedRepo
	}

	// 双令牌严格分离：仅在旧调用未传 source_mode、feed_url 为空且未显式操作 github_token 时兼容映射 feed_token -> GitHubToken。
	explicitGitHubTokOp := input.GitHubToken != nil || input.ClearGitHubToken
	if input.ClearGitHubToken {
		curSec.GitHubToken = ""
	} else if input.GitHubToken != nil && strings.TrimSpace(*input.GitHubToken) != "" {
		curSec.GitHubToken = strings.TrimSpace(*input.GitHubToken)
	}
	if input.ClearFeedToken {
		curSec.FeedToken = ""
	} else if input.FeedToken != nil && strings.TrimSpace(*input.FeedToken) != "" {
		tok := strings.TrimSpace(*input.FeedToken)
		if rawMode == "" && rawFeedURL == "" && !explicitGitHubTokOp && strings.TrimSpace(curSec.GitHubToken) == "" {
			curSec.GitHubToken = tok
		} else {
			curSec.FeedToken = tok
		}
	}

	val := UpgradeConfigValue{
		SourceMode:      sourceMode,
		GitHubRepo:      githubRepo,
		Channel:         input.Channel,
		FeedURL:         rawFeedURL,
		AutoCheck:       input.AutoCheck,
		KeepBackups:     input.KeepBackups,
		AllowPrerelease: input.AllowPrerelease,
	}
	valBytes, _ := json.Marshal(val)
	secPlain, _ := json.Marshal(curSec)
	if s.Cipher == nil {
		httpapi.WriteInternal(w, r)
		return
	}
	secBytes, err := s.Cipher.Encrypt(secPlain, []byte("system-settings:"+upgradeSettingsKey))
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	var newVer int
	if err := s.Pool.QueryRow(r.Context(), `
		INSERT INTO system_settings (key, value, secrets_cipher, version, updated_by, updated_at)
		VALUES ($1, $2, $3, 1, $4, now())
		ON CONFLICT (key) DO UPDATE SET
			value = EXCLUDED.value, secrets_cipher = EXCLUDED.secrets_cipher,
			version = system_settings.version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()
		RETURNING version
	`, upgradeSettingsKey, valBytes, secBytes, p.StaffID).Scan(&newVer); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.upgrade_config_updated", "system_settings", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"source_mode":          val.SourceMode,
			"github_repo":          val.GitHubRepo,
			"channel":              val.Channel,
			"auto_check":           val.AutoCheck,
			"keep_backups":         val.KeepBackups,
			"has_github_token":     strings.TrimSpace(curSec.GitHubToken) != "",
			"has_feed_token":       strings.TrimSpace(curSec.FeedToken) != "",
			"version":              newVer,
			"super_admin_override": true,
		})
	s.HandleGetUpgradeOverview(w, r)
}

type checkUpgradeInput struct {
	TargetVersion string `json:"target_version,omitempty"`
}

const noNewerVersionCmdBlockedReason = "当前未检测到高于已安装版本的可升级目标；如需回退旧版本，请走独立回滚流程。"

// HandleCheckUpgrade 处理 POST /api/v1/staff/system/upgrade/check（仅 super_admin，统一源模式与错误分类）。
func (s *Service) HandleCheckUpgrade(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireSuperAdmin(w, r); !ok {
		return
	}
	var input checkUpgradeInput
	if r.Body != nil {
		rawBody, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		if len(strings.TrimSpace(string(rawBody))) > 0 {
			if err := jsonx.DecodeStrict(strings.NewReader(string(rawBody)), &input); err != nil {
				httpapi.WriteBadRequest(w, r, "检查更新参数无效："+err.Error(), nil)
				return
			}
		}
	}
	cfgVal, cfgSec, _, cfgErr := s.loadUpgradeConfigStrict(r.Context())
	if cfgErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	sourceMode := effectiveSourceMode(cfgVal)
	repo := effectiveGitHubRepo(cfgVal)

	if sourceMode == sourceModeOffline {
		normVer, status, reason := validateStrictUpgradeTargetVersion(input.TargetVersion, version.Version)
		if status != "ok" {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"has_update":                     false,
				"current_version":                version.Version,
				"latest":                         nil,
				"source":                         sourceModeOffline,
				"check_skipped":                  true,
				"docker_upgrade_mode":            dockerUpgradeModeOfflineLocal,
				"docker_upgrade_commands":        nil,
				"docker_commands_ready":          false,
				"docker_upgrade_target_version":  "",
				"docker_commands_blocked_reason": reason,
				"checked_at":                     time.Now().UTC().Format(time.RFC3339),
				"message":                        "当前为离线升级模式，未联网检查更新，也不代表当前已是最新版本；" + reason,
			})
			return
		}
		_, cmds := buildDockerUpgradeCommandsForSource(normVer, sourceModeOffline, repo, false, nil)
		if cmds == nil {
			const badReason = "目标版本号格式无效，无法安全生成离线升级命令。"
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"has_update":                     false,
				"current_version":                version.Version,
				"latest":                         nil,
				"source":                         sourceModeOffline,
				"check_skipped":                  true,
				"docker_upgrade_mode":            dockerUpgradeModeOfflineLocal,
				"docker_upgrade_commands":        nil,
				"docker_commands_ready":          false,
				"docker_upgrade_target_version":  "",
				"docker_commands_blocked_reason": badReason,
				"checked_at":                     time.Now().UTC().Format(time.RFC3339),
				"message":                        "当前为离线升级模式，未联网检查更新，也不代表当前已是最新版本；" + badReason,
			})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"has_update":                     false,
			"current_version":                version.Version,
			"latest":                         nil,
			"source":                         sourceModeOffline,
			"check_skipped":                  true,
			"docker_upgrade_mode":            dockerUpgradeModeOfflineLocal,
			"docker_upgrade_commands":        cmds,
			"docker_commands_ready":          true,
			"docker_upgrade_target_version":  normVer,
			"docker_commands_blocked_reason": "",
			"checked_at":                     time.Now().UTC().Format(time.RFC3339),
			"message":                        fmt.Sprintf("当前为离线升级模式，未联网检查更新，也不代表当前已是最新版本；已按明确指定的目标版本 v%s 生成离线校验与升级命令，请上传完整资产包与 SHA256SUMS 后执行。", normVer),
		})
		return
	}

	reqCtx, cancel := context.WithTimeout(r.Context(), defaultAPITimeout)
	defer cancel()

	if sourceMode == sourceModeGitHubPublic || sourceMode == sourceModeGitHubPrivate {
		isPrivate := sourceMode == sourceModeGitHubPrivate
		ghToken := effectiveGitHubToken(cfgVal, cfgSec)
		includePrerelease := cfgVal.AllowPrerelease || cfgVal.Channel == "beta"
		list, resolvedRepo, apiOrigin, allowHosts, lErr := s.fetchGitHubReleasesList(reqCtx, cfgVal, cfgSec)
		if lErr != nil {
			writeUpgradeError(w, r, lErr, ghToken)
			return
		}

		var chosen *githubReleasePayload
		chosenVer := ""
		pendingVer := ""
		for i := range list {
			rel := list[i]
			if rel.Draft {
				continue
			}
			if !includePrerelease && rel.Prerelease {
				continue
			}
			ver := normalizeSemverString(rel.TagName)
			if ver == "" {
				ver = normalizeSemverString(rel.Name)
			}
			if ver == "" {
				continue
			}
			if len(missingReleaseAssets(rel)) > 0 {
				if pendingVer == "" || compareSemver(ver, pendingVer) > 0 {
					pendingVer = ver
				}
				continue
			}
			if chosen == nil || compareSemver(ver, chosenVer) > 0 {
				chosen = &list[i]
				chosenVer = ver
			}
		}

		pendingHigherThanCurrent := pendingVer != "" && compareSemver(pendingVer, version.Version) > 0
		if chosen == nil {
			out := map[string]any{
				"has_update":      false,
				"current_version": version.Version,
				"latest":          nil,
				"source":          "github_release",
				"source_mode":     sourceMode,
				"repo":            resolvedRepo,
				"release_url":     "",
				"checked_at":      time.Now().UTC().Format(time.RFC3339),
			}
			if pendingVer != "" {
				pendingTag := "v" + pendingVer
				out["pending_version"] = pendingVer
				out["message"] = "版本 " + pendingTag + " 发行资产尚在校验准备中，待完整资产与 SHA256SUMS 就绪后再开放升级。"
			} else {
				out["message"] = "当前未发现可用的正式或预发布版本。"
			}
			httpx.WriteJSON(w, http.StatusOK, out)
			return
		}

		manifest := s.upgradeManifestFromGitHub(*chosen)
		if strings.TrimSpace(manifest.Version) == "" {
			writeUpgradeError(w, r, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "发行版本无效", "GitHub Release 缺少有效版本号。"), ghToken)
			return
		}
		s.enrichGitHubManifestForCheck(reqCtx, &manifest, isPrivate, apiOrigin, ghToken, allowHosts)

		hasUpdate := compareSemver(manifest.Version, version.Version) > 0
		if pendingHigherThanCurrent && !hasUpdate {
			pendingTag := "v" + pendingVer
			httpx.WriteJSON(w, http.StatusOK, map[string]any{
				"has_update":      false,
				"current_version": version.Version,
				"latest":          manifest,
				"pending_version": pendingVer,
				"source":          "github_release",
				"source_mode":     sourceMode,
				"repo":            resolvedRepo,
				"release_url":     manifest.ReleaseURL,
				"checked_at":      time.Now().UTC().Format(time.RFC3339),
				"message":         "版本 " + pendingTag + " 发行资产尚在校验准备中，待完整资产与 SHA256SUMS 就绪后再开放升级。",
			})
			return
		}

		dockerMode := dockerModeForSource(sourceMode, false, &manifest)
		var cmds map[string]string
		cmdsReady := false
		cmdTargetVer := ""
		cmdBlockedReason := noNewerVersionCmdBlockedReason
		if hasUpdate {
			dockerMode, cmds = buildDockerUpgradeCommandsForSource(manifest.Version, sourceMode, resolvedRepo, false, &manifest)
			if cmds != nil {
				cmdsReady = true
				cmdTargetVer = manifest.Version
				cmdBlockedReason = ""
			} else {
				cmdBlockedReason = "目标发行版本号格式无效，无法安全生成升级命令。"
			}
		}
		out := map[string]any{
			"has_update":                     hasUpdate,
			"current_version":                version.Version,
			"latest":                         manifest,
			"source":                         "github_release",
			"source_mode":                    sourceMode,
			"repo":                           resolvedRepo,
			"release_url":                    manifest.ReleaseURL,
			"docker_upgrade_mode":            dockerMode,
			"docker_upgrade_commands":        cmds,
			"docker_commands_ready":          cmdsReady,
			"docker_upgrade_target_version":  cmdTargetVer,
			"docker_commands_blocked_reason": cmdBlockedReason,
			"checked_at":                     time.Now().UTC().Format(time.RFC3339),
		}
		if pendingVer != "" && compareSemver(pendingVer, manifest.Version) > 0 {
			out["pending_version"] = pendingVer
			out["message"] = "版本 v" + pendingVer + " 发行资产尚在校验准备中，已跳过并推荐最近一个资产齐全的可升级版本 v" + manifest.Version + "。"
		}
		httpx.WriteJSON(w, http.StatusOK, out)
		return
	}

	feedToken := effectiveFeedToken(cfgVal, cfgSec)
	manifest, _, _, fErr := s.fetchCustomFeedManifest(reqCtx, cfgVal, cfgSec)
	if fErr != nil {
		writeUpgradeError(w, r, fErr, feedToken)
		return
	}
	hasUpdate := compareSemver(manifest.Version, version.Version) > 0
	dockerMode := dockerModeForSource(sourceModeCustomFeed, feedToken != "", &manifest)
	var cmds map[string]string
	cmdsReady := false
	cmdTargetVer := ""
	cmdBlockedReason := noNewerVersionCmdBlockedReason
	if hasUpdate {
		dockerMode, cmds = buildDockerUpgradeCommandsForSource(manifest.Version, sourceModeCustomFeed, repo, feedToken != "", &manifest)
		if cmds != nil {
			cmdsReady = true
			cmdTargetVer = manifest.Version
			cmdBlockedReason = ""
		} else {
			cmdBlockedReason = "目标发行版本号格式无效，无法安全生成升级命令。"
		}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"has_update":                     hasUpdate,
		"current_version":                version.Version,
		"latest":                         manifest,
		"source":                         sourceModeCustomFeed,
		"source_mode":                    sourceModeCustomFeed,
		"repo":                           "",
		"release_url":                    manifest.ReleaseURL,
		"docker_upgrade_mode":            dockerMode,
		"docker_upgrade_commands":        cmds,
		"docker_commands_ready":          cmdsReady,
		"docker_upgrade_target_version":  cmdTargetVer,
		"docker_commands_blocked_reason": cmdBlockedReason,
		"checked_at":                     time.Now().UTC().Format(time.RFC3339),
	})
}

type upgradePreflightInput struct {
	Mode          string `json:"mode,omitempty"` // env | verify_package
	TargetVersion string `json:"target_version,omitempty"`
}

// HandleUpgradePreflight 处理 POST /api/v1/staff/system/upgrade/preflight（仅 super_admin）。
// 空体 / {} / {"mode":"env"} 保持既有 6 项环境体检；{"mode":"verify_package","target_version":"..."} 执行无切换真实下载与验包预检。
func (s *Service) HandleUpgradePreflight(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input upgradePreflightInput
	if r.Body != nil {
		rawBody, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		if len(strings.TrimSpace(string(rawBody))) > 0 {
			if err := jsonx.DecodeStrict(strings.NewReader(string(rawBody)), &input); err != nil {
				httpapi.WriteBadRequest(w, r, "预检参数无效："+err.Error(), nil)
				return
			}
		}
	}
	mode := strings.TrimSpace(input.Mode)
	if mode == "verify_package" {
		s.handleUpgradeVerifyPackagePreflight(w, r, p, input.TargetVersion)
		return
	}
	if mode != "" && mode != "env" {
		httpapi.WriteBadRequest(w, r, "预检模式仅支持 env 或 verify_package。", nil)
		return
	}

	ctx := r.Context()
	type checkItem struct {
		Key    string `json:"key"`
		Label  string `json:"label"`
		Status string `json:"status"` // ok | warn | fail
		Detail string `json:"detail"`
	}
	checks := make([]checkItem, 0, 6)
	allOK := true

	// 1. PostgreSQL & Schema
	schemaVer := s.currentDBSchema(ctx)
	if err := s.Pool.Ping(ctx); err != nil {
		checks = append(checks, checkItem{Key: "postgres", Label: "PostgreSQL 连通与迁移版本", Status: "fail", Detail: "数据库不可达"})
		allOK = false
	} else {
		st := "ok"
		detail := fmt.Sprintf("连接正常，当前 Schema 版本 v%d（代码期望 v%d）", schemaVer, version.ExpectedSchema)
		if schemaVer < version.ExpectedSchema {
			st = "warn"
			detail = fmt.Sprintf("当前 Schema v%d 低于代码期望 v%d，升级时将自动执行增量迁移", schemaVer, version.ExpectedSchema)
		}
		checks = append(checks, checkItem{Key: "postgres", Label: "PostgreSQL 连通与迁移版本", Status: st, Detail: detail})
	}

	// 2. Redis
	if s.Redis == nil {
		checks = append(checks, checkItem{Key: "redis", Label: "Redis 缓存与队列", Status: "warn", Detail: "未注入 Redis 客户端（测试环境或降级模式）"})
	} else if err := s.Redis.Ping(ctx).Err(); err != nil {
		checks = append(checks, checkItem{Key: "redis", Label: "Redis 缓存与队列", Status: "fail", Detail: "Redis 不可达"})
		allOK = false
	} else {
		checks = append(checks, checkItem{Key: "redis", Label: "Redis 缓存与队列", Status: "ok", Detail: "Redis 响应正常"})
	}

	// 3. 磁盘剩余空间 (>= 512MB；未知或无法读取一律 fail，绝不静默放行；父挂载缺失禁止创建目录)
	_, diskStatus, diskDetail, baseDirReady := s.probeUpgradeDisk()
	checks = append(checks, checkItem{Key: "disk", Label: "可用磁盘空间", Status: diskStatus, Detail: diskDetail})
	if diskStatus != "ok" {
		allOK = false
	}

	// 4. 无并发升级锁
	var activeCnt int
	_ = s.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM upgrade_runs
		WHERE state IN ('pending','preflight','backing_up','migrating','swapping','verifying')
	`).Scan(&activeCnt)
	if activeCnt > 0 {
		checks = append(checks, checkItem{Key: "lock", Label: "并发升级互斥锁", Status: "fail", Detail: "当前已有正在执行的升级任务，请等待完成后再操作"})
		allOK = false
	} else {
		checks = append(checks, checkItem{Key: "lock", Label: "并发升级互斥锁", Status: "ok", Detail: "空闲，无并发升级任务"})
	}

	// 5. 部署模式与升级助手脚本真实可执行性探测（Docker / 受限 systemd 一律 fail-closed）
	readiness := s.evaluateNativeLiveExecReadiness()
	if version.DeployMode() == "docker" {
		checks = append(checks, checkItem{Key: "helper", Label: "部署模式与升级入口（deploy_mode=docker）", Status: "warn", Detail: readiness.BlockedReason})
	} else if !readiness.Ready {
		checks = append(checks, checkItem{Key: "helper", Label: "升级执行助手（UPGRADE_HELPER_CMD）", Status: "warn", Detail: readiness.BlockedReason})
	} else {
		checks = append(checks, checkItem{Key: "helper", Label: "升级执行助手（UPGRADE_HELPER_CMD）", Status: "ok", Detail: "已通过运行环境与可执行性探测，允许调用外部原子升级助手"})
	}

	// 6. 暂存与备份目录可写（仅在升级根目录通过挂载父目录核验后才创建子目录）
	if !baseDirReady {
		checks = append(checks, checkItem{Key: "storage", Label: "暂存与备份目录权限", Status: "fail", Detail: "升级根目录未就绪或预期挂载父目录缺失，未自动创建暂存与备份目录"})
		allOK = false
	} else {
		writeOK := true
		for _, d := range []string{s.upgradeStagingDir(), s.upgradeBackupDir()} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				writeOK = false
				break
			}
			probe := filepath.Join(d, ".write-probe")
			if err := os.WriteFile(probe, []byte("ok"), 0o600); err != nil {
				writeOK = false
				break
			}
			_ = os.Remove(probe)
		}
		if !writeOK {
			checks = append(checks, checkItem{Key: "storage", Label: "暂存与备份目录权限", Status: "fail", Detail: "无法写入升级暂存或备份目录"})
			allOK = false
		} else {
			checks = append(checks, checkItem{Key: "storage", Label: "暂存与备份目录权限", Status: "ok", Detail: "暂存与备份目录读写正常"})
		}
	}

	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": allOK, "checks": checks})
}

func (s *Service) handleUpgradeVerifyPackagePreflight(w http.ResponseWriter, r *http.Request, p StaffPrincipal, rawTargetVer string) {
	targetVer := normalizeSemverString(rawTargetVer)
	if targetVer == "" || !safeReleaseVerRe.MatchString(targetVer) {
		httpapi.WriteBadRequest(w, r, "请指定合法的目标正式版本号（target_version）。", nil)
		return
	}
	cfgVal, cfgSec, _, cfgErr := s.loadUpgradeConfigStrict(r.Context())
	if cfgErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	tmpDir, err := os.MkdirTemp("", "linketic-verify-*")
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()
	tmpPkg := filepath.Join(tmpDir, "package.tar.gz")

	reqCtx, cancel := context.WithTimeout(r.Context(), defaultPkgDLTimeout)
	defer cancel()
	verified, vErr := s.downloadAndVerifyOnlinePackage(reqCtx, cfgVal, cfgSec, targetVer, tmpPkg)

	out := map[string]any{
		"ok":             vErr == nil,
		"mode":           "verify_package",
		"target_version": targetVer,
		"steps":          []verifyPackageStep{},
	}
	auditMeta := map[string]any{
		"mode":                 "verify_package",
		"target_version":       targetVer,
		"ok":                   vErr == nil,
		"super_admin_override": true,
	}
	if verified != nil {
		out["steps"] = verified.Steps
		out["verified_version"] = verified.VerifiedVersion
		out["verified_arch"] = verified.VerifiedArch
		out["verified_schema_version"] = verified.VerifiedSchema
		out["asset_name"] = verified.AssetName
		out["sha256"] = verified.SHA256
		auditMeta["verified_version"] = verified.VerifiedVersion
		auditMeta["verified_arch"] = verified.VerifiedArch
		auditMeta["verified_schema_version"] = verified.VerifiedSchema
		auditMeta["asset_name"] = verified.AssetName
		auditMeta["sha256"] = verified.SHA256
	}
	if vErr != nil {
		safeMsg := redactUpgradeSecrets(vErr.Message, effectiveGitHubToken(cfgVal, cfgSec), effectiveFeedToken(cfgVal, cfgSec))
		out["error_code"] = vErr.Code
		out["error"] = safeMsg
		auditMeta["error_code"] = vErr.Code
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.upgrade_package_verified", "upgrade_package", nil, logx.RequestIDFromContext(r.Context()), auditMeta)
	httpx.WriteJSON(w, http.StatusOK, out)
}

// inspectUpgradeTarGz 严格校验 tar.gz 安全性（防路径穿越、越界软链）并提取 manifest.json。
func inspectUpgradeTarGz(pkgPath string) (upgradeManifest, error) {
	f, err := os.Open(pkgPath)
	if err != nil {
		return upgradeManifest{}, err
	}
	defer func() { _ = f.Close() }()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return upgradeManifest{}, errors.New("不是有效的 gzip 压缩包")
	}
	defer func() { _ = gr.Close() }()
	const (
		maxUpgradeTarEntries     = 50000
		maxUpgradeExtractedBytes = int64(2) << 30 // 2 GiB 总解压上限，防止 gzip/tar bomb
	)
	tr := tar.NewReader(gr)
	var manifest upgradeManifest
	var hasManifest bool
	var entryCount int
	var totalExtracted int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return upgradeManifest{}, errors.New("升级包 tar 结构损坏")
		}
		entryCount++
		if entryCount > maxUpgradeTarEntries {
			return upgradeManifest{}, errors.New("升级包条目数量超出安全上限")
		}
		if hdr.Size < 0 || hdr.Size > maxUpgradeExtractedBytes-totalExtracted {
			return upgradeManifest{}, errors.New("升级包解压体积超出安全上限")
		}
		name := filepath.ToSlash(strings.ReplaceAll(hdr.Name, `\`, "/"))
		clean := filepath.ToSlash(filepath.Clean(name))
		if strings.HasPrefix(name, "/") || strings.HasPrefix(clean, "../") || clean == ".." || hasDotDotSegment(hdr.Name) {
			return upgradeManifest{}, fmt.Errorf("升级包包含非法穿越路径：%s", hdr.Name)
		}
		if hdr.Typeflag == tar.TypeSymlink || hdr.Typeflag == tar.TypeLink {
			linkClean := filepath.ToSlash(strings.ReplaceAll(hdr.Linkname, `\`, "/"))
			if strings.HasPrefix(linkClean, "/") || hasDotDotSegment(hdr.Linkname) {
				return upgradeManifest{}, fmt.Errorf("升级包包含越界链接：%s", hdr.Name)
			}
		}
		if clean == "manifest.json" || clean == "./manifest.json" {
			mb, rErr := io.ReadAll(io.LimitReader(tr, 256<<10+1))
			if rErr != nil {
				return upgradeManifest{}, errors.New("读取 manifest.json 失败")
			}
			if len(mb) > 256<<10 {
				return upgradeManifest{}, errors.New("manifest.json 体积超出上限")
			}
			totalExtracted += int64(len(mb))
			if jErr := json.Unmarshal(mb, &manifest); jErr != nil || strings.TrimSpace(manifest.Version) == "" {
				return upgradeManifest{}, errors.New("manifest.json 格式无效或缺少 version")
			}
			hasManifest = true
		} else if hdr.Typeflag == tar.TypeReg || hdr.Typeflag == tar.TypeRegA {
			rem := maxUpgradeExtractedBytes - totalExtracted
			copied, cErr := io.CopyN(io.Discard, tr, rem+1)
			if cErr != nil && !errors.Is(cErr, io.EOF) {
				return upgradeManifest{}, errors.New("升级包内容读取失败")
			}
			if copied > rem {
				return upgradeManifest{}, errors.New("升级包实际解压体积超出安全上限")
			}
			totalExtracted += copied
		}
	}
	if !hasManifest {
		return upgradeManifest{}, errors.New("升级包根目录缺少 manifest.json")
	}
	return manifest, nil
}

// HandleUploadUpgrade 处理 POST /api/v1/staff/system/upgrade/upload（仅 super_admin，multipart 上限 300MB）。
func (s *Service) HandleUploadUpgrade(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxUpgradeBytes+1024*1024)
	if err := r.ParseMultipartForm(16 << 20); err != nil {
		httpapi.WriteBadRequest(w, r, "上传升级包过大或格式无效（最大 300 MB）。", nil)
		return
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		httpapi.WriteBadRequest(w, r, "请选择需要上传的 .tar.gz 升级包文件（字段名 file）。", nil)
		return
	}
	defer func() { _ = file.Close() }()
	expectedSHA := strings.ToLower(strings.TrimSpace(r.FormValue("sha256")))

	if err := os.MkdirAll(s.upgradeStagingDir(), 0o700); err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	pkgID := id.NewV7().String()
	dstPath := filepath.Join(s.upgradeStagingDir(), pkgID+".tar.gz")
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	h := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(out, h), io.LimitReader(file, maxUpgradeBytes+1))
	_ = out.Close()
	if copyErr != nil || written > maxUpgradeBytes || written == 0 {
		_ = os.Remove(dstPath)
		httpapi.WriteBadRequest(w, r, "写入升级包失败或超出 300 MB 上限。", nil)
		return
	}
	actualSHA := hex.EncodeToString(h.Sum(nil))
	if expectedSHA != "" && actualSHA != expectedSHA {
		_ = os.Remove(dstPath)
		httpapi.WriteBadRequest(w, r, "SHA-256 校验不一致，已拒绝并清除上传文件。", nil)
		return
	}
	manifest, err := inspectUpgradeTarGz(dstPath)
	if err != nil {
		_ = os.Remove(dstPath)
		httpapi.WriteBadRequest(w, r, err.Error(), nil)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.upgrade_package_uploaded", "upgrade_package", nil, logx.RequestIDFromContext(r.Context()),
		map[string]any{"package_id": pkgID, "version": manifest.Version, "sha256": actualSHA, "size_bytes": written, "super_admin_override": true})
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"package_id":            pkgID,
		"version":               manifest.Version,
		"target_schema_version": manifest.TargetSchemaVersion,
		"sha256":                actualSHA,
		"changelog_md":          manifest.ChangelogMD,
		"size_bytes":            written,
	})
}

type executeUpgradeInput struct {
	Source        string `json:"source"` // online | upload
	PackageID     string `json:"package_id,omitempty"`
	PackageURL    string `json:"package_url,omitempty"`
	PackageSHA256 string `json:"package_sha256,omitempty"`
	ToVersion     string `json:"to_version,omitempty"`
	ToSchema      int    `json:"to_schema,omitempty"`
	DryRun        bool   `json:"dry_run,omitempty"`
}

// HandleExecuteUpgrade 处理 POST /api/v1/staff/system/upgrade/execute（仅 super_admin）。
func (s *Service) HandleExecuteUpgrade(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	var input executeUpgradeInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "执行升级参数无效："+err.Error(), nil)
		return
	}
	if input.Source != "online" && input.Source != "upload" {
		httpapi.WriteBadRequest(w, r, "升级来源仅支持 online 或 upload。", nil)
		return
	}
	if !input.DryRun {
		readiness := s.evaluateNativeLiveExecReadiness()
		if !readiness.Ready {
			title := "当前环境禁止在线执行升级"
			switch readiness.BlockedCode {
			case "docker_deploy_mode":
				title = "容器部署不支持宿主机升级助手"
			case "upgrade_live_disabled":
				title = "已暂停正式在线升级"
			case "helper_not_configured":
				title = "未配置真实升级执行助手"
			case "helper_not_executable":
				title = "升级执行助手不可执行"
			}
			httpapi.WriteConflict(w, r, readiness.BlockedCode, title, readiness.BlockedReason)
			return
		}
	}
	s.ReconcileStaleUpgradeRuns(r.Context())
	cfgVal, cfgSec, _, cfgErr := s.loadUpgradeConfigStrict(r.Context())
	if cfgErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	toVer := strings.TrimSpace(input.ToVersion)
	if toVer == "" {
		toVer = "pending-verify"
	}
	runID := id.NewV7()
	fromSchema := s.currentDBSchema(r.Context())
	toSchema := input.ToSchema
	trustedSHA := ""
	var trustedPkgURL string
	var stagedOnlinePath string
	var stagedUploadPath string
	var expectedArch string

	if input.Source == "online" && !input.DryRun {
		normVer := normalizeSemverString(input.ToVersion)
		if normVer == "" || !safeReleaseVerRe.MatchString(normVer) {
			httpapi.WriteBadRequest(w, r, "在线真实升级必须指定合法的目标正式版本号（to_version）。", nil)
			return
		}
		if err := os.MkdirAll(s.upgradeStagingDir(), 0o700); err != nil {
			httpapi.WriteInternal(w, r)
			return
		}
		partPath := filepath.Join(s.upgradeStagingDir(), runID.String()+".tar.gz.part")
		dlCtx, cancel := context.WithTimeout(r.Context(), defaultPkgDLTimeout)
		verified, vErr := s.downloadAndVerifyOnlinePackage(dlCtx, cfgVal, cfgSec, normVer, partPath)
		cancel()
		if vErr != nil {
			_ = os.Remove(partPath)
			writeUpgradeError(w, r, vErr, effectiveGitHubToken(cfgVal, cfgSec), effectiveFeedToken(cfgVal, cfgSec))
			return
		}
		if reqURL := strings.TrimSpace(input.PackageURL); reqURL != "" && reqURL != verified.DownloadURL {
			_ = os.Remove(partPath)
			httpapi.WriteConflict(w, r, "upgrade_input_mismatch", "提交的升级包地址与服务端校验值不符", "服务端已重新解析目标发行版下载地址，与请求参数不一致，已阻断本次升级。")
			return
		}
		if reqSHA := strings.TrimSpace(input.PackageSHA256); reqSHA != "" && !strings.EqualFold(reqSHA, verified.SHA256) {
			_ = os.Remove(partPath)
			httpapi.WriteConflict(w, r, "upgrade_input_mismatch", "提交的校验摘要与服务端实测不符", "服务端下载并实测的 SHA-256 摘要与请求参数不一致，已阻断本次升级。")
			return
		}
		stagedOnlinePath = filepath.Join(s.upgradeStagingDir(), runID.String()+".tar.gz")
		if err := os.Rename(partPath, stagedOnlinePath); err != nil {
			_ = os.Remove(partPath)
			httpapi.WriteInternal(w, r)
			return
		}
		_ = os.Chmod(stagedOnlinePath, 0o600)
		toVer = verified.VerifiedVersion
		toSchema = verified.VerifiedSchema
		trustedSHA = verified.SHA256
		trustedPkgURL = verified.DownloadURL
		expectedArch = verified.VerifiedArch
		if compareSemver(toVer, version.Version) <= 0 {
			_ = os.Remove(stagedOnlinePath)
			httpapi.WriteConflict(w, r, "upgrade_downgrade_blocked", "禁止通过升级入口降级或重复安装同版本",
				fmt.Sprintf("目标版本 v%s 不高于当前运行版本 v%s。如需降级，请改用独立回滚流程。", toVer, version.Version))
			return
		}
	} else if input.Source == "upload" && !input.DryRun {
		pkgID := strings.TrimSpace(input.PackageID)
		if _, err := uuid.Parse(pkgID); err != nil {
			httpapi.WriteBadRequest(w, r, "本地上传升级必须提供有效的 package_id（UUID）。", map[string]string{"package_id": "UUID 无效"})
			return
		}
		candidatePath := filepath.Join(s.upgradeStagingDir(), pkgID+".tar.gz")
		computedSHA, manifest, vErr := verifyUploadedStagedPackage(candidatePath)
		if vErr != nil {
			httpapi.WriteBadRequest(w, r, "暂存升级包校验失败："+vErr.Error(), nil)
			return
		}
		if reqSHA := strings.TrimSpace(input.PackageSHA256); reqSHA != "" && !strings.EqualFold(reqSHA, computedSHA) {
			httpapi.WriteConflict(w, r, "upgrade_input_mismatch", "提交的校验摘要与暂存包实测不符", "服务端已对暂存升级包重算 SHA-256，与请求参数不一致，已阻断本次升级。")
			return
		}
		manifestVer := normalizeSemverString(manifest.Version)
		if manifestVer == "" || !safeReleaseVerRe.MatchString(manifestVer) {
			httpapi.WriteBadRequest(w, r, "暂存升级包 manifest.json 的 version 格式不合法。", nil)
			return
		}
		if compareSemver(manifestVer, version.Version) <= 0 {
			httpapi.WriteConflict(w, r, "upgrade_downgrade_blocked", "禁止通过升级入口降级或重复安装同版本",
				fmt.Sprintf("上传包版本 v%s 不高于当前运行版本 v%s。如需降级，请改用独立回滚流程。", manifestVer, version.Version))
			return
		}
		goos, goarch := upgradePlatform(r.Context())
		if !isArchCompatible(manifest.Arch, goos, goarch) {
			httpapi.WriteBadRequest(w, r, fmt.Sprintf("上传包架构（%s）与当前节点（%s/%s）不兼容。", manifest.Arch, goos, goarch), map[string]string{"package_id": "架构不兼容"})
			return
		}
		if manifest.TargetSchemaVersion <= 0 {
			httpapi.WriteBadRequest(w, r, "上传包 manifest.json 缺少有效的 target_schema_version（须为正整数）。", map[string]string{"package_id": "Schema 版本无效"})
			return
		}
		expectedArch = goos + "/" + goarch
		if strings.TrimSpace(manifest.Arch) != "" {
			mOS, mArch := normalizeArchToken(manifest.Arch)
			if mOS != "" {
				expectedArch = mOS + "/" + mArch
			} else {
				expectedArch = goos + "/" + mArch
			}
		}
		stagedUploadPath = candidatePath
		trustedSHA = computedSHA
		trustedPkgURL = "" // 严禁采信客户端提交的 package_url
		toVer = manifestVer
		toSchema = manifest.TargetSchemaVersion
	}

	initLogs, _ := json.Marshal([]upgradeStepLog{{
		Step:   "queued",
		Status: "ok",
		Detail: "已创建升级任务" + map[bool]string{true: "（流程模拟 · 未验证下载和验包 · 未替换真实二进制）", false: ""}[input.DryRun],
		At:     time.Now().UTC().Format(time.RFC3339),
	}})
	var pkgURL any = nil
	if trustedPkgURL != "" {
		pkgURL = trustedPkgURL
	}
	errUpgradeInProgress := errors.New("upgrade_in_progress")
	if err := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `SELECT pg_advisory_xact_lock($1)`, upgradeAdvisoryLockKey); err != nil {
			return err
		}
		var activeCnt int
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM upgrade_runs
			WHERE state IN ('pending','preflight','backing_up','migrating','swapping','verifying')
		`).Scan(&activeCnt); err != nil {
			return err
		}
		if activeCnt > 0 {
			return errUpgradeInProgress
		}
		_, err := pgtx.Exec(r.Context(), `
			INSERT INTO upgrade_runs (
				id, from_version, to_version, from_schema, to_schema, channel, source,
				package_url, package_sha256, state, step_logs, started_by
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11)
		`, runID, version.Version, toVer, fromSchema, toSchema, cfgVal.Channel, input.Source, pkgURL, trustedSHA, initLogs, p.StaffID)
		return err
	}); err != nil {
		if stagedOnlinePath != "" {
			_ = os.Remove(stagedOnlinePath)
		}
		if errors.Is(err, errUpgradeInProgress) {
			httpapi.WriteConflict(w, r, "upgrade_in_progress", "已有升级任务执行中", "请等待当前升级任务结束后再发起新任务。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.upgrade_executed", "upgrade_run", &runID, logx.RequestIDFromContext(r.Context()),
		map[string]any{
			"source":               input.Source,
			"to_version":           toVer,
			"to_schema":            toSchema,
			"package_sha256":       trustedSHA,
			"dry_run":              input.DryRun,
			"super_admin_override": true,
		})

	if input.DryRun {
		go s.runDryRunUpgrade(runID, toVer)
	} else {
		// 解耦启动外部升级脚本，避免 core-api 重启时中断升级；命令行/环境变量/日志/审计严禁出现任何令牌。
		var cmdArgs []string
		if input.Source == "online" {
			cmdArgs = []string{
				"--run-id", runID.String(),
				"--source", "upload",
				"--package", stagedOnlinePath,
				"--sha256", trustedSHA,
				"--expected-version", toVer,
				"--expected-arch", expectedArch,
				"--require-sha256",
			}
		} else {
			cmdArgs = []string{
				"--run-id", runID.String(),
				"--source", "upload",
				"--package", stagedUploadPath,
				"--sha256", trustedSHA,
				"--expected-version", toVer,
				"--expected-arch", expectedArch,
				"--require-sha256",
			}
		}
		cmd := exec.Command(s.Config.UpgradeHelperCmd, cmdArgs...)
		cmd.Env = append(os.Environ(), "LINKETIC_RUN_STATE_DIR="+s.upgradeRunStateDir())
		cmd.SysProcAttr = &syscall.SysProcAttr{}
		if err := cmd.Start(); err != nil {
			if stagedOnlinePath != "" {
				_ = os.Remove(stagedOnlinePath)
			}
			s.appendUpgradeStep(context.Background(), runID, "failed", "launch", "error", "启动升级助手失败："+err.Error(), true)
			httpapi.WriteInternal(w, r)
			return
		}
		go s.watchUpgradeHelper(runID, cmd)
	}

	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{"run_id": runID.String(), "dry_run": input.DryRun})
}

func (s *Service) upgradeRunStateDir() string {
	return filepath.Join(s.upgradeBaseDir(), "run-states")
}

func (s *Service) effectiveUpgradeStaleTimeout() time.Duration {
	if s.UpgradeStaleTimeout > 0 {
		return s.UpgradeStaleTimeout
	}
	return 15 * time.Minute
}

type helperStateFile struct {
	State      string `json:"state"`
	Step       string `json:"step"`
	Reason     string `json:"reason"`
	FinishedAt string `json:"finished_at"`
}

func (s *Service) readHelperStateFile(runID uuid.UUID) (helperStateFile, bool) {
	var st helperStateFile
	p := filepath.Join(s.upgradeRunStateDir(), runID.String()+".status")
	raw, err := os.ReadFile(p)
	if err != nil {
		return st, false
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return st, false
	}
	switch st.State {
	case "succeeded", "rolled_back", "failed":
		return st, true
	default:
		return st, false
	}
}

func (s *Service) finalizeRunIfNonTerminal(ctx context.Context, runID uuid.UUID, state, step, status, detail string) {
	entry, _ := json.Marshal([]upgradeStepLog{{
		Step:   step,
		Status: status,
		Detail: detail,
		At:     time.Now().UTC().Format(time.RFC3339),
	}})
	_, _ = s.Pool.Exec(ctx, `
		UPDATE upgrade_runs
		SET state = $2, step_logs = step_logs || $3::jsonb,
		    error_message = CASE WHEN $4 = 'error' THEN $5 ELSE error_message END,
		    finished_at = now()
		WHERE id = $1
		  AND finished_at IS NULL
		  AND state IN ('pending','preflight','backing_up','migrating','swapping','verifying')
	`, runID, state, entry, status, detail)
}

func (s *Service) watchUpgradeHelper(runID uuid.UUID, cmd *exec.Cmd) {
	err := cmd.Wait()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if sf, ok := s.readHelperStateFile(runID); ok {
		step := sf.Step
		if step == "" {
			step = "reconcile"
		}
		status := "ok"
		if sf.State == "failed" {
			status = "error"
		} else if sf.State == "rolled_back" {
			status = "warn"
		}
		detail := sf.Reason
		if detail == "" {
			detail = "从状态文件恢复终态: " + sf.State
		}
		s.finalizeRunIfNonTerminal(ctx, runID, sf.State, step, status, detail)
		return
	}
	detail := "升级助手已退出但未写入数据库终态"
	if err != nil {
		detail = "升级助手异常退出: " + err.Error()
	}
	s.finalizeRunIfNonTerminal(ctx, runID, "failed", "watcher", "error", detail)
}

// ReconcileStaleUpgradeRuns 从状态文件回放终态，并将超时失联的非终态任务收敛为 failed。
func (s *Service) ReconcileStaleUpgradeRuns(ctx context.Context) {
	rows, err := s.Pool.Query(ctx, `
		SELECT id, started_at
		FROM upgrade_runs
		WHERE finished_at IS NULL
		  AND state IN ('pending','preflight','backing_up','migrating','swapping','verifying')
	`)
	if err != nil {
		return
	}
	type activeItem struct {
		id        uuid.UUID
		startedAt time.Time
	}
	var items []activeItem
	for rows.Next() {
		var it activeItem
		if rows.Scan(&it.id, &it.startedAt) == nil {
			items = append(items, it)
		}
	}
	rows.Close()

	staleBefore := time.Now().UTC().Add(-s.effectiveUpgradeStaleTimeout())
	for _, it := range items {
		if sf, ok := s.readHelperStateFile(it.id); ok {
			step := sf.Step
			if step == "" {
				step = "reconcile"
			}
			status := "ok"
			if sf.State == "failed" {
				status = "error"
			} else if sf.State == "rolled_back" {
				status = "warn"
			}
			detail := sf.Reason
			if detail == "" {
				detail = "从状态文件回放终态: " + sf.State
			}
			s.finalizeRunIfNonTerminal(ctx, it.id, sf.State, step, status, detail)
			continue
		}
		if it.startedAt.Before(staleBefore) {
			s.finalizeRunIfNonTerminal(ctx, it.id, "failed", "reconcile_timeout", "error", "升级任务超时失联且无终态记录，已收敛为 failed 以解除重试锁")
		}
	}
}

func dryRunUpgradeSteps(toVer string) []struct {
	state, step, detail string
} {
	return []struct {
		state, step, detail string
	}{
		{"preflight", "preflight", "[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 预检 PostgreSQL / Redis / 磁盘 / 互斥锁通过"},
		{"backing_up", "backing_up", "[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 模拟 pg_dump 备份与旧二进制快照完成"},
		{"migrating", "migrating", "[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 校验增量 SQL 顺序与幂等性完成"},
		{"swapping", "swapping", "[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 模拟原子替换二进制并平滑重启 4 服务"},
		{"verifying", "verifying", "[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 模拟 18080–18084 /livez /readyz 健康检查通过"},
		{"succeeded", "done", fmt.Sprintf("[流程模拟 · 未验证下载和验包 · 未替换真实二进制] 演练目标版本 %s 全流程成功", toVer)},
	}
}

func (s *Service) runDryRunUpgrade(runID uuid.UUID, toVer string) {
	ctx := context.Background()
	steps := dryRunUpgradeSteps(toVer)
	for i, st := range steps {
		time.Sleep(180 * time.Millisecond)
		s.appendUpgradeStep(ctx, runID, st.state, st.step, "ok", st.detail, i == len(steps)-1)
	}
}

func (s *Service) appendUpgradeStep(ctx context.Context, runID uuid.UUID, state, step, status, detail string, finish bool) {
	entry, _ := json.Marshal([]upgradeStepLog{{
		Step:   step,
		Status: status,
		Detail: detail,
		At:     time.Now().UTC().Format(time.RFC3339),
	}})
	if finish {
		_, _ = s.Pool.Exec(ctx, `
			UPDATE upgrade_runs
			SET state = $2, step_logs = step_logs || $3::jsonb,
			    error_message = CASE WHEN $4 = 'error' THEN $5 ELSE error_message END,
			    finished_at = now()
			WHERE id = $1
		`, runID, state, entry, status, detail)
		return
	}
	_, _ = s.Pool.Exec(ctx, `
		UPDATE upgrade_runs SET state = $2, step_logs = step_logs || $3::jsonb WHERE id = $1
	`, runID, state, entry)
}

type rollbackUpgradeInput struct {
	RunID string `json:"run_id"`
}

// HandleRollbackUpgrade 处理 POST /api/v1/staff/system/upgrade/rollback（仅 super_admin）。
func (s *Service) HandleRollbackUpgrade(w http.ResponseWriter, r *http.Request) {
	p, ok := s.requireSuperAdmin(w, r)
	if !ok {
		return
	}
	if version.DeployMode() == "docker" {
		httpapi.WriteConflict(w, r, "docker_deploy_mode", "容器部署不支持宿主机回滚助手", "当前运行于 Docker 容器模式（deploy_mode=docker），已拒绝执行 systemctl 回滚助手。请改用宝塔面板、1Panel 或 Docker Compose 切换旧镜像标签并重启恢复。")
		return
	}
	var input rollbackUpgradeInput
	if err := jsonx.DecodeStrict(r.Body, &input); err != nil {
		httpapi.WriteBadRequest(w, r, "回滚参数无效。", nil)
		return
	}
	targetID, err := uuid.Parse(strings.TrimSpace(input.RunID))
	if err != nil {
		httpapi.WriteBadRequest(w, r, "目标升级记录 ID 无效。", nil)
		return
	}
	var bakPath, targetFromVer string
	err = s.Pool.QueryRow(r.Context(), `SELECT backup_path, from_version FROM upgrade_runs WHERE id = $1`, targetID).Scan(&bakPath, &targetFromVer)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpapi.WriteNotFound(w, r)
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	if strings.TrimSpace(bakPath) == "" {
		httpapi.WriteConflict(w, r, "backup_missing", "该记录无可用备份快照", "仅具备有效备份路径的历史升级记录支持一键回滚。")
		return
	}
	// 先执行权限/环境前置检查，拒绝无权限调用后再探测宿主机备份目录（避免路径探测泄露并保住 helper_insufficient_privileges 契约）
	readiness := s.evaluateNativeLiveExecReadiness()
	if !readiness.Ready {
		title := "当前环境禁止在线执行回滚"
		switch readiness.BlockedCode {
		case "upgrade_live_disabled":
			title = "已暂停在线自动回滚"
		case "helper_not_configured":
			title = "未配置真实升级执行助手"
		case "helper_not_executable":
			title = "升级执行助手不可执行"
		}
		detail := readiness.BlockedReason + " 回滚命令：sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>。"
		httpapi.WriteConflict(w, r, readiness.BlockedCode, title, detail)
		return
	}
	bakBaseAbs, bErr := filepath.Abs(s.upgradeBackupDir())
	if bErr != nil {
		httpapi.WriteInternal(w, r)
		return
	}
	if realBase, rErr := filepath.EvalSymlinks(bakBaseAbs); rErr == nil {
		bakBaseAbs = realBase
	}
	bakTargetAbs, tErr := filepath.Abs(strings.TrimSpace(bakPath))
	if tErr != nil || hasDotDotSegment(bakPath) {
		httpapi.WriteConflict(w, r, "backup_path_invalid", "备份路径不合法", "备份目录必须位于受控备份目录内。")
		return
	}
	bakStat, statErr := os.Stat(bakTargetAbs)
	if statErr != nil || !bakStat.IsDir() {
		httpapi.WriteConflict(w, r, "backup_missing", "备份快照目录不存在", "服务器上的备份快照目录已缺失或不是有效目录，无法执行回滚。")
		return
	}
	realTarget := bakTargetAbs
	if rt, rErr := filepath.EvalSymlinks(bakTargetAbs); rErr == nil {
		realTarget = rt
	}
	basePrefix := strings.TrimRight(bakBaseAbs, string(os.PathSeparator)) + string(os.PathSeparator)
	if !strings.HasPrefix(realTarget, basePrefix) {
		httpapi.WriteConflict(w, r, "backup_path_invalid", "备份路径越界", "已拒绝回滚受控备份目录之外的路径。")
		return
	}
	bakPath = realTarget
	s.ReconcileStaleUpgradeRuns(r.Context())
	rbID := id.NewV7()
	initLogs, _ := json.Marshal([]upgradeStepLog{{Step: "rollback_queued", Status: "ok", Detail: "已发起一键回滚至 " + targetFromVer, At: time.Now().UTC().Format(time.RFC3339)}})
	errUpgradeInProgress := errors.New("upgrade_in_progress")
	if err := tx.WithRetry(r.Context(), s.Pool, 3, func(pgtx pgx.Tx) error {
		if _, err := pgtx.Exec(r.Context(), `SELECT pg_advisory_xact_lock($1)`, upgradeAdvisoryLockKey); err != nil {
			return err
		}
		var activeCnt int
		if err := pgtx.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM upgrade_runs
			WHERE state IN ('pending','preflight','backing_up','migrating','swapping','verifying')
		`).Scan(&activeCnt); err != nil {
			return err
		}
		if activeCnt > 0 {
			return errUpgradeInProgress
		}
		_, err := pgtx.Exec(r.Context(), `
			INSERT INTO upgrade_runs (id, from_version, to_version, source, backup_path, state, step_logs, started_by)
			VALUES ($1, $2, $3, 'rollback', $4, 'pending', $5, $6)
		`, rbID, version.Version, targetFromVer, bakPath, initLogs, p.StaffID)
		return err
	}); err != nil {
		if errors.Is(err, errUpgradeInProgress) {
			httpapi.WriteConflict(w, r, "upgrade_in_progress", "已有升级或回滚任务执行中", "请等待当前任务结束后再发起回滚。")
			return
		}
		httpapi.WriteInternal(w, r)
		return
	}
	_ = writeStaffAudit(r.Context(), s.Pool, p, "staff.upgrade_rollback", "upgrade_run", &rbID, logx.RequestIDFromContext(r.Context()),
		map[string]any{"target_run_id": targetID.String(), "backup_path": bakPath, "super_admin_override": true})
	cmd := exec.Command(s.Config.UpgradeHelperCmd, "--run-id", rbID.String(), "--source", "rollback", "--backup-path", bakPath)
	cmd.Env = append(os.Environ(), "LINKETIC_RUN_STATE_DIR="+s.upgradeRunStateDir())
	if err := cmd.Start(); err != nil {
		s.appendUpgradeStep(context.Background(), rbID, "failed", "launch", "error", "启动回滚助手失败："+err.Error(), true)
		httpapi.WriteInternal(w, r)
		return
	}
	go s.watchUpgradeHelper(rbID, cmd)
	httpx.WriteJSON(w, http.StatusAccepted, map[string]any{"run_id": rbID.String()})
}

func hasDotDotSegment(p string) bool {
	normalized := strings.ReplaceAll(p, `\`, "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func verifyUploadedStagedPackage(pkgPath string) (string, upgradeManifest, error) {
	info, err := os.Lstat(pkgPath)
	if err != nil {
		return "", upgradeManifest{}, errors.New("未找到暂存升级包，请先重新上传")
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return "", upgradeManifest{}, errors.New("暂存升级包不是有效的常规非空文件")
	}
	f, err := os.Open(pkgPath)
	if err != nil {
		return "", upgradeManifest{}, errors.New("无法读取暂存升级包")
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		_ = f.Close()
		return "", upgradeManifest{}, errors.New("计算暂存升级包 SHA-256 失败")
	}
	_ = f.Close()
	computedSHA := hex.EncodeToString(h.Sum(nil))
	manifest, err := inspectUpgradeTarGz(pkgPath)
	if err != nil {
		return "", upgradeManifest{}, err
	}
	return computedSHA, manifest, nil
}

// HandleGetUpgradeRun 处理 GET /api/v1/staff/system/upgrade/runs/{id}（ops / super_admin）。
func (s *Service) HandleGetUpgradeRun(w http.ResponseWriter, r *http.Request) {
	if _, ok := requireAnyRole(w, r, "ops"); !ok {
		return
	}
	s.ReconcileStaleUpgradeRuns(r.Context())
	runID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	item, err := s.fetchUpgradeRun(r.Context(), runID)
	if err != nil {
		httpapi.WriteNotFound(w, r)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, item)
}
