import { useEffect, useState } from "react";
import { Alert, Button, StatusBadge } from "@linketic/ui";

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
  prices: {
    USD?: PlanPricePair;
    CNY?: PlanPricePair;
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
  const major = minor / 100;
  const formatted = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
}

export interface PricingCalculatorProps {
  initialPlans: PlanDraft[];
  appOrigin: string;
}

export function PricingCalculator({ initialPlans, appOrigin }: PricingCalculatorProps) {
  const [plans, setPlans] = useState<PlanDraft[]>(initialPlans);
  const [dataSource, setDataSource] = useState<"local" | "api" | "fallback">("local");
  const [cycle, setCycle] = useState<Cycle>("year");
  const [currency, setCurrency] = useState<Currency>("CNY");
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);

  useEffect(() => {
    const rc = (window as Window & { __LINKETIC_CONFIG__?: { appOrigin?: string } }).__LINKETIC_CONFIG__;
    if (rc && typeof rc.appOrigin === "string" && rc.appOrigin.trim()) {
      setEffectiveAppOrigin(rc.appOrigin.trim());
    }
  }, []);

  const normalizedOrigin = effectiveAppOrigin.replace(/\/$/, "");
  const loginHref = `${normalizedOrigin}/login`;

  // 优先读取运行时配置 apiOrigin，其次回退 build 期 PUBLIC_API_ORIGIN，避免静态站无 API 时报 404
  useEffect(() => {
    const rc = (window as Window & { __LINKETIC_CONFIG__?: { apiOrigin?: string } }).__LINKETIC_CONFIG__;
    const runtimeApi = rc && typeof rc.apiOrigin === "string" ? rc.apiOrigin.trim() : "";
    const apiOrigin = runtimeApi || (import.meta.env.PUBLIC_API_ORIGIN as string | undefined)?.trim();
    if (!apiOrigin) return;
    const base = apiOrigin.replace(/\/$/, "");
    let cancelled = false;
    fetch(`${base}/api/v1/plans`, { headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { items?: PlanDraft[] };
      })
      .then((data) => {
        if (cancelled || !data?.items || !Array.isArray(data.items) || data.items.length === 0) return;
        setPlans(data.items);
        setDataSource("api");
      })
      .catch(() => {
        if (!cancelled) setDataSource("fallback");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSelectPlan = (plan: PlanDraft) => {
    const meta = TIER_META[plan.tier] ?? { name: plan.tier };
    if (plan.tier === "enterprise") {
      window.location.assign("/contact");
      return;
    }

    const pair = plan.prices[currency];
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

        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <StatusBadge
            tone={dataSource === "fallback" ? "warn" : "neutral"}
            icon={dataSource === "fallback" ? "warn" : "info"}
            label={
              dataSource === "api"
                ? "已读取服务端草案"
                : dataSource === "fallback"
                  ? "服务端不可达 · 使用本地草案"
                  : "本地草案配置"
            }
          />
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
      </div>

      {savedNotice ? (
        <div style={{ marginBottom: 20 }}>
          <Alert tone="ok" title="套餐意图已暂存（不会自动扣款）">
            <p style={{ margin: "0 0 10px" }}>{savedNotice}</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <a href={loginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                前往登录并确认空间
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
            const pair = plan.prices[currency];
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
                    {formatMoney(displayMinor, currency)}
                    <span className="plan-price-unit">/ 月</span>
                  </div>
                  <p className="plan-price-sub lk-tabular">
                    {pair
                      ? cycle === "year"
                        ? pair.year > 0
                          ? `年付总额：${formatMoney(yearTotalMinor, currency)}/年`
                          : "永久免费沙箱配额"
                        : pair.month > 0
                          ? `按月结算：${formatMoney(pair.month, currency)}/月`
                          : "无需绑定付款方式"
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
