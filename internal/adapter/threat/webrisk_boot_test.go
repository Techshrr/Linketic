package threat

import (
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestNewScannerDisabledAndWebRiskSpelling(t *testing.T) {
	sc, err := NewScanner(config.Config{AppEnv: "production", ThreatMode: "disabled"})
	if err != nil || sc != nil {
		t.Fatalf("disabled 模式应返回 (nil, nil)，实际 sc=%v err=%v", sc, err)
	}
	if _, err := NewScanner(config.Config{AppEnv: "production", ThreatMode: "web_risk"}); err == nil {
		t.Fatal("web_risk 缺 Key 时应返回缺少 WEBRISK_API_KEY")
	}
	sc2, err := NewScanner(config.Config{AppEnv: "production", ThreatMode: "web_risk", WebRiskAPIKey: "k"})
	if err != nil || sc2 == nil || sc2.Mode() != "webrisk" {
		t.Fatalf("web_risk 有 Key 时应兼容构造 webrisk 扫描器，实际 sc=%v err=%v", sc2, err)
	}
}
