package db

import (
	"testing"
)

func TestParsePoolConfig(t *testing.T) {
	baseDSN := "postgres://linketic:pw@127.0.0.1:5432/linketic_test?sslmode=disable"

	t.Run("default scales with cpu count", func(t *testing.T) {
		cases := []struct {
			cpus int
			want int32
		}{
			{0, 32},
			{1, 32},
			{2, 32},
			{4, 32},
			{8, 64},
			{16, 128},
			{32, 256},
			{96, 256},
		}
		for _, tc := range cases {
			cfg, err := parsePoolConfig(baseDSN, tc.cpus, "")
			if err != nil {
				t.Fatalf("cpus=%d unexpected error: %v", tc.cpus, err)
			}
			if cfg.MaxConns != tc.want {
				t.Fatalf("cpus=%d got=%d want=%d", tc.cpus, cfg.MaxConns, tc.want)
			}
			if cfg.ConnConfig.RuntimeParams["TimeZone"] != "UTC" {
				t.Fatalf("cpus=%d expected TimeZone=UTC, got %q", tc.cpus, cfg.ConnConfig.RuntimeParams["TimeZone"])
			}
		}
	})

	t.Run("url dsn explicit pool_max_conns preserved", func(t *testing.T) {
		dsn := "postgres://linketic:pw@127.0.0.1:5432/linketic_test?sslmode=disable&pool_max_conns=12"
		cfg, err := parsePoolConfig(dsn, 16, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.MaxConns != 12 {
			t.Fatalf("expected 12, got %d", cfg.MaxConns)
		}
	})

	t.Run("libpq key=value dsn explicit pool_max_conns preserved including url in value", func(t *testing.T) {
		dsn1 := "host=127.0.0.1 port=5432 user=linketic dbname=linketic_test pool_max_conns='20' sslmode=disable"
		cfg1, err := parsePoolConfig(dsn1, 16, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg1.MaxConns != 20 {
			t.Fatalf("expected 20, got %d", cfg1.MaxConns)
		}

		// 回归 B3：libpq 参数值含 "://" 时不得误切 URL 解析导致静默覆盖显式 pool_max_conns
		dsn2 := "host=127.0.0.1 application_name='https://app.example' dbname=linketic_test pool_max_conns=12"
		cfg2, err := parsePoolConfig(dsn2, 16, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg2.MaxConns != 12 {
			t.Fatalf("expected 12 (preserved even with :// in value), got %d", cfg2.MaxConns)
		}
	})

	t.Run("libpq double quotes follow real pgx syntax", func(t *testing.T) {
		// 回归 B3：pgx 只识别单引号定界符，双引号包裹 pool_max_conns 属非法语法必须报错
		bad := "host=127.0.0.1 pool_max_conns=\"24\" dbname=linketic_test"
		if _, err := parsePoolConfig(bad, 8, ""); err == nil {
			t.Fatalf("expected syntax/parse error for double-quoted pool_max_conns")
		}

		// 回归 B3：application_name 含未单引号转义双引号时，真实 pgx 会把后续 pool_max_conns=12 解析为独立键
		tricky := "host=127.0.0.1 application_name=\"foo pool_max_conns=12 \" dbname=linketic_test"
		cfg, err := parsePoolConfig(tricky, 16, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.MaxConns != 12 {
			t.Fatalf("expected 12 (matching real pgx parser), got %d", cfg.MaxConns)
		}
	})

	t.Run("env var overrides default and dsn", func(t *testing.T) {
		dsn := "postgres://linketic:pw@127.0.0.1:5432/linketic_test?pool_max_conns=12"
		cfg, err := parsePoolConfig(dsn, 2, "48")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.MaxConns != 48 {
			t.Fatalf("expected 48, got %d", cfg.MaxConns)
		}
	})

	t.Run("similar parameter names do not trigger explicit check", func(t *testing.T) {
		dsn1 := "postgres://linketic:pw@127.0.0.1:5432/linketic_test?my_pool_max_conns=12"
		cfg1, err := parsePoolConfig(dsn1, 8, "")
		if err != nil || cfg1.MaxConns != 64 {
			t.Fatalf("url suffix trap: got=%v err=%v want=64", cfg1, err)
		}
		dsn2 := "host=127.0.0.1 application_name='pool_max_conns=9' dbname=linketic_test"
		cfg2, err := parsePoolConfig(dsn2, 8, "")
		if err != nil || cfg2.MaxConns != 64 {
			t.Fatalf("libpq value trap: got=%v err=%v want=64", cfg2, err)
		}
	})

	t.Run("invalid env values return error", func(t *testing.T) {
		for _, bad := range []string{"0", "-5", "abc", "99999", "12.5"} {
			if _, err := parsePoolConfig(baseDSN, 4, bad); err == nil {
				t.Fatalf("expected error for POSTGRES_POOL_MAX_CONNS=%q, got nil", bad)
			}
		}
	})
}
