import { useEffect, useLayoutEffect, useState } from "react";
import { Alert, Button } from "@linketic/ui";
import { fetchPublicMeta, readBootPublicMeta, resolveSafeAppOrigin } from "../lib/meta";
import { getDashboardHref, useAuthSession } from "../lib/session";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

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

const PLAN_INTENT_TOKEN_KEY = "lk_plan_intent_token";
const LEGACY_PLAN_INTENT_KEY = "linketic-plan-intent-v1";
const PLAN_INTENT_TOKEN_RE = /^[A-Za-z0-9._-]{16,256}$/;

interface SavedPlanIntentState {
  token: string;
  planName: string;
  tier: string;
  cycle: Cycle;
  currency: Currency;
  storageBlocked: boolean;
}

interface SavePlanIntentError {
  plan: PlanDraft;
  planName: string;
  message: string;
}

interface TierMeta {
  name: string;
  tagline: string;
  ctaLabel: string;
  featured?: boolean;
  enterprise?: boolean;
}

const TIER_META: Record<string, TierMeta> = {
  free: {
    name: "免费版",
    tagline: "适合个人体验短链、密文与首个主页。",
    ctaLabel: "免费开始使用",
  },
  lite: {
    name: "轻量版",
    tagline: "适合独立创作者、个人品牌域名与日常客户资料交付。",
    ctaLabel: "选择轻量版",
  },
  pro: {
    name: "专业版",
    tagline: "适合成长型团队协作、多品牌域名与高阶动态路由控制。",
    ctaLabel: "立即选择专业版",
    featured: true,
  },
  business: {
    name: "商业版",
    tagline: "适合大规模营销分发、TB 级存储流量与 3 年审计导出。",
    ctaLabel: "选择商业版",
  },
  enterprise: {
    name: "企业版",
    tagline: "适合大型组织定制配额、独立隔离策略与书面 SLA 交付。",
    ctaLabel: "联系方案顾问",
    enterprise: true,
  },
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

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function formatDecimalBytes(bytes: number | null): string {
  if (bytes === null) return "按协议定制";
  if (bytes >= 1_000_000_000_000) return `${trimNum(bytes / 1_000_000_000_000)} TB`;
  if (bytes >= 1_000_000_000) return `${trimNum(bytes / 1_000_000_000)} GB`;
  if (bytes >= 1_000_000) return `${trimNum(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${trimNum(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function formatLimitCount(val: number | null, suffix = ""): string {
  if (val === null) return "按协议定制";
  return `${new Intl.NumberFormat("zh-CN").format(val)}${suffix}`;
}

function formatDaysLabel(days: number | null): string {
  if (days === null) return "按协议定制";
  if (days >= 1095) return "3 年（1,095 天）";
  if (days >= 365) return "1 年（365 天）";
  return `${days} 天`;
}

function formatMoney(minor: number, currency: Currency): string {
  const safeMinor = Number.isFinite(minor) ? minor : 0;
  const major = safeMinor / 100;
  const formatted = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
  return currency === "CNY" ? `¥${formatted}` : `$${formatted}`;
}

/* 语义精雕小图标（纯矢量、零外部依赖、高分屏锐利） */
function CheckIcon({ featured = false }: { featured?: boolean }) {
  return (
    <span className={`pricing-check${featured ? " is-featured" : ""}`} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 8.5 6.3 11.8 13 4.8" />
      </svg>
    </span>
  );
}

function MatrixCheck({ label = "支持" }: { label?: string }) {
  return (
    <span className="matrix-bool matrix-bool-yes" role="img" aria-label={label} title={label}>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 8.5 6.3 11.8 13 4.8" />
      </svg>
      <span className="lk-sr-only">{label}</span>
    </span>
  );
}

function MatrixMinus({ label = "不支持" }: { label?: string }) {
  return (
    <span className="matrix-bool matrix-bool-no" role="img" aria-label={label} title={label}>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
        <path d="M3.5 8h9" />
      </svg>
      <span className="lk-sr-only">{label}</span>
    </span>
  );
}

function buildPlanHighlights(plan: PlanDraft): Array<{ text: string; highlight?: boolean }> {
  const creations =
    plan.limits.creations === null
      ? "无固定月度创建上限"
      : `每月 ${formatLimitCount(plan.limits.creations)} 次短链与文本`;
  const storage =
    plan.limits.bytes_stored === null
      ? "定制存储与出口流量"
      : `${formatDecimalBytes(plan.limits.bytes_stored)} 存储（单文件 ${formatDecimalBytes(plan.limits.bytes_file)}）`;
  const egress =
    plan.limits.bytes_egress === null
      ? "专属出口带宽配额"
      : `每月 ${formatDecimalBytes(plan.limits.bytes_egress)} 出口流量`;
  const domains =
    plan.limits.domains === null
      ? "不限自有域名"
      : plan.limits.domains === 0
        ? "平台共享域名分发"
        : `${formatLimitCount(plan.limits.domains)} 个品牌自定义域名`;
  const bio =
    plan.tier === "business" && plan.limits.bio === null
      ? "无固定上限个人主页*"
      : `${formatLimitCount(plan.limits.bio)} 个可发布个人主页`;
  const team = `${plan.limits.seats === null ? "定制" : `${formatLimitCount(plan.limits.seats)} 人`}团队席位 · ${
    plan.limits.rpm === null ? "定制" : `${formatLimitCount(plan.limits.rpm)}/分`
  } API`;
  const stats = `${formatDaysLabel(plan.limits.days)}访问统计`;

  const items: Array<{ text: string; highlight?: boolean }> = [
    { text: creations, highlight: plan.tier === "pro" || plan.tier === "business" },
    { text: storage },
    { text: egress },
    { text: domains, highlight: plan.tier === "pro" },
    { text: bio },
    { text: team, highlight: plan.tier === "pro" },
    { text: stats },
  ];

  if (plan.limits.smart) {
    items.push({ text: "高阶路由规则控制", highlight: plan.tier === "pro" });
  }
  if (plan.limits.csv) {
    items.push({ text: "CSV 访问统计报表导出", highlight: true });
  }
  if (plan.limits.hide_brand) {
    items.push({ text: "隐藏主页底部平台标识" });
  }

  return items;
}

interface MatrixGroup {
  id: string;
  title: string;
  rows: Array<{
    key: string;
    label: string;
    hint?: string;
    render: (plan: PlanDraft) => React.ReactNode;
  }>;
}

function getSupportLabel(tier: string): string {
  switch (tier) {
    case "free":
      return "帮助中心与工单";
    case "lite":
      return "标准邮件工单";
    case "pro":
      return "优先工单响应";
    case "business":
      return "专属优先级通道";
    case "enterprise":
      return "SLA 书面交付";
    default:
      return "标准支持";
  }
}

function getAuditLabel(tier: string): string {
  switch (tier) {
    case "free":
      return "基础操作记录";
    case "lite":
      return "90 天操作审计";
    case "pro":
      return "1 年操作审计";
    case "business":
      return "3 年完整审计";
    case "enterprise":
      return "按合规协议保留";
    default:
      return "标准审计";
  }
}

const MATRIX_GROUPS: readonly MatrixGroup[] = [
  {
    id: "capacity",
    title: "核心分发与存储容量",
    rows: [
      {
        key: "creations",
        label: "每月短链与文本",
        hint: "按 UTC 自然月重置，编辑不扣次",
        render: (p) =>
          p.limits.creations === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatLimitCount(p.limits.creations)} 次</span>
          ),
      },
      {
        key: "bytes_stored",
        label: "文件存储总额",
        hint: "含回收站，十进制 GB / TB 计算",
        render: (p) =>
          p.limits.bytes_stored === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatDecimalBytes(p.limits.bytes_stored)}</span>
          ),
      },
      {
        key: "bytes_file",
        label: "单文件上传上限",
        render: (p) =>
          p.limits.bytes_file === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatDecimalBytes(p.limits.bytes_file)}</span>
          ),
      },
      {
        key: "bytes_egress",
        label: "月度出口流量",
        hint: "默认保留资产不自动删档，流量耗尽自动暂停",
        render: (p) =>
          p.limits.bytes_egress === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatDecimalBytes(p.limits.bytes_egress)}</span>
          ),
      },
    ],
  },
  {
    id: "brand",
    title: "品牌域名与路由控制",
    rows: [
      {
        key: "domains",
        label: "自定义域名数",
        hint: "自动 HTTPS 证书签发与到期提醒",
        render: (p) =>
          p.limits.domains === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : p.limits.domains === 0 ? (
            <MatrixMinus label="不包含自定义域名" />
          ) : (
            <span className="lk-tabular">{formatLimitCount(p.limits.domains)} 个</span>
          ),
      },
      {
        key: "bio",
        label: "可发布主页数量",
        render: (p) =>
          p.tier === "business" && p.limits.bio === null ? (
            <span className="matrix-custom">无固定上限*</span>
          ) : p.limits.bio === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatLimitCount(p.limits.bio)} 个</span>
          ),
      },
      {
        key: "smart",
        label: "高阶路由能力",
        hint: "支持更灵活的跳转规则与目标控制",
        render: (p) => (p.limits.smart ? <MatrixCheck label="支持高阶路由" /> : <MatrixMinus label="不支持高阶路由" />),
      },
      {
        key: "hide_brand",
        label: "隐藏主页底部平台标识",
        render: (p) =>
          p.limits.hide_brand ? (
            <MatrixCheck label="支持隐藏平台标识" />
          ) : (
            <span className="matrix-muted-label">保留标识</span>
          ),
      },
    ],
  },
  {
    id: "analytics",
    title: "数据分析、协作与接口",
    rows: [
      {
        key: "days",
        label: "统计可查日数",
        render: (p) =>
          p.limits.days === null ? (
            <span className="matrix-custom">按协议定制</span>
          ) : (
            <span className="lk-tabular">{formatDaysLabel(p.limits.days)}</span>
          ),
      },
      {
        key: "seats",
        label: "团队成员席位",
        hint: "支持所有者、管理员、成员与只读 4 角色",
        render: (p) =>
          p.limits.seats === null ? (
            <span className="matrix-custom">专属配额</span>
          ) : (
            <span className="lk-tabular">{formatLimitCount(p.limits.seats)} 人</span>
          ),
      },
      {
        key: "rpm",
        label: "API 速率",
        hint: "每空间每分钟所有密钥共享桶",
        render: (p) =>
          p.limits.rpm === null ? (
            <span className="matrix-custom">专属配额</span>
          ) : (
            <span className="lk-tabular">{formatLimitCount(p.limits.rpm)} 次/分</span>
          ),
      },
      {
        key: "csv",
        label: "CSV 统计导出",
        render: (p) => (p.limits.csv ? <MatrixCheck label="支持 CSV 导出" /> : <MatrixMinus label="不支持 CSV 导出" />),
      },
    ],
  },
  {
    id: "security",
    title: "安全、运维与支持",
    rows: [
      {
        key: "access_guard",
        label: "访问密码与阅后即焚",
        hint: "防误触确认页与独立访问密码保护",
        render: () => <MatrixCheck label="全档位支持" />,
      },
      {
        key: "audit",
        label: "操作审计日志",
        hint: "记录创建、改目标、停用、域名与成员变更",
        render: (p) => <span className="matrix-text-val">{getAuditLabel(p.tier)}</span>,
      },
      {
        key: "support",
        label: "技术支持响应",
        render: (p) => <span className="matrix-text-val">{getSupportLabel(p.tier)}</span>,
      },
    ],
  },
];

const ENTERPRISE_COMMITMENTS = [
  {
    title: "专属私有域策略",
    desc: "支持定制多级品牌域名隔离与独立接入规则",
  },
  {
    title: "独立对象存储隔离",
    desc: "按组织要求隔离私有存储桶与加密传输策略",
  },
  {
    title: "审计保留与合规",
    desc: "支持定制审计日志保留周期与数据导出附件",
  },
  {
    title: "SLA 书面交付",
    desc: "签署书面服务等级与专属技术支持响应机制",
  },
] as const;

export interface PricingCalculatorProps {
  initialPlans: PlanDraft[];
  appOrigin: string;
}

export function PricingCalculator({ initialPlans, appOrigin }: PricingCalculatorProps) {
  const [plans, setPlans] = useState<PlanDraft[]>(initialPlans);
  const [cycle, setCycle] = useState<Cycle>("year");
  const [currency, setCurrency] = useState<Currency>("CNY");
  const [savingPlanId, setSavingPlanId] = useState<string | null>(null);
  const [savedIntent, setSavedIntent] = useState<SavedPlanIntentState | null>(null);
  const [saveError, setSaveError] = useState<SavePlanIntentError | null>(null);
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const [allowRegistration, setAllowRegistration] = useState(true);

  useIsomorphicLayoutEffect(() => {
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
  }, [appOrigin]);

  useEffect(() => {
    const bootMeta = readBootPublicMeta();
    if (bootMeta && bootMeta.allow_registration === false) {
      setAllowRegistration(false);
    }
    let cancelled = false;
    void fetchPublicMeta().then((meta) => {
      if (cancelled || !meta) return;
      setAllowRegistration(meta.allow_registration !== false);
    });
    return () => {
      cancelled = true;
    };
  }, [appOrigin]);

  const { session, loaded, hinted } = useAuthSession(effectiveAppOrigin);
  const isAuthenticated = session.authenticated || (hinted && !loaded);
  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");
  const loginHref = `${normalizedOrigin}/login`;
  const dashboardHref = getDashboardHref(normalizedOrigin, session.default_workspace_slug);
  const savedDashboardHref = savedIntent
    ? session.default_workspace_slug?.trim()
      ? `${normalizedOrigin}/w/${encodeURIComponent(session.default_workspace_slug.trim())}/billing?plan_intent=${encodeURIComponent(savedIntent.token)}`
      : `${normalizedOrigin}/?plan_intent=${encodeURIComponent(savedIntent.token)}`
    : dashboardHref;
  const savedLoginHref = savedIntent
    ? `${normalizedOrigin}/login?plan_intent=${encodeURIComponent(savedIntent.token)}`
    : loginHref;
  const savedRegisterHref = savedIntent
    ? `${normalizedOrigin}/register?plan_intent=${encodeURIComponent(savedIntent.token)}`
    : `${normalizedOrigin}/register`;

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
        // 静默保留默认套餐配置，绝不打断页面交互
      });
    return () => {
      cancelled = true;
    };
  }, [initialPlans]);

  const handleSelectPlan = async (plan: PlanDraft) => {
    const meta = TIER_META[plan.tier] ?? { name: plan.tier, tagline: "", ctaLabel: "选择" };
    if (plan.tier === "enterprise") {
      window.location.assign("/contact");
      return;
    }

    const isUnauthFree = !isAuthenticated && plan.tier === "free";
    const freeFallbackHref = `${normalizedOrigin}/${allowRegistration ? "register" : "login"}`;

    setSavingPlanId(plan.id);
    setSaveError(null);
    setSavedIntent(null);

    try {
      const bootRes = await fetch("/api/v1/auth/bootstrap", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!bootRes.ok) {
        if (isUnauthFree) {
          window.location.assign(freeFallbackHref);
          return;
        }
        setSaveError({
          plan,
          planName: meta.name,
          message: "暂时无法获取安全验证信息，请刷新页面后重试。",
        });
        return;
      }
      const bootData = (await bootRes.json().catch(() => null)) as { csrf?: unknown } | null;
      const csrf = typeof bootData?.csrf === "string" ? bootData.csrf.trim() : "";
      if (!csrf) {
        if (isUnauthFree) {
          window.location.assign(freeFallbackHref);
          return;
        }
        setSaveError({
          plan,
          planName: meta.name,
          message: "未获取到安全验证令牌，请刷新页面后重试。",
        });
        return;
      }

      const res = await fetch("/api/v1/plan-intents", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-CSRF-Token": csrf,
          "Idempotency-Key": generateIdempotencyKey(),
        },
        body: JSON.stringify({
          plan_id: plan.id,
          cycle,
          currency,
        }),
      });

      const payload = (await res.json().catch(() => null)) as
        | { intent_token?: unknown; detail?: unknown; title?: unknown }
        | null;

      if (!res.ok) {
        if (isUnauthFree) {
          window.location.assign(freeFallbackHref);
          return;
        }
        const reason =
          typeof payload?.detail === "string" && payload.detail.trim()
            ? payload.detail.trim()
            : typeof payload?.title === "string" && payload.title.trim()
              ? payload.title.trim()
              : `服务返回异常状态（HTTP ${res.status}），请稍后重试。`;
        setSaveError({ plan, planName: meta.name, message: reason });
        return;
      }

      const token =
        typeof payload?.intent_token === "string" ? payload.intent_token.trim() : "";
      if (!PLAN_INTENT_TOKEN_RE.test(token)) {
        if (isUnauthFree) {
          window.location.assign(freeFallbackHref);
          return;
        }
        setSaveError({
          plan,
          planName: meta.name,
          message: "服务端未返回有效的方案引用令牌，请重试或登录后手动选择方案。",
        });
        return;
      }

      let storageBlocked = false;
      try {
        window.sessionStorage.setItem(PLAN_INTENT_TOKEN_KEY, token);
        window.sessionStorage.removeItem(LEGACY_PLAN_INTENT_KEY);
      } catch {
        // 浏览器禁用本地存储时仍可完全依赖 URL 中的服务端安全引用链接
        storageBlocked = true;
      }

      if (isUnauthFree) {
        window.location.assign(`${freeFallbackHref}?plan_intent=${encodeURIComponent(token)}`);
        return;
      }

      setSavedIntent({
        token,
        planName: meta.name,
        tier: plan.tier,
        cycle,
        currency,
        storageBlocked,
      });
    } catch {
      if (isUnauthFree) {
        window.location.assign(freeFallbackHref);
        return;
      }
      setSaveError({
        plan,
        planName: meta.name,
        message: "网络异常，暂时无法连接服务保存本次套餐选择。请检查网络后重试。",
      });
    } finally {
      setSavingPlanId(null);
    }
  };

  const publicPlans = plans.filter((p) => p.tier !== "enterprise");
  const entPlan = plans.find((p) => p.tier === "enterprise");

  // 动态计算当前币种下真实的最高年付节省百分比，绝不写死 20%
  const maxAnnualSavePct = publicPlans.reduce((best, plan) => {
    const pair = resolvePricePair(plan, currency);
    if (!pair || pair.month <= 0 || pair.year >= pair.month * 12) return best;
    const pct = Math.round(((pair.month * 12 - pair.year) / (pair.month * 12)) * 100);
    return pct > best ? pct : best;
  }, 0);

  return (
    <div className="pricing-shell">
      {/* 居中精致双控件条 */}
      <div className="pricing-controls">
        <div
          className="segmented-sliding pricing-cycle-seg"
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
            <span>年付</span>
            {maxAnnualSavePct > 0 ? (
              <span className="pricing-save-badge">立省 {maxAnnualSavePct}%</span>
            ) : null}
          </button>
        </div>

        <div
          className="segmented-sliding pricing-currency-seg"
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

      {savedIntent ? (
        <div className="pricing-saved-notice">
          <Alert tone="ok" title="已保存方案选择（不会自动扣款）">
            <p style={{ margin: "0 0 10px" }}>
              已选择「{savedIntent.planName}」（{savedIntent.cycle === "year" ? "年付" : "月付"} ·{" "}
              {savedIntent.currency}）。
              {savedIntent.storageBlocked
                ? "当前浏览器已禁用本地存储，已通过安全引用链接为您传递本次选择。"
                : "登录后需由空间所有者确认空间与最新核定价格及账单条款，不会自动扣款。"}
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {isAuthenticated ? (
                <a href={savedDashboardHref} className="lk-btn lk-btn-primary lk-btn-sm">
                  <span className="lk-btn-label">前往控制台确认方案</span>
                </a>
              ) : (
                <>
                  <a href={savedLoginHref} className="lk-btn lk-btn-primary lk-btn-sm">
                    <span className="lk-btn-label">
                      {allowRegistration ? "前往登录并确认空间" : "登录已有账号并确认空间"}
                    </span>
                  </a>
                  {allowRegistration ? (
                    <a href={savedRegisterHref} className="lk-btn lk-btn-secondary lk-btn-sm">
                      <span className="lk-btn-label">免费注册并继续</span>
                    </a>
                  ) : null}
                </>
              )}
              <Button variant="ghost" size="sm" onClick={() => setSavedIntent(null)}>
                知道了
              </Button>
            </div>
          </Alert>
        </div>
      ) : null}

      {saveError ? (
        <div className="pricing-saved-notice">
          <Alert tone="warn" title="未能保存套餐选择">
            <p style={{ margin: "0 0 10px" }}>
              未能为「{saveError.planName}」生成安全选择引用：{saveError.message}
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Button
                variant="primary"
                size="sm"
                pending={savingPlanId === saveError.plan.id}
                loadingLabel="正在重试…"
                onClick={() => void handleSelectPlan(saveError.plan)}
              >
                重试保存
              </Button>
              <a href={isAuthenticated ? dashboardHref : loginHref} className="lk-btn lk-btn-secondary lk-btn-sm">
                <span className="lk-btn-label">
                  {isAuthenticated ? "直接前往控制台" : "直接前往登录（登录后手动重选）"}
                </span>
              </a>
              <Button variant="ghost" size="sm" onClick={() => setSaveError(null)}>
                关闭
              </Button>
            </div>
          </Alert>
        </div>
      ) : null}

      {/* 4 档套餐卡片：专业版作为整页绝对视觉焦点 */}
      <div className="pricing-grid">
        {publicPlans.map((plan) => {
          const meta = TIER_META[plan.tier] ?? {
            name: plan.tier,
            tagline: "按空间配额计费。",
            ctaLabel: `选择${plan.tier}`,
          };
          const pair = resolvePricePair(plan, currency);
          const isFree = plan.tier === "free" || !pair || (pair.month === 0 && pair.year === 0);
          const yearMonthlyEqMinor = pair ? Math.round(pair.year / 12) : 0;
          const monthlyEqMinor = pair
            ? cycle === "year"
              ? yearMonthlyEqMinor
              : pair.month
            : 0;
          const otherMonthlyEqMinor = pair
            ? cycle === "year"
              ? pair.month
              : yearMonthlyEqMinor
            : 0;
          const yearSavingsMinor =
            pair && pair.month > 0 ? Math.max(0, pair.month * 12 - pair.year) : 0;
          const yearMetaContent = pair ? (
            <>
              {pair.month > yearMonthlyEqMinor ? (
                <span className="plan-price-strike lk-tabular">
                  原价 {formatMoney(pair.month, currency)}/月
                </span>
              ) : null}
              <span className="plan-price-sub lk-tabular">
                年付 {formatMoney(pair.year, currency)}
                {yearSavingsMinor > 0
                  ? ` · 省 ${formatMoney(yearSavingsMinor, currency)}`
                  : ""}
              </span>
            </>
          ) : null;
          const monthMetaContent = pair ? (
            <span className="plan-price-sub lk-tabular">
              按月灵活结算 {formatMoney(pair.month, currency)}/月
            </span>
          ) : null;
          const highlights = buildPlanHighlights(plan);

          return (
            <article
              key={plan.id}
              className={`plan-card${meta.featured ? " plan-card-featured" : ""}`}
            >
              {meta.featured ? <span className="plan-card-crown" aria-hidden="true" /> : null}
              <div className="plan-card-body">
                <header className="plan-card-top">
                  <div className="plan-head">
                    <h2 className="plan-name">{meta.name}</h2>
                    {meta.featured ? (
                      <span className="plan-featured-tag">推荐</span>
                    ) : plan.tier === "business" ? (
                      <span className="plan-tier-pill">大规模分发</span>
                    ) : null}
                  </div>
                  <p className="plan-tagline">{meta.tagline}</p>
                </header>

                <div className="plan-price-wrap">
                  <div className="plan-price-row-stack">
                    <div className="plan-price-row is-active" key={`${cycle}-${currency}`}>
                      <span className="plan-price lk-tabular">
                        {pair ? formatMoney(monthlyEqMinor, currency) : "定制"}
                      </span>
                      {pair ? <span className="plan-price-unit">/ 月</span> : null}
                    </div>
                    {!isFree && pair ? (
                      <div className="plan-price-row is-sizer" aria-hidden="true">
                        <span className="plan-price lk-tabular">
                          {formatMoney(otherMonthlyEqMinor, currency)}
                        </span>
                        <span className="plan-price-unit">/ 月</span>
                      </div>
                    ) : null}
                  </div>

                  <div className="plan-price-meta">
                    {isFree ? (
                      <div className="plan-price-meta-layer is-active">
                        <span className="plan-price-sub">免费基础配额，无需绑定付款方式</span>
                      </div>
                    ) : pair ? (
                      <>
                        <div className="plan-price-meta-layer is-active">
                          {cycle === "year" ? yearMetaContent : monthMetaContent}
                        </div>
                        <div className="plan-price-meta-layer is-sizer" aria-hidden="true">
                          {cycle === "year" ? monthMetaContent : yearMetaContent}
                        </div>
                      </>
                    ) : (
                      <div className="plan-price-meta-layer is-active">
                        <span className="plan-price-sub">按协议定义结算方式</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="plan-cta-wrap">
                  <Button
                    variant={meta.featured ? "primary" : "secondary"}
                    size="lg"
                    fullWidth
                    pending={savingPlanId === plan.id}
                    disabled={savingPlanId !== null && savingPlanId !== plan.id}
                    loadingLabel="正在保存选择…"
                    onClick={() => {
                      if (isAuthenticated && plan.tier === "free") {
                        window.location.assign(dashboardHref);
                        return;
                      }
                      void handleSelectPlan(plan);
                    }}
                  >
                    {isAuthenticated
                      ? plan.tier === "free"
                        ? "进入控制台"
                        : plan.tier === "enterprise"
                          ? meta.ctaLabel
                          : `前往控制台选购${meta.name}`
                      : !allowRegistration && plan.tier === "free"
                        ? "登录已有账号"
                        : meta.ctaLabel}
                  </Button>
                </div>

                <div className="plan-features-wrap">
                  <p className="plan-features-label">
                    {plan.tier === "free"
                      ? "包含基础能力："
                      : plan.tier === "lite"
                        ? "相比免费版，额外包含："
                        : plan.tier === "pro"
                          ? "核心团队权益："
                          : "企业级高容量权益："}
                  </p>
                  <ul className="plan-check-list">
                    {highlights.map((item) => (
                      <li key={item.text} className={item.highlight ? "is-highlight" : undefined}>
                        <CheckIcon featured={Boolean(meta.featured && item.highlight)} />
                        <span>{item.text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      <p className="pricing-cards-footnote">
        * 所有套餐均按月度重置创建与下载流量配额，超额自动暂停分发，不会未经确认产生额外费用。升级套餐即刻生效，同档位提前续费自动顺延剩余有效期。
      </p>

      {/* 企业定制版：深炭曜石高质感横向旗舰锚点卡 */}
      {entPlan ? (
        <article className="plan-enterprise-banner">
          <div className="plan-enterprise-glow" aria-hidden="true" />
          <div className="plan-enterprise-copy">
            <div className="plan-enterprise-head">
              <h2 className="plan-enterprise-title">企业定制版</h2>
              <p className="plan-enterprise-desc">
                面向大型组织与高合规场景，提供按需定制的分发配额、独立隔离与书面 SLA 承诺。
              </p>
            </div>
            <div className="plan-enterprise-grid">
              {ENTERPRISE_COMMITMENTS.map((item) => (
                <div key={item.title} className="plan-enterprise-item">
                  <span className="plan-enterprise-item-icon" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 8.5 6.3 11.8 13 4.8" />
                    </svg>
                  </span>
                  <div>
                    <strong>{item.title}</strong>
                    <span>{item.desc}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="plan-enterprise-cta">
            <div className="plan-enterprise-price">按需签约</div>
            <p className="plan-enterprise-price-sub">由双方签署书面协议后生效</p>
            <button
              type="button"
              className="plan-enterprise-btn"
              onClick={() => handleSelectPlan(entPlan)}
            >
              联系方案顾问
            </button>
          </div>
        </article>
      ) : null}

      {/* 完整配额对比表：4 大分组 + 吸顶联动表头 + 专业版整列贯穿微蓝高亮 */}
      <section className="pricing-matrix-section" aria-labelledby="quota-matrix-heading">
        <div className="pricing-matrix-head">
          <div>
            <h2 id="quota-matrix-heading" className="pricing-matrix-title">
              完整配额与功能对比
            </h2>
            <p className="pricing-matrix-desc">
              表头价格与当前所选计费周期（{cycle === "year" ? "年付折后月均" : "按月结算"}）及币种（{currency}）实时联动。
            </p>
          </div>
          <div className="pricing-matrix-legend" aria-hidden="true">
            <span className="matrix-legend-item">
              <MatrixCheck label="支持" />
              <span>支持</span>
            </span>
            <span className="matrix-legend-item">
              <MatrixMinus label="不支持" />
              <span>不支持</span>
            </span>
          </div>
        </div>

        <div className="pricing-matrix-wrap">
          <table className="pricing-matrix">
            <thead>
              <tr>
                <th scope="col" className="matrix-sticky-col matrix-corner-th">
                  <span className="matrix-corner-label">功能与配额项</span>
                </th>
                {plans.map((p) => {
                  const meta = TIER_META[p.tier] ?? { name: p.tier, tagline: "", ctaLabel: "" };
                  const pair = resolvePricePair(p, currency);
                  const isFeatured = p.tier === "pro";
                  const isEnt = p.tier === "enterprise";
                  const monthlyMinor = pair
                    ? cycle === "year"
                      ? Math.round(pair.year / 12)
                      : pair.month
                    : 0;
                  return (
                    <th
                      key={p.id}
                      scope="col"
                      className={`matrix-plan-th${isFeatured ? " is-featured" : ""}`}
                    >
                      <div className="matrix-plan-th-inner">
                        {isFeatured ? (
                          <span className="matrix-featured-tag">推荐</span>
                        ) : (
                          <span className="matrix-featured-spacer" aria-hidden="true" />
                        )}
                        <span className="matrix-plan-name">{meta.name}</span>
                        <span className="matrix-plan-price lk-tabular">
                          {isEnt
                            ? "按需签约"
                            : pair
                              ? `${formatMoney(monthlyMinor, currency)}/月`
                              : "定制"}
                        </span>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {MATRIX_GROUPS.map((group) => (
                <FragmentGroup key={group.id} group={group} plans={plans} />
              ))}
            </tbody>
          </table>
        </div>

        <p className="pricing-matrix-footnote">
          * 存储空间与出口流量均按十进制 GB / TB 计算。若某项显示为「无固定上限*」，表示无硬数量上限但仍受合理使用与风控策略约束；企业版配额与 SLA 需双方签署书面协议后确定。
        </p>
      </section>
    </div>
  );
}

function FragmentGroup({ group, plans }: { group: MatrixGroup; plans: PlanDraft[] }) {
  return (
    <>
      <tr className="matrix-group-row">
        <th scope="colgroup" colSpan={plans.length + 1} className="matrix-group-th">
          <span>{group.title}</span>
        </th>
      </tr>
      {group.rows.map((row) => (
        <tr key={row.key} className="matrix-data-row">
          <th scope="row" className="matrix-sticky-col matrix-row-th">
            <span className="matrix-row-label">{row.label}</span>
            {row.hint ? <span className="matrix-row-hint">{row.hint}</span> : null}
          </th>
          {plans.map((p) => {
            const isFeatured = p.tier === "pro";
            return (
              <td
                key={p.id}
                className={`matrix-val-td${isFeatured ? " is-featured" : ""}`}
              >
                {row.render(p)}
              </td>
            );
          })}
        </tr>
      ))}
    </>
  );
}
