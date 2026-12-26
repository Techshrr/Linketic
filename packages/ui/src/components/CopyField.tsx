import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./Button";
import { cn } from "../utils/cn";

export interface CopyFieldProps {
  /** 要复制的完整文本（不在控件内截断真值） */
  value: string;
  label?: string;
  copyLabel?: string;
  copiedLabel?: string;
  /** 可选：禁用复制按钮（如审核中不可作为公开地址复制） */
  disabled?: boolean;
  /** 禁用或附加提示文本 */
  helperText?: string;
  className?: string;
  onCopySuccess?: (value: string) => void;
  onCopyFailure?: (value: string) => void;
}

type CopyState = "idle" | "copied" | "failed";

async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到传统选中复制方案
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

export function CopyField({
  value,
  label,
  copyLabel = "复制",
  copiedLabel = "已复制",
  disabled = false,
  helperText,
  className,
  onCopySuccess,
  onCopyFailure,
}: CopyFieldProps) {
  const inputId = useId();
  const feedbackId = `${inputId}-feedback`;
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    setState("idle");
  }, [value]);

  const handleCopy = async () => {
    if (disabled || !value) return;
    if (timerRef.current) clearTimeout(timerRef.current);

    const ok = await writeClipboard(value);
    if (ok) {
      setState("copied");
      onCopySuccess?.(value);
      timerRef.current = setTimeout(() => {
        setState("idle");
      }, 2200);
    } else {
      setState("failed");
      // 复制失败时自动选中全文，便于用户手动 Ctrl+C / ⌘C
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.select();
        el.setSelectionRange(0, value.length);
      }
      onCopyFailure?.(value);
    }
  };

  const feedbackMessage =
    state === "copied"
      ? "已复制到剪贴板。"
      : state === "failed"
        ? "无法自动复制，已为您选中文本，请按 Ctrl+C（Mac 按 ⌘C）手动复制。"
        : helperText;

  return (
    <div className={cn("lk-copy-field", className)}>
      {label ? (
        <label className="lk-field-label" htmlFor={inputId}>
          {label}
        </label>
      ) : null}

      <div className="lk-copy-row">
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          readOnly
          value={value}
          data-state={state}
          className="lk-copy-input"
          aria-describedby={feedbackMessage ? feedbackId : undefined}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          variant="secondary"
          className="lk-copy-btn"
          data-copied={state === "copied" ? "true" : undefined}
          leadingIcon={state === "copied" ? "copied" : "copy"}
          disabled={disabled || !value}
          onClick={handleCopy}
          aria-label={label ? `${state === "copied" ? copiedLabel : copyLabel}${label}` : undefined}
        >
          {state === "copied" ? copiedLabel : copyLabel}
        </Button>
      </div>

      <p
        id={feedbackId}
        className="lk-copy-feedback"
        data-state={state}
        role="status"
        aria-live="polite"
      >
        {feedbackMessage ?? ""}
      </p>
    </div>
  );
}
