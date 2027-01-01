import type { BrandAssets } from "@linketic/ui";
import { getRuntimeConfig } from "./runtimeConfig";

/**
 * 控制台公共元信息（GET /api/v1/meta，不含任何敏感凭证）与统一简体中文格式化工具。
 */
export interface AuthStageGuaranteeConfig {
  title: string;
  desc: string;
}

export interface AuthStageConfig {
  enabled: boolean;
  badge: string;
  headline: string;
  description: string;
  preview_host: string;
  preview_path: string;
  guarantees: AuthStageGuaranteeConfig[];
}

export interface PublicMeta {
  service?: string;
  region?: string;
  version?: string;
  stage?: string;
  deploy_mode?: "docker" | "native" | string;
  brand_name?: string;
  brand_assets?: BrandAssets;
  allow_registration?: boolean;
  min_password_length?: number;
  auth_mode?: "live" | "local_fixture" | string;
  billing_mode?: "live" | "stripe" | "sandbox" | "fixture" | "disabled" | string;
  billing_effective_mode?: "live" | "sandbox" | "disabled" | string;
  allow_paid_checkout?: boolean;
  enabled_payment_methods?: string[];
  google_enabled?: boolean;
  github_enabled?: boolean;
  google_client_id?: string;
  enable_google_onetap?: boolean;
  google_onetap_pages?: Array<"home" | "login" | "register">;
  theme_default?: "system" | "light" | "dark";
  allow_user_theme_switch?: boolean;
  site_appearance?: {
    theme_default: "system" | "light" | "dark";
    allow_user_theme_switch: boolean;
  };
  auth_stage?: Partial<AuthStageConfig>;
  edge_origin?: string;
  web_origin?: string;
  app_origin?: string;
  staff_origin?: string;
  short_host?: string;
  file_host?: string;
  announcement_enabled?: boolean;
  announcement_text?: string;
  announcement_url?: string;
  maintenance_mode?: boolean;
  maintenance_message?: string;
}

export const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmail(raw: string): boolean {
  return EMAIL_FORMAT_RE.test(raw.trim());
}

export function hasAppearanceMeta(meta: PublicMeta | null | undefined): boolean {
  if (!meta || typeof meta !== "object") return false;
  return (
    Object.prototype.hasOwnProperty.call(meta, "site_appearance") ||
    Object.prototype.hasOwnProperty.call(meta, "theme_default") ||
    Object.prototype.hasOwnProperty.call(meta, "allow_user_theme_switch")
  );
}

let metaPromise: Promise<PublicMeta> | null = null;
let cachedMeta: PublicMeta | null = null;

export function resetPublicMetaCache(): void {
  cachedMeta = null;
  metaPromise = null;
}

export async function fetchPublicMeta(): Promise<PublicMeta> {
  if (cachedMeta) return cachedMeta;
  if (!metaPromise) {
    const currentPromise: Promise<PublicMeta> = fetch("/api/v1/meta", {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    })
      .then(async (res) => {
        if (!res.ok) {
          if (metaPromise === currentPromise) metaPromise = null;
          return {};
        }
        const data = (await res.json()) as PublicMeta;
        const normalized = data && typeof data === "object" ? data : {};
        if (metaPromise === currentPromise) {
          cachedMeta = normalized;
          metaPromise = null;
        }
        return normalized;
      })
      .catch(() => {
        if (metaPromise === currentPromise) metaPromise = null;
        return {};
      });
    metaPromise = currentPromise;
  }
  return metaPromise;
}

export function isLocalHostname(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.trim().toLowerCase().replace(/\.+$/, "");
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "[::1]"
  );
}

export function getWebOrigin(meta?: PublicMeta | null): string {
  const rc = getRuntimeConfig();
  const configured =
    rc.webOrigin ||
    (typeof import.meta.env.VITE_WEB_ORIGIN === "string" ? import.meta.env.VITE_WEB_ORIGIN.trim() : "") ||
    meta?.web_origin?.trim() ||
    "";
  return (configured || (import.meta.env.DEV ? "http://127.0.0.1:4321" : "")).replace(/\/+$/, "");
}

export function getAppOrigin(meta?: PublicMeta | null): string {
  const rc = getRuntimeConfig();
  const configured =
    rc.appOrigin ||
    (typeof import.meta.env.VITE_APP_ORIGIN === "string" ? import.meta.env.VITE_APP_ORIGIN.trim() : "") ||
    meta?.app_origin?.trim() ||
    "";
  return (configured || (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");
}

export function getEdgeTestUrl(slug: string, meta?: PublicMeta | null): string | null {
  const rc = getRuntimeConfig();
  const configured =
    rc.edgeOrigin ||
    (typeof import.meta.env.VITE_EDGE_ORIGIN === "string" ? import.meta.env.VITE_EDGE_ORIGIN.trim() : "") ||
    meta?.edge_origin?.trim() ||
    "";
  const base = configured || (import.meta.env.DEV ? "http://127.0.0.1:18081" : "");
  if (!base) return null;
  const cleanBase = base.replace(/\/+$/, "");
  const cleanSlug = slug.replace(/^\/+/, "");
  return `${cleanBase}/${cleanSlug}`;
}

export function getWebLegalUrl(doc: "terms" | "privacy", meta?: PublicMeta | null): string {
  const base = getWebOrigin(meta);
  if (!base) return `/legal/${doc}`;
  return `${base}/legal/${doc}`;
}

/** 十进制字节格式化（1 GB = 1,000,000,000 B），与官网 /pricing 计费口径严格一致 */
export function formatDecimalBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(bytes % 1_000 === 0 ? 0 : 1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(bytes % 1_000_000 === 0 ? 0 : 1)} MB`;
  if (bytes < 1_000_000_000_000) {
    const gb = bytes / 1_000_000_000;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(2).replace(/\.?0+$/, "")} GB`;
  }
  const tb = bytes / 1_000_000_000_000;
  return `${Number.isInteger(tb) ? tb : tb.toFixed(2).replace(/\.?0+$/, "")} TB`;
}

export function formatRegionZh(region: string | null | undefined): string {
  switch ((region ?? "").trim().toLowerCase()) {
    case "global":
      return "全球区域";
    case "cn":
      return "中国内地";
    case "":
      return "默认区域";
    default:
      return region ?? "默认区域";
  }
}

export function formatTierNameZh(tier: string | null | undefined): string {
  const norm = (tier ?? "").trim().toLowerCase();
  switch (norm) {
    case "free":
    case "":
      return "免费版";
    case "lite":
      return "轻量版";
    case "pro":
      return "专业版";
    case "business":
      return "商业版";
    case "enterprise":
      return "企业版";
    default:
      return tier ?? "免费版";
  }
}

export function formatJobStateZh(state: string | null | undefined): string {
  const norm = (state ?? "").trim().toLowerCase();
  switch (norm) {
    case "queued":
      return "排队中";
    case "running":
      return "执行中";
    case "succeeded":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
    case "canceled":
      return "已取消";
    case "pending":
    case "":
      return "待处理";
    default:
      return state ?? "待处理";
  }
}

export function formatReviewZh(review: string | null | undefined): string {
  const norm = (review ?? "").trim().toLowerCase();
  switch (norm) {
    case "approved":
      return "审核通过";
    case "pending":
    case "":
      return "安全审核中";
    case "blocked":
      return "安全拦截";
    case "error":
      return "审核异常";
    default:
      return review ?? "安全审核中";
  }
}

export function formatAuthMethodZh(method: string | null | undefined): string {
  const norm = (method ?? "").trim().toLowerCase();
  switch (norm) {
    case "password":
    case "":
      return "邮箱密码";
    case "google":
      return "Google";
    case "github":
      return "GitHub";
    default:
      return method ?? "邮箱密码";
  }
}

export function formatAppealStateZh(
  state: string | null | undefined,
): { label: string; tone: "brand" | "ok" | "warn" | "danger" | "neutral" } {
  const norm = (state ?? "").trim().toLowerCase();
  switch (norm) {
    case "received":
      return { label: "已受理", tone: "warn" };
    case "pending":
    case "open":
    case "":
      return { label: "待复审", tone: "warn" };
    case "needs_info":
    case "request_info":
      return { label: "待补材料", tone: "warn" };
    case "approved":
    case "restored":
    case "overturned":
      return { label: "已通过", tone: "ok" };
    case "rejected":
    case "dismissed":
    case "upheld":
      return { label: "已驳回", tone: "danger" };
    case "closed":
      return { label: "已结案", tone: "neutral" };
    default:
      return { label: "未知状态", tone: "neutral" };
  }
}

export function isAppealResolvedState(state: string | null | undefined): boolean {
  const norm = (state ?? "").trim().toLowerCase();
  return (
    norm === "upheld" ||
    norm === "overturned" ||
    norm === "closed" ||
    norm === "rejected" ||
    norm === "approved" ||
    norm === "restored" ||
    norm === "dismissed"
  );
}
