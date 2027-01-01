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

export type FooterSocialPlatform =
  | "github"
  | "x"
  | "wechat"
  | "xiaohongshu"
  | "bilibili"
  | "zhihu"
  | "weibo"
  | "youtube"
  | "linkedin"
  | "telegram"
  | "discord"
  | "website";

export interface FooterSocialLink {
  platform: FooterSocialPlatform;
  label: string;
  url: string;
  visible: boolean;
  show_in_footer: boolean;
  show_in_mail: boolean;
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
    show_social_in_mail: boolean;
    social_links: FooterSocialLink[];
  };
  icp_number?: string;
  public_security_beian?: string;
  telecom_license?: string;
  version?: number;
  updated_at?: string;
}

const FOOTER_QR_SLOTS: FooterQrSlot[] = ["footer_qr_1", "footer_qr_2"];
const MAX_SOCIAL_LINKS = 6;
const MAX_MAIL_SOCIAL_LINKS = 5;
const MAX_SOCIAL_LABEL_LEN = 20;

interface SocialPlatformMeta {
  value: FooterSocialPlatform;
  label: string;
}

const SOCIAL_PLATFORM_OPTIONS: SocialPlatformMeta[] = [
  { value: "github", label: "GitHub" },
  { value: "x", label: "X" },
  { value: "wechat", label: "微信" },
  { value: "xiaohongshu", label: "小红书" },
  { value: "bilibili", label: "哔哩哔哩" },
  { value: "zhihu", label: "知乎" },
  { value: "weibo", label: "微博" },
  { value: "youtube", label: "YouTube" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "telegram", label: "Telegram" },
  { value: "discord", label: "Discord" },
  { value: "website", label: "官网" },
];

const SOCIAL_PLATFORM_LABEL_MAP = new Map<FooterSocialPlatform, string>(
  SOCIAL_PLATFORM_OPTIONS.map((item) => [item.value, item.label]),
);

function isSocialPlatform(raw: unknown): raw is FooterSocialPlatform {
  return typeof raw === "string" && SOCIAL_PLATFORM_LABEL_MAP.has(raw as FooterSocialPlatform);
}

function getDefaultSocialLabel(platform: FooterSocialPlatform): string {
  return SOCIAL_PLATFORM_LABEL_MAP.get(platform) ?? "官网";
}

function isAbsoluteHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (/[\u0000-\u001f\u007f\s\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isSafeNavHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (/[\u0000-\u001f\u007f\s\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return isAbsoluteHttpUrl(trimmed);
}

function SocialPlatformIcon({ platform }: { platform: FooterSocialPlatform }) {
  switch (platform) {
    case "github":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"
          />
        </svg>
      );
    case "x":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.45-6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117L17.083 19.77Z"
          />
        </svg>
      );
    case "wechat":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M9.5 4C5.36 4 2 6.91 2 10.5c0 2.04 1.08 3.86 2.77 5.05L4 18.2l2.9-1.45c.82.22 1.7.35 2.6.35.29 0 .58-.02.86-.04A5.7 5.7 0 0 1 10 15.1c0-3.15 2.91-5.7 6.5-5.7.27 0 .54.02.8.04C16.65 6.3 13.41 4 9.5 4Zm-2.5 5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm5 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"
          />
          <path
            fill="currentColor"
            d="M22 15.1c0-2.76-2.46-5-5.5-5s-5.5 2.24-5.5 5 2.46 5 5.5 5c.7 0 1.38-.12 2-.34L21 21l-.65-2.17c1.02-.95 1.65-2.27 1.65-3.73Zm-7.25-.6a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Zm3.5 0a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Z"
          />
        </svg>
      );
    case "xiaohongshu":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <rect x="2.25" y="4.25" width="19.5" height="15.5" rx="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M6.2 15V9h2.2a1.7 1.7 0 0 1 0 3.4H6.2m1.7 0L9.2 15M13.8 9h-2.8v6h2.8m-2.8-3h2.3M15.6 9h1.3a2.6 2.6 0 0 1 0 6h-1.3V9Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "bilibili":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <rect x="3" y="7" width="18" height="13" rx="3.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path d="M8.5 3.5 11.2 7M15.5 3.5 12.8 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path
            d="M8 12.2v2.4M16 12.2v2.4M10.2 16.2c.6.6 1.2.8 1.8.8s1.2-.2 1.8-.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case "zhihu":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <rect x="3" y="3" width="18" height="18" rx="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M7.8 7.5 6.8 10.6m.6-1.4h4.4M6.5 12.6h5.5M9.2 9.2v3.3c0 2.1-.9 3.6-2.5 4.7m2.8-3.4 2.1 2.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="13.4" y="9.1" width="3.7" height="7.1" rx="0.5" fill="none" stroke="currentColor" strokeWidth="1.45" />
        </svg>
      );
    case "weibo":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            d="M10.5 17.5c3.8 0 6.8-1.9 6.8-4.2 0-1.2-.9-2.2-2.2-2.7.2-.6.1-1.2-.4-1.5-.6-.4-1.6-.2-2.7.5.1-.8-.1-1.5-.7-1.7-1.1-.4-3.3.9-5 2.7-1.5 1.6-2.3 3.2-2.3 4.3 0 1.6 2.8 2.6 6.5 2.6Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <circle cx="9.8" cy="14" r="1.4" fill="currentColor" />
          <path d="M15.6 7.4a3.2 3.2 0 0 1 2.6 3.1M16.2 4.5a6.1 6.1 0 0 1 4.9 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "youtube":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M21.58 7.19a2.75 2.75 0 0 0-1.94-1.95C17.93 4.78 12 4.78 12 4.78s-5.93 0-7.64.46a2.75 2.75 0 0 0-1.94 1.95A28.7 28.7 0 0 0 2 12a28.7 28.7 0 0 0 .42 4.81 2.75 2.75 0 0 0 1.94 1.95c1.71.46 7.64.46 7.64.46s5.93 0 7.64-.46a2.75 2.75 0 0 0 1.94-1.95A28.7 28.7 0 0 0 22 12a28.7 28.7 0 0 0-.42-4.81ZM10 15.1V8.9l5.2 3.1-5.2 3.1Z"
          />
        </svg>
      );
    case "linkedin":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2ZM8.34 18.34H5.67V9.76h2.67v8.58ZM7 8.59a1.55 1.55 0 1 1 0-3.1 1.55 1.55 0 0 1 0 3.1Zm11.34 9.75h-2.67v-4.17c0-1-.02-2.28-1.39-2.28-1.39 0-1.6 1.09-1.6 2.21v4.24H10V9.76h2.56v1.17h.04c.36-.68 1.23-1.39 2.53-1.39 2.71 0 3.21 1.78 3.21 4.1v4.7Z"
          />
        </svg>
      );
    case "telegram":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M21.4 4.6 3.5 11.5c-1.2.5-1.2 1.2-.2 1.5l4.6 1.4 10.6-6.7c.5-.3 1-.1.6.2l-8.6 7.8-.3 4.8c.5 0 .7-.2 1-.5l2.4-2.3 4.9 3.6c.9.5 1.6.2 1.8-.9l3.2-15.1c.3-1.3-.5-1.9-2.1-1.3Z"
          />
        </svg>
      );
    case "discord":
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M20.32 4.37a19.8 19.8 0 0 0-4.89-1.52.07.07 0 0 0-.08.04c-.21.38-.44.86-.61 1.25a18.27 18.27 0 0 0-5.49 0 12.64 12.64 0 0 0-.62-1.25.08.08 0 0 0-.08-.04A19.74 19.74 0 0 0 3.68 4.37a.07.07 0 0 0-.03.03C.53 9.05-.32 13.58.1 18.06a.08.08 0 0 0 .03.06 19.9 19.9 0 0 0 6 3.03.08.08 0 0 0 .08-.03c.46-.63.87-1.3 1.22-2a.08.08 0 0 0-.04-.11 13.1 13.1 0 0 1-1.87-.89.08.08 0 0 1-.01-.13c.13-.09.25-.19.37-.29a.08.08 0 0 1 .08-.01c3.93 1.79 8.18 1.79 12.06 0a.08.08 0 0 1 .08.01c.12.1.25.2.37.29a.08.08 0 0 1-.01.13c-.6.35-1.22.64-1.87.89a.08.08 0 0 0-.04.11c.36.7.77 1.36 1.22 2a.08.08 0 0 0 .08.03 19.84 19.84 0 0 0 6-3.03.08.08 0 0 0 .03-.06c.5-5.18-.84-9.68-3.55-13.66a.06.06 0 0 0-.03-.03ZM8.02 15.33c-1.18 0-2.16-1.08-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.34-.96 2.42-2.16 2.42Zm7.97 0c-1.18 0-2.16-1.08-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.34-.95 2.42-2.16 2.42Z"
          />
        </svg>
      );
    case "website":
    default:
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <ellipse cx="12" cy="12" rx="4" ry="9" fill="none" stroke="currentColor" strokeWidth="1.7" />
          <path d="M3.5 9.5h17M3.5 14.5h17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
  }
}

function normalizeSocialLinks(raw?: FooterSocialLink[]): FooterSocialLink[] {
  if (!Array.isArray(raw)) return [];
  const normalized: FooterSocialLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const platformKey =
      typeof item.platform === "string" ? item.platform.trim().toLowerCase() : "";
    const platform: FooterSocialPlatform = isSocialPlatform(platformKey) ? platformKey : "website";
    normalized.push({
      platform,
      label: (item.label ?? "").slice(0, MAX_SOCIAL_LABEL_LEN),
      url: item.url ?? "",
      visible: item.visible ?? true,
      show_in_footer: item.show_in_footer ?? true,
      show_in_mail: item.show_in_mail ?? true,
    });
    if (normalized.length >= MAX_SOCIAL_LINKS) break;
  }
  return normalized;
}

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
    show_status_badge: false,
    status_badge_label: "服务正常运行",
    env_note: "",
    copyright_text: "",
    icp_link: "",
    public_security_url: "",
    telecom_license_url: "",
    columns: [],
    legal_links: [],
    qr_codes: normalizeQrCodes(),
    show_social_in_mail: true,
    social_links: [],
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
      show_status_badge: false,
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
      show_social_in_mail: raw.footer?.show_social_in_mail ?? true,
      social_links: normalizeSocialLinks(raw.footer?.social_links),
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
    const mailEnabled = draft.footer.social_links.filter(
      (item) => item.visible && item.show_in_mail,
    ).length;
    if (draft.footer.show_social_in_mail && mailEnabled > MAX_MAIL_SOCIAL_LINKS) {
      setFeedback({
        tone: "warn",
        text: "邮件底栏最多展示 5 个社交媒体链接，请关闭多余项的「邮件」开关或关闭全局同步开关。",
      });
      return;
    }
    const invalidUrlIdx = draft.footer.social_links.findIndex(
      (item) => !isAbsoluteHttpUrl(item.url),
    );
    if (invalidUrlIdx >= 0) {
      setFeedback({
        tone: "warn",
        text: `第 ${invalidUrlIdx + 1} 个社交媒体链接必须为完整的 http:// 或 https:// 地址。`,
      });
      return;
    }
    const invalidHeaderIdx = draft.header_nav.links.findIndex(
      (item) => !item.label.trim() || !isSafeNavHref(item.href),
    );
    if (invalidHeaderIdx >= 0) {
      setFeedback({
        tone: "warn",
        text: `第 ${invalidHeaderIdx + 1} 个页眉导航项的名称不能为空，且链接必须为站内 / 路径或完整 http(s):// 地址。`,
      });
      return;
    }
    for (let c = 0; c < draft.footer.columns.length; c += 1) {
      const col = draft.footer.columns[c]!;
      const invalidColLinkIdx = col.links.findIndex(
        (item) => !item.label.trim() || !isSafeNavHref(item.href),
      );
      if (invalidColLinkIdx >= 0) {
        setFeedback({
          tone: "warn",
          text: `页脚第 ${c + 1} 栏第 ${invalidColLinkIdx + 1} 个链接的名称不能为空，且地址必须为站内 / 路径或完整 http(s):// 地址。`,
        });
        return;
      }
    }
    const invalidLegalIdx = draft.footer.legal_links.findIndex(
      (item) => !item.label.trim() || !isSafeNavHref(item.href),
    );
    if (invalidLegalIdx >= 0) {
      setFeedback({
        tone: "warn",
        text: `页脚第 ${invalidLegalIdx + 1} 个法律链接的名称不能为空，且地址必须为站内 / 路径或完整 http(s):// 地址。`,
      });
      return;
    }
    if (draft.footer.icp_link.trim() && !isAbsoluteHttpUrl(draft.footer.icp_link)) {
      setFeedback({
        tone: "warn",
        text: "ICP 备案跳转链接必须为完整的 http:// 或 https:// 地址。",
      });
      return;
    }
    if (
      draft.footer.public_security_url.trim() &&
      !isAbsoluteHttpUrl(draft.footer.public_security_url)
    ) {
      setFeedback({
        tone: "warn",
        text: "公安备案跳转链接必须为完整的 http:// 或 https:// 地址。",
      });
      return;
    }
    if (
      (draft.footer.telecom_license_url ?? "").trim() &&
      !isAbsoluteHttpUrl(draft.footer.telecom_license_url ?? "")
    ) {
      setFeedback({
        tone: "warn",
        text: "增值电信许可跳转链接必须为完整的 http:// 或 https:// 地址。",
      });
      return;
    }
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
          show_status_badge: false,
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
          show_social_in_mail: Boolean(draft.footer.show_social_in_mail),
          social_links: draft.footer.social_links.map((item) => ({
            platform: item.platform,
            label: item.label.trim().slice(0, MAX_SOCIAL_LABEL_LEN),
            url: item.url.trim(),
            visible: Boolean(item.visible),
            show_in_footer: Boolean(item.show_in_footer),
            show_in_mail: Boolean(item.show_in_mail),
          })),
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

  const addSocialLink = () => {
    setDraft((prev) => {
      if (prev.footer.social_links.length >= MAX_SOCIAL_LINKS) return prev;
      const used = new Set(prev.footer.social_links.map((item) => item.platform));
      const nextPlatform =
        SOCIAL_PLATFORM_OPTIONS.find((opt) => !used.has(opt.value))?.value ?? "website";
      return {
        ...prev,
        footer: {
          ...prev.footer,
          social_links: [
            ...prev.footer.social_links,
            {
              platform: nextPlatform,
              label: "",
              url: "",
              visible: true,
              show_in_footer: true,
              show_in_mail: true,
            },
          ],
        },
      };
    });
  };

  const updateSocialLink = (idx: number, patch: Partial<FooterSocialLink>) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        social_links: prev.footer.social_links.map((item, i) =>
          i === idx ? { ...item, ...patch } : item,
        ),
      },
    }));
  };

  const removeSocialLink = (idx: number) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        social_links: prev.footer.social_links.filter((_, i) => i !== idx),
      },
    }));
  };

  const moveSocialLink = (idx: number, delta: -1 | 1) => {
    setDraft((prev) => ({
      ...prev,
      footer: {
        ...prev.footer,
        social_links: moveItem(prev.footer.social_links, idx, delta),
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
  const socialLinks = draft.footer.social_links;
  const footerSocialCount = socialLinks.filter((item) => item.visible && item.show_in_footer).length;
  const mailSocialEnabledCount = socialLinks.filter((item) => item.visible && item.show_in_mail).length;
  const mailSocialOverflow =
    draft.footer.show_social_in_mail && mailSocialEnabledCount > MAX_MAIL_SOCIAL_LINKS;
  const socialSummaryText = draft.footer.show_social_in_mail
    ? `页脚 ${footerSocialCount}/${MAX_SOCIAL_LINKS} · 邮件 ${mailSocialEnabledCount}/${MAX_MAIL_SOCIAL_LINKS}`
    : `页脚 ${footerSocialCount}/${MAX_SOCIAL_LINKS} · 邮件已关闭`;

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
                  页眉 {visibleHeaderLinks.length} 项 · 页脚 {draft.footer.columns.length} 列 / {totalFooterLinks} 项 · 二维码 {uploadedQrCount}/2 · 社交 {socialSummaryText}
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
                      设置品牌副标语、底部版权文字，以及复用自「基础与品牌」的备案号跳转链接；服务状态入口统一位于右侧页脚导航列。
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

                {/* 4. 页脚导航分组 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">页脚导航分组</h2>
                    <p className="adm-split-desc">
                      支持维护 1–5 列分组，前台桌面端按实际可见列数自适应排布；每组内支持增删改、排序与显隐控制。
                    </p>
                    {canEdit ? (
                      <div className="pt-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={draft.footer.columns.length >= 5}
                          onClick={addColumn}
                        >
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
                      最多 2 个，展示于左侧品牌简介下方；未上传时不显示，上传 1 个显示 1 个，上传 2 个并排显示。图片上传/移除即时生效，标题与副标题随本页保存。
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

                {/* 6. 社交媒体链接 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">社交媒体链接</h2>
                      <StatusBadge
                        tone={
                          mailSocialOverflow
                            ? "warn"
                            : socialLinks.length === 0 || (footerSocialCount === 0 && (!draft.footer.show_social_in_mail || mailSocialEnabledCount === 0))
                              ? "neutral"
                              : "ok"
                        }
                        label={
                          mailSocialOverflow
                            ? `邮件超限 ${mailSocialEnabledCount}/${MAX_MAIL_SOCIAL_LINKS}`
                            : socialLinks.length === 0
                              ? `当前隐藏（0/${MAX_SOCIAL_LINKS}）`
                              : `页脚 ${footerSocialCount}/${MAX_SOCIAL_LINKS} · 邮件 ${draft.footer.show_social_in_mail ? mailSocialEnabledCount : 0}/${MAX_MAIL_SOCIAL_LINKS}`
                        }
                      />
                    </div>
                    <p className="adm-split-desc">
                      预设 12 个常用平台，官网页脚品牌栏下方最多展示 6 枚矢量图标；可按项单独控制页脚与事务邮件展示。
                    </p>
                    {canEdit ? (
                      <div className="pt-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={socialLinks.length >= MAX_SOCIAL_LINKS}
                          onClick={addSocialLink}
                        >
                          <Icon name="create" size="inline" />
                          <span>新增社交媒体</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="adm-split-body space-y-4">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">同步展示到事务邮件底栏</div>
                        <div className="text-xs text-[var(--muted)]">
                          邮件中以高兼容性纯文字链接渲染（最多 5 项），避免 Gmail、Outlook、QQ 邮箱拦截内嵌 SVG 图标。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={draft.footer.show_social_in_mail}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            footer: { ...prev.footer, show_social_in_mail: e.target.checked },
                          }))
                        }
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>

                    {mailSocialOverflow ? (
                      <Alert tone="warn">
                        当前开启了邮件底栏展示，但已勾选「邮件」的启用项共 {mailSocialEnabledCount} 个（上限 5 个）。请关闭多余项的「邮件」开关或关闭上方全局同步开关后再保存。
                      </Alert>
                    ) : null}

                    {socialLinks.length === 0 ? (
                      <p className="border-y border-dashed border-[var(--line)] py-4 text-center text-xs text-[var(--muted)]">
                        暂未配置社交媒体链接，官网与事务邮件均自动隐藏该区域。
                      </p>
                    ) : (
                      <div className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                        {socialLinks.map((item, idx) => {
                          const defaultLabel = getDefaultSocialLabel(item.platform);
                          const urlInvalid = item.url.trim() !== "" && !isAbsoluteHttpUrl(item.url);
                          return (
                            <div
                              key={`social-link-${idx}`}
                              className="space-y-2.5 py-3"
                            >
                              <div className="grid gap-2 sm:grid-cols-[auto_136px_minmax(0,0.75fr)_minmax(0,1.25fr)] sm:items-center">
                                <span
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--surface-subtle)] text-[var(--fg)]"
                                  title={`${defaultLabel} 图标预览`}
                                  aria-hidden="true"
                                >
                                  <SocialPlatformIcon platform={item.platform} />
                                </span>
                                <Select
                                  aria-label={`社交媒体平台 #${idx + 1}`}
                                  disabled={!canEdit}
                                  value={item.platform}
                                  className="adm-compact-input"
                                  onChange={(e) => {
                                    const nextVal = e.target.value;
                                    if (isSocialPlatform(nextVal)) {
                                      updateSocialLink(idx, { platform: nextVal });
                                    }
                                  }}
                                >
                                  {SOCIAL_PLATFORM_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </Select>
                                <TextInput
                                  aria-label={`社交媒体显示名称 #${idx + 1}`}
                                  disabled={!canEdit}
                                  maxLength={MAX_SOCIAL_LABEL_LEN}
                                  value={item.label}
                                  placeholder={defaultLabel}
                                  className="adm-compact-input"
                                  onChange={(e) =>
                                    updateSocialLink(idx, {
                                      label: e.target.value.slice(0, MAX_SOCIAL_LABEL_LEN),
                                    })
                                  }
                                />
                                <TextInput
                                  aria-label={`社交媒体链接 #${idx + 1}`}
                                  type="url"
                                  disabled={!canEdit}
                                  value={item.url}
                                  placeholder="https://..."
                                  className="adm-compact-input"
                                  onChange={(e) => updateSocialLink(idx, { url: e.target.value })}
                                />
                              </div>

                              <div className="flex flex-wrap items-center justify-between gap-2 sm:pl-10">
                                <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
                                  <label className="flex cursor-pointer items-center gap-1 whitespace-nowrap">
                                    <input
                                      type="checkbox"
                                      disabled={!canEdit}
                                      checked={item.visible}
                                      onChange={(e) =>
                                        updateSocialLink(idx, { visible: e.target.checked })
                                      }
                                      className="h-3.5 w-3.5 accent-[var(--brand)]"
                                    />
                                    <span>启用</span>
                                  </label>
                                  <label className="flex cursor-pointer items-center gap-1 whitespace-nowrap">
                                    <input
                                      type="checkbox"
                                      disabled={!canEdit}
                                      checked={item.show_in_footer}
                                      onChange={(e) =>
                                        updateSocialLink(idx, { show_in_footer: e.target.checked })
                                      }
                                      className="h-3.5 w-3.5 accent-[var(--brand)]"
                                    />
                                    <span>页脚</span>
                                  </label>
                                  <label className="flex cursor-pointer items-center gap-1 whitespace-nowrap">
                                    <input
                                      type="checkbox"
                                      disabled={!canEdit}
                                      checked={item.show_in_mail}
                                      onChange={(e) =>
                                        updateSocialLink(idx, { show_in_mail: e.target.checked })
                                      }
                                      className="h-3.5 w-3.5 accent-[var(--brand)]"
                                    />
                                    <span>邮件</span>
                                  </label>
                                  {urlInvalid ? (
                                    <span className="text-[var(--danger)]">需为完整 http(s):// 链接</span>
                                  ) : null}
                                </div>
                                {canEdit ? (
                                  <div className="flex items-center gap-0.5">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={idx === 0}
                                      aria-label={`上移社交媒体 #${idx + 1}`}
                                      onClick={() => moveSocialLink(idx, -1)}
                                    >
                                      <ChevronUp size={14} aria-hidden="true" />
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={idx === socialLinks.length - 1}
                                      aria-label={`下移社交媒体 #${idx + 1}`}
                                      onClick={() => moveSocialLink(idx, 1)}
                                    >
                                      <ChevronDown size={14} aria-hidden="true" />
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      aria-label={`删除社交媒体 #${idx + 1}`}
                                      onClick={() => removeSocialLink(idx)}
                                    >
                                      <Icon name="trash" size="inline" />
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>

                {/* 7. 页脚法律快捷链接 */}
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
                        <dt className="text-[var(--muted)]">页脚二维码</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">
                          {uploadedQrCount === 0 ? "已隐藏（0/2）" : `展示 ${uploadedQrCount} 个`}
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">社交媒体链接</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">
                          {socialLinks.length === 0 ? "已隐藏（0/6）" : socialSummaryText}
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
        description="将清空当前自定义配置并恢复系统内置的页眉链接、页脚分组与法律快捷链接设置。"
        reversible={true}
        tone="danger"
        confirmLabel="确认恢复默认"
        pending={resetting}
        onConfirm={() => void handleReset()}
      />
    </SettingsLayout>
  );
}
