import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  Button,
  ChevronDown,
  ChevronUp,
  ConfirmDialog,
  EmptyState,
  Field,
  Icon,
  Skeleton,
  StatusBadge,
  TextInput,
  useFeedback,
  type IconName,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

interface FlagRowRaw {
  id: string;
  key?: string;
  label?: string;
  state?: string;
  enabled?: boolean;
  updated_at?: string;
  facts?: Record<string, string>;
}

interface NormalizedFlag {
  id: string;
  key: string;
  enabled: boolean;
  reason: string;
  version: number;
  updatedAt: string;
}

interface PresetFlagMeta {
  key: string;
  title: string;
  description: string;
  group: "commerce" | "product" | "marketing";
  impactHint?: string;
}

const FLAG_GROUPS: Array<{
  id: "commerce" | "product" | "marketing" | "custom";
  title: string;
  subtitle: string;
  icon: IconName;
  chipTone: "blue" | "green" | "purple" | "amber";
}> = [
  {
    id: "commerce",
    title: "账号与商业",
    subtitle: "控制用户注册、余额充值/自动抵扣及逾期账单自动化策略",
    icon: "billing",
    chipTone: "blue",
  },
  {
    id: "product",
    title: "核心产品能力",
    subtitle: "控制面向客户工作空间开放的核心分发与开发者功能",
    icon: "layers",
    chipTone: "green",
  },
  {
    id: "marketing",
    title: "营销活动",
    subtitle: "控制官网节日营销活动页、折扣展示与推广入口",
    icon: "sparkles",
    chipTone: "purple",
  },
  {
    id: "custom",
    title: "高级自定义开关",
    subtitle: "管理员手动创建的扩展开关或灰度控制键",
    icon: "settings",
    chipTone: "amber",
  },
];

const PRESET_FLAGS: PresetFlagMeta[] = [
  {
    key: "public_registration",
    title: "开放公众注册",
    description: "允许新访客通过官网与注册页自助创建账号；关闭后仅保留现有用户登录与后台开通。",
    group: "commerce",
    impactHint: "影响官网 /register 注册入口与后端注册接口",
  },
  {
    key: "credit_topup_enabled",
    title: "账号余额充值",
    description: "允许客户在控制台「账单与余额」页面发起预存款充值订单（CNY / USD）。",
    group: "commerce",
    impactHint: "关闭后不影响已有余额抵扣，仅隐藏/拦截新充值",
  },
  {
    key: "credit_auto_apply",
    title: "账单自动抵扣余额",
    description: "系统生成新套餐或续费账单时，自动使用同币种可用余额抵扣应付金额。",
    group: "commerce",
    impactHint: "关闭后客户需在账单详情页手动勾选余额抵扣",
  },
  {
    key: "invoice_auto_cancel_overdue",
    title: "逾期账单自动作废",
    description: "按「套餐与定价」中配置的逾期天数，后台任务自动作废长期未付账单并释放已抵扣余额。",
    group: "commerce",
    impactHint: "关闭后逾期账单需由财务/超管人工处理",
  },
  {
    key: "custom_domains_enabled",
    title: "自定义域名绑定",
    description: "允许客户工作空间绑定自有短链域、文件下载域与个人主页域名并签发 HTTPS 证书。",
    group: "product",
    impactHint: "关闭后阻止新增绑定，已生效的存量域名继续保留分发",
  },
  {
    key: "file_sharing_enabled",
    title: "文件上传与分享",
    description: "允许在工作空间中上传文件并生成安全分享链接；关闭后仅允许短链与文本分享。",
    group: "product",
    impactHint: "影响控制台上传入口及文件创建接口",
  },
  {
    key: "bio_pages_enabled",
    title: "个人与品牌主页",
    description: "允许用户创建、编辑并公开发布 Bio 聚合主页。",
    group: "product",
    impactHint: "关闭后暂缓新发布，已发布存量主页不受影响",
  },
  {
    key: "api_keys_enabled",
    title: "开放 API 密钥",
    description: "允许客户工作空间签发 API 密钥并调用开放接口。",
    group: "product",
    impactHint: "关闭后暂停新密钥签发与管理入口",
  },
  {
    key: "promo_campaigns_enabled",
    title: "节日营销活动总开关",
    description: "启用后官网 /promo/* 节日活动页、页眉活动入口与活动折扣角标正常生效。",
    group: "marketing",
    impactHint: "紧急下线全部促销页面时可一键关闭此开关",
  },
];

const PRESET_FLAG_MAP = new Map<string, PresetFlagMeta>(
  PRESET_FLAGS.map((item) => [item.key, item]),
);

function normalizeFlag(raw: FlagRowRaw): NormalizedFlag {
  const key = (raw.facts?.key ?? raw.key ?? raw.label ?? raw.id).trim();
  const stateStr = (raw.state ?? "").toLowerCase();
  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : stateStr === "enabled" || stateStr === "true" || stateStr === "on" || stateStr === "active";
  const versionRaw = Number(raw.facts?.version ?? 1);
  return {
    id: raw.id,
    key,
    enabled,
    reason: (raw.facts?.reason ?? "").trim(),
    version: Number.isFinite(versionRaw) && versionRaw > 0 ? versionRaw : 1,
    updatedAt: raw.updated_at ?? "",
  };
}

function formatTime(iso: string): string {
  if (!iso) return "尚未变更";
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

export function FlagsPage() {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const canToggle = isSuperAdmin || role === "ops";

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [toggleTarget, setToggleTarget] = useState<{
    flag?: NormalizedFlag;
    meta: PresetFlagMeta | null;
    targetEnabled: boolean;
  } | null>(null);
  const [toggleReasonDraft, setToggleReasonDraft] = useState("");
  const [showCreatePanel, setShowCreatePanel] = useState(false);
  const [newFlagKey, setNewFlagKey] = useState("");
  const [newFlagEnabled, setNewFlagEnabled] = useState(false);
  const [newFlagReason, setNewFlagReason] = useState("");
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<NormalizedFlag | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "flags"],
    queryFn: async () => {
      const res = await staffFetch<{ items: FlagRowRaw[] }>("/api/v1/staff/flags?limit=100");
      return (res.items ?? []).map(normalizeFlag);
    },
    enabled: Boolean(staff),
  });

  const flags = listQuery.data ?? [];

  const flagsByKey = useMemo(() => {
    const map = new Map<string, NormalizedFlag>();
    for (const f of flags) {
      map.set(f.key, f);
    }
    return map;
  }, [flags]);

  const customFlags = useMemo(
    () => flags.filter((f) => !PRESET_FLAG_MAP.has(f.key)),
    [flags],
  );

  const enabledCount = flags.filter((f) => f.enabled).length;

  const handleToggleFlag = async (
    flag: NormalizedFlag | undefined,
    meta: PresetFlagMeta | null,
    targetEnabled: boolean,
    customReasonRaw?: string,
  ) => {
    const displayKey = flag?.key ?? meta?.key ?? "";
    const displayTitle = meta?.title ?? displayKey;
    if (!canToggle) return;
    const customReason = (customReasonRaw ?? "").trim();
    if (!flag) {
      if (!isSuperAdmin) {
        setFeedback({ tone: "warn", text: `开关键「${displayKey}」尚未在数据库中初始化，请联系超级管理员创建。` });
        return;
      }
      setBusyKey(displayKey);
      setFeedback(null);
      try {
        await staffFetch("/api/v1/staff/flags", {
          method: "POST",
          body: JSON.stringify({
            key: displayKey,
            enabled: targetEnabled,
            reason: customReason || `初始化开关「${displayTitle}」`,
          }),
        });
        setToggleTarget(null);
        setToggleReasonDraft("");
        await listQuery.refetch();
        setFeedback({
          tone: "ok",
          text: `已初始化并${targetEnabled ? "启用" : "关闭"}「${displayTitle}」。`,
        });
      } catch (err) {
        setToggleTarget(null);
        setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败，请稍后重试。" });
      } finally {
        setBusyKey(null);
      }
      return;
    }

    const finalReason =
      customReason ||
      `${isSuperAdmin ? "超级管理员" : "运维岗"}将「${displayTitle}」切换为${targetEnabled ? "启用" : "关闭"}`;

    setBusyKey(flag.key);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/flags/${encodeURIComponent(flag.id)}/actions`, {
        method: "POST",
        body: JSON.stringify({
          action: targetEnabled ? "enable" : "disable",
          reason: finalReason,
          expected_version: flag.version,
        }),
      });
      setToggleTarget(null);
      setToggleReasonDraft("");
      await listQuery.refetch();
      setFeedback({
        tone: "ok",
        text: `已${targetEnabled ? "启用" : "关闭"}「${displayTitle}」，改动已记入安全审计。`,
      });
    } catch (err) {
      setToggleTarget(null);
      setFeedback({
        tone: "danger",
        text: err instanceof Error ? err.message : "切换开关失败，可能存在并发版本冲突，请刷新后重试。",
      });
    } finally {
      setBusyKey(null);
    }
  };

  const openToggleDialog = (
    flag: NormalizedFlag | undefined,
    meta: PresetFlagMeta | null,
    targetEnabled: boolean,
  ) => {
    setToggleReasonDraft("");
    setToggleTarget({ flag, meta, targetEnabled });
  };

  const handleCreateCustom = async (e: FormEvent) => {
    e.preventDefault();
    const key = newFlagKey.trim().toLowerCase();
    if (!key || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(key)) {
      setFeedback({
        tone: "warn",
        text: "开关键名格式无效：仅支持小写字母、数字、点、下划线和连字符（长度 2–64 位）。",
      });
      return;
    }
    if (!newFlagReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写新建开关的用途与变更原因。" });
      return;
    }
    setCreating(true);
    setFeedback(null);
    try {
      await staffFetch("/api/v1/staff/flags", {
        method: "POST",
        body: JSON.stringify({
          key,
          enabled: newFlagEnabled,
          reason: newFlagReason.trim(),
        }),
      });
      setNewFlagKey("");
      setNewFlagEnabled(false);
      setNewFlagReason("");
      setShowCreatePanel(false);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: `已新建自定义开关「${key}」并记录审计。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "创建失败，请检查键名是否重复。" });
    } finally {
      setCreating(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/flags/${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
      });
      const removedKey = deleteTarget.key;
      setDeleteTarget(null);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: `已删除自定义开关「${removedKey}」并记录审计。` });
    } catch (err) {
      setDeleteTarget(null);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "删除开关失败，请稍后重试。" });
    } finally {
      setDeleting(false);
    }
  };

  const renderPresetCard = (meta: PresetFlagMeta) => {
    const flag = flagsByKey.get(meta.key);
    const enabled = flag?.enabled ?? false;
    const isBusy = busyKey === meta.key;

    return (
      <div
        key={meta.key}
        className="flex items-center justify-between gap-4 py-3.5"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--fg)]">{meta.title}</h3>
            {!flag ? (
              <StatusBadge tone="warn" label="未初始化" dot={false} />
            ) : null}
            <span className="lk-mono text-[11px] text-[var(--muted)]">{meta.key}</span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--muted)]">{meta.description}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--muted)]">
            {meta.impactHint ? <span>{meta.impactHint}</span> : null}
            {flag ? (
              <span className="lk-tabular">
                v{flag.version} · {formatTime(flag.updatedAt)}
              </span>
            ) : null}
            {flag?.reason ? <span className="truncate">最近：{flag.reason}</span> : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {canToggle ? (
            <>
              <span className="hidden text-xs text-[var(--muted)] sm:inline">
                {enabled ? "已启用" : "已关闭"}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label={`${enabled ? "关闭" : "启用"}${meta.title}`}
                disabled={isBusy}
                onClick={() => openToggleDialog(flag, meta, !enabled)}
                className="adm-switch"
              >
                <span className="adm-switch-thumb" aria-hidden="true" />
              </button>
            </>
          ) : (
            <StatusBadge
              tone={enabled ? "ok" : "neutral"}
              label={enabled ? "已启用" : "已关闭"}
            />
          )}
        </div>
      </div>
    );
  };

  return (
    <AdminShell
      title="功能开关"
      subtitle="按业务分组管理平台 9 项核心开关与高级自定义灰度开关"
    >
      <div className="space-y-5">
        <div className="adm-toolbar flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
            <StatusBadge tone="brand" label={`共 ${flags.length} 项记录`} dot={false} />
            <StatusBadge tone="ok" label={`已启用 ${enabledCount} 项`} dot={false} />
            <StatusBadge
              tone="neutral"
              label={`已关闭 ${Math.max(0, flags.length - enabledCount)} 项`}
              dot={false}
            />
          </div>
          <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
            刷新状态
          </Button>
        </div>

        <MetaNote badge={isSuperAdmin ? "超级管理员" : "受控变更"}>
          开关切换立即生效并同步记入安全审计日志；多人同时修改时后端会自动校验版本号防覆盖。
        </MetaNote>

        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {listQuery.isError ? (
          <div className="adm-ledger p-8">
            <EmptyState
              kind={
                listQuery.error instanceof StaffApiError && listQuery.error.status === 403
                  ? "forbidden"
                  : "error"
              }
              title="无法加载功能开关"
              description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
            />
          </div>
        ) : listQuery.isLoading ? (
          <div className="adm-split-stack" role="status" aria-label="正在加载功能开关">
            <span className="sr-only">正在加载…</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="adm-split-section">
                <div className="adm-split-aside space-y-2">
                  <Skeleton width={120} height={18} radius={6} />
                  <Skeleton width={200} height={14} radius={5} />
                </div>
                <div className="adm-split-body">
                  <Skeleton width="100%" height={56} radius={6} />
                  <Skeleton width="100%" height={56} radius={6} />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="adm-split-stack">
            {(["commerce", "product", "marketing"] as const).map((groupId) => {
              const group = FLAG_GROUPS.find((g) => g.id === groupId)!;
              const items = PRESET_FLAGS.filter((f) => f.group === groupId);
              return (
                <section key={group.id} className="adm-split-section">
                  <div className="adm-split-aside">
                    <div className="flex items-center gap-2">
                      <span className="text-[var(--muted)]" aria-hidden="true">
                        <Icon name={group.icon} size="inline" />
                      </span>
                      <h2 className="adm-split-title">{group.title}</h2>
                    </div>
                    <p className="adm-split-desc">{group.subtitle}</p>
                    <div className="lk-tabular pt-1 text-xs text-[var(--muted)]">
                      {items.filter((i) => flagsByKey.get(i.key)?.enabled).length} / {items.length} 项启用
                    </div>
                  </div>
                  <div className="adm-split-body gap-0 divide-y divide-[var(--line)] border-t border-[var(--line)] lg:border-t-0">
                    {items.map((item) => renderPresetCard(item))}
                  </div>
                </section>
              );
            })}

            {customFlags.length > 0 ? (
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--muted)]" aria-hidden="true">
                      <Icon name="settings" size="inline" />
                    </span>
                    <h2 className="adm-split-title">高级自定义开关</h2>
                  </div>
                  <p className="adm-split-desc">
                    未列入预置 9 项的扩展开关，可在此切换状态或由超级管理员移除。
                  </p>
                  <div className="lk-tabular pt-1 text-xs text-[var(--muted)]">
                    共 {customFlags.length} 项
                  </div>
                </div>
                <div className="adm-split-body gap-0 divide-y divide-[var(--line)] border-t border-[var(--line)] lg:border-t-0">
                  {customFlags.map((flag) => {
                    const isBusy = busyKey === flag.key;
                    return (
                      <div
                        key={flag.id}
                        className="flex flex-col justify-between gap-4 py-3.5 sm:flex-row sm:items-center"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="lk-mono text-sm font-semibold text-[var(--fg)]">
                              {flag.key}
                            </span>
                            <StatusBadge
                              tone={flag.enabled ? "ok" : "neutral"}
                              label={flag.enabled ? "已启用" : "已关闭"}
                            />
                            <span className="lk-tabular text-xs text-[var(--muted)]">
                              v{flag.version}
                            </span>
                          </div>
                          <p className="text-xs text-[var(--muted)]">
                            {flag.reason || "暂无用途备注"} · 更新于 {formatTime(flag.updatedAt)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5">
                          {canToggle ? (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={flag.enabled}
                              aria-label={`${flag.enabled ? "关闭" : "启用"} ${flag.key}`}
                              disabled={isBusy}
                              onClick={() => openToggleDialog(flag, null, !flag.enabled)}
                              className="adm-switch"
                            >
                              <span className="adm-switch-thumb" aria-hidden="true" />
                            </button>
                          ) : null}
                          {isSuperAdmin ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => setDeleteTarget(flag)}
                            >
                              删除
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {isSuperAdmin ? (
              <section className="adm-split-section">
                <div className="adm-split-aside">
                  <h2 className="adm-split-title">新建高级自定义开关</h2>
                  <p className="adm-split-desc">
                    用于灰度发布或自定义业务模块控制（仅超级管理员可用）。
                  </p>
                </div>
                <div className="adm-split-body gap-0">
                  <button
                    type="button"
                    className="flex w-full items-center justify-between border-b border-[var(--line)] py-2.5 text-left transition-colors hover:text-[var(--brand)]"
                    onClick={() => setShowCreatePanel((v) => !v)}
                    aria-expanded={showCreatePanel}
                  >
                    <span className="text-sm font-medium text-[var(--fg)]">
                      {showCreatePanel ? "收起新建表单" : "展开新建表单"}
                    </span>
                    {showCreatePanel ? (
                      <ChevronUp size={18} className="text-[var(--muted)]" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={18} className="text-[var(--muted)]" aria-hidden="true" />
                    )}
                  </button>
                  {showCreatePanel ? (
                    <form
                      className="grid gap-4 pt-4 sm:grid-cols-2"
                      onSubmit={handleCreateCustom}
                      noValidate
                    >
                      <Field label="开关键名" required help="小写字母/数字/点/下划线/连字符">
                        {(props) => (
                          <TextInput
                            {...props}
                            className="font-mono"
                            placeholder="例如：feature.beta_dashboard"
                            value={newFlagKey}
                            onChange={(e) => setNewFlagKey(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="创建用途与原因" required>
                        {(props) => (
                          <TextInput
                            {...props}
                            placeholder="说明此开关控制的功能范围"
                            value={newFlagReason}
                            onChange={(e) => setNewFlagReason(e.target.value)}
                          />
                        )}
                      </Field>
                      <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
                        <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--fg)]">
                          <input
                            type="checkbox"
                            checked={newFlagEnabled}
                            onChange={(e) => setNewFlagEnabled(e.target.checked)}
                            className="h-4 w-4 accent-[var(--brand)]"
                          />
                          <span>创建后立即启用</span>
                        </label>
                        <div className="flex items-center gap-2">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setShowCreatePanel(false)}
                          >
                            取消
                          </Button>
                          <Button size="sm" type="submit" variant="primary" pending={creating}>
                            确认创建
                          </Button>
                        </div>
                      </div>
                    </form>
                  ) : null}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(toggleTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setToggleTarget(null);
            setToggleReasonDraft("");
          }
        }}
        title={
          toggleTarget
            ? `${toggleTarget.flag ? (toggleTarget.targetEnabled ? "启用" : "关闭") : "初始化并" + (toggleTarget.targetEnabled ? "启用" : "关闭")}「${toggleTarget.meta?.title ?? toggleTarget.flag?.key ?? ""}」`
            : "切换功能开关"
        }
        description="变更将立即生效并写入平台安全审计日志。"
        impact={
          <div className="pt-1">
            <Field label="变更原因" optional help="留空将自动记录操作人及切换动作">
              {(props) => (
                <TextInput
                  {...props}
                  value={toggleReasonDraft}
                  onChange={(e) => setToggleReasonDraft(e.target.value)}
                  placeholder="可选：填写变更原因（记入审计）"
                />
              )}
            </Field>
          </div>
        }
        confirmLabel={toggleTarget?.targetEnabled ? "确认启用" : "确认关闭"}
        pending={Boolean(
          toggleTarget &&
            busyKey === (toggleTarget.flag?.key ?? toggleTarget.meta?.key ?? ""),
        )}
        onConfirm={() => {
          if (!toggleTarget) return;
          void handleToggleFlag(
            toggleTarget.flag,
            toggleTarget.meta,
            toggleTarget.targetEnabled,
            toggleReasonDraft,
          );
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="确认删除自定义功能开关"
        targetName={deleteTarget?.key}
        description="删除后无法恢复，相关功能将回落至代码默认值，操作记录将写入安全审计。"
        reversible={false}
        confirmLabel="确认删除"
        tone="danger"
        pending={deleting}
        onConfirm={() => void handleConfirmDelete()}
      />
    </AdminShell>
  );
}
