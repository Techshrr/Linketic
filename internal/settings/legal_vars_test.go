package settings

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestApplyLegalVarsNoBarePlaceholders(t *testing.T) {
	svc := NewService(nil, nil, config.Config{
		WebOrigin: "https://www.linketic.example",
		AppOrigin: "https://app.linketic.example",
		BrandName: "Linketic",
	})
	rawTokenRe := regexp.MustCompile(`\{\{[^}]+\}\}`)

	// 1. 空配置时所有 legal markdown 均不得裸露 {{...}}，且 {{address}} / {{eligibility}} 有温和中文说明
	emptyLV := LegalValue{}
	legalDir := filepath.Join("..", "..", "product", "legal")
	entries, err := os.ReadDir(legalDir)
	if err != nil {
		t.Fatalf("读取 product/legal 失败: %v", err)
	}
	checked := 0
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".md" || e.Name() == "README.md" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(legalDir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		rendered := svc.ApplyLegalVars(string(raw), emptyLV)
		if m := rawTokenRe.FindString(rendered); m != "" {
			t.Fatalf("法律文档 %s 仍残留未替换占位符 %q", e.Name(), m)
		}
		checked++
	}
	if checked < 9 {
		t.Fatalf("期望至少检查 9 份法律文档，实际 %d", checked)
	}

	// 2. 自定义 address 时准确替换
	custom := svc.ApplyLegalVars("地址：{{address}}；资格：{{eligibility}}；版本：{{version}}", LegalValue{
		RegisteredAddr: "上海市浦东新区测试路 1 号",
		Version:        "v2.1",
	})
	if rawTokenRe.MatchString(custom) {
		t.Fatalf("自定义渲染仍含占位符: %s", custom)
	}
	if custom != "地址：上海市浦东新区测试路 1 号；资格：年满 18 周岁或符合所在法域完全民事行为能力要求；版本：v2.1" {
		t.Fatalf("渲染结果不符合预期: %s", custom)
	}
}
