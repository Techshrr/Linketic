import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  Field,
  Icon,
  ListSkeleton,
  PasswordInput,
  PasswordStrengthMeter,
  QrCodeSvg,
  Select,
  SplitSectionSkeleton,
  StatusBadge,
  SubtabsSkeleton,
  TextInput,
  evaluatePasswordStrength,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { AccountSubtabs, DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, formatApiError } from "../lib/api";
import {
  changeEmail,
  changePassword,
  confirmMfaEnrollment,
  disableMfa,
  downloadPrivacyExport,
  getNotificationPreferences,
  listPrivacyExports,
  listSessions,
  logoutAllDevices,
  requestPrivacyAction,
  retryPrivacyExport,
  revokeSession,
  rotateRecoveryCodes,
  startMfaEnrollment,
  startSocialAuth,
  submitGoogleCredential,
  unlinkIdentity,
  updateMe,
  updateNotificationPreferences,
  type MfaStartData,
  type PrivacyExportItem,
} from "../lib/apiM2";
import { useAuth } from "../lib/auth";
import { loadGoogleGisScript } from "../lib/googleGis";
import { formatDateTime } from "../lib/resourceStatus";
import {
  formatAuthMethodZh,
  formatDecimalBytes,
  formatJobStateZh,
  isLocalHostname,
  isValidEmail,
} from "../lib/meta";

/** 将原始 User-Agent 解析为可读的「浏览器 · 操作系统」名称 */
function formatUserAgentLabel(raw: string | undefined): string {
  const ua = (raw ?? "").trim();
  if (!ua) return "浏览器设备";
  if (!ua.includes("Mozilla/") && !ua.includes("AppleWebKit") && ua.length <= 42) {
    return ua;
  }
  let browser = "浏览器";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\//i.test(ua)) browser = "Opera";
  else if (/MicroMessenger/i.test(ua)) browser = "微信内置浏览器";
  else if (/Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";
  else if (/curl\//i.test(ua)) browser = "cURL 命令行";

  let os = "";
  if (/Windows NT/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Linux/i.test(ua)) os = "Linux";

  return os ? `${browser} · ${os}` : browser;
}

function BrandProviderIcon({ provider }: { provider: "google" | "github" }) {
  if (provider === "google") {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
        <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3h3.86c2.26-2.08 3.56-5.15 3.56-8.87z" />
        <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A12 12 0 0 0 12 24z" />
        <path fill="#FBBC05" d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.63H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.37l3.98-3.09z" />
        <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.63l3.98 3.09c.95-2.85 3.6-4.97 6.73-4.97z" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="shrink-0">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-2c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.35.78 1.05.78 2.12v3.14c0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
    </svg>
  );
}

function RequireAuthGuard({ children, title }: { children: React.ReactNode; title: string }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <DashboardShell title={title}>
        <SubtabsSkeleton count={4} className="mb-5" />
        <div className="py-2" role="status" aria-label="正在加载账号信息">
          <SplitSectionSkeleton sections={2} fieldsPerSection={3} gridCols={1} />
        </div>
      </DashboardShell>
    );
  }
  if (!user) {
    return (
      <DashboardShell title={title}>
        <div className="py-12">
          <EmptyState
            kind="forbidden"
            title="请先登录"
            description="个人中心页面仅对已登录账号开放。"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary no-underline">
                前往登录
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }
  return <>{children}</>;
}

export function ProfilePage() {
  const { user, refreshAuth } = useAuth();
  const [displayName, setDisplayName] = useState(user?.display_name ?? "");
  const [timeZone, setTimeZone] = useState(user?.time_zone ?? "UTC");
  const [pending, setPending] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "danger"; text: string }>();

  useEffect(() => {
    if (!user) return;
    setDisplayName(user.display_name);
    setTimeZone(user.time_zone || "UTC");
  }, [user]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setMsg(null);
    try {
      await updateMe({ display_name: displayName.trim(), time_zone: timeZone.trim() || "UTC" });
      await refreshAuth();
      setMsg({ tone: "ok", text: "个人资料已保存。" });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <RequireAuthGuard title="个人资料">
      <DashboardShell title="个人资料" subtitle="管理显示名称与偏好时区">
        <AccountSubtabs />
        <div className="space-y-4">
          {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

          <form className="dash-split-stack" onSubmit={onSubmit}>
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">基本信息</h2>
                <p className="dash-split-desc">
                  设置您在团队空间、协作邀请与操作记录中展示的名称。如需更换登录邮箱，请前往「安全与登录」。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="当前邮箱">
                  {(props) => <TextInput {...props} value={user?.email ?? ""} disabled />}
                </Field>
                <Field label="显示名称" required>
                  {(props) => (
                    <TextInput
                      {...props}
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  )}
                </Field>
              </div>
            </section>

            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">偏好时区</h2>
                <p className="dash-split-desc">
                  用于个人界面时间显示偏好；访问统计报表窗口仍统一采用 UTC 口径。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="默认时区">
                  {(props) => (
                    <Select
                      {...props}
                      value={timeZone}
                      onChange={(e) => setTimeZone(e.target.value)}
                    >
                      <option value="Asia/Shanghai">Asia/Shanghai（中国标准时间 UTC+8）</option>
                      <option value="Asia/Hong_Kong">Asia/Hong_Kong（香港时间 UTC+8）</option>
                      <option value="Asia/Taipei">Asia/Taipei（台北时间 UTC+8）</option>
                      <option value="Asia/Singapore">Asia/Singapore（新加坡时间 UTC+8）</option>
                      <option value="Asia/Tokyo">Asia/Tokyo（东京时间 UTC+9）</option>
                      <option value="UTC">UTC（协调世界时）</option>
                      <option value="Europe/London">Europe/London（伦敦时间）</option>
                      <option value="America/Los_Angeles">America/Los_Angeles（太平洋时间）</option>
                      <option value="America/New_York">America/New_York（美国东部时间）</option>
                      {![
                        "Asia/Shanghai",
                        "Asia/Hong_Kong",
                        "Asia/Taipei",
                        "Asia/Singapore",
                        "Asia/Tokyo",
                        "UTC",
                        "Europe/London",
                        "America/Los_Angeles",
                        "America/New_York",
                      ].includes(timeZone) && timeZone ? (
                        <option value={timeZone}>{timeZone}</option>
                      ) : null}
                    </Select>
                  )}
                </Field>
                <div>
                  <Button type="submit" variant="primary" pending={pending} loadingLabel="保存中…">
                    保存资料
                  </Button>
                </div>
              </div>
            </section>
          </form>
        </div>
      </DashboardShell>
    </RequireAuthGuard>
  );
}

export function SecurityPage() {
  const { user, meta, refreshAuth, clearLocalSession } = useAuth();
  const minPwLen = Math.max(8, Math.min(32, meta?.min_password_length ?? 8));
  const navigate = useNavigate();

  const [notice, setNotice] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [pwError, setPwError] = useState<string | null>(null);
  const [mfaStart, setMfaStart] = useState<MfaStartData | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaConfirming, setMfaConfirming] = useState(false);
  const [disableMfaOpen, setDisableMfaOpen] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [logoutAllOpen, setLogoutAllOpen] = useState(false);
  const [googleLinkTx, setGoogleLinkTx] = useState<{ transaction: string; nonce: string } | null>(null);
  const [googleLinkFixture, setGoogleLinkFixture] = useState(
    import.meta.env.DEV ? "fixture-google:sub-link:demo@linketic.test" : "",
  );
  const [googleGisStatus, setGoogleGisStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [googleGisError, setGoogleGisError] = useState<string | null>(null);
  const [googleGisRetryEpoch, setGoogleGisRetryEpoch] = useState(0);
  const [mfaHighlighted, setMfaHighlighted] = useState(false);
  const mfaSectionRef = useRef<HTMLElement | null>(null);
  const passwordSectionRef = useRef<HTMLElement | null>(null);
  const mfaHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isLiveGoogleLink = meta?.auth_mode === "live" && Boolean(meta?.google_client_id);

  const focusSection = useCallback((sectionId: "mfa" | "password") => {
    const target = sectionId === "mfa" ? mfaSectionRef.current : passwordSectionRef.current;
    if (!target) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "center",
    });
    target.focus({ preventScroll: true });
    if (sectionId === "mfa") {
      setMfaHighlighted(true);
      if (mfaHighlightTimerRef.current) clearTimeout(mfaHighlightTimerRef.current);
      mfaHighlightTimerRef.current = setTimeout(() => {
        setMfaHighlighted(false);
      }, 2200);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (mfaHighlightTimerRef.current) clearTimeout(mfaHighlightTimerRef.current);
    };
  }, []);

  // 挂载或 hash 变化指向 #mfa 时平滑滚动定位并温和聚焦高亮
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncHash = () => {
      if (window.location.hash === "#mfa") {
        window.requestAnimationFrame(() => focusSection("mfa"));
      }
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, [focusSection, user?.id]);

  const hasPassword = Boolean(user?.methods?.includes("password"));
  const hasMfa = Boolean(user?.mfa);
  const emailBadge =
    user?.state === "active"
      ? { tone: "ok" as const, icon: "ok" as const, label: "已验证" }
      : user?.state === "closing"
        ? { tone: "warn" as const, icon: "warn" as const, label: "注销冷静期" }
        : user?.state === "suspended"
          ? { tone: "danger" as const, icon: "danger" as const, label: "账号受限" }
          : { tone: "warn" as const, icon: "pending" as const, label: "待验证" };

  const clearGoogleLinkState = (cancelNotice?: string) => {
    setGoogleLinkTx(null);
    setGoogleGisStatus("idle");
    setGoogleGisError(null);
    if (cancelNotice) {
      setNotice({ tone: "info", text: cancelNotice });
    }
  };

  useEffect(() => {
    if (!googleLinkTx || !isLiveGoogleLink || !meta?.google_client_id) return;
    let cancelled = false;
    setGoogleGisStatus("loading");
    setGoogleGisError(null);

    const prepareOAuth2 = async () => {
      try {
        await loadGoogleGisScript();
        if (cancelled) return;
        const oauth2 = window.google?.accounts?.oauth2;
        if (!oauth2 || typeof oauth2.initTokenClient !== "function") {
          throw new Error("未检测到 Google OAuth2 授权组件接口");
        }
        setGoogleGisStatus("ready");
      } catch (err) {
        if (cancelled) return;
        setGoogleGisStatus("error");
        setGoogleGisError(
          err instanceof Error && err.message
            ? `${err.message}，请检查网络或点击重试加载。`
            : "Google 授权脚本加载失败，请检查网络或点击重试加载。",
        );
      }
    };

    void prepareOAuth2();
    return () => {
      cancelled = true;
    };
  }, [googleLinkTx, isLiveGoogleLink, meta?.google_client_id, googleGisRetryEpoch]);

  const handleConfirmGoogleLink = () => {
    if (!googleLinkTx || !meta?.google_client_id) return;
    const oauth2 = window.google?.accounts?.oauth2;
    if (!oauth2 || typeof oauth2.initTokenClient !== "function") {
      setGoogleGisStatus("error");
      setGoogleGisError("Google OAuth2 授权组件尚未就绪，请点击重试加载。");
      return;
    }
    const activeTx = googleLinkTx;
    const tokenClient = oauth2.initTokenClient({
      client_id: meta.google_client_id,
      scope: "openid email profile",
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          if (resp.error && resp.error !== "access_denied") {
            setNotice({ tone: "danger", text: resp.error_description || "Google 授权未完成，请重试。" });
          }
          return;
        }
        void (async () => {
          try {
            await submitGoogleCredential(activeTx.transaction, resp.access_token as string, "button");
            clearGoogleLinkState();
            await refreshAuth();
            setNotice({ tone: "ok", text: "已成功绑定 Google 登录方式。" });
          } catch (err) {
            clearGoogleLinkState();
            setNotice({ tone: "danger", text: formatApiError(err) });
          }
        })();
      },
    });
    tokenClient.requestAccessToken({ prompt: "select_account" });
  };

  const sessionsQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "sessions"],
    queryFn: ({ signal }) => listSessions(signal),
    enabled: Boolean(user),
  });

  const runWithStepUp = async (fn: () => Promise<void>) => {
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      setNotice({ tone: "danger", text: formatApiError(err) });
    }
  };

  return (
    <RequireAuthGuard title="安全与登录">
      <DashboardShell title="安全与登录" subtitle="登录设备、密码、第三方账号与两步验证">
        <AccountSubtabs />
        <div className="space-y-4">
          {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

          {/* 单层账号安全体检条（零多层卡片套娃） */}
          <section className="dash-health-strip" aria-label="账号安全体检">
            <div className="dash-health-item">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-blue" aria-hidden="true">
                  <Icon name="mail" size="inline" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-[var(--fg)]">邮箱验证</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <StatusBadge
                      tone={emailBadge.tone}
                      icon={emailBadge.icon}
                      label={emailBadge.label}
                    />
                  </div>
                </div>
              </div>
              {user?.state !== "active" && user?.state !== "closing" && user?.state !== "suspended" ? (
                <Link
                  to="/verify-email"
                  className="lk-btn lk-btn-secondary lk-btn-sm shrink-0 whitespace-nowrap no-underline"
                >
                  前往验证
                </Link>
              ) : null}
            </div>

            <div className="dash-health-item">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-purple" aria-hidden="true">
                  <Icon name="lock" size="inline" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-[var(--fg)]">登录密码</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <StatusBadge
                      tone={hasPassword ? "ok" : "warn"}
                      icon={hasPassword ? "ok" : "pending"}
                      label={hasPassword ? "已设置" : "未设置"}
                    />
                  </div>
                </div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                className="shrink-0 whitespace-nowrap"
                onClick={() => focusSection("password")}
              >
                {hasPassword ? "修改" : "去设置"}
              </Button>
            </div>

            <div className="dash-health-item">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="lk-icon-chip lk-icon-chip-sm lk-icon-chip-green" aria-hidden="true">
                  <Icon name="security" size="inline" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-[var(--fg)]">两步验证（TOTP）</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <StatusBadge
                      tone={hasMfa ? "ok" : "warn"}
                      icon={hasMfa ? "ok" : "pending"}
                      label={hasMfa ? "已开启" : "未开启"}
                    />
                  </div>
                </div>
              </div>
              <Button
                variant={hasMfa ? "secondary" : "primary"}
                size="sm"
                className="shrink-0 whitespace-nowrap"
                onClick={() => focusSection("mfa")}
              >
                {hasMfa ? "管理" : "立即开启"}
              </Button>
            </div>
          </section>

          {recoveryCodes ? (
            <Alert tone="warn" title="请立即保存这 10 个单次恢复码（仅显示本次）">
              <div className="mt-2 space-y-3">
                <p className="text-xs">
                  关闭此提示后将无法再次查看明文恢复码；每个恢复码仅可使用一次。
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  {recoveryCodes.map((code) => (
                    <code
                      key={code}
                      className="rounded border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-center text-xs font-semibold text-[var(--fg)]"
                    >
                      {code}
                    </code>
                  ))}
                </div>
                <CopyField label="全部恢复码" value={recoveryCodes.join("\n")} copyLabel="复制全部" />
                <Button variant="secondary" size="sm" onClick={() => setRecoveryCodes(null)}>
                  我已安全保存，关闭提示
                </Button>
              </div>
            </Alert>
          ) : null}

          <div className="dash-split-stack">
            {/* 活跃会话台账 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">已登录设备会话</h2>
                <p className="dash-split-desc">
                  查看当前活跃的浏览器与客户端登录记录。发现异常设备请立即撤销或退出全部设备。
                </p>
                <div className="pt-1">
                  <Button variant="danger-ghost" size="sm" onClick={() => setLogoutAllOpen(true)}>
                    退出所有设备
                  </Button>
                </div>
              </div>

              <div className="dash-split-body">
                {sessionsQuery.isError ? (
                  <Alert tone="danger">
                    会话列表加载失败：{formatApiError(sessionsQuery.error)}
                  </Alert>
                ) : sessionsQuery.isLoading ? (
                  <ListSkeleton rows={3} showAvatar />
                ) : (sessionsQuery.data ?? []).length === 0 ? (
                  <div className="dash-ledger py-6 text-sm text-[var(--muted)]">暂无会话记录。</div>
                ) : (
                  <ul className="dash-ledger divide-y divide-[var(--line)]">
                    {(sessionsQuery.data ?? []).map((s) => (
                      <li
                        key={s.id}
                        className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-1 py-3.5 text-sm"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className="truncate font-medium text-[var(--fg)]"
                              title={s.device || "浏览器设备"}
                            >
                              {formatUserAgentLabel(s.device)}
                            </span>
                            {s.current ? <StatusBadge tone="ok" dot={false} label="当前设备" /> : null}
                          </div>
                          <p className="lk-tabular text-xs text-[var(--muted)]">
                            最近活跃：{formatDateTime(s.seen_at)} · 过期时间：{formatDateTime(s.expires_at)}
                          </p>
                        </div>
                        {!s.current ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void runWithStepUp(async () => {
                                await revokeSession(s.id);
                                await sessionsQuery.refetch();
                                setNotice({ tone: "ok", text: "已退出该设备。" });
                              })
                            }
                          >
                            撤销
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            {/* 两步验证 TOTP 与恢复码 */}
            <section
              id="mfa"
              ref={mfaSectionRef}
              tabIndex={-1}
              data-highlight={mfaHighlighted ? "true" : undefined}
              className="dash-split-section dash-section-anchor"
            >
              <div className="dash-split-aside">
                <h2 className="dash-split-title">两步验证</h2>
                <p className="dash-split-desc">
                  使用验证器应用生成动态验证码保护账号安全，并妥善保管单次恢复码。
                </p>
                <div className="pt-1">
                  <StatusBadge
                    tone={user?.mfa ? "ok" : "neutral"}
                    icon={user?.mfa ? "ok" : "pending"}
                    label={user?.mfa ? "已启用" : "未启用"}
                  />
                </div>
              </div>

              <div className="dash-split-body max-w-xl">
                {user?.mfa ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void runWithStepUp(async () => {
                          const codes = await rotateRecoveryCodes();
                          setRecoveryCodes(codes);
                          setNotice({ tone: "ok", text: "新恢复码已生成，旧恢复码已失效。" });
                        })
                      }
                    >
                      轮换恢复码
                    </Button>
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      onClick={() => setDisableMfaOpen(true)}
                    >
                      关闭两步验证
                    </Button>
                  </div>
                ) : mfaStart ? (
                  <div className="space-y-4">
                    <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
                      <div className="shrink-0 rounded-[10px] border border-[var(--line)] bg-white p-2.5">
                        <QrCodeSvg
                          value={mfaStart.setup_uri}
                          size={168}
                          ariaLabel="两步验证 TOTP 绑定二维码"
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-2">
                        <p className="text-xs leading-relaxed text-[var(--muted)]">
                          使用 Google Authenticator、1Password 或其他 TOTP 验证器扫描左侧二维码，或手动复制下方绑定 URI。
                        </p>
                        <CopyField
                          label="TOTP 绑定 URI（手动输入）"
                          value={mfaStart.setup_uri}
                          copyLabel="复制 URI"
                        />
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <div className="min-w-[180px] flex-1">
                        <TextInput
                          aria-label="6 位动态口令"
                          inputMode="numeric"
                          maxLength={6}
                          className="lk-mono tracking-[0.2em]"
                          placeholder="输入验证器生成的 6 位数字"
                          value={mfaCode}
                          onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                        />
                      </div>
                      <Button
                        variant="primary"
                        pending={mfaConfirming}
                        loadingLabel="开通中…"
                        disabled={mfaConfirming}
                        onClick={() => {
                          const cleaned = mfaCode.trim();
                          if (!/^\d{6}$/.test(cleaned)) {
                            setNotice({ tone: "warn", text: "请输入验证器应用显示的 6 位数字动态口令。" });
                            return;
                          }
                          if (mfaConfirming) return;
                          void runWithStepUp(async () => {
                            setMfaConfirming(true);
                            try {
                              const codes = await confirmMfaEnrollment(mfaStart.enrollment, cleaned);
                              setRecoveryCodes(codes);
                              setMfaStart(null);
                              setMfaCode("");
                              await refreshAuth();
                              setNotice({ tone: "ok", text: "两步验证已开启，请保存恢复码。" });
                            } finally {
                              setMfaConfirming(false);
                            }
                          });
                        }}
                      >
                        确认开通
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        // 开通 MFA 属于高危操作，提前引导安全身份核验，避免盲发触发控制台 403 报错
                        setPendingAction(() => async () => {
                          const data = await startMfaEnrollment();
                          setMfaStart(data);
                        });
                        setStepUpOpen(true);
                      }}
                    >
                      开通动态口令
                    </Button>
                  </div>
                )}
              </div>
            </section>

            {/* 修改密码 */}
            <section
              id="password"
              ref={passwordSectionRef}
              tabIndex={-1}
              className="dash-split-section dash-section-anchor"
            >
              <div className="dash-split-aside">
                <h2 className="dash-split-title">增设或修改密码</h2>
                <p className="dash-split-desc">
                  需先完成安全身份核验；新密码须至少 {minPwLen} 位并同时包含大小写字母、数字与特殊符号。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="新密码" autocomplete="new-password" error={pwError ?? undefined}>
                  {(props) => (
                    <PasswordInput
                      {...props}
                      value={newPassword}
                      onChange={(e) => {
                        setNewPassword(e.target.value);
                        if (pwError) setPwError(null);
                      }}
                      placeholder={`请输入 ${minPwLen} 位以上强密码`}
                    />
                  )}
                </Field>
                <PasswordStrengthMeter
                  password={newPassword}
                  minLength={minPwLen}
                  emailHint={user?.email}
                  invalid={Boolean(pwError)}
                />
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const res = evaluatePasswordStrength(newPassword, minPwLen, user?.email);
                      if (!res.valid) {
                        setPwError(
                          res.reason ||
                            `密码强度未达标：需至少 ${minPwLen} 位并包含大小写字母、数字与特殊符号。`,
                        );
                        return;
                      }
                      setPwError(null);
                      void runWithStepUp(async () => {
                        await changePassword(newPassword);
                        setNewPassword("");
                        await refreshAuth();
                        setNotice({ tone: "ok", text: "登录密码已更新。" });
                      });
                    }}
                  >
                    更新密码
                  </Button>
                </div>
              </div>
            </section>

            {/* 修改绑定邮箱 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">修改绑定邮箱</h2>
                <p className="dash-split-desc">
                  系统将先向新邮箱发送验证链接，完成确认后才切换账号邮箱，并同步通知原邮箱。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="新电子邮箱" autocomplete="email">
                  {(props) => (
                    <TextInput
                      {...props}
                      type="email"
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder="new@example.com"
                    />
                  )}
                </Field>
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const trimmedEmail = newEmail.trim();
                      if (!trimmedEmail) {
                        setNotice({ tone: "warn", text: "请先输入新的电子邮箱地址。" });
                        return;
                      }
                      if (!isValidEmail(trimmedEmail)) {
                        setNotice({ tone: "warn", text: "请输入有效的电子邮箱格式，例如 new@example.com。" });
                        return;
                      }
                      void runWithStepUp(async () => {
                        await changeEmail(trimmedEmail);
                        setNewEmail("");
                        setNotice({ tone: "ok", text: "验证邮件已发送至新邮箱。" });
                      });
                    }}
                  >
                    发起换绑验证
                  </Button>
                </div>
              </div>
            </section>

            {/* 第三方登录方式绑定 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">已绑定登录方式</h2>
                <p className="dash-split-desc">
                  当前方式：
                  <span className="font-medium text-[var(--fg)]">
                    {(user?.methods ?? []).map(formatAuthMethodZh).join("、") || "邮箱密码"}
                  </span>
                  ，至少需保留一种主登录方式。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <ul className="dash-ledger divide-y divide-[var(--line)]">
                  {(["google", "github"] as const).map((provider) => {
                    const linked = (user?.methods ?? []).includes(provider);
                    const label = provider === "google" ? "Google" : "GitHub";
                    return (
                      <li
                        key={provider}
                        className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-1 py-3.5 text-sm"
                      >
                        <div className="flex items-center gap-2.5">
                          <BrandProviderIcon provider={provider} />
                          <span className="font-medium text-[var(--fg)]">{label}</span>
                          <StatusBadge
                            tone={linked ? "ok" : "neutral"}
                            dot={false}
                            label={linked ? "已绑定" : "未绑定"}
                          />
                        </div>
                        {linked ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void runWithStepUp(async () => {
                                await unlinkIdentity(provider);
                                await refreshAuth();
                                setNotice({ tone: "ok", text: `已解绑 ${label}。` });
                              })
                            }
                          >
                            解绑 {label}
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={provider === "google" && googleLinkTx !== null}
                            onClick={() =>
                              void runWithStepUp(async () => {
                                const started = await startSocialAuth(provider, "link", "/account/security");
                                if (provider === "google") {
                                  // Google 绑定使用 oauth2.initTokenClient 获取 access_token（失败时允许安全重试）
                                  setGoogleGisError(null);
                                  setGoogleLinkTx({
                                    transaction: started.transaction,
                                    nonce: started.nonce ?? "",
                                  });
                                  setNotice({
                                    tone: "info",
                                    text:
                                      meta?.auth_mode === "live"
                                        ? "已准备 Google 绑定事务，正在加载授权按钮。"
                                        : "已发起本地 Google 绑定事务，请在下方测试适配器中确认绑定。",
                                  });
                                  return;
                                }
                                if (started.authorization_url) {
                                  window.location.assign(started.authorization_url);
                                  return;
                                }
                                setNotice({
                                  tone: "warn",
                                  text: `已发起 ${label} 绑定事务，但当前环境未配置外部 OAuth 跳转地址。`,
                                });
                              })
                            }
                          >
                            {provider === "google" && googleLinkTx !== null ? "绑定进行中…" : `绑定 ${label}`}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>

                {googleLinkTx ? (
                  <div
                    data-testid="google-link-panel"
                    className="space-y-2.5 border-t border-[var(--line)] pt-4"
                  >
                    {isLiveGoogleLink ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-medium text-[var(--fg)]">Google 账号绑定</p>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => clearGoogleLinkState("已取消 Google 绑定事务。")}
                          >
                            取消绑定
                          </Button>
                        </div>
                        {googleGisStatus === "loading" ? (
                          <p className="text-xs text-[var(--muted)]" role="status">
                            正在加载 Google 授权组件…
                          </p>
                        ) : null}
                        {googleGisStatus === "error" ? (
                          <div className="space-y-2">
                            <Alert tone="danger">
                              {googleGisError || "Google 授权脚本加载失败，请重试。"}
                            </Alert>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => setGoogleGisRetryEpoch((epoch) => epoch + 1)}
                              >
                                重试加载
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => clearGoogleLinkState("已取消 Google 绑定事务。")}
                              >
                                取消
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {googleGisStatus === "ready" ? (
                          <>
                            <p className="text-xs text-[var(--muted)]">
                              请点击下方按钮打开 Google 账号选择器完成绑定：
                            </p>
                            <button
                              type="button"
                              data-testid="google-link-button-host"
                              className="dash-social-btn"
                              onClick={handleConfirmGoogleLink}
                            >
                              <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
                                <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3h3.86c2.26-2.08 3.56-5.15 3.56-8.87z" />
                                <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A12 12 0 0 0 12 24z" />
                                <path fill="#FBBC05" d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.63H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.37l3.98-3.09z" />
                                <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.63l3.98 3.09c.95-2.85 3.6-4.97 6.73-4.97z" />
                              </svg>
                              <span>选择 Google 账号并绑定</span>
                            </button>
                          </>
                        ) : null}
                      </>
                    ) : import.meta.env.DEV && isLocalHostname() ? (
                      <>
                        <p className="text-xs font-medium text-[var(--fg)]">
                          本地测试模式：Google 绑定凭据（非真实授权）
                        </p>
                        <TextInput
                          aria-label="绑定测试凭据"
                          value={googleLinkFixture}
                          onChange={(e) => setGoogleLinkFixture(e.target.value)}
                        />
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() =>
                              void runWithStepUp(async () => {
                                await submitGoogleCredential(
                                  googleLinkTx.transaction,
                                  googleLinkFixture.trim(),
                                  "button",
                                );
                                clearGoogleLinkState();
                                await refreshAuth();
                                setNotice({ tone: "ok", text: "已绑定 Google 登录方式（本地测试适配）。" });
                              })
                            }
                          >
                            确认绑定
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => clearGoogleLinkState("已取消 Google 绑定事务。")}
                          >
                            取消
                          </Button>
                        </div>
                      </>
                    ) : (
                      <div className="space-y-2">
                        <p className="text-xs text-[var(--warn)]">当前环境未配置 Google GIS 客户端，暂无法绑定。</p>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => clearGoogleLinkState("已取消 Google 绑定事务。")}
                        >
                          取消绑定
                        </Button>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </section>
          </div>
        </div>

        <StepUpDialog
          open={stepUpOpen}
          reason="修改密码、换绑邮箱、管理两步验证或设备会话前，请先确认本人身份。"
          onClose={() => {
            setStepUpOpen(false);
            setPendingAction(null);
          }}
          onSuccess={() => {
            setStepUpOpen(false);
            const act = pendingAction;
            setPendingAction(null);
            if (act) void runWithStepUp(act);
          }}
        />

        <ConfirmDialog
          open={disableMfaOpen}
          onOpenChange={setDisableMfaOpen}
          title="确认关闭两步验证（TOTP）？"
          description="关闭后登录及敏感操作将不再要求输入动态口令，账号安全强度会下降。"
          tone="danger"
          reversible={true}
          confirmLabel="确认关闭"
          onConfirm={async () => {
            setDisableMfaOpen(false);
            await runWithStepUp(async () => {
              await disableMfa();
              await refreshAuth();
              setNotice({ tone: "ok", text: "两步验证已关闭。" });
            });
          }}
        />

        <ConfirmDialog
          open={logoutAllOpen}
          onOpenChange={setLogoutAllOpen}
          title="确认退出所有设备？"
          description="将立即使包括当前设备在内的全部浏览器会话失效，所有设备均需重新登录。"
          tone="danger"
          confirmLabel="确认全部退出"
          onConfirm={async () => {
            setLogoutAllOpen(false);
            await runWithStepUp(async () => {
              await logoutAllDevices();
              clearLocalSession();
              await navigate({ to: "/login", replace: true });
            });
          }}
        />
      </DashboardShell>
    </RequireAuthGuard>
  );
}

const OPTIONAL_NOTIFY_CATEGORIES = [
  { key: "resource_moderation", label: "内容审核与处置通知", description: "包含链接/文件审核、域名校验与 HTTPS 证书到期提醒。" },
  { key: "workspace_invite", label: "团队邀请与成员变更", description: "包含空间邀请、角色调整、移出成员与所有权移交通知。" },
  { key: "ticket_updates", label: "工单动态与提醒", description: "包含工单受理、新回复、待回复提醒、状态变更与超时自动关闭通知。" },
  { key: "billing_reminders", label: "续费与配额提醒", description: "包含自动续费预告、手动续费到期与用量配额提醒。" },
  { key: "product_updates", label: "产品更新与活动通知", description: "包含新手欢迎引导、新功能发布与平台活动动态。" },
];

export function NotificationsPrefPage() {
  const { user } = useAuth();
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "danger"; text: string }>();

  const prefsQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "preferences"],
    queryFn: ({ signal }) => getNotificationPreferences(signal),
    enabled: Boolean(user),
  });

  useEffect(() => {
    if (prefsQuery.data) setSelected(prefsQuery.data);
  }, [prefsQuery.data]);

  const toggle = (key: string) => {
    setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const handleSave = async () => {
    setPending(true);
    setMsg(null);
    try {
      const updated = await updateNotificationPreferences(selected);
      setSelected(updated);
      setMsg({ tone: "ok", text: "通知偏好已更新。" });
    } catch (err) {
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setPending(false);
    }
  };

  return (
    <RequireAuthGuard title="通知偏好">
      <DashboardShell title="通知偏好" subtitle="管理邮件与系统通知偏好">
        <AccountSubtabs />
        <div className="space-y-4">
          {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

          {prefsQuery.isError ? (
            <Alert tone="danger">
              加载通知偏好失败：{formatApiError(prefsQuery.error)}
            </Alert>
          ) : prefsQuery.isLoading ? (
            <div className="max-w-4xl py-2" role="status" aria-label="正在加载通知偏好">
              <ListSkeleton rows={4} showAvatar={false} />
            </div>
          ) : (
            <div className="dash-split-stack">
              <section className="dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">必要事务邮件</h2>
                  <p className="dash-split-desc">
                    涉及账号安全、登录校验、密码重置与账单付款的邮件属于必要通知，始终保持开启。
                  </p>
                </div>
                <div className="dash-split-body max-w-xl">
                  <div className="dash-ledger">
                    <div className="flex items-start justify-between gap-4 px-1 py-3.5 text-sm">
                      <div>
                        <div className="font-medium text-[var(--fg)]">账号安全、密码重置与账单通知</div>
                        <p className="mt-0.5 text-xs text-[var(--muted)]">必要事务邮件，默认开启且不可关闭。</p>
                      </div>
                      <input
                        type="checkbox"
                        checked
                        disabled
                        aria-label="必要事务邮件（默认开启）"
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </div>
                  </div>
                </div>
              </section>

              <section className="dash-split-section">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">可选通知类别</h2>
                  <p className="dash-split-desc">
                    根据您的工作习惯按需订阅审核、团队协作、工单与产品更新通知。
                  </p>
                </div>
                <div className="dash-split-body max-w-xl">
                  <div className="dash-ledger divide-y divide-[var(--line)]">
                    {OPTIONAL_NOTIFY_CATEGORIES.map((item) => (
                      <label
                        key={item.key}
                        className="dash-list-row flex cursor-pointer items-start justify-between gap-4 px-1 py-3.5 text-sm"
                      >
                        <div>
                          <div className="font-medium text-[var(--fg)]">{item.label}</div>
                          <p className="mt-0.5 text-xs text-[var(--muted)]">{item.description}</p>
                        </div>
                        <input
                          type="checkbox"
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                          checked={selected.includes(item.key)}
                          onChange={() => toggle(item.key)}
                        />
                      </label>
                    ))}
                  </div>
                  <div>
                    <Button variant="primary" pending={pending} loadingLabel="保存中…" onClick={() => void handleSave()}>
                      保存偏好
                    </Button>
                  </div>
                </div>
              </section>
            </div>
          )}
        </div>
      </DashboardShell>
    </RequireAuthGuard>
  );
}

function getPrivacyExportStateMeta(state: PrivacyExportItem["state"]): {
  label: string;
  tone: "ok" | "warn" | "danger" | "neutral" | "brand";
  icon: "ok" | "pending" | "danger" | "info";
} {
  switch (state) {
    case "queued":
      return { label: "排队中", tone: "warn", icon: "pending" };
    case "running":
      return { label: "生成中", tone: "brand", icon: "pending" };
    case "ready":
      return { label: "可下载", tone: "ok", icon: "ok" };
    case "failed":
      return { label: "生成失败", tone: "danger", icon: "danger" };
    case "expired":
      return { label: "已过期", tone: "neutral", icon: "info" };
    case "deleted":
      return { label: "已清理", tone: "neutral", icon: "info" };
    case "cancelled":
      return { label: "已取消", tone: "neutral", icon: "info" };
    default:
      return { label: state, tone: "neutral", icon: "info" };
  }
}

export function PrivacyPage() {
  const { user, clearLocalSession } = useAuth();
  const navigate = useNavigate();
  const [notice, setNotice] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const [closeOpen, setCloseOpen] = useState(false);
  const [correctDetail, setCorrectDetail] = useState("");
  const [requestingExport, setRequestingExport] = useState(false);
  const [busyExportId, setBusyExportId] = useState<string | null>(null);
  const [lastJobId, setLastJobId] = useState<string | null>(null);

  const exportsQuery = useQuery({
    queryKey: ["account", user?.id ?? "anon", "privacy-exports"],
    queryFn: ({ signal }) => listPrivacyExports(signal),
    enabled: Boolean(user),
    refetchInterval: (q) => {
      const items = q.state.data?.items ?? [];
      return items.some((it) => it.state === "queued" || it.state === "running") ? 2500 : false;
    },
  });

  const exportPage = exportsQuery.data;
  const exportItems = exportPage?.items ?? [];
  const exportPolicy = exportPage?.policy;
  const exportAvailable = exportPage ? exportPage.available : true;
  const hasActiveExport = exportItems.some((it) => it.state === "queued" || it.state === "running");

  const runWithStepUp = async (fn: () => Promise<void>) => {
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      setNotice({ tone: "danger", text: formatApiError(err) });
    }
  };

  const handleRequestExport = () => {
    void runWithStepUp(async () => {
      setRequestingExport(true);
      try {
        const job = await requestPrivacyAction("export", "用户申请自助导出个人数据");
        setLastJobId(job.id);
        await exportsQuery.refetch();
        setNotice({
          tone: "ok",
          text: `已提交数据导出申请（${formatJobStateZh(job.state)}），完成后将发送站内通知与邮件提醒。`,
        });
      } finally {
        setRequestingExport(false);
      }
    });
  };

  const handleDownloadExport = (item: PrivacyExportItem) => {
    void runWithStepUp(async () => {
      setBusyExportId(item.id);
      try {
        const filename = await downloadPrivacyExport(item.id, item.filename);
        await exportsQuery.refetch();
        setNotice({ tone: "ok", text: `已开始下载导出包：${filename}` });
      } finally {
        setBusyExportId(null);
      }
    });
  };

  const handleRetryExport = (item: PrivacyExportItem) => {
    void runWithStepUp(async () => {
      setBusyExportId(item.id);
      try {
        await retryPrivacyExport(item.id);
        await exportsQuery.refetch();
        setNotice({ tone: "ok", text: "已重新加入导出队列，请稍候查看进度。" });
      } finally {
        setBusyExportId(null);
      }
    });
  };

  return (
    <RequireAuthGuard title="隐私与注销">
      <DashboardShell title="隐私与注销" subtitle="数据导出、更正与账号注销">
        <AccountSubtabs />
        <div className="space-y-4">
          {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

          <div className="dash-split-stack">
            {/* 导出个人数据与历史记录 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">导出个人数据</h2>
                <p className="dash-split-desc">
                  打包个人资料、账号验证状态、安全记录、资源元数据及工单账单摘要供下载保存，不包含团队私有数据、原始文件或密钥。
                </p>
                {exportPolicy ? (
                  <p className="text-xs leading-relaxed text-[var(--muted)]">
                    每 {exportPolicy.cooldown_hours} 小时可申请 1 次 · 有效期 {exportPolicy.ttl_hours} 小时 · 单包上限{" "}
                    {exportPolicy.max_bytes === 104_857_600 ? "100 MB" : formatDecimalBytes(exportPolicy.max_bytes)} · 最多重试 {exportPolicy.max_attempts} 次。
                  </p>
                ) : (
                  <p className="text-xs leading-relaxed text-[var(--muted)]">
                    默认每 24 小时可申请 1 次，下载有效期 24 小时，失败可重试且不永久锁定。
                  </p>
                )}
              </div>

              <div className="dash-split-body">
                {exportsQuery.isError ? (
                  <Alert tone="danger" title="加载导出记录失败">
                    {formatApiError(exportsQuery.error)}
                  </Alert>
                ) : null}

                {exportPage && !exportAvailable ? (
                  <Alert tone="warn" title="当前环境暂不支持自助在线导出">
                    {exportPage.unavailable_reason || "私有导出存储尚未配置或暂不可用，请通过工单中心提交人工数据导出申请。"}
                  </Alert>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    pending={requestingExport}
                    loadingLabel="提交申请中…"
                    disabled={exportsQuery.isLoading || !exportAvailable || hasActiveExport}
                    onClick={handleRequestExport}
                  >
                    {hasActiveExport ? "导出生成中…" : "申请导出个人数据"}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={exportsQuery.isFetching}
                    onClick={() => void exportsQuery.refetch()}
                  >
                    刷新状态
                  </Button>
                  {exportPage && !exportAvailable ? (
                    <Link to="/tickets" className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                      前往工单中心申请导出
                    </Link>
                  ) : null}
                  {lastJobId ? (
                    <span className="lk-mono text-xs text-[var(--muted)]">最近任务：{lastJobId.slice(0, 8)}</span>
                  ) : null}
                </div>

                <div className="pt-2">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
                    导出任务记录
                  </h3>
                  {exportsQuery.isLoading ? (
                    <ListSkeleton rows={2} showAvatar={false} />
                  ) : exportItems.length === 0 ? (
                    <div className="dash-ledger py-6 text-sm text-[var(--muted)]">暂无个人数据导出记录。</div>
                  ) : (
                    <ul className="dash-ledger divide-y divide-[var(--line)]">
                      {exportItems.map((item) => {
                        const meta = getPrivacyExportStateMeta(item.state);
                        const isBusy = busyExportId === item.id;
                        return (
                          <li
                            key={item.id}
                            className="dash-list-row flex flex-wrap items-center justify-between gap-3 px-1 py-3.5 text-sm"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="truncate font-medium text-[var(--fg)]">
                                  {item.filename || `个人数据导出（${item.id.slice(0, 8)}）`}
                                </span>
                                <StatusBadge tone={meta.tone} icon={meta.icon} label={meta.label} />
                              </div>
                              <p className="lk-tabular text-xs text-[var(--muted)]">
                                申请时间：{formatDateTime(item.created_at)}
                                {item.ready_at ? ` · 就绪：${formatDateTime(item.ready_at)}` : ""}
                                {item.expires_at ? ` · 过期：${formatDateTime(item.expires_at)}` : ""}
                                {item.size_bytes > 0 ? ` · 大小：${formatDecimalBytes(item.size_bytes)}` : ""}
                                {item.downloaded_count > 0 ? ` · 已下载 ${item.downloaded_count} 次` : ""}
                                {item.attempts > 0 ? ` · 尝试 ${item.attempts}/${item.max_attempts}` : ""}
                              </p>
                              {item.sha256 ? (
                                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                                  <span className="lk-mono">SHA-256：{item.sha256.slice(0, 16)}…</span>
                                  <button
                                    type="button"
                                    className="font-medium text-[var(--brand)] hover:underline"
                                    onClick={() => {
                                      void writeClipboard(item.sha256 ?? "").then((ok) => {
                                        setNotice(
                                          ok
                                            ? { tone: "ok", text: "已复制完整 SHA-256 校验值。" }
                                            : { tone: "warn", text: "复制失败，请手动选中复制校验值。" },
                                        );
                                      });
                                    }}
                                  >
                                    复制校验值
                                  </button>
                                </div>
                              ) : null}
                              {item.state === "failed" && (item.error_detail || item.error_code) ? (
                                <p className="text-xs text-[var(--danger)]">
                                  失败原因：{item.error_detail || item.error_code}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                              {item.can_download ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  pending={isBusy}
                                  loadingLabel="下载中…"
                                  onClick={() => handleDownloadExport(item)}
                                >
                                  下载导出包
                                </Button>
                              ) : null}
                              {item.can_retry ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  pending={isBusy}
                                  loadingLabel="重试中…"
                                  disabled={!exportAvailable || hasActiveExport}
                                  onClick={() => handleRetryExport(item)}
                                >
                                  重试导出
                                </Button>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </section>

            {/* 申请更正个人数据 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">申请更正个人数据</h2>
                <p className="dash-split-desc">
                  如发现账号档案或关联记录存在不准确之处，请填写需要更正的具体内容。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <Field label="更正说明">
                  {(props) => (
                    <TextInput
                      {...props}
                      placeholder="请描述需要更正的字段与正确信息…"
                      value={correctDetail}
                      onChange={(e) => setCorrectDetail(e.target.value)}
                    />
                  )}
                </Field>
                <div>
                  <Button
                    variant="secondary"
                    disabled={!correctDetail.trim()}
                    onClick={() =>
                      void runWithStepUp(async () => {
                        const job = await requestPrivacyAction("correct", correctDetail.trim());
                        setLastJobId(job.id);
                        setCorrectDetail("");
                        setNotice({ tone: "ok", text: "已提交数据更正申请。" });
                      })
                    }
                  >
                    提交更正申请
                  </Button>
                </div>
              </div>
            </section>

            {/* 注销个人账号 */}
            <section className="dash-split-section">
              <div className="dash-split-aside">
                <h2 className="dash-split-title text-[var(--tone-red-fg)]">注销个人账号</h2>
                <p className="dash-split-desc">
                  申请后进入冷静期，期间重新登录可撤销注销。个人注销不会直接删除团队共享资产。
                </p>
              </div>
              <div className="dash-split-body max-w-xl">
                <p className="text-sm leading-relaxed text-[var(--muted)]">
                  若您仍是某个团队空间的唯一所有者，须先移交所有权或关闭团队空间后才可提交注销申请。
                </p>
                <div>
                  <Button variant="danger-ghost" onClick={() => setCloseOpen(true)}>
                    申请注销账号
                  </Button>
                </div>
              </div>
            </section>
          </div>
        </div>

        <ConfirmDialog
          open={closeOpen}
          onOpenChange={setCloseOpen}
          title="确认申请注销账号？"
          description="注销申请提交后将进入冷静期，冷静期届满将永久清理账号数据，且不可再恢复。"
          impact="若您仍是团队空间的唯一所有者，服务端将阻断注销并提示先移交所有权。"
          reversible={true}
          reversibleNote="冷静期内重新登录可选择撤销注销申请；冷静期届满后将永久注销且不可恢复。"
          tone="danger"
          confirmLabel="确认申请注销"
          onConfirm={async () => {
            setCloseOpen(false);
            await runWithStepUp(async () => {
              const res = await requestPrivacyAction("close", "用户申请注销个人账号");
              setLastJobId(res.id);
              if (res.session_revoked !== false) {
                clearLocalSession();
                await navigate({ to: "/login", replace: true });
                return;
              }
              setNotice({ tone: "warn", text: "已提交注销申请，冷静期内重新登录可撤销。" });
            });
          }}
        />

        <StepUpDialog
          open={stepUpOpen}
          reason="导出个人数据、申请更正或注销账号前，请先确认本人身份。"
          onClose={() => {
            setStepUpOpen(false);
            setPendingAction(null);
          }}
          onSuccess={() => {
            setStepUpOpen(false);
            const act = pendingAction;
            setPendingAction(null);
            if (act) void runWithStepUp(act);
          }}
        />
      </DashboardShell>
    </RequireAuthGuard>
  );
}
