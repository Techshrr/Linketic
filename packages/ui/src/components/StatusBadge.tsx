import { cn } from "../utils/cn";

export type StatusTone = "neutral" | "brand" | "ok" | "warn" | "danger";

export interface StatusBadgeProps {
  /** 语义色调（以 6px 实心圆点 + 清晰文字传达，克制中性细边） */
  tone?: StatusTone;
  /** 状态文本（简体中文） */
  label: string;
  /** 可选原因说明：会同时提供给视觉用户与读屏 */
  reason?: string;
  /** 兼容既有属性（不再渲染笨重多色图标，统一以 6px 语义圆点呈现） */
  icon?: "ok" | "warn" | "danger" | "pending" | "paused" | "blocked" | "info";
  className?: string;
}

export function StatusBadge({
  tone = "neutral",
  label,
  reason,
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
        <span className={cn("lk-badge-dot", `lk-badge-dot-${tone}`)} aria-hidden="true" />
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
