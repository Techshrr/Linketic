export type ThemeMode = "light" | "dark";
export type ThemePreference = "system" | "light" | "dark";
export type ThemeScope = "site" | "admin";
export type ThemeChangeSource = "user" | "system" | "policy" | "reset";

export interface SiteAppearancePolicy {
  theme_default: ThemePreference;
  allow_user_theme_switch: boolean;
}

export type ThemeResolutionSource =
  | "policy_locked"
  | "explicit_cookie"
  | "explicit_storage"
  | "legacy_cookie"
  | "legacy_storage"
  | "admin_storage"
  | "policy_default"
  | "system";

export interface ResolveThemeInput {
  scope?: ThemeScope;
  sitePolicy?: unknown;
  explicitCookiePref?: unknown;
  explicitStoragePref?: unknown;
  legacyCookieTheme?: unknown;
  legacyStorageTheme?: unknown;
  adminStoragePref?: unknown;
  prefersDark?: boolean;
}

export interface ResolvedThemeState {
  effectiveTheme: ThemeMode;
  source: ThemeResolutionSource;
  hasExplicitPreference: boolean;
  usesSystem: boolean;
  locked: boolean;
  policy: SiteAppearancePolicy;
}

export type GoogleOneTapPageKey = "home" | "login" | "register";

export const DEFAULT_SITE_APPEARANCE: SiteAppearancePolicy = {
  theme_default: "system",
  allow_user_theme_switch: true,
};

/** 跨子域主题与抑制 Cookie 统一键名（严禁变更既有契约） */
export const SITE_APPEARANCE_STORAGE_KEY = "lk_site_appearance";
export const SITE_THEME_PREF_STORAGE_KEY = "linketic-theme-pref";
export const SITE_THEME_PREF_COOKIE_NAME = "lk_theme_pref";
export const LEGACY_SITE_THEME_STORAGE_KEY = "linketic-theme";
export const LEGACY_SITE_THEME_COOKIE_NAME = "lk_theme";
export const ADMIN_THEME_PREF_STORAGE_KEY = "linketic-admin-theme-pref";
export const THEME_SCOPE_ATTR = "data-lk-theme-scope";
export const ONETAP_SUPPRESS_COOKIE_NAME = "lk_onetap_suppress";

export const THEME_COOKIE_MAX_AGE = 31536000;
export const ONETAP_SUPPRESS_MAX_AGE = 600;
export const THEME_CHANGE_EVENT = "lk-theme-change";

// 常见 PSL 多段二级国家域与主流托管公共后缀集合（对齐 Go 后端 publicsuffix）
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  // 中国及港澳台
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "ac.cn",
  "edu.cn",
  "mil.cn",
  "bj.cn",
  "sh.cn",
  "tj.cn",
  "cq.cn",
  "gd.cn",
  "zj.cn",
  "js.cn",
  "sc.cn",
  "hb.cn",
  "hn.cn",
  "sd.cn",
  "fj.cn",
  "ah.cn",
  "sx.cn",
  "sn.cn",
  "ln.cn",
  "jl.cn",
  "hl.cn",
  "he.cn",
  "ha.cn",
  "jx.cn",
  "gx.cn",
  "hi.cn",
  "gz.cn",
  "yn.cn",
  "xz.cn",
  "gs.cn",
  "qh.cn",
  "nx.cn",
  "xj.cn",
  "nm.cn",
  "com.hk",
  "net.hk",
  "org.hk",
  "edu.hk",
  "gov.hk",
  "idv.hk",
  "com.tw",
  "net.tw",
  "org.tw",
  "edu.tw",
  "gov.tw",
  "idv.tw",
  // 英国 / 欧洲 / 以色列 / 乌克兰 / 俄罗斯 / 欧盟组织域
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "me.uk",
  "net.uk",
  "ltd.uk",
  "plc.uk",
  "com.ua",
  "org.ua",
  "net.ua",
  "com.tr",
  "org.tr",
  "net.tr",
  "com.pl",
  "com.ro",
  "com.pt",
  "com.es",
  "com.gr",
  "com.ru",
  "org.ru",
  "net.ru",
  "co.il",
  "net.il",
  "org.il",
  "eu.org",
  // 日韩 / 澳新 / 东南亚 / 南亚
  "co.jp",
  "ne.jp",
  "or.jp",
  "org.jp",
  "ac.jp",
  "go.jp",
  "gov.jp",
  "lg.jp",
  "ed.jp",
  "gr.jp",
  "ad.jp",
  "co.kr",
  "go.kr",
  "ne.kr",
  "or.kr",
  "ac.kr",
  "mil.kr",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "id.au",
  "asn.au",
  "co.nz",
  "org.nz",
  "net.nz",
  "ac.nz",
  "com.sg",
  "net.sg",
  "org.sg",
  "edu.sg",
  "gov.sg",
  "com.my",
  "net.my",
  "org.my",
  "edu.my",
  "gov.my",
  "co.id",
  "or.id",
  "ac.id",
  "com.ph",
  "net.ph",
  "org.ph",
  "com.vn",
  "net.vn",
  "org.vn",
  "co.th",
  "in.th",
  "ac.th",
  "or.th",
  "co.in",
  "org.in",
  "net.in",
  "ac.in",
  "gov.in",
  "com.pk",
  "com.bd",
  // 美洲 / 中东 / 非洲
  "com.br",
  "net.br",
  "org.br",
  "gov.br",
  "edu.br",
  "com.mx",
  "net.mx",
  "org.mx",
  "com.ar",
  "net.ar",
  "org.ar",
  "com.co",
  "net.co",
  "org.co",
  "com.pe",
  "net.pe",
  "org.pe",
  "com.cl",
  "com.ec",
  "com.uy",
  "com.ve",
  "co.za",
  "net.za",
  "org.za",
  "co.ke",
  "com.eg",
  "com.ng",
  "com.sa",
  "com.ae",
  // 常见公共托管平台域（避免将共享托管后缀误作可写 Cookie 作用域）
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "web.app",
  "firebaseapp.com",
  "cloudfront.net",
  "onrender.com",
  "fly.dev",
  "railway.app",
  "surge.sh",
  "readthedocs.io",
  "herokuapp.com",
  "azurewebsites.net",
  "myshopify.com",
  "blogspot.com",
  "wordpress.com",
]);

const SAFE_SUPPRESS_REASON_RE = /^[a-z0-9_-]{1,32}$/i;
const ACTIVE_ONETAP_SUPPRESS_REASONS = new Set(["logout", "handoff"]);

export type ActiveOneTapSuppressReason = "logout" | "handoff";

/** 动态推导跨子域共享 Cookie 作用域（不含硬编码域名，本机/.localhost/IP/单标签返回空串） */
export function deriveSharedCookieDomain(hostname?: string | null): string {
  if (!hostname) return "";
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (
    !clean ||
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.includes(":") ||
    clean.startsWith("[") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)
  ) {
    return "";
  }
  const labels = clean.split(".").filter(Boolean);
  if (labels.length < 2) return "";
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? `.${labels.slice(-3).join(".")}` : "";
  }
  return `.${lastTwo}`;
}

export const resolveSharedCookieDomain = deriveSharedCookieDomain;

/** 写入跨子域共享 Cookie（仅非本机/IP/单标签附带 Domain，HTTPS 下强制附带 Secure） */
export function writeSharedCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  options?: { hostname?: string; protocol?: string },
): void {
  if (typeof document === "undefined") return;
  try {
    const hostname =
      options?.hostname ?? (typeof window !== "undefined" ? window.location.hostname : "");
    const protocol =
      options?.protocol ?? (typeof window !== "undefined" ? window.location.protocol : "");
    const shared = deriveSharedCookieDomain(hostname);
    const domainPart = shared ? `; Domain=${shared}` : "";
    const securePart = protocol === "https:" ? "; Secure" : "";
    const encoded = encodeURIComponent(value);
    document.cookie = `${name}=${encoded}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${domainPart}${securePart}`;
  } catch {
    // 忽略受限 Cookie 环境
  }
}

/** 同时过期当前域与共享父域 Cookie（HTTPS 下强制附带 Secure） */
export function expireSharedCookie(
  name: string,
  options?: { hostname?: string; protocol?: string },
): void {
  if (typeof document === "undefined") return;
  try {
    const hostname =
      options?.hostname ?? (typeof window !== "undefined" ? window.location.hostname : "");
    const protocol =
      options?.protocol ?? (typeof window !== "undefined" ? window.location.protocol : "");
    const securePart = protocol === "https:" ? "; Secure" : "";
    const base = `${name}=; Path=/; Max-Age=0; SameSite=Lax${securePart}`;
    document.cookie = base;
    const shared = deriveSharedCookieDomain(hostname);
    if (shared) {
      document.cookie = `${base}; Domain=${shared}`;
    }
  } catch {
    // 忽略受限 Cookie 环境
  }
}

export function normalizeThemeMode(raw: unknown): ThemeMode | null {
  return raw === "light" || raw === "dark" ? raw : null;
}

export function normalizeThemePreference(raw: unknown): ThemePreference {
  return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
}

/** 归一化站点外观策略：未知值一律安全回落 system / true */
export function normalizeSiteAppearancePolicy(raw: unknown): SiteAppearancePolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_SITE_APPEARANCE };
  }
  const obj = raw as Record<string, unknown>;
  const theme_default = normalizeThemePreference(obj.theme_default);
  const allow_user_theme_switch =
    typeof obj.allow_user_theme_switch === "boolean"
      ? obj.allow_user_theme_switch
      : DEFAULT_SITE_APPEARANCE.allow_user_theme_switch;
  return { theme_default, allow_user_theme_switch };
}

/** 从 Cookie 头字符串安全提取指定键值（无匹配返回 null） */
export function parseCookieValue(cookieHeader: string, name: string): string | null {
  if (!cookieHeader || !name) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)(?:;|$)`));
  if (!match || typeof match[1] !== "string") return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

/**
 * 统一纯函数主题解析器：
 * - admin：独立读 linketic-admin-theme-pref，不受站点锁定影响；无显式偏好则跟随系统
 * - site（锁定）：仅按 policy.theme_default（system 时跟随系统），绝不抹除已存偏好
 * - site（解锁）：lk_theme_pref Cookie > linketic-theme-pref localStorage > 旧 lk_theme Cookie > 旧 linketic-theme localStorage > policy.theme_default > matchMedia
 */
export function resolveThemeState(input: ResolveThemeInput): ResolvedThemeState {
  const scope: ThemeScope = input.scope === "admin" ? "admin" : "site";
  const policy = normalizeSiteAppearancePolicy(input.sitePolicy);
  const prefersDark = Boolean(input.prefersDark);
  const systemMode: ThemeMode = prefersDark ? "dark" : "light";

  if (scope === "admin") {
    const adminPref = normalizeThemeMode(input.adminStoragePref);
    if (adminPref) {
      return {
        effectiveTheme: adminPref,
        source: "admin_storage",
        hasExplicitPreference: true,
        usesSystem: false,
        locked: false,
        policy,
      };
    }
    return {
      effectiveTheme: systemMode,
      source: "system",
      hasExplicitPreference: false,
      usesSystem: true,
      locked: false,
      policy,
    };
  }

  const explicitCookie = normalizeThemeMode(input.explicitCookiePref);
  const explicitStorage = normalizeThemeMode(input.explicitStoragePref);
  const legacyCookie = normalizeThemeMode(input.legacyCookieTheme);
  const legacyStorage = normalizeThemeMode(input.legacyStorageTheme);
  const hasExplicitPreference = Boolean(
    explicitCookie || explicitStorage || legacyCookie || legacyStorage,
  );

  if (!policy.allow_user_theme_switch) {
    const usesSystem = policy.theme_default === "system";
    return {
      effectiveTheme: usesSystem ? systemMode : (policy.theme_default as ThemeMode),
      source: "policy_locked",
      hasExplicitPreference,
      usesSystem,
      locked: true,
      policy,
    };
  }

  if (explicitCookie) {
    return {
      effectiveTheme: explicitCookie,
      source: "explicit_cookie",
      hasExplicitPreference: true,
      usesSystem: false,
      locked: false,
      policy,
    };
  }
  if (explicitStorage) {
    return {
      effectiveTheme: explicitStorage,
      source: "explicit_storage",
      hasExplicitPreference: true,
      usesSystem: false,
      locked: false,
      policy,
    };
  }
  // 旧键仅作兼容读；若与旧 localStorage 矛盾，仅读取共享 lk_theme Cookie 且不升级写入新键
  if (legacyCookie) {
    return {
      effectiveTheme: legacyCookie,
      source: "legacy_cookie",
      hasExplicitPreference: true,
      usesSystem: false,
      locked: false,
      policy,
    };
  }
  if (legacyStorage) {
    return {
      effectiveTheme: legacyStorage,
      source: "legacy_storage",
      hasExplicitPreference: true,
      usesSystem: false,
      locked: false,
      policy,
    };
  }
  if (policy.theme_default === "light" || policy.theme_default === "dark") {
    return {
      effectiveTheme: policy.theme_default,
      source: "policy_default",
      hasExplicitPreference: false,
      usesSystem: false,
      locked: false,
      policy,
    };
  }
  return {
    effectiveTheme: systemMode,
    source: "system",
    hasExplicitPreference: false,
    usesSystem: true,
    locked: false,
    policy,
  };
}

/** 校验某页面是否允许展示 Google One Tap（兼容缺字段时 enable_google_onetap===true 仅视作含 home） */
export function isGoogleOneTapPageEnabled(
  meta: { google_onetap_pages?: unknown; enable_google_onetap?: unknown } | null | undefined,
  page: GoogleOneTapPageKey,
): boolean {
  if (!meta || typeof meta !== "object") return false;
  if (meta.enable_google_onetap !== true) return false;
  if (Array.isArray(meta.google_onetap_pages)) {
    return meta.google_onetap_pages.includes(page);
  }
  return page === "home";
}

function safeReadLocalStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteLocalStorage(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 忽略禁存储环境
  }
}

function safeRemoveLocalStorage(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 忽略禁存储环境
  }
}

function safeReadCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  try {
    return parseCookieValue(document.cookie || "", name);
  } catch {
    return null;
  }
}

function safeWriteSharedCookie(name: string, value: string, maxAgeSeconds: number): void {
  if (typeof window === "undefined") return;
  writeSharedCookie(name, value, maxAgeSeconds);
}

function safeExpireCookie(name: string): void {
  if (typeof window === "undefined") return;
  expireSharedCookie(name);
}

export function detectThemeScope(): ThemeScope {
  if (typeof document === "undefined") return "site";
  try {
    return document.documentElement.getAttribute(THEME_SCOPE_ATTR) === "admin"
      ? "admin"
      : "site";
  } catch {
    return "site";
  }
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  } catch {
    return false;
  }
}

type BrandWindowWithAppearance = Window & {
  __LINKETIC_BRAND__?: Record<string, unknown>;
};

/** 从 bootstrap 注入对象或本地缓存读取站点外观策略 */
export function readCachedSiteAppearancePolicy(): SiteAppearancePolicy {
  if (typeof window === "undefined") return { ...DEFAULT_SITE_APPEARANCE };
  try {
    const injected = (window as BrandWindowWithAppearance).__LINKETIC_BRAND__?.site_appearance;
    if (injected && typeof injected === "object") {
      return normalizeSiteAppearancePolicy(injected);
    }
  } catch {
    // 忽略读取异常
  }
  const raw = safeReadLocalStorage(SITE_APPEARANCE_STORAGE_KEY);
  if (raw) {
    try {
      return normalizeSiteAppearancePolicy(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SITE_APPEARANCE };
    }
  }
  return { ...DEFAULT_SITE_APPEARANCE };
}

/** 缓存站点外观策略到 localStorage 与 window.__LINKETIC_BRAND__（不触碰用户偏好） */
export function writeCachedSiteAppearancePolicy(policy: unknown): SiteAppearancePolicy {
  const normalized = normalizeSiteAppearancePolicy(policy);
  if (typeof window === "undefined") return normalized;
  safeWriteLocalStorage(SITE_APPEARANCE_STORAGE_KEY, JSON.stringify(normalized));
  try {
    const win = window as BrandWindowWithAppearance;
    const prev =
      win.__LINKETIC_BRAND__ && typeof win.__LINKETIC_BRAND__ === "object"
        ? win.__LINKETIC_BRAND__
        : {};
    win.__LINKETIC_BRAND__ = { ...prev, site_appearance: normalized };
  } catch {
    // 忽略写入异常
  }
  return normalized;
}

/** 读取当前浏览器环境完整主题解析结果（绝不把自动解析值写入偏好存储） */
export function readResolvedThemeState(
  scope?: ThemeScope,
  sitePolicyOverride?: unknown,
): ResolvedThemeState {
  const effectiveScope = scope ?? detectThemeScope();
  const sitePolicy =
    sitePolicyOverride !== undefined ? sitePolicyOverride : readCachedSiteAppearancePolicy();
  return resolveThemeState({
    scope: effectiveScope,
    sitePolicy,
    explicitCookiePref: safeReadCookie(SITE_THEME_PREF_COOKIE_NAME),
    explicitStoragePref: safeReadLocalStorage(SITE_THEME_PREF_STORAGE_KEY),
    legacyCookieTheme: safeReadCookie(LEGACY_SITE_THEME_COOKIE_NAME),
    legacyStorageTheme: safeReadLocalStorage(LEGACY_SITE_THEME_STORAGE_KEY),
    adminStoragePref: safeReadLocalStorage(ADMIN_THEME_PREF_STORAGE_KEY),
    prefersDark: getSystemPrefersDark(),
  });
}

/** 仅更新 DOM data-theme 并可选派发带来源标记的变更事件，绝不持久化任何偏好 */
export function applyDocumentTheme(
  theme: ThemeMode,
  emitEvent = true,
  source: ThemeChangeSource = "system",
): void {
  if (typeof document !== "undefined") {
    try {
      document.documentElement.setAttribute("data-theme", theme);
    } catch {
      // 忽略受限文档环境
    }
  }
  if (emitEvent && typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT, { detail: { theme, source } }));
    } catch {
      // 忽略事件派发异常
    }
  }
}

/** 仅在用户显式手动切换时写入对应域的偏好存储 */
export function saveExplicitUserTheme(theme: ThemeMode, scope?: ThemeScope): void {
  const effectiveScope = scope ?? detectThemeScope();
  if (effectiveScope === "admin") {
    safeWriteLocalStorage(ADMIN_THEME_PREF_STORAGE_KEY, theme);
    return;
  }
  safeWriteLocalStorage(SITE_THEME_PREF_STORAGE_KEY, theme);
  safeWriteSharedCookie(SITE_THEME_PREF_COOKIE_NAME, theme, THEME_COOKIE_MAX_AGE);
}

/** 重置用户显式偏好：站点范围同时清除新旧键（host-only 与共享域 Cookie） */
export function clearExplicitUserTheme(scope?: ThemeScope): void {
  const effectiveScope = scope ?? detectThemeScope();
  if (effectiveScope === "admin") {
    safeRemoveLocalStorage(ADMIN_THEME_PREF_STORAGE_KEY);
    return;
  }
  safeRemoveLocalStorage(SITE_THEME_PREF_STORAGE_KEY);
  safeRemoveLocalStorage(LEGACY_SITE_THEME_STORAGE_KEY);
  safeExpireCookie(SITE_THEME_PREF_COOKIE_NAME);
  safeExpireCookie(LEGACY_SITE_THEME_COOKIE_NAME);
}

/** 向后兼容导出：显式写入跨子域主题偏好 Cookie（lk_theme_pref） */
export function syncThemeCookie(theme: ThemeMode): void {
  safeWriteSharedCookie(SITE_THEME_PREF_COOKIE_NAME, theme, THEME_COOKIE_MAX_AGE);
}

/** 向后兼容导出：读取当前有效主题（不写入偏好存储） */
export function readSyncedTheme(scope?: ThemeScope, sitePolicyOverride?: unknown): ThemeMode {
  return readResolvedThemeState(scope, sitePolicyOverride).effectiveTheme;
}

/** 读取跨子域 One Tap 有效抑制原因（仅认可 logout / handoff；旧版 dismiss 视为无效） */
export function readOneTapSuppressReason(cookieHeader?: string): string | null {
  const raw =
    cookieHeader !== undefined
      ? parseCookieValue(cookieHeader, ONETAP_SUPPRESS_COOKIE_NAME)
      : safeReadCookie(ONETAP_SUPPRESS_COOKIE_NAME);
  if (!raw || !SAFE_SUPPRESS_REASON_RE.test(raw)) return null;
  const normalized = raw.toLowerCase();
  return ACTIVE_ONETAP_SUPPRESS_REASONS.has(normalized) ? normalized : null;
}

export function isOneTapSuppressed(cookieHeader?: string): boolean {
  if (cookieHeader === undefined) {
    const raw = safeReadCookie(ONETAP_SUPPRESS_COOKIE_NAME);
    if (raw && raw.trim().toLowerCase() === "dismiss") {
      // 主动清理旧版本遗留的跨子域 dismiss 自锁 Cookie
      clearOneTapSuppressCookie();
      return false;
    }
  }
  return readOneTapSuppressReason(cookieHeader) !== null;
}

/** 写入 One Tap 跨子域短时抑制 Cookie（仅接受 logout / handoff，默认 600 秒） */
export function setOneTapSuppressCookie(
  reason: ActiveOneTapSuppressReason,
  maxAgeSeconds = ONETAP_SUPPRESS_MAX_AGE,
): void {
  const cleaned = reason.trim().toLowerCase();
  if (!ACTIVE_ONETAP_SUPPRESS_REASONS.has(cleaned)) return;
  const safeMaxAge =
    Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0
      ? Math.min(3600, Math.round(maxAgeSeconds))
      : ONETAP_SUPPRESS_MAX_AGE;
  safeWriteSharedCookie(ONETAP_SUPPRESS_COOKIE_NAME, cleaned, safeMaxAge);
}

export function clearOneTapSuppressCookie(): void {
  safeExpireCookie(ONETAP_SUPPRESS_COOKIE_NAME);
}
