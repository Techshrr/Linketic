import { useEffect, useState } from "react";
import { Alert, Button, StatusBadge } from "@linketic/ui";
import { resolveSafeAppOrigin } from "../lib/meta";

export interface PlanLimits {
  creations: number | null;
  bytes_stored: number | null;
  bytes_file: number | null;
  bytes_egress: number | null;
  domains: number | null;
  bio: number | null;
  days: number | null;
  seats: number | null;
  rpm: number | null;
  smart: boolean;
  hide_brand: boolean;
  csv: boolean;
}

export interface PlanPricePair {
  month: number;
  year: number;
}

export interface PlanDraft {
  id: string;
  tier: "free" | "lite" | "pro" | "business" | "enterprise" | string;
  revision: number;
  limits: PlanLimits;
  prices?: {
    USD?: PlanPricePair;
    CNY?: PlanPricePair;
    usd?: PlanPricePair;
    cny?: PlanPricePair;
    [key: string]: PlanPricePair | undefined;
  };
}

type Cycle = "month" | "year";
type Currency = "CNY" | "USD";

const PLAN_INTENT_KEY = "linketic-plan-intent-v1";

const TIER_META: Record<string, { name: string; tagline: string; featured?: boolean; enterprise?: boolean }> = {
  free: { name: "免费版", tagline: "适合个人试用短链、轻量文本与单个主页。" },
  lite: { name: "轻量版", tagline: "适合高频个人创作者与少量自有域名。" },
  pro: { name: "专业版", tagline: "适合成长型团队协作、品牌域名与路由规则。", featured: true },
  business: { name: "商业版", tagline: "适合大规模分发、大容量存储与导出分析。" },
  enterprise: { name: "企业版", tagline: "适合企业定制配额、专属协议与签约交付。", enterprise: true },
};

function parseNullableNumber(raw: unknown, fallback: number | null): number | null {
  if (raw === null || raw === "unlimited") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const t = raw.trim().toLowerCase();
    if (!t || t === "unlimited" || t === "null") return null;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function parseBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const t = raw.trim().toLowerCase();
    if (t === "true" || t === "1") return true;
    if (t === "false" || t === "0") return false;
  }
  return fallback;
}

function normalizePricePair(raw: unknown): PlanPricePair | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const m = Number(rec.month);
  const y = Number(rec.year);
  if (!Number.isFinite(m) && !Number.isFinite(y)) return null;
  const month = Number.isFinite(m) ? Math.max(0, Math.round(m)) : 0;
  const year = Number.isFinite(y) ? Math.max(0, Math.round(y)) : month * 12;
  return { month, year };
}

/** 大小写不敏感地安全读取币种价格对，避免接口字段差异或空对象崩溃 */
function resolvePricePair(plan: PlanDraft, currency: Currency): PlanPricePair | null {
  const prices = plan?.prices;
  if (!prices || typeof prices !== "object") return null;
  const upper = currency.toUpperCase();
  const lower = currency.toLowerCase();
  const direct = prices[upper] ?? prices[lower];
  if (direct) return normalizePricePair(direct);
  for (const [k, v] of Object.entries(prices)) {
    if (k.toUpperCase() === upper) {
      return normalizePricePair(v);
    }
  }
  return null;
}

/**
 * 将服务端 /api/v1/plans 返回项安全合并进基准套餐配置：
 * - 兼容服务端将 limits 返回为字符串（"unlimited" / "true" / 数字串）
 * - 兼容服务端仅返回 price_minor + currency + period 而不含 prices 映射的情况
 * - 绝不覆盖丢失 CNY/USD 月年付价格结构
 */
function mergeApiPlans(basePlans: PlanDraft[], apiItems: unknown[]): PlanDraft[] {
  const baseByTier = new Map<string, PlanDraft>();
  for (const p of basePlans) {
    baseByTier.set(String(p.tier).toLowerCase(), p);
  }

  const merged: PlanDraft[] = [];
  for (const rawItem of apiItems) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const tierKey = typeof item.tier === "string" ? item.tier.trim().toLowerCase() : "";
    if (!tierKey) continue;
    const base = baseByTier.get(tierKey);

    const rawLimits =
      item.limits && typeof item.limits === "object"
        ? (item.limits as Record<string, unknown>)
        : {};
    const baseLimits: PlanLimits = base?.limits ?? {
      creations: null,
      bytes_stored: null,
      bytes_file: null,
      bytes_egress: null,
      domains: null,
      bio: null,
      days: null,
      seats: null,
      rpm: null,
      smart: false,
      hide_brand: false,
      csv: false,
    };

    const nextLimits: PlanLimits = {
      creations: parseNullableNumber(rawLimits.creations, baseLimits.creations),
      bytes_stored: parseNullableNumber(rawLimits.bytes_stored, baseLimits.bytes_stored),
      bytes_file: parseNullableNumber(rawLimits.bytes_file, baseLimits.bytes_file),
      bytes_egress: parseNullableNumber(rawLimits.bytes_egress, baseLimits.bytes_egress),
      domains: parseNullableNumber(rawLimits.domains, baseLimits.domains),
      bio: parseNullableNumber(rawLimits.bio, baseLimits.bio),
      days: parseNullableNumber(rawLimits.days, baseLimits.days),
      seats: parseNullableNumber(rawLimits.seats, baseLimits.seats),
      rpm: parseNullableNumber(rawLimits.rpm, baseLimits.rpm),
      smart: parseBool(rawLimits.smart, baseLimits.smart),
      hide_brand: parseBool(rawLimits.hide_brand, baseLimits.hide_brand),
      csv: parseBool(rawLimits.csv, baseLimits.csv),
    };

    const nextPrices: Record<string, PlanPricePair | undefined> = {
      ...(base?.prices ?? {}),
    };

    if (item.prices && typeof item.prices === "object") {
      for (const [k, v] of Object.entries(item.prices as Record<string, unknown>)) {
        const pair = normalizePricePair(v);
        if (pair) {
          nextPrices[k.toUpperCase()] = pair;
        }
      }
    }

    // 兼容单币种字段（price_minor / currency / period）
    if (typeof item.price_minor === "number" && Number.isFinite(item.price_minor)) {
      const cur =
        typeof item.currency === "string" && item.currency.trim()
          ? item.currency.trim().toUpperCase()
          : "USD";
      const existing = nextPrices[cur];
      const minor = Math.max(0, Math.round(item.price_minor));
      if (item.period === "year") {
        nextPrices[cur] = {
          month: existing?.month ?? Math.round(minor / 12),
          year: minor,
        };
      } else {
        nextPrices[cur] = {
          month: minor,
          year: existing?.year ?? Math.round(minor * 12 * 0.8),
        };
      }
    }

    merged.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : base?.id ?? tierKey,
      tier: tierKey,
      revision:
        typeof item.revision === "number" && Number.isFinite(item.revision)
          ? item.revision
          : base?.revision ?? 1,
      limits: nextLimits,
      prices: nextPrices,
    });
  }

  return merged.length > 0 ? merged : basePlans;
}

function formatDecimalBytes(bytes: number | null): string {
  if (bytes === null) return "按协议定制";
  if (bytes >= 1_000_000_000_000) return `${trimNum(bytes / 1_000_000_000_000)} TB`;
  if (bytes >= 1_000_000_000) return `${trimNum(bytes / 1_000_000_000)} GB`;
  if (bytes >= 1_000_000) return `${trimNum(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${trimNum(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function formatLimitCount(val: number | null, suffix = ""): string {
  if (val === null) return "无固定上限";
  return `${new Intl.NumberFormat("zh-CN").format(val)}${suffix}`;
}

function formatMoney(minor: number, currency: Currency): string {
  const safeMinor = Number.isFinite(minor) ? minor : 0;
  const major = safeMinor / 100;
  const formatted = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
}

export interface PricingCalculatorProps {
  initialPlans: PlanDraft[];
  appOrigin: string;
}

export function PricingCalculator({ initialPlans, appOrigin }: PricingCalculatorProps) {
  const [plans, setPlans] = useState<PlanDraft[]>(initialPlans);
  const [cycle, setCycle] = useState<Cycle>("year");
  const [currency, setCurrency] = useState<Currency>("CNY");
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);

  useEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
  }, [appOrigin]);

  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");
  const loginHref = `${normalizedOrigin}/login`;

  // 同源拉取 /api/v1/plans，并将返回项安全合并至初始套餐表（保持完整月/年付币种价格结构）
  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/plans", { headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { items?: unknown[] };
      })
      .then((data) => {
        if (cancelled || !data?.items || !Array.isArray(data.items) || data.items.length === 0) return;
        setPlans(mergeApiPlans(initialPlans, data.items));
      })
      .catch(() => {
        // 静默保留默认套餐配置，绝不打断页面交互或输出开发腔提示
      });
    return () => {
      cancelled = true;
    };
  }, [initialPlans]);

  const handleSelectPlan = (plan: PlanDraft) => {
    const meta = TIER_META[plan.tier] ?? { name: plan.tier };
    if (plan.tier === "enterprise") {
      window.location.assign("/contact");
      return;
    }

    const pair = resolvePricePair(plan, currency);
    const amountMinor = pair ? (cycle === "year" ? pair.year : pair.month) : 0;
    const intent = {
      plan_id: plan.id,
      tier: plan.tier,
      revision: plan.revision,
      cycle,
      currency,
      estimated_minor: amountMinor,
      saved_at: new Date().toISOString(),
    };
    try {
      window.sessionStorage.setItem(PLAN_INTENT_KEY, JSON.stringify(intent));
    } catch {
      // 忽略存储受限
    }
    setSavedNotice(
      `已保存「${meta.name}」套餐选择意图（${cycle === "year" ? "年付" : "月付"} · ${currency}）。登录后需由空间所有者确认空间与账单条款，不会自动扣款。`,
    );
  };

  return (
    <div>
      <div className="pricing-controls">
        <div
          className="segmented-sliding"
          role="group"
          aria-label="选择计费周期"
          style={{ ["--seg-idx" as string]: cycle === "month" ? 0 : 1 }}
        >
          <span className="segmented-sliding-thumb" aria-hidden="true" />
          <button
            type="button"
            className="segmented-sliding-btn"
            aria-pressed={cycle === "month"}
            onClick={() => setCycle("month")}
          >
            月付
          </button>
          <button
            type="button"
            className="segmented-sliding-btn"
            aria-pressed={cycle === "year"}
            onClick={() => setCycle("year")}
          >
            年付（8 折）
          </button>
        </div>

        <div
          className="segmented-sliding"
          role="group"
          aria-label="选择展示币种"
          style={{ ["--seg-idx" as string]: currency === "CNY" ? 0 : 1 }}
        >
          <span className="segmented-sliding-thumb" aria-hidden="true" />
          <button
            type="button"
            className="segmented-sliding-btn"
            aria-pressed={currency === "CNY"}
            onClick={() => setCurrency("CNY")}
          >
            人民币 CNY
          </button>
          <button
            type="button"
            className="segmented-sliding-btn"
            aria-pressed={currency === "USD"}
            onClick={() => setCurrency("USD")}
          >
            美元 USD
          </button>
        </div>
      </div>

      {savedNotice ? (
        <div style={{ marginBottom: 20 }}>
          <Alert tone="ok" title="套餐意图已暂存（不会自动扣款）">
            <p style={{ margin: "0 0 10px" }}>{savedNotice}</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <a href={loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                <span className="lk-btn-label">前往登录并确认空间</span>
              </a>
              <Button variant="ghost" size="sm" onClick={() => setSavedNotice(null)}>
                知道了
              </Button>
            </div>
          </Alert>
        </div>
      ) : null}

      <div className="pricing-grid">
        {plans
          .filter((p) => p.tier !== "enterprise")
          .map((plan) => {
            const meta = TIER_META[plan.tier] ?? {
              name: plan.tier,
              tagline: "按空间配额计费。",
            };
            const pair = resolvePricePair(plan, currency);
            const displayMinor = pair
              ? cycle === "year"
                ? Math.round(pair.year / 12)
                : pair.month
              : 0;
            const yearTotalMinor = pair ? pair.year : 0;

            return (
              <article
                key={plan.id}
                className={`plan-card${meta.featured ? " plan-card-featured" : ""}`}
              >
                <div>
                  <div className="plan-head">
                    <h2 className="plan-name">{meta.name}</h2>
                    {meta.featured ? <StatusBadge tone="brand" icon="info" label="推荐" /> : null}
                  </div>
                  <p className="plan-tagline">{meta.tagline}</p>
                </div>

                <div className="plan-price-wrap" key={`${cycle}-${currency}`}>
                  <div className="plan-price lk-tabular">
                    {pair ? formatMoney(displayMinor, currency) : "暂未定价"}
                    {pair ? <span className="plan-price-unit">/ 月</span> : null}
                  </div>
                  <p className="plan-price-sub lk-tabular">
                    {pair
                      ? cycle === "year"
                        ? pair.year > 0
                          ? `年付总额：${formatMoney(yearTotalMinor, currency)}/年`
                          : "免费基础配额，无需绑定付款方式"
                        : pair.month > 0
                          ? `按月结算：${formatMoney(pair.month, currency)}/月`
                          : "免费基础配额，无需绑定付款方式"
                      : "按协议定制"}
                  </p>
                </div>

                <ul className="plan-features">
                  <li>
                    <span>月度创建</span>
                    <strong className="lk-tabular">{formatLimitCount(plan.limits.creations)}</strong>
                  </li>
                  <li>
                    <span>存储空间</span>
                    <strong className="lk-tabular">{formatDecimalBytes(plan.limits.bytes_stored)}</strong>
                  </li>
                  <li>
                    <span>单文件上限</span>
                    <strong className="lk-tabular">{formatDecimalBytes(plan.limits.bytes_file)}</strong>
                  </li>
                  <li>
                    <span>月出口流量</span>
                    <strong className="lk-tabular">{formatDecimalBytes(plan.limits.bytes_egress)}</strong>
                  </li>
                  <li>
                    <span>自有域名</span>
                    <strong className="lk-tabular">{formatLimitCount(plan.limits.domains)}</strong>
                  </li>
                  <li>
                    <span>个人主页</span>
                    <strong className="lk-tabular">
                      {plan.tier === "business" && plan.limits.bio === null
                        ? "无固定上限*"
                        : formatLimitCount(plan.limits.bio)}
                    </strong>
                  </li>
                  <li>
                    <span>席位 / API</span>
                    <strong className="lk-tabular">
                      {plan.limits.seats === null ? "定制" : `${plan.limits.seats} 人`} ·{" "}
                      {plan.limits.rpm === null ? "定制" : `${plan.limits.rpm}/分`}
                    </strong>
                  </li>
                  <li>
                    <span>去主页水印</span>
                    <strong>{plan.limits.hide_brand ? "支持" : "不支持"}</strong>
                  </li>
                </ul>

                <Button
                  variant={meta.featured ? "primary" : "secondary"}
                  fullWidth
                  onClick={() => handleSelectPlan(plan)}
                >
                  {plan.tier === "free" ? "免费开始" : `选择${meta.name}`}
                </Button>
              </article>
            );
          })}
      </div>

      {(() => {
        const entPlan = plans.find((p) => p.tier === "enterprise");
        if (!entPlan) return null;
        return (
          <article className="plan-enterprise-banner">
            <div className="plan-enterprise-copy">
              <div className="plan-head" style={{ justifyContent: "flex-start" }}>
                <h2 className="plan-name" style={{ fontSize: 22 }}>
                  企业定制版
                </h2>
                <StatusBadge tone="neutral" icon="info" label="协议交付" />
              </div>
              <p className="plan-enterprise-desc">
                面向大型组织提供定制创建配额、专属私有域策略、独立对象存储隔离、审计保留与书面协议交付。
              </p>
              <div className="plan-enterprise-highlights">
                <span>月度创建：无固定上限</span>
                <span>存储与出口：按协议定制</span>
                <span>席位与 API 速率：专属配额</span>
                <span>隐藏主页品牌标识：默认支持</span>
              </div>
            </div>
            <div className="plan-enterprise-cta">
              <div className="plan-price" style={{ fontSize: 26 }}>
                联系签约
              </div>
              <p className="plan-price-sub">按协议定义配额与交付范围</p>
              <Button
                variant="secondary"
                size="lg"
                onClick={() => handleSelectPlan(entPlan)}
              >
                联系我们
              </Button>
            </div>
          </article>
        );
      })()}

      <section aria-labelledby="quota-matrix-heading" style={{ marginBottom: 40 }}>
        <h2 id="quota-matrix-heading" style={{ margin: "0 0 12px", fontSize: 22 }}>
          完整配额对比表
        </h2>
        <div className="table-scroll">
          <table className="data-grid">
            <thead>
              <tr>
                <th scope="col">权益项</th>
                {plans.map((p) => (
                  <th key={p.id} scope="col" className="num">
                    {TIER_META[p.tier]?.name ?? p.tier}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">每月短链与文本合计</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatLimitCount(p.limits.creations)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">文件存储总额（含回收站）</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatDecimalBytes(p.limits.bytes_stored)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">单文件上传上限</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatDecimalBytes(p.limits.bytes_file)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">月度出口流量（UTC 自然月重置）</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatDecimalBytes(p.limits.bytes_egress)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">自定义域名数</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatLimitCount(p.limits.domains)}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">可发布主页数量</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">
                    {p.tier === "business" && p.limits.bio === null
                      ? "无固定上限*"
                      : formatLimitCount(p.limits.bio)}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row">统计可查日数</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">
                    {p.limits.days === null ? "按协议定制" : `${p.limits.days} 天`}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row">团队成员席位</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatLimitCount(p.limits.seats, " 人")}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">API 速率（每空间每分钟）</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{formatLimitCount(p.limits.rpm, " 次")}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">高阶路由能力</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{p.limits.smart ? "支持" : "不支持"}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">隐藏主页底部平台标识</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{p.limits.hide_brand ? "支持" : "保留标识"}</td>
                ))}
              </tr>
              <tr>
                <th scope="row">CSV 统计导出</th>
                {plans.map((p) => (
                  <td key={p.id} className="num">{p.limits.csv ? "支持" : "不支持"}</td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
        <p style={{ margin: "10px 0 0", fontSize: 13, color: "var(--muted)" }}>
          * 存储空间与流量均按十进制 GB / TB 计算。商业版主页数无硬数量上限，但仍受合理使用与风控策略约束；企业版项需双方签署书面协议后确定。
        </p>
      </section>
    </div>
  );
}
