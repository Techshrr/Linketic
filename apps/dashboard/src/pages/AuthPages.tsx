import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  CaptchaWidget,
  Field,
  PasswordInput,
  PasswordStrengthMeter,
  TextInput,
  ThemeToggle,
  evaluatePasswordStrength,
  type CaptchaSubmission,
} from "@linketic/ui";

/** 无损重触发水平抖动动画（不改变 React key，确保输入框焦点绝不丢失） */
export function triggerShake(el: HTMLElement | null) {
  if (!el) return;
  el.classList.remove("lk-shake");
  void el.offsetWidth;
  el.classList.add("lk-shake");
}
import {
  ensureCsrf,
  fetchLegalPolicies,
  formatApiError,
  loginAccount,
  readPendingHandoffTicket,
  savePendingHandoffTicket,
  type LoginResult,
  type PolicyItem,
} from "../lib/api";
import { safeNextPath } from "../lib/redirect";
import { getWebOrigin, isLocalHostname } from "../lib/meta";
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
import { loadGoogleGisScript } from "../lib/googleGis";

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3h3.86c2.26-2.08 3.56-5.15 3.56-8.87z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.63H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.37l3.98-3.09z" />
      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.63l3.98 3.09c.95-2.85 3.6-4.97 6.73-4.97z" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="shrink-0">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-2c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.35.78 1.05.78 2.12v3.14c0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
    </svg>
  );
}

function readIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function useIsDarkTheme(): boolean {
  const [isDark, setIsDark] = useState<boolean>(readIsDarkTheme);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setIsDark(readIsDarkTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener("lk-theme-change", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("lk-theme-change", sync);
    };
  }, []);

  return isDark;
}

export interface SocialAuthSectionProps {
  mode: "login" | "register";
  returnPath?: string;
  disabled?: boolean;
  onResult: (result: LoginResult) => Promise<void> | void;
  onError: (message: string | null) => void;
  onNotice?: (message: string | null) => void;
}

/**
 * 统一 Google / GitHub 社交登录与注册组件：
 * - 登录页与注册页完全复用同一视觉与逻辑；
 * - Google GIS 按钮按容器真实像素宽度渲染，与 GitHub 按钮严格等宽（240–400px）、等高（40px）、主题同步。
 */
export function SocialAuthSection({
  mode,
  returnPath = "/",
  disabled = false,
  onResult,
  onError,
  onNotice,
}: SocialAuthSectionProps) {
  const { meta } = useAuth();
  const isDark = useIsDarkTheme();
  const isLocalDev = isLocalHostname();
  const allowGoogle =
    typeof meta?.google_enabled === "boolean"
      ? meta.google_enabled
      : isLocalDev && (meta?.auth_mode === "local_fixture" || Boolean(meta?.google_client_id));
  const allowGithub =
    typeof meta?.github_enabled === "boolean"
      ? meta.github_enabled
      : isLocalDev && meta?.auth_mode === "local_fixture";
  const showSocialSection = allowGoogle || allowGithub;
  const isLiveGoogle = allowGoogle && meta?.auth_mode === "live" && Boolean(meta?.google_client_id);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const liveGoogleTxRef = useRef<{ transaction: string; nonce: string } | null>(null);
  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  onResultRef.current = onResult;
  onErrorRef.current = onError;

  const [containerWidth, setContainerWidth] = useState<number>(412);
  const [gisReady, setGisReady] = useState(false);
  const [gisFailed, setGisFailed] = useState(false);
  const [gisTxEpoch, setGisTxEpoch] = useState(0);
  const [socialBusy, setSocialBusy] = useState<"google" | "github" | null>(null);
  const [submittingGoogle, setSubmittingGoogle] = useState(false);
  const [googleTx, setGoogleTx] = useState<string | null>(null);
  const [googleFixtureToken, setGoogleFixtureToken] = useState("fixture-google:sub-demo:new-user@linketic.test");
  const [googleUnavailable, setGoogleUnavailable] = useState(false);

  const bothEnabled = allowGoogle && allowGithub;
  const isTwoCol = bothEnabled && containerWidth >= 390;
  const itemWidth = isTwoCol
    ? Math.min(400, Math.max(180, Math.floor((containerWidth - 12) / 2)))
    : Math.min(400, Math.max(240, containerWidth));

  // 实时监听外层容器宽度，桌面双开时单行两列等宽对齐，窄屏或单开自动回退单列
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const raw = Math.floor(el.clientWidth || 412);
      setContainerWidth((prev) => (Math.abs(prev - raw) >= 2 ? raw : prev));
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [showSocialSection]);

  // 1) 初始化 Google GIS 脚本与服务端事务（不因主题或尺寸改变重复建事务）
  useEffect(() => {
    if (!isLiveGoogle || !meta?.google_client_id || disabled) {
      setGisReady(false);
      return;
    }
    let cancelled = false;
    setGisFailed(false);
    setGisReady(false);

    const initGis = async () => {
      try {
        await loadGoogleGisScript();
        if (cancelled || !window.google?.accounts?.id) return;
        const started = await startSocialAuth("google", "login", returnPath || "/");
        if (cancelled) return;
        liveGoogleTxRef.current = { transaction: started.transaction, nonce: started.nonce ?? "" };
        window.google.accounts.id.initialize({
          client_id: meta.google_client_id as string,
          nonce: started.nonce,
          auto_select: false,
          cancel_on_tap_outside: true,
          callback: (resp) => {
            if (!resp.credential) return;
            const activeTx = liveGoogleTxRef.current;
            if (!activeTx?.transaction) {
              setGisTxEpoch((e) => e + 1);
              onErrorRef.current("Google 登录事务已失效，已为您重新准备，请再试一次。");
              return;
            }
            const entry = resp.select_by && resp.select_by.includes("btn") ? "button" : "onetap";
            void (async () => {
              onErrorRef.current(null);
              setSubmittingGoogle(true);
              try {
                const result = await submitGoogleCredential(activeTx.transaction, resp.credential as string, entry);
                liveGoogleTxRef.current = null;
                await onResultRef.current(result);
              } catch (err) {
                liveGoogleTxRef.current = null;
                setGisTxEpoch((e) => e + 1);
                onErrorRef.current(formatApiError(err));
              } finally {
                setSubmittingGoogle(false);
              }
            })();
          },
        });
        setGisReady(true);
        if (mode === "login" && meta.enable_google_onetap) {
          window.google.accounts.id.prompt();
        }
      } catch {
        if (!cancelled) setGisFailed(true);
      }
    };

    void initGis();
    return () => {
      cancelled = true;
    };
  }, [isLiveGoogle, meta?.google_client_id, meta?.enable_google_onetap, disabled, mode, returnPath, gisTxEpoch]);

  // 2) 按最新容器宽度与明暗主题渲染 Google 官方按钮
  useEffect(() => {
    if (!gisReady || !isLiveGoogle || gisFailed || !googleBtnRef.current || !window.google?.accounts?.id) {
      return;
    }
    googleBtnRef.current.innerHTML = "";
    window.google.accounts.id.renderButton(googleBtnRef.current, {
      type: "standard",
      theme: isDark ? "filled_black" : "outline",
      size: "large",
      shape: "rectangular",
      logo_alignment: "center",
      text: mode === "register" ? "signup_with" : "signin_with",
      locale: "zh_CN",
      width: itemWidth,
    });
  }, [gisReady, isLiveGoogle, gisFailed, itemWidth, isDark, mode]);

  if (!showSocialSection) return null;

  const handleStartGoogle = async () => {
    onError(null);
    setGoogleUnavailable(false);
    setSocialBusy("google");
    try {
      const started = await startSocialAuth("google", "login", returnPath || "/");
      setGoogleTx(started.transaction);
      onNotice?.(
        isLocalDev
          ? "已创建 Google 登录事务。当前环境未加载外部 GIS 脚本，可使用下方本地测试适配器演练完整状态机。"
          : "Google 登录组件尚未就绪，请稍后重试或使用邮箱密码登录。",
      );
    } catch (err) {
      setGoogleUnavailable(true);
      onError(formatApiError(err));
    } finally {
      setSocialBusy(null);
    }
  };

  const handleGoogleFixtureSubmit = async () => {
    if (!googleTx) return;
    onError(null);
    setSubmittingGoogle(true);
    try {
      const result = await submitGoogleCredential(googleTx, googleFixtureToken.trim(), "button");
      setGoogleTx(null);
      await onResult(result);
    } catch (err) {
      onError(formatApiError(err));
    } finally {
      setSubmittingGoogle(false);
    }
  };

  const handleStartGithub = async () => {
    onError(null);
    setSocialBusy("github");
    try {
      const started = await startSocialAuth("github", "login", returnPath || "/");
      if (started.authorization_url) {
        window.location.assign(started.authorization_url);
        return;
      }
      onNotice?.("已创建 GitHub 登录事务，但当前环境未配置外部 OAuth 跳转地址。");
    } catch (err) {
      onError(formatApiError(err));
    } finally {
      setSocialBusy(null);
    }
  };

  const actionVerb = mode === "register" ? "注册" : "登录";
  const btnSpacingClass = isTwoCol ? "px-3 text-[13px]" : "px-4 text-sm";
  const socialBtnBaseClass = isDark
    ? `inline-flex h-[40px] min-h-[40px] w-full items-center justify-center gap-2 rounded-[4px] border border-[rgba(148,163,184,0.28)] bg-[#131314] ${btnSpacingClass} font-medium text-[#f3f7ff] transition-[background-color,border-color,transform] duration-150 hover:border-[rgba(148,163,184,0.48)] hover:bg-[#1e2024] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50`
    : `inline-flex h-[40px] min-h-[40px] w-full items-center justify-center gap-2 rounded-[4px] border border-[#dadce0] bg-white ${btnSpacingClass} font-medium text-[#1f1f1f] transition-[background-color,border-color,transform] duration-150 hover:border-[#c6cbd0] hover:bg-[#f8f9fa] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50`;

  return (
    <div ref={containerRef} className="w-full">
      <div className="my-5 flex items-center gap-3 text-xs text-[var(--muted)]" role="separator">
        <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
        <span className="shrink-0">或使用第三方账号</span>
        <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
      </div>

      {googleUnavailable ? (
        <div className="mb-3">
          <Alert tone="warn">Google 登录暂时不可用，请使用其他方式。</Alert>
        </div>
      ) : null}

      <div
        className={
          isTwoCol
            ? "grid w-full grid-cols-2 gap-3"
            : "mx-auto grid w-full max-w-[400px] grid-cols-1 gap-3"
        }
      >
        {allowGoogle ? (
          isLiveGoogle && !gisFailed ? (
            <div
              ref={googleBtnRef}
              className="flex min-h-[40px] w-full min-w-0 items-center justify-center overflow-hidden rounded-[4px]"
              aria-busy={!gisReady || submittingGoogle}
            />
          ) : (
            <button
              type="button"
              disabled={disabled || socialBusy !== null || submittingGoogle}
              onClick={() => void handleStartGoogle()}
              className={socialBtnBaseClass}
              aria-label={`使用 Google 账号${actionVerb}`}
            >
              <GoogleIcon />
              <span className="whitespace-nowrap">
                {socialBusy === "google"
                  ? "连接中…"
                  : isTwoCol
                    ? `使用 Google ${actionVerb}`
                    : `使用 Google 账号${actionVerb}`}
              </span>
            </button>
          )
        ) : null}

        {allowGithub ? (
          <button
            type="button"
            disabled={disabled || socialBusy !== null || submittingGoogle}
            onClick={() => void handleStartGithub()}
            className={socialBtnBaseClass}
            aria-label={`使用 GitHub 账号${actionVerb}`}
          >
            <GitHubIcon />
            <span className="whitespace-nowrap">
              {socialBusy === "github"
                ? "跳转中…"
                : isTwoCol
                  ? `使用 GitHub ${actionVerb}`
                  : `使用 GitHub 账号${actionVerb}`}
            </span>
          </button>
        ) : null}
      </div>

      {gisFailed ? (
        <p className="mt-2.5 text-center text-xs text-[var(--warn)]">
          Google 登录组件加载失败，不影响邮箱密码{actionVerb}。
        </p>
      ) : null}

      {googleTx && isLocalDev ? (
        <div className="mt-3 space-y-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-3">
          <p className="text-xs font-medium text-[var(--fg)]">
            本地测试模式：身份适配器（非真实 Google 授权）
          </p>
          <TextInput
            aria-label="测试凭据标识"
            value={googleFixtureToken}
            onChange={(e) => setGoogleFixtureToken(e.target.value)}
          />
          <Button size="sm" variant="primary" fullWidth pending={submittingGoogle} onClick={() => void handleGoogleFixtureSubmit()}>
            提交本地测试凭据
          </Button>
        </div>
      ) : !isLiveGoogle && isLocalDev ? (
        <p className="mt-2.5 text-center text-xs text-[var(--muted)]">
          本地测试模式：使用模拟身份适配器，非真实第三方授权。
        </p>
      ) : null}
    </div>
  );
}

/**
 * 复用多分支认证后续状态机视图（MFA / 首次社交条款确认 / 补充邮箱 / 注销冷静期），
 * 供登录页与注册页共享。
 */
export function AuthNextStepView({
  nextState,
  challenge,
  error,
  submitting,
  onSubmitMfa,
  onSubmitSocialConsent,
  onCancelClosure,
  onReset,
}: {
  nextState: "mfa" | "consent" | "supply_email" | "closure_challenge";
  challenge: string;
  error: string | null;
  submitting: boolean;
  onSubmitMfa: (code: string) => Promise<void>;
  onSubmitSocialConsent: (input: {
    termsId: string;
    privacyId: string;
    marketing: boolean;
    email?: string;
  }) => Promise<void>;
  onCancelClosure: () => Promise<void>;
  onReset: () => void;
}) {
  const [mfaCode, setMfaCode] = useState("");
  const [supplyEmail, setSupplyEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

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
  }, [nextState, challenge]);

  if (nextState === "mfa") {
    return (
      <AuthLayout title="两步验证" subtitle="请输入验证器应用中的 6 位动态口令，或一个未使用的单次恢复码。">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmitMfa(mfaCode.trim());
          }}
          noValidate
        >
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
          <Button variant="ghost" fullWidth onClick={onReset}>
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
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setLocalError(null);
            const terms = policies.find((p) => p.document === "terms");
            const privacy = policies.find((p) => p.document === "privacy");
            if (!agreeTerms || !terms || !privacy) {
              setLocalError("请阅读并同意生效中的服务条款与隐私告知后再继续创建账号。");
              return;
            }
            if (nextState === "supply_email" && !supplyEmail.trim()) {
              setLocalError("请填写可验证的电子邮箱。");
              return;
            }
            void onSubmitSocialConsent({
              termsId: terms.id,
              privacyId: privacy.id,
              marketing,
              ...(nextState === "supply_email" ? { email: supplyEmail.trim() } : {}),
            });
          }}
          noValidate
        >
          {localError || error ? <Alert tone="danger">{localError || error}</Alert> : null}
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
          <label className="flex cursor-pointer items-start gap-2.5 text-sm leading-snug text-[var(--fg)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
            />
            <span>我已阅读并同意服务条款与隐私告知。</span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 text-xs leading-snug text-[var(--muted)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
              checked={marketing}
              onChange={(e) => setMarketing(e.target.checked)}
            />
            <span>订阅产品更新通知（默认关闭）。</span>
          </label>
          <Button type="submit" variant="primary" fullWidth pending={submitting} loadingLabel="创建中…">
            创建账号并继续
          </Button>
          <Button variant="ghost" fullWidth onClick={onReset}>
            取消（不创建账号）
          </Button>
        </form>
      </AuthLayout>
    );
  }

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
          onClick={() => void onCancelClosure()}
        >
          撤销注销并恢复登录
        </Button>
        <Button variant="secondary" fullWidth onClick={onReset}>
          暂不撤销
        </Button>
      </div>
    </AuthLayout>
  );
}

export function AuthLayout({
  title,
  subtitle,
  children,
  footer,
  navAction = "login",
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer?: ReactNode;
  navAction?: "login" | "register" | "none";
}) {
  const { meta } = useAuth();
  const webOrigin = getWebOrigin(meta);

  return (
    <div className="dash-auth-shell">
      <header className="dash-auth-header">
        <BrandMark href={webOrigin || "/login"} suffix="控制台" />
        <div className="flex items-center gap-2">
          {webOrigin ? (
            <a href={webOrigin} className="lk-btn lk-btn-ghost lk-btn-sm whitespace-nowrap no-underline">
              返回官网
            </a>
          ) : null}
          <ThemeToggle />
          {navAction === "register" ? (
            <Link to="/register" className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline">
              免费注册
            </Link>
          ) : navAction === "login" ? (
            <Link to="/login" className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline">
              去登录
            </Link>
          ) : null}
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
  const search = useSearch({ from: "/login" }) as { handoff?: string; next?: string };
  const navigate = useNavigate();
  const { user, loading, refreshAuth } = useAuth();

  const emailInputRef = useRef<HTMLDivElement | null>(null);
  const passwordInputRef = useRef<HTMLDivElement | null>(null);
  const captchaInputRef = useRef<HTMLInputElement | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captcha, setCaptcha] = useState<CaptchaSubmission | null>(null);
  const [captchaReady, setCaptchaReady] = useState(true);
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string; captcha?: string }>({});
  const [captchaShakeKey, setCaptchaShakeKey] = useState(0);

  const safeNext = safeNextPath(search.next);

  // 处理 LoginResult.next 多分支状态机
  const [nextState, setNextState] = useState<LoginResult["next"] | null>(null);
  const [challenge, setChallenge] = useState("");

  // 已登录用户访问 /login 自动回跳安全目标或控制台首页
  useEffect(() => {
    if (loading || !user || nextState) return;
    if (safeNext) {
      window.location.replace(safeNext);
      return;
    }
    void navigate({ to: "/", replace: true });
  }, [loading, user, safeNext, navigate, nextState]);

  useEffect(() => {
    if (search.handoff?.trim()) {
      savePendingHandoffTicket(search.handoff.trim());
    }
  }, [search.handoff]);

  const completeAndRedirect = async () => {
    const authState = await refreshAuth();
    if (safeNext) {
      window.location.replace(safeNext);
      return;
    }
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

  const isLoginFormComplete = Boolean(email.trim()) && Boolean(password) && captchaReady;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);

    const nextFieldErrors: { email?: string; password?: string; captcha?: string } = {};
    let firstInvalidEl: HTMLElement | null = null;

    if (!email.trim()) {
      nextFieldErrors.email = "请输入电子邮箱。";
      triggerShake(emailInputRef.current);
      firstInvalidEl = firstInvalidEl ?? (emailInputRef.current?.querySelector("input") ?? null);
    }
    if (!password) {
      nextFieldErrors.password = "请输入登录密码。";
      triggerShake(passwordInputRef.current);
      firstInvalidEl = firstInvalidEl ?? (passwordInputRef.current?.querySelector("input") ?? null);
    }
    if (!captchaReady) {
      nextFieldErrors.captcha = "请输入 4 位验证码。";
      setCaptchaShakeKey((k) => k + 1);
      firstInvalidEl = firstInvalidEl ?? captchaInputRef.current;
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      firstInvalidEl?.focus();
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const result = await loginAccount({
        email: email.trim(),
        password,
        ...(captcha ? { captcha } : {}),
      });
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
      setCaptchaRefreshKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyMfa = async (code: string) => {
    setError(null);
    setSubmitting(true);
    try {
      const result = await verifyMfaLogin(challenge, code);
      await handleLoginResult(result);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleFinishSocial = async (input: {
    termsId: string;
    privacyId: string;
    marketing: boolean;
    email?: string;
  }) => {
    setError(null);
    setSubmitting(true);
    try {
      const result = await finishSocialSignup({
        challenge,
        terms_id: input.termsId,
        privacy_id: input.privacyId,
        marketing: input.marketing,
        ...(input.email ? { email: input.email } : {}),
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
    setError(null);
    setNotice(null);
  };

  const hasPendingHandoff = Boolean(search.handoff || readPendingHandoffTicket());

  if (
    nextState === "mfa" ||
    nextState === "consent" ||
    nextState === "supply_email" ||
    nextState === "closure_challenge"
  ) {
    return (
      <AuthNextStepView
        nextState={nextState}
        challenge={challenge}
        error={error}
        submitting={submitting}
        onSubmitMfa={handleVerifyMfa}
        onSubmitSocialConsent={handleFinishSocial}
        onCancelClosure={handleCancelClosure}
        onReset={resetNextState}
      />
    );
  }

  return (
    <AuthLayout
      title="登录 Linketic"
      subtitle="使用邮箱密码或已绑定身份登录控制台。退出后不会自动弹回第三方登录。"
      navAction="register"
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
          <div ref={emailInputRef} className={fieldErrors.email ? "lk-field-invalid" : undefined}>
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
                    if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }}
                />
              )}
            </Field>
          </div>

          <div ref={passwordInputRef} className={fieldErrors.password ? "lk-field-invalid" : undefined}>
            <Field label="登录密码" required autocomplete="current-password" help="支持粘贴与密码管理器自动填充" error={fieldErrors.password}>
              {(props) => (
                <PasswordInput
                  {...props}
                  placeholder="请输入密码"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }}
                />
              )}
            </Field>
          </div>

          <CaptchaWidget
            scene="login"
            configEndpoint="/api/v1/auth/captcha/config"
            challengeEndpoint="/api/v1/auth/captcha/challenge"
            getHeaders={async () => ({ "X-CSRF-Token": await ensureCsrf() })}
            refreshKey={captchaRefreshKey}
            disabled={submitting}
            invalid={Boolean(fieldErrors.captcha)}
            error={fieldErrors.captcha}
            shakeKey={captchaShakeKey}
            inputRef={captchaInputRef}
            onChange={(sub, ready) => {
              setCaptcha(sub);
              setCaptchaReady(ready);
              if (ready && fieldErrors.captcha) {
                setFieldErrors((prev) => ({ ...prev, captcha: undefined }));
              }
            }}
          />

          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={submitting}
            loadingLabel="登录中…"
            data-incomplete={!isLoginFormComplete ? "true" : undefined}
            className={!isLoginFormComplete ? "lk-btn-incomplete" : undefined}
          >
            登录控制台
          </Button>
        </form>

        <SocialAuthSection
          mode="login"
          returnPath={safeNext ?? "/"}
          disabled={submitting}
          onResult={handleLoginResult}
          onError={setError}
          onNotice={setNotice}
        />
      </div>
    </AuthLayout>
  );
}

export function ForgotPasswordPage() {
  const emailRef = useRef<HTMLDivElement | null>(null);
  const captchaRef = useRef<HTMLInputElement | null>(null);
  const [email, setEmail] = useState("");
  const [captcha, setCaptcha] = useState<CaptchaSubmission | null>(null);
  const [captchaReady, setCaptchaReady] = useState(true);
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; captcha?: string }>({});
  const [captchaShakeKey, setCaptchaShakeKey] = useState(0);

  const isComplete = Boolean(email.trim()) && captchaReady;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const nextErrs: { email?: string; captcha?: string } = {};
    let firstInvalid: HTMLElement | null = null;
    if (!email.trim()) {
      nextErrs.email = "请输入电子邮箱。";
      triggerShake(emailRef.current);
      firstInvalid = firstInvalid ?? (emailRef.current?.querySelector("input") ?? null);
    }
    if (!captchaReady) {
      nextErrs.captcha = "请输入 4 位验证码。";
      setCaptchaShakeKey((k) => k + 1);
      firstInvalid = firstInvalid ?? captchaRef.current;
    }
    if (Object.keys(nextErrs).length > 0) {
      setFieldErrors(nextErrs);
      firstInvalid?.focus();
      return;
    }
    setFieldErrors({});
    setPending(true);
    try {
      await forgotPassword(email.trim(), captcha);
      setSubmitted(true);
    } catch (err) {
      setError(formatApiError(err));
      setCaptchaRefreshKey((k) => k + 1);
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
          {isLocalHostname()
            ? "如果该邮箱可用于找回账号，我们会发送下一步说明。请在 20 分钟内查收邮件（本地开发环境见 Mailpit）。"
            : "如果该邮箱可用于找回账号，我们会发送下一步说明。请在 20 分钟内查收邮件（若未收到请检查垃圾邮件箱或稍后重试）。"}
        </Alert>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <div ref={emailRef} className={fieldErrors.email ? "lk-field-invalid" : undefined}>
            <Field label="电子邮箱" required autocomplete="email" error={fieldErrors.email}>
              {(props) => (
                <TextInput
                  {...props}
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }}
                  placeholder="name@example.com"
                />
              )}
            </Field>
          </div>
          <CaptchaWidget
            scene="forgot_password"
            configEndpoint="/api/v1/auth/captcha/config"
            challengeEndpoint="/api/v1/auth/captcha/challenge"
            getHeaders={async () => ({ "X-CSRF-Token": await ensureCsrf() })}
            refreshKey={captchaRefreshKey}
            disabled={pending}
            invalid={Boolean(fieldErrors.captcha)}
            error={fieldErrors.captcha}
            shakeKey={captchaShakeKey}
            inputRef={captchaRef}
            onChange={(sub, ready) => {
              setCaptcha(sub);
              setCaptchaReady(ready);
              if (ready && fieldErrors.captcha) setFieldErrors((prev) => ({ ...prev, captcha: undefined }));
            }}
          />
          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={pending}
            loadingLabel="提交中…"
            data-incomplete={!isComplete ? "true" : undefined}
            className={!isComplete ? "lk-btn-incomplete" : undefined}
          >
            发送重置说明
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function ResetPasswordPage() {
  const search = useSearch({ from: "/reset-password" }) as { token?: string };
  const { meta } = useAuth();
  const minPwLen = Math.max(8, Math.min(32, meta?.min_password_length ?? 8));
  const [token] = useState(() => search.token?.trim() ?? "");
  const passwordRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirmPassword?: string }>({});

  useEffect(() => {
    if (token && window.location.search.includes("token=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, [token]);

  const pwEval = evaluatePasswordStrength(password, minPwLen);
  const isComplete = pwEval.valid && confirmPassword === password;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!token) {
      setError("缺少有效的重置令牌，请从重置邮件中的完整链接进入。");
      return;
    }
    const nextErrs: { password?: string; confirmPassword?: string } = {};
    let firstInvalid: HTMLElement | null = null;
    if (!pwEval.valid) {
      nextErrs.password = pwEval.reason || `密码需至少 ${minPwLen} 位且同时包含大小写字母、数字与特殊符号。`;
      triggerShake(passwordRef.current);
      firstInvalid = firstInvalid ?? (passwordRef.current?.querySelector("input") ?? null);
    }
    if (!confirmPassword) {
      nextErrs.confirmPassword = "请再次输入新密码进行确认。";
      triggerShake(confirmRef.current);
      firstInvalid = firstInvalid ?? (confirmRef.current?.querySelector("input") ?? null);
    } else if (confirmPassword !== password) {
      nextErrs.confirmPassword = "两次输入的密码不一致。";
      triggerShake(confirmRef.current);
      firstInvalid = firstInvalid ?? (confirmRef.current?.querySelector("input") ?? null);
    }
    if (Object.keys(nextErrs).length > 0) {
      setFieldErrors(nextErrs);
      firstInvalid?.focus();
      return;
    }
    setFieldErrors({});
    setPending(true);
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
          <Link to="/login" className="lk-btn lk-btn-primary w-full no-underline">
            立即重新登录
          </Link>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {!token ? (
            <Alert tone="warn">未检测到重置令牌参数，请重新发起找回密码请求。</Alert>
          ) : null}
          <div ref={passwordRef} className={fieldErrors.password ? "lk-field-invalid space-y-2" : "space-y-2"}>
            <Field label="设置新密码" required autocomplete="new-password" error={fieldErrors.password}>
              {(props) => (
                <PasswordInput
                  {...props}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }}
                  placeholder={`请输入 ${minPwLen} 位以上强密码`}
                />
              )}
            </Field>
            <PasswordStrengthMeter password={password} minLength={minPwLen} invalid={Boolean(fieldErrors.password)} />
          </div>
          <div ref={confirmRef} className={fieldErrors.confirmPassword ? "lk-field-invalid" : undefined}>
            <Field label="确认新密码" required autocomplete="new-password" error={fieldErrors.confirmPassword}>
              {(props) => (
                <PasswordInput
                  {...props}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (fieldErrors.confirmPassword) setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                  }}
                  placeholder="请再次输入新密码"
                />
              )}
            </Field>
          </div>
          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={pending}
            disabled={!token}
            loadingLabel="提交中…"
            data-incomplete={token && !isComplete ? "true" : undefined}
            className={token && !isComplete ? "lk-btn-incomplete" : undefined}
          >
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
          const safeReturn = safeNextPath((result as { return_path?: string }).return_path);
          if (safeReturn && safeReturn !== "/") {
            window.location.replace(safeReturn);
            return;
          }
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
          <label className="flex cursor-pointer items-start gap-2.5 text-sm leading-snug text-[var(--fg)]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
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
            <Link to="/login" className="lk-btn lk-btn-primary w-full no-underline">
              返回登录页
            </Link>
          </>
        ) : !nextStep ? (
          <Alert tone="info">{status}</Alert>
        ) : (
          <Link to="/login" className="lk-btn lk-btn-primary w-full no-underline">
            返回登录页继续
          </Link>
        )}
      </div>
    </AuthLayout>
  );
}
