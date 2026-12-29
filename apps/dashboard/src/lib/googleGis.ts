/**
 * Google Identity Services（GIS）共享脚本加载器与类型定义。
 * - 幂等：脚本已就绪直接返回。
 * - 并发复用：加载中复用同一个 Promise，避免重复插入 <script>。
 * - 失败可恢复：加载失败、超时或脚本执行后未挂载 window.google.accounts.id 时，
 *   移除失败节点并清理挂起 Promise，确保后续调用可干净重试。
 */

export const GOOGLE_GIS_SCRIPT_SRC = "https://accounts.google.com/gsi/client";

export interface GoogleCredentialResponse {
  credential?: string;
  select_by?: string;
}

export interface GoogleGisInitConfig {
  client_id: string;
  nonce?: string;
  callback: (resp: GoogleCredentialResponse) => void;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  prompt_parent_id?: string;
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
  prompt: () => void;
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

  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 15_000;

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
