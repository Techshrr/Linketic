import { Suspense, lazy, useEffect, useRef, useState, type ComponentType, type FormEvent, type ReactNode } from "react";
import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useParams,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Icon,
  KpiStripSkeleton,
  ListSkeleton,
  PageSkeleton,
  PasswordInput,
  PasswordStrengthMeter,
  QuotaBar,
  StatusBadge,
  TextInput,
  evaluatePasswordStrength,
  toast,
  type CaptchaProviderType,
  type CaptchaSubmission,
  type IconName,
  type PageSkeletonVariant,
} from "@linketic/ui";
import { DashboardShell } from "./components/DashboardShell";
import { RouteErrorFallback, isChunkLoadError } from "./components/ErrorBoundary";
import {
  ApiError,
  checkEmailVerifyStatus,
  createIdempotencyKey,
  ensureCsrf,
  fetchLegalPolicies,
  fetchWorkspaceDomains,
  fetchWorkspaceResources,
  formatApiError,
  listCustomerTickets,
  readPendingHandoffTicket,
  registerAccount,
  resendVerificationEmail,
  verifyEmailToken,
  type LoginResult,
  type PolicyItem,
  type WorkspaceItem,
} from "./lib/api";
import {
  cancelAccountClosure,
  finishSocialSignup,
  listNotifications,
  verifyMfaLogin,
} from "./lib/apiM2";
import { getWorkspaceBill } from "./lib/apiM7";
import { useAuth } from "./lib/auth";
import { useScope } from "./lib/scope";
import { formatDateTime, formatRoleLabel, getResourceStatusMeta } from "./lib/resourceStatus";
import {
  formatDecimalBytes,
  formatRegionZh,
  formatTierNameZh,
  getWebLegalUrl,
  getWebOrigin,
  isLocalHostname,
  isValidEmail,
} from "./lib/meta";
import {
  readPlanIntentToken,
  resolvePostAuthDestination,
  sanitizePlanIntent,
  savePlanIntentToken,
} from "./lib/planIntent";
import { safeNextPath } from "./lib/redirect";
import {
  AuthCaptchaWidget,
  AuthFormSkeleton,
  AuthLayout,
  AuthNextStepView,
  ForgotPasswordPage,
  GithubCallbackPage,
  LegalPolicyStatusNotice,
  LoginPage,
  ResetPasswordPage,
  SocialAuthSection,
  prefetchAuthCaptchaConfig,
  triggerShake,
  useGoogleOneTap,
  type PrefetchedCaptchaConfig,
} from "./pages/AuthPages";
import {
  classifyLegalFetchError,
  extractRequiredLegalDocs,
  hasLegalVersionChanged,
  toLegalVersionSnapshot,
  type LegalVersionSnapshot,
} from "./lib/legal";

const CHUNK_RETRY_STORAGE_PREFIX = "lk_chunk_retry:";

/**
 * 按需分包加载封装：首次遇到 chunk 404/旧版缓存失败时安全刷新一次，
 * 若仍失败则交由路由 defaultErrorComponent 展示简体中文刷新重试界面。
 */
function lazyWithRetry<T extends ComponentType<any>>(
  chunkKey: string,
  loader: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    const storageKey = `${CHUNK_RETRY_STORAGE_PREFIX}${chunkKey}`;
    try {
      const mod = await loader();
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {
        // 忽略受限存储
      }
      return mod;
    } catch (err) {
      if (isChunkLoadError(err) && typeof window !== "undefined") {
        try {
          const alreadyRetried = window.sessionStorage.getItem(storageKey) === "1";
          if (!alreadyRetried) {
            window.sessionStorage.setItem(storageKey, "1");
            window.location.reload();
            return new Promise<{ default: T }>(() => {
              // 刷新过程中保持挂起，避免闪现错误页
            });
          }
        } catch {
          // 存储不可用时直接抛给错误边界，由用户手动刷新重试
        }
      }
      throw err;
    }
  });
}

function withLazy(
  LazyComp: ComponentType,
  variant: PageSkeletonVariant,
  label = "正在加载页面…",
): () => ReactNode {
  return function LazyRouteWrapper() {
    const pathname = useRouterState({ select: (s) => s.location.pathname });
    return (
      <Suspense fallback={<PageSkeleton variant={variant} pathname={pathname} label={label} />}>
        <LazyComp />
      </Suspense>
    );
  };
}

const ProfilePage = withLazy(
  lazyWithRetry("account-profile", () =>
    import("./pages/AccountPages").then((m) => ({ default: m.ProfilePage })),
  ),
  "dashboard-settings",
);
const SecurityPage = withLazy(
  lazyWithRetry("account-security", () =>
    import("./pages/AccountPages").then((m) => ({ default: m.SecurityPage })),
  ),
  "dashboard-settings",
);
const NotificationsPrefPage = withLazy(
  lazyWithRetry("account-notifications", () =>
    import("./pages/AccountPages").then((m) => ({ default: m.NotificationsPrefPage })),
  ),
  "dashboard-settings",
);
const PrivacyPage = withLazy(
  lazyWithRetry("account-privacy", () =>
    import("./pages/AccountPages").then((m) => ({ default: m.PrivacyPage })),
  ),
  "dashboard-settings",
);
const AcceptInvitePage = withLazy(
  lazyWithRetry("accept-invite", () =>
    import("./pages/WorkspacePages").then((m) => ({ default: m.AcceptInvitePage })),
  ),
  "dashboard-settings",
);
const AuditPage = withLazy(
  lazyWithRetry("workspace-audit", () =>
    import("./pages/WorkspacePages").then((m) => ({ default: m.AuditPage })),
  ),
  "dashboard-table",
);
const MembersPage = withLazy(
  lazyWithRetry("workspace-members", () =>
    import("./pages/WorkspacePages").then((m) => ({ default: m.MembersPage })),
  ),
  "dashboard-table",
);
const WorkspaceSettingsPage = withLazy(
  lazyWithRetry("workspace-settings", () =>
    import("./pages/WorkspacePages").then((m) => ({ default: m.WorkspaceSettingsPage })),
  ),
  "dashboard-settings",
);
const AppealsPage = withLazy(
  lazyWithRetry("appeals", () =>
    import("./pages/InboxAppealsPages").then((m) => ({ default: m.AppealsPage })),
  ),
  "dashboard-table",
);
const InboxPage = withLazy(
  lazyWithRetry("inbox", () =>
    import("./pages/InboxAppealsPages").then((m) => ({ default: m.InboxPage })),
  ),
  "dashboard-table",
);
const TicketsPage = withLazy(
  lazyWithRetry("tickets", () =>
    import("./pages/TicketsPage").then((m) => ({ default: m.TicketsPage })),
  ),
  "dashboard-table",
);
const WorkspaceLinksPage = withLazy(
  lazyWithRetry("workspace-links", () =>
    import("./pages/WorkspaceResourcesPage").then((m) => ({ default: m.WorkspaceLinksPage })),
  ),
  "dashboard-table",
);
const WorkspaceResourcesPage = withLazy(
  lazyWithRetry("workspace-resources", () =>
    import("./pages/WorkspaceResourcesPage").then((m) => ({ default: m.WorkspaceResourcesPage })),
  ),
  "dashboard-table",
);
const ResourceDetailPage = withLazy(
  lazyWithRetry("resource-detail", () =>
    import("./pages/ResourceDetailPage").then((m) => ({ default: m.ResourceDetailPage })),
  ),
  "dashboard-table",
);
const TrashPage = withLazy(
  lazyWithRetry("trash", () =>
    import("./pages/TrashPage").then((m) => ({ default: m.TrashPage })),
  ),
  "dashboard-table",
);
const DomainsPage = withLazy(
  lazyWithRetry("domains", () =>
    import("./pages/DomainsPage").then((m) => ({ default: m.DomainsPage })),
  ),
  "dashboard-table",
);
const FilesPage = withLazy(
  lazyWithRetry("files", () =>
    import("./pages/FilesPage").then((m) => ({ default: m.FilesPage })),
  ),
  "dashboard-table",
);
const TextPage = withLazy(
  lazyWithRetry("text", () =>
    import("./pages/TextPage").then((m) => ({ default: m.TextPage })),
  ),
  "dashboard-table",
);
const BioPage = withLazy(
  lazyWithRetry("bio", () =>
    import("./pages/BioPage").then((m) => ({ default: m.BioPage })),
  ),
  "dashboard-table",
);
const AnalyticsPage = withLazy(
  lazyWithRetry("analytics", () =>
    import("./pages/AnalyticsPage").then((m) => ({ default: m.AnalyticsPage })),
  ),
  "dashboard-analytics",
);
const DevelopersPage = withLazy(
  lazyWithRetry("developers", () =>
    import("./pages/DevelopersPage").then((m) => ({ default: m.DevelopersPage })),
  ),
  "dashboard-settings",
);
const BillingPage = withLazy(
  lazyWithRetry("billing", () =>
    import("./pages/BillingPage").then((m) => ({ default: m.BillingPage })),
  ),
  "dashboard-billing",
);
const InvoiceDetailPage = withLazy(
  lazyWithRetry("invoice-detail", () =>
    import("./pages/InvoiceDetailPage").then((m) => ({ default: m.InvoiceDetailPage })),
  ),
  "dashboard-billing",
);
const UnsubscribePage = withLazy(
  lazyWithRetry("unsubscribe", () =>
    import("./pages/UnsubscribePage").then((m) => ({ default: m.UnsubscribePage })),
  ),
  "dashboard-settings",
);

function resolveDashboardSkeletonVariant(pathname: string): PageSkeletonVariant {
  if (pathname === "/" || /^\/w\/[^/]+\/?$/.test(pathname)) {
    return "dashboard";
  }
  if (/^\/w\/[^/]+\/analytics(?:\/|$)/.test(pathname)) {
    return "dashboard-analytics";
  }
  if (/^\/w\/[^/]+\/billing(?:\/|$)/.test(pathname)) {
    return "dashboard-billing";
  }
  if (
    /^\/account(?:\/|$)/.test(pathname) ||
    /^\/w\/[^/]+\/(?:settings|developers)(?:\/|$)/.test(pathname)
  ) {
    return "dashboard-settings";
  }
  return "dashboard-table";
}

/**
 * 强制未登录守卫：加载中渲染与当前路由 1:1 对应的真实外壳骨架；
 * 未登录立即跳转 /login?next=<安全相对路径>。
 */
function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const locationHref = useRouterState({
    select: (s) => `${s.location.pathname}${s.location.searchStr ?? ""}`,
  });

  useEffect(() => {
    if (loading || user) return;
    const next = safeNextPath(locationHref);
    void navigate({
      to: "/login",
      search: next ? { next } : {},
      replace: true,
    });
  }, [loading, user, locationHref, navigate]);

  if (loading || !user) {
    return (
      <PageSkeleton
        variant={resolveDashboardSkeletonVariant(pathname)}
        pathname={pathname}
        label="正在验证登录状态…"
      />
    );
  }

  return <>{children}</>;
}

function withAuth(Component: () => ReactNode) {
  return function GuardedRoute() {
    return (
      <RequireAuth>
        <Component />
      </RequireAuth>
    );
  };
}

function HomePage({ slug }: { slug?: string } = {}) {
  const { scope } = useScope();
  const navigate = useNavigate();
  const { user, workspaces, loading, meta, refreshAuth } = useAuth();
  const search = useSearch({ strict: false }) as {
    plan_intent?: string;
    promo?: string;
    plan?: string;
    period?: "month" | "year";
    currency?: "CNY" | "USD";
  };
  const [syncingWs, setSyncingWs] = useState(false);
  const firstWorkspace = workspaces[0];
  const activeSlug = slug ?? scope.workspaceSlug ?? firstWorkspace?.slug ?? null;
  const activeWs = workspaces.find((ws) => ws.slug === activeSlug) ?? firstWorkspace ?? null;
  const activeWid = activeWs?.id;
  const activePlanIntent = readPlanIntentToken(search.plan_intent);
  const webOrigin = getWebOrigin(meta);
  const pricingHref = webOrigin ? `${webOrigin.replace(/\/+$/, "")}/pricing` : "/pricing";

  useEffect(() => {
    if (search.plan_intent?.trim()) {
      savePlanIntentToken(search.plan_intent.trim());
    }
  }, [search.plan_intent]);

  // 从官网节日活动页跳转控制台带 ?promo=<slug> 时，自动引导至当前工作空间账单页
  useEffect(() => {
    if (!activeWs || slug || !search.promo) return;
    void navigate({
      to: "/w/$slug/billing",
      params: { slug: activeWs.slug },
      search: {
        ...(search.promo ? { promo: search.promo } : {}),
        ...(search.plan ? { plan: search.plan } : {}),
        ...(search.period ? { period: search.period } : {}),
        ...(search.currency ? { currency: search.currency } : {}),
      },
      replace: true,
    });
  }, [activeWs, slug, search.promo, search.plan, search.period, search.currency, navigate]);
  const greetingName = user?.display_name?.trim() || user?.email || "";
  const isActive = user?.state === "active";
  const accountBadge =
    user?.state === "active"
      ? { tone: "ok" as const, icon: "ok" as const, label: "账号正常" }
      : user?.state === "closing"
        ? { tone: "warn" as const, icon: "warn" as const, label: "注销冷静期" }
        : user?.state === "suspended"
          ? { tone: "danger" as const, icon: "danger" as const, label: "已限制" }
          : { tone: "neutral" as const, icon: "pending" as const, label: "待验证" };
  const regionLabel = formatRegionZh(activeWs?.region ?? scope.region);

  const resourcesQuery = useQuery({
    queryKey: ["overview", scope.region, user?.id ?? "anon", activeWid ?? "none", "resources"],
    queryFn: ({ signal }) => fetchWorkspaceResources(activeWid as string, { limit: 6 }, signal),
    enabled: Boolean(user && activeWid),
  });

  const domainsQuery = useQuery({
    queryKey: ["overview", scope.region, user?.id ?? "anon", activeWid ?? "none", "domains"],
    queryFn: ({ signal }) => fetchWorkspaceDomains(activeWid as string, signal),
    enabled: Boolean(user && activeWid),
  });

  const billQuery = useQuery({
    queryKey: ["overview", scope.region, user?.id ?? "anon", activeWid ?? "none", "billing"],
    queryFn: ({ signal }) => getWorkspaceBill(activeWid as string, signal),
    enabled: Boolean(user && activeWid),
  });

  const ticketsQuery = useQuery({
    queryKey: ["overview", user?.id ?? "anon", "tickets"],
    queryFn: ({ signal }) => listCustomerTickets({ limit: 10 }, signal),
    enabled: Boolean(user),
  });

  const noticesQuery = useQuery({
    queryKey: ["overview", user?.id ?? "anon", "notifications"],
    queryFn: ({ signal }) => listNotifications(signal),
    enabled: Boolean(user),
  });

  const recentResources = resourcesQuery.data?.items ?? [];
  const allDomains = domainsQuery.data ?? [];
  const activeCustomDomains = allDomains.filter((d) => !d.shared && d.state === "active").length;
  const customDomainTotal = allDomains.filter((d) => !d.shared && d.state !== "released").length;
  const openTickets = (ticketsQuery.data?.items ?? []).filter(
    (t) => t.status !== "closed" && t.status !== "resolved",
  ).length;
  const unreadNotices = (noticesQuery.data ?? []).filter((n) => !n.read_at).length;
  const usageItems = billQuery.data?.usage ?? [];

  const quickActions: Array<{
    title: string;
    desc: string;
    tone: "blue" | "green" | "purple" | "amber";
    icon: IconName;
    to: "/w/$slug/links" | "/w/$slug/files" | "/w/$slug/text" | "/w/$slug/bio";
  }> = [
    { title: "短网址", desc: "智能跳转与参数", tone: "blue", icon: "url", to: "/w/$slug/links" },
    { title: "文件存储", desc: "分片直传与扫描", tone: "green", icon: "file", to: "/w/$slug/files" },
    { title: "文本分享", desc: "加密与阅后即焚", tone: "amber", icon: "text", to: "/w/$slug/text" },
    { title: "个人主页", desc: "模块化导航聚合", tone: "purple", icon: "bio", to: "/w/$slug/bio" },
  ];

  const kpiLoading = loading || (Boolean(activeWid) && (resourcesQuery.isLoading || domainsQuery.isLoading || billQuery.isLoading));

  const formatKindLabel = (kind: string): { label: string; icon: IconName; chipClass: string } => {
    switch (kind) {
      case "file":
        return { label: "文件", icon: "file", chipClass: "lk-icon-chip lk-icon-chip-green" };
      case "text":
        return { label: "文本", icon: "text", chipClass: "lk-icon-chip lk-icon-chip-amber" };
      case "bio":
        return { label: "主页", icon: "bio", chipClass: "lk-icon-chip lk-icon-chip-purple" };
      default:
        return { label: "短链", icon: "url", chipClass: "lk-icon-chip lk-icon-chip-blue" };
    }
  };

  return (
    <DashboardShell title="控制台概览" subtitle={activeWs ? `${activeWs.name} · ${formatTierNameZh(activeWs.tier)} · ${regionLabel}` : regionLabel}>
      <div className="space-y-6">
        {!loading && user && workspaces.length === 0 && activePlanIntent ? (
          <div data-testid="no-workspace-plan-intent-banner">
            <Alert tone="info" title="已保留您的套餐选择引用（暂无可用工作空间）">
              <div className="space-y-2.5">
                <p className="text-xs leading-relaxed">
                  已为您保留来自官网的套餐选择引用（不会自动扣款或自动下单）。当前账号暂无可用工作空间，请先重新同步/创建工作空间，或联系支持团队协助开通工作空间后再进入账单页确认方案。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    pending={syncingWs}
                    loadingLabel="同步中…"
                    onClick={() => {
                      setSyncingWs(true);
                      void refreshAuth().finally(() => setSyncingWs(false));
                    }}
                  >
                    重新同步工作空间
                  </Button>
                  <Link
                    to="/tickets"
                    className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                  >
                    联系支持创建空间
                  </Link>
                  <a
                    href={pricingHref}
                    className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                  >
                    返回官网重选
                  </a>
                </div>
              </div>
            </Alert>
          </div>
        ) : null}

        {/* 顶部简洁欢迎栏 + 主次分明快捷操作 */}
        <section className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="truncate text-[22px] font-semibold tracking-tight text-[var(--fg)]">
                {greetingName ? `欢迎回来，${greetingName}` : "控制台概览"}
              </h2>
              {user ? (
                <StatusBadge
                  tone={accountBadge.tone}
                  icon={accountBadge.icon}
                  label={accountBadge.label}
                  reason={isActive ? undefined : "以服务端状态为准"}
                />
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted)]">
              当前账号共有 {workspaces.length} 个工作空间
              {activeWs ? ` · ${activeWs.name}（${formatRoleLabel(activeWs.role)}）` : ""}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeWs ? (
              <>
                <Link
                  to="/w/$slug/analytics"
                  params={{ slug: activeWs.slug }}
                  className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
                >
                  <Icon name="stats" size="inline" />
                  <span>访问统计</span>
                </Link>
                <Link
                  to="/w/$slug/files"
                  params={{ slug: activeWs.slug }}
                  className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
                >
                  <Icon name="upload" size="inline" />
                  <span>上传文件</span>
                </Link>
                <Link
                  to="/w/$slug/links"
                  params={{ slug: activeWs.slug }}
                  className="lk-btn lk-btn-primary lk-btn-sm whitespace-nowrap no-underline"
                >
                  <Icon name="create" size="inline" />
                  <span>新建短链</span>
                </Link>
              </>
            ) : (
              <Link
                to="/tickets"
                className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
              >
                提交工单
              </Link>
            )}
          </div>
        </section>

        {/* 一体化 4 列连体 KPI 指标条 */}
        {kpiLoading ? (
          <KpiStripSkeleton cols={4} />
        ) : (
          <section className="lk-kpi-strip" aria-label="关键运行指标">
            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">近期资源资产</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-blue" aria-hidden="true">
                  <Icon name="url" size="inline" />
                </span>
              </div>
              <div className="lk-tabular text-[28px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {resourcesQuery.isError ? "—" : recentResources.length}
              </div>
              <div className="text-xs text-[var(--muted)]">
                {activeWs ? (
                  <Link to="/w/$slug/resources" params={{ slug: activeWs.slug }} className="font-medium text-[var(--brand)] no-underline hover:underline">
                    查看全部资源
                  </Link>
                ) : (
                  "按工作空间隔离管理"
                )}
              </div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">自定义域名</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-green" aria-hidden="true">
                  <Icon name="domain" size="inline" />
                </span>
              </div>
              <div className="lk-tabular flex items-baseline gap-1.5 text-[28px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                <span>{domainsQuery.isError ? "—" : activeCustomDomains}</span>
                <span className="text-xs font-normal text-[var(--muted)]">
                  / {domainsQuery.isError ? "—" : customDomainTotal} 已生效
                </span>
              </div>
              <div className="text-xs text-[var(--muted)]">
                {activeWs ? (
                  <Link to="/w/$slug/domains" params={{ slug: activeWs.slug }} className="font-medium text-[var(--brand)] no-underline hover:underline">
                    配置 DNS 与证书
                  </Link>
                ) : (
                  "支持 CNAME 与 A 记录展平"
                )}
              </div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">当前套餐</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-purple" aria-hidden="true">
                  <Icon name="billing" size="inline" />
                </span>
              </div>
              <div className="text-[24px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                {activeWs ? formatTierNameZh(activeWs.tier) : "免费版"}
              </div>
              <div className="text-xs text-[var(--muted)]">
                {activeWs ? (
                  <Link to="/w/$slug/billing" params={{ slug: activeWs.slug }} className="font-medium text-[var(--brand)] no-underline hover:underline">
                    管理配额与账单
                  </Link>
                ) : (
                  `共 ${workspaces.length} 个工作空间`
                )}
              </div>
            </div>

            <div className="lk-kpi-cell">
              <div className="lk-kpi-head">
                <span className="text-xs font-medium text-[var(--muted)]">待办与未读</span>
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-amber" aria-hidden="true">
                  <Icon name="notification" size="inline" />
                </span>
              </div>
              <div className="lk-tabular flex items-baseline gap-1.5 text-[28px] font-semibold leading-tight tracking-tight text-[var(--fg)]">
                <span>{ticketsQuery.isError ? "—" : openTickets}</span>
                <span className="text-xs font-normal text-[var(--muted)]">
                  工单 · {noticesQuery.isError ? "—" : unreadNotices} 未读消息
                </span>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <Link to="/inbox" className="font-medium text-[var(--brand)] no-underline hover:underline">
                  站内消息
                </Link>
                <Link to="/tickets" className="text-[var(--muted)] no-underline hover:text-[var(--fg)] hover:underline">
                  工单支持
                </Link>
              </div>
            </div>
          </section>
        )}

        {/* 开放式黄金比例双栏工作台（左 8 列无框近期资源台账，右 4 列细线分隔配额 + 快捷创建） */}
        <section className="dash-section-divider grid gap-8 lg:grid-cols-12">
          <div className="flex min-w-0 flex-col lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3.5">
              <div>
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">近期资源资产</h2>
                <p className="text-xs text-[var(--muted)]">最近更新的短链、文件、文本与个人主页</p>
              </div>
              {activeWs ? (
                <div className="flex items-center gap-1.5">
                  <Link
                    to="/w/$slug/analytics"
                    params={{ slug: activeWs.slug }}
                    className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                  >
                    访问统计
                  </Link>
                  <Link
                    to="/w/$slug/resources"
                    params={{ slug: activeWs.slug }}
                    className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                  >
                    查看全部
                  </Link>
                </div>
              ) : null}
            </div>

            {resourcesQuery.isLoading ? (
              <div className="border-t border-[var(--line)] py-4">
                <ListSkeleton rows={4} showAvatar />
              </div>
            ) : resourcesQuery.isError ? (
              <div className="border-t border-[var(--line)] py-8">
                <EmptyState
                  kind="error"
                  title="加载资源概览失败"
                  description={formatApiError(resourcesQuery.error)}
                  action={
                    <Button variant="secondary" size="sm" onClick={() => void resourcesQuery.refetch()}>
                      重试
                    </Button>
                  }
                />
              </div>
            ) : recentResources.length === 0 ? (
              <div className="flex flex-1 items-center justify-center border-t border-[var(--line)] py-10">
                <EmptyState
                  kind="empty"
                  title="当前空间还没有分发资源"
                  description="创建第一条短网址、上传文件或发布文本后，将在此实时显示。"
                  action={
                    activeWs ? (
                      <Link
                        to="/w/$slug/resources"
                        params={{ slug: activeWs.slug }}
                        className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                      >
                        立即创建
                      </Link>
                    ) : undefined
                  }
                />
              </div>
            ) : (
              <ul className="dash-ledger divide-y divide-[var(--line)]">
                {recentResources.map((item) => {
                  const kindMeta = formatKindLabel(item.resource_type);
                  const statusMeta = getResourceStatusMeta(item);
                  return (
                    <li
                      key={item.id}
                      className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-2 py-3.5"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <span className={kindMeta.chipClass} aria-hidden="true">
                          <Icon name={kindMeta.icon} size="inline" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            {activeWs ? (
                              <Link
                                to="/w/$slug/resources/$id"
                                params={{ slug: activeWs.slug, id: item.id }}
                                className="truncate text-sm font-medium text-[var(--fg)] no-underline hover:text-[var(--brand)]"
                              >
                                {item.title || item.short_url || item.id}
                              </Link>
                            ) : (
                              <span className="truncate text-sm font-medium text-[var(--fg)]">
                                {item.title || item.short_url || item.id}
                              </span>
                            )}
                            <span className="rounded-[6px] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--muted)]">
                              {kindMeta.label}
                            </span>
                          </div>
                          <div className="lk-mono mt-0.5 truncate text-xs text-[var(--muted)]">
                            {item.short_url || "尚未分配公开短链"}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <StatusBadge tone={statusMeta.tone} icon={statusMeta.icon} label={statusMeta.label} />
                        <span className="lk-tabular hidden text-xs text-[var(--muted)] sm:inline">
                          {formatDateTime(item.updated_at)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-6 border-t border-[var(--line)] pt-6 lg:col-span-4 lg:border-l lg:border-t-0 lg:pl-7 lg:pt-0">
            {/* 空间配额进度（无外盒） */}
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">空间配额消耗</h2>
                {activeWs ? (
                  <Link
                    to="/w/$slug/billing"
                    params={{ slug: activeWs.slug }}
                    className="text-xs font-medium text-[var(--brand)] no-underline hover:underline"
                  >
                    升级套餐
                  </Link>
                ) : null}
              </div>

              {billQuery.isLoading ? (
                <ListSkeleton rows={3} showAvatar={false} />
              ) : usageItems.length === 0 ? (
                <p className="text-xs text-[var(--muted)]">暂无可展示的配额统计数据。</p>
              ) : (
                <div className="space-y-3.5">
                  {usageItems.slice(0, 4).map((u) => {
                    const isByte = u.metric.includes("byte");
                    const labelMap: Record<string, string> = {
                      creations: "本月创建量",
                      links_month: "本月创建资源",
                      bytes_stored: "文件存储空间",
                      bytes_egress: "本月分发流量",
                      domains: "自定义域名",
                      bio: "个人主页数量",
                      members: "团队成员席位",
                      seats: "团队成员席位",
                      rpm: "接口调用速率",
                    };
                    return (
                      <QuotaBar
                        key={u.metric}
                        label={labelMap[u.metric] ?? u.metric}
                        used={u.used}
                        reserved={u.reserved}
                        limit={u.limit}
                        formatValue={isByte ? formatDecimalBytes : undefined}
                      />
                    );
                  })}
                </div>
              )}
            </div>

            {/* 开放式快捷创建栏 */}
            {activeWs ? (
              <div className="space-y-3 border-t border-[var(--line)] pt-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">快捷创建</h2>
                  <Link
                    to="/account/security"
                    hash={user?.mfa ? undefined : "mfa"}
                    className="text-xs text-[var(--muted)] no-underline hover:text-[var(--fg)]"
                  >
                    {user?.mfa ? "两步验证已开启" : "开启两步验证"}
                  </Link>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {quickActions.map((act) => (
                    <Link
                      key={act.to}
                      to={act.to}
                      params={{ slug: activeWs.slug }}
                      className="dash-quick-link flex flex-col gap-2 rounded-[10px] border border-[var(--line)] bg-transparent p-3 no-underline"
                    >
                      <span className={`lk-icon-chip lk-icon-chip-sm lk-icon-chip-${act.tone}`} aria-hidden="true">
                        <Icon name={act.icon} size="inline" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-semibold text-[var(--fg)]">{act.title}</div>
                        <div className="truncate text-[11.5px] text-[var(--muted)]">{act.desc}</div>
                      </div>
                    </Link>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </DashboardShell>
  );
}

function WorkspaceHomeRoute() {
  const { slug } = useParams({ from: "/w/$slug" });
  const { user, workspaces, loading } = useAuth();
  const { setWorkspaceScope } = useScope();
  const matchedWs = workspaces.find((ws) => ws.slug === slug) ?? null;

  useEffect(() => {
    if (matchedWs) {
      setWorkspaceScope({ workspaceId: matchedWs.id, workspaceSlug: matchedWs.slug });
    }
  }, [matchedWs, setWorkspaceScope]);

  if (loading) {
    return (
      <PageSkeleton
        variant="dashboard"
        pathname={`/w/${slug}`}
        label="正在加载工作空间…"
      />
    );
  }

  if (user && !matchedWs) {
    const fallbackWs = workspaces[0] ?? null;
    return (
      <DashboardShell title="无权访问">
        <div className="py-12">
          <EmptyState
            kind="no-match"
            title="无权访问该工作空间"
            description="您当前登录的账号未加入此工作空间，或该工作空间不存在。"
            action={
              fallbackWs ? (
                <Link
                  to="/w/$slug"
                  params={{ slug: fallbackWs.slug }}
                  className="lk-btn lk-btn-primary no-underline"
                >
                  返回默认工作空间
                </Link>
              ) : (
                <Link to="/" className="lk-btn lk-btn-primary no-underline">
                  返回默认工作空间
                </Link>
              )
            }
          />
        </div>
      </DashboardShell>
    );
  }

  return <HomePage slug={slug} />;
}

const PENDING_VERIFY_STORAGE_KEY = "lk_pending_email_verify_v1";
const PENDING_VERIFY_MAX_AGE_MS = 30 * 60 * 1000;
const EMAIL_VERIFIED_CHANNEL = "lk_email_verified";

interface PendingEmailVerifyState {
  watchToken: string;
  emailMasked: string;
  planIntent?: string;
  next?: string;
  createdAt: number;
}

function maskEmailForDisplay(raw: string): string {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at >= trimmed.length - 1) return "***";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function savePendingVerifyState(state: PendingEmailVerifyState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(PENDING_VERIFY_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 兼容禁用存储/隐私模式
  }
}

function clearPendingVerifyState(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(PENDING_VERIFY_STORAGE_KEY);
  } catch {
    // 兼容禁用存储/隐私模式
  }
}

function readPendingVerifyState(): PendingEmailVerifyState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_VERIFY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingEmailVerifyState> | null;
    if (
      !parsed ||
      typeof parsed.watchToken !== "string" ||
      !parsed.watchToken.trim() ||
      typeof parsed.emailMasked !== "string" ||
      typeof parsed.createdAt !== "number" ||
      !Number.isFinite(parsed.createdAt)
    ) {
      clearPendingVerifyState();
      return null;
    }
    const age = Date.now() - parsed.createdAt;
    if (age < -60_000 || age > PENDING_VERIFY_MAX_AGE_MS) {
      clearPendingVerifyState();
      return null;
    }
    return {
      watchToken: parsed.watchToken.trim(),
      emailMasked: parsed.emailMasked,
      ...(typeof parsed.planIntent === "string" && parsed.planIntent.trim()
        ? { planIntent: parsed.planIntent.trim() }
        : {}),
      ...(typeof parsed.next === "string" && parsed.next.trim()
        ? { next: parsed.next.trim() }
        : {}),
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

function broadcastEmailVerified(): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(EMAIL_VERIFIED_CHANNEL);
      ch.postMessage({ type: "verified", at: Date.now() });
      ch.close();
    }
  } catch {
    // 忽略不支持 BroadcastChannel 的环境
  }
}

function RegisterPage() {
  const search = useSearch({ from: "/register" }) as { next?: string; plan_intent?: string };
  const navigate = useNavigate();
  const { user, workspaces, loading, meta, refreshAuth } = useAuth();
  const planIntent = readPlanIntentToken(search.plan_intent);

  useEffect(() => {
    if (search.plan_intent?.trim()) savePlanIntentToken(search.plan_intent.trim());
  }, [search.plan_intent]);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [policyLoading, setPolicyLoading] = useState(true);
  const [policyAttempt, setPolicyAttempt] = useState(0);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyVersionChanged, setPolicyVersionChanged] = useState(false);
  const [registrationDisabledByServer, setRegistrationDisabledByServer] = useState(false);
  const [oneTapBlockedByUser, setOneTapBlockedByUser] = useState(false);
  const prevPolicyVersionRef = useRef<LegalVersionSnapshot | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [captcha, setCaptcha] = useState<CaptchaSubmission | null>(null);
  const [captchaProvider, setCaptchaProvider] = useState<CaptchaProviderType>("none");
  const [captchaReady, setCaptchaReady] = useState(false);
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pendingVerify, setPendingVerify] = useState<PendingEmailVerifyState | null>(() =>
    readPendingVerifyState(),
  );
  const [submitted, setSubmitted] = useState(() => readPendingVerifyState() !== null);
  const [verifyExpired, setVerifyExpired] = useState(false);
  const [captchaShakeKey, setCaptchaShakeKey] = useState(0);
  const [prefetchedCaptcha, setPrefetchedCaptcha] = useState<PrefetchedCaptchaConfig | undefined>(
    undefined,
  );
  const [captchaConfigReady, setCaptchaConfigReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void prefetchAuthCaptchaConfig("register").then((cfg) => {
      if (cancelled) return;
      if (cfg) {
        setPrefetchedCaptcha(cfg);
        setCaptchaProvider(cfg.provider);
      }
      setCaptchaConfigReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const [socialNextState, setSocialNextState] = useState<LoginResult["next"] | null>(null);
  const [socialChallenge, setSocialChallenge] = useState("");
  const emailRef = useRef<HTMLDivElement | null>(null);
  const passwordRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const captchaRef = useRef<HTMLInputElement | null>(null);
  const termsWrapRef = useRef<HTMLDivElement | null>(null);
  const termsRef = useRef<HTMLInputElement | null>(null);
  const idemKeyRef = useRef<string>(createIdempotencyKey());
  const syncingVerifiedRef = useRef(false);
  // 验证凭据只消费一次。会话暂时不可读时，下一轮只刷新会话。
  const verifiedSessionRef = useRef<{ token: string; workspaces?: WorkspaceItem[] } | null>(null);
  const registrationClosed = meta?.allow_registration === false || registrationDisabledByServer;
  const minPwLen = Math.max(8, Math.min(32, meta?.min_password_length ?? 8));

  const safeNext = safeNextPath(search.next);

  const navigateAfterVerifySync = async (
    syncedWorkspaces: WorkspaceItem[],
    overrideNext?: string | null,
    overridePlanIntent?: string | null,
  ) => {
    const dest = resolvePostAuthDestination({
      safeNext: safeNext ?? overrideNext ?? null,
      planIntent: planIntent ?? overridePlanIntent ?? null,
      workspaces: syncedWorkspaces,
      handoffTicket: readPendingHandoffTicket(),
      defaultTarget: "workspace",
    });
    if (dest.kind === "external_replace") {
      window.location.replace(dest.href);
      return;
    }
    if (dest.to === "/w/$slug/billing") {
      await navigate({
        to: dest.to,
        params: dest.params,
        search: dest.search as never,
        replace: true,
      });
      return;
    }
    if (dest.to === "/w/$slug/resources") {
      await navigate({
        to: dest.to,
        params: dest.params,
        search: dest.search as never,
        replace: true,
      });
      return;
    }
    await navigate({
      to: "/",
      search: dest.search as never,
      replace: true,
    });
  };

  useEffect(() => {
    if (!pendingVerify || verifyExpired) return;
    let cancelled = false;
    let inFlight = false;

    const completeVerifiedSync = async (fallbackWorkspaces?: WorkspaceItem[]) => {
      if (syncingVerifiedRef.current || cancelled) return;
      syncingVerifiedRef.current = true;
      try {
        const authState = await refreshAuth();
        if (cancelled) return;
        if (!authState.user) {
          syncingVerifiedRef.current = false;
          return;
        }
        clearPendingVerifyState();
        toast.ok("邮箱已在其他设备激活，正在进入控制台…");
        const targetWorkspaces =
          authState.workspaces.length > 0
            ? authState.workspaces
            : (fallbackWorkspaces ?? []);
        await navigateAfterVerifySync(
          targetWorkspaces,
          pendingVerify.next ?? null,
          pendingVerify.planIntent ?? null,
        );
      } catch {
        syncingVerifiedRef.current = false;
      }
    };

    const pollOnce = async (fromBroadcast = false) => {
      if (cancelled || inFlight || syncingVerifiedRef.current) return;
      if (Date.now() - pendingVerify.createdAt > PENDING_VERIFY_MAX_AGE_MS) {
        clearPendingVerifyState();
        setVerifyExpired(true);
        return;
      }
      inFlight = true;
      try {
        if (verifiedSessionRef.current?.token === pendingVerify.watchToken) {
          await completeVerifiedSync(verifiedSessionRef.current.workspaces);
          return;
        }
        const res = await checkEmailVerifyStatus(pendingVerify.watchToken);
        if (cancelled) return;
        if (res.status === "verified") {
          verifiedSessionRef.current = { token: pendingVerify.watchToken, workspaces: res.workspaces };
          await completeVerifiedSync(res.workspaces);
          return;
        }
        if (res.status === "expired") {
          if (fromBroadcast) {
            const authState = await refreshAuth();
            if (!cancelled && authState.user) {
              clearPendingVerifyState();
              toast.ok("邮箱已在其他设备激活，正在进入控制台…");
              await navigateAfterVerifySync(
                authState.workspaces,
                pendingVerify.next ?? null,
                pendingVerify.planIntent ?? null,
              );
              return;
            }
          }
          clearPendingVerifyState();
          setVerifyExpired(true);
        }
      } catch {
        // 网络抖动或限流时静默重试，避免误判为过期
      } finally {
        inFlight = false;
      }
    };

    void pollOnce(false);

    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      void pollOnce(false);
    }, 3000);

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void pollOnce(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(EMAIL_VERIFIED_CHANNEL);
        channel.onmessage = () => {
          void pollOnce(true);
        };
      }
    } catch {
      channel = null;
    }

    return () => {
      cancelled = true;
      syncingVerifiedRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      try {
        channel?.close();
      } catch {
        // ignore
      }
    };
  }, [pendingVerify, verifyExpired, refreshAuth, navigate, safeNext, planIntent]);

  useEffect(() => {
    if (loading || !user || submitted || pendingVerify || socialNextState) return;
    const dest = resolvePostAuthDestination({
      safeNext,
      planIntent,
      workspaces,
      defaultTarget: "home",
    });
    if (dest.kind === "external_replace") {
      window.location.replace(dest.href);
      return;
    }
    if (dest.to === "/w/$slug/billing") {
      void navigate({
        to: dest.to,
        params: dest.params,
        search: dest.search as never,
        replace: true,
      });
      return;
    }
    if (dest.to === "/w/$slug/resources") {
      void navigate({
        to: dest.to,
        params: dest.params,
        search: dest.search as never,
        replace: true,
      });
      return;
    }
    void navigate({
      to: "/",
      search: dest.search as never,
      replace: true,
    });
  }, [loading, user, workspaces, submitted, pendingVerify, socialNextState, safeNext, planIntent, navigate]);

  const handleSocialResult = async (result: LoginResult) => {
    if (result.next === "complete") {
      const authState = await refreshAuth();
      const dest = resolvePostAuthDestination({
        safeNext,
        planIntent,
        workspaces: authState.workspaces,
        handoffTicket: readPendingHandoffTicket(),
        defaultTarget: "workspace",
      });
      if (dest.kind === "external_replace") {
        window.location.replace(dest.href);
        return;
      }
      if (dest.to === "/w/$slug/billing") {
        await navigate({
          to: dest.to,
          params: dest.params,
          search: dest.search as never,
        });
        return;
      }
      if (dest.to === "/w/$slug/resources") {
        await navigate({
          to: dest.to,
          params: dest.params,
          search: dest.search as never,
        });
        return;
      }
      await navigate({
        to: "/",
        search: dest.search as never,
      });
      return;
    }
    setSocialNextState(result.next);
    setSocialChallenge(result.challenge ?? "");
    if (result.next === "verify_email") {
      setError("您的电子邮箱尚未完成验证，请先验证邮箱后再登录。");
    } else if (result.next === "link_required") {
      setNotice("检测到已有同邮箱账号。为保护账号安全，系统不会自动合并；请先登录原账号，再前往「安全与登录」主动绑定。");
    } else if (result.next === "pending") {
      setNotice("账号正在等待审核或处理，请稍后重试。");
    }
  };

  useEffect(() => {
    let cancelled = false;
    setPolicyLoading(true);
    setPolicyError(null);
    void (async () => {
      try {
        const list = await fetchLegalPolicies();
        if (cancelled) return;
        const nextSnap = toLegalVersionSnapshot(list);
        if (hasLegalVersionChanged(prevPolicyVersionRef.current, nextSnap)) {
          setAgreeTerms(false);
          setPolicyVersionChanged(true);
        }
        prevPolicyVersionRef.current = nextSnap;
        setPolicies(list);
      } catch (err) {
        if (!cancelled) setPolicyError(classifyLegalFetchError(err));
      } finally {
        if (!cancelled) setPolicyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [policyAttempt]);

  const legalDocs = extractRequiredLegalDocs(policies);
  const termsDoc = legalDocs.terms;
  const privacyDoc = legalDocs.privacy;

  const registerReturnPath =
    safeNext ??
    (planIntent ? `/register?plan_intent=${encodeURIComponent(planIntent)}` : "/");

  useGoogleOneTap({
    page: "register",
    returnPath: registerReturnPath,
    inBlockingFlow: Boolean(socialNextState || submitted || pendingVerify || registrationClosed),
    userInteracted:
      oneTapBlockedByUser || Boolean(email) || Boolean(password) || Boolean(confirmPassword),
    submitting,
    onResult: handleSocialResult,
    onError: (msg) => setError(msg),
  });

  const syncConfirmError = (nextPw: string, nextConfirm: string) => {
    const mismatch = Boolean(nextConfirm) && (nextConfirm.length >= nextPw.length || !nextPw.startsWith(nextConfirm)) && nextConfirm !== nextPw;
    setFieldErrors((prev) => {
      if (mismatch) {
        if (prev.confirm_password === "两次输入的密码不一致。") return prev;
        return { ...prev, confirm_password: "两次输入的密码不一致。" };
      }
      if (!prev.confirm_password) return prev;
      const copy = { ...prev };
      delete copy.confirm_password;
      return copy;
    });
  };

  const pwEval = evaluatePasswordStrength(password, minPwLen, email);
  const isRegComplete =
    legalDocs.ready &&
    Boolean(email.trim()) &&
    pwEval.valid &&
    confirmPassword === password &&
    agreeTerms &&
    captchaReady;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (registrationClosed) {
      setError("平台当前已暂停开放新账号注册，请稍后再试。");
      return;
    }

    const nextErrs: Record<string, string> = {};
    let firstInvalid: HTMLElement | null = null;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      nextErrs.email = "请输入电子邮箱。";
      triggerShake(emailRef.current);
      firstInvalid = firstInvalid ?? (emailRef.current?.querySelector("input") ?? null);
    } else if (!isValidEmail(trimmedEmail)) {
      nextErrs.email = "请输入有效的电子邮箱格式，例如 name@example.com。";
      triggerShake(emailRef.current);
      firstInvalid = firstInvalid ?? (emailRef.current?.querySelector("input") ?? null);
    }
    if (!pwEval.valid) {
      nextErrs.password = pwEval.reason || `密码需至少 ${minPwLen} 位且同时包含大小写字母、数字与特殊符号。`;
      triggerShake(passwordRef.current);
      firstInvalid = firstInvalid ?? (passwordRef.current?.querySelector("input") ?? null);
    }
    if (!confirmPassword) {
      nextErrs.confirm_password = "请再次输入密码进行确认。";
      triggerShake(confirmRef.current);
      firstInvalid = firstInvalid ?? (confirmRef.current?.querySelector("input") ?? null);
    } else if (confirmPassword !== password) {
      nextErrs.confirm_password = "两次输入的密码不一致。";
      triggerShake(confirmRef.current);
      firstInvalid = firstInvalid ?? (confirmRef.current?.querySelector("input") ?? null);
    }
    if (!captchaReady) {
      nextErrs.captcha =
        captchaProvider === "builtin" ? "请输入 4 位验证码。" : "请先完成人机验证。";
      setCaptchaShakeKey((k) => k + 1);
      firstInvalid = firstInvalid ?? captchaRef.current;
    }
    if (!agreeTerms) {
      nextErrs.terms = "请先阅读并勾选同意服务条款与隐私告知。";
      triggerShake(termsWrapRef.current);
      firstInvalid = firstInvalid ?? termsRef.current;
    }

    if (Object.keys(nextErrs).length > 0) {
      setFieldErrors(nextErrs);
      firstInvalid?.focus();
      return;
    }

    if (!termsDoc || !privacyDoc) {
      setError("当前未能加载生效中的服务条款版本，请稍后刷新页面重试。");
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const regResult = await registerAccount({
        email: trimmedEmail,
        password,
        confirm_password: confirmPassword,
        captcha,
        terms_id: termsDoc.id,
        privacy_id: privacyDoc.id,
        marketing: marketingOptIn,
        ...(planIntent ? { plan_intent: planIntent } : {}),
        idempotencyKey: idemKeyRef.current,
      });
      const watchToken =
        typeof regResult.watch_token === "string" ? regResult.watch_token.trim() : "";
      if (watchToken) {
        const state: PendingEmailVerifyState = {
          watchToken,
          emailMasked: maskEmailForDisplay(trimmedEmail),
          ...(planIntent ? { planIntent } : {}),
          ...(safeNext ? { next: safeNext } : {}),
          createdAt: Date.now(),
        };
        savePendingVerifyState(state);
        setPendingVerify(state);
        setVerifyExpired(false);
      }
      setSubmitted(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "registration_disabled") {
        setRegistrationDisabledByServer(true);
        setError("平台当前已暂停开放新账号注册，请直接登录已有账号或稍后再试。");
        return;
      }
      setError(formatApiError(err));
      setCaptchaRefreshKey((k) => k + 1);
      if (err instanceof ApiError && err.fieldErrors) {
        setFieldErrors(err.fieldErrors);
      }
      if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
        idemKeyRef.current = createIdempotencyKey();
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (
    socialNextState === "mfa" ||
    socialNextState === "consent" ||
    socialNextState === "supply_email" ||
    socialNextState === "closure_challenge"
  ) {
    return (
      <AuthNextStepView
        nextState={socialNextState}
        challenge={socialChallenge}
        error={error}
        submitting={submitting}
        onSubmitMfa={async (code) => {
          setError(null);
          setSubmitting(true);
          try {
            const res = await verifyMfaLogin(socialChallenge, code);
            await handleSocialResult(res);
          } catch (err) {
            setError(formatApiError(err));
          } finally {
            setSubmitting(false);
          }
        }}
        onSubmitSocialConsent={async (input) => {
          setError(null);
          setSubmitting(true);
          try {
            const res = await finishSocialSignup({
              challenge: socialChallenge,
              terms_id: input.termsId,
              privacy_id: input.privacyId,
              marketing: input.marketing,
              ...(input.email ? { email: input.email } : {}),
            });
            await handleSocialResult(res);
          } catch (err) {
            setError(formatApiError(err));
          } finally {
            setSubmitting(false);
          }
        }}
        onCancelClosure={async () => {
          setError(null);
          setSubmitting(true);
          try {
            const res = await cancelAccountClosure(socialChallenge);
            await handleSocialResult(res);
          } catch (err) {
            setError(formatApiError(err));
          } finally {
            setSubmitting(false);
          }
        }}
        onReset={() => {
          setSocialNextState(null);
          setSocialChallenge("");
          setError(null);
          setNotice(null);
        }}
      />
    );
  }

  const loginLinkSearch = {
    ...(safeNext ? { next: safeNext } : {}),
    ...(planIntent ? { plan_intent: planIntent } : {}),
  };

  return (
    <AuthLayout
      title="创建账号"
      subtitle="完成邮箱验证后即可开始使用。"
      loginSearch={Object.keys(loginLinkSearch).length > 0 ? loginLinkSearch : undefined}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>已有账号？</span>
          <Link
            to="/login"
            search={loginLinkSearch}
            className="font-medium text-[var(--accent-ink)]"
          >
            直接登录
          </Link>
        </div>
      }
    >
      {loading || !meta || !captchaConfigReady || (policyLoading && policies.length === 0 && !submitted && !pendingVerify) ? (
        <AuthFormSkeleton variant="register" />
      ) : submitted || pendingVerify ? (
        <div className="space-y-4">
          {verifyExpired ? (
            <Alert tone="warn" title="验证等待已过期">
              当前页面的自动同步监听已过期。如果您已在其他设备完成激活，请直接前往登录；若未收到邮件，请前往邮箱验证页重新发送。
            </Alert>
          ) : (
            <>
              <Alert tone="ok" title="请查收验证邮件">
                我们已向{" "}
                <strong className="font-semibold text-[var(--fg)]">
                  {pendingVerify?.emailMasked || maskEmailForDisplay(email)}
                </strong>{" "}
                发送验证邮件，请打开收件箱点击确认链接。
              </Alert>
              <div
                className="flex items-center gap-2.5 rounded-[10px] border border-[var(--line)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--muted)]"
                role="status"
                aria-live="polite"
              >
                <span
                  className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--brand)]"
                  aria-hidden="true"
                />
                <span>
                  正在等待验证激活（在手机或其他设备点击邮件链接后，本页将自动同步登录）…
                </span>
              </div>
            </>
          )}
          <p className="lk-caption">
            {import.meta.env.DEV && isLocalHostname() ? (
              <>
                本地开发可在测试收件箱（Mailpit <code>http://127.0.0.1:8025</code>）查看邮件与验证链接。
              </>
            ) : (
              "请前往您的邮箱查收验证邮件（若未收到请检查垃圾邮件箱或重新发送）。"
            )}
          </p>
          <div className="space-y-2">
            {verifyExpired ? (
              <Link
                to="/login"
                search={loginLinkSearch}
                className="lk-btn lk-btn-primary w-full no-underline"
              >
                前往登录
              </Link>
            ) : null}
            <Link
              to="/verify-email"
              search={
                (planIntent ?? pendingVerify?.planIntent)
                  ? { plan_intent: planIntent ?? pendingVerify?.planIntent }
                  : {}
              }
              className="lk-btn lk-btn-secondary w-full no-underline"
            >
              前往邮箱验证页
            </Link>
            <Button
              type="button"
              variant="ghost"
              fullWidth
              onClick={() => {
                clearPendingVerifyState();
                syncingVerifiedRef.current = false;
                setPendingVerify(null);
                setSubmitted(false);
                setVerifyExpired(false);
                setError(null);
                setNotice(null);
                setCaptchaRefreshKey((k) => k + 1);
                idemKeyRef.current = createIdempotencyKey();
              }}
            >
              更换邮箱 / 返回重新注册
            </Button>
          </div>
        </div>
      ) : registrationClosed ? (
        <div className="space-y-4">
          <Alert tone="info" title="暂未开放新账号注册">
            平台当前已暂停开放自助注册。如您已有账号，请直接登录；如需企业开通协助，请联系平台管理员。
          </Alert>
          <Link
            to="/login"
            search={loginLinkSearch}
            className="lk-btn lk-btn-primary w-full no-underline"
          >
            前往登录
          </Link>
        </div>
      ) : (
        <div className="space-y-4">
          {planIntent ? (
            <Alert tone="info" title="已保留套餐选择（不会自动扣款）">
              完成注册并验证邮箱后，将前往工作空间账单页确认目标空间与最新核定价格，确认条款后才会发起支付。
            </Alert>
          ) : null}

          {notice ? <Alert tone="info">{notice}</Alert> : null}

          <form className="space-y-4" onSubmit={onSubmit} noValidate>
          <LegalPolicyStatusNotice
            loading={policyLoading}
            showLoadingBanner={false}
            error={policyError}
            versionChanged={policyVersionChanged}
            errorTitle="暂时无法加载注册协议"
            onRetry={() => {
              setPolicyError(null);
              setError(null);
              setPolicyAttempt((count) => count + 1);
            }}
          />

          {error ? (
            <Alert tone="danger" title="无法完成注册">
              {error}
            </Alert>
          ) : null}

          <div ref={emailRef} className={fieldErrors.email ? "lk-field-invalid" : undefined}>
            <Field label="电子邮箱" required autocomplete="email" error={fieldErrors.email}>
              {(props) => (
                <TextInput
                  {...props}
                  type="email"
                  inputMode="email"
                  placeholder="name@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    idemKeyRef.current = createIdempotencyKey();
                    if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: "" }));
                  }}
                />
              )}
            </Field>
          </div>

          <div ref={passwordRef} className={fieldErrors.password ? "lk-field-invalid space-y-2" : "space-y-2"}>
            <Field
              label="设置密码"
              required
              autocomplete="new-password"
              error={fieldErrors.password}
            >
              {(props) => (
                <PasswordInput
                  {...props}
                  placeholder={`请输入 ${minPwLen} 位以上强密码`}
                  value={password}
                  onChange={(e) => {
                    const nextPw = e.target.value;
                    setPassword(nextPw);
                    idemKeyRef.current = createIdempotencyKey();
                    if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: "" }));
                    if (confirmPassword) syncConfirmError(nextPw, confirmPassword);
                  }}
                />
              )}
            </Field>
            <PasswordStrengthMeter password={password} minLength={minPwLen} emailHint={email} invalid={Boolean(fieldErrors.password)} />
          </div>

          <div ref={confirmRef} className={fieldErrors.confirm_password ? "lk-field-invalid" : undefined}>
            <Field
              label="确认密码"
              required
              autocomplete="new-password"
              error={fieldErrors.confirm_password}
            >
              {(props) => (
                <PasswordInput
                  {...props}
                  placeholder="请再次输入密码"
                  value={confirmPassword}
                  onChange={(e) => {
                    const nextConfirm = e.target.value;
                    setConfirmPassword(nextConfirm);
                    idemKeyRef.current = createIdempotencyKey();
                    syncConfirmError(password, nextConfirm);
                  }}
                />
              )}
            </Field>
          </div>

          <AuthCaptchaWidget
            scene="register"
            configEndpoint="/api/v1/auth/captcha/config"
            challengeEndpoint="/api/v1/auth/captcha/challenge"
            prefetchedConfig={prefetchedCaptcha}
            getHeaders={async () => ({ "X-CSRF-Token": await ensureCsrf() })}
            refreshKey={captchaRefreshKey}
            disabled={submitting}
            invalid={Boolean(fieldErrors.captcha)}
            error={fieldErrors.captcha}
            shakeKey={captchaShakeKey}
            inputRef={captchaRef}
            onConfigLoaded={(cfg) => setCaptchaProvider(cfg.provider)}
            onChange={(sub, ready) => {
              setCaptcha(sub);
              setCaptchaReady(ready);
              if (ready && fieldErrors.captcha) {
                setFieldErrors((prev) => {
                  const copy = { ...prev };
                  delete copy.captcha;
                  return copy;
                });
              }
            }}
          />

          <div className="space-y-2.5">
            <div ref={termsWrapRef} className={fieldErrors.terms ? "lk-field-invalid space-y-1" : "space-y-1"}>
              <label className="flex cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-[var(--fg)]">
                <input
                  ref={termsRef}
                  type="checkbox"
                  className="h-4 w-4 shrink-0 rounded-[4px] accent-[var(--brand)]"
                  checked={agreeTerms}
                  aria-invalid={fieldErrors.terms ? true : undefined}
                  onChange={(e) => {
                    setAgreeTerms(e.target.checked);
                    if (e.target.checked) {
                      setPolicyVersionChanged(false);
                      if (fieldErrors.terms) {
                        setFieldErrors((prev) => {
                          const copy = { ...prev };
                          delete copy.terms;
                          return copy;
                        });
                      }
                    }
                  }}
                />
                <span>
                  我已阅读并同意
                  <a
                    href={getWebLegalUrl("terms", meta)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={termsDoc ? `当前生效版本：${termsDoc.version}` : undefined}
                    className="mx-1 font-medium text-[var(--accent-ink)] underline underline-offset-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    服务条款
                  </a>
                  与
                  <a
                    href={getWebLegalUrl("privacy", meta)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={privacyDoc ? `当前生效版本：${privacyDoc.version}` : undefined}
                    className="ml-1 font-medium text-[var(--accent-ink)] underline underline-offset-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    隐私告知
                  </a>。
                </span>
              </label>
              {fieldErrors.terms ? (
                <p className="text-xs text-[var(--danger)]" role="alert">{fieldErrors.terms}</p>
              ) : null}
            </div>

            <label className="flex cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-[var(--muted)]">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 rounded-[4px] accent-[var(--brand)]"
                checked={marketingOptIn}
                onChange={(e) => setMarketingOptIn(e.target.checked)}
              />
              <span>接收产品更新通知</span>
            </label>
          </div>

          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={submitting}
            loadingLabel="提交中…"
            disabled={!legalDocs.ready || registrationClosed}
            data-incomplete={!isRegComplete ? "true" : undefined}
          >
            创建账号并继续
          </Button>
          </form>

          <div onClickCapture={() => setOneTapBlockedByUser(true)}>
            <SocialAuthSection
              mode="register"
              returnPath={
                safeNext ??
                (planIntent ? `/register?plan_intent=${encodeURIComponent(planIntent)}` : "/")
              }
              disabled={submitting}
              onResult={handleSocialResult}
              onError={setError}
              onNotice={setNotice}
            />
          </div>
        </div>
      )}
    </AuthLayout>
  );
}

function VerifyEmailPage() {
  const search = useSearch({ from: "/verify-email" }) as { token?: string; plan_intent?: string };
  const navigate = useNavigate();
  const { loading, meta, refreshAuth } = useAuth();

  const [token] = useState(() =>
    typeof search.token === "string" ? search.token.trim() : "",
  );
  const planIntent = readPlanIntentToken(search.plan_intent);
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  useEffect(() => {
    if (search.plan_intent?.trim()) savePlanIntentToken(search.plan_intent.trim());
  }, [search.plan_intent]);

  useEffect(() => {
    if (token && window.location.search.includes("token=")) {
      const params = new URLSearchParams(window.location.search);
      params.delete("token");
      const qs = params.toString();
      window.history.replaceState(
        {},
        document.title,
        qs ? `${window.location.pathname}?${qs}` : window.location.pathname,
      );
    }
  }, [token]);

  const [resendEmail, setResendEmail] = useState("");
  const [resending, setResending] = useState(false);
  const [resendNotice, setResendNotice] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const handleConfirmVerify = async () => {
    if (!token) {
      setVerifyError("当前链接中未包含验证令牌，请直接点击邮件中的完整验证链接或重新发送。");
      return;
    }
    setVerifying(true);
    setVerifyError(null);
    try {
      const pendingVerifySnapshot = readPendingVerifyState();
      const pendingNext = safeNextPath(pendingVerifySnapshot?.next);
      const pendingPlanIntent = readPlanIntentToken(pendingVerifySnapshot?.planIntent);
      await verifyEmailToken(token);
      clearPendingVerifyState();
      broadcastEmailVerified();
      setVerified(true);
      const authState = await refreshAuth();
      const dest = resolvePostAuthDestination({
        safeNext: pendingNext,
        planIntent: planIntent ?? pendingPlanIntent,
        workspaces: authState.workspaces,
        handoffTicket: readPendingHandoffTicket(),
        defaultTarget: "workspace",
      });
      if (dest.kind === "external_replace") {
        window.location.replace(dest.href);
      } else if (dest.to === "/w/$slug/billing") {
        await navigate({
          to: dest.to,
          params: dest.params,
          search: dest.search as never,
        });
      } else if (dest.to === "/w/$slug/resources") {
        await navigate({
          to: dest.to,
          params: dest.params,
          search: dest.search as never,
        });
      } else {
        await navigate({
          to: "/",
          search: dest.search as never,
        });
      }
    } catch (err) {
      setVerifyError(formatApiError(err));
    } finally {
      setVerifying(false);
    }
  };

  const handleResend = async (event: FormEvent) => {
    event.preventDefault();
    const cleanedEmail = resendEmail.trim();
    if (!cleanedEmail) {
      setResendError("请输入注册时使用的电子邮箱。");
      return;
    }
    if (!isValidEmail(cleanedEmail)) {
      setResendError("请输入有效的电子邮箱地址。");
      return;
    }
    setResending(true);
    setResendError(null);
    setResendNotice(null);
    try {
      await resendVerificationEmail(cleanedEmail);
      setResendNotice("如果该邮箱符合重新验证条件，我们已发送新的验证邮件，请查收。");
      setCooldown(60);
    } catch (err) {
      setResendError(formatApiError(err));
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthLayout
      title="验证电子邮箱"
      subtitle="请点击下方按钮完成验证并激活账号。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/login" className="font-medium text-[var(--accent-ink)]">
            返回登录
          </Link>
        </div>
      }
    >
      {loading || !meta ? (
        <AuthFormSkeleton variant="verify" />
      ) : (
      <div className="space-y-5">
        {verified ? (
          <Alert tone="ok" title="邮箱验证成功">
            账号已激活，正在进入控制台。
          </Alert>
        ) : (
          <div className="space-y-3">
            {verifyError ? (
              <Alert tone="danger" title="验证未成功">
                {verifyError}
              </Alert>
            ) : null}

            <p className="text-sm leading-relaxed text-[var(--muted)]">
              {token
                ? "验证链接已就绪，点击下方按钮激活账号并进入控制台。"
                : "当前链接未携带验证令牌。请通过验证邮件中的完整链接打开本页，或在下方重新发送验证邮件。"}
            </p>

            {token ? (
              <Button
                variant="primary"
                fullWidth
                pending={verifying}
                loadingLabel="正在验证…"
                onClick={() => void handleConfirmVerify()}
              >
                确认验证邮箱
              </Button>
            ) : null}
          </div>
        )}

        <form className={token ? "space-y-3 border-t border-[var(--line)] pt-4" : "space-y-3"} onSubmit={handleResend} noValidate>
          <p className="text-sm font-medium text-[var(--fg)]">没有收到邮件？重新发送</p>
          {resendNotice ? <Alert tone="ok">{resendNotice}</Alert> : null}
          {resendError ? <Alert tone="warn">{resendError}</Alert> : null}
          <Field label="注册邮箱" autocomplete="email">
            {(props) => (
              <TextInput
                {...props}
                type="email"
                inputMode="email"
                placeholder="name@example.com"
                value={resendEmail}
                onChange={(e) => setResendEmail(e.target.value)}
              />
            )}
          </Field>
          <Button
            type="submit"
            variant={token ? "secondary" : "primary"}
            fullWidth
            pending={resending}
            loadingLabel="发送中…"
            disabled={cooldown > 0}
          >
            {cooldown > 0 ? `重新发送验证邮件（${cooldown}s）` : "重新发送验证邮件"}
          </Button>
        </form>
      </div>
      )}
    </AuthLayout>
  );
}

function NotFoundPage() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();

  if (loading || !user) {
    return (
      <AuthLayout
        mode="security"
        title="页面不存在"
        subtitle="未找到您请求的页面地址。"
        navAction={user ? "none" : "login"}
      >
        {loading ? (
          <AuthFormSkeleton variant="recovery" />
        ) : (
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-[var(--muted)]">
              请检查访问地址是否正确，或先登录控制台后再继续操作。
            </p>
            <div className="flex flex-col gap-2.5 sm:flex-row">
              <Link to="/login" className="lk-btn lk-btn-primary flex-1 no-underline">
                前往登录
              </Link>
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => {
                  if (window.history.length > 1) {
                    window.history.back();
                  } else {
                    void navigate({ to: "/login" });
                  }
                }}
              >
                返回上一页
              </Button>
            </div>
          </div>
        )}
      </AuthLayout>
    );
  }

  return (
    <DashboardShell title="页面不存在">
      <div className="py-12">
        <EmptyState
          kind="no-match"
          title="未找到请求的页面"
          description="请检查网址是否正确，或返回控制台首页继续操作。"
          action={
            <Link to="/" className="lk-btn lk-btn-primary no-underline">
              返回控制台首页
            </Link>
          }
          secondaryAction={
            <Button
              variant="secondary"
              onClick={() => {
                if (window.history.length > 1) {
                  window.history.back();
                } else {
                  void navigate({ to: "/" });
                }
              }}
            >
              返回上一页
            </Button>
          }
        />
      </div>
    </DashboardShell>
  );
}

const optTokenSearch = (search: Record<string, unknown>): { token?: string } =>
  typeof search.token === "string" && search.token.trim()
    ? { token: search.token.trim() }
    : {};

const optVerifySearch = (
  search: Record<string, unknown>,
): { token?: string; plan_intent?: string } => {
  const out: { token?: string; plan_intent?: string } = {};
  if (typeof search.token === "string" && search.token.trim()) {
    out.token = search.token.trim();
  }
  const intent = sanitizePlanIntent(search.plan_intent);
  if (intent) out.plan_intent = intent;
  return out;
};

const optPlanIntentSearch = (
  search: Record<string, unknown>,
): {
  plan_intent?: string;
  promo?: string;
  plan?: string;
  period?: "month" | "year";
  currency?: "CNY" | "USD";
  checkout?: string;
  refund_invoice?: string;
} => {
  const out: {
    plan_intent?: string;
    promo?: string;
    plan?: string;
    period?: "month" | "year";
    currency?: "CNY" | "USD";
    checkout?: string;
    refund_invoice?: string;
  } = {};
  const intent = sanitizePlanIntent(search.plan_intent);
  if (intent) out.plan_intent = intent;
  if (typeof search.promo === "string" && /^[a-z0-9-]{2,48}$/i.test(search.promo.trim())) {
    out.promo = search.promo.trim().toLowerCase();
  }
  if (typeof search.plan === "string" && /^[a-z0-9_-]{2,48}$/i.test(search.plan.trim())) {
    out.plan = search.plan.trim().toLowerCase();
  }
  if (typeof search.period === "string") {
    const p = search.period.trim().toLowerCase();
    if (p === "month" || p === "year") out.period = p;
  }
  if (typeof search.currency === "string") {
    const c = search.currency.trim().toUpperCase();
    if (c === "CNY" || c === "USD") out.currency = c;
  }
  if (typeof search.checkout === "string" && search.checkout.trim()) {
    out.checkout = search.checkout.trim();
  }
  if (typeof search.refund_invoice === "string" && search.refund_invoice.trim()) {
    out.refund_invoice = search.refund_invoice.trim();
  }
  return out;
};

const optNextSearch = (
  search: Record<string, unknown>,
): { next?: string; plan_intent?: string } => {
  const out: { next?: string; plan_intent?: string } = {};
  const safe = safeNextPath(search.next);
  if (safe) out.next = safe;
  const intent = sanitizePlanIntent(search.plan_intent);
  if (intent) out.plan_intent = intent;
  return out;
};

const optLoginSearch = (
  search: Record<string, unknown>,
): { handoff?: string; next?: string; plan_intent?: string } => {
  const out: { handoff?: string; next?: string; plan_intent?: string } = {};
  if (typeof search.handoff === "string" && search.handoff.trim()) {
    out.handoff = search.handoff.trim();
  }
  const safe = safeNextPath(search.next);
  if (safe) {
    out.next = safe;
  }
  const intent = sanitizePlanIntent(search.plan_intent);
  if (intent) {
    out.plan_intent = intent;
  }
  return out;
};

const optHandoffSearch = (search: Record<string, unknown>): { handoff?: string } =>
  typeof search.handoff === "string" && search.handoff.trim()
    ? { handoff: search.handoff.trim() }
    : {};

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", validateSearch: optPlanIntentSearch, component: withAuth(HomePage) });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", validateSearch: optLoginSearch, component: LoginPage });
const registerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/register", validateSearch: optNextSearch, component: RegisterPage });
const verifyEmailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/verify-email", validateSearch: optVerifySearch, component: VerifyEmailPage });
const unsubscribeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/unsubscribe", component: UnsubscribePage });
const forgotPasswordRoute = createRoute({ getParentRoute: () => rootRoute, path: "/forgot-password", component: ForgotPasswordPage });
const resetPasswordRoute = createRoute({ getParentRoute: () => rootRoute, path: "/reset-password", validateSearch: optTokenSearch, component: ResetPasswordPage });
const githubCallbackRoute = createRoute({ getParentRoute: () => rootRoute, path: "/auth/github/callback", component: GithubCallbackPage });

const acceptInviteRoute = createRoute({ getParentRoute: () => rootRoute, path: "/invitations/accept", validateSearch: optTokenSearch, component: AcceptInvitePage });

const profileRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/profile", component: withAuth(ProfilePage) });
const securityRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/security", component: withAuth(SecurityPage) });
const notificationsPrefRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/notifications", component: withAuth(NotificationsPrefPage) });
const privacyRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/privacy", component: withAuth(PrivacyPage) });

const inboxRoute = createRoute({ getParentRoute: () => rootRoute, path: "/inbox", component: withAuth(InboxPage) });
const appealsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/appeals", component: withAuth(AppealsPage) });
const ticketsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/tickets", component: withAuth(TicketsPage) });

const workspaceIndexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug", component: withAuth(WorkspaceHomeRoute) });
const workspaceLinksRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/links", validateSearch: optHandoffSearch, component: withAuth(WorkspaceLinksPage) });
const workspaceResourcesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/resources", validateSearch: optHandoffSearch, component: withAuth(WorkspaceResourcesPage) });
const workspaceFilesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/files", component: withAuth(FilesPage) });
const workspaceTextRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/text", component: withAuth(TextPage) });
const workspaceBioRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/bio", component: withAuth(BioPage) });
const workspaceAnalyticsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/analytics", component: withAuth(AnalyticsPage) });
const workspaceDevelopersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/developers", component: withAuth(DevelopersPage) });
const workspaceBillingRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/billing", validateSearch: optPlanIntentSearch, component: withAuth(BillingPage) });
const workspaceInvoiceDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/billing/invoices/$id", component: withAuth(InvoiceDetailPage) });
const workspaceTrashRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/trash", component: withAuth(TrashPage) });
const workspaceDomainsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/domains", component: withAuth(DomainsPage) });
const resourceDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/resources/$id", component: withAuth(ResourceDetailPage) });
const workspaceMembersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/members", component: withAuth(MembersPage) });
const workspaceAuditRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/audit", component: withAuth(AuditPage) });
const workspaceSettingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/settings", component: withAuth(WorkspaceSettingsPage) });

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  registerRoute,
  verifyEmailRoute,
  unsubscribeRoute,
  forgotPasswordRoute,
  resetPasswordRoute,
  githubCallbackRoute,
  acceptInviteRoute,
  profileRoute,
  securityRoute,
  notificationsPrefRoute,
  privacyRoute,
  inboxRoute,
  appealsRoute,
  ticketsRoute,
  workspaceIndexRoute,
  workspaceLinksRoute,
  workspaceResourcesRoute,
  workspaceFilesRoute,
  workspaceTextRoute,
  workspaceBioRoute,
  workspaceAnalyticsRoute,
  workspaceDevelopersRoute,
  workspaceBillingRoute,
  workspaceInvoiceDetailRoute,
  workspaceTrashRoute,
  workspaceDomainsRoute,
  resourceDetailRoute,
  workspaceMembersRoute,
  workspaceAuditRoute,
  workspaceSettingsRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultErrorComponent: ({ error, reset }) => (
    <RouteErrorFallback error={error} reset={reset} />
  ),
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
