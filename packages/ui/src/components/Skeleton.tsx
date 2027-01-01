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

/* -------- 连体 KPI 指标条骨架（1:1 复用 .lk-kpi-strip + 右上图标/徽标槽） -------- */
export interface KpiStripSkeletonProps {
  /** 列数：4 列（Dashboard / Admin 概览）或 5 列（Analytics / Upgrade） */
  cols?: 4 | 5;
  className?: string;
}

const KPI_LABEL_WIDTHS = ["46%", "42%", "38%", "48%", "52%"] as const;
const KPI_VALUE_WIDTHS = ["54%", "62%", "48%", "58%", "60%"] as const;
const KPI_SUB_WIDTHS = ["68%", "74%", "62%", "78%", "70%"] as const;

export function KpiStripSkeleton({ cols = 4, className }: KpiStripSkeletonProps) {
  return (
    <div
      className={cn("lk-kpi-strip", className)}
      data-cols={cols === 5 ? "5" : undefined}
      data-skeleton="true"
      aria-hidden="true"
    >
      {Array.from({ length: cols }, (_, idx) => (
        <div key={idx} className="lk-kpi-cell lk-kpi-cell-skeleton">
          <div className="lk-kpi-head">
            <Skeleton width={KPI_LABEL_WIDTHS[idx] ?? "46%"} height={12} radius={5} />
            {cols === 5 && idx === 0 ? (
              <Skeleton width={64} height={20} radius={6} />
            ) : (
              <Skeleton width={28} height={28} radius={7} />
            )}
          </div>
          <Skeleton width={KPI_VALUE_WIDTHS[idx] ?? "56%"} height={28} radius={6} />
          <Skeleton width={KPI_SUB_WIDTHS[idx] ?? "70%"} height={12} radius={5} />
        </div>
      ))}
    </div>
  );
}

/* -------- 访问统计地球仪 + 地图双舞台 + 状态分布条骨架 -------- */
export interface AnalyticsStageSkeletonProps {
  showStatusBar?: boolean;
  className?: string;
}

export function AnalyticsStageSkeleton({
  showStatusBar = true,
  className,
}: AnalyticsStageSkeletonProps) {
  return (
    <div className={cn("lk-ps-stack-5", className)} aria-hidden="true">
      <div className="lk-ps-analytics-stage">
        {/* 左 5 列：3D 地球仪舞台 */}
        <div className="lk-ps-card lk-ps-stage-globe">
          <div className="lk-ps-card-head-bare">
            <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 220 }}>
              <Skeleton width={104} height={15} radius={5} />
              <Skeleton width={196} height={12} radius={5} />
            </div>
            <Skeleton width={64} height={22} radius={6} />
          </div>
          <div className="lk-ps-globe-well">
            <Skeleton width={196} height={196} circle />
          </div>
          <div className="lk-ps-inline-spread">
            <Skeleton width={120} height={12} radius={5} />
            <Skeleton width={84} height={12} radius={5} />
          </div>
        </div>

        {/* 右 7 列：全球/省级矢量分布图 + 排行列表 */}
        <div className="lk-ps-card lk-ps-stage-map">
          <div className="lk-ps-card-head-bare">
            <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 220 }}>
              <Skeleton width={116} height={15} radius={5} />
              <Skeleton width={180} height={12} radius={5} />
            </div>
            <Skeleton width={132} height={30} radius={8} />
          </div>
          <div className="lk-ps-map-body">
            <div className="lk-ps-map-canvas">
              <Skeleton width="100%" height={240} radius={10} />
            </div>
            <div className="lk-ps-map-rank">
              {[0, 1, 2, 3, 4].map((idx) => (
                <div key={idx} className="lk-ps-map-rank-row">
                  <div className="lk-ps-inline-spread">
                    <Skeleton width={idx % 2 === 0 ? 72 : 58} height={12} radius={5} />
                    <Skeleton width={48} height={12} radius={5} />
                  </div>
                  <Skeleton width="100%" height={6} radius={999} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {showStatusBar ? (
        <div className="lk-ps-card lk-ps-card-pad">
          <div className="lk-ps-card-head-bare">
            <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 260 }}>
              <Skeleton width={88} height={15} radius={5} />
              <Skeleton width={220} height={12} radius={5} />
            </div>
            <Skeleton width={116} height={24} radius={999} />
          </div>
          <Skeleton width="100%" height={12} radius={999} />
          <div className="lk-ps-outcome-grid">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="lk-ps-outcome-cell">
                <div className="lk-ps-inline-row">
                  <Skeleton width={10} height={10} circle />
                  <Skeleton width={68} height={12} radius={5} />
                </div>
                <Skeleton width={62} height={12} radius={5} />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* -------- 套餐与账单页真实结构骨架（订阅与配额 + 结账表单 + 发票退款双栏） -------- */
export interface BillingPageSkeletonProps {
  className?: string;
}

export function BillingPageSkeleton({ className }: BillingPageSkeletonProps) {
  return (
    <div className={cn("lk-ps-stack-6", className)} data-skeleton="billing" aria-hidden="true">
      {/* 当前订阅与配额卡片 */}
      <section className="lk-ps-card lk-ps-card-pad-lg">
        <div className="lk-ps-inline-spread lk-ps-wrap">
          <div className="lk-skeleton-stack" style={{ gap: 8, maxWidth: 340 }}>
            <Skeleton width={172} height={20} radius={6} />
            <Skeleton width={280} height={13} radius={5} />
          </div>
          <div className="lk-ps-inline-row">
            <Skeleton width={84} height={36} radius={8} />
            <Skeleton width={108} height={36} radius={8} />
          </div>
        </div>
        <div className="lk-ps-divider" />
        <div className="lk-ps-quota-grid">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="lk-ps-quota-item">
              <div className="lk-ps-inline-spread">
                <Skeleton width={idx % 2 === 0 ? 96 : 84} height={13} radius={5} />
                <Skeleton width={76} height={13} radius={5} />
              </div>
              <Skeleton width="100%" height={8} radius={999} />
            </div>
          ))}
        </div>
      </section>

      {/* 升级套餐结账表单卡片 */}
      <section className="lk-ps-card lk-ps-card-pad-lg">
        <div className="lk-ps-inline-spread">
          <Skeleton width={156} height={18} radius={6} />
          <Skeleton width={72} height={24} radius={999} />
        </div>
        <div className="lk-ps-form-grid-2">
          {[0, 1].map((idx) => (
            <div key={idx} className="lk-form-skeleton-field">
              <Skeleton width={72} height={13} radius={5} />
              <Skeleton width="100%" height={42} radius={8} />
            </div>
          ))}
        </div>
        <div className="lk-ps-form-grid-3">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="lk-form-skeleton-field">
              <Skeleton width={64} height={13} radius={5} />
              <Skeleton width="100%" height={42} radius={8} />
            </div>
          ))}
        </div>
        {/* 实时报价摘要卡占位 */}
        <div className="lk-ps-quote-box">
          <div className="lk-ps-inline-spread">
            <Skeleton width={104} height={14} radius={5} />
            <Skeleton width={96} height={22} radius={6} />
          </div>
          <div className="lk-ps-inline-row lk-ps-wrap" style={{ gap: 12 }}>
            <Skeleton width={78} height={12} radius={5} />
            <Skeleton width={88} height={12} radius={5} />
            <Skeleton width={92} height={12} radius={5} />
            <Skeleton width={84} height={12} radius={5} />
          </div>
        </div>
        <div>
          <Skeleton width={136} height={42} radius={8} />
        </div>
      </section>

      {/* 账单与发票 + 退款申请双栏 */}
      <div className="lk-ps-billing-bottom">
        <section className="lk-ps-card lk-ps-card-flush">
          <div className="lk-ps-panel-head">
            <Skeleton width={88} height={16} radius={5} />
          </div>
          <div className="lk-ps-table-rows">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="lk-ps-billing-inv-row">
                <Skeleton width={116} height={13} radius={5} />
                <Skeleton width={64} height={14} radius={5} />
                <Skeleton width={56} height={22} radius={999} />
                <Skeleton width={92} height={12} radius={5} />
                <Skeleton width={52} height={28} radius={6} />
              </div>
            ))}
          </div>
        </section>

        <section className="lk-ps-card lk-ps-card-pad-lg">
          <Skeleton width={80} height={18} radius={5} />
          <Skeleton width="90%" height={12} radius={5} />
          <div className="lk-form-skeleton-field">
            <Skeleton width={96} height={13} radius={5} />
            <Skeleton width="100%" height={42} radius={8} />
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={72} height={13} radius={5} />
            <Skeleton width="100%" height={78} radius={8} />
          </div>
          <Skeleton width={112} height={38} radius={8} />
        </section>
      </div>
    </div>
  );
}

/* -------- 窄栏标题说明骨架（用于 .adm-split-aside / .dash-split-aside） -------- */
export interface AsideHeadingSkeletonProps {
  /** 是否在标题旁显示轻量状态徽章占位 */
  showBadge?: boolean;
  /** 说明行数（默认 2 行） */
  lines?: number;
  className?: string;
}

export function AsideHeadingSkeleton({
  showBadge = false,
  lines = 2,
  className,
}: AsideHeadingSkeletonProps) {
  const safeLines = Math.max(1, Math.floor(lines));
  return (
    <div
      className={cn("lk-ps-aside-heading", className)}
      data-skeleton="aside-heading"
      aria-hidden="true"
    >
      <div className="lk-ps-inline-row lk-ps-wrap">
        <Skeleton width={120} height={16} radius={5} />
        {showBadge ? <Skeleton width={56} height={20} radius={999} /> : null}
      </div>
      <div className="lk-skeleton-stack" style={{ gap: 7 }}>
        {Array.from({ length: safeLines }, (_, idx) => (
          <Skeleton
            key={idx}
            width={idx === safeLines - 1 && safeLines > 1 ? "72%" : "94%"}
            height={12}
            radius={5}
          />
        ))}
      </div>
    </div>
  );
}

/* -------- 开放式左右分节设置骨架（1:1 复刻 .adm-split-section / .dash-split-section） -------- */
export interface SplitSectionSkeletonProps {
  /** 分节数量（默认 2） */
  sections?: number;
  /** 每节字段数量（默认 4） */
  fieldsPerSection?: number;
  /** 右侧字段网格列数：1 或 2（默认 2） */
  gridCols?: 1 | 2;
  /** 左侧窄栏标题旁是否显示徽章占位 */
  showAsideBadge?: boolean;
  /** 末节底部是否展示操作按钮条（默认 true） */
  showActions?: boolean;
  className?: string;
}

const SPLIT_FIELD_LABEL_WIDTHS = [84, 108, 92, 116, 78, 102] as const;

export function SplitSectionSkeleton({
  sections = 2,
  fieldsPerSection = 4,
  gridCols = 2,
  showAsideBadge = false,
  showActions = true,
  className,
}: SplitSectionSkeletonProps) {
  const safeSections = Math.max(1, Math.floor(sections));
  const safeFields = Math.max(1, Math.floor(fieldsPerSection));
  return (
    <div
      className={cn("lk-ps-split-stack", className)}
      data-skeleton="split-section"
      aria-hidden="true"
    >
      {Array.from({ length: safeSections }, (_, sIdx) => (
        <section key={sIdx} className="lk-ps-split-section">
          <div className="lk-ps-split-aside">
            <AsideHeadingSkeleton showBadge={showAsideBadge} lines={2} />
          </div>
          <div className="lk-ps-split-body">
            <div className={gridCols === 1 ? "lk-ps-split-fields-1" : "lk-ps-split-fields-2"}>
              {Array.from({ length: safeFields }, (_, fIdx) => (
                <div key={fIdx} className="lk-form-skeleton-field">
                  <Skeleton
                    width={SPLIT_FIELD_LABEL_WIDTHS[(sIdx * 3 + fIdx) % SPLIT_FIELD_LABEL_WIDTHS.length]}
                    height={13}
                    radius={5}
                  />
                  <Skeleton width="100%" height={40} radius={8} />
                </div>
              ))}
            </div>
            {showActions && sIdx === safeSections - 1 ? (
              <div className="lk-ps-split-actions">
                <Skeleton width={104} height={36} radius={8} />
                <Skeleton width={76} height={36} radius={8} />
              </div>
            ) : null}
          </div>
        </section>
      ))}
    </div>
  );
}

/* -------- 品牌资产上传 3 列网格骨架（1:1 复刻 /settings/general 顶部） -------- */
export interface BrandAssetsGridSkeletonProps {
  /** 卡片数量（默认 3：浅色 Logo / 深色 Logo / Favicon） */
  count?: number;
  /** 是否展示顶部「品牌标识与图标」标题说明行（默认 true） */
  showHeader?: boolean;
  className?: string;
}

const BRAND_CARD_TITLE_WIDTHS = [88, 88, 68] as const;

export function BrandAssetsGridSkeleton({
  count = 3,
  showHeader = true,
  className,
}: BrandAssetsGridSkeletonProps) {
  const safeCount = Math.max(1, Math.floor(count));
  return (
    <section
      className={cn("lk-ps-brand-assets", className)}
      data-skeleton="brand-assets-grid"
      aria-hidden="true"
    >
      {showHeader ? (
        <div className="lk-ps-brand-assets-head">
          <Skeleton width={16} height={16} radius={4} />
          <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 420 }}>
            <Skeleton width={116} height={15} radius={5} />
            <Skeleton width="92%" height={12} radius={5} />
          </div>
        </div>
      ) : null}
      <div className="lk-ps-brand-assets-grid">
        {Array.from({ length: safeCount }, (_, idx) => (
          <div key={idx} className="lk-ps-brand-asset-card">
            <div className="lk-skeleton-stack" style={{ gap: 6 }}>
              <div className="lk-ps-inline-row">
                <Skeleton width={BRAND_CARD_TITLE_WIDTHS[idx % BRAND_CARD_TITLE_WIDTHS.length]} height={14} radius={5} />
                <Skeleton width={44} height={20} radius={999} />
              </div>
              <Skeleton width="78%" height={12} radius={5} />
            </div>
            <div className="lk-ps-checker-pair">
              <div className="lk-ps-checker-slot lk-ps-checker-slot-light">
                <Skeleton width={74} height={18} radius={5} />
                <Skeleton width={48} height={10} radius={4} />
              </div>
              <div className="lk-ps-checker-slot lk-ps-checker-slot-dark">
                <Skeleton width={74} height={18} radius={5} />
                <Skeleton width={48} height={10} radius={4} />
              </div>
            </div>
            <div className="lk-ps-inline-spread">
              <Skeleton width={112} height={11} radius={4} />
              <Skeleton width={56} height={11} radius={4} />
            </div>
            <div className="lk-ps-inline-row" style={{ marginTop: "auto", paddingTop: 2 }}>
              <Skeleton width={82} height={32} radius={7} />
              <Skeleton width={76} height={32} radius={7} />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/* -------- 1:1 真实外壳全站整页骨架（Dashboard / Admin × 16 种业务变体） -------- */
export type PageSkeletonVariant =
  | "dashboard"
  | "dashboard-analytics"
  | "dashboard-billing"
  | "dashboard-table"
  | "dashboard-settings"
  | "admin"
  | "admin-table"
  | "admin-settings"
  | "admin-settings-general"
  | "admin-settings-templates"
  | "admin-settings-plans"
  | "admin-settings-promos"
  | "admin-settings-upgrade"
  | "admin-settings-legal"
  | "admin-settings-captcha"
  | "admin-flags";

export interface PageSkeletonProps {
  variant?: PageSkeletonVariant;
  /** 当前路由 pathname：传入时精确匹配侧栏高亮与子页签数量/激活项 */
  pathname?: string;
  label?: string;
  className?: string;
}

interface NavSkeletonItem {
  label: string;
  width: number;
  match?: (pathname: string) => boolean;
}

interface NavSkeletonGroup {
  labelWidth: number;
  items: readonly NavSkeletonItem[];
}

function matchPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function normalizePath(pathname?: string): string {
  if (!pathname) return "";
  const clean = pathname.split("?")[0]?.split("#")[0] ?? "";
  return clean.length > 1 ? clean.replace(/\/+$/, "") : clean || "/";
}

const DASH_NAV_GROUPS: readonly NavSkeletonGroup[] = [
  // 分发工作台（6 项）
  {
    labelWidth: 56,
    items: [
      { label: "控制台概览", width: 68, match: (p) => p === "/" || /^\/w\/[^/]+$/.test(p) },
      { label: "短链接", width: 52, match: (p) => /^\/w\/[^/]+\/links(?:\/|$)/.test(p) },
      { label: "文件存储", width: 60, match: (p) => /^\/w\/[^/]+\/files(?:\/|$)/.test(p) },
      { label: "文本分享", width: 60, match: (p) => /^\/w\/[^/]+\/text(?:\/|$)/.test(p) },
      { label: "个人主页", width: 60, match: (p) => /^\/w\/[^/]+\/bio(?:\/|$)/.test(p) },
      { label: "数据分析", width: 60, match: (p) => /^\/w\/[^/]+\/analytics(?:\/|$)/.test(p) },
    ],
  },
  // 空间与协作（6 项）
  {
    labelWidth: 56,
    items: [
      {
        label: "全部资源",
        width: 60,
        match: (p) => /^\/w\/[^/]+\/(?:resources|trash)(?:\/|$)/.test(p),
      },
      { label: "域名管理", width: 60, match: (p) => /^\/w\/[^/]+\/domains(?:\/|$)/.test(p) },
      { label: "成员与权限", width: 68, match: (p) => /^\/w\/[^/]+\/members(?:\/|$)/.test(p) },
      { label: "开发者 API", width: 72, match: (p) => /^\/w\/[^/]+\/developers(?:\/|$)/.test(p) },
      { label: "套餐与账单", width: 68, match: (p) => /^\/w\/[^/]+\/billing(?:\/|$)/.test(p) },
      {
        label: "空间设置",
        width: 60,
        match: (p) => /^\/w\/[^/]+\/(?:settings|audit)(?:\/|$)/.test(p),
      },
    ],
  },
  // 支持与账号（2 项）
  {
    labelWidth: 56,
    items: [
      {
        label: "支持中心",
        width: 60,
        match: (p) =>
          matchPathPrefix(p, "/tickets") ||
          matchPathPrefix(p, "/appeals") ||
          matchPathPrefix(p, "/inbox"),
      },
      { label: "账号与安全", width: 68, match: (p) => matchPathPrefix(p, "/account") },
    ],
  },
];

// 与 apps/admin/src/components/AdminShell.tsx STAFF_MENU_GROUPS 1:1 严格对应（5 组 18 项）
const ADMIN_NAV_GROUPS: readonly NavSkeletonGroup[] = [
  // 运营总览（2 项）
  {
    labelWidth: 48,
    items: [
      { label: "运营工作台", width: 68, match: (p) => p === "/" },
      { label: "工单流转", width: 56, match: (p) => matchPathPrefix(p, "/tickets") },
    ],
  },
  // 客户与资产（4 项）
  {
    labelWidth: 56,
    items: [
      { label: "客户管理", width: 56, match: (p) => matchPathPrefix(p, "/users") },
      { label: "工作空间", width: 56, match: (p) => matchPathPrefix(p, "/workspaces") },
      { label: "资源审核管理", width: 72, match: (p) => matchPathPrefix(p, "/resources") },
      { label: "域名与证书", width: 68, match: (p) => matchPathPrefix(p, "/domains") },
    ],
  },
  // 风控与交易（4 项）
  {
    labelWidth: 56,
    items: [
      { label: "举报队列", width: 56, match: (p) => matchPathPrefix(p, "/reports") },
      { label: "申诉复审", width: 56, match: (p) => matchPathPrefix(p, "/appeals") },
      { label: "账单与交易", width: 68, match: (p) => matchPathPrefix(p, "/invoices") },
      { label: "邮件投递", width: 56, match: (p) => matchPathPrefix(p, "/mail") },
    ],
  },
  // 系统设置（3 项）
  {
    labelWidth: 48,
    items: [
      {
        label: "站点与合规",
        width: 68,
        match: (p) =>
          [
            "/settings/general",
            "/settings/appearance",
            "/settings/seo",
            "/settings/legal",
            "/settings/navigation",
            "/settings/promos",
          ].some((prefix) => matchPathPrefix(p, prefix)),
      },
      {
        label: "分发与邮件",
        width: 68,
        match: (p) =>
          [
            "/settings/storage",
            "/settings/domains",
            "/settings/mail",
            "/settings/mail-templates",
          ].some((prefix) => matchPathPrefix(p, prefix)),
      },
      {
        label: "商业与风控",
        width: 68,
        match: (p) =>
          [
            "/settings/plans",
            "/settings/payments",
            "/settings/security",
            "/settings/captcha",
            "/settings/operations",
            "/settings/upgrade",
            "/security-captcha",
          ].some((prefix) => matchPathPrefix(p, prefix)),
      },
    ],
  },
  // 运维与安全（5 项）
  {
    labelWidth: 56,
    items: [
      { label: "员工管理", width: 56, match: (p) => matchPathPrefix(p, "/staff") },
      { label: "功能开关", width: 56, match: (p) => matchPathPrefix(p, "/flags") },
      { label: "异步任务", width: 56, match: (p) => matchPathPrefix(p, "/jobs") },
      { label: "隐私请求", width: 56, match: (p) => matchPathPrefix(p, "/privacy") },
      { label: "平台安全审计", width: 72, match: (p) => matchPathPrefix(p, "/audit") },
    ],
  },
];

interface SettingsSubtabGroupMeta {
  id: "site" | "engine" | "commerce";
  labelWidth: number;
  items: ReadonlyArray<{ label: string; width: number; prefixes: readonly string[] }>;
}

// 与 apps/admin/src/components/SettingsNav.tsx SETTINGS_GROUPS 1:1 严格对应（6 / 4 / 6）
const ADMIN_SETTINGS_SUBTAB_GROUPS: readonly SettingsSubtabGroupMeta[] = [
  {
    id: "site",
    labelWidth: 64,
    items: [
      { label: "基础与品牌", width: 64, prefixes: ["/settings/general"] },
      { label: "站点外观", width: 52, prefixes: ["/settings/appearance"] },
      { label: "SEO 与 GEO", width: 70, prefixes: ["/settings/seo"] },
      { label: "法律与合规", width: 64, prefixes: ["/settings/legal"] },
      { label: "导航与页脚", width: 64, prefixes: ["/settings/navigation"] },
      { label: "营销活动", width: 52, prefixes: ["/settings/promos"] },
    ],
  },
  {
    id: "engine",
    labelWidth: 64,
    items: [
      { label: "存储与分发", width: 64, prefixes: ["/settings/storage"] },
      { label: "域名与证书", width: 64, prefixes: ["/settings/domains"] },
      { label: "邮件服务", width: 52, prefixes: ["/settings/mail"] },
      { label: "邮件模板", width: 52, prefixes: ["/settings/mail-templates"] },
    ],
  },
  {
    id: "commerce",
    labelWidth: 64,
    items: [
      { label: "套餐与定价", width: 64, prefixes: ["/settings/plans"] },
      { label: "支付渠道", width: 52, prefixes: ["/settings/payments"] },
      { label: "安全与风控", width: 64, prefixes: ["/settings/security"] },
      {
        label: "安全校验",
        width: 52,
        prefixes: ["/settings/captcha", "/security-captcha"],
      },
      { label: "工单与数据", width: 64, prefixes: ["/settings/operations"] },
      { label: "系统升级", width: 52, prefixes: ["/settings/upgrade"] },
    ],
  },
];

function resolveAdminSettingsSubtabSelection(
  variant: PageSkeletonVariant,
  pathname?: string,
): { group: SettingsSubtabGroupMeta; activeIndex: number } {
  const norm = normalizePath(pathname);
  if (norm) {
    for (const group of ADMIN_SETTINGS_SUBTAB_GROUPS) {
      const idx = group.items.findIndex((item) =>
        item.prefixes.some((prefix) => matchPathPrefix(norm, prefix)),
      );
      if (idx >= 0) return { group, activeIndex: idx };
    }
  }
  switch (variant) {
    case "admin-settings-templates":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[1]!, activeIndex: 3 };
    case "admin-settings-plans":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[2]!, activeIndex: 0 };
    case "admin-settings-captcha":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[2]!, activeIndex: 3 };
    case "admin-settings-upgrade":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[2]!, activeIndex: 5 };
    case "admin-settings-legal":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[0]!, activeIndex: 3 };
    case "admin-settings-promos":
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[0]!, activeIndex: 5 };
    case "admin-settings-general":
    case "admin-settings":
    default:
      return { group: ADMIN_SETTINGS_SUBTAB_GROUPS[0]!, activeIndex: 0 };
  }
}

function isNavActiveByVariant(
  variant: PageSkeletonVariant,
  groupIndex: number,
  itemIndex: number,
): boolean {
  switch (variant) {
    case "dashboard":
      return groupIndex === 0 && itemIndex === 0;
    case "dashboard-analytics":
      return groupIndex === 0 && itemIndex === 5;
    case "dashboard-billing":
      return groupIndex === 1 && itemIndex === 4;
    case "dashboard-table":
      return groupIndex === 1 && itemIndex === 0;
    case "dashboard-settings":
      return groupIndex === 1 && itemIndex === 5;
    case "admin":
      return groupIndex === 0 && itemIndex === 0;
    case "admin-table":
      return groupIndex === 1 && itemIndex === 0;
    case "admin-settings":
    case "admin-settings-general":
    case "admin-settings-legal":
    case "admin-settings-promos":
      return groupIndex === 3 && itemIndex === 0;
    case "admin-settings-templates":
      return groupIndex === 3 && itemIndex === 1;
    case "admin-settings-plans":
    case "admin-settings-upgrade":
    case "admin-settings-captcha":
      return groupIndex === 3 && itemIndex === 2;
    case "admin-flags":
      return groupIndex === 4 && itemIndex === 1;
  }
}

function isNavActive(
  variant: PageSkeletonVariant,
  navGroups: readonly NavSkeletonGroup[],
  groupIndex: number,
  itemIndex: number,
  pathname?: string,
): boolean {
  const norm = normalizePath(pathname);
  if (norm) {
    const matched = navGroups[groupIndex]?.items[itemIndex]?.match?.(norm) ?? false;
    if (matched) return true;
    const anyMatched = navGroups.some((g) => g.items.some((item) => item.match?.(norm)));
    if (anyMatched) return false;
  }
  return isNavActiveByVariant(variant, groupIndex, itemIndex);
}

function AdminSettingsSubtabsSkeleton({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  const { group, activeIndex } = resolveAdminSettingsSubtabSelection(variant, pathname);
  return (
    <div
      className="lk-ps-subtabs"
      data-skeleton="settings-subtabs"
      data-group={group.id}
      aria-hidden="true"
    >
      <div className="lk-ps-subtabs-scroll">
        <div className="lk-ps-subtabs-list">
          {group.items.map((item, idx) => {
            const active = idx === activeIndex;
            return (
              <div
                key={item.label}
                className="lk-ps-subtab"
                data-skeleton="subtab"
                data-active={active ? "true" : undefined}
              >
                <Skeleton width={14} height={14} radius={4} />
                <Skeleton width={item.width} height={13} radius={4} />
              </div>
            );
          })}
        </div>
      </div>
      <span className="lk-ps-subtabs-group-label" data-skeleton="subtabs-group-label">
        <Skeleton width={group.labelWidth} height={12} radius={4} />
      </span>
    </div>
  );
}

function DashboardSettingsSubtabsSkeleton({ pathname }: { pathname?: string }) {
  const norm = normalizePath(pathname);
  let tabs: ReadonlyArray<{ width: number; active: boolean }> = [];
  if (/^\/w\/[^/]+\/developers(?:\/|$)/.test(norm)) {
    return null;
  }
  if (/^\/w\/[^/]+\/(?:settings|audit)(?:\/|$)/.test(norm)) {
    const isAudit = /^\/w\/[^/]+\/audit(?:\/|$)/.test(norm);
    tabs = [
      { width: 56, active: !isAudit },
      { width: 56, active: isAudit },
    ];
  } else {
    const activeIdx = matchPathPrefix(norm, "/account/security")
      ? 1
      : matchPathPrefix(norm, "/account/notifications")
        ? 2
        : matchPathPrefix(norm, "/account/privacy")
          ? 3
          : 0;
    tabs = [
      { width: 56, active: activeIdx === 0 },
      { width: 68, active: activeIdx === 1 },
      { width: 56, active: activeIdx === 2 },
      { width: 68, active: activeIdx === 3 },
    ];
  }

  return (
    <div className="lk-ps-subtabs" data-skeleton="settings-subtabs" aria-hidden="true">
      <div className="lk-ps-subtabs-scroll">
        <div className="lk-ps-subtabs-list">
          {tabs.map((tab, idx) => (
            <div
              key={idx}
              className="lk-ps-subtab"
              data-skeleton="subtab"
              data-active={tab.active ? "true" : undefined}
            >
              <Skeleton width={tab.width} height={13} radius={4} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function MetaNoteSkeleton() {
  return (
    <div className="lk-ps-meta-note" data-skeleton="meta-note" aria-hidden="true">
      <Skeleton width={64} height={20} radius={6} />
      <Skeleton width="56%" height={12} radius={4} />
    </div>
  );
}

function DashboardOverviewBody() {
  return (
    <div className="lk-ps-stack-6">
      {/* 欢迎栏 + 状态胶囊 + 3 按钮 */}
      <div className="lk-ps-welcome-row">
        <div className="lk-skeleton-stack" style={{ gap: 8, maxWidth: 440 }}>
          <div className="lk-ps-inline-row" style={{ gap: 10 }}>
            <Skeleton width={206} height={24} radius={6} />
            <Skeleton width={68} height={22} radius={999} />
          </div>
          <Skeleton width={320} height={13} radius={5} />
        </div>
        <div className="lk-ps-inline-row lk-ps-wrap">
          <Skeleton width={88} height={36} radius={8} />
          <Skeleton width={88} height={36} radius={8} />
          <Skeleton width={92} height={36} radius={8} />
        </div>
      </div>

      {/* 满宽 4 列连体 KPI 条 */}
      <KpiStripSkeleton cols={4} />

      {/* 开放式黄金比例双栏台账（左 8 列无框近期资源台账，右 4 列左竖线分隔配额与快捷创建） */}
      <div className="lk-ps-dash-split">
        {/* 左 8 列：无框近期资源台账（4 行） */}
        <section className="lk-ps-dash-ledger">
          <div className="lk-ps-dash-ledger-head lk-ps-inline-spread">
            <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 280 }}>
              <Skeleton width={96} height={15} radius={5} />
              <Skeleton width={240} height={12} radius={5} />
            </div>
            <div className="lk-ps-inline-row">
              <Skeleton width={68} height={32} radius={8} />
              <Skeleton width={76} height={32} radius={8} />
            </div>
          </div>
          <div className="lk-ps-dash-ledger-rows">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="lk-ps-dash-ledger-row">
                <Skeleton width={32} height={32} radius={8} />
                <div className="lk-ps-resource-main">
                  <div className="lk-ps-inline-row">
                    <Skeleton width={idx % 2 === 0 ? 156 : 192} height={14} radius={5} />
                    <Skeleton width={36} height={18} radius={6} />
                  </div>
                  <Skeleton width={idx % 2 === 0 ? 210 : 176} height={12} radius={5} />
                </div>
                <div className="lk-ps-inline-row lk-ps-resource-meta">
                  <Skeleton width={64} height={22} radius={999} />
                  <Skeleton width={84} height={12} radius={5} className="lk-ps-hide-sm" />
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* 右 4 列：左竖线分隔的无框配额消耗（4 条进度条）+ 快捷创建（2×2 磁贴） */}
        <div className="lk-ps-dash-aside">
          <section className="lk-ps-stack-4">
            <div className="lk-ps-inline-spread">
              <Skeleton width={88} height={15} radius={5} />
              <Skeleton width={56} height={13} radius={5} />
            </div>
            <div className="lk-ps-stack-35">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="lk-ps-quota-item">
                  <div className="lk-ps-inline-spread">
                    <Skeleton width={idx % 2 === 0 ? 84 : 96} height={12} radius={5} />
                    <Skeleton width={68} height={12} radius={5} />
                  </div>
                  <Skeleton width="100%" height={7} radius={999} />
                </div>
              ))}
            </div>
          </section>

          <section className="lk-ps-dash-quick">
            <div className="lk-ps-inline-spread">
              <Skeleton width={64} height={15} radius={5} />
              <Skeleton width={84} height={12} radius={5} />
            </div>
            <div className="lk-ps-quick-grid">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="lk-ps-quick-tile">
                  <Skeleton width={28} height={28} radius={7} />
                  <Skeleton width="60%" height={13} radius={5} />
                  <Skeleton width="84%" height={11} radius={5} />
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function DashboardAnalyticsBody() {
  return (
    <div className="lk-ps-stack-5">
      {/* 筛选控制工具栏 */}
      <div className="lk-ps-card lk-ps-toolbar-card">
        <div className="lk-ps-inline-row lk-ps-wrap" style={{ gap: 10 }}>
          <Skeleton width={208} height={34} radius={9} />
          <Skeleton width={104} height={34} radius={8} />
          <Skeleton width={168} height={34} radius={8} />
          <Skeleton width={84} height={20} radius={5} />
        </div>
        <div className="lk-ps-inline-row">
          <Skeleton width={132} height={12} radius={5} className="lk-ps-hide-md" />
          <Skeleton width={64} height={34} radius={8} />
          <Skeleton width={96} height={34} radius={8} />
        </div>
      </div>

      {/* 5 列连体 KPI 条 */}
      <KpiStripSkeleton cols={5} />

      {/* 2 列地球/地图舞台 + 底部状态条 */}
      <AnalyticsStageSkeleton showStatusBar />
    </div>
  );
}

function AdminOverviewBody() {
  return (
    <div className="lk-ps-stack-6">
      {/* 欢迎栏 + 2 按钮 + 8 项运行状态胶囊条 */}
      <div className="lk-ps-stack-35">
        <div className="lk-ps-welcome-row">
          <div className="lk-skeleton-stack" style={{ gap: 8, maxWidth: 380 }}>
            <Skeleton width={216} height={24} radius={6} />
            <Skeleton width={248} height={13} radius={5} />
          </div>
          <div className="lk-ps-inline-row">
            <Skeleton width={92} height={36} radius={8} />
            <Skeleton width={104} height={36} radius={8} />
          </div>
        </div>

        <div className="lk-runtime-bar" data-skeleton="true">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((idx) => (
            <div key={idx} className="lk-runtime-item">
              <Skeleton width={6} height={6} circle />
              <Skeleton width={28} height={12} radius={4} />
              <Skeleton width={idx % 2 === 0 ? 44 : 56} height={13} radius={4} />
            </div>
          ))}
        </div>
      </div>

      {/* 2 组满宽 4 列连体 KPI 条 */}
      <div className="lk-ps-stack-4">
        <KpiStripSkeleton cols={4} />
        <KpiStripSkeleton cols={4} />
      </div>

      {/* 1:1 等宽双栏卡片：左待办工单 + 右安全审计动态（均含头/列/底栏） */}
      <div className="lk-ps-admin-split">
        {[0, 1].map((colIdx) => (
          <section key={colIdx} className="lk-ps-card lk-ps-card-flush lk-ps-admin-col">
            <div className="lk-ps-panel-head lk-ps-inline-spread">
              <div className="lk-ps-inline-row" style={{ gap: 10 }}>
                <Skeleton width={28} height={28} radius={7} />
                <Skeleton width={colIdx === 0 ? 72 : 112} height={15} radius={5} />
              </div>
              <Skeleton width={52} height={13} radius={5} />
            </div>

            <div className="lk-ps-admin-list">
              {[0, 1, 2, 3, 4].map((rowIdx) => (
                <div key={rowIdx} className="lk-ps-admin-list-row">
                  <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: "66%" }}>
                    <Skeleton
                      width={rowIdx % 2 === 0 ? "78%" : "64%"}
                      height={14}
                      radius={5}
                    />
                    <Skeleton
                      width={colIdx === 0 ? 92 : 124}
                      height={12}
                      radius={5}
                    />
                  </div>
                  <div className="lk-ps-inline-row" style={{ gap: 12 }}>
                    {colIdx === 0 ? <Skeleton width={56} height={22} radius={999} /> : null}
                    <Skeleton width={76} height={12} radius={5} />
                  </div>
                </div>
              ))}
            </div>

            <div className="lk-ps-panel-foot lk-ps-inline-spread">
              <Skeleton width={108} height={12} radius={5} />
              <Skeleton width={76} height={12} radius={5} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function TablePageBody({ isAdmin }: { isAdmin: boolean }) {
  return (
    <div className="lk-ps-stack-5">
      {/* 筛选工具栏 */}
      <div className="lk-ps-card lk-ps-toolbar-card">
        <div className="lk-ps-inline-row lk-ps-wrap" style={{ gap: 10, flex: "1 1 320px" }}>
          <Skeleton width={220} height={36} radius={8} />
          <Skeleton width={120} height={36} radius={8} />
          <Skeleton width={120} height={36} radius={8} />
        </div>
        <div className="lk-ps-inline-row">
          <Skeleton width={80} height={36} radius={8} />
          <Skeleton width={isAdmin ? 96 : 108} height={36} radius={8} />
        </div>
      </div>

      {/* 满宽数据表卡片 */}
      <div className="lk-ps-card lk-ps-card-flush">
        <div className="lk-ps-table-head">
          <Skeleton width={112} height={12} radius={5} />
          <Skeleton width={72} height={12} radius={5} />
          <Skeleton width={68} height={12} radius={5} />
          <Skeleton width={84} height={12} radius={5} className="lk-ps-hide-sm" />
          <Skeleton width={48} height={12} radius={5} />
        </div>
        {[0, 1, 2, 3, 4, 5].map((idx) => (
          <div key={idx} className="lk-ps-table-row">
            <div className="lk-skeleton-stack" style={{ gap: 6 }}>
              <Skeleton width={idx % 2 === 0 ? "72%" : "58%"} height={14} radius={5} />
              <Skeleton width={idx % 2 === 0 ? "48%" : "62%"} height={11} radius={5} />
            </div>
            <Skeleton width={68} height={22} radius={999} />
            <Skeleton width={idx % 2 === 0 ? 76 : 64} height={13} radius={5} />
            <Skeleton width={96} height={12} radius={5} className="lk-ps-hide-sm" />
            <Skeleton width={62} height={28} radius={6} />
          </div>
        ))}
      </div>
    </div>
  );
}

function AdminSettingsGeneralBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <MetaNoteSkeleton />
      <BrandAssetsGridSkeleton count={3} />
      <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
    </div>
  );
}

function AdminSettingsTemplatesBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <div className="lk-ps-tpl-toolbar" aria-hidden="true">
        <div className="lk-ps-inline-row lk-ps-wrap" style={{ gap: 8 }}>
          <Skeleton width={220} height={36} radius={8} />
          <Skeleton width={136} height={36} radius={8} />
        </div>
        <div className="lk-ps-inline-row">
          <Skeleton width={88} height={24} radius={999} />
          <Skeleton width={96} height={32} radius={8} />
        </div>
      </div>
      <div className="lk-ps-tpl-grid" data-skeleton="templates-workbench" aria-hidden="true">
        {/* 左栏：模板目录列表 */}
        <section className="lk-ps-tpl-list">
          <div className="lk-ps-tpl-list-head">
            <Skeleton width="100%" height={34} radius={8} />
            <Skeleton width="100%" height={34} radius={8} />
          </div>
          {[0, 1, 2, 3, 4, 5, 6].map((idx) => (
            <div key={idx} className="lk-ps-tpl-list-item">
              <div className="lk-ps-inline-spread">
                <Skeleton width={idx % 2 === 0 ? 112 : 96} height={13} radius={4} />
                {idx === 0 ? <Skeleton width={46} height={18} radius={999} /> : null}
              </div>
              <Skeleton width="82%" height={11} radius={4} />
              <Skeleton width="58%" height={10} radius={4} />
            </div>
          ))}
        </section>

        {/* 中栏：模板编辑表单 */}
        <section className="lk-ps-tpl-editor">
          <div className="lk-ps-inline-spread">
            <Skeleton width={132} height={15} radius={5} />
            <Skeleton width={76} height={22} radius={999} />
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={68} height={12} radius={4} />
            <Skeleton width="100%" height={38} radius={8} />
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={84} height={12} radius={4} />
            <Skeleton width="100%" height={164} radius={8} />
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={80} height={12} radius={4} />
            <Skeleton width="100%" height={116} radius={8} />
          </div>
          <div className="lk-ps-split-actions">
            <Skeleton width={96} height={34} radius={8} />
            <Skeleton width={84} height={34} radius={8} />
          </div>
        </section>

        {/* 右栏：实时 HTML / 纯文本预览 */}
        <section className="lk-ps-tpl-preview">
          <div className="lk-ps-tpl-preview-head">
            <Skeleton width={144} height={28} radius={7} />
            <Skeleton width={96} height={28} radius={7} />
          </div>
          <div className="lk-ps-tpl-preview-subject">
            <Skeleton width="68%" height={12} radius={4} />
          </div>
          <div className="lk-ps-tpl-preview-canvas">
            <Skeleton width="42%" height={16} radius={5} />
            <Skeleton width="100%" height={12} lines={4} gap={10} radius={4} />
            <Skeleton width={128} height={34} radius={8} />
            <Skeleton width="100%" height={12} lines={2} gap={8} radius={4} />
          </div>
        </section>
      </div>
    </div>
  );
}

function AdminSettingsPlansBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <div className="lk-ps-collapsible-bar" aria-hidden="true">
        <div className="lk-ps-inline-row">
          <Skeleton width={16} height={16} radius={4} />
          <Skeleton width={148} height={14} radius={5} />
          <Skeleton width={76} height={20} radius={999} />
        </div>
        <Skeleton width={84} height={28} radius={7} />
      </div>
      <div className="lk-ps-plan-grid" data-skeleton="plan-grid" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((idx) => (
          <div key={idx} className="lk-ps-choice-card" data-active={idx === 0 ? "true" : undefined}>
            <Skeleton width={68} height={14} radius={5} />
            <Skeleton width={88} height={12} radius={4} />
            <Skeleton width={72} height={11} radius={4} />
          </div>
        ))}
      </div>
      <div className="lk-ps-divider" />
      <SplitSectionSkeleton sections={1} fieldsPerSection={6} gridCols={2} />
    </div>
  );
}

function AdminSettingsPromosBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <div className="lk-ps-promo-grid" data-skeleton="promo-grid" aria-hidden="true">
        {Array.from({ length: 10 }, (_, idx) => (
          <div key={idx} className="lk-ps-choice-card" data-active={idx === 0 ? "true" : undefined}>
            <div className="lk-ps-inline-spread" style={{ width: "100%" }}>
              <Skeleton width={idx % 2 === 0 ? 64 : 74} height={14} radius={5} />
              <Skeleton width={42} height={18} radius={999} />
            </div>
            <Skeleton width="76%" height={11} radius={4} />
          </div>
        ))}
      </div>
      <div className="lk-ps-divider" />
      <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
    </div>
  );
}

function AdminSettingsUpgradeBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <KpiStripSkeleton cols={5} />
      <div className="lk-ps-split-7-5" aria-hidden="true">
        {/* 左 7 列：升级操作区 */}
        <section className="lk-ps-stack-4">
          <div className="lk-ps-inline-spread lk-ps-wrap">
            <Skeleton width={196} height={32} radius={8} />
            <Skeleton width={88} height={32} radius={8} />
          </div>
          <div className="lk-ps-split-fields-2">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="lk-form-skeleton-field">
                <Skeleton width={idx % 2 === 0 ? 88 : 108} height={12} radius={4} />
                <Skeleton width="100%" height={40} radius={8} />
              </div>
            ))}
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={116} height={12} radius={4} />
            <Skeleton width="100%" height={40} radius={8} />
          </div>
          <div className="lk-ps-split-actions">
            <Skeleton width={112} height={36} radius={8} />
            <Skeleton width={92} height={36} radius={8} />
          </div>
        </section>

        {/* 右 5 列：执行记录与历史回滚 */}
        <aside className="lk-ps-detail-pane">
          <div className="lk-ps-stack-3">
            <div className="lk-ps-inline-spread">
              <Skeleton width={104} height={14} radius={5} />
              <Skeleton width={56} height={20} radius={999} />
            </div>
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="lk-ps-history-row">
                <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                  <Skeleton width={idx % 2 === 0 ? "72%" : "60%"} height={13} radius={4} />
                  <Skeleton width="48%" height={11} radius={4} />
                </div>
                <Skeleton width={52} height={20} radius={999} />
              </div>
            ))}
          </div>
          <div className="lk-ps-divider" />
          <div className="lk-ps-stack-3">
            <Skeleton width={124} height={14} radius={5} />
            {[0, 1].map((idx) => (
              <div key={idx} className="lk-ps-history-row">
                <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                  <Skeleton width="66%" height={13} radius={4} />
                  <Skeleton width="44%" height={11} radius={4} />
                </div>
                <Skeleton width={68} height={26} radius={6} />
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}

function AdminSettingsLegalBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <div className="lk-ps-inline-spread lk-ps-wrap" aria-hidden="true">
        <Skeleton width={216} height={34} radius={9} />
        <Skeleton width={96} height={24} radius={999} />
      </div>
      <div className="lk-ps-doc-tabs" data-skeleton="legal-doc-tabs" aria-hidden="true">
        {[64, 72, 68, 76, 62, 70, 68, 60, 74].map((w, idx) => (
          <div
            key={idx}
            className="lk-ps-doc-tab"
            data-active={idx === 0 ? "true" : undefined}
          >
            <Skeleton width={6} height={6} circle />
            <Skeleton width={w} height={12} radius={4} />
          </div>
        ))}
      </div>
      <div className="lk-ps-divider" />
      <div className="lk-ps-split-7-5" aria-hidden="true">
        <section className="lk-ps-stack-4">
          <div className="lk-ps-split-fields-2">
            {[0, 1].map((idx) => (
              <div key={idx} className="lk-form-skeleton-field">
                <Skeleton width={80} height={12} radius={4} />
                <Skeleton width="100%" height={40} radius={8} />
              </div>
            ))}
          </div>
          <div className="lk-form-skeleton-field">
            <Skeleton width={96} height={12} radius={4} />
            <Skeleton width="100%" height={220} radius={8} />
          </div>
          <div className="lk-ps-split-actions">
            <Skeleton width={108} height={36} radius={8} />
            <Skeleton width={84} height={36} radius={8} />
          </div>
        </section>
        <aside className="lk-ps-detail-pane">
          <Skeleton width={96} height={14} radius={5} />
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="lk-ps-history-row">
              <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                <Skeleton width="58%" height={13} radius={4} />
                <Skeleton width="76%" height={11} radius={4} />
              </div>
              <Skeleton width={52} height={22} radius={999} />
            </div>
          ))}
        </aside>
      </div>
    </div>
  );
}

function AdminSettingsCaptchaBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <MetaNoteSkeleton />
      <div className="lk-ps-split-stack" aria-hidden="true">
        <section className="lk-ps-split-section">
          <div className="lk-ps-split-aside">
            <AsideHeadingSkeleton lines={2} />
          </div>
          <div className="lk-ps-split-body">
            <div className="lk-ps-provider-grid" data-skeleton="captcha-providers">
              {[0, 1, 2, 3, 4, 5].map((idx) => (
                <div
                  key={idx}
                  className="lk-ps-provider-card"
                  data-active={idx === 0 ? "true" : undefined}
                >
                  <Skeleton width={16} height={16} circle />
                  <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                    <Skeleton width={idx % 2 === 0 ? 116 : 98} height={14} radius={4} />
                    <Skeleton width="92%" height={11} radius={4} />
                    <Skeleton width="66%" height={11} radius={4} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
      <div className="lk-ps-divider" />
      <SplitSectionSkeleton sections={1} fieldsPerSection={2} gridCols={2} />
    </div>
  );
}

function AdminFlagsBody() {
  return (
    <div className="lk-ps-stack-5">
      <div className="lk-ps-tpl-toolbar" aria-hidden="true">
        <div className="lk-ps-inline-row lk-ps-wrap" style={{ gap: 8 }}>
          <Skeleton width={82} height={24} radius={999} />
          <Skeleton width={82} height={24} radius={999} />
          <Skeleton width={82} height={24} radius={999} />
        </div>
        <Skeleton width={80} height={32} radius={8} />
      </div>
      <MetaNoteSkeleton />
      <div className="lk-ps-split-stack" data-skeleton="split-section" aria-hidden="true">
        {[0, 1, 2].map((groupIdx) => (
          <section key={groupIdx} className="lk-ps-split-section">
            <div className="lk-ps-split-aside">
              <AsideHeadingSkeleton lines={2} />
              <Skeleton width={68} height={12} radius={4} />
            </div>
            <div className="lk-ps-toggle-list">
              {[0, 1, 2].map((rowIdx) => (
                <div key={rowIdx} className="lk-ps-toggle-row">
                  <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: "74%" }}>
                    <div className="lk-ps-inline-row">
                      <Skeleton width={rowIdx % 2 === 0 ? 128 : 108} height={14} radius={4} />
                      <Skeleton width={52} height={20} radius={999} />
                    </div>
                    <Skeleton width="88%" height={12} radius={4} />
                  </div>
                  <Skeleton width={38} height={22} radius={999} />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function AdminSettingsDefaultBody({
  variant,
  pathname,
}: {
  variant: PageSkeletonVariant;
  pathname?: string;
}) {
  return (
    <div className="lk-ps-stack-5">
      <AdminSettingsSubtabsSkeleton variant={variant} pathname={pathname} />
      <MetaNoteSkeleton />
      <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
    </div>
  );
}

function DashboardSettingsBody({ pathname }: { pathname?: string }) {
  return (
    <div className="lk-ps-stack-5">
      <DashboardSettingsSubtabsSkeleton pathname={pathname} />
      <SplitSectionSkeleton sections={2} fieldsPerSection={3} gridCols={1} />
    </div>
  );
}

/** 1:1 真实外壳整页骨架（严格匹配 Dashboard 与 Admin 的 Inset Panel 架构、侧栏分组、顶栏与 16 种业务变体） */
export function PageSkeleton({
  variant = "dashboard",
  pathname,
  label = "正在加载页面…",
  className,
}: PageSkeletonProps) {
  const isAdmin = variant.startsWith("admin");
  const navGroups = isAdmin ? ADMIN_NAV_GROUPS : DASH_NAV_GROUPS;

  const renderBody = () => {
    switch (variant) {
      case "dashboard":
        return <DashboardOverviewBody />;
      case "dashboard-analytics":
        return <DashboardAnalyticsBody />;
      case "dashboard-billing":
        return <BillingPageSkeleton />;
      case "dashboard-table":
        return <TablePageBody isAdmin={false} />;
      case "dashboard-settings":
        return <DashboardSettingsBody pathname={pathname} />;
      case "admin":
        return <AdminOverviewBody />;
      case "admin-table":
        return <TablePageBody isAdmin={true} />;
      case "admin-settings-general":
        return <AdminSettingsGeneralBody variant={variant} pathname={pathname} />;
      case "admin-settings-templates":
        return <AdminSettingsTemplatesBody variant={variant} pathname={pathname} />;
      case "admin-settings-plans":
        return <AdminSettingsPlansBody variant={variant} pathname={pathname} />;
      case "admin-settings-promos":
        return <AdminSettingsPromosBody variant={variant} pathname={pathname} />;
      case "admin-settings-upgrade":
        return <AdminSettingsUpgradeBody variant={variant} pathname={pathname} />;
      case "admin-settings-legal":
        return <AdminSettingsLegalBody variant={variant} pathname={pathname} />;
      case "admin-settings-captcha":
        return <AdminSettingsCaptchaBody variant={variant} pathname={pathname} />;
      case "admin-flags":
        return <AdminFlagsBody />;
      case "admin-settings":
        return <AdminSettingsDefaultBody variant={variant} pathname={pathname} />;
    }
  };

  return (
    <div
      className={cn("lk-page-skeleton", className)}
      data-shell={isAdmin ? "admin" : "dashboard"}
      data-variant={variant}
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      {/* 左侧无硬线融合侧栏 */}
      <aside className="lk-ps-aside" aria-hidden="true">
        <div className="lk-ps-aside-head">
          <div className="lk-ps-brand">
            <Skeleton width={isAdmin ? 20 : 22} height={isAdmin ? 20 : 22} radius={6} />
            <Skeleton width={isAdmin ? 68 : 74} height={16} radius={5} className="lk-ps-brand-text" />
            <Skeleton width={isAdmin ? 28 : 36} height={12} radius={4} className="lk-ps-brand-text" />
          </div>
        </div>

        {/* Dashboard 独有工作空间切换盒 */}
        {!isAdmin ? (
          <div className="lk-ps-ws-wrap">
            <div className="lk-ps-ws-box">
              <div className="lk-ps-inline-spread">
                <Skeleton width={48} height={11} radius={4} />
                <Skeleton width={44} height={11} radius={4} />
              </div>
              <Skeleton width="100%" height={32} radius={7} />
            </div>
          </div>
        ) : null}

        <nav className="lk-ps-nav">
          {navGroups.map((group, gIdx) => (
            <div key={gIdx} className="lk-ps-nav-group">
              {!isAdmin && gIdx > 0 ? <div className="lk-ps-nav-divider" /> : null}
              <div className="lk-ps-nav-group-label">
                <Skeleton width={group.labelWidth} height={11} radius={4} />
              </div>
              <div className="lk-ps-nav-list">
                {group.items.map((item, iIdx) => {
                  const active = isNavActive(variant, navGroups, gIdx, iIdx, pathname);
                  return (
                    <div
                      key={item.label}
                      className="lk-ps-nav-item"
                      data-active={active ? "true" : undefined}
                      data-nav-label={item.label}
                      aria-label={item.label}
                    >
                      <Skeleton width={isAdmin ? 15 : 17} height={isAdmin ? 15 : 17} radius={5} />
                      <Skeleton width={item.width} height={13} radius={5} className="lk-ps-nav-item-label" />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="lk-ps-aside-foot">
          <Skeleton width={isAdmin ? 52 : 92} height={12} radius={4} className="lk-ps-aside-foot-text" />
          <Skeleton width={isAdmin ? 38 : 46} height={20} radius={6} className="lk-ps-aside-foot-text" />
        </div>
      </aside>

      {/* 右侧圆角 Inset Panel */}
      <div className="lk-ps-main-col" aria-hidden="true">
        <div className="lk-ps-panel">
          <header className="lk-ps-topbar">
            <div className="lk-ps-topbar-left">
              <Skeleton width={36} height={36} radius={8} className="lk-ps-mobile-trigger" />
              <div className="lk-skeleton-stack" style={{ gap: 5, maxWidth: 280 }}>
                <Skeleton width={104} height={15} radius={5} />
                <Skeleton width={184} height={11} radius={4} />
              </div>
            </div>
            <div className="lk-ps-topbar-right">
              <div className="lk-ps-user-pill">
                <Skeleton width={22} height={22} circle />
                <Skeleton width={isAdmin ? 84 : 96} height={12} radius={4} />
              </div>
              <Skeleton width={36} height={36} radius={8} />
              <Skeleton width={36} height={36} radius={8} />
              <Skeleton width={56} height={36} radius={8} />
            </div>
          </header>

          <main className="lk-ps-content">{renderBody()}</main>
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
      <Skeleton className="lk-captcha-skeleton-input" height={44} radius={8} />
      <Skeleton className="lk-captcha-skeleton-img" width={128} height={44} radius={8} />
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
