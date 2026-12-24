import { useState, type FormEvent, type ReactNode } from "react";
import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  useParams,
} from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  EmptyState,
  Field,
  Icon,
  QuotaBar,
  StatusBadge,
  TextInput,
  ThemeToggle,
} from "@linketic/ui";
import { DashboardShell } from "./components/DashboardShell";
import { useScope } from "./lib/scope";

function HomePage() {
  const { scope } = useScope();
  const defaultSlug = scope.workspaceSlug ?? "personal-p";

  return (
    <DashboardShell
      title="控制台概览"
      subtitle="管理短网址、文件、文本分享与个人主页（简体中文工作区）"
    >
      <div className="space-y-6">
        <Alert tone="info" title="当前处于 M0 工程骨架阶段">
          已接入 <code>@linketic/ui</code> 设计令牌、<code>@linketic/api-client</code> 与同源代理隔离（
          <code>/api/v1</code> 转发至客户 API <code>127.0.0.1:18080</code>，并显式拒绝{" "}
          <code>/api/v1/staff/*</code>）。注册、邮箱验证与短链创建将在 M1 阶段联调上线。
        </Alert>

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
                tone="neutral"
                icon="pending"
                label={scope.accountId ? "已登录" : "未登录"}
                reason="以服务端会话校验为准"
              />
            </div>
          </div>

          <div className="dash-panel p-5">
            <div className="flex items-center justify-between text-sm text-[var(--muted)]">
              <span>目标工作空间</span>
              <Icon name="team" size="inline" />
            </div>
            <div className="lk-mono mt-2 text-lg font-semibold text-[var(--fg)]">
              {defaultSlug}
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

        <section className="dash-panel p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-2xl space-y-2">
              <h2 className="text-lg font-semibold text-[var(--fg)]">快速入口</h2>
              <p className="text-sm text-[var(--muted)]">
                登录后将优先返回原任务，其次进入最近授权的工作空间；未验证邮箱的账号不可公开分发内容。
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/w/$slug/resources"
                params={{ slug: defaultSlug }}
                className="lk-btn lk-btn-primary lk-btn-md no-underline"
              >
                <Icon name="url" size="inline" />
                <span>进入资源库</span>
              </Link>
              <Link to="/register" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
                <span>注册账号</span>
              </Link>
              <Link to="/verify-email" className="lk-btn lk-btn-ghost lk-btn-md no-underline">
                <span>邮箱验证页</span>
              </Link>
            </div>
          </div>
        </section>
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
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setNotice("登录接口将于 M1 接入 core-api (/api/v1/auth/login)，当前阶段仅展示表单交互骨架。");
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
        {notice ? (
          <Alert tone="info" title="M0 占位提示">
            {notice}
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

        <Button type="submit" variant="primary" fullWidth>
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
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim()) {
      setError("请输入电子邮箱。");
      return;
    }
    if ([...password].length < 15) {
      setError("密码长度需为 15–128 个 Unicode 字符（允许空格与密码管理器生成值）。");
      return;
    }
    if (!agreeTerms) {
      setError("请先阅读并同意服务条款与隐私告知。");
      return;
    }
    setError(null);
    setSubmitted(true);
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
          <Alert tone="ok" title="已记录注册表单（M0 占位）">
            如果该邮箱可用于注册，系统将在 M1 联调完成后发送验证邮件至对应收件箱，请按邮件指引完成验证。
          </Alert>
          <Link to="/verify-email" className="lk-btn lk-btn-secondary lk-btn-md w-full no-underline">
            前往邮箱验证页
          </Link>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {error ? (
            <Alert tone="warn" title="请检查输入">
              {error}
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
            label="设置密码"
            required
            autocomplete="new-password"
            help="15–128 个 Unicode 字符，不截断、允许空格"
          >
            {(props) => (
              <TextInput
                {...props}
                type="password"
                placeholder="请输入 15 位以上密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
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
              我已阅读并同意服务条款、可接受使用政策，并已知晓隐私政策（当前为开发环境测试版占位）。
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

          <Button type="submit" variant="primary" fullWidth>
            创建账号并继续
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

function VerifyEmailPage() {
  const [status, setStatus] = useState<"idle" | "pending">("idle");

  return (
    <AuthLayout
      title="验证电子邮箱"
      subtitle="为避免邮件客户端预取导致令牌失效，本页仅在 GET 加载时展示信息，点击按钮后通过 POST 消费验证令牌。"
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
      <div className="space-y-4">
        <Alert tone="info" title="等待验证联调">
          邮箱验证令牌有效期 24 小时，重发间隔 60 秒；若链接已过期或已在其他设备完成，请重新登录并申请重发。
        </Alert>

        <Button
          variant="primary"
          fullWidth
          pending={status === "pending"}
          loadingLabel="验证中…"
          onClick={() => {
            setStatus("pending");
            window.setTimeout(() => setStatus("idle"), 500);
          }}
        >
          确认验证邮箱（M1 接入 POST）
        </Button>

        <p className="text-xs text-[var(--muted)]">
          安全说明：本页声明 <code>no-referrer</code>，禁止加载任何外部统计或广告脚本。
        </p>
      </div>
    </AuthLayout>
  );
}

type EmptyPreviewMode = "empty" | "no-match" | "forbidden" | "error";

function WorkspaceResourcesPage() {
  const { slug } = useParams({ from: "/w/$slug/resources" });
  const [keyword, setKeyword] = useState("");
  const [previewState, setPreviewState] = useState<EmptyPreviewMode>("empty");

  return (
    <DashboardShell
      title="资源库"
      subtitle={`工作空间：${slug} · 服务端将路径 slug 解析为 wid 后再校验成员权限`}
      actions={
        <div className="flex w-full flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center lg:w-auto lg:flex-1">
            <div className="w-full sm:max-w-xs lg:max-w-sm">
              <TextInput
                type="search"
                aria-label="搜索资源"
                placeholder="搜索标题、短网址或目标地址…"
                value={keyword}
                onChange={(e) => {
                  const next = e.target.value;
                  setKeyword(next);
                  if (next.trim() && previewState === "empty") {
                    setPreviewState("no-match");
                  } else if (!next.trim() && previewState === "no-match") {
                    setPreviewState("empty");
                  }
                }}
              />
            </div>

            <div
              className="flex flex-wrap items-center gap-1"
              role="group"
              aria-label="状态预览切换"
            >
              {(
                [
                  ["empty", "未创建"],
                  ["no-match", "无匹配"],
                  ["forbidden", "无权限"],
                  ["error", "服务失败"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPreviewState(mode)}
                  aria-pressed={previewState === mode}
                  className={
                    previewState === mode
                      ? "lk-btn lk-btn-secondary lk-btn-sm border-[var(--brand)] text-[var(--brand)]"
                      : "lk-btn lk-btn-ghost lk-btn-sm"
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <Button
            variant="primary"
            leadingIcon="create"
            className="w-full sm:w-auto"
            onClick={() => {
              setPreviewState("empty");
            }}
          >
            新建资源（M1）
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        <section className="dash-panel grid gap-4 p-5 md:grid-cols-2">
          <QuotaBar
            label="短网址与资源配额（示例占位）"
            used={0}
            reserved={0}
            limit={50}
            unit="条"
          />
          <QuotaBar
            label="文件存储容量（示例占位）"
            used={0}
            reserved={0}
            limit={1024}
            unit="MB"
          />
        </section>

        <section className="dash-panel p-6 sm:p-10">
          <EmptyState
            kind={previewState}
            title={
              previewState === "empty"
                ? "这个工作空间还没有资源"
                : previewState === "no-match"
                  ? "没有找到匹配的资源"
                  : previewState === "forbidden"
                    ? "当前角色无权访问此空间资源"
                    : "资源列表加载失败"
            }
            description={
              previewState === "empty"
                ? `M1 阶段接入后端后，可在此为工作空间「${slug}」创建短网址、文件、文本或个人主页，并实时展示审核与分发状态。`
                : previewState === "no-match"
                  ? `未找到与「${keyword || "当前条件"}」匹配的资源，请清空筛选条件后重试。`
                  : previewState === "forbidden"
                    ? "所有权限校验均在服务端执行，前端不提供越权操作入口。如需访问请联系空间管理员。"
                    : "请求 core-api (/api/v1) 失败，请稍后重试并携带 X-Request-Id 排查。"
            }
            action={
              previewState === "no-match" ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setKeyword("");
                    setPreviewState("empty");
                  }}
                >
                  清空搜索条件
                </Button>
              ) : previewState === "error" ? (
                <Button variant="primary" onClick={() => setPreviewState("empty")}>
                  重试加载
                </Button>
              ) : (
                <Link to="/" className="lk-btn lk-btn-secondary lk-btn-md no-underline">
                  返回控制台概览
                </Link>
              )
            }
          />
        </section>
      </div>
    </DashboardShell>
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
  component: VerifyEmailPage,
});

const workspaceResourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$slug/resources",
  component: WorkspaceResourcesPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  registerRoute,
  verifyEmailRoute,
  workspaceResourcesRoute,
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
