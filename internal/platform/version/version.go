package version

// 以下变量可在编译发版时通过 -ldflags 注入真实版本号、提交哈希与构建时间。
var (
	Version   = "1.1.2"
	GitCommit = "local"
	BuildTime = ""
)

// ExpectedSchema 为当前代码版本期望的最高数据库增量迁移版本（goose_db_version）。
const ExpectedSchema = 7
