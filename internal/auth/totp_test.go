package auth

import (
	"testing"
	"time"
)

func TestTOTPAndReplayProtection(t *testing.T) {
	secret, err := GenerateTOTPSecret()
	if err != nil || secret == "" {
		t.Fatalf("生成 TOTP 密钥失败: %v", err)
	}
	now := time.Unix(1700000100, 0).UTC()
	curStep := now.Unix() / 30
	code, err := ComputeTOTP(secret, curStep)
	if err != nil || len(code) != 6 {
		t.Fatalf("计算 TOTP 失败: %q err=%v", code, err)
	}

	step, ok := VerifyTOTP(secret, code, nil, now)
	if !ok || step != curStep {
		t.Fatalf("首次验证应成功: step=%d ok=%v", step, ok)
	}
	// 同一步重放必须被拒绝
	if _, ok := VerifyTOTP(secret, code, &step, now); ok {
		t.Fatal("相同时间步动态口令不应允许重放")
	}
	// 下一步新口令应通过
	nextNow := now.Add(30 * time.Second)
	nextCode, _ := ComputeTOTP(secret, curStep+1)
	if step2, ok := VerifyTOTP(secret, nextCode, &step, nextNow); !ok || step2 != curStep+1 {
		t.Fatalf("下一步口令验证失败: step=%d ok=%v", step2, ok)
	}
	// 恢复码生成
	codes, err := GenerateRecoveryCodes(10)
	if err != nil || len(codes) != 10 {
		t.Fatalf("恢复码数量错误: %d err=%v", len(codes), err)
	}
}
