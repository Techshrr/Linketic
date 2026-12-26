import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface StaffRow {
  id: string;
  label: string;
  state: string;
  updated_at: string;
  facts: Record<string, string>;
  key?: string;
}

export interface StaffActionOption {
  value: string;
  label: string;
  tone?: "primary" | "danger";
  superAdminOnly?: boolean;
}

const STATE_LABEL_MAP: Record<string, { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }> = {
  active: { label: "正常", tone: "ok" },
  paid: { label: "已支付", tone: "ok" },
  succeeded: { label: "已完成", tone: "ok" },
  enabled: { label: "已启用", tone: "ok" },
  approved: { label: "已通过", tone: "ok" },
  clean: { label: "扫描通过", tone: "ok" },
  restored: { label: "已恢复", tone: "ok" },
  completed: { label: "已办结", tone: "ok" },
  sent: { label: "已发送", tone: "ok" },
  delivered: { label: "已送达", tone: "ok" },
  verified: { label: "已验证", tone: "ok" },
  pending: { label: "待处理", tone: "warn" },
  deleted: { label: "已清理", tone: "neutral" },
  queued: { label: "排队中", tone: "warn" },
  running: { label: "执行中", tone: "brand" },
  exporting: { label: "生成中", tone: "brand" },
  ready: { label: "可下载", tone: "ok" },
  expired: { label: "已过期", tone: "neutral" },
  on_hold: { label: "已挂起", tone: "warn" },
  received: { label: "待分派", tone: "warn" },
  triaged: { label: "已分派", tone: "brand" },
  investigating: { label: "核查中", tone: "brand" },
  needs_info: { label: "待补材料", tone: "warn" },
  appealed: { label: "申诉中", tone: "warn" },
  open: { label: "待处理", tone: "warn" },
  issuing: { label: "签发中", tone: "brand" },
  detaching: { label: "解绑中", tone: "warn" },
  closing: { label: "注销冷静期", tone: "warn" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已退款", tone: "warn" },
  cancelling: { label: "期末取消", tone: "warn" },
  suspended: { label: "已暂停", tone: "danger" },
  restricted: { label: "已限制", tone: "danger" },
  upheld: { label: "维持限制", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
  blocked: { label: "已拦截", tone: "danger" },
  rejected: { label: "已拒绝", tone: "danger" },
  suppressed: { label: "已抑制", tone: "danger" },
  dismissed: { label: "已驳回", tone: "neutral" },
  disabled: { label: "已禁用", tone: "neutral" },
  paused: { label: "已暂停", tone: "neutral" },
  closed: { label: "已关闭", tone: "neutral" },
  canceled: { label: "已取消", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
  released: { label: "已释放", tone: "neutral" },
  recorded: { label: "已记录", tone: "brand" },
  staff: { label: "员工操作", tone: "brand" },
  user: { label: "用户操作", tone: "neutral" },
  system: { label: "系统操作", tone: "neutral" },
};

const FACT_LABEL_MAP: Record<string, string> = {
  email: "完整邮箱",
  email_masked: "掩码邮箱",
  auth_epoch: "会话版本",
  mfa: "两步验证",
  role: "角色",
  tier: "套餐",
  kind: "类型",
  region: "区域",
  provider: "接入服务商",
  owner_id: "所有者 ID",
  owner_state: "业务状态",
  workspace: "所属空间",
  workspace_id: "空间 ID",
  slug: "空间标识",
  time_zone: "时区",
  hostname: "域名",
  purpose: "用途",
  review: "审核状态",
  status: "状态",
  amount_minor: "应付金额（分/美分）",
  refunded_minor: "累计已退（分/美分）",
  currency: "币种",
  recipient_masked: "收件人（掩码）",
  template: "模板",
  attempts: "重试次数",
  error_code: "错误码",
  progress: "进度",
  version: "版本",
  key: "开关键名",
  category: "分类",
  subject_id: "关联对象",
  actor: "操作者",
  actor_kind: "来源",
  object_kind: "对象类型",
  object_id: "对象 ID",
  request_id: "请求编号",
  requested_at: "申请时间",
  created_at: "创建时间",
  expires_at: "过期时间",
  finished_at: "完成时间",
  size_bytes: "导出包大小",
  sha256: "SHA-256 摘要",
  job_id: "关联任务 ID",
  download_count: "下载次数",
  error_message: "失败原因",
  storage_backend: "存储状态",
  progress_pct: "导出进度",
};

const PURPOSE_LABEL_MAP: Record<string, string> = {
  short_link: "短链域名",
  file_download: "文件下载域",
  bio_page: "个人主页域",
  custom: "自定义域名",
};

const PROVIDER_LABEL_MAP: Record<string, string> = {
  platform: "平台共享域",
  caddy: "Caddy 自动签发",
  cloudflare: "Cloudflare SaaS",
};

function getStateMeta(raw: string | undefined) {
  if (!raw) return { label: "已记录", tone: "neutral" as const };
  const key = raw.toLowerCase();
  return STATE_LABEL_MAP[key] ?? { label: raw, tone: "neutral" as const };
}

function formatRowLabel(row: StaffRow, isPrivacyModule: boolean): string {
  if (!isPrivacyModule) return row.label;
  const low = row.label.toLowerCase();
  if (low === "export") return "个人数据导出";
  if (low === "close") return "账号注销";
  if (low === "correct") return "数据更正";
  return row.label;
}

function formatFactLabel(key: string): string {
  return FACT_LABEL_MAP[key] ?? key;
}

function formatFactValue(key: string, val: string): string {
  if (!val) return "—";
  if (key === "mfa") return val === "true" ? "已启用" : val === "false" ? "未启用" : val;
  if (key === "actor_kind") return getStateMeta(val).label;
  if (key === "review" || key === "status" || key === "owner_state") return getStateMeta(val).label;
  if (key === "kind") {
    const low = val.toLowerCase();
    if (low === "export") return "个人数据导出";
    if (low === "close") return "账号注销";
    if (low === "correct") return "数据更正";
  }
  if (key === "purpose") return PURPOSE_LABEL_MAP[val.toLowerCase()] ?? val;
  if (key === "provider") return PROVIDER_LABEL_MAP[val.toLowerCase()] ?? val;
  return val;
}

function formatMinorMoney(minor: number, currency: string): string {
  const cur = (currency || "CNY").trim().toUpperCase();
  const sym = cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${cur} `;
  return `${sym}${(minor / 100).toFixed(2)}`;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rf-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 兼容后端 StaffRow、AuditPage 与申诉 Case 三种行格式，
 * 避免审计页或申诉页丢失摘要、分类、关联对象或时间列。
 */
function normalizeRow(raw: Record<string, unknown>): StaffRow {
  if (typeof raw.label === "string" && typeof raw.state === "string" && typeof raw.updated_at === "string") {
    return {
      id: String(raw.id ?? ""),
      label: raw.label,
      state: raw.state,
      updated_at: raw.updated_at,
      facts: (raw.facts && typeof raw.facts === "object" ? raw.facts : {}) as Record<string, string>,
      ...(typeof raw.key === "string" ? { key: raw.key } : {}),
    };
  }
  // 申诉队列 Case 格式：{ id, category, state, summary, subject_id, created_at }
  if (typeof raw.summary === "string" && typeof raw.created_at === "string") {
    const facts: Record<string, string> = {};
    if (typeof raw.category === "string" && raw.category) facts.category = raw.category;
    if (typeof raw.subject_id === "string" && raw.subject_id) facts.subject_id = raw.subject_id;
    facts.created_at = formatTime(raw.created_at);
    return {
      id: String(raw.id ?? ""),
      label: raw.summary || String(raw.id ?? ""),
      state: typeof raw.state === "string" ? raw.state : "pending",
      updated_at: raw.created_at,
      facts,
    };
  }
  // 审计列表 AuditPage 格式
  const event = typeof raw.event === "string" ? raw.event : typeof raw.label === "string" ? raw.label : String(raw.id ?? "");
  const actorKind = typeof raw.actor_kind === "string" ? raw.actor_kind : typeof raw.actor === "string" ? raw.actor : "recorded";
  const createdAt = typeof raw.created_at === "string" ? raw.created_at : typeof raw.updated_at === "string" ? raw.updated_at : "";
  const facts: Record<string, string> = {};
  if (typeof raw.actor === "string" && raw.actor) facts.actor = raw.actor;
  if (typeof raw.actor_kind === "string" && raw.actor_kind) facts.actor_kind = raw.actor_kind;
  if (typeof raw.object_kind === "string" && raw.object_kind) facts.object_kind = raw.object_kind;
  if (typeof raw.object_id === "string" && raw.object_id) facts.object_id = raw.object_id;
  if (typeof raw.request_id === "string" && raw.request_id) facts.request_id = raw.request_id;
  return {
    id: String(raw.id ?? ""),
    label: event,
    state: actorKind || "recorded",
    updated_at: createdAt,
    facts,
  };
}

function formatTime(iso: string | undefined): string {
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

/**
 * 通用员工管理模块页（严格对接 StaffRow、Case 与 AuditPage 脱敏字段）。
 * 权限放行永远以后端 18082 RBAC 为准，前端仅展示岗位提示与受控白名单动作。
 */
export function StaffModulePage({
  title,
  subtitle,
  endpoint,
  requiredRoles,
  actions,
  notice,
  superAdminNotice,
  extraRefundMode = false,
  actionSuffix = "/actions",
  supportsDetail = true,
}: {
  title: string;
  subtitle: string;
  endpoint: string;
  requiredRoles: string[];
  actions: StaffActionOption[];
  notice?: string;
  superAdminNotice?: string;
  extraRefundMode?: boolean;
  actionSuffix?: "/actions" | "/decisions";
  supportsDetail?: boolean;
}) {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const isFlagsModule = endpoint.endsWith("/flags");
  const isUsersModule = endpoint.endsWith("/users");
  const isWorkspacesModule = endpoint.endsWith("/workspaces");
  const isPrivacyModule = endpoint.endsWith("/privacy");

  const visibleActions = useMemo(
    () => actions.filter((opt) => isSuperAdmin || !opt.superAdminOnly),
    [actions, isSuperAdmin],
  );

  const [selected, setSelected] = useState<StaffRow | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [action, setAction] = useState(visibleActions[0]?.value ?? "");
  const [reason, setReason] = useState("");
  const [reviewOf, setReviewOf] = useState("");
  const [expectedVersion, setExpectedVersion] = useState("");
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editWorkspaceName, setEditWorkspaceName] = useState("");
  const [planTier, setPlanTier] = useState("pro");
  const [refundAmount, setRefundAmount] = useState("");
  const [refundRequestId, setRefundRequestId] = useState<string>(() => createIdempotencyKey());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmFlagDeleteOpen, setConfirmFlagDeleteOpen] = useState(false);
  const [showCreateFlag, setShowCreateFlag] = useState(false);
  const [newFlagKey, setNewFlagKey] = useState("");
  const [newFlagEnabled, setNewFlagEnabled] = useState(false);
  const [newFlagReason, setNewFlagReason] = useState("");
  const [creatingFlag, setCreatingFlag] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  useEffect(() => {
    const first = visibleActions[0];
    if (first && !visibleActions.some((a) => a.value === action)) {
      setAction(first.value);
    }
  }, [visibleActions, action]);

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", endpoint, cursor ?? "", stateFilter],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (stateFilter) qs.set("state", stateFilter);
      const url = qs.toString() ? `${endpoint}?${qs.toString()}` : endpoint;
      const res = await staffFetch<{ items: Record<string, unknown>[]; next_cursor: string | null }>(url);
      return {
        items: (res.items ?? []).map(normalizeRow),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

  const allItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((row) => {
      if (stateFilter && row.state.toLowerCase() !== stateFilter.toLowerCase()) return false;
      if (!q) return true;
      if (row.id.toLowerCase().includes(q) || row.label.toLowerCase().includes(q)) return true;
      return Object.values(row.facts ?? {}).some((v) => String(v).toLowerCase().includes(q));
    });
  }, [allItems, keyword, stateFilter]);

  const availableStates = useMemo(() => {
    const set = new Set<string>();
    for (const row of allItems) {
      if (row.state) set.add(row.state);
    }
    return Array.from(set);
  }, [allItems]);

  if (!staff) {
    return (
      <AdminShell title={title}>
        <div className="adm-panel p-8">
          <EmptyState
            kind="forbidden"
            title="请先完成员工身份认证"
            action={
              <Link to="/login" className="lk-btn lk-btn-primary lk-btn-md no-underline">
                前往员工登录
              </Link>
            }
          />
        </div>
      </AdminShell>
    );
  }

  const handleSelectRow = (row: StaffRow) => {
    setSelected(row);
    setExpectedVersion(row.facts?.version ?? "");
    setEditDisplayName(isUsersModule ? row.label : "");
    setEditWorkspaceName(isWorkspacesModule ? row.label : "");
    if (isWorkspacesModule && row.facts?.tier) {
      setPlanTier(row.facts.tier);
    }
    setFeedback(null);
    if (extraRefundMode) {
      // 切换发票时重置幂等请求 ID，重试提交同一笔退款时保持不变
      setRefundRequestId(createIdempotencyKey());
      setRefundAmount("");
    }
    if (supportsDetail) {
      setDetailLoading(true);
      void staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(row.id)}`)
        .then((fresh) => {
          const normalized = normalizeRow(fresh);
          setSelected((prev) => (prev?.id === row.id ? normalized : prev));
          if (normalized.facts?.version) setExpectedVersion(normalized.facts.version);
        })
        .catch(() => {
          // 保留列表行脱敏快照，避免网络抖动遮挡已有视图
        })
        .finally(() => setDetailLoading(false));
    }
  };

  const handleCopyId = (id: string) => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(id).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    });
  };

  const invoiceCurrency = selected?.facts?.currency ?? "CNY";
  const invoiceAmountMinor = Number(selected?.facts?.amount_minor ?? 0);
  const invoiceRefundedMinor = Number(selected?.facts?.refunded_minor ?? 0);
  const invoiceRemainingMinor = Math.max(0, invoiceAmountMinor - invoiceRefundedMinor);

  const executeSubmit = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (extraRefundMode) {
        const amount = Number(refundAmount);
        if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount)) {
          setFeedback({ tone: "warn", text: "请输入大于 0 的整数退款金额（最小货币单位，如分/美分）。" });
          setBusy(false);
          return;
        }
        if (invoiceAmountMinor > 0 && amount > invoiceRemainingMinor) {
          setFeedback({
            tone: "warn",
            text: `退款金额超出剩余可退上限（${formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)} / ${invoiceRemainingMinor} 最小单位）。`,
          });
          setBusy(false);
          return;
        }
        await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/refund`, {
          method: "POST",
          body: JSON.stringify({
            amount_minor: amount,
            request_id: refundRequestId,
            reason: reason.trim(),
            ...(!isSuperAdmin && reviewOf.trim() ? { review_of: reviewOf.trim() } : {}),
          }),
        });
        setRefundAmount("");
        setRefundRequestId(createIdempotencyKey());
      } else {
        const body: Record<string, unknown> = {
          action,
          reason: reason.trim(),
        };
        if (!isSuperAdmin && reviewOf.trim()) {
          body.review_of = reviewOf.trim();
        }
        if (!isSuperAdmin && expectedVersion.trim()) {
          body.expected_version = Number(expectedVersion);
        }
        if (isUsersModule && action === "update") {
          body.display_name = editDisplayName.trim();
        }
        if (isWorkspacesModule && action === "update") {
          body.name = editWorkspaceName.trim();
        }
        if (isWorkspacesModule && action === "set_plan") {
          body.plan_tier = planTier;
        }
        await staffFetch(`${endpoint}/${encodeURIComponent(selected.id)}${actionSuffix}`, {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      setReason("");
      setReviewOf("");
      setConfirmDeleteOpen(false);
      await listQuery.refetch();
      if (supportsDetail) {
        const fresh = await staffFetch<Record<string, unknown>>(`${endpoint}/${encodeURIComponent(selected.id)}`).catch(() => null);
        if (fresh) setSelected(normalizeRow(fresh));
      }
      setFeedback({ tone: "ok", text: "操作已提交并记录审计日志。" });
    } catch (err) {
      setConfirmDeleteOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败。" });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    if (!reason.trim()) {
      setFeedback({ tone: "warn", text: "请填写操作事由（记入审计日志）。" });
      return;
    }
    if (!extraRefundMode && isUsersModule && action === "update" && !editDisplayName.trim()) {
      setFeedback({ tone: "warn", text: "请输入 1–80 个字符的新显示名称。" });
      return;
    }
    if (!extraRefundMode && isWorkspacesModule && action === "update" && !editWorkspaceName.trim()) {
      setFeedback({ tone: "warn", text: "请输入 1–100 个字符的新工作空间名称。" });
      return;
    }
    if (!extraRefundMode && action === "delete") {
      setConfirmDeleteOpen(true);
      return;
    }
    await executeSubmit();
  };

  const handleCreateFlag = async (e: FormEvent) => {
    e.preventDefault();
    if (!newFlagKey.trim()) {
      setFeedback({ tone: "warn", text: "请填写功能开关键名（如 feature.demo）。" });
      return;
    }
    if (!newFlagReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写新建开关的原因。" });
      return;
    }
    setCreatingFlag(true);
    setFeedback(null);
    try {
      await staffFetch("/api/v1/staff/flags", {
        method: "POST",
        body: JSON.stringify({
          key: newFlagKey.trim(),
          enabled: newFlagEnabled,
          reason: newFlagReason.trim(),
        }),
      });
      setNewFlagKey("");
      setNewFlagEnabled(false);
      setNewFlagReason("");
      setShowCreateFlag(false);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: "已创建功能开关并记录审计日志。" });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "创建功能开关失败。" });
    } finally {
      setCreatingFlag(false);
    }
  };

  const handleDeleteFlag = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/flags/${encodeURIComponent(selected.id)}`, {
        method: "DELETE",
      });
      setConfirmFlagDeleteOpen(false);
      setSelected(null);
      await listQuery.refetch();
      setFeedback({ tone: "ok", text: "功能开关已删除并记录审计日志。" });
    } catch (err) {
      setConfirmFlagDeleteOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "删除功能开关失败。" });
    } finally {
      setBusy(false);
    }
  };

  const activeNotice = isSuperAdmin && superAdminNotice ? superAdminNotice : notice;
  const activeActionOption = visibleActions.find((opt) => opt.value === action);
  const showDetailColumn = !listQuery.isError && filteredItems.length > 0;

  return (
    <AdminShell
      title={title}
      subtitle={`${subtitle} · 允许角色：${requiredRoles.join(" / ")} · 当前：${role ?? "—"}`}
    >
      <div className="space-y-5">
        {activeNotice ? <Alert tone="info">{activeNotice}</Alert> : null}
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
            <div className="w-full max-w-[280px]">
              <TextInput
                type="search"
                aria-label="筛选记录"
                placeholder="按名称、ID 或摘要搜索…"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>
            {availableStates.length > 1 || stateFilter ? (
              <div className="w-full max-w-[200px]">
                <Select
                  aria-label="按状态筛选"
                  value={stateFilter}
                  onChange={(e) => {
                    setStateFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部状态</option>
                  {availableStates.map((st) => (
                    <option key={st} value={st}>
                      {getStateMeta(st).label}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
              刷新
            </Button>
            {isFlagsModule && isSuperAdmin ? (
              <Button
                size="sm"
                variant={showCreateFlag ? "secondary" : "primary"}
                onClick={() => {
                  setShowCreateFlag((v) => !v);
                  setFeedback(null);
                }}
              >
                {showCreateFlag ? "收起新建" : "新建功能开关"}
              </Button>
            ) : null}
          </div>
        </div>

        {isFlagsModule && isSuperAdmin && showCreateFlag ? (
          <section className="adm-panel p-5" aria-label="新建功能开关">
            <h2 className="text-sm font-semibold text-[var(--fg)]">新建功能开关</h2>
            <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={handleCreateFlag} noValidate>
              <Field label="开关键名" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="例如：feature.custom_domain_beta"
                    value={newFlagKey}
                    onChange={(e) => setNewFlagKey(e.target.value)}
                  />
                )}
              </Field>
              <Field label="变更原因" required>
                {(props) => (
                  <TextInput
                    {...props}
                    placeholder="说明创建用途…"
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
                  <Button size="sm" variant="secondary" onClick={() => setShowCreateFlag(false)}>
                    取消
                  </Button>
                  <Button size="sm" type="submit" variant="primary" pending={creatingFlag}>
                    确认创建
                  </Button>
                </div>
              </div>
            </form>
          </section>
        ) : null}

        <div className={showDetailColumn ? "grid gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(300px,1fr)] xl:grid-cols-[minmax(0,1.76fr)_minmax(320px,1fr)]" : ""}>
          <section className="adm-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                记录列表{filteredItems.length > 0 ? `（本页 ${filteredItems.length} 条）` : ""}
              </h2>
              {listQuery.isFetching && !listQuery.isLoading ? (
                <span className="text-xs text-[var(--muted)]">同步中…</span>
              ) : null}
            </div>
            {listQuery.isError ? (
              <div className="p-8">
                <EmptyState
                  kind={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "forbidden" : "error"}
                  title={listQuery.error instanceof StaffApiError && listQuery.error.status === 403 ? "当前员工角色无权访问此模块" : "加载失败"}
                  description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="p-4" role="status" aria-label="正在加载记录列表">
                <span className="sr-only">正在加载…</span>
                <TableSkeleton rows={5} cols={4} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword || stateFilter ? "no-match" : "empty"}
                  title={keyword || stateFilter ? "未找到匹配记录" : "当前无记录"}
                  description={keyword || stateFilter ? "请尝试调整搜索关键词或状态筛选条件。" : "当前筛选条件下暂无记录，有新记录时将自动展示。"}
                />
              </div>
            ) : (
              <>
                <div className="adm-table-wrap">
                  <table className="adm-table w-full border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-[var(--muted)]">
                        <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">名称 / ID</th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold">状态</th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold">摘要</th>
                        <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">更新时间</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {filteredItems.map((row) => {
                        const active = selected?.id === row.id;
                        const sm = getStateMeta(row.state);
                        const summaryText = Object.entries(row.facts ?? {})
                          .filter(([k]) => k !== "created_at")
                          .slice(0, 2)
                          .map(([k, v]) => `${formatFactLabel(k)}：${formatFactValue(k, v)}`)
                          .join(" · ");
                        return (
                          <tr
                            key={row.id}
                            onClick={() => handleSelectRow(row)}
                            aria-selected={active}
                            className={`cursor-pointer ${active ? "adm-row-selected" : "adm-row-hover"}`}
                          >
                            <td className="max-w-[180px] px-3.5 py-3">
                              <div className="truncate font-medium text-[var(--fg)]">{formatRowLabel(row, isPrivacyModule)}</div>
                              <div className="mt-0.5 flex items-center gap-1.5">
                                <span className="lk-mono max-w-[106px] truncate text-xs text-[var(--muted)]" title={row.id}>
                                  {row.id}
                                </span>
                                <button
                                  type="button"
                                  className="shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--surface-subtle)] hover:text-[var(--fg)]"
                                  aria-label={`复制 ID ${row.id}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    handleCopyId(row.id);
                                  }}
                                >
                                  {copiedId === row.id ? "已复制" : "复制"}
                                </button>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3">
                              <StatusBadge tone={sm.tone} icon="info" label={sm.label} />
                            </td>
                            <td className="max-w-[168px] truncate px-3 py-3 text-xs text-[var(--muted)]" title={summaryText}>
                              {summaryText || "—"}
                            </td>
                            <td className="lk-tabular whitespace-nowrap px-3.5 py-3 text-xs text-[var(--muted)]">
                              {formatTime(row.updated_at)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {cursorStack.length > 0 || nextCursor ? (
                  <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={cursorStack.length === 0}
                      onClick={() => {
                        const prev = cursorStack[cursorStack.length - 1];
                        setCursorStack((s) => s.slice(0, -1));
                        setCursor(prev || undefined);
                      }}
                    >
                      上一页
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!nextCursor}
                      onClick={() => {
                        if (!nextCursor) return;
                        setCursorStack((s) => [...s, cursor ?? ""]);
                        setCursor(nextCursor);
                      }}
                    >
                      下一页
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          {showDetailColumn ? (
            <section className="adm-panel adm-detail-sticky self-start space-y-4 p-5">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <h2 className="truncate text-sm font-semibold text-[var(--fg)]">
                  {selected ? `详情与操作：${formatRowLabel(selected, isPrivacyModule)}` : "详情与受控处置"}
                </h2>
                {detailLoading ? (
                  <span className="shrink-0 whitespace-nowrap text-xs text-[var(--muted)]">同步详情…</span>
                ) : null}
              </div>

              {!selected ? (
                <p className="py-4 text-xs leading-relaxed text-[var(--muted)]">
                  点击左侧任意记录行可查看白名单脱敏摘要并执行受控操作。所有操作均写入不可篡改审计流水。
                </p>
              ) : (
                <div className="space-y-4">
                  <dl className="divide-y divide-[var(--line)] text-xs">
                    {Object.entries(selected.facts ?? {}).map(([k, v]) => (
                      <div key={k} className="flex justify-between gap-3 py-2">
                        <dt className="shrink-0 text-[var(--muted)]">{formatFactLabel(k)}</dt>
                        <dd className="lk-mono break-all text-right font-medium text-[var(--fg)]">
                          {formatFactValue(k, v)}
                        </dd>
                      </div>
                    ))}
                  </dl>

                  {isPrivacyModule && (selected.facts?.kind ?? selected.label ?? "").toLowerCase() === "export" ? (
                    <div className="border-t border-[var(--line)] pt-4">
                      <Alert tone="info" title="个人数据导出受隐私隔离保护">
                        个人数据导出任务由系统异步生成、加密存储并校验完整性。运营后台仅可查看任务进度，不支持手工标记完成，亦严禁下载用户导出包。
                      </Alert>
                    </div>
                  ) : visibleActions.length > 0 || extraRefundMode ? (
                    <form className="space-y-3 border-t border-[var(--line)] pt-4" onSubmit={handleSubmit}>
                      {extraRefundMode ? (
                        <div className="space-y-2.5">
                          <div className="rounded-[9px] bg-[var(--surface-subtle)] px-3 py-2.5 text-xs leading-relaxed text-[var(--muted)]">
                            币种：<strong className="text-[var(--fg)]">{invoiceCurrency}</strong>
                            {" · "}实付：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceAmountMinor, invoiceCurrency)}</strong>
                            {" · "}剩余可退：<strong className="lk-tabular text-[var(--fg)]">{formatMinorMoney(invoiceRemainingMinor, invoiceCurrency)}</strong>（{invoiceRemainingMinor} 最小单位）
                          </div>
                          <Field
                            label={`退款金额（${invoiceCurrency} 最小单位，如分/美分）`}
                            help="本次弹窗已固定幂等请求号，重复提交不会产生重复退款"
                            required
                          >
                            {(props) => (
                              <TextInput
                                {...props}
                                type="number"
                                min="1"
                                max={invoiceRemainingMinor > 0 ? invoiceRemainingMinor : undefined}
                                step="1"
                                value={refundAmount}
                                onChange={(e) => setRefundAmount(e.target.value)}
                              />
                            )}
                          </Field>
                        </div>
                      ) : (
                        <Field label="执行动作" required>
                          {(props) => (
                            <Select {...props} value={action} onChange={(e) => setAction(e.target.value)}>
                              {visibleActions.map((opt) => (
                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                              ))}
                            </Select>
                          )}
                        </Field>
                      )}

                      {!extraRefundMode && isUsersModule && action === "update" ? (
                        <Field label="新显示名称（1–80 字）" required>
                          {(props) => (
                            <TextInput
                              {...props}
                              maxLength={80}
                              value={editDisplayName}
                              onChange={(e) => setEditDisplayName(e.target.value)}
                              placeholder="输入新的用户显示名称"
                            />
                          )}
                        </Field>
                      ) : null}

                      {!extraRefundMode && isWorkspacesModule && action === "update" ? (
                        <Field label="新工作空间名称（1–100 字）" required>
                          {(props) => (
                            <TextInput
                              {...props}
                              maxLength={100}
                              value={editWorkspaceName}
                              onChange={(e) => setEditWorkspaceName(e.target.value)}
                              placeholder="输入新的空间名称"
                            />
                          )}
                        </Field>
                      ) : null}

                      {!extraRefundMode && isWorkspacesModule && action === "set_plan" ? (
                        <Field label="目标套餐档位" required>
                          {(props) => (
                            <Select {...props} value={planTier} onChange={(e) => setPlanTier(e.target.value)}>
                              <option value="free">免费版（free）</option>
                              <option value="lite">轻量版（lite）</option>
                              <option value="pro">专业版（pro）</option>
                              <option value="business">商业版（business）</option>
                              <option value="enterprise">企业定制版（enterprise）</option>
                            </Select>
                          )}
                        </Field>
                      ) : null}

                      <Field label="操作事由（必填，记入审计）" required>
                        {(props) => (
                          <TextArea
                            {...props}
                            rows={2}
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            placeholder="说明操作原因…"
                          />
                        )}
                      </Field>

                      {!extraRefundMode && isFlagsModule && !isSuperAdmin ? (
                        <Field label="期望版本（防止并发覆盖）">
                          {(props) => (
                            <TextInput
                              {...props}
                              type="number"
                              value={expectedVersion}
                              onChange={(e) => setExpectedVersion(e.target.value)}
                            />
                          )}
                        </Field>
                      ) : null}

                      {!isSuperAdmin ? (
                        <Field label="原决策 ID（双人复核时填写）">
                          {(props) => (
                            <TextInput
                              {...props}
                              placeholder="可选 UUID"
                              value={reviewOf}
                              onChange={(e) => setReviewOf(e.target.value)}
                            />
                          )}
                        </Field>
                      ) : null}

                      <Button
                        type="submit"
                        variant={extraRefundMode || activeActionOption?.tone === "danger" ? "danger" : "primary"}
                        fullWidth
                        pending={busy}
                      >
                        {extraRefundMode
                          ? "执行原路退款"
                          : action === "delete"
                            ? "确认删除（二次校验）"
                            : "提交受控操作"}
                      </Button>

                      {isFlagsModule && isSuperAdmin ? (
                        <Button
                          type="button"
                          variant="danger"
                          fullWidth
                          disabled={busy}
                          onClick={() => setConfirmFlagDeleteOpen(true)}
                        >
                          删除此功能开关
                        </Button>
                      ) : null}
                    </form>
                  ) : (
                    <p className="text-xs text-[var(--muted)]">本模块当前为只读视图。</p>
                  )}
                </div>
              )}
            </section>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title="确认执行删除 / 注销操作"
        targetName={selected?.label}
        description="将对该对象执行不可逆的高危处置，并立即吊销或失效相关会话与边缘分发；操作全量记入安全审计。"
        reversible={false}
        confirmLabel="确认执行"
        tone="danger"
        pending={busy}
        onConfirm={() => void executeSubmit()}
      />

      <ConfirmDialog
        open={confirmFlagDeleteOpen}
        onOpenChange={setConfirmFlagDeleteOpen}
        title="确认删除功能开关"
        targetName={selected?.key ?? selected?.label}
        description="将删除该功能开关，操作不可恢复并记入安全审计。"
        reversible={false}
        confirmLabel="确认删除"
        tone="danger"
        pending={busy}
        onConfirm={() => void handleDeleteFlag()}
      />
    </AdminShell>
  );
}
