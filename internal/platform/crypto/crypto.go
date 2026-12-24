package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
)

// ErrInvalidKeySize 表示字段加密密钥不是合法的 32 字节（AES-256）。
var ErrInvalidKeySize = errors.New("AES-256-GCM 密钥长度必须为 32 字节")

// Cipher 提供 AES-256-GCM 字段级认证加密。
type Cipher struct {
	aead cipher.AEAD
}

// NewCipher 使用原始 32 字节密钥构建 Cipher。
func NewCipher(key []byte) (*Cipher, error) {
	if len(key) != 32 {
		return nil, ErrInvalidKeySize
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("创建 AES 块失败: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("创建 GCM 失败: %w", err)
	}
	return &Cipher{aead: aead}, nil
}

// NewCipherFromEncoded 支持 base64 或 64 位 hex 编码的 32 字节密钥。
func NewCipherFromEncoded(encoded string) (*Cipher, error) {
	key, err := DecodeKey(encoded)
	if err != nil {
		return nil, err
	}
	return NewCipher(key)
}

// DecodeKey 解码 base64 或 hex 字符串为字节密钥。
func DecodeKey(encoded string) ([]byte, error) {
	if len(encoded) == 64 {
		if b, err := hex.DecodeString(encoded); err == nil {
			return b, nil
		}
	}
	if b, err := base64.StdEncoding.DecodeString(encoded); err == nil && len(b) > 0 {
		return b, nil
	}
	if b, err := base64.RawURLEncoding.DecodeString(encoded); err == nil && len(b) > 0 {
		return b, nil
	}
	return nil, errors.New("密钥编码无效，需为 base64 或 hex 字符串")
}

// Encrypt 使用随机 12 字节 nonce 加密 plaintext，返回 nonce||ciphertext||tag。
func (c *Cipher) Encrypt(plaintext, aad []byte) ([]byte, error) {
	nonce := make([]byte, c.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("生成随机数失败: %w", err)
	}
	return c.aead.Seal(nonce, nonce, plaintext, aad), nil
}

// Decrypt 解密 nonce||ciphertext||tag 并验证 aad。
func (c *Cipher) Decrypt(sealed, aad []byte) ([]byte, error) {
	ns := c.aead.NonceSize()
	if len(sealed) < ns+c.aead.Overhead() {
		return nil, errors.New("密文长度非法")
	}
	nonce, ct := sealed[:ns], sealed[ns:]
	plain, err := c.aead.Open(nil, nonce, ct, aad)
	if err != nil {
		return nil, errors.New("密文校验或解密失败")
	}
	return plain, nil
}

// SHA256Bytes 计算原始 SHA-256 摘要。
func SHA256Bytes(data []byte) []byte {
	sum := sha256.Sum256(data)
	return sum[:]
}

// SHA256Hex 计算小写十六进制 SHA-256 摘要。
func SHA256Hex(data []byte) string {
	return hex.EncodeToString(SHA256Bytes(data))
}

// HMACSHA256 计算 HMAC-SHA256 摘要。
func HMACSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

// EqualDigest 恒定时间比较两个摘要字节切片。
func EqualDigest(a, b []byte) bool {
	return subtle.ConstantTimeCompare(a, b) == 1
}

// RandomToken 生成密码学安全随机 URL-safe 令牌及其 SHA-256 摘要。
func RandomToken(numBytes int) (raw string, digest []byte, err error) {
	if numBytes < 16 {
		numBytes = 32
	}
	buf := make([]byte, numBytes)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", nil, fmt.Errorf("生成随机令牌失败: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, SHA256Bytes([]byte(raw)), nil
}
