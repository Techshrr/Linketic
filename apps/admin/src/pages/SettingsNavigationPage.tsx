import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ChevronDown,
  ChevronUp,
  ConfirmDialog,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  FormSkeleton,
  Icon,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  toast,
  useFeedback,
} from "@linketic/ui";
import {
  BrandAssetSlotUploader,
  useStaffBrandAssets,
  type BrandAssetMetaItem,
} from "../components/BrandAssetUploader";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface NavLinkItem {
  label: string;
  href: string;
  new_tab?: boolean;
  visible: boolean;
}

export interface FooterColumn {
  title: string;
  links: NavLinkItem[];
}

export type FooterQrSlot = "footer_qr_1" | "footer_qr_2";

export interface FooterQrCodeItem {
  slot: FooterQrSlot;
  title: string;
  subtitle?: string;
}

export interface SiteNavigationSettings {
  site_mode: "live" | "preview";
  pricing_badge_text: string;
  header_nav: {
    show_products_menu: boolean;
    links: NavLinkItem[];
    login_label: string;
    register_label: string;
  };
  footer: {
    tagline: string;
    show_status_badge: boolean;
    status_badge_label: string;
    env_note: string;
    copyright_text: string;
    icp_link: string;
    public_security_url: string;
    telecom_license_url?: string;
    columns: FooterColumn[];
    legal_links: NavLinkItem[];
    qr_codes: FooterQrCodeItem[];
  };
  icp_number?: string;
  public_security_beian?: string;
  telecom_license?: string;
  version?: number;
  updated_at?: string;
}

const FOOTER_QR_SLOTS: FooterQrSlot[] = ["footer_qr_1", "footer_qr_2"];

function normalizeQrCodes(raw?: FooterQrCodeItem[]): FooterQrCodeItem[] {
  const bySlot = new Map<FooterQrSlot, FooterQrCodeItem>();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item && (item.slot === "footer_qr_1" || item.slot === "footer_qr_2")) {
      bySlot.set(item.slot, {
        slot: item.slot,
        title: (item.title ?? "").slice(0, 24),
        subtitle: (item.subtitle ?? "").slice(0, 40),
      });
    }
  }
  return FOOTER_QR_SLOTS.map(
    (slot) => bySlot.get(slot) ?? { slot, title: "", subtitle: "" },
  );
}

const DEFAULT_DRAFT: SiteNavigationSettings = {
  site_mode: "live",
  pricing_badge_text: "",
  header_nav: {
    show_products_menu: true,
    links: [],
    login_label: "登录",
    register_label: "免费开始",
  },
  footer: {
    tagline: "",
    show_status_badge: true,
    status_badge_label: "服务正常运行",
    env_note: "",
    copyright_text: "",
    icp_link: "",
    public_security_url: "",
    telecom_license_url: "",
    columns: [],
    legal_links: [],
    qr_codes: normalizeQrCodes(),
  },
  icp_number: "",
  public_security_beian: "",
  telecom_license: "",
  version: 1,
};

function normalizeDraft(raw: SiteNavigationSettings): SiteNavigationSettings {
  return {
    site_mode: raw.site_mode === "preview" ? "preview" : "live",
    pricing_badge_text: raw.pricing_badge_text ?? "",
    header_nav: {
      show_products_menu: raw.header_nav?.show_products_menu ?? true,
      links: Array.isArray(raw.header_nav?.links)
        ? raw.header_nav.links.map((item) => ({
            label: item.label ?? "",
            href: item.href ?? "",
            new_tab: Boolean(item.new_tab),
            visible: item.visible ?? true,
          }))
        : [],
      login_label: raw.header_nav?.login_label ?? "登录",
      register_label: raw.header_nav?.register_label ?? "免费开始",
    },
    footer: {
      tagline: raw.footer?.tagline ?? "",
      show_status_badge: raw.footer?.show_status_badge ?? true,
      status_badge_label: raw.footer?.status_badge_label ?? "服务正常运行",
      env_note: raw.footer?.env_note ?? "",
      copyright_text: raw.footer?.copyright_text ?? "",
      icp_link: raw.footer?.icp_link ?? "",
      public_security_url: raw.footer?.public_security_url ?? "",
      telecom_license_url: raw.footer?.telecom_license_url ?? "",
      columns: Array.isArray(raw.footer?.columns)
        ? raw.footer.columns.map((col) => ({
            title: col.title ?? "",
            links: Array.isArray(col.links)
              ? col.links.map((item) => ({
                  label: item.label ?? "",
                  href: item.href ?? "",
                  new_tab: Boolean(item.new_tab),
                  visible: item.visible ?? true,
                }))
              : [],
          }))
        : [],
      legal_links: Array.isArray(raw.footer?.legal_links)
        ? raw.footer.legal_links.map((item) => ({
            label: item.label ?? "",
            href: item.href ?? "",
            new_tab: Boolean(item.new_tab),
            visible: item.visible ?? true,
          }))
        : [],
      qr_codes: normalizeQrCodes(raw.footer?.qr_codes),
    },
    icp_number: raw.icp_number ?? "",
    public_security_beian: raw.public_security_beian ?? "",
    telecom_license: raw.telecom_license ?? "",
    version: raw.version ?? 1,
    updated_at: raw.updated_at,
  };
}

function formatUpdatedAt(iso: string | undefined): string {
  if (!iso) return "尚未自定义保存（当前使用内置默认配置）";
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

function moveItem<T>(list: T[], index: number, delta: -1 | 1): T[] {
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= list.length) return list;
  const copy = [...list];
  const current = copy[index];
  const target = copy[nextIndex];
  if (current === undefined || target === undefined) return list;
  copy[index] = target;
  copy[nextIndex] = current;
  return copy;
}

interface LinkListEditorProps {
  items: NavLinkItem[];
  canEdit: boolean;
  addLabel: string;
  emptyHint: string;
  idPrefix: string;
  onChange: (next: NavLinkItem[]) => void;
}

function LinkListEditor({
  items,
  canEdit,
  addLabel,
  emptyHint,
  idPrefix,
  onChange,
}: LinkListEditorProps) {
  const updateItem = (idx: number, patch: Partial<NavLinkItem>) => {
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  };

  const removeItem = (idx: number) => {
    onChange(items.filter((_, i) => i !== idx));
  };

  const addItem = () => {
    onChange([...items, { label: "", href: "/", new_tab: false, visible: true }]);
  };

  return (
    <div className="space-y-2">
      {items.length === 0 ? (
        <p className="border-y border-dashed border-[var(--line)] py-3.5 text-center text-xs text-[var(--muted)]">
          {emptyHint}
        </p>
      ) : (
        <div className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
          {items.map((item, idx) => (
            <div
              key={`${idPrefix}-${idx}`}
              className="grid gap-2 py-2.5 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.25fr)_auto] sm:items-center"
            >
              <TextInput
                aria-label={`显示文字 #${idx + 1}`}
                disabled={!canEdit}
                value={item.label}
                placeholder="显示文字，如 定价"
                className="adm-compact-input"
                onChange={(e) => updateItem(idx, { label: e.target.value })}
              />
              <TextInput
                aria-label={`跳转地址 #${idx + 1}`}
                disabled={!canEdit}
                value={item.href}
                placeholder="/pricing 或 https://..."
                className="adm-compact-input"
                onChange={(e) => updateItem(idx, { href: e.target.value })}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
                <div className="flex items-center gap-3 text-xs text-[var(--muted)]">
                  <label className="flex cursor-pointer items-center gap-1 whitespace-nowrap">
                    <input
                      type="checkbox"
                      disabled={!canEdit}
                      checked={item.visible}
                      onChange={(e) => updateItem(idx, { visible: e.target.checked })}
                      className="h-3.5 w-3.5 accent-[var(--brand)]"
                    />
                    <span>显示</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1 whitespace-nowrap">
                    <input
                      type="checkbox"
                      disabled={!canEdit}
                      checked={Boolean(item.new_tab)}
                      onChange={(e) => updateItem(idx, { new_tab: e.target.checked })}
                      className="h-3.5 w-3.5 accent-[var(--brand)]"
                    />
                    <span>新窗</span>
                  </label>
                </div>
                {canEdit ? (
                  <div className="flex items-center gap-0.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={idx === 0}
                      aria-label={`上移第 ${idx + 1} 项`}
                      onClick={() => onChange(moveItem(items, idx, -1))}
                    >
                      <ChevronUp size={14} aria-hidden="true" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={idx === items.length - 1}
                      aria-label={`下移第 ${idx + 1} 项`}
                      onClick={() => onChange(moveItem(items, idx, 1))}
                    >
                      <ChevronDown size={14} aria-hidden="true" />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`删除第 ${idx + 1} 项`}
                      onClick={() => removeItem(idx)}
                    >
                      <Icon name="trash" size="inline" />
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
      {canEdit ? (
        <Button size="sm" variant="secondary" onClick={addItem}>
          <Icon name="create" size="inline" />
          <span>{addLabel}</span>
        </Button>
      ) : null}
    </div>
  );
}

export function SettingsNavigationPage() {
  const { staff, role } = useStaffAuth();
  const queryClient = useQueryClient();
  const canEdit = role === "super_admin";

  const [draft, setDraft] = useState<SiteNavigationSettings>(DEFAULT_DRAFT);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-navigation"],
    queryFn: () => staffFetch<SiteNavigationSettings>("/api/v1/staff/settings/navigation"),
    enabled: Boolean(staff),
  });
  const brandAssetsQuery = useStaffBrandAssets();

  useEffect(() => {
    if (!query.data) return;
    setDraft(normalizeDraft(query.data));
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      const payload = {
        site_mode: draft.site_mode,
        pricing_badge_text: draft.pricing_badge_text.trim(),
        header_nav: {
          show_products_menu: draft.header_nav.show_products_menu,
          links: draft.header_nav.links.map((item) => ({
            label: item.label.trim(),
            href: item.href.trim(),
            new_tab: Boolean(item.new_tab),
            visible: Boolean(item.visible),
          })),
          login_label: draft.header_nav.login_label.trim(),
          register_label: draft.header_nav.register_label.trim(),
        },
        footer: {
          tagline: draft.footer.tagline.trim(),
          show_status_badge: draft.footer.show_status_badge,
          status_badge_label: draft.footer.status_badge_label.trim(),
          env_note: draft.footer.env_note.trim(),
          copyright_text: draft.footer.copyright_text.trim(),
          icp_link: draft.footer.icp_link.trim(),
          public_security_url: draft.footer.public_security_url.trim(),
          telecom_license_url: (draft.footer.telecom_license_url ?? "").trim(),
          columns: draft.footer.columns.map((col) => ({
            title: col.title.trim(),
            links: col.links.map((item) => ({
              label: item.label.trim(),
              href: item.href.trim(),
              new_tab: Boolean(item.new_tab),
              visible: Boolean(item.visible),
            })),
          })),
          legal_links: draft.footer.legal_links.map((item) => ({
            label: item.label.trim(),
            href: item.href.trim(),
            new_tab: Boolean(item.new_tab),
            visible: Boolean(item.visible),
          })),
          qr_codes: draft.footer.qr_codes
            .map((item) => ({
              slot: item.slot,
              title: item.title.trim(),
              subtitle: (item.subtitle ?? "").trim(),
            }))
            .filter((item) => item.title !== "" || item.subtitle !== ""),
        },
      };
      const updated = await staffFetch<SiteNavigationSettings>("/api/v1/staff/settings/navigation", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setDraft(normalizeDraft(updated));
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "settings-navigation"] });
      toast.show({
        tone: "ok",
        title: "导航与页脚配置已保存",
        message: "官网页眉、页脚与运营模式标识已同步更新。",
      });
      setFeedback({ tone: "ok", text: "导航与页脚配置已保存，官网公开配置已即时更新。" });
    } catch (err) {
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "保存失败，请稍后重试。",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!canEdit) return;
    setResetting(true);
    setFeedback(null);
    try {
      const resetData = await staffFetch<SiteNavigationSettings>("/api/v1/staff/settings/navigation/reset", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setDraft(normalizeDraft(resetData));
      setResetOpen(false);
      await query.refetch();
      toast.show({
        tone: "ok",
        title: "已恢复默认导航与页脚配置",
        message: "所有链接、分组与提示文案已还原为系统默认值。",
      });
      setFeedback({ tone: "ok", text: "已恢复默认导航与页脚配置。" });
    } catch (err) {
      setResetOpen(false);
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "恢复默认失败，请稍后重试。",
      });
    } finally {
      setResetting(false);
    }
  };

  const updateColumn = (idx: number, patch: Partial<FooterColumn>) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        columns: prev.footer.columns.map((col, i) => (i === idx ? { ...col, ...patch } : col)),
      },
    }));
  };

  const addColumn = () => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        columns: [...prev.footer.columns, { title: "新分组", links: [] }],
      },
    }));
  };

  const removeColumn = (idx: number) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        columns: prev.footer.columns.filter((_, i) => i !== idx),
      },
    }));
  };

  const moveColumn = (idx: number, delta: -1 | 1) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        columns: moveItem(prev.footer.columns, idx, delta),
      },
    }));
  };

  const updateQrCode = (slot: FooterQrSlot, patch: Partial<FooterQrCodeItem>) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        qr_codes: prev.footer.qr_codes.map((item) =>
          item.slot === slot ? { ...item, ...patch } : item,
        ),
      },
    }));
  };

  const data = query.data;
  const qrAssetMap = new Map<FooterQrSlot, BrandAssetMetaItem>();
  for (const item of brandAssetsQuery.data?.items ?? []) {
    if (item.slot === "footer_qr_1" || item.slot === "footer_qr_2") {
      qrAssetMap.set(item.slot, item);
    }
  }
  const uploadedQrCount = FOOTER_QR_SLOTS.filter((slot) => qrAssetMap.get(slot)?.exists).length;
  const visibleHeaderLinks = draft.header_nav.links.filter((item) => item.visible && item.label.trim());
  const totalFooterLinks = draft.footer.columns.reduce((sum, col) => sum + col.links.length, 0);
  const visibleLegalLinks = draft.footer.legal_links.filter((item) => item.visible && item.label.trim()).length;

  return (
    <SettingsLayout title="导航与页脚" subtitle="管理官网运营模式、页眉导航与页脚链接">
      <div className="space-y-5">
        {!canEdit ? (
          <MetaNote badge="只读模式">当前角色仅可查看，修改导航与页脚配置需超级管理员权限。</MetaNote>
        ) : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="py-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title={query.error instanceof StaffApiError && query.error.status === 403 ? "当前角色无权查看导航配置" : "加载失败"}
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !data ? (
          <div className="adm-split-stack" role="status" aria-label="正在加载导航与页脚配置">
            <span className="sr-only">正在加载…</span>
            <section className="adm-split-section">
              <div className="adm-split-aside">
                <DetailPanelSkeleton />
              </div>
              <div className="adm-split-body">
                <FormSkeleton fields={6} />
              </div>
            </section>
          </div>
        ) : (
          <div className="space-y-6">
            {/* 顶部宽幅页眉实时预览 */}
            <section className="adm-section border-b border-[var(--line)] pb-6" aria-label="页眉实时预览">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="adm-split-title">页眉实时预览</h2>
                  <StatusBadge
                    tone={draft.site_mode === "live" ? "ok" : "warn"}
                    label={draft.site_mode === "live" ? "正式运营版" : "公开预览版"}
                  />
                </div>
                <span className="lk-tabular text-xs text-[var(--muted)]">
                  页眉 {visibleHeaderLinks.length} 项 · 页脚 {draft.footer.columns.length} 列 / {totalFooterLinks} 项 · 二维码 {uploadedQrCount}/2
                </span>
              </div>
              <div className="adm-ledger flex flex-nowrap items-center gap-2 overflow-x-auto bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs">
                {draft.header_nav.show_products_menu ? (
                  <span className="shrink-0 whitespace-nowrap rounded bg-[var(--surface)] px-2.5 py-1 font-medium text-[var(--fg)]">产品 ▾</span>
                ) : null}
                {visibleHeaderLinks.map((item, idx) => (
                  <span key={`preview-${idx}`} className="shrink-0 whitespace-nowrap rounded bg-[var(--surface)] px-2.5 py-1 text-[var(--fg)]">
                    {item.label}
                  </span>
                ))}
                <span className="ml-auto shrink-0 whitespace-nowrap rounded border border-[var(--line)] px-2.5 py-1 text-[var(--muted)]">
                  {draft.header_nav.login_label || "登录"}
                </span>
                <span className="shrink-0 whitespace-nowrap rounded bg-[var(--brand)] px-2.5 py-1 font-medium text-white">
                  {draft.header_nav.register_label || "免费开始"}
                </span>
              </div>
            </section>

            <form onSubmit={handleSave} noValidate>
              <div className="adm-split-stack">
                {/* 1. 站点运营模式与定价提示 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">站点运营模式与定价提示</h2>
                      <StatusBadge
                        tone={draft.site_mode === "live" ? "ok" : "warn"}
                        label={draft.site_mode === "live" ? "正式运营版" : "公开预览版"}
                      />
                    </div>
                    <p className="adm-split-desc">
                      控制官网当前处于正式运营或公开预览状态，并可配置定价页顶部的补充提示徽章。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="站点运营模式" help="切换为正式运营版后将去除预览态提示语。">
                        {(props) => (
                          <Select
                            {...props}
                            disabled={!canEdit}
                            value={draft.site_mode}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                site_mode: e.target.value === "preview" ? "preview" : "live",
                              }))
                            }
                          >
                            <option value="live">正式运营版</option>
                            <option value="preview">公开预览版</option>
                          </Select>
                        )}
                      </Field>
                      <Field label="定价页顶部提示语" optional help="留空则不展示额外提示徽章。">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={draft.pricing_badge_text}
                            placeholder="例如：支持支付宝与微信支付 · 年付享 8 折"
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, pricing_badge_text: e.target.value }))
                            }
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                </section>

                {/* 2. 页眉主导航 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">页眉主导航</h2>
                    <p className="adm-split-desc">
                      管理官网顶部的产品下拉菜单、登录与注册按钮文案，以及主导航链接排序与显隐。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">显示「产品」下拉菜单</div>
                        <div className="text-xs text-[var(--muted)]">包含短链接、文件分享、文本分享与个人主页四个核心入口。</div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={draft.header_nav.show_products_menu}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            header_nav: { ...prev.header_nav, show_products_menu: e.target.checked },
                          }))
                        }
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="登录按钮文案" required>
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={draft.header_nav.login_label}
                            placeholder="登录"
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                header_nav: { ...prev.header_nav, login_label: e.target.value },
                              }))
                            }
                          />
                        )}
                      </Field>
                      <Field label="注册按钮文案" required>
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={draft.header_nav.register_label}
                            placeholder="免费开始"
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                header_nav: { ...prev.header_nav, register_label: e.target.value },
                              }))
                            }
                          />
                        )}
                      </Field>
                    </div>

                    <div className="space-y-2 border-t border-[var(--line)] pt-4">
                      <div className="text-xs font-medium text-[var(--muted)]">主导航链接列表</div>
                      <LinkListEditor
                        idPrefix="header-link"
                        items={draft.header_nav.links}
                        canEdit={canEdit}
                        addLabel="新增页眉链接"
                        emptyHint="暂无主导航链接，点击下方按钮添加。"
                        onChange={(next) =>
                          setDraft((prev) => ({
                            ...prev,
                            header_nav: { ...prev.header_nav, links: next },
                          }))
                        }
                      />
                    </div>
                  </div>
                </section>

                {/* 3. 页脚文案与备案链接 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">页脚文案与备案链接</h2>
                    <p className="adm-split-desc">
                      设置品牌副标语、服务状态徽章、底部版权文字，以及复用自「基础与品牌」的备案号跳转链接。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <Field label="品牌副标语" optional>
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit}
                          value={draft.footer.tagline}
                          placeholder="一个链接，分享网址、文件、文本和主页。"
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              footer: { ...prev.footer, tagline: e.target.value },
                            }))
                          }
                        />
                      )}
                    </Field>

                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">展示服务状态徽章</div>
                        <div className="text-xs text-[var(--muted)]">在页脚显示系统实时状态入口，可跳转至 /status。</div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={draft.footer.show_status_badge}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            footer: { ...prev.footer, show_status_badge: e.target.checked },
                          }))
                        }
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="状态徽章文案" optional>
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit || !draft.footer.show_status_badge}
                            value={draft.footer.status_badge_label}
                            placeholder="服务正常运行"
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                footer: { ...prev.footer, status_badge_label: e.target.value },
                              }))
                            }
                          />
                        )}
                      </Field>
                      <Field label="版权文字" optional>
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={draft.footer.copyright_text}
                            placeholder="© 2026 Linketic. 保留所有权利。"
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                footer: { ...prev.footer, copyright_text: e.target.value },
                              }))
                            }
                          />
                        )}
                      </Field>
                    </div>

                    <Field label="底部补充说明" optional help="留空则不展示额外说明行。">
                      {(props) => (
                        <TextArea
                          {...props}
                          rows={2}
                          disabled={!canEdit}
                          value={draft.footer.env_note}
                          placeholder="例如：数据加密传输，支持中国内地与全球访问加速。"
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              footer: { ...prev.footer, env_note: e.target.value },
                            }))
                          }
                        />
                      )}
                    </Field>

                    <div className="space-y-3 border-t border-[var(--line)] pt-4">
                      <Alert tone="info">
                        备案号自动复用「基础与品牌」中填写的字段：ICP 备案号{" "}
                        <strong className="text-[var(--fg)]">{draft.icp_number?.trim() || "暂未填写"}</strong>
                        {" · "}公安联网备案{" "}
                        <strong className="text-[var(--fg)]">{draft.public_security_beian?.trim() || "暂未填写"}</strong>
                        {" · "}增值电信业务经营许可证{" "}
                        <strong className="text-[var(--fg)]">{draft.telecom_license?.trim() || "暂未填写"}</strong>
                        。下方仅配置点击跳转链接。
                      </Alert>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="ICP 备案链接" optional>
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit}
                              value={draft.footer.icp_link}
                              placeholder="https://beian.miit.gov.cn/"
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  footer: { ...prev.footer, icp_link: e.target.value },
                                }))
                              }
                            />
                          )}
                        </Field>
                        <Field label="公安联网备案链接" optional>
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit}
                              value={draft.footer.public_security_url}
                              placeholder="https://beian.mps.gov.cn/"
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  footer: { ...prev.footer, public_security_url: e.target.value },
                                }))
                              }
                            />
                          )}
                        </Field>
                        <div className="sm:col-span-2">
                          <Field label="增值电信业务经营许可证链接" optional help="留空时页脚以纯文本展示">
                            {(props) => (
                              <TextInput
                                {...props}
                                disabled={!canEdit}
                                value={draft.footer.telecom_license_url ?? ""}
                                placeholder="https://tsm.miit.gov.cn/"
                                onChange={(e) =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    footer: { ...prev.footer, telecom_license_url: e.target.value },
                                  }))
                                }
                              />
                            )}
                          </Field>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 4. 页脚 3 列导航分组 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">页脚导航分组</h2>
                    <p className="adm-split-desc">
                      建议维护 3 列分组，每组内支持增删改、排序与显隐控制。
                    </p>
                    {canEdit ? (
                      <div className="pt-2">
                        <Button size="sm" variant="secondary" onClick={addColumn}>
                          <Icon name="create" size="inline" />
                          <span>新增分组</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="adm-split-body">
                    {draft.footer.columns.length === 0 ? (
                      <p className="border-y border-dashed border-[var(--line)] py-4 text-center text-xs text-[var(--muted)]">
                        暂无页脚分组，点击左侧「新增分组」创建。
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--line)]">
                        {draft.footer.columns.map((col, colIdx) => (
                          <div
                            key={`footer-col-${colIdx}`}
                            className="space-y-3 py-4 first:pt-0 last:pb-0"
                          >
                            <div className="flex flex-wrap items-end justify-between gap-3">
                              <div className="min-w-[200px] flex-1">
                                <Field label={`第 ${colIdx + 1} 列分组标题`} required>
                                  {(props) => (
                                    <TextInput
                                      {...props}
                                      disabled={!canEdit}
                                      value={col.title}
                                      placeholder="例如 产品 / 支持 / 关于"
                                      onChange={(e) => updateColumn(colIdx, { title: e.target.value })}
                                    />
                                  )}
                                </Field>
                              </div>
                              {canEdit ? (
                                <div className="flex items-center gap-1 pb-0.5">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={colIdx === 0}
                                    aria-label={`上移分组 ${colIdx + 1}`}
                                    onClick={() => moveColumn(colIdx, -1)}
                                  >
                                    <ChevronUp size={14} aria-hidden="true" />
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={colIdx === draft.footer.columns.length - 1}
                                    aria-label={`下移分组 ${colIdx + 1}`}
                                    onClick={() => moveColumn(colIdx, 1)}
                                  >
                                    <ChevronDown size={14} aria-hidden="true" />
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`删除分组 ${colIdx + 1}`}
                                    onClick={() => removeColumn(colIdx)}
                                  >
                                    <Icon name="trash" size="inline" />
                                  </Button>
                                </div>
                              ) : null}
                            </div>

                            <LinkListEditor
                              idPrefix={`footer-col-${colIdx}-link`}
                              items={col.links}
                              canEdit={canEdit}
                              addLabel="新增此列链接"
                              emptyHint="此分组暂无链接。"
                              onChange={(next) => updateColumn(colIdx, { links: next })}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                {/* 5. 页脚二维码预留位 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">页脚二维码预留位</h2>
                      <StatusBadge
                        tone={uploadedQrCount > 0 ? "ok" : "neutral"}
                        label={uploadedQrCount === 0 ? "当前隐藏（0/2）" : `已启用 ${uploadedQrCount}/2`}
                      />
                    </div>
                    <p className="adm-split-desc">
                      最多 2 个；未上传时不显示，上传 1 个显示 1 个，上传 2 个并排显示。图片上传/移除即时生效，标题与副标题随本页保存。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-6 md:grid-cols-2 md:divide-x md:divide-[var(--line)]">
                      {FOOTER_QR_SLOTS.map((slot, idx) => {
                        const meta = qrAssetMap.get(slot);
                        const publicUrl =
                          slot === "footer_qr_1"
                            ? brandAssetsQuery.data?.brand_assets?.footer_qr_1_url
                            : brandAssetsQuery.data?.brand_assets?.footer_qr_2_url;
                        const entry = draft.footer.qr_codes.find((q) => q.slot === slot) ?? {
                          slot,
                          title: "",
                          subtitle: "",
                        };
                        return (
                          <div
                            key={slot}
                            className={`flex flex-col gap-3 ${idx > 0 ? "md:pl-6" : ""}`}
                          >
                            <BrandAssetSlotUploader
                              slot={slot}
                              meta={meta}
                              previewUrl={publicUrl || meta?.url}
                              canEdit={canEdit}
                              compact
                            />
                            <div className="space-y-2.5 border-t border-[var(--line)] pt-3">
                              <Field
                                label={`展示标题（位 ${idx + 1}）`}
                                optional
                                help={`最多 24 字，当前 ${entry.title.length}/24`}
                              >
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    maxLength={24}
                                    disabled={!canEdit}
                                    value={entry.title}
                                    placeholder={idx === 0 ? "如：微信公众号" : "如：客服微信"}
                                    onChange={(e) => updateQrCode(slot, { title: e.target.value })}
                                  />
                                )}
                              </Field>
                              <Field
                                label="副标题说明"
                                optional
                                help={`选填，最多 40 字，当前 ${(entry.subtitle ?? "").length}/40`}
                              >
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    maxLength={40}
                                    disabled={!canEdit}
                                    value={entry.subtitle ?? ""}
                                    placeholder={idx === 0 ? "扫码关注最新动态" : "工作日 9:00–18:00"}
                                    onChange={(e) => updateQrCode(slot, { subtitle: e.target.value })}
                                  />
                                )}
                              </Field>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </section>

                {/* 6. 页脚法律快捷链接 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">页脚法律快捷链接</h2>
                    <p className="adm-split-desc">
                      展示在页脚底部备案行旁的快捷入口，如服务条款、隐私政策等。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <LinkListEditor
                      idPrefix="legal-link"
                      items={draft.footer.legal_links}
                      canEdit={canEdit}
                      addLabel="新增法律快捷链接"
                      emptyHint="暂无法律快捷链接。"
                      onChange={(next) =>
                        setDraft((prev) => ({
                          ...prev,
                          footer: { ...prev.footer, legal_links: next },
                        }))
                      }
                    />
                  </div>
                </section>
              </div>

              {/* 底部保存栏 */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
                <span className="lk-tabular text-xs text-[var(--muted)]">
                  版本 v{draft.version ?? 1} · {formatUpdatedAt(draft.updated_at)}
                </span>
                {canEdit ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      disabled={saving || resetting}
                      onClick={() => setResetOpen(true)}
                    >
                      恢复默认配置
                    </Button>
                    <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                      保存导航与页脚配置
                    </Button>
                  </div>
                ) : null}
              </div>
            </form>

            {/* 7. 前台结构摘要 */}
            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">前台结构摘要</h2>
                    <p className="adm-split-desc">
                      支持站内相对路径（如 <span className="lk-mono">/pricing</span>）及完整 <span className="lk-mono">https://</span> 外链。保存后官网公共元信息与导航栏自动同步。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">站点模式</dt>
                        <dd>
                          <StatusBadge
                            tone={draft.site_mode === "live" ? "ok" : "warn"}
                            label={draft.site_mode === "live" ? "正式运营版" : "公开预览版"}
                          />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">产品下拉菜单</dt>
                        <dd className="text-[var(--fg)]">{draft.header_nav.show_products_menu ? "显示" : "隐藏"}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">页眉可见链接</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{visibleHeaderLinks.length} 项</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">页脚导航分组</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">
                          {draft.footer.columns.length} 列 / {totalFooterLinks} 项
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">法律快捷链接</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{visibleLegalLinks} 项可见</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">服务状态徽章</dt>
                        <dd className="text-[var(--fg)]">{draft.footer.show_status_badge ? "显示" : "隐藏"}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">页脚二维码</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">
                          {uploadedQrCount === 0 ? "已隐藏（0/2）" : `展示 ${uploadedQrCount} 个`}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title="确认恢复默认导航与页脚配置？"
        description="将清空当前自定义配置并恢复系统内置的页眉链接、页脚分组、法律快捷链接与状态徽章设置。"
        reversible={true}
        tone="danger"
        confirmLabel="确认恢复默认"
        pending={resetting}
        onConfirm={() => void handleReset()}
      />
    </SettingsLayout>
  );
}
