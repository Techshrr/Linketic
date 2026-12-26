package filescan

import (
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestNewScannerFromConfigDisabled(t *testing.T) {
	sc, err := NewScannerFromConfig(config.Config{AppEnv: "production", FilescanMode: "disabled"})
	if err != nil || sc != nil {
		t.Fatalf("disabled 模式应返回 (nil, nil)，实际 sc=%v err=%v", sc, err)
	}
}
