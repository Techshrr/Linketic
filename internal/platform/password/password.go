package password

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"
)

const (
	argonMemory          uint32 = 64 * 1024 // 64 MiB
	argonIterations      uint32 = 3
	argonParallelism     uint8  = 2
	argonSaltLen                = 16
	argonKeyLen          uint32 = 32
	minPasswordLen              = 10
	maxPasswordLen              = 128
	minAccessPasswordLen        = 6
	maxAccessPasswordLen        = 128
)

// 常见弱口令黑名单（统一小写比对）。
var commonWeakPasswords = map[string]struct{}{
	"password":     {},
	"password123":  {},
	"password1234": {},
	"1234567890":   {},
	"12345678901":  {},
	"123456789012": {},
	"qwerty12345":  {},
	"qwertyuiop":   {},
	"admin12345":   {},
	"admin123456":  {},
	"linketic123":  {},
	"linketic2025": {},
	"linketic2026": {},
	"letmein1234":  {},
	"welcome1234":  {},
	"iloveyou123":  {},
	"abc123456789": {},
	"0000000000":   {},
	"1111111111":   {},
	"changeme1234": {},
	"default12345": {},
	"test12345678": {},
	"p@ssw0rd123":  {},
	"passw0rd1234": {},
	"qwerty123456": {},
	"asdfghjkl123": {},
	"zxcvbnm12345": {},
	"monkey123456": {},
	"sunshine1234": {},
	"princess1234": {},
	"football1234": {},
	"dragon123456": {},
	"shadow123456": {},
	"superman1234": {},
	"master123456": {},
	"trustno12345": {},
	"ninja1234567": {},
	"mustang12345": {},
	"baobei123456": {},
	"woaini123456": {},
}

// ValidatePolicy 校验明文密码强度并返回面向用户的简体中文提示。
func ValidatePolicy(plain string) error {
	if len([]rune(plain)) < minPasswordLen {
		return fmt.Errorf("密码长度至少需要 %d 个字符", minPasswordLen)
	}
	if len(plain) > maxPasswordLen {
		return fmt.Errorf("密码长度不能超过 %d 字节", maxPasswordLen)
	}
	if _, weak := commonWeakPasswords[strings.ToLower(strings.TrimSpace(plain))]; weak {
		return errors.New("该密码过于常见，请更换更复杂的密码")
	}
	return nil
}

// Hash 使用 Argon2id 生成 PHC 格式密码哈希（仅存储不可逆哈希）。
func Hash(plain string) (string, error) {
	if err := ValidatePolicy(plain); err != nil {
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
