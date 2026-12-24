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

func TestAccessPasswordHashAndVerify(t *testing.T) {
	if err := ValidateAccessPassword("12345"); err == nil {
		t.Fatal("少于 6 位的访问密码应被拒绝")
	}
	if err := ValidateAccessPassword(string(make([]rune, 129))); err == nil {
		t.Fatal("超过 128 字符的访问密码应被拒绝")
	}
	// 6 个中文字符也应按 Unicode 字符数通过
	short := "访问密码六位"
	h, err := HashAccessPassword(short)
	if err != nil {
		t.Fatalf("HashAccessPassword 失败: %v", err)
	}
	if ok, err := Verify(short, h); err != nil || !ok {
		t.Fatalf("Verify 访问密码失败: ok=%v err=%v", ok, err)
	}
	// 账号主口令策略仍拒绝 6 位密码
	if err := ValidatePolicy("123456"); err == nil {
		t.Fatal("账号主口令策略不应被放宽")
	}
}
