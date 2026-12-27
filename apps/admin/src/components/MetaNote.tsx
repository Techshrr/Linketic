import type { ReactNode } from "react";
import { StatusBadge } from "@linketic/ui";

export function MetaNote({
  badge,
  badgeTone = "neutral",
  badgeDot = false,
  children,
}: {
  badge?: string;
  badgeTone?: "neutral" | "brand" | "ok" | "warn" | "danger";
  badgeDot?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="adm-meta-note">
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="shrink-0"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
      {badge ? <StatusBadge tone={badgeTone} label={badge} dot={badgeDot} /> : null}
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}
