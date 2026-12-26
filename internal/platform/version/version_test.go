package version

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStageDerivedFromVersion(t *testing.T) {
	orig := Version
	t.Cleanup(func() { Version = orig })

	cases := []struct {
		in   string
		want string
	}{
		{"1.1.4", "V1.1.4"},
		{"9.8.7", "V9.8.7"},
		{"v2.0.1-rc.1", "V2.0.1-rc.1"},
		{"V3.4.5", "V3.4.5"},
		{"", "V0.0.0"},
	}
	for _, tc := range cases {
		Version = tc.in
		if got := Stage(); got != tc.want {
			t.Fatalf("Version=%q: Stage()=%q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestDeployModeDetection(t *testing.T) {
	origPath := dockerEnvPath
	t.Cleanup(func() { dockerEnvPath = origPath })

	t.Setenv("LINKETIC_DEPLOY_MODE", "")
	dockerEnvPath = filepath.Join(t.TempDir(), "no-dockerenv")
	if got := DeployMode(); got != "native" {
		t.Fatalf("无 env 且无 dockerenv 时期望 native，实际 %q", got)
	}

	marker := filepath.Join(t.TempDir(), ".dockerenv")
	if err := os.WriteFile(marker, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	dockerEnvPath = marker
	if got := DeployMode(); got != "docker" {
		t.Fatalf("存在 dockerenv 时期望 docker，实际 %q", got)
	}

	t.Setenv("LINKETIC_DEPLOY_MODE", "native")
	if got := DeployMode(); got != "native" {
		t.Fatalf("显式 LINKETIC_DEPLOY_MODE=native 应覆盖 dockerenv，实际 %q", got)
	}

	t.Setenv("LINKETIC_DEPLOY_MODE", "docker")
	dockerEnvPath = filepath.Join(t.TempDir(), "no-dockerenv")
	if got := DeployMode(); got != "docker" {
		t.Fatalf("显式 LINKETIC_DEPLOY_MODE=docker 期望 docker，实际 %q", got)
	}
}
