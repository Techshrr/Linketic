package version

import (
	"os"
	"strings"
)

// 以下变量可在编译发版时通过 -ldflags 注入真实版本号、提交哈希与构建时间。
var (
	Version   = "1.6.3"
	GitCommit = "local"
	BuildTime = ""
)

// ExpectedSchema 为当前代码版本期望的最高数据库增量迁移版本（goose_db_version）。
const ExpectedSchema = 15

// dockerEnvPath 可在单元测试中替换，用于验证 /.dockerenv 自动检测逻辑。
var dockerEnvPath = "/.dockerenv"

// Stage 由 Version 动态派生对外展示的阶段标识（例如 "1.1.4" -> "V1.1.4"）。
// 绝不硬编码具体版本号。
func Stage() string {
	v := strings.TrimSpace(Version)
	if v == "" {
		return "V0.0.0"
	}
	v = strings.TrimPrefix(v, "V")
	v = strings.TrimPrefix(v, "v")
	return "V" + v
}

// DeployMode 识别当前运行部署模式："docker" 或 "native"。
// 优先级：环境变量 LINKETIC_DEPLOY_MODE（docker/native） -> /.dockerenv 存在性 -> "native"。
func DeployMode() string {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("LINKETIC_DEPLOY_MODE"))) {
	case "docker", "container":
		return "docker"
	case "native", "systemd", "host":
		return "native"
	}
	if dockerEnvPath != "" {
		if _, err := os.Stat(dockerEnvPath); err == nil {
			return "docker"
		}
	}
	return "native"
}
