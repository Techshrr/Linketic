package resources

import "testing"

func TestParseAndValidateCSVAndFormulaEscape(t *testing.T) {
	// 带 UTF-8 BOM
	csvData := append([]byte{0xEF, 0xBB, 0xBF}, []byte(
		"target_url,title,slug,tags,expires_at\n"+
			"https://example.com/ok,好链接,good-1,a|b,2027-01-01T00:00:00Z\n"+
			"javascript:alert(1),坏协议,,a,\n"+
			"https://example.com/2,保留词,admin,,\n",
	)...)

	valid, errs, err := ParseAndValidateCSV(csvData, "00000000-0000-4000-8000-000000000101", []string{"s.gojet.test"})
	if err != nil {
		t.Fatalf("解析 CSV 失败: %v", err)
	}
	if len(valid) != 1 || valid[0].Slug != "good-1" || len(valid[0].Tags) != 2 {
		t.Fatalf("合法行不符: %+v", valid)
	}
	if len(errs) != 2 || errs[0].Row != 3 || errs[1].Row != 4 {
		t.Fatalf("错误行号不符: %+v", errs)
	}
	if EscapeCSVFormula("=SUM(A1)") != "'=SUM(A1)" || EscapeCSVFormula("safe") != "safe" {
		t.Fatal("CSV 公式注入转义失败")
	}
}
