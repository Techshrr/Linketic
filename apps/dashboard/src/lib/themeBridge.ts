/**
 * 控制台主题首屏策略桥接与跨子域 Cookie 工具（与 packages/ui theme 契约完全对齐）。
 * - 策略缓存：localStorage("lk_site_appearance")
 * - 显式用户选择：Cookie lk_theme_pref > localStorage("linketic-theme-pref")
 * - 旧键 lk_theme / linketic-theme：仅兼容读，绝不将自动解析色回写为手选值
 * - 锁定时按 theme_default（system 跟随系统）应用 data-theme，且绝不删除用户已存偏好
 */

export type ThemeResolved = "light" | "dark";
export type ThemeDefaultSetting = "system" | "light" | "dark";

export interface SiteAppearancePolicy {
  theme_default: ThemeDefaultSetting;
  allow_user_theme_switch: boolean;
}

export const SITE_APPEARANCE_STORAGE_KEY = "lk_site_appearance";
export const THEME_PREF_COOKIE_NAME = "lk_theme_pref";
export const THEME_PREF_STORAGE_KEY = "linketic-theme-pref";
export const LEGACY_THEME_COOKIE_NAME = "lk_theme";
export const LEGACY_THEME_STORAGE_KEY = "linketic-theme";
export const THEME_PREF_COOKIE_MAX_AGE = 31_536_000;
export const THEME_POLICY_EVENT = "lk-site-appearance-change";

const DEFAULT_APPEARANCE: SiteAppearancePolicy = {
  theme_default: "system",
  allow_user_theme_switch: true,
};

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "co.jp",
  "co.kr",
  "com.au",
  "net.au",
  "com.sg",
]);

function isIpAddress(host: string): boolean {
  if (!host) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(":")) return true;
  return false;
}

/**
 * 计算同站共享 Cookie Domain 属性。
 * 仅在非 localhost / 非 IP / 存在合法父域时返回 `; Domain=.xxx`。
 */
export function resolveSharedCookieDomain(hostname?: string): string {
  const host = (
    hostname ?? (typeof window !== "undefined" ? window.location.hostname : "")
  )
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");

  if (!host || host === "localhost" || host.endsWith(".localhost") || isIpAddress(host)) {
    return "";
  }
  if (host === "linketic.com" || host.endsWith(".linketic.com")) {
    return ".linketic.com";
  }

  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return "";

  const tail2 = parts.slice(-2).join(".");
  if (MULTI_PART_PUBLIC_SUFFIXES.has(tail2)) {
    if (parts.length < 3) return "";
    return `.${parts.slice(-3).join(".")}`;
  }
  return `.${tail2}`;
}

export function normalizeThemeDefault(raw: unknown): ThemeDefaultSetting {
  return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
}

export function normalizeSiteAppearance(input: unknown): SiteAppearancePolicy {
  if (!input || typeof input !== "object") {
    return { ...DEFAULT_APPEARANCE };
  }
  const obj = input as {
    site_appearance?: unknown;
    theme_default?: unknown;
    allow_user_theme_switch?: unknown;
  };
  const nested =
    obj.site_appearance && typeof obj.site_appearance === "object"
      ? (obj.site_appearance as {
          theme_default?: unknown;
          allow_user_theme_switch?: unknown;
        })
      : obj;

  return {
    theme_default: normalizeThemeDefault(nested.theme_default),
    allow_user_theme_switch: nested.allow_user_theme_switch !== false,
  };
}

function readCookieValue(name: string): string | null {
  if (typeof document === "undefined") return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)(?:;|$)`));
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

function writeCookie(name: string, value: string, maxAgeSeconds: number): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const domain = resolveSharedCookieDomain(window.location.hostname);
  const domainAttr = domain ? `; Domain=${domain}` : "";
  const encoded = encodeURIComponent(value);
  document.cookie = `${name}=${encoded}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${domainAttr}`;
}

function expireCookie(name: string): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
  const domain = resolveSharedCookieDomain(window.location.hostname);
  if (domain) {
    document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax; Domain=${domain}`;
  }
}

export function readSiteAppearance(): SiteAppearancePolicy {
  if (typeof window === "undefined") return { ...DEFAULT_APPEARANCE };
  const winBrand = (window as Window & { __LINKETIC_BRAND__?: { site_appearance?: unknown } })
    .__LINKETIC_BRAND__;
  if (winBrand?.site_appearance && typeof winBrand.site_appearance === "object") {
    return normalizeSiteAppearance(winBrand.site_appearance);
  }
  try {
    const raw = window.localStorage.getItem(SITE_APPEARANCE_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      return normalizeSiteAppearance(parsed);
    }
  } catch {
    // 忽略禁用 Web Storage 的环境
  }
  return { ...DEFAULT_APPEARANCE };
}

export function persistSiteAppearance(policy: SiteAppearancePolicy): void {
  if (typeof window === "undefined") return;
  const normalized = normalizeSiteAppearance(policy);
  try {
    window.localStorage.setItem(SITE_APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 忽略禁用 Web Storage 的环境
  }
  const win = window as Window & {
    __LINKETIC_BRAND__?: { site_appearance?: SiteAppearancePolicy; [key: string]: unknown };
  };
  win.__LINKETIC_BRAND__ = {
    ...(win.__LINKETIC_BRAND__ && typeof win.__LINKETIC_BRAND__ === "object"
      ? win.__LINKETIC_BRAND__
      : {}),
    site_appearance: normalized,
  };
  window.dispatchEvent(new CustomEvent(THEME_POLICY_EVENT, { detail: normalized }));
}

function parseThemeValue(raw: string | null | undefined): ThemeResolved | null {
  return raw === "light" || raw === "dark" ? raw : null;
}

/**
 * 读取显式用户主题偏好：
 * Cookie lk_theme_pref > localStorage("linketic-theme-pref") > 兼容读 lk_theme > 兼容读 linketic-theme
 */
export function readExplicitThemePref(): ThemeResolved | null {
  const newCookie = parseThemeValue(readCookieValue(THEME_PREF_COOKIE_NAME));
  if (newCookie) return newCookie;

  if (typeof window !== "undefined") {
    try {
      const newStorage = parseThemeValue(window.localStorage.getItem(THEME_PREF_STORAGE_KEY));
      if (newStorage) return newStorage;
    } catch {
      // 忽略禁用存储
    }
  }

  const legacyCookie = parseThemeValue(readCookieValue(LEGACY_THEME_COOKIE_NAME));
  if (legacyCookie) return legacyCookie;

  if (typeof window !== "undefined") {
    try {
      const legacyStorage = parseThemeValue(window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY));
      if (legacyStorage) return legacyStorage;
    } catch {
      // 忽略禁用存储
    }
  }

  return null;
}

/** 仅在用户主动切换时持久化显式主题偏好（绝不用于自动色回写） */
export function writeExplicitThemePref(pref: ThemeResolved): void {
  writeCookie(THEME_PREF_COOKIE_NAME, pref, THEME_PREF_COOKIE_MAX_AGE);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_PREF_STORAGE_KEY, pref);
    } catch {
      // 忽略禁用存储
    }
  }
}

/** 仅在用户主动点击「恢复站点默认」时清除显式偏好与旧键 */
export function clearExplicitThemePref(): void {
  expireCookie(THEME_PREF_COOKIE_NAME);
  expireCookie(LEGACY_THEME_COOKIE_NAME);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(THEME_PREF_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
    } catch {
      // 忽略禁用存储
    }
  }
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(prefers-color-scheme: dark)").matches);
}

/** 计算当前应应用的主题；锁定时忽略显式偏好但不删除存储 */
export function resolveEffectiveTheme(
  policy: SiteAppearancePolicy,
  explicitPref: ThemeResolved | null,
  prefersDark: boolean,
): ThemeResolved {
  if (policy.allow_user_theme_switch && (explicitPref === "light" || explicitPref === "dark")) {
    return explicitPref;
  }
  if (policy.theme_default === "light" || policy.theme_default === "dark") {
    return policy.theme_default;
  }
  return prefersDark ? "dark" : "light";
}

/**
 * 仅更新 DOM data-theme 属性，绝不把自动色回写到 Cookie 或 localStorage，
 * 也不会派发用户手选 lk-theme-change 事件（BrandAssetsProvider 通过 MutationObserver 自动同步）。
 */
export function applyResolvedTheme(theme: ThemeResolved): void {
  if (typeof document === "undefined") return;
  if (document.documentElement.getAttribute("data-theme") !== theme) {
    document.documentElement.setAttribute("data-theme", theme);
  }
}

/** 监听操作系统明暗偏好变化并返回卸载清理函数 */
export function subscribeSystemTheme(onChange: (prefersDark: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = (event: MediaQueryListEvent) => {
    onChange(event.matches);
  };
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }
  // 兼容旧版 Safari
  const legacyMq = mq as MediaQueryList & {
    addListener?: (cb: (e: MediaQueryListEvent) => void) => void;
    removeListener?: (cb: (e: MediaQueryListEvent) => void) => void;
  };
  legacyMq.addListener?.(handler);
  return () => legacyMq.removeListener?.(handler);
}

/** 供 /api/v1/meta 到达后同步策略并应用主题（绝不抹除已存用户偏好） */
export function syncAppearanceFromMeta(
  meta: {
    theme_default?: unknown;
    allow_user_theme_switch?: unknown;
    site_appearance?: unknown;
  } | null | undefined,
): SiteAppearancePolicy {
  const policy = normalizeSiteAppearance(meta);
  persistSiteAppearance(policy);
  const explicit = readExplicitThemePref();
  const effective = resolveEffectiveTheme(policy, explicit, getSystemPrefersDark());
  applyResolvedTheme(effective);
  return policy;
}
