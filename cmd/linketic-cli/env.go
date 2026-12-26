package main

import (
	"bufio"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
)

var (
	reURLCreds = regexp.MustCompile(`(?i)\b(postgres(?:ql)?|redis|rediss|http|https|clickhouse|mysql)://([^:/\s@]+):([^@\s/]+)@`)
	reKVPass   = regexp.MustCompile(`(?i)\b(password|pass|pwd|secret|token)=('[^']*'|"[^"]*"|[^\s&;]+)`)
)

// redactSensitive 脱敏错误信息或日志中的 DSN 密码与敏感键值，绝不打印明文凭证。
func redactSensitive(s string) string {
	out := reURLCreds.ReplaceAllString(s, "$1://$2:***@")
	out = reKVPass.ReplaceAllString(out, "$1=***")
	return out
}

// loadEnvFile 解析 .env 风格配置文件（忽略空行与 # 注释，支持单/双引号包裹及 export 前缀）。
func loadEnvFile(path string) (map[string]string, error) {
	vals := make(map[string]string)
	if strings.TrimSpace(path) == "" {
		return vals, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("无法读取环境文件 %s: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "export ") {
			line = strings.TrimSpace(strings.TrimPrefix(line, "export "))
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.TrimSpace(line[eq+1:])
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		vals[k] = v
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("解析环境文件失败: %w", err)
	}
	return vals, nil
}

// envLookup 按优先级读取：显式环境变量 > .env 文件 > 默认值。
func envLookup(fileVals map[string]string, key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	if v, ok := fileVals[key]; ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fallback
}

// envLookupFileFirst 按优先级读取：.env 文件 > 显式环境变量 > 默认值（用于明确指定 --env-file 的场景）。
func envLookupFileFirst(fileVals map[string]string, key, fallback string) string {
	if v, ok := fileVals[key]; ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fallback
}

type dsnMeta struct {
	Host     string
	Port     string
	User     string
	Database string
}

// parseDSNMeta 仅提取非敏感元信息用于校验与提示，绝不返回密码。
func parseDSNMeta(raw string) (dsnMeta, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return dsnMeta{}, fmt.Errorf("数据库连接串为空")
	}
	if strings.HasPrefix(s, "postgres://") || strings.HasPrefix(s, "postgresql://") || strings.HasPrefix(s, "clickhouse://") || strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") {
		u, err := url.Parse(s)
		if err != nil {
			return dsnMeta{}, fmt.Errorf("连接串格式无效: %s", redactSensitive(err.Error()))
		}
		port := u.Port()
		if port == "" {
			port = "5432"
		}
		user := ""
		if u.User != nil {
			user = u.User.Username()
		}
		dbName := strings.TrimPrefix(u.Path, "/")
		return dsnMeta{
			Host:     u.Hostname(),
			Port:     port,
			User:     user,
			Database: dbName,
		}, nil
	}
	// libpq key=value 形式
	var m dsnMeta
	for _, tok := range strings.Fields(s) {
		eq := strings.IndexByte(tok, '=')
		if eq <= 0 {
			continue
		}
		k := strings.ToLower(tok[:eq])
		v := strings.Trim(tok[eq+1:], "'\"")
		switch k {
		case "host":
			m.Host = v
		case "port":
			m.Port = v
		case "user":
			m.User = v
		case "dbname", "database":
			m.Database = v
		}
	}
	if m.Host == "" && m.Database == "" {
		return dsnMeta{}, fmt.Errorf("无法识别的数据库连接串格式")
	}
	if m.Port == "" {
		m.Port = "5432"
	}
	return m, nil
}
