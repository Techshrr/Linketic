import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type CompositionEvent,
  type HTMLAttributes,
  type RefObject,
} from "react";
import { RotateCcw } from "lucide-react";
import { Skeleton } from "./Skeleton";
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

  const promise = new Promise<void>((resolve, reject) => {
    const script = found ?? document.createElement("script");
    if (!found) {
      script.src = src;
      script.async = true;
      script.defer = true;
    }
    const onLoad = () => {
      script.dataset.lkLoaded = "true";
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      scriptPromises.delete(src);
      reject(new Error("安全校验组件加载失败"));
    };
    const cleanup = () => {
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };
    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);
    if (!found) {
      document.head.appendChild(script);
    }
  });

  scriptPromises.set(src, promise);
  return promise;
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
  if (provider === "none" || data.enabled === false) {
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
  const [providerRetryTick, setProviderRetryTick] = useState(0);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  // 监听明暗主题变化，使第三方组件自适应
  useEffect(() => {
    setTheme(readDomTheme());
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

  // 拉取配置（未确认启用前保持静默，不渲染标题或骨架屏；超时 10s 兜底防止死锁）
  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId =
      controller !== null
        ? window.setTimeout(() => {
            controller.abort();
          }, 10000)
        : undefined;
    setConfigError(null);
    onChangeRef.current(null, false);

    const load = async () => {
      try {
        const extraHeaders = getHeadersRef.current ? await getHeadersRef.current() : {};
        const res = await fetch(configEndpoint, {
          method: "GET",
          credentials: "same-origin",
          signal: controller?.signal,
          headers: { Accept: "application/json", ...extraHeaders },
        });
        if (!res.ok) {
          throw new Error("无法获取安全校验配置");
        }
        const json: unknown = await res.json();
        if (cancelled) return;
        const parsed = parseConfigResponse(json, scene);
        setConfig(parsed);
        onConfigLoadedRef.current?.({
          provider: parsed.provider,
          enabled: parsed.enabled,
        });
        if (!parsed.enabled || parsed.provider === "none") {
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
  }, [configEndpoint, scene, configReloadTick]);

  // 拉取内置图形验证码
  const fetchChallenge = useCallback(async () => {
    setChallengeLoading(true);
    setChallengeError(null);
    setImgLoaded(false);
    isComposingRef.current = false;
    setAnswer("");
    onChangeRef.current(null, false);

    try {
      const extraHeaders = getHeadersRef.current ? await getHeadersRef.current() : {};
      const res = await fetch(challengeEndpoint, {
        method: "POST",
        credentials: "same-origin",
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
      setChallengeId("");
      setSvgDataUri("");
      setChallengeError("图形验证码加载失败，请点击重试。");
    } finally {
      setChallengeLoading(false);
    }
  }, [challengeEndpoint, scene]);

  // builtin 模式初始化
  useEffect(() => {
    if (!config || !config.enabled || config.provider !== "builtin") return;
    void fetchChallenge();
  }, [config, fetchChallenge]);

  // 响应外部 refreshKey 变更（如表单提交失败后换新挑战）
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return;
    prevRefreshKeyRef.current = refreshKey;
    if (!config || !config.enabled) return;
    if (config.provider === "builtin") {
      void fetchChallenge();
    } else if (config.provider !== "none") {
      onChangeRef.current(null, false);
      setProviderRetryTick((t) => t + 1);
    }
  }, [refreshKey, config, fetchChallenge]);

  // 第三方验证组件加载与渲染
  useEffect(() => {
    if (!config || !config.enabled || config.provider === "none" || config.provider === "builtin") {
      return;
    }

    let cancelled = false;
    let cleanupWidget: (() => void) | undefined;
    const container = containerRef.current;
    if (container) container.innerHTML = "";

    setProviderError(null);
    setProviderLoading(true);
    onChangeRef.current(null, false);

    const win = window as CaptchaWindow;

    const mount = async () => {
      try {
        if (config.provider === "turnstile") {
          if (!config.siteKey) throw new Error("验证站点密钥未配置");
          await loadExternalScript(
            "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
          );
          if (cancelled || !containerRef.current || !win.turnstile) return;
          const widgetId = win.turnstile.render(containerRef.current, {
            sitekey: config.siteKey,
            theme,
            language: "zh-cn",
            callback: (token) => {
              if (cancelled) return;
              setProviderError(null);
              onChangeRef.current({ provider: "turnstile", token }, Boolean(token));
            },
            "expired-callback": () => {
              if (cancelled) return;
              onChangeRef.current(null, false);
              setProviderError("验证已过期，请重新完成验证。");
            },
            "error-callback": () => {
              if (cancelled) return;
              onChangeRef.current(null, false);
              setProviderError("验证加载异常，请重试。");
            },
          });
          cleanupWidget = () => {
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

          await new Promise<void>((resolve, reject) => {
            win.grecaptcha?.ready(() => {
              if (cancelled) {
                resolve();
                return;
              }
              if (config.recaptchaMode === "v3") {
                win.grecaptcha
                  ?.execute(config.siteKey, { action: scene })
                  .then((token) => {
                    if (!cancelled) {
                      onChangeRef.current({ provider: "recaptcha", token }, Boolean(token));
                    }
                    resolve();
                  })
                  .catch(() => reject(new Error("reCAPTCHA 验证失败")));
              } else if (containerRef.current) {
                win.grecaptcha?.render(containerRef.current, {
                  sitekey: config.siteKey,
                  theme,
                  hl: "zh-CN",
                  callback: (token) => {
                    if (cancelled) return;
                    setProviderError(null);
                    onChangeRef.current({ provider: "recaptcha", token }, Boolean(token));
                  },
                  "expired-callback": () => {
                    if (cancelled) return;
                    onChangeRef.current(null, false);
                    setProviderError("验证已过期，请重新完成验证。");
                  },
                  "error-callback": () => {
                    if (cancelled) return;
                    onChangeRef.current(null, false);
                    setProviderError("验证加载异常，请重试。");
                  },
                });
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
            theme,
            hl: "zh-CN",
            callback: (token) => {
              if (cancelled) return;
              setProviderError(null);
              onChangeRef.current({ provider: "hcaptcha", token }, Boolean(token));
            },
            "expired-callback": () => {
              if (cancelled) return;
              onChangeRef.current(null, false);
              setProviderError("验证已过期，请重新完成验证。");
            },
            "error-callback": () => {
              if (cancelled) return;
              onChangeRef.current(null, false);
              setProviderError("验证加载异常，请重试。");
            },
          });
          cleanupWidget = () => {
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
          let instance: GeetestInstance | null = null;
          win.initGeetest4(
            {
              captchaId: config.captchaId,
              product: "float",
              language: "zho",
              nativeButton: { width: "100%", height: "44px" },
            },
            (captchaObj) => {
              if (cancelled || !containerRef.current) {
                captchaObj.destroy?.();
                return;
              }
              instance = captchaObj;
              captchaObj.appendTo(containerRef.current);
              captchaObj.onSuccess(() => {
                if (cancelled) return;
                const result = captchaObj.getValidate();
                if (result && result.lot_number) {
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
                  onChangeRef.current(null, false);
                }
              });
              captchaObj.onError(() => {
                if (cancelled) return;
                onChangeRef.current(null, false);
                setProviderError("验证服务异常，请点击重试。");
              });
            },
          );
          cleanupWidget = () => {
            try {
              instance?.destroy?.();
            } catch {
              // 忽略卸载清理异常
            }
          };
        }
      } catch {
        if (!cancelled) {
          onChangeRef.current(null, false);
          setProviderError("安全校验加载失败，请检查网络或点击重试。");
        }
      } finally {
        if (!cancelled) setProviderLoading(false);
      }
    };

    void mount();

    return () => {
      cancelled = true;
      cleanupWidget?.();
      if (container) container.innerHTML = "";
    };
  }, [config, scene, theme, providerRetryTick]);

  // 加载配置失败（明确给出重试入口，绝不死锁在 loading 态）
  if (configError) {
    return (
      <div className={cn("lk-captcha", className)} role="alert">
        <span className="lk-field-label">安全校验</span>
        <div className="lk-captcha-error-row">
          <span className="lk-captcha-error">{configError}</span>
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
            inputMode={"latin" as HTMLAttributes<HTMLInputElement>["inputMode"]}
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
          <p id={errorId} className="lk-captcha-error" role="alert">
            {visibleError}
          </p>
        ) : null}
      </div>
    );
  }

  // 第三方人机验证
  return (
    <div
      className={cn(
        "lk-captcha lk-captcha-locked",
        invalid && "lk-field-invalid",
        shaking && "lk-shake",
        className,
      )}
    >
      <span className="lk-field-label">人机验证</span>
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
        <div className="lk-captcha-mount-wrap">
          {providerLoading ? (
            <Skeleton
              className="lk-captcha-mount-skeleton"
              height={64}
              radius={8}
              label="正在加载安全校验组件"
            />
          ) : null}
          <div
            ref={containerRef}
            className={cn("lk-captcha-mount", providerLoading && "lk-captcha-mount-pending")}
            aria-busy={providerLoading ? true : undefined}
          />
        </div>
      )}
      {providerError ? (
        <div className="lk-captcha-error-row" role="alert">
          <span className="lk-captcha-error">{providerError}</span>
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
        <p id={errorId} className="lk-captcha-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
