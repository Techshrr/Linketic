import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Icon,
  Select,
  StatusBadge,
  TableSkeleton,
  TextArea,
  TextInput,
  X,
  useFeedback,
} from "@linketic/ui";
import { AdminShell } from "../components/AdminShell";
import { MetaNote } from "../components/MetaNote";
import { useStaffAuth } from "../lib/staffAuth";
import { StaffApiError, staffFetch } from "../lib/staffClient";

export interface InvoiceLineItem {
  description: string;
  quantity: number;
  unit_price_minor: number;
  amount_minor?: number;
}

export interface InvoiceRefundRecord {
  id: string;
  amount_minor: number;
  destination?: "original" | "credit" | string;
  status?: string;
  reason?: string;
  request_id?: string;
  created_at?: string;
}

export interface StaffInvoiceRecord {
  id: string;
  invoice_no: string;
  user_id?: string;
  customer_name?: string;
  customer_email?: string;
  workspace_id?: string;
  workspace_name?: string;
  invoice_type: string;
  currency: string;
  subtotal_minor: number;
  discount_minor: number;
  credit_applied_minor: number;
  amount_minor: number;
  paid_minor: number;
  refunded_minor: number;
  payment_method: string;
  promo_slug?: string;
  status: string;
  notes?: string;
  waive_reason?: string;
  waived_by?: string;
  created_at: string;
  due_at?: string;
  paid_at?: string;
  cancelled_at?: string;
  items: InvoiceLineItem[];
  refunds?: InvoiceRefundRecord[];
}

interface WorkspaceOption {
  id: string;
  label: string;
  facts?: Record<string, string>;
}

const INVOICE_STATUS_META: Record<
  string,
  { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }
> = {
  unpaid: { label: "待付", tone: "warn" },
  pending: { label: "待付", tone: "warn" },
  open: { label: "待付", tone: "warn" },
  overdue: { label: "逾期", tone: "danger" },
  paid: { label: "已支付", tone: "ok" },
  waived: { label: "已免单", tone: "brand" },
  cancelled: { label: "已取消", tone: "neutral" },
  canceled: { label: "已取消", tone: "neutral" },
  void: { label: "已取消", tone: "neutral" },
  partially_refunded: { label: "部分退款", tone: "warn" },
  refunded: { label: "已全额退款", tone: "neutral" },
};

const INVOICE_TYPE_LABEL: Record<string, string> = {
  plan: "套餐",
  topup: "充值",
  manual: "人工",
};

const PAYMENT_METHOD_LABEL: Record<string, string> = {
  stripe: "Stripe",
  alipay: "支付宝",
  wechat: "微信支付",
  bank_transfer: "银行转账",
  credit: "账户余额",
  manual: "线下入账",
  sandbox: "沙箱模拟",
  waived: "管理员免单",
};

function getStatusMeta(status: string | undefined) {
  const key = (status ?? "").toLowerCase();
  return INVOICE_STATUS_META[key] ?? { label: status || "未知", tone: "neutral" as const };
}

function getTypeLabel(t: string | undefined) {
  const key = (t ?? "plan").toLowerCase();
  return INVOICE_TYPE_LABEL[key] ?? t ?? "套餐";
}

function getPaymentMethodLabel(method: string | undefined) {
  if (!method) return "—";
  const key = method.toLowerCase();
  return PAYMENT_METHOD_LABEL[key] ?? method;
}

function formatMoney(minor: number, currency: string): string {
  const cur = (currency || "CNY").trim().toUpperCase();
  const sym = cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${cur} `;
  return `${sym}${(Number(minor || 0) / 100).toLocaleString("zh-CN", {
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

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rf-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function parseMainUnitToMinor(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

/**
 * 兼容旧版 StaffRow 与新版完整 WHMCS 账单对象格式，确保平稳过渡。
 */
function normalizeInvoice(raw: Record<string, unknown>): StaffInvoiceRecord {
  const facts =
    raw.facts && typeof raw.facts === "object"
      ? (raw.facts as Record<string, string>)
      : {};
  const toNum = (v: unknown, fallback = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const currency = String(raw.currency ?? facts.currency ?? "CNY").toUpperCase();
  const amountMinor = toNum(raw.amount_minor ?? facts.amount_minor, 0);
  const subtotalMinor = toNum(raw.subtotal_minor ?? facts.subtotal_minor, amountMinor);
  const discountMinor = toNum(raw.discount_minor ?? facts.discount_minor, 0);
  const creditAppliedMinor = toNum(raw.credit_applied_minor ?? facts.credit_applied_minor, 0);
  const status = String(raw.status ?? raw.state ?? "unpaid").toLowerCase();
  const paidMinorDefault =
    status === "paid" || status === "partially_refunded" || status === "refunded"
      ? amountMinor
      : 0;
  const paidMinor = toNum(raw.paid_minor ?? facts.paid_minor, paidMinorDefault);
  const refundedMinor = toNum(raw.refunded_minor ?? facts.refunded_minor, 0);

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: InvoiceLineItem[] = rawItems.map((it) => {
    const obj = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
    const qty = Math.max(1, toNum(obj.quantity ?? obj.qty, 1));
    const unitMinor = toNum(obj.unit_price_minor ?? obj.amount_minor, 0);
    return {
      description: String(obj.description ?? obj.name ?? obj.label ?? "账单项目"),
      quantity: qty,
      unit_price_minor: unitMinor,
      amount_minor: toNum(obj.amount_minor, qty * unitMinor),
    };
  });

  const rawRefunds = Array.isArray(raw.refunds) ? raw.refunds : [];
  const refunds: InvoiceRefundRecord[] = rawRefunds.map((r) => {
    const obj = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const rawDest = typeof obj.destination === "string" ? obj.destination.trim().toLowerCase() : "";
    return {
      id: String(obj.id ?? ""),
      amount_minor: toNum(obj.amount_minor, 0),
      destination: rawDest === "credit" || rawDest === "original" ? rawDest : "original",
      status: typeof obj.status === "string" ? obj.status : "succeeded",
      reason: typeof obj.reason === "string" ? obj.reason : "",
      request_id: typeof obj.request_id === "string" ? obj.request_id : "",
      created_at: typeof obj.created_at === "string" ? obj.created_at : "",
    };
  });

  return {
    id: String(raw.id ?? ""),
    invoice_no: String(raw.invoice_no ?? facts.invoice_no ?? raw.label ?? raw.id ?? ""),
    user_id: typeof raw.user_id === "string" ? raw.user_id : facts.user_id,
    customer_name: String(raw.customer_name ?? raw.user_name ?? facts.customer_name ?? ""),
    customer_email: String(
      raw.customer_email ?? raw.user_email ?? facts.customer_email ?? facts.email ?? facts.email_masked ?? "",
    ),
    workspace_id: typeof raw.workspace_id === "string" ? raw.workspace_id : facts.workspace_id,
    workspace_name: String(raw.workspace_name ?? facts.workspace ?? facts.workspace_name ?? ""),
    invoice_type: String(raw.invoice_type ?? facts.invoice_type ?? "plan"),
    currency,
    subtotal_minor: subtotalMinor,
    discount_minor: discountMinor,
    credit_applied_minor: creditAppliedMinor,
    amount_minor: amountMinor,
    paid_minor: paidMinor,
    refunded_minor: refundedMinor,
    payment_method: String(raw.payment_method ?? facts.payment_method ?? ""),
    promo_slug: typeof raw.promo_slug === "string" ? raw.promo_slug : facts.promo_slug,
    status,
    notes: typeof raw.notes === "string" ? raw.notes : facts.notes,
    waive_reason: typeof raw.waive_reason === "string" ? raw.waive_reason : facts.waive_reason,
    waived_by: typeof raw.waived_by === "string" ? raw.waived_by : undefined,
    created_at: String(raw.created_at ?? raw.updated_at ?? ""),
    due_at: typeof raw.due_at === "string" ? raw.due_at : facts.due_at,
    paid_at: typeof raw.paid_at === "string" ? raw.paid_at : facts.paid_at,
    cancelled_at: typeof raw.cancelled_at === "string" ? raw.cancelled_at : undefined,
    items,
    refunds,
  };
}

export function InvoicesAdminPage() {
  const { staff, role } = useStaffAuth();
  const isSuperAdmin = role === "super_admin";
  const canFinance = isSuperAdmin || role === "finance";
  const search = useSearch({ strict: false }) as {
    create?: string;
    workspace_id?: string;
    invoice_id?: string;
  };

  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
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

  const [selected, setSelected] = useState<StaffInvoiceRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeActionTab, setActiveActionTab] = useState<
    "refund" | "waive" | "mark_paid" | "cancel"
  >("refund");

  // 退款表单（按主单位输入）
  const [refundMainUnit, setRefundMainUnit] = useState("");
  const [refundDest, setRefundDest] = useState<"original" | "credit">("original");
  const [refundReason, setRefundReason] = useState("");
  const [refundReqId, setRefundReqId] = useState(() => createIdempotencyKey());
  const [confirmRefundOpen, setConfirmRefundOpen] = useState(false);

  // 免单表单
  const [waiveReason, setWaiveReason] = useState("");
  const [confirmWaiveOpen, setConfirmWaiveOpen] = useState(false);

  // 手动入账表单
  const [markPaidMethod, setMarkPaidMethod] = useState("bank_transfer");
  const [markPaidRef, setMarkPaidRef] = useState("");
  const [markPaidNote, setMarkPaidNote] = useState("");

  // 取消账单表单
  const [cancelReason, setCancelReason] = useState("");
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  // 新建账单弹窗
  const [createOpen, setCreateOpen] = useState(false);
  const [newWsId, setNewWsId] = useState("");
  const [newCurrency, setNewCurrency] = useState<"CNY" | "USD">("CNY");
  const [newDueDays, setNewDueDays] = useState("7");
  const [newNotes, setNewNotes] = useState("");
  const [newSendEmail, setNewSendEmail] = useState(true);
  const [newItems, setNewItems] = useState<
    Array<{ description: string; quantity: string; unitPrice: string }>
  >([{ description: "", quantity: "1", unitPrice: "" }]);
  const [creating, setCreating] = useState(false);

  const [busy, setBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [feedback, setFeedback] = useFeedback<{ tone: "ok" | "warn" | "danger"; text: string }>();

  // 响应 URL query 参数（严格门禁 canFinance，防止非财务角色弹出新建窗）
  useEffect(() => {
    if (canFinance && search.create === "1") {
      if (search.workspace_id) setNewWsId(search.workspace_id);
      setCreateOpen(true);
    }
  }, [canFinance, search.create, search.workspace_id]);

  // 新建账单弹窗支持 Escape 键关闭
  useEffect(() => {
    if (!createOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setCreateOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createOpen]);

  const listQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "invoices", cursor ?? "", statusFilter, typeFilter, debouncedKeyword],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (cursor) qs.set("cursor", cursor);
      if (statusFilter) qs.set("status", statusFilter);
      if (typeFilter) qs.set("invoice_type", typeFilter);
      if (debouncedKeyword) qs.set("q", debouncedKeyword);
      const url = qs.toString()
        ? `/api/v1/staff/invoices?${qs.toString()}`
        : "/api/v1/staff/invoices";
      const res = await staffFetch<{ items: Record<string, unknown>[]; next_cursor?: string | null }>(url);
      return {
        items: (res.items ?? []).map(normalizeInvoice),
        next_cursor: res.next_cursor ?? null,
      };
    },
    enabled: Boolean(staff),
  });

  const workspacesQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "workspaces-options"],
    queryFn: async () => {
      const res = await staffFetch<{ items: WorkspaceOption[] }>("/api/v1/staff/workspaces");
      return res.items ?? [];
    },
    enabled: Boolean(staff) && createOpen,
    staleTime: 60_000,
  });

  const allItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next_cursor ?? null;

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allItems.filter((inv) => {
      if (statusFilter && inv.status.toLowerCase() !== statusFilter.toLowerCase()) return false;
      if (typeFilter && inv.invoice_type.toLowerCase() !== typeFilter.toLowerCase()) return false;
      if (!q) return true;
      return (
        inv.invoice_no.toLowerCase().includes(q) ||
        inv.id.toLowerCase().includes(q) ||
        (inv.customer_name ?? "").toLowerCase().includes(q) ||
        (inv.customer_email ?? "").toLowerCase().includes(q) ||
        (inv.workspace_name ?? "").toLowerCase().includes(q)
      );
    });
  }, [allItems, keyword, statusFilter, typeFilter]);

  const pickDefaultActionTab = (inv: StaffInvoiceRecord): "refund" | "waive" | "mark_paid" | "cancel" => {
    const unpaid = ["unpaid", "pending", "open", "overdue"].includes(inv.status.toLowerCase());
    if (unpaid) return isSuperAdmin ? "waive" : "mark_paid";
    const canRefund =
      ["paid", "partially_refunded"].includes(inv.status.toLowerCase()) &&
      Math.max(0, inv.amount_minor - inv.refunded_minor) > 0;
    if (canRefund) return "refund";
    return isSuperAdmin ? "waive" : "mark_paid";
  };

  const loadDetail = async (
    id: string,
    fallback?: StaffInvoiceRecord,
    applyDefaultTab = false,
  ) => {
    if (fallback) setSelected(fallback);
    setDetailLoading(true);
    try {
      const raw = await staffFetch<Record<string, unknown>>(
        `/api/v1/staff/invoices/${encodeURIComponent(id)}`,
      );
      const fresh = normalizeInvoice(raw);
      setSelected(fresh);
      if (applyDefaultTab) {
        setActiveActionTab(pickDefaultActionTab(fresh));
      }
      return fresh;
    } catch (err) {
      setFeedback({
        tone: "warn",
        text: `详情同步失败，当前展示列表快照（${err instanceof Error ? err.message : "请稍后重试"}）。`,
      });
      return fallback ?? null;
    } finally {
      setDetailLoading(false);
    }
  };

  useEffect(() => {
    if (search.invoice_id && search.invoice_id !== selected?.id) {
      void loadDetail(search.invoice_id, undefined, true);
    }
  }, [search.invoice_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSelectInvoice = (inv: StaffInvoiceRecord) => {
    setSelected(inv);
    setFeedback(null);
    setRefundMainUnit("");
    setRefundReason("");
    setRefundReqId(createIdempotencyKey());
    setWaiveReason("");
    setMarkPaidMethod("bank_transfer");
    setMarkPaidRef("");
    setMarkPaidNote("");
    setCancelReason("");
    setActiveActionTab(pickDefaultActionTab(inv));
    void loadDetail(inv.id, inv);
  };

  const refundMinorPreview = parseMainUnitToMinor(refundMainUnit);
  const selectedIsTopup = selected?.invoice_type?.toLowerCase() === "topup";
  const selectedCashPaidMinor = selected
    ? selected.paid_minor === 0 && selected.credit_applied_minor === 0 && selected.amount_minor > 0
      ? selected.amount_minor
      : Math.max(0, selected.paid_minor)
    : 0;
  const selectedIsCreditOnly = selected
    ? selectedCashPaidMinor === 0 && selected.credit_applied_minor > 0
    : false;
  const selectedIsMixedPay = selected
    ? selectedCashPaidMinor > 0 && selected.credit_applied_minor > 0
    : false;
  const activeRefunds = selected?.refunds
    ? selected.refunds.filter(
        (r) => r.status !== "failed" && r.status !== "superseded",
      )
    : [];
  const selectedAlreadyCreditRefundedMinor = activeRefunds
    .filter((r) => r.destination === "credit")
    .reduce((sum, r) => sum + Number(r.amount_minor || 0), 0);
  const selectedAlreadyOrigRefundedMinor = selected?.refunds?.length
    ? activeRefunds
        .filter((r) => r.destination !== "credit")
        .reduce((sum, r) => sum + Number(r.amount_minor || 0), 0)
    : selected
      ? Math.max(0, selected.refunded_minor - selectedAlreadyCreditRefundedMinor)
      : 0;
  const selectedCashRefundLimit = Math.max(
    0,
    selectedCashPaidMinor - selectedAlreadyOrigRefundedMinor,
  );
  const selectedRemainingMinor = selected
    ? Math.max(0, selected.amount_minor - selected.refunded_minor)
    : 0;
  const selectedActiveRefundLimit =
    refundDest === "original" && !selectedIsCreditOnly
      ? Math.min(selectedRemainingMinor, selectedCashRefundLimit)
      : selectedRemainingMinor;
  const selectedUnitLabel = selected?.currency === "USD" ? "美元" : "元";
  const selectedIsUnpaid = selected
    ? ["unpaid", "pending", "open", "overdue"].includes(selected.status)
    : false;
  const selectedCanRefund = selected
    ? ["paid", "partially_refunded"].includes(selected.status) && selectedRemainingMinor > 0
    : false;

  // 选中充值账单或全余额支付账单时自动切换合法退款去向，防误提交非法组合
  useEffect(() => {
    if (!selected) return;
    if (selectedIsTopup && refundDest === "credit") {
      setRefundDest("original");
    } else if (selectedIsCreditOnly && refundDest === "original") {
      setRefundDest("credit");
    }
  }, [selected, selectedIsTopup, selectedIsCreditOnly, refundDest]);

  const newInvoiceTotalMinor = useMemo(() => {
    return newItems.reduce((sum, row) => {
      const qty = Math.max(1, Math.floor(Number(row.quantity) || 1));
      const unitMinor = parseMainUnitToMinor(row.unitPrice);
      return sum + qty * unitMinor;
    }, 0);
  }, [newItems]);

  const handleCreateInvoice = async (e: FormEvent) => {
    e.preventDefault();
    if (!newWsId.trim()) {
      setFeedback({ tone: "warn", text: "请选择或填写所属工作空间 ID。" });
      return;
    }
    const validLines = newItems
      .map((line) => ({
        description: line.description.trim(),
        quantity: Math.max(1, Math.floor(Number(line.quantity) || 1)),
        unit_price_minor: parseMainUnitToMinor(line.unitPrice),
      }))
      .filter((line) => line.description && line.unit_price_minor > 0);
    if (validLines.length === 0) {
      setFeedback({ tone: "warn", text: "请至少填写一条有效明细行（名称非空且单价大于 0）。" });
      return;
    }
    const dueDaysNum = Math.max(1, Math.min(90, Math.floor(Number(newDueDays) || 7)));
    setCreating(true);
    setFeedback(null);
    try {
      const created = await staffFetch<Record<string, unknown>>("/api/v1/staff/invoices", {
        method: "POST",
        body: JSON.stringify({
          workspace_id: newWsId.trim(),
          currency: newCurrency,
          items: validLines,
          due_days: dueDaysNum,
          notes: newNotes.trim(),
          send_email: newSendEmail,
        }),
      });
      setCreateOpen(false);
      setNewNotes("");
      setNewItems([{ description: "", quantity: "1", unitPrice: "" }]);
      await listQuery.refetch();
      const norm = normalizeInvoice(created);
      if (norm.id) setSelected(norm);
      setFeedback({
        tone: "ok",
        text: `已创建新账单「${norm.invoice_no}」${newSendEmail ? "，并已推送账单通知邮件" : ""}。`,
      });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "新建账单失败。" });
    } finally {
      setCreating(false);
    }
  };

  const handleRefund = (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    if (refundMinorPreview <= 0) {
      setFeedback({ tone: "warn", text: `请输入大于 0 的退款金额（${selectedUnitLabel}）。` });
      return;
    }
    if (refundMinorPreview > selectedRemainingMinor) {
      setFeedback({
        tone: "warn",
        text: `退款金额超出剩余可退上限（${formatMoney(selectedRemainingMinor, selected.currency)}）。`,
      });
      return;
    }
    if (refundDest === "original" && refundMinorPreview > selectedCashRefundLimit) {
      setFeedback({
        tone: "warn",
        text: `原路退款累计金额不能超过外部实付剩余上限（${formatMoney(selectedCashRefundLimit, selected.currency)}）；若需退回抵扣部分，请选择「退回账户余额」。`,
      });
      return;
    }
    if (!refundReason.trim()) {
      setFeedback({ tone: "warn", text: "请填写退款原因（记入审计）。" });
      return;
    }
    setConfirmRefundOpen(true);
  };

  const executeRefund = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/refund`, {
        method: "POST",
        body: JSON.stringify({
          amount_minor: refundMinorPreview,
          destination: refundDest,
          request_id: refundReqId,
          reason: refundReason.trim(),
        }),
      });
      setConfirmRefundOpen(false);
      setRefundMainUnit("");
      setRefundReason("");
      setRefundReqId(createIdempotencyKey());
      await listQuery.refetch();
      await loadDetail(selected.id);
      setFeedback({
        tone: "ok",
        text:
          refundDest === "credit"
            ? "退款已转入客户账户余额并记录审计。"
            : "原路退款请求已提交并记录审计。",
      });
    } catch (err) {
      setConfirmRefundOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "退款失败，请稍后重试。" });
    } finally {
      setBusy(false);
    }
  };

  const executeWaive = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/actions`, {
        method: "POST",
        body: JSON.stringify({ action: "waive", reason: waiveReason.trim() }),
      });
      setConfirmWaiveOpen(false);
      setWaiveReason("");
      await listQuery.refetch();
      await loadDetail(selected.id);
      setFeedback({ tone: "ok", text: `账单「${selected.invoice_no}」已免单，对应套餐已自动触发开通。` });
    } catch (err) {
      setConfirmWaiveOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "免单操作失败。" });
    } finally {
      setBusy(false);
    }
  };

  const handleMarkPaid = async (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    if (!markPaidRef.trim()) {
      setFeedback({ tone: "warn", text: "请填写线下交易流水号或银行回单号。" });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/actions`, {
        method: "POST",
        body: JSON.stringify({
          action: "mark_paid",
          payment_method: markPaidMethod,
          provider_ref: markPaidRef.trim(),
          reason: markPaidNote.trim() || `财务手动入账（${markPaidRef.trim()}）`,
        }),
      });
      setMarkPaidRef("");
      setMarkPaidNote("");
      await listQuery.refetch();
      await loadDetail(selected.id);
      setFeedback({ tone: "ok", text: `账单「${selected.invoice_no}」已标记为已支付并入账。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "手动入账失败。" });
    } finally {
      setBusy(false);
    }
  };

  const executeCancel = async () => {
    if (!selected) return;
    setBusy(true);
    setFeedback(null);
    try {
      await staffFetch(`/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/actions`, {
        method: "POST",
        body: JSON.stringify({ action: "cancel", reason: cancelReason.trim() }),
      });
      setConfirmCancelOpen(false);
      setCancelReason("");
      await listQuery.refetch();
      await loadDetail(selected.id);
      setFeedback({
        tone: "ok",
        text: `账单「${selected.invoice_no}」已取消${selected.credit_applied_minor > 0 ? "，已抵扣余额已自动释放" : ""}。`,
      });
    } catch (err) {
      setConfirmCancelOpen(false);
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "取消账单失败。" });
    } finally {
      setBusy(false);
    }
  };

  const handleResendEmail = async () => {
    if (!selected) return;
    setResendBusy(true);
    setFeedback(null);
    try {
      await staffFetch(
        `/api/v1/staff/invoices/${encodeURIComponent(selected.id)}/actions`,
        { method: "POST", body: JSON.stringify({ action: "resend_email", reason: "管理员手动重发账单通知邮件" }) },
      );
      setFeedback({ tone: "ok", text: `已重新发送账单「${selected.invoice_no}」通知邮件。` });
    } catch (err) {
      setFeedback({ tone: "danger", text: err instanceof Error ? err.message : "重发账单邮件失败。" });
    } finally {
      setResendBusy(false);
    }
  };

  return (
    <AdminShell
      title="账单与交易"
      subtitle="管理客户账单状态、人工建单、线下入账与退款"
    >
      <div className="space-y-5">
        <MetaNote badge={isSuperAdmin ? "超级管理员" : "财务受控"}>
          所有账务动作（免单、手动入账、取消释放余额与退款）均写入不可变账务流水与平台安全审计。
        </MetaNote>
        {feedback ? <Alert tone={feedback.tone}>{feedback.text}</Alert> : null}

        {/* 筛选与新建栏 */}
        <div className="adm-toolbar">
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="w-full max-w-[260px]">
                <TextInput
                  type="search"
                  aria-label="搜索账单"
                  placeholder="搜编号、客户邮箱或空间…"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
              <div className="w-[148px]">
                <Select
                  aria-label="筛选账单状态"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="unpaid">待付</option>
                  <option value="overdue">逾期</option>
                  <option value="paid">已支付</option>
                  <option value="waived">已免单</option>
                  <option value="cancelled">已取消</option>
                  <option value="partially_refunded">部分退款</option>
                  <option value="refunded">已全额退款</option>
                </Select>
              </div>
              <div className="w-[128px]">
                <Select
                  aria-label="筛选账单类型"
                  value={typeFilter}
                  onChange={(e) => {
                    setTypeFilter(e.target.value);
                    setCursor(undefined);
                    setCursorStack([]);
                  }}
                >
                  <option value="">全部类型</option>
                  <option value="plan">套餐</option>
                  <option value="topup">充值</option>
                  <option value="manual">人工</option>
                </Select>
              </div>
            </div>

            <div className="adm-filter-actions">
              <Button size="sm" variant="secondary" onClick={() => void listQuery.refetch()}>
                刷新
              </Button>
              {canFinance ? (
                <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                  <Icon name="create" size="inline" />
                  <span>新建账单</span>
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        {/* 主从面板 */}
        <div
          className={
            filteredItems.length > 0 || selected
              ? "grid items-start gap-6 xl:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)]"
              : ""
          }
        >
          {/* 账单列表 */}
          <section className="adm-ledger self-start">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <h2 className="text-sm font-semibold text-[var(--fg)]">
                账单列表{filteredItems.length > 0 ? `（本页 ${filteredItems.length} 笔）` : ""}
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
                  title="无法加载账单列表"
                  description={listQuery.error instanceof Error ? listQuery.error.message : "请重试。"}
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="p-4">
                <TableSkeleton rows={6} cols={6} />
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="p-8">
                <EmptyState
                  kind={keyword || statusFilter || typeFilter ? "no-match" : "empty"}
                  title="暂无符合条件的账单"
                  description="调整筛选条件或点击右上角「新建账单」发起人工开票。"
                />
              </div>
            ) : (
              <>
                <div className="adm-table-wrap">
                  <table className="lk-table adm-table w-full border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-[var(--muted)]">
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold">账单编号 / 类型</th>
                        <th className="px-2.5 py-2.5 font-semibold">客户与空间</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">金额 / 渠道</th>
                        <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">状态</th>
                        <th className="hidden whitespace-nowrap px-3 py-2.5 font-semibold 2xl:table-cell">创建 / 到期</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line)]">
                      {filteredItems.map((inv) => {
                        const active = selected?.id === inv.id;
                        const st = getStatusMeta(inv.status);
                        return (
                          <tr
                            key={inv.id}
                            onClick={() => handleSelectInvoice(inv)}
                            aria-selected={active}
                            data-selected={active ? "true" : undefined}
                            className={`cursor-pointer ${active ? "adm-row-selected" : "adm-row-hover"}`}
                          >
                            <td className="whitespace-nowrap px-3 py-3 align-top">
                              <div className="lk-mono text-xs font-semibold text-[var(--fg)]">
                                {inv.invoice_no}
                              </div>
                              <div className="mt-1">
                                <StatusBadge
                                  tone="neutral"
                                  label={getTypeLabel(inv.invoice_type)}
                                  dot={false}
                                />
                              </div>
                            </td>
                            <td className="max-w-[190px] px-2.5 py-3 align-top">
                              <div className="truncate text-xs font-medium text-[var(--fg)]">
                                {inv.customer_name || "—"}
                              </div>
                              <div className="truncate text-[11.5px] text-[var(--muted)]">
                                {inv.customer_email || "—"}
                              </div>
                              <div className="truncate text-[11px] text-[var(--muted)]">
                                空间：{inv.workspace_name || inv.workspace_id || "—"}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 align-top text-xs">
                              <div className="lk-tabular font-semibold text-[var(--fg)]">
                                实付 {formatMoney(inv.paid_minor, inv.currency)}
                              </div>
                              <div className="lk-tabular text-[11px] text-[var(--muted)]">
                                应付 {formatMoney(inv.amount_minor, inv.currency)}
                                {inv.credit_applied_minor > 0
                                  ? ` · 抵扣 ${formatMoney(inv.credit_applied_minor, inv.currency)}`
                                  : ""}
                              </div>
                              <div className="text-[11px] text-[var(--muted)]">
                                渠道：{getPaymentMethodLabel(inv.payment_method)}
                              </div>
                              {inv.refunded_minor > 0 ? (
                                <div className="lk-tabular text-[11px] text-[var(--tone-amber-fg)]">
                                  已退 {formatMoney(inv.refunded_minor, inv.currency)}
                                </div>
                              ) : null}
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 align-top">
                              <StatusBadge tone={st.tone} label={st.label} />
                              <div className="lk-tabular mt-1 text-[11px] text-[var(--muted)] 2xl:hidden">
                                {formatTime(inv.created_at)}
                              </div>
                            </td>
                            <td className="lk-tabular hidden whitespace-nowrap px-3 py-3 align-top text-[11.5px] text-[var(--muted)] 2xl:table-cell">
                              <div>建：{formatTime(inv.created_at)}</div>
                              {inv.due_at ? <div>期：{formatTime(inv.due_at)}</div> : null}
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

          {/* 右侧详情与财务操作检查器 */}
          {filteredItems.length > 0 || selected ? (
            <aside className="adm-detail-pane adm-detail-sticky self-start">
              <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold text-[var(--fg)]">
                    {selected ? `账单详情：${selected.invoice_no}` : "账单详情与操作"}
                  </h2>
                  {detailLoading ? (
                    <span className="text-xs text-[var(--muted)]">同步最新明细…</span>
                  ) : null}
                </div>
                {selected ? (
                  <StatusBadge
                    tone={getStatusMeta(selected.status).tone}
                    label={getStatusMeta(selected.status).label}
                  />
                ) : null}
              </div>

              {!selected ? (
                <p className="py-6 text-xs leading-relaxed text-[var(--muted)]">
                  点击左侧任意账单查看明细行、余额抵扣、退款记录并执行免单、手动入账、取消或退款操作。
                </p>
              ) : (
                <div className="space-y-5">
                  {/* 财务摘要与基本信息 */}
                  <dl className="adm-kv-list text-xs">
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">小计 / 优惠折扣</dt>
                      <dd className="lk-tabular font-semibold text-[var(--fg)]">
                        {formatMoney(selected.subtotal_minor, selected.currency)} /{" "}
                        {selected.discount_minor > 0 ? "-" : ""}
                        {formatMoney(selected.discount_minor, selected.currency)}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">余额抵扣</dt>
                      <dd className="lk-tabular font-semibold text-[var(--fg)]">
                        {selected.credit_applied_minor > 0 ? "-" : ""}
                        {formatMoney(selected.credit_applied_minor, selected.currency)}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">实付 / 已退</dt>
                      <dd className="lk-tabular font-semibold text-[var(--fg)]">
                        {formatMoney(selected.paid_minor, selected.currency)} /{" "}
                        {formatMoney(selected.refunded_minor, selected.currency)}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">客户</dt>
                      <dd className="text-right font-medium text-[var(--fg)]">
                        {selected.customer_name || "—"}{" "}
                        {selected.customer_email ? `(${selected.customer_email})` : ""}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">工作空间</dt>
                      <dd className="text-right text-[var(--fg)]">
                        {selected.workspace_name || selected.workspace_id || "—"}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">账单类型 / 渠道</dt>
                      <dd className="text-right text-[var(--fg)]">
                        {getTypeLabel(selected.invoice_type)} ·{" "}
                        {getPaymentMethodLabel(selected.payment_method)}
                      </dd>
                    </div>
                    <div className="adm-kv-row text-xs">
                      <dt className="text-[var(--muted)]">创建时间</dt>
                      <dd className="lk-tabular text-right text-[var(--fg)]">
                        {formatTime(selected.created_at)}
                      </dd>
                    </div>
                    {selected.due_at ? (
                      <div className="adm-kv-row text-xs">
                        <dt className="text-[var(--muted)]">到期时间</dt>
                        <dd className="lk-tabular text-right text-[var(--fg)]">
                          {formatTime(selected.due_at)}
                        </dd>
                      </div>
                    ) : null}
                    {selected.paid_at ? (
                      <div className="adm-kv-row text-xs">
                        <dt className="text-[var(--muted)]">支付时间</dt>
                        <dd className="lk-tabular text-right text-[var(--fg)]">
                          {formatTime(selected.paid_at)}
                        </dd>
                      </div>
                    ) : null}
                    {selected.waive_reason ? (
                      <div className="adm-kv-row text-xs">
                        <dt className="text-[var(--muted)]">免单原因</dt>
                        <dd className="text-right text-[var(--fg)]">{selected.waive_reason}</dd>
                      </div>
                    ) : null}
                    {selected.notes ? (
                      <div className="adm-kv-row text-xs">
                        <dt className="text-[var(--muted)]">备注</dt>
                        <dd className="text-right text-[var(--fg)]">{selected.notes}</dd>
                      </div>
                    ) : null}
                  </dl>

                  {/* 明细行 */}
                  <div className="space-y-1.5">
                    <h3 className="text-xs font-semibold text-[var(--fg)]">账单明细行</h3>
                    {selected.items.length === 0 ? (
                      <p className="text-xs text-[var(--muted)]">无分项明细记录。</p>
                    ) : (
                      <div className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                        {selected.items.map((item, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-2 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--fg)]">
                                {item.description}
                              </div>
                              <div className="lk-tabular text-[11px] text-[var(--muted)]">
                                × {item.quantity} · 单价{" "}
                                {formatMoney(item.unit_price_minor, selected.currency)}
                              </div>
                            </div>
                            <div className="lk-tabular shrink-0 font-semibold text-[var(--fg)]">
                              {formatMoney(
                                item.amount_minor ?? item.quantity * item.unit_price_minor,
                                selected.currency,
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 退款历史 */}
                  {selected.refunds && selected.refunds.length > 0 ? (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[var(--fg)]">退款历史</h3>
                      <div className="divide-y divide-[var(--line)] border-y border-[var(--line)]">
                        {selected.refunds.map((rf, idx) => {
                          const isSuperseded = rf.status === "superseded";
                          const isFailed = rf.status === "failed";
                          return (
                            <div
                              key={rf.id || idx}
                              className={`space-y-0.5 py-2 text-xs ${isSuperseded ? "opacity-55" : ""}`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span
                                  className={`lk-tabular font-semibold text-[var(--fg)] ${isSuperseded ? "line-through" : ""}`}
                                >
                                  -{formatMoney(rf.amount_minor, selected.currency)}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  {isSuperseded ? (
                                    <StatusBadge tone="neutral" label="已替代" dot={false} />
                                  ) : isFailed ? (
                                    <StatusBadge tone="danger" label="已失败" dot={false} />
                                  ) : null}
                                  <StatusBadge
                                    tone={rf.destination === "credit" ? "brand" : "neutral"}
                                    label={rf.destination === "credit" ? "退回余额" : "原路退回"}
                                    dot={false}
                                  />
                                </div>
                              </div>
                              <div className="text-[11px] text-[var(--muted)]">
                                {rf.reason || "—"} · {formatTime(rf.created_at)}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {/* 重发账单邮件 */}
                  {canFinance ? (
                    <div className="flex items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
                      <span className="text-xs text-[var(--muted)]">快捷通知</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        pending={resendBusy}
                        onClick={() => void handleResendEmail()}
                      >
                        <Icon name="mail" size="inline" />
                        <span>重发账单邮件</span>
                      </Button>
                    </div>
                  ) : null}

                  {/* 财务受控操作切换 */}
                  {canFinance ? (
                    <div className="space-y-3 border-t border-[var(--line)] pt-3">
                      <div className="lk-subtabs flex gap-1" role="tablist" aria-label="账单操作">
                        {isSuperAdmin ? (
                          <button
                            type="button"
                            role="tab"
                            className="lk-subtab text-xs disabled:cursor-not-allowed disabled:opacity-45"
                            disabled={!selectedIsUnpaid}
                            data-active={activeActionTab === "waive" ? "true" : undefined}
                            onClick={() => setActiveActionTab("waive")}
                          >
                            超管免单
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="tab"
                          className="lk-subtab text-xs disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={!selectedIsUnpaid}
                          data-active={activeActionTab === "mark_paid" ? "true" : undefined}
                          onClick={() => setActiveActionTab("mark_paid")}
                        >
                          手动入账
                        </button>
                        <button
                          type="button"
                          role="tab"
                          className="lk-subtab text-xs disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={!selectedIsUnpaid}
                          data-active={activeActionTab === "cancel" ? "true" : undefined}
                          onClick={() => setActiveActionTab("cancel")}
                        >
                          取消账单
                        </button>
                        <button
                          type="button"
                          role="tab"
                          className="lk-subtab text-xs disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={!selectedCanRefund}
                          data-active={activeActionTab === "refund" ? "true" : undefined}
                          onClick={() => setActiveActionTab("refund")}
                        >
                          执行退款
                        </button>
                      </div>

                      {activeActionTab === "waive" && isSuperAdmin ? (
                        <div className="space-y-3">
                          {!selectedIsUnpaid ? (
                            <p className="text-xs text-[var(--muted)]">
                              仅待付或逾期账单可执行免单操作。
                            </p>
                          ) : (
                            <>
                              <Alert tone="info">
                                执行免单后，系统将自动标记账单为已免单并<strong>自动开通对应套餐</strong>。
                              </Alert>
                              <Field label="免单原因（必填，记入审计）" required>
                                {(props) => (
                                  <TextArea
                                    {...props}
                                    rows={2}
                                    value={waiveReason}
                                    onChange={(e) => setWaiveReason(e.target.value)}
                                    placeholder="说明豁免依据，如：合作渠道测试、客诉补偿…"
                                  />
                                )}
                              </Field>
                              <Button
                                fullWidth
                                variant="primary"
                                pending={busy}
                                onClick={() => {
                                  if (!waiveReason.trim()) {
                                    setFeedback({ tone: "warn", text: "请先填写免单原因。" });
                                    return;
                                  }
                                  setConfirmWaiveOpen(true);
                                }}
                              >
                                执行超级管理员免单
                              </Button>
                            </>
                          )}
                        </div>
                      ) : null}

                      {activeActionTab === "mark_paid" ? (
                        <form className="space-y-3" onSubmit={handleMarkPaid}>
                          {!selectedIsUnpaid ? (
                            <p className="text-xs text-[var(--muted)]">
                              仅待付或逾期账单支持手动入账。
                            </p>
                          ) : (
                            <>
                              <Field label="支付渠道" required>
                                {(props) => (
                                  <Select
                                    {...props}
                                    value={markPaidMethod}
                                    onChange={(e) => setMarkPaidMethod(e.target.value)}
                                  >
                                    <option value="bank_transfer">银行转账</option>
                                    <option value="alipay">支付宝（线下）</option>
                                    <option value="wechat">微信支付（线下）</option>
                                    <option value="manual">其他线下入账</option>
                                  </Select>
                                )}
                              </Field>
                              <Field label="线下交易流水号" required>
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    value={markPaidRef}
                                    onChange={(e) => setMarkPaidRef(e.target.value)}
                                    placeholder="如：BANK-20261229-001"
                                  />
                                )}
                              </Field>
                              <Field label="入账备注" optional>
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    value={markPaidNote}
                                    onChange={(e) => setMarkPaidNote(e.target.value)}
                                    placeholder="对公转账确认已到账"
                                  />
                                )}
                              </Field>
                              <Button type="submit" fullWidth variant="primary" pending={busy}>
                                确认手动入账
                              </Button>
                            </>
                          )}
                        </form>
                      ) : null}

                      {activeActionTab === "cancel" ? (
                        <div className="space-y-3">
                          {!selectedIsUnpaid ? (
                            <p className="text-xs text-[var(--muted)]">
                              仅待付或逾期账单可取消作废。
                            </p>
                          ) : (
                            <>
                              <Alert tone="warn">
                                取消后该账单不可继续支付。
                                {selected.credit_applied_minor > 0
                                  ? ` 已抵扣的 ${formatMoney(selected.credit_applied_minor, selected.currency)} 余额将自动释放退回客户账户。`
                                  : " 若曾抵扣余额，系统将自动释放。"}
                              </Alert>
                              <Field label="取消原因（必填）" required>
                                {(props) => (
                                  <TextArea
                                    {...props}
                                    rows={2}
                                    value={cancelReason}
                                    onChange={(e) => setCancelReason(e.target.value)}
                                    placeholder="说明作废原因…"
                                  />
                                )}
                              </Field>
                              <Button
                                fullWidth
                                variant="danger"
                                pending={busy}
                                onClick={() => {
                                  if (!cancelReason.trim()) {
                                    setFeedback({ tone: "warn", text: "请先填写取消原因。" });
                                    return;
                                  }
                                  setConfirmCancelOpen(true);
                                }}
                              >
                                取消并作废账单
                              </Button>
                            </>
                          )}
                        </div>
                      ) : null}

                      {activeActionTab === "refund" ? (
                        <form className="space-y-3" onSubmit={handleRefund}>
                          {!selectedCanRefund ? (
                            <p className="text-xs text-[var(--muted)]">
                              当前账单状态不支持退款或已无可退余额。
                            </p>
                          ) : (
                            <>
                              <div className="space-y-1 border-l-2 border-[var(--line-strong)] pl-3 py-0.5 text-xs text-[var(--muted)]">
                                <div>
                                  总剩余可退上限：
                                  <strong className="lk-tabular text-[var(--fg)]">
                                    {formatMoney(selectedRemainingMinor, selected.currency)}
                                  </strong>
                                </div>
                                {selectedIsMixedPay ? (
                                  <div className="lk-tabular text-[11px]">
                                    混合支付：外部实付可原路退回{" "}
                                    <strong className="text-[var(--fg)]">
                                      {formatMoney(selectedCashRefundLimit, selected.currency)}
                                    </strong>{" "}
                                    · 余额抵扣部分{" "}
                                    <strong className="text-[var(--fg)]">
                                      {formatMoney(selected.credit_applied_minor, selected.currency)}
                                    </strong>{" "}
                                    仅支持退回账户余额
                                  </div>
                                ) : null}
                                {selectedIsTopup ? (
                                  <div className="text-[11px] text-[var(--tone-amber-fg)]">
                                    充值账单仅支持原路退款，执行时将同步扣回客户对应可用余额。
                                  </div>
                                ) : null}
                                {selectedIsCreditOnly ? (
                                  <div className="text-[11px] text-[var(--tone-amber-fg)]">
                                    该账单全额由账户余额支付，仅支持「退回账户余额」。
                                  </div>
                                ) : null}
                              </div>
                              <Field
                                label={`退款金额（${selectedUnitLabel}）`}
                                help={
                                  refundMinorPreview > 0
                                    ? `精确换算：${refundMinorPreview} 最小单位（${selected.currency === "USD" ? "美分" : "分"}）`
                                    : "按主单位输入，自动精确换算"
                                }
                                required
                              >
                                {(props) => (
                                  <TextInput
                                    {...props}
                                    type="number"
                                    step="0.01"
                                    min="0.01"
                                    max={(selectedActiveRefundLimit / 100).toFixed(2)}
                                    value={refundMainUnit}
                                    onChange={(e) => setRefundMainUnit(e.target.value)}
                                    placeholder={`例如：${(selectedActiveRefundLimit / 100).toFixed(2)}`}
                                  />
                                )}
                              </Field>

                              <div className="space-y-1.5">
                                <span className="text-xs font-medium text-[var(--fg)]">退款去向</span>
                                <div className="grid grid-cols-2 gap-2">
                                  <label
                                    className={`adm-provider-option items-center py-2.5 ${selectedIsCreditOnly ? "cursor-not-allowed opacity-50" : ""}`}
                                    data-selected={refundDest === "original" ? "true" : undefined}
                                  >
                                    <input
                                      type="radio"
                                      name="refund_dest"
                                      disabled={selectedIsCreditOnly}
                                      checked={refundDest === "original"}
                                      onChange={() => setRefundDest("original")}
                                      className="accent-[var(--brand)]"
                                    />
                                    <span className="text-xs font-medium text-[var(--fg)]">原路退回</span>
                                  </label>
                                  <label
                                    className={`adm-provider-option items-center py-2.5 ${selectedIsTopup ? "cursor-not-allowed opacity-50" : ""}`}
                                    data-selected={refundDest === "credit" ? "true" : undefined}
                                  >
                                    <input
                                      type="radio"
                                      name="refund_dest"
                                      disabled={selectedIsTopup}
                                      checked={refundDest === "credit"}
                                      onChange={() => setRefundDest("credit")}
                                      className="accent-[var(--brand)]"
                                    />
                                    <span className="text-xs font-medium text-[var(--fg)]">退回账户余额</span>
                                  </label>
                                </div>
                              </div>

                              <Field label="退款原因（必填，记入审计）" required>
                                {(props) => (
                                  <TextArea
                                    {...props}
                                    rows={2}
                                    value={refundReason}
                                    onChange={(e) => setRefundReason(e.target.value)}
                                    placeholder="说明退款原因…"
                                  />
                                )}
                              </Field>
                              <Button type="submit" fullWidth variant="danger" pending={busy}>
                                {refundDest === "credit" ? "确认退回客户账户余额" : "确认原路退款"}
                              </Button>
                            </>
                          )}
                        </form>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      {/* 新建账单弹窗 */}
      {createOpen ? (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="新建人工账单"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreateOpen(false);
          }}
        >
          <div className="adm-modal-panel max-w-[660px]">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-6 py-4">
              <div>
                <h2 className="text-base font-semibold text-[var(--fg)]">新建账单</h2>
                <p className="text-xs text-[var(--muted)]">
                  为指定工作空间开具人工账单或定制服务费账单
                </p>
              </div>
              <button
                type="button"
                className="lk-icon-btn"
                aria-label="关闭弹窗"
                onClick={() => setCreateOpen(false)}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            <form className="flex-1 space-y-4 overflow-y-auto p-6" onSubmit={handleCreateInvoice}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="所属工作空间" required>
                  {(props) => (
                    <div className="space-y-1.5">
                      {(workspacesQuery.data?.length ?? 0) > 0 ? (
                        <Select
                          {...props}
                          value={newWsId}
                          onChange={(e) => setNewWsId(e.target.value)}
                        >
                          <option value="">请选择工作空间…</option>
                          {workspacesQuery.data!.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.label} ({ws.facts?.slug || ws.id.slice(0, 8)})
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <TextInput
                          {...props}
                          value={newWsId}
                          onChange={(e) => setNewWsId(e.target.value)}
                          placeholder="输入工作空间 UUID"
                        />
                      )}
                    </div>
                  )}
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="币种" required>
                    {(props) => (
                      <Select
                        {...props}
                        value={newCurrency}
                        onChange={(e) => setNewCurrency(e.target.value as "CNY" | "USD")}
                      >
                        <option value="CNY">CNY (¥)</option>
                        <option value="USD">USD ($)</option>
                      </Select>
                    )}
                  </Field>
                  <Field label="到期天数（1–90）" required>
                    {(props) => (
                      <TextInput
                        {...props}
                        type="number"
                        min="1"
                        max="90"
                        value={newDueDays}
                        onChange={(e) => setNewDueDays(e.target.value)}
                      />
                    )}
                  </Field>
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--fg)]">账单明细行</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setNewItems((prev) => [
                        ...prev,
                        { description: "", quantity: "1", unitPrice: "" },
                      ])
                    }
                  >
                    添加明细行
                  </Button>
                </div>
                <div className="space-y-2">
                  <div className="hidden grid-cols-[minmax(0,1fr)_72px_104px_40px] gap-2 px-0.5 text-[11px] font-medium text-[var(--muted)] sm:grid">
                    <span>项目说明</span>
                    <span>数量</span>
                    <span>单价（{newCurrency === "USD" ? "美元" : "元"}）</span>
                    <span className="sr-only">操作</span>
                  </div>
                  {newItems.map((line, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-[minmax(0,1fr)_72px_104px_40px] items-center gap-2"
                    >
                      <TextInput
                        aria-label={`明细 ${idx + 1} 名称`}
                        placeholder="项目说明（如：定制域名迁移服务）"
                        value={line.description}
                        className="adm-compact-input"
                        onChange={(e) =>
                          setNewItems((prev) =>
                            prev.map((v, i) =>
                              i === idx ? { ...v, description: e.target.value } : v,
                            ),
                          )
                        }
                      />
                      <TextInput
                        type="number"
                        min="1"
                        aria-label={`明细 ${idx + 1} 数量`}
                        placeholder="数量"
                        value={line.quantity}
                        className="adm-compact-input"
                        onChange={(e) =>
                          setNewItems((prev) =>
                            prev.map((v, i) =>
                              i === idx ? { ...v, quantity: e.target.value } : v,
                            ),
                          )
                        }
                      />
                      <TextInput
                        type="number"
                        step="0.01"
                        min="0"
                        aria-label={`明细 ${idx + 1} 单价`}
                        placeholder={newCurrency === "USD" ? "美元" : "元"}
                        value={line.unitPrice}
                        className="adm-compact-input"
                        onChange={(e) =>
                          setNewItems((prev) =>
                            prev.map((v, i) =>
                              i === idx ? { ...v, unitPrice: e.target.value } : v,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="lk-icon-btn h-9 w-9 justify-self-center disabled:opacity-40"
                        aria-label={`移除明细 ${idx + 1}`}
                        title="移除此行"
                        disabled={newItems.length <= 1}
                        onClick={() =>
                          setNewItems((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        <Icon name="trash" size="inline" />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="text-right text-xs text-[var(--muted)]">
                  预计合计：
                  <strong className="lk-tabular text-sm text-[var(--fg)]">
                    {formatMoney(newInvoiceTotalMinor, newCurrency)}
                  </strong>
                </div>
              </div>

              <Field label="账单备注" optional>
                {(props) => (
                  <TextArea
                    {...props}
                    rows={2}
                    value={newNotes}
                    onChange={(e) => setNewNotes(e.target.value)}
                    placeholder="选填，将随账单详情展示给客户"
                  />
                )}
              </Field>

              <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--fg)]">
                <input
                  type="checkbox"
                  checked={newSendEmail}
                  onChange={(e) => setNewSendEmail(e.target.checked)}
                  className="h-4 w-4 accent-[var(--brand)]"
                />
                <span>创建后立即向客户发送新账单通知邮件</span>
              </label>

              <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] pt-4">
                <Button variant="secondary" onClick={() => setCreateOpen(false)}>
                  取消
                </Button>
                <Button type="submit" variant="primary" pending={creating}>
                  确认创建账单
                </Button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmRefundOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmRefundOpen(false);
        }}
        title={refundDest === "credit" ? "确认执行退回账户余额" : "确认执行原路退款"}
        targetName={
          selected
            ? `${selected.invoice_no}（${formatMoney(refundMinorPreview, selected.currency)} ${selected.currency}）`
            : undefined
        }
        description={
          selected
            ? `账单号：${selected.invoice_no}；退款金额：${formatMoney(refundMinorPreview, selected.currency)}（${selected.currency}）；退款去向：${refundDest === "credit" ? "退回客户账户余额" : "原路退回"}；退款原因：${refundReason.trim() || "—"}。提交后不可撤销，并全量记入财务审计。`
            : "提交后不可撤销，并全量记入财务审计。"
        }
        reversible={false}
        confirmLabel={refundDest === "credit" ? "确认退回账户余额" : "确认原路退款"}
        tone="danger"
        pending={busy}
        onConfirm={() => void executeRefund()}
      />

      <ConfirmDialog
        open={confirmWaiveOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmWaiveOpen(false);
        }}
        title="确认执行超级管理员免单"
        targetName={selected?.invoice_no}
        description="账单将直接标记为已免单，且关联套餐权益会自动开通。操作不可撤销并记入审计。"
        reversible={false}
        confirmLabel="确认免单"
        pending={busy}
        onConfirm={() => void executeWaive()}
      />

      <ConfirmDialog
        open={confirmCancelOpen}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmCancelOpen(false);
        }}
        title="确认取消并作废账单"
        targetName={selected?.invoice_no}
        description="取消后客户无法再支付此账单；若已使用账户余额抵扣，系统将自动释放并退回客户余额。"
        reversible={false}
        confirmLabel="确认取消账单"
        tone="danger"
        pending={busy}
        onConfirm={() => void executeCancel()}
      />
    </AdminShell>
  );
}
