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
import { useStaffAuth } from "../lib/staffAuth";
import { staffFetch } from "../lib/staffClient";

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
      { label: "账号管理", icon: "team", to: "/users" },
      { label: "工作空间", icon: "bio", to: "/workspaces" },
      { label: "资源管理", icon: "url", to: "/resources" },
      { label: "域名与证书", icon: "domain", to: "/domains" },
    ],
  },
  {
    title: "风控与交易",
    items: [
      { label: "举报队列", icon: "review", to: "/reports", badgeKey: "reports" },
      { label: "申诉复审", icon: "history", to: "/appeals", badgeKey: "appeals" },
      { label: "发票与退款", icon: "billing", to: "/invoices" },
      { label: "邮件投递", icon: "notification", to: "/mail" },
    ],
  },
  {
    title: "系统设置",
    items: [
      {
        label: "站点与合规",
        icon: "settings",
        to: "/settings/general",
        matchPrefixes: ["/settings/general", "/settings/seo", "/settings/legal"],
      },
      {
        label: "分发与邮件",
        icon: "domain",
        to: "/settings/storage",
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
        matchPrefixes: [
          "/settings/plans",
          "/settings/payments",
          "/settings/security",
          "/settings/captcha",
          "/settings/operations",
          "/security-captcha",
        ],
      },
      {
        label: "系统升级",
        icon: "history",
        to: "/settings/upgrade",
        matchPrefixes: ["/settings/upgrade"],
      },
    ],
  },
  {
    title: "运维与安全",
    items: [
      { label: "员工管理", icon: "team", to: "/staff" },
      { label: "功能开关", icon: "settings", to: "/flags" },
      { label: "异步任务", icon: "history", to: "/jobs" },
      { label: "隐私请求", icon: "warning", to: "/privacy" },
      { label: "安全审计", icon: "file", to: "/audit" },
    ],
  },
];

const ROLE_LABEL_ZH: Record<string, string> = {
  super_admin: "超级管理员 · Root 直通",
  security: "安全岗",
  review: "审核岗",
  support: "客服岗",
  finance: "财务岗",
  ops: "运维岗",
};

interface OverviewBadgeResponse {
  kpis?: {
    tickets_open?: number;
    tickets_pending_approval?: number;
    reports_pending?: number;
    appeals_pending?: number;
  };
}

export function IsolationBanner() {
  const { role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";

  return (
    <div className="adm-banner" role="banner" aria-label="系统隔离提示">
      <div className="flex min-w-0 items-center gap-2">
        <span className="adm-banner-dot" aria-hidden="true" />
        <span className="truncate">平台运营后台 · 仅限授权员工</span>
      </div>
      <span className="adm-banner-meta hidden sm:inline">
        {isSuperAdmin ? "超级管理员 · 最高权限直通" : "独立会话 · 双人复核"}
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
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  const staffLabel = staff
    ? staff.label || staff.display_name || staff.email || "授权员工"
    : "";
  const rawRole = staff ? (role ?? staff.facts?.role ?? "") : "";
  const roleBadgeText = rawRole ? (ROLE_LABEL_ZH[rawRole] ?? rawRole) : "授权员工";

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
          {STAFF_MENU_GROUPS.map((group) => (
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

        <div className="adm-sidebar-footer">
          <p className="font-medium text-[var(--fg)]">
            {isSuperAdmin ? "Root 全权治理 · 全链路审计" : "默认只读 · 双人复核"}
          </p>
          <p className="mt-1">
            {isSuperAdmin
              ? "超级管理员可直接配置、裁决与改删，变更实时生效并审计留痕。"
              : "所有检索与处置均写入审计流水，权限由服务端裁决。"}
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
              <h1 className="truncate text-[15px] font-semibold tracking-tight text-[var(--fg)]">
                {title}
              </h1>
              {subtitle ? (
                <p className="truncate text-xs text-[var(--muted)]">{subtitle}</p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {staff ? (
              <>
                <span
                  className="adm-role-chip hidden md:inline-flex"
                  data-super={isSuperAdmin ? "true" : undefined}
                  title={staffLabel}
                >
                  <span className="max-w-[110px] truncate">{staffLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span>{roleBadgeText}</span>
                </span>
                <Link
                  to="/settings/general"
                  className="lk-icon-btn shrink-0 no-underline"
                  aria-label="站点设置"
                  title="站点与认证设置"
                >
                  <Icon name="settings" size="toolbar" />
                </Link>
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
              <Link to="/login" className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline">
                员工登录
              </Link>
            )}
          </div>
        </header>

        <main id="admin-main" className="adm-content">
          <div key={pathname} className="adm-route-enter">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
