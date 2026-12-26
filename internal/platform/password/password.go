package password

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const (
	argonMemory      uint32 = 64 * 1024 // 64 MiB
	argonIterations  uint32 = 3
	argonParallelism uint8  = 2
	argonSaltLen            = 16
	argonKeyLen      uint32 = 32
	// DefaultMinPasswordLen 为全局默认最小账号密码长度（可由系统设置动态上调至 32）。
	DefaultMinPasswordLen = 8
	// MaxPasswordLen 为全局最大账号密码 Unicode 字符数。
	MaxPasswordLen       = 128
	minAccessPasswordLen = 6
	maxAccessPasswordLen = 128
)

// 常见弱口令黑名单（统一小写比对，涵盖 8 位起混合常见弱口令）。
var commonWeakPasswords = map[string]struct{}{
	"password": {}, "password123": {}, "password1234": {},
	"p@ssw0rd": {}, "p@ssw0rd123": {}, "passw0rd1234": {}, "pass@1234": {},
	"admin@123": {}, "admin12345": {}, "admin123456": {},
	"abc12345!": {}, "abc123456789": {}, "aa123456!": {},
	"qwerty1!": {}, "qwerty12345": {}, "qwerty123456": {}, "qwertyuiop": {},
	"1qaz@wsx": {}, "zxcv@123": {}, "test@1234": {}, "test12345678": {},
	"linketic@1": {}, "linketic123": {}, "linketic2025": {}, "linketic2026": {},
	"1234567890": {}, "12345678901": {}, "123456789012": {},
	"0000000000": {}, "1111111111": {},
	"letmein1234": {}, "welcome1234": {}, "iloveyou123": {},
	"changeme1234": {}, "default12345": {}, "asdfghjkl123": {},
	"zxcvbnm12345": {}, "monkey123456": {}, "sunshine1234": {},
	"princess1234": {}, "football1234": {}, "dragon123456": {},
	"shadow123456": {}, "superman1234": {}, "master123456": {},
	"trustno12345": {}, "ninja1234567": {}, "mustang12345": {},
	"baobei123456": {}, "woaini123456": {},
}

func clampMinLen(minLen int) int {
	if minLen < DefaultMinPasswordLen {
		return DefaultMinPasswordLen
	}
	if minLen > 32 {
		return 32
	}
	return minLen
}

func hasRepeatedRun(s string, maxRun int) bool {
	var prev rune
	run := 0
	for _, r := range s {
		if run == 0 || r == prev {
			run++
			prev = r
			if run >= maxRun {
				return true
			}
		} else {
			prev = r
			run = 1
		}
	}
	return false
}

// ValidatePolicyWithMin 按指定最小长度（夹紧至 8–32）校验 4 类字符混合强密码策略。
func ValidatePolicyWithMin(plain string, minLen int) error {
	reqMin := clampMinLen(minLen)
	runeCount := utf8.RuneCountInString(plain)
	if runeCount < reqMin {
		return fmt.Errorf("密码长度至少需要 %d 个字符", reqMin)
	}
	if runeCount > MaxPasswordLen || len(plain) > 256 {
		return fmt.Errorf("密码长度不能超过 %d 个字符", MaxPasswordLen)
	}
	var hasUpper, hasLower, hasDigit, hasSymbol bool
	for _, r := range plain {
		switch {
		case r >= 'A' && r <= 'Z':
			hasUpper = true
		case r >= 'a' && r <= 'z':
			hasLower = true
		case r >= '0' && r <= '9':
			hasDigit = true
		case unicode.IsPunct(r) || unicode.IsSymbol(r):
			hasSymbol = true
		}
	}
	var missing []string
	if !hasUpper {
		missing = append(missing, "大写字母")
	}
	if !hasLower {
		missing = append(missing, "小写字母")
	}
	if !hasDigit {
		missing = append(missing, "数字")
	}
	if !hasSymbol {
		missing = append(missing, "特殊符号")
	}
	if len(missing) > 0 {
		return fmt.Errorf("密码强度未达标：需至少 %d 位且同时包含 %s。", reqMin, strings.Join(missing, "、"))
	}
	if hasRepeatedRun(plain, 4) {
		return errors.New("密码不能包含连续 4 个及以上相同字符")
	}
	if _, weak := commonWeakPasswords[strings.ToLower(strings.TrimSpace(plain))]; weak {
		return errors.New("该密码过于常见，请更换更复杂的密码")
	}
	return nil
}

// ValidatePolicy 使用默认最小长度 8 校验强密码策略并返回简体中文提示。
func ValidatePolicy(plain string) error {
	return ValidatePolicyWithMin(plain, DefaultMinPasswordLen)
}

// ContainsEmailLocal 检查密码是否包含邮箱本地部分（长度 >= 4，不区分大小写）。
func ContainsEmailLocal(plain, email string) bool {
	at := strings.IndexByte(email, '@')
	if at < 4 {
		return false
	}
	local := strings.ToLower(strings.TrimSpace(email[:at]))
	if len(local) < 4 {
		return false
	}
	return strings.Contains(strings.ToLower(plain), local)
}

// Hash 使用默认策略与 Argon2id 生成 PHC 格式密码哈希（仅存储不可逆哈希）。
func Hash(plain string) (string, error) {
	return HashWithMin(plain, DefaultMinPasswordLen)
}

// HashWithMin 按动态最小长度校验强密码并使用 Argon2id 生成 PHC 哈希。
func HashWithMin(plain string, minLen int) (string, error) {
	if err := ValidatePolicyWithMin(plain, minLen); err != nil {
		return "", err
	}
	return hashArgon2id(plain)
}

// ValidateAccessPassword 校验资源访问密码长度（6–128 个 Unicode 字符），不影响账号主口令策略。
func ValidateAccessPassword(plain string) error {
	n := len([]rune(plain))
	if n < minAccessPasswordLen {
		return fmt.Errorf("访问密码长度至少需要 %d 个字符", minAccessPasswordLen)
	}
	if n > maxAccessPasswordLen {
		return fmt.Errorf("访问密码长度不能超过 %d 个字符", maxAccessPasswordLen)
	}
	return nil
}

// HashAccessPassword 使用独立随机盐 Argon2id 生成资源访问密码 PHC 哈希（6–128 Unicode 字符）。
func HashAccessPassword(plain string) (string, error) {
	if err := ValidateAccessPassword(plain); err != nil {
		return "", err
	}
	return hashArgon2id(plain)
}

func hashArgon2id(plain string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("生成盐值失败: %w", err)
	}
	key := argon2.IDKey([]byte(plain), salt, argonIterations, argonMemory, argonParallelism, argonKeyLen)
	b64Salt := base64.RawStdEncoding.EncodeToString(salt)
	b64Key := base64.RawStdEncoding.EncodeToString(key)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemory, argonIterations, argonParallelism, b64Salt, b64Key), nil
}

// Verify 校验明文密码与 Argon2id PHC 哈希是否匹配（恒定时间比较）。
func Verify(plain, encoded string) (bool, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false, errors.New("不支持的密码哈希格式")
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false, errors.New("密码哈希版本不匹配")
	}
	var memory, iterations uint32
	var parallelism uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &iterations, &parallelism); err != nil {
		return false, errors.New("密码哈希参数解析失败")
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false, errors.New("密码哈希盐值解析失败")
	}
	expected, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false, errors.New("密码哈希摘要解析失败")
	}
	derived := argon2.IDKey([]byte(plain), salt, iterations, memory, parallelism, uint32(len(expected)))
	return subtle.ConstantTimeCompare(derived, expected) == 1, nil
}
