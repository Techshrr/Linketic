import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  DetailPanelSkeleton,
  EmptyState,
  Field,
  Icon,
  QuotaBar,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  useFeedback,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { formatPlanTier } from "../lib/auditLabels";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

interface CustomerRowRaw {
  id: string;
  label?: string;
  display_name?: string;
  email?: string;
  email_masked?: string;
  state?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  workspace_count?: number;
  highest_plan?: string;
  plan_tier?: string;
  credit_cny_minor?: number;
  credit_usd_minor?: number;
  credit_balances?: {
    CNY?: number | { balance_minor?: number };
    USD?: number | { balance_minor?: number };
  };
  unpaid_invoice_count?: number;
  facts?: Record<string, string>;
}

interface CustomerListRow {
  id: string;
  name: string;
  emailDisplay: string;
  state: string;
  createdAt: string;
  workspaceCount: number;
  highestPlan: string;
  creditCnyMinor: number;
  creditUsdMinor: number;
  unpaidInvoices: number;
}

interface CustomerWorkspaceItem {
  id: string;
  name: string;
  slug: string;
  kind?: string;
  is_personal?: boolean;
  role?: string;
  region?: string;
  plan_tier?: string;
  state?: string;
  plan_expires_at?: string;
  expires_at?: string;
  created_at?: string;
  usage?: {
    resources_count?: number;
    active_links?: number;
    files_count?: number;
    bio_count?: number;
    domains_count?: number;
    storage_bytes?: number;
    members_count?: number;
    resources_used?: number;
    resources_limit?: number | null;
    storage_used_bytes?: number;
    storage_limit_bytes?: number | null;
  };
}

interface CustomerInvoiceItem {
  id: string;
  invoice_no: string;
  summary?: string;
  invoice_type?: string;
  workspace_slug?: string;
  workspace_name?: string;
  currency: string;
  subtotal_minor?: number;
  discount_minor?: number;
  credit_applied_minor?: number;
  amount_minor: number;
  paid_minor?: number;
  refunded_minor?: number;
  payment_method?: string;
  status: string;
  due_at?: string;
  created_at?: string;
}

interface CreditLedgerItem {
  id: string;
  currency: string;
  delta_minor: number;
  balance_after_minor: number;
  kind: string;
  reason: string;
  created_at: string;
}

interface CustomerProfileResponse {
  user?: {
    id: string;
    display_name?: string;
    email?: string;
    email_masked?: string;
    state?: string;
    email_verified?: boolean;
    mfa_enabled?: boolean;
    created_at?: string;
    updated_at?: string;
  };
  stats?: {
    total_paid_cny_minor?: number;
    total_paid_usd_minor?: number;
    unpaid_invoices?: number;
    open_tickets?: number;
  };
  credit_balances?: {
    CNY?: number | { balance_minor?: number };
    USD?: number | { balance_minor?: number };
  };
  workspaces?: CustomerWorkspaceItem[];
  invoices?: CustomerInvoiceItem[];
  credit_ledger?: CreditLedgerItem[];
}

const USER_STATE_META: Record<
  string,
  { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }
> = {
  active: { label: "正常", tone: "ok" },
  pending: { label: "待验证", tone: "warn" },
  suspended: { label: "已冻结", tone: "danger" },
  frozen: { label: "已冻结", tone: "danger" },
  closing: { label: "注销中", tone: "warn" },
  closed: { label: "已注销", tone: "neutral" },
  deleted: { label: "已删除", tone: "neutral" },
};

const LEDGER_KIND_ZH: Record<string, string> = {
  topup: "在线充值",
  admin_add: "人工增款",
  admin_deduct: "人工扣减",
  invoice_apply: "账单抵扣",
  invoice_refund: "退款入账",
  void_release: "作废释放",
};

const INVOICE_STATE_ZH: Record<
  string,
  { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }
> = {
  unpaid: { label: "待付", tone: "warn" },
  pending: { label: "待付", tone: "warn" },
  overdue: { label: "逾期", tone: "danger" },
  paid: { label: "已支付", tone: "ok" },
  waived: { label: "已免单", tone: "brand" },
  cancelled: { label: "已取消", tone: "neutral" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已全额退款", tone: "neutral" },
};

function formatMoney(minor: number | undefined, currency: string): string {
  const cur = (currency || "CNY").toUpperCase();
  const sym = cur === "USD" ? "$" : "¥";
  return `${sym}${(Number(minor ?? 0) / 100).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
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

function parseMainUnitToMinor(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

function formatBytesReadable(bytes: number | undefined): string {
  const val = Number(bytes ?? 0);
  if (!Number.isFinite(val) || val <= 0) return "0 B";
  if (val >= 1024 * 1024 * 1024) return `${(val / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (val >= 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(2)} MB`;
  if (val >= 1024) return `${(val / 1024).toFixed(1)} KB`;
  return `${val} B`;
}

function readBalanceMinor(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object" && "balance_minor" in val) {
    const m = Number((val as { balance_minor?: unknown }).balance_minor);
    if (Number.isFinite(m)) return m;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCustomerRow(raw: CustomerRowRaw): CustomerListRow {
  const f = raw.facts ?? {};
  const toNum = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    id: raw.id,
    name: raw.display_name ?? raw.label ?? f.display_name ?? "未命名客户",
    emailDisplay: raw.email ?? f.email ?? raw.email_masked ?? f.email_masked ?? "—",
    state: (raw.state ?? raw.status ?? "active").toLowerCase(),
    createdAt: raw.created_at ?? f.created_at ?? raw.updated_at ?? "",
    workspaceCount: toNum(raw.workspace_count ?? f.workspace_count),
    highestPlan: raw.highest_plan ?? raw.plan_tier ?? f.highest_plan ?? f.plan_tier ?? "free",
    creditCnyMinor: readBalanceMinor(
      raw.credit_cny_minor ?? raw.credit_balances?.CNY ?? f.credit_cny_minor,
      0,
    ),
    creditUsdMinor: readBalanceMinor(
      raw.credit_usd_minor ?? raw.credit_balances?.USD ?? f.credit_usd_minor,
      0,
    ),
    unpaidInvoices: toNum(raw.unpaid_invoice_count ?? f.unpaid_invoice_count),
  };
}

export function CustomersPage() {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const canSecurity = isSuperAdmin || role === "security";
  const canFinance = isSuperAdmin || role === "finance";
  const navigate = useNavigate();

  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = keyword.trim();
      setDebouncedKeyword((prev) => {
        if (prev !== next) {
          setCursor(undefined);
          setCursorStack([]);
        }
        return next;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"overview" | "workspaces" | "invoices" | "credits">(
    "overview",
  );

  // 原有账号受控操作
  const [userAction, setUserAction] = useState<
    "freeze" | "restore" | "verify_email" | "update" | "delete"
  >("freeze");
  const [actionReason, setActionReason] = useState("");
  const [editName, setEditName] = useState("");
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  // 手动增减余额（超管）
  const [creditCurrency, setCreditCurrency] = useState<"CNY" | "USD">("CNY");
  const [creditDirection, setCreditDirection] = useState<"add" | "deduct">("add");
  const [creditMainAmount, setCreditMainAmount] = useState("");
  const [creditReason, setCreditReason] = useState("");
  const [creditBusy, setCreditBusy] = useState(false);

  // 空间卡片内联编辑 Slug / 套餐
  const [editingWsId, setEditingWsId] = useState<string | null>(null);
  const [editingWsMode, setEditingWsMode] = useState<"slug" | "plan" | null>(null);
  const [wsSlugDraft, setWsSlugDraft] = useState("");
  const [wsSlugReason, setWsSlugReason] = useState("");
  const [wsPlanTier, setWsPlanTier] = useState("pro");
  const [wsPlanMode, setWsPlanMode] = useState<"extend" | "replace">("extend");
  const [wsPlanExpiresAt, setWsPlanExpiresAt] = useState("");
  const [wsPlanReason, setWsPlanReason] = useState("");
  const [wsBusy, setWsBusy] = useState(false);

  // 账单快捷二次确认弹窗
  const [quickInvoiceTarget, setQuickInvoiceTarget] = useState<{
    inv: CustomerInvoiceItem;
    action: "waive" | "cancel";
  } | null>(null);
  const [quickInvoiceReason, setQuickInvoiceReason] = useState("");
  const [quickInvoiceReasonErr, setQuickInvoiceReasonErr] = useState<string | undefined>();
  const [invoiceBusyId, setInvoiceBusyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "customers-360", cursor ?? "", stateFilter, debouncedKeyword],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (stateFilter) qs.set("state", stateFilter);
      if (debouncedKeyword) qs.set("q", debouncedKeyword);
      const url = qs.toString() ? `/api/v1/staff/users?${qs.toString()}` : "/api/v1/staff/users";
      const res = await staffFetch<{ items: CustomerRowRaw[]; next_cursor?: string | null }>(url);
      return {
        items: (res.items ?? []).map(normalizeCustomerRow),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

  const profileQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "customer-profile", selectedId ?? ""],
    queryFn: () =>
      staffFetch<CustomerProfileResponse>(
        `/api/v1/staff/users/${encodeURIComponent(selectedId!)}/profile`,
      ),
    enabled: Boolean(staff) && Boolean(selectedId),
  });

  const allItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((row) => {
      if (stateFilter && row.state !== stateFilter) return false;
      if (!q) return true;
      return (
        row.name.toLowerCase().includes(q) ||
        row.emailDisplay.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q)
      );
    });
  }, [allItems, keyword, stateFilter]);

  const selectedRow = allItems.find((r) => r.id === selectedId) ?? null;
  const profile = profileQuery.data;
  const profileUser = profile?.user;
  const profileWorkspaces = profile?.workspaces ?? [];
  const profileInvoices = profile?.invoices ?? [];
  const profileLedger = profile?.credit_ledger ?? [];

  const handleSelectCustomer = (row: CustomerListRow) => {
    setSelectedId(row.id);
    setEditName(row.name);
    setActiveTab("overview");
    setEditingWsId(null);
    setEditingWsMode(null);
    setActionReason("");
    setCreditMainAmount("");
    setCreditReason("");
    setFeedback(null);
  };

  const executeUserAction = async () => {
    if (!selectedId) return;
    setBusy(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = {
        action: userAction,
        reason: actionReason.trim(),
      };
      if (userAction === "update") {
        payload.display_name = editName.trim();
      }
      await staffFetch(`/api/v1/staff/users/${encodeURIComponent(selectedId)}/actions`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setConfirmDeleteOpen(false);
      setActionReason("");
      await Promise.all([listQuery.refetch(), profileQuery.refetch()]);
      setFeedback({ tone: "ok", text: "账号操作已执行并记入安全审计。" });
    } catch (err) {
      setConfirmDeleteOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "操作失败。" });
    } finally {
      setBusy(false);
    }
  };

  const handleUserActionSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedId) return;
    if (!actionReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写操作事由（记入审计）。" });
      return;
    }
    if (userAction === "update" && !editName.trim()) {
      setFeedback({ tone: "warn", text: "请输入新的客户显示名称。" });
      return;
    }
    if (userAction === "delete") {
      setConfirmDeleteOpen(true);
      return;
    }
    await executeUserAction();
  };

  const creditMinorPreview = parseMainUnitToMinor(creditMainAmount);

  const handleAdjustCredit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedId || !isSuperAdmin) return;
    if (creditMinorPreview <= 0) {
      setFeedback({
        tone: "warn",
        text: `请输入大于 0 的金额（${creditCurrency === "USD" ? "美元" : "元"}）。`,
      });
      return;
    }
    if (!creditReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写余额调整事由（必填，记入不可变流水）。" });
      return;
    }
    const deltaMinor = creditDirection === "add" ? creditMinorPreview : -creditMinorPreview;
    setCreditBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/users/${encodeURIComponent(selectedId)}/credits`, {
        method: "POST",
        body: JSON.stringify({
          currency: creditCurrency,
          delta_minor: deltaMinor,
          reason: creditReason.trim(),
        }),
      });
      setCreditMainAmount("");
      setCreditReason("");
      await Promise.all([listQuery.refetch(), profileQuery.refetch()]);
      setFeedback({
        tone: "ok",
        text: `已${creditDirection === "add" ? "增加" : "扣减"}客户 ${formatMoney(creditMinorPreview, creditCurrency)} 余额并记入流水。`,
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "调整余额失败。" });
    } finally {
      setCreditBusy(false);
    }
  };

  const handleWorkspaceSaveSlug = async (wsId: string) => {
    const slug = wsSlugDraft.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(slug)) {
      setFeedback({
        tone: "warn",
        text: "Slug 格式不正确：需为 3–50 位小写字母、数字和连字符，且不能以连字符开头或结尾。",
      });
      return;
    }
    setWsBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/workspaces/${encodeURIComponent(wsId)}/actions`, {
        method: "POST",
        body: JSON.stringify({
          action: "set_slug",
          slug,
          reason: wsSlugReason.trim() || `管理员在客户详情调整 Slug 为 ${slug}`,
        }),
      });
      setEditingWsId(null);
      setEditingWsMode(null);
      await profileQuery.refetch();
      setFeedback({ tone: "ok", text: `工作空间后缀已更新为「${slug}」。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "修改 Slug 失败。" });
    } finally {
      setWsBusy(false);
    }
  };

  const handleWorkspaceSavePlan = async (wsId: string) => {
    setWsBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/workspaces/${encodeURIComponent(wsId)}/assign-plan`, {
        method: "POST",
        body: JSON.stringify({
          plan_tier: wsPlanTier,
          mode: wsPlanMode,
          ...(wsPlanExpiresAt.trim() ? { expires_at: new Date(wsPlanExpiresAt).toISOString() } : {}),
          reason: wsPlanReason.trim() || `管理员在客户详情调整套餐为 ${formatPlanTier(wsPlanTier)}`,
        }),
      });
      setEditingWsId(null);
      setEditingWsMode(null);
      await Promise.all([listQuery.refetch(), profileQuery.refetch()]);
      setFeedback({ tone: "ok", text: `已为该空间开通/调整为「${formatPlanTier(wsPlanTier)}」。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "调整套餐失败。" });
    } finally {
      setWsBusy(false);
    }
  };

  const openQuickInvoiceConfirm = (inv: CustomerInvoiceItem, action: "waive" | "cancel") => {
    setQuickInvoiceTarget({ inv, action });
    setQuickInvoiceReason("");
    setQuickInvoiceReasonErr(undefined);
  };

  const executeQuickInvoiceAction = async () => {
    if (!quickInvoiceTarget) return;
    const reason = quickInvoiceReason.trim();
    if (!reason) {
      setQuickInvoiceReasonErr("请填写操作原因（必填，记入审计）。");
      return;
    }
    const { inv, action } = quickInvoiceTarget;
    const label = action === "waive" ? "免单" : "取消账单";
    setInvoiceBusyId(inv.id);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(inv.id)}/actions`, {
        method: "POST",
        body: JSON.stringify({ action, reason }),
      });
      setQuickInvoiceTarget(null);
      setQuickInvoiceReason("");
      setQuickInvoiceReasonErr(undefined);
      await Promise.all([listQuery.refetch(), profileQuery.refetch()]);
      setFeedback({ tone: "ok", text: `账单「${inv.invoice_no}」已完成${label}操作。` });
    } catch (err) {
      setQuickInvoiceTarget(null);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : `${label}失败。` });
    } finally {
      setInvoiceBusyId(null);
    }
  };

  const displayName = profileUser?.display_name ?? selectedRow?.name ?? "客户详情";
  const displayEmail =
    profileUser?.email ?? profileUser?.email_masked ?? selectedRow?.emailDisplay ?? "—";
  const displayState = (profileUser?.state ?? selectedRow?.state ?? "active").toLowerCase();
  const cnyBal = readBalanceMinor(profile?.credit_balances?.CNY, selectedRow?.creditCnyMinor ?? 0);
  const usdBal = readBalanceMinor(profile?.credit_balances?.USD, selectedRow?.creditUsdMinor ?? 0);

  return (
    <AdminShell
      title="客户管理"
      subtitle="查看客户资料、工作空间、余额流水与账单"
    >
      <div className="space-y-5">
        <MetaNote badge={isSuperAdmin ? "超级管理员" : "受控视图"}>
          {isSuperAdmin
            ? "超级管理员可查看完整邮箱，直接调整客户余额、修改空间 Slug 后缀与套餐档位。"
            : "客服与安全岗位默认查看脱敏邮箱；余额调整与套餐开通需超级管理员权限。"}
        </MetaNote>
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {/* 顶部搜索与筛选 */}
        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[280px]">
                <TextInput
                  type="search"
                  aria-label="搜索客户"
                  placeholder="搜姓名、邮箱或客户 ID…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
              <div className="w-[150px]">
                <Select
                  aria-label="筛选账号状态"
                  value={stateFilter}
                  onChange={(e) => {
                    setStateFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="active">正常</option>
                  <option value="pending">待验证</option>
                  <option value="suspended">已冻结</option>
                  <option value="closing">注销中</option>
                </Select>
              </div>
            </div>
            <div className="adm-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新列表
              </Button>
            </div>
          </div>
        </div>

        {/* 主从布局 */}
        <div
          className={
            filteredItems.length > 0 || selectedId
              ? "grid items-start gap-6 xl:grid-cols-[minmax(0,1.45fr)_minmax(420px,1.05fr)]"
              : ""
          }
        >
          {/* 客户列表 */}
          <section className="adm-ledger self-start">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                客户列表{filteredItems.length > 0 ? `（本页 ${filteredItems.length} 位）` : ""}
              </h2>
              {listQuery.isFetching && !listQuery.isLoading ? (
                <span className="text-xs text-[var(--muted)]">同步中…</span>
              ) : null}
            </div>

            {listQuery.isError ? (
              <div className="p-8">
                <EmptyState
                  kind={
                    listQuery.error instanceof StaffApiError && listQuery.error.status === 403
                      ? "forbidden"
                      : "error"
                  }
                  title="无法加载客户列表"
                  description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="p-4">
                <TableSkeleton rows={6} cols={5} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword || stateFilter ? "no-match" : "empty"}
                  title="暂无匹配客户"
                  description="请尝试调整搜索词或状态筛选条件。"
                />
              </div>
            ) : (
              <>
                <div className="adm-table-wrap">
                  <table className="lk-table adm-table w-full border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-[var(--muted)]">
                        <th className="px-3 py-2.5 font-semibold">客户 / 邮箱</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">状态</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">空间 / 套餐</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">可用余额</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">待付</th>
                        <th className="hidden whitespace-nowrap px-3 py-2.5 font-semibold 2xl:table-cell">注册时间</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {filteredItems.map((row) => {
                        const active = selectedId === row.id;
                        const st = USER_STATE_META[row.state] ?? {
                          label: row.state,
                          tone: "neutral" as const,
                        };
                        return (
                          <tr
                            key={row.id}
                            onClick={() => handleSelectCustomer(row)}
                            aria-selected={active}
                            data-selected={active ? "true" : undefined}
                            className={`cursor-pointer ${active ? "adm-row-selected" : "adm-row-hover"}`}
                          >
                            <td className="max-w-[200px] px-3 py-3 align-top">
                              <div className="truncate font-medium text-[var(--fg)]">{row.name}</div>
                              <div className="truncate text-xs text-[var(--muted)]">
                                {row.emailDisplay}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 align-top">
                              <StatusBadge tone={st.tone} label={st.label} />
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 align-top text-xs">
                              <div className="lk-tabular font-medium text-[var(--fg)]">
                                {row.workspaceCount} 个空间
                              </div>
                              <div className="text-[var(--muted)]">
                                {formatPlanTier(row.highestPlan)}
                              </div>
                            </td>
                            <td className="lk-tabular whitespace-nowrap px-2.5 py-3 align-top text-xs">
                              <div className="text-[var(--fg)]">
                                {formatMoney(row.creditCnyMinor, "CNY")}
                              </div>
                              <div className="text-[var(--muted)]">
                                {formatMoney(row.creditUsdMinor, "USD")}
                              </div>
                            </td>
                            <td className="lk-tabular whitespace-nowrap px-2.5 py-3 align-top text-xs">
                              {row.unpaidInvoices > 0 ? (
                                <StatusBadge
                                  tone="warn"
                                  label={`${row.unpaidInvoices} 笔`}
                                  dot={false}
                                />
                              ) : (
                                <span className="text-[var(--muted)]">0</span>
                              )}
                            </td>
                            <td className="lk-tabular hidden whitespace-nowrap px-3 py-3 align-top text-xs text-[var(--muted)] 2xl:table-cell">
                              {formatTime(row.createdAt)}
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

          {/* 右侧客户详情检查器 */}
          {filteredItems.length > 0 || selectedId ? (
            <aside className="adm-detail-pane adm-detail-sticky self-start">
              {!selectedId ? (
                <div className="py-10 text-center">
                  <p className="text-sm font-medium text-[var(--fg)]">选择左侧客户查看档案</p>
                  <p className="mt-1 text-xs text-[var(--muted)]">
                    查看名下空间、调整套餐与 Slug、管理余额与账单。
                  </p>
                </div>
              ) : (
                <>
                  {/* 头部摘要 */}
                  <div className="space-y-3 border-b border-[var(--line)] pb-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="truncate text-base font-semibold text-[var(--fg)]">
                            {displayName}
                          </h2>
                          <StatusBadge
                            tone={(USER_STATE_META[displayState]?.tone ?? "neutral")}
                            label={USER_STATE_META[displayState]?.label ?? displayState}
                          />
                        </div>
                        <p className="mt-0.5 truncate text-xs text-[var(--muted)]">{displayEmail}</p>
                        <p className="lk-mono mt-0.5 text-[11px] text-[var(--muted)]">{selectedId}</p>
                      </div>
                      {canFinance ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            void navigate({
                              to: "/invoices",
                              search: {
                                create: "1",
                                workspace_id: profileWorkspaces[0]?.id ?? "",
                              } as never,
                            })
                          }
                        >
                          <Icon name="create" size="inline" />
                          <span>新建账单</span>
                        </Button>
                      ) : null}
                    </div>

                    {/* 4 个轻页签 */}
                    <nav className="lk-subtabs flex gap-2" aria-label="客户详情页签">
                      {(
                        [
                          { id: "overview", label: "概览与操作" },
                          { id: "workspaces", label: `空间与套餐 (${profileWorkspaces.length})` },
                          { id: "invoices", label: `账单与交易 (${profileInvoices.length})` },
                          { id: "credits", label: `余额流水 (${profileLedger.length})` },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          className="lk-subtab whitespace-nowrap text-xs"
                          data-active={activeTab === tab.id ? "true" : undefined}
                          onClick={() => setActiveTab(tab.id)}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </nav>
                  </div>

                  <div>
                    {profileQuery.isLoading ? (
                      <DetailPanelSkeleton />
                    ) : profileQuery.isError ? (
                      <div className="py-6">
                        <EmptyState
                          kind={
                            profileQuery.error instanceof StaffApiError &&
                            profileQuery.error.status === 403
                              ? "forbidden"
                              : "error"
                          }
                          title="加载客户档案失败"
                          description={
                            profileQuery.error instanceof Error
                              ? profileQuery.error.message
                              : "无法读取客户 360° 档案，请重试。"
                          }
                          action={
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void profileQuery.refetch()}
                            >
                              重试
                            </Button>
                          }
                        />
                      </div>
                    ) : activeTab === "overview" ? (
                      <div className="space-y-5">
                        {/* 核心统计 */}
                        <dl className="adm-kv-list text-xs">
                          <div className="adm-kv-row text-xs">
                            <dt className="text-[var(--muted)]">可用余额（CNY / USD）</dt>
                            <dd className="lk-tabular font-semibold text-[var(--fg)]">
                              {formatMoney(cnyBal, "CNY")} · {formatMoney(usdBal, "USD")}
                            </dd>
                          </div>
                          <div className="adm-kv-row text-xs">
                            <dt className="text-[var(--muted)]">累计实付（CNY / USD）</dt>
                            <dd className="lk-tabular font-semibold text-[var(--fg)]">
                              {formatMoney(profile?.stats?.total_paid_cny_minor, "CNY")} ·{" "}
                              {formatMoney(profile?.stats?.total_paid_usd_minor, "USD")}
                            </dd>
                          </div>
                          <div className="adm-kv-row text-xs">
                            <dt className="text-[var(--muted)]">待付账单</dt>
                            <dd className="lk-tabular font-semibold text-[var(--fg)]">
                              {profile?.stats?.unpaid_invoices ?? selectedRow?.unpaidInvoices ?? 0} 笔
                            </dd>
                          </div>
                          <div className="adm-kv-row text-xs">
                            <dt className="text-[var(--muted)]">未结工单</dt>
                            <dd className="lk-tabular font-semibold text-[var(--fg)]">
                              {profile?.stats?.open_tickets ?? 0} 项
                            </dd>
                          </div>
                        </dl>

                        {/* 超管专属：手动增减余额 */}
                        {isSuperAdmin ? (
                          <form
                            className="space-y-3"
                            onSubmit={handleAdjustCredit}
                          >
                            <h3 className="text-sm font-semibold text-[var(--fg)]">手动增减余额</h3>
                            <div className="grid grid-cols-2 gap-2.5">
                              <Field label="币种">
                                {(props) => (
                                  <Select
                                    {...props}
                                    value={creditCurrency}
                                    onChange={(e) =>
                                      setCreditCurrency(e.target.value as "CNY" | "USD")
                                    }
                                  >
                                    <option value="CNY">CNY (¥)</option>
                                    <option value="USD">USD ($)</option>
                                  </Select>
                                )}
                              </Field>
                              <Field label="调整方向">
                                {(props) => (
                                  <Select
                                    {...props}
                                    value={creditDirection}
                                    onChange={(e) =>
                                      setCreditDirection(e.target.value as "add" | "deduct")
                                    }
                                  >
                                    <option value="add">增加余额 (+)</option>
                                    <option value="deduct">扣减余额 (-)</option>
                                  </Select>
                                )}
                              </Field>
                            </div>
                            <Field
                              label={`金额（${creditCurrency === "USD" ? "美元" : "元"}）`}
                              help={
                                creditMinorPreview > 0
                                  ? `精确换算：${creditDirection === "add" ? "+" : "-"}${creditMinorPreview} 最小单位（记入不可变流水）`
                                  : "按主单位输入，自动精确换算为分/美分"
                              }
                              required
                            >
                              {(props) => (
                                <TextInput
                                  {...props}
                                  type="number"
                                  step="0.01"
                                  min="0.01"
                                  value={creditMainAmount}
                                  onChange={(e) => setCreditMainAmount(e.target.value)}
                                  placeholder="例如：100.00"
                                />
                              )}
                            </Field>
                            <Field label="调整事由（必填）" required>
                              {(props) => (
                                <TextInput
                                  {...props}
                                  value={creditReason}
                                  onChange={(e) => setCreditReason(e.target.value)}
                                  placeholder="如：活动赠金、线下打款入账、误充值核减"
                                />
                              )}
                            </Field>
                            <Button
                              type="submit"
                              size="sm"
                              fullWidth
                              variant={creditDirection === "deduct" ? "danger" : "primary"}
                              pending={creditBusy}
                            >
                              确认{creditDirection === "add" ? "增加" : "扣减"}客户余额
                            </Button>
                          </form>
                        ) : null}

                        {/* 账号受控操作（仅 security / super_admin 可见） */}
                        {canSecurity ? (
                        <form
                          className="space-y-3 border-t border-[var(--line)] pt-4"
                          onSubmit={handleUserActionSubmit}
                        >
                          <h3 className="text-sm font-semibold text-[var(--fg)]">账号受控操作</h3>
                          <Field label="操作类型" required>
                            {(props) => (
                              <Select
                                {...props}
                                value={userAction}
                                onChange={(e) =>
                                  setUserAction(
                                    e.target.value as
                                      | "freeze"
                                      | "restore"
                                      | "verify_email"
                                      | "update"
                                      | "delete",
                                  )
                                }
                              >
                                <option value="freeze">冻结账号</option>
                                <option value="restore">解冻恢复</option>
                                {isSuperAdmin ? (
                                  <>
                                    <option value="verify_email">人工验证邮箱</option>
                                    <option value="update">修改显示名称</option>
                                    <option value="delete">注销并删除账号</option>
                                  </>
                                ) : null}
                              </Select>
                            )}
                          </Field>
                          {userAction === "update" ? (
                            <Field label="新显示名称" required>
                              {(props) => (
                                <TextInput
                                  {...props}
                                  value={editName}
                                  onChange={(e) => setEditName(e.target.value)}
                                  maxLength={80}
                                />
                              )}
                            </Field>
                          ) : null}
                          <Field label="操作事由（必填，记入审计）" required>
                            {(props) => (
                              <TextArea
                                {...props}
                                rows={2}
                                value={actionReason}
                                onChange={(e) => setActionReason(e.target.value)}
                                placeholder="说明操作原因…"
                              />
                            )}
                          </Field>
                          <Button
                            type="submit"
                            size="sm"
                            fullWidth
                            variant={
                              userAction === "freeze" || userAction === "delete"
                                ? "danger"
                                : "primary"
                            }
                            pending={busy}
                          >
                            {userAction === "delete" ? "注销删除（二次确认）" : "提交账号操作"}
                          </Button>
                        </form>
                        ) : null}
                      </div>
                    ) : activeTab === "workspaces" ? (
                      <div className="divide-y divide-[var(--line)]">
                        {profileWorkspaces.length === 0 ? (
                          <p className="py-8 text-center text-xs text-[var(--muted)]">
                            该客户暂未创建或加入任何工作空间。
                          </p>
                        ) : (
                          profileWorkspaces.map((ws) => {
                            const isEditingSlug =
                              editingWsId === ws.id && editingWsMode === "slug";
                            const isEditingPlan =
                              editingWsId === ws.id && editingWsMode === "plan";
                            const isPersonal =
                              typeof ws.is_personal === "boolean"
                                ? ws.is_personal
                                : ws.kind !== "team";
                            const planExpiresAt = ws.plan_expires_at ?? ws.expires_at;
                            const usage = ws.usage;
                            const hasRealUsage =
                              usage &&
                              (typeof usage.resources_count === "number" ||
                                typeof usage.active_links === "number" ||
                                typeof usage.files_count === "number" ||
                                typeof usage.bio_count === "number" ||
                                typeof usage.domains_count === "number" ||
                                typeof usage.storage_bytes === "number" ||
                                typeof usage.members_count === "number");
                            const resUsed = usage?.resources_used ?? usage?.resources_count ?? 0;
                            const resLimit = usage?.resources_limit ?? 0;
                            return (
                              <div
                                key={ws.id}
                                className="space-y-3 py-4 first:pt-0 last:pb-0"
                              >
                                <div className="flex flex-nowrap items-start justify-between gap-3">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-nowrap items-center gap-1.5">
                                      <span className="truncate font-semibold text-[var(--fg)]">
                                        {ws.name}
                                      </span>
                                      <StatusBadge
                                        tone="neutral"
                                        label={isPersonal ? "个人" : "团队"}
                                        dot={false}
                                      />
                                      <StatusBadge
                                        tone="brand"
                                        label={formatPlanTier(ws.plan_tier)}
                                        dot={false}
                                      />
                                    </div>
                                    <div className="lk-mono mt-1 truncate text-xs text-[var(--muted)]">
                                      /{ws.slug}
                                    </div>
                                    {planExpiresAt ? (
                                      <div className="lk-tabular mt-0.5 text-[11px] text-[var(--muted)]">
                                        到期：{formatTime(planExpiresAt)}
                                      </div>
                                    ) : null}
                                  </div>
                                  {isSuperAdmin ? (
                                    <div className="flex shrink-0 flex-nowrap gap-1.5">
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => {
                                          setEditingWsId(ws.id);
                                          setEditingWsMode(isEditingSlug ? null : "slug");
                                          setWsSlugDraft(ws.slug);
                                          setWsSlugReason("");
                                        }}
                                      >
                                        修改 Slug
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => {
                                          setEditingWsId(ws.id);
                                          setEditingWsMode(isEditingPlan ? null : "plan");
                                          setWsPlanTier(ws.plan_tier ?? "pro");
                                          setWsPlanMode("extend");
                                          setWsPlanExpiresAt("");
                                          setWsPlanReason("");
                                        }}
                                      >
                                        调整套餐
                                      </Button>
                                    </div>
                                  ) : null}
                                </div>

                                {hasRealUsage ? (
                                  <div className="lk-tabular flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-[var(--muted)]">
                                    <span>资源 {usage.resources_count ?? 0}</span>
                                    <span>活跃短链 {usage.active_links ?? 0}</span>
                                    <span>文件 {usage.files_count ?? 0}</span>
                                    <span>主页 {usage.bio_count ?? 0}</span>
                                    <span>域名 {usage.domains_count ?? 0}</span>
                                    <span>成员 {usage.members_count ?? 0}</span>
                                    <span>存储 {formatBytesReadable(usage.storage_bytes)}</span>
                                  </div>
                                ) : null}

                                {typeof resLimit === "number" && resLimit > 0 ? (
                                  <QuotaBar
                                    label="资源用量"
                                    used={resUsed}
                                    limit={resLimit}
                                  />
                                ) : null}

                                {isEditingSlug ? (
                                  <div className="space-y-2.5 border-t border-[var(--line)] pt-3">
                                    <Field
                                      label="新 Slug 后缀"
                                      help="3–50 位小写字母/数字/连字符，全局唯一，不可首尾为连字符"
                                      required
                                    >
                                      {(props) => (
                                        <TextInput
                                          {...props}
                                          maxLength={50}
                                          className="font-mono"
                                          value={wsSlugDraft}
                                          onChange={(e) =>
                                            setWsSlugDraft(e.target.value.toLowerCase())
                                          }
                                        />
                                      )}
                                    </Field>
                                    <Field label="变更事由" optional>
                                      {(props) => (
                                        <TextInput
                                          {...props}
                                          value={wsSlugReason}
                                          onChange={(e) => setWsSlugReason(e.target.value)}
                                          placeholder="如：为客户自定义专属短链后缀"
                                        />
                                      )}
                                    </Field>
                                    <div className="flex justify-end gap-2">
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => setEditingWsMode(null)}
                                      >
                                        取消
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        pending={wsBusy}
                                        onClick={() => void handleWorkspaceSaveSlug(ws.id)}
                                      >
                                        保存 Slug
                                      </Button>
                                    </div>
                                  </div>
                                ) : null}

                                {isEditingPlan ? (
                                  <div className="space-y-2.5 border-t border-[var(--line)] pt-3">
                                    <div className="grid grid-cols-2 gap-2.5">
                                      <Field label="目标套餐档位">
                                        {(props) => (
                                          <Select
                                            {...props}
                                            value={wsPlanTier}
                                            onChange={(e) => setWsPlanTier(e.target.value)}
                                          >
                                            <option value="free">免费版</option>
                                            <option value="lite">轻量版</option>
                                            <option value="pro">专业版</option>
                                            <option value="business">商业版</option>
                                            <option value="enterprise">企业定制版</option>
                                          </Select>
                                        )}
                                      </Field>
                                      <Field label="开通模式">
                                        {(props) => (
                                          <Select
                                            {...props}
                                            value={wsPlanMode}
                                            onChange={(e) =>
                                              setWsPlanMode(
                                                e.target.value as "extend" | "replace",
                                              )
                                            }
                                          >
                                            <option value="extend">人工授予/顺延</option>
                                            <option value="replace">直接覆盖变更</option>
                                          </Select>
                                        )}
                                      </Field>
                                    </div>
                                    <Field label="到期日期（可选）" optional>
                                      {(props) => (
                                        <TextInput
                                          {...props}
                                          type="datetime-local"
                                          value={wsPlanExpiresAt}
                                          onChange={(e) => setWsPlanExpiresAt(e.target.value)}
                                        />
                                      )}
                                    </Field>
                                    <Field label="变更事由" optional>
                                      {(props) => (
                                        <TextInput
                                          {...props}
                                          value={wsPlanReason}
                                          onChange={(e) => setWsPlanReason(e.target.value)}
                                          placeholder="如：大客户线下签约开通"
                                        />
                                      )}
                                    </Field>
                                    <div className="flex justify-end gap-2">
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => setEditingWsMode(null)}
                                      >
                                        取消
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        pending={wsBusy}
                                        onClick={() => void handleWorkspaceSavePlan(ws.id)}
                                      >
                                        确认开通/调整
                                      </Button>
                                    </div>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                      </div>
                    ) : activeTab === "invoices" ? (
                      <div className="divide-y divide-[var(--line)]">
                        {profileInvoices.length === 0 ? (
                          <p className="py-8 text-center text-xs text-[var(--muted)]">
                            该客户暂无账单记录。
                          </p>
                        ) : (
                          profileInvoices.map((inv) => {
                            const st = INVOICE_STATE_ZH[inv.status.toLowerCase()] ?? {
                              label: inv.status,
                              tone: "neutral" as const,
                            };
                            const unpaid = ["unpaid", "pending", "overdue", "open"].includes(
                              inv.status.toLowerCase(),
                            );
                            return (
                              <div
                                key={inv.id}
                                className="space-y-2 py-3.5 text-xs first:pt-0 last:pb-0"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="lk-mono font-semibold text-[var(--fg)]">
                                    {inv.invoice_no}
                                  </span>
                                  <StatusBadge tone={st.tone} label={st.label} />
                                </div>
                                {inv.summary || inv.workspace_name || inv.workspace_slug ? (
                                  <div className="text-[var(--muted)]">
                                    {inv.summary || `空间：${inv.workspace_name || inv.workspace_slug}`}
                                  </div>
                                ) : null}
                                <div className="lk-tabular flex flex-wrap items-center justify-between gap-2 text-[var(--muted)]">
                                  <span>
                                    金额：{formatMoney(inv.amount_minor, inv.currency)}
                                    {(inv.credit_applied_minor ?? 0) > 0
                                      ? ` · 抵扣 ${formatMoney(inv.credit_applied_minor, inv.currency)}`
                                      : ""}
                                  </span>
                                  <span>到期：{formatTime(inv.due_at)}</span>
                                </div>
                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  {canFinance ? (
                                    <Link
                                      to="/invoices"
                                      search={{ invoice_id: inv.id } as never}
                                      className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                                    >
                                      前往详情
                                    </Link>
                                  ) : null}
                                  {unpaid && isSuperAdmin ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      pending={invoiceBusyId === inv.id}
                                      onClick={() => openQuickInvoiceConfirm(inv, "waive")}
                                    >
                                      免单
                                    </Button>
                                  ) : null}
                                  {unpaid && (isSuperAdmin || role === "finance") ? (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="text-[var(--tone-red-fg)] hover:text-[var(--tone-red-fg)]"
                                      pending={invoiceBusyId === inv.id}
                                      onClick={() => openQuickInvoiceConfirm(inv, "cancel")}
                                    >
                                      取消
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {profileLedger.length === 0 ? (
                          <p className="py-8 text-center text-xs text-[var(--muted)]">
                            暂无余额变动流水记录。
                          </p>
                        ) : (
                          <div className="adm-table-wrap">
                            <table className="lk-table w-full min-w-[440px] border-collapse text-xs">
                              <thead>
                                <tr className="border-b border-[var(--line)] text-left text-[var(--muted)]">
                                  <th className="py-2 pr-2 font-semibold">时间</th>
                                  <th className="px-2 py-2 font-semibold">变动 / 结余</th>
                                  <th className="px-2 py-2 font-semibold">类型</th>
                                  <th className="py-2 pl-2 font-semibold">事由</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-[var(--line)]">
                                {profileLedger.map((entry) => {
                                  const positive = entry.delta_minor >= 0;
                                  return (
                                    <tr key={entry.id}>
                                      <td className="lk-tabular whitespace-nowrap py-2.5 pr-2 text-[var(--muted)]">
                                        {formatTime(entry.created_at)}
                                      </td>
                                      <td className="lk-tabular whitespace-nowrap px-2 py-2.5">
                                        <div
                                          className={
                                            positive
                                              ? "font-semibold text-[var(--tone-green-fg)]"
                                              : "font-semibold text-[var(--tone-red-fg)]"
                                          }
                                        >
                                          {positive ? "+" : "-"}
                                          {formatMoney(Math.abs(entry.delta_minor), entry.currency)}
                                        </div>
                                        <div className="text-[11px] text-[var(--muted)]">
                                          余 {formatMoney(entry.balance_after_minor, entry.currency)}
                                        </div>
                                      </td>
                                      <td className="whitespace-nowrap px-2 py-2.5 text-[var(--fg)]">
                                        {LEDGER_KIND_ZH[entry.kind] ?? entry.kind}
                                      </td>
                                      <td className="min-w-[120px] py-2.5 pl-2 text-[var(--muted)]">
                                        {entry.reason || "—"}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title="确认注销并删除客户账号"
        targetName={displayName}
        description="该操作不可逆，将立即吊销会话并清理账号关联状态，操作记录写入安全审计。"
        reversible={false}
        confirmLabel="确认注销删除"
        tone="danger"
        pending={busy}
        onConfirm={() => void executeUserAction()}
      />

      <ConfirmDialog
        open={Boolean(quickInvoiceTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setQuickInvoiceTarget(null);
            setQuickInvoiceReason("");
            setQuickInvoiceReasonErr(undefined);
          }
        }}
        title={
          quickInvoiceTarget?.action === "waive"
            ? "确认执行账单免单"
            : "确认取消并作废账单"
        }
        targetName={quickInvoiceTarget?.inv.invoice_no}
        description={
          quickInvoiceTarget?.action === "waive"
            ? "账单将直接标记为已免单，且关联套餐权益会自动开通。操作不可撤销并记入审计。"
            : "取消后客户无法再支付此账单；若已使用账户余额抵扣，系统将自动释放并退回客户余额。"
        }
        impact={
          <div className="pt-1">
            <Field label="操作原因（必填，记入审计）" required error={quickInvoiceReasonErr}>
              {(props) => (
                <TextArea
                  {...props}
                  rows={2}
                  value={quickInvoiceReason}
                  onChange={(e) => {
                    setQuickInvoiceReason(e.target.value);
                    if (quickInvoiceReasonErr) setQuickInvoiceReasonErr(undefined);
                  }}
                  placeholder={
                    quickInvoiceTarget?.action === "waive"
                      ? "如：合作渠道测试、客诉补偿…"
                      : "如：客户重复下单、核对后作废…"
                  }
                />
              )}
            </Field>
          </div>
        }
        reversible={false}
        confirmLabel={quickInvoiceTarget?.action === "waive" ? "确认免单" : "确认取消账单"}
        tone={quickInvoiceTarget?.action === "waive" ? "default" : "danger"}
        pending={Boolean(quickInvoiceTarget && invoiceBusyId === quickInvoiceTarget.inv.id)}
        onConfirm={() => void executeQuickInvoiceAction()}
      />
    </AdminShell>
  );
}
