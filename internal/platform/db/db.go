package db

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultMinPoolMaxConns int32 = 32
	defaultMaxPoolMaxConns int32 = 256
	maxExplicitPoolConns   int32 = 4096
)

// resolvePoolMaxConns 计算应写入 pgxpool.Config.MaxConns 的连接上限。
// 返回 0 表示保留 DSN 中显式指定的 pool_max_conns。
func resolvePoolMaxConns(explicitInDSN bool, cpus int, envVal string) (int32, error) {
	trimmed := strings.TrimSpace(envVal)
	if trimmed != "" {
		v, err := strconv.Atoi(trimmed)
		if err != nil || v < 1 || v > int(maxExplicitPoolConns) {
			return 0, fmt.Errorf("POSTGRES_POOL_MAX_CONNS 必须为 1-%d 之间的正整数，当前值: %q", maxExplicitPoolConns, trimmed)
		}
		return int32(v), nil
	}
	if explicitInDSN {
		return 0, nil
	}
	if cpus < 1 {
		cpus = 1
	}
	target := int64(cpus) * 8
	if target < int64(defaultMinPoolMaxConns) {
		target = int64(defaultMinPoolMaxConns)
	}
	if target > int64(defaultMaxPoolMaxConns) {
		target = int64(defaultMaxPoolMaxConns)
	}
	return int32(target), nil
}

// parsePoolConfig 复用 pgx 原生解析器判定是否显式声明 pool_max_conns，避免手工解析语义分歧。
func parsePoolConfig(dsn string, cpus int, envVal string) (*pgxpool.Config, error) {
	if dsn == "" {
		return nil, fmt.Errorf("POSTGRES_DSN 不能为空")
	}
	rawCfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("解析 POSTGRES_DSN 失败: %w", err)
	}
	_, explicitInDSN := rawCfg.RuntimeParams["pool_max_conns"]
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("解析 POSTGRES_DSN 失败: %w", err)
	}
	// pgxpool.ParseConfig 默认把 MaxConns 设成 max(4, NumCPU)，若不主动覆盖会在小核机器锁死 4 连接。
	maxConns, err := resolvePoolMaxConns(explicitInDSN, cpus, envVal)
	if err != nil {
		return nil, err
	}
	if maxConns > 0 {
		cfg.MaxConns = maxConns
	}
	cfg.MinConns = 1
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.HealthCheckPeriod = 30 * time.Second
	if cfg.ConnConfig.RuntimeParams == nil {
		cfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	cfg.ConnConfig.RuntimeParams["TimeZone"] = "UTC"
	return cfg, nil
}

// Open 创建随硬件核数弹性伸缩、带 UTC 运行参数校验的 PostgreSQL 连接池。
func Open(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	cfg, err := parsePoolConfig(dsn, runtime.NumCPU(), os.Getenv("POSTGRES_POOL_MAX_CONNS"))
	if err != nil {
		return nil, err
	}

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("初始化数据库连接池失败: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("连接 PostgreSQL 失败: %w", err)
	}
	return pool, nil
}

// Ping 执行带超时的数据库健康探测。
func Ping(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return fmt.Errorf("数据库连接池未初始化")
	}
	pingCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var one int
	if err := pool.QueryRow(pingCtx, "SELECT 1").Scan(&one); err != nil {
		return err
	}
	return nil
}
