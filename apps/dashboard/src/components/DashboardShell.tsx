import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BrandMark,
  Button,
  Icon,
  Menu,
  Select,
  StatusBadge,
  ThemeToggle,
  X,
  type IconName,
} from "@linketic/ui";
import { useAuth } from "../lib/auth";
import { useScope } from "../lib/scope";
import { formatRoleLabel } from "../lib/resourceStatus";

interface NavItem {
  label: string;
  icon: IconName;
  to?: string;
  params?: { slug: string };
  stageNote?: string;
}

export function DashboardShell({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const { scope } = useScope();
  const { user, workspaces, logout } = useAuth();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const activeSlug = scope.workspaceSlug ?? workspaces[0]?.slug ?? "personal-p";

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  const workspaceItems: NavItem[] = [
    { label: "控制台概览", icon: "stats", to: "/" },
    { label: "资源库", icon: "url", to: "/w/$slug/resources", params: { slug: activeSlug } },
    { label: "文件存储", icon: "file", to: "/w/$slug/files", params: { slug: activeSlug } },
    { label: "文本分享", icon: "text", to: "/w/$slug/text", params: { slug: activeSlug } },
    { label: "回收站", icon: "trash", to: "/w/$slug/trash", params: { slug: activeSlug } },
    { label: "站内消息", icon: "notification", to: "/inbox" },
    { label: "申诉记录", icon: "report", to: "/appeals" },
    { label: "个人主页", icon: "bio", to: "/w/$slug/bio", params: { slug: activeSlug } },
  ];

  const governanceItems: NavItem[] = [
    { label: "域名管理", icon: "domain", to: "/w/$slug/domains", params: { slug: activeSlug } },
    { label: "成员与权限", icon: "team", to: "/w/$slug/members", params: { slug: activeSlug } },
    { label: "操作审计", icon: "history", to: "/w/$slug/audit", params: { slug: activeSlug } },
    { label: "空间设置", icon: "settings", to: "/w/$slug/settings", params: { slug: activeSlug } },
    { label: "数据分析", icon: "stats", to: "/w/$slug/analytics", params: { slug: activeSlug } },
    { label: "开发者 API", icon: "api", to: "/w/$slug/developers", params: { slug: activeSlug } },
    { label: "套餐与账单", icon: "billing", to: "/w/$slug/billing", params: { slug: activeSlug } },
  ];

  const accountItems: NavItem[] = [
    { label: "个人资料", icon: "team", to: "/account/profile" },
    { label: "安全与登录", icon: "security", to: "/account/security" },
    { label: "通知偏好", icon: "notification", to: "/account/notifications" },
    { label: "隐私与注销", icon: "warning", to: "/account/privacy" },
  ];

  const renderNavItem = (item: NavItem) => {
    if (item.to) {
      const targetPath = item.params
        ? item.to.replace("$slug", item.params.slug)
        : item.to;
      const isActive =
        item.to === "/" ? pathname === "/" : pathname.startsWith(targetPath);

      return (
        <Link
          key={item.label}
          to={item.to as never}
          params={item.params as never}
          className="dash-nav-link"
          data-active={isActive ? "true" : undefined}
          aria-current={isActive ? "page" : undefined}
        >
          <Icon name={item.icon} size="navigation" />
          <span className="dash-nav-label">{item.label}</span>
        </Link>
      );
    }

    return (
      <span
        key={item.label}
        className="dash-nav-link"
        aria-disabled="true"
        title={`计划于 ${item.stageNote ?? "后续阶段"} 开放`}
      >
        <Icon name={item.icon} size="navigation" />
        <span className="dash-nav-label flex flex-1 items-center justify-between gap-2">
          <span>{item.label}</span>
          {item.stageNote ? (
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--muted)]">
              {item.stageNote}
            </span>
          ) : null}
        </span>
      </span>
    );
  };

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await logout();
      await navigate({ to: "/login" });
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="dash-app">
      <a className="lk-skip-link" href="#dashboard-main">
        跳至主内容
      </a>

      <div
        className="dash-drawer-backdrop"
        data-open={drawerOpen ? "true" : "false"}
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />

      <aside
        className="dash-sidebar"
        data-open={drawerOpen ? "true" : "false"}
        aria-label="控制台导航"
      >
        <div className="dash-sidebar-header">
          <BrandMark href="/" suffix="控制台" />
          <button
            type="button"
            className="lk-icon-btn dash-mobile-trigger"
            onClick={() => setDrawerOpen(false)}
            aria-label="关闭导航菜单"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        {workspaces.length > 0 ? (
          <div className="dash-sidebar-footer-text border-b border-[var(--line)] p-3">
            <label htmlFor="workspace-switcher" className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
              切换工作空间
            </label>
            <Select
              id="workspace-switcher"
              value={activeSlug}
              onChange={(e) => {
                const nextSlug = e.target.value;
                if (nextSlug) {
                  void navigate({
                    to: "/w/$slug/resources",
                    params: { slug: nextSlug },
                  });
                }
              }}
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.slug}>
                  {ws.name}（{formatRoleLabel(ws.role)}）
                </option>
              ))}
            </Select>
          </div>
        ) : null}

        <nav className="dash-nav">
          <div className="dash-nav-group-label">工作空间</div>
          {workspaceItems.map(renderNavItem)}

          <div className="dash-nav-group-label mt-3">团队与治理</div>
          {governanceItems.map(renderNavItem)}

          <div className="dash-nav-group-label mt-3">个人账号</div>
          {accountItems.map(renderNavItem)}
        </nav>

        <div className="border-t border-[var(--line)] p-3 text-xs text-[var(--muted)]">
          <div className="dash-sidebar-footer-text space-y-1">
            <div className="flex items-center justify-between">
              <span>区域分区</span>
              <span className="lk-mono font-medium text-[var(--fg)]">{scope.region}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>当前空间</span>
              <span className="lk-mono max-w-[130px] truncate font-medium text-[var(--fg)]">
                {activeSlug}
              </span>
            </div>
          </div>
        </div>
      </aside>

      <div className="dash-main-col">
        <header className="dash-topbar">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              className="lk-icon-btn dash-mobile-trigger"
              onClick={() => setDrawerOpen(true)}
              aria-label="打开导航菜单"
              aria-expanded={drawerOpen}
            >
              <Menu size={20} strokeWidth={1.8} aria-hidden="true" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold leading-tight text-[var(--fg)]">
                {title}
              </h1>
              {subtitle ? (
                <p className="truncate text-xs text-[var(--muted)]">{subtitle}</p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {user ? (
              <Link
                to="/account/profile"
                className="hidden no-underline md:inline-flex"
                title="管理个人资料与安全"
              >
                <StatusBadge tone="ok" icon="ok" label={user.email} />
              </Link>
            ) : (
              <div className="hidden sm:block">
                <StatusBadge tone="neutral" icon="info" label="未登录" />
              </div>
            )}

            <ThemeToggle />

            {user ? (
              <Button
                variant="secondary"
                size="sm"
                pending={loggingOut}
                loadingLabel="退出中…"
                onClick={() => void handleLogout()}
              >
                退出
              </Button>
            ) : (
              <Link
                to="/login"
                className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
              >
                登录
              </Link>
            )}

            <Link
              to="/inbox"
              className="lk-icon-btn hidden sm:inline-flex"
              aria-label="站内消息"
              title="站内消息"
            >
              <Icon name="notification" size="inline" />
            </Link>
          </div>
        </header>

        <main id="dashboard-main" className="dash-content">
          {actions ? (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              {actions}
            </div>
          ) : null}
          {children}
        </main>
      </div>
    </div>
  );
}
