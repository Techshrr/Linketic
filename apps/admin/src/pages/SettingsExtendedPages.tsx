import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Icon,
  PasswordInput,
  Select,
  SplitSectionSkeleton,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
  useFeedback,
} from "@linketic/ui";
import {
  BrandAssetSlotUploader,
  useStaffBrandAssets,
} from "../components/BrandAssetUploader";
import { MetaNote } from "../components/MetaNote";
import { SeoGeoPreviewCard } from "../components/SeoGeoPreviewCard";
import { SettingsLayout } from "../components/SettingsNav";
import { formatStaffRole } from "../lib/auditLabels";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { RuntimeMetaBanner, type SettingsRuntimeMeta } from "./SettingsCorePages";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

function formatUpdatedAt(iso: string | undefined): string {
  if (!iso) return "尚未自定义保存（当前使用环境变量默认值）";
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

function parseListText(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n\r,，;；]+/)) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function formatListText(items: string[] | undefined): string {
  return (Array.isArray(items) ? items : []).join("\n");
}

function resolveOgPreviewUrl(raw: string, siteOrigin: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const base = siteOrigin.trim().replace(/\/+$/, "");
    if (base && (base.startsWith("https://") || base.startsWith("http://"))) {
      return `${base}${trimmed}`;
    }
    return trimmed;
  }
  return null;
}

/* ============================================================================
 * 1. SEO 与 GEO 中心（/settings/seo · 实时 SERP / OG 预览 + GEO 实体 + 就绪体检）
 * ============================================================================ */
type AICrawlerPolicy = "allow_all" | "search_only" | "disallow_all";

interface SEOPageOverride {
  path: string;
  title: string;
  keywords: string;
  description: string;
}

interface SEOPageOverrideItem extends SEOPageOverride {
  _uid: string;
}

let seoOverrideUidSeq = 0;
function nextSeoOverrideUid(): string {
  seoOverrideUidSeq += 1;
  return `seo-ov-${seoOverrideUidSeq}`;
}

interface GeoFaqItem {
  question: string;
  answer: string;
}

interface SEOSettingsData {
  site_title: string;
  title_template: string;
  meta_keywords: string;
  meta_description: string;
  og_title: string;
  og_description: string;
  og_image_url: string;
  twitter_card: "summary_large_image" | "summary";
  canonical_origin: string;
  canonical_origin_raw?: string;
  canonical_origin_custom?: boolean;
  allow_indexing: boolean;
  allow_ai_crawlers: boolean;
  ai_crawler_policy?: AICrawlerPolicy;
  google_site_verification: string;
  bing_site_verification: string;
  baidu_site_verification: string;
  llms_summary: string;
  geo_entity_summary?: string;
  geo_target_audience?: string;
  geo_key_capabilities?: string[];
  geo_same_as?: string[];
  geo_faqs?: GeoFaqItem[];
  page_overrides: SEOPageOverride[];
  version: number;
  updated_at?: string;
  runtime_meta?: SettingsRuntimeMeta;
}

const AI_POLICY_OPTIONS: Array<{
  value: AICrawlerPolicy;
  title: string;
  desc: string;
}> = [
  {
    value: "allow_all",
    title: "允许全部 AI 爬虫",
    desc: "同时放行搜索引用型与模型训练型爬虫（OAI-SearchBot、PerplexityBot、GPTBot、ClaudeBot 等）。",
  },
  {
    value: "search_only",
    title: "仅允许搜索引用型放行",
    desc: "推荐策略：放行实时检索引用（OAI-SearchBot、PerplexityBot、Claude-SearchBot），禁止模型训练抓取。",
  },
  {
    value: "disallow_all",
    title: "全部禁止",
    desc: "在 robots.txt 中禁止所有已知 AI 爬虫访问，保护内容不被检索或训练。",
  },
];

const PRESET_SEO_PATHS: Array<{ path: string; label: string }> = [
  { path: "/", label: "首页 /" },
  { path: "/product", label: "产品 /product" },
  { path: "/pricing", label: "定价 /pricing" },
  { path: "/help", label: "帮助 /help" },
  { path: "/security", label: "安全 /security" },
];

export function SeoSettingsPage() {
  const { staff, role } = useStaffAuth();
  const queryClient = useQueryClient();
  const canEdit = role === "super_admin";

  const [siteTitle, setSiteTitle] = useState("Linketic · 一个链接，分享网址、文件、文本和主页。");
  const [titleTemplate, setTitleTemplate] = useState("{title} · Linketic");
  const [metaKeywords, setMetaKeywords] = useState("");
  const [metaDescription, setMetaDescription] = useState("");
  const [ogTitle, setOgTitle] = useState("");
  const [ogDescription, setOgDescription] = useState("");
  const [ogImageUrl, setOgImageUrl] = useState("");
  const [twitterCard, setTwitterCard] = useState<"summary_large_image" | "summary">("summary_large_image");
  const [canonicalOrigin, setCanonicalOrigin] = useState("");
  const [canonicalOriginCustom, setCanonicalOriginCustom] = useState(false);
  const [allowIndexing, setAllowIndexing] = useState(true);
  const [aiCrawlerPolicy, setAiCrawlerPolicy] = useState<AICrawlerPolicy>("allow_all");
  const [googleVerify, setGoogleVerify] = useState("");
  const [bingVerify, setBingVerify] = useState("");
  const [baiduVerify, setBaiduVerify] = useState("");
  const [llmsSummary, setLlmsSummary] = useState("");

  // GEO 实体档案字段
  const [geoEntitySummary, setGeoEntitySummary] = useState("");
  const [geoTargetAudience, setGeoTargetAudience] = useState("");
  const [geoCapabilities, setGeoCapabilities] = useState<string[]>([]);
  const [capabilityDraft, setCapabilityDraft] = useState("");
  const [geoSameAsText, setGeoSameAsText] = useState("");
  const [geoFaqs, setGeoFaqs] = useState<GeoFaqItem[]>([]);

  const [overrides, setOverrides] = useState<SEOPageOverrideItem[]>([]);
  const [serpEngine, setSerpEngine] = useState<"google" | "baidu">("google");
  const [previewImgFailed, setPreviewImgFailed] = useState(false);
  const [previewImgRetry, setPreviewImgRetry] = useState(0);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-seo"],
    queryFn: () => staffFetch<SEOSettingsData>("/api/v1/staff/settings/seo"),
    enabled: Boolean(staff),
  });

  const brandAssetsQuery = useStaffBrandAssets();
  const ogAssetMeta = useMemo(
    () => (brandAssetsQuery.data?.items ?? []).find((it) => it.slot === "og_image"),
    [brandAssetsQuery.data?.items],
  );
  const uploadedOgPublicUrl = brandAssetsQuery.data?.brand_assets?.og_image_url;

  const generalOriginQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-general-origins"],
    queryFn: () =>
      staffFetch<{ runtime_origins?: { web_origin?: string } }>("/api/v1/staff/settings/general"),
    enabled: Boolean(staff) && (role === "super_admin" || role === "security"),
    staleTime: 60_000,
    retry: false,
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setSiteTitle(d.site_title);
    setTitleTemplate(d.title_template);
    setMetaKeywords(d.meta_keywords);
    setMetaDescription(d.meta_description);
    setOgTitle(d.og_title);
    setOgDescription(d.og_description);
    setOgImageUrl(d.og_image_url);
    setTwitterCard(d.twitter_card === "summary" ? "summary" : "summary_large_image");
    setCanonicalOrigin(d.canonical_origin_custom ? (d.canonical_origin_raw ?? d.canonical_origin) : d.canonical_origin);
    setCanonicalOriginCustom(Boolean(d.canonical_origin_custom));
    setAllowIndexing(Boolean(d.allow_indexing));
    const policy =
      d.ai_crawler_policy === "search_only" ||
      d.ai_crawler_policy === "disallow_all" ||
      d.ai_crawler_policy === "allow_all"
        ? d.ai_crawler_policy
        : d.allow_ai_crawlers
          ? "allow_all"
          : "disallow_all";
    setAiCrawlerPolicy(policy);
    setGoogleVerify(d.google_site_verification);
    setBingVerify(d.bing_site_verification);
    setBaiduVerify(d.baidu_site_verification);
    setLlmsSummary(d.llms_summary);
    setGeoEntitySummary(d.geo_entity_summary ?? "");
    setGeoTargetAudience(d.geo_target_audience ?? "");
    setGeoCapabilities(Array.isArray(d.geo_key_capabilities) ? d.geo_key_capabilities : []);
    setGeoSameAsText(formatListText(d.geo_same_as));
    setGeoFaqs(Array.isArray(d.geo_faqs) ? d.geo_faqs : []);
    setOverrides(
      Array.isArray(d.page_overrides)
        ? d.page_overrides.map((row) => ({ ...row, _uid: nextSeoOverrideUid() }))
        : [],
    );
    setPreviewImgFailed(false);
  }, [query.data]);

  const descLen = metaDescription.trim().length;
  const titleLen = siteTitle.trim().length;
  const webSiteOrigin = useMemo(() => {
    const rt = getRuntimeConfig();
    return (
      canonicalOrigin.trim() ||
      generalOriginQuery.data?.runtime_origins?.web_origin?.trim() ||
      rt.webOrigin ||
      ""
    );
  }, [canonicalOrigin, generalOriginQuery.data]);

  const isUsingDefaultOg = useMemo(() => {
    const trimmed = ogImageUrl.trim();
    if (uploadedOgPublicUrl) return false;
    return (
      !trimmed ||
      trimmed === "/og-card.png" ||
      Boolean(webSiteOrigin && trimmed === `${webSiteOrigin.replace(/\/+$/, "")}/og-card.png`)
    );
  }, [ogImageUrl, webSiteOrigin, uploadedOgPublicUrl]);

  const safeOgImg = useMemo(() => {
    const trimmed = ogImageUrl.trim();
    const isDefault =
      !trimmed ||
      trimmed === "/og-card.png" ||
      (webSiteOrigin && trimmed === `${webSiteOrigin.replace(/\/+$/, "")}/og-card.png`);
    if (isDefault && uploadedOgPublicUrl) {
      return uploadedOgPublicUrl;
    }
    return resolveOgPreviewUrl(trimmed, webSiteOrigin);
  }, [ogImageUrl, webSiteOrigin, uploadedOgPublicUrl]);

  useEffect(() => {
    setPreviewImgFailed(false);
  }, [safeOgImg]);

  const previewHost = useMemo(() => {
    const raw = webSiteOrigin;
    if (!raw) {
      return typeof window !== "undefined" && window.location?.host
        ? window.location.host
        : "example.com";
    }
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw.replace(/^https?:\/\//, "").split("/")[0] || "example.com";
    }
  }, [webSiteOrigin]);

  const handleAddCapability = () => {
    const item = capabilityDraft.trim();
    if (!item) return;
    setGeoCapabilities((prev) => (prev.includes(item) ? prev : [...prev, item]));
    setCapabilityDraft("");
  };

  const handleCapabilityKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleAddCapability();
    }
  };

  const handleRemoveCapability = (target: string) => {
    setGeoCapabilities((prev) => prev.filter((item) => item !== target));
  };

  const handleAddFaq = () => {
    setGeoFaqs((prev) => [...prev, { question: "", answer: "" }]);
  };

  const updateFaq = (idx: number, patch: Partial<GeoFaqItem>) => {
    setGeoFaqs((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const removeFaq = (idx: number) => {
    setGeoFaqs((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleAddOverride = (presetPath = "") => {
    setOverrides((prev) => {
      if (presetPath && prev.some((row) => row.path === presetPath)) return prev;
      return [...prev, { _uid: nextSeoOverrideUid(), path: presetPath, title: "", keywords: "", description: "" }];
    });
  };

  const updateOverride = (idx: number, patch: Partial<SEOPageOverride>) => {
    setOverrides((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const removeOverride = (idx: number) => {
    setOverrides((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      const sameAsList = parseListText(geoSameAsText);
      const pendingCap = capabilityDraft.trim();
      const mergedCaps =
        pendingCap && !geoCapabilities.includes(pendingCap)
          ? [...geoCapabilities, pendingCap]
          : geoCapabilities;
      const defaultWebOrigin = (
        generalOriginQuery.data?.runtime_origins?.web_origin?.trim() ||
        getRuntimeConfig().webOrigin?.trim() ||
        ""
      ).replace(/\/+$/, "");
      const trimmedCanonical = canonicalOrigin.trim().replace(/\/+$/, "");
      const isCustomCanonical =
        canonicalOriginCustom &&
        trimmedCanonical !== "" &&
        trimmedCanonical.toLowerCase() !== defaultWebOrigin.toLowerCase();

      await staffFetch<SEOSettingsData>("/api/v1/staff/settings/seo", {
        method: "PUT",
        body: JSON.stringify({
          site_title: siteTitle.trim(),
          title_template: titleTemplate.trim(),
          meta_keywords: metaKeywords.trim(),
          meta_description: metaDescription.trim(),
          og_title: ogTitle.trim(),
          og_description: ogDescription.trim(),
          og_image_url: ogImageUrl.trim(),
          twitter_card: twitterCard,
          canonical_origin: isCustomCanonical ? trimmedCanonical : "",
          canonical_origin_custom: isCustomCanonical,
          allow_indexing: allowIndexing,
          allow_ai_crawlers: aiCrawlerPolicy !== "disallow_all",
          ai_crawler_policy: aiCrawlerPolicy,
          google_site_verification: googleVerify.trim(),
          bing_site_verification: bingVerify.trim(),
          baidu_site_verification: baiduVerify.trim(),
          llms_summary: llmsSummary.trim(),
          geo_entity_summary: geoEntitySummary.trim(),
          geo_target_audience: geoTargetAudience.trim(),
          geo_key_capabilities: mergedCaps,
          geo_same_as: sameAsList,
          geo_faqs: geoFaqs
            .map((faq) => ({
              question: faq.question.trim(),
              answer: faq.answer.trim(),
            }))
            .filter((faq) => faq.question !== "" && faq.answer !== ""),
          page_overrides: overrides
            .filter((row) => row.path.trim() !== "")
            .map((row) => ({
              path: row.path.trim(),
              title: row.title.trim(),
              keywords: row.keywords.trim(),
              description: row.description.trim(),
            })),
        }),
      });
      if (pendingCap) setCapabilityDraft("");
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "seo-preview"] });
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "overview"] });
      toast.show({
        tone: "ok",
        title: "SEO 与 GEO 设置已保存",
        message: "元信息、llms.txt 与体检得分已实时刷新。",
      });
      setFeedback({ tone: "ok", text: "SEO 与 GEO 设置已保存，官网直出元信息与生成文件已同步更新。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存 SEO 设置失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const effectiveOgTitle = ogTitle.trim() || siteTitle.trim() || "Linketic";
  const effectiveOgDesc = ogDescription.trim() || metaDescription.trim() || "多租户链接与内容分发平台";
  const verifiedCount = [googleVerify, bingVerify, baiduVerify].filter((v) => v.trim() !== "").length;
  const policyLabel =
    aiCrawlerPolicy === "allow_all"
      ? "允许全部"
      : aiCrawlerPolicy === "search_only"
        ? "仅搜索引用"
        : "全部禁止";

  return (
    <SettingsLayout
      title="SEO 与 GEO 中心"
      subtitle="配置搜索元信息、分享封面、品牌实体资料与站点体检"
    >
      {!canEdit ? (
        <MetaNote badge="只读模式">当前角色仅可查看，修改 SEO 与 GEO 设置需超级管理员权限。</MetaNote>
      ) : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="py-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title={query.error instanceof StaffApiError && query.error.status === 403 ? "当前角色无权查看 SEO 设置" : "加载失败"}
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div role="status" aria-label="正在加载 SEO 设置">
          <span className="sr-only">正在加载…</span>
          <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
        </div>
      ) : (
        <div className="space-y-6">
          {/* 顶部宽幅：SEO & GEO 体检 + 实时 SERP / OG 预览 */}
          <div className="adm-section border-b border-[var(--line)] pb-6">
            <div className="grid gap-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:items-start">
              <div className="min-w-0">
                <SeoGeoPreviewCard siteOrigin={webSiteOrigin} />
              </div>

              <div className="min-w-0 space-y-6 lg:border-l lg:border-[var(--line)] lg:pl-8">
                <section className="adm-section space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="adm-split-title">搜索结果实时预览</h2>
                    <div className="lk-segmented lk-segmented-sm" role="tablist" aria-label="切换搜索引擎">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={serpEngine === "google"}
                        className="lk-segmented-item"
                        onClick={() => setSerpEngine("google")}
                      >
                        Google
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={serpEngine === "baidu"}
                        className="lk-segmented-item"
                        onClick={() => setSerpEngine("baidu")}
                      >
                        百度
                      </button>
                    </div>
                  </div>
                  <div className="adm-serp-card" data-engine={serpEngine}>
                    <div className="adm-serp-url">
                      {serpEngine === "google"
                        ? `${canonicalOrigin.trim() || webSiteOrigin || "https://example.com"} › 首页`
                        : `${previewHost}/`}
                    </div>
                    <div className="adm-serp-title">
                      {siteTitle.trim() || "Linketic · 一个链接，分享网址、文件、文本和主页。"}
                    </div>
                    <div className="adm-serp-desc">
                      {metaDescription.trim() || "在此输入全站描述后，搜索摘要会在此处实时渲染预览。"}
                    </div>
                  </div>
                  {!allowIndexing ? (
                    <Alert tone="warn">当前已关闭搜索引擎收录，正式环境上线前请记得开启。</Alert>
                  ) : null}
                </section>

                <section className="adm-section space-y-3 border-t border-[var(--line)] pt-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">社交分享 OG 卡片预览</h2>
                      <StatusBadge
                        tone={isUsingDefaultOg ? "neutral" : "ok"}
                        label={isUsingDefaultOg ? "内置默认封面" : "自定义封面"}
                        dot={false}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {isUsingDefaultOg ? (
                        <button
                          type="button"
                          onClick={() =>
                            document
                              .getElementById("og-image-uploader")
                              ?.scrollIntoView({ behavior: "smooth", block: "center" })
                          }
                          className="text-xs font-medium text-[var(--brand)] hover:underline"
                        >
                          前往下方上传替换
                        </button>
                      ) : null}
                      <StatusBadge tone="neutral" label={twitterCard === "summary" ? "紧凑卡" : "大图卡"} dot={false} />
                    </div>
                  </div>
                  <div className="adm-og-card">
                    {twitterCard === "summary_large_image" ? (
                      <div className="adm-og-media">
                        {safeOgImg && !previewImgFailed ? (
                          <img
                            key={`${safeOgImg}-${previewImgRetry}`}
                            src={safeOgImg}
                            alt="OG 封面预览"
                            referrerPolicy="no-referrer"
                            className="h-full w-full object-cover"
                            onError={() => setPreviewImgFailed(true)}
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-2 px-4 py-3 text-center text-xs text-[var(--muted)]">
                            <Icon name="stats" size="toolbar" />
                            {safeOgImg ? (
                              <>
                                <span className="font-medium text-[var(--fg)]">无法加载封面图预览</span>
                                <span className="lk-mono max-w-full break-all text-[11px]">{safeOgImg}</span>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setPreviewImgFailed(false);
                                    setPreviewImgRetry((n) => n + 1);
                                  }}
                                >
                                  重试加载
                                </Button>
                              </>
                            ) : (
                              <span>请在下方上传 1200×630 分享封面图或填写外链</span>
                            )}
                          </div>
                        )}
                      </div>
                    ) : null}
                    <div className="space-y-1 p-4">
                      <div className="lk-mono text-xs text-[var(--muted)]">{previewHost}</div>
                      <div className="text-sm font-semibold text-[var(--fg)]">{effectiveOgTitle}</div>
                      <div className="text-xs leading-relaxed text-[var(--muted)]">{effectiveOgDesc}</div>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>

          <form onSubmit={handleSave} noValidate>
            <div className="adm-split-stack">
              {/* 1. 基础搜索元数据 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">基础搜索元数据</h2>
                    <span className="lk-tabular text-xs text-[var(--muted)]">标题 {titleLen} / 120 字</span>
                  </div>
                  <p className="adm-split-desc">
                    设置全站默认标题、模板、规范主域与搜索摘要描述，实时同步至官网 HTML Head 与上方预览。
                  </p>
                </div>
                <div className="adm-split-body">
                  <Field label="全站主标题（Title）" required help="建议中文 18–32 字，突出品牌与核心价值。">
                    {(props) => (
                      <TextInput {...props} disabled={!canEdit} value={siteTitle} onChange={(e) => setSiteTitle(e.target.value)} placeholder="Linketic · 一个链接，分享全部内容" />
                    )}
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="子页标题模板" help="使用 {title} 代表当前子页标题。">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={titleTemplate} onChange={(e) => setTitleTemplate(e.target.value)} placeholder="{title} · Linketic" />
                      )}
                    </Field>
                    <Field
                      label="规范主域（Canonical Origin）"
                      help={
                        canonicalOriginCustom
                          ? "当前为自定义规范主域；填写与环境默认相同的域名或取消勾选将自动切回默认。"
                          : "默认跟随环境变量 WEB_ORIGIN，勾选下方选项可覆盖为自定义规范主域。"
                      }
                    >
                      {(props) => (
                        <div className="space-y-2">
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              disabled={!canEdit}
                              checked={canonicalOriginCustom}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setCanonicalOriginCustom(checked);
                                if (!checked) {
                                  setCanonicalOrigin(
                                    generalOriginQuery.data?.runtime_origins?.web_origin?.trim() ||
                                      getRuntimeConfig().webOrigin?.trim() ||
                                      "",
                                  );
                                }
                              }}
                              className="h-3.5 w-3.5 accent-[var(--brand)]"
                            />
                            <span>使用自定义规范主域（取消勾选则跟随环境默认）</span>
                          </label>
                          <TextInput
                            {...props}
                            disabled={!canEdit || !canonicalOriginCustom}
                            value={canonicalOrigin}
                            onChange={(e) => setCanonicalOrigin(e.target.value)}
                            placeholder="https://www.example.com"
                          />
                        </div>
                      )}
                    </Field>
                  </div>
                  <Field label="全站关键词（Meta Keywords）" help="多个关键词用英文逗号分隔。">
                    {(props) => (
                      <TextInput {...props} disabled={!canEdit} value={metaKeywords} onChange={(e) => setMetaKeywords(e.target.value)} placeholder="短链接,文件分享,阅后即焚文本,自定义域名" />
                    )}
                  </Field>
                  <Field
                    label="全站描述（Meta Description）"
                    help={`当前 ${descLen} 字 · 推荐 50–160 字${descLen > 160 ? "（偏长，搜索结果可能被截断）" : descLen > 0 && descLen < 40 ? "（偏短，可补充核心场景）" : "（长度适中）"}`}
                  >
                    {(props) => (
                      <TextArea {...props} rows={3} disabled={!canEdit} value={metaDescription} onChange={(e) => setMetaDescription(e.target.value)} />
                    )}
                  </Field>
                </div>
              </section>

              {/* 2. 社交分享卡片（Open Graph / Twitter） */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">社交分享卡片（Open Graph / Twitter）</h2>
                    <StatusBadge tone={ogAssetMeta?.exists ? "ok" : "neutral"} label={ogAssetMeta?.exists ? "已上传封面图" : "未上传封面"} />
                  </div>
                  <p className="adm-split-desc">
                    上传 1200×630 横版封面图并设置分享卡片文案，用于微信、Twitter 与飞书等链接展开预览。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div id="og-image-uploader" className="border-b border-[var(--line)] pb-5">
                    <BrandAssetSlotUploader
                      slot="og_image"
                      meta={ogAssetMeta}
                      previewUrl={uploadedOgPublicUrl || ogAssetMeta?.url}
                      canEdit={canEdit}
                      compact
                    />
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="分享标题（OG Title）" optional help="留空时回落全站主标题。">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={ogTitle} onChange={(e) => setOgTitle(e.target.value)} />
                      )}
                    </Field>
                    <Field label="Twitter 卡片形态">
                      {(props) => (
                        <Select {...props} disabled={!canEdit} value={twitterCard} onChange={(e) => setTwitterCard(e.target.value === "summary" ? "summary" : "summary_large_image")}>
                          <option value="summary_large_image">大图横幅卡片</option>
                          <option value="summary">紧凑缩略卡片</option>
                        </Select>
                      )}
                    </Field>
                  </div>
                  <Field label="分享摘要（OG Description）" optional help="留空时回落全站描述。">
                    {(props) => (
                      <TextArea {...props} rows={2} disabled={!canEdit} value={ogDescription} onChange={(e) => setOgDescription(e.target.value)} />
                    )}
                  </Field>
                  <Field
                    label="兼容外链封面图 URL（可选）"
                    optional
                    help="留空或保持默认 /og-card.png 时，系统优先使用上方上传的 OG 封面图资产；填写 https:// 外链则覆盖。"
                  >
                    {(props) => (
                      <TextInput
                        {...props}
                        disabled={!canEdit}
                        value={ogImageUrl}
                        onChange={(e) => {
                          setOgImageUrl(e.target.value);
                          setPreviewImgFailed(false);
                        }}
                        placeholder="https://www.example.com/og-card.png"
                      />
                    )}
                  </Field>
                </div>
              </section>

              {/* 3. GEO（生成式引擎优化）实体档案 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title inline-flex items-center gap-1.5">
                      <Icon name="bio" size="inline" />
                      <span>GEO 实体档案</span>
                    </h2>
                    <StatusBadge tone="brand" label="AI 搜索友好" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    用于自动生成 llms.txt、llms-full.txt 与 JSON-LD（SoftwareApplication / FAQPage）。
                  </p>
                </div>
                <div className="adm-split-body">
                  <Field label="品牌实体一句话定义" help="简洁说明平台是谁、提供什么核心价值（例如：面向创作者与企业的多租户链接与内容分发平台）。">
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={2}
                        disabled={!canEdit}
                        value={geoEntitySummary}
                        onChange={(e) => setGeoEntitySummary(e.target.value)}
                        placeholder="Linketic 是一款面向中文团队的多租户链接与内容分发平台，统一管理短网址、文件分享、加密文本与个人主页。"
                      />
                    )}
                  </Field>

                  <Field label="目标受众与核心场景" optional help="帮助 AI 引擎判断何时向用户推荐本产品。">
                    {(props) => (
                      <TextInput
                        {...props}
                        disabled={!canEdit}
                        value={geoTargetAudience}
                        onChange={(e) => setGeoTargetAudience(e.target.value)}
                        placeholder="独立开发者、设计工作室、市场运营团队、企业内部 IT 分发"
                      />
                    )}
                  </Field>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-[13px] font-medium text-[var(--fg)]">核心能力要点</label>
                      <span className="lk-tabular text-xs text-[var(--muted)]">{geoCapabilities.length} 项（建议 ≥2 项）</span>
                    </div>
                    {canEdit ? (
                      <div className="flex gap-2">
                        <TextInput
                          value={capabilityDraft}
                          onChange={(e) => setCapabilityDraft(e.target.value)}
                          onKeyDown={handleCapabilityKeyDown}
                          placeholder="输入一项核心能力，回车或点击添加…"
                          aria-label="新增核心能力要点"
                        />
                        <Button type="button" variant="secondary" onClick={handleAddCapability}>
                          添加
                        </Button>
                      </div>
                    ) : null}
                    {geoCapabilities.length > 0 ? (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {geoCapabilities.map((item) => (
                          <span
                            key={item}
                            className="inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--line)] bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--fg)]"
                          >
                            <span>{item}</span>
                            {canEdit ? (
                              <button
                                type="button"
                                onClick={() => handleRemoveCapability(item)}
                                className="text-[var(--muted)] hover:text-[var(--danger)]"
                                aria-label={`移除能力 ${item}`}
                              >
                                ×
                              </button>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-[var(--muted)]">暂未添加核心能力标签，添加后将输出至 featureList 与 llms.txt。</p>
                    )}
                  </div>

                  <Field
                    label="官方权威主页链接（sameAs）"
                    optional
                    help="每行一条 HTTPS 链接（如 GitHub、X、微信公众号主页、百科等），用于实体消歧。"
                  >
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={3}
                        disabled={!canEdit}
                        value={geoSameAsText}
                        onChange={(e) => setGeoSameAsText(e.target.value)}
                        placeholder={"https://github.com/your-org\nhttps://x.com/your-handle"}
                      />
                    )}
                  </Field>

                  <div className="space-y-3 border-t border-[var(--line)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-[var(--fg)]">自定义 GEO FAQ 问答对</h3>
                        <p className="text-xs text-[var(--muted)]">输出为结构化 FAQPage JSON-LD 与 llms-full.txt 常见问题章节。</p>
                      </div>
                      {canEdit ? (
                        <Button type="button" size="sm" variant="secondary" onClick={handleAddFaq}>
                          + 新增问答
                        </Button>
                      ) : null}
                    </div>

                    {geoFaqs.length === 0 ? (
                      <p className="border-y border-dashed border-[var(--line-strong)] py-3 text-xs text-[var(--muted)]">
                        暂未配置 GEO FAQ，建议添加 2–5 条关于产品定位、价格、安全隔离的高频问答。
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                        {geoFaqs.map((faq, idx) => (
                          <div key={idx} className="space-y-2.5 py-4 first:pt-3 last:pb-0">
                            <div className="flex items-center justify-between gap-2">
                              <span className="lk-tabular text-xs font-semibold text-[var(--fg)]">
                                问答 #{idx + 1}
                              </span>
                              {canEdit ? (
                                <Button type="button" size="sm" variant="ghost" onClick={() => removeFaq(idx)}>
                                  删除
                                </Button>
                              ) : null}
                            </div>
                            <Field label="问题（Question）" required>
                              {(props) => (
                                <TextInput
                                  {...props}
                                  disabled={!canEdit}
                                  value={faq.question}
                                  onChange={(e) => updateFaq(idx, { question: e.target.value })}
                                  placeholder="例如：Linketic 支持自定义短链域名吗？"
                                />
                              )}
                            </Field>
                            <Field label="回答（Answer）" required>
                              {(props) => (
                                <TextArea
                                  {...props}
                                  rows={2}
                                  disabled={!canEdit}
                                  value={faq.answer}
                                  onChange={(e) => updateFaq(idx, { answer: e.target.value })}
                                  placeholder="支持绑定多个自定义域名，并自动签发与续期 TLS 证书。"
                                />
                              )}
                            </Field>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* 4. 收录策略与 AI 爬虫访问控制 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">收录策略与 AI 爬虫访问控制</h2>
                  <p className="adm-split-desc">
                    管理 robots.txt 收录开关、AI 爬虫分类放行策略及 llms.txt 简洁摘要。
                  </p>
                </div>
                <div className="adm-split-body">
                  <label className="adm-toggle-row cursor-pointer">
                    <div>
                      <div className="text-sm font-medium text-[var(--fg)]">允许搜索引擎收录</div>
                      <div className="text-xs text-[var(--muted)]">关闭后 robots.txt 输出全局 Disallow，保护预发或私有站点。</div>
                    </div>
                    <input type="checkbox" disabled={!canEdit} checked={allowIndexing} onChange={(e) => setAllowIndexing(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                  </label>

                  <div className="space-y-2 border-t border-[var(--line)] pt-3">
                    <div className="text-[13px] font-medium text-[var(--fg)]">细分 AI 爬虫策略</div>
                    <div className="grid gap-2.5" role="radiogroup" aria-label="细分 AI 爬虫策略">
                      {AI_POLICY_OPTIONS.map((opt) => {
                        const selected = aiCrawlerPolicy === opt.value;
                        return (
                          <label
                            key={opt.value}
                            className="adm-provider-option"
                            data-selected={selected ? "true" : undefined}
                          >
                            <input
                              type="radio"
                              name="ai_crawler_policy"
                              value={opt.value}
                              disabled={!canEdit}
                              checked={selected}
                              onChange={() => setAiCrawlerPolicy(opt.value)}
                              className="mt-1 h-4 w-4 shrink-0 accent-[var(--brand)]"
                            />
                            <div className="min-w-0 space-y-0.5">
                              <div className="text-sm font-medium text-[var(--fg)]">{opt.title}</div>
                              <p className="text-xs leading-relaxed text-[var(--muted)]">{opt.desc}</p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <Field label="llms.txt 核心摘要" help="用于向大模型简洁介绍平台定位、简体中文特性与主要产品边界。">
                    {(props) => (
                      <TextArea {...props} rows={3} disabled={!canEdit} value={llmsSummary} onChange={(e) => setLlmsSummary(e.target.value)} />
                    )}
                  </Field>
                </div>
              </section>

              {/* 5. 站长平台验证 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">站长平台验证</h2>
                  <p className="adm-split-desc">
                    填写各搜索引擎站点验证 Meta Content 值，自动输出至官网首页 Head。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="Google Search Console" optional>
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={googleVerify} onChange={(e) => setGoogleVerify(e.target.value)} placeholder="验证码值" />
                      )}
                    </Field>
                    <Field label="Bing Webmaster" optional>
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={bingVerify} onChange={(e) => setBingVerify(e.target.value)} placeholder="验证码值" />
                      )}
                    </Field>
                    <Field label="百度搜索资源平台" optional>
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={baiduVerify} onChange={(e) => setBaiduVerify(e.target.value)} placeholder="codeva-..." />
                      )}
                    </Field>
                  </div>
                </div>
              </section>

              {/* 6. 单页 SEO 覆盖规则 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">单页 SEO 覆盖规则</h2>
                  <p className="adm-split-desc">
                    为指定站内路径单独设定标题、关键词与描述，覆盖全站默认元信息。
                  </p>
                  {canEdit ? (
                    <div className="pt-2">
                      <Button type="button" size="sm" variant="secondary" onClick={() => handleAddOverride("")}>
                        添加页面规则
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="adm-split-body">
                  {canEdit ? (
                    <div className="flex flex-wrap gap-1.5">
                      {PRESET_SEO_PATHS.map((preset) => (
                        <button
                          key={preset.path}
                          type="button"
                          onClick={() => handleAddOverride(preset.path)}
                          className="adm-var-chip"
                        >
                          + {preset.label}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {overrides.length === 0 ? (
                    <p className="py-2 text-xs text-[var(--muted)]">
                      暂未配置单页覆盖，全部页面将使用上方全站默认元信息。
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                      {overrides.map((row, idx) => (
                        <div key={row._uid} className="space-y-3 py-4 first:pt-4 last:pb-0">
                          <div className="flex items-center justify-between gap-3">
                            <span className="lk-tabular text-xs font-semibold text-[var(--fg)]">
                              规则 #{idx + 1}
                            </span>
                            {canEdit ? (
                              <Button type="button" size="sm" variant="ghost" onClick={() => removeOverride(idx)}>
                                移除
                              </Button>
                            ) : null}
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <Field label="路径（以 / 开头）" required>
                              {(props) => (
                                <TextInput {...props} disabled={!canEdit} value={row.path} onChange={(e) => updateOverride(idx, { path: e.target.value })} placeholder="/pricing" />
                              )}
                            </Field>
                            <Field label="页面标题">
                              {(props) => (
                                <TextInput {...props} disabled={!canEdit} value={row.title} onChange={(e) => updateOverride(idx, { title: e.target.value })} placeholder="定价方案" />
                              )}
                            </Field>
                          </div>
                          <Field label="关键词" optional>
                            {(props) => (
                              <TextInput {...props} disabled={!canEdit} value={row.keywords} onChange={(e) => updateOverride(idx, { keywords: e.target.value })} />
                            )}
                          </Field>
                          <Field label="描述" optional>
                            {(props) => (
                              <TextArea {...props} rows={2} disabled={!canEdit} value={row.description} onChange={(e) => updateOverride(idx, { description: e.target.value })} />
                            )}
                          </Field>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存 SEO 与 GEO 设置
                </Button>
              ) : null}
            </div>
          </form>

          {/* 底部策略与配置摘要 */}
          <div className="adm-section-divider">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">策略与配置摘要</h2>
                  <p className="adm-split-desc">
                    实时汇总收录状态、AI 爬虫放行策略、GEO 结构化资产与站长验证完成度。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">搜索引擎收录</dt>
                      <dd><StatusBadge tone={allowIndexing ? "ok" : "warn"} label={allowIndexing ? "允许索引" : "禁止索引"} /></dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">AI 爬虫策略</dt>
                      <dd>
                        <StatusBadge
                          tone={aiCrawlerPolicy === "disallow_all" ? "neutral" : aiCrawlerPolicy === "search_only" ? "brand" : "ok"}
                          label={policyLabel}
                          dot={false}
                        />
                      </dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">GEO 能力 / FAQ</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{geoCapabilities.length} 项 / {geoFaqs.length} 条</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">站长验证已配置</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{verifiedCount} / 3 平台</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">单页覆盖规则</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{overrides.length} 条</dd>
                    </div>
                  </dl>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}

/* ============================================================================
 * 2. 存储与分发设置（/settings/storage）
 * ============================================================================ */
interface StorageSettingsData {
  s3_endpoint: string;
  s3_public_endpoint?: string;
  s3_bucket: string;
  s3_region: string;
  s3_access_key_id: string;
  has_s3_secret_access_key: boolean;
  signed_url_ttl_seconds: number;
  max_upload_mb: number;
  blocked_extensions: string[];
  default_redirect_code: "302" | "301";
  default_slug_length: number;
  allow_custom_slug: boolean;
  enable_burn_after_read: boolean;
  enable_smart_routing: boolean;
  enable_webhooks: boolean;
  version: number;
  updated_at?: string;
}

export function StorageSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [s3Endpoint, setS3Endpoint] = useState("");
  const [s3PublicEndpoint, setS3PublicEndpoint] = useState("");
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3Region, setS3Region] = useState("us-east-1");
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3Secret, setS3Secret] = useState("");
  const [clearS3Secret, setClearS3Secret] = useState(false);
  const [signedTtl, setSignedTtl] = useState("300");
  const [maxUploadMb, setMaxUploadMb] = useState("500");
  const [blockedExtText, setBlockedExtText] = useState("");
  const [redirectCode, setRedirectCode] = useState<"302" | "301">("302");
  const [slugLength, setSlugLength] = useState("6");
  const [allowCustomSlug, setAllowCustomSlug] = useState(true);
  const [enableBurn, setEnableBurn] = useState(true);
  const [enableSmartRouting, setEnableSmartRouting] = useState(false);
  const [enableWebhooks, setEnableWebhooks] = useState(false);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-storage"],
    queryFn: () => staffFetch<StorageSettingsData>("/api/v1/staff/settings/storage"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setS3Endpoint(d.s3_endpoint);
    setS3PublicEndpoint(d.s3_public_endpoint ?? "");
    setS3Bucket(d.s3_bucket);
    setS3Region(d.s3_region || "us-east-1");
    setS3AccessKeyId(d.s3_access_key_id);
    setSignedTtl(String(d.signed_url_ttl_seconds || 300));
    setMaxUploadMb(String(d.max_upload_mb || 500));
    setBlockedExtText(formatListText(d.blocked_extensions));
    setRedirectCode(d.default_redirect_code === "301" ? "301" : "302");
    setSlugLength(String(d.default_slug_length || 6));
    setAllowCustomSlug(Boolean(d.allow_custom_slug));
    setEnableBurn(Boolean(d.enable_burn_after_read));
    setEnableSmartRouting(Boolean(d.enable_smart_routing));
    setEnableWebhooks(Boolean(d.enable_webhooks));
    setS3Secret("");
    setClearS3Secret(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const ttlTrimmed = signedTtl.trim();
    const ttlNum = Number(ttlTrimmed);
    if (!ttlTrimmed || !Number.isInteger(ttlNum) || ttlNum < 60 || ttlNum > 86400) {
      setFeedback({ tone: "danger", text: "签名下载 URL 有效期必须是 60–86400 之间的整数（秒）。" });
      return;
    }
    const maxMbTrimmed = maxUploadMb.trim();
    const maxMbNum = Number(maxMbTrimmed);
    if (!maxMbTrimmed || !Number.isInteger(maxMbNum) || maxMbNum < 1 || maxMbNum > 10240) {
      setFeedback({ tone: "danger", text: "单文件最大上传体积必须是 1–10240 之间的整数（MB）。" });
      return;
    }
    const slugLenTrimmed = slugLength.trim();
    const slugLenNum = Number(slugLenTrimmed);
    if (!slugLenTrimmed || !Number.isInteger(slugLenNum) || slugLenNum < 6 || slugLenNum > 12) {
      setFeedback({ tone: "danger", text: "默认随机短码长度必须是 6–12 之间的整数。" });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        s3_endpoint: s3Endpoint.trim(),
        s3_public_endpoint: s3PublicEndpoint.trim(),
        s3_bucket: s3Bucket.trim(),
        s3_region: s3Region.trim(),
        s3_access_key_id: s3AccessKeyId.trim(),
        signed_url_ttl_seconds: ttlNum,
        max_upload_mb: maxMbNum,
        blocked_extensions: parseListText(blockedExtText).map((ext) => ext.replace(/^\./, "").toLowerCase()),
        default_redirect_code: redirectCode,
        default_slug_length: slugLenNum,
        allow_custom_slug: allowCustomSlug,
        enable_burn_after_read: enableBurn,
        enable_smart_routing: enableSmartRouting,
        enable_webhooks: enableWebhooks,
      };
      if (clearS3Secret) payload.clear_s3_secret_access_key = true;
      else if (s3Secret.trim()) payload.s3_secret_access_key = s3Secret.trim();

      await staffFetch<StorageSettingsData>("/api/v1/staff/settings/storage", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setS3Secret("");
      setClearS3Secret(false);
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: "存储与分发设置已保存。对象存储连接参数需重启服务后生效。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存存储设置失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const blockedExtList = useMemo(() => parseListText(blockedExtText), [blockedExtText]);

  return (
    <SettingsLayout
      title="存储与分发"
      subtitle="配置对象存储连接与默认分发参数"
    >
      {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改存储与分发设置需超级管理员权限。</MetaNote> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="py-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载存储与分发设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div role="status" aria-label="正在加载存储与分发设置">
          <span className="sr-only">正在加载…</span>
          <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} showAsideBadge />
        </div>
      ) : (
        <div className="space-y-6">
          <form onSubmit={handleSave} noValidate>
            <div className="adm-split-stack">
              {/* 1. 对象存储凭证 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">对象存储凭证（S3 / R2 / MinIO）</h2>
                    <StatusBadge tone={data.has_s3_secret_access_key ? "ok" : "neutral"} label={data.has_s3_secret_access_key ? "已配密钥" : "使用环境变量"} />
                  </div>
                  <p className="adm-split-desc">
                    启动时按数据库优先、环境变量兜底读取；变更后必须重启 <code>core-api</code>、<code>worker</code> 与 <code>edge-router</code> 才会重建对象存储客户端。
                  </p>
                  <div>
                    <StatusBadge tone="neutral" label="重启 core-api / worker / edge-router 后生效" dot={false} />
                  </div>
                </div>
                <div className="adm-split-body">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field
                      label="服务端内网端点"
                      help="对应环境变量 S3_ENDPOINT，供 core-api / worker 内部读写使用（如内置 MinIO 填 http://minio:9000 或云端 S3/R2 端点）。"
                    >
                      {(props) => <TextInput {...props} disabled={!canEdit} value={s3Endpoint} onChange={(e) => setS3Endpoint(e.target.value)} placeholder="http://minio:9000" />}
                    </Field>
                    <Field
                      label="浏览器直传公网端点"
                      optional
                      help="对应环境变量 S3_PUBLIC_ENDPOINT，用于签发浏览器 HTTPS 直传预签名 URL（如 https://s3.example.com）；使用内网 MinIO 时必填以防 Mixed Content 拦截，留空则回退服务端端点。"
                    >
                      {(props) => <TextInput {...props} disabled={!canEdit} value={s3PublicEndpoint} onChange={(e) => setS3PublicEndpoint(e.target.value)} placeholder="https://s3.example.com" />}
                    </Field>
                    <Field label="存储桶（Bucket）">
                      {(props) => <TextInput {...props} disabled={!canEdit} value={s3Bucket} onChange={(e) => setS3Bucket(e.target.value)} placeholder="linketic-files" />}
                    </Field>
                    <Field label="区域（Region）">
                      {(props) => <TextInput {...props} disabled={!canEdit} value={s3Region} onChange={(e) => setS3Region(e.target.value)} placeholder="us-east-1" />}
                    </Field>
                    <Field label="Access Key ID">
                      {(props) => <TextInput {...props} disabled={!canEdit} value={s3AccessKeyId} onChange={(e) => setS3AccessKeyId(e.target.value)} />}
                    </Field>
                    <Field
                      label="Secret Access Key"
                      help={data.has_s3_secret_access_key ? "已加密保存，留空保留原值。" : "尚未在后台单独配置。"}
                    >
                      {(props) => (
                        <PasswordInput
                          {...props}
                          disabled={!canEdit || clearS3Secret}
                          autoComplete="new-password"
                          value={s3Secret}
                          onChange={(e) => setS3Secret(e.target.value)}
                          placeholder={data.has_s3_secret_access_key ? "已配置，留空保留原值" : "输入 Secret Access Key"}
                        />
                      )}
                    </Field>
                  </div>
                  {canEdit && data.has_s3_secret_access_key ? (
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                      <input type="checkbox" checked={clearS3Secret} onChange={(e) => { setClearS3Secret(e.target.checked); if (e.target.checked) setS3Secret(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                      <span>清除后台保存的 S3 Secret Access Key</span>
                    </label>
                  ) : null}
                </div>
              </section>

              {/* 2. 预留策略参数（折叠水平分节） */}
              <div className="border-t border-[var(--line)]">
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-5 text-sm font-semibold text-[var(--fg)] hover:text-[var(--brand)]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>预留策略参数 · 暂未接入运行时</span>
                      <StatusBadge tone="neutral" label="仅存档" dot={false} />
                    </div>
                    <span className="text-xs font-normal text-[var(--muted)] group-open:hidden">展开查看</span>
                    <span className="hidden text-xs font-normal text-[var(--muted)] group-open:inline">收起</span>
                  </summary>
                  <div className="adm-split-stack border-t border-[var(--line)]">
                    <section className="adm-split-section">
                      <div className="adm-split-aside">
                        <h3 className="adm-split-title">文件上传与签名安全边界</h3>
                        <p className="adm-split-desc">
                          当前仅入库保留，尚未接入请求热路径；实际限制由套餐与服务默认控制。
                        </p>
                      </div>
                      <div className="adm-split-body">
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="签名下载 URL 有效期（秒）" help="范围 60–86400 秒，推荐 300 秒（当前仅入库保留，尚未接入热路径）。">
                            {(props) => <TextInput {...props} type="number" min="60" max="86400" step="1" disabled={!canEdit} value={signedTtl} onChange={(e) => setSignedTtl(e.target.value)} />}
                          </Field>
                          <Field label="单文件最大上传体积（MB）" help="范围 1–10240 MB（当前仅入库保留，实际限制由套餐与服务默认控制）。">
                            {(props) => <TextInput {...props} type="number" min="1" max="10240" step="1" disabled={!canEdit} value={maxUploadMb} onChange={(e) => setMaxUploadMb(e.target.value)} />}
                          </Field>
                        </div>
                        <Field label={`禁止上传的扩展名（${blockedExtList.length} 项）`} help="每行一个或用逗号分隔，不区分大小写（无需加点号；当前仅入库保留）。">
                          {(props) => (
                            <TextArea {...props} rows={3} disabled={!canEdit} value={blockedExtText} onChange={(e) => setBlockedExtText(e.target.value)} placeholder="exe&#10;bat&#10;cmd&#10;ps1" />
                          )}
                        </Field>
                      </div>
                    </section>

                    <section className="adm-split-section">
                      <div className="adm-split-aside">
                        <h3 className="adm-split-title">短链分发默认策略</h3>
                        <p className="adm-split-desc">
                          以下默认参数及开关当前仅存档保留；智能路由与 Webhook 开关实际以环境变量 <code>ENABLE_SMART_ROUTING</code> / <code>ENABLE_WEBHOOKS</code>（需重启）为准。
                        </p>
                      </div>
                      <div className="adm-split-body">
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="默认重定向状态码">
                            {(props) => (
                              <Select {...props} disabled={!canEdit} value={redirectCode} onChange={(e) => setRedirectCode(e.target.value === "301" ? "301" : "302")}>
                                <option value="302">302 临时跳转（推荐，保留实时统计）</option>
                                <option value="301">301 永久跳转（浏览器强缓存）</option>
                              </Select>
                            )}
                          </Field>
                          <Field label="默认随机短码长度（6–12）">
                            {(props) => <TextInput {...props} type="number" min="6" max="12" step="1" disabled={!canEdit} value={slugLength} onChange={(e) => setSlugLength(e.target.value)} />}
                          </Field>
                        </div>
                        <div className="divide-y divide-[var(--line)] border-t border-[var(--line)] pt-2">
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">允许自定义短链别名</div>
                              <div className="text-xs text-[var(--muted)]">受保留别名清单与冲突校验约束。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={allowCustomSlug} onChange={(e) => setAllowCustomSlug(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">启用阅后即焚文本</div>
                              <div className="text-xs text-[var(--muted)]">允许创建一次读取即销毁的加密文本。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={enableBurn} onChange={(e) => setEnableBurn(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">启用智能路由分流</div>
                              <div className="text-xs text-[var(--muted)]">支持按设备/地区等规则条件分发。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={enableSmartRouting} onChange={(e) => setEnableSmartRouting(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">启用 Webhook 推送</div>
                              <div className="text-xs text-[var(--muted)]">允许客户订阅资源访问与风控事件。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={enableWebhooks} onChange={(e) => setEnableWebhooks(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                        </div>
                      </div>
                    </section>
                  </div>
                </details>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存存储与分发设置
                </Button>
              ) : null}
            </div>
          </form>

          <div className="adm-section-divider">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">当前分发策略摘要</h2>
                  <p className="adm-split-desc">
                    切换为 301 跳转会导致访问者浏览器缓存目标地址，可能影响后续修改目标或停用链接的实时性，建议保持 302。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="shrink-0 text-[var(--muted)]">公网直传端点</dt>
                      <dd className="lk-mono break-all text-right font-medium text-[var(--fg)]">
                        {s3PublicEndpoint.trim() || "回退服务端端点"}
                      </dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">存储桶</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{s3Bucket || "—"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">单文件上限</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{maxUploadMb || "500"} MB</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">签名有效期</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{signedTtl || "300"} 秒</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">默认跳转码</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">HTTP {redirectCode}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">默认短码长度</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{slugLength || "6"} 位</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">禁止扩展名</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedExtList.length} 项</dd>
                    </div>
                  </dl>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}

/* ============================================================================
 * 3. 域名与证书设置（/settings/domains）
 * ============================================================================ */
interface DomainsSettingsData {
  domain_mode: "caddy" | "cloudflare" | "fixture";
  short_host: string;
  file_host: string;
  saas_target: string;
  cloudflare_zone_id: string;
  cloudflare_api_base_url: string;
  has_cloudflare_api_token: boolean;
  caddy_ask_allowed_cidrs: string;
  reserved_root_domains: string[];
  version: number;
  updated_at?: string;
}

export function DomainsSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [domainMode, setDomainMode] = useState<"caddy" | "cloudflare" | "fixture">("caddy");
  const [shortHost, setShortHost] = useState("");
  const [fileHost, setFileHost] = useState("");
  const [saasTarget, setSaasTarget] = useState("");
  const [cfZoneId, setCfZoneId] = useState("");
  const [cfBaseUrl, setCfBaseUrl] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [clearCfToken, setClearCfToken] = useState(false);
  const [caddyCidrs, setCaddyCidrs] = useState("");
  const [reservedRootsText, setReservedRootsText] = useState("");

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-domains"],
    queryFn: () => staffFetch<DomainsSettingsData>("/api/v1/staff/settings/domains"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setDomainMode(d.domain_mode);
    setShortHost(d.short_host);
    setFileHost(d.file_host);
    setSaasTarget(d.saas_target);
    setCfZoneId(d.cloudflare_zone_id);
    setCfBaseUrl(d.cloudflare_api_base_url);
    setCaddyCidrs(d.caddy_ask_allowed_cidrs);
    setReservedRootsText(formatListText(d.reserved_root_domains));
    setCfToken("");
    setClearCfToken(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        domain_mode: domainMode,
        short_host: shortHost.trim(),
        file_host: fileHost.trim(),
        saas_target: saasTarget.trim(),
        cloudflare_zone_id: cfZoneId.trim(),
        cloudflare_api_base_url: cfBaseUrl.trim(),
        caddy_ask_allowed_cidrs: caddyCidrs.trim(),
        reserved_root_domains: parseListText(reservedRootsText).map((d) => d.toLowerCase()),
      };
      if (clearCfToken) payload.clear_cloudflare_api_token = true;
      else if (cfToken.trim()) payload.cloudflare_api_token = cfToken.trim();

      await staffFetch<DomainsSettingsData>("/api/v1/staff/settings/domains", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setCfToken("");
      setClearCfToken(false);
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: "域名与证书设置已保存，后续域名核验将按新方式执行。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存域名设置失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const reservedCount = useMemo(() => parseListText(reservedRootsText).length, [reservedRootsText]);

  return (
    <SettingsLayout
      title="域名与证书"
      subtitle="配置证书签发方式与共享域名参数"
    >
      {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改域名与证书设置需超级管理员权限。</MetaNote> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="py-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载域名与证书设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div role="status" aria-label="正在加载域名与证书设置">
          <span className="sr-only">正在加载…</span>
          <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} showAsideBadge />
        </div>
      ) : (
        <div className="space-y-6">
          <form onSubmit={handleSave} noValidate>
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">自定义域证书签发模式</h2>
                    <StatusBadge tone="ok" label="Worker 逐任务热读取" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    受环境总开关 <code>ALLOW_EXTERNAL_PUBLISH</code> 锁控；关闭时 Cloudflare 模式的核验与解绑均禁止向外部发起写请求。
                  </p>
                </div>
                <div className="adm-split-body">
                  <fieldset className="m-0 border-0 p-0">
                    <legend className="sr-only">自定义域证书签发模式</legend>
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      {[
                        { value: "caddy", title: "Caddy 自动签发", desc: "通过 On-Demand TLS Ask 接口按需签发 Let's Encrypt 证书。" },
                        { value: "cloudflare", title: "Cloudflare SaaS", desc: "通过 Custom Hostnames API 接入全球边缘与自动证书。" },
                        { value: "fixture", title: "本地开发模拟", desc: "仅供本地开发测试（生产环境强制禁选）。" },
                      ].map((opt) => (
                        <label
                          key={opt.value}
                          className="adm-provider-option"
                          data-selected={domainMode === opt.value ? "true" : undefined}
                        >
                          <input
                            type="radio"
                            name="domain_mode"
                            disabled={!canEdit}
                            checked={domainMode === opt.value}
                            onChange={() => setDomainMode(opt.value as typeof domainMode)}
                            className="mt-1 h-4 w-4 shrink-0 accent-[var(--brand)]"
                          />
                          <span className="min-w-0 space-y-0.5">
                            <span className="block text-sm font-medium text-[var(--fg)]">{opt.title}</span>
                            <span className="block text-xs text-[var(--muted)]">{opt.desc}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                </div>
              </section>

              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">共享分发主机与接入目标</h2>
                    <StatusBadge tone="neutral" label="环境变量只读（需重启）" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    实际读取启动环境变量，修改后须重启 <code>core-api</code> / <code>worker</code> / <code>edge-router</code> 生效。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">默认短链主机（<code className="lk-mono">SHORT_HOST</code>）</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{shortHost || "未配置"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">默认文件主机（<code className="lk-mono">FILE_HOST</code>）</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{fileHost || "未配置"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">SaaS CNAME 目标（<code className="lk-mono">SAAS_TARGET</code>）</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{saasTarget || "未配置"}</dd>
                    </div>
                  </dl>
                </div>
              </section>

              {domainMode === "cloudflare" ? (
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">Cloudflare for SaaS 参数</h2>
                    <p className="adm-split-desc">
                      配置 Custom Hostnames API 所需 Zone ID、可选代理端点与加密 API Token。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Zone ID">
                        {(props) => <TextInput {...props} disabled={!canEdit} value={cfZoneId} onChange={(e) => setCfZoneId(e.target.value)} />}
                      </Field>
                      <Field label="API Base URL" optional help="留空使用 Cloudflare 官方端点。">
                        {(props) => <TextInput {...props} disabled={!canEdit} value={cfBaseUrl} onChange={(e) => setCfBaseUrl(e.target.value)} placeholder="https://api.cloudflare.com/client/v4" />}
                      </Field>
                      <Field
                        label="API Token"
                        help={data.has_cloudflare_api_token ? "已加密保存，留空保留原值。" : "尚未配置 Token。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearCfToken}
                            autoComplete="new-password"
                            value={cfToken}
                            onChange={(e) => setCfToken(e.target.value)}
                            placeholder={data.has_cloudflare_api_token ? "已配置，留空保留原值" : "输入 Cloudflare API Token"}
                          />
                        )}
                      </Field>
                    </div>
                    {canEdit && data.has_cloudflare_api_token ? (
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                        <input type="checkbox" checked={clearCfToken} onChange={(e) => { setClearCfToken(e.target.checked); if (e.target.checked) setCfToken(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                        <span>清除已保存的 Cloudflare API Token</span>
                      </label>
                    ) : null}
                  </div>
                </section>
              ) : null}

              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">安全边界与保留根域</h2>
                    <StatusBadge tone="neutral" label="CIDR 环境变量只读" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    保护平台主域与保留根域不被租户抢注；TLS 按需签发接口受 CIDR 白名单限制。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">Caddy Ask 允许来源 CIDR（<code className="lk-mono">CADDY_ASK_ALLOWED_CIDRS</code>）</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{caddyCidrs || "未配置"}</dd>
                    </div>
                  </dl>
                  <Field label={`平台保留根域清单（${reservedCount} 项）`} help="每行一个或用逗号分隔（当前仅存档/未接入运行期，实际保留域由启动时环境变量派生）。">
                    {(props) => <TextArea {...props} rows={3} disabled={!canEdit} value={reservedRootsText} onChange={(e) => setReservedRootsText(e.target.value)} placeholder="example.com&#10;example.org" />}
                  </Field>
                </div>
              </section>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存域名与证书设置
                </Button>
              ) : null}
            </div>
          </form>

          <div className="adm-section-divider">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">证书与域名摘要</h2>
                  <p className="adm-split-desc">
                    平台禁止租户抢注系统主域与保留根域；所有 TLS 签发前均由后端内部校验域名归属与有效状态。如需新增更多供全体客户使用的平台共享短链、文件或个人主页域名，可前往域名管理页直接添加并自动同步至服务状态页。
                  </p>
                  <div className="pt-2">
                    <Link to="/domains" className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                      管理 / 添加平台共享域名
                    </Link>
                  </div>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">当前模式</dt>
                      <dd><StatusBadge tone={domainMode === "fixture" ? "warn" : "ok"} label={domainMode === "caddy" ? "Caddy On-Demand" : domainMode === "cloudflare" ? "Cloudflare SaaS" : "本地模拟"} /></dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">短链共享域</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{shortHost || "—"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">文件共享域</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{fileHost || "—"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">CF Token</dt>
                      <dd className="text-[var(--fg)]">{data.has_cloudflare_api_token ? "已加密配置" : "未配置"}</dd>
                    </div>
                  </dl>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}

/* ============================================================================
 * 4. 安全与风控设置（/settings/security）
 * ============================================================================ */
interface SecuritySettingsData {
  threat_mode: "webrisk" | "fixture" | "disabled";
  webrisk_endpoint_url: string;
  has_webrisk_api_key: boolean;
  filescan_mode: "clamav" | "http" | "fixture" | "disabled";
  clamav_addr: string;
  filescan_http_url: string;
  has_filescan_http_token: boolean;
  auto_review_on_create: boolean;
  auto_review_on_target_change: boolean;
  blocked_domains: string[];
  blocked_keywords: string[];
  reserved_slugs: string[];
  trusted_proxy_cidrs: string;
  blocked_ips: string[];
  version: number;
  updated_at?: string;
}

export function SecuritySettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [threatMode, setThreatMode] = useState<"webrisk" | "fixture" | "disabled">("fixture");
  const [webRiskUrl, setWebRiskUrl] = useState("");
  const [webRiskKey, setWebRiskKey] = useState("");
  const [clearWebRiskKey, setClearWebRiskKey] = useState(false);

  const [filescanMode, setFilescanMode] = useState<"clamav" | "http" | "fixture" | "disabled">("fixture");
  const [clamavAddr, setClamavAddr] = useState("");
  const [filescanHttpUrl, setFilescanHttpUrl] = useState("");
  const [filescanToken, setFilescanToken] = useState("");
  const [clearFilescanToken, setClearFilescanToken] = useState(false);

  const [autoReviewCreate, setAutoReviewCreate] = useState(true);
  const [autoReviewChange, setAutoReviewChange] = useState(true);
  const [blockedDomainsText, setBlockedDomainsText] = useState("");
  const [blockedKeywordsText, setBlockedKeywordsText] = useState("");
  const [reservedSlugsText, setReservedSlugsText] = useState("");
  const [trustedProxyCidrs, setTrustedProxyCidrs] = useState("");
  const [blockedIpsText, setBlockedIpsText] = useState("");

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-security"],
    queryFn: () => staffFetch<SecuritySettingsData>("/api/v1/staff/settings/security"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setThreatMode(d.threat_mode);
    setWebRiskUrl(d.webrisk_endpoint_url);
    setFilescanMode(d.filescan_mode);
    setClamavAddr(d.clamav_addr);
    setFilescanHttpUrl(d.filescan_http_url);
    setAutoReviewCreate(Boolean(d.auto_review_on_create));
    setAutoReviewChange(Boolean(d.auto_review_on_target_change));
    setBlockedDomainsText(formatListText(d.blocked_domains));
    setBlockedKeywordsText(formatListText(d.blocked_keywords));
    setReservedSlugsText(formatListText(d.reserved_slugs));
    setTrustedProxyCidrs(d.trusted_proxy_cidrs);
    setBlockedIpsText(formatListText(d.blocked_ips));
    setWebRiskKey("");
    setClearWebRiskKey(false);
    setFilescanToken("");
    setClearFilescanToken(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        threat_mode: threatMode,
        webrisk_endpoint_url: webRiskUrl.trim(),
        filescan_mode: filescanMode,
        clamav_addr: clamavAddr.trim(),
        filescan_http_url: filescanHttpUrl.trim(),
        auto_review_on_create: autoReviewCreate,
        auto_review_on_target_change: autoReviewChange,
        blocked_domains: parseListText(blockedDomainsText).map((d) => d.toLowerCase()),
        blocked_keywords: parseListText(blockedKeywordsText),
        reserved_slugs: parseListText(reservedSlugsText).map((s) => s.toLowerCase()),
        trusted_proxy_cidrs: trustedProxyCidrs.trim(),
        blocked_ips: parseListText(blockedIpsText),
      };
      if (clearWebRiskKey) payload.clear_webrisk_api_key = true;
      else if (webRiskKey.trim()) payload.webrisk_api_key = webRiskKey.trim();
      if (clearFilescanToken) payload.clear_filescan_http_token = true;
      else if (filescanToken.trim()) payload.filescan_http_token = filescanToken.trim();

      await staffFetch<SecuritySettingsData>("/api/v1/staff/settings/security", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setWebRiskKey("");
      setFilescanToken("");
      setClearWebRiskKey(false);
      setClearFilescanToken(false);
      await query.refetch();
      setFeedback({
        tone: "ok",
        text: "安全与风控设置已保存，扫描引擎配置将在新任务中生效。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存安全风控设置失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const blockedDomainsCount = useMemo(() => parseListText(blockedDomainsText).length, [blockedDomainsText]);
  const blockedKeywordsCount = useMemo(() => parseListText(blockedKeywordsText).length, [blockedKeywordsText]);
  const reservedSlugsCount = useMemo(() => parseListText(reservedSlugsText).length, [reservedSlugsText]);
  const blockedIpsCount = useMemo(() => parseListText(blockedIpsText).length, [blockedIpsText]);

  return (
    <SettingsLayout
      title="安全与风控"
      subtitle="配置恶意链接检测、文件查毒与拦截清单"
    >
      {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改安全与风控设置需超级管理员权限。</MetaNote> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="py-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载安全与风控设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div role="status" aria-label="正在加载安全与风控设置">
          <span className="sr-only">正在加载…</span>
          <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} showAsideBadge />
        </div>
      ) : (
        <div className="space-y-6">
          <form onSubmit={handleSave} noValidate>
            <div className="adm-split-stack">
              {/* 1. 恶意网址威胁检测 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">恶意网址威胁检测（Web Risk）</h2>
                    <StatusBadge tone="ok" label="Worker 逐任务热读取" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    选择网址安全检测引擎并配置兼容接口端点与 API Key，密钥加密存储且不回传明文。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="威胁检测模式">
                      {(props) => (
                        <Select {...props} disabled={!canEdit} value={threatMode} onChange={(e) => setThreatMode(e.target.value as typeof threatMode)}>
                          <option value="webrisk">Google Web Risk / 兼容接口</option>
                          <option value="fixture">本地开发模拟</option>
                          <option value="disabled">暂不启用</option>
                        </Select>
                      )}
                    </Field>
                    <Field label="API Endpoint URL" optional>
                      {(props) => <TextInput {...props} disabled={!canEdit} value={webRiskUrl} onChange={(e) => setWebRiskUrl(e.target.value)} placeholder="留空使用官方默认端点" />}
                    </Field>
                  </div>
                  <Field
                    label="Web Risk API Key"
                    help={data.has_webrisk_api_key ? "已加密保存，留空保留原值。" : "尚未配置密钥。"}
                  >
                    {(props) => (
                      <PasswordInput
                        {...props}
                        disabled={!canEdit || clearWebRiskKey}
                        autoComplete="new-password"
                        value={webRiskKey}
                        onChange={(e) => setWebRiskKey(e.target.value)}
                        placeholder={data.has_webrisk_api_key ? "已配置，留空保留原值" : "输入 Web Risk API Key"}
                      />
                    )}
                  </Field>
                  {canEdit && data.has_webrisk_api_key ? (
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                      <input type="checkbox" checked={clearWebRiskKey} onChange={(e) => { setClearWebRiskKey(e.target.checked); if (e.target.checked) setWebRiskKey(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                      <span>清除已保存的 Web Risk API Key</span>
                    </label>
                  ) : null}
                </div>
              </section>

              {/* 2. 文件病毒扫描引擎 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">文件病毒扫描引擎</h2>
                    <StatusBadge tone="ok" label="Worker 逐任务热读取" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    支持 ClamAV TCP 守护进程或外部 HTTP 扫描网关，对上传文件异步执行恶意代码检测。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="扫描引擎模式">
                      {(props) => (
                        <Select {...props} disabled={!canEdit} value={filescanMode} onChange={(e) => setFilescanMode(e.target.value as typeof filescanMode)}>
                          <option value="clamav">ClamAV TCP 守护进程</option>
                          <option value="http">HTTP 扫描网关</option>
                          <option value="fixture">本地开发模拟</option>
                          <option value="disabled">暂不启用</option>
                        </Select>
                      )}
                    </Field>
                    {filescanMode === "clamav" ? (
                      <Field label="ClamAV 地址">
                        {(props) => <TextInput {...props} disabled={!canEdit} value={clamavAddr} onChange={(e) => setClamavAddr(e.target.value)} placeholder="clamav:3310" />}
                      </Field>
                    ) : filescanMode === "http" ? (
                      <Field label="扫描服务 HTTP URL">
                        {(props) => <TextInput {...props} disabled={!canEdit} value={filescanHttpUrl} onChange={(e) => setFilescanHttpUrl(e.target.value)} placeholder="https://scanner.internal/scan" />}
                      </Field>
                    ) : null}
                  </div>
                  {filescanMode === "http" ? (
                    <>
                      <Field
                        label="HTTP 扫描服务 Token"
                        help={data.has_filescan_http_token ? "已加密保存，留空保留原值。" : "尚未配置 Token。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearFilescanToken}
                            autoComplete="new-password"
                            value={filescanToken}
                            onChange={(e) => setFilescanToken(e.target.value)}
                            placeholder={data.has_filescan_http_token ? "已配置，留空保留原值" : "输入鉴权 Token"}
                          />
                        )}
                      </Field>
                      {canEdit && data.has_filescan_http_token ? (
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                          <input type="checkbox" checked={clearFilescanToken} onChange={(e) => { setClearFilescanToken(e.target.checked); if (e.target.checked) setFilescanToken(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                          <span>清除已保存的 HTTP 扫描 Token</span>
                        </label>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </section>

              {/* 3. 网络边界 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">网络边界</h2>
                    <StatusBadge tone="neutral" label="环境变量只读（需重启）" dot={false} />
                  </div>
                  <p className="adm-split-desc">
                    仅来自受信任反代的 <code>X-Forwarded-For</code> 头会被采信；修改后须重启 <code>core-api</code> / <code>edge-router</code>。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">受信任反向代理 CIDR（<code className="lk-mono">TRUSTED_PROXY_CIDRS</code>）</dt>
                      <dd className="lk-mono font-medium text-[var(--fg)]">{trustedProxyCidrs || "未配置"}</dd>
                    </div>
                  </dl>
                </div>
              </section>

              {/* 4. 预留策略参数 */}
              <div className="border-t border-[var(--line)]">
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-5 text-sm font-semibold text-[var(--fg)] hover:text-[var(--brand)]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>预留策略参数 · 暂未接入运行时</span>
                      <StatusBadge tone="neutral" label="仅存档" dot={false} />
                    </div>
                    <span className="text-xs font-normal text-[var(--muted)] group-open:hidden">展开查看</span>
                    <span className="hidden text-xs font-normal text-[var(--muted)] group-open:inline">收起</span>
                  </summary>
                  <div className="adm-split-stack border-t border-[var(--line)]">
                    <section className="adm-split-section">
                      <div className="adm-split-aside">
                        <h3 className="adm-split-title">自动风控复审触发</h3>
                        <p className="adm-split-desc">
                          控制新建资源及修改目标 URL 时是否自动提交复审任务（当前仅入库保留）。
                        </p>
                      </div>
                      <div className="adm-split-body">
                        <div className="divide-y divide-[var(--line)]">
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">新建资源自动送检</div>
                              <div className="text-xs text-[var(--muted)]">创建短链/文件时异步执行安全扫描。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={autoReviewCreate} onChange={(e) => setAutoReviewCreate(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                          <label className="adm-toggle-row cursor-pointer">
                            <div>
                              <div className="text-sm font-medium text-[var(--fg)]">修改目标 URL 重新送检</div>
                              <div className="text-xs text-[var(--muted)]">防止先过审后篡改目标跳转至钓鱼站点。</div>
                            </div>
                            <input type="checkbox" disabled={!canEdit} checked={autoReviewChange} onChange={(e) => setAutoReviewChange(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                          </label>
                        </div>
                      </div>
                    </section>

                    <section className="adm-split-section">
                      <div className="adm-split-aside">
                        <h3 className="adm-split-title">拦截清单（黑名单与保留别名）</h3>
                        <p className="adm-split-desc">
                          维护域名黑名单、敏感词库、平台保留别名与 IP 黑名单（当前仅入库保留）。
                        </p>
                      </div>
                      <div className="adm-split-body">
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label={`黑名单域名（${blockedDomainsCount} 项）`} help="每行一个域名，禁止作为跳转目标（当前仅入库保留）。">
                            {(props) => <TextArea {...props} rows={4} disabled={!canEdit} value={blockedDomainsText} onChange={(e) => setBlockedDomainsText(e.target.value)} placeholder="phishing.example" />}
                          </Field>
                          <Field label={`敏感关键词（${blockedKeywordsCount} 项）`} help="每行一个关键词，匹配标题或正文内容（当前仅入库保留）。">
                            {(props) => <TextArea {...props} rows={4} disabled={!canEdit} value={blockedKeywordsText} onChange={(e) => setBlockedKeywordsText(e.target.value)} />}
                          </Field>
                          <Field label={`平台保留别名（${reservedSlugsCount} 项）`} help="禁止客户自定义注册的短码路径（当前校验使用内置清单，此项仅入库保留）。">
                            {(props) => <TextArea {...props} rows={4} disabled={!canEdit} value={reservedSlugsText} onChange={(e) => setReservedSlugsText(e.target.value)} />}
                          </Field>
                          <Field label={`IP 黑名单（${blockedIpsCount} 项）`} help="每行一个 IP 或 CIDR，用于临时封禁恶意来源（当前仅入库保留）。">
                            {(props) => <TextArea {...props} rows={4} disabled={!canEdit} value={blockedIpsText} onChange={(e) => setBlockedIpsText(e.target.value)} />}
                          </Field>
                        </div>
                      </div>
                    </section>
                  </div>
                </details>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存安全与风控设置
                </Button>
              ) : null}
            </div>
          </form>

          <div className="adm-section-divider">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">风控策略摘要</h2>
                  <p className="adm-split-desc">
                    实时汇总网址威胁检测、文件病毒扫描引擎状态及各拦截清单条目数量。
                  </p>
                  <div className="pt-2">
                    <Link to="/reports" className="inline-flex text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                      前往举报与审核队列
                    </Link>
                  </div>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">网址威胁扫描</dt>
                      <dd><StatusBadge tone={threatMode === "disabled" ? "warn" : "ok"} label={threatMode === "webrisk" ? "Web Risk" : threatMode === "fixture" ? "模拟模式" : "已停用"} /></dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">文件病毒扫描</dt>
                      <dd><StatusBadge tone={filescanMode === "disabled" ? "warn" : "ok"} label={filescanMode === "clamav" ? "ClamAV" : filescanMode === "http" ? "HTTP 网关" : filescanMode === "fixture" ? "模拟模式" : "已停用"} /></dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">域名黑名单</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedDomainsCount} 条</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">敏感词库</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedKeywordsCount} 条</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">保留别名</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{reservedSlugsCount} 条</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">封禁来源 IP</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedIpsCount} 条</dd>
                    </div>
                  </dl>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}

/* ============================================================================
 * 5. 工单与数据留存设置（/settings/operations）
 * ============================================================================ */
interface OperationsSettingsData {
  tickets_enabled: boolean;
  tickets_rate_limit_per_10m: number;
  tickets_default_priority: "low" | "normal" | "high" | "urgent";
  tickets_default_staff_id: string;
  tickets_auto_close_enabled: boolean;
  tickets_auto_close_days: number;
  tickets_reminder_enabled: boolean;
  tickets_reminder_hours: number;
  tickets_notify_created: boolean;
  tickets_notify_replied: boolean;
  tickets_notify_resolved: boolean;
  tickets_notify_auto_closed: boolean;
  trash_retention_days: number;
  analytics_retention_days: number;
  audit_retention_days: number;
  version: number;
  updated_at?: string;
}

interface StaffListItem {
  id: string;
  label?: string;
  display_name?: string;
  email?: string;
  role?: string;
  state?: string;
  facts?: Record<string, string>;
}

export function OperationsSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [ticketsEnabled, setTicketsEnabled] = useState(true);
  const [rateLimit, setRateLimit] = useState("15");
  const [defaultPriority, setDefaultPriority] = useState<"low" | "normal" | "high" | "urgent">("normal");
  const [defaultStaffId, setDefaultStaffId] = useState("");
  const [autoCloseEnabled, setAutoCloseEnabled] = useState(true);
  const [autoCloseDays, setAutoCloseDays] = useState("7");
  const [reminderEnabled, setReminderEnabled] = useState(true);
  const [reminderHours, setReminderHours] = useState("48");
  const [notifyCreated, setNotifyCreated] = useState(true);
  const [notifyReplied, setNotifyReplied] = useState(true);
  const [notifyResolved, setNotifyResolved] = useState(true);
  const [notifyAutoClosed, setNotifyAutoClosed] = useState(true);
  const [trashDays, setTrashDays] = useState("30");
  const [analyticsDays, setAnalyticsDays] = useState("365");
  const [auditDays, setAuditDays] = useState("1095");

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-operations"],
    queryFn: () => staffFetch<OperationsSettingsData>("/api/v1/staff/settings/operations"),
    enabled: Boolean(staff),
  });

  const staffOptionsQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "staff-list-mini"],
    queryFn: () => staffFetch<{ items?: StaffListItem[] }>("/api/v1/staff/staff"),
    enabled: Boolean(staff) && (role === "super_admin" || role === "security"),
    staleTime: 60_000,
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setTicketsEnabled(Boolean(d.tickets_enabled));
    setRateLimit(String(d.tickets_rate_limit_per_10m || 15));
    setDefaultPriority(d.tickets_default_priority || "normal");
    setDefaultStaffId(d.tickets_default_staff_id || "");
    setAutoCloseEnabled(d.tickets_auto_close_enabled !== false);
    setAutoCloseDays(String(d.tickets_auto_close_days || 7));
    setReminderEnabled(d.tickets_reminder_enabled !== false);
    setReminderHours(String(d.tickets_reminder_hours || (d.tickets_auto_close_days === 1 ? 12 : 48)));
    setNotifyCreated(Boolean(d.tickets_notify_created));
    setNotifyReplied(Boolean(d.tickets_notify_replied));
    setNotifyResolved(Boolean(d.tickets_notify_resolved));
    setNotifyAutoClosed(d.tickets_notify_auto_closed !== false);
    setTrashDays(String(d.trash_retention_days || 30));
    setAnalyticsDays(String(d.analytics_retention_days || 365));
    setAuditDays(String(d.audit_retention_days || 1095));
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const rateLimitTrimmed = rateLimit.trim();
    const rateLimitNum = Number(rateLimitTrimmed);
    if (!rateLimitTrimmed || !Number.isInteger(rateLimitNum) || rateLimitNum < 1 || rateLimitNum > 200) {
      setFeedback({ tone: "danger", text: "工单提交限流必须是 1–200 之间的整数（次 / 10 分钟）。" });
      return;
    }
    const closeDaysTrimmed = autoCloseDays.trim();
    const closeDaysNum = Number(closeDaysTrimmed);
    if (!closeDaysTrimmed || !Number.isInteger(closeDaysNum) || closeDaysNum < 1 || closeDaysNum > 90) {
      setFeedback({
        tone: "danger",
        text: autoCloseEnabled
          ? "超时未回复自动关闭天数必须是 1–90 之间的整数。"
          : "当前自动关闭天数数值越界，请先修正为 1–90 之间的整数后再保存。",
      });
      return;
    }
    const reminderTrimmed = reminderHours.trim();
    const reminderHoursNum = Number(reminderTrimmed);
    if (!reminderTrimmed || !Number.isInteger(reminderHoursNum) || reminderHoursNum < 1 || reminderHoursNum > 720) {
      setFeedback({
        tone: "danger",
        text: reminderEnabled
          ? "未回复提醒触发时长必须是 1–720 之间的整数（小时）。"
          : "当前未回复提醒时长数值越界，请先修正为 1–720 之间的整数后再保存。",
      });
      return;
    }
    if (autoCloseEnabled && reminderEnabled && reminderHoursNum >= closeDaysNum * 24) {
      setFeedback({
        tone: "danger",
        text: `未回复提醒触发时长（${reminderHoursNum} 小时）必须小于自动关闭时长（${closeDaysNum * 24} 小时）。`,
      });
      return;
    }
    const trashDaysTrimmed = trashDays.trim();
    const trashDaysNum = Number(trashDaysTrimmed);
    if (!trashDaysTrimmed || !Number.isInteger(trashDaysNum) || trashDaysNum < 7 || trashDaysNum > 365) {
      setFeedback({ tone: "danger", text: "回收站留存天数必须是 7–365 之间的整数。" });
      return;
    }
    const analyticsDaysTrimmed = analyticsDays.trim();
    const analyticsDaysNum = Number(analyticsDaysTrimmed);
    if (!analyticsDaysTrimmed || !Number.isInteger(analyticsDaysNum) || analyticsDaysNum < 30 || analyticsDaysNum > 3650) {
      setFeedback({ tone: "danger", text: "访问统计留存天数必须是 30–3650 之间的整数。" });
      return;
    }
    const auditDaysTrimmed = auditDays.trim();
    const auditDaysNum = Number(auditDaysTrimmed);
    if (!auditDaysTrimmed || !Number.isInteger(auditDaysNum) || auditDaysNum < 90 || auditDaysNum > 3650) {
      setFeedback({ tone: "danger", text: "安全审计留存天数必须是 90–3650 之间的整数。" });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch<OperationsSettingsData>("/api/v1/staff/settings/operations", {
        method: "PUT",
        body: JSON.stringify({
          tickets_enabled: ticketsEnabled,
          tickets_rate_limit_per_10m: rateLimitNum,
          tickets_default_priority: defaultPriority,
          tickets_default_staff_id: defaultStaffId.trim(),
          tickets_auto_close_enabled: autoCloseEnabled,
          tickets_auto_close_days: closeDaysNum,
          tickets_reminder_enabled: reminderEnabled,
          tickets_reminder_hours: reminderHoursNum,
          tickets_notify_created: notifyCreated,
          tickets_notify_replied: notifyReplied,
          tickets_notify_resolved: notifyResolved,
          tickets_notify_auto_closed: notifyAutoClosed,
          trash_retention_days: trashDaysNum,
          analytics_retention_days: analyticsDaysNum,
          audit_retention_days: auditDaysNum,
        }),
      });
      await query.refetch();
      setFeedback({ tone: "ok", text: "工单与数据留存设置已保存并立即生效。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const staffOptions = (staffOptionsQuery.data?.items ?? []).filter((s) => s.state !== "disabled");

  return (
    <SettingsLayout
      title="工单与数据"
      subtitle="配置工单受理规则与数据留存周期"
    >
      {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改工单与数据留存设置需超级管理员权限。</MetaNote> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="py-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载工单与数据设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div role="status" aria-label="正在加载工单与数据设置">
          <span className="sr-only">正在加载…</span>
          <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} showAsideBadge />
        </div>
      ) : (
        <div className="space-y-6">
          <form onSubmit={handleSave} noValidate>
            <div className="adm-split-stack">
              {/* 1. 客户工单流转策略 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">客户工单流转策略</h2>
                    <StatusBadge tone={ticketsEnabled ? "ok" : "warn"} label={ticketsEnabled ? "开放受理" : "已暂停"} />
                  </div>
                  <p className="adm-split-desc">
                    控制工单受理开关、提交频率限流、默认优先级、超时未回复提醒与自动关单规则。
                  </p>
                </div>
                <div className="adm-split-body">
                  <label className="adm-toggle-row cursor-pointer">
                    <div>
                      <div className="text-sm font-medium text-[var(--fg)]">开放客户自助提交工单</div>
                      <div className="text-xs text-[var(--muted)]">关闭后前台将隐藏新建入口并暂停接收新工单，存量工单仍可跟进。</div>
                    </div>
                    <input type="checkbox" disabled={!canEdit} checked={ticketsEnabled} onChange={(e) => setTicketsEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                  </label>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="提交限流（次 / 10分钟）" help="范围 1–200。">
                      {(props) => <TextInput {...props} type="number" min="1" max="200" disabled={!canEdit} value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} />}
                    </Field>
                    <Field label="默认优先级">
                      {(props) => (
                        <Select {...props} disabled={!canEdit} value={defaultPriority} onChange={(e) => setDefaultPriority(e.target.value as typeof defaultPriority)}>
                          <option value="low">低</option>
                          <option value="normal">普通</option>
                          <option value="high">高</option>
                          <option value="urgent">紧急</option>
                        </Select>
                      )}
                    </Field>
                  </div>

                  <div className="space-y-3 border-t border-[var(--line)] pt-4">
                    <div className="divide-y divide-[var(--line)]">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">启用超时未回复自动关闭</div>
                          <div className="text-xs text-[var(--muted)]">客服公开回复或标记已解决后，若客户在指定天数内未回复，系统自动关闭该工单。</div>
                        </div>
                        <input type="checkbox" disabled={!canEdit} checked={autoCloseEnabled} onChange={(e) => setAutoCloseEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                      </label>

                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">启用客户未回复提醒邮件</div>
                          <div className="text-xs text-[var(--muted)]">在等待客户回复期间单次发送提醒邮件；与自动关单同时开启时，触发时长须小于自动关单时长。</div>
                        </div>
                        <input type="checkbox" disabled={!canEdit} checked={reminderEnabled} onChange={(e) => setReminderEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                      </label>
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="超时未回复自动关闭（天，1–90）" help="默认 7 天；关闭上方开关时仍可修正留存值，但不会自动执行。">
                        {(props) => <TextInput {...props} type="number" min="1" max="90" step="1" disabled={!canEdit} value={autoCloseDays} onChange={(e) => setAutoCloseDays(e.target.value)} />}
                      </Field>
                      <Field label="未回复提醒触发时长（小时，1–720）" help="默认 48 小时；同时开启时须小于自动关闭天数 × 24。">
                        {(props) => <TextInput {...props} type="number" min="1" max="720" step="1" disabled={!canEdit} value={reminderHours} onChange={(e) => setReminderHours(e.target.value)} />}
                      </Field>
                    </div>
                  </div>

                  {staffOptions.length > 0 ? (
                    <Field label="默认分派员工" optional help="留空表示进入公共待认领队列。">
                      {(props) => (
                        <Select {...props} disabled={!canEdit} value={defaultStaffId} onChange={(e) => setDefaultStaffId(e.target.value)}>
                          <option value="">不自动分派（进入待认领队列）</option>
                          {staffOptions.map((item) => (
                            <option key={item.id} value={item.id}>
                              {(item.label || item.display_name || item.email || item.id)} · {formatStaffRole(item.facts?.role ?? item.role)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  ) : (
                    <Field label="默认分派员工 UUID" optional help="留空表示进入公共待认领队列。">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={defaultStaffId} onChange={(e) => setDefaultStaffId(e.target.value)} placeholder="留空或填写有效员工 UUID" />
                      )}
                    </Field>
                  )}
                </div>
              </section>

              {/* 2. 工单邮件通知开关 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">工单邮件通知开关</h2>
                  <p className="adm-split-desc">
                    按工单生命周期事件独立控制是否向客户发送通知邮件。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="divide-y divide-[var(--line)]">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">新建工单通知</div>
                        <div className="text-xs text-[var(--muted)]">回执客户已收到诉求。</div>
                      </div>
                      <input type="checkbox" disabled={!canEdit} checked={notifyCreated} onChange={(e) => setNotifyCreated(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                    </label>
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">客服回复通知</div>
                        <div className="text-xs text-[var(--muted)]">公开回复时发送提醒。</div>
                      </div>
                      <input type="checkbox" disabled={!canEdit} checked={notifyReplied} onChange={(e) => setNotifyReplied(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                    </label>
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">解决办结通知</div>
                        <div className="text-xs text-[var(--muted)]">工单结单后邮件告知。</div>
                      </div>
                      <input type="checkbox" disabled={!canEdit} checked={notifyResolved} onChange={(e) => setNotifyResolved(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                    </label>
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">自动关闭通知</div>
                        <div className="text-xs text-[var(--muted)]">工单因超时未回复自动关闭时邮件告知客户。</div>
                      </div>
                      <input type="checkbox" disabled={!canEdit} checked={notifyAutoClosed} onChange={(e) => setNotifyAutoClosed(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                    </label>
                  </div>
                </div>
              </section>

              {/* 3. 数据生命周期与合规留存 */}
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">数据生命周期与合规留存</h2>
                  <p className="adm-split-desc">
                    设定回收站、访问统计明细与安全审计日志的自动清理保留天数。
                  </p>
                </div>
                <div className="adm-split-body">
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="回收站留存天数" help="范围 7–365 天，到期永久清理。">
                      {(props) => <TextInput {...props} type="number" min="7" max="365" disabled={!canEdit} value={trashDays} onChange={(e) => setTrashDays(e.target.value)} />}
                    </Field>
                    <Field label="访问统计留存天数" help="范围 30–3650 天（默认 1 年）。">
                      {(props) => <TextInput {...props} type="number" min="30" max="3650" disabled={!canEdit} value={analyticsDays} onChange={(e) => setAnalyticsDays(e.target.value)} />}
                    </Field>
                    <Field label="安全审计留存天数" help="范围 90–3650 天（默认 3 年）。">
                      {(props) => <TextInput {...props} type="number" min="90" max="3650" disabled={!canEdit} value={auditDays} onChange={(e) => setAuditDays(e.target.value)} />}
                    </Field>
                  </div>
                </div>
              </section>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存工单与数据设置
                </Button>
              ) : null}
            </div>
          </form>

          <div className="adm-section-divider">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">生命周期策略摘要</h2>
                  <p className="adm-split-desc">
                    汇总当前生效的工单流转阈值、邮件通知开关与合规留存天数。
                  </p>
                  <div className="flex flex-col gap-2 pt-2">
                    <Link to="/tickets" className="inline-flex text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                      前往工单流转队列
                    </Link>
                    <Link to="/settings/mail-templates" className="inline-flex text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                      前往邮件模板中心（49 套）
                    </Link>
                  </div>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">限流阈值</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{rateLimit || "15"} 次 / 10 分钟</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">未回复提醒</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{reminderEnabled ? `${reminderHours || "48"} 小时后` : "已关闭"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">自动关单</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{autoCloseEnabled ? `${autoCloseDays || "7"} 天` : "已关闭"}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">通知已开启</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">
                        {[notifyCreated, notifyReplied, notifyResolved, notifyAutoClosed].filter(Boolean).length} / 4 项
                      </dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">回收站保留</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{trashDays || "30"} 天</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">访问统计保留</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{analyticsDays || "365"} 天</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="text-[var(--muted)]">审计日志保留</dt>
                      <dd className="lk-tabular font-medium text-[var(--fg)]">{auditDays || "1095"} 天</dd>
                    </div>
                  </dl>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}
