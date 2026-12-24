import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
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
  type UserData,
  type WorkspaceItem,
} from "./api";
import { useScope } from "./scope";

export interface AuthContextValue {
  user: UserData | null;
  workspaces: WorkspaceItem[];
  loading: boolean;
  error: string | null;
  refreshAuth: () => Promise<{ user: UserData | null; workspaces: WorkspaceItem[] }>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { setAccountScope, resetSessionScope } = useScope();
  const [user, setUser] = useState<UserData | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshAuth = useCallback(async () => {
    setError(null);
    try {
      await ensureBootstrap().catch(() => null);
      const me = await fetchMe();
      setAccountScope(me.id);
      const ws = await fetchWorkspaces();
      setUser(me);
      setWorkspaces(ws);
      setLoading(false);
      return { user: me, workspaces: ws };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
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
  }, [refreshAuth]);

  const logout = useCallback(async () => {
    try {
      await logoutAccount();
    } finally {
      setUser(null);
      setWorkspaces([]);
      resetSessionScope(queryClient);
    }
  }, [queryClient, resetSessionScope]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      workspaces,
      loading,
      error,
      refreshAuth,
      logout,
    }),
    [user, workspaces, loading, error, refreshAuth, logout],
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
