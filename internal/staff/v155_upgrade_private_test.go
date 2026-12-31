package staff

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/linketic/linketic/internal/platform/id"
	"github.com/linketic/linketic/internal/platform/version"
)

// v154DesensitizedReleaseJSON 为 v1.5.4 真实脱敏 GitHub Release 元数据样本（含 id / url / browser_download_url / size）。
func v154DesensitizedReleaseJSON() githubReleasePayload {
	return githubReleasePayload{
		TagName:     "v1.5.4",
		Name:        "Linketic v1.5.4",
		Body:        "v1.5.4 脱敏样本：验证 GitHub Release 资产解析与严格 SHA256SUMS 校验。",
		HTMLURL:     "https://github.com/Techshrr/Linketic/releases/tag/v1.5.4",
		PublishedAt: "2026-12-30T15:59:13Z",
		Draft:       false,
		Prerelease:  false,
		Assets: []upgradeReleaseAsset{
			{
				ID:                 1540001,
				Name:               "linketic-v1.5.4-linux-amd64.tar.gz",
				URL:                "https://api.github.com/repos/Techshrr/Linketic/releases/assets/1540001",
				BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.4/linketic-v1.5.4-linux-amd64.tar.gz",
				Size:               48234512,
			},
			{
				ID:                 1540002,
				Name:               "linketic-v1.5.4-docker-bundle.tar.gz",
				URL:                "https://api.github.com/repos/Techshrr/Linketic/releases/assets/1540002",
				BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.4/linketic-v1.5.4-docker-bundle.tar.gz",
				Size:               128432,
			},
			{
				ID:                 1540003,
				Name:               "linketic-v1.5.4-docker-images-amd64.tar.gz",
				URL:                "https://api.github.com/repos/Techshrr/Linketic/releases/assets/1540003",
				BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.4/linketic-v1.5.4-docker-images-amd64.tar.gz",
				Size:               182453210,
			},
			{
				ID:                 1540004,
				Name:               "Linketic-v1.5.4-operator-manual-zh.html",
				URL:                "https://api.github.com/repos/Techshrr/Linketic/releases/assets/1540004",
				BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.4/Linketic-v1.5.4-operator-manual-zh.html",
				Size:               324812,
			},
			{
				ID:                 1540005,
				Name:               "SHA256SUMS",
				URL:                "https://api.github.com/repos/Techshrr/Linketic/releases/assets/1540005",
				BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.4/SHA256SUMS",
				Size:               438,
			},
		},
	}
}

func sha256Of(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func makeMockReleaseFixture(t *testing.T, ver, arch string, schema int, token string) (pkgBytes []byte, sumsText string, apiSrv, cdnSrv *httptest.Server, mu *sync.Mutex, apiHeaders, cdnHeaders *[]http.Header, redirectStatus *int) {
	t.Helper()
	var m sync.Mutex
	var ah, ch []http.Header
	rStatus := http.StatusFound

	manifestJSON := fmt.Sprintf(`{"version":%q,"arch":%q,"target_schema_version":%d,"changelog_md":"v%s 测试包"}`, ver, arch, schema, ver)
	pkgBytes = buildTestTarGz(t, map[string]string{
		"manifest.json": manifestJSON,
		"bin/core-api":  "stub-binary-" + ver,
	})
	pkgSHA := sha256Of(pkgBytes)
	sumsText = fmt.Sprintf("%s  linketic-v%s-linux-amd64.tar.gz\n%s  linketic-v%s-docker-bundle.tar.gz\n",
		pkgSHA, ver, strings.Repeat("a", 64), ver)

	cdnSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.Lock()
		ch = append(ch, r.Header.Clone())
		m.Unlock()
		switch r.URL.Path {
		case "/cdn/SHA256SUMS":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte(sumsText))
		case "/cdn/native.tar.gz":
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(pkgBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(cdnSrv.Close)

	apiSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.Lock()
		ah = append(ah, r.Header.Clone())
		curStatus := rStatus
		m.Unlock()

		switch r.URL.Path {
		case "/repos/Techshrr/Linketic/releases":
			if token != "" && r.Header.Get("Authorization") != "Bearer "+token {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"message":"Bad credentials"}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]githubReleasePayload{
				{
					TagName:     "v" + ver,
					Name:        "Linketic v" + ver,
					Body:        "测试发行版 " + ver,
					HTMLURL:     "https://github.com/Techshrr/Linketic/releases/tag/v" + ver,
					PublishedAt: "2026-12-31T00:00:00Z",
					Assets: []upgradeReleaseAsset{
						{ID: 901, Name: "linketic-v" + ver + "-linux-amd64.tar.gz", URL: apiSrv.URL + "/assets/901", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v" + ver + "/linketic-v" + ver + "-linux-amd64.tar.gz", Size: int64(len(pkgBytes))},
						{ID: 902, Name: "linketic-v" + ver + "-docker-bundle.tar.gz", URL: apiSrv.URL + "/assets/902", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v" + ver + "/linketic-v" + ver + "-docker-bundle.tar.gz", Size: 1024},
						{ID: 903, Name: "linketic-v" + ver + "-docker-images-amd64.tar.gz", URL: apiSrv.URL + "/assets/903", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v" + ver + "/linketic-v" + ver + "-docker-images-amd64.tar.gz", Size: 2048},
						{ID: 904, Name: "Linketic-v" + ver + "-operator-manual-zh.html", URL: apiSrv.URL + "/assets/904", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v" + ver + "/Linketic-v" + ver + "-operator-manual-zh.html", Size: 512},
						{ID: 905, Name: "SHA256SUMS", URL: apiSrv.URL + "/assets/905", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v" + ver + "/SHA256SUMS", Size: int64(len(sumsText))},
					},
				},
			})
		case "/assets/905":
			http.Redirect(w, r, cdnSrv.URL+"/cdn/SHA256SUMS", curStatus)
		case "/assets/901":
			http.Redirect(w, r, cdnSrv.URL+"/cdn/native.tar.gz", curStatus)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(apiSrv.Close)

	return pkgBytes, sumsText, apiSrv, cdnSrv, &m, &ah, &ch, &rStatus
}

func TestV155RegressionReproduceV154ReleaseMeta(t *testing.T) {
	rel := v154DesensitizedReleaseJSON()
	svc := &Service{}

	// 1. 复现旧 upgradeManifestFromGitHub 缺口：缺少 download_url / sha256，且 target_schema_version 为 0（不能冒用当前库版本）。
	baseManifest := svc.upgradeManifestFromGitHub(rel)
	if baseManifest.DownloadURL != "" || baseManifest.SHA256 != "" {
		t.Fatalf("复现断言失败：仅由 Release 元数据构造时不应存在 download_url/sha256，实际 url=%q sha=%q", baseManifest.DownloadURL, baseManifest.SHA256)
	}
	if baseManifest.TargetSchemaVersion != 0 || baseManifest.SchemaStatus != "pending_verify" {
		t.Fatalf("复现断言失败：未知 schema 必须为 0 且 pending_verify，实际 schema=%d status=%q", baseManifest.TargetSchemaVersion, baseManifest.SchemaStatus)
	}
	if baseManifest.Assets[0].ID != 1540001 || baseManifest.Assets[0].URL == "" {
		t.Fatalf("githubReleaseAsset 必须保留 id 与 url 字段: %+v", baseManifest.Assets[0])
	}

	// 2. 验证新 enrich 逻辑在 mock API + 跨主机 302 CDN 下补齐 asset_id / asset_name / arch / download_url / sha256 / download_ready=true。
	tok := "ghp_v155_private_regression_token"
	pkgBytes, _, apiSrv, cdnSrv, mu, apiHeaders, cdnHeaders, _ := makeMockReleaseFixture(t, "1.5.4", "linux/amd64", 15, tok)
	svc.UpgradeGitHubAPIURL = apiSrv.URL + "/repos/Techshrr/Linketic/releases"
	svc.UpgradeHTTPClient = apiSrv.Client()

	ctx := withUpgradePlatform(context.Background(), "linux", "amd64")
	ctx = withUpgradeAllowTestHosts(ctx, apiSrv.URL, cdnSrv.URL)

	cfg := UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate, GitHubRepo: "Techshrr/Linketic", Channel: "stable"}
	sec := upgradeConfigSecrets{GitHubToken: tok}
	list, _, apiOrigin, allowHosts, lErr := svc.fetchGitHubReleasesList(ctx, cfg, sec)
	if lErr != nil {
		t.Fatalf("拉取 Release 列表失败: %+v", lErr)
	}
	m := svc.upgradeManifestFromGitHub(list[0])
	svc.enrichGitHubManifestForCheck(ctx, &m, true, apiOrigin, tok, allowHosts)

	wantSHA := sha256Of(pkgBytes)
	if !m.DownloadReady || m.DownloadBlockedReason != "" {
		t.Fatalf("期望 download_ready=true，实际 ready=%v reason=%q", m.DownloadReady, m.DownloadBlockedReason)
	}
	if m.AssetID != 901 || m.AssetName != "linketic-v1.5.4-linux-amd64.tar.gz" || m.Arch != "linux/amd64" {
		t.Fatalf("资产定位错误: id=%d name=%q arch=%q", m.AssetID, m.AssetName, m.Arch)
	}
	if m.SHA256 != wantSHA || m.SHA256VerifiedFrom != "SHA256SUMS" {
		t.Fatalf("SHA256 解析错误: got=%q want=%q from=%q", m.SHA256, wantSHA, m.SHA256VerifiedFrom)
	}
	if m.TargetSchemaVersion != 0 || m.SchemaStatus != "pending_verify" {
		t.Fatalf("Check 阶段绝不得冒用当前 DB 版本: schema=%d status=%q", m.TargetSchemaVersion, m.SchemaStatus)
	}
	if m.DownloadURL != apiSrv.URL+"/assets/901" {
		t.Fatalf("私有仓库必须优先使用 asset.URL，实际 %q", m.DownloadURL)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(*apiHeaders) < 2 {
		t.Fatalf("期望至少 2 次 API 请求（列表 + SHA256SUMS），实际 %d", len(*apiHeaders))
	}
	if got := (*apiHeaders)[1].Get("Accept"); got != "application/octet-stream" {
		t.Fatalf("拉取 SHA256SUMS 应使用 Accept: application/octet-stream，实际 %q", got)
	}
	if got := (*apiHeaders)[1].Get("X-GitHub-Api-Version"); got != "2022-11-28" {
		t.Fatalf("缺少 X-GitHub-Api-Version: 2022-11-28，实际 %q", got)
	}
	if got := (*apiHeaders)[1].Get("Authorization"); got != "Bearer "+tok {
		t.Fatalf("API 主机请求应携带 Bearer 令牌，实际 %q", got)
	}
	if len(*cdnHeaders) != 1 || (*cdnHeaders)[0].Get("Authorization") != "" {
		t.Fatalf("跨主机重定向 CDN 严禁携带 Authorization: %+v", *cdnHeaders)
	}
}

func TestV155ParseStrictSHA256SUMS(t *testing.T) {
	h1 := strings.Repeat("a", 64)
	h2 := strings.Repeat("b", 64)
	h3 := strings.Repeat("c", 64)

	valid := fmt.Sprintf("# comment\r\n\r\n%s  ./linketic-v1.5.5-linux-amd64.tar.gz\r\n%s *linketic-v1.5.5-docker-bundle.tar.gz\n", strings.ToUpper(h1), h2)
	got, err := parseStrictSHA256SUMS([]byte(valid), "linketic-v1.5.5-linux-amd64.tar.gz", "linketic-v1.5.5-docker-bundle.tar.gz")
	if err != nil {
		t.Fatalf("合法 SHA256SUMS 不应报错: %v", err)
	}
	if got["linketic-v1.5.5-linux-amd64.tar.gz"] != h1 || got["linketic-v1.5.5-docker-bundle.tar.gz"] != h2 {
		t.Fatalf("摘要解析结果不正确: %#v", got)
	}

	// 缺失目标文件
	if _, err := parseStrictSHA256SUMS([]byte(valid), "missing.tar.gz"); err == nil || !strings.Contains(err.Error(), "缺少") {
		t.Fatalf("缺失文件必须报错，实际: %v", err)
	}
	// 重复（同值）
	dupSame := h1 + "  foo.tar.gz\n" + h1 + "  ./foo.tar.gz\n"
	if _, err := parseStrictSHA256SUMS([]byte(dupSame), "foo.tar.gz"); err == nil || !strings.Contains(err.Error(), "重复") {
		t.Fatalf("同值重复必须报错，实际: %v", err)
	}
	// 冲突（异值）
	dupDiff := h1 + "  foo.tar.gz\n" + h3 + "  foo.tar.gz\n"
	if _, err := parseStrictSHA256SUMS([]byte(dupDiff), "foo.tar.gz"); err == nil || !strings.Contains(err.Error(), "冲突") {
		t.Fatalf("冲突摘要必须报错，实际: %v", err)
	}
	// 畸形行
	malformed := h1 + "  foo.tar.gz\nnot-a-valid-checksum-line\n"
	if _, err := parseStrictSHA256SUMS([]byte(malformed), "foo.tar.gz"); err == nil || !strings.Contains(err.Error(), "畸形") {
		t.Fatalf("畸形行必须报错，实际: %v", err)
	}
	// 路径穿越文件名
	traversal := h1 + "  ../evil.tar.gz\n"
	if _, err := parseStrictSHA256SUMS([]byte(traversal), "evil.tar.gz"); err == nil || !strings.Contains(err.Error(), "非法文件名") {
		t.Fatalf("非法文件名必须报错，实际: %v", err)
	}
}

func TestV155RedirectStripsAuthAndBlocksDowngrade(t *testing.T) {
	tok := "ghp_redirect_secret_987654"
	for _, status := range []int{http.StatusMovedPermanently, http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(fmt.Sprintf("HTTP_%d", status), func(t *testing.T) {
			var cdnAuth, cdnProxyAuth, cdnCookie string
			cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				cdnAuth = r.Header.Get("Authorization")
				cdnProxyAuth = r.Header.Get("Proxy-Authorization")
				cdnCookie = r.Header.Get("Cookie")
				_, _ = w.Write([]byte("ok"))
			}))
			defer cdn.Close()

			var sameHostAuth string
			var api *httptest.Server
			api = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/same" {
					sameHostAuth = r.Header.Get("Authorization")
					_, _ = w.Write([]byte("same"))
					return
				}
				if r.URL.Path == "/to-same" {
					http.Redirect(w, r, api.URL+"/same", status)
					return
				}
				http.Redirect(w, r, cdn.URL+"/file", status)
			}))
			defer api.Close()

			ctx := withUpgradeAllowTestHosts(context.Background(), api.URL, cdn.URL)
			u, _ := url.Parse(api.URL)
			apiOrigin := normalizeURLOriginHost(u)
			allow := upgradeAllowTestHostsFromCtx(ctx)

			// 跨主机重定向必须剥离 Authorization / Proxy-Authorization / Cookie
			resp, err := doUpgradeGET(ctx, api.Client(), api.URL+"/to-cdn", apiOrigin, tok, map[string]string{
				"Proxy-Authorization": "Basic abc",
				"Cookie":              "sid=secret",
			}, allow, 5*time.Second)
			if err != nil {
				t.Fatalf("跨主机重定向请求失败: %v", err)
			}
			_ = resp.Body.Close()
			if cdnAuth != "" || cdnProxyAuth != "" || cdnCookie != "" {
				t.Fatalf("跨主机重定向未剥离凭据头: auth=%q proxy=%q cookie=%q", cdnAuth, cdnProxyAuth, cdnCookie)
			}

			// 同主机重定向可保留 Authorization
			resp2, err := doUpgradeGET(ctx, api.Client(), api.URL+"/to-same", apiOrigin, tok, nil, allow, 5*time.Second)
			if err != nil {
				t.Fatalf("同主机重定向请求失败: %v", err)
			}
			_ = resp2.Body.Close()
			if sameHostAuth != "Bearer "+tok {
				t.Fatalf("同主机重定向应保留 Authorization，实际 %q", sameHostAuth)
			}
		})
	}

	// 验证 HTTPS -> HTTP 降级被拒绝
	client := newUpgradeHTTPClient(nil, 5*time.Second, "https://api.github.com", map[string]bool{"example.com": true})
	prevReq, _ := http.NewRequest(http.MethodGet, "https://api.github.com/repos/Techshrr/Linketic/releases", nil)
	nextReq, _ := http.NewRequest(http.MethodGet, "http://example.com/pkg.tar.gz", nil)
	if err := client.CheckRedirect(nextReq, []*http.Request{prevReq}); err == nil || !strings.Contains(err.Error(), "HTTPS 降级") {
		t.Fatalf("必须拒绝 HTTPS 降级重定向，实际: %v", err)
	}

	// 验证默认生产策略拦截回环与云元数据 IP
	prodClient := newUpgradeHTTPClient(nil, 5*time.Second, "https://api.github.com", nil)
	for _, blocked := range []string{"https://127.0.0.1/x", "https://169.254.169.254/latest/meta-data", "http://example.com/x"} {
		nr, _ := http.NewRequest(http.MethodGet, blocked, nil)
		if err := prodClient.CheckRedirect(nr, []*http.Request{prevReq}); err == nil {
			t.Fatalf("生产重定向策略必须拦截 %s", blocked)
		}
	}
}

func TestV155ErrorClassificationAndSecretRedaction(t *testing.T) {
	secret := "github_pat_11ABCDEF_SECRET_TOKEN"
	svc := &Service{}

	// github_private 缺令牌直接返回 upgrade_token_missing
	_, _, _, _, missingErr := svc.fetchGitHubReleasesList(context.Background(), UpgradeConfigValue{
		SourceMode: sourceModeGitHubPrivate,
		GitHubRepo: "Techshrr/Linketic",
	}, upgradeConfigSecrets{})
	if missingErr == nil || missingErr.Code != "upgrade_token_missing" {
		t.Fatalf("github_private 缺令牌应返回 upgrade_token_missing，实际 %+v", missingErr)
	}

	// 各类 HTTP 状态码分类
	cases := []struct {
		name     string
		status   int
		hdr      map[string]string
		body     string
		wantCode string
	}{
		{"401_invalid", http.StatusUnauthorized, nil, `{"message":"Bad credentials ` + secret + `"}`, "upgrade_auth_invalid"},
		{"429_ratelimit", http.StatusTooManyRequests, nil, `{}`, "upgrade_rate_limited"},
		{"403_ratelimit_hdr", http.StatusForbidden, map[string]string{"X-RateLimit-Remaining": "0"}, `{}`, "upgrade_rate_limited"},
		{"403_ratelimit_body", http.StatusForbidden, nil, `{"message":"API rate limit exceeded"}`, "upgrade_rate_limited"},
		{"403_forbidden", http.StatusForbidden, map[string]string{"X-RateLimit-Remaining": "4999"}, `{"message":"Resource not accessible by personal access token"}`, "upgrade_forbidden"},
		{"404_private", http.StatusNotFound, nil, `{"message":"Not Found"}`, "upgrade_repo_not_found_or_private"},
		{"502_bad", http.StatusBadGateway, nil, `bad gateway ` + secret, "upgrade_bad_response"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := &http.Response{StatusCode: tc.status, Header: http.Header{}}
			for k, v := range tc.hdr {
				resp.Header.Set(k, v)
			}
			got := classifyUpgradeHTTPStatus("GitHub Releases", true, resp, tc.body, secret)
			if got.Code != tc.wantCode {
				t.Fatalf("分类错误: got=%s want=%s msg=%s", got.Code, tc.wantCode, got.Message)
			}
			if strings.Contains(got.Message, secret) {
				t.Fatalf("错误文案泄露了令牌: %s", got.Message)
			}
		})
	}

	// 超时与网络错误 + 脱敏
	tErr := classifyUpgradeUpstreamError("GitHub Releases", fmt.Errorf("request failed with %s: %w", secret, context.DeadlineExceeded), secret)
	if tErr.Code != "upgrade_upstream_timeout" || strings.Contains(tErr.Message, secret) {
		t.Fatalf("超时分类或脱敏失败: %+v", tErr)
	}
	nErr := classifyUpgradeUpstreamError("GitHub Releases", &url.Error{Op: "Get", URL: "https://api.github.com", Err: errors.New("dial tcp: connection refused Authorization: Bearer ghp_abc123456789")}, "ghp_abc123456789")
	if nErr.Code != "upgrade_network_error" || strings.Contains(nErr.Message, "ghp_abc123456789") {
		t.Fatalf("网络错误分类或脱敏失败: %+v", nErr)
	}

	// 无效 JSON -> upgrade_bad_response
	badJSONSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{invalid-json`))
	}))
	defer badJSONSrv.Close()
	svc.UpgradeGitHubAPIURL = badJSONSrv.URL
	svc.UpgradeHTTPClient = badJSONSrv.Client()
	_, _, _, _, jErr := svc.fetchGitHubReleasesList(context.Background(), UpgradeConfigValue{SourceMode: sourceModeGitHubPublic}, upgradeConfigSecrets{})
	if jErr == nil || jErr.Code != "upgrade_bad_response" {
		t.Fatalf("无效 JSON 应返回 upgrade_bad_response，实际 %+v", jErr)
	}
}

func TestV155DualTokenIsolationAndRepoValidation(t *testing.T) {
	// 源模式兼容推断
	if got := effectiveSourceMode(UpgradeConfigValue{}); got != sourceModeGitHubPublic {
		t.Fatalf("旧空行应推断为 github_public，实际 %q", got)
	}
	if got := effectiveSourceMode(UpgradeConfigValue{FeedURL: "https://feed.example.com/latest.json"}); got != sourceModeCustomFeed {
		t.Fatalf("旧行有 feed_url 应推断为 custom_feed，实际 %q", got)
	}
	if got := effectiveSourceMode(UpgradeConfigValue{SourceMode: sourceModeOffline, FeedURL: "https://feed.example.com/latest.json"}); got != sourceModeOffline {
		t.Fatalf("显式 source_mode 应优先，实际 %q", got)
	}

	// GitHub 仓库格式校验
	for _, okRepo := range []string{"", "Techshrr/Linketic", "my-org.1/repo_2"} {
		if _, err := validateGitHubRepo(okRepo); err != nil {
			t.Fatalf("合法仓库 %q 被误拒: %v", okRepo, err)
		}
	}
	for _, badRepo := range []string{"../evil", "owner/..", "a/b/c", "no-slash", "bad repo/name", "owner/repo?x=1"} {
		if _, err := validateGitHubRepo(badRepo); err == nil {
			t.Fatalf("非法仓库 %q 必须被拒绝", badRepo)
		}
	}

	// 双令牌严格隔离 + 旧行兼容
	legacySec := upgradeConfigSecrets{FeedToken: "ghp_legacy_only"}
	if got := effectiveGitHubToken(UpgradeConfigValue{}, legacySec); got != "ghp_legacy_only" {
		t.Fatalf("旧空行应兼容映射 feed_token -> GitHubToken，实际 %q", got)
	}
	// 一旦显式设置了 source_mode，绝不跨源混用！
	if got := effectiveGitHubToken(UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate}, legacySec); got != "" {
		t.Fatalf("显式 github_private 严禁混用 feed_token，实际 %q", got)
	}
	bothSec := upgradeConfigSecrets{GitHubToken: "ghp_only", FeedToken: "feed_only"}
	if got := effectiveGitHubToken(UpgradeConfigValue{SourceMode: sourceModeGitHubPublic}, bothSec); got != "ghp_only" {
		t.Fatalf("GitHubToken 错取: %q", got)
	}
	if got := effectiveFeedToken(UpgradeConfigValue{SourceMode: sourceModeCustomFeed, FeedURL: "https://feed.example.com/m.json"}, bothSec); got != "feed_only" {
		t.Fatalf("FeedToken 错取: %q", got)
	}
	if got := effectiveFeedToken(UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate}, bothSec); got != "" {
		t.Fatalf("非 custom_feed 模式不得返回 FeedToken，实际 %q", got)
	}
}

func TestV155CheckEnrichDegradesOnChecksumOrArchFailure(t *testing.T) {
	// 1. 缺当前平台原生包（注入 linux/arm64，Release 仅含 linux/amd64）
	tok := "ghp_enrich_tok_123456"
	_, _, apiSrv, cdnSrv, _, _, _, _ := makeMockReleaseFixture(t, "1.5.5", "linux/amd64", 15, tok)
	svc := &Service{UpgradeGitHubAPIURL: apiSrv.URL + "/repos/Techshrr/Linketic/releases", UpgradeHTTPClient: apiSrv.Client()}
	armCtx := withUpgradeAllowTestHosts(withUpgradePlatform(context.Background(), "linux", "arm64"), apiSrv.URL, cdnSrv.URL)
	list, _, apiOrigin, allowHosts, err := svc.fetchGitHubReleasesList(armCtx, UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate}, upgradeConfigSecrets{GitHubToken: tok})
	if err != nil {
		t.Fatal(err)
	}
	mArm := svc.upgradeManifestFromGitHub(list[0])
	svc.enrichGitHubManifestForCheck(armCtx, &mArm, true, apiOrigin, tok, allowHosts)
	if mArm.DownloadReady || !strings.Contains(mArm.DownloadBlockedReason, "linux/arm64") {
		t.Fatalf("错平台应标 download_ready=false 且提示 linux/arm64: %+v", mArm)
	}

	// 2. 私有仓库资产缺少 API url 字段，仅含外部 browser_download_url -> 拒绝发凭据
	mNoAPI := upgradeManifest{
		Version: "1.5.5",
		Assets: []upgradeReleaseAsset{
			{ID: 1, Name: "linketic-v1.5.5-linux-amd64.tar.gz", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.5/linketic-v1.5.5-linux-amd64.tar.gz", Size: 100},
			{ID: 2, Name: "SHA256SUMS", BrowserDownloadURL: "https://github.com/Techshrr/Linketic/releases/download/v1.5.5/SHA256SUMS", Size: 100},
		},
	}
	amdCtx := withUpgradePlatform(context.Background(), "linux", "amd64")
	svc.enrichGitHubManifestForCheck(amdCtx, &mNoAPI, true, "https://api.github.com", tok, nil)
	if mNoAPI.DownloadReady || !strings.Contains(mNoAPI.DownloadBlockedReason, "拒绝向外部地址发送凭据") {
		t.Fatalf("私有资产缺 API url 必须阻断: %+v", mNoAPI)
	}

	// 3. SHA256SUMS 返回畸形内容时版本仍保留但 download_ready=false
	badSumSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("corrupted-sums-data"))
	}))
	defer badSumSrv.Close()
	mBadSum := upgradeManifest{
		Version: "1.5.5",
		Assets: []upgradeReleaseAsset{
			{ID: 1, Name: "linketic-v1.5.5-linux-amd64.tar.gz", URL: badSumSrv.URL + "/pkg", Size: 100},
			{ID: 2, Name: "SHA256SUMS", URL: badSumSrv.URL + "/sums", Size: 20},
		},
	}
	badCtx := withUpgradeAllowTestHosts(withUpgradePlatform(context.Background(), "linux", "amd64"), badSumSrv.URL)
	badOrigin := normalizeURLOriginHost(mustParseURL(t, badSumSrv.URL))
	svc.UpgradeHTTPClient = badSumSrv.Client()
	svc.enrichGitHubManifestForCheck(badCtx, &mBadSum, true, badOrigin, tok, upgradeAllowTestHostsFromCtx(badCtx))
	if mBadSum.DownloadReady || mBadSum.SHA256 != "" || mBadSum.DownloadURL != "" || !strings.Contains(mBadSum.DownloadBlockedReason, "SHA256SUMS") {
		t.Fatalf("SHA256SUMS 畸形时应降级为 download_ready=false 且保留中文提示: %+v", mBadSum)
	}
}

func mustParseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestV155DownloadAndVerifyOnlinePackageScenarios(t *testing.T) {
	tok := "ghp_verify_pkg_secret_tok"
	tmpDir := t.TempDir()

	// 1. 全流程成功
	pkgBytes, _, apiSrv, cdnSrv, _, _, cdnHeaders, _ := makeMockReleaseFixture(t, "1.5.5", "linux/amd64", 15, tok)
	svc := &Service{UpgradeGitHubAPIURL: apiSrv.URL + "/repos/Techshrr/Linketic/releases", UpgradeHTTPClient: apiSrv.Client()}
	ctx := withUpgradeAllowTestHosts(withUpgradePlatform(context.Background(), "linux", "amd64"), apiSrv.URL, cdnSrv.URL)
	dst := filepath.Join(tmpDir, "ok.tar.gz")
	verified, vErr := svc.downloadAndVerifyOnlinePackage(ctx, UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate, GitHubRepo: "Techshrr/Linketic"}, upgradeConfigSecrets{GitHubToken: tok}, "1.5.5", dst)
	if vErr != nil {
		t.Fatalf("正常验包应通过，实际错误: %+v (steps=%+v)", vErr, verified.Steps)
	}
	if verified.VerifiedVersion != "1.5.5" || verified.VerifiedArch != "linux/amd64" || verified.VerifiedSchema != 15 || verified.SHA256 != sha256Of(pkgBytes) {
		t.Fatalf("验包实测字段异常: %+v", verified)
	}
	if len(verified.Steps) != 5 {
		t.Fatalf("期望 5 步验包日志，实际 %d", len(verified.Steps))
	}
	for _, h := range *cdnHeaders {
		if h.Get("Authorization") != "" {
			t.Fatalf("下载包跨主机重定向绝不得携带令牌: %+v", h)
		}
	}

	// 2. 错架构（manifest 为 linux/arm64）
	_, _, badArchAPI, badArchCDN, _, _, _, _ := makeMockReleaseFixture(t, "1.5.5", "linux/arm64", 15, tok)
	svc.UpgradeGitHubAPIURL = badArchAPI.URL + "/repos/Techshrr/Linketic/releases"
	svc.UpgradeHTTPClient = badArchAPI.Client()
	archCtx := withUpgradeAllowTestHosts(withUpgradePlatform(context.Background(), "linux", "amd64"), badArchAPI.URL, badArchCDN.URL)
	archDst := filepath.Join(tmpDir, "bad-arch.tar.gz")
	if _, err := svc.downloadAndVerifyOnlinePackage(archCtx, UpgradeConfigValue{SourceMode: sourceModeGitHubPrivate}, upgradeConfigSecrets{GitHubToken: tok}, "1.5.5", archDst); err == nil || err.Code != "upgrade_arch_mismatch" {
		t.Fatalf("错架构必须返 upgrade_arch_mismatch，实际 %+v", err)
	}
	if _, err := os.Stat(archDst); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("验包失败必须清理临时文件: %s", archDst)
	}

	// 3. 错版本（manifest 为 1.5.4，目标 1.5.5）
	_, _, badVerAPI, badVerCDN, _, _, _, _ := makeMockReleaseFixture(t, "1.5.4", "linux/amd64", 15, tok)
	// 用一个包内写错 version 的自定义 server
	wrongPkg := buildTestTarGz(t, map[string]string{"manifest.json": `{"version":"1.5.4","arch":"linux/amd64","target_schema_version":15}`})
	zeroSchemaPkg := buildTestTarGz(t, map[string]string{"manifest.json": `{"version":"1.5.5","arch":"linux/amd64","target_schema_version":0}`})
	evilPkg := buildTestTarGz(t, map[string]string{"../evil": "bad", "manifest.json": `{"version":"1.5.5","arch":"linux/amd64","target_schema_version":15}`})
	_ = badVerAPI
	_ = badVerCDN

	feedToken := "custom_feed_secret_tok_999"
	for _, sc := range []struct {
		name     string
		pkg      []byte
		claimSHA string
		wantCode string
	}{
		{"wrong_version", wrongPkg, sha256Of(wrongPkg), "upgrade_version_mismatch"},
		{"zero_schema", zeroSchemaPkg, sha256Of(zeroSchemaPkg), "upgrade_schema_missing"},
		{"sha_mismatch", pkgBytes, strings.Repeat("f", 64), "upgrade_sha256_mismatch"},
		{"tar_traversal", evilPkg, sha256Of(evilPkg), "upgrade_package_invalid"},
	} {
		t.Run(sc.name, func(t *testing.T) {
			var dlAuth string
			dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				dlAuth = r.Header.Get("Authorization")
				_, _ = w.Write(sc.pkg)
			}))
			defer dlSrv.Close()

			var feedSrv *httptest.Server
			feedSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/manifest.json" {
					if r.Header.Get("Authorization") != "Bearer "+feedToken {
						w.WriteHeader(http.StatusUnauthorized)
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"version":      "1.5.5",
						"download_url": feedSrv.URL + "/redirect-pkg",
						"sha256":       sc.claimSHA,
					})
					return
				}
				http.Redirect(w, r, dlSrv.URL+"/pkg.tar.gz", http.StatusFound)
			}))
			defer feedSrv.Close()

			s := &Service{UpgradeHTTPClient: feedSrv.Client()}
			cCtx := withUpgradeAllowTestHosts(withUpgradePlatform(context.Background(), "linux", "amd64"), feedSrv.URL, dlSrv.URL)
			fDst := filepath.Join(tmpDir, sc.name+".tar.gz")
			// 同时放入 GitHubToken，确认 custom_feed 绝不混用！
			_, err := s.downloadAndVerifyOnlinePackage(cCtx, UpgradeConfigValue{
				SourceMode: sourceModeCustomFeed,
				FeedURL:    feedSrv.URL + "/manifest.json",
			}, upgradeConfigSecrets{
				GitHubToken: "should_never_be_used_here",
				FeedToken:   feedToken,
			}, "1.5.5", fDst)
			if err == nil || err.Code != sc.wantCode {
				t.Fatalf("期望错误码 %s，实际 %+v", sc.wantCode, err)
			}
			if dlAuth != "" {
				t.Fatalf("custom_feed 下载重定向不得泄漏 feed_token: %q", dlAuth)
			}
			if _, statErr := os.Stat(fDst); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("失败后必须清除临时包: %s", fDst)
			}
		})
	}

	// 4. offline 模式直接拒绝验包
	if _, err := svc.downloadAndVerifyOnlinePackage(context.Background(), UpgradeConfigValue{SourceMode: sourceModeOffline}, upgradeConfigSecrets{}, "1.5.5", filepath.Join(tmpDir, "off.tar.gz")); err == nil || err.Code != "upgrade_offline_mode" {
		t.Fatalf("offline 模式应返回 upgrade_offline_mode，实际 %+v", err)
	}
}

func TestV155DryRunLogsAndDockerUpgradeCommands(t *testing.T) {
	// 1. dry-run 步骤全部明确标识未验证下载和验包
	steps := dryRunUpgradeSteps("1.5.5")
	if len(steps) != 6 {
		t.Fatalf("dry-run 期望 6 步，实际 %d", len(steps))
	}
	for _, st := range steps {
		if !strings.HasPrefix(st.detail, "[流程模拟 · 未验证下载和验包 · 未替换真实二进制]") {
			t.Fatalf("dry-run 日志缺少明确标识: %q", st.detail)
		}
	}

	// 2. Docker 升级命令三种模式安全校验
	pubMode, pubCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeGitHubPublic, "Techshrr/Linketic", false, nil)
	if pubMode != dockerUpgradeModeOnlinePublic {
		t.Fatalf("github_public 应返 online_public，实际 %q", pubMode)
	}
	privMode, privCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeGitHubPrivate, "Techshrr/Linketic", false, nil)
	if privMode != dockerUpgradeModeOfflineLocal {
		t.Fatalf("github_private 应返 offline_local，实际 %q", privMode)
	}
	offMode, offCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeOffline, "Techshrr/Linketic", false, nil)
	if offMode != dockerUpgradeModeOfflineLocal {
		t.Fatalf("offline 应返 offline_local，实际 %q", offMode)
	}
	cfAuthMode, cfAuthCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeCustomFeed, "Techshrr/Linketic", true, &upgradeManifest{
		DockerBundleURL: "https://mirror.example.com/bundle.tar.gz",
		DockerImagesURL: "https://mirror.example.com/images.tar.gz",
		ChecksumsURL:    "https://mirror.example.com/SHA256SUMS",
	})
	if cfAuthMode != dockerUpgradeModeOfflineLocal {
		t.Fatalf("需认证 custom_feed 必须返 offline_local，实际 %q", cfAuthMode)
	}
	cfPubMode, cfPubCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeCustomFeed, "Techshrr/Linketic", false, &upgradeManifest{
		DockerBundleURL: "https://mirror.example.com/linketic-v1.5.5-docker-bundle.tar.gz",
		DockerImagesURL: "https://mirror.example.com/linketic-v1.5.5-docker-images-amd64.tar.gz",
		ChecksumsURL:    "https://mirror.example.com/SHA256SUMS",
	})
	if cfPubMode != dockerUpgradeModeCustomFeed {
		t.Fatalf("无认证且含 3 个 HTTPS URL 的 custom_feed 应返 custom_feed，实际 %q", cfPubMode)
	}
	cfMissingMode, cfMissingCmds := buildDockerUpgradeCommandsForSource("1.5.5", sourceModeCustomFeed, "Techshrr/Linketic", false, &upgradeManifest{})
	if cfMissingMode != dockerUpgradeModeOfflineLocal {
		t.Fatalf("缺少明确 URL 的 custom_feed 必须返 offline_local，绝不回退 GitHub，实际 %q", cfMissingMode)
	}

	// 验证隐私/离线/认证源绝不含 curl 下载、绝不含 GitHub 下载 URL、绝不含 --ignore-missing 与令牌
	for name, set := range map[string]map[string]string{
		"github_private":     privCmds,
		"offline":            offCmds,
		"custom_feed_auth":   cfAuthCmds,
		"custom_feed_no_url": cfMissingCmds,
	} {
		for flavor, script := range set {
			if strings.Contains(script, "curl ") || strings.Contains(script, "https://github.com/") || strings.Contains(script, "--ignore-missing") || strings.Contains(script, "docker compose pull") || strings.Contains(script, "ghp_") || strings.Contains(script, "Authorization") {
				t.Fatalf("%s[%s] 包含禁止的匿名下载/令牌/不安全校验:\n%s", name, flavor, script)
			}
			for _, needle := range []string{"cd /opt/linketic-docker", "verify_pair_strict", "STAGE_DIR=", "docker-ctl.sh.bak.", "install -m 0755", "upgrade-local --version"} {
				if !strings.Contains(script, needle) {
					t.Fatalf("%s[%s] 缺少离线升级关键步骤 %q:\n%s", name, flavor, needle, script)
				}
			}
		}
	}
	for flavor, script := range cfPubCmds {
		if strings.Contains(script, "github.com") || strings.Contains(script, "--ignore-missing") || !strings.Contains(script, "https://mirror.example.com/") {
			t.Fatalf("custom_feed[%s] 必须使用自定义 URL 且绝不回退 GitHub:\n%s", flavor, script)
		}
	}
	for flavor, script := range pubCmds {
		if strings.Contains(script, "--ignore-missing") || !strings.Contains(script, "verify_pair_strict") || !strings.Contains(script, "https://github.com/Techshrr/Linketic/releases/download/") {
			t.Fatalf("online_public[%s] 内容不符合预期:\n%s", flavor, script)
		}
	}

	// 若本机存在 bash（Windows 下 D:\Git\usr\bin\bash.exe），做真实 bash -n 语法检查并实测 verify_pair_strict
	bashBin := ""
	if runtime.GOOS == "windows" {
		if _, err := os.Stat(`D:\Git\usr\bin\bash.exe`); err == nil {
			bashBin = `D:\Git\usr\bin\bash.exe`
		}
	} else if p, err := exec.LookPath("bash"); err == nil {
		bashBin = p
	}
	if bashBin != "" {
		for name, set := range map[string]map[string]string{
			"online_public": pubCmds,
			"custom_feed":   cfPubCmds,
			"offline_local": privCmds,
			"offline":       offCmds,
		} {
			for flavor, script := range set {
				cmd := exec.Command(bashBin, "-n")
				cmd.Stdin = strings.NewReader(script)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("%s[%s] bash -n 语法检查失败: %v\n%s\n脚本:\n%s", name, flavor, err, string(out), script)
				}
			}
		}

		// 实测内联 verify_pair_strict 拒绝缺失与重复，放行完整双文件
		work := t.TempDir()
		bundleContent := []byte("bundle-bytes")
		imagesContent := []byte("images-bytes")
		_ = os.WriteFile(filepath.Join(work, "linketic-v1.5.5-docker-bundle.tar.gz"), bundleContent, 0o600)
		_ = os.WriteFile(filepath.Join(work, "linketic-v1.5.5-docker-images-amd64.tar.gz"), imagesContent, 0o600)
		verifySnippet := "set -euo pipefail\nVER=\"1.5.5\"\n" + strings.Join(strictDockerChecksumShellLines(), "\n") + "\n"
		runVerify := func(sums string) (string, error) {
			_ = os.WriteFile(filepath.Join(work, "SHA256SUMS"), []byte(sums), 0o600)
			c := exec.Command(bashBin, "-c", verifySnippet)
			c.Dir = work
			if runtime.GOOS == "windows" {
				c.Env = append(os.Environ(), "PATH=/usr/bin:/bin")
			}
			out, err := c.CombinedOutput()
			return string(out), err
		}
		bSHA := sha256Of(bundleContent)
		iSHA := sha256Of(imagesContent)
		if out, err := runVerify(bSHA + "  linketic-v1.5.5-docker-bundle.tar.gz\n"); err == nil || !strings.Contains(out, "未恰好匹配 1 条记录") {
			t.Fatalf("verify_pair_strict 必须拒绝缺少 docker-images 记录的 SHA256SUMS，实际 err=%v out=%q", err, out)
		}
		if out, err := runVerify(bSHA + "  linketic-v1.5.5-docker-bundle.tar.gz\n" + bSHA + "  linketic-v1.5.5-docker-bundle.tar.gz\n" + iSHA + "  linketic-v1.5.5-docker-images-amd64.tar.gz\n"); err == nil || !strings.Contains(out, "重复或冲突") {
			t.Fatalf("verify_pair_strict 必须拒绝重复记录的 SHA256SUMS，实际 err=%v out=%q", err, out)
		}
		if out, err := runVerify(bSHA + "  linketic-v1.5.5-docker-bundle.tar.gz\n" + iSHA + "  linketic-v1.5.5-docker-images-amd64.tar.gz\n"); err != nil {
			t.Fatalf("verify_pair_strict 应通过完整双文件 SHA256SUMS，实际: %v out=%q", err, out)
		}
	}
}

func TestV155DBHandlersEndToEnd(t *testing.T) {
	svc := openV9SettingsTestSvc(t)
	pool := svc.Pool
	ctx := context.Background()
	svc.Config.UpgradeDir = t.TempDir()
	svc.Config.UpgradeAllowLiveExec = true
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

	superID := id.NewV7()
	sfx := strings.ReplaceAll(superID.String(), "-", "")[22:]
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = pool.Exec(bg, `DELETE FROM upgrade_runs WHERE started_by = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM system_settings WHERE key = 'upgrade'`)
		_, _ = pool.Exec(bg, `DELETE FROM audit_log WHERE actor_id = $1`, superID)
		_, _ = pool.Exec(bg, `DELETE FROM staff WHERE id = $1`, superID)
		_ = os.RemoveAll(svc.Config.UpgradeDir)
	})
	if _, err := pool.Exec(ctx, `INSERT INTO staff (id, sso_subject, role, active, display_name) VALUES ($1, $2, 'super_admin', true, 'V155超管')`, superID, "v155-super-"+sfx); err != nil {
		t.Fatal(err)
	}
	pSuper := StaffPrincipal{StaffID: superID, Role: "super_admin", Subject: "v155-super-" + sfx}

	// 1. offline 模式检查更新：HTTP 200 + check_skipped=true + offline_local + 不报已是最新
	recOffCfg := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recOffCfg, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":  "offline",
		"github_repo":  "Techshrr/Linketic",
		"channel":      "stable",
		"feed_url":     "",
		"keep_backups": 3,
	}, pSuper, nil))
	if recOffCfg.Code != http.StatusOK || !strings.Contains(recOffCfg.Body.String(), `"source_mode":"offline"`) || !strings.Contains(recOffCfg.Body.String(), `"upgrade_allow_live_exec":true`) {
		t.Fatalf("保存 offline 配置失败: %d %s", recOffCfg.Code, recOffCfg.Body.String())
	}
	recOffCheck := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recOffCheck, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", nil, pSuper, nil))
	if recOffCheck.Code != http.StatusOK ||
		!strings.Contains(recOffCheck.Body.String(), `"check_skipped":true`) ||
		!strings.Contains(recOffCheck.Body.String(), `"docker_upgrade_mode":"offline_local"`) ||
		!strings.Contains(recOffCheck.Body.String(), `"docker_commands_ready":false`) ||
		!strings.Contains(recOffCheck.Body.String(), `"docker_upgrade_commands":null`) ||
		strings.Contains(recOffCheck.Body.String(), `VER="`) {
		t.Fatalf("offline check 未传 target_version 时必须拒发命令: %d %s", recOffCheck.Code, recOffCheck.Body.String())
	}

	recOffWithTarget := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recOffWithTarget, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", map[string]any{
		"target_version": "9.9.9",
	}, pSuper, nil))
	if recOffWithTarget.Code != http.StatusOK ||
		!strings.Contains(recOffWithTarget.Body.String(), `"check_skipped":true`) ||
		!strings.Contains(recOffWithTarget.Body.String(), `"docker_upgrade_mode":"offline_local"`) ||
		!strings.Contains(recOffWithTarget.Body.String(), `"docker_commands_ready":true`) ||
		!strings.Contains(recOffWithTarget.Body.String(), `"docker_upgrade_target_version":"9.9.9"`) ||
		!strings.Contains(recOffWithTarget.Body.String(), `VER=\"9.9.9\"`) ||
		!strings.Contains(recOffWithTarget.Body.String(), `upgrade-local`) {
		t.Fatalf("offline check 传入更高 target_version 后应生成 offline_local 命令: %d %s", recOffWithTarget.Code, recOffWithTarget.Body.String())
	}

	// 2. github_private 缺少 github_token，即使存在 feed_token 也不得跨源混用
	recPrivNoTok := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recPrivNoTok, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":  "github_private",
		"github_repo":  "Techshrr/Linketic",
		"channel":      "stable",
		"feed_url":     "",
		"keep_backups": 3,
		"feed_token":   "feed_should_not_leak_to_github",
	}, pSuper, nil))
	if recPrivNoTok.Code != http.StatusOK || !strings.Contains(recPrivNoTok.Body.String(), `"has_github_token":false`) || !strings.Contains(recPrivNoTok.Body.String(), `"has_feed_token":true`) {
		t.Fatalf("双令牌隔离失败: %d %s", recPrivNoTok.Code, recPrivNoTok.Body.String())
	}
	recMissTok := httptest.NewRecorder()
	svc.HandleCheckUpgrade(recMissTok, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/check", nil, pSuper, nil))
	if recMissTok.Code != http.StatusBadRequest || !strings.Contains(recMissTok.Body.String(), `"code":"upgrade_token_missing"`) {
		t.Fatalf("github_private 缺令牌应返 upgrade_token_missing: %d %s", recMissTok.Code, recMissTok.Body.String())
	}

	// 3. 配置真实 mock github_private + 令牌，测试 verify_package 预检与 execute online 篡改拦截及成功传递安全参数
	ghTok := "ghp_v155_db_e2e_secret_token"
	pkgBytes, _, apiSrv, cdnSrv, _, _, _, _ := makeMockReleaseFixture(t, "9.9.9", "linux/amd64", 15, ghTok)
	wantSHA := sha256Of(pkgBytes)
	svc.UpgradeGitHubAPIURL = apiSrv.URL + "/repos/Techshrr/Linketic/releases"
	svc.UpgradeHTTPClient = apiSrv.Client()

	recPrivSet := httptest.NewRecorder()
	svc.HandleUpdateUpgradeConfig(recPrivSet, reqWithStaff(http.MethodPut, "/api/v1/staff/system/upgrade/config", map[string]any{
		"source_mode":      "github_private",
		"github_repo":      "Techshrr/Linketic",
		"channel":          "stable",
		"feed_url":         "",
		"keep_backups":     3,
		"github_token":     ghTok,
		"clear_feed_token": true,
	}, pSuper, nil))
	if recPrivSet.Code != http.StatusOK || strings.Contains(recPrivSet.Body.String(), ghTok) || !strings.Contains(recPrivSet.Body.String(), `"has_github_token":true`) || !strings.Contains(recPrivSet.Body.String(), `"has_feed_token":false`) {
		t.Fatalf("设置 github_token 失败或回显明文: %d %s", recPrivSet.Code, recPrivSet.Body.String())
	}

	// verify_package 预检
	verifyReq := reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/preflight", map[string]any{
		"mode":           "verify_package",
		"target_version": "9.9.9",
	}, pSuper, nil)
	verifyReq = verifyReq.WithContext(withUpgradeAllowTestHosts(withUpgradePlatform(verifyReq.Context(), "linux", "amd64"), apiSrv.URL, cdnSrv.URL))
	recVerify := httptest.NewRecorder()
	svc.HandleUpgradePreflight(recVerify, verifyReq)
	if recVerify.Code != http.StatusOK || !strings.Contains(recVerify.Body.String(), `"ok":true`) || !strings.Contains(recVerify.Body.String(), wantSHA) || strings.Contains(recVerify.Body.String(), ghTok) {
		t.Fatalf("verify_package 预检失败或泄露令牌: %d %s", recVerify.Code, recVerify.Body.String())
	}

	// 兼容旧空体环境体检
	recEnvPre := httptest.NewRecorder()
	svc.HandleUpgradePreflight(recEnvPre, reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/preflight", map[string]any{}, pSuper, nil))
	if recEnvPre.Code != http.StatusOK || !strings.Contains(recEnvPre.Body.String(), `"checks"`) {
		t.Fatalf("环境体检应兼容空对象: %d %s", recEnvPre.Code, recEnvPre.Body.String())
	}

	// 写入 mock helper 记录收到的命令行与环境变量
	argsFile := filepath.Join(svc.Config.UpgradeDir, "helper-args.txt")
	var helperScript string
	if runtime.GOOS == "windows" {
		helperScript = filepath.Join(svc.Config.UpgradeDir, "capture-helper.cmd")
		body := fmt.Sprintf("@echo off\r\necho %%* > \"%s\"\r\nset >> \"%s\"\r\nexit /b 0\r\n", argsFile, argsFile)
		if err := os.WriteFile(helperScript, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		helperScript = filepath.Join(svc.Config.UpgradeDir, "capture-helper.sh")
		body := fmt.Sprintf("#!/bin/sh\n{ printf '%%s\\n' \"$*\"; env; } > %q\nexit 0\n", argsFile)
		if err := os.WriteFile(helperScript, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	svc.Config.UpgradeHelperCmd = helperScript
	// 该用例验证模拟 helper 参数透传与 SHA 篡改拦截，避免受 CI Runner 宿主 systemd 环境（INVOCATION_ID）干扰。
	withNativeExecProbe(t, func(helperCmd, installRoot string) nativeExecEnv {
		return nativeExecEnv{
			GOOS:                runtime.GOOS,
			EUID:                0,
			InSystemd:           false,
			NoNewPrivs:          false,
			HelperExists:        true,
			HelperExecutable:    true,
			InstallRootWritable: true,
		}
	})

	// execute online 篡改 SHA -> 409 upgrade_input_mismatch
	tamperReq := reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source":         "online",
		"to_version":     "9.9.9",
		"package_sha256": strings.Repeat("0", 64),
		"dry_run":        false,
	}, pSuper, nil)
	tamperReq = tamperReq.WithContext(withUpgradeAllowTestHosts(withUpgradePlatform(tamperReq.Context(), "linux", "amd64"), apiSrv.URL, cdnSrv.URL))
	recTamper := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recTamper, tamperReq)
	if recTamper.Code != http.StatusConflict || !strings.Contains(recTamper.Body.String(), "upgrade_input_mismatch") {
		t.Fatalf("浏览器篡改 SHA 必须返 409 upgrade_input_mismatch，实际 %d %s", recTamper.Code, recTamper.Body.String())
	}

	execReq := reqWithStaff(http.MethodPost, "/api/v1/staff/system/upgrade/execute", map[string]any{
		"source":     "online",
		"to_version": "9.9.9",
		"dry_run":    false,
	}, pSuper, nil)
	execReq = execReq.WithContext(withUpgradeAllowTestHosts(withUpgradePlatform(execReq.Context(), "linux", "amd64"), apiSrv.URL, cdnSrv.URL))
	recExec := httptest.NewRecorder()
	svc.HandleExecuteUpgrade(recExec, execReq)
	if recExec.Code != http.StatusAccepted || strings.Contains(recExec.Body.String(), ghTok) {
		t.Fatalf("online 真实执行失败或泄露令牌: %d %s", recExec.Code, recExec.Body.String())
	}
	var execOut map[string]any
	_ = json.Unmarshal(recExec.Body.Bytes(), &execOut)
	runID := execOut["run_id"].(string)

	// 等待 helper 写入参数文件
	var captured string
	for i := 0; i < 30; i++ {
		raw, rErr := os.ReadFile(argsFile)
		if rErr == nil && len(raw) > 0 {
			captured = string(raw)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	expectedStaged := filepath.Join(svc.upgradeStagingDir(), runID+".tar.gz")
	for _, needle := range []string{
		"--run-id " + runID,
		"--source upload",
		expectedStaged,
		"--sha256 " + wantSHA,
		"--expected-version 9.9.9",
		"--expected-arch linux/amd64",
		"--require-sha256",
	} {
		if !strings.Contains(captured, needle) {
			t.Fatalf("helper 参数缺少 %q，实测:\n%s", needle, captured)
		}
	}
	if strings.Contains(captured, ghTok) || strings.Contains(captured, "Authorization") {
		t.Fatalf("helper 参数或环境变量严禁泄露令牌:\n%s", captured)
	}

	// 验证审计日志不含令牌且记录了 verify_package
	var leaked int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE actor_id = $1 AND facts::text LIKE '%' || $2 || '%'`, superID, ghTok).Scan(&leaked); err != nil {
		t.Fatal(err)
	}
	if leaked != 0 {
		t.Fatalf("audit_log 中检测到明文令牌泄漏！")
	}
	var verifyAuditCnt int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_log WHERE actor_id = $1 AND event = 'staff.upgrade_package_verified'`, superID).Scan(&verifyAuditCnt); err != nil {
		t.Fatal(err)
	}
	if verifyAuditCnt != 1 {
		t.Fatalf("期望 1 条 staff.upgrade_package_verified 审计，实际 %d", verifyAuditCnt)
	}

	_ = version.Version
}
