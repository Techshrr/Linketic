import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AnnouncementBanner,
  Button,
  ConfirmDialog,
  CopyField,
  EmptyState,
  Field,
  PasswordInput,
  Select,
  SplitSectionSkeleton,
  StatusBadge,
  TextInput,
  normalizeThemePreference,
  toast,
  useFeedback,
  type GoogleOneTapPageKey,
  type ThemePreference,
} from "@linketic/ui";
import { BrandAssetsCenter } from "../components/BrandAssetUploader";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface SettingsRuntimeMeta {
  apply_mode: "realtime" | "restart_required" | string;
  env_locked: boolean;
  effective_summary: string;
}

const STRICT_EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidEmailAddress(raw: string): boolean {
  const email = raw.trim();
  if (!email || email.length > 254 || !STRICT_EMAIL_RE.test(email)) return false;
  const atIdx = email.indexOf("@");
  return atIdx > 0 && atIdx < email.length - 1 && !email.slice(0, atIdx).includes("..");
}

function isValidMailFromValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const bracketMatch = trimmed.match(/^[^<>]*<([^<>]+)>$/);
  if (bracketMatch?.[1]) {
    return isValidEmailAddress(bracketMatch[1]);
  }
  return isValidEmailAddress(trimmed);
}

function isValidAbsoluteHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s\\]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function isValidAnnouncementUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/[\u0000-\u001f\u007f\s\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return isValidAbsoluteHttpUrl(trimmed);
}

export function RuntimeMetaBanner({ meta }: { meta?: SettingsRuntimeMeta }) {
  if (!meta) return null;
  const isRestart = meta.apply_mode === "restart_required";
  if (meta.env_locked) {
    return (
      <Alert tone="warn">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <StatusBadge tone="warn" label="受环境总开关限制" dot={false} />
          <span>{meta.effective_summary}</span>
        </div>
      </Alert>
    );
  }
  return (
    <MetaNote
      badge={isRestart ? "需重启生效" : "即时生效"}
      badgeTone={isRestart ? "neutral" : "ok"}
    >
      {meta.effective_summary}
    </MetaNote>
  );
}

function formatUpdatedAt(iso: string | undefined): string {
  if (!iso) return "尚未自定义保存（当前使用环境变量默认值）";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

/* ============================================================================
 * 1. 站点与认证设置（/settings/general）
 * ============================================================================ */
interface GeneralSettingsData {
  brand_name: string;
  subtitle: string;
  icp_number: string;
  public_security_beian: string;
  telecom_license: string;
  support_email: string;
  abuse_email: string;
  allow_registration: boolean;
  effective_allow_registration?: boolean;
  public_registration_flag?: boolean;
  announcement_enabled: boolean;
  announcement_text: string;
  announcement_url: string;
  maintenance_mode: boolean;
  maintenance_message: string;
  min_password_length: number;
  closure_cooling_days: number;
  super_admin_idle_minutes?: number;
  staff_idle_minutes?: number;
  staff_session_ttl_hours?: number;
  auth_mode: string;
  google_enabled: boolean;
  google_client_id: string;
  has_google_client_secret: boolean;
  enable_google_onetap: boolean;
  google_onetap_pages?: GoogleOneTapPageKey[];
  effective_google_onetap_pages?: GoogleOneTapPageKey[];
  github_enabled: boolean;
  github_client_id: string;
  has_github_client_secret: boolean;
  github_redirect_url: string;
  runtime_origins: {
    web_origin: string;
    app_origin: string;
    staff_origin: string;
    short_host: string;
    file_host: string;
  };
  version: number;
  updated_at?: string;
  runtime_meta?: SettingsRuntimeMeta;
}

const ONETAP_PAGE_ORDER: readonly GoogleOneTapPageKey[] = ["home", "login", "register"];

const ONETAP_PAGE_OPTIONS: ReadonlyArray<{
  key: GoogleOneTapPageKey;
  label: string;
  desc: string;
}> = [
  { key: "home", label: "官网首页 (home)", desc: "未登录访客访问官网首页时展示浮窗。" },
  { key: "login", label: "登录页 (login)", desc: "推荐优先验证登录页回调与会话建立。" },
  { key: "register", label: "注册页 (register)", desc: "仅在开放新用户注册时生效，关闭注册自动隐藏。" },
];

function normalizeOneTapPages(
  pages: unknown,
  legacyEnabled?: boolean,
): GoogleOneTapPageKey[] {
  if (Array.isArray(pages)) {
    const selected = new Set<string>(
      pages.filter((p): p is string => typeof p === "string"),
    );
    return ONETAP_PAGE_ORDER.filter((key) => selected.has(key));
  }
  return legacyEnabled ? ["home"] : [];
}

export function GeneralSettingsPage() {
  const { staff, role } = useStaffAuth();
  const queryClient = useQueryClient();
  const canEdit = role === "super_admin";

  const [brandName, setBrandName] = useState("Linketic");
  const [subtitle, setSubtitle] = useState("");
  const [icpNumber, setIcpNumber] = useState("");
  const [publicSecurityBeian, setPublicSecurityBeian] = useState("");
  const [telecomLicense, setTelecomLicense] = useState("");
  const [supportEmail, setSupportEmail] = useState("");
  const [abuseEmail, setAbuseEmail] = useState("");
  const [allowReg, setAllowReg] = useState(true);
  const [announcementEnabled, setAnnouncementEnabled] = useState(false);
  const [announcementText, setAnnouncementText] = useState("");
  const [announcementUrl, setAnnouncementUrl] = useState("");
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [maintenanceMessage, setMaintenanceMessage] = useState("");
  const [minPasswordLength, setMinPasswordLength] = useState("8");
  const [closureCoolingDays, setClosureCoolingDays] = useState("30");
  const [superAdminIdleMinutes, setSuperAdminIdleMinutes] = useState("60");
  const [staffIdleMinutes, setStaffIdleMinutes] = useState("30");
  const [staffSessionTtlHours, setStaffSessionTtlHours] = useState("8");
  const [authMode, setAuthMode] = useState("local_fixture");
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [googleClientId, setGoogleClientId] = useState("");
  const [googleSecret, setGoogleSecret] = useState("");
  const [clearGoogleSecret, setClearGoogleSecret] = useState(false);
  const [googleOneTap, setGoogleOneTap] = useState(false);
  const [googleOneTapPages, setGoogleOneTapPages] = useState<GoogleOneTapPageKey[]>([]);
  const [githubEnabled, setGithubEnabled] = useState(false);
  const [githubClientId, setGithubClientId] = useState("");
  const [githubSecret, setGithubSecret] = useState("");
  const [clearGithubSecret, setClearGithubSecret] = useState(false);
  const [githubRedirectUrl, setGithubRedirectUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-general"],
    queryFn: () => staffFetch<GeneralSettingsData>("/api/v1/staff/settings/general"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setBrandName(d.brand_name);
    setSubtitle(d.subtitle ?? "");
    setIcpNumber(d.icp_number ?? "");
    setPublicSecurityBeian(d.public_security_beian ?? "");
    setTelecomLicense(d.telecom_license ?? "");
    setSupportEmail(d.support_email);
    setAbuseEmail(d.abuse_email);
    setAllowReg(d.allow_registration);
    setAnnouncementEnabled(Boolean(d.announcement_enabled));
    setAnnouncementText(d.announcement_text ?? "");
    setAnnouncementUrl(d.announcement_url ?? "");
    setMaintenanceMode(Boolean(d.maintenance_mode));
    setMaintenanceMessage(d.maintenance_message ?? "");
    setMinPasswordLength(String(d.min_password_length || 8));
    setClosureCoolingDays(String(d.closure_cooling_days || 30));
    setSuperAdminIdleMinutes(String(d.super_admin_idle_minutes ?? 60));
    setStaffIdleMinutes(String(d.staff_idle_minutes ?? 30));
    setStaffSessionTtlHours(String(d.staff_session_ttl_hours ?? 8));
    setAuthMode(d.auth_mode);
    setGoogleEnabled(d.google_enabled);
    setGoogleClientId(d.google_client_id);
    setGoogleOneTap(d.enable_google_onetap);
    setGoogleOneTapPages(normalizeOneTapPages(d.google_onetap_pages, d.enable_google_onetap));
    setGithubEnabled(d.github_enabled);
    setGithubClientId(d.github_client_id);
    setGithubRedirectUrl(d.github_redirect_url);
    setGoogleSecret("");
    setClearGoogleSecret(false);
    setGithubSecret("");
    setClearGithubSecret(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const superIdle = Number(superAdminIdleMinutes);
    const staffIdle = Number(staffIdleMinutes);
    const ttlHours = Number(staffSessionTtlHours);

    const minPwLen = Number(minPasswordLength);
    const coolingDays = Number(closureCoolingDays);
    if (!Number.isInteger(minPwLen) || minPwLen < 8 || minPwLen > 32) {
      setFeedback({ tone: "danger", text: "密码最小长度须为 8–32 之间的整数。" });
      return;
    }
    if (!Number.isInteger(coolingDays) || coolingDays < 7 || coolingDays > 90) {
      setFeedback({ tone: "danger", text: "账号注销冷静期须为 7–90 之间的整数（天）。" });
      return;
    }
    if (!Number.isInteger(superIdle) || superIdle < 15 || superIdle > 480) {
      setFeedback({ tone: "danger", text: "超级管理员空闲离线时长须为 15–480 之间的整数（分钟）。" });
      return;
    }
    if (!Number.isInteger(staffIdle) || staffIdle < 15 || staffIdle > 240) {
      setFeedback({ tone: "danger", text: "普通员工空闲离线时长须为 15–240 之间的整数（分钟）。" });
      return;
    }
    if (staffIdle > superIdle) {
      setFeedback({ tone: "danger", text: "普通员工空闲离线时长不得超过超级管理员空闲离线时长。" });
      return;
    }
    if (!Number.isInteger(ttlHours) || ttlHours < 2 || ttlHours > 72) {
      setFeedback({ tone: "danger", text: "会话最长有效时长须为 2–72 之间的整数（小时）。" });
      return;
    }
    if (superIdle > ttlHours * 60) {
      setFeedback({
        tone: "danger",
        text: `超级管理员空闲离线时长（${superIdle} 分钟）不得超过会话最长有效时长（${ttlHours * 60} 分钟）。`,
      });
      return;
    }
    if (supportEmail.trim() && !isValidEmailAddress(supportEmail)) {
      setFeedback({ tone: "danger", text: "请输入有效的客服支持邮箱地址。" });
      return;
    }
    if (abuseEmail.trim() && !isValidEmailAddress(abuseEmail)) {
      setFeedback({ tone: "danger", text: "请输入有效的滥用举报邮箱地址。" });
      return;
    }
    if (!isValidAnnouncementUrl(announcementUrl)) {
      setFeedback({
        tone: "danger",
        text: "公告链接仅支持完整的 http(s):// 地址或以单个 / 开头的站内路径。",
      });
      return;
    }
    if (githubRedirectUrl.trim() && !isValidAbsoluteHttpUrl(githubRedirectUrl)) {
      setFeedback({
        tone: "danger",
        text: "GitHub OAuth 回调地址必须为合法的 http:// 或 https:// 完整 URL。",
      });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        brand_name: brandName.trim(),
        subtitle: subtitle.trim(),
        icp_number: icpNumber.trim(),
        public_security_beian: publicSecurityBeian.trim(),
        telecom_license: telecomLicense.trim(),
        support_email: supportEmail.trim(),
        abuse_email: abuseEmail.trim(),
        allow_registration: allowReg,
        announcement_enabled: announcementEnabled,
        announcement_text: announcementText.trim(),
        announcement_url: announcementUrl.trim(),
        maintenance_mode: maintenanceMode,
        maintenance_message: maintenanceMessage.trim(),
        min_password_length: minPwLen,
        closure_cooling_days: coolingDays,
        super_admin_idle_minutes: superIdle,
        staff_idle_minutes: staffIdle,
        staff_session_ttl_hours: ttlHours,
        auth_mode: authMode,
        google_enabled: googleEnabled,
        google_client_id: googleClientId.trim(),
        enable_google_onetap: googleOneTap,
        google_onetap_pages: ONETAP_PAGE_ORDER.filter((key) => googleOneTapPages.includes(key)),
        github_enabled: githubEnabled,
        github_client_id: githubClientId.trim(),
        github_redirect_url: githubRedirectUrl.trim(),
      };
      if (clearGoogleSecret) payload.clear_google_client_secret = true;
      else if (googleSecret.trim()) payload.google_client_secret = googleSecret.trim();
      if (clearGithubSecret) payload.clear_github_client_secret = true;
      else if (githubSecret.trim()) payload.github_client_secret = githubSecret.trim();

      await staffFetch<GeneralSettingsData>("/api/v1/staff/settings/general", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setGoogleSecret("");
      setGithubSecret("");
      setClearGoogleSecret(false);
      setClearGithubSecret(false);
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "overview"] });
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "brand-assets"] });
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "seo-preview"] });
      toast.show({
        tone: "ok",
        title: "基础与品牌设置已保存",
        message: "前台元信息与品牌名称已同步更新。",
      });
      setFeedback({ tone: "ok", text: "基础与品牌设置已保存，前台配置已同步更新。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const effectiveWebOrigin = (
    data?.runtime_origins?.web_origin?.trim() ||
    getRuntimeConfig().webOrigin ||
    ""
  ).replace(/\/+$/, "");
  const effectiveAppOrigin = (
    data?.runtime_origins?.app_origin?.trim() ||
    getRuntimeConfig().appOrigin ||
    ""
  ).replace(/\/+$/, "");
  const recommendedGithubCallback = effectiveAppOrigin
    ? `${effectiveAppOrigin}/auth/github/callback`
    : "";
  const hasPublicRegFlag = typeof data?.public_registration_flag === "boolean";
  const publicRegFlagOn = hasPublicRegFlag ? data.public_registration_flag! : true;
  const savedEffectiveAllowReg =
    typeof data?.effective_allow_registration === "boolean"
      ? data.effective_allow_registration
      : Boolean(data?.allow_registration && publicRegFlagOn);
  const regFlagConflict = Boolean(
    data && (savedEffectiveAllowReg !== data.allow_registration || (allowReg && !publicRegFlagOn)),
  );
  const googleConfiguredForOneTap =
    authMode === "live" &&
    googleEnabled &&
    googleClientId.trim().length > 0 &&
    Boolean(data?.has_google_client_secret || googleSecret.trim()) &&
    !clearGoogleSecret;
  const oneTapStatus: "disabled" | "no_pages" | "google_unconfigured" | "ready" = !googleOneTap
    ? "disabled"
    : googleOneTapPages.length === 0
      ? "no_pages"
      : !googleConfiguredForOneTap
        ? "google_unconfigured"
        : "ready";

  const toggleOneTapPage = (page: GoogleOneTapPageKey, checked: boolean) => {
    setGoogleOneTapPages((prev) => {
      const next = new Set(prev);
      if (checked) next.add(page);
      else next.delete(page);
      return ONETAP_PAGE_ORDER.filter((key) => next.has(key));
    });
  };

  return (
    <SettingsLayout
      title="基础与品牌"
      subtitle="配置站点品牌、公告、维护模式与第三方登录"
    >
      <div className="space-y-5">
        {!canEdit ? (
          <MetaNote badge="只读模式">当前角色仅可查看，修改系统设置需超级管理员权限。</MetaNote>
        ) : null}
        <RuntimeMetaBanner meta={data?.runtime_meta} />
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <BrandAssetsCenter canEdit={canEdit} />

        {query.isError ? (
          <div className="py-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title={query.error instanceof StaffApiError && query.error.status === 403 ? "当前角色无权查看站点设置" : "加载失败"}
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !data ? (
          <div role="status" aria-label="正在加载站点设置">
            <span className="sr-only">正在加载…</span>
            <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
          </div>
        ) : (
          <div className="space-y-6">
            <form onSubmit={handleSave} noValidate>
              <div className="adm-split-stack">
                {/* 1. 基础站点信息 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">基础站点信息</h2>
                    <p className="adm-split-desc">
                      配置品牌展示名称、联系邮箱、备案号、密码复杂度与账号注销冷静期。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="品牌名称" required>
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={brandName} onChange={(e) => setBrandName(e.target.value)} />
                        )}
                      </Field>
                      <Field label="认证模式">
                        {(props) => (
                          <Select {...props} disabled={!canEdit} value={authMode} onChange={(e) => setAuthMode(e.target.value)}>
                            <option value="live">正式生产模式</option>
                            <option value="local_fixture">本地测试模式</option>
                          </Select>
                        )}
                      </Field>
                      <Field label="技术支持邮箱">
                        {(props) => (
                          <TextInput {...props} type="email" disabled={!canEdit} value={supportEmail} onChange={(e) => setSupportEmail(e.target.value)} placeholder="support@example.com" />
                        )}
                      </Field>
                      <Field label="滥用举报邮箱">
                        {(props) => (
                          <TextInput {...props} type="email" disabled={!canEdit} value={abuseEmail} onChange={(e) => setAbuseEmail(e.target.value)} placeholder="abuse@example.com" />
                        )}
                      </Field>
                    </div>

                    <Field label="站点副标题" optional help="用于页头/官网简介与公开元数据展示。">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={subtitle} onChange={(e) => setSubtitle(e.target.value)} placeholder="一个链接，分享网址、文件、文本和主页。" />
                      )}
                    </Field>

                    <div className="grid gap-4 sm:grid-cols-3">
                      <Field label="ICP 备案号" optional>
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={icpNumber} onChange={(e) => setIcpNumber(e.target.value)} placeholder="例如 京ICP备2025000000号-1" />
                        )}
                      </Field>
                      <Field label="公安联网备案" optional>
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={publicSecurityBeian} onChange={(e) => setPublicSecurityBeian(e.target.value)} placeholder="例如 京公网安备11010502000000号" />
                        )}
                      </Field>
                      <Field label="增值电信业务经营许可证" optional>
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={telecomLicense} onChange={(e) => setTelecomLicense(e.target.value)} placeholder="例如 京B2-20250000" />
                        )}
                      </Field>
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="密码最小长度（8–32 位）" help="默认 8 位（允许范围 8–32 位），系统始终强制包含大写字母、小写字母、数字与特殊符号 4 类混合并拦截常见弱口令。">
                        {(props) => (
                          <TextInput {...props} type="number" min="8" max="32" disabled={!canEdit} value={minPasswordLength} onChange={(e) => setMinPasswordLength(e.target.value)} />
                        )}
                      </Field>
                      <Field label="账号注销冷静期（7–90 天）" help="冷静期内客户可撤销注销申请。">
                        {(props) => (
                          <TextInput {...props} type="number" min="7" max="90" disabled={!canEdit} value={closureCoolingDays} onChange={(e) => setClosureCoolingDays(e.target.value)} />
                        )}
                      </Field>
                    </div>

                    <div className="space-y-3 border-t border-[var(--line)] pt-2">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">开放新用户自助注册</div>
                          <div className="text-xs text-[var(--muted)]">关闭后，前台将暂停接收新用户注册（需与功能开关 public_registration 同时开启才会对外开放）。</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={allowReg}
                          onChange={(e) => setAllowReg(e.target.checked)}
                          className="mt-0.5 h-4 w-4 accent-[var(--brand)]"
                        />
                      </label>
                      {regFlagConflict ? (
                        <Alert tone="warn" title="实际注册状态受功能开关叠加影响">
                          <span>
                            当前基础设置保存值为「{data.allow_registration ? "开放" : "关闭"}」，
                            功能开关 <code className="lk-mono">public_registration</code> 为「{publicRegFlagOn ? "开启" : "关闭"}」，
                            因此前台<strong>实际{savedEffectiveAllowReg ? "开放注册" : "已关闭注册"}</strong>。
                            如需同步调整，请前往{" "}
                            <Link to="/flags" className="font-medium text-[var(--brand)] underline">
                              功能开关页面
                            </Link>{" "}
                            核对 <code className="lk-mono">public_registration</code>。
                          </span>
                        </Alert>
                      ) : null}
                    </div>
                  </div>
                </section>

                {/* 2. 后台会话与离线策略 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">后台会话与离线策略</h2>
                      {!canEdit ? (
                        <StatusBadge tone="neutral" label="仅超级管理员可调整会话策略" dot={false} />
                      ) : null}
                    </div>
                    <p className="adm-split-desc">
                      按角色分级控制运营后台无操作自动离线时间与单次登录最长有效期。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-4 sm:grid-cols-3">
                      <Field
                        label="超管空闲离线（分钟）"
                        help="默认 60 分钟，允许范围 15–480 分钟。"
                      >
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="15"
                            max="480"
                            step="1"
                            disabled={!canEdit}
                            value={superAdminIdleMinutes}
                            onChange={(e) => setSuperAdminIdleMinutes(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field
                        label="员工空闲离线（分钟）"
                        help="默认 30 分钟，范围 15–240 分钟，且不超过超管。"
                      >
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="15"
                            max="240"
                            step="1"
                            disabled={!canEdit}
                            value={staffIdleMinutes}
                            onChange={(e) => setStaffIdleMinutes(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field
                        label="会话最长有效（小时）"
                        help="默认 8 小时，允许范围 2–72 小时，到期需重登。"
                      >
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="2"
                            max="72"
                            step="1"
                            disabled={!canEdit}
                            value={staffSessionTtlHours}
                            onChange={(e) => setStaffSessionTtlHours(e.target.value)}
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                </section>

                {/* 3. 全站公告横幅与维护模式 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">全站公告横幅与维护模式</h2>
                      <StatusBadge
                        tone={maintenanceMode ? "danger" : announcementEnabled ? "brand" : "neutral"}
                        label={maintenanceMode ? "维护模式开启" : announcementEnabled ? "公告展示中" : "正常运行"}
                      />
                    </div>
                    <p className="adm-split-desc">
                      发布全站顶部通知横幅或临时切换至系统维护状态，开启后可实时预览访客端展示效果。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">启用全站顶部公告横幅</div>
                        <div className="text-xs text-[var(--muted)]">适合发布版本更新、节假日服务通知或计划性维护提醒。</div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit}
                        checked={announcementEnabled}
                        onChange={(e) => setAnnouncementEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                    {announcementEnabled ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="公告文案" required>
                          {(props) => (
                            <TextInput {...props} disabled={!canEdit} value={announcementText} onChange={(e) => setAnnouncementText(e.target.value)} placeholder="本周六 02:00–03:00 进行例行数据库维护。" />
                          )}
                        </Field>
                        <Field label="跳转链接" optional help="支持 https:// 或站内路径。">
                          {(props) => (
                            <TextInput {...props} disabled={!canEdit} value={announcementUrl} onChange={(e) => setAnnouncementUrl(e.target.value)} placeholder="/help" />
                          )}
                        </Field>
                      </div>
                    ) : null}

                    <div className="border-t border-[var(--line)] pt-3">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">开启站点维护模式</div>
                          <div className="text-xs text-[var(--muted)]">开启后全站将展示维护状态与下方维护提示，请谨慎操作。</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={maintenanceMode}
                          onChange={(e) => setMaintenanceMode(e.target.checked)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--danger)]"
                        />
                      </label>
                    </div>
                    {maintenanceMode ? (
                      <Field label="维护提示说明">
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={maintenanceMessage} onChange={(e) => setMaintenanceMessage(e.target.value)} placeholder="平台正在升级维护，预计 15 分钟后恢复访问。" />
                        )}
                      </Field>
                    ) : null}

                    {/* 线上公告 / 维护横幅实时效果预览 */}
                    {maintenanceMode || announcementEnabled ? (
                      <div className="space-y-2 border-t border-[var(--line)] pt-4">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted)]">
                          <span className="font-medium text-[var(--fg)]">线上横幅实时预览</span>
                          <span>
                            {maintenanceMode
                              ? "维护模式优先级高于普通公告，且访客不可关闭"
                              : "访客端以 44px 高对比横幅置顶展示"}
                          </span>
                        </div>
                        <div className="overflow-hidden rounded-[8px]">
                          {maintenanceMode ? (
                            <AnnouncementBanner
                              variant="maintenance"
                              text={
                                maintenanceMessage.trim() ||
                                "平台正在升级维护，预计 15 分钟后恢复访问。"
                              }
                            />
                          ) : (
                            <AnnouncementBanner
                              variant="announcement"
                              text={
                                announcementText.trim() ||
                                "本周六 02:00–03:00 进行例行数据库维护，届时服务可能短暂抖动。"
                              }
                              actionUrl={announcementUrl.trim() || undefined}
                              dismissible
                              onDismiss={() => {
                                toast.show({
                                  tone: "info",
                                  title: "预览态示意",
                                  message: "访客端点击此处可关闭普通公告；维护模式横幅强制不可关闭。",
                                });
                              }}
                            />
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </section>

                {/* 4. Google OAuth 登录 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">Google OAuth 登录</h2>
                      <StatusBadge tone={googleEnabled ? "ok" : "neutral"} label={googleEnabled ? "已启用" : "未启用"} />
                    </div>
                    <p className="adm-split-desc">
                      接入 Google 账号快捷登录与 One Tap 弹窗，密钥经加密存储且不回传明文。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="divide-y divide-[var(--line)]">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">启用 Google 登录按钮</div>
                          <div className="text-xs text-[var(--muted)]">生产环境需填写有效 Client ID 方在前台展示。</div>
                        </div>
                        <input type="checkbox" disabled={!canEdit} checked={googleEnabled} onChange={(e) => setGoogleEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--brand)]" />
                      </label>
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">启用 Google One Tap</div>
                          <div className="text-xs text-[var(--muted)]">作为静默增强通道独立控制，不影响普通 Google、GitHub 与邮箱密码登录按钮。</div>
                        </div>
                        <input type="checkbox" disabled={!canEdit} checked={googleOneTap} onChange={(e) => setGoogleOneTap(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--brand)]" />
                      </label>
                      <div className="space-y-3 py-3">
                        <div className="text-xs font-medium text-[var(--fg)]">One Tap 展示页面</div>
                        <div className="grid gap-2 sm:grid-cols-3">
                          {ONETAP_PAGE_OPTIONS.map((opt) => {
                            const checked = googleOneTapPages.includes(opt.key);
                            return (
                              <label
                                key={opt.key}
                                className="flex cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--line)] bg-[var(--surface-subtle)] p-2.5 text-xs"
                              >
                                <input
                                  type="checkbox"
                                  disabled={!canEdit || !googleOneTap}
                                  checked={checked}
                                  onChange={(e) => toggleOneTapPage(opt.key, e.target.checked)}
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--brand)]"
                                />
                                <span className="min-w-0 space-y-0.5">
                                  <span className="block font-medium text-[var(--fg)]">{opt.label}</span>
                                  <span className="block text-[var(--muted)]">{opt.desc}</span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                        {oneTapStatus === "disabled" ? (
                          <Alert tone="info" title="One Tap 状态：总开关已关闭">
                            当前不会在任何页面加载或展示 Google One Tap 浮窗；普通 Google、GitHub 与邮箱登录按钮保持独立可用。
                          </Alert>
                        ) : oneTapStatus === "no_pages" ? (
                          <Alert tone="warn" title="One Tap 状态：未选展示页面">
                            虽已开启总开关，但尚未勾选任何展示页面，保存后前台不会展示浮窗。请至少选择一个页面。
                          </Alert>
                        ) : oneTapStatus === "google_unconfigured" ? (
                          <Alert tone="warn" title="One Tap 状态：Google 登录未完成正式配置">
                            请先切换为「正式生产模式」、启用 Google 登录按钮并完整配置 Client ID 与 Client Secret（且未勾选清除密钥），One Tap 才会生效；邮箱与其它登录方式保持独立可用。
                          </Alert>
                        ) : (
                          <Alert tone="ok" title="One Tap 状态：已就绪">
                            建议先在登录页 (login) 实测验证授权来源与会话流程通过，再开启注册页 (register)。
                            {googleOneTapPages.includes("register") && !savedEffectiveAllowReg
                              ? " 当前注册实际已关闭，系统会自动剔除 register 页面。"
                              : ""}
                            普通 Google、GitHub 与邮箱按钮保持独立可用。
                          </Alert>
                        )}
                      </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Google Client ID">
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={googleClientId} onChange={(e) => setGoogleClientId(e.target.value)} placeholder="xxxx.apps.googleusercontent.com" />
                        )}
                      </Field>
                      <Field
                        label="Google Client Secret"
                        help={data.has_google_client_secret ? "已加密配置，留空保留原值。" : "尚未配置密钥。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearGoogleSecret}
                            autoComplete="new-password"
                            value={googleSecret}
                            onChange={(e) => setGoogleSecret(e.target.value)}
                            placeholder={data.has_google_client_secret ? "已配置，留空保留原值" : "输入 Client Secret"}
                          />
                        )}
                      </Field>
                    </div>
                    {effectiveWebOrigin || effectiveAppOrigin ? (
                      <div className="space-y-3 border-t border-[var(--line)] pt-3.5">
                        <div className="text-xs font-medium text-[var(--fg)]">
                          已获授权的 JavaScript 来源（Authorized JavaScript Origins）
                        </div>
                        {effectiveWebOrigin ? (
                          <CopyField
                            label="官网来源（用于官网首页 Google One Tap 一键登录）"
                            value={effectiveWebOrigin}
                            className="w-full"
                          />
                        ) : null}
                        {effectiveAppOrigin ? (
                          <CopyField
                            label="控制台来源（用于登录/注册页 Google 授权）"
                            value={effectiveAppOrigin}
                            className="w-full"
                          />
                        ) : null}
                        <p className="text-xs text-[var(--muted)]">
                          请在 Google Cloud Console 的「OAuth 2.0 客户端 ID → 已获授权的 JavaScript 来源」中分别填入以上完整来源地址（含协议、不含末尾斜杠），避免跨子域一键登录或授权登录时报来源不匹配。
                        </p>
                      </div>
                    ) : null}
                    {canEdit && data.has_google_client_secret ? (
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                        <input type="checkbox" checked={clearGoogleSecret} onChange={(e) => { setClearGoogleSecret(e.target.checked); if (e.target.checked) setGoogleSecret(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                        <span>清除已保存的 Google Client Secret</span>
                      </label>
                    ) : null}
                  </div>
                </section>

                {/* 5. GitHub OAuth 登录 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">GitHub OAuth 登录</h2>
                      <StatusBadge tone={githubEnabled ? "ok" : "neutral"} label={githubEnabled ? "已启用" : "未启用"} />
                    </div>
                    <p className="adm-split-desc">
                      接入 GitHub OAuth App 快捷登录，生产环境需同时配置 Client ID、Secret 与回调地址。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">启用 GitHub 登录按钮</div>
                        <div className="text-xs text-[var(--muted)]">生产环境需同时配置 Client ID 与 Secret。</div>
                      </div>
                      <input type="checkbox" disabled={!canEdit} checked={githubEnabled} onChange={(e) => setGithubEnabled(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--brand)]" />
                    </label>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="GitHub Client ID">
                        {(props) => (
                          <TextInput {...props} disabled={!canEdit} value={githubClientId} onChange={(e) => setGithubClientId(e.target.value)} placeholder="Ov23li..." />
                        )}
                      </Field>
                      <Field
                        label="GitHub Client Secret"
                        help={data.has_github_client_secret ? "已加密配置，留空保留原值。" : "尚未配置密钥。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearGithubSecret}
                            autoComplete="new-password"
                            value={githubSecret}
                            onChange={(e) => setGithubSecret(e.target.value)}
                            placeholder={data.has_github_client_secret ? "已配置，留空保留原值" : "输入 Client Secret"}
                          />
                        )}
                      </Field>
                    </div>
                    <Field label="GitHub 回调地址（Authorization callback URL）">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={githubRedirectUrl} onChange={(e) => setGithubRedirectUrl(e.target.value)} placeholder={recommendedGithubCallback || "https://app.example.com/auth/github/callback"} />
                      )}
                    </Field>
                    {recommendedGithubCallback ? (
                      <div className="space-y-1.5 border-t border-[var(--line)] pt-3.5">
                        <CopyField
                          label="推荐 GitHub OAuth 回调地址"
                          value={recommendedGithubCallback}
                          className="w-full"
                        />
                        <p className="text-xs text-[var(--muted)]">
                          请确保 GitHub OAuth App 后台登记的回调地址与上方配置完全一致。
                        </p>
                      </div>
                    ) : null}
                    {canEdit && data.has_github_client_secret ? (
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                        <input type="checkbox" checked={clearGithubSecret} onChange={(e) => { setClearGithubSecret(e.target.checked); if (e.target.checked) setGithubSecret(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                        <span>清除已保存的 GitHub Client Secret</span>
                      </label>
                    ) : null}
                  </div>
                </section>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
                <span className="lk-tabular text-xs text-[var(--muted)]">
                  版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
                </span>
                {canEdit ? (
                  <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                    保存站点与认证设置
                  </Button>
                ) : null}
              </div>
            </form>

            {/* 6. 运行域名与前台配置摘要 */}
            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">运行域名（只读）</h2>
                    <p className="adm-split-desc">
                      由部署环境决定的官网、控制台、运营后台与公共短链及文件分发主机。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      {[
                        ["官网访问地址", data.runtime_origins.web_origin],
                        ["控制台访问地址", data.runtime_origins.app_origin],
                        ["运营后台地址", data.runtime_origins.staff_origin],
                        ["公共短链主机", data.runtime_origins.short_host],
                        ["公共文件主机", data.runtime_origins.file_host],
                      ].map(([lbl, val]) => (
                        <div key={lbl} className="adm-kv-row">
                          <dt className="shrink-0 text-[var(--muted)]">{lbl}</dt>
                          <dd className="lk-mono break-all text-right font-medium text-[var(--fg)]">{val || "—"}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                </section>

                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">前台配置摘要</h2>
                    <p className="adm-split-desc">
                      敏感密钥均采用加密存储，保存后不会回传明文，也不会写入审计日志。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">品牌展示</dt>
                        <dd className="font-semibold text-[var(--fg)]">{brandName || "Linketic"}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">新用户注册（实际生效）</dt>
                        <dd>
                          <StatusBadge
                            tone={savedEffectiveAllowReg ? "ok" : "warn"}
                            label={savedEffectiveAllowReg ? "开放中" : "已关闭"}
                          />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">邮箱密码登录</dt>
                        <dd><StatusBadge tone="ok" label="始终启用" /></dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">运行状态</dt>
                        <dd><StatusBadge tone={maintenanceMode ? "danger" : "ok"} label={maintenanceMode ? "维护中" : "正常运行"} /></dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">公告横幅</dt>
                        <dd><StatusBadge tone={announcementEnabled ? "brand" : "neutral"} label={announcementEnabled ? "展示中" : "已关闭"} /></dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">密码最小长度</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{minPasswordLength || "8"} 位</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">注销冷静期</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{closureCoolingDays || "30"} 天</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">超管 / 员工空闲离线</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{superAdminIdleMinutes || "60"} / {staffIdleMinutes || "30"} 分钟</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">后台会话上限</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{staffSessionTtlHours || "8"} 小时</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">第三方 OAuth</dt>
                        <dd className="text-[var(--fg)]">
                          {[googleEnabled ? "Google" : "", githubEnabled ? "GitHub" : ""].filter(Boolean).join(" / ") || "未启用"}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}
      </div>
    </SettingsLayout>
  );
}

/* ============================================================================
 * 2. 邮件服务设置（/settings/mail）
 * ============================================================================ */
interface MailSettingsData {
  mail_mode: "smtp" | "ses" | "mailpit" | "disabled";
  mail_from: string;
  smtp_host: string;
  smtp_port: number;
  smtp_username: string;
  has_smtp_password: boolean;
  smtp_starttls: boolean;
  smtp_test_host: string;
  smtp_test_port: number;
  aws_region: string;
  ses_from_address: string;
  has_ses_access_key_id: boolean;
  has_ses_secret_key: boolean;
  ses_endpoint_url: string;
  ses_configuration_set: string;
  version: number;
  updated_at?: string;
}

export function MailSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [mode, setMode] = useState<"smtp" | "ses" | "mailpit" | "disabled">("mailpit");
  const [mailFrom, setMailFrom] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("587");
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPass, setSmtpPass] = useState("");
  const [clearSmtpPass, setClearSmtpPass] = useState(false);
  const [smtpStartTls, setSmtpStartTls] = useState(true);
  const [testHost, setTestHost] = useState(import.meta.env.DEV ? "127.0.0.1" : "");
  const [testPort, setTestPort] = useState("10259");
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [sesFrom, setSesFrom] = useState("");
  const [sesKeyId, setSesKeyId] = useState("");
  const [clearSesKeyId, setClearSesKeyId] = useState(false);
  const [sesSecret, setSesSecret] = useState("");
  const [clearSesSecret, setClearSesSecret] = useState(false);
  const [sesEndpoint, setSesEndpoint] = useState("");
  const [sesConfigSet, setSesConfigSet] = useState("");

  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useFeedback<{ tone: "ok" | "danger"; text: string }>();
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-mail"],
    queryFn: () => staffFetch<MailSettingsData>("/api/v1/staff/settings/mail"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setMode(d.mail_mode);
    setMailFrom(d.mail_from);
    setSmtpHost(d.smtp_host);
    setSmtpPort(String(d.smtp_port || 587));
    setSmtpUser(d.smtp_username);
    setSmtpStartTls(d.smtp_starttls);
    setTestHost(d.smtp_test_host || (import.meta.env.DEV ? "127.0.0.1" : ""));
    setTestPort(String(d.smtp_test_port || 10259));
    setAwsRegion(d.aws_region || "us-east-1");
    setSesFrom(d.ses_from_address);
    setSesEndpoint(d.ses_endpoint_url);
    setSesConfigSet(d.ses_configuration_set);
    setSmtpPass("");
    setClearSmtpPass(false);
    setSesKeyId("");
    setClearSesKeyId(false);
    setSesSecret("");
    setClearSesSecret(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    const parsedSmtpPort = Number(smtpPort);
    const parsedTestPort = Number(testPort);
    if (!isValidMailFromValue(mailFrom)) {
      setFeedback({
        tone: "danger",
        text: "默认发件人（Mail From）格式无效，请填写邮箱地址或「名称 <user@example.com>」。",
      });
      return;
    }
    if (mode === "smtp" && !smtpHost.trim()) {
      setFeedback({ tone: "danger", text: "SMTP 模式下服务器主机名不能为空。" });
      return;
    }
    if (mode === "smtp" && (!Number.isInteger(parsedSmtpPort) || parsedSmtpPort < 1 || parsedSmtpPort > 65535)) {
      setFeedback({ tone: "danger", text: "SMTP 端口须为 1–65535 之间的整数。" });
      return;
    }
    if (sesFrom.trim() && !isValidEmailAddress(sesFrom)) {
      setFeedback({ tone: "danger", text: "SES 发件邮箱格式无效，请输入有效邮箱地址。" });
      return;
    }
    if (sesEndpoint.trim() && !isValidAbsoluteHttpUrl(sesEndpoint)) {
      setFeedback({ tone: "danger", text: "自定义 SES Endpoint URL 必须为合法的 http:// 或 https:// 地址。" });
      return;
    }
    if (mode === "mailpit" && !testHost.trim()) {
      setFeedback({ tone: "danger", text: "Mailpit 测试模式下请填写测试 SMTP 主机地址（testHost）。" });
      return;
    }
    if (mode === "mailpit" && testPort.trim() && (!Number.isInteger(parsedTestPort) || parsedTestPort < 1 || parsedTestPort > 65535)) {
      setFeedback({ tone: "danger", text: "测试 SMTP 端口须为 1–65535 之间的整数。" });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        mail_mode: mode,
        mail_from: mailFrom.trim(),
        smtp_host: smtpHost.trim(),
        smtp_port: Number.isInteger(parsedSmtpPort) && parsedSmtpPort >= 1 && parsedSmtpPort <= 65535 ? parsedSmtpPort : 587,
        smtp_username: smtpUser.trim(),
        smtp_starttls: smtpStartTls,
        smtp_test_host: testHost.trim(),
        smtp_test_port: Number.isInteger(parsedTestPort) && parsedTestPort >= 1 && parsedTestPort <= 65535 ? parsedTestPort : 10259,
        aws_region: awsRegion.trim(),
        ses_from_address: sesFrom.trim(),
        ses_endpoint_url: sesEndpoint.trim(),
        ses_configuration_set: sesConfigSet.trim(),
      };
      if (clearSmtpPass) payload.clear_smtp_password = true;
      else if (smtpPass) payload.smtp_password = smtpPass;
      if (clearSesKeyId) payload.clear_ses_access_key_id = true;
      else if (sesKeyId.trim()) payload.ses_access_key_id = sesKeyId.trim();
      if (clearSesSecret) payload.clear_ses_secret_access_key = true;
      else if (sesSecret.trim()) payload.ses_secret_access_key = sesSecret.trim();

      await staffFetch<MailSettingsData>("/api/v1/staff/settings/mail", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setSmtpPass("");
      setSesKeyId("");
      setSesSecret("");
      setClearSmtpPass(false);
      setClearSesKeyId(false);
      setClearSesSecret(false);
      await query.refetch();
      setFeedback({ tone: "ok", text: "邮件服务配置已保存，新邮件将使用最新通道发送。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const handleTestSend = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (mode === "mailpit" && !testHost.trim()) {
      setTestResult({ tone: "danger", text: "当前为 Mailpit 模式，请先填写并保存测试 SMTP 主机地址（testHost）。" });
      return;
    }
    if (!isValidEmailAddress(testTo)) {
      setTestResult({ tone: "danger", text: "请输入有效的测试收件邮箱地址。" });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await staffFetch<{ ok: boolean; mode: string; provider_ref: string; message: string }>(
        "/api/v1/staff/settings/mail/test",
        { method: "POST", body: JSON.stringify({ to: testTo.trim() }) },
      );
      setTestResult({
        tone: "ok",
        text: `${res.message}（回执编号：${res.provider_ref || "无"}）`,
      });
    } catch (err) {
      setTestResult({ tone: "danger", text: err instanceof Error ? err.message : "测试邮件发送失败。" });
    } finally {
      setTesting(false);
    }
  };

  const data = query.data;

  return (
    <SettingsLayout title="邮件服务" subtitle="配置发信通道并测试连通性">
      <div className="space-y-5">
        {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改发信配置与测试发信需超级管理员权限。</MetaNote> : null}
        <RuntimeMetaBanner meta={(data as { runtime_meta?: SettingsRuntimeMeta } | undefined)?.runtime_meta} />
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="py-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title="无法加载邮件服务设置"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !data ? (
          <div role="status" aria-label="正在加载邮件服务设置">
            <span className="sr-only">正在加载…</span>
            <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} />
          </div>
        ) : (
          <div className="space-y-6">
            <form onSubmit={handleSave} noValidate>
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">投递通道模式</h2>
                    <p className="adm-split-desc">
                      选择事务通知邮件的底层发送驱动；生产环境请配置 SMTP 或 Amazon SES。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <fieldset className="m-0 border-0 p-0">
                      <legend className="sr-only">投递通道模式</legend>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {[
                          { value: "smtp", title: "SMTP 服务", desc: "对接企业邮箱、Postmark、Resend 或自建 SMTP。" },
                          { value: "ses", title: "Amazon SES", desc: "通过 AWS SigV4 调用 SES API 高并发投递。" },
                          { value: "mailpit", title: "本地 Mailpit", desc: "仅供本地开发隔离测试（生产环境禁选）。" },
                          { value: "disabled", title: "暂不发送", desc: "停用事务邮件真实投递（保留队列审计）。" },
                        ].map((opt) => (
                          <label
                            key={opt.value}
                            className="adm-provider-option"
                            data-selected={mode === opt.value ? "true" : undefined}
                          >
                            <input
                              type="radio"
                              name="mail_mode"
                              disabled={!canEdit}
                              checked={mode === opt.value}
                              onChange={() => setMode(opt.value as typeof mode)}
                              className="mt-1 h-4 w-4 accent-[var(--brand)]"
                            />
                            <span className="min-w-0 space-y-0.5">
                              <span className="block text-sm font-medium text-[var(--fg)]">{opt.title}</span>
                              <span className="block text-xs text-[var(--muted)]">{opt.desc}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </div>
                </section>

                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">发件参数与通道凭证</h2>
                    <p className="adm-split-desc">
                      配置默认发件人显示名与当前所选通道的连接参数，敏感密码与密钥经加密存储。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <Field label="默认发件人（Mail From）" help="例如 Linketic <no-reply@example.com>">
                      {(props) => (
                        <TextInput {...props} disabled={!canEdit} value={mailFrom} onChange={(e) => setMailFrom(e.target.value)} />
                      )}
                    </Field>

                    {mode === "smtp" ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="SMTP 主机" required>
                          {(props) => <TextInput {...props} disabled={!canEdit} value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.example.com" />}
                        </Field>
                        <Field label="SMTP 端口" required>
                          {(props) => <TextInput {...props} type="number" disabled={!canEdit} value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} />}
                        </Field>
                        <Field label="SMTP 用户名">
                          {(props) => <TextInput {...props} disabled={!canEdit} value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} />}
                        </Field>
                        <Field label="SMTP 密码" help={data.has_smtp_password ? "已加密配置，留空保留原值。" : "尚未配置密码。"}>
                          {(props) => (
                            <PasswordInput {...props} disabled={!canEdit || clearSmtpPass} autoComplete="new-password" value={smtpPass} onChange={(e) => setSmtpPass(e.target.value)} placeholder={data.has_smtp_password ? "已配置，留空保留原值" : "输入 SMTP 密码"} />
                          )}
                        </Field>
                        <label className="adm-toggle-row cursor-pointer sm:col-span-2">
                          <div>
                            <div className="text-sm font-medium text-[var(--fg)]">启用 STARTTLS 加密</div>
                            <div className="text-xs text-[var(--muted)]">端口 587 建议开启；465 使用隐式 TLS。</div>
                          </div>
                          <input type="checkbox" disabled={!canEdit} checked={smtpStartTls} onChange={(e) => setSmtpStartTls(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--brand)]" />
                        </label>
                        {canEdit && data.has_smtp_password ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)] sm:col-span-2">
                            <input type="checkbox" checked={clearSmtpPass} onChange={(e) => { setClearSmtpPass(e.target.checked); if (e.target.checked) setSmtpPass(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                            <span>清除已保存的 SMTP 密码</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}

                    {mode === "ses" ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="AWS Region" required>
                          {(props) => <TextInput {...props} disabled={!canEdit} value={awsRegion} onChange={(e) => setAwsRegion(e.target.value)} placeholder="us-east-1" />}
                        </Field>
                        <Field label="SES 发件邮箱" required>
                          {(props) => <TextInput {...props} type="email" disabled={!canEdit} value={sesFrom} onChange={(e) => setSesFrom(e.target.value)} placeholder="no-reply@example.com" />}
                        </Field>
                        <Field label="Access Key ID" help={data.has_ses_access_key_id ? "已加密配置，留空保留原值。" : "尚未配置。"}>
                          {(props) => <PasswordInput {...props} disabled={!canEdit || clearSesKeyId} autoComplete="new-password" value={sesKeyId} onChange={(e) => setSesKeyId(e.target.value)} placeholder={data.has_ses_access_key_id ? "已配置，留空保留原值" : "输入 Access Key ID"} />}
                        </Field>
                        <Field label="Secret Access Key" help={data.has_ses_secret_key ? "已加密配置，留空保留原值。" : "尚未配置。"}>
                          {(props) => <PasswordInput {...props} disabled={!canEdit || clearSesSecret} autoComplete="new-password" value={sesSecret} onChange={(e) => setSesSecret(e.target.value)} placeholder={data.has_ses_secret_key ? "已配置，留空保留原值" : "输入 Secret Key"} />}
                        </Field>
                        <Field label="自定义 Endpoint URL" optional>
                          {(props) => <TextInput {...props} disabled={!canEdit} value={sesEndpoint} onChange={(e) => setSesEndpoint(e.target.value)} placeholder="留空使用 AWS 官方端点" />}
                        </Field>
                        <Field label="Configuration Set" optional>
                          {(props) => <TextInput {...props} disabled={!canEdit} value={sesConfigSet} onChange={(e) => setSesConfigSet(e.target.value)} />}
                        </Field>
                        {canEdit && (data.has_ses_access_key_id || data.has_ses_secret_key) ? (
                          <div className="flex flex-wrap gap-4 sm:col-span-2">
                            {data.has_ses_access_key_id ? (
                              <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                                <input type="checkbox" checked={clearSesKeyId} onChange={(e) => { setClearSesKeyId(e.target.checked); if (e.target.checked) setSesKeyId(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                                <span>清除 Access Key ID</span>
                              </label>
                            ) : null}
                            {data.has_ses_secret_key ? (
                              <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                                <input type="checkbox" checked={clearSesSecret} onChange={(e) => { setClearSesSecret(e.target.checked); if (e.target.checked) setSesSecret(""); }} className="h-3.5 w-3.5 accent-[var(--danger)]" />
                                <span>清除 Secret Access Key</span>
                              </label>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {mode === "mailpit" ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="Mailpit 主机">
                          {(props) => <TextInput {...props} disabled={!canEdit} value={testHost} onChange={(e) => setTestHost(e.target.value)} />}
                        </Field>
                        <Field label="Mailpit SMTP 端口">
                          {(props) => <TextInput {...props} type="number" disabled={!canEdit} value={testPort} onChange={(e) => setTestPort(e.target.value)} />}
                        </Field>
                      </div>
                    ) : null}
                  </div>
                </section>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
                <span className="lk-tabular text-xs text-[var(--muted)]">
                  版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
                </span>
                {canEdit ? (
                  <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                    保存邮件配置
                  </Button>
                ) : null}
              </div>
            </form>

            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">发送测试邮件</h2>
                    <p className="adm-split-desc">
                      使用当前已保存并生效的邮件通道立即发送一封中文欢迎测试邮件（先保存改动再测试）。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <form className="space-y-4" onSubmit={handleTestSend} noValidate>
                      {testResult ? <Alert tone={testResult.tone}>{testResult.text}</Alert> : null}
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                        <div className="min-w-0 flex-1">
                          <Field label="测试收件人邮箱" required>
                            {(props) => (
                              <TextInput {...props} type="email" disabled={!canEdit} value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="name@example.com" />
                            )}
                          </Field>
                        </div>
                        <div className="shrink-0">
                          <Button type="submit" variant="secondary" disabled={!canEdit} pending={testing} loadingLabel="发送测试中…">
                            发送测试邮件
                          </Button>
                        </div>
                      </div>
                    </form>
                  </div>
                </section>

                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">投递通道状态</h2>
                    <p className="adm-split-desc">
                      反映当前服务端已保存生效的通道与密钥完整性状态。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">当前模式</dt>
                        <dd className="font-medium text-[var(--fg)]">
                          {data.mail_mode === "smtp"
                            ? "SMTP 服务"
                            : data.mail_mode === "ses"
                              ? "Amazon SES"
                              : data.mail_mode === "mailpit"
                                ? "本地 Mailpit"
                                : "暂不发送"}
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">SMTP 凭证</dt>
                        <dd className="text-[var(--fg)]">{data.has_smtp_password ? "已配置" : "未配置"}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">SES 凭证</dt>
                        <dd className="text-[var(--fg)]">{data.has_ses_access_key_id && data.has_ses_secret_key ? "已完整配置" : "未完整配置"}</dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}
      </div>
    </SettingsLayout>
  );
}

/* ============================================================================
 * 5. 支付渠道设置（/settings/payments）
 * ============================================================================ */
type BillingModeValue = "live" | "stripe" | "sandbox" | "fixture" | "disabled";

interface PaymentSettingsData {
  billing_mode: BillingModeValue;
  allow_paid_checkout: boolean;
  stripe_enabled?: boolean;
  stripe_publishable_key: string;
  has_stripe_secret_key: boolean;
  has_stripe_webhook_secret: boolean;
  stripe_api_base_url: string;
  stripe_price_map: Record<string, string>;
  alipay_enabled: boolean;
  alipay_app_id: string;
  alipay_gateway_url?: string;
  has_alipay_private_key: boolean;
  has_alipay_public_key?: boolean;
  alipay_notify_url?: string;
  wechat_enabled: boolean;
  wechat_mch_id: string;
  wechat_app_id: string;
  wechat_mch_serial_no?: string;
  has_wechat_api_v3_key: boolean;
  has_wechat_private_key?: boolean;
  wechat_public_key_id?: string;
  has_wechat_public_key?: boolean;
  wechat_api_base_url?: string;
  wechat_notify_url?: string;
  webhook_url: string;
  enabled_payment_methods?: string[];
  alipay_ready?: boolean;
  wechat_ready?: boolean;
  stripe_ready?: boolean;
  version: number;
  updated_at?: string;
  runtime_meta?: SettingsRuntimeMeta;
}

function normalizeBillingMode(raw: BillingModeValue | undefined): BillingModeValue {
  if (raw === "stripe") return "live";
  if (raw === "live" || raw === "sandbox" || raw === "fixture" || raw === "disabled") {
    return raw;
  }
  return "fixture";
}

function resolveChannelStatus(
  enabled: boolean,
  ready: boolean | undefined,
): { tone: "ok" | "warn" | "neutral"; label: string } {
  if (!enabled) return { tone: "neutral", label: "未启用" };
  if (ready) return { tone: "ok", label: "已就绪" };
  return { tone: "warn", label: "配置不完整" };
}

function formatPaymentMethodLabel(method: string): string {
  switch (method) {
    case "alipay":
      return "支付宝";
    case "wechat_pay":
      return "微信支付";
    case "card":
      return "Stripe 银行卡";
    default:
      return method;
  }
}

export function PaymentsSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";

  const [billingMode, setBillingMode] = useState<BillingModeValue>("fixture");
  const [allowPaid, setAllowPaid] = useState(false);

  // 1. 支付宝（电脑网站支付 · RSA2 原生直连）
  const [alipayEnabled, setAlipayEnabled] = useState(false);
  const [alipayAppId, setAlipayAppId] = useState("");
  const [alipayGatewayUrl, setAlipayGatewayUrl] = useState("");
  const [alipayPrivateKey, setAlipayPrivateKey] = useState("");
  const [clearAlipayPrivateKey, setClearAlipayPrivateKey] = useState(false);
  const [alipayPublicKey, setAlipayPublicKey] = useState("");
  const [clearAlipayPublicKey, setClearAlipayPublicKey] = useState(false);

  // 2. 微信支付（v3 Native 扫码 · 原生直连）
  const [wechatEnabled, setWechatEnabled] = useState(false);
  const [wechatMchId, setWechatMchId] = useState("");
  const [wechatAppId, setWechatAppId] = useState("");
  const [wechatMchSerialNo, setWechatMchSerialNo] = useState("");
  const [wechatApiV3Key, setWechatApiV3Key] = useState("");
  const [clearWechatApiV3Key, setClearWechatApiV3Key] = useState(false);
  const [wechatPrivateKey, setWechatPrivateKey] = useState("");
  const [clearWechatPrivateKey, setClearWechatPrivateKey] = useState(false);
  const [wechatPublicKeyId, setWechatPublicKeyId] = useState("");
  const [wechatPublicKey, setWechatPublicKey] = useState("");
  const [clearWechatPublicKey, setClearWechatPublicKey] = useState(false);
  const [wechatApiBaseUrl, setWechatApiBaseUrl] = useState("");

  // 3. Stripe（海外可选渠道）
  const [stripeEnabled, setStripeEnabled] = useState(false);
  const [stripePk, setStripePk] = useState("");
  const [stripeSk, setStripeSk] = useState("");
  const [clearStripeSk, setClearStripeSk] = useState(false);
  const [stripeWh, setStripeWh] = useState("");
  const [clearStripeWh, setClearStripeWh] = useState(false);
  const [stripeBaseUrl, setStripeBaseUrl] = useState("");
  const [stripePriceEntries, setStripePriceEntries] = useState<
    Array<{ uid: string; key: string; priceId: string }>
  >([]);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-payments"],
    queryFn: () => staffFetch<PaymentSettingsData>("/api/v1/staff/settings/payments"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setBillingMode(normalizeBillingMode(d.billing_mode));
    setAllowPaid(Boolean(d.allow_paid_checkout));

    setAlipayEnabled(Boolean(d.alipay_enabled));
    setAlipayAppId(d.alipay_app_id ?? "");
    setAlipayGatewayUrl(d.alipay_gateway_url ?? "");
    setAlipayPrivateKey("");
    setClearAlipayPrivateKey(false);
    setAlipayPublicKey("");
    setClearAlipayPublicKey(false);

    setWechatEnabled(Boolean(d.wechat_enabled));
    setWechatMchId(d.wechat_mch_id ?? "");
    setWechatAppId(d.wechat_app_id ?? "");
    setWechatMchSerialNo(d.wechat_mch_serial_no ?? "");
    setWechatApiV3Key("");
    setClearWechatApiV3Key(false);
    setWechatPrivateKey("");
    setClearWechatPrivateKey(false);
    setWechatPublicKeyId(d.wechat_public_key_id ?? "");
    setWechatPublicKey("");
    setClearWechatPublicKey(false);
    setWechatApiBaseUrl(d.wechat_api_base_url ?? "");

    setStripeEnabled(Boolean(d.stripe_enabled));
    setStripePk(d.stripe_publishable_key ?? "");
    setStripeBaseUrl(d.stripe_api_base_url ?? "");
    setStripePriceEntries(
      Object.entries(d.stripe_price_map ?? {}).map(([key, priceId], idx) => ({
        uid: `spm-${idx}-${key}`,
        key,
        priceId: String(priceId ?? ""),
      })),
    );
    setStripeSk("");
    setClearStripeSk(false);
    setStripeWh("");
    setClearStripeWh(false);
  }, [query.data]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (alipayGatewayUrl.trim() && !isValidAbsoluteHttpUrl(alipayGatewayUrl)) {
      setFeedback({
        tone: "danger",
        text: "支付宝网关地址必须为合法的 http:// 或 https:// URL。",
      });
      return;
    }
    if (wechatApiBaseUrl.trim() && !isValidAbsoluteHttpUrl(wechatApiBaseUrl)) {
      setFeedback({
        tone: "danger",
        text: "微信支付 API Base URL 必须为合法的 http:// 或 https:// URL。",
      });
      return;
    }
    if (stripeBaseUrl.trim() && !isValidAbsoluteHttpUrl(stripeBaseUrl)) {
      setFeedback({
        tone: "danger",
        text: "Stripe API Base URL 必须为合法的 http:// 或 https:// URL。",
      });
      return;
    }
    const nextStripePriceMap: Record<string, string> = {};
    for (const entry of stripePriceEntries) {
      const k = entry.key.trim();
      const v = entry.priceId.trim();
      if (!k && !v) continue;
      if (!k || !v) {
        setFeedback({
          tone: "danger",
          text: "Stripe 价格映射存在不完整的条目，请补全映射键名和 Price ID 或删除空行。",
        });
        return;
      }
      if (k in nextStripePriceMap) {
        setFeedback({
          tone: "danger",
          text: `Stripe 价格映射键名「${k}」重复，请合并或修正。`,
        });
        return;
      }
      nextStripePriceMap[k] = v;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const normalizedMode = billingMode === "stripe" ? "live" : billingMode;
      const payload: Record<string, unknown> = {
        billing_mode: normalizedMode,
        allow_paid_checkout: allowPaid,

        alipay_enabled: alipayEnabled,
        alipay_app_id: alipayAppId.trim(),
        alipay_gateway_url: alipayGatewayUrl.trim(),

        wechat_enabled: wechatEnabled,
        wechat_mch_id: wechatMchId.trim(),
        wechat_app_id: wechatAppId.trim(),
        wechat_mch_serial_no: wechatMchSerialNo.trim(),
        wechat_public_key_id: wechatPublicKeyId.trim(),
        wechat_api_base_url: wechatApiBaseUrl.trim(),

        stripe_enabled: stripeEnabled,
        stripe_publishable_key: stripePk.trim(),
        stripe_api_base_url: stripeBaseUrl.trim(),
        stripe_price_map: nextStripePriceMap,
      };

      if (clearAlipayPrivateKey) payload.clear_alipay_private_key = true;
      else if (alipayPrivateKey.trim()) payload.alipay_private_key = alipayPrivateKey.trim();
      if (clearAlipayPublicKey) payload.clear_alipay_public_key = true;
      else if (alipayPublicKey.trim()) payload.alipay_public_key = alipayPublicKey.trim();

      if (clearWechatApiV3Key) payload.clear_wechat_api_v3_key = true;
      else if (wechatApiV3Key.trim()) payload.wechat_api_v3_key = wechatApiV3Key.trim();
      if (clearWechatPrivateKey) payload.clear_wechat_private_key = true;
      else if (wechatPrivateKey.trim()) payload.wechat_private_key = wechatPrivateKey.trim();
      if (clearWechatPublicKey) payload.clear_wechat_public_key = true;
      else if (wechatPublicKey.trim()) payload.wechat_public_key = wechatPublicKey.trim();

      if (clearStripeSk) payload.clear_stripe_secret_key = true;
      else if (stripeSk.trim()) payload.stripe_secret_key = stripeSk.trim();
      if (clearStripeWh) payload.clear_stripe_webhook_secret = true;
      else if (stripeWh.trim()) payload.stripe_webhook_secret = stripeWh.trim();

      await staffFetch<PaymentSettingsData>("/api/v1/staff/settings/payments", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setAlipayPrivateKey("");
      setAlipayPublicKey("");
      setClearAlipayPrivateKey(false);
      setClearAlipayPublicKey(false);
      setWechatApiV3Key("");
      setWechatPrivateKey("");
      setWechatPublicKey("");
      setClearWechatApiV3Key(false);
      setClearWechatPrivateKey(false);
      setClearWechatPublicKey(false);
      setStripeSk("");
      setStripeWh("");
      setClearStripeSk(false);
      setClearStripeWh(false);
      await query.refetch();
      toast.show({
        tone: "ok",
        title: "支付渠道设置已保存",
        message: "渠道就绪状态与前台可用支付方式已更新。",
      });
      setFeedback({ tone: "ok", text: "支付渠道设置已保存。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const data = query.data;
  const savedBillingMode = data ? normalizeBillingMode(data.billing_mode) : "fixture";
  const envLocked = Boolean(data?.runtime_meta?.env_locked);

  const alipayStatus = resolveChannelStatus(Boolean(data?.alipay_enabled), data?.alipay_ready);
  const wechatStatus = resolveChannelStatus(Boolean(data?.wechat_enabled), data?.wechat_ready);
  const stripeStatus = resolveChannelStatus(Boolean(data?.stripe_enabled), data?.stripe_ready);
  const enabledMethods = data?.enabled_payment_methods ?? [];

  const billingSummaryBadge = (() => {
    if (!data) return { tone: "neutral" as const, label: "加载中" };
    if (savedBillingMode === "disabled") return { tone: "neutral" as const, label: "暂停收款" };
    if (savedBillingMode === "sandbox" || savedBillingMode === "fixture") {
      return { tone: "warn" as const, label: "沙箱模拟" };
    }
    if (envLocked || !data.allow_paid_checkout) {
      return { tone: "warn" as const, label: "受环境锁限制" };
    }
    return { tone: "ok" as const, label: "正式收款" };
  })();

  return (
    <SettingsLayout title="支付渠道" subtitle="配置支付宝、微信支付原生直连与 Stripe 海外渠道">
      <div className="space-y-5">
        {!canEdit ? <MetaNote badge="只读模式">当前角色仅可查看，修改支付配置需超级管理员权限。</MetaNote> : null}
        {envLocked ? (
          <Alert tone="warn">
            <div className="flex flex-wrap items-center gap-2 text-xs leading-relaxed">
              <StatusBadge tone="warn" label="ALLOW_PAID_CHECKOUT=false" dot={false} />
              <span>
                当前环境受真实收款总开关限制。需在服务器 <code className="lk-mono">.env</code> 设置{" "}
                <code className="lk-mono">ALLOW_PAID_CHECKOUT=true</code> 并重启服务即可开启真实收款。
              </span>
            </div>
          </Alert>
        ) : (
          <RuntimeMetaBanner meta={data?.runtime_meta} />
        )}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="py-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title="无法加载支付设置"
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !data ? (
          <div role="status" aria-label="正在加载支付设置">
            <span className="sr-only">正在加载…</span>
            <SplitSectionSkeleton sections={2} fieldsPerSection={4} gridCols={2} showAsideBadge />
          </div>
        ) : (
          <div className="space-y-6">
            <form onSubmit={handleSave} noValidate>
              <div className="adm-split-stack">
                {/* 1. 全局计费模式 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">全局计费模式</h2>
                      <StatusBadge tone={billingSummaryBadge.tone} label={billingSummaryBadge.label} />
                    </div>
                    <p className="adm-split-desc">
                      控制平台订阅订单的计费环境与付费结账总开关，正式收款按已启用且配置完整的渠道生效。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="计费模式" help="正式收款模式下按下方已启用且就绪的渠道独立生效。">
                        {(props) => (
                          <Select
                            {...props}
                            disabled={!canEdit}
                            value={billingMode}
                            onChange={(e) => setBillingMode(e.target.value as BillingModeValue)}
                          >
                            <option value="live">正式收款（按已启用渠道）</option>
                            <option value="sandbox">沙箱模拟（仅本地开发测试）</option>
                            {billingMode === "fixture" ? <option value="fixture">本地开发模拟</option> : null}
                            <option value="disabled">暂停收款</option>
                          </Select>
                        )}
                      </Field>
                    </div>
                    <div className="border-t border-[var(--line)] pt-2">
                      <label className="adm-toggle-row cursor-pointer">
                        <div>
                          <div className="text-sm font-medium text-[var(--fg)]">允许发起付费结账</div>
                          <div className="text-xs text-[var(--muted)]">关闭时前台仅展示定价参考，不会产生真实扣款订单。</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEdit}
                          checked={allowPaid}
                          onChange={(e) => setAllowPaid(e.target.checked)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                        />
                      </label>
                    </div>
                  </div>
                </section>

                {/* 2. 支付宝（电脑网站支付 · RSA2） */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">支付宝（电脑网站支付 · RSA2）</h2>
                      <StatusBadge tone={alipayStatus.tone} label={alipayStatus.label} />
                    </div>
                    <p className="adm-split-desc">
                      支付宝开放平台原生 RSA2 直连，支持桌面网页扫码与跳转结账。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer border-b border-[var(--line)] pb-3">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">启用支付宝渠道</div>
                        <div className="text-xs text-[var(--muted)]">需填写完整 AppID、应用私钥与支付宝平台公钥后方可在前台生效。</div>
                      </div>
                      <input
                        type="checkbox"
                        aria-label="启用支付宝"
                        disabled={!canEdit}
                        checked={alipayEnabled}
                        onChange={(e) => setAlipayEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="应用 AppID">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={alipayAppId}
                            onChange={(e) => setAlipayAppId(e.target.value)}
                            placeholder="202100..."
                          />
                        )}
                      </Field>
                      <Field label="网关地址" optional help="留空默认使用支付宝开放平台正式网关。">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={alipayGatewayUrl}
                            onChange={(e) => setAlipayGatewayUrl(e.target.value)}
                            placeholder="https://openapi.alipay.com/gateway.do"
                          />
                        )}
                      </Field>
                      <Field
                        label="应用私钥（RSA2）"
                        help={data.has_alipay_private_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearAlipayPrivateKey}
                            autoComplete="new-password"
                            value={alipayPrivateKey}
                            onChange={(e) => setAlipayPrivateKey(e.target.value)}
                            placeholder={data.has_alipay_private_key ? "已配置，留空保留原值" : "输入 PKCS8/RSA2 应用私钥"}
                          />
                        )}
                      </Field>
                      <Field
                        label="支付宝公钥（RSA2）"
                        help={data.has_alipay_public_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearAlipayPublicKey}
                            autoComplete="new-password"
                            value={alipayPublicKey}
                            onChange={(e) => setAlipayPublicKey(e.target.value)}
                            placeholder={data.has_alipay_public_key ? "已配置，留空保留原值" : "输入支付宝平台公钥"}
                          />
                        )}
                      </Field>
                    </div>
                    {canEdit && (data.has_alipay_private_key || data.has_alipay_public_key) ? (
                      <div className="flex flex-wrap gap-4">
                        {data.has_alipay_private_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearAlipayPrivateKey}
                              onChange={(e) => {
                                setClearAlipayPrivateKey(e.target.checked);
                                if (e.target.checked) setAlipayPrivateKey("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除应用私钥</span>
                          </label>
                        ) : null}
                        {data.has_alipay_public_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearAlipayPublicKey}
                              onChange={(e) => {
                                setClearAlipayPublicKey(e.target.checked);
                                if (e.target.checked) setAlipayPublicKey("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除支付宝公钥</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </section>

                {/* 3. 微信支付（v3 Native 扫码） */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">微信支付（v3 Native 扫码）</h2>
                      <StatusBadge tone={wechatStatus.tone} label={wechatStatus.label} />
                    </div>
                    <p className="adm-split-desc">
                      微信支付商户平台 API v3 原生直连，采用商户私钥签名与微信支付公钥验签。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer border-b border-[var(--line)] pb-3">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">启用微信支付渠道</div>
                        <div className="text-xs text-[var(--muted)]">需配置完整商户号、AppID、API v3 密钥及公私钥对。</div>
                      </div>
                      <input
                        type="checkbox"
                        aria-label="启用微信支付"
                        disabled={!canEdit}
                        checked={wechatEnabled}
                        onChange={(e) => setWechatEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="商户号（MchID）">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={wechatMchId}
                            onChange={(e) => setWechatMchId(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="绑定 AppID">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={wechatAppId}
                            onChange={(e) => setWechatAppId(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="商户 API 证书序列号">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={wechatMchSerialNo}
                            onChange={(e) => setWechatMchSerialNo(e.target.value)}
                            placeholder="用于 API v3 请求签名头"
                          />
                        )}
                      </Field>
                      <Field
                        label="API v3 密钥"
                        help={data.has_wechat_api_v3_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearWechatApiV3Key}
                            autoComplete="new-password"
                            value={wechatApiV3Key}
                            onChange={(e) => setWechatApiV3Key(e.target.value)}
                            placeholder={data.has_wechat_api_v3_key ? "已配置，留空保留原值" : "32 位密钥"}
                          />
                        )}
                      </Field>
                      <Field
                        label="商户 API 私钥"
                        help={data.has_wechat_private_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearWechatPrivateKey}
                            autoComplete="new-password"
                            value={wechatPrivateKey}
                            onChange={(e) => setWechatPrivateKey(e.target.value)}
                            placeholder={data.has_wechat_private_key ? "已配置，留空保留原值" : "输入 apiclient_key.pem 内容"}
                          />
                        )}
                      </Field>
                      <Field label="微信支付公钥 ID" help="用于回调验签（PUB_KEY_ID_...）。">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={wechatPublicKeyId}
                            onChange={(e) => setWechatPublicKeyId(e.target.value)}
                            placeholder="PUB_KEY_ID_..."
                          />
                        )}
                      </Field>
                      <Field
                        label="微信支付公钥"
                        help={data.has_wechat_public_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearWechatPublicKey}
                            autoComplete="new-password"
                            value={wechatPublicKey}
                            onChange={(e) => setWechatPublicKey(e.target.value)}
                            placeholder={data.has_wechat_public_key ? "已配置，留空保留原值" : "输入微信支付平台公钥"}
                          />
                        )}
                      </Field>
                      <Field label="API Base URL" optional help="留空默认官方地址 https://api.mch.weixin.qq.com。">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={wechatApiBaseUrl}
                            onChange={(e) => setWechatApiBaseUrl(e.target.value)}
                            placeholder="https://api.mch.weixin.qq.com"
                          />
                        )}
                      </Field>
                    </div>
                    {canEdit &&
                    (data.has_wechat_api_v3_key ||
                      data.has_wechat_private_key ||
                      data.has_wechat_public_key) ? (
                      <div className="flex flex-wrap gap-4">
                        {data.has_wechat_api_v3_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearWechatApiV3Key}
                              onChange={(e) => {
                                setClearWechatApiV3Key(e.target.checked);
                                if (e.target.checked) setWechatApiV3Key("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除 API v3 密钥</span>
                          </label>
                        ) : null}
                        {data.has_wechat_private_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearWechatPrivateKey}
                              onChange={(e) => {
                                setClearWechatPrivateKey(e.target.checked);
                                if (e.target.checked) setWechatPrivateKey("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除商户 API 私钥</span>
                          </label>
                        ) : null}
                        {data.has_wechat_public_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearWechatPublicKey}
                              onChange={(e) => {
                                setClearWechatPublicKey(e.target.checked);
                                if (e.target.checked) setWechatPublicKey("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除微信支付公钥</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </section>

                {/* 4. Stripe（海外支付） */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">Stripe（海外支付）</h2>
                      <StatusBadge tone={stripeStatus.tone} label={stripeStatus.label} />
                    </div>
                    <p className="adm-split-desc">
                      可选海外国际信用卡渠道，支持 USD / CNY 结账与 Webhook 状态同步。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <label className="adm-toggle-row cursor-pointer border-b border-[var(--line)] pb-3">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">启用 Stripe 渠道</div>
                        <div className="text-xs text-[var(--muted)]">需填写 Publishable Key、Secret Key 与 Webhook Signing Secret。</div>
                      </div>
                      <input
                        type="checkbox"
                        aria-label="启用 Stripe"
                        disabled={!canEdit}
                        checked={stripeEnabled}
                        onChange={(e) => setStripeEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Publishable Key">
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={stripePk}
                            onChange={(e) => setStripePk(e.target.value)}
                            placeholder="pk_..."
                          />
                        )}
                      </Field>
                      <Field label="API Base URL" optional>
                        {(props) => (
                          <TextInput
                            {...props}
                            disabled={!canEdit}
                            value={stripeBaseUrl}
                            onChange={(e) => setStripeBaseUrl(e.target.value)}
                            placeholder="默认官方接口"
                          />
                        )}
                      </Field>
                      <Field
                        label="Secret Key"
                        help={data.has_stripe_secret_key ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearStripeSk}
                            autoComplete="new-password"
                            value={stripeSk}
                            onChange={(e) => setStripeSk(e.target.value)}
                            placeholder={data.has_stripe_secret_key ? "已配置，留空保留原值" : "sk_..."}
                          />
                        )}
                      </Field>
                      <Field
                        label="Webhook Signing Secret"
                        help={data.has_stripe_webhook_secret ? "已加密配置，留空保留原值。" : "未配置。"}
                      >
                        {(props) => (
                          <PasswordInput
                            {...props}
                            disabled={!canEdit || clearStripeWh}
                            autoComplete="new-password"
                            value={stripeWh}
                            onChange={(e) => setStripeWh(e.target.value)}
                            placeholder={data.has_stripe_webhook_secret ? "已配置，留空保留原值" : "whsec_..."}
                          />
                        )}
                      </Field>
                    </div>
                    <div className="space-y-2.5 border-t border-[var(--line)] pt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-[var(--fg)]">
                            Stripe Price ID 映射表（stripe_price_map）
                          </div>
                          <p className="text-[11.5px] text-[var(--muted)]">
                            键名格式如 <code className="lk-mono">pro:USD:month</code> 或 <code className="lk-mono">pro:CNY:year</code>，值为 Stripe 后台生成的 <code className="lk-mono">price_...</code>。
                          </p>
                        </div>
                        {canEdit ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              setStripePriceEntries((prev) => [
                                ...prev,
                                {
                                  uid:
                                    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                                      ? crypto.randomUUID()
                                      : `spm-${Date.now()}-${prev.length}`,
                                  key: "",
                                  priceId: "",
                                },
                              ])
                            }
                          >
                            新增映射
                          </Button>
                        ) : null}
                      </div>
                      {stripePriceEntries.length === 0 ? (
                        <p className="text-xs text-[var(--muted)]">暂未配置 Stripe Price 映射。</p>
                      ) : (
                        <div className="space-y-2">
                          {stripePriceEntries.map((entry) => (
                            <div
                              key={entry.uid}
                              className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] sm:items-center"
                            >
                              <TextInput
                                aria-label="Stripe 映射键名"
                                className="adm-compact-input font-mono"
                                disabled={!canEdit}
                                placeholder="例如 pro:USD:month"
                                value={entry.key}
                                onChange={(e) =>
                                  setStripePriceEntries((prev) =>
                                    prev.map((row) =>
                                      row.uid === entry.uid ? { ...row, key: e.target.value } : row,
                                    ),
                                  )
                                }
                              />
                              <TextInput
                                aria-label="Stripe Price ID"
                                className="adm-compact-input font-mono"
                                disabled={!canEdit}
                                placeholder="price_..."
                                value={entry.priceId}
                                onChange={(e) =>
                                  setStripePriceEntries((prev) =>
                                    prev.map((row) =>
                                      row.uid === entry.uid
                                        ? { ...row, priceId: e.target.value }
                                        : row,
                                    ),
                                  )
                                }
                              />
                              {canEdit ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() =>
                                    setStripePriceEntries((prev) =>
                                      prev.filter((row) => row.uid !== entry.uid),
                                    )
                                  }
                                >
                                  删除
                                </Button>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    {canEdit && (data.has_stripe_secret_key || data.has_stripe_webhook_secret) ? (
                      <div className="flex flex-wrap gap-4">
                        {data.has_stripe_secret_key ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearStripeSk}
                              onChange={(e) => {
                                setClearStripeSk(e.target.checked);
                                if (e.target.checked) setStripeSk("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除 Secret Key</span>
                          </label>
                        ) : null}
                        {data.has_stripe_webhook_secret ? (
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                            <input
                              type="checkbox"
                              checked={clearStripeWh}
                              onChange={(e) => {
                                setClearStripeWh(e.target.checked);
                                if (e.target.checked) setStripeWh("");
                              }}
                              className="h-3.5 w-3.5 accent-[var(--danger)]"
                            />
                            <span>清除 Webhook Secret</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </section>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
                <span className="lk-tabular text-xs text-[var(--muted)]">
                  版本 v{data.version} · {formatUpdatedAt(data.updated_at)}
                </span>
                {canEdit ? (
                  <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                    保存支付渠道配置
                  </Button>
                ) : null}
              </div>
            </form>

            {/* 5. 回调地址与渠道启用状态 */}
            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">回调与异步通知地址</h2>
                    <p className="adm-split-desc">
                      请在对应支付平台控制台登记以下 HTTPS 回调地址，并确保密钥与签名公钥已完整保存。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    {data.alipay_notify_url ? (
                      <CopyField label="支付宝异步通知地址" value={data.alipay_notify_url} className="w-full" />
                    ) : null}
                    {data.wechat_notify_url ? (
                      <CopyField label="微信支付 v3 回调地址" value={data.wechat_notify_url} className="w-full" />
                    ) : null}
                    <CopyField label="Stripe Webhook Endpoint" value={data.webhook_url} className="w-full" />
                  </div>
                </section>

                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">渠道启用状态</h2>
                    <p className="adm-split-desc">
                      状态严格反映服务端已保存配置与必填密钥完整性。更改表单后请点击保存刷新真实就绪态。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">当前计费模式</dt>
                        <dd>
                          <StatusBadge tone={billingSummaryBadge.tone} label={billingSummaryBadge.label} />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">支付宝</dt>
                        <dd>
                          <StatusBadge tone={alipayStatus.tone} label={alipayStatus.label} />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">微信支付</dt>
                        <dd>
                          <StatusBadge tone={wechatStatus.tone} label={wechatStatus.label} />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">Stripe</dt>
                        <dd>
                          <StatusBadge tone={stripeStatus.tone} label={stripeStatus.label} />
                        </dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="shrink-0 text-[var(--muted)]">前台可用方式</dt>
                        <dd className="text-right font-medium text-[var(--fg)]">
                          {enabledMethods.length > 0
                            ? enabledMethods.map(formatPaymentMethodLabel).join(" / ")
                            : "暂无"}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}
      </div>
    </SettingsLayout>
  );
}

/* ============================================================================
 * 站点外观设置（/settings/appearance）
 * ============================================================================ */
interface AuthStageGuaranteeConfig {
  title: string;
  desc: string;
}

interface AuthStageConfigData {
  enabled: boolean;
  badge: string;
  headline: string;
  description: string;
  preview_host: string;
  preview_path: string;
  guarantees: AuthStageGuaranteeConfig[];
}

interface SiteAppearanceSettingsData {
  theme_default: ThemePreference;
  allow_user_theme_switch: boolean;
  auth_stage?: Partial<AuthStageConfigData>;
  version?: number;
  updated_at?: string;
  runtime_meta?: SettingsRuntimeMeta;
}

const DEFAULT_AUTH_STAGE_CONFIG: AuthStageConfigData = {
  enabled: true,
  badge: "",
  headline: "",
  description: "",
  preview_host: "",
  preview_path: "",
  guarantees: [
    { title: "", desc: "" },
    { title: "", desc: "" },
    { title: "", desc: "" },
  ],
};

function normalizeAuthStageConfig(raw?: Partial<AuthStageConfigData> | null): AuthStageConfigData {
  const list = Array.isArray(raw?.guarantees) ? raw!.guarantees.slice(0, 3) : [];
  const guarantees: AuthStageGuaranteeConfig[] = [0, 1, 2].map((idx) => ({
    title: typeof list[idx]?.title === "string" ? list[idx]!.title : "",
    desc: typeof list[idx]?.desc === "string" ? list[idx]!.desc : "",
  }));
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : true,
    badge: typeof raw?.badge === "string" ? raw.badge : "",
    headline: typeof raw?.headline === "string" ? raw.headline : "",
    description: typeof raw?.description === "string" ? raw.description : "",
    preview_host: typeof raw?.preview_host === "string" ? raw.preview_host : "",
    preview_path: typeof raw?.preview_path === "string" ? raw.preview_path : "",
    guarantees,
  };
}

const THEME_DEFAULT_LABEL: Record<ThemePreference, string> = {
  system: "跟随系统",
  light: "浅色",
  dark: "深色",
};

export function SiteAppearanceSettingsPage() {
  const { staff, role } = useStaffAuth();
  const queryClient = useQueryClient();
  const canEdit = role === "super_admin";

  const [themeDefault, setThemeDefault] = useState<ThemePreference>("system");
  const [allowUserSwitch, setAllowUserSwitch] = useState(true);
  const [authStage, setAuthStage] = useState<AuthStageConfigData>(() =>
    normalizeAuthStageConfig(DEFAULT_AUTH_STAGE_CONFIG),
  );
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const query = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-appearance"],
    queryFn: () => staffFetch<SiteAppearanceSettingsData>("/api/v1/staff/settings/appearance"),
    enabled: Boolean(staff),
  });

  useEffect(() => {
    const d = query.data;
    if (!d) return;
    setThemeDefault(normalizeThemePreference(d.theme_default));
    setAllowUserSwitch(
      typeof d.allow_user_theme_switch === "boolean" ? d.allow_user_theme_switch : true,
    );
    setAuthStage(normalizeAuthStageConfig(d.auth_stage));
  }, [query.data]);

  const buildAuthStagePayload = (cfg: AuthStageConfigData): AuthStageConfigData => ({
    enabled: cfg.enabled,
    badge: cfg.badge.trim(),
    headline: cfg.headline.trim(),
    description: cfg.description.trim(),
    preview_host: cfg.preview_host.trim(),
    preview_path: cfg.preview_path.trim(),
    guarantees: cfg.guarantees
      .slice(0, 3)
      .map((item) => ({ title: item.title.trim(), desc: item.desc.trim() })),
  });

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);
    try {
      await staffFetch<SiteAppearanceSettingsData>("/api/v1/staff/settings/appearance", {
        method: "PUT",
        body: JSON.stringify({
          theme_default: themeDefault,
          allow_user_theme_switch: allowUserSwitch,
          auth_stage: buildAuthStagePayload(authStage),
        }),
      });
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "overview"] });
      toast.show({
        tone: "ok",
        title: "站点外观设置已保存",
        message: "官网、认证页与用户控制台将按最新策略呈现默认外观与认证页展示区。",
      });
      setFeedback({ tone: "ok", text: "站点外观设置已保存，前台页面刷新或同步后立即生效。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存失败，请稍后重试。" });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!canEdit) return;
    setResetting(true);
    setFeedback(null);
    try {
      const next = await staffFetch<SiteAppearanceSettingsData>(
        "/api/v1/staff/settings/appearance/reset",
        { method: "POST" },
      );
      setThemeDefault(normalizeThemePreference(next?.theme_default ?? "system"));
      setAllowUserSwitch(
        typeof next?.allow_user_theme_switch === "boolean" ? next.allow_user_theme_switch : true,
      );
      setAuthStage(normalizeAuthStageConfig(next?.auth_stage));
      setConfirmResetOpen(false);
      await query.refetch();
      void queryClient.invalidateQueries({ queryKey: ["staff", role ?? "anon", "overview"] });
      toast.show({
        tone: "ok",
        title: "已恢复默认站点外观",
        message: "已重置为「跟随系统」「允许用户切换外观」及默认认证页展示区。",
      });
      setFeedback({ tone: "ok", text: "已恢复为默认设置（跟随系统 + 允许用户切换外观 + 默认认证页展示区）。" });
    } catch (err) {
      setConfirmResetOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "恢复默认失败，请稍后重试。" });
    } finally {
      setResetting(false);
    }
  };

  const data = query.data;
  const defaultLabel = THEME_DEFAULT_LABEL[themeDefault];
  const guestPreviewText =
    themeDefault === "system"
      ? "根据访客设备/操作系统的明暗偏好自动呈现浅色或深色。"
      : `统一呈现「${defaultLabel}」外观。`;
  const prefUserPreviewText = allowUserSwitch
    ? "保留用户已保存的个人明暗偏好；若用户手动切换外观，将按最新选择实时生效。"
    : `暂时忽略并隐藏手动切换入口，所有访客统一呈现${themeDefault === "system" ? "跟随系统" : `「${defaultLabel}」`}外观（不会删除用户此前保存的个人偏好，重新允许切换后自动恢复）。`;

  return (
    <SettingsLayout
      title="站点外观"
      subtitle="配置官网、认证页与用户控制台的默认明暗主题策略"
    >
      <div className="space-y-5">
        {!canEdit ? (
          <MetaNote badge="只读模式">当前角色仅可查看，修改或恢复站点外观策略需超级管理员权限。</MetaNote>
        ) : null}
        <RuntimeMetaBanner meta={data?.runtime_meta} />
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {query.isError ? (
          <div className="py-8">
            <EmptyState
              kind={query.error instanceof StaffApiError && query.error.status === 403 ? "forbidden" : "error"}
              title={query.error instanceof StaffApiError && query.error.status === 403 ? "当前角色无权查看站点外观设置" : "加载失败"}
              description={query.error instanceof Error ? query.error.message : "请重试。"}
            />
          </div>
        ) : query.isLoading || !data ? (
          <div role="status" aria-label="正在加载站点外观设置">
            <span className="sr-only">正在加载…</span>
            <SplitSectionSkeleton sections={2} fieldsPerSection={3} gridCols={1} showAsideBadge />
          </div>
        ) : (
          <form onSubmit={handleSave} noValidate className="space-y-6">
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">默认外观与切换权限</h2>
                    <StatusBadge
                      tone={allowUserSwitch ? "ok" : "warn"}
                      label={allowUserSwitch ? "允许用户切换" : "已锁定站点外观"}
                    />
                  </div>
                  <p className="adm-split-desc">
                    控制未设置个人偏好访客的初始外观，以及是否允许用户手动切换明暗模式。
                  </p>
                </div>
                <div className="adm-split-body">
                  <Field
                    label="默认外观"
                    help="仅作为站点默认基线，不会把自动解析的明暗结果写成用户永久偏好。"
                  >
                    {(props) => (
                      <Select
                        {...props}
                        disabled={!canEdit || resetting}
                        value={themeDefault}
                        onChange={(e) => setThemeDefault(normalizeThemePreference(e.target.value))}
                      >
                        <option value="system">跟随系统</option>
                        <option value="light">浅色</option>
                        <option value="dark">深色</option>
                      </Select>
                    )}
                  </Field>

                  <div className="border-t border-[var(--line)] pt-2">
                    <label className="adm-toggle-row cursor-pointer">
                      <div>
                        <div className="text-sm font-medium text-[var(--fg)]">允许用户切换外观</div>
                        <div className="text-xs text-[var(--muted)]">
                          关闭后将隐藏官网与用户控制台顶栏的明暗切换按钮；不会删除用户已保存的偏好。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={!canEdit || resetting}
                        checked={allowUserSwitch}
                        onChange={(e) => setAllowUserSwitch(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                    </label>
                  </div>
                </div>
              </section>

              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">实时当前效果说明</h2>
                  <p className="adm-split-desc">
                    以下说明随上方表单选择实时更新，保存后向全站同步。
                  </p>
                </div>
                <div className="adm-split-body">
                  <dl className="adm-kv-list">
                    <div className="adm-kv-row">
                      <dt className="shrink-0 text-[var(--muted)]">当前默认外观</dt>
                      <dd className="text-right font-semibold text-[var(--fg)]">{defaultLabel}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="shrink-0 text-[var(--muted)]">切换控件状态</dt>
                      <dd>
                        <StatusBadge
                          tone={allowUserSwitch ? "ok" : "warn"}
                          label={allowUserSwitch ? "开放切换" : "已隐藏并锁定"}
                        />
                      </dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="shrink-0 text-[var(--muted)]">无偏好访客</dt>
                      <dd className="text-right text-[var(--fg)]">{guestPreviewText}</dd>
                    </div>
                    <div className="adm-kv-row">
                      <dt className="shrink-0 text-[var(--muted)]">已有偏好用户</dt>
                      <dd className="text-right text-[var(--fg)]">{prefUserPreviewText}</dd>
                    </div>
                  </dl>
                </div>
              </section>

              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="adm-split-title">登录 / 注册页右侧展示区</h2>
                    <StatusBadge
                      tone={authStage.enabled ? "ok" : "neutral"}
                      label={authStage.enabled ? "已启用" : "已隐藏"}
                    />
                  </div>
                  <p className="adm-split-desc">
                    自定义控制台登录、注册与安全校验页右侧产品展示卡的文案与示例短链；所有字段留空时自动回落平台默认简体中文文案与公开短链域名。
                  </p>
                </div>
                <div className="adm-split-body">
                  <label className="adm-toggle-row cursor-pointer border-b border-[var(--line)] pb-3">
                    <div>
                      <div className="text-sm font-medium text-[var(--fg)]">启用右侧展示区</div>
                      <div className="text-xs text-[var(--muted)]">
                        关闭后，登录与注册页将隐藏右侧展示栏并改为单栏居中布局。
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      disabled={!canEdit || resetting}
                      checked={authStage.enabled}
                      onChange={(e) =>
                        setAuthStage((prev) => ({ ...prev, enabled: e.target.checked }))
                      }
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                    />
                  </label>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="顶部徽标" help="留空使用默认页面徽标">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit || resetting || !authStage.enabled}
                          placeholder="例如：多租户内容分发控制台"
                          value={authStage.badge}
                          onChange={(e) =>
                            setAuthStage((prev) => ({ ...prev, badge: e.target.value }))
                          }
                        />
                      )}
                    </Field>
                    <Field label="主标题" help="留空使用默认主标题">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit || resetting || !authStage.enabled}
                          placeholder="例如：品牌短链、文件与文本，一处安全分发"
                          value={authStage.headline}
                          onChange={(e) =>
                            setAuthStage((prev) => ({ ...prev, headline: e.target.value }))
                          }
                        />
                      )}
                    </Field>
                  </div>

                  <Field label="副描述" help="留空使用默认副描述">
                    {(props) => (
                      <TextInput
                        {...props}
                        disabled={!canEdit || resetting || !authStage.enabled}
                        placeholder="例如：登录控制台即可管理自定义域名、访问分析与安全访问策略。"
                        value={authStage.description}
                        onChange={(e) =>
                          setAuthStage((prev) => ({ ...prev, description: e.target.value }))
                        }
                      />
                    )}
                  </Field>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="示例短链域名" help="留空自动使用平台短链域名（如 s.example.com）">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit || resetting || !authStage.enabled}
                          placeholder="例如：s.example.com"
                          value={authStage.preview_host}
                          onChange={(e) =>
                            setAuthStage((prev) => ({ ...prev, preview_host: e.target.value }))
                          }
                        />
                      )}
                    </Field>
                    <Field label="示例短链路径" help="留空使用默认路径">
                      {(props) => (
                        <TextInput
                          {...props}
                          disabled={!canEdit || resetting || !authStage.enabled}
                          placeholder="例如：/launch-2026"
                          value={authStage.preview_path}
                          onChange={(e) =>
                            setAuthStage((prev) => ({ ...prev, preview_path: e.target.value }))
                          }
                        />
                      )}
                    </Field>
                  </div>

                  <div className="space-y-3 border-t border-[var(--line)] pt-3">
                    <div className="text-xs font-medium text-[var(--muted)]">
                      保障卖点（最多 3 条，留空条目或字段自动回落默认文案）
                    </div>
                    {authStage.guarantees.map((item, idx) => (
                      <div key={idx} className="grid gap-3 sm:grid-cols-2">
                        <Field label={`卖点 ${idx + 1} 标题`}>
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit || resetting || !authStage.enabled}
                              placeholder={
                                idx === 0
                                  ? "TLS 1.3 自动签发与续期"
                                  : idx === 1
                                    ? "阅后即焚防预抓误毁"
                                    : "多租户隔离与完整审计"
                              }
                              value={item.title}
                              onChange={(e) =>
                                setAuthStage((prev) => {
                                  const next = prev.guarantees.map((g, i) =>
                                    i === idx ? { ...g, title: e.target.value } : g,
                                  );
                                  return { ...prev, guarantees: next };
                                })
                              }
                            />
                          )}
                        </Field>
                        <Field label={`卖点 ${idx + 1} 描述`}>
                          {(props) => (
                            <TextInput
                              {...props}
                              disabled={!canEdit || resetting || !authStage.enabled}
                              placeholder="留空使用默认说明"
                              value={item.desc}
                              onChange={(e) =>
                                setAuthStage((prev) => {
                                  const next = prev.guarantees.map((g, i) =>
                                    i === idx ? { ...g, desc: e.target.value } : g,
                                  );
                                  return { ...prev, guarantees: next };
                                })
                              }
                            />
                          )}
                        </Field>
                      </div>
                    ))}
                  </div>
                </div>
              </section>

              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">作用范围说明</h2>
                  <p className="adm-split-desc">
                    明暗外观策略按安全域隔离，避免干扰内容创作者与运营人员的工作界面。
                  </p>
                </div>
                <div className="adm-split-body">
                  <Alert tone="info" title="影响范围与隔离边界">
                    <ul className="m-0 list-disc space-y-1 pl-4 text-xs leading-relaxed">
                      <li><strong>共用生效范围</strong>：官网、登录 / 注册 / 找回密码认证页与用户控制台共用此外观策略与用户偏好。</li>
                      <li><strong>运营后台独立</strong>：平台运营后台使用独立的本地外观偏好，不受站点默认或锁定影响，也不会写入共享站点 Cookie。</li>
                      <li><strong>访客内容页面不受影响</strong>：用户自定义的 Bio 个人主页与访客文件下载页保持各自的独立视觉主题。</li>
                    </ul>
                  </Alert>
                </div>
              </section>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
              <span className="lk-tabular text-xs text-[var(--muted)]">
                {typeof data.version === "number" ? `版本 v${data.version} · ` : ""}
                {formatUpdatedAt(data.updated_at)}
              </span>
              {canEdit ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    type="button"
                    variant="secondary"
                    pending={resetting}
                    disabled={saving}
                    loadingLabel="恢复中…"
                    onClick={() => setConfirmResetOpen(true)}
                  >
                    恢复默认
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    pending={saving}
                    disabled={resetting}
                    loadingLabel="保存中…"
                  >
                    保存站点外观
                  </Button>
                </div>
              ) : null}
            </div>
          </form>
        )}
      </div>

      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={(open) => {
          if (!open && !resetting) setConfirmResetOpen(false);
        }}
        title="确认恢复默认站点外观"
        description="此操作将把全站默认外观、用户切换开关以及登录/注册页右侧展示区文案一并重置为系统默认值，并立即同步到前台。"
        reversible={true}
        confirmLabel="确认恢复默认"
        tone="danger"
        pending={resetting}
        onConfirm={() => void handleReset()}
      />
    </SettingsLayout>
  );
}
