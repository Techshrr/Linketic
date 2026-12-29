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
  version?: number;
  updated_at?: string;
}

const DEFAULT_PROMO_PRESETS: PromoCampaignItem[] = [
  { slug: "new-year", name: "元旦", enabled: false, badge: "元旦启新", headline: "新岁启程，换一个更利落的链接工作台", subheadline: "元旦活动期间，新购与续费指定方案可享限时优惠，把新一年的短链、文件与域名理得清清楚楚。", description: "适合在年初规划增长计划的个人创作者、品牌运营与研发团队。" },
  { slug: "spring-festival", name: "春节", enabled: false, badge: "新春礼遇", headline: "辞旧迎新，开年分发更稳一步", subheadline: "新春活动期间，升级专业版与商业版享节日专属折扣，从容承接假期活动与开年发布。", description: "为品牌新春营销、资料分发与团队协作提前留足配额与域名容量。" },
  { slug: "618", name: "618", enabled: false, badge: "618 年中特惠", headline: "年中冲刺，给推广链接与素材扩容", subheadline: "618 活动期间，精选套餐限时直降，轻松扛住大促短链跳转、活动物料下载与多渠道归因。", description: "面向电商运营、投放团队与高频分享创作者的年中扩容窗口。" },
  { slug: "national-day", name: "国庆节", enabled: false, badge: "国庆华彩", headline: "金秋国庆，品牌分发稳稳在线", subheadline: "国庆黄金周期间，新购与续费指定套餐享限时优惠，安心守护假期活动与金秋发布。", description: "兼顾品牌形象、高可用访问与团队协作的秋季焕新礼遇。" },
  { slug: "double-11", name: "双十一", enabled: false, badge: "双十一盛典", headline: "全年重磅，一次锁定更省心的订阅", subheadline: "双十一活动期间，多档套餐限时优惠，为下一年的推广投放与文件分享提前备好充足额度。", description: "面向成长型团队与重度内容创作者的年度低价窗口。" },
  { slug: "black-friday", name: "黑色星期五", enabled: false, badge: "Black Friday", headline: "黑五限时，克制定价与实力同步到位", subheadline: "Black Friday 期间，人民币与美元双币种同步开放限时直降，适合出海团队与全球分发场景。", description: "全球同步开启的年度黑五优惠窗口，无复杂套路，实付价格一眼看清。" },
  { slug: "cyber-monday", name: "网络星期一", enabled: false, badge: "Cyber Monday", headline: "返场加码，为自动化与 API 升级", subheadline: "Cyber Monday 返场优惠开启，轻松解锁更高 API 速率、更多自定义域名与更长访问统计留存。", description: "为独立开发者、技术团队与自动化工作流准备的年度返场礼遇。" },
  { slug: "christmas", name: "圣诞节", enabled: false, badge: "冬日暖礼", headline: "岁末致谢，给常用空间续一份从容", subheadline: "圣诞季暖心回馈期间，为你的个人或团队工作空间续费锁定优惠，安心完成年终盘点与跨年切换。", description: "适合在年末整理年度资料、复盘数据并续订常用服务的创作者与团队。" },
  { slug: "anniversary", name: "周年庆", enabled: false, badge: "周年回馈", headline: "感恩同行，共赴下一程稳健分发", subheadline: "值此品牌周年庆典，向一直信赖 Linketic 的新老用户开放限时回馈折扣，续费顺延不浪费时长。", description: "致谢每一位同行创作者、站长与研发团队的年度纪念礼遇。" },
  { slug: "special", name: "临时专场", enabled: false, badge: "限时专场", headline: "限时专场开启，按需升级更从容", subheadline: "本期临时专场活动期间，新购与续费指定套餐享专属限时优惠，适合团队快速扩容与项目上线。", description: "面向日常版本上新、临时回馈与合作专场预留的通用活动页，随时可按需改稿启用。" },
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
  if (typeof minor !== "number" || !Number.isFinite(minor) || minor <= 0) return "";
  return (minor / 100).toString();
}

function yuanInputToMinor(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n * 100);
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

function buildPromoUrl(slug: string, fallbackWebOrigin?: string): string {
  const runtime = getRuntimeConfig();
  const rawOrigin = runtime.webOrigin?.trim() || fallbackWebOrigin?.trim() || "";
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
    enabled: Boolean(staff) && (role === "super_admin" || role === "security") && !getRuntimeConfig().webOrigin,
    staleTime: 60_000,
    retry: false,
  });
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
    for (const { tier } of OVERRIDE_TIERS) {
      const draft = overrides[tier];
      const cm = yuanInputToMinor(draft.cnyMonth);
      const cy = yuanInputToMinor(draft.cnyYear);
      const um = yuanInputToMinor(draft.usdMonth);
      const uy = yuanInputToMinor(draft.usdYear);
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
    if (!Number.isFinite(pctNum) || pctNum < 10 || pctNum > 100) {
      setFeedback({ tone: "warn", text: "折后占比（discount_pct）需在 10–100 之间（如 80 表示 8 折，100 表示按原价）。" });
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
    const url = buildPromoUrl(activePromo.slug, fallbackWebOrigin);
    if (!navigator.clipboard) {
      toast.warn(`请手动复制：${url}`);
      return;
    }
    void navigator.clipboard.writeText(url).then(() => {
      toast.ok(`已复制活动链接：${url}`);
    });
  };

  const activeStatus = getPromoStatusMeta(activePromo);
  const previewUrl = buildPromoUrl(activePromo.slug, fallbackWebOrigin);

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
          <div className="adm-panel p-8">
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
          <div className="space-y-4" role="status" aria-label="正在加载营销活动">
            <span className="sr-only">正在加载…</span>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (
                <Skeleton key={i} width="100%" height={78} radius={12} />
              ))}
            </div>
            <section className="adm-panel p-6">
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

            {/* 当前活动编辑区 */}
            <form className="adm-panel divide-y divide-[var(--line)]" onSubmit={handleSave} noValidate>
              {/* 顶部信息与快捷动作栏 */}
              <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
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

                <div className="flex flex-wrap items-center gap-2">
                  {canEdit ? (
                    <div className="w-[144px]">
                      <TextInput
                        aria-label="页眉入口显示文案"
                        maxLength={16}
                        value={navLabel}
                        onChange={(e) => setNavLabel(e.target.value)}
                        placeholder="页眉显示文案"
                        style={{ height: 32, minHeight: 32, fontSize: 12.5, padding: "0 10px" }}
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

              {/* 基本配置 */}
              <div className="space-y-4 p-6">
                <label className="adm-toggle-row cursor-pointer">
                  <div>
                    <div className="text-sm font-medium text-[var(--fg)]">启用此节日活动</div>
                    <div className="text-xs text-[var(--muted)]">
                      需同时开启「功能开关 → 节日营销活动总开关」且在有效起止时间内，前台活动页才会显示进行中状态。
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

              {/* 各套餐活动价覆写 */}
              <div className="space-y-4 p-6">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--fg)]">各套餐活动价覆写（选填）</h3>
                  <p className="mt-1 text-xs text-[var(--muted)]">
                    按主单位（元 / 美元）输入；留空则沿用全局折扣百分比自动计算。保存时自动换算为分/美分。
                  </p>
                </div>
                <div className="adm-table-wrap">
                  <table className="lk-table w-full min-w-[600px] border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-[var(--line)] text-left text-xs text-[var(--muted)]">
                        <th className="py-2 pr-3 font-semibold">套餐档位</th>
                        <th className="px-2 py-2 font-semibold">CNY 月付（元）</th>
                        <th className="px-2 py-2 font-semibold">CNY 年付（元）</th>
                        <th className="px-2 py-2 font-semibold">USD 月付（美元）</th>
                        <th className="py-2 pl-2 font-semibold">USD 年付（美元）</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {OVERRIDE_TIERS.map(({ tier, label }) => (
                        <tr key={tier}>
                          <td className="py-2.5 pr-3 font-medium text-[var(--fg)]">{label}</td>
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
                          <td className="py-2.5 pl-2">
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

              {/* 活动亮点与规则条目 */}
              <div className="grid gap-6 p-6 lg:grid-cols-2">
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

              <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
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
