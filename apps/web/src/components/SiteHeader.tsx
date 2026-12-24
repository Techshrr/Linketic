import { useState } from "react";
import { BrandMark, Menu, ThemeToggle, X } from "@linketic/ui";

export interface SiteHeaderProps {
  currentPath: string;
  appOrigin: string;
}

const NAV_ITEMS = [
  { href: "/products/links", label: "产品", prefixes: ["/products", "/solutions"] },
  { href: "/pricing", label: "定价", prefixes: ["/pricing"] },
  { href: "/developers", label: "开发者", prefixes: ["/developers", "/docs"] },
  { href: "/help", label: "帮助", prefixes: ["/help"] },
] as const;

export function SiteHeader({ currentPath, appOrigin }: SiteHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  const normalizedOrigin = appOrigin.replace(/\/$/, "");
  const loginHref = `${normalizedOrigin}/login`;
  const registerHref = `${normalizedOrigin}/register`;

  const isNavActive = (item: (typeof NAV_ITEMS)[number]) =>
    currentPath === item.href || item.prefixes.some((p) => currentPath.startsWith(p));

  return (
    <header className="site-header">
      <div className="site-container site-header-inner">
        <div className="site-header-left">
          <BrandMark href="/" />
          <nav className="site-nav" aria-label="主导航">
            {NAV_ITEMS.map((item) => {
              const isCurrent = isNavActive(item);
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
          <ThemeToggle />
          <div className="site-header-auth">
            <a href={loginHref} className="lk-btn lk-btn-ghost lk-btn-sm">
              登录
            </a>
            <a href={registerHref} className="lk-btn lk-btn-primary lk-btn-sm">
              开始使用
            </a>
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

      <div
        id="site-mobile-menu"
        className="site-mobile-drawer"
        data-open={menuOpen ? "true" : "false"}
      >
        <nav className="site-mobile-nav" aria-label="移动端主导航">
          {NAV_ITEMS.map((item) => {
            const isCurrent = isNavActive(item);
            return (
              <a
                key={item.href}
                href={item.href}
                className="site-nav-link"
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => setMenuOpen(false)}
              >
                {item.label}
              </a>
            );
          })}
        </nav>
        <div className="site-mobile-actions">
          <a href={loginHref} className="lk-btn lk-btn-secondary lk-btn-full">
            登录
          </a>
          <a href={registerHref} className="lk-btn lk-btn-primary lk-btn-full">
            开始使用
          </a>
        </div>
      </div>
    </header>
  );
}
