package secrets

import (
	"path/filepath"
	"testing"

	"github.com/linketic/linketic/internal/platform/password"
)

func TestRandomStrongPasswordAlwaysValid(t *testing.T) {
	for i := range 200 {
		pw, err := randomStrongPassword()
		if err != nil {
			t.Fatalf("第 %d 次生成失败: %v", i, err)
		}
		if err := password.ValidatePolicy(pw); err != nil {
			t.Fatalf("第 %d 次生成口令未通过强密码校验 (%q): %v", i, pw, err)
		}
	}

	path := filepath.Join(t.TempDir(), "dev-secrets.json")
	keys := []string{"user_owner_a", "staff_support", "staff_super_admin"}
	ds, changed, err := EnsureDevSecretsFile(path, "test", "2026-12-26T00:00:00Z", keys)
	if err != nil || !changed {
		t.Fatalf("EnsureDevSecretsFile 失败: changed=%v err=%v", changed, err)
	}
	for _, k := range keys {
		if err := password.ValidatePolicy(ds.SeedPasswords[k]); err != nil {
			t.Fatalf("种子键 %s 口令未通过强密码校验: %v", k, err)
		}
	}
}
