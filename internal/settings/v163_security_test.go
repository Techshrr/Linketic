package settings

import (
	"context"
	"strings"
	"testing"

	"github.com/linketic/linketic/internal/platform/config"
)

func TestDomainNeutralLegalAndSEODefaults(t *testing.T) {
	// 1. 第三方域名派生 support@brand.com.cn / abuse@brand.com.cn，绝不回落 linketic.com
	svc := NewService(nil, nil, config.Config{
		BrandName: "MyBrand",
		WebOrigin: "https://www.brand.com.cn",
		AppOrigin: "https://app.brand.com.cn",
	})
	lv := svc.defaultLegal(context.Background())
	if lv.SupportContact != "support@brand.com.cn" || lv.AbuseContact != "abuse@brand.com.cn" {
		t.Fatalf("法律默认邮箱派生错误: %+v", lv)
	}
	seo := svc.defaultSEO(context.Background())
	if seo.CanonicalOrigin != "" || seo.CanonicalOriginCustom || seo.OGImageURL != "/og-card.png" || strings.Contains(seo.MetaKeywords, "Linketic") {
		t.Fatalf("SEO 默认值应动态跟随 WebOrigin 且品牌中立: %+v", seo)
	}

	// 2. 空配置时不得硬编码 linketic.com 或 support@linketic.com
	emptySvc := NewService(nil, nil, config.Config{BrandName: "Acme"})
	elv := emptySvc.defaultLegal(context.Background())
	if elv.SupportContact != "" || elv.AbuseContact != "" {
		t.Fatalf("空 WebOrigin 时法律默认邮箱应为空串，实际: %+v", elv)
	}
	eseo := emptySvc.defaultSEO(context.Background())
	if eseo.CanonicalOrigin != "" || eseo.OGImageURL != "/og-card.png" {
		t.Fatalf("空 WebOrigin 时 SEO canonical 应为空串且 OG 为相对路径 /og-card.png，实际: %+v", eseo)
	}
}

func TestValidateLegalPublishContentWithHost(t *testing.T) {
	md := "# 条款\n联系邮箱：support@linketic.com"
	if err := ValidateLegalPublishContentWithHost(md, "https://www.mybrand.cn"); err == nil {
		t.Fatal("第三方域名站点应拦截 @linketic.com 占位邮箱")
	}
	if err := ValidateLegalPublishContentWithHost(md, "https://www.linketic.com"); err != nil {
		t.Fatalf("官方 linketic.com 站点不应误拦自身邮箱: %v", err)
	}
	if err := ValidateLegalPublishContentWithHost("联系 support@demo.test", "https://www.linketic.com"); err == nil {
		t.Fatal("所有站点均应拦截 .test 测试邮箱")
	}
}

func TestIsDefaultOGImageCrossDomain(t *testing.T) {
	for _, def := range []string{"", "/og-card.png", "https://www.b.co.uk/og-card.png"} {
		if !IsDefaultOGImage(def, "https://www.b.co.uk") {
			t.Errorf("IsDefaultOGImage(%q) 应为 true", def)
		}
	}
	if !IsDefaultOGImage("https://www.a.com/og-card.png", "https://www.b.co.uk", "https://www.a.com") {
		t.Fatal("显式传入历史 WebOrigin 时旧默认 /og-card.png 应被识别")
	}
	if IsDefaultOGImage("https://cdn.thirdparty.example/og-card.png", "https://www.b.co.uk") {
		t.Fatal("第三方 CDN 的 /og-card.png 不应被误判为默认占位图")
	}
	if IsDefaultOGImage("https://cdn.b.co.uk/custom-cover.png", "https://www.b.co.uk") {
		t.Fatal("自定义封面地址不应被误判为默认 OG 占位")
	}
}

func TestValidateGitHubRedirectURL(t *testing.T) {
	prodSvc := NewService(nil, nil, config.Config{
		AppEnv:      "production",
		AppOrigin:   "https://app.mybrand.cn",
		StaffOrigin: "https://admin.mybrand.cn",
	})
	if err := prodSvc.validateGitHubRedirectURL("https://app.mybrand.cn/auth/github/callback"); err != nil {
		t.Fatalf("合法回调应通过: %v", err)
	}
	for _, bad := range []string{
		"http://app.mybrand.cn/auth/github/callback",
		"https://evil.example/auth/github/callback",
		"https://user:pass@app.mybrand.cn/auth/github/callback",
	} {
		if err := prodSvc.validateGitHubRedirectURL(bad); err == nil {
			t.Errorf("生产回调 %q 应被拒绝", bad)
		}
	}
}

func TestSVGEntityDecodeAndPreviewHostNoColon(t *testing.T) {
	evilSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg">&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;</svg>`)
	if _, err := SanitizeAndValidateSVG(evilSVG); err == nil {
		t.Fatal("实体编码的 <script> 必须被拦截")
	}
	if isValidPreviewHost("s.mybrand.cn:8443") || isValidPreviewHost("a:b.com") {
		t.Fatal("isValidPreviewHost 必须拒绝冒号")
	}
	if !isValidPreviewHost("s.mybrand.cn") {
		t.Fatal("纯主机名应通过 isValidPreviewHost")
	}
}

func TestValidateBillingConfigRejectsSlashAndDot(t *testing.T) {
	for _, bad := range []string{"INV/2026-", "INV.2026-"} {
		v := DefaultBillingConfig()
		v.InvoicePrefixFormat = bad
		if _, err := ValidateBillingConfig(v); err == nil {
			t.Errorf("前缀 %q 应被拒绝", bad)
		}
	}
}
