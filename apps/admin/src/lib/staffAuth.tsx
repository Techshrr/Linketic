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
import type { CaptchaSubmission } from "@linketic/ui";
import {
  StaffApiError,
  setStaffCsrfToken,
  setStaffUnauthorizedHandler,
  staffFetch,
} from "./staffClient";

const STAFF_AUTH_CHANNEL_NAME = "lk_staff_auth";
const STAFF_AUTH_STORAGE_KEY = "lk_staff_auth_event";

type StaffAuthBroadcastMessage = {
  type: "login" | "logout";
  staffId?: string | null;
  ts: number;
};

export type StaffRole =
  | "super_admin"
  | "support"
  | "review"
  | "finance"
  | "ops"
  | "security";

export interface StaffProfile {
  id: string;
  label?: string;
  display_name?: string;
  email?: string;
  role?: string;
  state?: string;
  facts?: Record<string, string>;
}

interface BootstrapResponse {
  authenticated: boolean;
  dev_login_enabled: boolean;
  csrf: string;
  staff: StaffProfile | null;
  role: string | null;
}

export interface StaffAuthContextValue {
  staff: StaffProfile | null;
  role: string | null;
  loading: boolean;
  bootstrapError: string | null;
  devLoginEnabled: boolean;
  refreshStaff: () => Promise<StaffProfile | null>;
  login: (
    email: string,
    password: string,
    captcha?: CaptchaSubmission | null,
  ) => Promise<StaffProfile>;
  devLogin: (role: StaffRole) => Promise<StaffProfile>;
  logout: () => Promise<void>;
}

const StaffAuthContext = createContext<StaffAuthContextValue | null>(null);

export function StaffAuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const prevStaffIdRef = useRef<string | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const loggingOutRef = useRef(false);
  const [staff, setStaff] = useState<StaffProfile | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [devLoginEnabled, setDevLoginEnabled] = useState(false);

  const broadcastAuthEvent = useCallback((type: "login" | "logout", staffId?: string | null) => {
    const payload: StaffAuthBroadcastMessage = {
      type,
      staffId: staffId ?? null,
      ts: Date.now(),
    };
    try {
      if (channelRef.current) {
        channelRef.current.postMessage(payload);
        return;
      }
    } catch {
      // 回退到 localStorage storage 事件
    }
    try {
      window.localStorage.setItem(STAFF_AUTH_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 忽略受限存储
    }
  }, []);

  const syncStaffIdentity = useCallback(
    (nextStaff: StaffProfile | null, nextRole: string | null) => {
      const nextId = nextStaff?.id ?? null;
      if (prevStaffIdRef.current !== null && prevStaffIdRef.current !== nextId) {
        queryClient.clear();
      }
      prevStaffIdRef.current = nextId;
      setStaff(nextStaff);
      setRole(nextRole);
    },
    [queryClient],
  );

  const clearExpiredSession = useCallback(
    (broadcast: boolean) => {
      if (loggingOutRef.current) return;
      const hadSession = prevStaffIdRef.current !== null;
      setStaffCsrfToken(null);
      queryClient.clear();
      prevStaffIdRef.current = null;
      setStaff(null);
      setRole(null);
      setBootstrapError(null);
      setLoading(false);
      if (broadcast && hadSession) {
        broadcastAuthEvent("logout", null);
      }
    },
    [broadcastAuthEvent, queryClient],
  );

  const refreshStaff = useCallback(async () => {
    setBootstrapError(null);
    if (!prevStaffIdRef.current) {
      setLoading(true);
    }
    try {
      const boot = await staffFetch<BootstrapResponse>("/staff/auth/bootstrap");
      if (boot.csrf) setStaffCsrfToken(boot.csrf);
      setDevLoginEnabled(Boolean(boot.dev_login_enabled));
      setBootstrapError(null);
      if (boot.authenticated && boot.staff) {
        syncStaffIdentity(boot.staff, boot.role ?? boot.staff.role ?? null);
        setLoading(false);
        return boot.staff;
      }
      syncStaffIdentity(null, null);
      setLoading(false);
      return null;
    } catch (err) {
      if (err instanceof StaffApiError && err.status === 401) {
        setBootstrapError(null);
        syncStaffIdentity(null, null);
        setLoading(false);
        return null;
      }
      const rawMessage = err instanceof StaffApiError ? err.message.trim() : "";
      const safeMessage =
        rawMessage && /[\u4e00-\u9fff]/.test(rawMessage)
          ? rawMessage
          : "无法连接到运营后台服务，请检查网络或服务状态后重试。";
      setBootstrapError(safeMessage);
      setLoading(false);
      return null;
    }
  }, [syncStaffIdentity]);

  useEffect(() => {
    void refreshStaff();
  }, [refreshStaff]);

  useEffect(() => {
    setStaffUnauthorizedHandler(() => {
      clearExpiredSession(true);
    });
    return () => setStaffUnauthorizedHandler(null);
  }, [clearExpiredSession]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleRemoteEvent = (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const type = (raw as { type?: unknown }).type;
      if (type === "logout") {
        clearExpiredSession(false);
      } else if (type === "login") {
        void refreshStaff();
      }
    };

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(STAFF_AUTH_CHANNEL_NAME);
        channelRef.current = channel;
        channel.onmessage = (event: MessageEvent<StaffAuthBroadcastMessage>) => {
          handleRemoteEvent(event.data);
        };
      } catch {
        channel = null;
        channelRef.current = null;
      }
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== STAFF_AUTH_STORAGE_KEY || !event.newValue) return;
      try {
        handleRemoteEvent(JSON.parse(event.newValue));
      } catch {
        // 忽略非法消息
      }
    };
    window.addEventListener("storage", onStorage);

    return () => {
      window.removeEventListener("storage", onStorage);
      if (channel) {
        try {
          channel.close();
        } catch {
          // 忽略关闭异常
        }
      }
      if (channelRef.current === channel) {
        channelRef.current = null;
      }
    };
  }, [clearExpiredSession, refreshStaff]);

  const login = useCallback(
    async (
      email: string,
      password: string,
      captcha?: CaptchaSubmission | null,
    ) => {
      const res = await staffFetch<{
        csrf?: string;
        role?: string;
        staff: StaffProfile;
      }>("/staff/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email: email.trim(),
          password,
          ...(captcha ? { captcha } : {}),
        }),
      });
      if (res.csrf) setStaffCsrfToken(res.csrf);
      setBootstrapError(null);
      syncStaffIdentity(res.staff, res.role ?? res.staff.role ?? null);
      setLoading(false);
      broadcastAuthEvent("login", res.staff.id);
      return res.staff;
    },
    [broadcastAuthEvent, syncStaffIdentity],
  );

  const devLogin = useCallback(async (selectedRole: StaffRole) => {
    const res = await staffFetch<{
      csrf?: string;
      role?: string;
      staff?: StaffProfile;
    }>("/staff/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ role: selectedRole }),
    });
    if (res.csrf) setStaffCsrfToken(res.csrf);
    const boot = await staffFetch<BootstrapResponse>("/staff/auth/bootstrap");
    if (boot.csrf) setStaffCsrfToken(boot.csrf);
    setDevLoginEnabled(Boolean(boot.dev_login_enabled));
    if (boot.authenticated && boot.staff) {
      setBootstrapError(null);
      syncStaffIdentity(boot.staff, boot.role ?? boot.staff.role ?? selectedRole);
      setLoading(false);
      broadcastAuthEvent("login", boot.staff.id);
      return boot.staff;
    }
    const fallback = res.staff ?? {
      id: selectedRole,
      label: selectedRole,
      role: selectedRole,
      state: "active",
    };
    setBootstrapError(null);
    syncStaffIdentity(fallback, res.role ?? selectedRole);
    setLoading(false);
    broadcastAuthEvent("login", fallback.id);
    return fallback;
  }, [broadcastAuthEvent, syncStaffIdentity]);

  const logout = useCallback(async () => {
    loggingOutRef.current = true;
    try {
      const res = await staffFetch<{ ok?: boolean; csrf?: string }>(
        "/api/v1/staff/logout",
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
      if (res?.csrf) {
        setStaffCsrfToken(res.csrf);
      } else {
        setStaffCsrfToken(null);
      }
    } catch {
      setStaffCsrfToken(null);
    } finally {
      queryClient.clear();
      syncStaffIdentity(null, null);
      setBootstrapError(null);
      broadcastAuthEvent("logout", null);
      setLoading(true);
      await refreshStaff();
      loggingOutRef.current = false;
    }
  }, [broadcastAuthEvent, queryClient, refreshStaff, syncStaffIdentity]);

  const value = useMemo<StaffAuthContextValue>(
    () => ({
      staff,
      role,
      loading,
      bootstrapError,
      devLoginEnabled,
      refreshStaff,
      login,
      devLogin,
      logout,
    }),
    [staff, role, loading, bootstrapError, devLoginEnabled, refreshStaff, login, devLogin, logout],
  );

  return (
    <StaffAuthContext.Provider value={value}>
      {children}
    </StaffAuthContext.Provider>
  );
}

export function useStaffAuth(): StaffAuthContextValue {
  const ctx = useContext(StaffAuthContext);
  if (!ctx) throw new Error("useStaffAuth 必须在 StaffAuthProvider 内使用");
  return ctx;
}
