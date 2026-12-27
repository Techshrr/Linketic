import { Megaphone, TriangleAlert, X } from "lucide-react";
import { cn } from "../utils/cn";

export type AnnouncementBannerVariant = "announcement" | "maintenance";

export interface AnnouncementBannerProps {
  /** 横幅类型：普通公告或系统维护（维护态强制不可关闭） */
  variant: AnnouncementBannerVariant;
  /** 横幅正文（简体中文） */
  text: string;
  /** 可选行动链接（仅允许站内相对路径或 http/https） */
  actionUrl?: string;
  /** 可选行动按钮文案，默认「查看详情」 */
  actionLabel?: string;
  /** 是否允许关闭（maintenance 态会自动忽略并隐藏关闭按钮） */
  dismissible?: boolean;
  /** 关闭回调 */
  onDismiss?: () => void;
  className?: string;
}

function sanitizeActionUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) return trimmed;
  return null;
}

function isExternalUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("http://");
}

/**
 * 全站统一高对比公告/维护横幅组件：
 * - announcement 态：高对比品牌蓝靛渐变底 + 纯白 14px 加粗正文 + Megaphone 图标 + 可选半透明白框 CTA 与关闭按钮
 * - maintenance 态：高对比琥珀橙渐变底 + 纯白 14px 加粗正文 + AlertTriangle 图标 + 不可关闭
 */
export function AnnouncementBanner({
  variant,
  text,
  actionUrl,
  actionLabel = "查看详情",
  dismissible = false,
  onDismiss,
  className,
}: AnnouncementBannerProps) {
  const safeText = text.trim();
  if (!safeText) return null;

  const isMaintenance = variant === "maintenance";
  const canDismiss = !isMaintenance && dismissible && typeof onDismiss === "function";
  const safeUrl = sanitizeActionUrl(actionUrl);
  const resolvedActionLabel = actionLabel.trim() || "查看详情";
  const external = safeUrl ? isExternalUrl(safeUrl) : false;

  return (
    <div
      className={cn(
        "lk-announcement-banner",
        isMaintenance
          ? "lk-announcement-banner-maintenance"
          : "lk-announcement-banner-announcement",
        canDismiss && "lk-announcement-banner-dismissible",
        className,
      )}
      role={isMaintenance ? "alert" : "region"}
      aria-label={isMaintenance ? "系统维护公告" : "站点公告"}
      data-variant={variant}
    >
      <div className="lk-announcement-banner-inner">
        <span className="lk-announcement-banner-icon" aria-hidden="true">
          {isMaintenance ? (
            <TriangleAlert size={16} strokeWidth={2.1} />
          ) : (
            <Megaphone size={16} strokeWidth={2.1} />
          )}
        </span>
        <span className="lk-announcement-banner-text">{safeText}</span>
        {safeUrl ? (
          <a
            href={safeUrl}
            className="lk-announcement-banner-cta"
            target={external ? "_blank" : undefined}
            rel={external ? "noopener noreferrer" : undefined}
          >
            {resolvedActionLabel}
          </a>
        ) : null}
      </div>
      {canDismiss ? (
        <button
          type="button"
          className="lk-announcement-banner-close"
          onClick={onDismiss}
          aria-label="关闭公告"
          title="关闭公告"
        >
          <X size={16} strokeWidth={2.1} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
