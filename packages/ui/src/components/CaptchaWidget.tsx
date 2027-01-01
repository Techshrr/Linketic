import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type CompositionEvent,
  type RefObject,
} from "react";
import { AlertCircle, CheckCircle2, RotateCcw } from "lucide-react";
import { cn } from "../utils/cn";

export type CaptchaProviderType =
  | "none"
  | "builtin"
  | "turnstile"
  | "recaptcha"
  | "hcaptcha"
  | "geetest";

export type CaptchaScene = "login" | "register" | "forgot_password" | "staff_login";

export interface CaptchaSubmission {
  provider: CaptchaProviderType;
  challenge_id?: string;
  answer?: string;
  token?: string;
  lot_number?: string;
  captcha_output?: string;
  pass_token?: string;
  gen_time?: string;
}

export interface CaptchaPrefetchedConfig {
  provider: CaptchaProviderType;
  enabled: boolean;
  siteKey?: string;
  captchaId?: string;
  recaptchaMode?: "v2" | "v3";
}

export interface CaptchaWidgetProps {
  scene: CaptchaScene;
  configEndpoint: string;
  challengeEndpoint: string;
  getHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  refreshKey?: number | string;
  disabled?: boolean;
  /** 校验失败红框态 */
  invalid?: boolean;
  /** 校验错误提示（简体中文） */
  error?: string;
  /** 递增时重新触发轻柔横向抖动 */
  shakeKey?: number;
  /** 透传内置验证码输入框 ref 以便外部聚焦 */
  inputRef?: RefObject<HTMLInputElement | null>;
  /** 可选预拉配置（传入后跳过组件内部重复请求，未确认启用时仍返回 null） */
  prefetchedConfig?: CaptchaPrefetchedConfig;
  onChange: (submission: CaptchaSubmission | null, ready: boolean) => void;
  onConfigLoaded?: (cfg: { provider: CaptchaProviderType; enabled: boolean }) => void;
  className?: string;
}

/** 统一清洗验证码输入：全角转半角 + 剥离上分号/空格/中文/符号 + 转大写 + 截取 4 位 */
function sanitizeCaptcha(raw: string): string {
  return raw.normalize("NFKC").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 4);
}

interface ParsedConfig {
  provider: CaptchaProviderType;
  enabled: boolean;
  siteKey: string;
  captchaId: string;
  recaptchaMode: "v2" | "v3";
}

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "light" | "dark";
      language?: string;
      size?: "normal" | "compact" | "flexible";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ) => string;
  remove?: (widgetId: string) => void;
  reset?: (widgetId: string) => void;
}

interface RecaptchaApi {
  ready: (cb: () => void) => void;
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "light" | "dark";
      hl?: string;
      size?: "normal" | "compact";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ) => number;
  reset?: (widgetId: number) => void;
  execute: (siteKey: string, options: { action: string }) => Promise<string>;
}

interface HCaptchaApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "light" | "dark";
      hl?: string;
      size?: "normal" | "compact";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ) => string;
  remove?: (widgetId: string) => void;
  reset?: (widgetId: string) => void;
}

interface GeetestResult {
  lot_number: string;
  captcha_output: string;
  pass_token: string;
  gen_time: string;
}

interface GeetestInstance {
  appendTo: (container: HTMLElement) => void;
  getValidate: () => GeetestResult | false | undefined;
  onReady?: (cb: () => void) => void;
  onSuccess: (cb: () => void) => void;
  onError: (cb: () => void) => void;
  onClose?: (cb: () => void) => void;
  destroy?: () => void;
  reset?: () => void;
}

type CaptchaWindow = Window & {
  turnstile?: TurnstileApi;
  grecaptcha?: RecaptchaApi;
  hcaptcha?: HCaptchaApi;
  initGeetest4?: (
    options: {
      captchaId: string;
      product?: string;
      language?: string;
      nativeButton?: { width: string; height: string };
      mask?: { outside?: boolean; bgColor?: string };
    },
    callback: (captchaObj: GeetestInstance) => void,
  ) => void;
};

const VALID_PROVIDERS = new Set<CaptchaProviderType>([
  "none",
  "builtin",
  "turnstile",
  "recaptcha",
  "hcaptcha",
  "geetest",
]);

const scriptPromises = new Map<string, Promise<void>>();
const inflightConfigRequests = new Map<string, Promise<ParsedConfig>>();

/** 预拉并去重解析指定场景的安全校验配置（供认证页并行预拉复用） */
export async function fetchCaptchaConfig(
  configEndpoint: string,
  scene: CaptchaScene,
  options?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<CaptchaPrefetchedConfig> {
  const reqUrl = appendSceneParam(configEndpoint, scene);
  const canDedupe = !options?.headers || Object.keys(options.headers).length === 0;
  let reqPromise = canDedupe ? inflightConfigRequests.get(reqUrl) : undefined;
  if (!reqPromise) {
    reqPromise = fetch(reqUrl, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json", ...(options?.headers ?? {}) },
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error("无法获取安全校验配置");
        }
        const json: unknown = await res.json();
        return parseConfigResponse(json, scene);
      })
      .finally(() => {
        if (canDedupe) {
          inflightConfigRequests.delete(reqUrl);
        }
      });
    if (canDedupe) {
      inflightConfigRequests.set(reqUrl, reqPromise);
    }
  }
  const signal = options?.signal;
  if (!signal) {
    return reqPromise;
  }
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return new Promise<CaptchaPrefetchedConfig>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    reqPromise!.then(
      (cfg) => {
        signal.removeEventListener("abort", onAbort);
        resolve(cfg);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function loadExternalScript(src: string): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.reject(new Error("当前环境不支持加载安全校验脚本"));
  }
  const existing = scriptPromises.get(src);
  if (existing) return existing;

  const found = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
  if (found && found.dataset.lkLoaded === "true") {
    return Promise.resolve();
  }
  if (found) {
    // 清理未完成加载且不在 promise 缓存中的旧脚本标签，避免点击「重试」永久卡死
    found.remove();
  }

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.defer = true;
    const onLoad = () => {
      script.dataset.lkLoaded = "true";
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      scriptPromises.delete(src);
      script.remove();
      reject(new Error("安全校验组件加载失败"));
    };
    const cleanup = () => {
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };
    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);
    document.head.appendChild(script);
  });

  scriptPromises.set(src, promise);
  return promise;
}

function appendSceneParam(endpoint: string, scene: CaptchaScene): string {
  if (/[?&]scene=/.test(endpoint)) {
    return endpoint;
  }
  const hashIndex = endpoint.indexOf("#");
  const base = hashIndex >= 0 ? endpoint.slice(0, hashIndex) : endpoint;
  const hash = hashIndex >= 0 ? endpoint.slice(hashIndex) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}scene=${encodeURIComponent(scene)}${hash}`;
}

function isNarrowViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < 360;
}

function readDomTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function parseProvider(value: unknown): CaptchaProviderType {
  if (typeof value === "string" && VALID_PROVIDERS.has(value as CaptchaProviderType)) {
    return value as CaptchaProviderType;
  }
  return "none";
}

function parseConfigResponse(raw: unknown, scene: CaptchaScene): ParsedConfig {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const provider = parseProvider(data.active_provider ?? data.provider);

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
          : "";

  const captchaId =
    typeof data.captcha_id === "string"
      ? data.captcha_id
      : typeof data.captchaId === "string"
        ? data.captchaId
        : "";

  const modeRaw = data.recaptcha_mode ?? data.recaptchaMode;
  const recaptchaMode: "v2" | "v3" = modeRaw === "v3" ? "v3" : "v2";

  return { provider, enabled, siteKey, captchaId, recaptchaMode };
}

export function CaptchaWidget({
  scene,
  configEndpoint,
  challengeEndpoint,
  getHeaders,
  refreshKey,
  disabled = false,
  invalid = false,
  error,
  shakeKey,
  inputRef: externalInputRef,
  prefetchedConfig,
  onChange,
  onConfigLoaded,
  className,
}: CaptchaWidgetProps) {
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const containerRef = useRef<HTMLDivElement>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const onChangeRef = useRef(onChange);
  const onConfigLoadedRef = useRef(onConfigLoaded);
  const getHeadersRef = useRef(getHeaders);
  const prevRefreshKeyRef = useRef(refreshKey);
  const prevShakeKeyRef = useRef(shakeKey);

  const assignInputRef = useCallback(
    (el: HTMLInputElement | null) => {
      localInputRef.current = el;
      if (externalInputRef) {
        externalInputRef.current = el;
      }
    },
    [externalInputRef],
  );

  onChangeRef.current = onChange;
  onConfigLoadedRef.current = onConfigLoaded;
  getHeadersRef.current = getHeaders;

  const [shaking, setShaking] = useState(false);

  useEffect(() => {
    if (shakeKey === undefined || shakeKey === prevShakeKeyRef.current) return;
    prevShakeKeyRef.current = shakeKey;
    if (shakeKey <= 0) return;
    setShaking(false);
    const raf = requestAnimationFrame(() => {
      setShaking(true);
    });
    const timer = window.setTimeout(() => {
      setShaking(false);
    }, 360);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [shakeKey]);

  const [config, setConfig] = useState<ParsedConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configReloadTick, setConfigReloadTick] = useState(0);

  // 内置图形验证码状态
  const [challengeId, setChallengeId] = useState<string>("");
  const [svgDataUri, setSvgDataUri] = useState<string>("");
  const [imgLoaded, setImgLoaded] = useState(false);
  const [answer, setAnswer] = useState<string>("");
  const [challengeLoading, setChallengeLoading] = useState(false);
  const [challengeError, setChallengeError] = useState<string | null>(null);

  // 第三方验证状态
  const [providerError, setProviderError] = useState<string | null>(null);
  const [providerLoading, setProviderLoading] = useState(false);
  const [providerVerified, setProviderVerified] = useState(false);
  const [providerRetryTick, setProviderRetryTick] = useState(0);
  const [theme, setTheme] = useState<"light" | "dark">(() => readDomTheme());
  const themeRef = useRef<"light" | "dark">(theme);
  themeRef.current = theme;

  const challengeReqSeqRef = useRef(0);
  const challengeAbortRef = useRef<AbortController | null>(null);
  const hasVerifiedTokenRef = useRef(false);
  const mountedThemeRef = useRef<"light" | "dark">(theme);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const hcaptchaWidgetIdRef = useRef<string | null>(null);
  const recaptchaWidgetIdRef = useRef<number | null>(null);
  const geetestInstanceRef = useRef<GeetestInstance | null>(null);

  // 监听明暗主题变化，使第三方组件自适应
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      const next = readDomTheme();
      setTheme((prev) => (prev === next ? prev : next));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  const hasPrefetchedConfig = prefetchedConfig !== undefined;
  const prefetchedProvider = prefetchedConfig?.provider;
  const prefetchedEnabled = prefetchedConfig?.enabled;
  const prefetchedSiteKey = prefetchedConfig?.siteKey ?? "";
  const prefetchedCaptchaId = prefetchedConfig?.captchaId ?? "";
  const prefetchedRecaptchaMode: "v2" | "v3" =
    prefetchedConfig?.recaptchaMode === "v3" ? "v3" : "v2";

  // 切换场景或配置端点时清理未完成 challenge 请求
  useEffect(() => {
    return () => {
      challengeAbortRef.current?.abort();
      challengeAbortRef.current = null;
    };
  }, []);

  // 拉取配置（若外部传入 prefetchedConfig 则跳过重复请求；未确认启用前保持静默，不渲染标题或骨架屏）
  useEffect(() => {
    let cancelled = false;
    setConfigError(null);
    hasVerifiedTokenRef.current = false;
    setProviderVerified(false);

    if (hasPrefetchedConfig && configReloadTick === 0) {
      const normalized: ParsedConfig = {
        provider: parseProvider(prefetchedProvider),
        enabled: Boolean(prefetchedEnabled) && parseProvider(prefetchedProvider) !== "none",
        siteKey: prefetchedSiteKey,
        captchaId: prefetchedCaptchaId,
        recaptchaMode: prefetchedRecaptchaMode,
      };
      setConfig(normalized);
      onConfigLoadedRef.current?.({
        provider: normalized.provider,
        enabled: normalized.enabled,
      });
      if (!normalized.enabled || normalized.provider === "none") {
        onChangeRef.current(null, true);
      } else {
        onChangeRef.current(null, false);
      }
      return;
    }

    // scene/endpoint 变更先清旧配置，防止旧场景组件闪现或误发 challenge 请求
    setConfig(null);
    onChangeRef.current(null, false);

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId =
      controller !== null
        ? window.setTimeout(() => {
            controller.abort();
          }, 10000)
        : undefined;

    const load = async () => {
      try {
        const extraHeaders = getHeadersRef.current ? await getHeadersRef.current() : {};
        const parsed = await fetchCaptchaConfig(configEndpoint, scene, {
          headers: extraHeaders,
          signal: controller?.signal,
        });
        if (cancelled) return;
        const normalized: ParsedConfig = {
          provider: parseProvider(parsed.provider),
          enabled: Boolean(parsed.enabled) && parseProvider(parsed.provider) !== "none",
          siteKey: parsed.siteKey ?? "",
          captchaId: parsed.captchaId ?? "",
          recaptchaMode: parsed.recaptchaMode === "v3" ? "v3" : "v2",
        };
        setConfig(normalized);
        onConfigLoadedRef.current?.({
          provider: normalized.provider,
          enabled: normalized.enabled,
        });
        if (!normalized.enabled || normalized.provider === "none") {
          onChangeRef.current(null, true);
        } else {
          onChangeRef.current(null, false);
        }
      } catch {
        if (cancelled) return;
        setConfig(null);
        setConfigError("无法加载安全校验配置，请重试。");
        onChangeRef.current(null, false);
      } finally {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      controller?.abort();
    };
  }, [
    configEndpoint,
    scene,
    configReloadTick,
    hasPrefetchedConfig,
    prefetchedProvider,
    prefetchedEnabled,
    prefetchedSiteKey,
    prefetchedCaptchaId,
    prefetchedRecaptchaMode,
  ]);

  // 拉取内置图形验证码（带请求序号与 AbortController 防并发乱序及卸载泄漏）
  const fetchChallenge = useCallback(async () => {
    const seq = ++challengeReqSeqRef.current;
    challengeAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    challengeAbortRef.current = controller;

    setChallengeLoading(true);
    setChallengeError(null);
    setImgLoaded(false);
    isComposingRef.current = false;
    setAnswer("");
    hasVerifiedTokenRef.current = false;
    onChangeRef.current(null, false);

    try {
      const extraHeaders = getHeadersRef.current ? await getHeadersRef.current() : {};
      if (controller?.signal.aborted || challengeReqSeqRef.current !== seq) return;
      const res = await fetch(challengeEndpoint, {
        method: "POST",
        credentials: "same-origin",
        signal: controller?.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({ scene }),
      });
      if (!res.ok) {
        throw new Error("验证码获取失败");
      }
      const data = (await res.json()) as Record<string, unknown>;
      if (controller?.signal.aborted || challengeReqSeqRef.current !== seq) return;
      const id =
        typeof data.challenge_id === "string"
          ? data.challenge_id
          : typeof data.challengeId === "string"
            ? data.challengeId
            : "";
      const uri =
        typeof data.svg_data_uri === "string"
          ? data.svg_data_uri
          : typeof data.svgDataUri === "string"
            ? data.svgDataUri
            : "";
      if (!id || !uri) {
        throw new Error("验证码响应无效");
      }
      setChallengeId(id);
      setSvgDataUri(uri);
    } catch {
      if (controller?.signal.aborted || challengeReqSeqRef.current !== seq) return;
      setChallengeId("");
      setSvgDataUri("");
      setChallengeError("图形验证码加载失败，请点击重试。");
    } finally {
      if (!controller?.signal.aborted && challengeReqSeqRef.current === seq) {
        setChallengeLoading(false);
      }
    }
  }, [challengeEndpoint, scene]);

  // builtin 模式初始化
  useEffect(() => {
    if (!config || !config.enabled || config.provider !== "builtin") return;
    void fetchChallenge();
  }, [config, fetchChallenge]);

  // 主题变化策略：GeeTest 与 reCAPTCHA v3 不因主题重建；
  // Turnstile/hCaptcha/reCAPTCHA v2 若已通过验证持有 token，切主题时保留不清空；仅未验证时重建
  useEffect(() => {
    if (!config || !config.enabled) return;
    const isThemeAwareWidget =
      config.provider === "turnstile" ||
      config.provider === "hcaptcha" ||
      (config.provider === "recaptcha" && config.recaptchaMode !== "v3");
    if (!isThemeAwareWidget) return;
    if (mountedThemeRef.current === theme) return;
    if (hasVerifiedTokenRef.current) return;
    setProviderRetryTick((t) => t + 1);
  }, [theme, config]);

  // 响应外部 refreshKey 变更（优先原地 reset 复用实例，避免闪烁与浮层残留）
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return;
    prevRefreshKeyRef.current = refreshKey;
    if (!config || !config.enabled) return;
    if (config.provider === "builtin") {
      void fetchChallenge();
      return;
    }
    if (config.provider === "none") return;

    const win = window as CaptchaWindow;
    hasVerifiedTokenRef.current = false;
    setProviderVerified(false);
    setProviderError(null);
    onChangeRef.current(null, false);

    try {
      if (config.provider === "turnstile" && turnstileWidgetIdRef.current && win.turnstile?.reset) {
        win.turnstile.reset(turnstileWidgetIdRef.current);
        return;
      }
      if (config.provider === "hcaptcha" && hcaptchaWidgetIdRef.current && win.hcaptcha?.reset) {
        win.hcaptcha.reset(hcaptchaWidgetIdRef.current);
        return;
      }
      if (
        config.provider === "recaptcha" &&
        config.recaptchaMode !== "v3" &&
        recaptchaWidgetIdRef.current !== null &&
        win.grecaptcha?.reset
      ) {
        win.grecaptcha.reset(recaptchaWidgetIdRef.current);
        return;
      }
      if (config.provider === "geetest" && geetestInstanceRef.current?.reset) {
        geetestInstanceRef.current.reset();
        return;
      }
    } catch {
      // reset 失败时回退重建
    }
    setProviderRetryTick((t) => t + 1);
  }, [refreshKey, config, fetchChallenge]);

  // 第三方验证组件加载与渲染
  useEffect(() => {
    if (!config || !config.enabled || config.provider === "none" || config.provider === "builtin") {
      return;
    }

    let cancelled = false;
    let cleanupWidget: (() => void) | undefined;
    let readyTimeoutId: number | undefined;
    let v3KeepAliveTimer: number | undefined;
    const container = containerRef.current;
    if (container) container.innerHTML = "";

    const activeTheme = themeRef.current;
    mountedThemeRef.current = activeTheme;
    const compactSize = isNarrowViewport() ? "compact" : "normal";

    hasVerifiedTokenRef.current = false;
    setProviderVerified(false);
    turnstileWidgetIdRef.current = null;
    hcaptchaWidgetIdRef.current = null;
    recaptchaWidgetIdRef.current = null;
    geetestInstanceRef.current = null;

    setProviderError(null);
    setProviderLoading(true);
    onChangeRef.current(null, false);

    const win = window as CaptchaWindow;

    const mount = async () => {
      let deferLoadingEnd = false;
      try {
        if (config.provider === "turnstile") {
          if (!config.siteKey) throw new Error("验证站点密钥未配置");
          await loadExternalScript(
            "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
          );
          if (cancelled || !containerRef.current || !win.turnstile) return;
          const widgetId = win.turnstile.render(containerRef.current, {
            sitekey: config.siteKey,
            theme: activeTheme,
            language: "zh-cn",
            size: "flexible",
            callback: (token) => {
              if (cancelled) return;
              const ok = Boolean(token);
              hasVerifiedTokenRef.current = ok;
              setProviderVerified(ok);
              setProviderError(null);
              onChangeRef.current({ provider: "turnstile", token }, ok);
            },
            "expired-callback": () => {
              if (cancelled) return;
              hasVerifiedTokenRef.current = false;
              setProviderVerified(false);
              onChangeRef.current(null, false);
              setProviderError("验证已过期，请重新完成验证。");
            },
            "error-callback": () => {
              if (cancelled) return;
              hasVerifiedTokenRef.current = false;
              setProviderVerified(false);
              onChangeRef.current(null, false);
              setProviderError("验证加载异常，请重试。");
            },
          });
          turnstileWidgetIdRef.current = widgetId;
          cleanupWidget = () => {
            turnstileWidgetIdRef.current = null;
            try {
              win.turnstile?.remove?.(widgetId);
            } catch {
              // 忽略卸载清理异常
            }
          };
        } else if (config.provider === "recaptcha") {
          if (!config.siteKey) throw new Error("验证站点密钥未配置");
          const scriptUrl =
            config.recaptchaMode === "v3"
              ? `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(config.siteKey)}&hl=zh-CN`
              : "https://www.google.com/recaptcha/api.js?render=explicit&hl=zh-CN";
          await loadExternalScript(scriptUrl);
          if (cancelled || !win.grecaptcha) return;

          const runRecaptchaV3 = async () => {
            const token = await win.grecaptcha?.execute(config.siteKey, { action: scene });
            if (cancelled) return;
            const ok = Boolean(token);
            hasVerifiedTokenRef.current = ok;
            setProviderVerified(ok);
            setProviderError(null);
            onChangeRef.current(
              token ? { provider: "recaptcha", token } : null,
              ok,
            );
          };

          await new Promise<void>((resolve, reject) => {
            win.grecaptcha?.ready(() => {
              if (cancelled) {
                resolve();
                return;
              }
              if (config.recaptchaMode === "v3") {
                runRecaptchaV3()
                  .then(() => {
                    if (!cancelled) {
                      // reCAPTCHA v3 token 有效期约 2 分钟，每 90 秒自动保鲜一次
                      v3KeepAliveTimer = window.setInterval(() => {
                        void runRecaptchaV3().catch(() => {
                          if (!cancelled) {
                            hasVerifiedTokenRef.current = false;
                            setProviderVerified(false);
                            onChangeRef.current(null, false);
                            setProviderError("无感验证续期失败，请点击重新验证。");
                          }
                        });
                      }, 90_000);
                    }
                    resolve();
                  })
                  .catch(() => reject(new Error("reCAPTCHA 验证失败")));
              } else if (containerRef.current) {
                const widgetId = win.grecaptcha?.render(containerRef.current, {
                  sitekey: config.siteKey,
                  theme: activeTheme,
                  hl: "zh-CN",
                  size: compactSize,
                  callback: (token) => {
                    if (cancelled) return;
                    const ok = Boolean(token);
                    hasVerifiedTokenRef.current = ok;
                    setProviderVerified(ok);
                    setProviderError(null);
                    onChangeRef.current({ provider: "recaptcha", token }, ok);
                  },
                  "expired-callback": () => {
                    if (cancelled) return;
                    hasVerifiedTokenRef.current = false;
                    setProviderVerified(false);
                    onChangeRef.current(null, false);
                    setProviderError("验证已过期，请重新完成验证。");
                  },
                  "error-callback": () => {
                    if (cancelled) return;
                    hasVerifiedTokenRef.current = false;
                    setProviderVerified(false);
                    onChangeRef.current(null, false);
                    setProviderError("验证加载异常，请重试。");
                  },
                });
                if (typeof widgetId === "number") {
                  recaptchaWidgetIdRef.current = widgetId;
                }
                cleanupWidget = () => {
                  const id = recaptchaWidgetIdRef.current;
                  recaptchaWidgetIdRef.current = null;
                  if (id !== null) {
                    try {
                      win.grecaptcha?.reset?.(id);
                    } catch {
                      // 忽略卸载清理异常
                    }
                  }
                };
                resolve();
              } else {
                resolve();
              }
            });
          });
        } else if (config.provider === "hcaptcha") {
          if (!config.siteKey) throw new Error("验证站点密钥未配置");
          await loadExternalScript(
            "https://js.hcaptcha.com/1/api.js?render=explicit&hl=zh-CN",
          );
          if (cancelled || !containerRef.current || !win.hcaptcha) return;
          const widgetId = win.hcaptcha.render(containerRef.current, {
            sitekey: config.siteKey,
            theme: activeTheme,
            hl: "zh-CN",
            size: compactSize,
            callback: (token) => {
              if (cancelled) return;
              const ok = Boolean(token);
              hasVerifiedTokenRef.current = ok;
              setProviderVerified(ok);
              setProviderError(null);
              onChangeRef.current({ provider: "hcaptcha", token }, ok);
            },
            "expired-callback": () => {
              if (cancelled) return;
              hasVerifiedTokenRef.current = false;
              setProviderVerified(false);
              onChangeRef.current(null, false);
              setProviderError("验证已过期，请重新完成验证。");
            },
            "error-callback": () => {
              if (cancelled) return;
              hasVerifiedTokenRef.current = false;
              setProviderVerified(false);
              onChangeRef.current(null, false);
              setProviderError("验证加载异常，请重试。");
            },
          });
          hcaptchaWidgetIdRef.current = widgetId;
          cleanupWidget = () => {
            hcaptchaWidgetIdRef.current = null;
            try {
              win.hcaptcha?.remove?.(widgetId);
            } catch {
              // 忽略卸载清理异常
            }
          };
        } else if (config.provider === "geetest") {
          if (!config.captchaId) throw new Error("极验参数未配置");
          await loadExternalScript("https://static.geetest.com/v4/gt4.js");
          if (cancelled || !containerRef.current || !win.initGeetest4) return;
          deferLoadingEnd = true;
          let instance: GeetestInstance | null = null;
          let settled = false;
          const finishLoading = () => {
            if (settled || cancelled) return;
            settled = true;
            if (readyTimeoutId !== undefined) {
              window.clearTimeout(readyTimeoutId);
              readyTimeoutId = undefined;
            }
            setProviderLoading(false);
          };
          readyTimeoutId = window.setTimeout(finishLoading, 10_000);

          win.initGeetest4(
            {
              captchaId: config.captchaId,
              product: "popup",
              language: "zho",
              nativeButton: { width: "100%", height: "44px" },
              mask: { outside: true, bgColor: "rgba(9, 9, 11, 0.45)" },
            },
            (captchaObj) => {
              if (cancelled || !containerRef.current) {
                captchaObj.destroy?.();
                return;
              }
              instance = captchaObj;
              geetestInstanceRef.current = captchaObj;
              // 必须在 appendTo 之前注册回调，避免脚本命中缓存同步就绪时丢失 onReady 导致卡在加载态
              if (typeof captchaObj.onReady === "function") {
                captchaObj.onReady(() => {
                  finishLoading();
                });
              }
              captchaObj.onSuccess(() => {
                if (cancelled) return;
                const result = captchaObj.getValidate();
                if (result && result.lot_number) {
                  hasVerifiedTokenRef.current = true;
                  setProviderVerified(true);
                  setProviderError(null);
                  onChangeRef.current(
                    {
                      provider: "geetest",
                      lot_number: result.lot_number,
                      captcha_output: result.captcha_output,
                      pass_token: result.pass_token,
                      gen_time: result.gen_time,
                    },
                    true,
                  );
                } else {
                  hasVerifiedTokenRef.current = false;
                  setProviderVerified(false);
                  onChangeRef.current(null, false);
                }
              });
              captchaObj.onError(() => {
                if (cancelled) return;
                finishLoading();
                hasVerifiedTokenRef.current = false;
                setProviderVerified(false);
                onChangeRef.current(null, false);
                setProviderError("验证服务异常，请点击重试");
              });
              captchaObj.appendTo(containerRef.current);
            },
          );
          cleanupWidget = () => {
            settled = true;
            if (readyTimeoutId !== undefined) {
              window.clearTimeout(readyTimeoutId);
              readyTimeoutId = undefined;
            }
            geetestInstanceRef.current = null;
            try {
              instance?.destroy?.();
            } catch {
              // 忽略卸载清理异常
            }
          };
        }
      } catch {
        deferLoadingEnd = false;
        if (!cancelled) {
          hasVerifiedTokenRef.current = false;
          setProviderVerified(false);
          onChangeRef.current(null, false);
          setProviderError("安全校验加载失败，请检查网络或点击重试");
        }
      } finally {
        if (!cancelled && !deferLoadingEnd) {
          setProviderLoading(false);
        }
      }
    };

    void mount();

    return () => {
      cancelled = true;
      if (readyTimeoutId !== undefined) window.clearTimeout(readyTimeoutId);
      if (v3KeepAliveTimer !== undefined) window.clearInterval(v3KeepAliveTimer);
      cleanupWidget?.();
      hasVerifiedTokenRef.current = false;
      if (container) container.innerHTML = "";
    };
  }, [config, scene, providerRetryTick]);

  // 加载配置失败（明确给出重试入口，绝不死锁在 loading 态）
  if (configError) {
    return (
      <div className={cn("lk-captcha", className)} role="alert">
        <span className="lk-field-label">安全校验</span>
        <div className="lk-captcha-error-row">
          <span className="lk-field-error lk-captcha-error">
            <AlertCircle size={14} strokeWidth={1.8} className="lk-icon" aria-hidden="true" />
            <span>{configError.replace(/。$/, "")}</span>
          </span>
          <button
            type="button"
            className="lk-captcha-refresh"
            disabled={disabled}
            onClick={() => setConfigReloadTick((t) => t + 1)}
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  // 尚未拿到配置：严禁在确认启用前渲染「安全校验」标题或骨架屏
  if (!config) {
    return null;
  }

  // 未启用或 none：不渲染任何占位
  if (!config.enabled || config.provider === "none") {
    return null;
  }

  // 内置图形验证码（容器锁高 + SVG 淡入 + 中文 IME 严格清洗防 B'G'）
  if (config.provider === "builtin") {
    const emitAnswer = (cleaned: string) => {
      const ready = Boolean(challengeId) && cleaned.length === 4;
      onChangeRef.current(
        cleaned
          ? { provider: "builtin", challenge_id: challengeId, answer: cleaned }
          : null,
        ready,
      );
    };

    const applySanitized = (raw: string) => {
      const cleaned = sanitizeCaptcha(raw);
      setAnswer(cleaned);
      emitAnswer(cleaned);
      return cleaned;
    };

    const handleCompositionStart = () => {
      isComposingRef.current = true;
    };

    const handleCompositionUpdate = (event: CompositionEvent<HTMLInputElement>) => {
      const cleaned = sanitizeCaptcha(event.currentTarget.value);
      if (cleaned.length === 4) {
        isComposingRef.current = false;
        setAnswer(cleaned);
        emitAnswer(cleaned);
      }
    };

    const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
      isComposingRef.current = false;
      applySanitized(event.currentTarget.value);
    };

    const handleAnswerChange = (raw: string, nativeIsComposing: boolean) => {
      if (isComposingRef.current || nativeIsComposing) {
        const cleaned = sanitizeCaptcha(raw);
        if (cleaned.length === 4) {
          isComposingRef.current = false;
          setAnswer(cleaned);
          emitAnswer(cleaned);
          return;
        }
        setAnswer(raw);
        emitAnswer(cleaned);
        return;
      }
      applySanitized(raw);
    };

    const handleRefresh = () => {
      if (disabled || challengeLoading) return;
      void fetchChallenge().then(() => {
        localInputRef.current?.focus();
      });
    };

    const visibleError = challengeError || (invalid ? error : undefined);

    return (
      <div
        className={cn(
          "lk-captcha lk-captcha-locked",
          invalid && "lk-field-invalid",
          shaking && "lk-shake",
          className,
        )}
      >
        <label className="lk-field-label" htmlFor={inputId}>
          安全校验
        </label>
        <div className="lk-captcha-row">
          <input
            ref={assignInputRef}
            id={inputId}
            type="text"
            lang="en"
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="one-time-code"
            autoCorrect="off"
            spellCheck={false}
            placeholder="4位验证码"
            value={answer}
            disabled={disabled || challengeLoading}
            aria-invalid={invalid ? true : undefined}
            aria-describedby={visibleError ? errorId : undefined}
            style={{ imeMode: "disabled" } as CSSProperties}
            onCompositionStart={handleCompositionStart}
            onCompositionUpdate={handleCompositionUpdate}
            onCompositionEnd={handleCompositionEnd}
            onChange={(event) => {
              const native = event.nativeEvent as globalThis.InputEvent | undefined;
              handleAnswerChange(event.target.value, Boolean(native?.isComposing));
            }}
            className="lk-input lk-captcha-input"
            aria-label="4位图形验证码"
          />
          <button
            type="button"
            className="lk-captcha-image-btn"
            disabled={disabled || challengeLoading}
            onClick={handleRefresh}
            aria-label="点击刷新图形验证码"
            title="点击刷新验证码"
          >
            {challengeLoading || !svgDataUri ? (
              <span className="lk-skeleton lk-captcha-img-skeleton" aria-hidden="true" />
            ) : (
              <img
                src={svgDataUri}
                alt="图形验证码"
                className="lk-captcha-img"
                data-loaded={imgLoaded ? "true" : "false"}
                width={128}
                height={40}
                onLoad={() => setImgLoaded(true)}
                onError={() => setImgLoaded(false)}
              />
            )}
          </button>
          <button
            type="button"
            className="lk-captcha-refresh"
            disabled={disabled || challengeLoading}
            onClick={handleRefresh}
          >
            <RotateCcw size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>换一张</span>
          </button>
        </div>
        {visibleError ? (
          <p id={errorId} className="lk-field-error lk-captcha-error" role="alert">
            <AlertCircle size={14} strokeWidth={1.8} className="lk-icon" aria-hidden="true" />
            <span>{visibleError.replace(/。$/, "")}</span>
          </p>
        ) : null}
      </div>
    );
  }

  // 第三方人机验证
  const isGeetest = config.provider === "geetest";
  const isTurnstile = config.provider === "turnstile";
  const isHcaptcha = config.provider === "hcaptcha";
  const providerStatusText = providerVerified
    ? "已通过"
    : providerLoading
      ? "加载中"
      : "";
  return (
    <div
      className={cn(
        "lk-captcha lk-captcha-locked",
        isGeetest && "lk-captcha-locked--geetest",
        invalid && "lk-field-invalid",
        shaking && "lk-shake",
        className,
      )}
    >
      <div className="lk-field-label-row">
        <span className="lk-field-label">
          <span>安全验证</span>
          <span className="lk-field-required" aria-hidden="true">
            *
          </span>
        </span>
        {providerStatusText ? (
          <span
            className={cn(
              "lk-captcha-status",
              providerVerified && "lk-captcha-status--ok",
            )}
            role="status"
            aria-live="polite"
          >
            {providerVerified ? (
              <CheckCircle2 size={13} strokeWidth={2} aria-hidden="true" />
            ) : null}
            <span>{providerStatusText}</span>
          </span>
        ) : null}
      </div>
      {config.provider === "recaptcha" && config.recaptchaMode === "v3" ? (
        <div className="lk-captcha-error-row">
          <span className="lk-captcha-hint">
            {providerLoading
              ? "正在完成无感安全验证…"
              : providerError
                ? ""
                : "已启用 reCAPTCHA v3 安全校验"}
          </span>
          <button
            type="button"
            className="lk-captcha-refresh"
            disabled={disabled || providerLoading}
            onClick={() => setProviderRetryTick((t) => t + 1)}
          >
            重新验证
          </button>
        </div>
      ) : (
        <div
          className={cn(
            "lk-captcha-mount-wrap",
            isGeetest && "lk-captcha-mount-wrap--geetest",
            isTurnstile && "lk-captcha-mount-wrap--turnstile",
            isHcaptcha && "lk-captcha-surface",
          )}
        >
          {providerLoading ? (
            <div className="lk-captcha-loading-bar" role="status" aria-live="polite">
              <span className="lk-spinner" aria-hidden="true" />
              <span>正在加载安全校验…</span>
            </div>
          ) : null}
          <div
            ref={containerRef}
            className={cn(
              "lk-captcha-mount",
              isGeetest && "lk-captcha-mount--geetest",
              isTurnstile && "lk-captcha-mount--turnstile",
              providerLoading && "lk-captcha-mount-pending",
            )}
            aria-busy={providerLoading ? true : undefined}
          />
        </div>
      )}
      {providerError ? (
        <div className="lk-captcha-error-row" role="alert">
          <span className="lk-field-error lk-captcha-error">
            <AlertCircle size={14} strokeWidth={1.8} className="lk-icon" aria-hidden="true" />
            <span>{providerError.replace(/。$/, "")}</span>
          </span>
          <button
            type="button"
            className="lk-captcha-refresh"
            disabled={disabled}
            onClick={() => setProviderRetryTick((t) => t + 1)}
          >
            重试
          </button>
        </div>
      ) : invalid && error ? (
        <p id={errorId} className="lk-field-error lk-captcha-error" role="alert">
          <AlertCircle size={14} strokeWidth={1.8} className="lk-icon" aria-hidden="true" />
          <span>{error.replace(/。$/, "")}</span>
        </p>
      ) : null}
    </div>
  );
}
