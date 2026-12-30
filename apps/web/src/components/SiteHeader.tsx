import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  BrandAssetsProvider,
  BrandMark,
  ChevronDown,
  Icon,
  Menu,
  Moon,
  Sun,
  X,
  type BrandMeta,
  type IconName,
} from "@linketic/ui";

import {
  fetchPublicMeta,
  readBootPublicMeta,
  resolveSafeAppOrigin,
  sanitizePublicUrl,
  type PublicMetaConfig,
} from "../lib/meta";
import {
  deriveSharedCookieDomain,
  getDashboardHref,
  getUserDisplayMeta,
  useAuthSession,
} from "../lib/session";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface SiteHeaderProps {
  currentPath: string;
  appOrigin: string;
  heroOverDark?: boolean;
}

interface ProductNavCard {
  href: string;
  label: string;
  desc: string;
  icon: IconName;
  tone: "blue" | "green" | "amber" | "purple";
}

const PRODUCT_CARDS: readonly ProductNavCard[] = [
  {
    href: "/products/links",
    label: "短网址与二维码",
    desc: "动态 302 路由、访问密码与有效期控制，海报印刷后改目标无需换码。",
    icon: "url",
    tone: "blue",
  },
  {
    href: "/products/files",
    label: "受控文件分发",
    desc: "单文件最高 5 GB 分片直传、安全扫描与外链独立撤回，原文件不丢失。",
    icon: "file",
    tone: "green",
  },
  {
    href: "/products/text",
    label: "文本与阅后即焚",
    desc: "AES 加密留存配置、日志与口令，防网关误触预取，首次确认后即刻销毁。",
    icon: "text",
    tone: "amber",
  },
  {
    href: "/products/bio",
    label: "创作者个人主页",
    desc: "6 类模块自由编排、明暗双主题与草稿隔离发布，支持绑定自有品牌域名。",
    icon: "bio",
    tone: "purple",
  },
];

const SOLUTION_LINKS = [
  { href: "/solutions/teams", label: "团队协作" },
  { href: "/solutions/developers", label: "开发者" },
  { href: "/solutions/creators", label: "创作者" },
] as const;

interface ResolvedHeaderNavItem {
  label: string;
  href: string;
  new_tab?: boolean;
  prefixes: readonly string[];
}

const DEFAULT_NAV_ITEMS: readonly ResolvedHeaderNavItem[] = [
  { href: "/pricing", label: "定价", prefixes: ["/pricing"] },
  { href: "/developers", label: "开发者", prefixes: ["/developers", "/docs"] },
  { href: "/help", label: "帮助", prefixes: ["/help"] },
];

const ANNOUNCEMENT_DISMISS_PREFIX = "lk-announcement-dismissed:";
const BRAND_META_STORAGE_KEY = "lk_brand_meta";
const THEME_STORAGE_KEY = "linketic-theme";
const THEME_COOKIE_NAME = "lk_theme";
const THEME_COOKIE_MAX_AGE = 31536000;
const THEME_SWITCH_ATTR = "data-theme-switching";
const THEME_SWITCH_DURATION_MS = 260;

type BrandGlobalWindow = Window & {
  __LINKETIC_BRAND__?: unknown;
};

function normalizeRawBrandMeta(raw: unknown): BrandMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const brandName =
    typeof obj.brand_name === "string" && obj.brand_name.trim()
      ? obj.brand_name.trim()
      : undefined;
  const nested =
    obj.brand_assets && typeof obj.brand_assets === "object"
      ? (obj.brand_assets as Record<string, unknown>)
      : obj;
  const assets = {
    logo_light_url: sanitizePublicUrl(
      typeof nested.logo_light_url === "string" ? nested.logo_light_url : undefined,
    ),
    logo_dark_url: sanitizePublicUrl(
      typeof nested.logo_dark_url === "string" ? nested.logo_dark_url : undefined,
    ),
    favicon_url: sanitizePublicUrl(
      typeof nested.favicon_url === "string" ? nested.favicon_url : undefined,
    ),
    og_image_url: sanitizePublicUrl(
      typeof nested.og_image_url === "string" ? nested.og_image_url : undefined,
    ),
  };
  if (
    !brandName &&
    !assets.logo_light_url &&
    !assets.logo_dark_url &&
    !assets.favicon_url &&
    !assets.og_image_url
  ) {
    return null;
  }
  return { brand_name: brandName, brand_assets: assets };
}

function readInitialBrandMeta(): BrandMeta | null {
  if (typeof window === "undefined") return null;
  try {
    const injected = normalizeRawBrandMeta((window as BrandGlobalWindow).__LINKETIC_BRAND__);
    if (injected) {
      return injected;
    }
  } catch {
    // 忽略读取异常
  }
  try {
    const raw = window.localStorage.getItem(BRAND_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = normalizeRawBrandMeta(JSON.parse(raw));
    if (parsed) {
      return parsed;
    }
  } catch {
    // 忽略禁用存储环境
  }
  return null;
}

function writeBrandMetaCache(next: BrandMeta): void {
  if (typeof window === "undefined") return;
  try {
    (window as BrandGlobalWindow).__LINKETIC_BRAND__ = next;
  } catch {
    // 忽略写入异常
  }
  try {
    window.localStorage.setItem(BRAND_META_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略禁用存储环境
  }
}

function syncBrandLogoFlag(meta: BrandMeta | null): void {
  if (typeof document === "undefined") return;
  const theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const lightUrl = sanitizePublicUrl(meta?.brand_assets?.logo_light_url);
  const darkUrl = sanitizePublicUrl(meta?.brand_assets?.logo_dark_url);
  const activeUrl = theme === "dark" ? darkUrl || lightUrl : lightUrl;
  if (activeUrl) {
    document.documentElement.setAttribute("data-has-brand-logo", "1");
  } else {
    document.documentElement.removeAttribute("data-has-brand-logo");
  }
}

type ThemeMode = "light" | "dark";
type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => { finished: Promise<void> };
};

let themeSwitchTimer: number | null = null;

function readSiteCookieTheme(): ThemeMode | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${THEME_COOKIE_NAME}=(light|dark)(?:;|$)`));
  return match?.[1] === "dark" || match?.[1] === "light" ? match[1] : null;
}

function writeSiteThemeCookie(theme: ThemeMode): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const shared = deriveSharedCookieDomain(window.location.hostname);
  const domainPart = shared ? `; Domain=${shared}` : "";
  document.cookie = `${THEME_COOKIE_NAME}=${theme}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE}; SameSite=Lax${domainPart}`;
}

/**
 * 官网主题读取（严格与 BaseLayout 内联脚本优先级一致）：
 * localStorage > Cookie > DOM data-theme > 系统偏好，杜绝陈旧 Cookie 导致刷新回弹或图标错位。
 */
function readSiteTheme(): ThemeMode {
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // 忽略禁用存储的浏览器环境
    }
  }
  const fromCookie = readSiteCookieTheme();
  if (fromCookie) return fromCookie;
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") return attr;
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function persistSiteTheme(next: ThemeMode): void {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", next);
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // 忽略禁用存储的浏览器环境
    }
  }
  writeSiteThemeCookie(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("lk-theme-change", { detail: { theme: next } }));
  }
}

function SiteThemeToggle({ className }: { className?: string }) {
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const synced = readSiteTheme();
    setTheme(synced);
    document.documentElement.setAttribute("data-theme", synced);
    writeSiteThemeCookie(synced);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, synced);
    } catch {
      // 忽略存储限制
    }
    setMounted(true);

    const onThemeChange = (event: Event) => {
      const next = (event as CustomEvent<{ theme?: unknown }>).detail?.theme;
      if (next === "dark" || next === "light") setTheme(next);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      if (event.newValue === "dark" || event.newValue === "light") {
        document.documentElement.setAttribute("data-theme", event.newValue);
        writeSiteThemeCookie(event.newValue);
        setTheme(event.newValue);
      }
    };

    const observer = new MutationObserver(() => {
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "dark" || attr === "light") {
        setTheme((prev) => (prev === attr ? prev : attr));
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    window.addEventListener("lk-theme-change", onThemeChange);
    window.addEventListener("storage", onStorage);
    return () => {
      observer.disconnect();
      window.removeEventListener("lk-theme-change", onThemeChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const toggle = () => {
    const current = readSiteTheme();
    const next: ThemeMode = current === "dark" ? "light" : "dark";
    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const doc = document as DocumentWithViewTransition;

    if (reducedMotion) {
      persistSiteTheme(next);
      setTheme(next);
      return;
    }

    if (typeof doc.startViewTransition === "function") {
      try {
        doc.documentElement.removeAttribute(THEME_SWITCH_ATTR);
        const transition = doc.startViewTransition(() => {
          flushSync(() => {
            persistSiteTheme(next);
            setTheme(next);
          });
        });
        void transition.finished.catch(() => {
          // 忽略快速连续切换导致的中断异常
        });
        return;
      } catch {
        // 回退至属性平滑过渡
      }
    }

    if (themeSwitchTimer !== null) window.clearTimeout(themeSwitchTimer);
    doc.documentElement.setAttribute(THEME_SWITCH_ATTR, "true");
    themeSwitchTimer = window.setTimeout(() => {
      doc.documentElement.removeAttribute(THEME_SWITCH_ATTR);
      themeSwitchTimer = null;
    }, THEME_SWITCH_DURATION_MS);
    persistSiteTheme(next);
    setTheme(next);
  };

  const isDark = mounted && theme === "dark";
  const label = isDark ? "切换为亮色主题" : "切换为暗色主题";

  return (
    <button
      type="button"
      className={className ? `lk-icon-btn lk-theme-toggle ${className}` : "lk-icon-btn lk-theme-toggle"}
      onClick={toggle}
      aria-label={label}
      title={label}
      aria-pressed={mounted ? isDark : undefined}
    >
      <span className="lk-theme-icon-stack" aria-hidden="true">
        <Sun
          size={18}
          strokeWidth={1.8}
          className="lk-theme-icon lk-theme-icon-sun"
          data-active={isDark ? "true" : "false"}
        />
        <Moon
          size={18}
          strokeWidth={1.8}
          className="lk-theme-icon lk-theme-icon-moon"
          data-active={isDark ? "false" : "true"}
        />
      </span>
    </button>
  );
}

function hashNoticeKey(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${ANNOUNCEMENT_DISMISS_PREFIX}${h.toString(36)}`;
}

function SiteHeaderInner({
  currentPath,
  appOrigin,
  heroOverDark = false,
  onBrandMetaSynced,
}: SiteHeaderProps & { onBrandMetaSynced?: (next: BrandMeta) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [megaOpen, setMegaOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const [meta, setMeta] = useState<PublicMetaConfig | null>(null);
  const [announcementDismissed, setAnnouncementDismissed] = useState(false);

  const megaRef = useRef<HTMLDivElement>(null);
  const bannersRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const megaOpenedByRef = useRef<"hover" | "click" | null>(null);

  const applyMeta = (data: PublicMetaConfig) => {
    setMeta(data);
    setEffectiveAppOrigin(resolveSafeAppOrigin(data.app_origin || appOrigin));
    const nextBrand: BrandMeta = {
      brand_name:
        typeof data.brand_name === "string" && data.brand_name.trim()
          ? data.brand_name.trim()
          : undefined,
      brand_assets: data.brand_assets
        ? {
            logo_light_url: sanitizePublicUrl(data.brand_assets.logo_light_url),
            logo_dark_url: sanitizePublicUrl(data.brand_assets.logo_dark_url),
            favicon_url: sanitizePublicUrl(data.brand_assets.favicon_url),
            og_image_url: sanitizePublicUrl(data.brand_assets.og_image_url),
          }
        : {},
    };
    writeBrandMetaCache(nextBrand);
    syncBrandLogoFlag(nextBrand);
    onBrandMetaSynced?.(nextBrand);
    const text = typeof data.announcement_text === "string" ? data.announcement_text.trim() : "";
    if (text) {
      try {
        setAnnouncementDismissed(window.sessionStorage.getItem(hashNoticeKey(text)) === "1");
      } catch {
        setAnnouncementDismissed(false);
      }
    }
  };

  useIsomorphicLayoutEffect(() => {
    const bootMeta = readBootPublicMeta();
    setEffectiveAppOrigin(resolveSafeAppOrigin(bootMeta?.app_origin || appOrigin));
    if (bootMeta) {
      applyMeta(bootMeta);
    }
  }, [appOrigin]);

  useEffect(() => {
    let cancelled = false;
    void fetchPublicMeta().then((data) => {
      if (cancelled || !data) return;
      applyMeta(data);
    });
    return () => {
      cancelled = true;
    };
  }, [appOrigin, onBrandMetaSynced]);

  const showMaintenance = meta?.maintenance_mode === true;
  const maintenanceText =
    (typeof meta?.maintenance_message === "string" && meta.maintenance_message.trim()) ||
    "平台正在执行计划内维护，部分写入操作可能暂时受限，请稍后重试。";

  const announcementText =
    typeof meta?.announcement_text === "string" ? meta.announcement_text.trim() : "";
  const announcementUrl = sanitizePublicUrl(meta?.announcement_url);
  const showAnnouncement =
    meta?.announcement_enabled === true && announcementText.length > 0 && !announcementDismissed;

  // 动态同步顶部公告/维护条高度至 CSS 变量，确保主内容与侧栏目录绝不被遮挡
  useLayoutEffect(() => {
    const syncBannerHeight = () => {
      const el = bannersRef.current;
      const h = el ? Math.ceil(el.getBoundingClientRect().height) : 0;
      document.documentElement.style.setProperty("--site-banner-height", `${h}px`);
    };

    syncBannerHeight();
    const el = bannersRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return () => {
        document.documentElement.style.setProperty("--site-banner-height", "0px");
      };
    }

    const ro = new ResizeObserver(syncBannerHeight);
    ro.observe(el);
    window.addEventListener("resize", syncBannerHeight, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", syncBannerHeight);
      document.documentElement.style.setProperty("--site-banner-height", "0px");
    };
  }, [showMaintenance, showAnnouncement, maintenanceText, announcementText]);

  const { session, loaded, status, hinted, hintUser } = useAuthSession(effectiveAppOrigin);
  const authResolved = loaded || (!hinted && status !== "idle");

  useEffect(() => {
    const update = () => {
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      setScrolled((prev) => {
        if (y > 24) return true;
        if (y < 8) return false;
        return prev;
      });
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  useEffect(() => {
    if (!menuOpen && !megaOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        megaOpenedByRef.current = null;
        setMegaOpen(false);
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (megaOpen && megaRef.current && !megaRef.current.contains(event.target as Node)) {
        megaOpenedByRef.current = null;
        setMegaOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [menuOpen, megaOpen]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openMega = () => {
    clearCloseTimer();
    setMegaOpen((prev) => {
      if (!prev) megaOpenedByRef.current = "hover";
      return true;
    });
  };

  const scheduleCloseMega = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      megaOpenedByRef.current = null;
      setMegaOpen(false);
    }, 140);
  };

  const handleDismissAnnouncement = () => {
    setAnnouncementDismissed(true);
    if (announcementText) {
      try {
        window.sessionStorage.setItem(hashNoticeKey(announcementText), "1");
      } catch {
        // 忽略存储限制
      }
    }
  };

  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");
  const loginHref = `${normalizedOrigin}/login`;
  const registerHref = `${normalizedOrigin}/register`;
  const dashboardHref = getDashboardHref(normalizedOrigin, session.default_workspace_slug);
  const hintedDashboardHref = getDashboardHref(normalizedOrigin, hintUser?.default_workspace_slug);
  const userMeta = session.authenticated ? getUserDisplayMeta(session.user) : null;
  const isAuthed = session.authenticated && Boolean(userMeta);
  const isHinted = !isAuthed && hinted && !loaded;
  const authState = isAuthed ? "authenticated" : isHinted ? "hinted" : "guest";
  const authDataResolved = isAuthed || isHinted || loaded ? "true" : authResolved ? "true" : "false";
  const isProductActive =
    currentPath.startsWith("/products") || currentPath.startsWith("/solutions");

  const headerNav = meta?.header_nav;
  const showProductsMenu = headerNav?.show_products_menu !== false;
  const loginLabel = headerNav?.login_label?.trim() || "登录";
  const registerLabel = headerNav?.register_label?.trim() || "免费注册";

  const resolvedNavItems: ResolvedHeaderNavItem[] = (() => {
    if (!headerNav || !Array.isArray(headerNav.links) || headerNav.links.length === 0) {
      return [...DEFAULT_NAV_ITEMS];
    }
    const items: ResolvedHeaderNavItem[] = [];
    for (const raw of headerNav.links) {
      if (!raw || raw.visible === false) continue;
      const label = typeof raw.label === "string" ? raw.label.trim() : "";
      const safeHref = sanitizePublicUrl(raw.href);
      if (!label || !safeHref) continue;
      const prefixes =
        safeHref === "/developers"
          ? (["/developers", "/docs"] as const)
          : safeHref.startsWith("/")
            ? ([safeHref] as const)
            : ([] as const);
      items.push({
        label,
        href: safeHref,
        new_tab: raw.new_tab === true,
        prefixes,
      });
    }
    return items.length > 0 ? items : [...DEFAULT_NAV_ITEMS];
  })();

  const hasBanners = showMaintenance || showAnnouncement;

  return (
    <>
      {/* 桌面 Mega 菜单 & 移动端抽屉展开时的全屏模糊压暗遮罩 */}
      <div
        className={`site-overlay-scrim${megaOpen || menuOpen ? " is-open" : ""}`}
        aria-hidden="true"
        onClick={() => {
          megaOpenedByRef.current = null;
          setMegaOpen(false);
          setMenuOpen(false);
        }}
      />

      <header
        className="site-header"
        data-hero-stage={heroOverDark ? "true" : "false"}
        data-scrolled={scrolled ? "true" : "false"}
        data-menu-open={menuOpen ? "true" : "false"}
        data-mega-open={megaOpen ? "true" : "false"}
        data-has-banner={hasBanners ? "true" : "false"}
      >
        {hasBanners ? (
          <div ref={bannersRef} className="site-banners">
            {showMaintenance ? (
              <div className="site-banner site-banner-maintenance" role="alert">
                <div className="site-banner-inner">
                  <span className="site-banner-icon-wrap" aria-hidden="true">
                    <Icon name="warning" size={16} className="site-banner-icon" />
                  </span>
                  <span className="site-banner-badge">维护模式</span>
                  <span className="site-banner-text">{maintenanceText}</span>
                  <a href="/status" className="site-banner-cta">
                    查看服务状态
                  </a>
                </div>
              </div>
            ) : null}

            {showAnnouncement ? (
              <div className="site-banner site-banner-announcement" role="status">
                <div className="site-banner-inner">
                  <span className="site-banner-icon-wrap" aria-hidden="true">
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="site-banner-icon"
                    >
                      <path d="m3 11 18-5v12L3 14v-3z" />
                      <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
                    </svg>
                  </span>
                  <span className="site-banner-text">{announcementText}</span>
                  {announcementUrl ? (
                    <a
                      href={announcementUrl}
                      className="site-banner-cta"
                      target={announcementUrl.startsWith("http") ? "_blank" : undefined}
                      rel={announcementUrl.startsWith("http") ? "noopener noreferrer" : undefined}
                    >
                      查看详情
                    </a>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="site-banner-close"
                  aria-label="关闭公告横幅"
                  onClick={handleDismissAnnouncement}
                >
                  <X size={16} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="site-header-bar">
          <div className="site-header-inner">
            <div className="site-header-left">
              <BrandMark href="/" className="site-header-brand" />
              <nav className="site-nav" aria-label="主导航">
                {showProductsMenu ? (
                <div
                  ref={megaRef}
                  className="site-mega-wrap"
                  onMouseEnter={() => {
                    if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
                      openMega();
                    }
                  }}
                  onMouseLeave={() => {
                    if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
                      scheduleCloseMega();
                    }
                  }}
                >
                  <button
                    type="button"
                    className="site-nav-link site-nav-trigger"
                    aria-expanded={megaOpen}
                    aria-haspopup="true"
                    aria-controls="site-product-mega"
                    data-active={isProductActive ? "true" : undefined}
                    onClick={() => {
                      clearCloseTimer();
                      if (!megaOpen) {
                        megaOpenedByRef.current = "click";
                        setMegaOpen(true);
                      } else if (megaOpenedByRef.current === "hover") {
                        megaOpenedByRef.current = "click";
                      } else {
                        megaOpenedByRef.current = null;
                        setMegaOpen(false);
                      }
                    }}
                  >
                    <span>产品</span>
                    <ChevronDown
                      size={14}
                      strokeWidth={1.8}
                      className="site-nav-chevron"
                      data-open={megaOpen ? "true" : "false"}
                      aria-hidden="true"
                    />
                  </button>

                  <div
                    id="site-product-mega"
                    className="site-mega-panel"
                    data-open={megaOpen ? "true" : "false"}
                    aria-hidden={!megaOpen}
                  >
                    <div className="site-mega-grid">
                      {PRODUCT_CARDS.map((card) => (
                        <a
                          key={card.href}
                          href={card.href}
                          className="site-mega-card"
                          tabIndex={megaOpen ? 0 : -1}
                          aria-current={currentPath === card.href ? "page" : undefined}
                          onClick={() => setMegaOpen(false)}
                        >
                          <span
                            className={`lk-icon-chip lk-icon-chip-${card.tone} site-mega-icon`}
                            aria-hidden="true"
                          >
                            <Icon name={card.icon} size="inline" />
                          </span>
                          <span className="site-mega-copy">
                            <span className="site-mega-title">{card.label}</span>
                            <span className="site-mega-desc">{card.desc}</span>
                          </span>
                        </a>
                      ))}
                    </div>
                    <div className="site-mega-footer">
                      <span className="site-mega-footer-label">按场景查看</span>
                      <div className="site-mega-solutions">
                        {SOLUTION_LINKS.map((sol) => (
                          <a
                            key={sol.href}
                            href={sol.href}
                            className="site-mega-sol-link"
                            tabIndex={megaOpen ? 0 : -1}
                            onClick={() => setMegaOpen(false)}
                          >
                            {sol.label}
                          </a>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
                ) : null}

                {resolvedNavItems.map((item) => {
                  const isCurrent =
                    currentPath === item.href || item.prefixes.some((p) => currentPath.startsWith(p));
                  const isExternal = item.new_tab === true || /^https?:\/\//i.test(item.href);
                  return (
                    <a
                      key={`${item.href}-${item.label}`}
                      href={item.href}
                      className="site-nav-link"
                      aria-current={isCurrent ? "page" : undefined}
                      target={isExternal && item.new_tab ? "_blank" : undefined}
                      rel={isExternal && item.new_tab ? "noopener noreferrer" : undefined}
                    >
                      {item.label}
                    </a>
                  );
                })}
              </nav>
            </div>

            <div className="site-header-right">
              <SiteThemeToggle className="site-header-theme" />
              <div
                className="site-header-auth"
                data-auth-state={authState}
                data-auth-resolved={authDataResolved}
              >
                {isAuthed && userMeta ? (
                  <>
                    <a
                      href={dashboardHref}
                      className="site-user-pill"
                      title={session.user?.primary_email || userMeta.label}
                    >
                      <span className="site-user-avatar" aria-hidden="true">
                        {userMeta.initial}
                      </span>
                      <span className="site-user-name">{userMeta.label}</span>
                    </a>
                    <a href={dashboardHref} className="lk-btn lk-btn-primary lk-btn-sm">
                      <span className="lk-btn-label">进入控制台</span>
                    </a>
                  </>
                ) : isHinted ? (
                  <>
                    {hintUser ? (
                      <a
                        href={hintedDashboardHref}
                        className="site-user-pill"
                        title={hintUser.label}
                      >
                        <span className="site-user-avatar" aria-hidden="true">
                          {hintUser.initial}
                        </span>
                        <span className="site-user-name">{hintUser.label}</span>
                      </a>
                    ) : (
                      <span className="site-user-pill site-header-auth-pending" aria-hidden="true" />
                    )}
                    <a href={hintedDashboardHref} className="lk-btn lk-btn-primary lk-btn-sm">
                      <span className="lk-btn-label">进入控制台</span>
                    </a>
                  </>
                ) : (
                  <>
                    <a href={loginHref} className="lk-btn lk-btn-ghost lk-btn-sm">
                      <span className="lk-btn-label">{loginLabel}</span>
                    </a>
                    <a href={registerHref} className="lk-btn lk-btn-primary lk-btn-sm">
                      <span className="lk-btn-label">{registerLabel}</span>
                    </a>
                  </>
                )}
              </div>
              <button
                type="button"
                className="lk-icon-btn site-mobile-toggle"
                aria-expanded={menuOpen}
                aria-controls="site-mobile-menu"
                aria-label={menuOpen ? "关闭导航菜单" : "打开导航菜单"}
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                {menuOpen ? (
                  <X size={20} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <Menu size={20} strokeWidth={1.8} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div
          id="site-mobile-menu"
          className="site-mobile-drawer"
          data-open={menuOpen ? "true" : "false"}
          aria-hidden={!menuOpen}
        >
          <div className="site-mobile-drawer-inner">
            <nav className="site-mobile-nav" aria-label="移动端主导航">
              {showProductsMenu ? (
                <>
                  <p className="site-mobile-section-label">产品能力</p>
                  {PRODUCT_CARDS.map((card) => (
                    <a
                      key={card.href}
                      href={card.href}
                      className="site-nav-link site-mobile-product-link"
                      tabIndex={menuOpen ? 0 : -1}
                      aria-current={currentPath === card.href ? "page" : undefined}
                      onClick={() => setMenuOpen(false)}
                    >
                      <Icon name={card.icon} size="inline" />
                      <span>{card.label}</span>
                    </a>
                  ))}
                  <div className="site-mobile-divider" aria-hidden="true" />
                  <p className="site-mobile-section-label">解决方案</p>
                  <div className="site-mobile-solutions-row">
                    {SOLUTION_LINKS.map((sol) => (
                      <a
                        key={sol.href}
                        href={sol.href}
                        className="site-mobile-solution-chip"
                        tabIndex={menuOpen ? 0 : -1}
                        aria-current={currentPath === sol.href ? "page" : undefined}
                        onClick={() => setMenuOpen(false)}
                      >
                        {sol.label}
                      </a>
                    ))}
                  </div>
                  <div className="site-mobile-divider" aria-hidden="true" />
                </>
              ) : null}
              {resolvedNavItems.map((item) => {
                const isCurrent =
                  currentPath === item.href || item.prefixes.some((p) => currentPath.startsWith(p));
                const isExternal = item.new_tab === true || /^https?:\/\//i.test(item.href);
                return (
                  <a
                    key={`${item.href}-${item.label}`}
                    href={item.href}
                    className="site-nav-link"
                    tabIndex={menuOpen ? 0 : -1}
                    aria-current={isCurrent ? "page" : undefined}
                    target={isExternal && item.new_tab ? "_blank" : undefined}
                    rel={isExternal && item.new_tab ? "noopener noreferrer" : undefined}
                    onClick={() => setMenuOpen(false)}
                  >
                    {item.label}
                  </a>
                );
              })}
            </nav>
            <div
              className="site-mobile-actions"
              data-auth-state={authState}
            >
              {isAuthed && userMeta ? (
                <>
                  <div className="site-mobile-user">
                    <span className="site-user-avatar" aria-hidden="true">
                      {userMeta.initial}
                    </span>
                    <div className="site-mobile-user-copy">
                      <span className="site-mobile-user-name">{userMeta.label}</span>
                      {session.user?.primary_email ? (
                        <span className="site-mobile-user-email">{session.user.primary_email}</span>
                      ) : null}
                    </div>
                  </div>
                  <a
                    href={dashboardHref}
                    tabIndex={menuOpen ? 0 : -1}
                    className="lk-btn lk-btn-primary lk-btn-full"
                  >
                    <span className="lk-btn-label">进入控制台</span>
                  </a>
                </>
              ) : isHinted ? (
                <>
                  {hintUser ? (
                    <div className="site-mobile-user">
                      <span className="site-user-avatar" aria-hidden="true">
                        {hintUser.initial}
                      </span>
                      <div className="site-mobile-user-copy">
                        <span className="site-mobile-user-name">{hintUser.label}</span>
                      </div>
                    </div>
                  ) : null}
                  <a
                    href={hintedDashboardHref}
                    tabIndex={menuOpen ? 0 : -1}
                    className="lk-btn lk-btn-primary lk-btn-full"
                  >
                    <span className="lk-btn-label">进入控制台</span>
                  </a>
                </>
              ) : (
                <>
                  <a
                    href={loginHref}
                    tabIndex={menuOpen ? 0 : -1}
                    className="lk-btn lk-btn-secondary lk-btn-full"
                  >
                    <span className="lk-btn-label">{loginLabel}</span>
                  </a>
                  <a
                    href={registerHref}
                    tabIndex={menuOpen ? 0 : -1}
                    className="lk-btn lk-btn-primary lk-btn-full"
                  >
                    <span className="lk-btn-label">{registerLabel}</span>
                  </a>
                </>
              )}
            </div>
          </div>
        </div>
      </header>
    </>
  );
}

export function SiteHeader(props: SiteHeaderProps) {
  const [brandMeta, setBrandMeta] = useState<BrandMeta | null>(null);

  return (
    <BrandAssetsProvider
      initialMeta={brandMeta}
      disableAutoFetch={true}
      deferBootstrapToEffect={true}
    >
      <SiteHeaderInner {...props} onBrandMetaSynced={setBrandMeta} />
    </BrandAssetsProvider>
  );
}
