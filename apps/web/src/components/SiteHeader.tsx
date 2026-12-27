import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  BrandAssetsProvider,
  BrandMark,
  ChevronDown,
  Icon,
  Menu,
  ThemeToggle,
  X,
  type IconName,
} from "@linketic/ui";

import { getRuntimeConfig } from "../lib/runtimeConfig";
import {
  getDashboardHref,
  getUserDisplayMeta,
  useAuthSession,
} from "../lib/session";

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
    desc: "动态路由、密码与有效期控制，改目标不换码。",
    icon: "url",
    tone: "blue",
  },
  {
    href: "/products/files",
    label: "受控文件分发",
    desc: "私有存储分片直传、安全扫描与外链分离治理。",
    icon: "file",
    tone: "green",
  },
  {
    href: "/products/text",
    label: "文本与阅后即焚",
    desc: "加密保存代码与说明，支持单次确认消费销毁。",
    icon: "text",
    tone: "amber",
  },
  {
    href: "/products/bio",
    label: "创作者个人主页",
    desc: "草稿与线上隔离，双套可发布主题与私有域名。",
    icon: "bio",
    tone: "purple",
  },
];

const SOLUTION_LINKS = [
  { href: "/solutions/teams", label: "团队协作" },
  { href: "/solutions/developers", label: "开发者" },
  { href: "/solutions/creators", label: "创作者" },
] as const;

const SIMPLE_NAV_ITEMS = [
  { href: "/pricing", label: "定价", prefixes: ["/pricing"] },
  { href: "/developers", label: "开发者", prefixes: ["/developers", "/docs"] },
  { href: "/help", label: "帮助", prefixes: ["/help"] },
] as const;

function SiteHeaderInner({
  currentPath,
  appOrigin,
  heroOverDark = false,
}: SiteHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [megaOpen, setMegaOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const megaRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const megaOpenedByRef = useRef<"hover" | "click" | null>(null);

  useEffect(() => {
    const rcOrigin = getRuntimeConfig().appOrigin;
    if (rcOrigin) setEffectiveAppOrigin(rcOrigin);
  }, []);

  const { session } = useAuthSession(effectiveAppOrigin);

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

  const normalizedOrigin = effectiveAppOrigin.replace(/\/+$/, "");
  const loginHref = `${normalizedOrigin}/login`;
  const registerHref = `${normalizedOrigin}/register`;
  const dashboardHref = getDashboardHref(normalizedOrigin, session.default_workspace_slug);
  const userMeta = session.authenticated ? getUserDisplayMeta(session.user) : null;
  const isProductActive =
    currentPath.startsWith("/products") || currentPath.startsWith("/solutions");

  return (
    <header
      className="site-header"
      data-hero-stage={heroOverDark ? "true" : "false"}
      data-scrolled={scrolled ? "true" : "false"}
      data-menu-open={menuOpen ? "true" : "false"}
    >
      <div className="site-header-bar">
        <div className="site-header-inner">
          <div className="site-header-left">
            <BrandMark href="/" className="site-header-brand" />
            <nav className="site-nav" aria-label="主导航">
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

              {SIMPLE_NAV_ITEMS.map((item) => {
                const isCurrent =
                  currentPath === item.href || item.prefixes.some((p) => currentPath.startsWith(p));
                return (
                  <a
                    key={item.href}
                    href={item.href}
                    className="site-nav-link"
                    aria-current={isCurrent ? "page" : undefined}
                  >
                    {item.label}
                  </a>
                );
              })}
            </nav>
          </div>

          <div className="site-header-right">
            <ThemeToggle className="site-header-theme" />
            <div className="site-header-auth">
              {session.authenticated && userMeta ? (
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
                    <ArrowRight size={14} strokeWidth={1.9} className="lk-btn-arrow" aria-hidden="true" />
                  </a>
                </>
              ) : (
                <>
                  <a href={loginHref} className="lk-btn lk-btn-ghost lk-btn-sm">
                    <span className="lk-btn-label">登录</span>
                  </a>
                  <a href={registerHref} className="lk-btn lk-btn-primary lk-btn-sm">
                    <span className="lk-btn-label">免费注册</span>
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
            {SIMPLE_NAV_ITEMS.map((item) => {
              const isCurrent =
                currentPath === item.href || item.prefixes.some((p) => currentPath.startsWith(p));
              return (
                <a
                  key={item.href}
                  href={item.href}
                  className="site-nav-link"
                  tabIndex={menuOpen ? 0 : -1}
                  aria-current={isCurrent ? "page" : undefined}
                  onClick={() => setMenuOpen(false)}
                >
                  {item.label}
                </a>
              );
            })}
          </nav>
          <div className="site-mobile-actions">
            {session.authenticated && userMeta ? (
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
                  <ArrowRight size={15} strokeWidth={1.9} className="lk-btn-arrow" aria-hidden="true" />
                </a>
              </>
            ) : (
              <>
                <a
                  href={loginHref}
                  tabIndex={menuOpen ? 0 : -1}
                  className="lk-btn lk-btn-secondary lk-btn-full"
                >
                  <span className="lk-btn-label">登录</span>
                </a>
                <a
                  href={registerHref}
                  tabIndex={menuOpen ? 0 : -1}
                  className="lk-btn lk-btn-primary lk-btn-full"
                >
                  <span className="lk-btn-label">免费注册</span>
                </a>
              </>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

export function SiteHeader(props: SiteHeaderProps) {
  return (
    <BrandAssetsProvider>
      <SiteHeaderInner {...props} />
    </BrandAssetsProvider>
  );
}
