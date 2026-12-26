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
	if got := maskEmailShort("a@gmail.com"); got != "a***@gmail.com" {
		t.Fatalf("单字符本地部分邮箱脱敏结果不符: %q", got)
	}
	if got := maskEmailShort("invalid"); got != "***" {
		t.Fatalf("异常邮箱脱敏结果不符: %q", got)
	}
	if got := maskEmailShort(""); got != "***" {
		t.Fatalf("空邮箱脱敏结果不符: %q", got)
	}
}

func TestP1_6_ResolveResourceApproveTransition(t *testing.T) {
	cases := []struct {
		curState   string
		wantState  string
		wantEffect string
	}{
		{"draft", "active", "upsert"},
		{"active", "active", "upsert"},
		{"paused", "paused", "invalidate"}, // AT-034：绝不自动激活 paused
		{"deleted", "deleted", "invalidate"},
	}
	for _, tc := range cases {
		gotState, gotEff := resolveResourceApproveTransition(tc.curState)
		if gotState != tc.wantState || gotEff != tc.wantEffect {
			t.Fatalf("curState=%s: got=(%s,%s) want=(%s,%s)", tc.curState, gotState, gotEff, tc.wantState, tc.wantEffect)
		}
	}
}
