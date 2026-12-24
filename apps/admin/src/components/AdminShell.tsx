import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BrandMark,
  Button,
  Icon,
  Menu,
  StatusBadge,
  ThemeToggle,
  X,
  type IconName,
} from "@linketic/ui";
import { useStaffAuth } from "../lib/staffAuth";

interface StaffMenuItem {
  label: string;
  role: string;
  icon: IconName;
  to?: "/" | "/reports";
}

const STAFF_MENUS: StaffMenuItem[] = [
  { label: "运营工作台", role: "各岗", icon: "stats", to: "/" },
  { label: "资源与举报", role: "review", icon: "review", to: "/reports" },
  { label: "账号与空间", role: "support", icon: "team" },
  { label: "申诉复核", role: "review", icon: "report" },
  { label: "域名与证书", role: "ops", icon: "domain" },
  { label: "发票与退款", role: "finance", icon: "billing" },
  { label: "邮件事件", role: "support", icon: "notification" },
  { label: "任务与功能开关", role: "ops", icon: "settings" },
  { label: "隐私、员工与审计", role: "security", icon: "security" },
];

export function IsolationBanner() {
  return (
    <div className="adm-banner" role="banner" aria-label="系统隔离提示">
      <div className="flex items-center gap-2">
        <Icon name="warning" size="inline" />
        <span>平台运营后台 · 仅限授权员工</span>
      </div>
      <span className="text-xs font-normal">
        独立会话（<code>__Host-lk-staff</code>）· 仅代理 <code>/api/v1/staff</code> 与{" "}
        <code>/staff/auth</code> · 拒绝客户身份
      </span>
    </div>
  );
}

export function AdminShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { staff, role, logout } = useStaffAuth();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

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

  return (
    <div className="adm-app">
      <a className="lk-skip-link" href="#admin-main">
        跳至主内容
      </a>

      <div
        className="adm-drawer-backdrop"
        data-open={drawerOpen ? "true" : "false"}
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />

      <aside
        className="adm-sidebar"
        data-open={drawerOpen ? "true" : "false"}
        aria-label="运营后台菜单"
      >
        <div className="adm-sidebar-header">
          <BrandMark href="/" suffix="后台" />
          <button
            type="button"
            className="lk-icon-btn adm-mobile-trigger"
            onClick={() => setDrawerOpen(false)}
            aria-label="关闭菜单"
          >
            <X size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <nav className="adm-nav">
          {STAFF_MENUS.map((item) =>
            item.to ? (
              <Link
                key={item.label}
                to={item.to}
                className="adm-nav-item"
                data-active={
                  item.to === "/" ? pathname === "/" : pathname.startsWith(item.to)
                    ? "true"
                    : undefined
                }
                aria-current={pathname === item.to ? "page" : undefined}
              >
                <span className="flex items-center gap-2.5">
                  <Icon name={item.icon} size="navigation" />
                  <span>{item.label}</span>
                </span>
                <span className="lk-mono text-[11px] text-[var(--muted)]">{item.role}</span>
              </Link>
            ) : (
              <span
                key={item.label}
                className="adm-nav-item"
                aria-disabled="true"
                title={`角色要求：${item.role}（后续阶段接入）`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon name={item.icon} size="navigation" />
                  <span>{item.label}</span>
                </span>
                <span className="lk-mono rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--muted)]">
                  {item.role}
                </span>
              </span>
            ),
          )}
        </nav>

        <div className="border-t border-[var(--line)] p-3 text-xs text-[var(--muted)]">
          <p className="font-medium text-[var(--fg)]">默认只读 · 双人复核</p>
          <p className="mt-1 leading-relaxed">
            所有检索记录操作员与事由，前端不执行权限放行判定。
          </p>
        </div>
      </aside>

      <div className="adm-main-col">
        <IsolationBanner />

        <header className="adm-topbar">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              className="lk-icon-btn adm-mobile-trigger"
              onClick={() => setDrawerOpen(true)}
              aria-label="打开菜单"
              aria-expanded={drawerOpen}
            >
              <Menu size={20} strokeWidth={1.8} aria-hidden="true" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold text-[var(--fg)]">{title}</h1>
              {subtitle ? (
                <p className="truncate text-xs text-[var(--muted)]">{subtitle}</p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {staff ? (
              <div className="hidden sm:block">
                <StatusBadge
                  tone="ok"
                  icon="ok"
                  label={staff.label || staff.display_name || staff.email || "授权员工"}
                  reason={role ?? staff.facts?.role ?? undefined}
                />
              </div>
            ) : (
              <div className="hidden sm:block">
                <StatusBadge tone="warn" icon="pending" label="未认证" reason="需员工登录" />
              </div>
            )}
            <ThemeToggle />
            {staff ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void logout().then(() => navigate({ to: "/login" }));
                }}
              >
                退出
              </Button>
            ) : (
              <Link to="/login" className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                员工登录
              </Link>
            )}
          </div>
        </header>

        <main id="admin-main" className="adm-content">
          {children}
        </main>
      </div>
    </div>
  );
}
