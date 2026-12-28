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

/* -------- 1:1 真实外壳全站整页骨架（Dashboard / Admin × 8 种业务变体） -------- */
export type PageSkeletonVariant =
  | "dashboard"
  | "dashboard-analytics"
  | "dashboard-billing"
  | "dashboard-table"
  | "dashboard-settings"
  | "admin"
  | "admin-table"
  | "admin-settings";

export interface PageSkeletonProps {
  variant?: PageSkeletonVariant;
  label?: string;
  className?: string;
}

const DASH_NAV_GROUPS: ReadonlyArray<{
  labelWidth: number;
  items: readonly number[];
}> = [
  // 分发工作台（6 项）
  { labelWidth: 56, items: [68, 52, 60, 60, 60, 60] },
  // 空间与协作（6 项）
  { labelWidth: 56, items: [60, 60, 68, 72, 68, 60] },
  // 支持与账号（2 项）
  { labelWidth: 56, items: [60, 68] },
];

const ADMIN_NAV_GROUPS: ReadonlyArray<{
  labelWidth: number;
  items: readonly number[];
}> = [
  // 运营总览（2 项）
  { labelWidth: 48, items: [68, 56] },
  // 客户与资产（4 项）
  { labelWidth: 56, items: [56, 56, 56, 68] },
  // 风控与交易（4 项）
  { labelWidth: 56, items: [56, 56, 68, 56] },
  // 系统设置（3 项）
  { labelWidth: 48, items: [68, 68, 68] },
  // 运维与安全（5 项）
  { labelWidth: 56, items: [56, 56, 56, 56, 56] },
];

function isNavActive(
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
      return groupIndex === 3 && itemIndex === 0;
  }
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

      {/* 12 栅格 8:4 双栏 */}
      <div className="lk-ps-grid-8-4">
        {/* 左 8 列：近期资源资产（4 行） */}
        <section className="lk-ps-card lk-ps-card-flush">
          <div className="lk-ps-panel-head lk-ps-inline-spread">
            <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 280 }}>
              <Skeleton width={96} height={15} radius={5} />
              <Skeleton width={240} height={12} radius={5} />
            </div>
            <div className="lk-ps-inline-row">
              <Skeleton width={68} height={32} radius={8} />
              <Skeleton width={76} height={32} radius={8} />
            </div>
          </div>
          <div className="lk-ps-resource-rows">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="lk-ps-resource-row">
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

        {/* 右 4 列：空间配额消耗（4 条进度条）+ 快捷创建（2×2 磁贴） */}
        <div className="lk-ps-stack-5">
          <section className="lk-ps-card lk-ps-card-pad">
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

          <section className="lk-ps-card lk-ps-card-pad">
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

function SettingsPageBody() {
  return (
    <div className="lk-ps-stack-5">
      <SubtabsSkeleton count={4} />
      <div className="lk-ps-settings-split">
        <section className="lk-ps-card lk-ps-card-pad-lg">
          <div className="lk-skeleton-stack" style={{ gap: 6, maxWidth: 260 }}>
            <Skeleton width={132} height={17} radius={6} />
            <Skeleton width={230} height={12} radius={5} />
          </div>
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="lk-form-skeleton-field">
              <Skeleton width={idx % 2 === 0 ? 96 : 124} height={13} radius={5} />
              <Skeleton width="100%" height={42} radius={8} />
            </div>
          ))}
          <div className="lk-ps-divider" />
          <div className="lk-ps-inline-row">
            <Skeleton width={108} height={38} radius={8} />
            <Skeleton width={88} height={38} radius={8} />
          </div>
        </section>

        <section className="lk-ps-card lk-ps-card-pad-lg">
          <div className="lk-ps-inline-spread">
            <Skeleton width={120} height={16} radius={5} />
            <Skeleton width={64} height={22} radius={999} />
          </div>
          <Skeleton width="100%" height={13} lines={3} gap={10} radius={5} />
          <div className="lk-ps-divider" />
          <div className="lk-ps-stack-3">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="lk-ps-inline-spread">
                <Skeleton width={idx % 2 === 0 ? 112 : 96} height={13} radius={5} />
                <Skeleton width={76} height={13} radius={5} />
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

/** 1:1 真实外壳整页骨架（严格匹配 Dashboard 与 Admin 的 Inset Panel 架构、侧栏分组、顶栏与内容区） */
export function PageSkeleton({
  variant = "dashboard",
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
        return <SettingsPageBody />;
      case "admin":
        return <AdminOverviewBody />;
      case "admin-table":
        return <TablePageBody isAdmin={true} />;
      case "admin-settings":
        return <SettingsPageBody />;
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
                {group.items.map((w, iIdx) => {
                  const active = isNavActive(variant, gIdx, iIdx);
                  return (
                    <div
                      key={iIdx}
                      className="lk-ps-nav-item"
                      data-active={active ? "true" : undefined}
                    >
                      <Skeleton width={isAdmin ? 15 : 17} height={isAdmin ? 15 : 17} radius={5} />
                      <Skeleton width={w} height={13} radius={5} className="lk-ps-nav-item-label" />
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
