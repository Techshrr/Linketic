package settings

import (
	"context"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestPublicRegistrationGateAndMetaConsistency(t *testing.T) {
	ctx := context.Background()
	svc := openSettingsRemediationSvc(t, config.Config{AppEnv: "test", Region: "global"})

	// 跨包并行测试互斥锁（LIFO：先注册解锁，再注册还原数据库状态）
	lockConn, err := svc.Pool.Acquire(ctx)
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

	var prevFlag bool
	if err := svc.Pool.QueryRow(ctx, `SELECT enabled FROM flags WHERE key = $1`, FlagPublicRegistration).Scan(&prevFlag); err != nil {
		t.Fatal(err)
	}
	var prevGenVal, prevGenSec []byte
	var prevGenVer int
	genExisted := true
	if err := svc.Pool.QueryRow(ctx, `SELECT value, secrets_cipher, version FROM system_settings WHERE key = $1`, KeyGeneral).Scan(&prevGenVal, &prevGenSec, &prevGenVer); err != nil {
		genExisted = false
	}

	t.Cleanup(func() {
		bg := context.Background()
		if _, err := svc.Pool.Exec(bg, `UPDATE flags SET enabled = $1 WHERE key = $2`, prevFlag, FlagPublicRegistration); err != nil {
			t.Error(err)
		}
		if genExisted {
			if _, err := svc.Pool.Exec(bg, `UPDATE system_settings SET value = $1, secrets_cipher = $2, version = $3 WHERE key = $4`, prevGenVal, prevGenSec, prevGenVer, KeyGeneral); err != nil {
				t.Error(err)
			}
		} else {
			_, _ = svc.Pool.Exec(bg, `DELETE FROM system_settings WHERE key = $1`, KeyGeneral)
		}
		InvalidateFlagsCache()
	})

	cases := []struct {
		allowGeneral bool
		flagEnabled  bool
		want         bool
	}{
		{true, true, true},
		{true, false, false},
		{false, true, false},
		{false, false, false},
	}

	for _, tc := range cases {
		g := GeneralValue{
			BrandName:         "Linketic",
			AllowRegistration: tc.allowGeneral,
			AuthMode:          "local_fixture",
		}
		if _, _, err := svc.SaveGeneral(ctx, g, nil, nil, false, false, nil); err != nil {
			t.Fatalf("SaveGeneral(allow=%t) 失败: %v", tc.allowGeneral, err)
		}
		res, err := svc.Pool.Exec(ctx, `UPDATE flags SET enabled = $1 WHERE key = $2`, tc.flagEnabled, FlagPublicRegistration)
		if err != nil || res.RowsAffected() != 1 {
			t.Fatalf("更新 flag(%t) 失败: res=%v err=%v", tc.flagEnabled, res, err)
		}
		InvalidateFlagsCache()

		gotActual := svc.IsRegistrationAllowed(ctx)
		meta := svc.RuntimeMeta(ctx)
		gotMeta, ok := meta["allow_registration"].(bool)
		if !ok {
			t.Fatalf("RuntimeMeta allow_registration 非布尔: %#v", meta["allow_registration"])
		}
		if gotActual != tc.want || gotMeta != tc.want {
			t.Fatalf("注册开关不一致 (general=%t, flag=%t): actual=%t meta=%t want=%t", tc.allowGeneral, tc.flagEnabled, gotActual, gotMeta, tc.want)
		}
	}

	// 验证缓存失效后能立即反映 flag 变更
	g := GeneralValue{BrandName: "Linketic", AllowRegistration: true, AuthMode: "local_fixture"}
	if _, _, err := svc.SaveGeneral(ctx, g, nil, nil, false, false, nil); err != nil {
		t.Fatal(err)
	}
	_, err = svc.Pool.Exec(ctx, `UPDATE flags SET enabled = true WHERE key = $1`, FlagPublicRegistration)
	if err != nil {
		t.Fatal(err)
	}
	InvalidateFlagsCache()
	if !svc.IsRegistrationAllowed(ctx) {
		t.Fatal("缓存刷新后应立即允许注册")
	}
	_, err = svc.Pool.Exec(ctx, `UPDATE flags SET enabled = false WHERE key = $1`, FlagPublicRegistration)
	if err != nil {
		t.Fatal(err)
	}
	InvalidateFlagsCache()
	if svc.IsRegistrationAllowed(ctx) || svc.RuntimeMeta(ctx)["allow_registration"] != false {
		t.Fatal("InvalidateFlagsCache 后注册状态与 RuntimeMeta 应立即收敛为 false")
	}
}

func TestEffectiveRegistrationDefaultsWithoutDB(t *testing.T) {
	svc := NewService(nil, nil, config.Config{AppEnv: "test", Region: "global"})
	if !svc.effectiveAllowRegistration(context.Background(), GeneralValue{AllowRegistration: true}) {
		t.Fatal("pool=nil 且 AllowRegistration=true 应允许注册")
	}
	if svc.effectiveAllowRegistration(context.Background(), GeneralValue{AllowRegistration: false}) {
		t.Fatal("pool=nil 且 AllowRegistration=false 应禁止注册")
	}
	if got := svc.RuntimeMeta(context.Background())["allow_registration"]; got != true {
		t.Fatalf("默认 RuntimeMeta allow_registration 应为 true，实际 %#v", got)
	}
}
