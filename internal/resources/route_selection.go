package resources

import (
	"errors"
	"strings"
)

// RouteContext 来自已获准使用的设备和地域信号。Bucket 由调用方按策略生成，范围 0–99。
// nil 表示未分配，避免把所有未知访问静默归入第一个分支。
type RouteContext struct {
	Device, Country, Region string
	Bucket                  *int
}

// RouteSelection 只用于本次访问。上报时仅提取维度，不能记录完整目标。
type RouteSelection struct {
	Target, Kind, Variant string
	GeoIndex              int // -1 表示未命中地域规则
}

func validateWeights(vs []RoutingVariant) error {
	if len(vs) < 2 || len(vs) > 5 {
		return errors.New("ab_testing 开启时需配置 2–5 个变体")
	}
	seen := map[string]bool{}
	total := 0
	for _, v := range vs {
		k := strings.TrimSpace(v.Key)
		if k == "" || len([]rune(k)) > 16 || seen[k] {
			return errors.New("ab_testing 分支键需为 1–16 个字符且不可重复")
		}
		if v.Weight < 1 || v.Weight > 100 {
			return errors.New("ab_testing 单项权重需为 1–100 的整数")
		}
		seen[k] = true
		total += v.Weight
	}
	if total != 100 {
		return errors.New("ab_testing 各项权重之和必须为 100")
	}
	return nil
}

func matchesRouteCode(codes []string, value string) bool {
	value = strings.TrimSpace(value)
	if value == "" {
		return false
	}
	for _, s := range codes {
		if strings.EqualFold(strings.TrimSpace(s), value) {
			return true
		}
	}
	return false
}

// SelectReviewedRoute 供预览、普通和限次跳转共用。仅接收已验证、已审核且在权益内的快照。
// 此函数不鉴权、不访问网络、不写 Cookie、不计次；在命中后由调用方统一合并 UTM。
func SelectReviewedRoute(base string, r RoutingRulesPayload, c RouteContext) (RouteSelection, error) {
	if strings.TrimSpace(base) == "" {
		return RouteSelection{}, errors.New("默认目标为空")
	}
	if ab := r.ABTesting; ab != nil && ab.Enabled {
		if err := validateWeights(ab.Variants); err != nil {
			return RouteSelection{}, err
		}
	}
	if d := r.MobileDeepLinks; d != nil {
		var target *string
		switch strings.ToLower(strings.TrimSpace(c.Device)) {
		case "ios":
			target = d.IOS
		case "android":
			target = d.Android
		case "desktop":
			target = d.Desktop
		}
		if target != nil && strings.TrimSpace(*target) != "" {
			return RouteSelection{Target: *target, Kind: "device", GeoIndex: -1}, nil
		}
	}
	for i, g := range r.GeoTargets {
		if matchesRouteCode(g.Countries, c.Country) && (len(g.Regions) == 0 || matchesRouteCode(g.Regions, c.Region)) {
			if strings.TrimSpace(g.URL) == "" {
				return RouteSelection{}, errors.New("地域目标为空")
			}
			return RouteSelection{Target: g.URL, Kind: "geo", GeoIndex: i}, nil
		}
	}
	if ab := r.ABTesting; ab != nil && ab.Enabled {
		if c.Bucket == nil || *c.Bucket < 0 || *c.Bucket >= 100 {
			return RouteSelection{}, errors.New("分流桶缺失或超出范围")
		}
		upper := 0
		for _, v := range ab.Variants {
			upper += v.Weight
			if *c.Bucket < upper {
				if strings.TrimSpace(v.URL) == "" {
					return RouteSelection{}, errors.New("分支目标为空")
				}
				return RouteSelection{Target: v.URL, Kind: "ab", Variant: strings.TrimSpace(v.Key), GeoIndex: -1}, nil
			}
		}
	}
	return RouteSelection{Target: base, Kind: "default", GeoIndex: -1}, nil
}
