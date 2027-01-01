import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  FormSkeleton,
  Icon,
  Skeleton,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface PromoPriceOverride {
  CNY?: { month?: number; year?: number };
  USD?: { month?: number; year?: number };
}

export interface PromoCampaignItem {
  slug: string;
  name: string;
  enabled: boolean;
  theme?: string;
  in_header_nav?: boolean;
  badge?: string;
  headline: string;
  subheadline?: string;
  description?: string;
  starts_at?: string;
  ends_at?: string;
  discount_pct?: number;
  highlights?: string[];
  rules?: string[];
  plan_prices?: Record<string, PromoPriceOverride>;
  updated_at?: string;
}

interface PromosResponse {
  items?: PromoCampaignItem[];
  campaigns?: PromoCampaignItem[];
  web_origin?: string;
  version?: number;
  updated_at?: string;
}

const DEFAULT_PROMO_PRESETS: PromoCampaignItem[] = [
  {
    slug: "new-year",
    name: "元旦",
    enabled: false,
    badge: "新年启程特惠",
    headline: "元旦新年订阅礼遇，全年分发从容起步",
    subheadline: "新年伊始新购或续费指定套餐享限时直降，为您全年短链、文件、文本与自定义域名配额提前锁定更优单价。",
    description: "面向新年规划团队协作与内容分发的个人创作者及企业空间，支持月付、年付及账户余额自动抵扣，续费时长按原到期日顺延。",
    highlights: [
      "新购与老用户提前续费同享折扣，已购剩余时长自动顺延不浪费",
      "支持绑定独立品牌域名与自动签发 TLS 1.3 证书，开年即刻上线",
      "人民币与美元双币种实时核价，支付完成自动生成可打印电子收据",
    ],
    rules: [
      "活动仅在有效起止时间内生效，最终实付金额以结账页服务端实时核验为准。",
      "账户可用余额将按当前币种优先抵扣，不足部分通过在线支付补足。",
    ],
  },
  {
    slug: "spring-festival",
    name: "春节",
    enabled: false,
    badge: "新春团圆礼遇",
    headline: "新春限时订阅回馈，节假日分发稳如磐石",
    subheadline: "春节期间升级或续订专业版、商业版享新春专享折扣，节日期间全天候保障短链跳转与文件高速分发。",
    description: "专为春节营销活动、拜年素材分享及节后开工扩容准备的限时专场，助您轻松应对节日流量高峰与多渠道传播需求。",
    highlights: [
      "专业版与商业版同步让利，月度创建额度与文件出站流量大幅扩容",
      "支持自定义访问密码、有效期与阅后即焚，敏感资料分发更安心",
      "升级即时生效，节前囤货续订自动衔接现有订阅周期",
    ],
    rules: [
      "支持新购、升档及提前续费，同一工作空间可按需选择月付或年付周期。",
      "若活动期间发生退款申请，将依据实付金额与平台现行退款政策处理。",
    ],
  },
  {
    slug: "618",
    name: "618",
    enabled: false,
    badge: "618 年中直降",
    headline: "618 年中大促专场，高频投放轻松扩容",
    subheadline: "年中大促精选套餐限时直降，一次补齐月度短链配额、自定义域名数量、团队成员席位与精细化数据分析。",
    description: "专为电商运营、广告投放团队与私域增长负责人打造的年中扩容窗口，助力大促期间精准追踪每一条外链转化。",
    highlights: [
      "精选多档主力套餐年中底价直降，无需繁琐领券，结账页自动核减",
      "支持智能分流、UTM 归因分析与地域分布统计，实时洞察大促流量",
      "支持批量导入短链与高速 API 集成，大幅提升运营上新效率",
    ],
    rules: [
      "活动价格仅适用于 618 专场有效期内创建的结账订单，逾期自动恢复原价。",
      "企业定制版如需大额并发或专属资源池，请联系客户团队获取定制报价。",
    ],
  },
  {
    slug: "national-day",
    name: "国庆节",
    enabled: false,
    badge: "金秋国庆特惠",
    headline: "国庆金秋限时特惠，轻松升级高阶空间",
    subheadline: "国庆长假期间新购与续费指定套餐享金秋专享折扣，个人主页、短链与云端文件随时随地可靠交付。",
    description: "无论假期出行资料分享还是节后四季度业务冲刺，均可在国庆专场以更优成本完成工作空间升级与续费。",
    highlights: [
      "全线自助套餐限时特惠，年付叠加折扣更具长期性价比",
      "长假期间系统持续自动监控域名解析与证书续期，安心出行无忧",
      "支持随时导出完整合规电子收据，便于企业节后统一报销归档",
    ],
    rules: [
      "金秋特惠覆盖轻量版、专业版与商业版，结账前可自由切换周期对比实时报价。",
      "系统不会在未经您明确确认的情况下自动扣款，请放心浏览并试算。",
    ],
  },
  {
    slug: "double-11",
    name: "双十一",
    enabled: false,
    badge: "双十一年度钜惠",
    headline: "双十一年度订阅钜惠，全年性价比之选",
    subheadline: "年度重磅折扣窗口开启，多档自助套餐同步直降，助力内容创作者与成长型团队以更低成本锁定整年配额。",
    description: "作为全年力度最大的核心回馈节点，双十一专场同步支持微信支付、支付宝与余额抵扣，新购与老客续费同享透明底价。",
    highlights: [
      "年度重点折扣力度，专业版与商业版年付方案直省可观预算",
      "全面解锁隐藏品牌角标、CSV 数据导出与高配额文件分发通道",
      "支持多工作空间独立下单与统一账单管理，满足团队多项目需求",
    ],
    rules: [
      "双十一专场价格以服务端实时核验结果为准，严禁任何形式的恶意刷单或套利。",
      "每个工作空间在活动期内均可享受续费或升级优惠，不限制老用户参与。",
    ],
  },
  {
    slug: "black-friday",
    name: "黑色星期五",
    enabled: false,
    badge: "Black Friday 特惠",
    headline: "黑色星期五全球同享直降，双币种透明特惠",
    subheadline: "黑五期间人民币（CNY）与美元（USD）双币种同步开放限时直降，跨境团队与独立开发者均可即刻享受年度好价。",
    description: "面向出海业务、全球化产品团队与跨区域协作用户打造的黑五专场，全球低延迟解析与多币种电子收据同步就绪。",
    highlights: [
      "CNY 与 USD 双币种独立定价与同等折扣力度，跨境结算更透明",
      "支持全球多地区访问统计、独立品牌短链与自动化 API 密钥管理",
      "即时开通生效，提供标准合规电子收据满足境内外报销要求",
    ],
    rules: [
      "您可在结账前自由切换人民币或美元币种，系统将按对应币种实时展示活动价。",
      "活动倒计时结束后将自动切回常规目录价，未支付过期订单不再保留优惠。",
    ],
  },
  {
    slug: "cyber-monday",
    name: "网络星期一",
    enabled: false,
    badge: "Cyber Monday 返场",
    headline: "网络星期一开发者返场专场，解锁更高接口配额",
    subheadline: "面向研发、运维与自动化工作流团队的限时返场优惠，轻松升级高 RPM 接口速率、Webhook 推送与多域名配额。",
    description: "错过黑五仍可把握网络星期一返场窗口，专为需要高频调用 API、自动化分发文档与构建自定义短链基础设施的技术团队准备。",
    highlights: [
      "返场延续黑五同等诚意折扣，重点面向专业版与商业版扩容",
      "提供细粒度 API 令牌权限、Webhook 签名验签与详尽操作审计日志",
      "支持快速绑定多个业务子域名并自动维护全链路 HTTPS 加密",
    ],
    rules: [
      "网络星期一为黑五后限时返场窗口，结束后本年度常规海外大促即告收官。",
      "已有订阅用户在活动期内续费或升档同样可享本次返场活动价格。",
    ],
  },
  {
    slug: "christmas",
    name: "圣诞节",
    enabled: false,
    badge: "岁末暖心礼遇",
    headline: "岁末暖心订阅续费礼遇，从容迎接新一年",
    subheadline: "年底盘点与续订良机，为您的个人或团队工作空间提前锁定来年的短链、存储与成员席位，续费时长自动顺延。",
    description: "适合年末整理年度资料包、归档项目文档并提前完成次年服务预算采购的个人用户与企业团队。",
    highlights: [
      "年底续订与新购同享折扣，帮助团队高效使用年度剩余软件采购预算",
      "支持一键导出规范电子收据，清晰列明订单号、空间与实付明细",
      "所有历史短链、统计数据与自定义域名平滑延续，零停机零迁移成本",
    ],
    rules: [
      "活动期内完成的年付续费将在当前到期时间基础上整年顺延。",
      "如需多人协作与多空间集中开票说明，可随时在控制台提交工单获取协助。",
    ],
  },
  {
    slug: "anniversary",
    name: "周年庆",
    enabled: false,
    badge: "品牌周年回馈",
    headline: "品牌周年诚意回馈，致谢每一位同行者",
    subheadline: "感谢一路相伴！周年庆期间向所有新老用户开放指定套餐限时回馈价，老用户提前续费完整保留原有剩余时长。",
    description: "面向长期信赖与支持我们的创作者、开发者与企业客户推出的周年答谢专场，以透明实惠的订阅方案陪伴您的下一个里程碑。",
    highlights: [
      "新老用户一视同仁，老客户续订不设门槛、剩余订阅天数自动累计",
      "全线升级更精致的链接管理、文件直传与访问洞察工作台体验",
      "活动折扣由服务端自动核减，所见即所得，无隐性附加条款",
    ],
    rules: [
      "周年回馈价仅在活动公示有效期内有效，具体适用套餐与价格以结账页为准。",
      "活动最终解释与账单核验均遵循平台公开服务条款与透明计费原则。",
    ],
  },
  {
    slug: "special",
    name: "临时专场",
    enabled: false,
    badge: "限时专场特惠",
    headline: "本期限时专场开启，按需升级专属分发能力",
    subheadline: "面向版本焕新、生态合作与主题回馈开放的限时专场，精选套餐立享折扣，轻松扩展空间配额与自定义品牌域名。",
    description: "预留给重大版本发布、品牌联名或阶段性回馈活动的通用专场模板，您可直接启用或按实际主题微调文案与价目。",
    highlights: [
      "灵活覆盖单档或多档指定套餐，支持全局折扣或精细化单档覆写定价",
      "支持一键推送至官网页眉导航入口，活动下线时自动清理避免死链",
      "全链路对接控制台账单核价，访客点击即可平滑完成选型与结账",
    ],
    rules: [
      "本专场为阶段性限时活动，实际起止时间与适用档位以页面实时展示为准。",
      "最终下单前均会在控制台明确展示实时报价明细，确认后才会发起支付。",
    ],
  },
];

const OVERRIDE_TIERS: Array<{ tier: "lite" | "pro" | "business"; label: string }> = [
  { tier: "lite", label: "轻量版" },
  { tier: "pro", label: "专业版" },
  { tier: "business", label: "商业版" },
];

function toDatetimeLocal(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(val: string): string | undefined {
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

function minorToYuanInput(minor: number | undefined): string {
  if (typeof minor !== "number" || !Number.isFinite(minor) || minor < 0) return "";
  return (minor / 100).toString();
}

type ParsedYuanResult =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

function yuanInputToMinor(raw: string, fieldLabel: string): ParsedYuanResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, error: `${fieldLabel} 必须是大于或等于 0 的数字，最多保留两位小数。` };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `${fieldLabel} 数值无效，请输入非负金额。` };
  }
  return { ok: true, value: Math.round(n * 100) };
}

function getPromoStatusMeta(item: PromoCampaignItem): {
  label: string;
  tone: "ok" | "warn" | "neutral" | "brand";
} {
  if (!item.enabled) return { label: "未开启", tone: "neutral" };
  const now = Date.now();
  const startMs = item.starts_at ? new Date(item.starts_at).getTime() : NaN;
  const endMs = item.ends_at ? new Date(item.ends_at).getTime() : NaN;
  if (Number.isFinite(startMs) && startMs > now) {
    return { label: "未开始", tone: "brand" };
  }
  if (Number.isFinite(endMs) && endMs < now) {
    return { label: "已结束", tone: "warn" };
  }
  return { label: "已启用", tone: "ok" };
}

function buildPromoUrl(slug: string, serverWebOrigin?: string, fallbackWebOrigin?: string): string {
  const runtime = getRuntimeConfig();
  const rawOrigin = serverWebOrigin?.trim() || runtime.webOrigin?.trim() || fallbackWebOrigin?.trim() || "";
  const base = rawOrigin
    ? rawOrigin.replace(/\/+$/, "")
    : typeof window !== "undefined"
      ? window.location.origin
      : "";
  return `${base}/promo/${encodeURIComponent(slug)}`;
}

type TierOverrideDraft = Record<
  "lite" | "pro" | "business",
  { cnyMonth: string; cnyYear: string; usdMonth: string; usdYear: string }
>;

function extractOverrideDraft(item: PromoCampaignItem): TierOverrideDraft {
  const out: TierOverrideDraft = {
    lite: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
    pro: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
    business: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
  };
  for (const { tier } of OVERRIDE_TIERS) {
    const ov = item.plan_prices?.[tier];
    if (!ov) continue;
    out[tier] = {
      cnyMonth: minorToYuanInput(ov.CNY?.month),
      cnyYear: minorToYuanInput(ov.CNY?.year),
      usdMonth: minorToYuanInput(ov.USD?.month),
      usdYear: minorToYuanInput(ov.USD?.year),
    };
  }
  return out;
}

export function PromosSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [selectedSlug, setSelectedSlug] = useState<string>("new-year");
  const [enabled, setEnabled] = useState(false);
  const [headline, setHeadline] = useState("");
  const [subheadline, setSubheadline] = useState("");
  const [description, setDescription] = useState("");
  const [badge, setBadge] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [discountPercent, setDiscountPercent] = useState("");
  const [highlights, setHighlights] = useState<string[]>([]);
  const [rules, setRules] = useState<string[]>([]);
  const [overrides, setOverrides] = useState<TierOverrideDraft>({
    lite: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
    pro: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
    business: { cnyMonth: "", cnyYear: "", usdMonth: "", usdYear: "" },
  });
  const [navLabel, setNavLabel] = useState("");
  const [saving, setSaving] = useState(false);
  const [navBusy, setNavBusy] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-promos"],
    queryFn: () => staffFetch<PromosResponse>("/api/v1/staff/settings/promos"),
    enabled: Boolean(staff),
  });

  const generalOriginQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-general-origins"],
    queryFn: () =>
      staffFetch<{ runtime_origins?: { web_origin?: string } }>("/api/v1/staff/settings/general"),
    enabled:
      Boolean(staff) &&
      (role === "super_admin" || role === "security") &&
      !query.data?.web_origin &&
      !getRuntimeConfig().webOrigin,
    staleTime: 60_000,
    retry: false,
  });
  const serverWebOrigin = query.data?.web_origin;
  const fallbackWebOrigin = generalOriginQuery.data?.runtime_origins?.web_origin;

  const promos = useMemo<PromoCampaignItem[]>(() => {
    const serverList = query.data?.items ?? query.data?.campaigns ?? [];
    if (serverList.length === 0) return DEFAULT_PROMO_PRESETS;
    const bySlug = new Map<string, PromoCampaignItem>();
    for (const item of serverList) {
      if (item && item.slug) bySlug.set(item.slug, item);
    }
    const merged: PromoCampaignItem[] = DEFAULT_PROMO_PRESETS.map((preset) => {
      const hit = bySlug.get(preset.slug);
      if (hit) {
        bySlug.delete(preset.slug);
        return { ...preset, ...hit, name: hit.name || preset.name };
      }
      return preset;
    });
    for (const extra of bySlug.values()) {
      merged.push(extra);
    }
    return merged;
  }, [query.data]);

  const activePromo = promos.find((p) => p.slug === selectedSlug) ?? promos[0]!;

  useEffect(() => {
    if (!activePromo) return;
    if (selectedSlug !== activePromo.slug) setSelectedSlug(activePromo.slug);
    setEnabled(Boolean(activePromo.enabled));
    setHeadline(activePromo.headline ?? "");
    setSubheadline(activePromo.subheadline ?? "");
    setDescription(activePromo.description ?? "");
    setBadge(activePromo.badge ?? "");
    setStartsAt(toDatetimeLocal(activePromo.starts_at));
    setEndsAt(toDatetimeLocal(activePromo.ends_at));
    setDiscountPercent(
      typeof activePromo.discount_pct === "number" && activePromo.discount_pct > 0
        ? String(activePromo.discount_pct)
        : "80",
    );
    setHighlights(Array.isArray(activePromo.highlights) ? [...activePromo.highlights] : []);
    setRules(Array.isArray(activePromo.rules) ? [...activePromo.rules] : []);
    setOverrides(extractOverrideDraft(activePromo));
    setNavLabel(activePromo.badge || activePromo.name || "");
  }, [activePromo?.slug, query.dataUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // 仅在切换活动 slug 时清除上一条提示反馈，避免保存后 refetch 刷新 dataUpdatedAt 抹掉成功提示
  useEffect(() => {
    setFeedback(null);
  }, [selectedSlug]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit || !activePromo) return;
    if (!headline.trim()) {
      setFeedback({ tone: "warn", text: "请填写活动主标题。" });
      return;
    }
    const sIso = fromDatetimeLocal(startsAt);
    const eIso = fromDatetimeLocal(endsAt);
    if (sIso && eIso && new Date(sIso).getTime() >= new Date(eIso).getTime()) {
      setFeedback({ tone: "warn", text: "活动结束时间必须晚于开始时间。" });
      return;
    }

    const planOverrides: Record<string, PromoPriceOverride> = {};
    for (const { tier, label } of OVERRIDE_TIERS) {
      const draft = overrides[tier];
      const cmRes = yuanInputToMinor(draft.cnyMonth, `${label} 人民币月付覆写价`);
      if (!cmRes.ok) {
        setFeedback({ tone: "warn", text: cmRes.error });
        return;
      }
      const cyRes = yuanInputToMinor(draft.cnyYear, `${label} 人民币年付覆写价`);
      if (!cyRes.ok) {
        setFeedback({ tone: "warn", text: cyRes.error });
        return;
      }
      const umRes = yuanInputToMinor(draft.usdMonth, `${label} 美元月付覆写价`);
      if (!umRes.ok) {
        setFeedback({ tone: "warn", text: umRes.error });
        return;
      }
      const uyRes = yuanInputToMinor(draft.usdYear, `${label} 美元年付覆写价`);
      if (!uyRes.ok) {
        setFeedback({ tone: "warn", text: uyRes.error });
        return;
      }
      const cm = cmRes.value;
      const cy = cyRes.value;
      const um = umRes.value;
      const uy = uyRes.value;
      if (cm !== undefined || cy !== undefined || um !== undefined || uy !== undefined) {
        planOverrides[tier] = {
          ...(cm !== undefined || cy !== undefined
            ? { CNY: { ...(cm !== undefined ? { month: cm } : {}), ...(cy !== undefined ? { year: cy } : {}) } }
            : {}),
          ...(um !== undefined || uy !== undefined
            ? { USD: { ...(um !== undefined ? { month: um } : {}), ...(uy !== undefined ? { year: uy } : {}) } }
            : {}),
        };
      }
    }

    const pctRaw = discountPercent.trim();
    const pctNum = pctRaw ? Number(pctRaw) : 80;
    if (!Number.isInteger(pctNum) || pctNum < 10 || pctNum > 100) {
      setFeedback({ tone: "warn", text: "折后占比（discount_pct）需为 10–100 之间的整数（如 80 表示 8 折，100 表示按原价）。" });
      return;
    }

    const toCleanPromoPayload = (item: PromoCampaignItem) => ({
      slug: item.slug,
      name: item.name,
      enabled: Boolean(item.enabled),
      ...(item.theme !== undefined ? { theme: item.theme } : {}),
      badge: item.badge ?? "",
      headline: item.headline ?? "",
      subheadline: item.subheadline ?? "",
      description: item.description ?? "",
      starts_at: item.starts_at ?? "",
      ends_at: item.ends_at ?? "",
      discount_pct:
        typeof item.discount_pct === "number" && item.discount_pct >= 10 && item.discount_pct <= 100
          ? item.discount_pct
          : 80,
      highlights: Array.isArray(item.highlights) ? item.highlights : [],
      rules: Array.isArray(item.rules) ? item.rules : [],
      plan_prices: item.plan_prices ?? {},
    });

    const updatedItem: PromoCampaignItem = {
      ...activePromo,
      enabled,
      headline: headline.trim(),
      subheadline: subheadline.trim(),
      description: description.trim(),
      badge: badge.trim(),
      starts_at: sIso ?? "",
      ends_at: eIso ?? "",
      discount_pct: pctNum,
      highlights: highlights.map((h) => h.trim()).filter(Boolean),
      rules: rules.map((r) => r.trim()).filter(Boolean),
      plan_prices: planOverrides,
    };

    const nextItems = promos.map((p) =>
      toCleanPromoPayload(p.slug === activePromo.slug ? updatedItem : p),
    );

    setSaving(true);
    setFeedback(null);
    try {
      const resp = await staffFetch<{ auto_removed_header_nav?: string[] }>("/api/v1/staff/settings/promos", {
        method: "PUT",
        body: JSON.stringify({ items: nextItems }),
      });
      await query.refetch();
      const autoRemoved = Array.isArray(resp?.auto_removed_header_nav) ? resp.auto_removed_header_nav : [];
      if (autoRemoved.includes(activePromo.slug)) {
        setFeedback({
          tone: "ok",
          text: `已保存「${activePromo.name}」配置，并已自动将该活动直达链接从官网页眉导航移出。`,
        });
      } else if (autoRemoved.length > 0) {
        setFeedback({
          tone: "ok",
          text: `已保存「${activePromo.name}」配置，并已自动移出已关闭活动的页眉直达链接（${autoRemoved.join("、")}）。`,
        });
      } else {
        setFeedback({
          tone: "ok",
          text: `已保存「${activePromo.name}」活动配置。`,
        });
      }
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "保存活动配置失败，请稍后重试。",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleHeaderNav = async () => {
    if (!canEdit || !activePromo) return;
    const nextInNav = !activePromo.in_header_nav;
    setNavBusy(true);
    setFeedback(null);
    try {
      await staffFetch(
        `/api/v1/staff/settings/promos/${encodeURIComponent(activePromo.slug)}/header-nav`,
        {
          method: "POST",
          body: JSON.stringify({
            enabled: nextInNav,
            label: (navLabel.trim() || activePromo.badge || activePromo.name),
          }),
        },
      );
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: nextInNav
          ? `已将「${activePromo.name}」加入官网页眉导航。`
          : `已将「${activePromo.name}」从官网页眉导航移出。`,
      });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "更新官网页眉导航失败，请稍后重试。",
      });
    } finally {
      setNavBusy(false);
    }
  };

  const handleCopyLink = () => {
    const url = buildPromoUrl(activePromo.slug, serverWebOrigin, fallbackWebOrigin);
    void writeClipboard(url).then((ok) => {
      if (ok) {
        toast.ok(`已复制活动链接：${url}`);
      } else {
        toast.warn(`复制失败，请手动复制：${url}`);
      }
    });
  };

  const activeStatus = getPromoStatusMeta(activePromo);
  const previewUrl = buildPromoUrl(activePromo.slug, serverWebOrigin, fallbackWebOrigin);

  return (
    <SettingsLayout
      title="营销活动"
      subtitle="配置 9 大年度节日与 1 个通用临时专场活动页、折扣价格覆写与官网页眉直达入口"
    >
      <div className="space-y-5">
        {!canEdit ? (
          <MetaNote badge="只读模式">
            当前角色仅可查看活动配置，保存配置与切换页眉导航需超级管理员权限。
          </MetaNote>
        ) : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="py-10">
            <EmptyState
              kind={
                query.error instanceof StaffApiError && query.error.status === 403
                  ? "forbidden"
                  : "error"
              }
              title="无法加载营销活动配置"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading ? (
          <div className="space-y-5" role="status" aria-label="正在加载营销活动">
            <span className="sr-only">正在加载…</span>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (
                <Skeleton key={i} width="100%" height={78} radius={12} />
              ))}
            </div>
            <section className="adm-section-divider">
              <FormSkeleton fields={6} />
            </section>
          </div>
        ) : (
          <>
            {/* 10 大活动选择网格（9 大节日 + 1 通用临时专场，桌面 5×2） */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {promos.map((item) => {
                const st = getPromoStatusMeta(item);
                const active = item.slug === activePromo.slug;
                return (
                  <button
                    key={item.slug}
                    type="button"
                    data-active={active ? "true" : undefined}
                    onClick={() => setSelectedSlug(item.slug)}
                    className="adm-plan-tab w-full justify-between"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="truncate text-sm font-semibold text-[var(--fg)]">
                        {item.name}
                      </span>
                      <StatusBadge tone={st.tone} label={st.label} />
                    </div>
                    <div className="flex w-full items-center justify-between gap-2 text-xs text-[var(--muted)]">
                      <span className="lk-mono truncate">{item.slug}</span>
                      {item.in_header_nav ? (
                        <span className="shrink-0 font-medium text-[var(--brand)]">已在页眉</span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 当前活动编辑区（开放式水平分节，拆除冗余外盒） */}
            <form className="divide-y divide-[var(--line)] border-t border-[var(--line)]" onSubmit={handleSave} noValidate>
              {/* 顶部信息与快捷动作栏 */}
              <div className="flex flex-wrap items-center justify-between gap-3 py-5">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold text-[var(--fg)]">{activePromo.name}</h2>
                    <StatusBadge tone={activeStatus.tone} label={activeStatus.label} />
                    {activePromo.in_header_nav ? (
                      <StatusBadge tone="brand" label="已加入页眉导航" dot={false} />
                    ) : null}
                  </div>
                  <p className="text-xs text-[var(--muted)]">
                    直达链接：<span className="lk-mono text-[var(--fg)]">/promo/{activePromo.slug}</span>（加入页眉后访客点击直达本活动页，不展示其他活动）
                  </p>
                </div>

                <div className="adm-filter-actions">
                  {canEdit ? (
                    <div className="w-[144px]">
                      <TextInput
                        aria-label="页眉入口显示文案"
                        maxLength={16}
                        value={navLabel}
                        onChange={(e) => setNavLabel(e.target.value)}
                        placeholder="页眉显示文案"
                        className="adm-compact-input"
                      />
                    </div>
                  ) : null}
                  <Button size="sm" variant="secondary" onClick={handleCopyLink}>
                    <Icon name="copy" size="inline" />
                    <span>复制活动链接</span>
                  </Button>
                  <a
                    href={previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                  >
                    <Icon name="external" size="inline" />
                    <span>预览活动页</span>
                  </a>
                  {canEdit ? (
                    <Button
                      size="sm"
                      variant={activePromo.in_header_nav ? "secondary" : "primary"}
                      pending={navBusy}
                      disabled={!activePromo.in_header_nav && !activePromo.enabled}
                      title={!activePromo.in_header_nav && !activePromo.enabled ? "请先启用并保存该活动" : undefined}
                      onClick={() => void handleToggleHeaderNav()}
                    >
                      {activePromo.in_header_nav ? "移出页眉导航" : "一键加入官网页眉导航"}
                    </Button>
                  ) : null}
                </div>
              </div>

              {/* 基本配置（Stripe/Vercel 左右分栏） */}
              <div className="adm-split-section">
                <div className="adm-split-aside">
                  <h3 className="adm-split-title">基础信息与排期</h3>
                  <p className="adm-split-desc">
                    设置活动开关、起止时间、全局折扣与主副文案。开启后配合功能开关即可在前台生效。
                  </p>
                </div>
                <div className="adm-split-body">
                  <label className="adm-toggle-row cursor-pointer border-b border-[var(--line)] pb-4">
                    <div>
                      <div className="text-sm font-medium text-[var(--fg)]">启用此节日活动</div>
                      <div className="text-xs text-[var(--muted)]">
                        需同时开启「功能开关 / 节日营销活动总开关」且在有效起止时间内，前台活动页才会显示进行中状态。
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      disabled={!canEdit}
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                    />
                  </label>

                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Field label="活动开始时间" optional>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="datetime-local"
                          disabled={!canEdit}
                          value={startsAt}
                          onChange={(e) => setStartsAt(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="活动结束时间" optional>
                      {(props) => (
                        <TextInput
                          {...props}
                          type="datetime-local"
                          disabled={!canEdit}
                          value={endsAt}
                          onChange={(e) => setEndsAt(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="折扣角标文案" optional help="如：限时 7 折 / 黑五特惠">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          maxLength={24}
                          value={badge}
                          onChange={(e) => setBadge(e.target.value)}
                          placeholder="限时特惠"
                        />
                      )}
                    </Field>
                    <Field label="折后占比（%）" optional help="如填 80 表示 8 折（省 20%），100 表示按原价">
                      {(props) => (
                        <TextInput
                          {...props}
                          type="number"
                          min="10"
                          max="100"
                          step="1"
                          disabled={!canEdit}
                          value={discountPercent}
                          onChange={(e) => setDiscountPercent(e.target.value)}
                          placeholder="80"
                        />
                      )}
                    </Field>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="主标题" required>
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          value={headline}
                          onChange={(e) => setHeadline(e.target.value)}
                          placeholder="输入活动主标题"
                        />
                      )}
                    </Field>
                    <Field label="副标题" optional>
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          value={subheadline}
                          onChange={(e) => setSubheadline(e.target.value)}
                          placeholder="输入简洁副标题"
                        />
                      )}
                    </Field>
                  </div>

                  <Field label="活动简介" optional>
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={3}
                        disabled={!canEdit}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="说明活动面向的用户群体与核心优惠政策…"
                      />
                    )}
                  </Field>
                </div>
              </div>

              {/* 各套餐活动价覆写 */}
              <div className="adm-split-section">
                <div className="adm-split-aside">
                  <h3 className="adm-split-title">各套餐活动价覆写</h3>
                  <p className="adm-split-desc">
                    选填。按主单位（元 / 美元）输入；留空则沿用全局折扣百分比自动计算，保存时自动换算为分/美分。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="adm-ledger">
                    <div className="adm-table-wrap">
                      <table className="lk-table w-full min-w-[600px] border-collapse text-sm">
                        <thead>
                          <tr className="border-b border-[var(--line)] text-left text-xs text-[var(--muted)]">
                            <th className="px-4 py-2.5 font-semibold">套餐档位</th>
                            <th className="px-2 py-2.5 font-semibold">CNY 月付（元）</th>
                            <th className="px-2 py-2.5 font-semibold">CNY 年付（元）</th>
                            <th className="px-2 py-2.5 font-semibold">USD 月付（美元）</th>
                            <th className="px-4 py-2.5 font-semibold">USD 年付（美元）</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--line)]">
                          {OVERRIDE_TIERS.map(({ tier, label }) => (
                            <tr key={tier}>
                              <td className="px-4 py-2.5 font-medium text-[var(--fg)]">{label}</td>
                              <td className="px-2 py-2.5">
                                <TextInput
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  aria-label={`${label} CNY 月付活动价`}
                                  disabled={!canEdit}
                                  placeholder="不覆写"
                                  value={overrides[tier].cnyMonth}
                                  onChange={(e) =>
                                    setOverrides((prev) => ({
                                      ...prev,
                                      [tier]: { ...prev[tier], cnyMonth: e.target.value },
                                    }))
                                  }
                                />
                              </td>
                              <td className="px-2 py-2.5">
                                <TextInput
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  aria-label={`${label} CNY 年付活动价`}
                                  disabled={!canEdit}
                                  placeholder="不覆写"
                                  value={overrides[tier].cnyYear}
                                  onChange={(e) =>
                                    setOverrides((prev) => ({
                                      ...prev,
                                      [tier]: { ...prev[tier], cnyYear: e.target.value },
                                    }))
                                  }
                                />
                              </td>
                              <td className="px-2 py-2.5">
                                <TextInput
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  aria-label={`${label} USD 月付活动价`}
                                  disabled={!canEdit}
                                  placeholder="不覆写"
                                  value={overrides[tier].usdMonth}
                                  onChange={(e) =>
                                    setOverrides((prev) => ({
                                      ...prev,
                                      [tier]: { ...prev[tier], usdMonth: e.target.value },
                                    }))
                                  }
                                />
                              </td>
                              <td className="px-4 py-2.5">
                                <TextInput
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  aria-label={`${label} USD 年付活动价`}
                                  disabled={!canEdit}
                                  placeholder="不覆写"
                                  value={overrides[tier].usdYear}
                                  onChange={(e) =>
                                    setOverrides((prev) => ({
                                      ...prev,
                                      [tier]: { ...prev[tier], usdYear: e.target.value },
                                    }))
                                  }
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>

              {/* 活动亮点与规则条目 */}
              <div className="grid gap-8 py-6 lg:grid-cols-2">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-[var(--fg)]">活动亮点</h3>
                    {canEdit ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setHighlights((prev) => [...prev, ""])}
                      >
                        新增亮点
                      </Button>
                    ) : null}
                  </div>
                  {highlights.length === 0 ? (
                    <p className="text-xs text-[var(--muted)]">暂未添加自定义亮点条目。</p>
                  ) : (
                    <div className="space-y-2">
                      {highlights.map((item, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <TextInput
                            disabled={!canEdit}
                            value={item}
                            placeholder={`亮点 ${idx + 1}`}
                            onChange={(e) =>
                              setHighlights((prev) =>
                                prev.map((v, i) => (i === idx ? e.target.value : v)),
                              )
                            }
                          />
                          {canEdit ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                setHighlights((prev) => prev.filter((_, i) => i !== idx))
                              }
                            >
                              移除
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-[var(--fg)]">活动规则说明</h3>
                    {canEdit ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setRules((prev) => [...prev, ""])}
                      >
                        新增规则
                      </Button>
                    ) : null}
                  </div>
                  {rules.length === 0 ? (
                    <p className="text-xs text-[var(--muted)]">暂未添加规则条款。</p>
                  ) : (
                    <div className="space-y-2">
                      {rules.map((item, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <TextInput
                            disabled={!canEdit}
                            value={item}
                            placeholder={`规则 ${idx + 1}`}
                            onChange={(e) =>
                              setRules((prev) =>
                                prev.map((v, i) => (i === idx ? e.target.value : v)),
                              )
                            }
                          />
                          {canEdit ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                setRules((prev) => prev.filter((_, i) => i !== idx))
                              }
                            >
                              移除
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 py-5">
                <span className="text-xs text-[var(--muted)]">
                  保存后将同步更新官网活动页与定价关联展示。
                </span>
                {canEdit ? (
                  <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                    保存活动配置
                  </Button>
                ) : null}
              </div>
            </form>
          </>
        )}
      </div>
    </SettingsLayout>
  );
}
