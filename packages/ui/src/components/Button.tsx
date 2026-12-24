import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "../icons";
import { cn } from "../utils/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 异步提交中状态：禁用重复点击并播报 loadingLabel */
  pending?: boolean;
  /** 提交中文案（默认「处理中…」） */
  loadingLabel?: string;
  leadingIcon?: IconName;
  trailingIcon?: IconName;
  fullWidth?: boolean;
  children: ReactNode;
}

export function Button({
  variant = "primary",
  size = "md",
  pending = false,
  loadingLabel = "处理中…",
  leadingIcon,
  trailingIcon,
  fullWidth = false,
  disabled = false,
  type = "button",
  className,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || pending;

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={pending ? true : undefined}
      aria-disabled={isDisabled ? true : undefined}
      className={cn(
        "lk-btn",
        `lk-btn-${variant}`,
        size !== "md" && `lk-btn-${size}`,
        fullWidth && "lk-btn-full",
        className,
      )}
      onClick={(event) => {
        if (isDisabled) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
      }}
      {...rest}
    >
      {pending ? (
        <>
          <span className="lk-spinner" aria-hidden="true" />
          <span>{loadingLabel}</span>
        </>
      ) : (
        <>
          {leadingIcon ? <Icon name={leadingIcon} size="inline" /> : null}
          <span>{children}</span>
          {trailingIcon ? <Icon name={trailingIcon} size="inline" /> : null}
        </>
      )}
    </button>
  );
}
