import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "../icons";
import { cn } from "../utils/cn";

/** 保留全部既有变体名向后兼容（aurora/bubble 映射为克制主按钮，outline-glow 映射为细边次按钮） */
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "danger"
  | "danger-ghost"
  | "aurora"
  | "bubble"
  | "outline-glow";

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
  /** @deprecated v1.2.0 起不再渲染尾随箭头，仅保留类型兼容 */
  arrow?: boolean;
  /** @deprecated v1.2.0 起不再渲染尾随箭头，仅保留类型兼容 */
  trailingArrow?: boolean;
  fullWidth?: boolean;
  /** 可选胶囊圆角风格 */
  pill?: boolean;
  children: ReactNode;
}

export function Button({
  variant = "primary",
  size = "md",
  pending = false,
  loadingLabel = "处理中…",
  leadingIcon,
  trailingIcon,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  arrow: _arrow = false,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  trailingArrow: _trailingArrow = false,
  fullWidth = false,
  pill = false,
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
        pill && "lk-btn-pill",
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
          <span className="lk-btn-label">{loadingLabel}</span>
        </>
      ) : (
        <>
          {leadingIcon ? <Icon name={leadingIcon} size="inline" /> : null}
          <span className="lk-btn-label">{children}</span>
          {trailingIcon ? <Icon name={trailingIcon} size="inline" /> : null}
        </>
      )}
    </button>
  );
}
