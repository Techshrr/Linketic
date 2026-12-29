import { Check, Circle } from "lucide-react";
import { cn } from "../utils/cn";

export interface PasswordRuleCheck {
  key: string;
  label: string;
  passed: boolean;
}

export interface PasswordStrengthResult {
  valid: boolean;
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  tone: "neutral" | "danger" | "warn" | "ok";
  missing: string[];
  reason: string;
  checks: PasswordRuleCheck[];
}

const COMMON_WEAK_PASSWORDS = new Set<string>([
  "p@ssw0rd",
  "p@ssword1",
  "admin@123",
  "admin@1234",
  "abc12345!",
  "qwerty1!",
  "qwerty@1",
  "qwerty123!",
  "aa123456!",
  "test@1234",
  "linketic@1",
  "pass@1234",
  "password1!",
  "1qaz@wsx",
  "zxcv@123",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty123",
  "password",
  "admin123",
]);

function clampMinLength(minLength: number): number {
  if (!Number.isFinite(minLength)) return 8;
  return Math.max(8, Math.min(32, Math.floor(minLength)));
}

function hasRepeatedRun(value: string, runLength = 4): boolean {
  let count = 1;
  let prev = "";
  for (const ch of value) {
    if (ch === prev) {
      count += 1;
      if (count >= runLength) return true;
    } else {
      prev = ch;
      count = 1;
    }
  }
  return false;
}

/** 与后端 ValidatePolicyWithMin 完全一致的强密码实时评估函数 */
export function evaluatePasswordStrength(
  password: string,
  minLength = 8,
  emailHint?: string,
): PasswordStrengthResult {
  const min = clampMinLength(minLength);
  const chars = Array.from(password);
  const lenOk = chars.length >= min && chars.length <= 128;
  const tooLong = chars.length > 128;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasDigit = /[0-9]/.test(password);
  const hasSymbol = /[^A-Za-z0-9\s]/.test(password);

  const checks: PasswordRuleCheck[] = [
    { key: "length", label: `${min}位以上`, passed: lenOk },
    { key: "upper", label: "大写", passed: hasUpper },
    { key: "lower", label: "小写", passed: hasLower },
    { key: "digit", label: "数字", passed: hasDigit },
    { key: "symbol", label: "符号", passed: hasSymbol },
  ];

  if (password.length === 0) {
    return {
      valid: false,
      score: 0,
      label: "未填写",
      tone: "neutral",
      missing: [`${min} 位以上`, "大写字母", "小写字母", "数字", "特殊符号"],
      reason: "",
      checks,
    };
  }

  const missing: string[] = [];
  if (tooLong) {
    missing.push("不超过 128 位");
  } else if (chars.length < min) {
    missing.push(`至少 ${min} 位`);
  }
  if (!hasUpper) missing.push("大写字母");
  if (!hasLower) missing.push("小写字母");
  if (!hasDigit) missing.push("数字");
  if (!hasSymbol) missing.push("特殊符号");

  const lower = password.toLowerCase();
  const isWeakCommon = COMMON_WEAK_PASSWORDS.has(lower);
  const isRepeated = hasRepeatedRun(password, 4);

  const emailLocal = (emailHint ?? "").trim().toLowerCase().split("@")[0] ?? "";
  const containsEmail = emailLocal.length >= 4 && lower.includes(emailLocal);

  let reason = "";
  if (isWeakCommon) {
    reason = "该密码属于常见弱口令，请更换更随机的组合";
  } else if (isRepeated) {
    reason = "密码不可包含连续 4 个及以上相同字符";
  } else if (containsEmail) {
    reason = "密码不可包含您的邮箱用户名片段";
  } else if (missing.length > 0) {
    reason = `需至少 ${min} 位且同时包含 ${missing.filter((m) => !m.startsWith("至少")).join("、") || "4 类字符"}`;
    if (tooLong) {
      reason = "密码长度不能超过 128 位";
    } else if (chars.length < min && missing.length === 1) {
      reason = `密码长度需至少 ${min} 位`;
    }
  }

  const valid =
    lenOk &&
    hasUpper &&
    hasLower &&
    hasDigit &&
    hasSymbol &&
    !isWeakCommon &&
    !isRepeated &&
    !containsEmail;

  const passedTypes = [hasUpper, hasLower, hasDigit, hasSymbol].filter(Boolean).length;

  let score: 0 | 1 | 2 | 3 | 4 = 1;
  let label = "弱";
  let tone: "neutral" | "danger" | "warn" | "ok" = "danger";

  if (valid && chars.length >= Math.max(10, min + 2)) {
    score = 4;
    label = "强";
    tone = "ok";
  } else if (valid) {
    score = 3;
    label = "良好";
    tone = "ok";
  } else if (!isWeakCommon && !isRepeated && !containsEmail && passedTypes >= 3 && chars.length >= min) {
    score = 2;
    label = "一般";
    tone = "warn";
  } else {
    score = 1;
    label = "较弱";
    tone = "danger";
  }

  return {
    valid,
    score,
    label,
    tone,
    missing,
    reason,
    checks,
  };
}

export interface PasswordStrengthMeterProps {
  password: string;
  minLength?: number;
  emailHint?: string;
  invalid?: boolean;
  hideReason?: boolean;
  /** 空输入时是否仍展示空置强度条（默认 false：输入首字符后再展开，保持首屏紧凑） */
  showWhenEmpty?: boolean;
  className?: string;
}

export function PasswordStrengthMeter({
  password,
  minLength = 8,
  emailHint,
  invalid = false,
  hideReason = false,
  showWhenEmpty = false,
  className,
}: PasswordStrengthMeterProps) {
  if (!showWhenEmpty && password.length === 0 && !invalid) {
    return null;
  }

  const result = evaluatePasswordStrength(password, minLength, emailHint);
  const showWarningReason =
    !hideReason &&
    !invalid &&
    password.length > 0 &&
    !result.valid &&
    (result.reason.includes("弱口令") ||
      result.reason.includes("连续 4 个") ||
      result.reason.includes("邮箱"));

  return (
    <div
      className={cn("lk-pw-meter", invalid && "is-invalid", className)}
      data-tone={result.tone}
      aria-live="polite"
    >
      <div className="lk-pw-meter-head">
        <div className="lk-pw-bars" aria-hidden="true">
          {[1, 2, 3, 4].map((step) => (
            <span
              key={step}
              className="lk-pw-bar"
              data-filled={result.score >= step ? "true" : "false"}
            />
          ))}
        </div>
        <span className="lk-pw-label" data-tone={result.tone}>
          {result.label}
        </span>
      </div>

      <div className="lk-pw-checks">
        {result.checks.map((item) => (
          <span
            key={item.key}
            className="lk-pw-check"
            data-passed={item.passed ? "true" : "false"}
          >
            {item.passed ? (
              <Check size={12} strokeWidth={2.4} className="lk-pw-check-icon" aria-hidden="true" />
            ) : (
              <Circle size={11} strokeWidth={1.8} className="lk-pw-check-icon" aria-hidden="true" />
            )}
            <span>{item.label}</span>
          </span>
        ))}
      </div>

      {showWarningReason ? (
        <p className="lk-pw-warning" role="status">
          {result.reason}
        </p>
      ) : null}
    </div>
  );
}
