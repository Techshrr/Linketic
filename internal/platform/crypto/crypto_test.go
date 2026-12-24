package crypto

import (
	"bytes"
	"testing"
)

func TestCipherRoundTripAndAAD(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, 32)
	c, err := NewCipher(key)
	if err != nil {
		t.Fatalf("NewCipher 失败: %v", err)
	}
	plain := []byte("alice@example.test")
	aad := []byte("user_emails:address")

	sealed, err := c.Encrypt(plain, aad)
	if err != nil {
		t.Fatalf("Encrypt 失败: %v", err)
	}
	if bytes.Equal(sealed, plain) {
		t.Fatal("密文不应等于明文")
	}
	got, err := c.Decrypt(sealed, aad)
	if err != nil {
		t.Fatalf("Decrypt 失败: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("解密结果不一致: got=%q want=%q", got, plain)
	}
	if _, err := c.Decrypt(sealed, []byte("wrong-aad")); err == nil {
		t.Fatal("错误 AAD 应解密失败")
	}
}

func TestRandomTokenAndDigest(t *testing.T) {
	raw, digest, err := RandomToken(32)
	if err != nil {
		t.Fatalf("RandomToken 失败: %v", err)
	}
	if raw == "" || len(digest) != 32 {
		t.Fatalf("令牌或摘要长度不合法: raw=%q len=%d", raw, len(digest))
	}
	if !EqualDigest(digest, SHA256Bytes([]byte(raw))) {
		t.Fatal("摘要校验应通过")
	}
}
