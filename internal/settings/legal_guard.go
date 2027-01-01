package settings

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/linketic/linketic/internal/platform/domainx"
)

// legalDraftMarkers 定义发布法律文档时严禁残留的草稿词与未完成占位标记。
var legalDraftMarkers = []struct {
	token string
	label string
}{
	{token: "审阅稿", label: "审阅稿"},
	{token: "签署草稿", label: "签署草稿"},
	{token: "沙箱草案", label: "沙箱草案"},
	{token: "本草稿", label: "本草稿"},
	{token: "草案", label: "草案"},
	{token: "{{", label: "未替换变量标记 {{"},
	{token: "}}", label: "未替换变量标记 }}"},
	{token: "待填写运营主体地址", label: "待填写运营主体地址"},
	{token: "待填写适用法律", label: "待填写适用法律"},
	{token: "运营主体地址待完善", label: "运营主体地址待完善"},
}

var legalVariable = regexp.MustCompile(`\{\{[a-zA-Z0-9_]+\}\}`)
var exampleContact = regexp.MustCompile(`(?i)@([a-z0-9-]+\.)*example\.(com|org|net)($|[^a-z0-9.-]|\.($|[^a-z0-9-]))`)
var testContact = regexp.MustCompile(`(?i)@([a-z0-9-]+\.)*test($|[^a-z0-9.-]|\.($|[^a-z0-9-]))`)
var linketicContact = regexp.MustCompile(`(?i)@([a-z0-9-]+\.)*linketic\.com($|[^a-z0-9.-]|\.($|[^a-z0-9-]))`)

var legalVersionRe = regexp.MustCompile(`^v?(\d+)\.(\d+)$`)

// ValidateLegalPublishContent 在法律文档正式发布前拦截草稿词、裸占位符、示例/.test 邮箱及非官方域名的 @linketic.com 占位邮箱。
func ValidateLegalPublishContent(renderedMD string) error {
	return ValidateLegalPublishContentWithHost(renderedMD, "")
}

// ValidateLegalPublishContentWithHost 在平台当前根域不是 linketic.com 时一并拦截 @linketic.com 占位邮箱，避免误伤官方正式站点。
func ValidateLegalPublishContentWithHost(renderedMD, platformHost string) error {
	if strings.TrimSpace(renderedMD) == "" {
		return errors.New("法律文档正文不能为空，无法正式发布。")
	}
	var hits []string
	if exampleContact.MatchString(renderedMD) {
		hits = append(hits, "示例邮箱")
	}
	if testContact.MatchString(renderedMD) {
		hits = append(hits, ".test 测试邮箱")
	}
	root := domainx.RegistrableDomain(platformHost)
	if root == "" {
		root = domainx.NormalizeOriginHostname(platformHost)
		if root != "" {
			root = domainx.RegistrableDomain(root)
		}
	}
	if root != "linketic.com" && linketicContact.MatchString(renderedMD) {
		hits = append(hits, "默认占位邮箱（@linketic.com）")
	}
	for _, m := range legalDraftMarkers {
		if strings.Contains(renderedMD, m.token) {
			hits = append(hits, m.label)
		}
	}
	if len(hits) > 0 {
		return fmt.Errorf("正式发布被拦截：正文仍包含未清理项（%s），请完善法律主体参数并清除草稿标记后重试。", strings.Join(hits, "、"))
	}
	return nil
}

// LoadDefaultLegalTemplate 从指定目录读取官方默认法律文档 Markdown 模板。
func LoadDefaultLegalTemplate(legalDir, slug string) (string, error) {
	cleanSlug := strings.TrimSpace(slug)
	if !IsValidLegalSlug(cleanSlug) {
		return "", errors.New("未知的法律文档标识")
	}
	raw, err := os.ReadFile(filepath.Join(legalDir, cleanSlug+".md"))
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// LoadDefaultLegalTemplate 读取当前服务配置的官方默认法律文档 Markdown 模板。
func (s *Service) LoadDefaultLegalTemplate(slug string) (string, error) {
	return LoadDefaultLegalTemplate(s.LegalDir, slug)
}

// SuggestNextLegalVersion 根据当前版本号推荐下一个标准次版本号（如 v1.0 -> v1.1）。
func SuggestNextLegalVersion(currentVer string) string {
	v := strings.TrimSpace(currentVer)
	m := legalVersionRe.FindStringSubmatch(v)
	if len(m) != 3 {
		return "v1.1"
	}
	major, err1 := strconv.Atoi(m[1])
	minor, err2 := strconv.Atoi(m[2])
	if err1 != nil || err2 != nil {
		return "v1.1"
	}
	return fmt.Sprintf("v%d.%d", major, minor+1)
}
