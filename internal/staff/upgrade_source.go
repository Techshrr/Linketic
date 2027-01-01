package staff

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/linketic/linketic/internal/platform/domainx"
	"github.com/linketic/linketic/internal/platform/httpx"
	"github.com/linketic/linketic/internal/platform/version"
)

const (
	sourceModeGitHubPublic  = "github_public"
	sourceModeGitHubPrivate = "github_private"
	sourceModeCustomFeed    = "custom_feed"
	sourceModeOffline       = "offline"

	dockerUpgradeModeOnlinePublic = "online_public"
	dockerUpgradeModeCustomFeed   = "custom_feed"
	dockerUpgradeModeOfflineLocal = "offline_local"

	githubAPIVersion    = "2022-11-28"
	maxChecksumBytes    = 2 << 20 // 2 MiB
	maxRedirectHops     = 5
	defaultAPITimeout   = 10 * time.Second
	defaultPkgDLTimeout = 120 * time.Second
)

var (
	validGitHubRepoRe    = regexp.MustCompile(`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`)
	strictSemverTargetRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$`)
	validSHA256HexRe     = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	strictSumLineRe      = regexp.MustCompile(`^([0-9a-fA-F]{64})[ \t]+\*?(.+)$`)
	redactTokenRes       = []*regexp.Regexp{
		regexp.MustCompile(`(?i)authorization\s*:\s*bearer\s+[^\s,;'"<>]+`),
		regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._\-+=]{8,}`),
		regexp.MustCompile(`gh[pousr]_[A-Za-z0-9_]{6,}`),
		regexp.MustCompile(`github_pat_[A-Za-z0-9_]{6,}`),
		regexp.MustCompile(`glpat-[A-Za-z0-9._\-]{6,}`),
	}
)

type upgradePlatformCtxKey struct{}
type upgradeAllowTestHostsCtxKey struct{}

type upgradePlatformInfo struct {
	goos   string
	goarch string
}

// withUpgradePlatform 供单元测试在 context 内注入目标平台，零全局状态且不改动 Service 结构。
func withUpgradePlatform(ctx context.Context, goos, goarch string) context.Context {
	return context.WithValue(ctx, upgradePlatformCtxKey{}, upgradePlatformInfo{
		goos:   strings.ToLower(strings.TrimSpace(goos)),
		goarch: strings.ToLower(strings.TrimSpace(goarch)),
	})
}

func upgradePlatform(ctx context.Context) (string, string) {
	if p, ok := ctx.Value(upgradePlatformCtxKey{}).(upgradePlatformInfo); ok && p.goos != "" && p.goarch != "" {
		return p.goos, p.goarch
	}
	return runtime.GOOS, runtime.GOARCH
}

// withUpgradeAllowTestHosts 仅限单元测试放行指定本地 httptest 主机（格式 hostname 或 host:port），生产路径永不设置。
func withUpgradeAllowTestHosts(ctx context.Context, hosts ...string) context.Context {
	allow := make(map[string]bool, len(hosts))
	for _, raw := range hosts {
		h := strings.ToLower(strings.TrimSpace(raw))
		if h == "" {
			continue
		}
		if u, err := url.Parse(h); err == nil && u.Host != "" {
			allow[normalizeHostPort(u)] = true
			continue
		}
		allow[h] = true
	}
	return context.WithValue(ctx, upgradeAllowTestHostsCtxKey{}, allow)
}

func upgradeAllowTestHostsFromCtx(ctx context.Context) map[string]bool {
	if m, ok := ctx.Value(upgradeAllowTestHostsCtxKey{}).(map[string]bool); ok && len(m) > 0 {
		out := make(map[string]bool, len(m))
		for k, v := range m {
			if v {
				out[k] = true
			}
		}
		return out
	}
	return nil
}

func isValidSourceMode(m string) bool {
	switch m {
	case sourceModeGitHubPublic, sourceModeGitHubPrivate, sourceModeCustomFeed, sourceModeOffline:
		return true
	default:
		return false
	}
}

// effectiveSourceMode 兼容旧库空值自动推断：feed_url 非空为 custom_feed，否则为 github_public。
func effectiveSourceMode(v UpgradeConfigValue) string {
	m := strings.TrimSpace(v.SourceMode)
	if isValidSourceMode(m) {
		return m
	}
	if strings.TrimSpace(v.FeedURL) != "" {
		return sourceModeCustomFeed
	}
	return sourceModeGitHubPublic
}

func validateGitHubRepo(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return defaultGitHubRepo, nil
	}
	if !validGitHubRepoRe.MatchString(s) {
		return "", errors.New("GitHub 仓库格式无效，必须为 owner/repo（仅允许字母、数字、点、短横线与下划线）。")
	}
	parts := strings.Split(s, "/")
	if len(parts) != 2 || parts[0] == "." || parts[0] == ".." || parts[1] == "." || parts[1] == ".." {
		return "", errors.New("GitHub 仓库格式无效，不允许包含 . 或 .. 路径段。")
	}
	return s, nil
}

func effectiveGitHubRepo(v UpgradeConfigValue) string {
	repo, err := validateGitHubRepo(v.GitHubRepo)
	if err != nil || repo == "" {
		return defaultGitHubRepo
	}
	return repo
}

// effectiveGitHubToken 读取 GitHub 专用令牌。
// 仅当旧记录 source_mode 为空、feed_url 为空且 github_token 为空时兼容回落到 feed_token；
// 一旦显式区分 source_mode 或 feed_url，严禁跨源混用。
func effectiveGitHubToken(v UpgradeConfigValue, sec upgradeConfigSecrets) string {
	if tok := strings.TrimSpace(sec.GitHubToken); tok != "" {
		return tok
	}
	if strings.TrimSpace(v.SourceMode) == "" && strings.TrimSpace(v.FeedURL) == "" {
		return strings.TrimSpace(sec.FeedToken)
	}
	return ""
}

// effectiveFeedToken 仅在自定义源场景读取 FeedToken，严禁回落到 GitHubToken。
func effectiveFeedToken(v UpgradeConfigValue, sec upgradeConfigSecrets) string {
	if effectiveSourceMode(v) != sourceModeCustomFeed {
		return ""
	}
	return strings.TrimSpace(sec.FeedToken)
}

type upgradeClassifiedError struct {
	Code    string
	Title   string
	Message string
	Status  int
}

func (e *upgradeClassifiedError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func newUpgradeError(status int, code, title, msg string) *upgradeClassifiedError {
	if status == 0 {
		status = http.StatusBadRequest
	}
	return &upgradeClassifiedError{
		Code:    code,
		Title:   title,
		Message: msg,
		Status:  status,
	}
}

func redactUpgradeSecrets(msg string, extraSecrets ...string) string {
	out := msg
	for _, s := range extraSecrets {
		tok := strings.TrimSpace(s)
		if tok != "" {
			out = strings.ReplaceAll(out, tok, "[REDACTED]")
		}
	}
	for _, re := range redactTokenRes {
		out = re.ReplaceAllString(out, "[REDACTED]")
	}
	return out
}

func writeUpgradeError(w http.ResponseWriter, r *http.Request, err *upgradeClassifiedError, secrets ...string) {
	status := err.Status
	if status == 0 {
		status = http.StatusBadRequest
	}
	httpx.WriteProblem(w, r, status, err.Code, err.Title, redactUpgradeSecrets(err.Message, secrets...), nil)
}

func classifyUpgradeUpstreamError(sourceLabel string, err error, secrets ...string) *upgradeClassifiedError {
	if err == nil {
		return nil
	}
	safeErr := redactUpgradeSecrets(err.Error(), secrets...)
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return newUpgradeError(http.StatusBadRequest, "upgrade_upstream_timeout", "上游检查超时",
			fmt.Sprintf("请求 %s 超时（%s），请确认服务器出网连接、DNS 解析或稍后重试。", sourceLabel, safeErr))
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return newUpgradeError(http.StatusBadRequest, "upgrade_upstream_timeout", "上游检查超时",
			fmt.Sprintf("请求 %s 超时，请确认服务器出网连接、防火墙策略或稍后重试。", sourceLabel))
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		inner := ue.Err
		if errors.Is(inner, context.DeadlineExceeded) || errors.Is(inner, context.Canceled) {
			return newUpgradeError(http.StatusBadRequest, "upgrade_upstream_timeout", "上游检查超时",
				fmt.Sprintf("请求 %s 超时，请确认服务器出网连接或稍后重试。", sourceLabel))
		}
		if strings.Contains(safeErr, "安全策略") || strings.Contains(safeErr, "重定向") || strings.Contains(safeErr, "HTTPS 降级") || strings.Contains(safeErr, "本机或内网") || strings.Contains(safeErr, "私网") || strings.Contains(safeErr, "元数据") {
			return newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "上游地址被安全策略拦截",
				fmt.Sprintf("访问 %s 被安全策略拒绝：%s", sourceLabel, safeErr))
		}
		return newUpgradeError(http.StatusBadRequest, "upgrade_network_error", "上游网络不可达",
			fmt.Sprintf("无法连接 %s：%s。请检查服务器出网网络、DNS 或改用离线升级模式。", sourceLabel, safeErr))
	}
	if strings.Contains(safeErr, "安全策略") || strings.Contains(safeErr, "重定向") || strings.Contains(safeErr, "HTTPS 降级") {
		return newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "上游地址被安全策略拦截",
			fmt.Sprintf("访问 %s 被安全策略拒绝：%s", sourceLabel, safeErr))
	}
	return newUpgradeError(http.StatusBadRequest, "upgrade_network_error", "上游网络不可达",
		fmt.Sprintf("无法连接 %s：%s。", sourceLabel, safeErr))
}

func classifyUpgradeHTTPStatus(sourceLabel string, isGitHub bool, resp *http.Response, bodySnippet string, secrets ...string) *upgradeClassifiedError {
	code := resp.StatusCode
	lowerBody := strings.ToLower(bodySnippet)
	switch code {
	case http.StatusUnauthorized:
		if isGitHub {
			return newUpgradeError(http.StatusBadRequest, "upgrade_auth_invalid", "GitHub 凭据无效或已过期",
				"GitHub 返回 HTTP 401：只读令牌无效、已撤销或已过期。请在升级配置中更新具备 Contents: Read 权限的令牌，或改用离线升级模式。")
		}
		return newUpgradeError(http.StatusBadRequest, "upgrade_auth_invalid", "发布源凭据无效",
			fmt.Sprintf("%s 返回 HTTP 401：访问令牌无效或已过期，请核对自定义发布源令牌。", sourceLabel))
	case http.StatusTooManyRequests:
		return newUpgradeError(http.StatusBadRequest, "upgrade_rate_limited", "上游访问限流",
			fmt.Sprintf("%s 触发访问限流（HTTP 429），请稍后重试，或在升级配置中填写只读令牌 / 切换自定义 HTTPS 发布源。", sourceLabel))
	case http.StatusForbidden:
		remaining := strings.TrimSpace(resp.Header.Get("X-RateLimit-Remaining"))
		if remaining == "0" || strings.Contains(lowerBody, "rate limit") {
			return newUpgradeError(http.StatusBadRequest, "upgrade_rate_limited", "上游 API 访问限流",
				fmt.Sprintf("%s 触发访问限流（HTTP 403），请稍后重试，或在升级配置中填写只读 GitHub Token / 私有 HTTPS 发布源。", sourceLabel))
		}
		if isGitHub {
			return newUpgradeError(http.StatusBadRequest, "upgrade_forbidden", "GitHub 访问权限不足",
				"GitHub 返回 HTTP 403：当前令牌权限不足（需至少授予目标仓库 Contents: Read 权限），请检查 Fine-grained PAT 授权范围与有效期。")
		}
		return newUpgradeError(http.StatusBadRequest, "upgrade_forbidden", "发布源访问被拒绝",
			fmt.Sprintf("%s 返回 HTTP 403：权限不足，请检查令牌权限或发布源访问策略。", sourceLabel))
	case http.StatusNotFound:
		if isGitHub {
			return newUpgradeError(http.StatusBadRequest, "upgrade_repo_not_found_or_private", "未找到仓库或仓库为私有",
				"GitHub 返回 HTTP 404：目标仓库或发行版不存在，或仓库已转为私有而当前未配置具备 Contents: Read 权限的有效令牌；也可切换为离线升级模式。")
		}
		return newUpgradeError(http.StatusBadRequest, "upgrade_repo_not_found_or_private", "未找到发布清单或资产",
			fmt.Sprintf("%s 返回 HTTP 404：请核对发布源 URL、版本号及访问权限。", sourceLabel))
	default:
		msg := redactUpgradeSecrets(fmt.Sprintf("%s 返回异常状态 HTTP %d。", sourceLabel, code), secrets...)
		return newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "上游返回异常响应", msg)
	}
}

func normalizeHostPort(u *url.URL) string {
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	port := strings.TrimSpace(u.Port())
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if port == "" || (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		return host
	}
	return host + ":" + port
}

func normalizeURLOriginHost(u *url.URL) string {
	if u == nil {
		return ""
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	hp := normalizeHostPort(u)
	if scheme == "" || hp == "" {
		return ""
	}
	return scheme + "://" + hp
}

func isAllowedTestHost(u *url.URL, allow map[string]bool) bool {
	if u == nil || len(allow) == 0 {
		return false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.User != nil {
		return false
	}
	if allow[normalizeHostPort(u)] {
		return true
	}
	return allow[strings.ToLower(strings.TrimSpace(u.Hostname()))]
}

func validateUpgradeURL(ctx context.Context, raw string, allowTestHosts map[string]bool) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("目标 URL 为空")
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return nil, errors.New("目标 URL 格式无效")
	}
	if u.User != nil {
		return nil, errors.New("目标 URL 不允许包含认证信息")
	}
	if isAllowedTestHost(u, allowTestHosts) {
		return u, nil
	}
	return validateFeedURL(ctx, s, false)
}

func shouldAttachAuth(target *url.URL, authAllowedOrigin string) bool {
	if authAllowedOrigin == "" || target == nil {
		return false
	}
	return normalizeURLOriginHost(target) == authAllowedOrigin
}

func newUpgradeHTTPClient(base *http.Client, timeout time.Duration, authAllowedOrigin string, allowTestHosts map[string]bool) *http.Client {
	c := domainx.NewSSRFSafeHTTPClient(base, timeout, allowTestHosts)
	var origCheck func(req *http.Request, via []*http.Request) error
	if base != nil {
		origCheck = base.CheckRedirect
	}
	c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxRedirectHops {
			return errors.New("重定向次数过多")
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
			return errors.New("安全策略拒绝从 HTTPS 降级重定向至 HTTP")
		}
		if _, err := validateUpgradeURL(req.Context(), req.URL.String(), allowTestHosts); err != nil {
			return err
		}
		if !shouldAttachAuth(req.URL, authAllowedOrigin) {
			req.Header.Del("Authorization")
			req.Header.Del("Proxy-Authorization")
			req.Header.Del("Cookie")
		}
		if origCheck != nil {
			return origCheck(req, via)
		}
		return nil
	}
	return c
}

func doUpgradeGET(
	ctx context.Context,
	baseClient *http.Client,
	rawURL string,
	authAllowedOrigin string,
	token string,
	headers map[string]string,
	allowTestHosts map[string]bool,
	timeout time.Duration,
) (*http.Response, error) {
	u, err := validateUpgradeURL(ctx, rawURL, allowTestHosts)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Linketic/"+version.Version)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if tok := strings.TrimSpace(token); tok != "" && shouldAttachAuth(u, authAllowedOrigin) {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := newUpgradeHTTPClient(baseClient, timeout, authAllowedOrigin, allowTestHosts)
	return client.Do(req)
}

// mergeTestHostsForGitHubMock 在单测显式配置了 UpgradeGitHubAPIURL 时将 mock API 主机加入局部白名单；
// 生产路径（UpgradeGitHubAPIURL == ""）不会放行任何本地/内网地址。
func (s *Service) mergeTestHostsForGitHubMock(ctx context.Context) (apiURL string, apiOrigin string, allowHosts map[string]bool, err error) {
	allowHosts = upgradeAllowTestHostsFromCtx(ctx)
	customAPI := strings.TrimSpace(s.UpgradeGitHubAPIURL)
	if customAPI != "" {
		u, pErr := url.Parse(customAPI)
		if pErr != nil || u.Host == "" {
			return "", "", allowHosts, errors.New("mock GitHub API URL 无效")
		}
		apiOrigin = normalizeURLOriginHost(u)
		if allowHosts == nil {
			allowHosts = make(map[string]bool, 1)
		}
		allowHosts[normalizeHostPort(u)] = true
		return customAPI, apiOrigin, allowHosts, nil
	}
	return "", "https://api.github.com", allowHosts, nil
}

func (s *Service) githubReleasesEndpoint(ctx context.Context, repo string) (apiURL string, apiOrigin string, allowHosts map[string]bool, err error) {
	customAPI, origin, hosts, err := s.mergeTestHostsForGitHubMock(ctx)
	if err != nil {
		return "", "", nil, err
	}
	if customAPI != "" {
		return customAPI, origin, hosts, nil
	}
	return "https://api.github.com/repos/" + repo + "/releases?per_page=10", origin, hosts, nil
}

// parseStrictSHA256SUMS 严格解析 SHA256SUMS：
// - 拒绝任何畸形非空行（允许空行与 # 注释）；
// - 若指定 filenames，则每个目标文件名必须恰好匹配 1 条合法 64 位十六进制摘要；缺失、重复或冲突一律报错。
func parseStrictSHA256SUMS(content []byte, filenames ...string) (map[string]string, error) {
	lines := bytes.Split(content, []byte("\n"))
	counts := make(map[string]int)
	digests := make(map[string]string)

	for idx, rawLine := range lines {
		line := strings.TrimSuffix(string(rawLine), "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		m := strictSumLineRe.FindStringSubmatch(trimmed)
		if m == nil {
			return nil, fmt.Errorf("SHA256SUMS 第 %d 行格式畸形，已拒绝解析", idx+1)
		}
		hash := strings.ToLower(m[1])
		name := strings.TrimSpace(m[2])
		name = strings.ReplaceAll(name, "\\", "/")
		name = strings.TrimPrefix(name, "./")
		if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "..") {
			return nil, fmt.Errorf("SHA256SUMS 第 %d 行包含非法文件名，已拒绝解析", idx+1)
		}
		if prev, exists := digests[name]; exists && prev != hash && len(filenames) == 0 {
			return nil, fmt.Errorf("SHA256SUMS 中 %s 存在冲突摘要", name)
		}
		counts[name]++
		digests[name] = hash
	}

	if len(filenames) == 0 {
		for name, cnt := range counts {
			if cnt > 1 {
				return nil, fmt.Errorf("SHA256SUMS 中 %s 存在重复记录（%d 条）", name, cnt)
			}
		}
		return digests, nil
	}

	// 严格按每个目标文件名检查重复、冲突与缺失
	out := make(map[string]string, len(filenames))
	seen := make(map[string]string, len(filenames))
	// 二次扫描仅针对目标文件名精确判定冲突还是同值重复，报错更清晰
	targetSet := make(map[string]string, len(filenames))
	for _, fn := range filenames {
		norm := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(fn), "\\", "/"), "./")
		if norm == "" {
			return nil, errors.New("待校验的目标文件名为空")
		}
		targetSet[norm] = fn
	}
	for _, rawLine := range lines {
		line := strings.TrimSpace(strings.TrimSuffix(string(rawLine), "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		m := strictSumLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		hash := strings.ToLower(m[1])
		name := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(m[2]), "\\", "/"), "./")
		if _, wanted := targetSet[name]; !wanted {
			continue
		}
		if prev, ok := seen[name]; ok {
			if prev != hash {
				return nil, fmt.Errorf("SHA256SUMS 中 %s 存在冲突的校验摘要", name)
			}
			return nil, fmt.Errorf("SHA256SUMS 中 %s 存在重复校验记录", name)
		}
		seen[name] = hash
	}
	for norm, orig := range targetSet {
		h, ok := seen[norm]
		if !ok {
			return nil, fmt.Errorf("SHA256SUMS 缺少 %s 的校验摘要", norm)
		}
		out[orig] = h
	}
	return out, nil
}

func nativeAssetNameForPlatform(ver, goos, goarch string) string {
	return "linketic-v" + normalizeSemverString(ver) + "-" + goos + "-" + goarch + ".tar.gz"
}

func findReleaseAssetByName(assets []upgradeReleaseAsset, name string) *upgradeReleaseAsset {
	target := strings.TrimSpace(name)
	for i := range assets {
		if strings.TrimSpace(assets[i].Name) == target {
			return &assets[i]
		}
	}
	return nil
}

// selectGitHubAssetDownloadTarget 选择资产下载 URL 与请求头策略：
// 优先使用受控 API 的 asset.URL（Accept: application/octet-stream + X-GitHub-Api-Version），
// 非 API URL 仅限公开模式或与受控 API 同主机。
func selectGitHubAssetDownloadTarget(asset *upgradeReleaseAsset, isPrivate bool, apiOrigin string) (rawURL string, useAPIHeaders bool, err error) {
	if asset == nil {
		return "", false, errors.New("资产不存在")
	}
	apiAssetURL := strings.TrimSpace(asset.URL)
	browserURL := strings.TrimSpace(asset.BrowserDownloadURL)
	if apiAssetURL != "" {
		if u, pErr := url.Parse(apiAssetURL); pErr == nil && u.Host != "" {
			if normalizeURLOriginHost(u) == apiOrigin {
				return apiAssetURL, true, nil
			}
			if !isPrivate {
				return apiAssetURL, true, nil
			}
		}
	}
	if browserURL != "" {
		if isPrivate {
			u, pErr := url.Parse(browserURL)
			if pErr != nil || normalizeURLOriginHost(u) != apiOrigin {
				return "", false, errors.New("私有仓库发行资产缺少受控 GitHub API 下载地址（url），已拒绝向外部地址发送凭据")
			}
		}
		return browserURL, false, nil
	}
	return "", false, fmt.Errorf("发行资产 %s 缺少有效下载地址", asset.Name)
}

func (s *Service) fetchGitHubReleasesList(
	ctx context.Context,
	cfgVal UpgradeConfigValue,
	cfgSec upgradeConfigSecrets,
) ([]githubReleasePayload, string, string, map[string]bool, *upgradeClassifiedError) {
	sourceMode := effectiveSourceMode(cfgVal)
	isPrivate := sourceMode == sourceModeGitHubPrivate
	repo := effectiveGitHubRepo(cfgVal)
	token := effectiveGitHubToken(cfgVal, cfgSec)
	if isPrivate && token == "" {
		return nil, "", "", nil, newUpgradeError(http.StatusBadRequest, "upgrade_token_missing", "缺少 GitHub 只读令牌",
			"当前为私有 GitHub Releases 模式，但未配置只读 GitHub 令牌。请在升级配置中填写具备 Contents: Read 权限的 Fine-grained PAT，或切换为离线升级模式。")
	}
	apiURL, apiOrigin, allowHosts, err := s.githubReleasesEndpoint(ctx, repo)
	if err != nil {
		return nil, "", "", nil, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "GitHub API 地址无效", err.Error())
	}
	headers := map[string]string{
		"Accept":               "application/vnd.github+json",
		"X-GitHub-Api-Version": githubAPIVersion,
	}
	resp, err := doUpgradeGET(ctx, s.UpgradeHTTPClient, apiURL, apiOrigin, token, headers, allowHosts, defaultAPITimeout)
	if err != nil {
		return nil, "", "", nil, classifyUpgradeUpstreamError("GitHub Releases", err, token)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", "", nil, classifyUpgradeHTTPStatus("GitHub Releases", true, resp, string(body), token)
	}
	var list []githubReleasePayload
	if err := json.Unmarshal(body, &list); err != nil {
		var single githubReleasePayload
		if err2 := json.Unmarshal(body, &single); err2 != nil || strings.TrimSpace(single.TagName) == "" {
			return nil, "", "", nil, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "GitHub Releases 响应无效",
				"GitHub Releases 响应格式无效（缺少 tag_name 或列表格式错误）。")
		}
		list = []githubReleasePayload{single}
	}
	return list, repo, apiOrigin, allowHosts, nil
}

func (s *Service) fetchGitHubSHA256SUMS(
	ctx context.Context,
	sumsAsset *upgradeReleaseAsset,
	isPrivate bool,
	apiOrigin string,
	token string,
	allowHosts map[string]bool,
) ([]byte, *upgradeClassifiedError) {
	rawURL, useAPIHeaders, err := selectGitHubAssetDownloadTarget(sumsAsset, isPrivate, apiOrigin)
	if err != nil {
		return nil, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "校验文件地址不可用", err.Error())
	}
	headers := map[string]string{}
	if useAPIHeaders {
		headers["Accept"] = "application/octet-stream"
		headers["X-GitHub-Api-Version"] = githubAPIVersion
	}
	resp, err := doUpgradeGET(ctx, s.UpgradeHTTPClient, rawURL, apiOrigin, token, headers, allowHosts, defaultAPITimeout)
	if err != nil {
		return nil, classifyUpgradeUpstreamError("SHA256SUMS", err, token)
	}
	defer func() { _ = resp.Body.Close() }()
	body, rErr := io.ReadAll(io.LimitReader(resp.Body, maxChecksumBytes+1))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, classifyUpgradeHTTPStatus("SHA256SUMS", true, resp, string(body), token)
	}
	if rErr != nil {
		return nil, newUpgradeError(http.StatusBadRequest, "upgrade_network_error", "读取 SHA256SUMS 失败", "读取 SHA256SUMS 内容时发生网络中断。")
	}
	if len(body) > maxChecksumBytes {
		return nil, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "SHA256SUMS 体积超限", "SHA256SUMS 文件超过 2 MiB 安全上限，已拒绝解析。")
	}
	return body, nil
}

// enrichGitHubManifestForCheck 在不下载完整二进制的前提下定位当前平台原生包与严格解析 SHA256SUMS，
// 明确区分“发现版本”与“能取得/校验文件”。target_schema_version 未知时保持 0 且 schema_status="pending_verify"。
func (s *Service) enrichGitHubManifestForCheck(
	ctx context.Context,
	manifest *upgradeManifest,
	isPrivate bool,
	apiOrigin string,
	token string,
	allowHosts map[string]bool,
) {
	goos, goarch := upgradePlatform(ctx)
	assetName := nativeAssetNameForPlatform(manifest.Version, goos, goarch)
	manifest.Arch = goos + "/" + goarch
	manifest.AssetName = assetName
	manifest.TargetSchemaVersion = 0
	manifest.SchemaStatus = "pending_verify"
	manifest.DownloadURL = ""
	manifest.SHA256 = ""
	manifest.SHA256VerifiedFrom = ""
	manifest.DownloadReady = false

	nativeAsset := findReleaseAssetByName(manifest.Assets, assetName)
	if nativeAsset == nil || nativeAsset.Size <= 0 {
		manifest.DownloadBlockedReason = fmt.Sprintf("发行版缺少适用于当前平台 %s/%s 的原生升级包（%s），请使用离线升级或对应架构资产。", goos, goarch, assetName)
		return
	}
	manifest.AssetID = nativeAsset.ID
	nativeURL, _, selErr := selectGitHubAssetDownloadTarget(nativeAsset, isPrivate, apiOrigin)
	if selErr != nil {
		manifest.DownloadBlockedReason = redactUpgradeSecrets(selErr.Error(), token)
		return
	}
	sumsAsset := findReleaseAssetByName(manifest.Assets, "SHA256SUMS")
	if sumsAsset == nil || sumsAsset.Size <= 0 {
		manifest.DownloadBlockedReason = "发行版缺少 SHA256SUMS 校验文件，无法验证原生升级包完整性。"
		return
	}
	rawSums, fetchErr := s.fetchGitHubSHA256SUMS(ctx, sumsAsset, isPrivate, apiOrigin, token, allowHosts)
	if fetchErr != nil {
		manifest.DownloadBlockedReason = redactUpgradeSecrets("已发现新版本，但暂未能取得可信 SHA256SUMS："+fetchErr.Message, token)
		return
	}
	parsed, pErr := parseStrictSHA256SUMS(rawSums, assetName)
	if pErr != nil {
		manifest.DownloadBlockedReason = redactUpgradeSecrets("已发现新版本，但 SHA256SUMS 校验未通过："+pErr.Error(), token)
		return
	}
	manifest.DownloadURL = nativeURL
	manifest.SHA256 = parsed[assetName]
	manifest.SHA256VerifiedFrom = "SHA256SUMS"
	manifest.DownloadReady = true
	manifest.DownloadBlockedReason = ""
}

func (s *Service) fetchCustomFeedManifest(
	ctx context.Context,
	cfgVal UpgradeConfigValue,
	cfgSec upgradeConfigSecrets,
) (upgradeManifest, string, map[string]bool, *upgradeClassifiedError) {
	allowHosts := upgradeAllowTestHostsFromCtx(ctx)
	u, err := validateUpgradeURL(ctx, cfgVal.FeedURL, allowHosts)
	if err != nil {
		return upgradeManifest{}, "", nil, newUpgradeError(http.StatusBadRequest, "malformed_request", "发布源地址无效", err.Error())
	}
	feedOrigin := normalizeURLOriginHost(u)
	feedToken := effectiveFeedToken(cfgVal, cfgSec)
	resp, err := doUpgradeGET(ctx, s.UpgradeHTTPClient, u.String(), feedOrigin, feedToken, map[string]string{
		"Accept": "application/json",
	}, allowHosts, defaultAPITimeout)
	if err != nil {
		return upgradeManifest{}, "", nil, classifyUpgradeUpstreamError("自定义发布源", err, feedToken)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return upgradeManifest{}, "", nil, classifyUpgradeHTTPStatus("自定义发布源", false, resp, string(body), feedToken)
	}
	var manifest upgradeManifest
	if err := json.Unmarshal(body, &manifest); err != nil || strings.TrimSpace(manifest.Version) == "" {
		return upgradeManifest{}, "", nil, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "发布清单格式无效",
			"发布源返回的清单格式无效（缺少 version）。")
	}
	manifest.Version = normalizeSemverString(manifest.Version)
	if manifest.TargetSchemaVersion > 0 {
		manifest.SchemaStatus = "verified"
	} else {
		manifest.TargetSchemaVersion = 0
		manifest.SchemaStatus = "pending_verify"
	}
	manifest.DownloadReady = false
	manifest.DownloadBlockedReason = ""
	if strings.TrimSpace(manifest.DownloadURL) == "" {
		manifest.DownloadBlockedReason = "自定义发布清单缺少 download_url。"
	} else if !validSHA256HexRe.MatchString(strings.TrimSpace(manifest.SHA256)) {
		manifest.SHA256 = ""
		manifest.DownloadBlockedReason = "自定义发布清单缺少有效的 64 位 SHA-256 校验摘要。"
	} else if _, err := validateUpgradeURL(ctx, manifest.DownloadURL, allowHosts); err != nil {
		manifest.DownloadBlockedReason = "下载包 URL 未通过安全策略校验：" + redactUpgradeSecrets(err.Error(), feedToken)
	} else {
		manifest.SHA256 = strings.ToLower(strings.TrimSpace(manifest.SHA256))
		if manifest.SHA256VerifiedFrom == "" {
			manifest.SHA256VerifiedFrom = "custom_feed"
		}
		manifest.DownloadReady = true
	}
	return manifest, feedOrigin, allowHosts, nil
}

func isSafeHTTPSCommandURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, " \t\r\n'\"`$;&|<>\\") {
		return false
	}
	u, err := url.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" || u.User != nil {
		return false
	}
	return true
}

func strictDockerChecksumShellLines() []string {
	return []string{
		`  verify_pair_strict() {`,
		`    local target hash name count expected actual line`,
		`    [ -f SHA256SUMS ] || { echo "校验失败: 缺少 SHA256SUMS" >&2; exit 1; }`,
		`    for target in "linketic-v${VER}-docker-bundle.tar.gz" "linketic-v${VER}-docker-images-amd64.tar.gz"; do`,
		`      [ -f "$target" ] || { echo "校验失败: 缺少文件 ${target}" >&2; exit 1; }`,
		`      count=0`,
		`      expected=""`,
		`      while IFS= read -r line || [ -n "$line" ]; do`,
		`        line="${line%$'\r'}"`,
		`        [ -z "$line" ] && continue`,
		`        case "$line" in \#*) continue ;; esac`,
		`        if [[ "$line" =~ ^([0-9a-fA-F]{64})[[:space:]]+\*?(.+)$ ]]; then`,
		`          hash="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"`,
		`          name="${BASH_REMATCH[2]#./}"`,
		`          if [ "$name" = "$target" ]; then`,
		`            count=$((count + 1))`,
		`            if [ "$count" -gt 1 ]; then`,
		`              echo "校验失败: SHA256SUMS 中 ${target} 存在重复或冲突记录" >&2`,
		`              exit 1`,
		`            fi`,
		`            expected="$hash"`,
		`          fi`,
		`        else`,
		`          echo "校验失败: SHA256SUMS 包含畸形行" >&2`,
		`          exit 1`,
		`        fi`,
		`      done < SHA256SUMS`,
		`      if [ "$count" -ne 1 ]; then`,
		`        echo "校验失败: SHA256SUMS 中 ${target} 未恰好匹配 1 条记录" >&2`,
		`        exit 1`,
		`      fi`,
		`      actual="$(sha256sum "$target" | awk '{print tolower($1)}')"`,
		`      if [ "$actual" != "$expected" ]; then`,
		`        echo "校验失败: ${target} SHA-256 不匹配" >&2`,
		`        exit 1`,
		`      fi`,
		`    done`,
		`  }`,
		`  verify_pair_strict`,
	}
}

// validateStrictUpgradeTargetVersion 严格校验纯离线升级目标版本：
// 允许可选单个前导 v/V，主体匹配 ^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$，
// 拒绝空值、..、dev、local 及任何 Shell 元字符，且必须严格高于 currentVer。
func validateStrictUpgradeTargetVersion(rawTarget, currentVer string) (normVer, status, reason string) {
	trimmed := strings.TrimSpace(rawTarget)
	if trimmed == "" {
		return "", "empty", "请先填写明确的目标正式版本号（例如 1.5.6）；纯离线升级模式严禁回退或默认使用当前已安装版本。"
	}
	norm, ok := parseStrictSemverTarget(rawTarget)
	if !ok {
		return "", "invalid", "目标版本号格式无效，仅支持标准 SemVer（如 1.5.6 或 v1.5.6），禁止空值、..、dev、local 或任何 Shell 元字符。"
	}
	normCur := normalizeSemverString(currentVer)
	if normCur == "" || !strictSemverTargetRe.MatchString(normCur) {
		return "", "invalid", fmt.Sprintf("当前运行版本（%s）不是有效的 SemVer 正式版本，无法安全校验目标版本 v%s，已拒绝生成升级命令。", strings.TrimSpace(currentVer), norm)
	}
	cmp := compareSemver(norm, normCur)
	if cmp == 0 {
		return "", "same", fmt.Sprintf("目标版本 v%s 与当前已安装版本 v%s 相同，无需重复升级。", norm, normCur)
	}
	if cmp < 0 {
		return "", "downgrade", fmt.Sprintf("目标版本 v%s 低于当前已安装版本 v%s，禁止用于升级命令。降级须走独立回滚流程：docker-ctl.sh rollback <旧镜像标签>（原生部署请执行 sudo /opt/linketic/ops/linketicctl rollback <BACKUP_DIR>）。", norm, normCur)
	}
	return norm, "ok", ""
}

func parseStrictSemverTarget(raw string) (string, bool) {
	if strings.ContainsAny(raw, "\r\n") {
		return "", false
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.Contains(trimmed, "..") {
		return "", false
	}
	if strings.ContainsAny(trimmed, "/\\ \t'\"`$;&|<>(){}*?[]!#%^") {
		return "", false
	}
	s := trimmed
	if strings.HasPrefix(s, "v") || strings.HasPrefix(s, "V") {
		s = s[1:]
	}
	if strings.EqualFold(s, "dev") || strings.EqualFold(s, "local") || !strictSemverTargetRe.MatchString(s) {
		return "", false
	}
	if _, pre := splitSemverCorePre(s); pre != "" {
		for _, part := range strings.Split(pre, ".") {
			if part == "" || strings.EqualFold(part, "dev") || strings.EqualFold(part, "local") {
				return "", false
			}
		}
	}
	return s, true
}

func dockerModeForSource(sourceMode string, hasFeedToken bool, manifest *upgradeManifest) string {
	switch sourceMode {
	case sourceModeGitHubPublic:
		return dockerUpgradeModeOnlinePublic
	case sourceModeCustomFeed:
		if !hasFeedToken && manifest != nil &&
			isSafeHTTPSCommandURL(manifest.DockerBundleURL) &&
			isSafeHTTPSCommandURL(manifest.DockerImagesURL) &&
			isSafeHTTPSCommandURL(manifest.ChecksumsURL) {
			return dockerUpgradeModeCustomFeed
		}
		return dockerUpgradeModeOfflineLocal
	default:
		return dockerUpgradeModeOfflineLocal
	}
}

// buildDockerUpgradeCommandsForSource 按源模式生成安全的 Docker 升级命令（绝不含 --ignore-missing 与任何令牌）。
// 严禁在 targetVer 为空或非法时回退 version.Version 或 "1.0.0"；非法时直接返回 (dockerMode, nil)。
func buildDockerUpgradeCommandsForSource(targetVer, sourceMode, githubRepo string, hasFeedToken bool, manifest *upgradeManifest) (string, map[string]string) {
	dockerMode := dockerModeForSource(sourceMode, hasFeedToken, manifest)
	ver, ok := parseStrictSemverTarget(targetVer)
	if !ok {
		return dockerMode, nil
	}
	repo, err := validateGitHubRepo(githubRepo)
	if err != nil {
		repo = defaultGitHubRepo
	}

	mk := func(flavor string) string {
		dir := "/opt/linketic-docker/" + flavor
		lines := []string{
			"(",
			"  set -euo pipefail",
			`  VER="` + ver + `"`,
		}
		switch dockerMode {
		case dockerUpgradeModeOnlinePublic:
			lines = append(lines,
				`  BASE="https://github.com/`+repo+`/releases/download/v${VER}"`,
				`  mkdir -p /tmp/linketic-upgrade && cd /tmp/linketic-upgrade`,
				`  rm -f "linketic-v${VER}-docker-bundle.tar.gz" "linketic-v${VER}-docker-images-amd64.tar.gz" SHA256SUMS`,
				`  curl -fL -O "${BASE}/linketic-v${VER}-docker-bundle.tar.gz"`,
				`  curl -fL -O "${BASE}/linketic-v${VER}-docker-images-amd64.tar.gz"`,
				`  curl -fL -O "${BASE}/SHA256SUMS"`,
			)
		case dockerUpgradeModeCustomFeed:
			lines = append(lines,
				`  mkdir -p /tmp/linketic-upgrade && cd /tmp/linketic-upgrade`,
				`  rm -f "linketic-v${VER}-docker-bundle.tar.gz" "linketic-v${VER}-docker-images-amd64.tar.gz" SHA256SUMS`,
				`  curl -fL -o "linketic-v${VER}-docker-bundle.tar.gz" '`+strings.TrimSpace(manifest.DockerBundleURL)+`'`,
				`  curl -fL -o "linketic-v${VER}-docker-images-amd64.tar.gz" '`+strings.TrimSpace(manifest.DockerImagesURL)+`'`,
				`  curl -fL -o SHA256SUMS '`+strings.TrimSpace(manifest.ChecksumsURL)+`'`,
			)
		default:
			lines = append(lines,
				`  # 私有仓库 / 离线模式 / 需认证发布源：请先将目标版本的三个文件上传到 /opt/linketic-docker`,
				`  # （linketic-v${VER}-docker-bundle.tar.gz、linketic-v${VER}-docker-images-amd64.tar.gz、SHA256SUMS）`,
				`  cd /opt/linketic-docker`,
			)
			lines = append(lines, strictDockerChecksumShellLines()...)
			lines = append(lines,
				`  STAGE_DIR="$(mktemp -d /opt/linketic-docker/.stage-ctl-XXXXXX)"`,
				`  trap 'rm -rf "${STAGE_DIR}"' EXIT`,
				`  tar -xzf "linketic-v${VER}-docker-bundle.tar.gz" --no-same-owner -C "${STAGE_DIR}" "`+flavor+`/docker-ctl.sh"`,
				`  mkdir -p "`+dir+`"`,
				`  if [ -f "`+dir+`/docker-ctl.sh" ]; then`,
				`    cp -p "`+dir+`/docker-ctl.sh" "`+dir+`/docker-ctl.sh.bak.${VER}"`,
				`  fi`,
				`  install -m 0755 "${STAGE_DIR}/`+flavor+`/docker-ctl.sh" "`+dir+`/docker-ctl.sh"`,
				`  rm -rf "${STAGE_DIR}"`,
				`  cd "`+dir+`"`,
				`  bash ./docker-ctl.sh upgrade-local --version "${VER}" --dir /opt/linketic-docker`,
				`  bash ./docker-ctl.sh version`,
				`  bash ./docker-ctl.sh status`,
				`  bash ./docker-ctl.sh release-gate --mode installable --json`,
				`  # 失败回滚参考：先在 `+dir+` 查看 backups/*.dump，再执行：`,
				`  #   bash ./docker-ctl.sh rollback "linketic/linketic:<旧镜像标签>" --dump backups/<最新.dump>`,
				")",
			)
			return strings.Join(lines, "\n")
		}
		lines = append(lines, strictDockerChecksumShellLines()...)
		lines = append(lines,
			`  ENV_BAK="/opt/linketic-docker/.env.bak.$(date +%Y%m%d%H%M%S)"`,
			`  cp -p "`+dir+`/.env" "${ENV_BAK}"`,
			`  chmod 600 "${ENV_BAK}"`,
			`  mkdir -p /opt/linketic-docker`,
			`  if [ -f "`+dir+`/docker-ctl.sh" ]; then`,
			`    cp -p "`+dir+`/docker-ctl.sh" "`+dir+`/docker-ctl.sh.bak.${VER}"`,
			`  fi`,
			`  tar -xzf "linketic-v${VER}-docker-bundle.tar.gz" --no-same-owner -C /opt/linketic-docker`,
			`  docker load -i "linketic-v${VER}-docker-images-amd64.tar.gz"`,
			`  cd "`+dir+`"`,
			`  bash ./docker-ctl.sh check`,
			`  bash ./docker-ctl.sh upgrade "linketic/linketic:${VER}"`,
			`  ls -lh backups/*.dump | tail -n 3`,
			`  bash ./docker-ctl.sh version`,
			`  bash ./docker-ctl.sh status`,
			`  bash ./docker-ctl.sh release-gate --mode installable --json`,
			`  # 失败回滚参考：cp -p "${ENV_BAK}" "`+dir+`/.env" && (test -f "`+dir+`/docker-ctl.sh.bak.${VER}" && cp -p "`+dir+`/docker-ctl.sh.bak.${VER}" "`+dir+`/docker-ctl.sh" || true) && bash ./docker-ctl.sh rollback "linketic/linketic:<旧版本>" --dump backups/<最新.dump>`,
			")",
		)
		return strings.Join(lines, "\n")
	}

	return dockerMode, map[string]string{
		"bt":       mk("bt"),
		"onepanel": mk("1panel"),
		"linux":    mk("linux"),
	}
}

type nativeExecEnv struct {
	GOOS                     string
	EUID                     int
	NoNewPrivs               bool
	InSystemd                bool
	HelperExists             bool
	HelperExecutable         bool
	HelperTargetIsSelfScript bool
	InstallRootWritable      bool
	ExternalExecutorVerified bool
}

type nativeLiveExecReadiness struct {
	Ready         bool
	Mode          string // helper | ssh_cli_only | docker_cli_only
	BlockedCode   string
	BlockedReason string
}

var (
	nativeExecProbeMu   sync.RWMutex
	nativeExecProbeFunc = defaultNativeExecProbe
)

func probeNativeExecEnv(helperCmd, installRoot string) nativeExecEnv {
	nativeExecProbeMu.RLock()
	fn := nativeExecProbeFunc
	nativeExecProbeMu.RUnlock()
	if fn == nil {
		fn = defaultNativeExecProbe
	}
	return fn(helperCmd, installRoot)
}

func defaultNativeExecProbe(helperCmd, installRoot string) nativeExecEnv {
	env := nativeExecEnv{
		GOOS:                     runtime.GOOS,
		EUID:                     os.Geteuid(),
		ExternalExecutorVerified: strings.EqualFold(strings.TrimSpace(os.Getenv("UPGRADE_EXTERNAL_EXECUTOR_VERIFIED")), "true"),
	}
	if runtime.GOOS == "linux" {
		if statusBytes, err := os.ReadFile("/proc/self/status"); err == nil {
			for _, line := range strings.Split(string(statusBytes), "\n") {
				if strings.HasPrefix(line, "NoNewPrivs:") {
					val := strings.TrimSpace(strings.TrimPrefix(line, "NoNewPrivs:"))
					if val == "1" {
						env.NoNewPrivs = true
					}
					break
				}
			}
		}
		if strings.TrimSpace(os.Getenv("INVOCATION_ID")) != "" {
			env.InSystemd = true
		} else if cgroupBytes, err := os.ReadFile("/proc/self/cgroup"); err == nil {
			if strings.Contains(string(cgroupBytes), ".service") {
				env.InSystemd = true
			}
		}
	}

	trimmedHelper := strings.TrimSpace(helperCmd)
	if trimmedHelper != "" {
		if info, err := os.Stat(trimmedHelper); err == nil && !info.IsDir() {
			env.HelperExists = true
			if runtime.GOOS == "windows" {
				env.HelperExecutable = true
			} else {
				env.HelperExecutable = info.Mode().Perm()&0o111 != 0
			}
		}
		resolved := trimmedHelper
		if rPath, err := filepath.EvalSymlinks(trimmedHelper); err == nil && rPath != "" {
			resolved = rPath
		}
		normResolved := filepath.ToSlash(strings.ToLower(resolved))
		normRaw := filepath.ToSlash(strings.ToLower(trimmedHelper))
		if path.Base(normResolved) == "linketic-upgrade.sh" || strings.HasSuffix(normResolved, "/linketic-upgrade.sh") ||
			path.Base(normRaw) == "linketic-upgrade.sh" || strings.HasSuffix(normRaw, "/linketic-upgrade.sh") {
			env.HelperTargetIsSelfScript = true
		}
	}

	root := strings.TrimSpace(installRoot)
	if root == "" {
		if runtime.GOOS == "linux" {
			root = "/opt/linketic"
		} else {
			root = "."
		}
	}
	if f, err := os.CreateTemp(root, ".lk-write-probe-*"); err == nil {
		probePath := f.Name()
		_ = f.Close()
		_ = os.Remove(probePath)
		env.InstallRootWritable = true
	}
	return env
}

func (s *Service) nativeInstallRoot() string {
	if strings.TrimSpace(s.Config.UpgradeDir) != "" {
		return filepath.Dir(s.upgradeBaseDir())
	}
	if runtime.GOOS == "linux" {
		return "/opt/linketic"
	}
	return filepath.Dir(s.upgradeBaseDir())
}

// evaluateNativeLiveExecReadiness 基于真实运行环境探测判断是否允许后台在线执行升级/回滚助手（fail-closed）。
func (s *Service) evaluateNativeLiveExecReadiness() nativeLiveExecReadiness {
	const sshHint = "默认请在站长 SSH 命令行执行 sudo /opt/linketic/ops/linketicctl upgrade / rollback。"
	if version.DeployMode() == "docker" {
		return nativeLiveExecReadiness{
			Ready:         false,
			Mode:          "docker_cli_only",
			BlockedCode:   "docker_deploy_mode",
			BlockedReason: "当前运行于 Docker 容器模式（deploy_mode=docker），已拒绝执行宿主机 systemctl 升级助手。请改用宝塔面板、1Panel 或 Docker Compose 导入新镜像并重启更新（降级请执行 docker-ctl.sh rollback <旧镜像标签>）。",
		}
	}
	if !s.Config.UpgradeAllowLiveExec {
		return nativeLiveExecReadiness{
			Ready:         false,
			Mode:          "ssh_cli_only",
			BlockedCode:   "upgrade_live_disabled",
			BlockedReason: "环境总开关 UPGRADE_ALLOW_LIVE_EXEC=false，已按安全默认暂停正式在线执行。" + sshHint,
		}
	}
	helperCmd := strings.TrimSpace(s.Config.UpgradeHelperCmd)
	if helperCmd == "" {
		return nativeLiveExecReadiness{
			Ready:         false,
			Mode:          "ssh_cli_only",
			BlockedCode:   "helper_not_configured",
			BlockedReason: "当前节点未配置 UPGRADE_HELPER_CMD，无法在后台执行进程外原子替换；可先使用演练模式（Dry-run）。" + sshHint,
		}
	}
	env := probeNativeExecEnv(helperCmd, s.nativeInstallRoot())
	if !env.HelperExists || !env.HelperExecutable {
		return nativeLiveExecReadiness{
			Ready:         false,
			Mode:          "ssh_cli_only",
			BlockedCode:   "helper_not_executable",
			BlockedReason: "配置的 UPGRADE_HELPER_CMD 不存在、为目录或缺少可执行权限，已拒绝在线执行。" + sshHint,
		}
	}
	if strings.EqualFold(env.GOOS, "linux") {
		if env.HelperTargetIsSelfScript {
			if env.EUID != 0 {
				return nativeLiveExecReadiness{
					Ready:         false,
					Mode:          "ssh_cli_only",
					BlockedCode:   "helper_insufficient_privileges",
					BlockedReason: fmt.Sprintf("当前服务进程权限不足（EUID=%d），不能直接执行 linketic-upgrade.sh 完成原子替换与服务重启。%s", env.EUID, sshHint),
				}
			}
			if env.NoNewPrivs {
				return nativeLiveExecReadiness{
					Ready:         false,
					Mode:          "ssh_cli_only",
					BlockedCode:   "helper_sandbox_restricted",
					BlockedReason: "检测到当前进程处于 NoNewPrivileges 沙盒限制内，无法直接执行 linketic-upgrade.sh。" + sshHint,
				}
			}
			if !env.InstallRootWritable {
				return nativeLiveExecReadiness{
					Ready:         false,
					Mode:          "ssh_cli_only",
					BlockedCode:   "helper_install_root_readonly",
					BlockedReason: "检测到安装根目录当前不可写（只读挂载或权限受限），无法直接执行原子替换。" + sshHint,
				}
			}
			if env.InSystemd {
				return nativeLiveExecReadiness{
					Ready:         false,
					Mode:          "ssh_cli_only",
					BlockedCode:   "helper_same_cgroup_unsafe",
					BlockedReason: "当前服务运行于 systemd cgroup 内，直接执行 linketic-upgrade.sh 会在服务重启时被同 cgroup 终止。" + sshHint,
				}
			}
		} else if env.InSystemd && (env.NoNewPrivs || env.EUID != 0) && !env.ExternalExecutorVerified {
			return nativeLiveExecReadiness{
				Ready:         false,
				Mode:          "ssh_cli_only",
				BlockedCode:   "helper_external_executor_unverified",
				BlockedReason: "当前服务运行于受限 systemd 环境内，且尚未验证独立进程外执行器（UPGRADE_EXTERNAL_EXECUTOR_VERIFIED 未设为 true），已按安全默认阻断在线执行。" + sshHint,
			}
		}
	}
	return nativeLiveExecReadiness{
		Ready: true,
		Mode:  "helper",
	}
}

func normalizeArchToken(raw string) (osPart, archPart string) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return "", ""
	}
	if strings.Contains(s, "/") {
		parts := strings.SplitN(s, "/", 2)
		osPart = strings.TrimSpace(parts[0])
		archPart = strings.TrimSpace(parts[1])
	} else {
		archPart = s
	}
	switch archPart {
	case "x86_64", "x64":
		archPart = "amd64"
	case "aarch64":
		archPart = "arm64"
	}
	return osPart, archPart
}

func isArchCompatible(manifestArch, goos, goarch string) bool {
	mOS, mArch := normalizeArchToken(manifestArch)
	if mArch == "" {
		return false
	}
	_, wantArch := normalizeArchToken(goarch)
	wantOS := strings.ToLower(strings.TrimSpace(goos))
	if mOS != "" && mOS != wantOS {
		return false
	}
	return mArch == wantArch
}

type verifyPackageStep struct {
	Step   string `json:"step"`
	Status string `json:"status"` // ok | error | skipped
	Detail string `json:"detail"`
}

type verifiedOnlinePackage struct {
	TargetVersion   string
	VerifiedVersion string
	VerifiedArch    string
	VerifiedSchema  int
	AssetName       string
	DownloadURL     string
	SHA256          string
	Source          string
	SizeBytes       int64
	Steps           []verifyPackageStep
}

func (s *Service) downloadStreamToFile(
	ctx context.Context,
	rawURL string,
	authAllowedOrigin string,
	token string,
	headers map[string]string,
	allowHosts map[string]bool,
	dstPath string,
	sourceLabel string,
) (shaHex string, size int64, err *upgradeClassifiedError) {
	resp, doErr := doUpgradeGET(ctx, s.UpgradeHTTPClient, rawURL, authAllowedOrigin, token, headers, allowHosts, defaultPkgDLTimeout)
	if doErr != nil {
		return "", 0, classifyUpgradeUpstreamError(sourceLabel, doErr, token)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", 0, classifyUpgradeHTTPStatus(sourceLabel, sourceLabel == "GitHub 发行包", resp, string(snippet), token)
	}
	out, oErr := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if oErr != nil {
		return "", 0, newUpgradeError(http.StatusInternalServerError, "internal_error", "创建暂存文件失败", "无法创建升级包暂存文件，请检查升级目录权限。")
	}
	h := sha256.New()
	written, cErr := io.Copy(io.MultiWriter(out, h), io.LimitReader(resp.Body, maxUpgradeBytes+1))
	_ = out.Close()
	if cErr != nil {
		_ = os.Remove(dstPath)
		return "", 0, classifyUpgradeUpstreamError(sourceLabel, cErr, token)
	}
	if written == 0 || written > maxUpgradeBytes {
		_ = os.Remove(dstPath)
		return "", 0, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "升级包大小异常", "下载的升级包为空或超过 300 MB 安全上限。")
	}
	return hex.EncodeToString(h.Sum(nil)), written, nil
}

// downloadAndVerifyOnlinePackage 执行完整在线验包流水线：
// discover -> fetch_checksums -> download_package -> verify_sha256 -> inspect_manifest。
// 任一步骤失败均删除 dstPath 并返回结构化脱敏错误，绝不泄露令牌。
func (s *Service) downloadAndVerifyOnlinePackage(
	ctx context.Context,
	cfgVal UpgradeConfigValue,
	cfgSec upgradeConfigSecrets,
	rawTargetVer string,
	dstPath string,
) (*verifiedOnlinePackage, *upgradeClassifiedError) {
	targetVer := normalizeSemverString(rawTargetVer)
	if targetVer == "" || !safeReleaseVerRe.MatchString(targetVer) {
		return nil, newUpgradeError(http.StatusBadRequest, "malformed_request", "目标版本号无效", "请指定合法的目标正式版本号。")
	}
	goos, goarch := upgradePlatform(ctx)
	res := &verifiedOnlinePackage{
		TargetVersion: targetVer,
		Steps:         make([]verifyPackageStep, 0, 5),
	}
	addStep := func(step, status, detail string, secrets ...string) {
		res.Steps = append(res.Steps, verifyPackageStep{
			Step:   step,
			Status: status,
			Detail: redactUpgradeSecrets(detail, secrets...),
		})
	}

	sourceMode := effectiveSourceMode(cfgVal)
	if sourceMode == sourceModeOffline {
		addStep("discover", "error", "当前为离线升级模式，未联网下载升级包。")
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_offline_mode", "当前为离线升级模式",
			"离线升级模式下不允许联网下载验包，请在站长本机下载并校验后使用离线上传或 upgrade-local。")
	}

	var (
		expectedSHA string
		dlURL       string
		authOrigin  string
		dlToken     string
		dlHeaders   map[string]string
		allowHosts  map[string]bool
		assetName   string
		sourceLabel string
	)

	if sourceMode == sourceModeCustomFeed {
		sourceLabel = "自定义发布包"
		res.Source = sourceModeCustomFeed
		manifest, feedOrigin, hosts, fErr := s.fetchCustomFeedManifest(ctx, cfgVal, cfgSec)
		if fErr != nil {
			addStep("discover", "error", fErr.Message, effectiveFeedToken(cfgVal, cfgSec))
			return res, fErr
		}
		if compareSemver(manifest.Version, targetVer) != 0 {
			msg := fmt.Sprintf("发布源清单版本（v%s）与目标版本（v%s）不一致。", manifest.Version, targetVer)
			addStep("discover", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_version_mismatch", "版本不一致", msg)
		}
		addStep("discover", "ok", fmt.Sprintf("已定位自定义发布源版本 v%s", manifest.Version))
		authOrigin = feedOrigin
		allowHosts = hosts
		dlToken = effectiveFeedToken(cfgVal, cfgSec)
		dlHeaders = map[string]string{}
		if strings.TrimSpace(manifest.DownloadURL) == "" {
			msg := "自定义发布清单缺少 download_url。"
			addStep("fetch_checksums", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "缺少下载包地址", msg)
		}
		dlURL = strings.TrimSpace(manifest.DownloadURL)
		if pu, pErr := url.Parse(dlURL); pErr == nil && pu.Path != "" {
			assetName = path.Base(pu.Path)
		} else {
			assetName = "upgrade-package.tar.gz"
		}
		if !validSHA256HexRe.MatchString(strings.TrimSpace(manifest.SHA256)) {
			msg := "自定义发布清单缺少有效的 64 位 SHA-256 摘要。"
			addStep("fetch_checksums", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_checksum_invalid", "缺少可信摘要", msg)
		}
		expectedSHA = strings.ToLower(strings.TrimSpace(manifest.SHA256))
		addStep("fetch_checksums", "ok", "已从自定义发布清单取得合法 SHA-256 摘要")
	} else {
		sourceLabel = "GitHub 发行包"
		isPrivate := sourceMode == sourceModeGitHubPrivate
		res.Source = sourceMode
		ghToken := effectiveGitHubToken(cfgVal, cfgSec)
		list, repo, apiOrigin, hosts, lErr := s.fetchGitHubReleasesList(ctx, cfgVal, cfgSec)
		if lErr != nil {
			addStep("discover", "error", lErr.Message, ghToken)
			return res, lErr
		}
		var chosen *githubReleasePayload
		for i := range list {
			rel := list[i]
			if rel.Draft {
				continue
			}
			v := normalizeSemverString(rel.TagName)
			if v == "" {
				v = normalizeSemverString(rel.Name)
			}
			if v != "" && compareSemver(v, targetVer) == 0 {
				chosen = &list[i]
				break
			}
		}
		if chosen == nil {
			msg := fmt.Sprintf("在仓库 %s 中未找到目标版本 v%s。", repo, targetVer)
			addStep("discover", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_repo_not_found_or_private", "未找到目标发行版", msg)
		}
		if missing := missingReleaseAssets(*chosen); len(missing) > 0 {
			msg := fmt.Sprintf("目标版本 v%s 发行资产不完整，缺少：%s", targetVer, strings.Join(missing, "、"))
			addStep("discover", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_assets_incomplete", "发行资产不完整", msg)
		}
		assetName = nativeAssetNameForPlatform(targetVer, goos, goarch)
		nativeAsset := findReleaseAssetByName(chosen.Assets, assetName)
		if nativeAsset == nil || nativeAsset.Size <= 0 {
			msg := fmt.Sprintf("目标版本 v%s 缺少适用于当前平台 %s/%s 的原生包 %s。", targetVer, goos, goarch, assetName)
			addStep("discover", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_arch_mismatch", "缺少匹配平台原生包", msg)
		}
		sumsAsset := findReleaseAssetByName(chosen.Assets, "SHA256SUMS")
		if sumsAsset == nil || sumsAsset.Size <= 0 {
			msg := fmt.Sprintf("目标版本 v%s 缺少 SHA256SUMS 校验文件。", targetVer)
			addStep("discover", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_checksum_missing", "缺少校验清单", msg)
		}
		rawURL, useAPIHeaders, selErr := selectGitHubAssetDownloadTarget(nativeAsset, isPrivate, apiOrigin)
		if selErr != nil {
			addStep("discover", "error", selErr.Error(), ghToken)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_bad_response", "下载地址不可用", selErr.Error())
		}
		addStep("discover", "ok", fmt.Sprintf("已定位 %s v%s 原生包 %s（%s/%s）", repo, targetVer, assetName, goos, goarch))

		rawSums, sErr := s.fetchGitHubSHA256SUMS(ctx, sumsAsset, isPrivate, apiOrigin, ghToken, hosts)
		if sErr != nil {
			addStep("fetch_checksums", "error", sErr.Message, ghToken)
			return res, sErr
		}
		parsedSums, pErr := parseStrictSHA256SUMS(rawSums, assetName)
		if pErr != nil {
			msg := "SHA256SUMS 严格校验失败：" + pErr.Error()
			addStep("fetch_checksums", "error", msg)
			return res, newUpgradeError(http.StatusBadRequest, "upgrade_checksum_invalid", "校验清单无效", msg)
		}
		expectedSHA = parsedSums[assetName]
		addStep("fetch_checksums", "ok", fmt.Sprintf("已严格匹配 %s 的唯一 SHA-256 摘要（前缀 %s）", assetName, expectedSHA[:12]))

		dlURL = rawURL
		authOrigin = apiOrigin
		dlToken = ghToken
		allowHosts = hosts
		dlHeaders = map[string]string{}
		if useAPIHeaders {
			dlHeaders["Accept"] = "application/octet-stream"
			dlHeaders["X-GitHub-Api-Version"] = githubAPIVersion
		}
	}

	res.AssetName = assetName
	res.DownloadURL = dlURL

	actualSHA, written, dlErr := s.downloadStreamToFile(ctx, dlURL, authOrigin, dlToken, dlHeaders, allowHosts, dstPath, sourceLabel)
	if dlErr != nil {
		addStep("download_package", "error", dlErr.Message, dlToken)
		return res, dlErr
	}
	res.SizeBytes = written
	addStep("download_package", "ok", fmt.Sprintf("已下载升级包至临时隔离目录（%d 字节）", written))

	if !strings.EqualFold(actualSHA, expectedSHA) {
		_ = os.Remove(dstPath)
		msg := fmt.Sprintf("SHA-256 校验不匹配（期望 %s，实测 %s），已删除临时文件。", expectedSHA[:12], actualSHA[:12])
		addStep("verify_sha256", "error", msg)
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_sha256_mismatch", "升级包摘要校验失败", msg)
	}
	res.SHA256 = strings.ToLower(actualSHA)
	addStep("verify_sha256", "ok", fmt.Sprintf("SHA-256 摘要校验通过（%s）", res.SHA256))

	pkgManifest, inspErr := inspectUpgradeTarGz(dstPath)
	if inspErr != nil {
		_ = os.Remove(dstPath)
		addStep("inspect_manifest", "error", inspErr.Error())
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_package_invalid", "升级包结构校验失败", inspErr.Error())
	}
	pkgVer := normalizeSemverString(pkgManifest.Version)
	if compareSemver(pkgVer, targetVer) != 0 {
		_ = os.Remove(dstPath)
		msg := fmt.Sprintf("升级包内 manifest.json 版本（v%s）与目标版本（v%s）不一致，已阻断。", pkgVer, targetVer)
		addStep("inspect_manifest", "error", msg)
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_version_mismatch", "升级包版本不匹配", msg)
	}
	if !isArchCompatible(pkgManifest.Arch, goos, goarch) {
		_ = os.Remove(dstPath)
		msg := fmt.Sprintf("升级包架构（%s）与当前节点（%s/%s）不兼容，已阻断。", pkgManifest.Arch, goos, goarch)
		addStep("inspect_manifest", "error", msg)
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_arch_mismatch", "升级包架构不兼容", msg)
	}
	if pkgManifest.TargetSchemaVersion <= 0 {
		_ = os.Remove(dstPath)
		msg := "升级包内 manifest.json 缺少有效的 target_schema_version（须为正整数），已阻断。"
		addStep("inspect_manifest", "error", msg)
		return res, newUpgradeError(http.StatusBadRequest, "upgrade_schema_missing", "升级包 Schema 信息无效", msg)
	}
	verifiedArch := goos + "/" + goarch
	if strings.TrimSpace(pkgManifest.Arch) != "" {
		mOS, mArch := normalizeArchToken(pkgManifest.Arch)
		if mOS != "" {
			verifiedArch = mOS + "/" + mArch
		} else {
			verifiedArch = goos + "/" + mArch
		}
	}
	res.VerifiedVersion = pkgVer
	res.VerifiedArch = verifiedArch
	res.VerifiedSchema = pkgManifest.TargetSchemaVersion
	addStep("inspect_manifest", "ok", fmt.Sprintf("包内 manifest.json 核验通过：v%s / %s / Schema v%d", pkgVer, verifiedArch, pkgManifest.TargetSchemaVersion))
	return res, nil
}
