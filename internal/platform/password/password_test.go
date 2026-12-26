package password

import (
	"strings"
	"testing"
)

func TestHashVerifyAndStrongPolicy(t *testing.T) {
	cases := []struct {
		name   string
		pw     string
		minLen int
		wantOK bool
	}{
		{"7位拒绝", "Ab1!xyz", 8, false},
		{"缺大写", "abcd1234!", 8, false},
		{"缺小写", "ABCD1234!", 8, false},
		{"缺数字", "Abcdefg!", 8, false},
		{"缺符号", "Abcdef12", 8, false},
		{"连续4个相同字符", "Aaaaa1!b", 8, false},
		{"常见8位混合弱口令P@ssw0rd", "P@ssw0rd", 8, false},
		{"常见8位混合弱口令Admin@123", "Admin@123", 8, false},
		{"常见8位混合弱口令Qwerty1!", "Qwerty1!", 8, false},
		{"常见8位混合弱口令Test@1234", "Test@1234", 8, false},
		{"常见8位混合弱口令Linketic@1", "Linketic@1", 8, false},
		{"常见8位混合弱口令1qaz@wsx", "1qaz@wsx", 8, false},
		{"8位4类混合强密码放行", "Lk#8xQ2m", 8, true},
		{"动态minLen=12拒绝10位", "Lk#8xQ2mZp", 12, false},
		{"动态minLen=12放行12位", "Lk#8xQ2mZp9$", 12, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidatePolicyWithMin(tc.pw, tc.minLen)
			if tc.wantOK && err != nil {
				t.Fatalf("期望通过，实际失败: %v", err)
			}
			if !tc.wantOK && err == nil {
				t.Fatalf("期望拒绝 %q (min=%d)，实际通过", tc.pw, tc.minLen)
			}
		})
	}
	if err := ValidatePolicy("Abcdefg1"); err == nil || !strings.Contains(err.Error(), "特殊符号") {
		t.Fatalf("缺符号应提示具体缺失项，实际 %v", err)
	}
	if !ContainsEmailLocal("MyAlice#92", "alice@example.com") {
		t.Fatal("应拦截包含邮箱本地名的密码")
	}
	if ContainsEmailLocal("My#92xQz", "ab@example.com") {
		t.Fatal("短于 4 字符的邮箱本地名不应误拦")
	}

	strong := "Linketic#Test!2026"
	hash, err := Hash(strong)
	if err != nil {
		t.Fatalf("Hash 失败: %v", err)
	}
	if ok, err := Verify(strong, hash); err != nil || !ok {
		t.Fatalf("Verify 正确密码失败: ok=%v err=%v", ok, err)
	}
	if ok, err := Verify("WrongPassword!2026", hash); err != nil || ok {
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
	short := "访问密码六位"
	h, err := HashAccessPassword(short)
	if err != nil {
		t.Fatalf("HashAccessPassword 失败: %v", err)
	}
	if ok, err := Verify(short, h); err != nil || !ok {
		t.Fatalf("Verify 访问密码失败: ok=%v err=%v", ok, err)
	}
	if err := ValidatePolicy("123456"); err == nil {
		t.Fatal("账号主口令策略不应被放宽")
	}
}
