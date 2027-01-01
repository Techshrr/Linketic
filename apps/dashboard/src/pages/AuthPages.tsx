import { useEffect, useRef, useState, type ComponentType, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  Alert,
  BrandMark,
  Button,
  CaptchaWidget,
  Field,
  PasswordInput,
  PasswordStrengthMeter,
  Skeleton,
  TextInput,
  evaluatePasswordStrength,
  type CaptchaProviderType,
  type CaptchaSubmission,
  type CaptchaWidgetProps,
} from "@linketic/ui";

export interface PrefetchedCaptchaConfig {
  provider: CaptchaProviderType;
  enabled: boolean;
  siteKey?: string;
  captchaId?: string;
  recaptchaMode?: "v2" | "v3";
}

type CaptchaWidgetCompatProps = CaptchaWidgetProps & {
  prefetchedConfig?: PrefetchedCaptchaConfig;
};

const CaptchaWidgetCompat = CaptchaWidget as ComponentType<CaptchaWidgetCompatProps>;

const VALID_CAPTCHA_PROVIDERS = new Set<CaptchaProviderType>([
  "none",
  "builtin",
  "turnstile",
  "recaptcha",
  "hcaptcha",
  "geetest",
]);

const CAPTCHA_CONFIG_CACHE_TTL_MS = 30_000;
const captchaConfigInflight = new Map<string, Promise<PrefetchedCaptchaConfig | undefined>>();
const captchaConfigCache = new Map<string, { value: PrefetchedCaptchaConfig; expiresAt: number }>();

export function clearAuthCaptchaConfigCache(scene?: "login" | "register" | "forgot_password"): void {
  if (scene) {
    captchaConfigCache.delete(scene);
    return;
  }
  captchaConfigCache.clear();
}

function parseCaptchaConfigPayload(raw: unknown, scene: string): PrefetchedCaptchaConfig {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const providerRaw = data.active_provider ?? data.provider;
  const provider: CaptchaProviderType =
    typeof providerRaw === "string" && VALID_CAPTCHA_PROVIDERS.has(providerRaw as CaptchaProviderType)
      ? (providerRaw as CaptchaProviderType)
      : "none";
  const scenesObj =
    data.scenes && typeof data.scenes === "object"
      ? (data.scenes as Record<string, unknown>)
      : null;
  let enabled: boolean;
  if (provider === "none") {
    enabled = false;
  } else if (scenesObj && typeof scenesObj[scene] === "boolean") {
    enabled = Boolean(scenesObj[scene]);
  } else if (typeof data[`enable_${scene}`] === "boolean") {
    enabled = Boolean(data[`enable_${scene}`]);
  } else if (typeof data.enabled === "boolean") {
    enabled = data.enabled;
  } else {
    enabled = true;
  }
  const siteKey =
    typeof data.site_key === "string"
      ? data.site_key
      : typeof data.siteKey === "string"
        ? data.siteKey
        : typeof data.public_key === "string"
          ? data.public_key
          : undefined;
  const captchaId =
    typeof data.captcha_id === "string"
      ? data.captcha_id
      : typeof data.captchaId === "string"
        ? data.captchaId
        : undefined;
  const modeRaw = data.recaptcha_mode ?? data.recaptchaMode;
  const recaptchaMode: "v2" | "v3" = modeRaw === "v3" ? "v3" : "v2";
  return { provider, enabled, siteKey, captchaId, recaptchaMode };
}

/** 按场景去重预拉取验证码配置，供认证页在等待会话/元信息期间并行拉取并避免二次请求 */
export function prefetchAuthCaptchaConfig(
  scene: "login" | "register" | "forgot_password",
): Promise<PrefetchedCaptchaConfig | undefined> {
  const cached = captchaConfigCache.get(scene);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.value);
  }
  if (cached) {
    captchaConfigCache.delete(scene);
  }
  const inflight = captchaConfigInflight.get(scene);
  if (inflight) return inflight;
  const url = `/api/v1/auth/captcha/config?scene=${encodeURIComponent(scene)}`;
  const task = fetch(url, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
  })
    .then(async (res) => {
      if (!res.ok) return undefined;
      const raw = (await res.json()) as unknown;
      const parsed = parseCaptchaConfigPayload(raw, scene);
      captchaConfigCache.set(scene, {
        value: parsed,
        expiresAt: Date.now() + CAPTCHA_CONFIG_CACHE_TTL_MS,
      });
      return parsed;
    })
    .catch(() => undefined)
    .finally(() => {
      captchaConfigInflight.delete(scene);
    });
  captchaConfigInflight.set(scene, task);
  return task;
}

/** 兼容透传 prefetchedConfig 的认证页安全校验组件（无可用配置且未开启时不占位） */
export function AuthCaptchaWidget(props: CaptchaWidgetCompatProps) {
  return <CaptchaWidgetCompat {...props} />;
}

/** 认证页 1:1 表单骨架屏（复用共享 <Skeleton> 流光原语，控件高度对齐 44px），消除冷启动闪跳 */
export function AuthFormSkeleton({
  variant,
}: {
  variant: "login" | "register" | "recovery" | "reset" | "verify";
}) {
  const field = (labelW = 64) => (
    <div className="space-y-1.5">
      <Skeleton width={labelW} height={14} radius={4} />
      <Skeleton width="100%" height={44} radius="var(--radius-control)" />
    </div>
  );

  if (variant === "register") {
    return (
      <div className="lk-auth-form-skeleton" role="status" aria-label="正在加载注册表单">
        <span className="sr-only">正在加载注册表单…</span>
        {field(64)}
        <div className="space-y-2">
          {field(64)}
          <Skeleton width="100%" height={8} radius={999} />
        </div>
        {field(64)}
        <div className="space-y-2.5 pt-1">
          <div className="flex items-center gap-2.5">
            <Skeleton width={16} height={16} radius={4} />
            <Skeleton width={192} height={14} radius={4} />
          </div>
          <div className="flex items-center gap-2.5">
            <Skeleton width={16} height={16} radius={4} />
            <Skeleton width={128} height={14} radius={4} />
          </div>
        </div>
        <Skeleton width="100%" height={44} radius="var(--radius-control)" />
      </div>
    );
  }

  if (variant === "reset") {
    return (
      <div className="lk-auth-form-skeleton" role="status" aria-label="正在加载重置密码表单">
        <span className="sr-only">正在加载重置密码表单…</span>
        <div className="space-y-2">
          {field(72)}
          <Skeleton width="100%" height={8} radius={999} />
        </div>
        {field(72)}
        <Skeleton width="100%" height={44} radius="var(--radius-control)" />
      </div>
    );
  }

  if (variant === "recovery") {
    return (
      <div className="lk-auth-form-skeleton" role="status" aria-label="正在加载表单">
        <span className="sr-only">正在加载表单…</span>
        {field(64)}
        <Skeleton width="100%" height={44} radius="var(--radius-control)" />
      </div>
    );
  }

  if (variant === "verify") {
    return (
      <div className="lk-auth-form-skeleton" role="status" aria-label="正在加载邮箱验证页">
        <span className="sr-only">正在加载邮箱验证页…</span>
        <div className="space-y-3">
          <Skeleton width="80%" height={16} radius={4} />
          <Skeleton width="100%" height={44} radius="var(--radius-control)" />
        </div>
        <div className="space-y-3 border-t border-[var(--line)] pt-4">
          <Skeleton width={144} height={16} radius={4} />
          {field(64)}
          <Skeleton width="100%" height={44} radius="var(--radius-control)" />
        </div>
      </div>
    );
  }

  return (
    <div className="lk-auth-form-skeleton" role="status" aria-label="正在加载登录表单">
      <span className="sr-only">正在加载登录表单…</span>
      {field(64)}
      {field(64)}
      <Skeleton width="100%" height={44} radius="var(--radius-control)" />
    </div>
  );
}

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
import { getWebLegalUrl, getWebOrigin, isLocalHostname, isValidEmail } from "../lib/meta";
import {
  readPlanIntentToken,
  resolvePostAuthDestination,
  savePlanIntentToken,
} from "../lib/planIntent";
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
import {
  cancelGoogleOneTap,
  initializeGoogleIdOnce,
  loadGoogleGisScript,
  setActiveGoogleCredentialHandler,
} from "../lib/googleGis";
import {
  canTriggerGoogleOneTap,
  getReusableOneTapTransaction,
  isOneTapSessionActive,
  isOneTapTransactionReusable,
  markOneTapTransactionConsumed,
  nextOneTapSessionGeneration,
  saveOneTapTransaction,
  type OneTapTransaction,
} from "../lib/googleOneTap";
import {
  classifyLegalFetchError,
  extractRequiredLegalDocs,
  hasLegalVersionChanged,
  toLegalVersionSnapshot,
  type LegalVersionSnapshot,
} from "../lib/legal";
import { SiteStatusBanners, SiteThemeControl } from "../components/DashboardShell";

let inflightOneTapStart: Promise<OneTapTransaction> | null = null;

/** 共享法律协议加载/失败/版本更新提示条（可供注册、社交补填与 GitHub 回调复用） */
export function LegalPolicyStatusNotice({
  loading,
  error,
  versionChanged = false,
  onRetry,
  errorTitle = "暂时无法加载注册协议",
  showLoadingBanner = true,
}: {
  loading: boolean;
  error: string | null;
  versionChanged?: boolean;
  onRetry: () => void;
  errorTitle?: string;
  showLoadingBanner?: boolean;
}) {
  return (
    <>
      {showLoadingBanner && loading ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--muted)]"
        >
          正在加载服务条款与隐私告知…
        </div>
      ) : null}
      {error ? (
        <div role="alert">
          <Alert tone="warn" title={errorTitle}>
            <span>{error}</span>
            <button
              type="button"
              className="ml-2 font-medium text-[var(--fg)] underline underline-offset-2"
              onClick={onRetry}
            >
              重新加载协议
            </button>
          </Alert>
        </div>
      ) : null}
      {versionChanged ? (
        <div role="status" aria-live="polite">
          <Alert tone="info" title="协议版本已更新">
            服务条款或隐私告知已更新为最新版本，请重新阅读并勾选确认后再继续。
          </Alert>
        </div>
      ) : null}
    </>
  );
}

/**
 * 控制台登录/注册页 Google One Tap 挂载 Hook：
 * - 单文档仅 initialize 一次、auto_select: false；
 * - 路由往返不重复初始化、不复用已消费或过期（>4 分钟）事务；
 * - 卸载及时 cancel() 并忽略旧回调；任何脚本/FedCM/网络异常静默降级。
 */
export function useGoogleOneTap({
  page,
  returnPath,
  inBlockingFlow,
  hasOneTapHash = false,
  userInteracted,
  submitting,
  onResult,
  onError,
}: {
  page: "login" | "register";
  returnPath: string;
  inBlockingFlow: boolean;
  hasOneTapHash?: boolean;
  userInteracted: boolean;
  submitting: boolean;
  onResult: (result: LoginResult) => Promise<void> | void;
  onError?: (message: string) => void;
}) {
  const { meta, loading, user } = useAuth();
  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  const userInteractedRef = useRef(userInteracted);
  const submittingRef = useRef(submitting);
  onResultRef.current = onResult;
  onErrorRef.current = onError;
  userInteractedRef.current = userInteracted;
  submittingRef.current = submitting;

  const eligible = canTriggerGoogleOneTap({
    page,
    meta,
    loading,
    authenticated: Boolean(user),
    inBlockingFlow,
    hasOneTapHash,
    pathname: typeof window !== "undefined" ? window.location.pathname : undefined,
    userInteracted,
    submitting,
  });

  useEffect(() => {
    if (!eligible || !meta?.google_client_id) {
      setActiveGoogleCredentialHandler(null);
      cancelGoogleOneTap();
      return;
    }

    const clientId = meta.google_client_id.trim();
    const generation = nextOneTapSessionGeneration();
    let cancelled = false;

    const isAlive = () =>
      !cancelled &&
      isOneTapSessionActive(generation) &&
      !userInteractedRef.current &&
      !submittingRef.current;

    void (async () => {
      try {
        let tx = getReusableOneTapTransaction(clientId);

        if (!tx) {
          if (!inflightOneTapStart) {
            inflightOneTapStart = startSocialAuth("google", "login", returnPath || "/")
              .then((started) => {
                const created: OneTapTransaction = {
                  transaction: started.transaction,
                  nonce: started.nonce,
                  createdAt: Date.now(),
                  consumed: false,
                  clientId,
                };
                saveOneTapTransaction(created);
                return created;
              })
              .finally(() => {
                inflightOneTapStart = null;
              });
          }
          tx = await inflightOneTapStart;
        }

        if (!isAlive() || !isOneTapTransactionReusable(tx, clientId)) {
          return;
        }

        await loadGoogleGisScript();
        if (!isAlive() || !isOneTapTransactionReusable(tx, clientId)) {
          return;
        }

        const boundTx = tx;
        initializeGoogleIdOnce({
          clientId,
          nonce: boundTx.nonce,
          context: page === "register" ? "signup" : "signin",
          promptParentId: "lk-auth-onetap-anchor",
          cancelOnTapOutside: false,
          callback: (resp) => {
            if (cancelled || !isOneTapSessionActive(generation)) return;
            const credential = typeof resp?.credential === "string" ? resp.credential.trim() : "";
            if (!credential) return;
            if (!isOneTapTransactionReusable(boundTx, clientId)) return;
            if (!markOneTapTransactionConsumed(boundTx.transaction)) return;
            void (async () => {
              try {
                const result = await submitGoogleCredential(
                  boundTx.transaction,
                  credential,
                  "onetap",
                );
                if (!isOneTapSessionActive(generation) || cancelled) return;
                await onResultRef.current(result);
              } catch (err) {
                if (!isOneTapSessionActive(generation) || cancelled) return;
                onErrorRef.current?.(formatApiError(err));
              }
            })();
          },
        });

        if (!isAlive()) {
          setActiveGoogleCredentialHandler(null);
          cancelGoogleOneTap();
          return;
        }

        window.google?.accounts?.id?.prompt?.(() => {
          // 不再根据 prompt 关闭/忽略状态写入全局抑制 Cookie，避免跨子域自锁
        });
      } catch {
        // 脚本被拦、FedCM 不支持或网络异常时静默降级，邮箱表单与手动 Google 按钮始终可用
      }
    })();

    return () => {
      cancelled = true;
      setActiveGoogleCredentialHandler(null);
      cancelGoogleOneTap();
    };
  }, [eligible, meta?.google_client_id, page, returnPath]);
}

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
 * - 彻底移除 Google GIS renderButton 跨域 iframe（杜绝深色模式下刺眼白底方块）；
 * - Google 实时模式点击触发 OAuth2 initTokenClient 弹窗获取 access_token 提交服务端验签；
 * - 登录页不再自动弹出 Google One Tap 浮窗，由官网触发后经 URL hash #onetap= 接力至此完成后续校验；
 * - 桌面并排等宽等高 42px，移动端自动堆叠，文案严格对称。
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
  const isLocalDev = import.meta.env.DEV && isLocalHostname();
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

  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  onResultRef.current = onResult;
  onErrorRef.current = onError;

  const [socialBusy, setSocialBusy] = useState<"google" | "github" | null>(null);
  const [submittingGoogle, setSubmittingGoogle] = useState(false);
  const [googleTx, setGoogleTx] = useState<string | null>(null);
  const [googleFixtureToken, setGoogleFixtureToken] = useState(
    import.meta.env.DEV ? "fixture-google:sub-demo:new-user@linketic.test" : "",
  );
  const [googleUnavailable, setGoogleUnavailable] = useState(false);

  if (!showSocialSection) return null;

  const actionVerb = mode === "register" ? "注册" : "登录";

  const handleStartGoogle = async () => {
    onError(null);
    setGoogleUnavailable(false);
    setSocialBusy("google");
    try {
      const started = await startSocialAuth("google", "login", returnPath || "/");

      // 实时模式：使用 GIS OAuth2 Token Client 弹出账户选择器，获取 access_token 交由后端验签
      if (isLiveGoogle && meta?.google_client_id) {
        await loadGoogleGisScript();
        const oauth2 = window.google?.accounts?.oauth2;
        if (!oauth2 || typeof oauth2.initTokenClient !== "function") {
          throw new Error("未检测到 Google OAuth2 授权组件，请稍后重试或使用邮箱密码登录。");
        }
        const txId = started.transaction;
        const tokenClient = oauth2.initTokenClient({
          client_id: meta.google_client_id,
          scope: "openid email profile",
          callback: (resp) => {
            if (resp.error || !resp.access_token) {
              setSocialBusy(null);
              if (resp.error && resp.error !== "access_denied") {
                onErrorRef.current(resp.error_description || "Google 授权未完成，请重试。");
              }
              return;
            }
            void (async () => {
              setSubmittingGoogle(true);
              try {
                const result = await submitGoogleCredential(txId, resp.access_token as string, "button");
                await onResultRef.current(result);
              } catch (err) {
                onErrorRef.current(formatApiError(err));
              } finally {
                setSubmittingGoogle(false);
                setSocialBusy(null);
              }
            })();
          },
          error_callback: () => {
            setSocialBusy(null);
          },
        });
        tokenClient.requestAccessToken({ prompt: "select_account" });
        return;
      }

      // 本地测试适配器模式
      setGoogleTx(started.transaction);
      onNotice?.(
        isLocalDev
          ? "已创建 Google 登录事务。当前环境未启用外部 OAuth2 授权，可使用下方本地测试适配器演练完整状态机。"
          : "Google 登录组件尚未就绪，请稍后重试或使用邮箱密码登录。",
      );
      setSocialBusy(null);
    } catch (err) {
      setGoogleUnavailable(true);
      onError(formatApiError(err));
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

  const bothEnabled = allowGoogle && allowGithub;

  return (
    <div className="w-full">
      <div className="my-5 flex items-center gap-3 text-xs text-[var(--muted)]" role="separator">
        <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
        <span className="shrink-0">或使用第三方账号</span>
        <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
      </div>

      {googleUnavailable ? (
        <div className="mb-3">
          <Alert tone="warn">Google {actionVerb}暂时不可用，请稍后重试或使用邮箱密码。</Alert>
        </div>
      ) : null}

      <div
        className={
          bothEnabled
            ? "grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2"
            : "grid w-full grid-cols-1 gap-2.5"
        }
      >
        {allowGoogle ? (
          <button
            type="button"
            disabled={disabled || socialBusy !== null || submittingGoogle}
            onClick={() => void handleStartGoogle()}
            className="dash-social-btn"
            aria-label={`使用 Google 账号${actionVerb}`}
          >
            <GoogleIcon />
            <span>
              {socialBusy === "google" || submittingGoogle
                ? "授权中…"
                : `Google ${actionVerb}`}
            </span>
          </button>
        ) : null}

        {allowGithub ? (
          <button
            type="button"
            disabled={disabled || socialBusy !== null || submittingGoogle}
            onClick={() => void handleStartGithub()}
            className="dash-social-btn"
            aria-label={`使用 GitHub 账号${actionVerb}`}
          >
            <GitHubIcon />
            <span>
              {socialBusy === "github"
                ? "跳转中…"
                : `GitHub ${actionVerb}`}
            </span>
          </button>
        ) : null}
      </div>

      {import.meta.env.DEV && googleTx && isLocalDev ? (
        <div className="mt-3 space-y-2 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] p-3">
          <p className="text-xs font-medium text-[var(--fg)]">
            本地调试身份适配器（非真实 Google 授权）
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
  const { meta } = useAuth();
  const [mfaCode, setMfaCode] = useState("");
  const [supplyEmail, setSupplyEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyAttempt, setPolicyAttempt] = useState(0);
  const [policyVersionChanged, setPolicyVersionChanged] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const prevPolicyVersionRef = useRef<LegalVersionSnapshot | null>(null);

  useEffect(() => {
    if (nextState !== "consent" && nextState !== "supply_email") return;
    let cancelled = false;
    setPolicyLoading(true);
    setPolicyError(null);
    void fetchLegalPolicies()
      .then((list) => {
        if (cancelled) return;
        const nextSnap = toLegalVersionSnapshot(list);
        if (hasLegalVersionChanged(prevPolicyVersionRef.current, nextSnap)) {
          setAgreeTerms(false);
          setPolicyVersionChanged(true);
        }
        prevPolicyVersionRef.current = nextSnap;
        setPolicies(list);
      })
      .catch((err) => {
        if (cancelled) return;
        setPolicyError(classifyLegalFetchError(err));
      })
      .finally(() => {
        if (!cancelled) setPolicyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [nextState, challenge, policyAttempt]);

  const legalDocs = extractRequiredLegalDocs(policies);

  if (nextState === "mfa") {
    return (
      <AuthLayout mode="security" title="两步验证" subtitle="输入验证器中的 6 位验证码，或使用单次恢复码。">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setLocalError(null);
            const cleanedCode = mfaCode.trim();
            if (!cleanedCode) {
              setLocalError("请输入 6 位动态验证码或单次恢复码。");
              return;
            }
            void onSubmitMfa(cleanedCode);
          }}
          noValidate
        >
          {localError || error ? <Alert tone="danger">{localError || error}</Alert> : null}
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
        mode="security"
        title={nextState === "supply_email" ? "补充并验证邮箱" : "确认服务条款"}
        subtitle="首次使用第三方账号登录，请确认服务条款以完成创建。"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setLocalError(null);
            if (!agreeTerms || !legalDocs.ready || !legalDocs.terms || !legalDocs.privacy) {
              setLocalError("请阅读并同意生效中的服务条款与隐私告知后再继续创建账号。");
              return;
            }
            if (nextState === "supply_email") {
              const cleanedEmail = supplyEmail.trim();
              if (!cleanedEmail || !isValidEmail(cleanedEmail)) {
                setLocalError("请填写有效的电子邮箱地址。");
                return;
              }
            }
            void onSubmitSocialConsent({
              termsId: legalDocs.terms.id,
              privacyId: legalDocs.privacy.id,
              marketing,
              ...(nextState === "supply_email" ? { email: supplyEmail.trim() } : {}),
            });
          }}
          noValidate
        >
          <LegalPolicyStatusNotice
            loading={policyLoading}
            error={policyError}
            versionChanged={policyVersionChanged}
            errorTitle="暂时无法加载协议"
            onRetry={() => {
              setPolicyError(null);
              setLocalError(null);
              setPolicyAttempt((count) => count + 1);
            }}
          />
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
          <div className="space-y-2.5">
            <label className="flex cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-[var(--fg)]">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 rounded-[4px] accent-[var(--brand)]"
                checked={agreeTerms}
                onChange={(e) => {
                  setAgreeTerms(e.target.checked);
                  if (e.target.checked) setPolicyVersionChanged(false);
                }}
              />
              <span>
                我已阅读并同意
                <a
                  href={getWebLegalUrl("terms", meta)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={legalDocs.terms ? `当前生效版本：${legalDocs.terms.version}` : undefined}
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
                  title={legalDocs.privacy ? `当前生效版本：${legalDocs.privacy.version}` : undefined}
                  className="ml-1 font-medium text-[var(--accent-ink)] underline underline-offset-2"
                  onClick={(e) => e.stopPropagation()}
                >
                  隐私告知
                </a>。
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-[var(--muted)]">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 rounded-[4px] accent-[var(--brand)]"
                checked={marketing}
                onChange={(e) => setMarketing(e.target.checked)}
              />
              <span>接收产品更新通知</span>
            </label>
          </div>
          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={submitting}
            disabled={!legalDocs.ready}
            loadingLabel="创建中…"
          >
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
    <AuthLayout mode="security" title="账号处于注销冷静期" subtitle="账号正在注销冷静期内，您可以撤销申请以恢复正常登录。">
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

export type AuthStageMode = "login" | "register" | "recovery" | "verify" | "security";

interface AuthStageCopy {
  badge: string;
  headline: string;
  description: string;
  previewHost?: string;
  previewPath: string;
  previewKicker: string;
  previewStatus: string;
  metrics: ReadonlyArray<{ label: string; value: string }>;
  footLeft: string;
  footRight: string;
}

function resolveDefaultStagePreviewHost(): string {
  if (typeof window !== "undefined") {
    const cfg = (window as Window & { __LINKETIC_CONFIG__?: { shortHost?: string } })
      .__LINKETIC_CONFIG__;
    const fromCfg = typeof cfg?.shortHost === "string" ? cfg.shortHost.trim() : "";
    if (fromCfg) return fromCfg;
  }
  return "s.example.com";
}

const AUTH_STAGE_COPY: Record<AuthStageMode, AuthStageCopy> = {
  login: {
    badge: "多租户内容分发控制台",
    headline: "品牌短链、文件与文本，一处安全分发",
    description: "登录控制台即可管理您的自定义域名、实时访问分析与高敏内容安全访问策略。",
    previewPath: "/launch-2026",
    previewKicker: "自定义品牌短链 · 效果预览",
    previewStatus: "运行正常",
    metrics: [
      { label: "传输加密", value: "TLS 1.3" },
      { label: "证书维护", value: "自动续期" },
      { label: "防误毁策略", value: "二次确认" },
    ],
    footLeft: "已通过安全检测 · 阻断网关预抓取误消耗",
    footRight: "独立工作空间",
  },
  register: {
    badge: "即刻建立独立工作空间",
    headline: "完成验证后，启用专属品牌分发链路",
    description: "创建账号即可绑定自定义域名、同步生成矢量二维码，并按角色邀请团队成员协作。",
    previewPath: "/welcome-kit",
    previewKicker: "空间首条分发预览",
    previewStatus: "自动签发就绪",
    metrics: [
      { label: "短链与二维码", value: "同步生成" },
      { label: "域名配置", value: "DNS 向导" },
      { label: "团队权限", value: "按空间隔离" },
    ],
    footLeft: "默认启用强密码校验与邮箱验证保护",
    footRight: "配额清晰透明",
  },
  recovery: {
    badge: "零信任凭据与会话防护",
    headline: "重置密码生效后，历史设备会话即时退出",
    description: "重置链接采用单次短时效令牌校验，保障您的工作空间、API 密钥与域名资产持续受控。",
    previewPath: "/sec-brief",
    previewKicker: "高敏内容保护预览",
    previewStatus: "会话防护生效",
    metrics: [
      { label: "重置令牌", value: "单次有效" },
      { label: "历史会话", value: "自动失效" },
      { label: "安全变更", value: "全程审计" },
    ],
    footLeft: "支持两步验证与 10 组单次恢复码兜底",
    footRight: "高危操作核验",
  },
  verify: {
    badge: "跨设备实时激活同步",
    headline: "任一设备点击邮件链接，当前页自动就绪",
    description: "验证电子邮箱后即刻激活空间完整能力，并确保重要安全告警与账单通知准确送达。",
    previewPath: "/team-docs",
    previewKicker: "工作空间就绪预览",
    previewStatus: "激活同步就绪",
    metrics: [
      { label: "跨端激活", value: "自动同步" },
      { label: "传输加密", value: "TLS 1.3" },
      { label: "通知偏好", value: "自主可控" },
    ],
    footLeft: "验证令牌单次消费，地址栏参数自动清除",
    footRight: "防扫描误触发",
  },
  security: {
    badge: "企业级账号安全防线",
    headline: "每项身份与授权变更，均由您显式确认",
    description: "第三方账号绑定、两步验证校验与退订确认均遵循最小权限原则，杜绝静默合并与误操作。",
    previewPath: "/secure-share",
    previewKicker: "安全策略预览",
    previewStatus: "策略已生效",
    metrics: [
      { label: "身份确认", value: "显式授权" },
      { label: "传输加密", value: "TLS 1.3" },
      { label: "内容防误毁", value: "阅后即焚" },
    ],
    footLeft: "自动拦截邮件安全网关预抓取行为",
    footRight: "多租户严格隔离",
  },
};

const AUTH_STAGE_GUARANTEES = [
  {
    key: "tls",
    title: "TLS 1.3 自动签发与续期",
    desc: "自定义域名经 DNS 向导核验后自动签发并续期 HTTPS 证书，零人工值守。",
  },
  {
    key: "burn",
    title: "阅后即焚防预抓误毁",
    desc: "隔离邮件安全网关与社交预览爬虫，经访客显式确认后才消耗查看次数。",
  },
  {
    key: "audit",
    title: "多租户隔离与完整审计",
    desc: "工作空间数据、自定义域名、两步验证与 API 密钥分域隔离并全程留痕。",
  },
] as const;

function resolveAuthStageMode(explicitMode: AuthStageMode | undefined, title: string): AuthStageMode {
  if (explicitMode) return explicitMode;
  if (title.includes("创建账号") || title.includes("注册")) return "register";
  if (title.includes("找回密码") || title.includes("重置")) return "recovery";
  if (title.includes("验证电子邮箱") || title.includes("邮箱验证")) return "verify";
  if (
    title.includes("两步验证") ||
    title.includes("注销") ||
    title.includes("GitHub") ||
    title.includes("服务条款") ||
    title.includes("补充") ||
    title.includes("退订")
  ) {
    return "security";
  }
  if (typeof window !== "undefined") {
    const pathname = window.location.pathname;
    if (pathname.startsWith("/register")) return "register";
    if (pathname.startsWith("/forgot-password") || pathname.startsWith("/reset-password")) {
      return "recovery";
    }
    if (pathname.startsWith("/verify-email")) return "verify";
  }
  return "login";
}

function StageShieldIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function StageFlameIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
    </svg>
  );
}

function StageGuaranteeIcon({ kind }: { kind: "tls" | "burn" | "audit" }) {
  if (kind === "tls") {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
    );
  }
  if (kind === "burn") {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <path d="M12 8v4" />
        <path d="M12 16h.01" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2 2 7l10 5 10-5-10-5Z" />
      <path d="m2 17 10 5 10-5" />
      <path d="m2 12 10 5 10-5" />
    </svg>
  );
}

/** 矢量二维码产品实景示意图（纯 SVG 几何模块，高 DPI 锐利清晰） */
function VectorQrPreview() {
  return (
    <svg
      width="74"
      height="74"
      viewBox="0 0 25 25"
      fill="currentColor"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {/* 左上定位框 */}
      <path d="M0 0h7v7H0V0zm1 1v5h5V1H1zm1 1h3v3H2V2z" />
      {/* 右上定位框 */}
      <path d="M18 0h7v7h-7V0zm1 1v5h5V1h-5zm1 1h3v3h-3V2z" />
      {/* 左下定位框 */}
      <path d="M0 18h7v7H0v-7zm1 1v5h5v-5H1zm1 1h3v3H2v-3z" />
      {/* 时序与数据点阵 */}
      <path d="M9 1h2v1H9zm3 0h1v2h-1zm3 0h2v1h-2zM9 3h1v2H9zm4 1h2v1h-2zm-3 2h2v1h-2zm4 0h1v2h-1zM1 9h2v1H1zm4 0h2v2H5zm4 0h1v2H9zm3-1h2v2h-2zm4 1h2v1h-2zm4 0h2v2h-2zm3 0h2v1h-2zM0 11h1v2H0zm2 1h2v1H2zm4 0h2v2H6zm4-1h2v1h-2zm5 0h2v2h-2zm4 1h2v1h-2zm4 0h2v2h-2zM1 14h2v2H1zm4 1h1v2H5zm3-1h2v2H8zm4 0h2v1h-2zm3 1h2v2h-2zm4-1h1v2h-1zm3 1h2v1h-2zM9 18h2v2H9zm3 0h1v1h-1zm3 0h2v1h-2zm3 0h2v2h-2zm4 0h2v1h-2zM9 21h1v2H9zm2-1h2v2h-2zm4 1h2v2h-2zm3 0h1v3h-1zm3-1h2v2h-2zM11 23h2v2h-2zm5 1h2v1h-2zm5-1h3v2h-3z" />
      {/* 居中微标识模块 */}
      <rect x="11" y="11" width="3" height="3" rx="0.4" fill="var(--brand)" />
    </svg>
  );
}

function AuthProductStage({ mode }: { mode: AuthStageMode }) {
  const { meta } = useAuth();
  const baseCopy = AUTH_STAGE_COPY[mode];
  const cfg = meta?.auth_stage;

  const badge = cfg?.badge?.trim() || baseCopy.badge;
  const headline = cfg?.headline?.trim() || baseCopy.headline;
  const description = cfg?.description?.trim() || baseCopy.description;
  const previewHost =
    cfg?.preview_host?.trim() ||
    meta?.short_host?.trim() ||
    resolveDefaultStagePreviewHost();
  const rawPreviewPath = cfg?.preview_path?.trim() || baseCopy.previewPath;
  const previewPath = rawPreviewPath.startsWith("/") ? rawPreviewPath : `/${rawPreviewPath}`;

  const configuredGuarantees = Array.isArray(cfg?.guarantees) ? cfg.guarantees.slice(0, 3) : [];
  const guarantees = AUTH_STAGE_GUARANTEES.map((fallback, idx) => {
    const custom = configuredGuarantees[idx];
    return {
      key: fallback.key,
      title: custom?.title?.trim() || fallback.title,
      desc: custom?.desc?.trim() || fallback.desc,
    };
  });

  return (
    <aside className="lk-auth-stage" aria-label="产品能力与安全保障实景展示">
      <div className="lk-auth-stage-grid" aria-hidden="true" />
      <div className="lk-auth-stage-inner">
        <div className="lk-auth-stage-head">
          <span className="lk-auth-stage-badge">
            <span className="lk-auth-stage-badge-dot" aria-hidden="true" />
            <span>{badge}</span>
          </span>
          <h2 className="lk-auth-stage-headline">{headline}</h2>
          <p className="lk-auth-stage-desc">{description}</p>
        </div>

        <div className="lk-auth-preview-frame" aria-hidden="true">
          <div className="lk-auth-preview-card">
            <div className="lk-auth-preview-bar">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="lk-auth-preview-dots">
                  <span />
                  <span />
                  <span />
                </div>
                <span className="lk-auth-preview-domain">
                  {previewHost}
                  {previewPath}
                </span>
              </div>
              <span className="lk-auth-preview-status">
                <span className="lk-auth-preview-status-dot" />
                <span>{baseCopy.previewStatus}</span>
              </span>
            </div>

            <div className="lk-auth-preview-body">
              <div className="lk-auth-preview-row">
                <div className="lk-auth-preview-link-box">
                  <span className="lk-auth-preview-kicker">{baseCopy.previewKicker}</span>
                  <div className="lk-auth-preview-url">
                    <span>https://{previewHost}</span>
                    <span className="lk-auth-preview-url-accent">{previewPath}</span>
                  </div>
                  <div className="lk-auth-preview-chips">
                    <span className="lk-auth-preview-chip lk-auth-preview-chip--tls">
                      <StageShieldIcon />
                      <span>TLS 1.3 自动签发</span>
                    </span>
                    <span className="lk-auth-preview-chip lk-auth-preview-chip--burn">
                      <StageFlameIcon />
                      <span>阅后即焚防误毁</span>
                    </span>
                  </div>
                </div>

                <div className="lk-auth-preview-qr">
                  <VectorQrPreview />
                  <span className="lk-auth-preview-qr-caption">矢量 SVG</span>
                </div>
              </div>

              <div className="lk-auth-preview-metrics">
                {baseCopy.metrics.map((item) => (
                  <div key={item.label} className="lk-auth-preview-metric">
                    <span className="lk-auth-preview-metric-label">{item.label}</span>
                    <span className="lk-auth-preview-metric-value">{item.value}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="lk-auth-preview-foot">
              <span className="truncate">{baseCopy.footLeft}</span>
              <span className="shrink-0 font-medium text-[var(--fg)]">{baseCopy.footRight}</span>
            </div>
          </div>
        </div>

        <ul className="lk-auth-guarantees">
          {guarantees.map((item) => (
            <li key={item.key} className="lk-auth-guarantee">
              <span className="lk-auth-guarantee-icon" aria-hidden="true">
                <StageGuaranteeIcon kind={item.key} />
              </span>
              <div className="lk-auth-guarantee-body">
                <span className="lk-auth-guarantee-title">{item.title}</span>
                <span className="lk-auth-guarantee-desc">{item.desc}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

export function AuthLayout({
  title,
  subtitle,
  children,
  footer,
  navAction = "login",
  registerSearch,
  loginSearch,
  mode,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer?: ReactNode;
  navAction?: "login" | "register" | "none";
  registerSearch?: Record<string, string>;
  loginSearch?: Record<string, string>;
  mode?: AuthStageMode;
}) {
  const { meta } = useAuth();
  const webOrigin = getWebOrigin(meta);
  const stageMode = resolveAuthStageMode(mode, title);
  const showStage = meta?.auth_stage?.enabled !== false;

  return (
    <div className="lk-auth-shell">
      <div id="lk-auth-onetap-anchor" className="lk-auth-onetap-anchor" />
      <SiteStatusBanners meta={meta} />
      <header className="lk-auth-header">
        <BrandMark href={webOrigin || "/login"} suffix="控制台" size="sm" />
        <div className="lk-auth-header-actions">
          {webOrigin ? (
            <a
              href={webOrigin}
              className="lk-btn lk-btn-ghost lk-btn-sm hidden whitespace-nowrap no-underline sm:inline-flex"
            >
              返回官网
            </a>
          ) : null}
          <SiteThemeControl />
          {navAction === "register" ? (
            <Link
              to="/register"
              search={registerSearch as never}
              className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
            >
              免费注册
            </Link>
          ) : navAction === "login" ? (
            <Link
              to="/login"
              search={loginSearch as never}
              className="lk-btn lk-btn-secondary lk-btn-sm whitespace-nowrap no-underline"
            >
              去登录
            </Link>
          ) : null}
        </div>
      </header>
      <div className={showStage ? "lk-auth-grid" : "lk-auth-grid lk-auth-grid--single"}>
        <div className="lk-auth-left">
          <main className="lk-auth-main">
            <div className="lk-auth-form-col lk-fade-in">
              <header className="lk-auth-heading">
                <h1 className="lk-auth-title">{title}</h1>
                <p className="lk-auth-subtitle">{subtitle}</p>
              </header>
              <div className="lk-auth-body">{children}</div>
              {footer ? <footer className="lk-auth-footer">{footer}</footer> : null}
            </div>
          </main>
        </div>

        {showStage ? <AuthProductStage mode={stageMode} /> : null}
      </div>
    </div>
  );
}

const VALID_LOGIN_NEXT_STATES = new Set<LoginResult["next"]>([
  "complete",
  "mfa",
  "verify_email",
  "consent",
  "link_required",
  "supply_email",
  "pending",
  "closure_challenge",
]);

const CHALLENGE_REQUIRED_STATES = new Set<LoginResult["next"]>([
  "mfa",
  "consent",
  "supply_email",
  "closure_challenge",
]);

function decodeBase64UrlUtf8(encoded: string): string | null {
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    const binary = window.atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 解析官网 One Tap 接力至登录页的 URL hash（#onetap=<base64url>）。
 * 仅做纯解析，地址栏清理统一在 effect 中通过 history.replaceState 执行。
 */
function parseOneTapHandoffHash(): { hasHash: boolean; payload: LoginResult | null } {
  if (typeof window === "undefined") return { hasHash: false, payload: null };
  const hash = window.location.hash;
  if (!hash || !hash.startsWith("#onetap=")) {
    return { hasHash: false, payload: null };
  }
  const encoded = hash.slice("#onetap=".length).trim();
  if (!encoded) return { hasHash: true, payload: null };
  const jsonText = decodeBase64UrlUtf8(encoded);
  if (!jsonText) return { hasHash: true, payload: null };
  try {
    const raw = JSON.parse(jsonText) as Partial<LoginResult> | null;
    if (!raw || typeof raw !== "object" || typeof raw.next !== "string") {
      return { hasHash: true, payload: null };
    }
    if (!VALID_LOGIN_NEXT_STATES.has(raw.next as LoginResult["next"])) {
      return { hasHash: true, payload: null };
    }
    const next = raw.next as LoginResult["next"];
    const challenge = typeof raw.challenge === "string" ? raw.challenge.trim() : "";
    if (CHALLENGE_REQUIRED_STATES.has(next) && !challenge) {
      return { hasHash: true, payload: null };
    }
    return {
      hasHash: true,
      payload: {
        next,
        ...(challenge ? { challenge } : {}),
      },
    };
  } catch {
    return { hasHash: true, payload: null };
  }
}

export function LoginPage() {
  const search = useSearch({ from: "/login" }) as {
    handoff?: string;
    next?: string;
    plan_intent?: string;
  };
  const navigate = useNavigate();
  const { user, workspaces, loading, refreshAuth, meta } = useAuth();
  const showRegistration = Boolean(meta) && meta?.allow_registration !== false;

  const emailInputRef = useRef<HTMLDivElement | null>(null);
  const passwordInputRef = useRef<HTMLDivElement | null>(null);
  const captchaInputRef = useRef<HTMLInputElement | null>(null);
  const oneTapHandledRef = useRef(false);
  const [oneTapInit] = useState(() => parseOneTapHandoffHash());

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captcha, setCaptcha] = useState<CaptchaSubmission | null>(null);
  const [captchaProvider, setCaptchaProvider] = useState<CaptchaProviderType>("none");
  const [captchaReady, setCaptchaReady] = useState(false);
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    oneTapInit.payload?.next === "verify_email"
      ? "您的电子邮箱尚未完成验证，请先验证邮箱后再登录。"
      : null,
  );
  const [notice, setNotice] = useState<string | null>(() => {
    if (oneTapInit.payload?.next === "link_required") {
      return "检测到已有同邮箱账号。为保护账号安全，系统不会自动合并；请先登录原账号，再前往「安全与登录」主动绑定。";
    }
    if (oneTapInit.payload?.next === "pending") {
      return "账号正在等待审核或处理，请稍后重试。";
    }
    return null;
  });
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string; captcha?: string }>({});
  const [captchaShakeKey, setCaptchaShakeKey] = useState(0);
  const [oneTapBlockedByUser, setOneTapBlockedByUser] = useState(false);
  const [prefetchedCaptcha, setPrefetchedCaptcha] = useState<PrefetchedCaptchaConfig | undefined>(
    undefined,
  );
  const [captchaConfigReady, setCaptchaConfigReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void prefetchAuthCaptchaConfig("login").then((cfg) => {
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

  const safeNext = safeNextPath(search.next);
  const planIntent = readPlanIntentToken(search.plan_intent);

  // 处理 LoginResult.next 多分支状态机（支持官网 #onetap=<base64url> 首帧接力）
  const [nextState, setNextState] = useState<LoginResult["next"] | null>(() =>
    oneTapInit.payload && oneTapInit.payload.next !== "complete"
      ? oneTapInit.payload.next
      : null,
  );
  const [challenge, setChallenge] = useState(() => oneTapInit.payload?.challenge ?? "");

  // 已登录用户访问 /login 统一解析安全目标、待确认账单页（或无空间首页保留引用）
  useEffect(() => {
    if (loading || !user || nextState || oneTapInit.payload?.next === "complete") return;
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
  }, [loading, user, workspaces, safeNext, planIntent, navigate, nextState, oneTapInit.payload]);

  // 立即清除地址栏中的 #onetap= hash，杜绝敏感 challenge 留在地址栏与历史记录
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.location.hash.startsWith("#onetap=")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    if (oneTapInit.payload?.next === "complete" && !oneTapHandledRef.current) {
      oneTapHandledRef.current = true;
      void completeAndRedirect();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (search.handoff?.trim()) {
      savePendingHandoffTicket(search.handoff.trim());
    }
  }, [search.handoff]);

  useEffect(() => {
    if (search.plan_intent?.trim()) {
      savePlanIntentToken(search.plan_intent.trim());
    }
  }, [search.plan_intent]);

  const completeAndRedirect = async () => {
    const authState = await refreshAuth();
    const ticket = search.handoff?.trim() || readPendingHandoffTicket();
    const dest = resolvePostAuthDestination({
      safeNext,
      planIntent,
      workspaces: authState.workspaces,
      handoffTicket: ticket,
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
    } else if (!isValidEmail(email.trim())) {
      nextFieldErrors.email = "请输入有效的电子邮箱格式，例如 name@example.com。";
      triggerShake(emailInputRef.current);
      firstInvalidEl = firstInvalidEl ?? (emailInputRef.current?.querySelector("input") ?? null);
    }
    if (!password) {
      nextFieldErrors.password = "请输入登录密码。";
      triggerShake(passwordInputRef.current);
      firstInvalidEl = firstInvalidEl ?? (passwordInputRef.current?.querySelector("input") ?? null);
    }
    if (!captchaReady) {
      nextFieldErrors.captcha =
        captchaProvider === "builtin" ? "请输入 4 位验证码。" : "请先完成人机验证。";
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
  const loginReturnPath =
    safeNext ??
    (planIntent ? `/login?plan_intent=${encodeURIComponent(planIntent)}` : "/");

  useGoogleOneTap({
    page: "login",
    returnPath: loginReturnPath,
    inBlockingFlow: Boolean(nextState),
    hasOneTapHash: oneTapInit.hasHash,
    userInteracted: oneTapBlockedByUser || Boolean(email) || Boolean(password),
    submitting,
    onResult: handleLoginResult,
    onError: (msg) => setError(msg),
  });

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

  const registerLinkSearch = {
    ...(safeNext ? { next: safeNext } : {}),
    ...(planIntent ? { plan_intent: planIntent } : {}),
  };
  const hasRegisterLinkSearch = Object.keys(registerLinkSearch).length > 0;

  return (
    <AuthLayout
      mode="login"
      title="登录 Linketic"
      subtitle="使用邮箱密码或第三方账号登录控制台。"
      navAction={showRegistration ? "register" : "none"}
      registerSearch={hasRegisterLinkSearch ? registerLinkSearch : undefined}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/forgot-password" className="text-[var(--muted)] hover:text-[var(--fg)]">
            忘记密码？
          </Link>
          {showRegistration ? (
            <Link
              to="/register"
              search={hasRegisterLinkSearch ? (registerLinkSearch as never) : undefined}
              className="font-medium text-[var(--accent-ink)]"
            >
              注册新账号
            </Link>
          ) : null}
        </div>
      }
    >
      {loading || !meta || !captchaConfigReady ? (
        <AuthFormSkeleton variant="login" />
      ) : (
      <div className="space-y-4">
        {planIntent ? (
          <Alert tone="info" title="已保留套餐选择（不会自动扣款）">
            登录后将自动前往工作空间账单页确认目标空间与最新核定价格，确认条款后才会发起支付。
          </Alert>
        ) : null}

        {hasPendingHandoff ? (
          <Alert tone="info" title="已保留官网草稿">
            登录后将自动打开新建抽屉并预填草稿，确认后再创建。
          </Alert>
        ) : null}

        {notice ? <Alert tone="info">{notice}</Alert> : null}

        {error ? (
          <Alert tone="danger" title="登录提示">
            <div className="space-y-1.5">
              <p>{error}</p>
              {nextState === "verify_email" ? (
                <Link to="/verify-email" className="inline-block font-medium text-[var(--accent-ink)]">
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
            <Field label="登录密码" required autocomplete="current-password" error={fieldErrors.password}>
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

          <AuthCaptchaWidget
            scene="login"
            configEndpoint="/api/v1/auth/captcha/config"
            challengeEndpoint="/api/v1/auth/captcha/challenge"
            prefetchedConfig={prefetchedCaptcha}
            getHeaders={async () => ({ "X-CSRF-Token": await ensureCsrf() })}
            refreshKey={captchaRefreshKey}
            disabled={submitting}
            invalid={Boolean(fieldErrors.captcha)}
            error={fieldErrors.captcha}
            shakeKey={captchaShakeKey}
            inputRef={captchaInputRef}
            onConfigLoaded={(cfg) => setCaptchaProvider(cfg.provider)}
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

        <div onClickCapture={() => setOneTapBlockedByUser(true)}>
          <SocialAuthSection
            mode="login"
            returnPath={
              safeNext ??
              (planIntent ? `/login?plan_intent=${encodeURIComponent(planIntent)}` : "/")
            }
            disabled={submitting}
            onResult={handleLoginResult}
            onError={setError}
            onNotice={setNotice}
          />
        </div>
      </div>
      )}
    </AuthLayout>
  );
}

export function ForgotPasswordPage() {
  const { loading, meta } = useAuth();
  const emailRef = useRef<HTMLDivElement | null>(null);
  const captchaRef = useRef<HTMLInputElement | null>(null);
  const [email, setEmail] = useState("");
  const [captcha, setCaptcha] = useState<CaptchaSubmission | null>(null);
  const [captchaProvider, setCaptchaProvider] = useState<CaptchaProviderType>("none");
  const [captchaReady, setCaptchaReady] = useState(false);
  const [captchaRefreshKey, setCaptchaRefreshKey] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; captcha?: string }>({});
  const [captchaShakeKey, setCaptchaShakeKey] = useState(0);
  const [prefetchedCaptcha, setPrefetchedCaptcha] = useState<PrefetchedCaptchaConfig | undefined>(
    undefined,
  );
  const [captchaConfigReady, setCaptchaConfigReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void prefetchAuthCaptchaConfig("forgot_password").then((cfg) => {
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
    } else if (!isValidEmail(email.trim())) {
      nextErrs.email = "请输入有效的电子邮箱格式，例如 name@example.com。";
      triggerShake(emailRef.current);
      firstInvalid = firstInvalid ?? (emailRef.current?.querySelector("input") ?? null);
    }
    if (!captchaReady) {
      nextErrs.captcha =
        captchaProvider === "builtin" ? "请输入 4 位验证码。" : "请先完成人机验证。";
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
      mode="recovery"
      title="找回密码"
      subtitle="输入注册邮箱，我们将向符合条件的账号发送重置说明。"
      footer={
        <Link to="/login" className="font-medium text-[var(--accent-ink)]">
          返回登录
        </Link>
      }
    >
      {loading || !meta || !captchaConfigReady ? (
        <AuthFormSkeleton variant="reset" />
      ) : submitted ? (
        <Alert tone="ok" title="已受理请求">
          {import.meta.env.DEV && isLocalHostname()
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
          <AuthCaptchaWidget
            scene="forgot_password"
            configEndpoint="/api/v1/auth/captcha/config"
            challengeEndpoint="/api/v1/auth/captcha/challenge"
            prefetchedConfig={prefetchedCaptcha}
            getHeaders={async () => ({ "X-CSRF-Token": await ensureCsrf() })}
            refreshKey={captchaRefreshKey}
            disabled={pending}
            invalid={Boolean(fieldErrors.captcha)}
            error={fieldErrors.captcha}
            shakeKey={captchaShakeKey}
            inputRef={captchaRef}
            onConfigLoaded={(cfg) => setCaptchaProvider(cfg.provider)}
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
  const { loading, meta } = useAuth();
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
      mode="recovery"
      title="重置登录密码"
      subtitle="设置新密码后，其他设备的登录状态将自动退出。"
      footer={
        <Link to="/login" className="font-medium text-[var(--accent-ink)]">
          前往登录
        </Link>
      }
    >
      {loading || !meta ? (
        <AuthFormSkeleton variant="reset" />
      ) : done ? (
        <div className="space-y-4">
          <Alert tone="ok" title="密码已重置">
            密码已更新，其他设备会话已退出，请使用新密码重新登录。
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
  const { refreshAuth, meta } = useAuth();
  const calledRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("正在校验 GitHub 回调状态…");
  const [nextStep, setNextStep] = useState<LoginResult["next"] | null>(null);
  const [challenge, setChallenge] = useState("");
  const [email, setEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyAttempt, setPolicyAttempt] = useState(0);
  const [policyVersionChanged, setPolicyVersionChanged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const prevPolicyVersionRef = useRef<LegalVersionSnapshot | null>(null);

  useEffect(() => {
    if (nextStep !== "consent" && nextStep !== "supply_email") return;
    let cancelled = false;
    setPolicyLoading(true);
    setPolicyError(null);
    void fetchLegalPolicies()
      .then((list) => {
        if (cancelled) return;
        const nextSnap = toLegalVersionSnapshot(list);
        if (hasLegalVersionChanged(prevPolicyVersionRef.current, nextSnap)) {
          setAgreeTerms(false);
          setPolicyVersionChanged(true);
        }
        prevPolicyVersionRef.current = nextSnap;
        setPolicies(list);
      })
      .catch((err) => {
        if (cancelled) return;
        setPolicyError(classifyLegalFetchError(err));
      })
      .finally(() => {
        if (!cancelled) setPolicyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [nextStep, policyAttempt]);

  const legalDocs = extractRequiredLegalDocs(policies);

  const redirectAfterAuth = async (safeReturn?: string | null) => {
    const authState = await refreshAuth();
    let returnPlanIntent: string | null = null;
    if (safeReturn) {
      try {
        const parsed = new URL(safeReturn, window.location.origin);
        returnPlanIntent = readPlanIntentToken(parsed.searchParams.get("plan_intent"));
      } catch {
        returnPlanIntent = null;
      }
    }
    const directNext =
      safeReturn &&
      safeReturn !== "/" &&
      !safeReturn.startsWith("/login?") &&
      !safeReturn.startsWith("/register?")
        ? safeReturn
        : null;
    const activeIntent = returnPlanIntent ?? readPlanIntentToken();
    const dest = resolvePostAuthDestination({
      safeNext: directNext,
      planIntent: activeIntent,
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
    await navigate({ to: "/", search: dest.search as never });
  };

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
          const safeReturn = safeNextPath((result as { return_path?: string }).return_path);
          await redirectAfterAuth(safeReturn);
          return;
        }
        setNextStep(result.next);
        setChallenge(result.challenge ?? "");
      } catch (err) {
        setError(formatApiError(err));
      }
    })();
  }, [navigate, refreshAuth]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFinishInline = async (event: FormEvent) => {
    event.preventDefault();
    if (!agreeTerms || !legalDocs.ready || !legalDocs.terms || !legalDocs.privacy) {
      setError("请勾选同意生效中的服务条款与隐私告知。");
      return;
    }
    if (nextStep === "supply_email") {
      const cleanedEmail = email.trim();
      if (!cleanedEmail || !isValidEmail(cleanedEmail)) {
        setError("请输入有效的电子邮箱地址。");
        return;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await finishSocialSignup({
        challenge,
        terms_id: legalDocs.terms.id,
        privacy_id: legalDocs.privacy.id,
        marketing: false,
        ...(nextStep === "supply_email" ? { email: email.trim() } : {}),
      });
      if (res.next === "complete") {
        await redirectAfterAuth(null);
        return;
      }
      setNextStep(res.next);
      setChallenge(res.challenge ?? "");
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (nextStep === "mfa" || nextStep === "closure_challenge") {
    return (
      <AuthNextStepView
        nextState={nextStep}
        challenge={challenge}
        error={error}
        submitting={submitting}
        onSubmitMfa={async (code) => {
          setError(null);
          setSubmitting(true);
          try {
            const res = await verifyMfaLogin(challenge, code);
            if (res.next === "complete") {
              await redirectAfterAuth(null);
              return;
            }
            setNextStep(res.next);
            setChallenge(res.challenge ?? "");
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
              challenge,
              terms_id: input.termsId,
              privacy_id: input.privacyId,
              marketing: input.marketing,
              ...(input.email ? { email: input.email } : {}),
            });
            if (res.next === "complete") {
              await redirectAfterAuth(null);
              return;
            }
            setNextStep(res.next);
            setChallenge(res.challenge ?? "");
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
            const res = await cancelAccountClosure(challenge);
            if (res.next === "complete") {
              await redirectAfterAuth(null);
              return;
            }
            setNextStep(res.next);
            setChallenge(res.challenge ?? "");
          } catch (err) {
            setError(formatApiError(err));
          } finally {
            setSubmitting(false);
          }
        }}
        onReset={() => {
          void navigate({ to: "/login", replace: true });
        }}
      />
    );
  }

  if (nextStep === "consent" || nextStep === "supply_email") {
    return (
      <AuthLayout
        mode="security"
        title={nextStep === "supply_email" ? "补充邮箱完成授权" : "确认服务条款"}
        subtitle="确认服务条款后即可完成账号创建。"
      >
        <form className="space-y-4" onSubmit={handleFinishInline} noValidate>
          <LegalPolicyStatusNotice
            loading={policyLoading}
            error={policyError}
            versionChanged={policyVersionChanged}
            errorTitle="暂时无法加载协议"
            onRetry={() => {
              setPolicyError(null);
              setError(null);
              setPolicyAttempt((count) => count + 1);
            }}
          />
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
              onChange={(e) => {
                setAgreeTerms(e.target.checked);
                if (e.target.checked) setPolicyVersionChanged(false);
              }}
            />
            <span>我已阅读并同意服务条款与隐私告知。</span>
          </label>
          <Button
            type="submit"
            variant="primary"
            fullWidth
            pending={submitting}
            disabled={!legalDocs.ready}
          >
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
    <AuthLayout mode="security" title="GitHub 登录" subtitle="正在完成账号验证，请稍候。">
      <div className="space-y-4">
        {nextStep === "link_required" ? (
          <Alert tone="warn" title="需要手动绑定">
            检测到同邮箱账号，系统不会自动合并。请先登录原账号，再在「安全与登录」中主动绑定 GitHub。
          </Alert>
        ) : nextStep === "verify_email" ? (
          <Alert tone="info" title="请先验证电子邮箱">
            我们已向您的邮箱发送验证邮件，请打开收件箱点击确认链接后再继续登录。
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
