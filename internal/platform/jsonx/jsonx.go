package jsonx

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
)

// DefaultMaxBodyBytes 是常规管理 API 请求体的默认上限（1 MiB，见 docs/16-api.md）。
const DefaultMaxBodyBytes int64 = 1 << 20

var (
	// ErrBodyTooLarge 表示请求体超过上限。
	ErrBodyTooLarge = errors.New("请求体超过允许的大小上限")
	// ErrDuplicateKey 表示 JSON 对象中出现重复键。
	ErrDuplicateKey = errors.New("JSON 包含重复字段键")
	// ErrTrailingData 表示 JSON 根节点后存在多余内容。
	ErrTrailingData = errors.New("JSON 结尾存在多余数据")
)

// OptionalNullable 表示 PATCH 请求中的三态字段：
// - Set == false：字段未传（缺省，保留原值）
// - Set == true && Null == true：显式传入 null（清空）
// - Set == true && Null == false：显式传入具体值 Value
type OptionalNullable[T any] struct {
	Set   bool
	Null  bool
	Value T
}

// Unset 构造未传（缺省）状态。
func Unset[T any]() OptionalNullable[T] {
	return OptionalNullable[T]{}
}

// NullValue 构造显式 null 状态。
func NullValue[T any]() OptionalNullable[T] {
	return OptionalNullable[T]{Set: true, Null: true}
}

// Some 构造已传具体值状态。
func Some[T any](v T) OptionalNullable[T] {
	return OptionalNullable[T]{Set: true, Null: false, Value: v}
}

// IsSet 返回 JSON 中是否显式提供了该键。
func (o OptionalNullable[T]) IsSet() bool { return o.Set }

// IsNull 返回 JSON 中是否显式提供了 null。
func (o OptionalNullable[T]) IsNull() bool { return o.Set && o.Null }

// HasValue 返回是否提供了非 null 的具体值。
func (o OptionalNullable[T]) HasValue() bool { return o.Set && !o.Null }

// Ptr 在有值时返回指针，缺省或 null 时返回 nil。
func (o OptionalNullable[T]) Ptr() *T {
	if !o.HasValue() {
		return nil
	}
	v := o.Value
	return &v
}

// UnmarshalJSON 区分 null 与具体值；未出现该键时 encoding/json 不会调用此方法，从而保持 Set=false。
func (o *OptionalNullable[T]) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		var zero T
		o.Value = zero
		return nil
	}
	o.Null = false
	return json.Unmarshal(trimmed, &o.Value)
}

// MarshalJSON 将 NullValue 序列化为 null，将 Some 序列化为 Value。
// 注意：encoding/json 对结构体字段的 omitempty 不会跳过自定义结构体，如需省略未传字段请使用自定义 MarshalJSON 或指针。
func (o OptionalNullable[T]) MarshalJSON() ([]byte, error) {
	if !o.Set || o.Null {
		return []byte("null"), nil
	}
	return json.Marshal(o.Value)
}

// DecodeStrict 使用默认 1 MiB 上限严格解码 JSON：拒绝重复键、拒绝未知字段、拒绝多余尾随数据。
func DecodeStrict(r io.Reader, dst any) error {
	return DecodeStrictLimit(r, dst, DefaultMaxBodyBytes)
}

// DecodeStrictLimit 使用指定字节上限严格解码 JSON。
func DecodeStrictLimit(r io.Reader, dst any, maxBytes int64) error {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBodyBytes
	}
	limited := io.LimitReader(r, maxBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return fmt.Errorf("读取请求体失败: %w", err)
	}
	if int64(len(raw)) > maxBytes {
		return ErrBodyTooLarge
	}
	return DecodeStrictBytes(raw, dst)
}

// DecodeStrictBytes 对内存字节执行严格 JSON 解码。
func DecodeStrictBytes(raw []byte, dst any) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return errors.New("JSON 请求体不能为空")
	}
	if err := RejectDuplicateKeys(raw); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("JSON 解码失败: %w", err)
	}
	// 确认根节点后无多余 token
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return ErrTrailingData
	}
	return nil
}

// RejectDuplicateKeys 递归检查整个 JSON 文档是否存在重复对象键。
func RejectDuplicateKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := scanValue(dec, ""); err != nil {
		return err
	}
	if tok, err := dec.Token(); err != io.EOF {
		if err != nil {
			return fmt.Errorf("JSON 语法错误: %w", err)
		}
		return fmt.Errorf("%w: %v", ErrTrailingData, tok)
	}
	return nil
}

func scanValue(dec *json.Decoder, path string) error {
	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("JSON 语法错误: %w", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("JSON 对象键解析失败: %w", err)
			}
			key, ok := keyTok.(string)
			if !ok {
				return errors.New("JSON 对象键必须是字符串")
			}
			if _, dup := seen[key]; dup {
				fieldPath := key
				if path != "" {
					fieldPath = path + "." + key
				}
				return fmt.Errorf("%w: %s", ErrDuplicateKey, strings.ReplaceAll(fieldPath, "\n", ""))
			}
			seen[key] = struct{}{}
			nextPath := key
			if path != "" {
				nextPath = path + "." + key
			}
			if err := scanValue(dec, nextPath); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim('}') {
			return errors.New("JSON 对象未正确闭合")
		}
	case '[':
		idx := 0
		for dec.More() {
			if err := scanValue(dec, fmt.Sprintf("%s[%d]", path, idx)); err != nil {
				return err
			}
			idx++
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim(']') {
			return errors.New("JSON 数组未正确闭合")
		}
	default:
		return fmt.Errorf("意外的 JSON 分隔符: %q", delim)
	}
	return nil
}
