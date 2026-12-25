import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import {
  Alert,
  Button,
  EmptyState,
  Field,
  Icon,
  StatusBadge,
  TextInput,
} from "@linketic/ui";
import { DashboardShell } from "./components/DashboardShell";
import {
  ApiError,
  createIdempotencyKey,
  fetchLegalPolicies,
  formatApiError,
  readPendingHandoffTicket,
  registerAccount,
  resendVerificationEmail,
  verifyEmailToken,
  type PolicyItem,
} from "./lib/api";
import { useAuth } from "./lib/auth";
import { useScope } from "./lib/scope";
import { formatRoleLabel } from "./lib/resourceStatus";
import { formatTierNameZh, getWebLegalUrl } from "./lib/meta";
import {
  AuthLayout,
  ForgotPasswordPage,
  GithubCallbackPage,
  LoginPage,
  ResetPasswordPage,
} from "./pages/AuthPages";
import {
  NotificationsPrefPage,
  PrivacyPage,
  ProfilePage,
  SecurityPage,
} from "./pages/AccountPages";
import {
  AcceptInvitePage,
  AuditPage,
  MembersPage,
  WorkspaceSettingsPage,
} from "./pages/WorkspacePages";
import { AppealsPage, InboxPage } from "./pages/InboxAppealsPages";
import { WorkspaceResourcesPage } from "./pages/WorkspaceResourcesPage";
import { ResourceDetailPage } from "./pages/ResourceDetailPage";
import { TrashPage } from "./pages/TrashPage";
import { DomainsPage } from "./pages/DomainsPage";
import { FilesPage } from "./pages/FilesPage";
import { TextPage } from "./pages/TextPage";
import { BioPage } from "./pages/BioPage";
import { AnalyticsPage } from "./pages/AnalyticsPage";
import { DevelopersPage } from "./pages/DevelopersPage";
import { BillingPage } from "./pages/BillingPage";

function HomePage() {
  const { scope } = useScope();
  const { user, workspaces, loading } = useAuth();
  const firstWorkspace = workspaces[0];

  return (
    <DashboardShell
      title="控制台概览"
      subtitle="管理短网址、文件、文本分享与个人主页（简体中文工作区）"
    >
      <div className="space-y-6">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="dash-panel p-5">
            <div className="flex items-center justify-between text-sm text-[var(--muted)]">
              <span>当前区域</span>
              <Icon name="domain" size="inline" />
            </div>
            <div className="lk-mono mt-2 text-lg font-semibold text-[var(--fg)]">
              {scope.region}
            </div>
            <p className="mt-1 text-xs text-[var(--muted)]">前端缓存按区域 / 账号 / wid 分区</p>
          </div>

          <div className="dash-panel p-5">
            <div className="flex items-center justify-between text-sm text-[var(--muted)]">
              <span>会话状态</span>
              <Icon name="security" size="inline" />
            </div>
            <div className="mt-2">
              <StatusBadge
                tone={user ? "ok" : "neutral"}
                icon={user ? "ok" : "pending"}
                label={loading ? "检查中…" : user ? "已登录" : "未登录"}
                reason="以服务端会话校验为准"
              />
            </div>
          </div>

          <div className="dash-panel p-5">
            <div className="flex items-center justify-between text-sm text-[var(--muted)]">
              <span>可用工作空间</span>
              <Icon name="team" size="inline" />
            </div>
            <div className="lk-tabular mt-2 text-lg font-semibold text-[var(--fg)]">
              {user ? `${workspaces.length} 个` : "—"}
            </div>
            <p className="mt-1 text-xs text-[var(--muted)]">路径 slug 将在服务端解析为 wid</p>
          </div>

          <div className="dash-panel p-5">
            <div className="flex items-center justify-between text-sm text-[var(--muted)]">
              <span>接口隔离边界</span>
              <Icon name="api" size="inline" />
            </div>
            <div className="mt-2">
              <StatusBadge tone="ok" label="已启用" reason="拒绝员工路径 404" />
            </div>
          </div>
        </div>

        {user && workspaces.length > 0 ? (
          <section className="dash-panel space-y-4 p-6">
            <h2 className="text-lg font-semibold text-[var(--fg)]">我的工作空间</h2>
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {workspaces.map((ws) => (
                <Link
                  key={ws.id}
                  to="/w/$slug/resources"
                  params={{ slug: ws.slug }}
                  className="dash-ws-card flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface)] p-4 text-[var(--fg)] no-underline transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold">{ws.name}</span>
                    <StatusBadge tone="brand" icon="info" label={formatRoleLabel(ws.role)} />
                  </div>
                  <span className="lk-mono text-xs text-[var(--muted)]">
                    /w/{ws.slug}/resources · {formatTierNameZh(ws.tier)}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ) : (
          <section className="dash-panel p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="max-w-2xl space-y-2">
                <h2 className="text-lg font-semibold text-[var(--fg)]">开始使用 Linketic</h2>
                <p className="text-sm text-[var(--muted)]">
                  登录后将优先返回原任务，其次进入最近授权的工作空间；未验证邮箱的账号不可公开分发内容。
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {firstWorkspace ? (
                  <Link
                    to="/w/$slug/resources"
                    params={{ slug: firstWorkspace.slug }}
                    className="lk-btn lk-btn-primary lk-btn-md no-underline"
                  >
                    <Icon name="url" size="inline" />
                    <span>进入资源库</span>
                  </Link>
                ) : (
                  <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                    <span>登录控制台</span>
                  </Link>
                )}
                <Link to="/register" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
                  <span>注册账号</span>
                </Link>
                <Link to="/verify-email" className="lk-btn lk-btn-ghost lk-btn-md no-underline">
                  <span>邮箱验证页</span>
                </Link>
              </div>
            </div>
          </section>
        )}
      </div>
    </DashboardShell>
  );
}

function RegisterPage() {
  const { meta } = useAuth();
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const idemKeyRef = useRef<string>(createIdempotencyKey());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await fetchLegalPolicies();
        if (!cancelled) setPolicies(list);
      } catch (err) {
        if (!cancelled) setPolicyError(formatApiError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const termsDoc = policies.find((p) => p.document === "terms");
  const privacyDoc = policies.find((p) => p.document === "privacy");

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldErrors({});

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setFieldErrors({ email: "请输入电子邮箱。" });
      return;
    }
    const len = [...password].length;
    if (len < 15 || len > 128) {
      setFieldErrors({ password: "密码长度需为 15–128 个 Unicode 字符（允许空格与粘贴）。" });
      return;
    }
    if (!agreeTerms) {
      setError("请先阅读并同意服务条款与隐私告知。");
      return;
    }
    if (!termsDoc || !privacyDoc) {
      setError("当前未能加载生效中的服务条款版本，请稍后刷新页面重试。");
      return;
    }

    setSubmitting(true);
    try {
      await registerAccount({
        email: trimmedEmail,
        password,
        terms_id: termsDoc.id,
        privacy_id: privacyDoc.id,
        marketing: marketingOptIn,
        idempotencyKey: idemKeyRef.current,
      });
      setSubmitted(true);
    } catch (err) {
      setError(formatApiError(err));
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

  return (
    <AuthLayout
      title="创建账号"
      subtitle="注册后将发送验证邮件，完成邮箱验证即可公开分发链接与内容。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>已有账号？</span>
          <Link to="/login" className="font-medium text-[var(--brand)]">
            直接登录
          </Link>
        </div>
      }
    >
      {submitted ? (
        <div className="space-y-4">
          <Alert tone="ok" title="请查收验证邮件">
            我们已向您的邮箱发送验证邮件，请在收件箱中点击确认。如果该邮箱已注册，也会收到中性引导说明。
          </Alert>
          <p className="text-xs text-[var(--muted)]">
            本地开发可在测试收件箱（Mailpit <code>http://127.0.0.1:8025</code>）查看邮件与验证链接。
          </p>
          <Link to="/verify-email" className="lk-btn lk-btn-secondary lk-btn-md w-full no-underline">
            前往邮箱验证页
          </Link>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {policyError ? (
            <Alert tone="warn" title="加载法律版本失败">
              {policyError}
            </Alert>
          ) : null}

          {error ? (
            <Alert tone="danger" title="无法完成注册">
              {error}
            </Alert>
          ) : null}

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
                }}
              />
            )}
          </Field>

          <Field
            label="设置密码"
            required
            autocomplete="new-password"
            error={fieldErrors.password}
            help="15–128 个 Unicode 字符，不截断、允许空格与密码管理器粘贴"
          >
            {(props) => (
              <div className="relative">
                <TextInput
                  {...props}
                  type={showPassword ? "text" : "password"}
                  placeholder="请输入 15 位以上密码"
                  className="pr-14"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    idemKeyRef.current = createIdempotencyKey();
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-pressed={showPassword}
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-xs font-medium text-[var(--muted)] hover:text-[var(--fg)]"
                >
                  {showPassword ? "隐藏" : "显示"}
                </button>
              </div>
            )}
          </Field>

          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[var(--fg)]">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 accent-[var(--brand)]"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
            />
            <span>
              我已阅读并同意
              <a
                href={getWebLegalUrl("terms", meta)}
                target="_blank"
                rel="noopener noreferrer"
                className="mx-1 font-medium text-[var(--brand)] underline underline-offset-2"
                onClick={(e) => e.stopPropagation()}
              >
                服务条款
              </a>
              {termsDoc ? <code className="mr-1 text-xs text-[var(--muted)]">({termsDoc.version})</code> : null}
              与
              <a
                href={getWebLegalUrl("privacy", meta)}
                target="_blank"
                rel="noopener noreferrer"
                className="mx-1 font-medium text-[var(--brand)] underline underline-offset-2"
                onClick={(e) => e.stopPropagation()}
              >
                隐私告知
              </a>
              {privacyDoc ? <code className="text-xs text-[var(--muted)]">({privacyDoc.version})</code> : null}。
            </span>
          </label>

          <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[var(--muted)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--brand)]"
              checked={marketingOptIn}
              onChange={(e) => setMarketingOptIn(e.target.checked)}
            />
            <span>订阅产品更新通知（默认关闭，可随时退订）。</span>
          </label>

          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={submitting}
            loadingLabel="提交中…"
          >
            创建账号并继续
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

function VerifyEmailPage() {
  const search = useSearch({ from: "/verify-email" }) as { token?: string };
  const navigate = useNavigate();
  const { refreshAuth } = useAuth();

  const [token] = useState(() =>
    typeof search.token === "string" ? search.token.trim() : "",
  );
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  useEffect(() => {
    if (token && window.location.search.includes("token=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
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
      await verifyEmailToken(token);
      setVerified(true);
      const authState = await refreshAuth();
      const firstSlug = authState.workspaces[0]?.slug;
      const ticket = readPendingHandoffTicket();
      if (firstSlug) {
        await navigate({
          to: "/w/$slug/resources",
          params: { slug: firstSlug },
          search: ticket ? { handoff: ticket } : {},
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
    if (!resendEmail.trim()) {
      setResendError("请输入注册时使用的电子邮箱。");
      return;
    }
    setResending(true);
    setResendError(null);
    setResendNotice(null);
    try {
      await resendVerificationEmail(resendEmail.trim());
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
      subtitle="为避免邮件安全扫描或预取器误消费令牌，本页加载时不会自动验证，请主动点击按钮完成验证。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/login" className="font-medium text-[var(--brand)]">
            返回登录
          </Link>
          <Link to="/" className="text-[var(--muted)]">
            返回控制台概览
          </Link>
        </div>
      }
    >
      <div className="space-y-5">
        {verified ? (
          <Alert tone="ok" title="邮箱验证成功">
            您的账号已激活，个人工作空间已就绪。若未自动跳转，请点击下方返回登录或控制台首页。
          </Alert>
        ) : (
          <div className="space-y-3">
            {verifyError ? (
              <Alert tone="danger" title="验证未成功">
                {verifyError}
              </Alert>
            ) : null}

            <Alert tone="info" title={token ? "已检测到验证令牌" : "未检测到验证令牌"}>
              {token
                ? "请点击下方「确认验证邮箱」按钮激活您的账号并创建唯一个人空间。"
                : "请打开收件箱中的验证邮件并点击确认链接，或在下方重新申请发送验证邮件。"}
            </Alert>

            <Button
              variant="primary"
              fullWidth
              pending={verifying}
              loadingLabel="正在验证…"
              disabled={!token}
              onClick={() => void handleConfirmVerify()}
            >
              确认验证邮箱
            </Button>
          </div>
        )}

        <form className="space-y-3 border-t border-[var(--line)] pt-4" onSubmit={handleResend} noValidate>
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
            variant="secondary"
            fullWidth
            pending={resending}
            loadingLabel="发送中…"
            disabled={cooldown > 0}
          >
            {cooldown > 0 ? `重新发送验证邮件（${cooldown}s）` : "重新发送验证邮件"}
          </Button>
        </form>
      </div>
    </AuthLayout>
  );
}

function NotFoundPage() {
  return (
    <DashboardShell title="页面不存在" subtitle="HTTP 404">
      <div className="dash-panel p-8 sm:p-12">
        <EmptyState
          kind="no-match"
          title="未找到请求的页面"
          description="请检查网址是否正确，或返回控制台首页继续操作。"
          action={
            <Link to="/" className="lk-btn lk-btn-primary lk-btn-md no-underline">
              返回控制台首页
            </Link>
          }
          secondaryAction={
            <Link to="/login" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
              前往登录
            </Link>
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

const optHandoffSearch = (search: Record<string, unknown>): { handoff?: string } =>
  typeof search.handoff === "string" && search.handoff.trim()
    ? { handoff: search.handoff.trim() }
    : {};

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: HomePage });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", validateSearch: optHandoffSearch, component: LoginPage });
const registerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/register", component: RegisterPage });
const verifyEmailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/verify-email", validateSearch: optTokenSearch, component: VerifyEmailPage });
const forgotPasswordRoute = createRoute({ getParentRoute: () => rootRoute, path: "/forgot-password", component: ForgotPasswordPage });
const resetPasswordRoute = createRoute({ getParentRoute: () => rootRoute, path: "/reset-password", validateSearch: optTokenSearch, component: ResetPasswordPage });
const githubCallbackRoute = createRoute({ getParentRoute: () => rootRoute, path: "/auth/github/callback", component: GithubCallbackPage });

const acceptInviteRoute = createRoute({ getParentRoute: () => rootRoute, path: "/invitations/accept", validateSearch: optTokenSearch, component: AcceptInvitePage });

const profileRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/profile", component: ProfilePage });
const securityRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/security", component: SecurityPage });
const notificationsPrefRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/notifications", component: NotificationsPrefPage });
const privacyRoute = createRoute({ getParentRoute: () => rootRoute, path: "/account/privacy", component: PrivacyPage });

const inboxRoute = createRoute({ getParentRoute: () => rootRoute, path: "/inbox", component: InboxPage });
const appealsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/appeals", component: AppealsPage });

const workspaceResourcesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/resources", validateSearch: optHandoffSearch, component: WorkspaceResourcesPage });
const workspaceFilesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/files", component: FilesPage });
const workspaceTextRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/text", component: TextPage });
const workspaceBioRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/bio", component: BioPage });
const workspaceAnalyticsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/analytics", component: AnalyticsPage });
const workspaceDevelopersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/developers", component: DevelopersPage });
const workspaceBillingRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/billing", component: BillingPage });
const workspaceTrashRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/trash", component: TrashPage });
const workspaceDomainsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/domains", component: DomainsPage });
const resourceDetailRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/resources/$id", component: ResourceDetailPage });
const workspaceMembersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/members", component: MembersPage });
const workspaceAuditRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/audit", component: AuditPage });
const workspaceSettingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/settings", component: WorkspaceSettingsPage });

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  registerRoute,
  verifyEmailRoute,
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
  workspaceResourcesRoute,
  workspaceFilesRoute,
  workspaceTextRoute,
  workspaceBioRoute,
  workspaceAnalyticsRoute,
  workspaceDevelopersRoute,
  workspaceBillingRoute,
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
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
