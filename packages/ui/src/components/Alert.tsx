import type { ReactNode } from "react";
import { CheckCircle2, Info, ShieldAlert, TriangleAlert } from "lucide-react";
import { cn } from "../utils/cn";

export type AlertTone = "info" | "ok" | "warn" | "danger";

export interface AlertProps {
  tone?: AlertTone;
  title?: string;
  children: ReactNode;
  className?: string;
}

function renderAlertIcon(tone: AlertTone) {
  switch (tone) {
    case "ok":
      return <CheckCircle2 size={18} strokeWidth={1.8} className="lk-alert-icon" aria-hidden="true" />;
    case "warn":
      return <TriangleAlert size={18} strokeWidth={1.8} className="lk-alert-icon" aria-hidden="true" />;
    case "danger":
      return <ShieldAlert size={18} strokeWidth={1.8} className="lk-alert-icon" aria-hidden="true" />;
    case "info":
    default:
      return <Info size={18} strokeWidth={1.8} className="lk-alert-icon" aria-hidden="true" />;
  }
}

export function Alert({ tone = "info", title, children, className }: AlertProps) {
  return (
    <div
      className={cn("lk-alert", `lk-alert-${tone}`, className)}
      role={tone === "danger" || tone === "warn" ? "alert" : "status"}
    >
      {renderAlertIcon(tone)}
      <div className="lk-alert-body">
        {title ? <p className="lk-alert-title">{title}</p> : null}
        <div className="lk-alert-desc">{children}</div>
      </div>
    </div>
  );
}
