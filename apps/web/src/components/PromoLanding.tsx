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

interface PlanItem {
  id: string;
  tier: string;
  prices?: Record<string, { month?: number; year?: number }>;
}

const TIER_NAME_ZH: Record<string, string> = {
  lite: "轻量版",
  pro: "专业版",
  business: "商业版",
};

function formatMoney(minor: number, currency: "CNY" | "USD"): string {
  const major = minor / 100;
  const formatted = Number.isInteger(major)
    ? new Intl.NumberFormat("zh-CN").format(major)
    : major.toFixed(2);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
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

function formatCountdown(targetIso?: string, nowMs = Date.now()): string | null {
  if (!targetIso) return null;
  const target = new Date(targetIso).getTime();
  if (!Number.isFinite(target) || target <= nowMs) return null;
  const diffSec = Math.floor((target - nowMs) / 1000);
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;
  return `${days} 天 ${String(hours).padStart(2, "0")} 时 ${String(minutes).padStart(2, "0")} 分 ${String(seconds).padStart(2, "0")} 秒`;
}

export interface PromoLandingProps {
  preset: PromoPresetMeta;
  appOrigin: string;
}

export function PromoLanding({ preset, appOrigin }: PromoLandingProps) {
  const [promo, setPromo] = useState<PublicPromoData | null>(null);
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [currency, setCurrency] = useState<"CNY" | "USD">("CNY");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);

  useEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
  }, [appOrigin]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      fetch(`/api/v1/promos/${encodeURIComponent(preset.slug)}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      })
        .then(async (res) => (res.ok ? ((await res.json()) as PublicPromoData) : null))
        .catch(() => null),
      fetch("/api/v1/plans", { headers: { Accept: "application/json" } })
        .then(async (res) => {
          if (!res.ok) return [] as PlanItem[];
          const json = (await res.json()) as { items?: PlanItem[] };
          return Array.isArray(json?.items) ? json.items : [];
        })
        .catch(() => [] as PlanItem[]),
    ]).then(([promoData, planList]) => {
      if (cancelled) return;
      setPromo(promoData);
      setPlans(planList);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [preset.slug]);

  useEffect(() => {
    if (!promo?.active || !promo.ends_at) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [promo?.active, promo?.ends_at]);

  const isActive = Boolean(promo?.active && promo.status === "active");
  const theme = promo?.theme || preset.theme;
  const countdown = isActive ? formatCountdown(promo?.ends_at, nowMs) : null;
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
    promo?.highlights && promo.highlights.length > 0 ? promo.highlights : [];
  const rules =
    promo?.rules && promo.rules.length > 0 ? promo.rules : preset.defaultRules;

  const statusText = (() => {
    switch (promo?.status) {
      case "upcoming":
        return "即将开启";
      case "ended":
        return "活动已结束";
      case "active":
        return "限时进行中";
      default:
        return "暂未开启";
    }
  })();

  const statusTone =
    promo?.status === "active" ? "ok" : promo?.status === "upcoming" ? "brand" : "neutral";

  const buildCheckoutHref = (tier: string) => {
    const next = encodeURIComponent(`/?promo=${preset.slug}&plan=${tier}`);
    return `${normalizedOrigin}/register?next=${next}`;
  };

  if (loading) {
    return (
      <section className={`promo-stage promo-theme-${theme}`}>
        <div className="promo-hero-card">
          <Skeleton width={96} height={24} radius={999} />
          <Skeleton width="60%" height={40} />
          <Skeleton width="45%" height={18} />
        </div>
      </section>
    );
  }

  return (
    <section className={`promo-stage promo-theme-${theme}`}>
      <div className="promo-hero-card">
        <div className="promo-hero-badges">
          <StatusBadge tone={statusTone} dot={false} label={statusText} />
          {isActive && promo?.badge ? (
            <span className="promo-badge-chip">{promo.badge}</span>
          ) : (
            <span className="promo-badge-chip">{preset.season}</span>
          )}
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
              <div className="promo-countdown-box" aria-live="polite">
                <span className="promo-countdown-label">距活动结束还有</span>
                <strong className="lk-tabular promo-countdown-val">{countdown}</strong>
              </div>
            ) : null}
            {(promo?.starts_at || promo?.ends_at) ? (
              <p className="promo-window-note lk-tabular">
                活动周期：{formatDateZh(promo?.starts_at)} 至 {formatDateZh(promo?.ends_at)}
              </p>
            ) : null}
            <div className="promo-actions">
              <a
                href={`${normalizedOrigin}/login?next=${encodeURIComponent(`/?promo=${preset.slug}`)}`}
                className="lk-btn lk-btn-primary lk-btn-lg"
              >
                <span className="lk-btn-label">登录控制台参与活动</span>
              </a>
              <a href="/pricing" className="lk-btn lk-btn-secondary lk-btn-lg">
                <span className="lk-btn-label">对比完整套餐配额</span>
              </a>
            </div>
          </>
        ) : (
          <div className="promo-inactive-box">
            <p className="promo-inactive-text">
              {promo?.status === "upcoming"
                ? `活动预计于 ${formatDateZh(promo.starts_at) || preset.season} 开启，届时本页面将自动展示专属限时优惠。`
                : promo?.status === "ended"
                  ? "本次限时活动已圆满结束，感谢关注。您仍可随时以标准透明定价订阅或升级套餐。"
                  : "活动暂未开启，开启后将自动展示限时优惠。"}
            </p>
            <div className="promo-actions">
              <a href="/pricing" className="lk-btn lk-btn-primary lk-btn-lg">
                <span className="lk-btn-label">查看标准定价</span>
              </a>
              <a href="/promo" className="lk-btn lk-btn-secondary lk-btn-lg">
                <span className="lk-btn-label">浏览全部年度活动</span>
              </a>
            </div>
          </div>
        )}
      </div>

      {isActive && paidPlans.length > 0 ? (
        <div className="promo-plans-section">
          <div className="promo-plans-head">
            <div>
              <h2 className="promo-section-title">活动套餐价格参考</h2>
              <p className="promo-section-desc">
                以下折扣价仅供展示参考，最终成交金额严格以控制台下单时服务端核定为准。
              </p>
            </div>
            <div className="promo-currency-switch" role="group" aria-label="选择展示币种">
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

          <div className="promo-plans-grid">
            {paidPlans.map((plan) => {
              const tier = plan.tier.toLowerCase();
              const baseYear = plan.prices?.[currency]?.year ?? plan.prices?.[currency.toLowerCase()]?.year ?? 0;
              const explicitPromo =
                promo?.plan_prices?.[tier]?.[currency]?.year ??
                promo?.plan_prices?.[tier]?.[currency.toLowerCase()]?.year;
              const promoYear =
                typeof explicitPromo === "number" && explicitPromo >= 0
                  ? explicitPromo
                  : typeof promo?.discount_pct === "number" && promo.discount_pct > 0 && promo.discount_pct < 100
                    ? Math.round((baseYear * promo.discount_pct) / 100)
                    : baseYear;
              const savedPct =
                baseYear > 0 && promoYear < baseYear
                  ? Math.round(((baseYear - promoYear) / baseYear) * 100)
                  : 0;
              return (
                <article key={plan.id} className={`promo-plan-card${tier === "pro" ? " is-featured" : ""}`}>
                  <div className="promo-plan-head">
                    <h3>{TIER_NAME_ZH[tier] || plan.tier}</h3>
                    {savedPct > 0 ? <span className="promo-save-pill">省 {savedPct}%</span> : null}
                  </div>
                  <div className="promo-plan-price">
                    <span className="lk-tabular promo-price-now">
                      {promoYear > 0 ? formatMoney(promoYear, currency) : "按实核算"}
                    </span>
                    <span className="promo-price-unit">/ 年</span>
                  </div>
                  {baseYear > 0 && promoYear < baseYear ? (
                    <div className="lk-tabular promo-price-old">
                      标准年付 {formatMoney(baseYear, currency)}
                    </div>
                  ) : (
                    <div className="promo-price-old">以控制台实付报价为准</div>
                  )}
                  <a
                    href={buildCheckoutHref(tier)}
                    className={`lk-btn ${tier === "pro" ? "lk-btn-primary" : "lk-btn-secondary"} lk-btn-md lk-btn-full`}
                  >
                    <span className="lk-btn-label">前往控制台选购</span>
                  </a>
                </article>
              );
            })}
          </div>
        </div>
      ) : null}

      {isActive && highlights.length > 0 ? (
        <div className="promo-info-card">
          <h2 className="promo-section-title">活动亮点</h2>
          <ul className="promo-list">
            {highlights.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="promo-info-card">
        <h2 className="promo-section-title">活动规则说明</h2>
        <ul className="promo-list">
          {rules.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
