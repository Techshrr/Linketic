import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  ensureBootstrap,
  fetchMe,
  fetchWorkspaces,
  logoutAccount,
  resetCsrfCache,
  type UserData,
  type WorkspaceItem,
} from "./api";
import {
  fetchPublicMeta,
  hasAppearanceMeta,
  resetPublicMetaCache,
  type PublicMeta,
} from "./meta";
import { cancelGoogleOneTap, disableGoogleAutoSelect } from "./googleGis";
import { writeOneTapSuppressCookie } from "./googleOneTap";
import {
  applyResolvedTheme,
  readExplicitThemePref,
  readSiteAppearance,
  resolveEffectiveTheme,
  subscribeSystemTheme,
  syncAppearanceFromMeta,
  writeExplicitThemePref,
} from "./themeBridge";
import { useScope } from "./scope";

export interface AuthContextValue {
  user: UserData | null;
  workspaces: WorkspaceItem[];
  meta: PublicMeta | null;
  loading: boolean;
  error: string | null;
  refreshAuth: () => Promise<{ user: UserData | null; workspaces: WorkspaceItem[] }>;
  logout: () => Promise<void>;
  clearLocalSession: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const AUTH_SYNC_CHANNEL = "lk_customer_auth";
const AUTH_SYNC_STORAGE_KEY = "lk_customer_auth_event";

type AuthSyncPayload = { event: "login" | "logout"; at: number };

function broadcastAuthEvent(event: "login" | "logout"): void {
  if (typeof window === "undefined") return;
  const payload: AuthSyncPayload = { event, at: Date.now() };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      ch.postMessage(payload);
      ch.close();
      return;
    }
  } catch {
    // 忽略 BroadcastChannel 异常并回退 storage 事件
  }
  try {
    window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 忽略禁用存储环境
  }
}

const PUBLIC_AUTH_PATHS = new Set([
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/auth/github/callback",
]);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { setAccountScope, resetSessionScope } = useScope();
  const [user, setUser] = useState<UserData | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);
  const [meta, setMeta] = useState<PublicMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const prevAccountIdRef = useRef<string | null>(null);

  const clearLocalStateOnly = useCallback(
    (shouldBroadcast: boolean) => {
      prevAccountIdRef.current = null;
      resetCsrfCache();
      resetPublicMetaCache();
      setUser(null);
      setWorkspaces([]);
      resetSessionScope(queryClient);
      setLoading(false);
      if (shouldBroadcast) {
        broadcastAuthEvent("logout");
      }
    },
    [queryClient, resetSessionScope],
  );

  const refreshAuth = useCallback(
    async (options?: { probeMe?: boolean; fromBroadcast?: boolean }) => {
      setError(null);
      try {
        const boot = await ensureBootstrap().catch(() => null);
        const bootAuth =
          boot && typeof (boot as { authenticated?: unknown }).authenticated === "boolean"
            ? Boolean((boot as { authenticated?: boolean }).authenticated)
            : undefined;
        const isPublicAuthPage =
          typeof window !== "undefined" && PUBLIC_AUTH_PATHS.has(window.location.pathname);

        // 避免未登录访问认证页时无意义触发红色 401 /api/v1/me 控制台噪声
        const shouldProbeMe =
          options?.probeMe === true
            ? true
            : bootAuth === false
              ? false
              : isPublicAuthPage && bootAuth !== true
                ? false
                : true;

        if (!shouldProbeMe) {
          prevAccountIdRef.current = null;
          setUser(null);
          setWorkspaces([]);
          setAccountScope(null);
          setLoading(false);
          return { user: null, workspaces: [] };
        }

        const me = await fetchMe();
        const prevId = prevAccountIdRef.current;
        if (prevId && prevId !== me.id) {
          resetCsrfCache();
          resetPublicMetaCache();
          queryClient.clear();
          void fetchPublicMeta().then((data) => {
            setMeta(data);
            if (hasAppearanceMeta(data)) {
              syncAppearanceFromMeta(data);
            }
          });
        }
        prevAccountIdRef.current = me.id;
        setAccountScope(me.id);
        const ws = await fetchWorkspaces();
        setUser(me);
        setWorkspaces(ws);
        setLoading(false);
        if (!options?.fromBroadcast && prevId !== me.id) {
          broadcastAuthEvent("login");
        }
        return { user: me, workspaces: ws };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          const hadUser = prevAccountIdRef.current !== null;
          prevAccountIdRef.current = null;
          setUser(null);
          setWorkspaces([]);
          setAccountScope(null);
          if (hadUser) {
            resetSessionScope(queryClient);
          }
          setLoading(false);
          return { user: null, workspaces: [] };
        }
        setError(err instanceof Error ? err.message : "会话检查失败，请稍后重试。");
        setLoading(false);
        return { user: null, workspaces: [] };
      }
    },
    [queryClient, resetSessionScope, setAccountScope],
  );

  useEffect(() => {
    void refreshAuth({ fromBroadcast: true });
    let cancelled = false;
    void fetchPublicMeta().then((data) => {
      if (cancelled) return;
      setMeta(data);
      if (hasAppearanceMeta(data)) {
        syncAppearanceFromMeta(data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refreshAuth]);

  // 跨标签页登录/登出/切号轻量同步（仅传递事件类型与时间戳，零 PII）
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleSync = (payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const evt = (payload as { event?: unknown }).event;
      if (evt === "logout") {
        clearLocalStateOnly(false);
      } else if (evt === "login") {
        void refreshAuth({ probeMe: true, fromBroadcast: true });
      }
    };

    let ch: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
        ch.onmessage = (event) => handleSync(event.data);
      }
    } catch {
      ch = null;
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
      try {
        handleSync(JSON.parse(event.newValue));
      } catch {
        // 忽略非法 storage 载荷
      }
    };
    window.addEventListener("storage", onStorage);

    return () => {
      window.removeEventListener("storage", onStorage);
      try {
        ch?.close();
      } catch {
        // ignore
      }
    };
  }, [clearLocalStateOnly, refreshAuth]);

  // 监听操作系统主题变化与解锁态下的手动切换事件（绝不将自动色回写为显式偏好）
  useEffect(() => {
    const unsubscribeSystem = subscribeSystemTheme((prefersDark) => {
      const policy = readSiteAppearance();
      if (policy.theme_default !== "system") return;
      if (!policy.allow_user_theme_switch || readExplicitThemePref() === null) {
        applyResolvedTheme(resolveEffectiveTheme(policy, null, prefersDark));
      }
    });

    const handleUserThemeEvent = (event: Event) => {
      const policy = readSiteAppearance();
      if (!policy.allow_user_theme_switch) return;
      const detail = (
        event as CustomEvent<{ theme?: unknown; source?: unknown; pref?: unknown }>
      ).detail;
      // 仅在显式用户切换（source === "user"）时写入永久偏好，防止自动/策略/挂载同步误写
      if (detail?.source !== "user") {
        return;
      }
      if (detail?.theme === "light" || detail?.theme === "dark") {
        writeExplicitThemePref(detail.theme);
      }
    };

    window.addEventListener("lk-theme-change", handleUserThemeEvent);
    return () => {
      unsubscribeSystem();
      window.removeEventListener("lk-theme-change", handleUserThemeEvent);
    };
  }, []);

  const logout = useCallback(async () => {
    cancelGoogleOneTap();
    disableGoogleAutoSelect();
    writeOneTapSuppressCookie("logout");
    try {
      await logoutAccount();
    } finally {
      clearLocalStateOnly(true);
    }
  }, [clearLocalStateOnly]);

  const clearLocalSession = useCallback(() => {
    cancelGoogleOneTap();
    disableGoogleAutoSelect();
    writeOneTapSuppressCookie("logout");
    clearLocalStateOnly(true);
  }, [clearLocalStateOnly]);

  const refreshSession = useCallback(() => refreshAuth({ probeMe: true }), [refreshAuth]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      workspaces,
      meta,
      loading,
      error,
      refreshAuth: refreshSession,
      logout,
      clearLocalSession,
    }),
    [user, workspaces, meta, loading, error, refreshSession, logout, clearLocalSession],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth 必须在 AuthProvider 内使用");
  }
  return ctx;
}
