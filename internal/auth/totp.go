package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// RFC 6238 TOTP（纯 Go 标准库实现，无第三方依赖）。

const totpPeriodSeconds = 30

var base32NoPad = base32.StdEncoding.WithPadding(base32.NoPadding)

// GenerateTOTPSecret 生成 20 字节随机 Base32 密钥。
func GenerateTOTPSecret() (string, error) {
	buf := make([]byte, 20)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base32NoPad.EncodeToString(buf), nil
}

// BuildTOTPSetupURI 生成标准 otpauth:// URI 供验证器扫码。
func BuildTOTPSetupURI(issuer, account, secret string) string {
	label := url.PathEscape(issuer + ":" + account)
	q := url.Values{}
	q.Set("secret", secret)
	q.Set("issuer", issuer)
	q.Set("algorithm", "SHA1")
	q.Set("digits", "6")
	q.Set("period", "30")
	return fmt.Sprintf("otpauth://totp/%s?%s", label, q.Encode())
}

// ComputeTOTP 计算指定时间步的 6 位 TOTP 动态口令。
func ComputeTOTP(secret string, step int64) (string, error) {
	key, err := base32NoPad.DecodeString(strings.ToUpper(strings.TrimSpace(secret)))
	if err != nil {
		return "", errors.New("TOTP 密钥解码失败")
	}
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	mac := hmac.New(sha1.New, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)

	offset := sum[len(sum)-1] & 0x0f
	code := (binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff) % 1000000
	return fmt.Sprintf("%06d", code), nil
}

// VerifyTOTP 在 ±1 时间窗内验证 6 位动态口令，并强制 step > lastStep 防同一步重放。
func VerifyTOTP(secret, code string, lastStep *int64, now time.Time) (matchedStep int64, ok bool) {
	clean := strings.TrimSpace(code)
	if len(clean) != 6 {
		return 0, false
	}
	curStep := now.UTC().Unix() / totpPeriodSeconds
	for delta := int64(-1); delta <= 1; delta++ {
		step := curStep + delta
		if lastStep != nil && step <= *lastStep {
			continue
		}
		expected, err := ComputeTOTP(secret, step)
		if err != nil {
			return 0, false
		}
		if hmac.Equal([]byte(expected), []byte(clean)) {
			return step, true
		}
	}
	return 0, false
}

// GenerateRecoveryCodes 生成 count 个可读单次恢复码（格式 XXXX-XXXX-XXXX，仅展示一次）。
func GenerateRecoveryCodes(count int) ([]string, error) {
	if count <= 0 {
		count = 10
	}
	const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
	codes := make([]string, count)
	for i := 0; i < count; i++ {
		buf := make([]byte, 12)
		if _, err := rand.Read(buf); err != nil {
			return nil, err
		}
		var sb strings.Builder
		for j, b := range buf {
			if j == 4 || j == 8 {
				sb.WriteByte('-')
			}
			sb.WriteByte(alphabet[int(b)%len(alphabet)])
		}
		codes[i] = sb.String()
	}
	return codes, nil
}
