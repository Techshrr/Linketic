import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import {
  Alert,
  BillingPageSkeleton,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  QrCodeSvg,
  QuotaBar,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, fetchLegalPolicies, formatApiError } from "../lib/api";
import {
  classifyLegalFetchError,
  extractRequiredLegalDocs,
  hasLegalVersionChanged,
  toLegalVersionSnapshot,
  type LegalVersionSnapshot,
} from "../lib/legal";
import {
  cancelSubscription,
  cancelWorkspaceInvoice,
  createCheckout,
  formatCreditKindLabel,
  formatInvoiceState,
  formatInvoiceTypeLabel,
  formatMetricLabel,
  formatMoney,
  formatPaymentMethodZh,
  getCheckoutStatus,
  getMyCredits,
  getPlanIntent,
  getPublicPromo,
  getWorkspaceBill,
  isInvoicePayable,
  isInvoiceRefundable,
  listPlans,
  listWorkspaceInvoices,
  openBillingPortal,
  payWorkspaceInvoice,
  requestRefund,
  resumeSubscription,
  summarizeInvoiceItems,
  topupCredit,
  type InvoiceItem,
  type PayInvoiceResult,
  type PlanItem,
  type PublicPromoResponse,
  type TopupCreditResult,
} from "../lib/apiM7";
import { useAuth } from "../lib/auth";
import { buildScopePrefix, useScope } from "../lib/scope";
import { formatDateTime } from "../lib/resourceStatus";
import { formatDecimalBytes, getWebOrigin } from "../lib/meta";
import {
  clearPlanIntentToken,
  isValidPlanIntentToken,
  readPlanIntentToken,
  savePlanIntentToken,
} from "../lib/planIntent";

interface CheckoutSessionState {
  url: string;
  actionType?: "redirect" | "qrcode";
  qrCodeUrl?: string;
  sessionRef?: string;
  provider?: string;
  amountMinor?: number;
  payableMinor?: number;
  creditAppliedMinor?: number;
  sessionCurrency?: string;
  invoiceId?: string;
  invoiceNo?: string;
  selectionKey: string;
  workspaceId: string;
  planLabel: string;
  period: "month" | "year";
  currency: "CNY" | "USD";
  method: "card" | "alipay" | "wechat_pay";
  mode: "recurring" | "prepaid";
  quoteMinor: number | null;
}

const MIN_TOPUP_AMOUNT_MINOR = 100;
const MAX_TOPUP_AMOUNT_MINOR = 10_000_000;

const DEFAULT_ENABLED_PAYMENT_METHODS: Array<"alipay" | "wechat_pay" | "card"> = [
  "alipay",
  "wechat_pay",
  "card",
];

const TOPUP_PRESETS: Record<"CNY" | "USD", number[]> = {
  CNY: [5000, 10000, 50000],
  USD: [1000, 2500, 5000],
};

interface PortalLinkState {
  url: string;
  workspaceId: string;
}

interface ReceiptLinkState {
  invoiceId: string;
  url: string;
  workspaceId: string;
}

function resolvePlanQuoteMinor(
  plan: PlanItem | null | undefined,
  currency: "CNY" | "USD",
  period: "month" | "year",
): number | null {
  if (!plan) return null;
  const rawPrices = (plan as { prices?: Record<string, Record<string, unknown>> }).prices;
  if (rawPrices && typeof rawPrices === "object") {
    const pair = rawPrices[currency] ?? rawPrices[currency.toLowerCase()];
    if (pair && typeof pair === "object") {
      const val = Number(pair[period]);
      if (Number.isFinite(val)) return Math.max(0, Math.round(val));
    }
  }
  const rawAny = plan as { price_minor?: unknown; currency?: unknown; period?: unknown };
  if (
    typeof rawAny.price_minor === "number" &&
    Number.isFinite(rawAny.price_minor) &&
    typeof rawAny.currency === "string" &&
    rawAny.currency.toUpperCase() === currency &&
    rawAny.period === period
  ) {
    return Math.max(0, Math.round(rawAny.price_minor));
  }
  return null;
}

function computeAnnualSavePercent(
  plan: PlanItem | null | undefined,
  currency: "CNY" | "USD",
): number {
  const m = resolvePlanQuoteMinor(plan, currency, "month");
  const y = resolvePlanQuoteMinor(plan, currency, "year");
  if (!m || !y || m <= 0 || y >= m * 12) return 0;
  return Math.round(((m * 12 - y) / (m * 12)) * 100);
}

function resolvePromoEstimatedMinor(
  promo: PublicPromoResponse | null | undefined,
  plan: PlanItem | null | undefined,
  currency: "CNY" | "USD",
  period: "month" | "year",
  baseMinor: number | null,
): number | null {
  if (!promo || !promo.active || !plan || baseMinor === null) return null;
  const tierKey = plan.tier.toLowerCase();
  const explicit =
    promo.plan_prices?.[tierKey]?.[currency]?.[period] ??
    promo.plan_prices?.[tierKey]?.[currency.toLowerCase()]?.[period];
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return Math.min(Math.round(explicit), baseMinor);
  }
  if (typeof promo.discount_pct === "number" && promo.discount_pct > 0 && promo.discount_pct < 100) {
    return Math.round((baseMinor * promo.discount_pct) / 100);
  }
  return baseMinor;
}

function removeQueryParam(paramName: string): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(paramName)) return;
    url.searchParams.delete(paramName);
    window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // 忽略异常 URL
  }
}

function formatTierLabel(tier: string): string {
  switch (tier.toLowerCase()) {
    case "free":
      return "免费版";
    case "lite":
      return "轻量版";
    case "pro":
      return "专业版";
    case "business":
      return "商业版";
    case "enterprise":
      return "企业版";
    default:
      return tier;
  }
}

function formatBillModeLabel(mode: string): string {
  switch (mode.toLowerCase()) {
    case "recurring":
      return "自动续费";
    case "prepaid":
      return "单次预付";
    case "free":
      return "免费";
    default:
      return mode || "—";
  }
}

function formatPayMethodLabel(method: "card" | "alipay" | "wechat_pay"): string {
  switch (method) {
    case "alipay":
      return "支付宝";
    case "wechat_pay":
      return "微信支付";
    case "card":
    default:
      return "信用卡 / 借记卡";
  }
}

function formatPeriodLabel(period: "month" | "year"): string {
  return period === "year" ? "按年计费（年付）" : "按月计费（月付）";
}

function formatCurrencyLabel(currency: "CNY" | "USD"): string {
  return currency === "USD" ? "USD（美元）" : "CNY（人民币）";
}

function formatSubStatusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case "active":
      return "生效中";
    case "cancelling":
      return "期末取消";
    case "past_due":
      return "待补缴";
    case "canceled":
    case "cancelled":
      return "已取消";
    case "trialing":
      return "试用中";
    case "free":
      return "免费";
    default:
      return status || "生效中";
  }
}

export function BillingPage() {
  const { slug } = useParams({ from: "/w/$slug/billing" });
  const search = useSearch({ from: "/w/$slug/billing" }) as {
    checkout?: string;
    promo?: string;
    plan?: string;
    period?: "month" | "year";
    currency?: "CNY" | "USD";
    plan_intent?: string;
    refund_invoice?: string;
  };
  const { user, workspaces, loading, meta } = useAuth();
  const billingEffectiveMode =
    meta?.billing_effective_mode ??
    (meta?.billing_mode === "stripe"
      ? "live"
      : meta?.billing_mode === "disabled"
        ? "disabled"
        : "sandbox");
  const isCheckoutDisabled = billingEffectiveMode === "disabled";
  const isLiveBilling = billingEffectiveMode === "live";
  const enabledMethods = useMemo<Array<"alipay" | "wechat_pay" | "card">>(() => {
    const raw = meta?.enabled_payment_methods;
    if (!Array.isArray(raw) || raw.length === 0) {
      return DEFAULT_ENABLED_PAYMENT_METHODS;
    }
    const filtered = raw.filter(
      (item): item is "alipay" | "wechat_pay" | "card" =>
        item === "alipay" || item === "wechat_pay" || item === "card",
    );
    return filtered.length > 0 ? filtered : DEFAULT_ENABLED_PAYMENT_METHODS;
  }, [meta?.enabled_payment_methods]);
  const cardEnabled = enabledMethods.includes("card");
  const checkoutParam = search.checkout?.trim() || null;
  const promoParam = search.promo?.trim() || null;
  const planParam = search.plan?.trim().toLowerCase() || null;
  const periodParam =
    search.period === "year" || search.period === "month" ? search.period : null;
  const currencyParam =
    search.currency === "USD" || search.currency === "CNY" ? search.currency : null;
  const refundInvoiceParam = search.refund_invoice?.trim() || null;
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });
  const isOwner = currentWs?.role === "owner";

  const checkoutSectionRef = useRef<HTMLElement>(null);
  const refundSectionRef = useRef<HTMLElement>(null);

  const [planId, setPlanId] = useState("");
  const [period, setPeriod] = useState<"month" | "year">(() => periodParam ?? "month");
  const [currency, setCurrency] = useState<"CNY" | "USD">(() => currencyParam ?? "CNY");
  const [method, setMethod] = useState<"card" | "alipay" | "wechat_pay">(() => enabledMethods[0] ?? "alipay");
  const [mode, setMode] = useState<"recurring" | "prepaid">(() =>
    (enabledMethods[0] ?? "alipay") === "card" ? "recurring" : "prepaid",
  );
  const [useCredit, setUseCredit] = useState(false);
  const autoApplyInitRef = useRef<string | null>(null);
  const [qrPollStatus, setQrPollStatus] = useState<"idle" | "pending" | "completed" | "failed">("idle");
  const [qrPollBusy, setQrPollBusy] = useState(false);

  // 账户余额充值状态
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [topupOpen, setTopupOpen] = useState(false);
  const [topupCurrency, setTopupCurrency] = useState<"CNY" | "USD">("CNY");
  const [topupAmountText, setTopupAmountText] = useState("100");
  const [topupMethod, setTopupMethod] = useState<"alipay" | "wechat_pay" | "card">(
    () => enabledMethods[0] ?? "alipay",
  );
  const [topupResult, setTopupResult] = useState<TopupCreditResult | null>(null);
  const [topupPollStatus, setTopupPollStatus] = useState<"idle" | "pending" | "completed" | "failed">("idle");
  const [topupPollBusy, setTopupPollBusy] = useState(false);
  const [topupBusy, setTopupBusy] = useState(false);

  // 待付账单快捷支付与取消弹窗状态
  const [payingInvoice, setPayingInvoice] = useState<InvoiceItem | null>(null);
  const [payInvMethod, setPayInvMethod] = useState<"alipay" | "wechat_pay" | "card">(
    () => enabledMethods[0] ?? "alipay",
  );
  const [payInvUseCredit, setPayInvUseCredit] = useState(true);
  const [payInvResult, setPayInvResult] = useState<PayInvoiceResult | null>(null);
  const [payInvPollStatus, setPayInvPollStatus] = useState<"idle" | "pending" | "completed" | "failed">("idle");
  const [payInvPollBusy, setPayInvPollBusy] = useState(false);
  const [payInvBusy, setPayInvBusy] = useState(false);
  const [cancelInvoiceTarget, setCancelInvoiceTarget] = useState<InvoiceItem | null>(null);

  // 链接严格分治：升级结账会话、账单门户、发票收据互不覆盖
  const [checkoutSession, setCheckoutSession] = useState<CheckoutSessionState | null>(null);
  const [portalLink, setPortalLink] = useState<PortalLinkState | null>(null);
  const [receiptLink, setReceiptLink] = useState<ReceiptLinkState | null>(null);

  const [refundInvoiceId, setRefundInvoiceId] = useState(() => refundInvoiceParam ?? "");
  const [refundReason, setRefundReason] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [busy, setBusy] = useState(false);
  const [activeCheckoutSeq, setActiveCheckoutSeq] = useState<number | null>(null);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const [activeIntentToken, setActiveIntentToken] = useState<string | null>(() =>
    readPlanIntentToken(search.plan_intent),
  );
  const [intentExpiredNotice, setIntentExpiredNotice] = useState<string | null>(null);
  const appliedIntentRef = useRef<string | null>(null);
  const appliedPlanParamRef = useRef<string | null>(null);
  const appliedPeriodParamRef = useRef<string | null>(null);
  const appliedCurrencyParamRef = useRef<string | null>(null);
  const appliedRefundParamRef = useRef<string | null>(null);

  // 当前完整结账组合键、最新选择引用与递增请求序号（防止乱序迟到响应覆盖或 Step-Up 旧参提交）
  const currentSelectionKey = useMemo(
    () => [wid ?? "", planId, period, currency, method, mode, useCredit ? "1" : "0", promoParam ?? ""].join("|"),
    [wid, planId, period, currency, method, mode, useCredit, promoParam],
  );
  const latestSelectionKeyRef = useRef<string>(currentSelectionKey);
  const prevSelectionKeyRef = useRef<string>(currentSelectionKey);
  const checkoutReqSeqRef = useRef<number>(0);
  const latestWidRef = useRef<string | undefined>(wid);

  latestSelectionKeyRef.current = currentSelectionKey;
  latestWidRef.current = wid;

  const webOrigin = getWebOrigin(meta);
  const pricingHref = webOrigin ? `${webOrigin.replace(/\/+$/, "")}/pricing` : "/pricing";

  // 任何表单项或工作空间变化：同步递增序号、清空结账会话与旧 Step-Up 待执行动作
  useLayoutEffect(() => {
    if (prevSelectionKeyRef.current === currentSelectionKey) return;
    prevSelectionKeyRef.current = currentSelectionKey;
    latestSelectionKeyRef.current = currentSelectionKey;
    checkoutReqSeqRef.current += 1;
    setCheckoutSession(null);
    setQrPollStatus("idle");
    setQrPollBusy(false);
    setActiveCheckoutSeq(null);
    setPendingAction(null);
    setStepUpOpen(false);
  }, [currentSelectionKey]);

  // 动态启用渠道同步
  useEffect(() => {
    if (!enabledMethods.includes(method)) {
      const fallbackMethod = enabledMethods[0] ?? "alipay";
      setMethod(fallbackMethod);
      if (fallbackMethod === "alipay" || fallbackMethod === "wechat_pay") {
        setCurrency("CNY");
        setMode("prepaid");
      }
    }
    if (!enabledMethods.includes(topupMethod)) {
      setTopupMethod(enabledMethods[0] ?? "alipay");
    }
    if (!enabledMethods.includes(payInvMethod)) {
      setPayInvMethod(enabledMethods[0] ?? "alipay");
    }
  }, [enabledMethods, method, topupMethod, payInvMethod]);

  // 切换工作空间 wid 时立即清空门户、收据、待付操作与退款草稿，杜绝跨空间串用
  useEffect(() => {
    setPortalLink(null);
    setReceiptLink(null);
    setPayingInvoice(null);
    setPayInvResult(null);
    setPayInvPollStatus("idle");
    setCancelInvoiceTarget(null);
    setTopupResult(null);
    setTopupPollStatus("idle");
    setRefundInvoiceId(refundInvoiceParam ?? "");
    setRefundReason("");
    appliedRefundParamRef.current = null;
  }, [wid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const raw = search.plan_intent;
    if (raw && isValidPlanIntentToken(raw)) {
      savePlanIntentToken(raw.trim());
      setActiveIntentToken(raw.trim());
      setIntentExpiredNotice(null);
      return;
    }
    const stored = readPlanIntentToken();
    if (stored) {
      setActiveIntentToken(stored);
    }
  }, [slug, search.plan_intent]);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  useEffect(() => {
    if (checkoutParam === "success") {
      clearPlanIntentToken();
      removeQueryParam("plan_intent");
      setActiveIntentToken(null);
      setMsg({ tone: "ok", text: "支付已提交，权益与账单将在几秒内更新。" });
    } else if (checkoutParam === "cancelled") {
      setMsg({ tone: "info", text: "已取消结账，未产生扣款。" });
    }
  }, [checkoutParam]);

  // AT-056 双层拦截：微信/支付宝仅支持单次预付，自动切换为 prepaid
  const isWalletMethod = method === "alipay" || method === "wechat_pay";
  useEffect(() => {
    if (isWalletMethod && mode === "recurring") {
      setMode("prepaid");
    }
  }, [isWalletMethod, mode]);

  const plansQuery = useQuery({
    queryKey: ["public", "plans"],
    queryFn: ({ signal }) => listPlans(signal),
    staleTime: 60_000,
  });

  const promoQuery = useQuery({
    queryKey: ["public", "promo", promoParam],
    queryFn: ({ signal }) => getPublicPromo(promoParam as string, signal),
    enabled: Boolean(promoParam),
    retry: false,
    staleTime: 30_000,
  });

  const planIntentQuery = useQuery({
    queryKey: ["public", "plan-intent", activeIntentToken],
    queryFn: ({ signal }) => getPlanIntent(activeIntentToken as string, signal),
    enabled: Boolean(activeIntentToken),
    retry: (failureCount, err) => {
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
        return false;
      }
      return failureCount < 1;
    },
    staleTime: 30_000,
  });

  const policiesQuery = useQuery({
    queryKey: ["public", "legal"],
    queryFn: ({ signal }) => fetchLegalPolicies({ signal }),
    staleTime: 60_000,
    retry: 1,
  });
  const legalDocs = extractRequiredLegalDocs(policiesQuery.data);
  const prevLegalVersionRef = useRef<LegalVersionSnapshot | null>(null);
  const [legalVersionChanged, setLegalVersionChanged] = useState(false);

  useEffect(() => {
    const nextSnap = toLegalVersionSnapshot(policiesQuery.data);
    if (!nextSnap) return;
    if (hasLegalVersionChanged(prevLegalVersionRef.current, nextSnap)) {
      setLegalVersionChanged(true);
      setCheckoutSession(null);
      setQrPollStatus("idle");
      setQrPollBusy(false);
    }
    prevLegalVersionRef.current = nextSnap;
  }, [policiesQuery.data]);

  const billQuery = useQuery({
    queryKey: [...basePrefix, "billing"],
    queryFn: ({ signal }) => getWorkspaceBill(wid as string, signal),
    enabled: Boolean(user && wid && isOwner),
  });

  const invoicesQuery = useQuery({
    queryKey: [...basePrefix, "invoices"],
    queryFn: ({ signal }) => listWorkspaceInvoices(wid as string, signal),
    enabled: Boolean(user && wid && isOwner),
  });

  const creditsQuery = useQuery({
    queryKey: ["me", "credits", user?.id ?? "anon"],
    queryFn: ({ signal }) => getMyCredits(signal),
    enabled: Boolean(user && isOwner),
  });

  const checkQrPaymentStatus = async (
    targetWid: string,
    targetSessionRef: string,
    targetSelectionKey: string,
    manual = false,
  ) => {
    if (manual) setQrPollBusy(true);
    try {
      const statusRes = await getCheckoutStatus(targetWid, targetSessionRef);
      if (
        latestWidRef.current !== targetWid ||
        latestSelectionKeyRef.current !== targetSelectionKey
      ) {
        return;
      }
      const status = (statusRes.status ?? "").toLowerCase();
      if (status === "completed" || status === "paid") {
        setQrPollStatus("completed");
        setMsg({ tone: "ok", text: "支付成功，套餐权益已生效" });
        await Promise.all([billQuery.refetch(), invoicesQuery.refetch(), creditsQuery.refetch()]);
      } else if (
        status === "failed" ||
        status === "expired" ||
        status === "cancelled" ||
        status === "canceled"
      ) {
        setQrPollStatus("failed");
        setMsg({ tone: "warn", text: "当前支付二维码已失效或未完成，请重新发起付款。" });
      } else {
        setQrPollStatus("pending");
      }
    } catch (err) {
      if (manual) {
        setMsg({ tone: "danger", text: formatApiError(err) });
      }
    } finally {
      if (manual) setQrPollBusy(false);
    }
  };

  // 微信支付 Native 扫码自动轮询（每 3 秒一次，completed/failed 后停止）
  useEffect(() => {
    if (
      !checkoutSession ||
      checkoutSession.actionType !== "qrcode" ||
      !checkoutSession.sessionRef ||
      checkoutSession.selectionKey !== currentSelectionKey ||
      !wid ||
      checkoutSession.workspaceId !== wid ||
      qrPollStatus === "completed" ||
      qrPollStatus === "failed"
    ) {
      return;
    }
    const targetWid = checkoutSession.workspaceId;
    const targetRef = checkoutSession.sessionRef;
    const targetKey = checkoutSession.selectionKey;
    const timer = window.setInterval(() => {
      void checkQrPaymentStatus(targetWid, targetRef, targetKey, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [checkoutSession, currentSelectionKey, wid, qrPollStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const checkTopupQrStatus = async (targetWid: string, targetRef: string, manual = false) => {
    if (manual) setTopupPollBusy(true);
    try {
      const statusRes = await getCheckoutStatus(targetWid, targetRef);
      if (latestWidRef.current !== targetWid) return;
      const status = (statusRes.status ?? "").toLowerCase();
      if (status === "completed" || status === "paid") {
        setTopupPollStatus("completed");
        setMsg({ tone: "ok", text: "充值支付成功，账户余额已自动入账。" });
        await Promise.all([creditsQuery.refetch(), invoicesQuery.refetch()]);
      } else if (
        status === "failed" ||
        status === "expired" ||
        status === "cancelled" ||
        status === "canceled"
      ) {
        setTopupPollStatus("failed");
        setMsg({ tone: "warn", text: "当前充值二维码已失效或未完成，请重新发起充值。" });
      } else {
        setTopupPollStatus("pending");
      }
    } catch (err) {
      if (manual) setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      if (manual) setTopupPollBusy(false);
    }
  };

  // 充值微信扫码自动轮询（每 3 秒一次）
  useEffect(() => {
    if (
      !wid ||
      !topupResult ||
      topupResult.action_type !== "qrcode" ||
      !topupResult.session_ref ||
      topupPollStatus === "completed" ||
      topupPollStatus === "failed"
    ) {
      return;
    }
    const targetWid = wid;
    const targetRef = topupResult.session_ref;
    const timer = window.setInterval(() => {
      void checkTopupQrStatus(targetWid, targetRef, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [wid, topupResult, topupPollStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const checkPayInvQrStatus = async (targetWid: string, targetRef: string, manual = false) => {
    if (manual) setPayInvPollBusy(true);
    try {
      const statusRes = await getCheckoutStatus(targetWid, targetRef);
      if (latestWidRef.current !== targetWid) return;
      const status = (statusRes.status ?? "").toLowerCase();
      if (status === "completed" || status === "paid") {
        setPayInvPollStatus("completed");
        setMsg({ tone: "ok", text: "账单支付成功，权益与状态已更新。" });
        await Promise.all([invoicesQuery.refetch(), creditsQuery.refetch(), billQuery.refetch()]);
      } else if (
        status === "failed" ||
        status === "expired" ||
        status === "cancelled" ||
        status === "canceled"
      ) {
        setPayInvPollStatus("failed");
        setMsg({ tone: "warn", text: "当前账单支付二维码已失效或未完成，请重新发起付款。" });
      } else {
        setPayInvPollStatus("pending");
      }
    } catch (err) {
      if (manual) setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      if (manual) setPayInvPollBusy(false);
    }
  };

  // 待付账单微信扫码自动轮询（每 3 秒一次）
  useEffect(() => {
    if (
      !wid ||
      !payingInvoice ||
      !payInvResult ||
      payInvResult.action_type !== "qrcode" ||
      !payInvResult.session_ref ||
      payInvPollStatus === "completed" ||
      payInvPollStatus === "failed"
    ) {
      return;
    }
    const targetWid = wid;
    const targetRef = payInvResult.session_ref;
    const timer = window.setInterval(() => {
      void checkPayInvQrStatus(targetWid, targetRef, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [wid, payingInvoice, payInvResult, payInvPollStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const allPlans = plansQuery.data ?? [];
  const upgradePlans = allPlans.filter((p) => p.tier !== "free" && p.tier !== "enterprise");

  // 处理已过期或无效的 plan_intent
  useEffect(() => {
    if (!activeIntentToken || !planIntentQuery.isError) return;
    const err = planIntentQuery.error;
    if (
      err instanceof ApiError &&
      (err.status === 410 || err.status === 404 || err.code === "plan_intent_expired")
    ) {
      clearPlanIntentToken();
      removeQueryParam("plan_intent");
      setActiveIntentToken(null);
      setIntentExpiredNotice(
        "此前保存的套餐选择引用已过期或无效（有效期 30 分钟）。请返回官网重新选择，或直接在下方手动选择方案。",
      );
    }
  }, [activeIntentToken, planIntentQuery.isError, planIntentQuery.error]);

  const intentData = planIntentQuery.data ?? null;
  const matchedIntentPlan = useMemo(() => {
    if (!intentData) return null;
    return (
      allPlans.find((p) => p.id === intentData.plan_id) ??
      allPlans.find((p) => p.tier.toLowerCase() === intentData.tier.toLowerCase()) ??
      null
    );
  }, [allPlans, intentData]);

  // 结合最新 /api/v1/plans 预填目标套餐、周期与币种（仅预填一次，不自动下单）
  useEffect(() => {
    if (!activeIntentToken || !intentData || allPlans.length === 0) return;
    const key = `${activeIntentToken}:${wid ?? "none"}`;
    if (appliedIntentRef.current === key) return;
    appliedIntentRef.current = key;
    if (intentData.tier !== "free" && intentData.tier !== "enterprise" && matchedIntentPlan) {
      setPlanId(matchedIntentPlan.id);
      setPeriod(intentData.cycle === "year" ? "year" : "month");
      setCurrency(intentData.currency === "USD" ? "USD" : "CNY");
    }
  }, [activeIntentToken, intentData, allPlans.length, matchedIntentPlan, wid]);

  // 活动页直跳携带 ?plan=pro&period=year&currency=USD 时响应式预选
  useEffect(() => {
    if (!planParam || upgradePlans.length === 0 || activeIntentToken) return;
    if (appliedPlanParamRef.current === planParam) return;
    const hit = upgradePlans.find((p) => p.tier.toLowerCase() === planParam || p.id.toLowerCase() === planParam);
    if (hit) {
      appliedPlanParamRef.current = planParam;
      setPlanId(hit.id);
    }
  }, [planParam, upgradePlans, activeIntentToken]);

  useEffect(() => {
    if (!periodParam || activeIntentToken) return;
    if (appliedPeriodParamRef.current === periodParam) return;
    appliedPeriodParamRef.current = periodParam;
    setPeriod(periodParam);
  }, [periodParam, activeIntentToken]);

  useEffect(() => {
    if (!currencyParam || activeIntentToken) return;
    if (appliedCurrencyParamRef.current === currencyParam) return;
    appliedCurrencyParamRef.current = currencyParam;
    setCurrency(currencyParam);
  }, [currencyParam, activeIntentToken]);

  // 账单详情页点击「申请退款」携带 ?refund_invoice=<id> 时自动预填并滚动到退款区
  useEffect(() => {
    if (!refundInvoiceParam || !isOwner) return;
    if (appliedRefundParamRef.current === refundInvoiceParam) return;
    appliedRefundParamRef.current = refundInvoiceParam;
    setRefundInvoiceId(refundInvoiceParam);
    const timer = window.setTimeout(() => {
      refundSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [refundInvoiceParam, isOwner]);

  const handleClearIntent = () => {
    clearPlanIntentToken();
    removeQueryParam("plan_intent");
    setActiveIntentToken(null);
    setIntentExpiredNotice(null);
    appliedIntentRef.current = null;
  };

  useEffect(() => {
    if (!planId && upgradePlans.length > 0 && !activeIntentToken) {
      const pro = upgradePlans.find((p) => p.tier === "pro") ?? upgradePlans[0];
      if (pro) setPlanId(pro.id);
    }
  }, [planId, upgradePlans, activeIntentToken]);

  useEffect(() => {
    if (!planId && upgradePlans.length > 0 && activeIntentToken && planIntentQuery.isError) {
      const pro = upgradePlans.find((p) => p.tier === "pro") ?? upgradePlans[0];
      if (pro) setPlanId(pro.id);
    }
  }, [planId, upgradePlans, activeIntentToken, planIntentQuery.isError]);

  const selectedPlan = useMemo(
    () =>
      upgradePlans.find((p) => p.id === planId) ??
      allPlans.find((p) => p.id === planId) ??
      null,
    [upgradePlans, allPlans, planId],
  );
  const currentQuoteMinor = useMemo(
    () => resolvePlanQuoteMinor(selectedPlan, currency, period),
    [selectedPlan, currency, period],
  );
  const annualSavePct = useMemo(
    () => computeAnnualSavePercent(selectedPlan, currency),
    [selectedPlan, currency],
  );

  const activePromo = promoQuery.data?.active ? promoQuery.data : null;
  const estimatedAfterPromoMinor = useMemo(
    () =>
      activePromo
        ? resolvePromoEstimatedMinor(activePromo, selectedPlan, currency, period, currentQuoteMinor)
        : currentQuoteMinor,
    [activePromo, selectedPlan, currency, period, currentQuoteMinor],
  );

  const creditBalances = creditsQuery.data?.balances ?? { CNY: 0, USD: 0 };
  const creditLedger = creditsQuery.data?.ledger ?? [];
  const topupEnabled = creditsQuery.data?.topup_enabled !== false;
  const autoApplyEnabled = Boolean(creditsQuery.data?.auto_apply_enabled);
  const availableCreditForCurrency = creditBalances[currency] ?? 0;

  // 若后台开启新账单自动抵扣且当前币种有可用余额，仅在首次加载时初始化勾选
  useEffect(() => {
    if (!creditsQuery.data || !wid) return;
    const initKey = `${wid}:${currency}`;
    if (autoApplyInitRef.current === initKey) return;
    autoApplyInitRef.current = initKey;
    if (autoApplyEnabled && availableCreditForCurrency > 0) {
      setUseCredit(true);
    }
  }, [creditsQuery.data, wid, currency, autoApplyEnabled, availableCreditForCurrency]);

  // 平台关闭余额充值时自动收起充值表单
  useEffect(() => {
    if (!topupEnabled && topupOpen) {
      setTopupOpen(false);
    }
  }, [topupEnabled, topupOpen]);

  const estimatedCreditDeduct =
    useCredit && estimatedAfterPromoMinor !== null
      ? Math.min(availableCreditForCurrency, estimatedAfterPromoMinor)
      : 0;
  const estimatedPayableAfterCredit =
    estimatedAfterPromoMinor !== null
      ? Math.max(0, estimatedAfterPromoMinor - estimatedCreditDeduct)
      : null;

  const runWithStepUp = async (fn: () => Promise<void>) => {
    setMsg(null);
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => fn);
        setStepUpOpen(true);
        return;
      }
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <DashboardShell title="套餐与账单">
        <BillingPageSkeleton />
      </DashboardShell>
    );
  }
  if (!user || !currentWs || !wid) {
    return (
      <DashboardShell title="套餐与账单">
        <div className="py-12">
          <EmptyState kind="forbidden" title="无权访问计费信息" />
        </div>
      </DashboardShell>
    );
  }

  const executeCheckoutRequest = async (snapshot: {
    wid: string;
    selectionKey: string;
    planId: string;
    planLabel: string;
    period: "month" | "year";
    currency: "CNY" | "USD";
    method: "card" | "alipay" | "wechat_pay";
    mode: "recurring" | "prepaid";
    policyId: string;
    quoteMinor: number | null;
    useCredit: boolean;
    promoSlug?: string;
  }) => {
    if (latestSelectionKeyRef.current !== snapshot.selectionKey) {
      return;
    }

    setCheckoutSession(null);
    setMsg(null);
    const reqSeq = checkoutReqSeqRef.current + 1;
    checkoutReqSeqRef.current = reqSeq;
    setActiveCheckoutSeq(reqSeq);

    try {
      const result = await createCheckout(snapshot.wid, {
        plan_id: snapshot.planId,
        period: snapshot.period,
        currency: snapshot.currency,
        method: snapshot.method,
        mode: snapshot.mode,
        policy_id: snapshot.policyId,
        use_credit: Boolean(snapshot.useCredit),
        ...(snapshot.promoSlug ? { promo_slug: snapshot.promoSlug } : {}),
      });

      if (
        checkoutReqSeqRef.current !== reqSeq ||
        latestSelectionKeyRef.current !== snapshot.selectionKey
      ) {
        return;
      }

      // 下单成功无论是否付款完成，立即刷新账单列表
      void invoicesQuery.refetch();

      if (result.paid_by_credit) {
        await Promise.all([billQuery.refetch(), creditsQuery.refetch()]);
        setMsg({
          tone: "ok",
          text: result.invoice_no
            ? `已使用账户余额支付成功，套餐立即生效（账单号 ${result.invoice_no}）。`
            : "已使用账户余额支付成功，套餐立即生效。",
        });
        return;
      }

      const isQr = result.action_type === "qrcode";
      setCheckoutSession({
        url: result.url,
        actionType: result.action_type,
        qrCodeUrl: result.qr_code_url,
        sessionRef: result.session_ref,
        provider: result.provider,
        amountMinor: result.amount_minor,
        payableMinor: result.payable_minor,
        creditAppliedMinor: result.credit_applied_minor,
        sessionCurrency: result.currency,
        invoiceId: result.invoice_id,
        invoiceNo: result.invoice_no,
        selectionKey: snapshot.selectionKey,
        workspaceId: snapshot.wid,
        planLabel: snapshot.planLabel,
        period: snapshot.period,
        currency: snapshot.currency,
        method: snapshot.method,
        mode: snapshot.mode,
        quoteMinor: snapshot.quoteMinor,
      });
      setQrPollStatus(isQr ? "pending" : "idle");
      if (snapshot.useCredit) {
        void creditsQuery.refetch();
      }
      const invTag = result.invoice_no ? `（账单号 ${result.invoice_no}）` : "";
      setMsg({
        tone: "ok",
        text: isQr
          ? `账单已生成${invTag}，请使用微信扫一扫完成支付。`
          : snapshot.method === "alipay" && isLiveBilling
            ? `账单已生成${invTag}，支付宝收银台已就绪。`
            : isLiveBilling
              ? `账单已生成${invTag}，请点击下方按钮前往付款。`
              : `测试结账链接已生成${invTag}（不会真实扣款）。`,
      });
    } catch (err) {
      if (
        checkoutReqSeqRef.current !== reqSeq ||
        latestSelectionKeyRef.current !== snapshot.selectionKey
      ) {
        return;
      }
      setCheckoutSession(null);
      if (err instanceof ApiError && err.status === 403 && err.code === "step_up_required") {
        setPendingAction(() => () => executeCheckoutRequest(snapshot));
        setStepUpOpen(true);
        return;
      }
      setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      setActiveCheckoutSeq((current) => (current === reqSeq ? null : current));
    }
  };

  const handleCheckout = async (e: FormEvent) => {
    e.preventDefault();
    if (isCheckoutDisabled) {
      setMsg({ tone: "info", text: "当前环境暂未开放付费结账，仅展示定价与配额参考。" });
      return;
    }
    if (!planId || !legalDocs.ready || !legalDocs.terms) {
      setMsg({ tone: "warn", text: "未能加载生效中的服务条款或隐私告知版本，请点击“重新加载协议”后重试。" });
      return;
    }
    setLegalVersionChanged(false);
    await executeCheckoutRequest({
      wid,
      selectionKey: currentSelectionKey,
      planId,
      planLabel: selectedPlan ? formatTierLabel(selectedPlan.tier) : "已选套餐",
      period,
      currency,
      method,
      mode,
      policyId: legalDocs.terms.id,
      quoteMinor: estimatedAfterPromoMinor ?? currentQuoteMinor,
      useCredit: useCredit && availableCreditForCurrency > 0,
      promoSlug: activePromo?.slug,
    });
  };

  const handleTopupSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!topupEnabled) {
      setMsg({ tone: "warn", text: "平台当前已暂停开放账户余额充值功能。" });
      return;
    }
    const parsedMajor = Number(topupAmountText.trim());
    const amountMinor = Math.round(parsedMajor * 100);
    if (
      !Number.isFinite(parsedMajor) ||
      amountMinor < MIN_TOPUP_AMOUNT_MINOR ||
      amountMinor > MAX_TOPUP_AMOUNT_MINOR
    ) {
      setMsg({ tone: "warn", text: "单次充值金额须在 1.00 至 100,000.00 之间。" });
      return;
    }
    setTopupBusy(true);
    setTopupResult(null);
    setTopupPollStatus("idle");
    try {
      await runWithStepUp(async () => {
        const res = await topupCredit({
          currency: topupCurrency,
          amount_minor: amountMinor,
          method: topupMethod,
        });
        setTopupResult(res);
        setTopupPollStatus(res.action_type === "qrcode" ? "pending" : "idle");
        void invoicesQuery.refetch();
        setMsg({
          tone: "ok",
          text: res.invoice_no
            ? `充值账单 ${res.invoice_no} 已创建，完成付款后余额自动入账。`
            : "充值账单已创建，完成付款后余额自动入账。",
        });
      });
    } finally {
      setTopupBusy(false);
    }
  };

  const handleRenewNow = () => {
    const targetTier = (billQuery.data?.tier ?? currentWs.tier).toLowerCase();
    const match = upgradePlans.find((p) => p.tier.toLowerCase() === targetTier);
    if (match) {
      setPlanId(match.id);
    }
    checkoutSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const bill = billQuery.data;
  const invoices = invoicesQuery.data ?? [];
  const currentTier = (bill?.tier ?? currentWs.tier).toLowerCase();
  const billMode = (bill?.mode ?? "free").toLowerCase();
  const intentCycle: "month" | "year" = intentData?.cycle === "year" ? "year" : "month";
  const intentCurrency: "CNY" | "USD" = intentData?.currency === "USD" ? "USD" : "CNY";
  const intentQuoteMinor = resolvePlanQuoteMinor(matchedIntentPlan, intentCurrency, intentCycle);
  const intentPeriodLabel = intentCycle === "year" ? "年付" : "月付";

  const isFormDivergedFromIntent = Boolean(
    intentData &&
      intentData.tier !== "free" &&
      intentData.tier !== "enterprise" &&
      ((matchedIntentPlan && planId && planId !== matchedIntentPlan.id) ||
        period !== intentCycle ||
        currency !== intentCurrency),
  );

  const checkoutBusy =
    activeCheckoutSeq !== null && activeCheckoutSeq === checkoutReqSeqRef.current;

  const validCheckoutSession =
    checkoutSession && checkoutSession.selectionKey === currentSelectionKey
      ? checkoutSession
      : null;

  const validPortalLink =
    portalLink && portalLink.workspaceId === wid ? portalLink : null;

  const validReceiptLink =
    receiptLink && receiptLink.workspaceId === wid ? receiptLink : null;

  const billingSubtitle = isCheckoutDisabled
    ? `${currentWs.name} · 暂未开放付费结账`
    : isLiveBilling
      ? currentWs.name
      : `${currentWs.name} · 沙箱测试模式`;

  const planIntentBanner = (() => {
    if (intentExpiredNotice) {
      return (
        <Alert tone="warn" title="套餐选择已失效">
          <div className="space-y-2.5">
            <p className="text-xs leading-relaxed">{intentExpiredNotice}</p>
            <div className="flex flex-wrap gap-2">
              <a href={pricingHref} className="lk-btn lk-btn-primary lk-btn-sm no-underline">
                重新选择方案
              </a>
              <Button variant="ghost" size="sm" onClick={() => setIntentExpiredNotice(null)}>
                知道了
              </Button>
            </div>
          </div>
        </Alert>
      );
    }

    if (!activeIntentToken) return null;

    if (planIntentQuery.isLoading) {
      return (
        <Alert tone="info" title="正在读取官网套餐选择">
          正在核对最新价目表，请稍候（不会自动扣款）…
        </Alert>
      );
    }

    if (planIntentQuery.isError) {
      return (
        <Alert tone="warn" title="未能读取官网套餐选择">
          <div className="space-y-2.5">
            <p className="text-xs leading-relaxed">
              {formatApiError(planIntentQuery.error)} 您可以重试读取、返回官网重选，或直接在下方手动选择方案。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" size="sm" onClick={() => void planIntentQuery.refetch()}>
                重试读取
              </Button>
              <a href={pricingHref} className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                重新选择方案
              </a>
              <Button variant="ghost" size="sm" onClick={handleClearIntent}>
                清除预设
              </Button>
            </div>
          </div>
        </Alert>
      );
    }

    if (!intentData) return null;

    if (intentData.tier === "free") {
      return (
        <Alert tone="info" title="来自官网的初始套餐选择：免费版">
          <div className="space-y-2.5">
            <p className="text-xs leading-relaxed">
              当前工作空间「{currentWs.name}」
              {currentTier === "free"
                ? "已是免费版，无需下单或付款。"
                : `当前处于「${formatTierLabel(currentTier)}」。`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" size="sm" onClick={handleClearIntent}>
                清除预设
              </Button>
              <a href={pricingHref} className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
                返回官网重选
              </a>
            </div>
          </div>
        </Alert>
      );
    }

    return (
      <Alert tone={isOwner ? "info" : "warn"} title="来自官网的初始套餐选择（不会自动扣款）">
        <div className="space-y-2.5">
          <p className="text-xs leading-relaxed">
            初始方案：<strong>{formatTierLabel(intentData.tier)}</strong> · 周期：
            <strong>{intentPeriodLabel}</strong> · 币种：<strong>{intentCurrency}</strong> ·
            参考核定价格：
            <strong className="lk-tabular">
              {intentQuoteMinor !== null
                ? `${formatMoney(intentQuoteMinor, intentCurrency)} / ${intentCycle === "year" ? "年" : "月"}`
                : plansQuery.isLoading
                  ? "正在获取最新报价…"
                  : "请以下方账单选项为准"}
            </strong>{" "}
            · 当前空间：<strong>{currentWs.name}</strong>
          </p>
          {isFormDivergedFromIntent ? (
            <p
              data-testid="plan-intent-diverged-notice"
              className="text-xs font-medium leading-relaxed text-[var(--fg)]"
            >
              您已在下方调整为新的结账选项，实际下单将以下方当前结账报价为准。
            </p>
          ) : null}
          <p className="text-xs leading-relaxed">
            {isOwner
              ? "不会自动扣款，确认条款并手动点击生成结账链接后才会发起支付。"
              : "仅空间所有者可管理账单与下单；已为您保留此套餐选择，请切换回您拥有的工作空间后继续确认。"}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" size="sm" onClick={handleClearIntent}>
              清除预设
            </Button>
            <a href={pricingHref} className="lk-btn lk-btn-secondary lk-btn-sm no-underline">
              返回官网重选
            </a>
          </div>
        </div>
      </Alert>
    );
  })();

  const payingInvCurrency =
    (payingInvoice?.currency || "CNY").toUpperCase() === "USD" ? "USD" : "CNY";
  const payingInvOutstanding = payingInvoice
    ? Math.max(0, payingInvoice.amount_minor - (payingInvoice.credit_applied_minor ?? 0) - (payingInvoice.paid_minor ?? 0))
    : 0;
  const payingInvCreditAvail = creditBalances[payingInvCurrency] ?? 0;

  return (
    <DashboardShell title="套餐与账单" subtitle={billingSubtitle}>
      <div className="space-y-6">
        {planIntentBanner}

        {/* 活动横幅（URL 带 ?promo=<slug>） */}
        {promoParam && promoQuery.data ? (
          activePromo ? (
            <Alert
              tone="ok"
              title={`已应用节日活动：${activePromo.name || activePromo.slug}`}
            >
              <div className="space-y-1 text-xs leading-relaxed">
                {activePromo.headline ? <p className="font-medium text-[var(--fg)]">{activePromo.headline}</p> : null}
                <p>
                  {activePromo.badge ? `${activePromo.badge} · ` : ""}
                  活动折扣仅作展示参考，最终优惠金额严格以服务端下单核定为准。
                </p>
              </div>
            </Alert>
          ) : (
            <Alert tone="info" title={`活动「${promoQuery.data.name || promoParam}」暂未生效`}>
              <p className="text-xs">当前活动未开启、尚未开始或已结束，下单将按标准价格核算。</p>
            </Alert>
          )
        ) : null}

        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {!isOwner ? (
          <div className="py-10">
            <EmptyState
              kind="forbidden"
              title="仅空间所有者可管理订阅与付款"
              description={`当前工作空间处于「${formatTierLabel(currentWs.tier)}」套餐。如需升级额度、查看发票或申请退款，请联系空间所有者。`}
            />
          </div>
        ) : (
          <div className="dash-split-stack">
            {/* 1. 当前订阅与配额（开放式水平分节，无外盒套娃） */}
            <section className="space-y-5 pb-7">
              {billQuery.isError ? (
                <Alert tone="danger" title="加载当前订阅与配额失败">
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                    <span>{formatApiError(billQuery.error)}</span>
                    <Button size="sm" variant="secondary" onClick={() => void billQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                </Alert>
              ) : null}
              {plansQuery.isError ? (
                <Alert tone="warn" title="加载套餐报价列表失败">
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                    <span>{formatApiError(plansQuery.error)}</span>
                    <Button size="sm" variant="secondary" onClick={() => void plansQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                </Alert>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold tracking-tight text-[var(--fg)]">
                    当前套餐：{formatTierLabel(bill?.tier ?? currentWs.tier)}
                  </h2>
                  <p className="text-xs text-[var(--muted)]">
                    计费模式：{formatBillModeLabel(bill?.mode ?? "free")} · 状态：
                    {formatSubStatusLabel(bill?.status ?? "active")}
                    {bill?.renew_at ? ` · 下次续费：${formatDateTime(bill.renew_at)}` : ""}
                    {bill?.end_at ? ` · 到期时间：${formatDateTime(bill.end_at)}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {cardEnabled && !isCheckoutDisabled ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        const reqWid = wid;
                        void runWithStepUp(async () => {
                          const url = await openBillingPortal(reqWid);
                          if (latestWidRef.current !== reqWid) return;
                          setPortalLink({ url, workspaceId: reqWid });
                          setMsg({
                            tone: "ok",
                            text: isLiveBilling ? "已生成账单门户链接。" : "已生成测试账单管理链接。",
                          });
                        });
                      }}
                    >
                      账单门户
                    </Button>
                  ) : null}
                  {bill?.status === "cancelling" ? (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runWithStepUp(async () => {
                          await resumeSubscription(wid);
                          await billQuery.refetch();
                          setMsg({ tone: "ok", text: "已恢复自动续费。" });
                        })
                      }
                    >
                      恢复续费
                    </Button>
                  ) : currentTier !== "free" && billMode === "recurring" ? (
                    <Button variant="danger" size="sm" onClick={() => setCancelOpen(true)}>
                      期末取消续费
                    </Button>
                  ) : currentTier !== "free" && billMode === "prepaid" ? (
                    <Button variant="primary" size="sm" onClick={handleRenewNow}>
                      立即续费
                    </Button>
                  ) : null}
                </div>
              </div>

              {validPortalLink ? (
                <div data-testid="portal-link-box">
                  <Alert tone="ok" title={isLiveBilling ? "账单门户链接已就绪" : "测试账单门户链接已生成"}>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <a
                        href={validPortalLink.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                      >
                        打开账单门户
                      </a>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          void writeClipboard(validPortalLink.url).then((ok) => {
                            setMsg(
                              ok
                                ? { tone: "ok", text: "已复制账单门户链接至剪贴板。" }
                                : { tone: "warn", text: "复制失败，请手动复制账单门户链接。" },
                            );
                          });
                        }}
                      >
                        复制门户链接
                      </Button>
                    </div>
                  </Alert>
                </div>
              ) : null}

              <div className="grid gap-5 border-t border-[var(--line)] pt-5 md:grid-cols-2">
                {(bill?.usage ?? []).map((u) => {
                  const isByteMetric = u.metric === "bytes_stored" || u.metric === "bytes_egress";
                  const atLimit =
                    typeof u.limit === "number" && u.limit > 0 && u.used + u.reserved >= u.limit;
                  return (
                    <div key={u.metric} className="space-y-1">
                      <QuotaBar
                        label={
                          atLimit ? `${formatMetricLabel(u.metric)}（已达上限）` : formatMetricLabel(u.metric)
                        }
                        used={u.used}
                        reserved={u.reserved}
                        limit={u.limit}
                        formatValue={isByteMetric ? formatDecimalBytes : undefined}
                      />
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 2. 账户余额（Stripe 左右分栏开放版式） */}
            <section className="dash-split-section border-t border-[var(--line)]">
              <div className="dash-split-aside">
                <h2 className="dash-split-title">账户余额</h2>
                <p className="dash-split-desc">
                  预存余额按账号归属，支持人民币与美元独立结算，下单或支付待付账单时可勾选自动抵扣。
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setLedgerOpen((v) => !v)}
                  >
                    {ledgerOpen ? "收起流水" : `最近流水（${creditLedger.length}）`}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={isCheckoutDisabled || !topupEnabled}
                    onClick={() => setTopupOpen((v) => !v)}
                  >
                    {!topupEnabled ? "暂未开放充值" : topupOpen ? "收起充值" : "充值余额"}
                  </Button>
                </div>
              </div>

              <div className="dash-split-body">
                {creditsQuery.isError ? (
                  <Alert tone="danger" title="加载账户余额失败">
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                      <span>{formatApiError(creditsQuery.error)}</span>
                      <Button size="sm" variant="secondary" onClick={() => void creditsQuery.refetch()}>
                        重试
                      </Button>
                    </div>
                  </Alert>
                ) : null}
                <div className="grid gap-4 border-b border-[var(--line)] pb-4 sm:grid-cols-2 sm:divide-x sm:divide-[var(--line)]">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-xs text-[var(--muted)]">人民币余额（CNY）</div>
                      <div className="lk-tabular mt-1 text-2xl font-semibold tracking-tight text-[var(--fg)]">
                        {creditsQuery.isLoading ? "…" : formatMoney(creditBalances.CNY, "CNY")}
                      </div>
                    </div>
                    <StatusBadge tone="neutral" dot={false} label="CNY" />
                  </div>
                  <div className="flex items-center justify-between gap-3 sm:pl-5">
                    <div>
                      <div className="text-xs text-[var(--muted)]">美元余额（USD）</div>
                      <div className="lk-tabular mt-1 text-2xl font-semibold tracking-tight text-[var(--fg)]">
                        {creditsQuery.isLoading ? "…" : formatMoney(creditBalances.USD, "USD")}
                      </div>
                    </div>
                    <StatusBadge tone="neutral" dot={false} label="USD" />
                  </div>
                </div>

                {!topupEnabled ? (
                  <p className="text-xs text-[var(--muted)]">
                    平台当前已暂时关闭余额充值功能；已有账户余额仍可用于账单抵扣。
                  </p>
                ) : null}

                {topupOpen && topupEnabled ? (
                  <form className="space-y-4 pt-1" onSubmit={handleTopupSubmit}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-[var(--fg)]">在线充值余额</h3>
                      <div className="flex flex-wrap gap-1.5">
                        {TOPUP_PRESETS[topupCurrency].map((presetMinor) => (
                          <Button
                            key={presetMinor}
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => setTopupAmountText(String(presetMinor / 100))}
                          >
                            {formatMoney(presetMinor, topupCurrency)}
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <Field label="充值币种">
                        {(props) => (
                          <Select
                            {...props}
                            value={topupCurrency}
                            onChange={(e) => {
                              const next = e.target.value as "CNY" | "USD";
                              setTopupCurrency(next);
                              const presetVal = TOPUP_PRESETS[next][1] ?? TOPUP_PRESETS[next][0] ?? 1000;
                              setTopupAmountText(String(presetVal / 100));
                            }}
                          >
                            <option value="CNY">CNY（人民币）</option>
                            <option value="USD">USD（美元）</option>
                          </Select>
                        )}
                      </Field>
                      <Field label={`充值金额（${topupCurrency === "USD" ? "美元" : "元"}）`}>
                        {(props) => (
                          <TextInput
                            {...props}
                            type="number"
                            min="1"
                            max="100000"
                            step="0.01"
                            value={topupAmountText}
                            onChange={(e) => setTopupAmountText(e.target.value)}
                            placeholder="1.00 - 100000.00"
                          />
                        )}
                      </Field>
                      <Field label="支付方式">
                        {(props) => (
                          <Select
                            {...props}
                            value={topupMethod}
                            onChange={(e) =>
                              setTopupMethod(e.target.value as "alipay" | "wechat_pay" | "card")
                            }
                          >
                            {enabledMethods.map((m) => (
                              <option key={m} value={m}>
                                {formatPayMethodLabel(m)}
                              </option>
                            ))}
                          </Select>
                        )}
                      </Field>
                    </div>
                    {(topupMethod === "alipay" || topupMethod === "wechat_pay") &&
                    topupCurrency === "USD" ? (
                      <Alert tone="warn">
                        微信支付与支付宝通道通常仅支持人民币（CNY）结算；若需充值美元（USD），建议切换为信用卡 / 借记卡或改选 CNY。
                      </Alert>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        pending={topupBusy || busy}
                        loadingLabel="创建充值账单…"
                      >
                        立即充值
                      </Button>
                      <span className="text-xs text-[var(--muted)]">
                        单次范围 1.00–100,000.00，提交后自动创建充值账单，支付完成后即时入账。
                      </span>
                    </div>

                    {topupResult ? (
                      <div className="border-t border-[var(--line)] pt-4">
                        {topupResult.action_type === "qrcode" ? (
                          <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                            <div className="shrink-0 rounded-[10px] border border-[var(--line)] bg-white p-2.5">
                              <QrCodeSvg
                                value={topupResult.qr_code_url || topupResult.url || ""}
                                size={176}
                                ariaLabel="微信充值扫码二维码"
                              />
                            </div>
                            <div className="space-y-1.5 text-xs text-[var(--muted)]">
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="font-semibold text-[var(--fg)]">
                                  请使用微信扫码完成充值
                                  {topupResult.invoice_no ? `（${topupResult.invoice_no}）` : ""}
                                </p>
                                <StatusBadge
                                  tone={
                                    topupPollStatus === "completed"
                                      ? "ok"
                                      : topupPollStatus === "failed"
                                        ? "danger"
                                        : "brand"
                                  }
                                  label={
                                    topupPollStatus === "completed"
                                      ? "充值成功"
                                      : topupPollStatus === "failed"
                                        ? "已失效"
                                        : "等待扫码支付"
                                  }
                                />
                              </div>
                              <p>
                                {topupPollStatus === "completed"
                                  ? "充值已完成，账户余额已更新。"
                                  : topupPollStatus === "failed"
                                    ? "二维码已失效，请重新发起充值。"
                                    : "系统每 3 秒自动同步支付结果，您也可手动刷新。"}
                              </p>
                              {topupPollStatus !== "completed" ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  pending={topupPollBusy}
                                  loadingLabel="查询中…"
                                  onClick={() => {
                                    if (topupResult.session_ref) {
                                      void checkTopupQrStatus(wid, topupResult.session_ref, true);
                                    } else {
                                      void Promise.all([creditsQuery.refetch(), invoicesQuery.refetch()]);
                                    }
                                  }}
                                >
                                  刷新余额与账单
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        ) : topupResult.url ? (
                          <div className="flex flex-wrap items-center gap-2">
                            {topupResult.invoice_no ? (
                              <span className="lk-mono text-xs text-[var(--muted)]">
                                {topupResult.invoice_no}
                              </span>
                            ) : null}
                            <a
                              href={topupResult.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                            >
                              前往收银台付款
                            </a>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                void Promise.all([creditsQuery.refetch(), invoicesQuery.refetch()])
                              }
                            >
                              刷新余额
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </form>
                ) : null}

                {ledgerOpen ? (
                  <div className="dash-table-frame">
                    {creditLedger.length === 0 ? (
                      <p className="p-5 text-center text-xs text-[var(--muted)]">暂无余额变动流水。</p>
                    ) : (
                      <table className="dash-table" style={{ minWidth: 520 }}>
                        <thead>
                          <tr>
                            <th>时间</th>
                            <th>类型</th>
                            <th>变动金额</th>
                            <th>变动后余额</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {creditLedger.map((entry) => (
                            <tr key={entry.id}>
                              <td className="lk-tabular text-xs text-[var(--muted)]">
                                {formatDateTime(entry.created_at)}
                              </td>
                              <td className="text-xs">{formatCreditKindLabel(entry.kind)}</td>
                              <td
                                className={`lk-tabular text-xs font-medium ${
                                  entry.delta_minor >= 0 ? "text-[var(--ok)]" : "text-[var(--danger)]"
                                }`}
                              >
                                {entry.delta_minor >= 0 ? "+" : ""}
                                {formatMoney(entry.delta_minor, entry.currency)}
                              </td>
                              <td className="lk-tabular text-xs">
                                {formatMoney(entry.balance_after_minor, entry.currency)}
                              </td>
                              <td className="text-xs text-[var(--muted)]">{entry.reason || "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ) : null}
              </div>
            </section>

            {/* 3. 升级结账（Stripe 左右分栏开放版式） */}
            <section
              id="checkout-section"
              ref={checkoutSectionRef}
              className="dash-split-section"
            >
              <div className="dash-split-aside">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="dash-split-title">
                    {isCheckoutDisabled
                      ? "升级套餐（暂未开售）"
                      : isLiveBilling
                        ? "升级或续费套餐"
                        : "升级套餐（测试模式）"}
                  </h2>
                  <StatusBadge
                    tone={isCheckoutDisabled ? "neutral" : isLiveBilling ? "ok" : "warn"}
                    dot={false}
                    label={isCheckoutDisabled ? "暂未开放结账" : isLiveBilling ? "正式结账" : "沙箱测试"}
                  />
                </div>
                <p className="dash-split-desc">
                  {isCheckoutDisabled
                    ? "当前环境暂未开放付费结账，以下套餐与配额仅作参考，不会发起任何扣款。"
                    : "选择目标套餐、计费周期与结算币种，系统将按最新价目表实时核定报价；确认提交前不会扣款。"}
                </p>
              </div>

              <div className="dash-split-body">
                <form className="space-y-4" onSubmit={handleCheckout}>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="目标套餐">
                      {(props) => (
                        <Select {...props} value={planId} onChange={(e) => setPlanId(e.target.value)}>
                          {upgradePlans.map((p) => (
                            <option key={p.id} value={p.id}>
                              {formatTierLabel(p.tier)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="计费周期">
                      {(props) => (
                        <Select
                          {...props}
                          value={period}
                          onChange={(e) => setPeriod(e.target.value as "month" | "year")}
                        >
                          <option value="month">按月计费</option>
                          <option value="year">
                            {annualSavePct > 0 ? `按年计费（立省 ${annualSavePct}%）` : "按年计费"}
                          </option>
                        </Select>
                      )}
                    </Field>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label="币种">
                      {(props) => (
                        <Select
                          {...props}
                          value={currency}
                          onChange={(e) => setCurrency(e.target.value as "CNY" | "USD")}
                        >
                          <option value="CNY">CNY（人民币）</option>
                          <option value="USD">USD（美元）</option>
                        </Select>
                      )}
                    </Field>
                    <Field label="支付方式">
                      {(props) => (
                        <Select
                          {...props}
                          value={method}
                          onChange={(e) => {
                            const nextMethod = e.target.value as "card" | "alipay" | "wechat_pay";
                            setMethod(nextMethod);
                            if (
                              (nextMethod === "alipay" || nextMethod === "wechat_pay") &&
                              mode === "recurring"
                            ) {
                              setMode("prepaid");
                            }
                          }}
                        >
                          {enabledMethods.map((m) => (
                            <option key={m} value={m}>
                              {formatPayMethodLabel(m)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="计费模式">
                      {(props) => (
                        <Select
                          {...props}
                          value={mode}
                          disabled={isWalletMethod}
                          onChange={(e) => setMode(e.target.value as "recurring" | "prepaid")}
                        >
                          <option value="recurring" disabled={isWalletMethod}>
                            自动续费
                          </option>
                          <option value="prepaid">单次预付</option>
                        </Select>
                      )}
                    </Field>
                  </div>

                  {isWalletMethod ? (
                    <p className="text-xs text-[var(--muted)]">
                      微信支付与支付宝仅支持单次预付，不支持自动续费。
                    </p>
                  ) : null}

                  {/* 使用账户余额抵扣（开放式细线行，去除嵌套圆角盒） */}
                  <label className="flex cursor-pointer flex-wrap items-center justify-between gap-2 border-y border-[var(--line)] py-3 text-xs">
                    <span className="flex items-center gap-2 text-[var(--fg)]">
                      <input
                        type="checkbox"
                        checked={useCredit}
                        disabled={availableCreditForCurrency <= 0}
                        onChange={(e) => setUseCredit(e.target.checked)}
                        className="accent-[var(--brand)]"
                      />
                      <span className="font-medium">
                        使用账户余额抵扣
                        {autoApplyEnabled && availableCreditForCurrency > 0 ? "（已默认开启自动抵扣）" : ""}
                      </span>
                    </span>
                    <span className="lk-tabular text-[var(--muted)]">
                      当前可用 {formatMoney(availableCreditForCurrency, currency)}
                      {useCredit && estimatedCreditDeduct > 0
                        ? ` · 预计抵扣 ${formatMoney(estimatedCreditDeduct, currency)}`
                        : ""}
                    </span>
                  </label>

                  {/* 实时当前结账报价摘要台账：拆除 .dash-subpanel 套娃，严格保留 data-testid 与派生文案 */}
                  <div
                    data-testid="current-checkout-quote"
                    className="space-y-2.5 border-b border-[var(--line)] pb-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-[var(--fg)]">当前结账报价</div>
                        <div className="text-[11.5px] text-[var(--muted)]">
                          {activePromo
                            ? "已按活动价预估展示，最终金额严格以服务端下单核定为准"
                            : "以下金额与计费参数按当前选择实时核定"}
                        </div>
                      </div>
                      <div className="text-right">
                        {activePromo &&
                        currentQuoteMinor !== null &&
                        estimatedAfterPromoMinor !== null &&
                        estimatedAfterPromoMinor < currentQuoteMinor ? (
                          <div className="lk-tabular text-xs text-[var(--muted)] line-through">
                            原价 {formatMoney(currentQuoteMinor, currency)}
                          </div>
                        ) : null}
                        <div className="lk-tabular text-lg font-semibold tracking-tight text-[var(--fg)]">
                          {estimatedAfterPromoMinor !== null
                            ? `${formatMoney(estimatedAfterPromoMinor, currency)} / ${period === "year" ? "年" : "月"}`
                            : plansQuery.isLoading
                              ? "正在核定报价…"
                              : "暂未定价"}
                        </div>
                        {useCredit && estimatedPayableAfterCredit !== null && estimatedCreditDeduct > 0 ? (
                          <div className="lk-tabular text-xs font-medium text-[var(--brand)]">
                            抵扣后预计实付 {formatMoney(estimatedPayableAfterCredit, currency)}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--muted)]">
                      <span>
                        套餐：
                        <strong className="font-medium text-[var(--fg)]">
                          {selectedPlan ? formatTierLabel(selectedPlan.tier) : "未选择"}
                        </strong>
                      </span>
                      <span>
                        周期：
                        <strong className="font-medium text-[var(--fg)]">{formatPeriodLabel(period)}</strong>
                      </span>
                      <span>
                        币种：
                        <strong className="font-medium text-[var(--fg)]">
                          {formatCurrencyLabel(currency)}
                        </strong>
                      </span>
                      <span>
                        支付方式：
                        <strong className="font-medium text-[var(--fg)]">
                          {formatPayMethodLabel(method)}
                        </strong>
                      </span>
                      <span>
                        续费模式：
                        <strong className="font-medium text-[var(--fg)]">
                          {formatBillModeLabel(mode)}
                        </strong>
                      </span>
                    </div>
                  </div>

                  {policiesQuery.isLoading || policiesQuery.isFetching ? (
                    <div
                      role="status"
                      aria-live="polite"
                      className="rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--muted)]"
                    >
                      正在加载服务条款与隐私告知版本…
                    </div>
                  ) : null}

                  {policiesQuery.isError ? (
                    <div role="alert">
                      <Alert tone="warn" title="暂时无法加载结账协议">
                        <span>{classifyLegalFetchError(policiesQuery.error)}</span>
                        <button
                          type="button"
                          className="ml-2 font-medium text-[var(--fg)] underline underline-offset-2"
                          onClick={() => void policiesQuery.refetch()}
                        >
                          重新加载协议
                        </button>
                      </Alert>
                    </div>
                  ) : null}

                  {legalVersionChanged ? (
                    <div role="status" aria-live="polite">
                      <Alert tone="info" title="协议版本已更新">
                        服务条款或隐私告知已更新为最新版本，请重新核对套餐与条款后再发起结账。
                      </Alert>
                    </div>
                  ) : null}

                  <div>
                    <Button
                      type="submit"
                      variant="primary"
                      pending={checkoutBusy}
                      disabled={isCheckoutDisabled || !legalDocs.ready}
                      loadingLabel="创建结账会话…"
                    >
                      {isCheckoutDisabled
                        ? "暂未开放结账"
                        : !legalDocs.ready
                          ? "协议未就绪，请重新加载"
                          : useCredit && estimatedPayableAfterCredit === 0 && estimatedAfterPromoMinor !== null
                            ? "使用账户余额立即支付"
                            : isLiveBilling
                              ? "前往收银台付款"
                              : "发起测试结账"}
                    </Button>
                  </div>

                  {validCheckoutSession ? (
                    <div data-testid="checkout-session-box">
                      {(() => {
                        const sessionCur =
                          validCheckoutSession.sessionCurrency || validCheckoutSession.currency;
                        const sessionTotalMinor =
                          typeof validCheckoutSession.amountMinor === "number"
                            ? validCheckoutSession.amountMinor
                            : validCheckoutSession.quoteMinor;
                        const sessionCreditApplied =
                          typeof validCheckoutSession.creditAppliedMinor === "number" &&
                          validCheckoutSession.creditAppliedMinor > 0
                            ? validCheckoutSession.creditAppliedMinor
                            : 0;
                        const sessionPayableMinor =
                          typeof validCheckoutSession.payableMinor === "number"
                            ? validCheckoutSession.payableMinor
                            : sessionTotalMinor;
                        const showCreditBreakdown = sessionCreditApplied > 0 && sessionTotalMinor !== null;
                        return validCheckoutSession.actionType === "qrcode" ? (
                          <div className="flex flex-col items-center gap-4 border-t border-[var(--line)] pt-5 text-center sm:flex-row sm:items-start sm:text-left">
                            <div className="shrink-0 rounded-[10px] border border-[var(--line)] bg-white p-3">
                              <QrCodeSvg
                                value={validCheckoutSession.qrCodeUrl || validCheckoutSession.url}
                                size={220}
                                ariaLabel="微信支付扫码付款二维码"
                              />
                            </div>
                            <div className="min-w-0 flex-1 space-y-3">
                              <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                                <h3 className="text-sm font-semibold text-[var(--fg)]">微信扫一扫付款</h3>
                                <StatusBadge
                                  tone={
                                    qrPollStatus === "completed"
                                      ? "ok"
                                      : qrPollStatus === "failed"
                                        ? "danger"
                                        : "brand"
                                  }
                                  label={
                                    qrPollStatus === "completed"
                                      ? "支付成功"
                                      : qrPollStatus === "failed"
                                        ? "已失效"
                                        : "等待扫码支付"
                                  }
                                />
                              </div>
                              <div className="lk-tabular text-2xl font-semibold tracking-tight text-[var(--fg)]">
                                {sessionPayableMinor !== null
                                  ? formatMoney(sessionPayableMinor, sessionCur)
                                  : "金额以收银台为准"}
                              </div>
                              {showCreditBreakdown ? (
                                <p className="lk-tabular text-xs font-medium text-[var(--brand)]">
                                  账单总额 {formatMoney(sessionTotalMinor, sessionCur)} · 已抵扣余额{" "}
                                  {formatMoney(sessionCreditApplied, sessionCur)} · 本次实付{" "}
                                  {formatMoney(sessionPayableMinor ?? 0, sessionCur)}
                                </p>
                              ) : null}
                              <p className="text-xs leading-relaxed text-[var(--muted)]">
                                {validCheckoutSession.invoiceNo ? (
                                  <>
                                    账单号：<strong className="lk-mono">{validCheckoutSession.invoiceNo}</strong> ·{" "}
                                  </>
                                ) : null}
                                对应订单：<strong>{validCheckoutSession.planLabel}</strong> ·{" "}
                                {formatPeriodLabel(validCheckoutSession.period)} ·{" "}
                                {formatPayMethodLabel(validCheckoutSession.method)} ·{" "}
                                {formatBillModeLabel(validCheckoutSession.mode)}
                              </p>
                              <p className="text-xs text-[var(--muted)]">
                                {qrPollStatus === "completed"
                                  ? "支付成功，套餐权益已生效，页面已自动刷新最新配额与发票。"
                                  : qrPollStatus === "failed"
                                    ? "二维码已失效或支付未完成，请重新点击上方按钮发起付款。"
                                    : "请打开手机微信扫描左侧二维码完成付款，系统每 3 秒自动同步支付结果。"}
                              </p>
                              {validCheckoutSession.sessionRef && qrPollStatus !== "completed" ? (
                                <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    pending={qrPollBusy}
                                    loadingLabel="查询中…"
                                    onClick={() =>
                                      void checkQrPaymentStatus(
                                        validCheckoutSession.workspaceId,
                                        validCheckoutSession.sessionRef as string,
                                        validCheckoutSession.selectionKey,
                                        true,
                                      )
                                    }
                                  >
                                    手动刷新状态
                                  </Button>
                                </div>
                              ) : null}
                            </div>
                          </div>
                        ) : (
                          <Alert tone="ok" title={isLiveBilling ? "结账会话链接已就绪" : "测试结账会话链接已生成"}>
                            <div className="space-y-2">
                              <p className="text-xs leading-relaxed">
                                {validCheckoutSession.invoiceNo ? (
                                  <>
                                    账单号：<strong className="lk-mono">{validCheckoutSession.invoiceNo}</strong> ·{" "}
                                  </>
                                ) : null}
                                对应订单：<strong>{validCheckoutSession.planLabel}</strong> ·{" "}
                                {formatPeriodLabel(validCheckoutSession.period)} ·{" "}
                                {sessionCur} ·{" "}
                                {formatPayMethodLabel(validCheckoutSession.method)} ·{" "}
                                {formatBillModeLabel(validCheckoutSession.mode)}
                                {showCreditBreakdown
                                  ? ` · 账单总额 ${formatMoney(sessionTotalMinor, sessionCur)} · 已抵扣余额 ${formatMoney(sessionCreditApplied, sessionCur)} · 本次实付 ${formatMoney(sessionPayableMinor ?? 0, sessionCur)}`
                                  : sessionPayableMinor !== null
                                    ? ` · 本次实付 ${formatMoney(sessionPayableMinor, sessionCur)}`
                                    : ""}
                              </p>
                              <div className="flex flex-wrap items-center gap-2">
                                <a
                                  href={validCheckoutSession.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                                >
                                  {validCheckoutSession.method === "alipay"
                                    ? "前往支付宝收银台付款"
                                    : "立即打开链接"}
                                </a>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    void writeClipboard(validCheckoutSession.url).then((ok) => {
                                      setMsg(
                                        ok
                                          ? { tone: "ok", text: "已复制结账链接至剪贴板。" }
                                          : { tone: "warn", text: "复制失败，请手动复制结账链接。" },
                                      );
                                    });
                                  }}
                                >
                                  复制链接
                                </Button>
                              </div>
                            </div>
                          </Alert>
                        );
                      })()}
                    </div>
                  ) : null}
                </form>
              </div>
            </section>

            {/* 4. 账单与发票列表（开放式标题 + 单层细线表） */}
            <section className="space-y-4 border-t border-[var(--line)] pt-7">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-[15px] font-semibold tracking-tight text-[var(--fg)]">账单与发票</h2>
                  <p className="text-xs text-[var(--muted)]">查看历史订单、待付账单与可打印电子收据</p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void invoicesQuery.refetch()}
                >
                  刷新列表
                </Button>
              </div>

              {invoicesQuery.isError ? (
                <Alert tone="danger" title="加载账单与发票列表失败">
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                    <span>{formatApiError(invoicesQuery.error)}</span>
                    <Button size="sm" variant="secondary" onClick={() => void invoicesQuery.refetch()}>
                      重试
                    </Button>
                  </div>
                </Alert>
              ) : null}

              {validReceiptLink ? (
                <div data-testid="receipt-link-box">
                  <Alert tone="ok" title={`发票 ${validReceiptLink.invoiceId} 收据已就绪`}>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <a
                        href={validReceiptLink.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                      >
                        打开发票收据
                      </a>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          void writeClipboard(validReceiptLink.url).then((ok) => {
                            setMsg(
                              ok
                                ? { tone: "ok", text: "已复制收据链接至剪贴板。" }
                                : { tone: "warn", text: "复制失败，请手动复制收据链接。" },
                            );
                          });
                        }}
                      >
                        复制收据链接
                      </Button>
                    </div>
                  </Alert>
                </div>
              ) : null}

              {/* 待付账单就地支付区（拍平为上下细线开放分节） */}
              {payingInvoice ? (
                <div className="space-y-3.5 border-y border-[var(--line)] py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm font-semibold text-[var(--fg)]">
                      支付账单{" "}
                      <span className="lk-mono">{payingInvoice.invoice_no || payingInvoice.id}</span>
                    </div>
                    <span className="lk-tabular text-sm font-semibold text-[var(--fg)]">
                      待付 {formatMoney(payingInvOutstanding, payingInvCurrency)}
                    </span>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="选择支付方式">
                      {(props) => (
                        <Select
                          {...props}
                          value={payInvMethod}
                          onChange={(e) =>
                            setPayInvMethod(e.target.value as "alipay" | "wechat_pay" | "card")
                          }
                        >
                          {enabledMethods.map((m) => (
                            <option key={m} value={m}>
                              {formatPayMethodLabel(m)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <div className="flex items-end">
                      <label className="flex h-11 w-full cursor-pointer items-center gap-2 border-b border-[var(--line)] px-1 text-xs text-[var(--fg)]">
                        <input
                          type="checkbox"
                          checked={payInvUseCredit}
                          disabled={payingInvCreditAvail <= 0}
                          onChange={(e) => setPayInvUseCredit(e.target.checked)}
                          className="accent-[var(--brand)]"
                        />
                        <span>
                          使用余额抵扣（可用{" "}
                          <strong className="lk-tabular">
                            {formatMoney(payingInvCreditAvail, payingInvCurrency)}
                          </strong>
                          ）
                        </span>
                      </label>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      pending={payInvBusy}
                      loadingLabel="发起支付中…"
                      onClick={async () => {
                        setPayInvBusy(true);
                        setPayInvResult(null);
                        setPayInvPollStatus("idle");
                        try {
                          await runWithStepUp(async () => {
                            const res = await payWorkspaceInvoice(wid, payingInvoice.id, {
                              method: payInvMethod,
                              use_credit: payInvUseCredit && payingInvCreditAvail > 0,
                            });
                            setPayInvResult(res);
                            setPayInvPollStatus(res.action_type === "qrcode" ? "pending" : "idle");
                            await Promise.all([
                              invoicesQuery.refetch(),
                              creditsQuery.refetch(),
                              billQuery.refetch(),
                            ]);
                            if (res.paid_by_credit) {
                              setPayingInvoice(null);
                              setMsg({ tone: "ok", text: "已使用账户余额支付成功，账单已结清。" });
                            } else {
                              setMsg({ tone: "ok", text: "支付已发起，请按提示完成付款。" });
                            }
                          });
                        } finally {
                          setPayInvBusy(false);
                        }
                      }}
                    >
                      确认支付
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setPayingInvoice(null);
                        setPayInvResult(null);
                        setPayInvPollStatus("idle");
                      }}
                    >
                      取消
                    </Button>
                  </div>
                  {payInvResult && !payInvResult.paid_by_credit ? (
                    <div className="border-t border-[var(--line)] pt-4">
                      {payInvResult.action_type === "qrcode" ? (
                        <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                          <div className="shrink-0 rounded-[10px] border border-[var(--line)] bg-white p-2.5">
                            <QrCodeSvg
                              value={payInvResult.qr_code_url || payInvResult.url || ""}
                              size={172}
                              ariaLabel="待付账单扫码二维码"
                            />
                          </div>
                          <div className="space-y-1.5 text-xs text-[var(--muted)]">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="font-semibold text-[var(--fg)]">请使用微信扫一扫完成支付</p>
                              <StatusBadge
                                tone={
                                  payInvPollStatus === "completed"
                                    ? "ok"
                                    : payInvPollStatus === "failed"
                                      ? "danger"
                                      : "brand"
                                }
                                label={
                                  payInvPollStatus === "completed"
                                    ? "支付成功"
                                    : payInvPollStatus === "failed"
                                      ? "已失效"
                                      : "等待扫码支付"
                                }
                              />
                            </div>
                            <p>
                              {payInvPollStatus === "completed"
                                ? "支付成功，账单状态已自动更新。"
                                : payInvPollStatus === "failed"
                                  ? "二维码已失效，请重新发起付款。"
                                  : "系统每 3 秒自动同步支付结果，您也可手动刷新。"}
                            </p>
                            {payInvPollStatus !== "completed" ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                pending={payInvPollBusy}
                                loadingLabel="查询中…"
                                onClick={() => {
                                  if (payInvResult.session_ref) {
                                    void checkPayInvQrStatus(wid, payInvResult.session_ref, true);
                                  } else {
                                    void Promise.all([
                                      invoicesQuery.refetch(),
                                      creditsQuery.refetch(),
                                      billQuery.refetch(),
                                    ]);
                                  }
                                }}
                              >
                                手动刷新状态
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      ) : payInvResult.url ? (
                        <a
                          href={payInvResult.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                        >
                          前往收银台付款
                        </a>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {invoicesQuery.isError ? null : invoices.length === 0 ? (
                invoicesQuery.isLoading || invoicesQuery.isFetching ? (
                  <div className="border-t border-[var(--line)] py-10 text-center text-xs text-[var(--muted)]" role="status">
                    正在加载账单记录…
                  </div>
                ) : (
                  <div className="border-t border-[var(--line)] py-10">
                    <EmptyState
                      kind="empty"
                      title="暂无账单记录"
                      description="完成套餐订阅、续费或余额充值后，账单与电子收据将展示在此处。"
                    />
                  </div>
                )
              ) : (
                <div className="dash-table-frame">
                  <table className="dash-table" style={{ minWidth: 880 }}>
                    <thead>
                      <tr>
                        <th>账单号</th>
                        <th>类型</th>
                        <th>摘要明细</th>
                        <th>金额 / 抵扣</th>
                        <th>状态</th>
                        <th>支付方式</th>
                        <th>到期 / 付款时间</th>
                        <th className="text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {invoices.map((inv) => {
                        const invMeta = formatInvoiceState(inv.state);
                        const payable = isInvoicePayable(inv.state);
                        const refundable = isInvoiceRefundable(inv.state);
                        const creditApplied = inv.credit_applied_minor ?? 0;
                        const timeText = inv.paid_at
                          ? `付 ${formatDateTime(inv.paid_at)}`
                          : inv.due_at
                            ? `止 ${formatDateTime(inv.due_at)}`
                            : formatDateTime(inv.created_at);
                        return (
                          <tr key={inv.id}>
                            <td className="lk-mono whitespace-nowrap text-xs font-medium text-[var(--fg)]">
                              {inv.invoice_no || inv.id}
                            </td>
                            <td className="whitespace-nowrap text-xs text-[var(--muted)]">
                              {formatInvoiceTypeLabel(inv.invoice_type)}
                            </td>
                            <td className="max-w-[220px] truncate text-xs text-[var(--fg)]">
                              {summarizeInvoiceItems(inv)}
                            </td>
                            <td className="whitespace-nowrap">
                              <div className="lk-tabular text-xs font-medium text-[var(--fg)]">
                                {formatMoney(inv.amount_minor, inv.currency)}
                              </div>
                              {creditApplied > 0 ? (
                                <div className="lk-tabular text-[11px] text-[var(--brand)]">
                                  余额抵扣 {formatMoney(creditApplied, inv.currency)}
                                </div>
                              ) : null}
                            </td>
                            <td className="whitespace-nowrap">
                              <StatusBadge tone={invMeta.tone} dot={false} label={invMeta.label} />
                            </td>
                            <td className="whitespace-nowrap text-xs text-[var(--muted)]">
                              {formatPaymentMethodZh(inv.payment_method)}
                            </td>
                            <td className="lk-tabular whitespace-nowrap text-xs text-[var(--muted)]">
                              {timeText}
                            </td>
                            <td className="whitespace-nowrap text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <Link
                                  to="/w/$slug/billing/invoices/$id"
                                  params={{ slug, id: inv.id }}
                                  className="lk-btn lk-btn-ghost lk-btn-sm no-underline"
                                >
                                  查看 / 收据
                                </Link>
                                {payable ? (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      onClick={() => {
                                        setPayingInvoice(inv);
                                        setPayInvResult(null);
                                        setPayInvPollStatus("idle");
                                      }}
                                    >
                                      立即支付
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() => setCancelInvoiceTarget(inv)}
                                    >
                                      取消
                                    </Button>
                                  </>
                                ) : null}
                                {refundable ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => {
                                      setRefundInvoiceId(inv.id);
                                      refundSectionRef.current?.scrollIntoView({
                                        behavior: "smooth",
                                        block: "center",
                                      });
                                    }}
                                  >
                                    退款
                                  </Button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 5. 申请退款（仅在选中账单后按需展示，Stripe 左右分栏开放版式） */}
            {refundInvoiceId.trim() ? (
              <section ref={refundSectionRef} className="dash-split-section mt-7 border-t border-[var(--line)]">
                <div className="dash-split-aside">
                  <h2 className="dash-split-title">申请退款</h2>
                  <p className="dash-split-desc">
                    退款申请提交后将由财务岗位复核，可选原路退回或退回账户余额（累计已退不得超过实付金额）。
                  </p>
                </div>
                <div className="dash-split-body">
                  <div className="grid gap-3 md:grid-cols-2">
                    <Field label="待退款账单编号 / ID">
                      {(props) => (
                        <TextInput
                          {...props}
                          placeholder="点击上方账单行的「退款」自动填入"
                          value={refundInvoiceId}
                          onChange={(e) => setRefundInvoiceId(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="退款原因">
                      {(props) => (
                        <TextArea
                          {...props}
                          rows={2}
                          placeholder="请说明退款事由…"
                          value={refundReason}
                          onChange={(e) => setRefundReason(e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                  <div>
                    <Button
                      variant="secondary"
                      disabled={busy || !refundInvoiceId.trim() || !refundReason.trim()}
                      onClick={() =>
                        void runWithStepUp(async () => {
                          await requestRefund(wid, refundInvoiceId.trim(), refundReason.trim());
                          setRefundInvoiceId("");
                          setRefundReason("");
                          setMsg({ tone: "ok", text: "已提交退款申请，请等待财务复核。" });
                        })
                      }
                    >
                      提交退款申请
                    </Button>
                  </div>
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* 取消自动续费确认 */}
      <ConfirmDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="确认在当前周期结束时取消续费？"
        description="取消后本周期内仍可正常使用付费权益；降级后超出免费配额的文件与域名不会被自动删除，仅限制新增。"
        reversible={true}
        tone="danger"
        confirmLabel="确认期末取消"
        onConfirm={async () => {
          setCancelOpen(false);
          await runWithStepUp(async () => {
            await cancelSubscription(wid);
            await billQuery.refetch();
            setMsg({ tone: "warn", text: "已设为到期后停止续费，可随时恢复。" });
          });
        }}
      />

      {/* 取消待付账单确认 */}
      <ConfirmDialog
        open={Boolean(cancelInvoiceTarget)}
        onOpenChange={(open) => {
          if (!open) setCancelInvoiceTarget(null);
        }}
        title="确认取消该待付账单？"
        description={
          cancelInvoiceTarget && (cancelInvoiceTarget.credit_applied_minor ?? 0) > 0
            ? `取消账单 ${cancelInvoiceTarget.invoice_no || cancelInvoiceTarget.id} 后，已预扣的账户余额 ${formatMoney(
                cancelInvoiceTarget.credit_applied_minor ?? 0,
                cancelInvoiceTarget.currency,
              )} 将自动退回您的账户余额。`
            : `确认取消账单 ${cancelInvoiceTarget?.invoice_no || cancelInvoiceTarget?.id || ""}？取消后不会产生任何扣款。`
        }
        reversible={false}
        tone="danger"
        confirmLabel="确认取消账单"
        onConfirm={async () => {
          const target = cancelInvoiceTarget;
          setCancelInvoiceTarget(null);
          if (!target) return;
          await runWithStepUp(async () => {
            await cancelWorkspaceInvoice(wid, target.id);
            if (payingInvoice?.id === target.id) {
              setPayingInvoice(null);
              setPayInvResult(null);
              setPayInvPollStatus("idle");
            }
            await Promise.all([invoicesQuery.refetch(), creditsQuery.refetch()]);
            setMsg({
              tone: "warn",
              text:
                (target.credit_applied_minor ?? 0) > 0
                  ? `账单 ${target.invoice_no || target.id} 已取消，预扣余额已自动退回。`
                  : `账单 ${target.invoice_no || target.id} 已取消。`,
            });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="账单变更、充值、升级与退款属于高敏感操作，请先确认本人身份。"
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
  );
}
