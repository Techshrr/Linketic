package analytics

import (
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync/atomic"
)

var geoTrustedProxyPrefixes atomic.Pointer[[]netip.Prefix]

// SetGeoTrustedProxyCIDRs 设置受信任代理 CIDR（未配置时仅信任本机回环/私网代理注入的 Geo 头）。
func SetGeoTrustedProxyCIDRs(csv string) {
	raw := strings.TrimSpace(csv)
	if raw == "" {
		geoTrustedProxyPrefixes.Store(nil)
		return
	}
	var out []netip.Prefix
	for _, part := range strings.Split(raw, ",") {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		if p, err := netip.ParsePrefix(tok); err == nil {
			out = append(out, p.Masked())
		} else if a, err := netip.ParseAddr(tok); err == nil {
			a = a.Unmap()
			if a.IsValid() && a.Zone() == "" {
				bits := 32
				if a.Is6() {
					bits = 128
				}
				out = append(out, netip.PrefixFrom(a, bits))
			}
		}
	}
	if len(out) == 0 {
		geoTrustedProxyPrefixes.Store(nil)
		return
	}
	geoTrustedProxyPrefixes.Store(&out)
}

func isTrustedGeoProxy(r *http.Request) bool {
	if r == nil {
		return false
	}
	raw := strings.TrimSpace(r.RemoteAddr)
	if raw == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(raw); err == nil && h != "" {
		raw = h
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil || addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsValid() {
		return false
	}
	if ptr := geoTrustedProxyPrefixes.Load(); ptr != nil && len(*ptr) > 0 {
		for _, p := range *ptr {
			if p.Contains(addr) {
				return true
			}
		}
		return false
	}
	return addr.IsLoopback() || addr.IsPrivate()
}

// GeoResult 表示严格脱敏后的粗粒度地理归属（提取后立即丢弃原始 IP，零外网调用）。
type GeoResult struct {
	Country string
	Region  string
	City    string
}

// CountryInfo 描述国家/地区的中文名与参考中心点经纬度（供前端地球仪打点）。
type CountryInfo struct {
	Code          string  `json:"code"`
	NameZH        string  `json:"name_zh"`
	Lat           float64 `json:"lat"`
	Lng           float64 `json:"lng"`
	LocationKnown bool    `json:"location_known"`
}

// ProvinceInfo 描述中国省级行政区的标准中文名与参考经纬度。
type ProvinceInfo struct {
	Code   string  `json:"code"`
	NameZH string  `json:"name_zh"`
	Lat    float64 `json:"lat"`
	Lng    float64 `json:"lng"`
}

// CountryDirectory 为轻量内置国家/地区中文名与中心坐标字典。
var CountryDirectory = map[string]CountryInfo{
	"CN":    {Code: "CN", NameZH: "中国", Lat: 35.8617, Lng: 104.1954},
	"HK":    {Code: "HK", NameZH: "中国香港", Lat: 22.3193, Lng: 114.1694},
	"MO":    {Code: "MO", NameZH: "中国澳门", Lat: 22.1987, Lng: 113.5439},
	"TW":    {Code: "TW", NameZH: "中国台湾", Lat: 23.6978, Lng: 120.9605},
	"US":    {Code: "US", NameZH: "美国", Lat: 37.0902, Lng: -95.7129},
	"JP":    {Code: "JP", NameZH: "日本", Lat: 36.2048, Lng: 138.2529},
	"SG":    {Code: "SG", NameZH: "新加坡", Lat: 1.3521, Lng: 103.8198},
	"KR":    {Code: "KR", NameZH: "韩国", Lat: 35.9078, Lng: 127.7669},
	"GB":    {Code: "GB", NameZH: "英国", Lat: 55.3781, Lng: -3.4360},
	"DE":    {Code: "DE", NameZH: "德国", Lat: 51.1657, Lng: 10.4515},
	"FR":    {Code: "FR", NameZH: "法国", Lat: 46.2276, Lng: 2.2137},
	"CA":    {Code: "CA", NameZH: "加拿大", Lat: 56.1304, Lng: -106.3468},
	"AU":    {Code: "AU", NameZH: "澳大利亚", Lat: -25.2744, Lng: 133.7751},
	"NL":    {Code: "NL", NameZH: "荷兰", Lat: 52.1326, Lng: 5.2913},
	"IN":    {Code: "IN", NameZH: "印度", Lat: 20.5937, Lng: 78.9629},
	"BR":    {Code: "BR", NameZH: "巴西", Lat: -14.2350, Lng: -51.9253},
	"RU":    {Code: "RU", NameZH: "俄罗斯", Lat: 61.5240, Lng: 105.3188},
	"MY":    {Code: "MY", NameZH: "马来西亚", Lat: 4.2105, Lng: 101.9758},
	"TH":    {Code: "TH", NameZH: "泰国", Lat: 15.8700, Lng: 100.9925},
	"VN":    {Code: "VN", NameZH: "越南", Lat: 14.0583, Lng: 108.2772},
	"ID":    {Code: "ID", NameZH: "印度尼西亚", Lat: -0.7893, Lng: 113.9213},
	"PH":    {Code: "PH", NameZH: "菲律宾", Lat: 12.8797, Lng: 121.7740},
	"IT":    {Code: "IT", NameZH: "意大利", Lat: 41.8719, Lng: 12.5674},
	"ES":    {Code: "ES", NameZH: "西班牙", Lat: 40.4637, Lng: -3.7492},
	"SE":    {Code: "SE", NameZH: "瑞典", Lat: 60.1282, Lng: 18.6435},
	"CH":    {Code: "CH", NameZH: "瑞士", Lat: 46.8182, Lng: 8.2275},
	"LOCAL": {Code: "LOCAL", NameZH: "本地/内网", Lat: 31.2304, Lng: 121.4737},
}

// CNProvinceDirectory 为中国主要省份中文名与中心坐标。
var CNProvinceDirectory = map[string]ProvinceInfo{
	"北京": {Code: "BJ", NameZH: "北京", Lat: 39.9042, Lng: 116.4074},
	"上海": {Code: "SH", NameZH: "上海", Lat: 31.2304, Lng: 121.4737},
	"广东": {Code: "GD", NameZH: "广东", Lat: 23.1291, Lng: 113.2644},
	"浙江": {Code: "ZJ", NameZH: "浙江", Lat: 30.2741, Lng: 120.1551},
	"江苏": {Code: "JS", NameZH: "江苏", Lat: 32.0603, Lng: 118.7969},
	"四川": {Code: "SC", NameZH: "四川", Lat: 30.5728, Lng: 104.0668},
	"湖北": {Code: "HB", NameZH: "湖北", Lat: 30.5928, Lng: 114.3055},
	"福建": {Code: "FJ", NameZH: "福建", Lat: 26.0745, Lng: 119.2965},
	"山东": {Code: "SD", NameZH: "山东", Lat: 36.6512, Lng: 117.1201},
	"陕西": {Code: "SN", NameZH: "陕西", Lat: 34.3416, Lng: 108.9398},
	"湖南": {Code: "HN", NameZH: "湖南", Lat: 28.2282, Lng: 112.9388},
	"河南": {Code: "HA", NameZH: "河南", Lat: 34.7466, Lng: 113.6253},
	"安徽": {Code: "AH", NameZH: "安徽", Lat: 31.8206, Lng: 117.2272},
	"重庆": {Code: "CQ", NameZH: "重庆", Lat: 29.4316, Lng: 106.9123},
	"天津": {Code: "TJ", NameZH: "天津", Lat: 39.3434, Lng: 117.3616},
	"辽宁": {Code: "LN", NameZH: "辽宁", Lat: 41.8057, Lng: 123.4315},
	"香港": {Code: "HK", NameZH: "香港", Lat: 22.3193, Lng: 114.1694},
	"台湾": {Code: "TW", NameZH: "台湾", Lat: 25.0330, Lng: 121.5654},
}

// LookupCountry 返回国家/地区中文名与参考坐标。
func LookupCountry(code string) CountryInfo {
	c := strings.ToUpper(strings.TrimSpace(code))
	if info, ok := CountryDirectory[c]; ok {
		info.LocationKnown = true
		return info
	}
	if c == "" || c == "UNKNOWN" {
		return CountryInfo{Code: "UNKNOWN", NameZH: "未知地区", Lat: 0, Lng: 0, LocationKnown: false}
	}
	return CountryInfo{Code: c, NameZH: c, Lat: 0, Lng: 0, LocationKnown: false}
}

// NormalizeCNProvince 将英文/拼音/简称省份名归一化为中文名（仅常见主要省）。
func NormalizeCNProvince(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.EqualFold(s, "unknown") {
		return ""
	}
	lower := strings.ToLower(s)
	aliases := map[string]string{
		"beijing": "北京", "bj": "北京", "北京市": "北京",
		"shanghai": "上海", "sh": "上海", "上海市": "上海",
		"guangdong": "广东", "gd": "广东", "广东省": "广东",
		"zhejiang": "浙江", "zj": "浙江", "浙江省": "浙江",
		"jiangsu": "江苏", "js": "江苏", "江苏省": "江苏",
		"sichuan": "四川", "sc": "四川", "四川省": "四川",
		"hubei": "湖北", "hb": "湖北", "湖北省": "湖北",
		"fujian": "福建", "fj": "福建", "福建省": "福建",
		"shandong": "山东", "sd": "山东", "山东省": "山东",
		"shaanxi": "陕西", "sn": "陕西", "陕西省": "陕西",
		"hunan": "湖南", "hn": "湖南", "湖南省": "湖南",
		"henan": "河南", "ha": "河南", "河南省": "河南",
		"anhui": "安徽", "ah": "安徽", "安徽省": "安徽",
		"chongqing": "重庆", "cq": "重庆", "重庆市": "重庆",
		"tianjin": "天津", "tj": "天津", "天津市": "天津",
		"liaoning": "辽宁", "ln": "辽宁", "辽宁省": "辽宁",
		"hong kong": "香港", "hk": "香港",
		"taiwan": "台湾", "tw": "台湾",
	}
	if mapped, ok := aliases[lower]; ok {
		return mapped
	}
	if _, ok := CNProvinceDirectory[s]; ok {
		return s
	}
	return s
}

type cidrGeoEntry struct {
	net     *net.IPNet
	country string
	region  string
	city    string
}

var builtinCIDRGeo = buildBuiltinCIDRGeo()

func buildBuiltinCIDRGeo() []cidrGeoEntry {
	specs := []struct {
		cidr, country, region, city string
	}{
		// 中国主要运营商与云骨干网代表段（零外网轻量兜底）
		{"1.0.1.0/24", "CN", "福建", "福州"},
		{"1.0.2.0/23", "CN", "福建", "福州"},
		{"1.0.8.0/21", "CN", "广东", "广州"},
		{"1.0.32.0/19", "CN", "广东", "广州"},
		{"14.0.0.0/12", "CN", "广东", "广州"},
		{"27.0.0.0/12", "CN", "上海", "上海"},
		{"36.0.0.0/11", "CN", "北京", "北京"},
		{"39.128.0.0/10", "CN", "北京", "北京"},
		{"42.80.0.0/12", "CN", "辽宁", "沈阳"},
		{"42.192.0.0/12", "CN", "上海", "上海"},
		{"47.92.0.0/14", "CN", "浙江", "杭州"},
		{"47.100.0.0/14", "CN", "上海", "上海"},
		{"49.64.0.0/11", "CN", "江苏", "南京"},
		{"58.16.0.0/13", "CN", "江苏", "南京"},
		{"58.24.0.0/14", "CN", "上海", "上海"},
		{"58.48.0.0/13", "CN", "湖北", "武汉"},
		{"58.60.0.0/14", "CN", "广东", "深圳"},
		{"59.32.0.0/11", "CN", "广东", "广州"},
		{"60.160.0.0/11", "CN", "浙江", "杭州"},
		{"61.128.0.0/10", "CN", "北京", "北京"},
		{"101.80.0.0/12", "CN", "上海", "上海"},
		{"106.0.0.0/10", "CN", "北京", "北京"},
		{"110.80.0.0/12", "CN", "福建", "厦门"},
		{"111.0.0.0/10", "CN", "北京", "北京"},
		{"112.64.0.0/11", "CN", "上海", "上海"},
		{"113.64.0.0/10", "CN", "广东", "广州"},
		{"114.80.0.0/12", "CN", "上海", "上海"},
		{"114.216.0.0/13", "CN", "江苏", "南京"},
		{"115.192.0.0/11", "CN", "浙江", "杭州"},
		{"116.16.0.0/12", "CN", "广东", "广州"},
		{"117.128.0.0/10", "CN", "浙江", "杭州"},
		{"118.112.0.0/12", "CN", "四川", "成都"},
		{"119.120.0.0/12", "CN", "广东", "深圳"},
		{"120.224.0.0/12", "CN", "山东", "济南"},
		{"121.0.0.0/10", "CN", "广东", "广州"},
		{"122.96.0.0/12", "CN", "江苏", "南京"},
		{"123.112.0.0/12", "CN", "北京", "北京"},
		{"124.160.0.0/12", "CN", "浙江", "杭州"},
		{"125.64.0.0/11", "CN", "四川", "成都"},
		{"139.196.0.0/14", "CN", "上海", "上海"},
		{"140.205.0.0/16", "CN", "浙江", "杭州"},
		{"153.0.0.0/14", "CN", "广东", "深圳"},
		{"171.208.0.0/12", "CN", "四川", "成都"},
		{"175.0.0.0/12", "CN", "湖南", "长沙"},
		{"180.96.0.0/11", "CN", "江苏", "南京"},
		{"180.160.0.0/11", "CN", "上海", "上海"},
		{"182.128.0.0/11", "CN", "四川", "成都"},
		{"183.0.0.0/10", "CN", "广东", "广州"},
		{"202.96.0.0/12", "CN", "上海", "上海"},
		{"202.108.0.0/16", "CN", "北京", "北京"},
		{"211.136.0.0/13", "CN", "北京", "北京"},
		{"218.0.0.0/11", "CN", "浙江", "杭州"},
		{"218.104.0.0/13", "CN", "江苏", "南京"},
		{"219.128.0.0/11", "CN", "广东", "深圳"},
		{"220.160.0.0/11", "CN", "福建", "福州"},
		{"221.224.0.0/11", "CN", "江苏", "苏州"},
		{"222.64.0.0/11", "CN", "上海", "上海"},
		{"223.64.0.0/11", "CN", "江苏", "南京"},
		{"223.104.0.0/14", "CN", "北京", "北京"},
		// 中国香港 / 台湾 / 日本 / 新加坡 / 韩国 / 美国 / 欧洲代表段
		{"43.224.0.0/11", "HK", "香港", "香港"},
		{"103.24.0.0/14", "HK", "香港", "香港"},
		{"203.80.0.0/16", "HK", "香港", "香港"},
		{"1.160.0.0/11", "TW", "台湾", "台北"},
		{"114.32.0.0/11", "TW", "台湾", "台北"},
		{"118.160.0.0/11", "TW", "台湾", "台北"},
		{"1.0.16.0/20", "JP", "Tokyo", "东京"},
		{"106.128.0.0/10", "JP", "Tokyo", "东京"},
		{"126.0.0.0/8", "JP", "Tokyo", "东京"},
		{"133.0.0.0/8", "JP", "Tokyo", "东京"},
		{"150.249.0.0/16", "JP", "Tokyo", "东京"},
		{"43.134.0.0/15", "SG", "Singapore", "新加坡"},
		{"103.6.0.0/15", "SG", "Singapore", "新加坡"},
		{"128.199.0.0/16", "SG", "Singapore", "新加坡"},
		{"175.41.128.0/18", "SG", "Singapore", "新加坡"},
		{"1.208.0.0/12", "KR", "Seoul", "首尔"},
		{"112.144.0.0/12", "KR", "Seoul", "首尔"},
		{"121.128.0.0/10", "KR", "Seoul", "首尔"},
		{"1.1.1.0/24", "US", "California", "Los Angeles"},
		{"8.8.8.0/24", "US", "California", "Mountain View"},
		{"8.8.4.0/24", "US", "California", "Mountain View"},
		{"3.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"4.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"13.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"15.0.0.0/8", "US", "California", "San Jose"},
		{"18.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"20.0.0.0/8", "US", "Washington", "Seattle"},
		{"23.0.0.0/8", "US", "Massachusetts", "Cambridge"},
		{"34.0.0.0/8", "US", "Iowa", "Council Bluffs"},
		{"35.0.0.0/8", "US", "Oregon", "The Dalles"},
		{"40.0.0.0/8", "US", "Washington", "Redmond"},
		{"44.0.0.0/8", "US", "Oregon", "Boardman"},
		{"52.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"54.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"64.0.0.0/8", "US", "California", "San Jose"},
		{"66.0.0.0/8", "US", "California", "Los Angeles"},
		{"69.0.0.0/8", "US", "Texas", "Dallas"},
		{"72.0.0.0/8", "US", "New York", "New York"},
		{"98.0.0.0/8", "US", "Virginia", "Ashburn"},
		{"104.16.0.0/12", "US", "California", "San Francisco"},
		{"142.250.0.0/15", "US", "California", "Mountain View"},
		{"172.217.0.0/16", "US", "California", "Mountain View"},
		{"172.64.0.0/13", "US", "California", "San Francisco"},
		{"192.0.2.0/24", "US", "Test", "TestNet"},
		{"198.51.100.0/24", "JP", "Test", "TestNet"},
		{"203.0.113.0/24", "CN", "上海", "上海"},
		{"51.140.0.0/14", "GB", "England", "London"},
		{"81.128.0.0/10", "GB", "England", "London"},
		{"86.0.0.0/12", "GB", "England", "London"},
		{"46.101.0.0/16", "DE", "Hesse", "Frankfurt"},
		{"78.46.0.0/15", "DE", "Bavaria", "Nuremberg"},
		{"88.198.0.0/16", "DE", "Bavaria", "Nuremberg"},
		{"116.202.0.0/15", "DE", "Bavaria", "Nuremberg"},
		{"138.201.0.0/16", "DE", "Bavaria", "Nuremberg"},
		{"51.15.0.0/16", "FR", "Ile-de-France", "Paris"},
		{"90.0.0.0/9", "FR", "Ile-de-France", "Paris"},
		{"145.0.0.0/8", "NL", "North Holland", "Amsterdam"},
		{"99.224.0.0/11", "CA", "Ontario", "Toronto"},
		{"101.160.0.0/11", "AU", "NSW", "Sydney"},
		{"49.32.0.0/11", "IN", "Maharashtra", "Mumbai"},
		{"177.0.0.0/8", "BR", "Sao Paulo", "Sao Paulo"},
		{"77.88.0.0/18", "RU", "Moscow", "Moscow"},
	}
	out := make([]cidrGeoEntry, 0, len(specs))
	for _, sp := range specs {
		_, n, err := net.ParseCIDR(sp.cidr)
		if err != nil {
			continue
		}
		out = append(out, cidrGeoEntry{
			net:     n,
			country: sp.country,
			region:  sp.region,
			city:    sp.city,
		})
	}
	return out
}

// ResolveGeoFromRequest 按优先级从反向代理 Geo 头或轻量内存 IPv4 CIDR 表解析粗粒度地域。
// 可选环境变量 GEOIP_MMDB_PATH 若存在，仅做扩展点记录（当前零外部依赖保持纯内存零网络解析）。
// 原始 IP 在本函数返回后绝不保存或向外透出。
func ResolveGeoFromRequest(r *http.Request, clientIP string) GeoResult {
	// 1. 仅在受信任反向代理来源下采信 Cloudflare / Vercel / CloudFront / 通用反代注入的粗粒度地域头，防客户端直连伪造
	if isTrustedGeoProxy(r) {
		country := firstNonEmptySanitized(
			r.Header.Get("CF-IPCountry"),
			r.Header.Get("X-Vercel-IP-Country"),
			r.Header.Get("CloudFront-Viewer-Country"),
			r.Header.Get("X-Geo-Country"),
		)
		region := firstNonEmptySanitized(
			r.Header.Get("CF-Region"),
			r.Header.Get("X-Vercel-IP-Country-Region"),
			r.Header.Get("CloudFront-Viewer-Country-Region"),
			r.Header.Get("X-Geo-Region"),
		)
		city := firstNonEmptySanitized(
			r.Header.Get("CF-IPCity"),
			r.Header.Get("X-Vercel-IP-City"),
			r.Header.Get("CloudFront-Viewer-City"),
			r.Header.Get("X-Geo-City"),
		)

		if country != "" && !strings.EqualFold(country, "XX") && !strings.EqualFold(country, "T1") {
			code := strings.ToUpper(country)
			if len(code) > 8 {
				code = code[:8]
			}
			if code == "CN" {
				region = NormalizeCNProvince(region)
			}
			if region == "" {
				region = "unknown"
			}
			if city == "" {
				city = "unknown"
			}
			return GeoResult{Country: code, Region: region, City: city}
		}
	}

	// 2. 无代理 Geo 头时使用纯内存 IPv4 兜底（零外网调用）
	_ = os.Getenv("GEOIP_MMDB_PATH") // 预留可选 MMDB 路径扩展点
	return ResolveGeoFromIP(clientIP)
}

// ResolveGeoFromIP 根据 IP 字符串做纯内存粗粒度归属（内网/回环标 LOCAL，绝不落盘原始 IP）。
func ResolveGeoFromIP(ipStr string) GeoResult {
	ip := net.ParseIP(strings.TrimSpace(ipStr))
	if ip == nil {
		return GeoResult{Country: "UNKNOWN", Region: "unknown", City: "unknown"}
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
		return GeoResult{Country: "LOCAL", Region: "本地", City: "内网"}
	}
	ip4 := ip.To4()
	if ip4 == nil {
		return GeoResult{Country: "UNKNOWN", Region: "unknown", City: "unknown"}
	}
	for _, entry := range builtinCIDRGeo {
		if entry.net.Contains(ip4) {
			return GeoResult{
				Country: entry.country,
				Region:  nonEmptyStr(entry.region, "unknown"),
				City:    nonEmptyStr(entry.city, "unknown"),
			}
		}
	}
	return GeoResult{Country: "UNKNOWN", Region: "unknown", City: "unknown"}
}

func firstNonEmptySanitized(vals ...string) string {
	for _, v := range vals {
		s := sanitizeShortToken(v, 48)
		if s != "" {
			return s
		}
	}
	return ""
}

func nonEmptyStr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}
