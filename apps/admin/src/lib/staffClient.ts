/**
 * 员工后台专用受限请求封装。
 * 严禁访问任何客户 API（仅允许 /api/v1/staff/* 与 /staff/auth/*）。
 */
const ALLOWED_PREFIX = /^\/(?:api\/v1\/staff|staff\/auth)(?:\/|$|\?)/;
const STAFF_API_PREFIX = /^\/api\/v1\/staff(?:\/|$|\?)/;
const STAFF_AUTH_LOGIN_PREFIX = /^\/staff\/auth\/(?:login|dev-login)(?:\/|$|\?)/;

let staffCsrfToken: string | null = null;
let pendingCsrfPromise: Promise<string | null> | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setStaffUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

function readStaffCsrfCookie(): string | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  const pairs = document.cookie.split(";");
  const names = ["__Host-lk-staff-csrf", "lk_staff_csrf"];
  for (const target of names) {
    for (const pair of pairs) {
      const idx = pair.indexOf("=");
      if (idx === -1) continue;
      const key = pair.slice(0, idx).trim();
      if (key === target) {
        const val = pair.slice(idx + 1).trim();
        if (val) {
          try {
            return decodeURIComponent(val);
          } catch {
            return val;
          }
        }
      }
    }
  }
  return null;
}

export function setStaffCsrfToken(token: string | null) {
  staffCsrfToken = token;
}

export function getStaffCsrfToken(): string | null {
  if (staffCsrfToken) return staffCsrfToken;
  return readStaffCsrfCookie();
}

export const DEFAULT_STAFF_TIMEOUT_MS = 20_000;
export const BOOTSTRAP_STAFF_TIMEOUT_MS = 12_000;

export interface StaffFetchInit extends RequestInit {
  timeoutMs?: number;
}

function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal | null) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * 确保持有有效的员工 CSRF 令牌：内存为空时先兜底读取 Cookie，仍为空则拉取一次匿名 bootstrap。
 */
export async function ensureStaffCsrf(
  timeoutMs: number = BOOTSTRAP_STAFF_TIMEOUT_MS,
): Promise<string | null> {
  const existing = getStaffCsrfToken();
  if (existing) {
    if (!staffCsrfToken) staffCsrfToken = existing;
    return existing;
  }
  if (!pendingCsrfPromise) {
    pendingCsrfPromise = (async () => {
      const effectiveTimeoutMs =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : BOOTSTRAP_STAFF_TIMEOUT_MS;
      const timeoutCtrl = createTimeoutSignal(effectiveTimeoutMs);
      try {
        const res = await fetch("/staff/auth/bootstrap", {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          signal: timeoutCtrl.signal,
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { csrf?: string };
        if (data?.csrf) {
          setStaffCsrfToken(data.csrf);
          return data.csrf;
        }
        return getStaffCsrfToken();
      } catch {
        return getStaffCsrfToken();
      } finally {
        timeoutCtrl.cleanup();
        pendingCsrfPromise = null;
      }
    })();
  }
  return pendingCsrfPromise;
}

export interface StaffProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  request_id?: string;
}

export class StaffApiError extends Error {
  readonly status: number;
  readonly problem?: StaffProblemDetails;

  constructor(message: string, status: number, problem?: StaffProblemDetails) {
    super(message);
    this.name = "StaffApiError";
    this.status = status;
    this.problem = problem;
  }
}

const JSON_CONTENT_TYPE_RE = /application\/(?:[\w.+-]+\+)?json/i;

export async function staffFetch<T>(path: string, init: StaffFetchInit = {}): Promise<T> {
  if (!ALLOWED_PREFIX.test(path)) {
    throw new Error(`运营后台禁止请求非员工路径：${path}`);
  }

  const { timeoutMs, signal: externalSignal, ...fetchInit } = init;
  const isBootstrap = /^\/staff\/auth\/bootstrap(?:\/|$|\?)/.test(path);
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : isBootstrap
        ? BOOTSTRAP_STAFF_TIMEOUT_MS
        : DEFAULT_STAFF_TIMEOUT_MS;

  const headers = new Headers(fetchInit.headers);
  headers.set("Accept", "application/json");
  const method = (fetchInit.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    let csrf = getStaffCsrfToken();
    if (!csrf && !isBootstrap) {
      csrf = await ensureStaffCsrf();
    }
    if (!csrf && !isBootstrap) {
      throw new StaffApiError(
        "无法获取安全校验令牌（CSRF），请刷新页面或重新登录后再试。",
        0,
      );
    }
    if (csrf && !headers.has("X-CSRF-Token")) {
      headers.set("X-CSRF-Token", csrf);
    }
    if (fetchInit.body && !(fetchInit.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
  }

  const timeoutCtrl = createTimeoutSignal(effectiveTimeoutMs, externalSignal);
  let res: Response;
  let rawText: string;
  try {
    res = await fetch(path, {
      ...fetchInit,
      signal: timeoutCtrl.signal,
      credentials: "include",
      cache: "no-store",
      headers,
    });
    rawText = await res.text();
  } catch (err) {
    if (timeoutCtrl.isTimedOut()) {
      throw new StaffApiError("请求超时，请检查网络连接或服务器负载后重试。", 408);
    }
    throw err;
  } finally {
    timeoutCtrl.cleanup();
  }

  const contentType = res.headers.get("content-type") ?? "";
  const trimmed = rawText.trim();
  const looksJson = JSON_CONTENT_TYPE_RE.test(contentType);

  if (!res.ok) {
    if (
      res.status === 401 &&
      STAFF_API_PREFIX.test(path) &&
      !STAFF_AUTH_LOGIN_PREFIX.test(path) &&
      !/^\/api\/v1\/staff\/logout(?:\/|$|\?)/.test(path)
    ) {
      setStaffCsrfToken(null);
      unauthorizedHandler?.();
    }
    let problem: StaffProblemDetails | undefined;
    if (trimmed && (looksJson || trimmed.startsWith("{"))) {
      try {
        problem = JSON.parse(trimmed) as StaffProblemDetails;
      } catch {
        problem = undefined;
      }
    }
    const fallbackMessage =
      trimmed && !looksJson
        ? `请求失败（HTTP ${res.status}，服务返回了非 JSON 响应）`
        : `请求失败（HTTP ${res.status}）`;
    throw new StaffApiError(
      problem?.detail ?? problem?.title ?? fallbackMessage,
      res.status,
      problem,
    );
  }

  if (res.status === 204 || res.status === 205 || !trimmed) {
    return undefined as T;
  }

  if (!looksJson) {
    throw new StaffApiError(
      `服务返回了非 JSON 响应（HTTP ${res.status}），请刷新页面或排查网关配置。`,
      res.status,
    );
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new StaffApiError(
      `服务返回的 JSON 响应无法解析（HTTP ${res.status}），请稍后重试。`,
      res.status,
    );
  }
}
