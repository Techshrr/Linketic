package password

import "testing"

func TestHashVerifyAndWeakPasswords(t *testing.T) {
	if err := ValidatePolicy("short"); err == nil {
		t.Fatal("过短密码应被拒绝")
	}
	if err := ValidatePolicy("password1234"); err == nil {
		t.Fatal("常见弱口令应被拒绝")
	}
	strong := "Linketic#Test!2026"
	hash, err := Hash(strong)
	if err != nil {
		t.Fatalf("Hash 失败: %v", err)
	}
	ok, err := Verify(strong, hash)
	if err != nil || !ok {
		t.Fatalf("Verify 正确密码失败: ok=%v err=%v", ok, err)
	}
	ok, err = Verify("WrongPassword!2026", hash)
	if err != nil || ok {
		t.Fatalf("Verify 错误密码不应通过: ok=%v err=%v", ok, err)
	}
}
