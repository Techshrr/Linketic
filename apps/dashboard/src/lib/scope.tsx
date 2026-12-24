import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { QueryClient } from "@tanstack/react-query";

/**
 * 前端状态严格按「区域 + 账号 + 工作空间 wid」分区。
 * slug 仅用于 URL 展示，禁止单独作为缓存键或权限判断依据。
 */
export interface ScopeState {
  region: string;
  accountId: string | null;
  workspaceId: string | null;
  workspaceSlug: string | null;
}

export interface ScopeContextValue {
  scope: ScopeState;
  setWorkspaceScope: (next: { workspaceId: string | null; workspaceSlug: string | null }) => void;
  setAccountScope: (accountId: string | null) => void;
  resetSessionScope: (queryClient: QueryClient) => void;
  /** 获取绑定当前分区的 AbortSignal；切换账号或空间时自动中止旧请求 */
  getAbortSignal: () => AbortSignal;
}

const DEFAULT_SCOPE: ScopeState = {
  region: "global",
  accountId: null,
  workspaceId: null,
  workspaceSlug: null,
};

const ScopeContext = createContext<ScopeContextValue | null>(null);

export function buildScopePrefix(scope: Pick<ScopeState, "region" | "accountId" | "workspaceId">) {
  return [
    "scope",
    scope.region,
    scope.accountId ?? "anon",
    scope.workspaceId ?? "none",
  ] as const;
}

export const scopeQueryKeys = {
  resources: (scope: Pick<ScopeState, "region" | "accountId" | "workspaceId">, filter: string) =>
    [...buildScopePrefix(scope), "resources", filter] as const,
  workspaceDetail: (scope: Pick<ScopeState, "region" | "accountId" | "workspaceId">) =>
    [...buildScopePrefix(scope), "workspace"] as const,
  bootstrap: (region: string) => ["scope", region, "bootstrap"] as const,
};

export function ScopeProvider({
  children,
  initialRegion = "global",
  queryClient,
}: {
  children: ReactNode;
  initialRegion?: string;
  queryClient: QueryClient;
}) {
  const [scope, setScope] = useState<ScopeState>({
    ...DEFAULT_SCOPE,
    region: initialRegion,
  });
  const abortRef = useRef<AbortController>(new AbortController());

  const abortAndRenew = useCallback(() => {
    abortRef.current.abort();
    abortRef.current = new AbortController();
  }, []);

  const setWorkspaceScope = useCallback(
    (next: { workspaceId: string | null; workspaceSlug: string | null }) => {
      setScope((prev) => {
        if (prev.workspaceId === next.workspaceId && prev.workspaceSlug === next.workspaceSlug) {
          return prev;
        }
        abortAndRenew();
        void queryClient.cancelQueries({
          queryKey: ["scope", prev.region, prev.accountId ?? "anon"],
        });
        return {
          ...prev,
          workspaceId: next.workspaceId,
          workspaceSlug: next.workspaceSlug,
        };
      });
    },
    [abortAndRenew, queryClient],
  );

  const setAccountScope = useCallback(
    (accountId: string | null) => {
      setScope((prev) => {
        if (prev.accountId === accountId) return prev;
        abortAndRenew();
        queryClient.clear();
        return {
          ...prev,
          accountId,
          workspaceId: null,
          workspaceSlug: null,
        };
      });
    },
    [abortAndRenew, queryClient],
  );

  const resetSessionScope = useCallback(
    (qc: QueryClient) => {
      abortAndRenew();
      qc.clear();
      setScope((prev) => ({
        ...DEFAULT_SCOPE,
        region: prev.region,
      }));
    },
    [abortAndRenew],
  );

  const getAbortSignal = useCallback(() => abortRef.current.signal, []);

  const value = useMemo<ScopeContextValue>(
    () => ({
      scope,
      setWorkspaceScope,
      setAccountScope,
      resetSessionScope,
      getAbortSignal,
    }),
    [scope, setWorkspaceScope, setAccountScope, resetSessionScope, getAbortSignal],
  );

  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

export function useScope(): ScopeContextValue {
  const ctx = useContext(ScopeContext);
  if (!ctx) {
    throw new Error("useScope 必须在 ScopeProvider 内使用");
  }
  return ctx;
}
