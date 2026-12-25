package staff

import (
	"testing"
)

func TestFlagIDFromKeyDeterministic(t *testing.T) {
	id1 := flagIDFromKey("smart_routing")
	id2 := flagIDFromKey("smart_routing")
	id3 := flagIDFromKey("other_flag")
	if id1 != id2 {
		t.Fatalf("同一开关 key 必须映射为固定 UUIDv5: %s != %s", id1, id2)
	}
	if id1 == id3 {
		t.Fatalf("不同开关 key 不应冲突: %s", id1)
	}
}

func TestMaskEmailShort(t *testing.T) {
	if got := maskEmailShort("alice@example.com"); got != "a***@example.com" {
		t.Fatalf("邮箱脱敏结果不符: %q", got)
	}
	if got := maskEmailShort("invalid"); got != "***" {
		t.Fatalf("异常邮箱脱敏结果不符: %q", got)
	}
}
