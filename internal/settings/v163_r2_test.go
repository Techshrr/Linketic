package settings

import "testing"

func TestSVGSanitizeHardened(t *testing.T) {
	evils := []string{
		// 4 层实体编码（超过原先 3 轮）
		`<svg xmlns="http://www.w3.org/2000/svg">&amp;amp;amp;lt;script&amp;amp;amp;gt;alert(1)&amp;amp;amp;lt;/script&amp;amp;amp;gt;</svg>`,
		// CSS 十六进制转义 url()
		`<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:\75 rl(https://evil.example/x.png)}</style></svg>`,
		// CDATA 包裹 script
		`<svg xmlns="http://www.w3.org/2000/svg"><![CDATA[<script>alert(1)</script>]]></svg>`,
		// CSS 注释拆分 @import
		`<svg xmlns="http://www.w3.org/2000/svg"><style>@/*a*/import "https://evil.example/a.css";</style></svg>`,
	}
	for i, raw := range evils {
		if _, err := SanitizeAndValidateSVG([]byte(raw)); err == nil {
			t.Errorf("恶意 SVG 用例 #%d 未被拦截: %s", i, raw)
		}
	}
}
