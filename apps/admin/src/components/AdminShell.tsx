import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BrandMark,
  Button,
  Icon,
  Menu,
  ThemeToggle,
  X,
  type IconName,
} from "@linketic/ui";
import { formatStaffRole } from "../lib/auditLabels";
import { useStaffAuth, type StaffRole } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";
import { canAccessRoles } from "../lib/staffRbac";
import { getFirstAccessibleSettingsPath, type SettingsNavGroup } from "./SettingsNav";

type AdminNavPath =
  | "/"
  | "/tickets"
  | "/users"
  | "/workspaces"
  | "/resources"
  | "/domains"
  | "/reports"
  | "/appeals"
  | "/invoices"
  | "/mail"
  | "/settings/general"
  | "/settings/seo"
  | "/settings/legal"
  | "/settings/navigation"
  | "/settings/promos"
  | "/settings/storage"
  | "/settings/domains"
  | "/settings/mail"
  | "/settings/mail-templates"
  | "/settings/plans"
  | "/settings/payments"
  | "/settings/security"
  | "/settings/captcha"
  | "/settings/operations"
  | "/settings/upgrade"
  | "/staff"
  | "/flags"
  | "/jobs"
  | "/privacy"
  | "/audit";

interface StaffMenuItem {
  label: string;
  icon: IconName;
  to: AdminNavPath;
  allowedRoles?: readonly StaffRole[];
  settingsGroupId?: SettingsNavGroup["id"];
  badgeKey?: "tickets" | "reports" | "appeals";
  matchPrefixes?: string[];
}

interface StaffMenuGroup {
  title: string;
  items: StaffMenuItem[];
}

const STAFF_MENU_GROUPS: StaffMenuGroup[] = [
  {
    title: "运营总览",
    items: [
      { label: "运营工作台", icon: "stats", to: "/" },
      { label: "工单流转", icon: "report", to: "/tickets", badgeKey: "tickets" },
    ],
  },
  {
    title: "客户与资产",
    items: [
      { label: "客户管理", icon: "team", to: "/users", allowedRoles: ["support", "security"] },
      { label: "工作空间", icon: "bio", to: "/workspaces", allowedRoles: ["support", "security", "finance"] },
      { label: "资源审核管理", icon: "url", to: "/resources", allowedRoles: ["review", "security"] },
      { label: "域名与证书", icon: "domain", to: "/domains", allowedRoles: ["ops"] },
    ],
  },
  {
    title: "风控与交易",
    items: [
      { label: "举报队列", icon: "review", to: "/reports", allowedRoles: ["review", "security"], badgeKey: "reports" },
      { label: "申诉复审", icon: "history", to: "/appeals", allowedRoles: ["review", "security"], badgeKey: "appeals" },
      { label: "账单与交易", icon: "billing", to: "/invoices", allowedRoles: ["finance"] },
      { label: "邮件投递", icon: "notification", to: "/mail", allowedRoles: ["support"] },
    ],
  },
  {
    title: "系统设置",
    items: [
      {
        label: "站点与合规",
        icon: "settings",
        to: "/settings/general",
        settingsGroupId: "site",
        matchPrefixes: [
          "/settings/general",
          "/settings/appearance",
          "/settings/seo",
          "/settings/legal",
          "/settings/navigation",
          "/settings/promos",
        ],
      },
      {
        label: "分发与邮件",
        icon: "domain",
        to: "/settings/storage",
        settingsGroupId: "engine",
        matchPrefixes: [
          "/settings/storage",
          "/settings/domains",
          "/settings/mail",
          "/settings/mail-templates",
        ],
      },
      {
        label: "商业与风控",
        icon: "security",
        to: "/settings/plans",
        settingsGroupId: "commerce",
        matchPrefixes: [
          "/settings/plans",
          "/settings/payments",
          "/settings/security",
          "/settings/captcha",
          "/settings/operations",
          "/settings/upgrade",
          "/security-captcha",
        ],
      },
    ],
  },
  {
    title: "运维与安全",
    items: [
      { label: "员工管理", icon: "team", to: "/staff", allowedRoles: ["security"] },
      { label: "功能开关", icon: "settings", to: "/flags", allowedRoles: ["ops"] },
      { label: "异步任务", icon: "history", to: "/jobs", allowedRoles: ["ops"] },
      { label: "隐私请求", icon: "warning", to: "/privacy", allowedRoles: ["security"] },
      { label: "平台安全审计", icon: "file", to: "/audit", allowedRoles: ["security"] },
    ],
  },
];

interface OverviewBadgeResponse {
  kpis?: {
    tickets_open?: number;
    tickets_pending_approval?: number;
    reports_pending?: number;
    appeals_pending?: number;
  };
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
  const isSuperAdmin = role === "super_admin";

  const badgeQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "overview"],
    queryFn: () => staffFetch<OverviewBadgeResponse>("/api/v1/staff/overview"),
    enabled: Boolean(staff),
    staleTime: 30_000,
  });

  const badges = {
    tickets:
      (badgeQuery.data?.kpis?.tickets_open ?? 0) +
      (badgeQuery.data?.kpis?.tickets_pending_approval ?? 0),
    reports: badgeQuery.data?.kpis?.reports_pending ?? 0,
    appeals: badgeQuery.data?.kpis?.appeals_pending ?? 0,
  };

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 901px)");
    const handleBreakpoint = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setDrawerOpen(false);
        document.body.style.overflow = "";
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && mq.matches) {
        setDrawerOpen(false);
        document.body.style.overflow = "";
      }
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleBreakpoint);
    } else {
      mq.addListener(handleBreakpoint);
    }
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      if (typeof mq.removeEventListener === "function") {
        mq.removeEventListener("change", handleBreakpoint);
      } else {
        mq.removeListener(handleBreakpoint);
      }
      document.removeEventListener("visibilitychange", handleVisibility);
      document.body.style.overflow = "";
    };
  }, []);

  useEffect(() => {
    if (!drawerOpen) {
      document.body.style.overflow = "";
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [drawerOpen]);

  const settingsShortcutPath = staff ? getFirstAccessibleSettingsPath(role) : null;
  const visibleMenuGroups = STAFF_MENU_GROUPS.map((group) => ({
    ...group,
    items: group.items
      .map((item) => {
        if (item.settingsGroupId) {
          const target = getFirstAccessibleSettingsPath(role, item.settingsGroupId);
          return target ? { ...item, to: target } : null;
        }
        return canAccessRoles(role, item.allowedRoles) ? item : null;
      })
      .filter((item): item is StaffMenuItem => item !== null),
  })).filter((group) => group.items.length > 0);

  const staffLabel = staff
    ? (staff.label || staff.display_name || staff.email || "授权员工").trim()
    : "";
  const rawRole = staff ? (role ?? staff.facts?.role ?? "") : "";
  const roleBadgeText = isSuperAdmin
    ? "超级管理员"
    : rawRole
      ? formatStaffRole(rawRole)
      : "授权员工";
  const showSeparateName =
    Boolean(staffLabel) &&
    staffLabel !== roleBadgeText &&
    staffLabel.toLowerCase() !== rawRole.toLowerCase();
  const avatarInitial = (staffLabel || roleBadgeText).slice(0, 1).toUpperCase();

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
          <BrandMark href="/" suffix="后台" size="sm" />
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
          {visibleMenuGroups.map((group) => (
            <div key={group.title} className="flex flex-col gap-0.5">
              <div className="adm-nav-group-title">{group.title}</div>
              {group.items.map((item) => {
                const isActive =
                  item.to === "/"
                    ? pathname === "/"
                    : item.matchPrefixes
                      ? item.matchPrefixes.some(
                          (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
                        )
                      : pathname === item.to || pathname.startsWith(`${item.to}/`);
                const badgeCount = item.badgeKey ? badges[item.badgeKey] : 0;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className="adm-nav-item"
                    data-active={isActive ? "true" : undefined}
                    aria-current={isActive ? "page" : undefined}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Icon name={item.icon} size="inline" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {badgeCount > 0 ? (
                      <span className="adm-nav-badge" aria-label={`待处理 ${badgeCount} 项`}>
                        {badgeCount > 99 ? "99+" : badgeCount}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="adm-sidebar-footer" title="所有管理操作均记录至安全审计。">
          <span className="truncate font-medium">运营后台</span>
          {isSuperAdmin ? (
            <span className="inline-flex shrink-0 items-center rounded-[6px] border border-[var(--tone-blue-border)] bg-[var(--tone-blue-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-[var(--tone-blue-fg)]">
              超管
            </span>
          ) : null}
        </div>
      </aside>

      <div className="adm-main-col">
        <div className="adm-inset-surface">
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
                <h1 className="truncate text-[15px] font-semibold tracking-tight text-[var(--fg)]">
                  {title}
                </h1>
                {subtitle ? (
                  <p className="truncate text-xs text-[var(--muted)]">{subtitle}</p>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {staff ? (
                <>
                  <span
                    className="lk-user-chip hidden md:inline-flex"
                    title={
                      isSuperAdmin
                        ? `${staffLabel} · ${roleBadgeText}（最高权限）`
                        : showSeparateName
                          ? `${staffLabel} · ${roleBadgeText}`
                          : roleBadgeText
                    }
                  >
                    <span className="lk-user-avatar" aria-hidden="true">
                      {avatarInitial}
                    </span>
                    <span className="lk-user-chip-name">
                      {showSeparateName ? staffLabel : roleBadgeText}
                    </span>
                    {showSeparateName ? (
                      <span className="lk-user-chip-role">{roleBadgeText}</span>
                    ) : null}
                  </span>
                  {settingsShortcutPath ? (
                    <Link
                      to={settingsShortcutPath}
                      className="lk-icon-btn shrink-0 no-underline"
                      aria-label="系统设置"
                      title="系统设置"
                    >
                      <Icon name="settings" size="toolbar" />
                    </Link>
                  ) : null}
                </>
              ) : null}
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
                <Link
                  to="/login"
                  className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
                >
                  员工登录
                </Link>
              )}
            </div>
          </header>

          <main id="admin-main" className="adm-content">
            <div key={pathname} className="lk-fade-in">
              {children}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
