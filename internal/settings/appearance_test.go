package settings

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestSiteAppearanceUnitDefaultsAndValidation(t *testing.T) {
	def := DefaultSiteAppearance()
	if def.ThemeDefault != "system" || !def.AllowUserThemeSwitch || !def.AuthStage.Enabled || def.AuthStage.Guarantees == nil {
		t.Fatalf("默认站点外观不符: %+v", def)
	}

	// 旧库缺 auth_stage 或 enabled 缺省时自动回填默认 enabled=true
	legacy := UnmarshalSiteAppearanceCompat([]byte(`{"theme_default":"dark","allow_user_theme_switch":false}`))
	if legacy.ThemeDefault != "dark" || legacy.AllowUserThemeSwitch || !legacy.AuthStage.Enabled || legacy.AuthStage.Guarantees == nil {
		t.Fatalf("旧 JSONB 缺 auth_stage 未正确回填默认: %+v", legacy)
	}
	nullStage := UnmarshalSiteAppearanceCompat([]byte(`{"theme_default":"light","auth_stage":null}`))
	if nullStage.ThemeDefault != "light" || !nullStage.AuthStage.Enabled {
		t.Fatalf("auth_stage=null 未回填默认: %+v", nullStage)
	}
	noEnabled := UnmarshalSiteAppearanceCompat([]byte(`{"theme_default":"system","auth_stage":{"badge":"测试徽章"}}`))
	if !noEnabled.AuthStage.Enabled || noEnabled.AuthStage.Badge != "测试徽章" {
		t.Fatalf("auth_stage 缺 enabled 未默认启用: %+v", noEnabled)
	}

	// auth_stage 校验：超长、控制字符、非法域名/路径、超过 3 条保障均拒绝
	long41 := strings.Repeat("字", 41)
	long81 := strings.Repeat("标", 81)
	long201 := strings.Repeat("描", 201)
	long141 := strings.Repeat("说", 141)
	badStages := []struct {
		name  string
		stage AuthStageConfig
	}{
		{"badge 超长", AuthStageConfig{Enabled: true, Badge: long41}},
		{"headline 超长", AuthStageConfig{Enabled: true, Headline: long81}},
		{"description 超长", AuthStageConfig{Enabled: true, Description: long201}},
		{"控制字符", AuthStageConfig{Enabled: true, Badge: "正常\x07徽章"}},
		{"换行符", AuthStageConfig{Enabled: true, Headline: "第一行\n第二行"}},
		{"preview_host 含协议", AuthStageConfig{Enabled: true, PreviewHost: "https://go.example.com"}},
		{"preview_host 含路径", AuthStageConfig{Enabled: true, PreviewHost: "go.example.com/a"}},
		{"preview_path javascript", AuthStageConfig{Enabled: true, PreviewPath: "javascript:alert(1)"}},
		{"preview_path 反斜杠", AuthStageConfig{Enabled: true, PreviewPath: `/\evil.com`}},
		{"preview_path 双斜杠", AuthStageConfig{Enabled: true, PreviewPath: "//evil.com"}},
		{"guarantees 超 3 条", AuthStageConfig{Enabled: true, Guarantees: []AuthStageGuarantee{{Title: "1"}, {Title: "2"}, {Title: "3"}, {Title: "4"}}}},
		{"guarantee desc 超长", AuthStageConfig{Enabled: true, Guarantees: []AuthStageGuarantee{{Title: "1", Desc: long141}}}},
	}
	for _, tc := range badStages {
		if _, err := ValidateSiteAppearance(SiteAppearanceValue{ThemeDefault: "system", AllowUserThemeSwitch: true, AuthStage: tc.stage}); err == nil {
			t.Fatalf("非法 auth_stage(%s) 必须返回校验错误", tc.name)
		}
	}

	validStage, err := ValidateSiteAppearance(SiteAppearanceValue{
		ThemeDefault:         "light",
		AllowUserThemeSwitch: true,
		AuthStage: AuthStageConfig{
			Enabled:     true,
			Badge:       "  安全可靠  ",
			Headline:    "一个链接，管理全部内容",
			Description: "支持短链、文件、加密文本与主页。",
			PreviewHost: "go.example.com",
			PreviewPath: "/launch-2026",
			Guarantees: []AuthStageGuarantee{
				{Title: "高速分发", Desc: "多区域边缘节点加速"},
			},
		},
	})
	if err != nil || validStage.AuthStage.Badge != "安全可靠" || len(validStage.AuthStage.Guarantees) != 1 {
		t.Fatalf("合法 auth_stage 校验或去空白失败: got=%+v err=%v", validStage, err)
	}

	for _, raw := range []string{"system", "light", "dark", " DARK ", "Light"} {
		clean, err := ValidateSiteAppearance(SiteAppearanceValue{ThemeDefault: raw, AllowUserThemeSwitch: false, AuthStage: DefaultAuthStage()})
		if err != nil {
			t.Fatalf("合法主题 %q 校验失败: %v", raw, err)
		}
		if clean.ThemeDefault != strings.ToLower(strings.TrimSpace(raw)) || clean.AllowUserThemeSwitch {
			t.Fatalf("归一化结果不符: %+v", clean)
		}
	}

	for _, bad := range []string{"", "auto", "sepia", "midnight"} {
		if _, err := ValidateSiteAppearance(SiteAppearanceValue{ThemeDefault: bad}); err == nil {
			t.Fatalf("非法主题 %q 必须返回校验错误", bad)
		}
		if got := normalizeThemeDefaultRead(bad); got != "system" {
			t.Fatalf("读时未知主题 %q 应回落 system，实际 %q", bad, got)
		}
	}

	svc := NewService(nil, nil, config.Config{AppEnv: "test", BrandName: "Linketic"})
	loaded, ver, ts := svc.LoadSiteAppearance(context.Background())
	if !reflect.DeepEqual(loaded, def) || ver != 0 || ts != nil {
		t.Fatalf("pool=nil 加载外观应返回默认值: loaded=%+v ver=%d ts=%v", loaded, ver, ts)
	}
	meta := svc.RuntimeMeta(context.Background())
	if meta["theme_default"] != "system" || meta["allow_user_theme_switch"] != true {
		t.Fatalf("RuntimeMeta 缺少站点外观扁平字段: %#v", meta)
	}
	sa, ok := meta["site_appearance"].(map[string]any)
	if !ok || sa["theme_default"] != "system" || sa["allow_user_theme_switch"] != true {
		t.Fatalf("RuntimeMeta 缺少 site_appearance 对象: %#v", meta["site_appearance"])
	}
	if _, ok := meta["auth_stage"].(AuthStageConfig); !ok {
		t.Fatalf("RuntimeMeta 缺少顶层 auth_stage: %#v", meta["auth_stage"])
	}
	if _, ok := sa["auth_stage"].(AuthStageConfig); !ok {
		t.Fatalf("RuntimeMeta site_appearance 缺少 auth_stage: %#v", sa["auth_stage"])
	}
}

func TestGoogleOneTapPagesNormalizationAndMeta(t *testing.T) {
	// 1. 去重与固定顺序 home, login, register
	norm, err := NormalizeGoogleOneTapPages([]string{"register", "HOME", "login", "home"})
	if err != nil {
		t.Fatalf("合法页面归一化失败: %v", err)
	}
	wantOrder := []string{"home", "login", "register"}
	if !reflect.DeepEqual(norm, wantOrder) {
		t.Fatalf("页面顺序不符: got=%v want=%v", norm, wantOrder)
	}

	// 2. 显式空数组
	empty, err := NormalizeGoogleOneTapPages([]string{})
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("显式空数组应返回非 nil 空切片: empty=%#v err=%v", empty, err)
	}

	// 3. 非法值拒绝
	for _, bad := range []string{"", "pricing", "dashboard", "home,login"} {
		if _, err := NormalizeGoogleOneTapPages([]string{bad}); err == nil {
			t.Fatalf("非法 One Tap 页面 %q 应被拒绝", bad)
		}
	}

	// 4. 旧数据兼容逻辑
	legacyOn := EffectiveGoogleOneTapPages(GeneralValue{EnableGoogleOneTap: true, GoogleOneTapPagesConfigured: false})
	if !reflect.DeepEqual(legacyOn, []string{"home"}) {
		t.Fatalf("旧数据 enable_google_onetap=true 且未配置页面时应默认 [home]，实际 %v", legacyOn)
	}
	legacyOff := EffectiveGoogleOneTapPages(GeneralValue{EnableGoogleOneTap: false, GoogleOneTapPagesConfigured: false})
	if len(legacyOff) != 0 {
		t.Fatalf("旧数据 enable_google_onetap=false 应返回 []，实际 %v", legacyOff)
	}
	explicitEmpty := EffectiveGoogleOneTapPages(GeneralValue{EnableGoogleOneTap: true, GoogleOneTapPagesConfigured: true, GoogleOneTapPages: []string{}})
	if explicitEmpty == nil || len(explicitEmpty) != 0 {
		t.Fatalf("显式保存空数组时应返回 []，实际 %#v", explicitEmpty)
	}
	multi := EffectiveGoogleOneTapPages(GeneralValue{EnableGoogleOneTap: true, GoogleOneTapPagesConfigured: true, GoogleOneTapPages: []string{"register", "login"}})
	if !reflect.DeepEqual(multi, []string{"login", "register"}) {
		t.Fatalf("已配置多页应按固定顺序返回，实际 %v", multi)
	}

	// 5. RuntimeMeta 仅在 live + googleEnabled + hasGoogleCred + enable_google_onetap 时下发
	fixtureSvc := NewService(nil, nil, config.Config{
		AppEnv:             "test",
		AuthMode:           "local_fixture",
		GoogleClientID:     "gid.test",
		EnableGoogleOneTap: true,
	})
	fm := fixtureSvc.RuntimeMeta(context.Background())
	if fm["enable_google_onetap"] != false || !reflect.DeepEqual(fm["google_onetap_pages"], []string{}) {
		t.Fatalf("local_fixture 模式不得启用 One Tap: %#v", fm)
	}

	liveSvc := NewService(nil, nil, config.Config{
		AppEnv:             "production",
		AuthMode:           "live",
		GoogleClientID:     "gid.prod",
		EnableGoogleOneTap: true,
	})
	lm := liveSvc.RuntimeMeta(context.Background())
	if lm["enable_google_onetap"] != true || !reflect.DeepEqual(lm["google_onetap_pages"], []string{"home"}) {
		t.Fatalf("live 旧配置应默认启用 [home]: enable=%#v pages=%#v", lm["enable_google_onetap"], lm["google_onetap_pages"])
	}
}

func TestSiteAppearanceAndOneTapPersistence(t *testing.T) {
	ctx := context.Background()
	svc := openSettingsRemediationSvc(t, config.Config{
		AppEnv:             "test",
		AuthMode:           "live",
		GoogleClientID:     "gid-persist-test",
		EnableGoogleOneTap: true,
	})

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
	t.Cleanup(func() {
		bg := context.Background()
		_, _ = svc.Pool.Exec(bg, `DELETE FROM system_settings WHERE key IN ($1, $2, $3)`, KeyAppearance, KeyGeneral, KeySiteChrome)
		InvalidateFlagsCache()
	})

	// 1. 保存站点外观，验证独立键存储且不被 SaveGeneral / SaveSiteChrome 抹除
	if _, _, _, err := svc.SaveSiteAppearance(ctx, SiteAppearanceValue{ThemeDefault: "dark", AllowUserThemeSwitch: false, AuthStage: DefaultAuthStage()}, nil); err != nil {
		t.Fatalf("SaveSiteAppearance 失败: %v", err)
	}
	if _, _, err := svc.SaveGeneral(ctx, GeneralValue{
		BrandName:                   "Linketic",
		AllowRegistration:           true,
		AuthMode:                    "live",
		GoogleEnabled:               true,
		GoogleClientID:              "gid-persist-test",
		EnableGoogleOneTap:          true,
		GoogleOneTapPages:           []string{"register", "home"},
		GoogleOneTapPagesConfigured: true,
	}, nil, nil, false, false, nil); err != nil {
		t.Fatalf("SaveGeneral 失败: %v", err)
	}
	if _, _, err := svc.SaveSiteChrome(ctx, DefaultSiteChrome("Linketic"), nil); err != nil {
		t.Fatalf("SaveSiteChrome 失败: %v", err)
	}

	ap, _, _ := svc.LoadSiteAppearance(ctx)
	if ap.ThemeDefault != "dark" || ap.AllowUserThemeSwitch {
		t.Fatalf("保存 general/navigation 后 appearance 不得被抹除: %+v", ap)
	}

	// 2. 旧客户端未传 google_onetap_pages 时绝不抹除已存列表
	if _, _, err := svc.SaveGeneral(ctx, GeneralValue{
		BrandName:                   "Linketic v1.6",
		AllowRegistration:           false,
		AuthMode:                    "live",
		GoogleEnabled:               true,
		GoogleClientID:              "gid-persist-test",
		EnableGoogleOneTap:          true,
		GoogleOneTapPages:           nil,
		GoogleOneTapPagesConfigured: false,
	}, nil, nil, false, false, nil); err != nil {
		t.Fatalf("模拟旧客户端 SaveGeneral 失败: %v", err)
	}
	g, _, _, _ := svc.LoadGeneral(ctx)
	if !g.GoogleOneTapPagesConfigured || !reflect.DeepEqual(g.GoogleOneTapPages, []string{"home", "register"}) {
		t.Fatalf("旧客户端保存后不得清空 google_onetap_pages: %+v", g)
	}

	// 3. 关闭注册时 RuntimeMeta 必须剔除 "register"
	meta := svc.RuntimeMeta(ctx)
	if meta["allow_registration"] != false || !reflect.DeepEqual(meta["google_onetap_pages"], []string{"home"}) || meta["enable_google_onetap"] != true {
		t.Fatalf("关闭注册时应剔除 register 页面: allow=%#v pages=%#v enable=%#v", meta["allow_registration"], meta["google_onetap_pages"], meta["enable_google_onetap"])
	}
	if meta["theme_default"] != "dark" || meta["allow_user_theme_switch"] != false {
		t.Fatalf("RuntimeMeta 外观字段不符: %#v", meta)
	}

	// 4. 仅配置 register 且关闭注册时 enable_google_onetap 必须为 false
	if _, _, err := svc.SaveGeneral(ctx, GeneralValue{
		BrandName:                   "Linketic v1.6",
		AllowRegistration:           false,
		AuthMode:                    "live",
		GoogleEnabled:               true,
		GoogleClientID:              "gid-persist-test",
		EnableGoogleOneTap:          true,
		GoogleOneTapPages:           []string{"register"},
		GoogleOneTapPagesConfigured: true,
	}, nil, nil, false, false, nil); err != nil {
		t.Fatal(err)
	}
	metaRegOnly := svc.RuntimeMeta(ctx)
	if metaRegOnly["enable_google_onetap"] != false || !reflect.DeepEqual(metaRegOnly["google_onetap_pages"], []string{}) {
		t.Fatalf("仅 register 且关闭注册时 One Tap 应关闭: %#v", metaRegOnly)
	}

	// 5. 显式保存空数组
	if _, _, err := svc.SaveGeneral(ctx, GeneralValue{
		BrandName:                   "Linketic v1.6",
		AllowRegistration:           true,
		AuthMode:                    "live",
		GoogleEnabled:               true,
		GoogleClientID:              "gid-persist-test",
		EnableGoogleOneTap:          true,
		GoogleOneTapPages:           []string{},
		GoogleOneTapPagesConfigured: true,
	}, nil, nil, false, false, nil); err != nil {
		t.Fatal(err)
	}
	gEmpty, _, _, _ := svc.LoadGeneral(ctx)
	if !gEmpty.GoogleOneTapPagesConfigured || len(EffectiveGoogleOneTapPages(gEmpty)) != 0 {
		t.Fatalf("显式保存空数组后应保持 configured=true 且生效为空: %+v", gEmpty)
	}
	metaEmpty := svc.RuntimeMeta(ctx)
	if metaEmpty["enable_google_onetap"] != false || !reflect.DeepEqual(metaEmpty["google_onetap_pages"], []string{}) {
		t.Fatalf("显式保存空数组后 RuntimeMeta 应返回 [] 且 enable=false: %#v", metaEmpty)
	}

	// 6. 重置站点外观恢复默认值
	def, _, _, err := svc.ResetSiteAppearance(ctx, nil)
	if err != nil || !reflect.DeepEqual(def, DefaultSiteAppearance()) {
		t.Fatalf("ResetSiteAppearance 失败: def=%+v err=%v", def, err)
	}
}
