package analyticsapi

import (
	"path/filepath"
	"testing"
)

func TestResolveExportPathWithinDir(t *testing.T) {
	base := t.TempDir()
	validFile := filepath.Join(base, "job-123.csv")
	if got, ok := resolveExportPathWithinDir(base, validFile); !ok || got != validFile {
		t.Fatalf("合法导出路径被误拒: got=%q ok=%v", got, ok)
	}
	badPaths := []string{
		"",
		base,
		filepath.Join(base, "..", "secret.csv"),
		filepath.Join(filepath.Dir(base), "other", "a.csv"),
	}
	for _, bp := range badPaths {
		if _, ok := resolveExportPathWithinDir(base, bp); ok {
			t.Fatalf("越界导出路径未被拦截: %q", bp)
		}
	}
}
