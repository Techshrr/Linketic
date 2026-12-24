import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { setStaffCsrfToken, StaffApiError, staffFetch } from "./staffClient";

export type StaffRole = "support" | "review" | "finance" | "ops" | "security";

export interface StaffProfile {
  id: string;
  label?: string;
  display_name?: string;
  email?: string;
  role?: string;
  state?: string;
  facts?: Record<string, string>;
}

export interface StaffAuthContextValue {
  staff: StaffProfile | null;
  role: string | null;
  loading: boolean;
  refreshStaff: () => Promise<StaffProfile | null>;
  devLogin: (role: StaffRole) => Promise<StaffProfile>;
  logout: () => Promise<void>;
}

const StaffAuthContext = createContext<StaffAuthContextValue | null>(null);

export function StaffAuthProvider({ children }: { children: ReactNode }) {
  const [staff, setStaff] = useState<StaffProfile | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refreshStaff = useCallback(async () => {
    try {
      const boot = await staffFetch<{ csrf: string; role?: string }>("/api/v1/staff/bootstrap");
      setStaffCsrfToken(boot.csrf);
      if (boot.role) setRole(boot.role);
      const me = await staffFetch<StaffProfile>("/api/v1/staff/me");
      setStaff(me);
      setRole(me.role ?? boot.role ?? null);
      setLoading(false);
      return me;
    } catch (err) {
      if (err instanceof StaffApiError && (err.status === 401 || err.status === 403)) {
        setStaff(null);
        setRole(null);
        setLoading(false);
        return null;
      }
      setStaff(null);
      setRole(null);
      setLoading(false);
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshStaff();
  }, [refreshStaff]);

  const devLogin = useCallback(async (selectedRole: StaffRole) => {
    const res = await staffFetch<{ csrf?: string; role?: string; staff?: StaffProfile }>(
      "/staff/auth/dev-login",
      {
        method: "POST",
        body: JSON.stringify({ role: selectedRole }),
      },
    );
    if (res.csrf) setStaffCsrfToken(res.csrf);
    const boot = await staffFetch<{ csrf: string; role?: string }>("/api/v1/staff/bootstrap");
    setStaffCsrfToken(boot.csrf);
    const me = await staffFetch<StaffProfile>("/api/v1/staff/me");
    setStaff(me);
    setRole(me.role ?? boot.role ?? selectedRole);
    return me;
  }, []);

  const logout = useCallback(async () => {
    try {
      await staffFetch("/api/v1/staff/logout", {
        method: "POST",
        body: JSON.stringify({}),
      });
    } finally {
      setStaffCsrfToken(null);
      setStaff(null);
      setRole(null);
    }
  }, []);

  const value = useMemo<StaffAuthContextValue>(
    () => ({ staff, role, loading, refreshStaff, devLogin, logout }),
    [staff, role, loading, refreshStaff, devLogin, logout],
  );

  return <StaffAuthContext.Provider value={value}>{children}</StaffAuthContext.Provider>;
}

export function useStaffAuth(): StaffAuthContextValue {
  const ctx = useContext(StaffAuthContext);
  if (!ctx) throw new Error("useStaffAuth 必须在 StaffAuthProvider 内使用");
  return ctx;
}
