import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Alert,
  AnnouncementBanner,
  BrandMark,
  Button,
  Icon,
  Menu,
  Select,
  ThemeToggle,
  X,
  type IconName,
} from "@linketic/ui";
import { useAuth } from "../lib/auth";
import { dismissMfaNudge, isMfaNudgeDismissed } from "../lib/mfaNudge";
import { listNotifications } from "../lib/apiM2";
import { useScope } from "../lib/scope";
import { formatRoleLabel } from "../lib/resourceStatus";
import { formatRegionZh, type PublicMeta } from "../lib/meta";
import {
  THEME_POLICY_EVENT,
  applyResolvedTheme,
  clearExplicitThemePref,
  getSystemPrefersDark,
  readExplicitThemePref,
  readSiteAppearance,
  resolveEffectiveTheme,
  type SiteAppearancePolicy,
} from "../lib/themeBridge";

/** 站点主题切换控制：锁定时隐藏入口且不删除偏好；解锁且有显式偏好时提供「恢复站点默认」 */
export function SiteThemeControl() {
  const { meta } = useAuth();
  const [policy, setPolicy] = useState<SiteAppearancePolicy>(() => readSiteAppearance());
  const [hasExplicitPref, setHasExplicitPref] = useState<boolean>(
    () => readExplicitThemePref() !== null,
  );

  useEffect(() => {
    setPolicy(readSiteAppearance());
    setHasExplicitPref(readExplicitThemePref() !== null);
  }, [meta]);

  useEffect(() => {
    const onPolicyChange = (event: Event) => {
      const next = (event as CustomEvent<SiteAppearancePolicy>).detail;
      if (next && typeof next === "object") {
        setPolicy(next);
      } else {
        setPolicy(readSiteAppearance());
      }
      setHasExplicitPref(readExplicitThemePref() !== null);
    };

    const onThemeChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ theme?: unknown; source?: unknown; pref?: unknown }>
      ).detail;
      if (detail?.source === "reset" || detail?.pref === null) {
        setHasExplicitPref(false);
        return;
      }
      if (detail?.source === "system" || detail?.source === "policy") {
        return;
      }
      if (detail?.theme === "light" || detail?.theme === "dark") {
        setHasExplicitPref(true);
      }
    };

    window.addEventListener(THEME_POLICY_EVENT, onPolicyChange);
    window.addEventListener("lk-theme-change", onThemeChange);
    return () => {
      window.removeEventListener(THEME_POLICY_EVENT, onPolicyChange);
      window.removeEventListener("lk-theme-change", onThemeChange);
    };
  }, []);

  if (!policy.allow_user_theme_switch) {
    return null;
  }

  const handleResetToSiteDefault = () => {
    clearExplicitThemePref();
    const effective = resolveEffectiveTheme(policy, null, getSystemPrefersDark());
    applyResolvedTheme(effective);
    setHasExplicitPref(false);
    window.dispatchEvent(
      new CustomEvent("lk-theme-change", {
        detail: { theme: effective, source: "reset", pref: null },
      }),
    );
  };

  return (
    <div className="inline-flex shrink-0 items-center gap-1">
      <ThemeToggle sitePolicy={policy} showReset={false} />
      {hasExplicitPref ? (
        <button
          type="button"
          className="lk-theme-reset-btn"
          onClick={handleResetToSiteDefault}
          aria-label="恢复站点默认"
          title="清除手动主题偏好，恢复跟随站点默认设置"
        >
          <span className="lk-theme-reset-label-full">恢复站点默认</span>
          <span className="lk-theme-reset-label-short">重置</span>
        </button>
      ) : null}
    </div>
  );
}

/** 全站公告横幅与维护模式通知条（控制台与认证页共用） */
export function SiteStatusBanners({ meta }: { meta?: PublicMeta | null }) {
  const announcementText = meta?.announcement_text?.trim() ?? "";
  const announcementUrl = meta?.announcement_url?.trim() || undefined;
  const maintenanceMessage = meta?.maintenance_message?.trim() ?? "";
  const dismissKey = `lk_dismiss_announcement_${announcementText.slice(0, 64)}`;
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!announcementText) return;
    try {
      setDismissed(window.sessionStorage.getItem(dismissKey) === "1");
    } catch {
      setDismissed(false);
    }
  }, [announcementText, dismissKey]);

  const showMaintenance = Boolean(meta?.maintenance_mode);
  const showAnnouncement = Boolean(meta?.announcement_enabled && announcementText && !dismissed);
  if (!showMaintenance && !showAnnouncement) return null;

  return (
    <div className="dash-status-banners flex flex-col">
      {showMaintenance ? (
        <AnnouncementBanner
          variant="maintenance"
          text={maintenanceMessage || "平台当前正在维护中，部分操作可能暂时受限，请稍候再试。"}
          dismissible={false}
        />
      ) : null}
      {showAnnouncement ? (
        <AnnouncementBanner
          variant="announcement"
          text={announcementText}
          actionUrl={announcementUrl}
          actionLabel="查看详情"
          dismissible
          onDismiss={() => {
            setDismissed(true);
            try {
              window.sessionStorage.setItem(dismissKey, "1");
            } catch {
              // 忽略隐私模式存储异常
            }
          }}
        />
      ) : null}
    </div>
  );
}

/* -------- 统一页内二级导航标签栏（.lk-subtabs / .lk-subtab） -------- */

export function ResourcesSubtabs({ slug }: { slug: string }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isTrash = pathname.includes(`/w/${slug}/trash`);
  return (
    <nav className="lk-subtabs mb-5" aria-label="资源管理导航">
      <Link
        to="/w/$slug/resources"
        params={{ slug }}
        className="lk-subtab"
        data-active={!isTrash ? "true" : undefined}
        aria-current={!isTrash ? "page" : undefined}
      >
        全部资源
      </Link>
      <Link
        to="/w/$slug/trash"
        params={{ slug }}
        className="lk-subtab"
        data-active={isTrash ? "true" : undefined}
        aria-current={isTrash ? "page" : undefined}
      >
        回收站
      </Link>
    </nav>
  );
}

export function SettingsSubtabs({ slug }: { slug: string }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isAudit = pathname.includes(`/w/${slug}/audit`);
  return (
    <nav className="lk-subtabs mb-5" aria-label="空间设置导航">
      <Link
        to="/w/$slug/settings"
        params={{ slug }}
        className="lk-subtab"
        data-active={!isAudit ? "true" : undefined}
        aria-current={!isAudit ? "page" : undefined}
      >
        常规设置
      </Link>
      <Link
        to="/w/$slug/audit"
        params={{ slug }}
        className="lk-subtab"
        data-active={isAudit ? "true" : undefined}
        aria-current={isAudit ? "page" : undefined}
      >
        操作审计
      </Link>
    </nav>
  );
}

export function SupportSubtabs({ unreadCount }: { unreadCount?: number }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { user } = useAuth();
  const noticesQuery = useQuery({
    queryKey: ["shell-unread", user?.id ?? "anon", "notifications"],
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: Boolean(user) && typeof unreadCount !== "number",
    staleTime: 60_000,
  });
  const resolvedUnread =
    typeof unreadCount === "number"
      ? unreadCount
      : (noticesQuery.data ?? []).filter((n) => !n.read_at).length;

  const isTickets = pathname.startsWith("/tickets");
  const isAppeals = pathname.startsWith("/appeals");
  const isInbox = pathname.startsWith("/inbox");

  return (
    <nav className="lk-subtabs mb-5" aria-label="支持中心导航">
      <Link
        to="/tickets"
        className="lk-subtab"
        data-active={isTickets ? "true" : undefined}
        aria-current={isTickets ? "page" : undefined}
      >
        工单支持
      </Link>
      <Link
        to="/appeals"
        className="lk-subtab"
        data-active={isAppeals ? "true" : undefined}
        aria-current={isAppeals ? "page" : undefined}
      >
        申诉记录
      </Link>
      <Link
        to="/inbox"
        className="lk-subtab"
        data-active={isInbox ? "true" : undefined}
        aria-current={isInbox ? "page" : undefined}
      >
        <span>站内消息</span>
        {resolvedUnread > 0 ? (
          <span className="lk-subtab-count">{resolvedUnread}</span>
        ) : null}
      </Link>
    </nav>
  );
}

export function AccountSubtabs() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const tabs: Array<{ to: "/account/profile" | "/account/security" | "/account/notifications" | "/account/privacy"; label: string }> = [
    { to: "/account/profile", label: "个人资料" },
    { to: "/account/security", label: "安全与登录" },
    { to: "/account/notifications", label: "通知偏好" },
    { to: "/account/privacy", label: "隐私与注销" },
  ];
  return (
    <nav className="lk-subtabs mb-5" aria-label="账号与安全导航">
      {tabs.map((tab) => {
        const isActive = pathname.startsWith(tab.to);
        return (
          <Link
            key={tab.to}
            to={tab.to}
            className="lk-subtab"
            data-active={isActive ? "true" : undefined}
            aria-current={isActive ? "page" : undefined}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** 面向未启用两步验证（TOTP）的正常活跃用户的单行克制安全提醒条 */
function MfaSecurityNudge({ pathname }: { pathname: string }) {
  const { user } = useAuth();
  const [dismissed, setDismissed] = useState<boolean>(() => isMfaNudgeDismissed(user?.id));

  useEffect(() => {
    setDismissed(isMfaNudgeDismissed(user?.id));
  }, [pathname, user?.id, user?.mfa]);

  if (
    !user ||
    user.state !== "active" ||
    user.mfa ||
    pathname.startsWith("/account/security") ||
    dismissed
  ) {
    return null;
  }

  const handleDismiss = () => {
    dismissMfaNudge(user.id);
    setDismissed(true);
  };

  return (
    <aside
      className="dash-mfa-nudge no-print mb-5"
      aria-label="账号安全建议"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className="dash-mfa-nudge-icon" aria-hidden="true">
          <Icon name="security" size={16} />
        </span>
        <p className="min-w-0 text-[13px] leading-5 text-[var(--fg)]">
          建议开启两步验证（TOTP），为您的短链、文件与账单再添一层账号保护。
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Link
          to="/account/security"
          hash="mfa"
          className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
        >
          立即开启
        </Link>
        <button
          type="button"
          className="dash-mfa-nudge-dismiss"
          onClick={handleDismiss}
        >
          7 天内不再提醒
        </button>
      </div>
    </aside>
  );
}

interface NavItem {
  label: string;
  icon: IconName;
  to?: string;
  params?: { slug: string };
  matchPrefixes?: string[];
  badge?: number;
  alertDot?: string;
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
  const [refreshingWs, setRefreshingWs] = useState(false);
  const { scope } = useScope();
  const { user, workspaces, meta, loading: authLoading, refreshAuth, logout } = useAuth();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const noticesQuery = useQuery({
    queryKey: ["shell-unread", user?.id ?? "anon", "notifications"],
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: Boolean(user),
    staleTime: 60_000,
  });
  const unreadCount = (noticesQuery.data ?? []).filter((n) => !n.read_at).length;

  // 桌面与移动端断点切换时自动复位抽屉状态，杜绝 1440->390 残留半透明侧栏遮挡正文
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onResize = () => {
      setDrawerOpen(false);
    };
    mq.addEventListener?.("change", onResize);
    return () => mq.removeEventListener?.("change", onResize);
  }, []);

  const activeWs =
    workspaces.find((ws) => ws.slug === scope.workspaceSlug) ??
    workspaces[0] ??
    null;
  const activeSlug = activeWs?.slug ?? null;
  const hasWorkspace = activeSlug !== null;
  const regionLabel = formatRegionZh(activeWs?.region ?? scope.region);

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

  // 切回标签页时兜底清理可能残留的 body 滚动锁（无活动对话框却仍为 hidden）
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const hasDialog = Boolean(
        document.querySelector('[role="dialog"], [role="alertdialog"]'),
      );
      if (!hasDialog && document.body.style.overflow === "hidden") {
        document.body.style.overflow = "";
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const wsRoute = (to: string, extraMatches?: string[]): Pick<NavItem, "to" | "params" | "matchPrefixes" | "stageNote"> =>
    activeSlug
      ? {
          to,
          params: { slug: activeSlug },
          matchPrefixes: extraMatches?.map((p) => p.replace("$slug", activeSlug)),
        }
      : { stageNote: "需可用空间" };

  // Linear / Dub 级舒展通透 14 项侧栏结构（3 个清晰分组）
  const workbenchItems: NavItem[] = [
    { label: "控制台概览", icon: "sparkles", to: "/" },
    { label: "短链接", icon: "url", ...wsRoute("/w/$slug/links") },
    { label: "文件存储", icon: "file", ...wsRoute("/w/$slug/files") },
    { label: "文本分享", icon: "text", ...wsRoute("/w/$slug/text") },
    { label: "个人主页", icon: "bio", ...wsRoute("/w/$slug/bio") },
    { label: "数据分析", icon: "stats", ...wsRoute("/w/$slug/analytics") },
  ];

  const workspaceItems: NavItem[] = [
    {
      label: "全部资源",
      icon: "layers",
      ...wsRoute("/w/$slug/resources", ["/w/$slug/trash"]),
    },
    { label: "域名管理", icon: "domain", ...wsRoute("/w/$slug/domains") },
    { label: "成员与权限", icon: "team", ...wsRoute("/w/$slug/members") },
    { label: "开发者 API", icon: "api", ...wsRoute("/w/$slug/developers") },
    { label: "套餐与账单", icon: "billing", ...wsRoute("/w/$slug/billing") },
    {
      label: "空间设置",
      icon: "settings",
      ...wsRoute("/w/$slug/settings", ["/w/$slug/audit"]),
    },
  ];

  const supportAndAccountItems: NavItem[] = [
    {
      label: "支持中心",
      icon: "review",
      to: "/tickets",
      matchPrefixes: ["/appeals", "/inbox"],
      badge: unreadCount > 0 ? unreadCount : undefined,
    },
    {
      label: "账号与安全",
      icon: "user",
      to: "/account/profile",
      matchPrefixes: ["/account/"],
      alertDot: user && !user.mfa ? "尚未开启两步验证" : undefined,
    },
  ];

  const renderNavItem = (item: NavItem) => {
    if (item.to) {
      const targetPath = item.params
        ? item.to.replace("$slug", item.params.slug)
        : item.to;
      const matchedExtra = (item.matchPrefixes ?? []).some((prefix) =>
        pathname.startsWith(prefix),
      );
      const isActive =
        item.to === "/"
          ? pathname === "/"
          : pathname.startsWith(targetPath) || matchedExtra;

      return (
        <Link
          key={item.label}
          to={item.to as never}
          params={item.params as never}
          className="dash-nav-link"
          data-active={isActive ? "true" : undefined}
          aria-current={isActive ? "page" : undefined}
          title={item.label}
          aria-label={
            item.badge && item.badge > 0
              ? `${item.label}（${item.badge} 条未读）`
              : item.label
          }
        >
          <Icon name={item.icon} size={17} />
          {item.badge && item.badge > 0 ? (
            <span className="dash-nav-badge-dot" aria-hidden="true" />
          ) : item.alertDot ? (
            <span
              className="dash-nav-badge-dot dash-nav-badge-dot--amber"
              aria-hidden="true"
            />
          ) : null}
          <span className="dash-nav-label">
            <span className="truncate">{item.label}</span>
            {item.badge && item.badge > 0 ? (
              <span className="lk-tabular shrink-0 rounded-full bg-[var(--tone-blue-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-[var(--tone-blue-fg)]">
                {item.badge > 99 ? "99+" : item.badge}
              </span>
            ) : item.alertDot ? (
              <span
                className="dash-nav-alert-dot"
                role="img"
                aria-label={item.alertDot}
                title={item.alertDot}
              />
            ) : null}
          </span>
        </Link>
      );
    }

    return (
      <span
        key={item.label}
        className="dash-nav-link"
        aria-disabled="true"
        aria-label={item.label}
        title={
          !hasWorkspace
            ? `${item.label}（当前账号暂无可用工作空间，请先刷新同步空间）`
            : `${item.label}（计划于 ${item.stageNote ?? "后续阶段"} 开放）`
        }
      >
        <Icon name={item.icon} size={17} />
        <span className="dash-nav-label">
          <span className="truncate">{item.label}</span>
          {hasWorkspace && item.stageNote ? (
            <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--muted)]">
              {item.stageNote}
            </span>
          ) : null}
        </span>
      </span>
    );
  };

  const handleRefreshWorkspaces = async () => {
    setRefreshingWs(true);
    try {
      await refreshAuth();
    } finally {
      setRefreshingWs(false);
    }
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

        {workspaces.length > 0 && activeSlug ? (
          <div className="dash-ws-switcher-wrap">
            <div className="dash-ws-switcher-box">
              <label
                htmlFor="workspace-switcher"
                className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--muted)]"
              >
                <span>当前空间</span>
                <span>{regionLabel}</span>
              </label>
              <Select
                id="workspace-switcher"
                className="h-8 pl-2.5 pr-7 text-[12.5px]"
                value={activeSlug}
                onChange={(e) => {
                  const nextSlug = e.target.value;
                  if (!nextSlug) return;
                  if (/^\/w\/[^/]+\/billing\/?$/.test(pathname)) {
                    const params = new URLSearchParams(window.location.search);
                    const nextSearch: Record<string, string> = {};
                    params.forEach((value, key) => {
                      const trimmed = value.trim();
                      if (trimmed) nextSearch[key] = trimmed;
                    });
                    void navigate({
                      to: "/w/$slug/billing",
                      params: { slug: nextSlug },
                      search: nextSearch as never,
                    });
                    return;
                  }
                  void navigate({
                    to: "/w/$slug/resources",
                    params: { slug: nextSlug },
                  });
                }}
              >
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.slug}>
                    {ws.name}（{formatRoleLabel(ws.role)}）
                  </option>
                ))}
              </Select>
            </div>
          </div>
        ) : user && !authLoading ? (
          <div className="dash-ws-switcher-wrap">
            <div className="dash-ws-switcher-box space-y-2">
              <p className="text-xs font-medium text-[var(--warn)]">暂未检测到可用工作空间</p>
              <Button
                variant="secondary"
                size="sm"
                fullWidth
                pending={refreshingWs}
                loadingLabel="刷新中…"
                onClick={() => void handleRefreshWorkspaces()}
              >
                刷新空间列表
              </Button>
            </div>
          </div>
        ) : null}

        <nav className="dash-nav">
          <div className="dash-nav-group">
            <div className="dash-nav-group-label">分发工作台</div>
            <div className="dash-nav-list">
              {workbenchItems.map(renderNavItem)}
            </div>
          </div>

          <div className="dash-nav-group-divider" aria-hidden="true" />
          <div className="dash-nav-group">
            <div className="dash-nav-group-label">空间与协作</div>
            <div className="dash-nav-list">
              {workspaceItems.map(renderNavItem)}
            </div>
          </div>

          <div className="dash-nav-group-divider" aria-hidden="true" />
          <div className="dash-nav-group">
            <div className="dash-nav-group-label">支持与账号</div>
            <div className="dash-nav-list">
              {supportAndAccountItems.map(renderNavItem)}
            </div>
          </div>
        </nav>

        <div className="dash-sidebar-footer">
          <div className="dash-sidebar-footer-text dash-sidebar-meta">
            <span
              className="truncate font-medium text-[var(--fg)]"
              title={activeWs ? activeWs.name : "未分配工作空间"}
            >
              {activeWs ? activeWs.name : "暂无工作空间"}
            </span>
            <span className="shrink-0 rounded-[6px] border border-[var(--line)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-[var(--muted)]">
              {activeWs ? formatRoleLabel(activeWs.role) : regionLabel}
            </span>
          </div>
        </div>
      </aside>

      <div className="dash-main-col">
        <div className="dash-panel-frame">
          <SiteStatusBanners meta={meta} />
          <header className="dash-topbar">
            <div className="flex flex-1 min-w-0 items-center gap-3">
              <button
                type="button"
                className="lk-icon-btn dash-mobile-trigger"
                onClick={() => setDrawerOpen(true)}
                aria-label="打开导航菜单"
                aria-expanded={drawerOpen}
              >
                <Menu size={20} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-[15px] font-semibold tracking-tight text-[var(--fg)]">
                  {title}
                </h1>
                {subtitle ? (
                  <p className="truncate text-xs text-[var(--muted)]">{subtitle}</p>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              {user ? (() => {
                const accountLabel =
                  user.email?.trim() ||
                  user.display_name?.trim() ||
                  (user.state === "suspended" ? "账号已限制" : user.state === "closing" ? "注销冷静期" : "我的账号");
                const avatarChar = (user.display_name?.trim() || user.email?.trim() || "L").slice(0, 1).toUpperCase();
                const isWarning = user.state === "suspended" || user.state === "closing";
                const accountTip = user.email?.trim()
                  ? `当前账号：${user.email}（点击管理个人资料与安全）`
                  : "管理个人资料与安全";
                return (
                  <Link
                    to="/account/profile"
                    className={`lk-user-chip hidden max-w-[148px] md:inline-flex lg:max-w-[220px] ${
                      isWarning
                        ? "border-[var(--tone-amber-border)] bg-[var(--tone-amber-bg)] text-[var(--tone-amber-fg)]"
                        : ""
                    }`}
                    aria-label={accountTip}
                    title={accountTip}
                  >
                    <span className="lk-user-avatar" aria-hidden="true">
                      {avatarChar}
                    </span>
                    <span
                      className={`lk-user-chip-name min-w-0 max-w-[96px] lg:max-w-[168px] ${
                        isWarning ? "text-[var(--tone-amber-fg)]" : ""
                      }`}
                    >
                      {accountLabel}
                    </span>
                  </Link>
                );
              })() : (
                <div className="hidden h-9 items-center rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] px-3 text-xs font-medium text-[var(--muted)] sm:inline-flex">
                  未登录
                </div>
              )}

              <Link
                to="/inbox"
                className="lk-icon-btn relative inline-flex"
                aria-label={unreadCount > 0 ? `站内消息（${unreadCount} 条未读）` : "站内消息"}
                title={unreadCount > 0 ? `站内消息（${unreadCount} 条未读）` : "站内消息"}
              >
                <Icon name="bell" size="inline" />
                {unreadCount > 0 ? (
                  <span
                    className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[var(--danger)] ring-2 ring-[var(--shell-panel-bg)]"
                    aria-hidden="true"
                  />
                ) : null}
              </Link>

              <SiteThemeControl />

              {user ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  pending={loggingOut}
                  loadingLabel="退出中…"
                  onClick={() => void handleLogout()}
                >
                  退出
                </Button>
              ) : (
                <Link
                  to="/login"
                  className="lk-btn lk-btn-secondary lk-btn-sm shrink-0 whitespace-nowrap no-underline"
                >
                  登录
                </Link>
              )}
            </div>
          </header>

          <main id="dashboard-main" key={pathname} className="dash-content lk-fade-in">
            <MfaSecurityNudge pathname={pathname} />
            {user && !authLoading && !hasWorkspace ? (
              <div className="mb-5">
                <Alert tone="warn" title="当前账号尚未分配可用工作空间">
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
                    <span>
                      空间级菜单已暂时禁用，请点击右侧按钮重新同步；若刚完成人工邮箱验证，请稍候刷新或提交工单联系支持团队。
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      pending={refreshingWs}
                      loadingLabel="同步中…"
                      onClick={() => void handleRefreshWorkspaces()}
                    >
                      重新加载空间
                    </Button>
                  </div>
                </Alert>
              </div>
            ) : null}
            {actions ? (
              <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                {actions}
              </div>
            ) : null}
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
