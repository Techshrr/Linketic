package threat

import (
	"context"
	"testing"
	"time"
)

func TestFixtureScannerDeterministicRules(t *testing.T) {
	if _, err := NewFixtureScanner("production"); err == nil {
		t.Fatal("生产环境应拒绝启用 fixture scanner")
	}

	s, err := NewFixtureScanner("test")
	if err != nil {
		t.Fatalf("创建 fixture scanner 失败: %v", err)
	}
	s.DelayDuration = 30 * time.Millisecond

	cases := []struct {
		url     string
		want    Verdict
		wantErr bool
	}{
		{"https://example.com/hello", VerdictApproved, false},
		{"https://evil.blocked.test/phish", VerdictBlocked, false},
		{"https://timeout.test/slow", VerdictError, true},
		{"https://delay.test/race", VerdictApproved, false},
	}

	for _, tc := range cases {
		res, err := s.ScanURL(context.Background(), tc.url)
		if (err != nil) != tc.wantErr {
			t.Fatalf("%s 错误状态不符: err=%v wantErr=%v", tc.url, err, tc.wantErr)
		}
		if res.Verdict != tc.want {
			t.Fatalf("%s 判定不符: got=%s want=%s", tc.url, res.Verdict, tc.want)
		}
	}
}
