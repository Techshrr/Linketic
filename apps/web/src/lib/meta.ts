/**
 * 共享公共元信息读取器（同源 /api/v1/meta，模块级缓存 + 请求去重）：
 * 供 BaseLayout 与 SiteHeader 共用，避免重复请求并统一公告横幅、维护模式与品牌资产读取。
 */
export interface PublicBrandAssets {
  logo_light_url?: string;
  logo_dark_url?: string;
  favicon_url?: string;
  og_image_url?: string;
  footer_qr_1_url?: string;
  footer_qr_2_url?: string;
}

export interface HeaderNavLink {
  label: string;
  href: string;
  new_tab?: boolean;
  visible?: boolean;
}

export interface HeaderNavConfig {
  show_products_menu?: boolean;
  links?: HeaderNavLink[];
  login_label?: string;
  register_label?: string;
}

export interface FooterLink {
  label: string;
  href: string;
  new_tab?: boolean;
  visible?: boolean;
}

export interface FooterColumn {
  title: string;
  links: FooterLink[];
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
  visible?: boolean;
  show_in_footer?: boolean;
  show_in_mail?: boolean;
}

export interface FooterConfig {
  tagline?: string;
  show_status_badge?: boolean;
  status_badge_label?: string;
  env_note?: string;
  copyright_text?: string;
  icp_link?: string;
  public_security_url?: string;
  telecom_license_url?: string;
  columns?: FooterColumn[];
  legal_links?: FooterLink[];
  qr_codes?: FooterQrCodeItem[];
  show_social_in_mail?: boolean;
  social_links?: FooterSocialLink[];
}

export interface SiteChromeConfig {
  header_nav?: HeaderNavConfig;
  footer?: FooterConfig;
}

export type ThemePreference = "system" | "light" | "dark";

export type GoogleOneTapPage = "home" | "login" | "register";

export interface SiteAppearanceMeta {
  theme_default?: ThemePreference;
  allow_user_theme_switch?: boolean;
}

export interface PublicMetaConfig {
  brand_name?: string;
  subtitle?: string;
  brand_assets?: PublicBrandAssets;
  announcement_enabled?: boolean;
  announcement_text?: string;
  announcement_url?: string;
  maintenance_mode?: boolean;
  maintenance_message?: string;
  version?: string;
  stage?: string;
  site_mode?: "live" | "preview";
  pricing_badge_text?: string;
  support_email?: string;
  abuse_email?: string;
  icp_number?: string;
  public_security_beian?: string;
  telecom_license?: string;
  short_host?: string;
  file_host?: string;
  app_origin?: string;
  web_origin?: string;
  allow_registration?: boolean;
  theme_default?: ThemePreference;
  allow_user_theme_switch?: boolean;
  site_appearance?: SiteAppearanceMeta;
  allow_paid_checkout?: boolean;
  enabled_payment_methods?: string[];
  auth_mode?: string;
  google_enabled?: boolean;
  google_client_id?: string;
  enable_google_onetap?: boolean;
  google_onetap_pages?: GoogleOneTapPage[];
  header_nav?: HeaderNavConfig;
  footer_config?: FooterConfig;
  site_chrome?: SiteChromeConfig;
}

let cachedMeta: PublicMetaConfig | null | undefined;
let inflightMeta: Promise<PublicMetaConfig | null> | null = null;

/** 同步读取服务端首屏注入的公共元信息快照（window.__LINKETIC_META__） */
export function readBootPublicMeta(): PublicMetaConfig | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = (window as Window & { __LINKETIC_META__?: unknown }).__LINKETIC_META__;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as PublicMetaConfig;
  } catch {
    return null;
  }
}

export function sanitizePublicUrl(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isLocalHostname(host?: string | null): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/\.+$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "[::1]"
  );
}

export function isLocalOriginUrl(origin?: string | null): boolean {
  if (!origin) return false;
  try {
    return isLocalHostname(new URL(origin).hostname);
  } catch {
    return /(^|\/\/)(127\.0\.0\.1|localhost|\[?::1\]?)(:|\/|$)/i.test(origin);
  }
}

/**
 * 解析当前运行时安全的控制台源地址（appOrigin）：
 * - 在非本地生产域名上，绝不回退或返回 127.0.0.1:5173 / localhost:5173。
 * - 若 runtime-config 提供非本地 appOrigin，优先使用。
 * - 否则按当前站点域名推导同根域 app.*（如 www.example.com -> https://app.example.com）。
 */
export function resolveSafeAppOrigin(fallbackOrigin?: string): string {
  const cleanFallback = (fallbackOrigin || "").trim().replace(/\/+$/, "");
  if (typeof window === "undefined") return cleanFallback;

  const rc = window.__LINKETIC_CONFIG__;
  const rcApp = typeof rc?.appOrigin === "string" ? rc.appOrigin.trim().replace(/\/+$/, "") : "";
  const currentHost = window.location.hostname;
  const onLocalHost = isLocalHostname(currentHost);

  if (onLocalHost) {
    return rcApp || cleanFallback || (import.meta.env.DEV ? "http://127.0.0.1:5173" : window.location.origin);
  }

  // 非本地生产/预发域名：严禁使用任何本地回环地址
  if (rcApp && !isLocalOriginUrl(rcApp)) return rcApp;
  if (cleanFallback && !isLocalOriginUrl(cleanFallback)) return cleanFallback;

  const strippedHost = currentHost.replace(/^www\./i, "");
  return `${window.location.protocol}//app.${strippedHost}`;
}

export function fetchPublicMeta(): Promise<PublicMetaConfig | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (cachedMeta !== undefined) return Promise.resolve(cachedMeta);
  if (inflightMeta) return inflightMeta;

  inflightMeta = fetch("/api/v1/meta", {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
  })
    .then(async (res) => {
      if (!res.ok) return null;
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("json")) return null;
      const data = (await res.json()) as unknown;
      if (!data || typeof data !== "object") return null;
      return data as PublicMetaConfig;
    })
    .catch(() => null)
    .then((result) => {
      cachedMeta = result;
      return result;
    })
    .finally(() => {
      inflightMeta = null;
    });

  return inflightMeta;
}
