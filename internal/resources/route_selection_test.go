package resources

import "testing"

func TestRouteSelectionPrecedence(t *testing.T) {
	const base = "https://example.org"
	ios, android, desk := base+"/ios", base+"/android", base+"/desktop"
	r := RoutingRulesPayload{MobileDeepLinks: &RoutingDevices{IOS: &ios, Android: &android, Desktop: &desk}, GeoTargets: []RoutingGeo{
		{Countries: []string{"JP"}, Regions: []string{"13"}, URL: base + "/tokyo"}, {Countries: []string{"JP"}, URL: base + "/jp"},
	}, ABTesting: &RoutingABTesting{Enabled: true, Variants: []RoutingVariant{{Key: "a", Weight: 30, URL: base + "/a"}, {Key: "b", Weight: 70, URL: base + "/b"}}}}
	for _, c := range []struct {
		device, country, region, want, kind string
		idx                                 int
	}{
		{"ios", "JP", "13", ios, "device", -1}, {"Android", "JP", "13", android, "device", -1}, {"desktop", "JP", "", desk, "device", -1},
		{"tablet", "jp", "13", base + "/tokyo", "geo", 0}, {"", "JP", "", base + "/jp", "geo", 1}, {"", "JP", "14", base + "/jp", "geo", 1},
	} {
		got, e := SelectReviewedRoute(base, r, RouteContext{Device: c.device, Country: c.country, Region: c.region})
		if e != nil || got.Target != c.want || got.Kind != c.kind || got.GeoIndex != c.idx {
			t.Fatalf("%+v: %+v %v", c, got, e)
		}
	}
	for i := -1; i <= 100; i++ {
		got, e := SelectReviewedRoute(base, r, RouteContext{Bucket: &i})
		if i < 0 || i >= 100 {
			if e == nil {
				t.Fatal(i)
			}
			continue
		}
		k := "a"
		if i >= 30 {
			k = "b"
		}
		if e != nil || got.Variant != k || got.Kind != "ab" || got.Target != base+"/"+k {
			t.Fatal(i, got, e)
		}
	}
	if _, e := SelectReviewedRoute(base, r, RouteContext{}); e == nil {
		t.Fatal("缺少分流桶时不得默认归入 A")
	}
	r.ABTesting.Enabled = false
	if got, e := SelectReviewedRoute(base, r, RouteContext{}); e != nil || got.Target != base || got.Kind != "default" {
		t.Fatal(got, e)
	}
}
