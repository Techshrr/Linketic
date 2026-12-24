import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  Field,
  TextInput,
  ThemeToggle,
} from "@linketic/ui";
import {
  fetchLegalPolicies,
  formatApiError,
  loginAccount,
  readPendingHandoffTicket,
  savePendingHandoffTicket,
  type LoginResult,
  type PolicyItem,
} from "../lib/api";
import {
  cancelAccountClosure,
  exchangeGithubCode,
  finishSocialSignup,
  forgotPassword,
  resetPassword,
  startSocialAuth,
  submitGoogleCredential,
  verifyMfaLogin,
} from "../lib/apiM2";
import { useAuth } from "../lib/auth";

export function AuthLayout({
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

export function LoginPage() {
  const search = useSearch({ from: "/login" }) as { handoff?: string };
  const navigate = useNavigate();
  const { refreshAuth } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 处理 LoginResult.next 多分支状态机
  const [nextState, setNextState] = useState<LoginResult["next"] | null>(null);
  const [challenge, setChallenge] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [supplyEmail, setSupplyEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);

  // 社交登录本地测试适配面板状态（明确标识非真实 OAuth 授权）
  const [socialBusy, setSocialBusy] = useState<"google" | "github" | null>(null);
  const [googleTx, setGoogleTx] = useState<string | null>(null);
  const [googleFixtureToken, setGoogleFixtureToken] = useState("fixture-google:sub-demo:new-user@linketic.test");
  const [googleUnavailable, setGoogleUnavailable] = useState(false);

  useEffect(() => {
    if (search.handoff?.trim()) {
      savePendingHandoffTicket(search.handoff.trim());
    }
  }, [search.handoff]);

  useEffect(() => {
    if (nextState !== "consent" && nextState !== "supply_email") return;
    let cancelled = false;
    void fetchLegalPolicies()
      .then((list) => {
        if (!cancelled) setPolicies(list);
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [nextState]);

  const completeAndRedirect = async () => {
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
  };

  const handleLoginResult = async (result: LoginResult) => {
    if (result.next === "complete") {
      await completeAndRedirect();
      return;
    }
    setNextState(result.next);
    setChallenge(result.challenge ?? "");
    if (result.next === "verify_email") {
      setError("您的电子邮箱尚未完成验证，请先验证邮箱后再登录。");
    } else if (result.next === "link_required") {
      setNotice("检测到已有同邮箱账号。为保护账号安全，系统不会自动合并；请先登录原账号，再前往「安全与登录」主动绑定。");
    } else if (result.next === "pending") {
      setNotice("账号正在等待审核或处理，请稍后重试。");
    }
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!email.trim() || !password) {
      setError("请输入电子邮箱和登录密码。");
      return;
    }
    setSubmitting(true);
    try {
      const result = await loginAccount({ email: email.trim(), password });
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartGoogle = async () => {
    setError(null);
    setGoogleUnavailable(false);
    setSocialBusy("google");
    try {
      const started = await startSocialAuth("google", "login", "/");
      setGoogleTx(started.transaction);
      setNotice("已创建 Google 登录事务。当前环境未加载外部 GIS 脚本，可使用下方本地测试适配器演练完整状态机。");
    } catch (err) {
      setGoogleUnavailable(true);
      setError(formatApiError(err));
    } finally {
      setSocialBusy(null);
    }
  };

  const handleGoogleFixtureSubmit = async () => {
    if (!googleTx) return;
    setError(null);
    setSubmitting(true);
    try {
      const result = await submitGoogleCredential(googleTx, googleFixtureToken.trim(), "button");
      setGoogleTx(null);
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartGithub = async () => {
    setError(null);
    setSocialBusy("github");
    try {
      const started = await startSocialAuth("github", "login", "/");
      if (started.authorization_url) {
        window.location.assign(started.authorization_url);
        return;
      }
      setNotice("已创建 GitHub 登录事务，但当前环境未配置外部 OAuth 跳转地址。");
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSocialBusy(null);
    }
  };

  const handleVerifyMfa = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result = await verifyMfaLogin(challenge, mfaCode.trim());
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleFinishSocial = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const terms = policies.find((p) => p.document === "terms");
    const privacy = policies.find((p) => p.document === "privacy");
    if (!agreeTerms || !terms || !privacy) {
      setError("请阅读并同意生效中的服务条款与隐私告知后再继续创建账号。");
      return;
    }
    if (nextState === "supply_email" && !supplyEmail.trim()) {
      setError("请填写可验证的电子邮箱。");
      return;
    }
    setSubmitting(true);
    try {
      const result = await finishSocialSignup({
        challenge,
        terms_id: terms.id,
        privacy_id: privacy.id,
        marketing,
        ...(nextState === "supply_email" ? { email: supplyEmail.trim() } : {}),
      });
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelClosure = async () => {
    setError(null);
    setSubmitting(true);
    try {
      const result = await cancelAccountClosure(challenge);
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const resetNextState = () => {
    setNextState(null);
    setChallenge("");
    setMfaCode("");
    setError(null);
    setNotice(null);
  };

  const hasPendingHandoff = Boolean(search.handoff || readPendingHandoffTicket());

  // 二步状态子视图
  if (nextState === "mfa") {
    return (
      <AuthLayout title="两步验证" subtitle="请输入验证器应用中的 6 位动态口令，或一个未使用的单次恢复码。">
        <form className="space-y-4" onSubmit={handleVerifyMfa} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="动态口令或恢复码" required autocomplete="one-time-code">
            {(props) => (
              <TextInput
                {...props}
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
                placeholder="例如：123456 或恢复码"
              />
            )}
          </Field>
          <Button type="submit" variant="primary" fullWidth pending={submitting} loadingLabel="验证中…">
            完成登录
          </Button>
          <Button variant="ghost" fullWidth onClick={resetNextState}>
            返回更换登录方式
          </Button>
        </form>
      </AuthLayout>
    );
  }

  if (nextState === "consent" || nextState === "supply_email") {
    return (
      <AuthLayout
        title={nextState === "supply_email" ? "补充并验证邮箱" : "确认服务条款"}
        subtitle="首次使用第三方身份登录，需要确认平台条款并创建账号与唯一个人空间。"
      >
        <form className="space-y-4" onSubmit={handleFinishSocial} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {nextState === "supply_email" ? (
            <Field label="电子邮箱" required autocomplete="email" help="用于接收验证邮件与安全通知">
              {(props) => (
                <TextInput
                  {...props}
                  type="email"
                  value={supplyEmail}
                  onChange={(e) => setSupplyEmail(e.target.value)}
                  placeholder="name@example.com"
                />
              )}
            </Field>
          ) : null}
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[var(--fg)]">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 accent-[var(--brand)]"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
            />
            <span>我已阅读并同意服务条款与隐私告知。</span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[var(--muted)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--brand)]"
              checked={marketing}
              onChange={(e) => setMarketing(e.target.checked)}
            />
            <span>订阅产品更新通知（默认关闭）。</span>
          </label>
          <Button type="submit" variant="primary" fullWidth pending={submitting} loadingLabel="创建中…">
            创建账号并继续
          </Button>
          <Button variant="ghost" fullWidth onClick={resetNextState}>
            取消（不创建账号）
          </Button>
        </form>
      </AuthLayout>
    );
  }

  if (nextState === "closure_challenge") {
    return (
      <AuthLayout title="账号处于注销冷静期" subtitle="您可以撤销本次注销申请并恢复正常登录，或放弃登录保持注销流程。">
        <div className="space-y-4">
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Alert tone="warn" title="撤销注销后账号将立即恢复正常">
            原有资产、会话安全设置与空间成员关系将保留。
          </Alert>
          <Button
            variant="primary"
            fullWidth
            pending={submitting}
            loadingLabel="正在恢复…"
            onClick={() => void handleCancelClosure()}
          >
            撤销注销并恢复登录
          </Button>
          <Button variant="secondary" fullWidth onClick={resetNextState}>
            暂不撤销
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title="登录 Linketic"
      subtitle="使用邮箱密码或已绑定身份登录控制台。退出后不会自动弹回第三方登录。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/forgot-password" className="text-[var(--muted)] hover:text-[var(--fg)]">
            忘记密码？
          </Link>
          <Link to="/register" className="font-medium text-[var(--brand)]">
            注册新账号
          </Link>
        </div>
      }
    >
      <div className="space-y-4">
        {hasPendingHandoff ? (
          <Alert tone="info" title="已接收来自官网的待确认草稿">
            登录后将自动打开新建抽屉并预填草稿，确认后才会提交安全审核。
          </Alert>
        ) : null}

        {notice ? <Alert tone="info">{notice}</Alert> : null}

        {googleUnavailable ? (
          <Alert tone="warn">Google 登录暂时不可用，请使用其他方式。</Alert>
        ) : null}

        {error ? (
          <Alert tone="danger" title="登录提示">
            <div className="space-y-1.5">
              <p>{error}</p>
              {nextState === "verify_email" ? (
                <Link to="/verify-email" className="inline-block font-medium text-[var(--brand)]">
                  前往重新发送验证邮件
                </Link>
              ) : null}
            </div>
          </Alert>
        ) : null}

        <form className="space-y-4" onSubmit={onSubmit} noValidate>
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

          <Field label="登录密码" required autocomplete="current-password" help="支持粘贴与密码管理器自动填充">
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

          <Button type="submit" variant="primary" fullWidth pending={submitting} loadingLabel="登录中…">
            登录控制台
          </Button>
        </form>

        <div className="border-t border-[var(--line)] pt-4 space-y-2.5">
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="secondary"
              pending={socialBusy === "google"}
              onClick={() => void handleStartGoogle()}
            >
              Google 登录
            </Button>
            <Button
              variant="secondary"
              pending={socialBusy === "github"}
              onClick={() => void handleStartGithub()}
            >
              GitHub 登录
            </Button>
          </div>

          {googleTx ? (
            <div className="space-y-2 rounded-[var(--radius-control)] border border-dashed border-[var(--warn)] bg-[var(--warn-soft)] p-3">
              <p className="text-xs font-medium text-[var(--warn)]">
                本地测试身份适配器（非真实 Google 授权）
              </p>
              <TextInput
                aria-label="测试凭据标识"
                value={googleFixtureToken}
                onChange={(e) => setGoogleFixtureToken(e.target.value)}
              />
              <Button size="sm" variant="primary" fullWidth pending={submitting} onClick={() => void handleGoogleFixtureSubmit()}>
                提交本地测试凭据
              </Button>
            </div>
          ) : (
            <p className="text-center text-[11px] text-[var(--muted)]">
              开发环境启用本地测试身份适配器，非真实 Google / GitHub 授权。
            </p>
          )}
        </div>
      </div>
    </AuthLayout>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim()) {
      setError("请输入电子邮箱。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await forgotPassword(email.trim());
      setSubmitted(true);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <AuthLayout
      title="找回密码"
      subtitle="输入注册时使用的电子邮箱。出于安全考虑，系统对所有请求返回一致的中性说明。"
      footer={
        <Link to="/login" className="font-medium text-[var(--brand)]">
          返回登录
        </Link>
      }
    >
      {submitted ? (
        <Alert tone="ok" title="已受理请求">
          如果该邮箱可用于找回账号，我们会发送下一步说明。请在 20 分钟内查收邮件（本地开发环境见 Mailpit）。
        </Alert>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="电子邮箱" required autocomplete="email">
            {(props) => (
              <TextInput
                {...props}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
              />
            )}
          </Field>
          <Button type="submit" variant="primary" fullWidth pending={pending} loadingLabel="提交中…">
            发送重置说明
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function ResetPasswordPage() {
  const search = useSearch({ from: "/reset-password" }) as { token?: string };
  const token = search.token?.trim() ?? "";
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) {
      setError("缺少有效的重置令牌，请从重置邮件中的完整链接进入。");
      return;
    }
    const len = [...password].length;
    if (len < 15 || len > 128) {
      setError("新密码长度需为 15–128 个 Unicode 字符。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await resetPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <AuthLayout
      title="重置登录密码"
      subtitle="本页加载时不会消费重置令牌。重置成功后所有旧设备会话将立即失效，MFA 设置保持不变。"
      footer={
        <Link to="/login" className="font-medium text-[var(--brand)]">
          前往登录
        </Link>
      }
    >
      {done ? (
        <div className="space-y-4">
          <Alert tone="ok" title="密码已重置">
            旧设备会话与旧重置令牌均已撤销，请使用新密码重新登录（如已开通 MFA，登录时仍需动态口令）。
          </Alert>
          <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md w-full no-underline">
            立即重新登录
          </Link>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {!token ? (
            <Alert tone="warn">未检测到重置令牌参数，请重新发起找回密码请求。</Alert>
          ) : null}
          <Field label="设置新密码" required autocomplete="new-password" help="15–128 个 Unicode 字符">
            {(props) => (
              <div className="flex gap-2">
                <TextInput
                  {...props}
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入 15 位以上新密码"
                />
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? "隐藏" : "显示"}
                </Button>
              </div>
            )}
          </Field>
          <Button type="submit" variant="primary" fullWidth pending={pending} disabled={!token} loadingLabel="提交中…">
            确认重置密码
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function GithubCallbackPage() {
  const navigate = useNavigate();
  const { refreshAuth } = useAuth();
  const calledRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("正在校验 GitHub 回调状态…");
  const [nextStep, setNextStep] = useState<LoginResult["next"] | null>(null);
  const [challenge, setChallenge] = useState("");
  const [email, setEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (calledRef.current) return;
    calledRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = params.get("code") ?? "";
    const state = params.get("state") ?? "";

    // 立即清除地址栏敏感回调参数，防止泄露至历史记录或 Referer
    window.history.replaceState({}, document.title, window.location.pathname);

    if (!code || !state) {
      setError("回调参数缺失或已取消授权，请返回登录页重试。");
      return;
    }

    void (async () => {
      try {
        const result = await exchangeGithubCode(code, state);
        if (result.next === "complete") {
          setStatus("授权成功，正在进入工作空间…");
          const authState = await refreshAuth();
          const slug = authState.workspaces[0]?.slug;
          await navigate(
            slug
              ? { to: "/w/$slug/resources", params: { slug } }
              : { to: "/" },
          );
          return;
        }
        setNextStep(result.next);
        setChallenge(result.challenge ?? "");
        if (result.next === "consent" || result.next === "supply_email") {
          const list = await fetchLegalPolicies().catch(() => []);
          setPolicies(list);
        }
      } catch (err) {
        setError(formatApiError(err));
      }
    })();
  }, [navigate, refreshAuth]);

  const handleFinishInline = async (event: FormEvent) => {
    event.preventDefault();
    const terms = policies.find((p) => p.document === "terms");
    const privacy = policies.find((p) => p.document === "privacy");
    if (!agreeTerms || !terms || !privacy) {
      setError("请勾选同意生效中的服务条款与隐私告知。");
      return;
    }
    if (nextStep === "supply_email" && !email.trim()) {
      setError("请输入可验证的电子邮箱。");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await finishSocialSignup({
        challenge,
        terms_id: terms.id,
        privacy_id: privacy.id,
        marketing: false,
        ...(nextStep === "supply_email" ? { email: email.trim() } : {}),
      });
      if (res.next === "complete") {
        const authState = await refreshAuth();
        const slug = authState.workspaces[0]?.slug;
        await navigate(slug ? { to: "/w/$slug/resources", params: { slug } } : { to: "/" });
        return;
      }
      setNextStep(res.next);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (nextStep === "consent" || nextStep === "supply_email") {
    return (
      <AuthLayout
        title={nextStep === "supply_email" ? "补充邮箱完成授权" : "确认服务条款"}
        subtitle="GitHub 回调已验证。完成以下确认后即可创建账号与个人空间。"
      >
        <form className="space-y-4" onSubmit={handleFinishInline}>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {nextStep === "supply_email" ? (
            <Field label="电子邮箱" required autocomplete="email">
              {(props) => (
                <TextInput
                  {...props}
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                />
              )}
            </Field>
          ) : null}
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[var(--fg)]">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 accent-[var(--brand)]"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
            />
            <span>我已阅读并同意服务条款与隐私告知。</span>
          </label>
          <Button type="submit" variant="primary" fullWidth pending={submitting}>
            创建账号并继续
          </Button>
          <Link to="/login" className="lk-btn lk-btn-ghost lk-btn-sm w-full no-underline">
            取消并返回登录
          </Link>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="GitHub 登录回调" subtitle="受控回调页：已清除地址栏参数，禁止加载第三方资源。">
      <div className="space-y-4">
        {nextStep === "link_required" ? (
          <Alert tone="warn" title="需要手动绑定">
            检测到同邮箱账号，系统不会自动合并。请先登录原账号，再在「安全与登录」中主动绑定 GitHub。
          </Alert>
        ) : null}
        {error ? (
          <>
            <Alert tone="danger">{error}</Alert>
            <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md w-full no-underline">
              返回登录页
            </Link>
          </>
        ) : !nextStep ? (
          <Alert tone="info">{status}</Alert>
        ) : (
          <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md w-full no-underline">
            返回登录页继续
          </Link>
        )}
      </div>
    </AuthLayout>
  );
}
