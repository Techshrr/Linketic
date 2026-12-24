import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BrandMark,
  Button,
  Icon,
  IconButton,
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
    { label: "文件存储", icon: "file", stageNote: "M4" },
    { label: "文本分享", icon: "text", stageNote: "M4" },
    { label: "个人主页", icon: "bio", stageNote: "M5" },
    { label: "回收站", icon: "trash", stageNote: "M3" },
  ];

  const governanceItems: NavItem[] = [
    { label: "数据分析", icon: "stats", stageNote: "M6" },
    { label: "域名管理", icon: "domain", stageNote: "M3" },
    { label: "成员与权限", icon: "team", stageNote: "M2" },
    { label: "操作审计", icon: "history", stageNote: "M3" },
    { label: "开发者 API", icon: "api", stageNote: "M6" },
    { label: "套餐与账单", icon: "billing", stageNote: "M7" },
    { label: "空间设置", icon: "settings", stageNote: "M2" },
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
          to={item.to as "/" | "/w/$slug/resources"}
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

          <div className="dash-nav-group-label mt-3">治理与开发</div>
          {governanceItems.map(renderNavItem)}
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
            <div className="pt-1 text-[11px]">权限与配额由服务端裁决</div>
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
              <div className="hidden items-center gap-2 md:flex">
                <StatusBadge
                  tone="ok"
                  icon="ok"
                  label={user.email}
                />
              </div>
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

            <IconButton
              icon="notification"
              label="通知中心（M2 开放）"
              disabled
              className="hidden sm:inline-flex"
            />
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
