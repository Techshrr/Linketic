package analytics

import (
	"net/http/httptest"
	"testing"
)

func TestResolveGeoFromRequestPriorityAndFallback(t *testing.T) {
	// 1. 受信反代下 CF 头优先且中国省份归一化为中文
	r1 := httptest.NewRequest("GET", "http://go.test/abc", nil)
	r1.RemoteAddr = "127.0.0.1:40000"
	r1.Header.Set("CF-IPCountry", "CN")
	r1.Header.Set("CF-Region", "Guangdong")
	r1.Header.Set("CF-IPCity", "Shenzhen")
	g1 := ResolveGeoFromRequest(r1, "8.8.8.8")
	if g1.Country != "CN" || g1.Region != "广东" || g1.City != "Shenzhen" {
		t.Fatalf("CF 头解析异常: %+v", g1)
	}

	// 1b. 非受信公网直连请求必须忽略客户端伪造 Geo 头
	rPub := httptest.NewRequest("GET", "http://go.test/abc", nil)
	rPub.RemoteAddr = "198.51.100.7:12345"
	rPub.Header.Set("CF-IPCountry", "JP")
	gPub := ResolveGeoFromRequest(rPub, "114.80.10.20")
	if gPub.Country != "CN" || gPub.Region != "上海" {
		t.Fatalf("公网直连应忽略伪造 Geo 头并回落 IP CIDR: %+v", gPub)
	}

	// 2. 受信反代下 X-Vercel-IP-* 与 X-Geo-* 兼容
	r2 := httptest.NewRequest("GET", "http://go.test/abc", nil)
	r2.RemoteAddr = "10.0.0.2:40000"
	r2.Header.Set("X-Vercel-IP-Country", "JP")
	r2.Header.Set("X-Vercel-IP-City", "Tokyo")
	g2 := ResolveGeoFromRequest(r2, "127.0.0.1")
	if g2.Country != "JP" || g2.City != "Tokyo" {
		t.Fatalf("Vercel Geo 头解析异常: %+v", g2)
	}

	// 3. 无头内网标 LOCAL
	r3 := httptest.NewRequest("GET", "http://go.test/abc", nil)
	g3 := ResolveGeoFromRequest(r3, "127.0.0.1")
	if g3.Country != "LOCAL" {
		t.Fatalf("内网 IP 应标 LOCAL, 实际=%+v", g3)
	}

	// 4. 无头公网 IPv4 走内置 CIDR 兜底，零外网调用
	g4 := ResolveGeoFromRequest(r3, "114.80.10.20")
	if g4.Country != "CN" || g4.Region != "上海" {
		t.Fatalf("上海电信 CIDR 兜底异常: %+v", g4)
	}
	g5 := ResolveGeoFromRequest(r3, "8.8.8.8")
	if g5.Country != "US" {
		t.Fatalf("美国 DNS CIDR 兜底异常: %+v", g5)
	}
}

func TestLookupCountryLocationKnown(t *testing.T) {
	// N07：UNKNOWN、空代码与未收录代码必须标记 location_known=false，已知国家标记 true
	cases := []struct {
		code      string
		wantCode  string
		wantKnown bool
	}{
		{"", "UNKNOWN", false},
		{"UNKNOWN", "UNKNOWN", false},
		{"unknown", "UNKNOWN", false},
		{"ZZ", "ZZ", false},
		{"CN", "CN", true},
		{"sg", "SG", true},
		{"LOCAL", "LOCAL", true},
	}
	for _, tc := range cases {
		got := LookupCountry(tc.code)
		if got.Code != tc.wantCode || got.LocationKnown != tc.wantKnown {
			t.Fatalf("LookupCountry(%q)=%+v, want code=%q location_known=%v", tc.code, got, tc.wantCode, tc.wantKnown)
		}
	}
}
