import { useEffect, useMemo, useState } from "react";
import { Skeleton, StatusBadge } from "@linketic/ui";
import { resolveSafeAppOrigin } from "../lib/meta";
import type { PromoPresetMeta } from "../lib/promos";

interface PublicPromoData {
  slug: string;
  name?: string;
  active: boolean;
  status: "active" | "upcoming" | "ended" | "inactive" | string;
  theme?: string;
  badge?: string;
  headline?: string;
  subheadline?: string;
  description?: string;
  highlights?: string[];
  rules?: string[];
  starts_at?: string;
  ends_at?: string;
  discount_pct?: number;
  plan_prices?: Record<string, Record<string, Record<string, number>>>;
}

interface PlanLimits {
  creations?: number | string | null;
  bytes_stored?: number | string | null;
  bytes_file?: number | string | null;
  bytes_egress?: number | string | null;
  domains?: number | string | null;
  bio?: number | string | null;
  days?: number | string | null;
  seats?: number | string | null;
  rpm?: number | string | null;
  smart?: boolean | string;
  hide_brand?: boolean | string;
  csv?: boolean | string;
}

interface PlanItem {
  id: string;
  tier: string;
  prices?: Record<string, { month?: number; year?: number }>;
  limits?: PlanLimits;
}

const TIER_NAME_ZH: Record<string, string> = {
  lite: "轻量版",
  pro: "专业版",
  business: "商业版",
};

const TIER_DESC_ZH: Record<string, string> = {
  lite: "适合个人创作者与轻量化分享需求",
  pro: "适合增长团队与品牌自定义域名运营",
  business: "适合高频分发、多域名与协作团队",
};

function formatMoney(minor: number, currency: "CNY" | "USD"): string {
  const major = minor / 100;
  const formatted = Number.isInteger(major)
    ? new Intl.NumberFormat("zh-CN").format(major)
    : major.toFixed(2);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** 兼容服务端返回数字、数字字符串、"unlimited" 或 null（不限），undefined 视为未提供 */
function parseLimitValue(raw: unknown): number | "unlimited" | null {
  if (raw === undefined) return null;
  if (raw === null) return "unlimited";
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 0 ? "unlimited" : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return null;
    if (trimmed === "unlimited" || trimmed === "null") return "unlimited";
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed < 0 ? "unlimited" : parsed;
    }
  }
  return null;
}

/** 与定价页保持一致的十进制存储空间格式化 */
function formatBytesLimit(raw: unknown): string | null {
  const val = parseLimitValue(raw);
  if (val === null) return null;
  if (val === "unlimited") return "不限存储空间";
  if (val >= 1_000_000_000_000) return `${trimNum(val / 1_000_000_000_000)} TB 存储空间`;
  if (val >= 1_000_000_000) return `${trimNum(val / 1_000_000_000)} GB 存储空间`;
  if (val >= 1_000_000) return `${trimNum(val / 1_000_000)} MB 存储空间`;
  if (val >= 1_000) return `${trimNum(val / 1_000)} KB 存储空间`;
  return `${val} B 存储空间`;
}

function formatCountLimit(
  raw: unknown,
  suffix: string,
  unlimitedLabel: string,
): string | null {
  const val = parseLimitValue(raw);
  if (val === null) return null;
  if (val === "unlimited") return unlimitedLabel;
  return `${new Intl.NumberFormat("zh-CN").format(val)}${suffix}`;
}

function formatDateZh(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

interface CountdownParts {
  days: string;
  hours: string;
  minutes: string;
  seconds: string;
}

function getCountdownParts(targetIso?: string, nowMs = Date.now()): CountdownParts | null {
  if (!targetIso) return null;
  const target = new Date(targetIso).getTime();
  if (!Number.isFinite(target) || target <= nowMs) return null;
  const diffSec = Math.floor((target - nowMs) / 1000);
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;
  return {
    days: String(days).padStart(2, "0"),
    hours: String(hours).padStart(2, "0"),
    minutes: String(minutes).padStart(2, "0"),
    seconds: String(seconds).padStart(2, "0"),
  };
}

/** 贴合 9 大节日时节气氛的克制几何 SVG 氛围纹样（纯装饰，aria-hidden） */
function PromoMotif({ theme }: { theme: string }) {
  switch (theme) {
    case "new-year":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <circle cx="670" cy="48" r="148" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" />
          <circle cx="670" cy="48" r="96" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" strokeDasharray="4 6" />
          <path d="M670 -60V156M562 48H778" stroke="currentColor" strokeOpacity="0.1" strokeWidth="1" />
          <path d="M-20 260C160 190 360 290 560 205C680 155 760 185 830 140" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1.2" />
          <circle cx="146" cy="96" r="3" fill="currentColor" fillOpacity="0.32" />
          <circle cx="560" cy="205" r="3.5" fill="currentColor" fillOpacity="0.36" />
        </svg>
      );
    case "spring-festival":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <g stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.2">
            <rect x="76" y="40" width="44" height="58" rx="22" />
            <path d="M98 18V40M86 98H110M98 98V122" />
            <rect x="688" y="28" width="52" height="68" rx="26" />
            <path d="M714 0V28M700 96H728M714 96V128" />
          </g>
          <path d="M40 280C150 250 230 296 340 268C450 240 560 296 675 262C730 246 775 258 810 248" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1.2" />
          <path d="M180 62l6-6 6 6-6 6-6-6Z" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.1" />
          <path d="M618 118l7-7 7 7-7 7-7-7Z" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.1" />
        </svg>
      );
    case "618":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <path d="M-20 270L240 120M80 310L390 130M480 280L790 100M580 310L840 160" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1.2" />
          <path d="M60 220L210 133M610 140L755 56" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="610" cy="140" r="3" fill="currentColor" fillOpacity="0.38" />
          <circle cx="240" cy="120" r="3" fill="currentColor" fillOpacity="0.3" />
        </svg>
      );
    case "national-day":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <circle cx="400" cy="40" r="240" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1" />
          <circle cx="400" cy="40" r="165" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1" strokeDasharray="3 7" />
          <path d="M126 78l4 10 11 1-8 7 2 11-9-6-9 6 2-11-8-7 11-1 4-10Z" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.2" fill="currentColor" fillOpacity="0.1" />
          <path d="M668 62l5 12 13 1-10 8 3 13-11-7-11 7 3-13-10-8 13-1 5-12Z" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.2" fill="currentColor" fillOpacity="0.1" />
          <path d="M632 108l2.2 5.2 5.6.4-4.2 3.6 1.3 5.5-4.9-3-4.9 3 1.3-5.5-4.2-3.6 5.6-.4 2.2-5.2Z" fill="currentColor" fillOpacity="0.22" />
          <path d="M168 122l2.2 5.2 5.6.4-4.2 3.6 1.3 5.5-4.9-3-4.9 3 1.3-5.5-4.2-3.6 5.6-.4 2.2-5.2Z" fill="currentColor" fillOpacity="0.22" />
        </svg>
      );
    case "double-11":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <g stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.2">
            <rect x="64" y="54" width="16" height="106" rx="4" transform="skewX(-14)" />
            <rect x="94" y="54" width="16" height="106" rx="4" transform="skewX(-14)" />
            <rect x="698" y="42" width="18" height="122" rx="4" transform="skewX(-14)" />
            <rect x="730" y="42" width="18" height="122" rx="4" transform="skewX(-14)" />
          </g>
          <path d="M0 245L800 185" stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
        </svg>
      );
    case "black-friday":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <path d="M0 64H800M0 128H800M0 192H800M0 256H800" stroke="currentColor" strokeOpacity="0.11" strokeWidth="1" />
          <path d="M120 0V320M280 0V320M520 0V320M680 0V320" stroke="currentColor" strokeOpacity="0.09" strokeWidth="1" />
          <path d="M60 280L260 20L320 20L120 280Z" fill="currentColor" fillOpacity="0.05" />
          <path d="M540 300L720 0L770 0L590 300Z" fill="currentColor" fillOpacity="0.06" />
        </svg>
      );
    case "cyber-monday":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <g fill="currentColor" fillOpacity="0.24">
            {[60, 100, 140, 660, 700, 740].map((cx) =>
              [48, 88, 128, 168].map((cy) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.8" />),
            )}
          </g>
          <path d="M40 220H170L210 180H260M760 98H630L590 138H540" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.2" />
          <circle cx="260" cy="180" r="3" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.2" />
          <circle cx="540" cy="138" r="3" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.2" />
        </svg>
      );
    case "christmas":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <g stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.2" strokeLinecap="round">
            <path d="M112 52V104M86 78H138M94 60L130 96M130 60L94 96" />
            <path d="M688 76V140M656 108H720M666 86L710 130M710 86L666 130" />
            <path d="M622 36V62M609 49H635M613 40L631 58M631 40L613 58" />
          </g>
          <circle cx="192" cy="126" r="3" fill="currentColor" fillOpacity="0.2" />
          <circle cx="604" cy="168" r="2.5" fill="currentColor" fillOpacity="0.2" />
          <path d="M0 280C220 245 580 245 800 280" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1.2" />
        </svg>
      );
    case "special":
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <circle cx="400" cy="148" r="236" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1" />
          <circle cx="400" cy="148" r="172" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1" strokeDasharray="3 8" />
          <ellipse cx="400" cy="148" rx="318" ry="96" stroke="currentColor" strokeOpacity="0.15" strokeWidth="1" transform="rotate(-11 400 148)" />
          <path d="M138 68l3.6 10.4L152 82l-10.4 3.6L138 96l-3.6-10.4L124 82l10.4-3.6L138 68Z" fill="currentColor" fillOpacity="0.26" />
          <path d="M664 114l4.2 11.8L680 130l-11.8 4.2L664 146l-4.2-11.8L648 130l11.8-4.2L664 114Z" fill="currentColor" fillOpacity="0.3" />
          <path d="M618 48l2.2 6.2 6.2 2.2-6.2 2.2-2.2 6.2-2.2-6.2-6.2-2.2 6.2-2.2 2.2-6.2Z" fill="currentColor" fillOpacity="0.22" />
          <g fill="currentColor" fillOpacity="0.2">
            {[84, 114, 696, 726].map((cx) =>
              [186, 214, 242].map((cy) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.5" />),
            )}
          </g>
        </svg>
      );
    case "anniversary":
    default:
      return (
        <svg className="promo-motif" viewBox="0 0 800 320" fill="none" aria-hidden="true">
          <ellipse cx="400" cy="150" rx="310" ry="118" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" transform="rotate(-6 400 150)" />
          <ellipse cx="400" cy="150" rx="220" ry="82" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1" strokeDasharray="5 7" transform="rotate(5 400 150)" />
          <circle cx="150" cy="96" r="3" fill="currentColor" fillOpacity="0.34" />
          <circle cx="654" cy="112" r="3.5" fill="currentColor" fillOpacity="0.34" />
          <path d="M622 52l3 8 8 3-8 3-3 8-3-8-8-3 8-3 3-8Z" fill="currentColor" fillOpacity="0.26" />
        </svg>
      );
  }
}

export interface PromoLandingProps {
  preset: PromoPresetMeta;
  appOrigin: string;
}

export function PromoLanding({ preset, appOrigin }: PromoLandingProps) {
  const [promo, setPromo] = useState<PublicPromoData | null>(null);
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [currency, setCurrency] = useState<"CNY" | "USD">("CNY");
  const [period, setPeriod] = useState<"month" | "year">("year");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);

  useEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
  }, [appOrigin]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    Promise.all([
      fetch(`/api/v1/promos/${encodeURIComponent(preset.slug)}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      })
        .then(async (res): Promise<{ data: PublicPromoData | null; error: boolean }> => {
          // 404 代表活动不存在或未配置，按未开启处理；5xx 与其余异常视为加载故障
          if (res.status === 404) return { data: null, error: false };
          if (!res.ok) return { data: null, error: true };
          try {
            const json = (await res.json()) as unknown;
            if (!json || typeof json !== "object" || Array.isArray(json)) {
              return { data: null, error: true };
            }
            return { data: json as PublicPromoData, error: false };
          } catch {
            return { data: null, error: true };
          }
        })
        .catch(() => ({ data: null, error: true })),
      fetch("/api/v1/plans", { headers: { Accept: "application/json" } })
        .then(async (res) => {
          if (!res.ok) return [] as PlanItem[];
          const json = (await res.json()) as { items?: PlanItem[] };
          return Array.isArray(json?.items) ? json.items : [];
        })
        .catch(() => [] as PlanItem[]),
    ]).then(([promoResult, planList]) => {
      if (cancelled) return;
      setPromo(promoResult.data);
      setLoadError(promoResult.error);
      setPlans(planList);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [preset.slug, reloadSeq]);

  useEffect(() => {
    if (!promo?.active || !promo.ends_at) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [promo?.active, promo?.ends_at]);

  const isActive = Boolean(promo?.active && promo.status === "active");
  const theme = promo?.theme || preset.theme;
  const countdown = isActive ? getCountdownParts(promo?.ends_at, nowMs) : null;
  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");

  const paidPlans = useMemo(
    () =>
      plans.filter((p) => {
        const t = p.tier.toLowerCase();
        return t === "lite" || t === "pro" || t === "business";
      }),
    [plans],
  );

  const highlights =
    promo?.highlights && promo.highlights.length > 0
      ? promo.highlights
      : preset.defaultHighlights;
  const rules =
    promo?.rules && promo.rules.length > 0 ? promo.rules : preset.defaultRules;

  const statusText = (() => {
    if (loadError) return "加载失败";
    switch (promo?.status) {
      case "upcoming":
        return "即将开启";
      case "ended":
        return "已结束";
      case "active":
        return "限时进行中";
      default:
        return "暂未开启";
    }
  })();

  const statusTone = loadError
    ? "danger"
    : promo?.status === "active"
      ? "ok"
      : promo?.status === "upcoming"
        ? "brand"
        : "neutral";

  const buildCheckoutHref = (tier: string) => {
    const next = encodeURIComponent(
      `/?promo=${preset.slug}&plan=${tier}&period=${period}&currency=${currency}`,
    );
    return `${normalizedOrigin}/register?next=${next}`;
  };

  if (loading) {
    return (
      <section className={`promo-stage promo-theme-${theme}`}>
        <div className="promo-hero-card">
          <Skeleton width={120} height={24} radius={999} />
          <Skeleton width="62%" height={44} />
          <Skeleton width="46%" height={20} />
          <div style={{ display: "flex", gap: 10, marginTop: 8 }}>
            <Skeleton width={76} height={64} radius={12} />
            <Skeleton width={76} height={64} radius={12} />
            <Skeleton width={76} height={64} radius={12} />
            <Skeleton width={76} height={64} radius={12} />
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={`promo-stage promo-theme-${theme}`}>
      <div className="promo-hero-card">
        <PromoMotif theme={theme} />

        <div className="promo-hero-inner">
          <div className="promo-hero-badges">
            <span className="promo-motif-pill">{preset.motifLabel}</span>
            <StatusBadge tone={statusTone} dot={isActive} label={statusText} />
            {isActive && promo?.badge ? (
              <span className="promo-badge-chip">{promo.badge}</span>
            ) : null}
          </div>

          <h1 className="promo-title">
            {isActive && promo?.headline ? promo.headline : preset.defaultHeadline}
          </h1>
          <p className="promo-subtitle">
            {isActive && promo?.subheadline ? promo.subheadline : preset.defaultSubheadline}
          </p>

          {isActive ? (
            <>
              {countdown ? (
                <div className="promo-countdown-panel" aria-live="polite">
                  <span className="promo-countdown-eyebrow">距本次活动结束</span>
                  <div className="promo-countdown-grid">
                    <div className="promo-cd-cell">
                      <strong className="lk-tabular">{countdown.days}</strong>
                      <span>天</span>
                    </div>
                    <div className="promo-cd-cell">
                      <strong className="lk-tabular">{countdown.hours}</strong>
                      <span>时</span>
                    </div>
                    <div className="promo-cd-cell">
                      <strong className="lk-tabular">{countdown.minutes}</strong>
                      <span>分</span>
                    </div>
                    <div className="promo-cd-cell">
                      <strong className="lk-tabular">{countdown.seconds}</strong>
                      <span>秒</span>
                    </div>
                  </div>
                </div>
              ) : null}

              {promo?.starts_at || promo?.ends_at ? (
                <p className="promo-window-note lk-tabular">
                  活动时间：{formatDateZh(promo?.starts_at)} — {formatDateZh(promo?.ends_at)}
                </p>
              ) : null}

              <div className="promo-actions">
                <a
                  href={`${normalizedOrigin}/login?next=${encodeURIComponent(`/?promo=${preset.slug}`)}`}
                  className="lk-btn lk-btn-primary lk-btn-lg promo-cta-primary"
                >
                  <span className="lk-btn-label">登录控制台参与活动</span>
                </a>
                <a href="/pricing" className="lk-btn lk-btn-secondary lk-btn-lg promo-cta-secondary">
                  <span className="lk-btn-label">对比完整套餐配额</span>
                </a>
              </div>

              <div className="promo-meta-strip">
                <span>服务端实时核定折扣</span>
                <span aria-hidden="true">·</span>
                <span>老用户续费自动顺延</span>
                <span aria-hidden="true">·</span>
                <span>CNY / USD 双币透明账单</span>
              </div>
            </>
          ) : loadError ? (
            <div className="promo-inactive-box" role="alert">
              <p className="promo-inactive-text">
                暂时无法加载该活动的最新状态，可能是网络波动或服务繁忙，请稍后重试。
              </p>
              <div className="promo-actions">
                <button
                  type="button"
                  className="lk-btn lk-btn-primary lk-btn-lg promo-cta-primary"
                  onClick={() => setReloadSeq((n) => n + 1)}
                >
                  <span className="lk-btn-label">重试</span>
                </button>
                <a href="/pricing" className="lk-btn lk-btn-secondary lk-btn-lg promo-cta-secondary">
                  <span className="lk-btn-label">查看标准定价</span>
                </a>
              </div>
            </div>
          ) : (
            <div className="promo-inactive-box">
              <p className="promo-inactive-text">
                {promo?.status === "upcoming"
                  ? `本期活动预计于 ${formatDateZh(promo.starts_at) || preset.season} 开启，届时本页面将自动展示专属限时价格。`
                  : promo?.status === "ended"
                    ? "本次限时活动已结束，感谢关注。您仍可随时以标准透明定价订阅或升级工作空间。"
                    : "当前活动暂未开启。如您有订阅或扩容计划，欢迎直接查看标准定价方案。"}
              </p>
              <div className="promo-actions">
                <a href="/pricing" className="lk-btn lk-btn-primary lk-btn-lg promo-cta-primary">
                  <span className="lk-btn-label">查看标准定价</span>
                </a>
                <a href="/" className="lk-btn lk-btn-secondary lk-btn-lg promo-cta-secondary">
                  <span className="lk-btn-label">返回官网首页</span>
                </a>
              </div>
            </div>
          )}
        </div>
      </div>

      {isActive && paidPlans.length > 0 ? (
        <div className="promo-plans-section">
          <div className="promo-plans-head">
            <div>
              <h2 className="promo-section-title">本期活动套餐</h2>
              <p className="promo-section-desc">
                支持切换周期与币种实时预览，最终成交价以控制台下单时服务端核定账单为准。
              </p>
            </div>
            <div className="promo-switches">
              <div className="promo-seg-switch" role="group" aria-label="选择计费周期">
                <button
                  type="button"
                  className={period === "month" ? "is-active" : undefined}
                  onClick={() => setPeriod("month")}
                >
                  月付
                </button>
                <button
                  type="button"
                  className={period === "year" ? "is-active" : undefined}
                  onClick={() => setPeriod("year")}
                >
                  年付
                </button>
              </div>
              <div className="promo-seg-switch" role="group" aria-label="选择展示币种">
                <button
                  type="button"
                  className={currency === "CNY" ? "is-active" : undefined}
                  onClick={() => setCurrency("CNY")}
                >
                  CNY
                </button>
                <button
                  type="button"
                  className={currency === "USD" ? "is-active" : undefined}
                  onClick={() => setCurrency("USD")}
                >
                  USD
                </button>
              </div>
            </div>
          </div>

          <div className="promo-plans-grid">
            {paidPlans.map((plan) => {
              const tier = plan.tier.toLowerCase();
              const basePrice =
                plan.prices?.[currency]?.[period] ??
                plan.prices?.[currency.toLowerCase()]?.[period] ??
                0;
              const explicitPromo =
                promo?.plan_prices?.[tier]?.[currency]?.[period] ??
                promo?.plan_prices?.[tier]?.[currency.toLowerCase()]?.[period];
              const promoPrice =
                typeof explicitPromo === "number" && explicitPromo > 0
                  ? Math.min(explicitPromo, basePrice > 0 ? basePrice : explicitPromo)
                  : typeof promo?.discount_pct === "number" &&
                      promo.discount_pct >= 10 &&
                      promo.discount_pct < 100
                    ? Math.round((basePrice * promo.discount_pct) / 100)
                    : basePrice;
              const savedPct =
                basePrice > 0 && promoPrice < basePrice
                  ? Math.round(((basePrice - promoPrice) / basePrice) * 100)
                  : 0;
              const limits = plan.limits ?? {};
              const quotaLines = [
                formatCountLimit(limits.creations, " 条 / 月创建额度", "不限月创建额度"),
                formatBytesLimit(limits.bytes_stored),
                formatCountLimit(limits.domains, " 个自定义域名", "不限自定义域名"),
                formatCountLimit(limits.seats, " 个团队成员席位", "不限团队成员席位"),
              ].filter((x): x is string => Boolean(x));

              return (
                <article
                  key={plan.id}
                  className={`promo-plan-card${tier === "pro" ? " is-featured" : ""}`}
                >
                  {tier === "pro" ? (
                    <div className="promo-featured-bar">本期推荐</div>
                  ) : null}
                  <div className="promo-plan-head">
                    <div>
                      <h3>{TIER_NAME_ZH[tier] || plan.tier}</h3>
                      <p className="promo-plan-desc">{TIER_DESC_ZH[tier] || "按需扩容工作空间配额"}</p>
                    </div>
                    {savedPct > 0 ? (
                      <span className="promo-save-pill lk-tabular">省 {savedPct}%</span>
                    ) : null}
                  </div>
                  <div className="promo-plan-price">
                    <span className="lk-tabular promo-price-now">
                      {promoPrice > 0 ? formatMoney(promoPrice, currency) : "按实核算"}
                    </span>
                    <span className="promo-price-unit">
                      / {period === "year" ? "年" : "月"}
                    </span>
                  </div>
                  {basePrice > 0 && promoPrice < basePrice ? (
                    <div className="lk-tabular promo-price-old">
                      标准{period === "year" ? "年付" : "月付"} {formatMoney(basePrice, currency)}
                    </div>
                  ) : (
                    <div className="promo-price-note">以控制台实时账单报价为准</div>
                  )}

                  {quotaLines.length > 0 ? (
                    <ul className="promo-quota-list">
                      {quotaLines.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  ) : null}

                  <a
                    href={buildCheckoutHref(tier)}
                    className={`lk-btn ${tier === "pro" ? "lk-btn-primary" : "lk-btn-secondary"} lk-btn-md lk-btn-full promo-plan-btn`}
                  >
                    <span className="lk-btn-label">前往控制台选购</span>
                  </a>
                </article>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className={`promo-two-col${isActive ? "" : " is-single"}`}>
        {isActive && highlights.length > 0 ? (
          <div className="promo-info-card">
            <h2 className="promo-section-title">活动专属亮点</h2>
            <ul className="promo-list">
              {highlights.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="promo-info-card">
          <h2 className="promo-section-title">规则与保障</h2>
          <ul className="promo-list">
            {rules.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
