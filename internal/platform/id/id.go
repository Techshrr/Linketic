package id

import (
	"fmt"

	"github.com/google/uuid"
)

// NewV7 生成 UUIDv7（应用侧唯一主键规范，见 docs/17-data.md）。
func NewV7() uuid.UUID {
	u, err := uuid.NewV7()
	if err != nil {
		panic(fmt.Sprintf("生成 UUIDv7 失败: %v", err))
	}
	return u
}

// NewV7E 生成 UUIDv7 并返回错误。
func NewV7E() (uuid.UUID, error) {
	return uuid.NewV7()
}

// Parse 解析 UUID 字符串。
func Parse(s string) (uuid.UUID, error) {
	return uuid.Parse(s)
}

// MustParse 解析 UUID 字符串，非法则 panic（仅用于常量/测试）。
func MustParse(s string) uuid.UUID {
	return uuid.MustParse(s)
}
