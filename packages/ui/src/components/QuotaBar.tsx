import { StatusBadge } from "./StatusBadge";
import { cn } from "../utils/cn";

export interface QuotaBarProps {
  /** 配额名称（例如：短链数量、文件存储） */
  label: string;
  /** 已确认使用量 */
  used: number;
  /** 进行中/预占量（与已用严格分开展示） */
  reserved?: number;
  /** 配额上限；0 或负数视为未限制/未配置 */
  limit: number;
  /** 自定义数值格式化函数（默认千分位整数） */
  formatValue?: (value: number) => string;
  /** 单位后缀（仅在未传 formatValue 时使用） */
  unit?: string;
  /** 接近上限告警阈值（0~1，默认 0.85） */
  warnRatio?: number;
  className?: string;
}

const defaultNumberFmt = new Intl.NumberFormat("zh-CN");

export function QuotaBar({
  label,
  used,
  reserved = 0,
  limit,
  formatValue,
  unit = "",
  warnRatio = 0.85,
  className,
}: QuotaBarProps) {
  const safeUsed = Math.max(0, used);
  const safeReserved = Math.max(0, reserved);
  const total = safeUsed + safeReserved;
  const hasLimit = Number.isFinite(limit) && limit > 0;

  const fmt = (val: number) => {
    if (formatValue) return formatValue(val);
    return `${defaultNumberFmt.format(val)}${unit ? ` ${unit}` : ""}`;
  };

  const ratio = hasLimit ? total / limit : 0;
  const state: "ok" | "warn" | "over" = !hasLimit
    ? "ok"
    : total > limit
      ? "over"
      : ratio >= warnRatio
        ? "warn"
        : "ok";

  const usedPct = hasLimit ? Math.min(100, (safeUsed / limit) * 100) : 0;
  const reservedPct = hasLimit
    ? Math.min(Math.max(0, 100 - usedPct), (safeReserved / limit) * 100)
    : 0;

  const remainingText = hasLimit
    ? total > limit
      ? `超出 ${fmt(total - limit)}`
      : `剩余 ${fmt(limit - total)}`
    : "无固定上限";

  const ariaLabel = hasLimit
    ? `${label}：已用 ${fmt(safeUsed)}，预占 ${fmt(safeReserved)}，上限 ${fmt(limit)}，${remainingText}`
    : `${label}：已用 ${fmt(safeUsed)}，预占 ${fmt(safeReserved)}，无固定上限`;

  return (
    <div className={cn("lk-quota", className)} data-state={state}>
      <div className="lk-quota-head">
        <span className="lk-quota-label">{label}</span>
        <span className="lk-quota-value lk-tabular">
          {hasLimit ? `${fmt(total)} / ${fmt(limit)}` : fmt(total)}
        </span>
      </div>

      <div
        className="lk-quota-track"
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={hasLimit ? limit : undefined}
        aria-valuenow={hasLimit ? Math.min(total, limit) : total}
        aria-valuetext={ariaLabel}
      >
        {hasLimit ? (
          <>
            <span className="lk-quota-used" style={{ width: `${usedPct}%` }} />
            {safeReserved > 0 ? (
              <span className="lk-quota-reserved" style={{ width: `${reservedPct}%` }} />
            ) : null}
          </>
        ) : null}
      </div>

      <div className="lk-quota-meta lk-tabular">
        <span className="lk-quota-legend">
          <span className="lk-quota-swatch lk-quota-swatch-used" aria-hidden="true" />
          <span>已用：{fmt(safeUsed)}</span>
        </span>
        <span className="lk-quota-legend">
          <span className="lk-quota-swatch lk-quota-swatch-reserved" aria-hidden="true" />
          <span>预占：{fmt(safeReserved)}</span>
        </span>
        <span>{remainingText}</span>
        {state === "over" ? (
          <StatusBadge tone="danger" label="已超额" icon="danger" />
        ) : state === "warn" ? (
          <StatusBadge tone="warn" label="接近上限" icon="warn" />
        ) : null}
      </div>
    </div>
  );
}
