import type { BrandMeta } from "@linketic/ui";

export const BRAND_META_STORAGE_KEY = "lk_brand_meta";
const DEFAULT_ADMIN_FAVICON = "/favicon.svg";

export interface BrandBootstrapAssets {
  logo_light_url?: string;
  logo_dark_url?: string;
  favicon_url?: string;
  og_image_url?: string;
  footer_qr_1_url?: string;
  footer_qr_2_url?: string;
}

export interface BrandBootstrapMeta {
  brand_name?: string;
  brand_assets?: BrandBootstrapAssets;
}

type BrandWindow = Window & {
  __LINKETIC_BRAND__?: BrandBootstrapMeta;
};

function sanitizeUrl(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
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

function normalizeBootstrapMeta(raw: unknown): BrandBootstrapMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawName = typeof obj.brand_name === "string" ? obj.brand_name.trim() : "";
  const rawAssets =
    obj.brand_assets && typeof obj.brand_assets === "object"
      ? (obj.brand_assets as Record<string, unknown>)
      : null;

  const assets: BrandBootstrapAssets = {};
  if (rawAssets) {
    const light = sanitizeUrl(rawAssets.logo_light_url);
    const dark = sanitizeUrl(rawAssets.logo_dark_url);
    const fav = sanitizeUrl(rawAssets.favicon_url);
    const og = sanitizeUrl(rawAssets.og_image_url);
    const qr1 = sanitizeUrl(rawAssets.footer_qr_1_url);
    const qr2 = sanitizeUrl(rawAssets.footer_qr_2_url);
    if (light) assets.logo_light_url = light;
    if (dark) assets.logo_dark_url = dark;
    if (fav) assets.favicon_url = fav;
    if (og) assets.og_image_url = og;
    if (qr1) assets.footer_qr_1_url = qr1;
    if (qr2) assets.footer_qr_2_url = qr2;
  }

  if (!rawName && Object.keys(assets).length === 0) {
    return null;
  }

  return {
    brand_name: rawName || "Linketic",
    brand_assets: assets,
  };
}

export function resolveActiveLogoUrl(
  assets?: BrandBootstrapAssets | null,
  theme?: "light" | "dark",
): string | undefined {
  if (!assets) return undefined;
  const currentTheme =
    theme ??
    (typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "dark"
      ? "dark"
      : "light");
  const light = sanitizeUrl(assets.logo_light_url);
  const dark = sanitizeUrl(assets.logo_dark_url);
  return currentTheme === "dark" ? dark || light : light;
}

/** 根据当前主题与品牌资产同步 html[data-has-brand-logo] 与 favicon */
export function applyBrandDomHints(
  assets?: BrandBootstrapAssets | null,
  theme?: "light" | "dark",
): void {
  if (typeof document === "undefined") return;
  const activeLogo = resolveActiveLogoUrl(assets, theme);
  if (activeLogo) {
    document.documentElement.setAttribute("data-has-brand-logo", "1");
  } else {
    document.documentElement.removeAttribute("data-has-brand-logo");
  }

  const fav = sanitizeUrl(assets?.favicon_url);
  const icon = document.head.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (fav) {
    const link = icon ?? document.createElement("link");
    link.rel = "icon";
    if (link.getAttribute("href") !== fav) {
      link.setAttribute("href", fav);
    }
    if (!icon) {
      document.head.appendChild(link);
    }
  } else if (icon && icon.getAttribute("href") !== DEFAULT_ADMIN_FAVICON) {
    icon.setAttribute("href", DEFAULT_ADMIN_FAVICON);
  }
}

/** 第 0 帧同步读取 window.__LINKETIC_BRAND__ 或 localStorage("lk_brand_meta") */
export function readAdminBootstrapBrand(): BrandBootstrapMeta | null {
  if (typeof window === "undefined") return null;
  const win = window as BrandWindow;
  const fromWindow = normalizeBootstrapMeta(win.__LINKETIC_BRAND__);
  if (fromWindow) return fromWindow;

  try {
    const raw = window.localStorage.getItem(BRAND_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = normalizeBootstrapMeta(JSON.parse(raw));
    if (parsed) {
      win.__LINKETIC_BRAND__ = parsed;
      return parsed;
    }
  } catch {
    // 兼容无痕模式或禁存储环境
  }
  return null;
}

export function isSameBrandBootstrapMeta(
  a: BrandBootstrapMeta | null | undefined,
  b: BrandBootstrapMeta | null | undefined,
): boolean {
  if (a === b) return true;
  const normA = normalizeBootstrapMeta(a);
  const normB = normalizeBootstrapMeta(b);
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  const assetsA = normA.brand_assets;
  const assetsB = normB.brand_assets;
  return (
    normA.brand_name === normB.brand_name &&
    (assetsA?.logo_light_url ?? "") === (assetsB?.logo_light_url ?? "") &&
    (assetsA?.logo_dark_url ?? "") === (assetsB?.logo_dark_url ?? "") &&
    (assetsA?.favicon_url ?? "") === (assetsB?.favicon_url ?? "") &&
    (assetsA?.og_image_url ?? "") === (assetsB?.og_image_url ?? "") &&
    (assetsA?.footer_qr_1_url ?? "") === (assetsB?.footer_qr_1_url ?? "") &&
    (assetsA?.footer_qr_2_url ?? "") === (assetsB?.footer_qr_2_url ?? "")
  );
}

/** 同步回写 window.__LINKETIC_BRAND__、localStorage("lk_brand_meta") 与 DOM 零闪烁属性 */
export function syncAdminBootstrapBrand(
  meta: BrandBootstrapMeta | null,
  options?: { emitEvent?: boolean },
): BrandBootstrapMeta {
  const normalized: BrandBootstrapMeta = normalizeBootstrapMeta(meta) ?? {
    brand_name: "Linketic",
    brand_assets: {},
  };

  if (typeof window !== "undefined") {
    const win = window as BrandWindow;
    const prevWindow = normalizeBootstrapMeta(win.__LINKETIC_BRAND__);
    const serialized = JSON.stringify(normalized);
    const winChanged = !isSameBrandBootstrapMeta(prevWindow, normalized);

    let canReadStorage = true;
    let prevStorageRaw: string | null = null;
    try {
      prevStorageRaw = window.localStorage.getItem(BRAND_META_STORAGE_KEY);
    } catch {
      canReadStorage = false;
    }

    const storageChanged = canReadStorage && prevStorageRaw !== serialized;
    const prevStorageMeta = (() => {
      if (!prevStorageRaw) return null;
      try {
        return normalizeBootstrapMeta(JSON.parse(prevStorageRaw));
      } catch {
        return null;
      }
    })();

    const dataChanged =
      winChanged ||
      (canReadStorage && !isSameBrandBootstrapMeta(prevStorageMeta, normalized));

    if (winChanged) {
      win.__LINKETIC_BRAND__ = normalized;
    }
    if (storageChanged) {
      try {
        window.localStorage.setItem(BRAND_META_STORAGE_KEY, serialized);
      } catch {
        // 兼容禁存储环境
      }
    }
    if (winChanged || storageChanged) {
      applyBrandDomHints(normalized.brand_assets);
    }
    if (options?.emitEvent !== false && dataChanged) {
      try {
        window.dispatchEvent(
          new CustomEvent<BrandBootstrapMeta>("lk-admin-brand-updated", { detail: normalized }),
        );
      } catch {
        // 忽略旧环境异常
      }
    }
  }

  return normalized;
}

export function toUiBrandMeta(meta: BrandBootstrapMeta | null): BrandMeta | null {
  if (!meta) return null;
  const ba = meta.brand_assets;
  return {
    brand_name: meta.brand_name || "Linketic",
    brand_assets: ba
      ? {
          logo_light_url: ba.logo_light_url || undefined,
          logo_dark_url: ba.logo_dark_url || undefined,
          favicon_url: ba.favicon_url || undefined,
          og_image_url: ba.og_image_url || undefined,
        }
      : undefined,
  };
}
