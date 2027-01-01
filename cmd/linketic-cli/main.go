// linketic-cli 是 Linketic 单二进制零源码/零 Node 依赖运维工具。
// 支持子命令：version、db-init、admin init|recover、render-site、release-gate。
package main

import (
	"fmt"
	"os"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 || isHelpFlag(args[0]) {
		printUsage(os.Stdout)
		return 0
	}

	sub := args[0]
	rest := args[1:]

	var err error
	switch sub {
	case "version":
		err = cmdVersion(rest)
	case "db-init":
		err = cmdDBInit(rest)
	case "ch-migrate":
		err = cmdClickHouseMigrate(rest)
	case "admin":
		err = cmdAdmin(rest)
	case "render-site":
		err = cmdRenderSite(rest)
	case "release-gate":
		err = cmdReleaseGate(rest)
	case "registrable-domain":
		err = cmdRegistrableDomain(rest)
	default:
		fmt.Fprintf(os.Stderr, "错误：未知子命令 %q\n\n", sub)
		printUsage(os.Stderr)
		return 2
	}

	if err != nil {
		if err == errUsage {
			return 2
		}
		fmt.Fprintf(os.Stderr, "错误：%s\n", redactSensitive(err.Error()))
		return 1
	}
	return 0
}

var errUsage = fmt.Errorf("参数错误")

func isHelpFlag(s string) bool {
	return s == "-h" || s == "--help" || s == "help"
}

func printUsage(w *os.File) {
	fmt.Fprintln(w, `Linketic 运维命令行工具 (linketic-cli)

用法:
  linketic-cli <子命令> [参数]

子命令:
  version        输出版本、提交哈希、构建时间、期望 Schema 与部署模式
  db-init        从空白库幂等初始化 PostgreSQL (001..008+) 与 ClickHouse 分析表及基础元数据
  ch-migrate     幂等执行 ClickHouse 增量 SQL 并校验 analytics_events 必需列与类型
  admin init     本机受权一次性创建首位 super_admin（拒绝二次初始化，不打印明文口令）
  admin recover  本机受权恢复 super_admin 密码并记录审计日志（默认撤销旧会话）
  render-site        根据 .env 域名无编译刷新三端静态资源 runtime-config.js 与 SEO/静态链接
  release-gate       等效独立发布门禁（分「工程可安装」「测试服可用」「允许生产开放」三栏判定）
  registrable-domain 按 Mozilla PSL 提取主机/URL 的可注册根域（eTLD+1）

示例:
  linketic-cli version --json
  linketic-cli db-init --env-file /opt/linketic/.env
  linketic-cli admin init --env-file /opt/linketic/.env --email admin@example.com
  linketic-cli admin recover --env-file /opt/linketic/.env --email admin@example.com --reason "忘记密码"
  linketic-cli render-site --env-file /opt/linketic/.env --static-dir /opt/linketic/static
  linketic-cli release-gate --root /opt/linketic --env-file /opt/linketic/.env --mode installable

查看子命令帮助:
  linketic-cli <子命令> --help`)
}
