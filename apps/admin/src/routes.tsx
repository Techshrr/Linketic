import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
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
  Field,
  PageSkeleton,
  PasswordInput,
  Select,
  ThemeToggle,
  type CaptchaSubmission,
  type PageSkeletonVariant,
} from "@linketic/ui";
import { AdminShell } from "./components/AdminShell";
import { formatStaffRole } from "./lib/auditLabels";
import { useStaffAuth, type StaffRole } from "./lib/staffAuth";
import { getStaffCsrfToken } from "./lib/staffClient";
import { CaptchaSettingsPage } from "./pages/CaptchaSettingsPage";
import { OverviewPage } from "./pages/OverviewPage";
import { ReportDetailPage, ReportsQueuePage } from "./pages/ReportsPages";
import {
  LegalSettingsPage,
  MailTemplatesPage,
  PlansSettingsPage,
} from "./pages/SettingsContentPages";
import {
  GeneralSettingsPage,
  MailSettingsPage,
  PaymentsSettingsPage,
} from "./pages/SettingsCorePages";
import {
  DomainsSettingsPage,
  OperationsSettingsPage,
  SecuritySettingsPage,
  SeoSettingsPage,
  StorageSettingsPage,
} from "./pages/SettingsExtendedPages";
import { SettingsNavigationPage } from "./pages/SettingsNavigationPage";
import { UpgradeSettingsPage } from "./pages/UpgradeSettingsPage";
import { StaffManagementPage } from "./pages/StaffManagementPage";
import { StaffModulePage } from "./pages/StaffModulePage";
import { TicketDetailPage, TicketsQueuePage } from "./pages/TicketsPages";

function getSafeNextPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (trimmed === "/login" || trimmed.startsWith("/login?")) return "/";
  return trimmed;
}

function resolveAdminSkeletonVariant(pathname: string): PageSkeletonVariant {
  if (pathname === "/" || pathname === "") {
    return "admin";
  }
  if (pathname.startsWith("/settings/") || pathname === "/security-captcha") {
    return "admin-settings";
  }
  return "admin-table";
}

function RequireStaffAuth({ children }: { children: ReactNode }) {
  const { staff, loading } = useStaffAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  if (loading) {
    return (
      <PageSkeleton
        variant={resolveAdminSkeletonVariant(pathname)}
        label="正在校验员工会话…"
      />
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

  return <>{children}</>;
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

  const getCaptchaHeaders = useCallback((): Record<string, string> => {
    const token = getStaffCsrfToken();
    const headers: Record<string, string> = {};
    if (token) headers["X-CSRF-Token"] = token;
    return headers;
  }, []);

  if (!loading && staff) {
    return <Navigate to={nextPath as "/"} replace />;
  }

  const isFormComplete =
    email.trim().length > 0 &&
    email.trim().includes("@") &&
    password.length > 0 &&
    (!captchaRequired || captchaReady);

  const handlePasswordLogin = async (event: FormEvent) => {
    event.preventDefault();
    setServerError(null);

    const nextEmailErr = !email.trim()
      ? "请输入员工邮箱"
      : !email.trim().includes("@")
        ? "请输入有效的邮箱地址"
        : undefined;
    const nextPasswordErr = !password ? "请输入登录密码" : undefined;
    const nextCaptchaErr = captchaRequired && !captchaReady ? "请先完成安全校验" : undefined;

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
      <header className="adm-auth-header">
        <BrandMark href="/login" suffix="平台运营后台" />
        <ThemeToggle />
      </header>

      <main className="flex flex-1 items-center justify-center p-4 sm:p-8">
        <div className="lk-fade-in w-full max-w-[432px]">
          <section className="adm-auth-card w-full space-y-6 p-6 sm:p-8">
            <header className="space-y-2">
              <div className="flex items-center gap-2.5">
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-blue" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </span>
                <h1 className="lk-h1">员工身份登录</h1>
              </div>
              <p className="lk-caption">
                仅限授权员工登录，普通客户账号无法访问。所有管理操作均记录至安全审计。
              </p>
            </header>

            {serverError ? <Alert tone="danger">{serverError}</Alert> : null}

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
                  setCaptchaRequired(cfg.enabled && cfg.provider !== "none");
                }}
                onChange={(sub, ready) => {
                  setCaptchaSub(sub);
                  setCaptchaReady(ready);
                  if (ready && captchaError) setCaptchaError(undefined);
                }}
              />

              <Button
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                pending={pending}
                loadingLabel="登录中…"
                data-incomplete={!isFormComplete ? "true" : undefined}
                className={!isFormComplete ? "lk-btn-incomplete" : undefined}
              >
                登录运营后台
              </Button>
            </form>

            {devLoginEnabled ? (
              <div className="space-y-3 border-t border-[var(--line)] pt-5">
                <p className="text-xs font-medium text-[var(--muted)]">
                  本地开发快捷入口（生产环境自动隐藏）
                </p>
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
            ) : null}
          </section>
        </div>
      </main>
    </div>
  );
}

function NotFoundPage() {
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
      <StaffModulePage
        title="账号管理"
        subtitle="查看客户账号状态并处理异常账号"
        endpoint="/api/v1/staff/users"
        requiredRoles={["support", "security"]}
        actions={[
          { value: "freeze", label: "冻结账号", tone: "danger" },
          { value: "restore", label: "解冻恢复" },
          { value: "verify_email", label: "人工验证邮箱", superAdminOnly: true },
          { value: "update", label: "修改显示名称", superAdminOnly: true },
          { value: "delete", label: "注销并删除账号", tone: "danger", superAdminOnly: true },
        ]}
        notice="客服岗位默认仅可查看；冻结与解冻账号由安全岗位执行。"
        superAdminNotice="超级管理员可查看完整邮箱，并可执行人工验证、修改名称与注销删除账号。"
      />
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
        actions={[
          { value: "suspend", label: "暂停工作空间", tone: "danger" },
          { value: "release", label: "解除空间限制" },
          { value: "set_plan", label: "调整套餐档位", superAdminOnly: true },
          { value: "update", label: "重命名工作空间", superAdminOnly: true },
          { value: "delete", label: "归档并停发空间", tone: "danger", superAdminOnly: true },
        ]}
        superAdminNotice="超级管理员可直接调整空间套餐、重命名空间或归档停发空间资源。"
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
        requiredRoles={["ops", "security"]}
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
  component: () => (
    <RequireStaffAuth>
      <StaffModulePage
        title="发票与退款"
        subtitle="查看支付账单并处理退款"
        endpoint="/api/v1/staff/invoices"
        requiredRoles={["finance"]}
        actions={[]}
        extraRefundMode={true}
        notice="仅财务岗位可执行退款；累计退款金额不得超过实付金额。"
      />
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
        requiredRoles={["support", "security"]}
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
      <StaffModulePage
        title="功能开关"
        subtitle="管理平台功能开关状态"
        endpoint="/api/v1/staff/flags"
        requiredRoles={["ops"]}
        actions={[
          { value: "enable", label: "启用开关" },
          { value: "disable", label: "关闭开关", tone: "danger" },
        ]}
        notice="生产环境开关变更需先获得授权，多人同时修改时会自动校验版本。"
        superAdminNotice="超级管理员可新建、删除或直接切换功能开关状态。"
      />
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
        actions={[{ value: "complete", label: "标记已办结" }]}
        notice="个人数据导出仅查看任务进度，不提供导出包下载，也不支持手工标记完成。"
      />
    </RequireStaffAuth>
  ),
});

// 13 大系统设置中心路由
const settingsGeneralRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/general",
  component: () => (
    <RequireStaffAuth>
      <GeneralSettingsPage />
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
