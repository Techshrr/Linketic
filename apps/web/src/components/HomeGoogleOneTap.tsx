import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  X,
  isGoogleOneTapPageEnabled,
  isOneTapSuppressed,
  setOneTapSuppressCookie,
} from "@linketic/ui";
import {
  fetchPublicMeta,
  isLocalHostname,
  isLocalOriginUrl,
  resolveSafeAppOrigin,
  type PublicMetaConfig,
} from "../lib/meta";
import {
  fetchAuthSession,
  getAuthSessionSnapshot,
  getDashboardHref,
  notifyAuthSessionChanged,
  useAuthSession,
} from "../lib/session";

const GOOGLE_GIS_SCRIPT_SRC = "https://accounts.google.com/gsi/client";
const ONETAP_ANCHOR_ID = "lk-web-onetap-anchor";
const GIS_LOAD_TIMEOUT_MS = 15_000;
const TOAST_AUTO_HIDE_MS = 5_000;
const PLAN_INTENT_TOKEN_RE = /^[A-Za-z0-9._-]{16,256}$/;

const CHALLENGE_NEXT_STEPS = new Set([
  "consent",
  "mfa",
  "supply_email",
  "closure_challenge",
  "link_required",
  "verify_email",
]);

interface GoogleCredentialResponse {
  credential?: string;
}

export interface GooglePromptMomentNotification {
  isDismissedMoment?: () => boolean;
  isSkippedMoment?: () => boolean;
  getDismissedReason?: () => string;
}

/**
 * 判定 Google One Tap moment 回调是否应作废当前事务：
 * - credential_returned 是凭据回调前的正常关闭信号，绝不能清空活动事务；
 * - skipped 或其他原因的 dismissed 才作废当前未消费事务。
 */
export function shouldClearOneTapTransaction(
  notification: GooglePromptMomentNotification | undefined,
): boolean {
  if (!notification) return false;
  if (notification.isSkippedMoment?.()) return true;
  if (notification.isDismissedMoment?.()) {
    const reason =
      typeof notification.getDismissedReason === "function"
        ? notification.getDismissedReason()
        : "";
    return reason !== "credential_returned";
  }
  return false;
}

interface GoogleGisIdApi {
  initialize: (cfg: {
    client_id: string;
    nonce?: string;
    callback: (resp: GoogleCredentialResponse) => void;
    auto_select?: boolean;
    cancel_on_tap_outside?: boolean;
    prompt_parent_id?: string;
  }) => void;
  prompt: (momentListener?: (notification: GooglePromptMomentNotification) => void) => void;
  cancel?: () => void;
}

interface GoogleWindow extends Window {
  google?: {
    accounts?: {
      id?: GoogleGisIdApi;
    };
  };
}

let gisScriptPromise: Promise<void> | null = null;
// 单文档仅调用一次 gisId.initialize，同时绑定初始化时的 nonce 与 prompt_parent_id，防止二次触发沿用旧配置或死锁
let gisInitializedClientId: string | null = null;
let gisInitializedNonce: string | null = null;
let gisInitializedPromptParentId: string | null = null;
let activeCredentialCallback: ((resp: GoogleCredentialResponse) => void) | null = null;

function isGisReady(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as GoogleWindow).google?.accounts?.id);
}

function loadGoogleGisScript(): Promise<void> {
  if (isGisReady()) return Promise.resolve();
  if (typeof document === "undefined") {
    return Promise.reject(new Error("unavailable"));
  }
  if (gisScriptPromise) return gisScriptPromise;

  gisScriptPromise = new Promise<void>((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>(
      `script[src="${GOOGLE_GIS_SCRIPT_SRC}"]`,
    );
    if (script && (script.dataset.gisStatus === "error" || script.dataset.gisStatus === "loaded")) {
      try {
        script.remove();
      } catch {
        // 忽略移除异常
      }
      script = null;
    }

    let settled = false;
    let timer: number | null = null;

    const cleanup = (target: HTMLScriptElement) => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      target.removeEventListener("load", onLoad);
      target.removeEventListener("error", onError);
    };

    const fail = (target: HTMLScriptElement) => {
      if (settled) return;
      settled = true;
      target.dataset.gisStatus = "error";
      cleanup(target);
      try {
        target.remove();
      } catch {
        // 忽略移除异常
      }
      gisScriptPromise = null;
      reject(new Error("gis_load_failed"));
    };

    const onLoad = () => {
      if (settled || !script) return;
      if (!isGisReady()) {
        fail(script);
        return;
      }
      settled = true;
      script.dataset.gisStatus = "loaded";
      cleanup(script);
      gisScriptPromise = null;
      resolve();
    };

    const onError = () => {
      if (settled || !script) return;
      fail(script);
    };

    if (!script) {
      script = document.createElement("script");
      script.src = GOOGLE_GIS_SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.dataset.gisStatus = "loading";
      script.addEventListener("load", onLoad);
      script.addEventListener("error", onError);
      document.head.appendChild(script);
    } else {
      script.dataset.gisStatus = "loading";
      script.addEventListener("load", onLoad);
      script.addEventListener("error", onError);
    }

    timer = window.setTimeout(() => {
      if (script) fail(script);
    }, GIS_LOAD_TIMEOUT_MS);
  });

  return gisScriptPromise;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lk-onetap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function encodeBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function readSafePlanIntentFromUrl(): string {
  if (typeof window === "undefined") return "";
  try {
    const raw = new URLSearchParams(window.location.search).get("plan_intent")?.trim() ?? "";
    return PLAN_INTENT_TOKEN_RE.test(raw) ? raw : "";
  } catch {
    return "";
  }
}

interface SocialStartResponse {
  transaction?: string;
  nonce?: string;
}

interface GoogleCredentialResult {
  next?: string;
  challenge?: string;
  default_workspace_slug?: string;
}

export interface HomeGoogleOneTapProps {
  appOrigin: string;
}

/**
 * 官网首页 Google One Tap 一键登录浮窗（静默增强通道）：
 * - 严格遵循 google_onetap_pages 与 lk_onetap_suppress 抑制 Cookie
 * - 单文档仅 initialize 一次（auto_select: false），卸载后忽略任何迟到回调
 * - 绝不向控制台输出凭据或令牌；保留 #onetap= 接力与 plan_intent
 */
export function HomeGoogleOneTap({ appOrigin }: HomeGoogleOneTapProps) {
  const [effectiveAppOrigin, setEffectiveAppOrigin] = useState(appOrigin);
  const [originReady, setOriginReady] = useState(false);
  const [portalReady, setPortalReady] = useState(false);
  const [meta, setMeta] = useState<PublicMetaConfig | null>(null);
  const [toastHref, setToastHref] = useState<string | null>(null);
  const [toastOpen, setToastOpen] = useState(false);

  const startedRef = useRef(false);
  const promptedRef = useRef(false);
  const mountedRef = useRef(true);
  const activeTxRef = useRef<{
    transaction: string;
    csrf: string;
    planIntent: string;
    consumed: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    setEffectiveAppOrigin(resolveSafeAppOrigin(appOrigin));
    setOriginReady(true);
    setPortalReady(true);
    return () => {
      mountedRef.current = false;
      activeCredentialCallback = null;
    };
  }, [appOrigin]);

  useEffect(() => {
    let cancelled = false;
    void fetchPublicMeta().then((data) => {
      if (cancelled || !data) return;
      setMeta(data);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const { session, loaded, status } = useAuthSession(originReady ? effectiveAppOrigin : "");

  const base = effectiveAppOrigin.trim().replace(/\/+$/, "");
  const isBlockedLocalOrigin =
    typeof window !== "undefined" &&
    !isLocalHostname(window.location.hostname) &&
    isLocalOriginUrl(base);

  // 若另一标签页已登录，立即撤下尚未完成的 One Tap 提示与交易状态
  useEffect(() => {
    if (!session.authenticated) return;
    activeTxRef.current = null;
    activeCredentialCallback = null;
    startedRef.current = false;
    promptedRef.current = false;
    try {
      (window as GoogleWindow).google?.accounts?.id?.cancel?.();
    } catch {
      // 静默降级
    }
  }, [session.authenticated]);

  const homeEnabled = isGoogleOneTapPageEnabled(meta, "home");
  const suppressed = originReady && isOneTapSuppressed();

  const canInitOneTap = Boolean(
    originReady &&
      portalReady &&
      base &&
      !isBlockedLocalOrigin &&
      loaded &&
      status === "ok" &&
      !session.authenticated &&
      !suppressed &&
      meta?.auth_mode === "live" &&
      meta?.google_enabled === true &&
      meta?.enable_google_onetap === true &&
      homeEnabled &&
      meta?.google_client_id?.trim(),
  );

  useEffect(() => {
    if (!canInitOneTap || startedRef.current || promptedRef.current) return;
    if (isOneTapSuppressed()) return;
    const clientId = meta?.google_client_id?.trim() ?? "";
    if (!clientId) return;

    startedRef.current = true;
    let cancelled = false;

    const showSuccessToast = (dashboardUrl: string) => {
      if (!mountedRef.current || cancelled) return;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToastHref(dashboardUrl);
      setToastOpen(true);
      toastTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setToastOpen(false);
        }
        toastTimerRef.current = null;
      }, TOAST_AUTO_HIDE_MS);
    };

    const run = async () => {
      try {
        await loadGoogleGisScript();
        if (cancelled || !mountedRef.current || isOneTapSuppressed()) {
          startedRef.current = false;
          return;
        }
        const gisId = (window as GoogleWindow).google?.accounts?.id;
        if (!gisId) {
          startedRef.current = false;
          return;
        }

        // 发起 One Tap 前向服务端强制核实一次最新登录态
        const freshBeforeStart = await fetchAuthSession(base, { force: true });
        const snapBeforeStart = getAuthSessionSnapshot(base);
        if (
          cancelled ||
          !mountedRef.current ||
          snapBeforeStart.status !== "ok" ||
          freshBeforeStart.authenticated ||
          isOneTapSuppressed()
        ) {
          startedRef.current = false;
          return;
        }

        const planIntent = readSafePlanIntentFromUrl();
        const returnPath = planIntent
          ? `/?plan_intent=${encodeURIComponent(planIntent)}`
          : "/";

        const bootRes = await fetch(`${base}/api/v1/auth/bootstrap`, {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json" },
        });
        if (!bootRes.ok || cancelled || !mountedRef.current) {
          startedRef.current = false;
          return;
        }
        const bootData = (await bootRes.json().catch(() => null)) as { csrf?: unknown } | null;
        const csrf = typeof bootData?.csrf === "string" ? bootData.csrf.trim() : "";
        if (!csrf || cancelled || !mountedRef.current) {
          startedRef.current = false;
          return;
        }

        const startRes = await fetch(`${base}/api/v1/auth/social/start`, {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-CSRF-Token": csrf,
            "Idempotency-Key": generateIdempotencyKey(),
          },
          body: JSON.stringify({
            provider: "google",
            intent: "login",
            return_path: returnPath,
          }),
        });
        if (!startRes.ok || cancelled || !mountedRef.current) {
          startedRef.current = false;
          return;
        }
        const started = (await startRes.json().catch(() => null)) as SocialStartResponse | null;
        const transaction =
          typeof started?.transaction === "string" ? started.transaction.trim() : "";
        const nonce = typeof started?.nonce === "string" ? started.nonce.trim() : "";
        if (!transaction || cancelled || !mountedRef.current) {
          startedRef.current = false;
          return;
        }

        // 展示浮窗前再次确认会话未被切换且未被抑制
        const snapBeforePrompt = getAuthSessionSnapshot(base);
        if (
          cancelled ||
          !mountedRef.current ||
          snapBeforePrompt.status !== "ok" ||
          snapBeforePrompt.session.authenticated ||
          isOneTapSuppressed()
        ) {
          startedRef.current = false;
          return;
        }

        const tx = { transaction, csrf, planIntent, consumed: false };
        activeTxRef.current = tx;
        activeCredentialCallback = (resp) => {
          if (cancelled || !mountedRef.current || tx.consumed) return;
          const credential = typeof resp?.credential === "string" ? resp.credential.trim() : "";
          if (!credential || activeTxRef.current !== tx) return;
          tx.consumed = true;
          activeTxRef.current = null;

          void (async () => {
            try {
              const credRes = await fetch(`${base}/api/v1/auth/google/credential`, {
                method: "POST",
                credentials: "include",
                headers: {
                  "Content-Type": "application/json",
                  Accept: "application/json",
                  "X-CSRF-Token": tx.csrf,
                  "Idempotency-Key": generateIdempotencyKey(),
                },
                body: JSON.stringify({
                  transaction: tx.transaction,
                  credential,
                  entry: "onetap",
                }),
              });
              if (!credRes.ok || cancelled || !mountedRef.current) return;
              const result = (await credRes.json().catch(() => null)) as GoogleCredentialResult | null;
              if (!result || typeof result.next !== "string" || cancelled || !mountedRef.current) {
                return;
              }

              if (result.next === "complete") {
                const latestSession = await fetchAuthSession(base, { force: true });
                if (cancelled || !mountedRef.current) return;
                const latestSnap = getAuthSessionSnapshot(base);
                const confirmed = latestSnap.status === "ok" && latestSession.authenticated;
                notifyAuthSessionChanged({
                  appOrigin: base,
                  skipRefetch: confirmed,
                });
                const targetSlug =
                  (confirmed ? latestSession.default_workspace_slug : undefined) ??
                  result.default_workspace_slug;
                const baseDashboard = getDashboardHref(base, targetSlug);
                const nextUrl = tx.planIntent
                  ? `${baseDashboard}${baseDashboard.includes("?") ? "&" : "?"}plan_intent=${encodeURIComponent(tx.planIntent)}`
                  : baseDashboard;
                showSuccessToast(nextUrl);
                return;
              }

              if (CHALLENGE_NEXT_STEPS.has(result.next)) {
                setOneTapSuppressCookie("handoff");
                const payload: Record<string, string> = { next: result.next };
                if (typeof result.challenge === "string" && result.challenge.trim()) {
                  payload.challenge = result.challenge.trim();
                }
                const encoded = encodeBase64Url(JSON.stringify(payload));
                const intentQuery = tx.planIntent
                  ? `?plan_intent=${encodeURIComponent(tx.planIntent)}`
                  : "";
                window.location.assign(`${base}/login${intentQuery}#onetap=${encoded}`);
              }
            } catch {
              // 静默降级，绝不输出凭据或制造红色控制台报错
            }
          })();
        };

        if (
          gisInitializedClientId === null ||
          gisInitializedClientId !== clientId ||
          gisInitializedNonce !== nonce ||
          gisInitializedPromptParentId !== ONETAP_ANCHOR_ID
        ) {
          gisId.initialize({
            client_id: clientId,
            nonce: nonce || undefined,
            auto_select: false,
            cancel_on_tap_outside: false,
            prompt_parent_id: ONETAP_ANCHOR_ID,
            callback: (resp) => {
              activeCredentialCallback?.(resp);
            },
          });
          gisInitializedClientId = clientId;
          gisInitializedNonce = nonce;
          gisInitializedPromptParentId = ONETAP_ANCHOR_ID;
        }

        promptedRef.current = true;
        gisId.prompt((notification) => {
          if (cancelled || !mountedRef.current) return;
          if (shouldClearOneTapTransaction(notification)) {
            // 不再因点击空白区/自动跳过/关闭写入跨子域 dismiss 自锁 Cookie；保留 credential_returned 竞态事务
            if (!tx.consumed && activeTxRef.current === tx) {
              activeTxRef.current = null;
            }
          }
        });
      } catch {
        startedRef.current = false;
        // 静默降级
      }
    };

    void run();
    return () => {
      cancelled = true;
      startedRef.current = false;
      promptedRef.current = false;
      activeTxRef.current = null;
      activeCredentialCallback = null;
      try {
        (window as GoogleWindow).google?.accounts?.id?.cancel?.();
      } catch {
        // 静默降级
      }
    };
  }, [canInitOneTap, meta?.google_client_id, base]);

  if (!portalReady || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <>
      <div id={ONETAP_ANCHOR_ID} className="lk-web-onetap-anchor" />
      {toastOpen && toastHref ? (
        <div
          className="lk-web-onetap-toast"
          role="status"
          aria-live="polite"
        >
          <span className="lk-web-onetap-toast-dot" aria-hidden="true" />
          <span className="lk-web-onetap-toast-text">已通过 Google 登录</span>
          <a href={toastHref} className="lk-btn lk-btn-primary lk-btn-sm lk-web-onetap-toast-cta">
            <span className="lk-btn-label">进入控制台</span>
          </a>
          <button
            type="button"
            className="lk-web-onetap-toast-close"
            aria-label="关闭登录提示"
            onClick={() => {
              if (toastTimerRef.current !== null) {
                window.clearTimeout(toastTimerRef.current);
                toastTimerRef.current = null;
              }
              setToastOpen(false);
            }}
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </>,
    document.body,
  );
}
