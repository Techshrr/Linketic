import { useEffect, useLayoutEffect, useState } from "react";
import { isLocalHostname, isLocalOriginUrl } from "./meta";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

export type AuthSessionStatus = "idle" | "loading" | "ok" | "error";

export interface AuthUiHint {
  label: string;
  initial: string;
  default_workspace_slug?: string;
}

export interface AuthSessionSnapshot {
  session: AuthSessionState;
  loaded: boolean;
  status: AuthSessionStatus;
  hinted: boolean;
  hintUser?: AuthUiHint;
}

export interface UseAuthSessionResult extends AuthSessionSnapshot {}

export const AUTH_SESSION_UPDATED_EVENT = "lk-auth-session-updated";
export const AUTH_SESSION_PING_STORAGE_KEY = "lk_auth_session_ping";
export const AUTH_HINT_COOKIE_NAME = "lk_logged_in";
export const AUTH_UI_HINT_STORAGE_KEY = "lk_auth_ui_hint:v1";
export const AUTH_UI_HINT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SESSION_COALESCE_MS = 250;

export interface AuthSessionUpdatedDetail {
  appOrigin?: string;
  /** 为 true 时仅广播跨页脉冲，本页若刚完成强制核验则跳过重复请求 */
  skipRefetch?: boolean;
}

export interface FetchAuthSessionOptions {
  /** 强制穿透已有内存缓存并推进单调请求序号 */
  force?: boolean;
}

const DEFAULT_SESSION: AuthSessionState = { authenticated: false };
const SESSION_TIMEOUT_MS = 5000;
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "net.au",
  "org.au",
  "com.hk",
  "com.tw",
  "com.sg",
  "co.kr",
  "com.br",
]);

/** 动态推导跨子域共享 Cookie 作用域（不含硬编码域名，本机/IP/单标签返回空串） */
export function deriveSharedCookieDomain(hostname?: string | null): string {
  if (!hostname) return "";
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (
    !clean ||
    clean === "localhost" ||
    clean.includes(":") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)
  ) {
    return "";
  }
  const labels = clean.split(".").filter(Boolean);
  if (labels.length < 2) return "";
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? `.${labels.slice(-3).join(".")}` : "";
  }
  return `.${lastTwo}`;
}

/** 检测同根域非敏感登录态提示 Cookie（lk_logged_in=1） */
export function hasLoggedInHintCookie(): boolean {
  if (typeof document === "undefined") return false;
  try {
    return new RegExp(`(?:^|;\\s*)${AUTH_HINT_COOKIE_NAME}=1(?:;|$)`).test(document.cookie || "");
  } catch {
    return false;
  }
}

function setHtmlAuthHintAttr(active: boolean): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  try {
    if (active) {
      document.documentElement.setAttribute("data-auth-hint", "1");
    } else {
      document.documentElement.removeAttribute("data-auth-hint");
    }
  } catch {
    // 忽略受限文档环境
  }
}

function clearAuthUiHint(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(AUTH_UI_HINT_STORAGE_KEY);
  } catch {
    // 忽略禁用存储环境
  }
}

function expireLoggedInHintCookie(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  try {
    const base = `${AUTH_HINT_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
    document.cookie = base;
    const shared = deriveSharedCookieDomain(window.location.hostname);
    if (shared) {
      document.cookie = `${base}; Domain=${shared}`;
    }
  } catch {
    // 忽略受限 Cookie 环境
  }
}

function buildSanitizedHintUser(session: AuthSessionState): AuthUiHint {
  const rawDisplay = session.user?.display_name?.trim() || "";
  const safeLabel = rawDisplay && !rawDisplay.includes("@") ? rawDisplay.slice(0, 40) : "已登录用户";
  const initial = (safeLabel.charAt(0) || "L").toUpperCase();
  const slug = session.default_workspace_slug?.trim().slice(0, 128);
  return slug
    ? { label: safeLabel, initial, default_workspace_slug: slug }
    : { label: safeLabel, initial };
}

function writeAuthUiHint(appOrigin: string, session: AuthSessionState): AuthUiHint {
  const hintUser = buildSanitizedHintUser(session);
  if (typeof window !== "undefined") {
    try {
      const payload: Record<string, unknown> = {
        appOrigin: normalizeOrigin(appOrigin),
        label: hintUser.label,
        initial: hintUser.initial,
        ts: Date.now(),
      };
      if (hintUser.default_workspace_slug) {
        payload.default_workspace_slug = hintUser.default_workspace_slug;
      }
      window.localStorage.setItem(AUTH_UI_HINT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 忽略禁用存储环境
    }
  }
  return hintUser;
}

/** 仅当存在 lk_logged_in=1 Cookie、来源匹配且未超 24 小时时返回去敏 UI 提示；缺 Cookie 立即清除陈旧项 */
export function readAuthUiHint(appOrigin: string): AuthUiHint | null {
  if (typeof window === "undefined") return null;
  if (!hasLoggedInHintCookie()) {
    clearAuthUiHint();
    return null;
  }
  const expectedOrigin = normalizeOrigin(appOrigin);
  if (!expectedOrigin) return null;
  try {
    const raw = window.localStorage.getItem(AUTH_UI_HINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      clearAuthUiHint();
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const storedOrigin = typeof obj.appOrigin === "string" ? normalizeOrigin(obj.appOrigin) : "";
    if (!storedOrigin || storedOrigin !== expectedOrigin) {
      return null;
    }
    const ts = typeof obj.ts === "number" ? obj.ts : Number.NaN;
    if (!Number.isFinite(ts) || Date.now() - ts > AUTH_UI_HINT_MAX_AGE_MS || ts > Date.now() + 60_000) {
      clearAuthUiHint();
      return null;
    }
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const initial = typeof obj.initial === "string" ? obj.initial.trim() : "";
    if (!label || !initial || label.includes("@")) {
      clearAuthUiHint();
      return null;
    }
    const slug =
      typeof obj.default_workspace_slug === "string" ? obj.default_workspace_slug.trim() : "";
    return slug
      ? { label: label.slice(0, 40), initial: initial.slice(0, 2), default_workspace_slug: slug.slice(0, 128) }
      : { label: label.slice(0, 40), initial: initial.slice(0, 2) };
  } catch {
    clearAuthUiHint();
    return null;
  }
}

interface OriginState {
  base: string;
  key: string;
  /** 仅保存经权威响应（2xx JSON 或 401/403）确认的会话；网络/超时/5xx 绝不固化为访客 */
  cachedSession: AuthSessionState | null;
  status: AuthSessionStatus;
  loaded: boolean;
  currentSession: AuthSessionState;
  hinted: boolean;
  hintUser: AuthUiHint | undefined;
  /** 单调递增请求序号，用于丢弃迟到的过期响应 */
  reqSeq: number;
  appliedSeq: number;
  inflight: Promise<AuthSessionState> | null;
  inflightForced: boolean;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<(snapshot: AuthSessionSnapshot) => void>;
  detachLifecycle: (() => void) | null;
}

const originStates = new Map<string, OriginState>();
let pingCounter = 0;

function normalizeOrigin(origin: string): string {
  return (origin || "").trim().replace(/\/+$/, "");
}

function buildCacheKey(appOrigin: string): string {
  return `${normalizeOrigin(appOrigin)}/api/v1/auth/session`;
}

function isBlockedLocalOrigin(base: string): boolean {
  if (typeof window === "undefined" || !base) return true;
  return !isLocalHostname(window.location.hostname) && isLocalOriginUrl(base);
}

function normalizeSession(raw: unknown): AuthSessionState {
  if (!raw || typeof raw !== "object") return DEFAULT_SESSION;
  const data = raw as Record<string, unknown>;
  if (data.authenticated !== true) return DEFAULT_SESSION;

  const rawUser = data.user;
  const user: AuthSessionUser | undefined =
    rawUser && typeof rawUser === "object"
      ? {
          id:
            typeof (rawUser as Record<string, unknown>).id === "string"
              ? String((rawUser as Record<string, unknown>).id)
              : undefined,
          display_name:
            typeof (rawUser as Record<string, unknown>).display_name === "string"
              ? String((rawUser as Record<string, unknown>).display_name).trim()
              : undefined,
          primary_email:
            typeof (rawUser as Record<string, unknown>).primary_email === "string"
              ? String((rawUser as Record<string, unknown>).primary_email).trim()
              : undefined,
          state:
            typeof (rawUser as Record<string, unknown>).state === "string"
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

function getOrCreateState(appOrigin: string): OriginState {
  const base = normalizeOrigin(appOrigin);
  const key = buildCacheKey(base);
  let state = originStates.get(key);
  if (!state) {
    state = {
      base,
      key,
      cachedSession: null,
      status: "idle",
      loaded: false,
      currentSession: DEFAULT_SESSION,
      hinted: false,
      hintUser: undefined,
      reqSeq: 0,
      appliedSeq: 0,
      inflight: null,
      inflightForced: false,
      coalesceTimer: null,
      listeners: new Set(),
      detachLifecycle: null,
    };
    originStates.set(key, state);
  }
  return state;
}

function makeSnapshot(state: OriginState): AuthSessionSnapshot {
  return {
    session: state.currentSession,
    loaded: state.loaded,
    status: state.status,
    hinted: state.hinted,
    hintUser: state.hintUser,
  };
}

function emitState(state: OriginState): void {
  const snapshot = makeSnapshot(state);
  for (const listener of Array.from(state.listeners)) {
    listener(snapshot);
  }
}

function clearCoalesceTimer(state: OriginState): void {
  if (state.coalesceTimer !== null) {
    clearTimeout(state.coalesceTimer);
    state.coalesceTimer = null;
  }
}

function scheduleForceRefresh(state: OriginState, delayMs = SESSION_COALESCE_MS): void {
  if (typeof window === "undefined" || isBlockedLocalOrigin(state.base)) return;
  clearCoalesceTimer(state);
  state.coalesceTimer = setTimeout(() => {
    state.coalesceTimer = null;
    if (state.listeners.size === 0) return;
    void fetchAuthSession(state.base, { force: true });
  }, Math.max(0, delayMs));
}

function ensureLifecycleAttached(state: OriginState): void {
  if (state.detachLifecycle || typeof window === "undefined") return;

  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      scheduleForceRefresh(state);
    }
  };
  const onFocus = () => {
    scheduleForceRefresh(state);
  };
  const onPageShow = () => {
    // 无论是否为 bfcache 恢复（event.persisted），回到前台均重新核验登录态
    scheduleForceRefresh(state);
  };
  const onPageHide = () => {
    clearCoalesceTimer(state);
  };
  const onSessionUpdated = (event: Event) => {
    const detail = (event as CustomEvent<AuthSessionUpdatedDetail>).detail;
    const target = detail?.appOrigin ? normalizeOrigin(detail.appOrigin) : "";
    if (target && target !== state.base) return;
    if (detail?.skipRefetch) {
      emitState(state);
      return;
    }
    scheduleForceRefresh(state);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== AUTH_SESSION_PING_STORAGE_KEY || !event.newValue) return;
    try {
      const payload = JSON.parse(event.newValue) as { appOrigin?: unknown };
      const target =
        typeof payload?.appOrigin === "string" ? normalizeOrigin(payload.appOrigin) : "";
      if (target && target !== state.base) return;
    } catch {
      // 无法解析时保守地刷新当前源
    }
    scheduleForceRefresh(state);
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  window.addEventListener("focus", onFocus);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener(AUTH_SESSION_UPDATED_EVENT, onSessionUpdated);
  window.addEventListener("storage", onStorage);

  state.detachLifecycle = () => {
    clearCoalesceTimer(state);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener(AUTH_SESSION_UPDATED_EVENT, onSessionUpdated);
    window.removeEventListener("storage", onStorage);
  };
}

function detachLifecycleIfIdle(state: OriginState): void {
  if (state.listeners.size > 0 || !state.detachLifecycle) return;
  state.detachLifecycle();
  state.detachLifecycle = null;
}

/** 清除模块级会话缓存（传入 appOrigin 仅清该源，否则全部清空） */
export function invalidateAuthSessionCache(appOrigin?: string): void {
  if (typeof appOrigin === "string" && normalizeOrigin(appOrigin)) {
    const key = buildCacheKey(appOrigin);
    const state = originStates.get(key);
    if (!state) return;
    clearCoalesceTimer(state);
    state.reqSeq += 1;
    state.appliedSeq = state.reqSeq;
    state.cachedSession = null;
    state.inflight = null;
    state.inflightForced = false;
    state.status = "idle";
    state.loaded = false;
    return;
  }

  for (const state of originStates.values()) {
    clearCoalesceTimer(state);
    state.reqSeq += 1;
    state.appliedSeq = state.reqSeq;
    state.cachedSession = null;
    state.inflight = null;
    state.inflightForced = false;
    state.status = "idle";
    state.loaded = false;
  }
}

/** 仅向同源/跨标签页发送无凭证的会话变更脉冲（绝不写入用户资料或令牌） */
function emitCrossTabPing(appOrigin?: string): void {
  if (typeof window === "undefined") return;
  try {
    pingCounter += 1;
    const payload = JSON.stringify({
      appOrigin: appOrigin ? normalizeOrigin(appOrigin) : "",
      ts: Date.now(),
      seq: pingCounter,
    });
    window.localStorage.setItem(AUTH_SESSION_PING_STORAGE_KEY, payload);
  } catch {
    // 忽略禁用存储的浏览器环境
  }
}

/** 广播会话变更事件，通知同页组件与其它标签页立即合并核验最新登录态 */
export function notifyAuthSessionChanged(detail?: AuthSessionUpdatedDetail): void {
  if (typeof window === "undefined") return;
  const normalizedDetail: AuthSessionUpdatedDetail = {
    ...(detail ?? {}),
    appOrigin: detail?.appOrigin ? normalizeOrigin(detail.appOrigin) : undefined,
  };
  emitCrossTabPing(normalizedDetail.appOrigin);
  window.dispatchEvent(
    new CustomEvent<AuthSessionUpdatedDetail>(AUTH_SESSION_UPDATED_EVENT, {
      detail: normalizedDetail,
    }),
  );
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

/** 读取当前源的最近会话状态（用于调试或同步检查，不发起网络请求） */
export function getAuthSessionSnapshot(appOrigin: string): AuthSessionSnapshot {
  const base = normalizeOrigin(appOrigin);
  if (!base || isBlockedLocalOrigin(base)) {
    return { session: DEFAULT_SESSION, loaded: true, status: "ok", hinted: false, hintUser: undefined };
  }
  const state = originStates.get(buildCacheKey(base));
  if (!state) {
    return { session: DEFAULT_SESSION, loaded: false, status: "idle", hinted: false, hintUser: undefined };
  }
  return makeSnapshot(state);
}

type SessionFetchOutcome =
  | { kind: "ok"; session: AuthSessionState }
  | { kind: "error" };

/**
 * 跨子域静默探测当前登录态：
 * - 按 appOrigin 统一状态机、内存缓存、in-flight 去重与单调 reqSeq 防覆盖
 * - options.force === true 时穿透缓存并推进请求序号，旧请求迟到绝不覆盖新状态
 * - 5xx / 网络失败 / 超时 / 非 JSON 响应绝不永久固化为访客，也不会继续维持旧账号入口
 * - 安全红线：在非本地生产域名上，绝不向 127.0.0.1 / localhost 发起探测请求
 */
export function fetchAuthSession(
  appOrigin: string,
  options?: FetchAuthSessionOptions | boolean,
): Promise<AuthSessionState> {
  const base = normalizeOrigin(appOrigin);
  if (typeof window === "undefined" || !base || isBlockedLocalOrigin(base)) {
    return Promise.resolve(DEFAULT_SESSION);
  }

  const force = typeof options === "boolean" ? options : options?.force === true;
  const state = getOrCreateState(base);

  if (!force && state.cachedSession !== null) {
    return Promise.resolve(state.cachedSession);
  }

  if (!force && state.inflight !== null) {
    return state.inflight;
  }

  const seq = ++state.reqSeq;
  if (state.status === "idle") {
    state.status = "loading";
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer =
    controller !== null
      ? setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS)
      : null;

  const promise: Promise<AuthSessionState> = fetch(state.key, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: controller?.signal,
  })
    .then(async (res): Promise<SessionFetchOutcome> => {
      if (res.status === 401 || res.status === 403) {
        return { kind: "ok", session: DEFAULT_SESSION };
      }
      if (!res.ok) {
        return { kind: "error" };
      }
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.toLowerCase().includes("json")) {
        return { kind: "error" };
      }
      const json = (await res.json()) as unknown;
      return { kind: "ok", session: normalizeSession(json) };
    })
    .catch((): SessionFetchOutcome => ({ kind: "error" }))
    .then((outcome) => {
      // 过期响应或已被更新请求取代的响应直接丢弃，绝不写缓存或覆盖监听器
      if (seq < state.appliedSeq || seq < state.reqSeq) {
        return state.currentSession;
      }
      state.appliedSeq = seq;
      state.loaded = true;

      if (outcome.kind === "ok") {
        state.cachedSession = outcome.session;
        state.currentSession = outcome.session;
        state.status = "ok";
        if (outcome.session.authenticated) {
          state.hinted = true;
          state.hintUser = writeAuthUiHint(state.base, outcome.session);
          setHtmlAuthHintAttr(true);
        } else {
          state.hinted = false;
          state.hintUser = undefined;
          clearAuthUiHint();
          setHtmlAuthHintAttr(false);
          expireLoggedInHintCookie();
        }
        emitState(state);
        return outcome.session;
      }

      // 暂态错误（网络异常/超时/5xx/非 JSON）：
      // 既不永久固化访客，也不保留可能已失效的旧账号入口，等待下次事件自动重试
      state.cachedSession = null;
      state.currentSession = DEFAULT_SESSION;
      state.hinted = false;
      state.hintUser = undefined;
      state.status = "error";
      emitState(state);
      return DEFAULT_SESSION;
    })
    .finally(() => {
      if (timer !== null) clearTimeout(timer);
      if (state.reqSeq === seq) {
        state.inflight = null;
        state.inflightForced = false;
      }
    });

  state.inflight = promise;
  state.inflightForced = force;
  return promise;
}

/**
 * 订阅指定 appOrigin 的会话状态变化，并统一挂载/回收页面生命周期事件监听
 * （visibilitychange / focus / pageshow / storage / lk-auth-session-updated，250ms 合并）。
 */
export function subscribeAuthSession(
  appOrigin: string,
  listener: (snapshot: AuthSessionSnapshot) => void,
): () => void {
  const base = normalizeOrigin(appOrigin);
  if (typeof window === "undefined" || !base) {
    listener({ session: DEFAULT_SESSION, loaded: false, status: "idle", hinted: false, hintUser: undefined });
    return () => {};
  }
  if (isBlockedLocalOrigin(base)) {
    listener({ session: DEFAULT_SESSION, loaded: true, status: "ok", hinted: false, hintUser: undefined });
    return () => {};
  }

  const state = getOrCreateState(base);
  state.listeners.add(listener);
  ensureLifecycleAttached(state);

  if (state.cachedSession !== null) {
    listener(makeSnapshot(state));
  } else {
    const hinted = hasLoggedInHintCookie();
    const hintUser = readAuthUiHint(base) ?? undefined;
    state.hinted = hinted;
    state.hintUser = hinted ? hintUser : undefined;
    setHtmlAuthHintAttr(hinted);
    listener(makeSnapshot(state));
    void fetchAuthSession(base);
  }

  return () => {
    state.listeners.delete(listener);
    detachLifecycleIfIdle(state);
  };
}

export function useAuthSession(appOrigin: string): UseAuthSessionResult {
  const base = normalizeOrigin(appOrigin);
  // 首帧（SSR 与客户端首次水合）严格保持 hinted: false，避免 React #418 水合不匹配
  const [snapshot, setSnapshot] = useState<AuthSessionSnapshot>({
    session: DEFAULT_SESSION,
    loaded: false,
    status: "idle",
    hinted: false,
    hintUser: undefined,
  });

  useIsomorphicLayoutEffect(() => {
    if (!base) {
      setSnapshot({
        session: DEFAULT_SESSION,
        loaded: false,
        status: "idle",
        hinted: false,
        hintUser: undefined,
      });
      return;
    }
    return subscribeAuthSession(base, (next) => {
      setSnapshot((prev) => {
        if (
          prev.loaded === next.loaded &&
          prev.status === next.status &&
          prev.session === next.session &&
          prev.hinted === next.hinted &&
          prev.hintUser?.label === next.hintUser?.label &&
          prev.hintUser?.initial === next.hintUser?.initial &&
          prev.hintUser?.default_workspace_slug === next.hintUser?.default_workspace_slug
        ) {
          return prev;
        }
        return next;
      });
    });
  }, [base]);

  return snapshot;
}
