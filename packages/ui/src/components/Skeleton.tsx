import type { CSSProperties } from "react";
import { cn } from "../utils/cn";

export interface SkeletonProps {
  /** 宽度（数字自动按 px 处理） */
  width?: number | string;
  /** 高度（数字自动按 px 处理，默认 16px） */
  height?: number | string;
  /** 圆角（数字自动按 px 处理） */
  radius?: number | string;
  /** 渲染为圆形占位（如头像） */
  circle?: boolean;
  /** 渲染多行文本骨架，末行自动收窄 */
  lines?: number;
  /** 行间距（仅 lines > 1 时生效，默认 10px） */
  gap?: number | string;
  /** 仅需读屏播报加载状态时传入 */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

function toCssSize(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? `${value}px` : value;
}

export function Skeleton({
  width,
  height = 16,
  radius,
  circle = false,
  lines = 1,
  gap = 10,
  label,
  className,
  style,
}: SkeletonProps) {
  const baseStyle: CSSProperties = {
    width: toCssSize(width),
    height: toCssSize(height),
    borderRadius: circle ? "999px" : toCssSize(radius),
    ...style,
  };

  if (lines > 1) {
    const lineCount = Math.max(1, Math.floor(lines));
    return (
      <div
        className={cn("lk-skeleton-stack", className)}
        style={{ gap: toCssSize(gap), width: toCssSize(width) }}
        role={label ? "status" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
      >
        {Array.from({ length: lineCount }, (_, index) => {
          const isLast = index === lineCount - 1;
          return (
            <span
              key={index}
              className="lk-skeleton"
              style={{
                width: isLast ? "68%" : "100%",
                height: toCssSize(height),
                borderRadius: toCssSize(radius),
              }}
            />
          );
        })}
      </div>
    );
  }

  return (
    <span
      className={cn("lk-skeleton", circle && "lk-skeleton-circle", className)}
      style={baseStyle}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

export interface PageSkeletonProps {
  label?: string;
  className?: string;
}

/** 整页骨架（模拟侧栏 + 顶栏 + 内容块，防止未鉴权/初始化阶段闪屏） */
export function PageSkeleton({ label = "正在加载页面…", className }: PageSkeletonProps) {
  return (
    <div
      className={cn("lk-page-skeleton", className)}
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      <aside className="lk-page-skeleton-aside" aria-hidden="true">
        <Skeleton width={116} height={24} radius={6} />
        <div className="lk-skeleton-stack" style={{ gap: 10 }}>
          <Skeleton width="88%" height={32} radius={8} />
          <Skeleton width="76%" height={32} radius={8} />
          <Skeleton width="82%" height={32} radius={8} />
          <Skeleton width="70%" height={32} radius={8} />
          <Skeleton width="80%" height={32} radius={8} />
        </div>
      </aside>
      <div className="lk-page-skeleton-main" aria-hidden="true">
        <div className="lk-page-skeleton-top">
          <Skeleton width={160} height={20} radius={6} />
          <div className="lk-page-skeleton-top-actions">
            <Skeleton width={36} height={36} radius={8} />
            <Skeleton width={88} height={36} radius={8} />
          </div>
        </div>
        <div className="lk-page-skeleton-body">
          <div className="lk-skeleton-stack" style={{ gap: 10, maxWidth: 420 }}>
            <Skeleton width="52%" height={28} radius={6} />
            <Skeleton width="90%" height={14} radius={6} />
          </div>
          <CardGridSkeleton count={4} />
          <TableSkeleton rows={5} cols={4} />
        </div>
      </div>
    </div>
  );
}

export interface CardGridSkeletonProps {
  count?: number;
  className?: string;
}

/** 卡片网格骨架 */
export function CardGridSkeleton({ count = 4, className }: CardGridSkeletonProps) {
  const safeCount = Math.max(1, Math.floor(count));
  return (
    <div className={cn("lk-card-grid-skeleton", className)} aria-hidden="true">
      {Array.from({ length: safeCount }, (_, index) => (
        <div key={index} className="lk-card-skeleton">
          <Skeleton width="42%" height={13} radius={6} />
          <Skeleton width="64%" height={26} radius={6} />
          <Skeleton width="78%" height={12} radius={6} />
        </div>
      ))}
    </div>
  );
}

export interface TableSkeletonProps {
  rows?: number;
  cols?: number;
  className?: string;
}

/** 数据表格骨架 */
export function TableSkeleton({ rows = 5, cols = 4, className }: TableSkeletonProps) {
  const safeRows = Math.max(1, Math.floor(rows));
  const safeCols = Math.max(2, Math.floor(cols));
  return (
    <div className={cn("lk-table-skeleton", className)} aria-hidden="true">
      <div
        className="lk-table-skeleton-head"
        style={{ gridTemplateColumns: `repeat(${safeCols}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: safeCols }, (_, colIdx) => (
          <Skeleton key={colIdx} width={colIdx === 0 ? "58%" : "44%"} height={13} radius={6} />
        ))}
      </div>
      {Array.from({ length: safeRows }, (_, rowIdx) => (
        <div
          key={rowIdx}
          className="lk-table-skeleton-row"
          style={{ gridTemplateColumns: `repeat(${safeCols}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: safeCols }, (_, colIdx) => (
            <Skeleton
              key={colIdx}
              width={colIdx === 0 ? "76%" : colIdx === safeCols - 1 ? "48%" : "62%"}
              height={14}
              radius={6}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

export interface CaptchaSkeletonProps {
  className?: string;
}

/** 严格等高人机验证骨架（44px 输入框 + 128×40 图形槽 + 刷新按钮，零高度跳动） */
export function CaptchaSkeleton({ className }: CaptchaSkeletonProps) {
  return (
    <div className={cn("lk-captcha-row lk-captcha-skeleton", className)} aria-hidden="true">
      <Skeleton className="lk-captcha-skeleton-input" height={40} radius={8} />
      <Skeleton className="lk-captcha-skeleton-img" width={128} height={40} radius={8} />
      <Skeleton className="lk-captcha-skeleton-btn" width={64} height={32} radius={6} />
    </div>
  );
}

export interface SubtabsSkeletonProps {
  count?: number;
  className?: string;
}

/** 页内二级标签栏骨架 */
export function SubtabsSkeleton({ count = 4, className }: SubtabsSkeletonProps) {
  const safeCount = Math.max(2, Math.floor(count));
  return (
    <div className={cn("lk-subtabs-skeleton", className)} aria-hidden="true">
      {Array.from({ length: safeCount }, (_, index) => (
        <Skeleton
          key={index}
          width={index === 0 ? 72 : index % 2 === 0 ? 84 : 68}
          height={20}
          radius={6}
        />
      ))}
    </div>
  );
}

export interface ListSkeletonProps {
  rows?: number;
  showAvatar?: boolean;
  className?: string;
}

/** 条目列表骨架（贴合通知、审计、成员与工单列表结构） */
export function ListSkeleton({ rows = 4, showAvatar = true, className }: ListSkeletonProps) {
  const safeRows = Math.max(1, Math.floor(rows));
  return (
    <div className={cn("lk-list-skeleton", className)} aria-hidden="true">
      {Array.from({ length: safeRows }, (_, index) => (
        <div key={index} className="lk-list-skeleton-row">
          {showAvatar ? <Skeleton width={32} height={32} circle /> : null}
          <div className="lk-list-skeleton-body">
            <Skeleton width={index % 2 === 0 ? "46%" : "58%"} height={14} radius={6} />
            <Skeleton width={index % 2 === 0 ? "78%" : "68%"} height={12} radius={6} />
          </div>
          <Skeleton width={68} height={26} radius={6} className="lk-list-skeleton-action" />
        </div>
      ))}
    </div>
  );
}

export interface FormSkeletonProps {
  fields?: number;
  className?: string;
}

/** 设置表单骨架（贴合标签 + 44px 输入框 + 底部保存区） */
export function FormSkeleton({ fields = 4, className }: FormSkeletonProps) {
  const safeFields = Math.max(1, Math.floor(fields));
  return (
    <div className={cn("lk-form-skeleton", className)} aria-hidden="true">
      {Array.from({ length: safeFields }, (_, index) => (
        <div key={index} className="lk-form-skeleton-field">
          <Skeleton width={index % 2 === 0 ? 96 : 124} height={13} radius={6} />
          <Skeleton width="100%" height={44} radius={8} />
        </div>
      ))}
      <div className="lk-form-skeleton-footer">
        <Skeleton width={104} height={40} radius={8} />
      </div>
    </div>
  );
}

export interface DetailPanelSkeletonProps {
  className?: string;
}

/** 详情面板骨架（标题区 + KPI 条 + 表单/正文双段） */
export function DetailPanelSkeleton({ className }: DetailPanelSkeletonProps) {
  return (
    <div className={cn("lk-detail-skeleton", className)} aria-hidden="true">
      <div className="lk-detail-skeleton-head">
        <div className="lk-skeleton-stack" style={{ gap: 8, maxWidth: 360 }}>
          <Skeleton width="56%" height={24} radius={6} />
          <Skeleton width="86%" height={13} radius={6} />
        </div>
        <div className="lk-detail-skeleton-actions">
          <Skeleton width={84} height={36} radius={8} />
          <Skeleton width={96} height={36} radius={8} />
        </div>
      </div>
      <div className="lk-detail-skeleton-metrics">
        <div className="lk-detail-skeleton-metric">
          <Skeleton width="42%" height={12} radius={6} />
          <Skeleton width="58%" height={26} radius={6} />
        </div>
        <div className="lk-detail-skeleton-metric">
          <Skeleton width="48%" height={12} radius={6} />
          <Skeleton width="52%" height={26} radius={6} />
        </div>
        <div className="lk-detail-skeleton-metric">
          <Skeleton width="44%" height={12} radius={6} />
          <Skeleton width="62%" height={26} radius={6} />
        </div>
      </div>
      <div className="lk-detail-skeleton-panel">
        <Skeleton width="100%" height={14} lines={3} gap={12} radius={6} />
      </div>
    </div>
  );
}
