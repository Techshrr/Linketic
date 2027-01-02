package resources

import (
	"encoding/json"
	"testing"
)

func TestRouteWeightContract(t *testing.T) {
	for _, c := range []struct {
		name, other string
		a, b        int
		valid       bool
	}{
		{"total99", "b", 50, 49, false}, {"total101", "b", 50, 51, false}, {"duplicate", "a", 50, 50, false}, {"spaceDuplicate", " a ", 30, 70, false}, {"valid", "b", 30, 70, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			payload := RoutingRulesPayload{ABTesting: &RoutingABTesting{Enabled: true, Variants: []RoutingVariant{
				{Key: "a", Weight: c.a, URL: "https://example.org/a"}, {Key: c.other, Weight: c.b, URL: "https://example.org/b"},
			}}}
			raw, e := json.Marshal(payload)
			if e != nil {
				t.Fatal(e)
			}
			_, _, err := validateAndNormalizeRouting(raw, nil)
			if (err == nil) != c.valid {
				t.Fatalf("valid=%t, got err=%v", c.valid, err)
			}
		})
	}
}
