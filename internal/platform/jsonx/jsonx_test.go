package jsonx

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type patchSample struct {
	Title     OptionalNullable[string] `json:"title"`
	ExpiresAt OptionalNullable[string] `json:"expires_at"`
	MaxClicks OptionalNullable[int64]  `json:"max_clicks"`
	Nested    struct {
		Flag OptionalNullable[bool] `json:"flag"`
	} `json:"nested"`
}

func TestOptionalNullableTriState(t *testing.T) {
	raw := []byte(`{"title":"测试链接","expires_at":null,"nested":{"flag":false}}`)
	var got patchSample
	if err := DecodeStrictBytes(raw, &got); err != nil {
		t.Fatalf("合法请求体应解码成功: %v", err)
	}

	if !got.Title.HasValue() || got.Title.Value != "测试链接" {
		t.Fatalf("title 期望值=测试链接，实际=%+v", got.Title)
	}
	if !got.ExpiresAt.IsSet() || !got.ExpiresAt.IsNull() || got.ExpiresAt.Ptr() != nil {
		t.Fatalf("expires_at 期望显式 null，实际=%+v", got.ExpiresAt)
	}
	if got.MaxClicks.IsSet() {
		t.Fatalf("max_clicks 期望缺省(Set=false)，实际=%+v", got.MaxClicks)
	}
	if !got.Nested.Flag.HasValue() || got.Nested.Flag.Value != false {
		t.Fatalf("nested.flag 期望显式 false，实际=%+v", got.Nested.Flag)
	}

	// 序列化往返
	encoded, err := json.Marshal(struct {
		A OptionalNullable[string] `json:"a"`
		B OptionalNullable[string] `json:"b"`
	}{
		A: Some("示例"),
		B: NullValue[string](),
	})
	if err != nil {
		t.Fatalf("Marshal 失败: %v", err)
	}
	if string(encoded) != `{"a":"示例","b":null}` {
		t.Fatalf("序列化结果不符: %s", encoded)
	}
}

func TestDecodeStrictRejectsUnknownFields(t *testing.T) {
	raw := []byte(`{"title":"ok","unexpected_field":123}`)
	var got patchSample
	err := DecodeStrictBytes(raw, &got)
	if err == nil {
		t.Fatal("期望拒绝未知字段，实际成功")
	}
	if !strings.Contains(err.Error(), "unknown field") {
		t.Fatalf("错误信息应包含 unknown field，实际=%v", err)
	}
}

func TestDecodeStrictRejectsDuplicateKeys(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{"顶层重复", `{"title":"a","title":"b"}`, "title"},
		{"嵌套重复", `{"nested":{"flag":true,"flag":false}}`, "nested.flag"},
		{"数组对象重复", `{"items":[{"k":1,"k":2}]}`, "items[0].k"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var dst map[string]any
			err := DecodeStrictBytes([]byte(tc.raw), &dst)
			if !errors.Is(err, ErrDuplicateKey) {
				t.Fatalf("期望 ErrDuplicateKey，实际=%v", err)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("期望错误包含字段路径 %s，实际=%v", tc.want, err)
			}
		})
	}
}

func TestDecodeStrictRejectsTrailingAndOversized(t *testing.T) {
	var got patchSample
	if err := DecodeStrictBytes([]byte(`{"title":"a"} {"title":"b"}`), &got); !errors.Is(err, ErrTrailingData) {
		t.Fatalf("期望 ErrTrailingData，实际=%v", err)
	}
	big := bytes.Repeat([]byte(" "), int(DefaultMaxBodyBytes)+10)
	if err := DecodeStrict(bytes.NewReader(big), &got); !errors.Is(err, ErrBodyTooLarge) {
		t.Fatalf("期望 ErrBodyTooLarge，实际=%v", err)
	}
}
