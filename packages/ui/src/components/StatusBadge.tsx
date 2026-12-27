import { cn } from "../utils/cn";

export type StatusTone = "neutral" | "brand" | "ok" | "warn" | "danger";

export interface StatusBadgeProps {
  /** 语义色调（6px 微圆角标签 + 可选 5px 高饱和实心语义圆点） */
  tone?: StatusTone;
  /** 状态文本（简体中文） */
  label: string;
  /** 可选原因说明：会同时提供给视觉用户与读屏 */
  reason?: string;
  /** 是否显示前置语义圆点（默认 true 保持向后兼容；非状态类计数/角色/推荐/系统默认标签请传 false） */
  dot?: boolean;
  /** 兼容既有属性（不再渲染笨重多色图标） */
  icon?: "ok" | "warn" | "danger" | "pending" | "paused" | "blocked" | "info";
  className?: string;
}

export function StatusBadge({
  tone = "neutral",
  label,
  reason,
  dot = true,
  className,
}: StatusBadgeProps) {
  const accessibleText = reason ? `${label}，原因：${reason}` : label;

  return (
    <span className={cn("lk-badge-wrap", className)}>
      <span
        className={cn("lk-badge", `lk-badge-${tone}`)}
        role="status"
        aria-label={accessibleText}
        title={reason ? `${label}：${reason}` : label}
      >
        {dot ? (
          <span className={cn("lk-badge-dot", `lk-badge-dot-${tone}`)} aria-hidden="true" />
        ) : null}
        <span>{label}</span>
      </span>
      {reason ? (
        <span className="lk-badge-reason" aria-hidden="true">
          {reason}
        </span>
      ) : null}
    </span>
  );
}
