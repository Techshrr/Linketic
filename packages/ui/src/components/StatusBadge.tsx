import {
  Ban,
  CheckCircle2,
  Clock,
  Info,
  PauseCircle,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { cn } from "../utils/cn";

export type StatusTone = "neutral" | "brand" | "ok" | "warn" | "danger";

export interface StatusBadgeProps {
  /** 语义色调（同时搭配图标与文字，不单靠颜色传达） */
  tone?: StatusTone;
  /** 状态文本（简体中文） */
  label: string;
  /** 可选原因说明：会同时提供给视觉用户与读屏 */
  reason?: string;
  /** 图标样式覆盖（默认按 tone 自动匹配） */
  icon?: "ok" | "warn" | "danger" | "pending" | "paused" | "blocked" | "info";
  className?: string;
}

function renderStatusIcon(tone: StatusTone, icon?: StatusBadgeProps["icon"]) {
  const key =
    icon ??
    (tone === "ok"
      ? "ok"
      : tone === "warn"
        ? "warn"
        : tone === "danger"
          ? "danger"
          : tone === "brand"
            ? "info"
            : "paused");

  switch (key) {
    case "ok":
      return <CheckCircle2 size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "warn":
      return <TriangleAlert size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "danger":
      return <ShieldAlert size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "pending":
      return <Clock size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "blocked":
      return <Ban size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "info":
      return <Info size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
    case "paused":
    default:
      return <PauseCircle size={14} strokeWidth={2} className="lk-icon" aria-hidden="true" />;
  }
}

export function StatusBadge({
  tone = "neutral",
  label,
  reason,
  icon,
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
        {renderStatusIcon(tone, icon)}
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
