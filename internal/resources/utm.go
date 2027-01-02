package resources

import (
	"net/url"
	"strings"
)

// MergeUTM 将显式保存的非空 UTM 字段合并至目标 URL（兼容 v1.6.7 调用方，默认不透传访客 query）。
func MergeUTM(target string, fields *UTMFields) string {
	return MergeUTMAndPassthrough(target, fields, nil, nil)
}

// MergeUTMAndPassthrough 将显式保存的非空 UTM 字段合并至目标 URL，并仅对已审核白名单键执行访客查询补缺：
//   - 不重编码已有非替换查询参数，保留原有顺序与编码形式；
//   - 仅移除目标 URL 中同名及百分号编码同名的显式 UTM 键，显式 UTM 模板始终优先；
//   - 默认不透传访客 query；仅 passthroughKeys 白名单内的非敏感键允许补缺；
//   - 二次防御性拦截任何敏感键（token/password/secret/session/cookie/key/code/auth/sig/signature 等）；
//   - 重复键取首个非空值，空值与控制字符跳过，中文值安全编码；
//   - 保留原始 #fragment，避免尾部空 ?、前导 &、连续 && 或尾随 &。
func MergeUTMAndPassthrough(target string, fields *UTMFields, incoming url.Values, passthroughKeys []string) string {
	if target == "" {
		return target
	}
	explicitUTM := url.Values{}
	if fields != nil {
		for key, val := range map[string]*string{
			"utm_source":   fields.Source,
			"utm_medium":   fields.Medium,
			"utm_campaign": fields.Campaign,
			"utm_term":     fields.Term,
			"utm_content":  fields.Content,
		} {
			if val != nil && strings.TrimSpace(*val) != "" {
				explicitUTM.Set(key, strings.TrimSpace(*val))
			}
		}
	}

	if len(explicitUTM) == 0 && (len(incoming) == 0 || len(passthroughKeys) == 0) {
		return target
	}

	before, fragment, hasFragment := strings.Cut(target, "#")
	base, raw, _ := strings.Cut(before, "?")
	var keep []string
	existingKeys := make(map[string]bool)
	if raw != "" {
		for _, pair := range strings.Split(raw, "&") {
			if pair == "" {
				continue
			}
			k, v, _ := strings.Cut(pair, "=")
			decoded, err := url.QueryUnescape(k)
			if err == nil && explicitUTM.Has(decoded) {
				continue
			}
			keep = append(keep, pair)
			if err == nil && decoded != "" && strings.TrimSpace(v) != "" {
				existingKeys[strings.ToLower(decoded)] = true
			}
		}
	}

	if len(explicitUTM) > 0 {
		keep = append(keep, explicitUTM.Encode())
		for k := range explicitUTM {
			existingKeys[strings.ToLower(k)] = true
		}
	}

	if len(incoming) > 0 && len(passthroughKeys) > 0 {
		extra := url.Values{}
		for _, rawKey := range passthroughKeys {
			k := strings.TrimSpace(rawKey)
			if k == "" || !safeQueryKeyPattern.MatchString(k) || IsSensitiveQueryKey(k) {
				continue
			}
			lk := strings.ToLower(k)
			if existingKeys[lk] {
				continue
			}
			val := firstCleanQueryValue(incoming, k)
			if val == "" {
				continue
			}
			extra.Set(k, val)
			existingKeys[lk] = true
		}
		if len(extra) > 0 {
			keep = append(keep, extra.Encode())
		}
	}

	if len(keep) == 0 {
		if hasFragment {
			return base + "#" + fragment
		}
		return base
	}
	result := base + "?" + strings.Join(keep, "&")
	if hasFragment {
		result += "#" + fragment
	}
	return result
}

func firstCleanQueryValue(values url.Values, key string) string {
	// 优先精确匹配键名，兼容忽略大小写键名查不到时不透传
	rawVals, ok := values[key]
	if !ok {
		return ""
	}
	for _, raw := range rawVals {
		cleaned := stripControlChars(raw)
		cleaned = strings.TrimSpace(cleaned)
		if cleaned == "" {
			continue
		}
		// 限制单值长度避免超长 Location 注入
		runes := []rune(cleaned)
		if len(runes) > 128 {
			cleaned = string(runes[:128])
		}
		return cleaned
	}
	return ""
}

func stripControlChars(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}
