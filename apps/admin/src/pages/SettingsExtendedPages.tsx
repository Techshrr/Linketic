import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Icon,
  PasswordInput,
  Select,
  Skeleton,
  StatusBadge,
  TextArea,
  TextInput,
} from "@linketic/ui";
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
  return (items ?? []).join("\n");
}

function resolveOgPreviewUrl(raw: string, siteOrigin: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    const base = siteOrigin.trim().replace(/\/+$/, "");
    if (base && (base.startsWith("https://") || base.startsWith("http://"))) {
      return `${base}${trimmed}`;
    }
    return trimmed;
  }
  return null;
}

/* ============================================================================
 * 1. SEO 与推广设置（/settings/seo · 实时 SERP 与 OG 卡片预览）
 * ============================================================================ */
interface SEOPageOverride {
  path: string;
  title: string;
  keywords: string;
  description: string;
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
  allow_indexing: boolean;
  allow_ai_crawlers: boolean;
  google_site_verification: string;
  bing_site_verification: string;
  baidu_site_verification: string;
  llms_summary: string;
  page_overrides: SEOPageOverride[];
  version: number;
  updated_at?: string;
}

const PRESET_SEO_PATHS: Array<{ path: string; label: string }> = [
  { path: "/", label: "首页 /" },
  { path: "/product", label: "产品 /product" },
  { path: "/pricing", label: "定价 /pricing" },
  { path: "/help", label: "帮助 /help" },
  { path: "/security", label: "安全 /security" },
];

export function SeoSettingsPage() {
  const { staff, role } = useStaffAuth();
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
  const [allowIndexing, setAllowIndexing] = useState(true);
  const [allowAiCrawlers, setAllowAiCrawlers] = useState(true);
  const [googleVerify, setGoogleVerify] = useState("");
  const [bingVerify, setBingVerify] = useState("");
  const [baiduVerify, setBaiduVerify] = useState("");
  const [llmsSummary, setLlmsSummary] = useState("");
  const [overrides, setOverrides] = useState<SEOPageOverride[]>([]);
  const [serpEngine, setSerpEngine] = useState<"google" | "baidu">("google");
  const [previewImgFailed, setPreviewImgFailed] = useState(false);
  const [previewImgRetry, setPreviewImgRetry] = useState(0);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-seo"],
    queryFn: () => staffFetch<SEOSettingsData>("/api/v1/staff/settings/seo"),
    enabled: Boolean(staff),
  });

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
    setCanonicalOrigin(d.canonical_origin);
    setAllowIndexing(Boolean(d.allow_indexing));
    setAllowAiCrawlers(Boolean(d.allow_ai_crawlers));
    setGoogleVerify(d.google_site_verification);
    setBingVerify(d.bing_site_verification);
    setBaiduVerify(d.baidu_site_verification);
    setLlmsSummary(d.llms_summary);
    setOverrides(d.page_overrides ?? []);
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
  const safeOgImg = useMemo(
    () => resolveOgPreviewUrl(ogImageUrl, webSiteOrigin),
    [ogImageUrl, webSiteOrigin],
  );

  useEffect(() => {
    setPreviewImgFailed(false);
  }, [safeOgImg]);

  const previewHost = useMemo(() => {
    const raw = webSiteOrigin;
    if (!raw) return "www.linketic.com";
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw.replace(/^https?:\/\//, "").split("/")[0] || "www.linketic.com";
    }
  }, [webSiteOrigin]);

  const handleAddOverride = (presetPath = "") => {
    setOverrides((prev) => {
      if (presetPath && prev.some((row) => row.path === presetPath)) return prev;
      return [...prev, { path: presetPath, title: "", keywords: "", description: "" }];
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
          canonical_origin: canonicalOrigin.trim(),
          allow_indexing: allowIndexing,
          allow_ai_crawlers: allowAiCrawlers,
          google_site_verification: googleVerify.trim(),
          bing_site_verification: bingVerify.trim(),
          baidu_site_verification: baiduVerify.trim(),
          llms_summary: llmsSummary.trim(),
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
      await query.refetch();
      setFeedback({ tone: "ok", text: "SEO 与推广设置已保存，官网搜索元信息与分享卡片将立即同步生效。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存 SEO 设置失败。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const effectiveOgTitle = ogTitle.trim() || siteTitle.trim() || "Linketic";
  const effectiveOgDesc = ogDescription.trim() || metaDescription.trim() || "多租户链接与内容分发平台";
  const verifiedCount = [googleVerify, bingVerify, baiduVerify].filter((v) => v.trim() !== "").length;

  return (
    <SettingsLayout
      title="SEO 与推广"
      subtitle="全站搜索元数据、GEO / llms.txt 摘要、站长验证与单页覆盖规则"
    >
      {!canEdit ? (
        <Alert tone="info">当前角色仅具备只读查看权限；修改 SEO 与推广规则须使用超级管理员账号。</Alert>
      ) : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="adm-panel p-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title={query.error instanceof StaffApiError && query.error.status === 403 ? "当前角色无权查看 SEO 设置" : "加载失败"}
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div className="adm-split-7-5">
          <section className="adm-panel p-6"><Skeleton lines={8} height={36} radius={8} /></section>
          <section className="adm-panel p-6"><Skeleton lines={6} height={36} radius={8} /></section>
        </div>
      ) : (
        <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
          <section className="adm-panel divide-y divide-[var(--line)]">
            <div className="space-y-4 p-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">基础搜索元数据</h2>
                <span className="lk-tabular text-xs text-[var(--muted)]">标题 {titleLen} / 120 字</span>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="全站主标题（Title）" required help="建议中文 18–32 字，突出品牌与核心价值。">
                  {(props) => (
                    <TextInput {...props} disabled={!canEdit} value={siteTitle} onChange={(e) => setSiteTitle(e.target.value)} placeholder="Linketic · 一个链接，分享全部内容" />
                  )}
                </Field>
                <Field label="子页标题模板" help="使用 {title} 代表当前子页标题。">
                  {(props) => (
                    <TextInput {...props} disabled={!canEdit} value={titleTemplate} onChange={(e) => setTitleTemplate(e.target.value)} placeholder="{title} · Linketic" />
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
              <Field label="规范主域（Canonical Origin）" help="例如 https://www.linketic.com，不含末尾斜杠。">
                {(props) => (
                  <TextInput {...props} disabled={!canEdit} value={canonicalOrigin} onChange={(e) => setCanonicalOrigin(e.target.value)} placeholder="https://www.linketic.com" />
                )}
              </Field>
            </div>

            <div className="space-y-4 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">社交分享卡片（Open Graph / Twitter）</h2>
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
              <Field label="分享封面图 URL（1200×630 推荐）" help="支持 https:// 完整地址，或填 /og-card.png 自动拼接官网规范主域进行预览。">
                {(props) => (
                  <TextInput
                    {...props}
                    disabled={!canEdit}
                    value={ogImageUrl}
                    onChange={(e) => {
                      setOgImageUrl(e.target.value);
                      setPreviewImgFailed(false);
                    }}
                    placeholder="https://www.linketic.com/og-card.png"
                  />
                )}
              </Field>
            </div>

            <div className="space-y-4 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">收录策略与 GEO（生成式引擎优化）</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="adm-toggle-row cursor-pointer">
                  <div>
                    <div className="text-sm font-medium text-[var(--fg)]">允许搜索引擎收录</div>
                    <div className="text-xs text-[var(--muted)]">关闭后 robots 输出禁止索引指令，保护预发站点。</div>
                  </div>
                  <input type="checkbox" disabled={!canEdit} checked={allowIndexing} onChange={(e) => setAllowIndexing(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                </label>
                <label className="adm-toggle-row cursor-pointer">
                  <div>
                    <div className="text-sm font-medium text-[var(--fg)]">允许 AI 爬虫抓取（GEO）</div>
                    <div className="text-xs text-[var(--muted)]">控制 GPTBot、ClaudeBot 等大模型索引与引用权限。</div>
                  </div>
                  <input type="checkbox" disabled={!canEdit} checked={allowAiCrawlers} onChange={(e) => setAllowAiCrawlers(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
                </label>
              </div>
              <Field label="llms.txt 核心摘要" help="用于向大模型清晰介绍平台定位、简体中文特性与主要产品边界。">
                {(props) => (
                  <TextArea {...props} rows={3} disabled={!canEdit} value={llmsSummary} onChange={(e) => setLlmsSummary(e.target.value)} />
                )}
              </Field>
            </div>

            <div className="space-y-4 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">站长平台验证（Meta Content 值）</h2>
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--fg)]">单页 SEO 覆盖规则</h2>
                  <p className="mt-0.5 text-xs text-[var(--muted)]">为指定站内路径单独设定标题、关键词与描述。</p>
                </div>
                {canEdit ? (
                  <Button type="button" size="sm" variant="secondary" onClick={() => handleAddOverride("")}>
                    添加页面规则
                  </Button>
                ) : null}
              </div>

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
                <p className="rounded-[10px] border border-[var(--line)] bg-[var(--surface-subtle)] px-4 py-5 text-center text-xs text-[var(--muted)]">
                  暂未配置单页覆盖，全部页面将使用上方全站默认元数据。
                </p>
              ) : (
                <div className="space-y-3">
                  {overrides.map((row, idx) => (
                    <div key={`${idx}-${row.path}`} className="space-y-3 rounded-[10px] border border-[var(--line)] bg-[var(--surface)] p-4">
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

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存 SEO 与推广设置
                </Button>
              ) : null}
            </div>
          </section>

          {/* 右栏：SERP 实时预览 + OG 社交分享预览 + 索引摘要 */}
          <aside className="space-y-5 adm-detail-sticky">
            <section className="adm-panel space-y-4 p-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">搜索结果实时预览</h2>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant={serpEngine === "google" ? "primary" : "secondary"}
                    onClick={() => setSerpEngine("google")}
                  >
                    Google
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={serpEngine === "baidu" ? "primary" : "secondary"}
                    onClick={() => setSerpEngine("baidu")}
                  >
                    百度
                  </Button>
                </div>
              </div>
              <div className="adm-serp-card" data-engine={serpEngine}>
                <div className="adm-serp-url">
                  {serpEngine === "google"
                    ? `${canonicalOrigin.trim() || "https://www.linketic.com"} › 首页`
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

            <section className="adm-panel space-y-3 p-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">社交分享 OG 卡片预览</h2>
                <StatusBadge tone="neutral" label={twitterCard === "summary" ? "紧凑卡" : "大图卡"} />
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
                            <span className="max-w-xs leading-relaxed">
                              请确认官网已部署该图片、HTTPS 证书有效，且网关未输出阻止跨子域展示的响应头。
                            </span>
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
                          <span>建议配置 1200×630 分享封面图（如 /og-card.png）</span>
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

            <section className="adm-panel space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">收录与 GEO 状态摘要</h2>
              <dl className="divide-y divide-[var(--line)] text-xs">
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">搜索引擎收录</dt>
                  <dd><StatusBadge tone={allowIndexing ? "ok" : "warn"} label={allowIndexing ? "允许索引" : "禁止索引"} /></dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">AI 爬虫抓取</dt>
                  <dd><StatusBadge tone={allowAiCrawlers ? "ok" : "neutral"} label={allowAiCrawlers ? "已开放" : "已拦截"} /></dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">站长验证已配置</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{verifiedCount} / 3 平台</dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">单页覆盖规则</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{overrides.length} 条</dd>
                </div>
              </dl>
            </section>
          </aside>
        </form>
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
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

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
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        s3_endpoint: s3Endpoint.trim(),
        s3_public_endpoint: s3PublicEndpoint.trim(),
        s3_bucket: s3Bucket.trim(),
        s3_region: s3Region.trim(),
        s3_access_key_id: s3AccessKeyId.trim(),
        signed_url_ttl_seconds: Number(signedTtl) || 300,
        max_upload_mb: Number(maxUploadMb) || 500,
        blocked_extensions: parseListText(blockedExtText).map((ext) => ext.replace(/^\./, "").toLowerCase()),
        default_redirect_code: redirectCode,
        default_slug_length: Number(slugLength) || 6,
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
        text: "存储与分发配置已加密入库。S3 连接参数须重启 core-api / worker / edge-router 后生效；其余未接线分发开关仅存档保留。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存存储设置失败。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const blockedExtList = useMemo(() => parseListText(blockedExtText), [blockedExtText]);

  return (
    <SettingsLayout
      title="存储与分发"
      subtitle="对象存储（S3 / R2 / MinIO）、上传边界与短链分发默认策略"
    >
      {!canEdit ? <Alert tone="info">当前角色仅具备只读查看权限；修改存储与分发策略须超级管理员权限。</Alert> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="adm-panel p-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载存储与分发设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div className="adm-split-7-5">
          <section className="adm-panel p-6"><Skeleton lines={8} height={36} radius={8} /></section>
          <section className="adm-panel p-6"><Skeleton lines={5} height={28} radius={8} /></section>
        </div>
      ) : (
        <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
          <section className="adm-panel divide-y divide-[var(--line)]">
            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-[var(--fg)]">对象存储凭证（S3 / R2 / MinIO）</h2>
                  <StatusBadge tone="neutral" label="重启 core-api / worker / edge-router 后生效" />
                </div>
                <StatusBadge tone={data.has_s3_secret_access_key ? "ok" : "neutral"} label={data.has_s3_secret_access_key ? "已配密钥" : "使用环境变量"} />
              </div>
              <p className="text-xs text-[var(--muted)]">
                启动时按数据库优先、环境变量兜底读取；变更后必须重启 <code>core-api</code>、<code>worker</code> 与 <code>edge-router</code> 才会重建对象存储客户端。
              </p>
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">文件上传与签名安全边界</h2>
                <StatusBadge tone="warn" label="当前仅入库（未接入运行时拦截）" />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="签名下载 URL 有效期（秒）" help="范围 60–86400 秒，推荐 300 秒（当前仅入库保留，尚未接入热路径）。">
                  {(props) => <TextInput {...props} type="number" min="60" max="86400" disabled={!canEdit} value={signedTtl} onChange={(e) => setSignedTtl(e.target.value)} />}
                </Field>
                <Field label="单文件最大上传体积（MB）" help="范围 1–10240 MB（当前仅入库保留，实际限制由套餐与服务默认控制）。">
                  {(props) => <TextInput {...props} type="number" min="1" max="10240" disabled={!canEdit} value={maxUploadMb} onChange={(e) => setMaxUploadMb(e.target.value)} />}
                </Field>
              </div>
              <Field label={`禁止上传的扩展名（${blockedExtList.length} 项）`} help="每行一个或用逗号分隔，不区分大小写（无需加点号；当前仅入库保留）。">
                {(props) => (
                  <TextArea {...props} rows={3} disabled={!canEdit} value={blockedExtText} onChange={(e) => setBlockedExtText(e.target.value)} placeholder="exe&#10;bat&#10;cmd&#10;ps1" />
                )}
              </Field>
            </div>

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">短链分发默认策略</h2>
                <StatusBadge tone="warn" label="仅存档 / 未接入运行期" />
              </div>
              <p className="text-xs text-[var(--muted)]">
                以下默认参数及开关当前仅存档保留，不会在请求热路径动态覆盖服务端行为；智能路由与 Webhook 开关实际以环境变量 <code>ENABLE_SMART_ROUTING</code> / <code>ENABLE_WEBHOOKS</code>（需重启）为准。
              </p>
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
                  {(props) => <TextInput {...props} type="number" min="6" max="12" disabled={!canEdit} value={slugLength} onChange={(e) => setSlugLength(e.target.value)} />}
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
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

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存存储与分发设置
                </Button>
              ) : null}
            </div>
          </section>

          <aside className="space-y-5 adm-detail-sticky">
            <section className="adm-panel space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">当前分发策略摘要</h2>
              <dl className="divide-y divide-[var(--line)] text-xs">
                <div className="flex justify-between gap-3 py-2">
                  <dt className="shrink-0 text-[var(--muted)]">公网直传端点</dt>
                  <dd className="lk-mono break-all text-right font-medium text-[var(--fg)]">
                    {s3PublicEndpoint.trim() || "回退服务端端点"}
                  </dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">存储桶</dt>
                  <dd className="lk-mono font-medium text-[var(--fg)]">{s3Bucket || "—"}</dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">单文件上限</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{maxUploadMb || "500"} MB</dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">签名有效期</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{signedTtl || "300"} 秒</dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">默认跳转码</dt>
                  <dd className="lk-mono font-medium text-[var(--fg)]">HTTP {redirectCode}</dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">默认短码长度</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{slugLength || "6"} 位</dd>
                </div>
                <div className="flex justify-between gap-3 py-2">
                  <dt className="text-[var(--muted)]">禁止扩展名</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedExtList.length} 项</dd>
                </div>
              </dl>
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                切换为 301 跳转会导致访问者浏览器缓存目标地址，可能影响后续修改目标或停用链接的实时性，建议保持 302。
              </p>
            </section>
          </aside>
        </form>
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
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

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
        text: "域名与证书模式已保存，后续域名核验与解绑任务将按新策略热读取执行；标有「仅环境变量生效（需重启）」的主机与 CIDR 须通过环境变量变更并重启服务。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存域名设置失败。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const reservedCount = useMemo(() => parseListText(reservedRootsText).length, [reservedRootsText]);

  return (
    <SettingsLayout
      title="域名与证书"
      subtitle="自定义域 TLS 签发架构、共享分发域名与平台保留根域清单"
    >
      {!canEdit ? <Alert tone="info">当前角色仅具备只读查看权限；修改域名与 TLS 策略须超级管理员权限。</Alert> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="adm-panel p-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载域名与证书设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div className="adm-split-7-5">
          <section className="adm-panel p-6"><Skeleton lines={7} height={36} radius={8} /></section>
          <section className="adm-panel p-6"><Skeleton lines={5} height={28} radius={8} /></section>
        </div>
      ) : (
        <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
          <section className="adm-panel divide-y divide-[var(--line)]">
            <div className="p-6">
              <fieldset className="m-0 border-0 p-0">
                <legend className="mb-2 block w-full text-sm font-semibold text-[var(--fg)]">
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>自定义域证书签发模式</span>
                    <StatusBadge tone="ok" label="Worker 逐任务热读取" />
                  </span>
                </legend>
                <p className="mb-3 text-xs text-[var(--muted)]">
                  受环境总开关 <code>ALLOW_EXTERNAL_PUBLISH</code> 锁控；关闭时 Cloudflare 模式的核验与解绑均禁止向外部发起写请求。
                </p>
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">共享分发主机与接入目标</h2>
                <StatusBadge tone="warn" label="仅环境变量生效（需重启）" />
              </div>
              <p className="text-xs text-[var(--muted)]">
                以下字段为只读展示，实际仅读取启动环境变量（<code>SHORT_HOST</code>、<code>FILE_HOST</code>、<code>SAAS_TARGET</code>），修改后须重启 <code>core-api</code> / <code>worker</code> / <code>edge-router</code> 生效。
              </p>
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="默认短链主机" help="仅环境变量 SHORT_HOST 生效（需重启）">
                  {(props) => <TextInput {...props} readOnly aria-readonly="true" value={shortHost} placeholder="go.linketic.com" />}
                </Field>
                <Field label="默认文件主机" help="仅环境变量 FILE_HOST 生效（需重启）">
                  {(props) => <TextInput {...props} readOnly aria-readonly="true" value={fileHost} placeholder="dl.linketic.com" />}
                </Field>
                <Field label="SaaS CNAME 目标" help="仅环境变量 SAAS_TARGET 生效（需重启）">
                  {(props) => <TextInput {...props} readOnly aria-readonly="true" value={saasTarget} placeholder="edge.linketic.com" />}
                </Field>
              </div>
            </div>

            {domainMode === "cloudflare" ? (
              <div className="space-y-4 p-6">
                <h2 className="text-sm font-semibold text-[var(--fg)]">Cloudflare for SaaS 参数</h2>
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
            ) : null}

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">安全边界与保留根域</h2>
                <StatusBadge tone="warn" label="CIDR 仅环境变量生效（需重启）" />
              </div>
              <Field label="Caddy Ask 允许来源 CIDR" help="仅环境变量 CADDY_ASK_ALLOWED_CIDRS 生效（需重启 core-api）。逗号分隔的网段白名单（如 127.0.0.1/32,10.0.0.0/8）。">
                {(props) => <TextInput {...props} readOnly aria-readonly="true" value={caddyCidrs} placeholder="127.0.0.1/32" />}
              </Field>
              <Field label={`平台保留根域清单（${reservedCount} 项）`} help="每行一个或用逗号分隔（当前仅存档/未接入运行期，实际保留域由启动时环境变量派生）。">
                {(props) => <TextArea {...props} rows={3} disabled={!canEdit} value={reservedRootsText} onChange={(e) => setReservedRootsText(e.target.value)} placeholder="linketic.com&#10;example.com" />}
              </Field>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存域名与证书设置
                </Button>
              ) : null}
            </div>
          </section>

          <aside className="space-y-5 adm-detail-sticky">
            <section className="adm-panel space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">TLS 架构与核验说明</h2>
              <dl className="divide-y divide-[var(--line)] text-xs">
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">当前模式</dt>
                  <dd><StatusBadge tone={domainMode === "fixture" ? "warn" : "ok"} label={domainMode === "caddy" ? "Caddy On-Demand" : domainMode === "cloudflare" ? "Cloudflare SaaS" : "本地模拟"} /></dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">短链共享域</dt>
                  <dd className="lk-mono font-medium text-[var(--fg)]">{shortHost || "—"}</dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">文件共享域</dt>
                  <dd className="lk-mono font-medium text-[var(--fg)]">{fileHost || "—"}</dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">CF Token</dt>
                  <dd className="text-[var(--fg)]">{data.has_cloudflare_api_token ? "已加密配置" : "未配置"}</dd>
                </div>
              </dl>
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                平台禁止租户抢注系统主域与保留根域；所有 TLS 签发前均由后端内部校验域名归属与有效状态。如需新增更多供全体客户使用的平台共享短链、文件或个人主页域名，可前往域名管理页直接添加并自动同步至服务状态页。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Link to="/domains" className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                  管理 / 添加平台共享域名
                </Link>
              </div>
            </section>
          </aside>
        </form>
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
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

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
        text: "安全与风控设置已加密落库。扫描引擎模式与密钥将在 Worker 新任务中热读取生效；TRUSTED_PROXY_CIDRS 仅环境变量生效（需重启）。",
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存安全风控设置失败。" });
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
      subtitle="恶意网址扫描、文件查毒、自动复审开关与黑名单拦截策略"
    >
      {!canEdit ? <Alert tone="info">当前角色仅具备只读查看权限；修改安全与风控策略须超级管理员权限。</Alert> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="adm-panel p-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载安全与风控设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div className="adm-split-7-5">
          <section className="adm-panel p-6"><Skeleton lines={8} height={36} radius={8} /></section>
          <section className="adm-panel p-6"><Skeleton lines={5} height={28} radius={8} /></section>
        </div>
      ) : (
        <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
          <section className="adm-panel divide-y divide-[var(--line)]">
            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">恶意网址威胁检测（Web Risk）</h2>
                <StatusBadge tone="ok" label="Worker 逐任务热读取" />
              </div>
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">文件病毒扫描引擎</h2>
                <StatusBadge tone="ok" label="Worker 逐任务热读取" />
              </div>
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">自动风控复审触发</h2>
                <StatusBadge tone="warn" label="当前仅入库（未接入热路径）" />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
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

            <div className="space-y-4 p-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">拦截清单与网络边界</h2>
                <StatusBadge tone="warn" label="CIDR 仅环境变量生效（需重启）" />
              </div>
              <p className="text-xs text-[var(--muted)]">
                <code>TRUSTED_PROXY_CIDRS</code> 仅环境变量生效（需重启 <code>core-api</code> / <code>edge-router</code>）；下方黑名单与保留别名列表当前仅入库保留，尚未接入请求热路径拦截。
              </p>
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
              <Field label="受信任反向代理 CIDR" help="仅环境变量 TRUSTED_PROXY_CIDRS 生效（需重启 core-api / edge-router）。逗号分隔，仅来自受信任反代的 X-Forwarded-For 头才会被采信。">
                {(props) => <TextInput {...props} readOnly aria-readonly="true" value={trustedProxyCidrs} placeholder="127.0.0.1/32,10.0.0.0/8" />}
              </Field>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存安全与风控设置
                </Button>
              ) : null}
            </div>
          </section>

          <aside className="space-y-5 adm-detail-sticky">
            <section className="adm-panel space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">风控策略摘要</h2>
              <dl className="divide-y divide-[var(--line)] text-xs">
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">网址威胁扫描</dt>
                  <dd><StatusBadge tone={threatMode === "disabled" ? "warn" : "ok"} label={threatMode === "webrisk" ? "Web Risk" : threatMode === "fixture" ? "模拟模式" : "已停用"} /></dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-[var(--muted)]">文件病毒扫描</dt>
                  <dd><StatusBadge tone={filescanMode === "disabled" ? "warn" : "ok"} label={filescanMode === "clamav" ? "ClamAV" : filescanMode === "http" ? "HTTP 网关" : filescanMode === "fixture" ? "模拟模式" : "已停用"} /></dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">域名黑名单</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedDomainsCount} 条</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">敏感词库</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedKeywordsCount} 条</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">保留别名</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{reservedSlugsCount} 条</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">封禁来源 IP</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{blockedIpsCount} 条</dd>
                </div>
              </dl>
              <Link to="/reports" className="inline-flex text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                前往举报与审核队列 →
              </Link>
            </section>
          </aside>
        </form>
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
  tickets_auto_close_days: number;
  tickets_notify_created: boolean;
  tickets_notify_replied: boolean;
  tickets_notify_resolved: boolean;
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
}

export function OperationsSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [ticketsEnabled, setTicketsEnabled] = useState(true);
  const [rateLimit, setRateLimit] = useState("15");
  const [defaultPriority, setDefaultPriority] = useState<"low" | "normal" | "high" | "urgent">("normal");
  const [defaultStaffId, setDefaultStaffId] = useState("");
  const [autoCloseDays, setAutoCloseDays] = useState("7");
  const [notifyCreated, setNotifyCreated] = useState(true);
  const [notifyReplied, setNotifyReplied] = useState(true);
  const [notifyResolved, setNotifyResolved] = useState(true);
  const [trashDays, setTrashDays] = useState("30");
  const [analyticsDays, setAnalyticsDays] = useState("365");
  const [auditDays, setAuditDays] = useState("1095");

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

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
    setAutoCloseDays(String(d.tickets_auto_close_days || 7));
    setNotifyCreated(Boolean(d.tickets_notify_created));
    setNotifyReplied(Boolean(d.tickets_notify_replied));
    setNotifyResolved(Boolean(d.tickets_notify_resolved));
    setTrashDays(String(d.trash_retention_days || 30));
    setAnalyticsDays(String(d.analytics_retention_days || 365));
    setAuditDays(String(d.audit_retention_days || 1095));
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch<OperationsSettingsData>("/api/v1/staff/settings/operations", {
        method: "PUT",
        body: JSON.stringify({
          tickets_enabled: ticketsEnabled,
          tickets_rate_limit_per_10m: Number(rateLimit) || 15,
          tickets_default_priority: defaultPriority,
          tickets_default_staff_id: defaultStaffId.trim(),
          tickets_auto_close_days: Number(autoCloseDays) || 7,
          tickets_notify_created: notifyCreated,
          tickets_notify_replied: notifyReplied,
          tickets_notify_resolved: notifyResolved,
          trash_retention_days: Number(trashDays) || 30,
          analytics_retention_days: Number(analyticsDays) || 365,
          audit_retention_days: Number(auditDays) || 1095,
        }),
      });
      await query.refetch();
      setFeedback({ tone: "ok", text: "工单与数据留存策略已保存并实时生效。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const staffOptions = (staffOptionsQuery.data?.items ?? []).filter((s) => s.state !== "disabled");

  return (
    <SettingsLayout
      title="工单与数据"
      subtitle="客户工单入口、限流通知策略与核心数据生命周期留存"
    >
      {!canEdit ? <Alert tone="info">当前角色仅具备只读查看权限；修改工单与数据留存策略须超级管理员权限。</Alert> : null}
      <RuntimeMetaBanner meta={(query.data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
      {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

      {query.isError ? (
        <div className="adm-panel p-8">
          <EmptyState
            kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
            title="无法加载工单与数据设置"
            description={query.error instanceof Error ? query.error.message : "请重试。"}
          />
        </div>
      ) : query.isLoading || !data ? (
        <div className="adm-split-7-5">
          <section className="adm-panel p-6"><Skeleton lines={7} height={36} radius={8} /></section>
          <section className="adm-panel p-6"><Skeleton lines={5} height={28} radius={8} /></section>
        </div>
      ) : (
        <form className="adm-split-7-5" onSubmit={handleSave} noValidate>
          <section className="adm-panel divide-y divide-[var(--line)]">
            <div className="space-y-4 p-6">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg)]">客户工单流转策略</h2>
                <StatusBadge tone={ticketsEnabled ? "ok" : "warn"} label={ticketsEnabled ? "开放受理" : "已暂停"} />
              </div>
              <label className="adm-toggle-row cursor-pointer">
                <div>
                  <div className="text-sm font-medium text-[var(--fg)]">开放客户自助提交工单</div>
                  <div className="text-xs text-[var(--muted)]">关闭后前台将隐藏新建入口并暂停接收新工单，存量工单仍可跟进。</div>
                </div>
                <input type="checkbox" disabled={!canEdit} checked={ticketsEnabled} onChange={(e) => setTicketsEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]" />
              </label>

              <div className="grid gap-4 sm:grid-cols-3">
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
                <Field label="已解决后自动关闭（天）" help="范围 1–90 天。">
                  {(props) => <TextInput {...props} type="number" min="1" max="90" disabled={!canEdit} value={autoCloseDays} onChange={(e) => setAutoCloseDays(e.target.value)} />}
                </Field>
              </div>

              {staffOptions.length > 0 ? (
                <Field label="默认分派员工" optional help="留空表示进入公共待认领队列。">
                  {(props) => (
                    <Select {...props} disabled={!canEdit} value={defaultStaffId} onChange={(e) => setDefaultStaffId(e.target.value)}>
                      <option value="">不自动分派（进入待认领队列）</option>
                      {staffOptions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {(item.label || item.display_name || item.email || item.id)} · {formatStaffRole(item.role)}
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

            <div className="space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">工单邮件通知开关</h2>
              <div className="grid gap-3 sm:grid-cols-3">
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
              </div>
            </div>

            <div className="space-y-4 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">数据生命周期与合规留存</h2>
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

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                  保存工单与数据设置
                </Button>
              ) : null}
            </div>
          </section>

          <aside className="space-y-5 adm-detail-sticky">
            <section className="adm-panel space-y-3 p-6">
              <h2 className="text-sm font-semibold text-[var(--fg)]">生命周期策略摘要</h2>
              <dl className="divide-y divide-[var(--line)] text-xs">
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">限流阈值</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{rateLimit || "15"} 次 / 10 分钟</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">工单自动关单</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{autoCloseDays || "7"} 天</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">通知已开启</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">
                    {[notifyCreated, notifyReplied, notifyResolved].filter(Boolean).length} / 3 项
                  </dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">回收站保留</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{trashDays || "30"} 天</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">访问统计保留</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{analyticsDays || "365"} 天</dd>
                </div>
                <div className="flex justify-between py-2">
                  <dt className="text-[var(--muted)]">审计日志保留</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">{auditDays || "1095"} 天</dd>
                </div>
              </dl>
              <Link to="/tickets" className="inline-flex text-xs font-medium text-[var(--brand)] no-underline hover:underline">
                前往工单流转队列 →
              </Link>
            </section>
          </aside>
        </form>
      )}
    </SettingsLayout>
  );
}
