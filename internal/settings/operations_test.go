package settings

import (
	"strings"
	"testing"
)

func TestOperationsDefaultsAndLegacyJSONCompat(t *testing.T) {
	svc := &Service{}
	defaults := svc.defaultOperations()
	if !defaults.TicketsAutoCloseEnabled || !defaults.TicketsReminderEnabled || !defaults.TicketsNotifyAutoClosed {
		t.Fatalf("默认开关应全部为 true: %+v", defaults)
	}
	if defaults.TicketsAutoCloseDays != 7 || defaults.TicketsReminderHours != 48 {
		t.Fatalf("默认天数/提醒小时不符: days=%d hours=%d", defaults.TicketsAutoCloseDays, defaults.TicketsReminderHours)
	}

	// 1. 旧 JSON 缺失新增 3 个 bool 字段与 reminder_hours，且 auto_close_days=7 -> 保留 true 与 48h
	legacy7 := decodeOperationsJSON([]byte(`{"tickets_enabled":true,"tickets_auto_close_days":7}`), defaults)
	if !legacy7.TicketsAutoCloseEnabled || !legacy7.TicketsReminderEnabled || !legacy7.TicketsNotifyAutoClosed {
		t.Fatalf("旧 JSON 缺 bool 字段不应回落为 false: %+v", legacy7)
	}
	if legacy7.TicketsReminderHours != 48 {
		t.Fatalf("旧 JSON 7 天应回退 48 小时，实际 %d", legacy7.TicketsReminderHours)
	}

	// 2. 旧 JSON 缺失 reminder_hours 且 auto_close_days=1 -> 自动回退 12h
	legacy1 := decodeOperationsJSON([]byte(`{"tickets_enabled":true,"tickets_auto_close_days":1}`), defaults)
	if legacy1.TicketsReminderHours != 12 {
		t.Fatalf("旧 JSON 1 天应回退 12 小时，实际 %d", legacy1.TicketsReminderHours)
	}
	if err := ValidateOperations(legacy1); err != nil {
		t.Fatalf("旧 JSON 1 天回退 12 小时应通过校验，实际 %v", err)
	}

	// 3. 显式设为 false 的新 JSON 不得被覆盖为 true
	explicitFalse := decodeOperationsJSON([]byte(`{
		"tickets_auto_close_enabled": false,
		"tickets_reminder_enabled": false,
		"tickets_notify_auto_closed": false,
		"tickets_auto_close_days": 10,
		"tickets_reminder_hours": 24
	}`), defaults)
	if explicitFalse.TicketsAutoCloseEnabled || explicitFalse.TicketsReminderEnabled || explicitFalse.TicketsNotifyAutoClosed {
		t.Fatalf("显式 false 必须保持 false: %+v", explicitFalse)
	}
	if explicitFalse.TicketsReminderHours != 24 {
		t.Fatalf("显式 24 小时应保持 24，实际 %d", explicitFalse.TicketsReminderHours)
	}
}

func TestValidateOperationsBoundaries(t *testing.T) {
	base := func() OperationsValue {
		return (&Service{}).defaultOperations()
	}

	// 正常通过
	if err := ValidateOperations(base()); err != nil {
		t.Fatalf("默认配置应通过校验: %v", err)
	}

	// 提醒小时 >= 自动关闭天数*24（相等与大于均拦截）
	eq := base()
	eq.TicketsAutoCloseDays = 2
	eq.TicketsReminderHours = 48
	if err := ValidateOperations(eq); err == nil || !strings.Contains(err.Error(), "必须小于") {
		t.Fatalf("reminderHours == autoCloseDays*24 必须被拦截，实际 %v", err)
	}

	gt := base()
	gt.TicketsAutoCloseDays = 1
	gt.TicketsReminderHours = 36
	if err := ValidateOperations(gt); err == nil || !strings.Contains(err.Error(), "必须小于") {
		t.Fatalf("reminderHours > autoCloseDays*24 必须被拦截，实际 %v", err)
	}

	// 关闭自动关单后，提醒小时无需受限于 autoCloseDays*24，但仍在 1–720
	onlyRemind := base()
	onlyRemind.TicketsAutoCloseEnabled = false
	onlyRemind.TicketsAutoCloseDays = 1
	onlyRemind.TicketsReminderHours = 720
	if err := ValidateOperations(onlyRemind); err != nil {
		t.Fatalf("关闭自动关单时 720h 提醒应通过校验，实际 %v", err)
	}

	// 提醒小时越界拦截
	tooLow := base()
	tooLow.TicketsReminderHours = 0
	if err := ValidateOperations(tooLow); err == nil || !strings.Contains(err.Error(), "1–720") {
		t.Fatalf("reminderHours=0 必须被拦截，实际 %v", err)
	}
	tooHigh := base()
	tooHigh.TicketsReminderHours = 721
	if err := ValidateOperations(tooHigh); err == nil || !strings.Contains(err.Error(), "1–720") {
		t.Fatalf("reminderHours=721 必须被拦截，实际 %v", err)
	}

	// 关闭提醒后允许 reminderHours >= autoCloseDays*24
	onlyClose := base()
	onlyClose.TicketsReminderEnabled = false
	onlyClose.TicketsAutoCloseDays = 1
	onlyClose.TicketsReminderHours = 48
	if err := ValidateOperations(onlyClose); err != nil {
		t.Fatalf("关闭提醒后不应拦截 reminderHours >= autoCloseDays*24，实际 %v", err)
	}

	// 自动关闭天数越界
	badDays := base()
	badDays.TicketsAutoCloseDays = 91
	if err := ValidateOperations(badDays); err == nil {
		t.Fatalf("autoCloseDays=91 必须被拦截")
	}
}
