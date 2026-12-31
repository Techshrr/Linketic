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
import { fetchPublicMeta, resetPublicMetaCache, type PublicMeta } from "./meta";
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
}

const AuthContext = createContext<AuthContextValue | null>(null);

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

  const refreshAuth = useCallback(async (options?: { probeMe?: boolean }) => {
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
      if (prevAccountIdRef.current && prevAccountIdRef.current !== me.id) {
        resetCsrfCache();
        resetPublicMetaCache();
        void fetchPublicMeta().then((data) => {
          setMeta(data);
          syncAppearanceFromMeta(data);
        });
      }
      prevAccountIdRef.current = me.id;
      setAccountScope(me.id);
      const ws = await fetchWorkspaces();
      setUser(me);
      setWorkspaces(ws);
      setLoading(false);
      return { user: me, workspaces: ws };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        prevAccountIdRef.current = null;
        setUser(null);
        setWorkspaces([]);
        setAccountScope(null);
        setLoading(false);
        return { user: null, workspaces: [] };
      }
      setError(err instanceof Error ? err.message : "会话检查失败，请稍后重试。");
      setLoading(false);
      return { user: null, workspaces: [] };
    }
  }, [setAccountScope]);

  useEffect(() => {
    void refreshAuth();
    let cancelled = false;
    void fetchPublicMeta().then((data) => {
      if (cancelled) return;
      setMeta(data);
      syncAppearanceFromMeta(data);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshAuth]);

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
      if (
        detail?.source === "reset" ||
        detail?.source === "system" ||
        detail?.source === "policy" ||
        detail?.pref === null
      ) {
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
      prevAccountIdRef.current = null;
      resetCsrfCache();
      resetPublicMetaCache();
      setUser(null);
      setWorkspaces([]);
      resetSessionScope(queryClient);
    }
  }, [queryClient, resetSessionScope]);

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
    }),
    [user, workspaces, meta, loading, error, refreshSession, logout],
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
