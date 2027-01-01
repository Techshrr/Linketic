/**
 * Google Identity Services（GIS）共享脚本加载器、类型定义与单文档 initialize 保护。
 * - 幂等：脚本已就绪直接返回。
 * - 并发复用：加载中复用同一个 Promise，避免重复插入 <script>。
 * - 失败可恢复：加载失败、超时或脚本执行后未挂载 window.google.accounts API 时，
 *   移除失败节点并清理挂起 Promise，确保后续调用可干净重试。
 * - 单文档仅 initialize 一次：通过动态回调路由至当前挂载的活跃处理器，避免 SPA 往返重复 initialize。
 */

export const GOOGLE_GIS_SCRIPT_SRC = "https://accounts.google.com/gsi/client";

export interface GoogleCredentialResponse {
  credential?: string;
  select_by?: string;
}

export interface GooglePromptMomentNotification {
  isDisplayMoment?: () => boolean;
  isDisplayed?: () => boolean;
  isNotDisplayed?: () => boolean;
  getNotDisplayedReason?: () => string;
  isSkippedMoment?: () => boolean;
  getSkippedReason?: () => string;
  isDismissedMoment?: () => boolean;
  getDismissedReason?: () => string;
  getMomentType?: () => string;
}

export interface GoogleGisInitConfig {
  client_id: string;
  nonce?: string;
  callback: (resp: GoogleCredentialResponse) => void;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  prompt_parent_id?: string;
  context?: "signin" | "signup" | "use";
  use_fedcm_for_prompt?: boolean;
}

export interface GoogleTokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

export interface GoogleTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
}

export interface GoogleTokenClientConfig {
  client_id: string;
  scope: string;
  callback: (resp: GoogleTokenResponse) => void;
  error_callback?: (err: { type?: string; message?: string }) => void;
}

export interface GoogleGisOAuth2Api {
  initTokenClient: (cfg: GoogleTokenClientConfig) => GoogleTokenClient;
  revoke?: (accessToken: string, done?: () => void) => void;
}

export interface GoogleGisIdApi {
  initialize: (cfg: GoogleGisInitConfig) => void;
  renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void;
  prompt: (momentListener?: (notification: GooglePromptMomentNotification) => void) => void;
  cancel?: () => void;
  disableAutoSelect?: () => void;
}

export interface GoogleGisNamespace {
  accounts?: {
    id?: GoogleGisIdApi;
    oauth2?: GoogleGisOAuth2Api;
  };
}

declare global {
  interface Window {
    google?: GoogleGisNamespace;
  }
}

export interface LoadGoogleGisOptions {
  /** 加载超时（毫秒），默认 15000ms。 */
  timeoutMs?: number;
}

let inflightPromise: Promise<void> | null = null;
let initializedClientId: string | null = null;
let initializedNonce: string | undefined = undefined;
let initializedPromptParentId: string | undefined = undefined;
let activeCredentialHandler: ((resp: GoogleCredentialResponse) => void) | null = null;

/** 判断 Google Identity Services ID API 是否已经可用 */
export function isGoogleGisReady(): boolean {
  return typeof window !== "undefined" && Boolean(window.google?.accounts?.id);
}

/** 判断 Google Identity Services OAuth2 Token Client 是否已经可用 */
export function isGoogleOAuth2Ready(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.google?.accounts?.oauth2?.initTokenClient === "function"
  );
}

function isAnyGoogleApiReady(): boolean {
  return isGoogleGisReady() || isGoogleOAuth2Ready();
}

/** 判断当前文档是否已经对 google.accounts.id 执行过 initialize */
export function isGoogleIdInitialized(): boolean {
  return initializedClientId !== null;
}

/** 读取单文档首次 initialize 时绑定的 client_id 与 nonce（仅内存保存） */
export function getGoogleIdInitMeta(): { clientId: string; nonce?: string } | null {
  if (!initializedClientId) return null;
  return { clientId: initializedClientId, nonce: initializedNonce };
}

/**
 * 绑定当前活跃的 One Tap 凭据回调（卸载时传 null 即可安全屏蔽旧回调）。
 */
export function setActiveGoogleCredentialHandler(
  handler: ((resp: GoogleCredentialResponse) => void) | null,
): void {
  activeCredentialHandler = handler;
}

/**
 * 幂等初始化 google.accounts.id，强制 auto_select: false、默认 cancel_on_tap_outside: false。
 * - 当 clientId / nonce / promptParentId 与上次完全一致时复用并返回 false；
 * - 当事务刷新导致 nonce 或挂载锚点变化时安全重新 initialize 并返回 true，避免 SPA 切换后校验失败或永久死锁。
 */
export function initializeGoogleIdOnce(config: {
  clientId: string;
  nonce?: string;
  context?: "signin" | "signup" | "use";
  cancelOnTapOutside?: boolean;
  promptParentId?: string;
  callback: (resp: GoogleCredentialResponse) => void;
}): boolean {
  const idApi = typeof window !== "undefined" ? window.google?.accounts?.id : undefined;
  if (!idApi || typeof idApi.initialize !== "function") {
    throw new Error("未检测到 Google Identity Services 接口");
  }
  activeCredentialHandler = config.callback;
  if (
    initializedClientId === config.clientId &&
    initializedNonce === config.nonce &&
    initializedPromptParentId === config.promptParentId
  ) {
    return false;
  }
  initializedClientId = config.clientId;
  initializedNonce = config.nonce;
  initializedPromptParentId = config.promptParentId;
  idApi.initialize({
    client_id: config.clientId,
    ...(config.nonce ? { nonce: config.nonce } : {}),
    auto_select: false,
    cancel_on_tap_outside: config.cancelOnTapOutside ?? false,
    ...(config.promptParentId ? { prompt_parent_id: config.promptParentId } : {}),
    ...(config.context ? { context: config.context } : {}),
    callback: (resp) => {
      activeCredentialHandler?.(resp);
    },
  });
  return true;
}

/** 主动关闭当前页面的 Google One Tap 浮窗 */
export function cancelGoogleOneTap(): void {
  try {
    window.google?.accounts?.id?.cancel?.();
  } catch {
    // 忽略脚本未就绪或浏览器拦截异常
  }
}

/** 禁用 Google One Tap 自动选择（登出时调用） */
export function disableGoogleAutoSelect(): void {
  try {
    window.google?.accounts?.id?.disableAutoSelect?.();
  } catch {
    // 忽略脚本未就绪或浏览器拦截异常
  }
}

/** 仅用于单元测试重置单文档 initialize 保护状态 */
export function resetGoogleIdInitGuardForTest(): void {
  initializedClientId = null;
  initializedNonce = undefined;
  initializedPromptParentId = undefined;
  activeCredentialHandler = null;
}

/** 仅在明确失败时清理 DOM 中的 GIS 脚本节点，确保下一次重试为全新请求 */
function removeFailedScript(script: HTMLScriptElement | null): void {
  if (!script) return;
  try {
    script.remove();
  } catch {
    // 忽略节点已被外部移除的情况
  }
}

/**
 * 幂等加载 Google GIS 客户端脚本。
 * - 已就绪：立即 resolve。
 * - 正在加载：复用同一个 Promise。
 * - 之前失败：移除失败的 <script> 后重新加载。
 */
export function loadGoogleGisScript(options: LoadGoogleGisOptions = {}): Promise<void> {
  if (isAnyGoogleApiReady()) {
    return Promise.resolve();
  }
  if (typeof document === "undefined") {
    return Promise.reject(new Error("当前环境不支持加载 Google 登录脚本"));
  }
  if (inflightPromise) {
    return inflightPromise;
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 15_000;

  inflightPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${GOOGLE_GIS_SCRIPT_SRC}"]`,
    );

    // 若之前已标记失败或已结束加载但未暴露 API，先移除旧节点以便干净重试
    let script = existing;
    if (
      script &&
      (script.dataset.gisStatus === "error" || script.dataset.gisStatus === "loaded")
    ) {
      removeFailedScript(script);
      script = null;
    }

    let settled = false;
    let timer: number | null = null;

    const cleanup = (target: HTMLScriptElement) => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      target.removeEventListener("load", handleLoad);
      target.removeEventListener("error", handleError);
    };

    const fail = (target: HTMLScriptElement, err: Error) => {
      if (settled) return;
      settled = true;
      target.dataset.gisStatus = "error";
      cleanup(target);
      removeFailedScript(target);
      inflightPromise = null;
      reject(err);
    };

    const handleLoad = () => {
      if (settled || !script) return;
      if (!isAnyGoogleApiReady()) {
        fail(script, new Error("Google 登录脚本已加载，但未检测到有效接口"));
        return;
      }
      settled = true;
      script.dataset.gisStatus = "loaded";
      cleanup(script);
      inflightPromise = null;
      resolve();
    };

    const handleError = () => {
      if (settled || !script) return;
      fail(script, new Error("Google 登录脚本加载失败"));
    };

    if (!script) {
      script = document.createElement("script");
      script.src = GOOGLE_GIS_SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.dataset.gisStatus = "loading";
      script.addEventListener("load", handleLoad);
      script.addEventListener("error", handleError);
      document.head.appendChild(script);
    } else {
      script.dataset.gisStatus = "loading";
      script.addEventListener("load", handleLoad);
      script.addEventListener("error", handleError);
    }

    timer = window.setTimeout(() => {
      if (script) {
        fail(script, new Error("Google 登录脚本加载超时"));
      }
    }, timeoutMs);
  });

  return inflightPromise;
}
