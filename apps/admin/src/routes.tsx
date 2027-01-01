import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  Link,
  Navigate,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  CaptchaWidget,
  EmptyState,
  Field,
  Icon,
  PageSkeleton,
  PasswordInput,
  Select,
  Skeleton,
  ThemeToggle,
  type CaptchaSubmission,
  type PageSkeletonVariant,
} from "@linketic/ui";
import { AdminShell } from "./components/AdminShell";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { formatStaffRole } from "./lib/auditLabels";
import { useStaffAuth, type StaffRole } from "./lib/staffAuth";
import { ensureStaffCsrf } from "./lib/staffClient";

const STRICT_EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidStaffEmail(raw: string): boolean {
  const email = raw.trim();
  if (!email || email.length > 254 || !STRICT_EMAIL_RE.test(email)) return false;
  const atIdx = email.indexOf("@");
  return atIdx > 0 && atIdx < email.length - 1 && !email.slice(0, atIdx).includes("..");
}
const CHUNK_LOAD_ERROR_RE =
  /chunkloaderror|loading chunk|failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i;
const CHUNK_RETRY_STORAGE_PREFIX = "lk_admin_chunk_retry:";

function isChunkLoadError(error: unknown): boolean {
  const name =
    error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return CHUNK_LOAD_ERROR_RE.test(`${name} ${message}`);
}

/**
 * 运营后台按需分包加载封装：首次遇到 chunk 加载失败时自动刷新一次，
 * 若刷新后仍失败则抛出给 ErrorBoundary 展示简体中文恢复界面。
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
          // 存储不可用时交由错误边界提示手动刷新
        }
      }
      throw err;
    }
  });
}

const CaptchaSettingsPage = lazyWithRetry("captcha-settings", () =>
  import("./pages/CaptchaSettingsPage").then((m) => ({ default: m.CaptchaSettingsPage })),
);
const CustomersPage = lazyWithRetry("customers", () =>
  import("./pages/CustomersPage").then((m) => ({ default: m.CustomersPage })),
);
const FlagsPage = lazyWithRetry("flags", () =>
  import("./pages/FlagsPage").then((m) => ({ default: m.FlagsPage })),
);
const InvoicesAdminPage = lazyWithRetry("invoices-admin", () =>
  import("./pages/InvoicesAdminPage").then((m) => ({ default: m.InvoicesAdminPage })),
);
const OverviewPage = lazyWithRetry("overview", () =>
  import("./pages/OverviewPage").then((m) => ({ default: m.OverviewPage })),
);
const PromosSettingsPage = lazyWithRetry("promos-settings", () =>
  import("./pages/PromosSettingsPage").then((m) => ({ default: m.PromosSettingsPage })),
);
const ReportDetailPage = lazyWithRetry("report-detail", () =>
  import("./pages/ReportsPages").then((m) => ({ default: m.ReportDetailPage })),
);
const ReportsQueuePage = lazyWithRetry("reports-queue", () =>
  import("./pages/ReportsPages").then((m) => ({ default: m.ReportsQueuePage })),
);
const LegalSettingsPage = lazyWithRetry("legal-settings", () =>
  import("./pages/SettingsContentPages").then((m) => ({ default: m.LegalSettingsPage })),
);
const MailTemplatesPage = lazyWithRetry("mail-templates", () =>
  import("./pages/SettingsContentPages").then((m) => ({ default: m.MailTemplatesPage })),
);
const PlansSettingsPage = lazyWithRetry("plans-settings", () =>
  import("./pages/SettingsContentPages").then((m) => ({ default: m.PlansSettingsPage })),
);
const GeneralSettingsPage = lazyWithRetry("general-settings", () =>
  import("./pages/SettingsCorePages").then((m) => ({ default: m.GeneralSettingsPage })),
);
const MailSettingsPage = lazyWithRetry("mail-settings", () =>
  import("./pages/SettingsCorePages").then((m) => ({ default: m.MailSettingsPage })),
);
const PaymentsSettingsPage = lazyWithRetry("payments-settings", () =>
  import("./pages/SettingsCorePages").then((m) => ({ default: m.PaymentsSettingsPage })),
);
const SiteAppearanceSettingsPage = lazyWithRetry("site-appearance-settings", () =>
  import("./pages/SettingsCorePages").then((m) => ({ default: m.SiteAppearanceSettingsPage })),
);
const DomainsSettingsPage = lazyWithRetry("domains-settings", () =>
  import("./pages/SettingsExtendedPages").then((m) => ({ default: m.DomainsSettingsPage })),
);
const OperationsSettingsPage = lazyWithRetry("operations-settings", () =>
  import("./pages/SettingsExtendedPages").then((m) => ({ default: m.OperationsSettingsPage })),
);
const SecuritySettingsPage = lazyWithRetry("security-settings", () =>
  import("./pages/SettingsExtendedPages").then((m) => ({ default: m.SecuritySettingsPage })),
);
const SeoSettingsPage = lazyWithRetry("seo-settings", () =>
  import("./pages/SettingsExtendedPages").then((m) => ({ default: m.SeoSettingsPage })),
);
const StorageSettingsPage = lazyWithRetry("storage-settings", () =>
  import("./pages/SettingsExtendedPages").then((m) => ({ default: m.StorageSettingsPage })),
);
const SettingsNavigationPage = lazyWithRetry("settings-navigation", () =>
  import("./pages/SettingsNavigationPage").then((m) => ({ default: m.SettingsNavigationPage })),
);
const UpgradeSettingsPage = lazyWithRetry("upgrade-settings", () =>
  import("./pages/UpgradeSettingsPage").then((m) => ({ default: m.UpgradeSettingsPage })),
);
const StaffManagementPage = lazyWithRetry("staff-management", () =>
  import("./pages/StaffManagementPage").then((m) => ({ default: m.StaffManagementPage })),
);
const StaffModulePage = lazyWithRetry("staff-module", () =>
  import("./pages/StaffModulePage").then((m) => ({ default: m.StaffModulePage })),
);
const TicketDetailPage = lazyWithRetry("ticket-detail", () =>
  import("./pages/TicketsPages").then((m) => ({ default: m.TicketDetailPage })),
);
const TicketsQueuePage = lazyWithRetry("tickets-queue", () =>
  import("./pages/TicketsPages").then((m) => ({ default: m.TicketsQueuePage })),
);

function getSafeNextPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (trimmed === "/login" || trimmed.startsWith("/login?")) return "/";
  return trimmed;
}

function resolveAdminSkeletonVariant(pathname: string): PageSkeletonVariant {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (normalized === "/" || normalized === "") {
    return "admin";
  }
  switch (normalized) {
    case "/settings/general":
      return "admin-settings-general";
    case "/settings/mail-templates":
      return "admin-settings-templates";
    case "/settings/plans":
      return "admin-settings-plans";
    case "/settings/promos":
      return "admin-settings-promos";
    case "/settings/upgrade":
      return "admin-settings-upgrade";
    case "/settings/legal":
      return "admin-settings-legal";
    case "/settings/captcha":
    case "/security-captcha":
      return "admin-settings-captcha";
    case "/flags":
      return "admin-flags";
    default:
      break;
  }
  if (normalized.startsWith("/settings/")) {
    return "admin-settings";
  }
  return "admin-table";
}

function RequireStaffAuth({ children }: { children: ReactNode }) {
  const { staff, loading, bootstrapError, refreshStaff } = useStaffAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  if (loading) {
    return (
      <PageSkeleton
        variant={resolveAdminSkeletonVariant(pathname)}
        pathname={pathname}
        label="正在校验员工会话…"
      />
    );
  }

  if (bootstrapError && !staff) {
    return (
      <main className="mx-auto flex min-h-[70vh] max-w-xl items-center justify-center p-6">
        <div className="adm-panel w-full p-8">
          <EmptyState
            kind="error"
            title="暂时无法校验员工会话"
            description={bootstrapError}
            action={
              <Button variant="primary" onClick={() => void refreshStaff()}>
                重新检查会话
              </Button>
            }
            secondaryAction={
              <Button variant="secondary" onClick={() => window.location.reload()}>
                刷新页面
              </Button>
            }
          />
        </div>
      </main>
    );
  }

  if (!staff) {
    const target = getSafeNextPath(`${pathname}${searchStr ?? ""}`);
    return (
      <Navigate
        to="/login"
        search={target !== "/" ? { next: target } : {}}
        replace
      />
    );
  }

  return (
    <ErrorBoundary key={pathname}>
      <Suspense
        fallback={
          <PageSkeleton
            variant={resolveAdminSkeletonVariant(pathname)}
            pathname={pathname}
            label="正在加载页面模块…"
          />
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

function StaffLoginPage() {
  const { staff, loading, devLoginEnabled, login, devLogin } = useStaffAuth();
  const navigate = useNavigate();
  const search = useSearch({ from: "/login" });
  const nextPath = getSafeNextPath(search.next);

  const emailWrapRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordWrapRef = useRef<HTMLDivElement>(null);
  const captchaInputRef = useRef<HTMLInputElement>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captchaSub, setCaptchaSub] = useState<CaptchaSubmission | null>(null);
  const [captchaReady, setCaptchaReady] = useState(false);
  const [captchaRequired, setCaptchaRequired] = useState(false);
  const [captchaProvider, setCaptchaProvider] = useState<string>("");
  const [captchaConfigStatus, setCaptchaConfigStatus] = useState<"loading" | "ready" | "error">("loading");
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);

  // 分字段行内校验错误与无损抖动触发器（不改 key，确保 .focus() 绝不丢失）
  const [emailError, setEmailError] = useState<string | undefined>();
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [captchaError, setCaptchaError] = useState<string | undefined>();
  const [captchaShake, setCaptchaShake] = useState(0);

  const triggerShake = (el: HTMLElement | null) => {
    if (!el) return;
    el.classList.remove("lk-shake");
    void el.offsetWidth;
    el.classList.add("lk-shake");
  };

  const [selectedRole, setSelectedRole] = useState<StaffRole>("review");
  const [pending, setPending] = useState(false);
  const [devPending, setDevPending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const getCaptchaHeaders = useCallback(async (): Promise<Record<string, string>> => {
    try {
      const token = await ensureStaffCsrf();
      const headers: Record<string, string> = {};
      if (token) headers["X-CSRF-Token"] = token;
      return headers;
    } catch {
      setCaptchaConfigStatus("error");
      return {};
    }
  }, []);

  // 若 CaptchaWidget 配置请求在超时窗口后仍未触发 onConfigLoaded，显式进入 error 态阻断提交
  useEffect(() => {
    if (loading || staff || captchaConfigStatus !== "loading") return;
    const timer = window.setTimeout(() => {
      setCaptchaConfigStatus((prev) => (prev === "loading" ? "error" : prev));
    }, 11_000);
    return () => window.clearTimeout(timer);
  }, [loading, staff, captchaConfigStatus]);

  if (!loading && staff) {
    return <Navigate to={nextPath as "/"} replace />;
  }

  const isFormComplete =
    isValidStaffEmail(email) &&
    password.length > 0 &&
    captchaConfigStatus === "ready" &&
    (!captchaRequired || captchaReady);

  const handlePasswordLogin = async (event: FormEvent) => {
    event.preventDefault();
    setServerError(null);

    const nextEmailErr = !email.trim()
      ? "请输入员工邮箱"
      : !isValidStaffEmail(email)
        ? "请输入有效的邮箱地址"
        : undefined;
    const nextPasswordErr = !password ? "请输入登录密码" : undefined;
    const nextCaptchaErr =
      captchaConfigStatus === "loading"
        ? "正在加载安全校验配置，请稍候"
        : captchaConfigStatus === "error"
          ? "无法加载安全校验配置，请重试后再登录"
          : captchaRequired && !captchaReady
            ? captchaProvider && captchaProvider !== "builtin"
              ? "请先完成人机验证"
              : "请先完成安全校验"
            : undefined;

    if (nextEmailErr || nextPasswordErr || nextCaptchaErr) {
      setEmailError(nextEmailErr);
      setPasswordError(nextPasswordErr);
      setCaptchaError(nextCaptchaErr);
      if (nextEmailErr) triggerShake(emailWrapRef.current);
      if (nextPasswordErr) triggerShake(passwordWrapRef.current);
      if (nextCaptchaErr) setCaptchaShake((k) => k + 1);

      if (nextEmailErr) {
        emailRef.current?.focus();
      } else if (nextPasswordErr) {
        passwordWrapRef.current?.querySelector("input")?.focus();
      } else if (nextCaptchaErr) {
        captchaInputRef.current?.focus();
      }
      return;
    }

    setPending(true);
    try {
      await login(email, password, captchaSub);
      await navigate({ to: nextPath as "/" });
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "登录失败，请检查账号或验证码。");
      setCaptchaRefreshKey((k) => k + 1);
    } finally {
      setPending(false);
    }
  };

  const handleDevLogin = async () => {
    setDevPending(true);
    setServerError(null);
    try {
      await devLogin(selectedRole);
      if (nextPath !== "/") {
        await navigate({ to: nextPath as "/" });
        return;
      }
      const nextMap: Record<
        StaffRole,
        "/" | "/reports" | "/invoices" | "/domains" | "/users" | "/audit"
      > = {
        super_admin: "/",
        review: "/reports",
        finance: "/invoices",
        ops: "/domains",
        support: "/users",
        security: "/audit",
      };
      await navigate({ to: nextMap[selectedRole] });
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "模拟登录失败。");
    } finally {
      setDevPending(false);
    }
  };

  return (
    <div className="adm-auth-shell">
      <div className="adm-auth-grid" aria-hidden="true" />
      <header className="adm-auth-header">
        <BrandMark href="/login" suffix="平台运营后台" />
        <div className="flex items-center gap-2.5">
          <span className="hidden items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--muted)] sm:inline-flex">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" aria-hidden="true" />
            隔离安全域
          </span>
          <ThemeToggle />
        </div>
      </header>

      <main className="relative z-10 flex flex-1 flex-col items-center justify-center p-4 sm:p-8">
        <div className="lk-fade-in adm-auth-frame">
          <section className="adm-auth-card w-full space-y-6 p-6 sm:p-8">
            <header className="space-y-2.5">
              <div className="adm-auth-eyebrow">
                <Icon name="security" size={13} />
                <span>平台运营安全门户</span>
              </div>
              <div className="space-y-1">
                <h1 className="text-xl font-semibold tracking-tight text-[var(--fg)]">
                  员工身份登录
                </h1>
                <p className="text-[13px] leading-relaxed text-[var(--muted)]">
                  仅限授权员工进入，普通客户账号无法访问；所有管理与变更操作均自动写入安全审计日志。
                </p>
              </div>
            </header>

            {serverError ? <Alert tone="danger">{serverError}</Alert> : null}

            {loading ? (
              <div className="space-y-4" role="status" aria-label="正在初始化登录环境">
                <span className="sr-only">正在初始化登录环境…</span>
                <div className="space-y-1.5">
                  <Skeleton width={64} height={14} radius={4} />
                  <Skeleton width="100%" height={44} radius="var(--radius-control)" />
                </div>
                <div className="space-y-1.5">
                  <Skeleton width={64} height={14} radius={4} />
                  <Skeleton width="100%" height={44} radius="var(--radius-control)" />
                </div>
                <Skeleton width="100%" height={44} radius="var(--radius-control)" />
              </div>
            ) : (
            <form className="space-y-4" onSubmit={handlePasswordLogin} noValidate>
              <div ref={emailWrapRef}>
                <Field label="员工邮箱" required error={emailError}>
                  {(props) => (
                    <input
                      {...props}
                      ref={emailRef}
                      type="email"
                      autoComplete="username"
                      placeholder="name@example.com"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (emailError) setEmailError(undefined);
                        if (serverError) setServerError(null);
                      }}
                      className="lk-input"
                    />
                  )}
                </Field>
              </div>

              <div ref={passwordWrapRef}>
                <Field label="登录密码" required error={passwordError}>
                  {(props) => (
                    <PasswordInput
                      {...props}
                      autoComplete="current-password"
                      placeholder="请输入密码"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (passwordError) setPasswordError(undefined);
                        if (serverError) setServerError(null);
                      }}
                    />
                  )}
                </Field>
              </div>

              <CaptchaWidget
                scene="staff_login"
                configEndpoint="/staff/auth/captcha/config"
                challengeEndpoint="/staff/auth/captcha/challenge"
                getHeaders={getCaptchaHeaders}
                refreshKey={captchaRefreshKey}
                disabled={pending || devPending}
                invalid={Boolean(captchaError)}
                error={captchaError}
                shakeKey={captchaShake}
                inputRef={captchaInputRef}
                onConfigLoaded={(cfg) => {
                  const required = cfg.enabled && cfg.provider !== "none";
                  setCaptchaProvider(cfg.provider);
                  setCaptchaRequired(required);
                  setCaptchaConfigStatus("ready");
                  setCaptchaError(undefined);
                }}
                onChange={(sub, ready) => {
                  setCaptchaSub(sub);
                  setCaptchaReady(ready);
                  if (ready && captchaError) setCaptchaError(undefined);
                  if (sub !== null && serverError) setServerError(null);
                }}
              />

              {captchaConfigStatus === "error" ? (
                <Alert tone="danger">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>无法加载安全校验配置，请检查网络或服务状态后重试。</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setCaptchaConfigStatus("loading");
                        setCaptchaError(undefined);
                        setCaptchaReady(false);
                        setCaptchaSub(null);
                        setCaptchaRefreshKey((k) => k + 1);
                      }}
                    >
                      重试加载校验
                    </Button>
                  </div>
                </Alert>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                pending={pending}
                disabled={captchaConfigStatus !== "ready"}
                loadingLabel="登录中…"
                data-incomplete={!isFormComplete ? "true" : undefined}
                className={!isFormComplete ? "lk-btn-incomplete" : undefined}
              >
                登录运营后台
              </Button>
            </form>
            )}

            <div className="adm-auth-meta">
              <span className="inline-flex items-center gap-1.5">
                <Icon name="review" size={13} />
                <span>独立员工会话与 RBAC 鉴权</span>
              </span>
              <span className="lk-mono text-[11px]">全程审计留痕</span>
            </div>

            {devLoginEnabled ? (
              <details className="border-t border-[var(--line)] pt-4">
                <summary className="cursor-pointer select-none text-xs font-medium text-[var(--muted)] hover:text-[var(--fg)]">
                  本地开发快捷入口（生产环境自动隐藏）
                </summary>
                <div className="mt-3 space-y-3">
                  <Field label="测试员工角色">
                    {(props) => (
                      <Select
                        {...props}
                        value={selectedRole}
                        onChange={(e) => setSelectedRole(e.target.value as StaffRole)}
                      >
                        <option value="super_admin">超级管理员 · 全模块管理</option>
                        <option value="security">安全岗 · 验证、员工与审计</option>
                        <option value="review">审核岗 · 举报与申诉</option>
                        <option value="support">客服岗 · 账号与邮件</option>
                        <option value="finance">财务岗 · 发票与退款</option>
                        <option value="ops">运维岗 · 域名、任务与开关</option>
                      </Select>
                    )}
                  </Field>
                  <Button
                    variant="secondary"
                    fullWidth
                    pending={devPending}
                    loadingLabel="登录中…"
                    onClick={() => void handleDevLogin()}
                  >
                    本地开发员工模拟登录（{formatStaffRole(selectedRole)}）
                  </Button>
                </div>
              </details>
            ) : null}
          </section>
        </div>
      </main>
    </div>
  );
}

function NotFoundPage() {
  const { staff, loading } = useStaffAuth();

  if (loading) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center p-6">
        <div className="w-full space-y-3">
          <Skeleton width={72} height={14} radius={4} />
          <Skeleton width="80%" height={24} radius={6} />
          <Skeleton width="100%" height={40} radius="var(--radius-control)" />
        </div>
      </main>
    );
  }

  if (!staff) {
    return (
      <div className="adm-auth-shell">
        <div className="adm-auth-grid" aria-hidden="true" />
        <header className="adm-auth-header">
          <BrandMark href="/login" suffix="平台运营后台" />
          <ThemeToggle />
        </header>
        <main className="relative z-10 flex flex-1 items-center justify-center p-4 sm:p-8">
          <section className="adm-auth-card max-w-[448px] space-y-4 p-6 sm:p-8">
            <p className="lk-mono text-xs text-[var(--muted)]">404</p>
            <h1 className="text-xl font-semibold tracking-tight text-[var(--fg)]">
              页面不存在
            </h1>
            <p className="text-[13px] leading-relaxed text-[var(--muted)]">
              未找到请求的页面地址，请确认访问路径是否正确或先登录员工账号。
            </p>
            <Link
              to="/login"
              className="lk-btn lk-btn-primary inline-flex whitespace-nowrap no-underline"
            >
              前往登录
            </Link>
          </section>
        </main>
      </div>
    );
  }

  return (
    <AdminShell title="页面不存在" subtitle="无法找到该页面">
      <div className="flex flex-col items-start gap-4 py-12">
        <p className="lk-mono text-xs text-[var(--muted)]">404</p>
        <h2 className="lk-h2">未找到请求的后台页面</h2>
        <p className="lk-body max-w-md text-[var(--muted)]">
          请核对访问路径是否正确，或返回运营工作台继续处理待办事项。
        </p>
        <Link to="/" className="lk-btn lk-btn-primary whitespace-nowrap no-underline">
          返回运营工作台
        </Link>
      </div>
    </AdminShell>
  );
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => (
    <RequireStaffAuth>
      <OverviewPage />
    </RequireStaffAuth>
  ),
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { next?: string } => ({
    next: typeof search.next === "string" ? search.next : undefined,
  }),
  component: StaffLoginPage,
});

const ticketsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tickets",
  component: () => (
    <RequireStaffAuth>
      <TicketsQueuePage />
    </RequireStaffAuth>
  ),
});

const ticketDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tickets/$id",
  component: () => (
    <RequireStaffAuth>
      <TicketDetailPage />
    </RequireStaffAuth>
  ),
});

const reportsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reports",
  component: () => (
    <RequireStaffAuth>
      <ReportsQueuePage />
    </RequireStaffAuth>
  ),
});

const reportDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reports/$id",
  component: () => (
    <RequireStaffAuth>
      <ReportDetailPage />
    </RequireStaffAuth>
  ),
});

const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/users",
  component: () => (
    <RequireStaffAuth>
      <CustomersPage />
    </RequireStaffAuth>
  ),
});

const workspacesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspaces",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="工作空间管理"
        subtitle="查看工作空间状态与套餐配额"
        endpoint="/api/v1/staff/workspaces"
        requiredRoles={["support", "security"]}
        actionRoles={["security"]}
        actions={[
          { value: "suspend", label: "暂停工作空间", tone: "danger" },
          { value: "release", label: "解除空间限制" },
          { value: "set_plan", label: "调整套餐档位", superAdminOnly: true },
          { value: "set_slug", label: "修改空间后缀（Slug）", superAdminOnly: true },
          { value: "update", label: "重命名工作空间", superAdminOnly: true },
          { value: "delete", label: "归档并停发空间", tone: "danger", superAdminOnly: true },
        ]}
        superAdminNotice="超级管理员可直接调整空间套餐、自由修改空间 Slug 后缀、重命名空间或归档停发空间资源。"
      />
    </RequireStaffAuth>
  ),
});

const resourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/resources",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="资源审核管理"
        subtitle="审核分享资源并管理分发状态"
        endpoint="/api/v1/staff/resources"
        requiredRoles={["review", "security"]}
        actionRoles={["review", "security"]}
        supportsReviewOf
        actions={[
          { value: "suspend", label: "限制 / 暂停分发", tone: "danger" },
          { value: "restore", label: "恢复分发（保留原暂停态）" },
          { value: "approve", label: "审核通过并上线", superAdminOnly: true },
          { value: "reject", label: "驳回并拦截", tone: "danger", superAdminOnly: true },
          { value: "delete", label: "强制删除并全网失效", tone: "danger", superAdminOnly: true },
        ]}
      />
    </RequireStaffAuth>
  ),
});

const appealsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/appeals",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="申诉复审"
        subtitle="复核用户申诉并记录处理结果"
        endpoint="/api/v1/staff/appeals"
        actionSuffix="/decisions"
        supportsDetail={false}
        requiredRoles={["review", "security"]}
        actionRoles={["review", "security"]}
        actions={[
          { value: "approve", label: "批准申诉" },
          { value: "reject", label: "驳回申诉", tone: "danger" },
          { value: "request_info", label: "要求补充材料" },
        ]}
        notice="禁止原处置员工自审，需由另一位有权员工完成复核。"
        superAdminNotice="超级管理员可直接完成申诉复审，结果自动记入审计。"
      />
    </RequireStaffAuth>
  ),
});

const domainsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/domains",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="域名与证书"
        subtitle="管理共享域名与客户自定义域名"
        endpoint="/api/v1/staff/domains"
        requiredRoles={["ops"]}
        actionRoles={["ops"]}
        actions={[
          { value: "retry", label: "重新触发核验" },
          { value: "suspend", label: "暂停域名解析", tone: "danger" },
          { value: "release", label: "释放域名", tone: "danger" },
          { value: "restore", label: "恢复域名分发" },
          { value: "force_activate", label: "免等待强制激活", superAdminOnly: true },
          { value: "delete", label: "彻底删除自定义域", tone: "danger", superAdminOnly: true },
        ]}
        notice="重新核验将按当前配置的服务商重新验证；暂停或释放域名会立即生效并记入审计。"
        superAdminNotice="超级管理员可添加平台共享域名（同步至服务状态页），也可强制激活或删除自定义域名。"
      />
    </RequireStaffAuth>
  ),
});

const invoicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invoices",
  validateSearch: (
    search: Record<string, unknown>,
  ): { create?: string; workspace_id?: string; invoice_id?: string } => ({
    create: typeof search.create === "string" ? search.create : undefined,
    workspace_id: typeof search.workspace_id === "string" ? search.workspace_id : undefined,
    invoice_id: typeof search.invoice_id === "string" ? search.invoice_id : undefined,
  }),
  component: () => (
    <RequireStaffAuth>
      <InvoicesAdminPage />
    </RequireStaffAuth>
  ),
});

const mailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mail",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="邮件投递与抑制"
        subtitle="查看邮件发送、退信与拦截记录"
        endpoint="/api/v1/staff/mail"
        requiredRoles={["support"]}
        actionRoles={["support"]}
        actions={[
          { value: "send_verification", label: "重建验证邮件流程" },
          { value: "send_reset", label: "重建密码重置流程" },
        ]}
        notice="系统不会展示验证链接或密码重置令牌明文。"
      />
    </RequireStaffAuth>
  ),
});

const jobsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/jobs",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="异步任务队列"
        subtitle="查看后台任务进度并重试或取消"
        endpoint="/api/v1/staff/jobs"
        requiredRoles={["ops"]}
        actionRoles={["ops"]}
        actions={[
          { value: "retry", label: "重试任务" },
          { value: "cancel", label: "取消任务", tone: "danger" },
        ]}
      />
    </RequireStaffAuth>
  ),
});

const flagsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flags",
  component: () => (
    <RequireStaffAuth>
      <FlagsPage />
    </RequireStaffAuth>
  ),
});

const privacyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/privacy",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="隐私权利请求"
        subtitle="处理数据导出、更正与注销申请"
        endpoint="/api/v1/staff/privacy"
        requiredRoles={["security"]}
        actionRoles={["security"]}
        actions={[{ value: "complete", label: "标记已办结" }]}
        notice="个人数据导出仅查看任务进度，不提供导出包下载，也不支持手工标记完成。"
      />
    </RequireStaffAuth>
  ),
});

// 系统设置中心路由
const settingsGeneralRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/general",
  component: () => (
    <RequireStaffAuth>
      <GeneralSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsAppearanceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/appearance",
  component: () => (
    <RequireStaffAuth>
      <SiteAppearanceSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsSeoRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/seo",
  component: () => (
    <RequireStaffAuth>
      <SeoSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsStorageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/storage",
  component: () => (
    <RequireStaffAuth>
      <StorageSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsDomainsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/domains",
  component: () => (
    <RequireStaffAuth>
      <DomainsSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsSecurityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/security",
  component: () => (
    <RequireStaffAuth>
      <SecuritySettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsOperationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/operations",
  component: () => (
    <RequireStaffAuth>
      <OperationsSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsUpgradeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/upgrade",
  component: () => (
    <RequireStaffAuth>
      <UpgradeSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsMailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/mail",
  component: () => (
    <RequireStaffAuth>
      <MailSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsMailTemplatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/mail-templates",
  component: () => (
    <RequireStaffAuth>
      <MailTemplatesPage />
    </RequireStaffAuth>
  ),
});

const settingsPlansRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/plans",
  component: () => (
    <RequireStaffAuth>
      <PlansSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsPaymentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/payments",
  component: () => (
    <RequireStaffAuth>
      <PaymentsSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsLegalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/legal",
  component: () => (
    <RequireStaffAuth>
      <LegalSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsNavigationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/navigation",
  component: () => (
    <RequireStaffAuth>
      <SettingsNavigationPage />
    </RequireStaffAuth>
  ),
});

const settingsPromosRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/promos",
  component: () => (
    <RequireStaffAuth>
      <PromosSettingsPage />
    </RequireStaffAuth>
  ),
});

const settingsCaptchaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/captcha",
  component: () => (
    <RequireStaffAuth>
      <CaptchaSettingsPage />
    </RequireStaffAuth>
  ),
});

const securityCaptchaLegacyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/security-captcha",
  component: () => (
    <RequireStaffAuth>
      <CaptchaSettingsPage />
    </RequireStaffAuth>
  ),
});

const staffRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/staff",
  component: () => (
    <RequireStaffAuth>
      <StaffManagementPage />
    </RequireStaffAuth>
  ),
});

const auditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit",
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="平台安全审计"
        subtitle="查看平台操作审计记录"
        endpoint="/api/v1/staff/audit"
        supportsDetail={false}
        requiredRoles={["security"]}
        actions={[]}
      />
    </RequireStaffAuth>
  ),
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  ticketsRoute,
  ticketDetailRoute,
  reportsRoute,
  reportDetailRoute,
  usersRoute,
  workspacesRoute,
  resourcesRoute,
  appealsRoute,
  domainsRoute,
  invoicesRoute,
  mailRoute,
  jobsRoute,
  flagsRoute,
  privacyRoute,
  settingsGeneralRoute,
  settingsAppearanceRoute,
  settingsSeoRoute,
  settingsStorageRoute,
  settingsDomainsRoute,
  settingsSecurityRoute,
  settingsOperationsRoute,
  settingsUpgradeRoute,
  settingsMailRoute,
  settingsMailTemplatesRoute,
  settingsPlansRoute,
  settingsPaymentsRoute,
  settingsLegalRoute,
  settingsNavigationRoute,
  settingsPromosRoute,
  settingsCaptchaRoute,
  securityCaptchaLegacyRoute,
  staffRoute,
  auditRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
