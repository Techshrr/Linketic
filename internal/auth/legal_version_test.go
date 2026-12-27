package auth

import "testing"

func TestResolveDisplayLegalVersion(t *testing.T) {
	cases := []struct {
		ver, fb, want string
	}{
		{"0.0.0-placeholder", "v1.2", "v1.2"},
		{"0.0.0-placeholder", "", "v1.0"},
		{"0.0.0-placeholder", "0.0.0-placeholder", "v1.0"},
		{"", "v1.3", "v1.3"},
		{"v2.0", "v1.0", "v2.0"},
		{"2026-12-01", "v1.0", "2026-12-01"},
	}
	for _, tc := range cases {
		if got := resolveDisplayLegalVersion(tc.ver, tc.fb); got != tc.want {
			t.Fatalf("resolveDisplayLegalVersion(%q,%q)=%q, want %q", tc.ver, tc.fb, got, tc.want)
		}
	}
}
