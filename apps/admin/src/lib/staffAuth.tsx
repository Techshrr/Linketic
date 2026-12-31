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
import { setStaffCsrfToken, staffFetch } from "./staffClient";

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
  const [staff, setStaff] = useState<StaffProfile | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [devLoginEnabled, setDevLoginEnabled] = useState(false);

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

  const refreshStaff = useCallback(async () => {
    try {
      const boot = await staffFetch<BootstrapResponse>("/staff/auth/bootstrap");
      if (boot.csrf) setStaffCsrfToken(boot.csrf);
      setDevLoginEnabled(Boolean(boot.dev_login_enabled));
      if (boot.authenticated && boot.staff) {
        syncStaffIdentity(boot.staff, boot.role ?? boot.staff.role ?? null);
        setLoading(false);
        return boot.staff;
      }
      syncStaffIdentity(null, null);
      setLoading(false);
      return null;
    } catch {
      syncStaffIdentity(null, null);
      setLoading(false);
      return null;
    }
  }, [syncStaffIdentity]);

  useEffect(() => {
    void refreshStaff();
  }, [refreshStaff]);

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
      syncStaffIdentity(res.staff, res.role ?? res.staff.role ?? null);
      setLoading(false);
      return res.staff;
    },
    [syncStaffIdentity],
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
      syncStaffIdentity(boot.staff, boot.role ?? boot.staff.role ?? selectedRole);
      setLoading(false);
      return boot.staff;
    }
    const fallback = res.staff ?? {
      id: selectedRole,
      label: selectedRole,
      role: selectedRole,
      state: "active",
    };
    syncStaffIdentity(fallback, res.role ?? selectedRole);
    setLoading(false);
    return fallback;
  }, [syncStaffIdentity]);

  const logout = useCallback(async () => {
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
      setLoading(true);
      await refreshStaff();
    }
  }, [queryClient, refreshStaff, syncStaffIdentity]);

  const value = useMemo<StaffAuthContextValue>(
    () => ({
      staff,
      role,
      loading,
      devLoginEnabled,
      refreshStaff,
      login,
      devLogin,
      logout,
    }),
    [staff, role, loading, devLoginEnabled, refreshStaff, login, devLogin, logout],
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
