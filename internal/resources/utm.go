package resources

import (
	"net/url"
	"strings"
)

// MergeUTM 将显式保存的非空 UTM 字段合并至目标 URL：
//   - 不重编码已有非替换查询参数，保留原有顺序与编码形式；
//   - 仅移除目标 URL 中同名及百分号编码同名的 UTM 键；
//   - 绝不透传访客来访 query；
//   - 保留原始 #fragment；
//   - 避免尾部空 ?、前导 &、连续 && 或尾随 &。
func MergeUTM(target string, fields *UTMFields) string {
	if fields == nil || target == "" {
		return target
	}
	values := url.Values{}
	for key, val := range map[string]*string{
		"utm_source":   fields.Source,
		"utm_medium":   fields.Medium,
		"utm_campaign": fields.Campaign,
		"utm_term":     fields.Term,
		"utm_content":  fields.Content,
	} {
		if val != nil && strings.TrimSpace(*val) != "" {
			values.Set(key, strings.TrimSpace(*val))
		}
	}
	if len(values) == 0 {
		return target
	}
	before, fragment, hasFragment := strings.Cut(target, "#")
	base, raw, _ := strings.Cut(before, "?")
	var keep []string
	if raw != "" {
		for _, pair := range strings.Split(raw, "&") {
			if pair == "" {
				continue
			}
			k, _, _ := strings.Cut(pair, "=")
			decoded, err := url.QueryUnescape(k)
			if err == nil && values.Has(decoded) {
				continue
			}
			keep = append(keep, pair)
		}
	}
	keep = append(keep, values.Encode())
	result := base + "?" + strings.Join(keep, "&")
	if hasFragment {
		result += "#" + fragment
	}
	return result
}
