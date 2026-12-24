import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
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
  BrandMark,
  Button,
  EmptyState,
  Field,
  Icon,
  StatusBadge,
  TextInput,
  ThemeToggle,
} from "@linketic/ui";
import { DashboardShell } from "./components/DashboardShell";
import {
  ApiError,
  createIdempotencyKey,
  fetchLegalPolicies,
  formatApiError,
  loginAccount,
  readPendingHandoffTicket,
  registerAccount,
  resendVerificationEmail,
  savePendingHandoffTicket,
  verifyEmailToken,
  type PolicyItem,
} from "./lib/api";
import { useAuth } from "./lib/auth";
import { useScope } from "./lib/scope";
import { formatRoleLabel } from "./lib/resourceStatus";
import { WorkspaceResourcesPage } from "./pages/WorkspaceResourcesPage";
import { ResourceDetailPage } from "./pages/ResourceDetailPage";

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
                  className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface)] p-4 text-[var(--fg)] no-underline hover:border-[var(--brand)] hover:bg-[var(--brand-soft)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold">{ws.name}</span>
                    <StatusBadge tone="brand" icon="info" label={formatRoleLabel(ws.role)} />
                  </div>
                  <span className="lk-mono text-xs text-[var(--muted)]">
                    /w/{ws.slug}/resources · {ws.tier}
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

function AuthLayout({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="dash-auth-shell">
      <header className="flex h-[var(--topbar-height)] items-center justify-between border-b border-[var(--line)] bg-[var(--surface)] px-4 sm:px-6">
        <BrandMark href="/" suffix="控制台" />
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <Link to="/" className="lk-btn lk-btn-ghost lk-btn-sm no-underline">
            返回首页
          </Link>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center p-4 sm:p-8">
        <div className="dash-auth-card space-y-6">
          <header className="space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--fg)]">{title}</h1>
            <p className="text-sm text-[var(--muted)]">{subtitle}</p>
          </header>
          {children}
          {footer ? (
            <div className="border-t border-[var(--line)] pt-4 text-sm text-[var(--muted)]">
              {footer}
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}

function LoginPage() {
  const search = useSearch({ from: "/login" }) as { handoff?: string };
  const navigate = useNavigate();
  const { refreshAuth } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsVerify, setNeedsVerify] = useState(false);

  // 仅保存不透明 handoff 票据，URL 中严禁携带原始目标网址
  useEffect(() => {
    if (search.handoff && search.handoff.trim()) {
      savePendingHandoffTicket(search.handoff.trim());
    }
  }, [search.handoff]);

  const hasPendingHandoff = Boolean(search.handoff || readPendingHandoffTicket());

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setNeedsVerify(false);
    if (!email.trim() || !password) {
      setError("请输入电子邮箱和登录密码。");
      return;
    }

    setSubmitting(true);
    try {
      const result = await loginAccount({
        email: email.trim(),
        password,
      });

      if (result.next === "verify_email") {
        setNeedsVerify(true);
        setError("您的电子邮箱尚未完成验证，请先验证邮箱后再登录使用。");
        return;
      }

      const authState = await refreshAuth();
      const firstSlug = authState.workspaces[0]?.slug;
      const ticket = search.handoff?.trim() || readPendingHandoffTicket();
      if (firstSlug) {
        await navigate({
          to: "/w/$slug/resources",
          params: { slug: firstSlug },
          search: ticket ? { handoff: ticket } : {},
        });
      } else {
        await navigate({ to: "/" });
      }
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="登录 Linketic"
      subtitle="使用邮箱和密码登录用户控制台。登录态使用服务端可撤销会话 Cookie。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>还没有账号？</span>
          <Link to="/register" className="font-medium text-[var(--brand)]">
            注册新账号
          </Link>
        </div>
      }
    >
      <form className="space-y-4" onSubmit={onSubmit} noValidate>
        {hasPendingHandoff ? (
          <Alert tone="info" title="已接收来自官网的待确认草稿">
            登录后将自动打开新建抽屉并预填草稿，确认后才会提交安全审核（不会自动发布）。
          </Alert>
        ) : null}

        {error ? (
          <Alert tone={needsVerify ? "warn" : "danger"} title={needsVerify ? "邮箱尚未验证" : "登录失败"}>
            <div className="space-y-2">
              <p>{error}</p>
              {needsVerify ? (
                <Link to="/verify-email" className="inline-block font-medium text-[var(--brand)]">
                  前往重新发送验证邮件
                </Link>
              ) : null}
            </div>
          </Alert>
        ) : null}

        <Field label="电子邮箱" required autocomplete="email">
          {(props) => (
            <TextInput
              {...props}
              type="email"
              inputMode="email"
              placeholder="name@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>

        <Field
          label="登录密码"
          required
          autocomplete="current-password"
          help="支持粘贴与密码管理器自动填充"
        >
          {(props) => (
            <div className="flex gap-2">
              <TextInput
                {...props}
                type={showPassword ? "text" : "password"}
                placeholder="请输入密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Button
                variant="secondary"
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-pressed={showPassword}
              >
                {showPassword ? "隐藏" : "显示"}
              </Button>
            </div>
          )}
        </Field>

        <Button
          type="submit"
          variant="primary"
          fullWidth
          pending={submitting}
          loadingLabel="登录中…"
        >
          登录控制台
        </Button>

        <div className="rounded-[var(--radius-control)] border border-dashed border-[var(--line)] bg-[var(--surface-subtle)] p-3 text-xs text-[var(--muted)]">
          第三方登录（Google Identity Services / One Tap 与 GitHub OAuth）将于 M2 阶段接入；在此之前仅保留安全占位。
        </div>
      </form>
    </AuthLayout>
  );
}

function RegisterPage() {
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
      subtitle="注册后将发送邮箱验证链接，未验证邮箱不能公开分发内容。"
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
              <div className="flex gap-2">
                <TextInput
                  {...props}
                  type={showPassword ? "text" : "password"}
                  placeholder="请输入 15 位以上密码"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    idemKeyRef.current = createIdempotencyKey();
                  }}
                />
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-pressed={showPassword}
                >
                  {showPassword ? "隐藏" : "显示"}
                </Button>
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
              我已阅读并同意服务条款
              {termsDoc ? <code className="ml-1 text-xs">({termsDoc.version})</code> : null}
              、隐私告知
              {privacyDoc ? <code className="ml-1 text-xs">({privacyDoc.version})</code> : null}。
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

  const token = typeof search.token === "string" ? search.token.trim() : "";
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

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

  // 严格遵循 AT-006：GET 仅展示确认按钮，绝不自动调用 POST 消费令牌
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

        <p className="text-xs text-[var(--muted)]">
          安全说明：验证令牌 24 小时有效、单次使用；本页声明 <code>no-referrer</code>，禁止加载任何外部统计或广告脚本。
        </p>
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

const rootRoute = createRootRoute({
  component: () => <Outlet />,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { handoff?: string } =>
    typeof search.handoff === "string" && search.handoff.trim()
      ? { handoff: search.handoff.trim() }
      : {},
  component: LoginPage,
});

const registerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/register",
  component: RegisterPage,
});

const verifyEmailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/verify-email",
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === "string" && search.token.trim()
      ? { token: search.token.trim() }
      : {},
  component: VerifyEmailPage,
});

const workspaceResourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$slug/resources",
  validateSearch: (search: Record<string, unknown>): { handoff?: string } =>
    typeof search.handoff === "string" && search.handoff.trim()
      ? { handoff: search.handoff.trim() }
      : {},
  component: WorkspaceResourcesPage,
});

const resourceDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$slug/resources/$id",
  component: ResourceDetailPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  registerRoute,
  verifyEmailRoute,
  workspaceResourcesRoute,
  resourceDetailRoute,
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
