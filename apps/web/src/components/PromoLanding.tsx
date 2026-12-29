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
  const formatted = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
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
        return "进行中";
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
        <div className="promo-hero-inner">
          <div className="promo-hero-badges">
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
                <span>老用户续费自动顺延</span>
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
                  <div className="promo-plan-head">
                    <div>
                      <div className="promo-plan-title-row">
                        <h3>{TIER_NAME_ZH[tier] || plan.tier}</h3>
                        {tier === "pro" ? (
                          <span className="promo-featured-tag">推荐</span>
                        ) : null}
                      </div>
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
            <h2 className="promo-section-title">适用权益</h2>
            <ul className="promo-list">
              {highlights.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="promo-info-card">
          <h2 className="promo-section-title">活动规则</h2>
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
