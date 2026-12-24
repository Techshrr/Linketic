//go:build integration

package integration

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func resolveRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("获取工作目录失败: %v", err)
	}
	dir := wd
	for i := 0; i < 6; i++ {
		if _, err := os.Stat(filepath.Join(dir, "AGENTS.md")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatalf("未找到包含 AGENTS.md 的项目根目录（起始 %s）", wd)
	return ""
}

func binaryName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

func buildOrLocateBinary(t *testing.T, root, envKey, name, pkg string, tmpDir string) string {
	t.Helper()
	if custom := strings.TrimSpace(os.Getenv(envKey)); custom != "" {
		return custom
	}
	// 优先使用 dist/bin 下的已有构建，否则在临时目录临时编译
	distCandidate := filepath.Join(root, "dist", "bin", binaryName(name))
	if _, err := os.Stat(distCandidate); err == nil {
		return distCandidate
	}
	goBin := "go"
	localGo := filepath.Join(root, ".local", "go", "bin", binaryName("go"))
	if _, err := os.Stat(localGo); err == nil {
		goBin = localGo
	}
	outPath := filepath.Join(tmpDir, binaryName(name))
	cmd := exec.Command(goBin, "build", "-o", outPath, pkg)
	cmd.Dir = root
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("编译 %s 失败: %v\n%s", pkg, err, out.String())
	}
	return outPath
}

// TestM0ProductionGuard 验证 AT-004：
// 当 APP_ENV=production 且配置 fixture 或缺少必要密钥时，core-api、edge-router、worker 均必须拒绝启动（非 0 退出码）。
func TestM0ProductionGuard(t *testing.T) {
	root := resolveRepoRoot(t)
	tmpDir := t.TempDir()

	targets := []struct {
		name   string
		envKey string
		pkg    string
	}{
		{"core-api", "LINKETIC_BIN_CORE_API", "./cmd/core-api"},
		{"edge-router", "LINKETIC_BIN_EDGE_ROUTER", "./cmd/edge-router"},
		{"worker", "LINKETIC_BIN_WORKER", "./cmd/worker"},
	}

	sentinelSecret := "SENTINEL_DO_NOT_LEAK_9f8e7d6c5b4a"

	cases := []struct {
		name  string
		extra []string
	}{
		{
			name: "empty_secrets",
			extra: []string{
				"APP_ENV=production",
				"REGION=global",
				"POSTGRES_DSN=",
				"REDIS_URL=",
				"SESSION_SECRET=",
				"SESSION_SECRET_REF=",
				"FIELD_ENCRYPTION_KEY=",
				"FIELD_ENCRYPTION_KEY_REF=",
				"ANALYTICS_DAILY_KEY=",
				"ANALYTICS_DAILY_KEY_REF=",
				"AUTH_MODE=oidc",
				"MAIL_MODE=ses",
				"THREAT_MODE=webrisk",
				"BILLING_MODE=stripe",
				"DOMAIN_MODE=cloudflare",
			},
		},
		{
			name: "fixture_modes_rejected",
			extra: []string{
				"APP_ENV=production",
				"REGION=global",
				"POSTGRES_DSN=postgres://dummy:dummy@127.0.0.1:54329/linketic_test?sslmode=disable",
				"REDIS_URL=redis://127.0.0.1:63799/0",
				"SESSION_SECRET=" + sentinelSecret,
				"FIELD_ENCRYPTION_KEY=" + sentinelSecret,
				"ANALYTICS_DAILY_KEY=" + sentinelSecret,
				"AUTH_MODE=local_fixture",
				"MAIL_MODE=mailpit",
				"THREAT_MODE=fixture",
				"BILLING_MODE=fixture",
				"DOMAIN_MODE=fixture",
			},
		},
	}

	for _, target := range targets {
		bin := buildOrLocateBinary(t, root, target.envKey, target.name, target.pkg, tmpDir)
		for _, tc := range cases {
			tc := tc
			t.Run(target.name+"/"+tc.name, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()

				cmd := exec.CommandContext(ctx, bin)
				cmd.Dir = root
				// 仅传入最小系统环境变量与测试用例变量，避免误读本机 .env 或 .local/dev-secrets.json
				var env []string
				for _, k := range []string{"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "HOME"} {
					if v, ok := os.LookupEnv(k); ok {
						env = append(env, k+"="+v)
					}
				}
				env = append(env, tc.extra...)
				cmd.Env = env

				var combined bytes.Buffer
				cmd.Stdout = &combined
				cmd.Stderr = &combined

				err := cmd.Run()
				if ctx.Err() == context.DeadlineExceeded {
					t.Fatalf("%s (%s) 在 APP_ENV=production 下未拒绝启动（5s 超时仍在运行），输出:\n%s",
						target.name, tc.name, combined.String())
				}
				if err == nil {
					t.Fatalf("%s (%s) 期望非 0 退出码拒绝启动，实际退出 0，输出:\n%s",
						target.name, tc.name, combined.String())
				}
				if strings.Contains(combined.String(), sentinelSecret) {
					t.Fatalf("%s (%s) 错误日志泄露了敏感密钥值", target.name, tc.name)
				}
				t.Logf("%s (%s) 按预期拒绝启动: %v | 摘要: %s", target.name, tc.name, err, strings.TrimSpace(combined.String()))
			})
		}
	}
}
