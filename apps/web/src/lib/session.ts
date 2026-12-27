import { useEffect, useState } from "react";
import { isLocalHostname, isLocalOriginUrl } from "./meta";

export interface AuthSessionUser {
  id?: string;
  display_name?: string;
  primary_email?: string;
  state?: string;
}

export interface AuthSessionState {
  authenticated: boolean;
  user?: AuthSessionUser;
  default_workspace_slug?: string;
}

export interface UseAuthSessionResult {
  session: AuthSessionState;
  loaded: boolean;
}

const DEFAULT_SESSION: AuthSessionState = { authenticated: false };
const SESSION_TIMEOUT_MS = 5000;

const sessionCache = new Map<string, AuthSessionState>();
const inflightSessions = new Map<string, Promise<AuthSessionState>>();

function normalizeOrigin(origin: string): string {
  return (origin || "").trim().replace(/\/+$/, "");
}

function normalizeSession(raw: unknown): AuthSessionState {
  if (!raw || typeof raw !== "object") return DEFAULT_SESSION;
  const data = raw as Record<string, unknown>;
  if (data.authenticated !== true) return DEFAULT_SESSION;

  const rawUser = data.user;
  const user: AuthSessionUser | undefined =
    rawUser && typeof rawUser === "object"
      ? {
          id: typeof (rawUser as Record<string, unknown>).id === "string"
            ? String((rawUser as Record<string, unknown>).id)
            : undefined,
          display_name: typeof (rawUser as Record<string, unknown>).display_name === "string"
            ? String((rawUser as Record<string, unknown>).display_name).trim()
            : undefined,
          primary_email: typeof (rawUser as Record<string, unknown>).primary_email === "string"
            ? String((rawUser as Record<string, unknown>).primary_email).trim()
            : undefined,
          state: typeof (rawUser as Record<string, unknown>).state === "string"
            ? String((rawUser as Record<string, unknown>).state).trim()
            : undefined,
        }
      : undefined;

  const slug =
    typeof data.default_workspace_slug === "string"
      ? data.default_workspace_slug.trim()
      : undefined;

  return {
    authenticated: true,
    user,
    default_workspace_slug: slug || undefined,
  };
}

/** 构造已登录用户的控制台直达地址 */
export function getDashboardHref(appOrigin: string, workspaceSlug?: string): string {
  const base = normalizeOrigin(appOrigin);
  const slug = workspaceSlug?.trim();
  if (slug) {
    return `${base}/w/${encodeURIComponent(slug)}`;
  }
  return `${base}/`;
}

/** 读取用户展示名与首字头像 */
export function getUserDisplayMeta(user?: AuthSessionUser): {
  label: string;
  initial: string;
} {
  const displayName = user?.display_name?.trim();
  const email = user?.primary_email?.trim();
  const emailPrefix = email ? email.split("@")[0]?.trim() : "";
  const label = displayName || emailPrefix || "已登录用户";
  const initial = (label.charAt(0) || "L").toUpperCase();
  return { label, initial };
}

/**
 * 跨子域静默探测当前登录态：
 * - 带模块级缓存与 in-flight 请求去重（SiteHeader 与 HomeComposer 共享同一请求）
 * - 安全红线：在非本地生产域名上，绝不向 127.0.0.1 / localhost 发起探测请求
 * - 失败/跨域阻断/超时均静默降级为 { authenticated: false }，绝不产生控制台报错
 */
export function fetchAuthSession(appOrigin: string): Promise<AuthSessionState> {
  const base = normalizeOrigin(appOrigin);
  if (typeof window === "undefined" || !base) {
    return Promise.resolve(DEFAULT_SESSION);
  }

  if (!isLocalHostname(window.location.hostname) && isLocalOriginUrl(base)) {
    return Promise.resolve(DEFAULT_SESSION);
  }

  const cacheKey = `${base}/api/v1/auth/session`;
  const cached = sessionCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  const inflight = inflightSessions.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer =
    controller !== null
      ? window.setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS)
      : null;

  const promise = fetch(cacheKey, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
    signal: controller?.signal,
  })
    .then(async (res) => {
      if (!res.ok) return DEFAULT_SESSION;
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("json")) return DEFAULT_SESSION;
      const json = (await res.json()) as unknown;
      return normalizeSession(json);
    })
    .catch(() => DEFAULT_SESSION)
    .then((result) => {
      sessionCache.set(cacheKey, result);
      return result;
    })
    .finally(() => {
      if (timer !== null) window.clearTimeout(timer);
      inflightSessions.delete(cacheKey);
    });

  inflightSessions.set(cacheKey, promise);
  return promise;
}

export function useAuthSession(appOrigin: string): UseAuthSessionResult {
  const base = normalizeOrigin(appOrigin);
  const cacheKey = `${base}/api/v1/auth/session`;

  const [session, setSession] = useState<AuthSessionState>(
    () => sessionCache.get(cacheKey) ?? DEFAULT_SESSION,
  );
  const [loaded, setLoaded] = useState<boolean>(() => sessionCache.has(cacheKey));

  useEffect(() => {
    if (!base) return;
    if (!isLocalHostname(window.location.hostname) && isLocalOriginUrl(base)) {
      setSession(DEFAULT_SESSION);
      setLoaded(true);
      return;
    }
    let cancelled = false;
    const cached = sessionCache.get(cacheKey);
    if (cached) {
      setSession(cached);
      setLoaded(true);
      return;
    }
    void fetchAuthSession(base).then((next) => {
      if (cancelled) return;
      setSession(next);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [base, cacheKey]);

  return { session, loaded };
}
