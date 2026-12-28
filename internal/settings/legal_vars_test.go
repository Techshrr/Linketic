package settings

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestApplyLegalVarsNoBarePlaceholders(t *testing.T) {
	svc := NewService(nil, nil, config.Config{
		WebOrigin: "https://www.linketic.example",
		AppOrigin: "https://app.linketic.example",
		BrandName: "Linketic",
	})
	svc.LegalDir = filepath.Join("..", "..", "product", "legal")
	rawTokenRe := regexp.MustCompile(`\{\{[^}]+\}\}`)
	draftWords := []string{"审阅稿", "签署草稿", "沙箱草案", "本草稿", "草案"}

	// 1. 空配置时所有 legal markdown 均不得裸露 {{...}}，且源模板零草稿词
	emptyLV := LegalValue{}
	legalDir := svc.LegalDir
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
		rawStr := string(raw)
		for _, w := range draftWords {
			if strings.Contains(rawStr, w) {
				t.Fatalf("法律文档 %s 仍残留草稿词 %q", e.Name(), w)
			}
		}
		rendered := svc.ApplyLegalVars(rawStr, emptyLV)
		if m := rawTokenRe.FindString(rendered); m != "" {
			t.Fatalf("法律文档 %s 仍残留未替换占位符 %q", e.Name(), m)
		}
		// 补全运营主体地址与适用法律后必须通过发布防呆门禁
		fullLV := LegalValue{
			Operator:       "Linketic 示例科技有限公司",
			RegisteredAddr: "上海市浦东新区示例路 100 号",
			EffectiveDate:  "2026-12-28",
			Version:        "v1.1",
			Jurisdiction:   "中华人民共和国法律",
		}
		fullRendered := svc.ApplyLegalVars(rawStr, fullLV)
		if err := ValidateLegalPublishContent(fullRendered); err != nil {
			t.Fatalf("法律文档 %s 在完整主体参数下应通过发布门禁，实际报错: %v", e.Name(), err)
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

func TestValidateLegalPublishContentBlocksDraftsAndPlaceholders(t *testing.T) {
	cases := []struct {
		name    string
		content string
		wantHit string
	}{
		{name: "空正文", content: "   \n ", wantHit: "不能为空"},
		{name: "审阅稿", content: "发布正文 审阅稿", wantHit: "审阅稿"},
		{name: "签署草稿", content: "签署草稿 · 示例", wantHit: "签署草稿"},
		{name: "沙箱草案", content: "详见沙箱草案说明", wantHit: "沙箱草案"},
		{name: "本草稿", content: "本草稿不构成承诺", wantHit: "本草稿"},
		{name: "草案", content: "当前内容为草案版本", wantHit: "草案"},
		{name: "裸占位符", content: "主体：{{operator}}", wantHit: "{{"},
		{name: "待填写地址", content: "（待填写运营主体地址）", wantHit: "待填写运营主体地址"},
		{name: "待填写法律", content: "（待填写适用法律与管辖地）", wantHit: "待填写适用法律"},
		{name: "地址待完善", content: "（运营主体地址待完善）", wantHit: "运营主体地址待完善"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateLegalPublishContent(tc.content)
			if err == nil {
				t.Fatalf("用例 %s 应被发布门禁拦截", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantHit) {
				t.Fatalf("错误信息应包含 %q，实际=%q", tc.wantHit, err.Error())
			}
		})
	}
	if err := ValidateLegalPublishContent("# 服务条款\n\n发布主体：示例科技有限公司 · 上海市浦东新区 · 生效日期：2026-12-28 · 版本：v1.1"); err != nil {
		t.Fatalf("合规正文不应被拦截: %v", err)
	}
}

func TestLoadDefaultLegalTemplateAndSuggestVersion(t *testing.T) {
	svc := NewService(nil, nil, config.Config{BrandName: "Linketic"})
	svc.LegalDir = filepath.Join("..", "..", "product", "legal")

	for _, doc := range LegalDocSlugs {
		md, err := svc.LoadDefaultLegalTemplate(doc.Slug)
		if err != nil {
			t.Fatalf("读取模板 %s 失败: %v", doc.Slug, err)
		}
		if strings.TrimSpace(md) == "" {
			t.Fatalf("模板 %s 不应为空", doc.Slug)
		}
	}
	if _, err := svc.LoadDefaultLegalTemplate("invalid-slug"); err == nil {
		t.Fatal("非法 slug 应返回错误")
	}
	if _, err := LoadDefaultLegalTemplate(svc.LegalDir, "../README"); err == nil {
		t.Fatal("路径穿越 slug 应被拒绝")
	}

	verCases := map[string]string{
		"v1.0":              "v1.1",
		"v1.2":              "v1.3",
		"1.9":               "v1.10",
		"v2.0":              "v2.1",
		"":                  "v1.1",
		"draft":             "v1.1",
		"0.0.0-placeholder": "v1.1",
		"v1.0.1":            "v1.1",
	}
	for in, want := range verCases {
		if got := SuggestNextLegalVersion(in); got != want {
			t.Fatalf("SuggestNextLegalVersion(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestPatchLegalPublication(t *testing.T) {
	s := NewService(nil, nil, config.Config{})
	lv := LegalValue{RegisteredAddr: "示例路", Jurisdiction: "适用地区", Version: "v1.2"}
	for _, slug := range []string{"terms", "dpa", "sla", "billing"} {
		md, err := LoadDefaultLegalTemplate("../../product/legal", slug)
		if err != nil {
			t.Fatal(err)
		}
		rendered := s.ApplyLegalVars(md, lv)
		for _, bad := range []string{"要求 要求", "以 以", "为准 为准", "主协议 以", "本政策及结账页公示的退款适用条件与折算说明", "7 天"} {
			if strings.Contains(rendered, bad) {
				t.Errorf("%s 仍包含 %q", slug, bad)
			}
		}
	}
	for _, email := range []string{"support@example.com。", "[举报](mailto:ops@EXAMPLE.org)", "隐私：help@eu.example.net"} {
		if ValidateLegalPublishContent(email) == nil {
			t.Errorf("未拒绝示例邮箱 %q", email)
		}
	}
	if err := ValidateLegalPublishContent("示例 https://example.com，邮箱 help@example.com.cn"); err != nil {
		t.Fatal(err)
	}
}
