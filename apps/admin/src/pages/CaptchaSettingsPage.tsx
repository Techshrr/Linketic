import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  AsideHeadingSkeleton,
  Button,
  CaptchaWidget,
  CopyField,
  EmptyState,
  Field,
  PasswordInput,
  PasswordStrengthMeter,
  Select,
  Skeleton,
  SplitSectionSkeleton,
  StatusBadge,
  TextInput,
  toast,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { MetaNote } from "../components/MetaNote";
import { SettingsLayout } from "../components/SettingsNav";
import { extractHostname } from "../lib/auditLabels";
import { getRuntimeConfig } from "../lib/runtimeConfig";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, ensureStaffCsrf, staffFetch } from "../lib/staffClient";

type CaptchaProvider =
  | "builtin"
  | "turnstile"
  | "recaptcha"
  | "hcaptcha"
  | "geetest"
  | "none";

interface ProviderAdminView {
  site_key?: string;
  captcha_id?: string;
  recaptcha_mode?: "v2" | "v3";
  min_score?: number;
  has_secret: boolean;
}

interface CaptchaAdminSettings {
  active_provider: CaptchaProvider;
  enable_login: boolean;
  enable_register: boolean;
  enable_forgot_password: boolean;
  enable_staff_login: boolean;
  providers: Record<string, ProviderAdminView>;
  version: number;
  updated_at: string;
}

interface ProviderDraft {
  site_key: string;
  captcha_id: string;
  recaptcha_mode: "v2" | "v3";
  min_score: string;
  secret: string;
  clear_secret: boolean;
  has_secret: boolean;
}

const PROVIDER_OPTIONS: Array<{
  value: CaptchaProvider;
  title: string;
  desc: string;
}> = [
  {
    value: "builtin",
    title: "系统内置图形验证码",
    desc: "本地生成一次性 4 位 SVG 字符挑战，零外部依赖，默认推荐。",
  },
  {
    value: "turnstile",
    title: "Cloudflare Turnstile",
    desc: "低干扰现代验证，需配置 Site Key 与 Secret Key。",
  },
  {
    value: "recaptcha",
    title: "Google reCAPTCHA",
    desc: "支持 v2 交互勾选与 v3 无感评分模式，需配置站点与服务端密钥。",
  },
  {
    value: "hcaptcha",
    title: "hCaptcha",
    desc: "隐私友好型第三方验证，需配置 Site Key 与 Secret Key。",
  },
  {
    value: "geetest",
    title: "极验 GeeTest v4",
    desc: "适合国内访问环境的行为验证，需配置 Captcha ID 与 Captcha Key。",
  },
  {
    value: "none",
    title: "暂不启用",
    desc: "关闭后登录与注册页将完全隐藏校验区域（不展示加载占位），仅建议排查故障或内网隔离环境使用。",
  },
];

const THIRD_PARTY_KEYS = ["turnstile", "recaptcha", "hcaptcha", "geetest"] as const;

function buildEmptyDrafts(): Record<(typeof THIRD_PARTY_KEYS)[number], ProviderDraft> {
  return {
    turnstile: { site_key: "", captcha_id: "", recaptcha_mode: "v2", min_score: "0.5", secret: "", clear_secret: false, has_secret: false },
    recaptcha: { site_key: "", captcha_id: "", recaptcha_mode: "v2", min_score: "0.5", secret: "", clear_secret: false, has_secret: false },
    hcaptcha: { site_key: "", captcha_id: "", recaptcha_mode: "v2", min_score: "0.5", secret: "", clear_secret: false, has_secret: false },
    geetest: { site_key: "", captcha_id: "", recaptcha_mode: "v2", min_score: "0.5", secret: "", clear_secret: false, has_secret: false },
  };
}

function hydrateDrafts(settings: CaptchaAdminSettings) {
  const next = buildEmptyDrafts();
  for (const key of THIRD_PARTY_KEYS) {
    const view = settings.providers?.[key];
    if (!view) continue;
    next[key] = {
      site_key: view.site_key ?? "",
      captcha_id: view.captcha_id ?? "",
      recaptcha_mode: view.recaptcha_mode === "v3" ? "v3" : "v2",
      min_score: typeof view.min_score === "number" && view.min_score > 0 ? String(view.min_score) : "0.5",
      secret: "",
      clear_secret: false,
      has_secret: Boolean(view.has_secret),
    };
  }
  return next;
}

function formatUpdatedAt(iso: string | undefined): string {
  if (!iso) return "—";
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

export function CaptchaSettingsPage() {
  const { staff, role } = useStaffAuth();
  const canEdit = role === "super_admin";
  const [activeProvider, setActiveProvider] = useState<CaptchaProvider>("builtin");
  const [enableLogin, setEnableLogin] = useState(true);
  const [enableRegister, setEnableRegister] = useState(true);
  const [enableForgot, setEnableForgot] = useState(true);
  const [enableStaffLogin, setEnableStaffLogin] = useState(true);
  const [drafts, setDrafts] = useState(buildEmptyDrafts);
  const [version, setVersion] = useState(1);
  const [updatedAt, setUpdatedAt] = useState("");
  const [saving, setSaving] = useState(false);
  const [copiedAllHosts, setCopiedAllHosts] = useState(false);
  const [testRefreshKey, setTestRefreshKey] = useState(0);
  const [testReady, setTestReady] = useState(false);
  const [testProvider, setTestProvider] = useState<string>("");
  const [testEnabled, setTestEnabled] = useState(true);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const getCaptchaHeaders = useCallback(async (): Promise<Record<string, string>> => {
    try {
      const token = await ensureStaffCsrf();
      return token ? { "X-CSRF-Token": token } : {};
    } catch {
      return {};
    }
  }, []);

  const settingsQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "captcha-settings"],
    queryFn: () => staffFetch<CaptchaAdminSettings>("/api/v1/staff/captcha"),
    enabled: Boolean(staff),
  });

  const originsQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "settings-general-origins"],
    queryFn: () =>
      staffFetch<{
        runtime_origins?: {
          web_origin?: string;
          app_origin?: string;
          staff_origin?: string;
        };
      }>("/api/v1/staff/settings/general"),
    enabled: Boolean(staff) && (role === "super_admin" || role === "security"),
    staleTime: 60_000,
    retry: false,
  });

  const turnstileHostItems = useMemo(() => {
    const rt = getRuntimeConfig();
    const apiOrigins = originsQuery.data?.runtime_origins;
    const browserOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const candidates: Array<{ label: string; origin: string }> = [
      { label: "客户控制台", origin: apiOrigins?.app_origin || rt.appOrigin || "" },
      { label: "平台运营后台", origin: apiOrigins?.staff_origin || rt.staffOrigin || browserOrigin },
      { label: "官网站点", origin: apiOrigins?.web_origin || rt.webOrigin || "" },
    ];
    const seen = new Set<string>();
    const list: Array<{ label: string; hostname: string }> = [];
    for (const item of candidates) {
      const host = extractHostname(item.origin);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      list.push({ label: item.label, hostname: host });
    }
    return list;
  }, [originsQuery.data]);

  const handleCopyAllTurnstileHosts = () => {
    if (turnstileHostItems.length === 0) return;
    const text = turnstileHostItems.map((h) => h.hostname).join("\n");
    void writeClipboard(text).then((ok) => {
      if (!ok) {
        toast.warn("复制失败，请手动选中复制域名列表。");
        return;
      }
      setCopiedAllHosts(true);
      window.setTimeout(() => setCopiedAllHosts(false), 1800);
    });
  };

  useEffect(() => {
    const data = settingsQuery.data;
    if (!data) return;
    setActiveProvider(data.active_provider);
    setEnableLogin(Boolean(data.enable_login));
    setEnableRegister(Boolean(data.enable_register));
    setEnableForgot(Boolean(data.enable_forgot_password));
    setEnableStaffLogin(Boolean(data.enable_staff_login));
    setDrafts(hydrateDrafts(data));
    setVersion(data.version);
    setUpdatedAt(data.updated_at);
  }, [settingsQuery.data]);

  const updateDraft = (key: (typeof THIRD_PARTY_KEYS)[number], patch: Partial<ProviderDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [key]: { ...prev[key], ...patch },
    }));
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit) return;
    setSaving(true);
    setFeedback(null);

    const providersPayload: Record<string, Record<string, unknown>> = {};
    for (const key of THIRD_PARTY_KEYS) {
      const d = drafts[key];
      const entry: Record<string, unknown> = {};
      if (key === "geetest") {
        entry.captcha_id = d.captcha_id.trim();
      } else {
        entry.site_key = d.site_key.trim();
      }
      if (key === "recaptcha") {
        entry.recaptcha_mode = d.recaptcha_mode;
        if (d.recaptcha_mode === "v3") {
          const scoreRaw = d.min_score.trim();
          const scoreNum = Number(scoreRaw);
          if (!scoreRaw || !Number.isFinite(scoreNum) || scoreNum <= 0 || scoreNum > 1) {
            setSaving(false);
            setFeedback({
              tone: "danger",
              text: "reCAPTCHA v3 最低放行分值必须大于 0 且不超过 1.0（推荐 0.5）。",
            });
            return;
          }
          entry.min_score = scoreNum;
        }
      }
      if (d.clear_secret) {
        entry.clear_secret = true;
      } else if (d.secret.trim()) {
        entry.secret = d.secret.trim();
      }
      providersPayload[key] = entry;
    }

    try {
      const saved = await staffFetch<CaptchaAdminSettings>("/api/v1/staff/captcha", {
        method: "PUT",
        body: JSON.stringify({
          active_provider: activeProvider,
          enable_login: enableLogin,
          enable_register: enableRegister,
          enable_forgot_password: enableForgot,
          enable_staff_login: enableStaffLogin,
          providers: providersPayload,
          expected_version: version,
        }),
      });
      setActiveProvider(saved.active_provider);
      setEnableLogin(Boolean(saved.enable_login));
      setEnableRegister(Boolean(saved.enable_register));
      setEnableForgot(Boolean(saved.enable_forgot_password));
      setEnableStaffLogin(Boolean(saved.enable_staff_login));
      setDrafts(hydrateDrafts(saved));
      setVersion(saved.version);
      setUpdatedAt(saved.updated_at);
      setTestReady(false);
      setTestRefreshKey((k) => k + 1);
      setFeedback({
        tone: saved.active_provider === "none" ? "warn" : "ok",
        text:
          saved.active_provider === "none"
            ? `已保存（版本 v${saved.version}）：安全校验已关闭，登录与注册页将完全隐藏校验区域（不展示加载占位）。`
            : `安全校验设置已保存（版本 v${saved.version}），立即生效。`,
      });
    } catch (err) {
      if (err instanceof StaffApiError && err.status === 409) {
        setFeedback({ tone: "warn", text: "配置已被他人更新，请先点击「重新加载」获取最新内容后再保存。" });
      } else {
        setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "保存安全校验配置失败，请稍后重试。" });
      }
    } finally {
      setSaving(false);
    }
  };

  const selectedThirdParty =
    activeProvider === "turnstile" ||
    activeProvider === "recaptcha" ||
    activeProvider === "hcaptcha" ||
    activeProvider === "geetest"
      ? activeProvider
      : null;

  const sceneRows = [
    { id: "cap-scene-login", label: "客户登录", desc: "控制台邮箱密码登录", checked: enableLogin, onChange: setEnableLogin },
    { id: "cap-scene-register", label: "客户注册", desc: "新账号自助注册", checked: enableRegister, onChange: setEnableRegister },
    { id: "cap-scene-forgot", label: "找回密码", desc: "发送密码重置邮件", checked: enableForgot, onChange: setEnableForgot },
    { id: "cap-scene-staff", label: "后台员工登录", desc: "平台运营后台账号密码登录", checked: enableStaffLogin, onChange: setEnableStaffLogin },
  ];

  const activeProviderMeta = PROVIDER_OPTIONS.find((p) => p.value === activeProvider);
  const enabledSceneCount =
    activeProvider === "none" ? 0 : sceneRows.filter((s) => s.checked).length;

  return (
    <SettingsLayout
      title="安全校验"
      subtitle="配置验证码服务商与启用场景"
    >
      <div className="space-y-5">
        {!canEdit ? (
          <MetaNote badge="只读模式">当前角色仅可查看，修改人机验证配置需超级管理员权限。</MetaNote>
        ) : null}
        <div className="adm-toolbar flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
            <StatusBadge
              tone={activeProvider === "none" ? "warn" : "ok"}
              label={activeProvider === "none" ? "未启用验证" : `当前：${activeProviderMeta?.title ?? activeProvider}`}
            />
            <span className="lk-tabular">版本 v{version}</span>
            {updatedAt ? <span className="lk-tabular">更新于 {formatUpdatedAt(updatedAt)}</span> : null}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setFeedback(null);
              void settingsQuery.refetch();
            }}
          >
            重新加载
          </Button>
        </div>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {!settingsQuery.isLoading && !settingsQuery.isError && activeProvider === "none" ? (
          <Alert tone="warn">
            当前处于未启用状态：关闭后登录与注册页将完全隐藏校验区域（不展示加载占位），请仅在故障排查或内网隔离环境中使用。
          </Alert>
        ) : null}

        {settingsQuery.isError ? (
          <div className="py-8">
            <EmptyState
              kind={settingsQuery.error instanceof StaffApiError && settingsQuery.error.status === 403 ? "forbidden" : "error"}
              title={settingsQuery.error instanceof StaffApiError && settingsQuery.error.status === 403 ? "当前员工角色无权配置安全验证" : "加载验证配置失败"}
              description={settingsQuery.error instanceof Error ? settingsQuery.error.message : "请稍后重试。"}
            />
          </div>
        ) : settingsQuery.isLoading ? (
          <div className="space-y-5" role="status" aria-label="正在加载验证配置">
            <span className="sr-only">正在加载…</span>
            <div className="adm-split-stack">
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <AsideHeadingSkeleton lines={2} />
                </div>
                <div className="adm-split-body">
                  <div className="lk-ps-provider-grid" aria-hidden="true">
                    {[0, 1, 2, 3, 4, 5].map((idx) => (
                      <div key={idx} className="lk-ps-provider-card" data-active={idx === 0 ? "true" : undefined}>
                        <Skeleton width={16} height={16} circle />
                        <div className="lk-skeleton-stack" style={{ gap: 6 }}>
                          <Skeleton width={idx % 2 === 0 ? 116 : 98} height={14} radius={4} />
                          <Skeleton width="92%" height={11} radius={4} />
                          <Skeleton width="66%" height={11} radius={4} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            </div>
            <div className="border-t border-[var(--line)] pt-2">
              <SplitSectionSkeleton sections={1} fieldsPerSection={2} gridCols={2} />
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            <form onSubmit={handleSave} noValidate>
              <div className="adm-split-stack">
                {/* 1. 6 选 1 验证引擎 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">验证引擎</h2>
                    <p className="adm-split-desc">
                      全站同一时间启用一套验证引擎。切换第三方引擎前请确认对应公开键与服务端密钥已填写完整。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <fieldset className="m-0 border-0 p-0">
                      <legend className="sr-only">验证引擎</legend>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {PROVIDER_OPTIONS.map((opt) => {
                          const selected = activeProvider === opt.value;
                          return (
                            <label
                              key={opt.value}
                              className="adm-provider-option"
                              data-selected={selected ? "true" : undefined}
                            >
                              <input
                                type="radio"
                                name="active_provider"
                                value={opt.value}
                                disabled={!canEdit}
                                checked={selected}
                                onChange={() => setActiveProvider(opt.value)}
                                className="mt-1 h-4 w-4 shrink-0 accent-[var(--brand)]"
                              />
                              <span className="min-w-0 space-y-0.5">
                                <span className="block text-sm font-medium text-[var(--fg)]">{opt.title}</span>
                                <span className="block text-xs leading-relaxed text-[var(--muted)]">{opt.desc}</span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  </div>
                </section>

                {/* 2. 第三方服务商参数配置 */}
                {selectedThirdParty ? (
                  <section className="adm-split-section">
                    <div className="adm-split-aside">
                      <h2 className="adm-split-title">
                        {PROVIDER_OPTIONS.find((p) => p.value === selectedThirdParty)?.title} 参数配置
                      </h2>
                      <p className="adm-split-desc">
                        服务端密钥经加密存储且绝不回传明文；保存后仅显示配置状态。
                      </p>
                    </div>
                    <div className="adm-split-body">
                      {selectedThirdParty === "geetest" ? (
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="Captcha ID（公开参数）" required>
                            {(props) => (
                              <TextInput
                                {...props}
                                disabled={!canEdit}
                                value={drafts.geetest.captcha_id}
                                onChange={(e) => updateDraft("geetest", { captcha_id: e.target.value })}
                                placeholder="填写极验 v4 Captcha ID"
                              />
                            )}
                          </Field>
                          <Field
                            label="Captcha Key（服务端密钥）"
                            help={drafts.geetest.has_secret ? "已配置密钥，留空保留原值。" : "首次启用必须填写。"}
                          >
                            {(props) => (
                              <PasswordInput
                                {...props}
                                autoComplete="new-password"
                                value={drafts.geetest.secret}
                                disabled={!canEdit || drafts.geetest.clear_secret}
                                onChange={(e) => updateDraft("geetest", { secret: e.target.value })}
                                placeholder={drafts.geetest.has_secret ? "已配置，留空保留原值" : "输入 Captcha Key"}
                              />
                            )}
                          </Field>
                        </div>
                      ) : (
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="Site Key（公开站点键）" required>
                            {(props) => (
                              <TextInput
                                {...props}
                                disabled={!canEdit}
                                value={drafts[selectedThirdParty].site_key}
                                onChange={(e) => updateDraft(selectedThirdParty, { site_key: e.target.value })}
                                placeholder="填写服务商提供的 Site Key"
                              />
                            )}
                          </Field>
                          <Field
                            label="Secret Key（服务端密钥）"
                            help={drafts[selectedThirdParty].has_secret ? "已配置密钥，留空保留原值。" : "首次启用必须填写。"}
                          >
                            {(props) => (
                              <PasswordInput
                                {...props}
                                autoComplete="new-password"
                                value={drafts[selectedThirdParty].secret}
                                disabled={!canEdit || drafts[selectedThirdParty].clear_secret}
                                onChange={(e) => updateDraft(selectedThirdParty, { secret: e.target.value })}
                                placeholder={drafts[selectedThirdParty].has_secret ? "已配置，留空保留原值" : "输入 Secret Key"}
                              />
                            )}
                          </Field>
                        </div>
                      )}

                      {selectedThirdParty === "recaptcha" ? (
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="reCAPTCHA 模式">
                            {(props) => (
                              <Select
                                {...props}
                                disabled={!canEdit}
                                value={drafts.recaptcha.recaptcha_mode}
                                onChange={(e) => updateDraft("recaptcha", { recaptcha_mode: e.target.value === "v3" ? "v3" : "v2" })}
                              >
                                <option value="v2">v2 交互勾选模式</option>
                                <option value="v3">v3 无感风险评分模式</option>
                              </Select>
                            )}
                          </Field>
                          {drafts.recaptcha.recaptcha_mode === "v3" ? (
                            <Field label="最低放行分值（0.1–1.0）" help="推荐 0.5">
                              {(props) => (
                                <TextInput
                                  {...props}
                                  disabled={!canEdit}
                                  type="number"
                                  step="0.1"
                                  min="0.1"
                                  max="1"
                                  value={drafts.recaptcha.min_score}
                                  onChange={(e) => updateDraft("recaptcha", { min_score: e.target.value })}
                                />
                              )}
                            </Field>
                          ) : null}
                        </div>
                      ) : null}

                      {selectedThirdParty === "turnstile" ? (
                        <div className="space-y-3 border-t border-[var(--line)] pt-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold text-[var(--fg)]">
                              Cloudflare Turnstile 主机名白名单
                            </h3>
                            {turnstileHostItems.length > 1 ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={handleCopyAllTurnstileHosts}
                              >
                                {copiedAllHosts ? "已复制全部主机名" : "复制全部主机名"}
                              </Button>
                            ) : null}
                          </div>
                          <p className="text-xs leading-relaxed text-[var(--warn)]">
                            仅填写根域名不会自动放行独立子域，请将以下全部主机名加入 Cloudflare Turnstile「主机名管理」白名单。
                          </p>
                          {turnstileHostItems.length > 0 ? (
                            <div className="grid gap-2.5 sm:grid-cols-1">
                              {turnstileHostItems.map((item) => (
                                <CopyField
                                  key={item.hostname}
                                  label={item.label}
                                  value={item.hostname}
                                  className="w-full"
                                />
                              ))}
                            </div>
                          ) : (
                            <p className="text-xs text-[var(--muted)]">
                              请将控制台、运营后台与官网所使用的全部子域名（如 app.example.com、admin.example.com、www.example.com）加入白名单。
                            </p>
                          )}
                        </div>
                      ) : null}

                      {canEdit && drafts[selectedThirdParty].has_secret ? (
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                          <input
                            type="checkbox"
                            checked={drafts[selectedThirdParty].clear_secret}
                            onChange={(e) =>
                              updateDraft(selectedThirdParty, {
                                clear_secret: e.target.checked,
                                ...(e.target.checked ? { secret: "" } : {}),
                              })
                            }
                            className="h-3.5 w-3.5 accent-[var(--danger)]"
                          />
                          <span>清空已保存密钥（同时需切换至其他引擎或重新填写密钥）</span>
                        </label>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {/* 3. 启用场景 */}
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="adm-split-title">启用场景</h2>
                      <StatusBadge
                        tone={enabledSceneCount > 0 ? "ok" : "neutral"}
                        label={`${enabledSceneCount} / 4 已启用`}
                        dot={false}
                      />
                    </div>
                    <p className="adm-split-desc">
                      按场景分别开关安全校验；当引擎设为「暂不启用」时以下开关不生效。
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <div className="divide-y divide-[var(--line)]">
                      {sceneRows.map((item) => (
                        <label key={item.id} htmlFor={item.id} className="adm-toggle-row cursor-pointer">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-[var(--fg)]">{item.label}</div>
                            <div className="text-xs text-[var(--muted)]">{item.desc}</div>
                          </div>
                          <input
                            id={item.id}
                            type="checkbox"
                            disabled={!canEdit}
                            checked={item.checked}
                            onChange={(e) => item.onChange(e.target.checked)}
                            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                </section>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-5">
                <span className="text-xs text-[var(--muted)]">
                  {canEdit ? "保存变更将自动记录至平台安全审计流水。" : "仅超级管理员可修改人机验证配置。"}
                </span>
                {canEdit ? (
                  <Button type="submit" variant="primary" pending={saving} loadingLabel="保存中…">
                    保存配置
                  </Button>
                ) : null}
              </div>
            </form>

            {/* 4. 测试验证（基于当前已保存生效的服务端配置） */}
            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">测试验证</h2>
                    <p className="adm-split-desc">
                      使用当前已保存生效的验证码配置进行实时测试，避免新配置错误导致管理员无法登录。切换引擎或修改密钥后请先点击「保存配置」。
                    </p>
                  </div>
                  <div className="adm-split-body max-w-md">
                    {settingsQuery.data?.active_provider === "none" ? (
                      <p className="text-xs text-[var(--muted)]">
                        当前已保存的验证引擎为「暂不启用」，无需测试。
                      </p>
                    ) : (
                      <>
                        {activeProvider !== settingsQuery.data?.active_provider ? (
                          <Alert tone="warn">
                            当前表单已切换至其他验证引擎但尚未保存，下方测试仍使用已保存的服务端配置。
                          </Alert>
                        ) : null}
                        <CaptchaWidget
                          scene="staff_login"
                          configEndpoint="/staff/auth/captcha/config"
                          challengeEndpoint="/staff/auth/captcha/challenge"
                          getHeaders={getCaptchaHeaders}
                          refreshKey={testRefreshKey}
                          onConfigLoaded={(cfg) => {
                            setTestProvider(cfg.provider);
                            setTestEnabled(cfg.enabled);
                            setTestReady(false);
                          }}
                          onChange={(_sub, ready) => {
                            setTestReady(ready);
                          }}
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <StatusBadge
                            tone={testEnabled && testProvider !== "none" && testReady ? "ok" : "neutral"}
                            label={
                              testProvider === "none"
                                ? "当前未启用"
                                : !testEnabled
                                  ? "当前场景未启用校验（已跳过）"
                                  : testReady
                                    ? "已生成有效校验凭据"
                                    : "等待完成验证"
                            }
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setTestReady(false);
                              setTestRefreshKey((k) => k + 1);
                            }}
                          >
                            重新加载测试挑战
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </section>
              </div>
            </div>

            {/* 5. 当前配置摘要 */}
            <div className="adm-section-divider">
              <div className="adm-split-stack">
                <section className="adm-split-section">
                  <div className="adm-split-aside">
                    <h2 className="adm-split-title">当前配置摘要</h2>
                    <p className="adm-split-desc">
                      {activeProvider === "none"
                        ? "关闭后登录与注册页将完全隐藏校验区域（不展示加载占位）。"
                        : activeProvider === "geetest"
                          ? "已启用极验（GeeTest v4）行为式人机验证，需确保 Captcha ID 与 Captcha Key 有效且域名在白名单内。"
                          : activeProvider === "turnstile"
                            ? "已启用 Cloudflare Turnstile 无感验证，需确保 Site Key 与 Secret Key 对应当前域名。"
                            : activeProvider === "hcaptcha"
                              ? "已启用 hCaptcha 人机验证，需确保 Site Key 与 Secret Key 有效。"
                              : activeProvider === "recaptcha"
                                ? "已启用 Google reCAPTCHA 人机验证，需确保 Site Key 与 Secret Key 有效且域名已授权。"
                                : "内置图形验证码本地生成且一次有效，不依赖第三方网络服务。"}
                    </p>
                  </div>
                  <div className="adm-split-body">
                    <dl className="adm-kv-list">
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">当前引擎</dt>
                        <dd className="font-medium text-[var(--fg)]">{activeProviderMeta?.title ?? activeProvider}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">已启用场景</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">{enabledSceneCount} / 4</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">配置版本</dt>
                        <dd className="lk-tabular font-medium text-[var(--fg)]">v{version}</dd>
                      </div>
                      <div className="adm-kv-row">
                        <dt className="text-[var(--muted)]">最近更新</dt>
                        <dd className="lk-tabular text-[var(--fg)]">{formatUpdatedAt(updatedAt)}</dd>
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
