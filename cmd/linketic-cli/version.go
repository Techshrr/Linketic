package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"runtime"

	"github.com/linketic/linketic/internal/platform/version"
)

func cmdVersion(args []string) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	asJSON := fs.Bool("json", false, "以 JSON 格式输出")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}

	info := map[string]any{
		"version":         version.Version,
		"stage":           version.Stage(),
		"git_commit":      version.GitCommit,
		"build_time":      version.BuildTime,
		"expected_schema": version.ExpectedSchema,
		"deploy_mode":     version.DeployMode(),
		"go_version":      runtime.Version(),
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(info)
	}

	fmt.Printf("Linketic %s (%s)\n", version.Version, version.Stage())
	fmt.Printf("提交哈希: %s\n", version.GitCommit)
	if version.BuildTime != "" {
		fmt.Printf("构建时间: %s\n", version.BuildTime)
	}
	fmt.Printf("期望 Schema: v%d\n", version.ExpectedSchema)
	fmt.Printf("部署模式: %s\n", version.DeployMode())
	fmt.Printf("平台: %s/%s (%s)\n", runtime.GOOS, runtime.GOARCH, runtime.Version())
	return nil
}
