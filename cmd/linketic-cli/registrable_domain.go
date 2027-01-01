package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/linketic/linketic/internal/platform/domainx"
)

func extractHostInput(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil {
			return u.Hostname()
		}
		return ""
	}
	// 去除路径/查询/锚点与可选端口
	if idx := strings.IndexAny(s, "/?#"); idx >= 0 {
		s = s[:idx]
	}
	if strings.HasPrefix(s, "[") {
		return ""
	}
	if idx := strings.IndexByte(s, ':'); idx >= 0 {
		s = s[:idx]
	}
	return s
}

func cmdRegistrableDomain(args []string) error {
	fset := flag.NewFlagSet("registrable-domain", flag.ContinueOnError)
	fset.SetOutput(os.Stderr)
	asJSON := fset.Bool("json", false, "以 JSON 格式输出结果")
	if err := fset.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return errUsage
	}
	if fset.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "用法: linketic-cli registrable-domain [--json] <hostname-or-url>")
		return errUsage
	}
	raw := fset.Arg(0)
	host := extractHostInput(raw)
	root := domainx.RegistrableDomain(host)
	if root == "" {
		return errors.New("无法解析有效的可注册根域（请提供合法公网域名或 URL）")
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		return enc.Encode(map[string]string{
			"input":              raw,
			"host":               strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), ".")),
			"registrable_domain": root,
		})
	}
	fmt.Println(root)
	return nil
}
