import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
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
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, fetchLegalPolicies, formatApiError } from "../lib/api";
import {
  cancelSubscription,
  createCheckout,
  formatMetricLabel,
  formatMoney,
  getCheckoutStatus,
  getInvoiceReceipt,
  getPlanIntent,
  getWorkspaceBill,
  listPlans,
  listWorkspaceInvoices,
  openBillingPortal,
  requestRefund,
  resumeSubscription,
  type PlanItem,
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
  sessionCurrency?: string;
  selectionKey: string;
  workspaceId: string;
  planLabel: string;
  period: "month" | "year";
  currency: "CNY" | "USD";
  method: "card" | "alipay" | "wechat_pay";
  mode: "recurring" | "prepaid";
  quoteMinor: number | null;
}

const DEFAULT_ENABLED_PAYMENT_METHODS: Array<"alipay" | "wechat_pay" | "card"> = [
  "alipay",
  "wechat_pay",
  "card",
];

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

function formatInvoiceState(state: string): { label: string; tone: "ok" | "warn" | "danger" | "neutral" } {
  switch (state.toLowerCase()) {
    case "paid":
      return { label: "已支付", tone: "ok" };
    case "open":
      return { label: "待支付", tone: "warn" };
    case "draft":
      return { label: "草稿", tone: "neutral" };
    case "void":
      return { label: "已作废", tone: "neutral" };
    case "uncollectible":
      return { label: "无法收款", tone: "danger" };
    case "partially_refunded":
      return { label: "部分退款", tone: "warn" };
    case "refunded":
      return { label: "已全额退款", tone: "warn" };
    default:
      return { label: state, tone: "neutral" };
  }
}

export function BillingPage() {
  const { slug } = useParams({ from: "/w/$slug/billing" });
  const { user, workspaces, loading, meta } = useAuth();
  const billingEffectiveMode = meta?.billing_effective_mode ?? (meta?.billing_mode === "stripe" ? "live" : meta?.billing_mode === "disabled" ? "disabled" : "sandbox");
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
  const checkoutParam = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("checkout") : null;
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });
  const isOwner = currentWs?.role === "owner";

  const [planId, setPlanId] = useState("");
  const [period, setPeriod] = useState<"month" | "year">("month");
  const [currency, setCurrency] = useState<"CNY" | "USD">("CNY");
  const [method, setMethod] = useState<"card" | "alipay" | "wechat_pay">(() => enabledMethods[0] ?? "alipay");
  const [mode, setMode] = useState<"recurring" | "prepaid">(() =>
    (enabledMethods[0] ?? "alipay") === "card" ? "recurring" : "prepaid",
  );
  const [qrPollStatus, setQrPollStatus] = useState<"idle" | "pending" | "completed" | "failed">("idle");
  const [qrPollBusy, setQrPollBusy] = useState(false);

  // 链接严格分治：升级结账会话、账单门户、发票收据互不覆盖
  const [checkoutSession, setCheckoutSession] = useState<CheckoutSessionState | null>(null);
  const [portalLink, setPortalLink] = useState<PortalLinkState | null>(null);
  const [receiptLink, setReceiptLink] = useState<ReceiptLinkState | null>(null);

  const [refundInvoiceId, setRefundInvoiceId] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [busy, setBusy] = useState(false);
  const [activeCheckoutSeq, setActiveCheckoutSeq] = useState<number | null>(null);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const [activeIntentToken, setActiveIntentToken] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("plan_intent");
    return readPlanIntentToken(raw);
  });
  const [intentExpiredNotice, setIntentExpiredNotice] = useState<string | null>(null);
  const appliedIntentRef = useRef<string | null>(null);

  // 当前完整结账组合键、最新选择引用与递增请求序号（防止乱序迟到响应覆盖或 Step-Up 旧参提交）
  const currentSelectionKey = useMemo(
    () => [wid ?? "", planId, period, currency, method, mode].join("|"),
    [wid, planId, period, currency, method, mode],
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

  // 动态启用渠道同步：如果当前选中支付方式不在可用列表内，自动切到首个可用方式
  useEffect(() => {
    if (enabledMethods.includes(method)) return;
    const fallbackMethod = enabledMethods[0] ?? "alipay";
    setMethod(fallbackMethod);
    if (fallbackMethod === "alipay" || fallbackMethod === "wechat_pay") {
      setCurrency("CNY");
      setMode("prepaid");
    }
  }, [enabledMethods, method]);

  // 切换工作空间 wid 时立即清空门户、收据与退款草稿，杜绝跨空间串用
  useEffect(() => {
    setPortalLink(null);
    setReceiptLink(null);
    setRefundInvoiceId("");
    setRefundReason("");
  }, [wid]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const raw = new URLSearchParams(window.location.search).get("plan_intent");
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
  }, [slug]);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  useEffect(() => {
    if (checkoutParam === "success") {
      clearPlanIntentToken();
      removeQueryParam("plan_intent");
      setActiveIntentToken(null);
      setMsg({ tone: "ok", text: "支付已提交，权益将在几秒内生效。" });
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
    queryFn: () => fetchLegalPolicies(),
    staleTime: 60_000,
  });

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
        await Promise.all([billQuery.refetch(), invoicesQuery.refetch()]);
      } else if (status === "failed" || status === "expired" || status === "cancelled" || status === "canceled") {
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

  const allPlans = plansQuery.data ?? [];
  const upgradePlans = allPlans.filter((p) => p.tier !== "free" && p.tier !== "enterprise");

  // 处理已过期或无效的 plan_intent：清理坏缓存并展示真实提示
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
        <div className="dash-panel p-8">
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
  }) => {
    // 若在 Step-Up 回调或提交前用户已修改选项或切换工作空间，直接中止旧参数请求
    if (latestSelectionKeyRef.current !== snapshot.selectionKey) {
      return;
    }

    // 发起请求前立即清空旧结账会话，递增并捕获请求序号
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
      });

      // 乱序迟到响应直接丢弃，严禁覆盖最新选择
      if (
        checkoutReqSeqRef.current !== reqSeq ||
        latestSelectionKeyRef.current !== snapshot.selectionKey
      ) {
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
        sessionCurrency: result.currency,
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
      setMsg({
        tone: "ok",
        text: isQr
          ? "请使用微信扫一扫完成支付，系统将自动同步支付结果。"
          : snapshot.method === "alipay" && isLiveBilling
            ? "支付宝收银台已就绪，请点击下方按钮前往付款。"
            : isLiveBilling
              ? "收银台链接已生成，请点击下方按钮付款。"
              : "测试结账链接已生成（不会真实扣款）。",
      });
    } catch (err) {
      // 过期请求的错误直接丢弃，不污染最新结账态
      if (
        checkoutReqSeqRef.current !== reqSeq ||
        latestSelectionKeyRef.current !== snapshot.selectionKey
      ) {
        return;
      }

      // 任何失败（如 503）后确保 checkoutSession === null，绝不残留旧链接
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
    const policy = (policiesQuery.data ?? []).find((p) => p.document === "terms") ?? policiesQuery.data?.[0];
    if (!planId || !policy) {
      setMsg({ tone: "warn", text: "未能加载套餐或条款版本，请刷新页面重试。" });
      return;
    }
    await executeCheckoutRequest({
      wid,
      selectionKey: currentSelectionKey,
      planId,
      planLabel: selectedPlan ? formatTierLabel(selectedPlan.tier) : "已选套餐",
      period,
      currency,
      method,
      mode,
      policyId: policy.id,
      quoteMinor: currentQuoteMinor,
    });
  };

  const bill = billQuery.data;
  const invoices = invoicesQuery.data ?? [];
  const currentTier = (bill?.tier ?? currentWs.tier).toLowerCase();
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
                : `当前处于「${formatTierLabel(currentTier)}」。如需在周期结束后回到免费版，请使用下方「期末取消续费」。`}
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

  return (
    <DashboardShell
      title="套餐与账单"
      subtitle={billingSubtitle}
    >
      <div className="space-y-6">
        {!isLiveBilling && !isCheckoutDisabled ? (
          <p className="text-xs text-[var(--muted)]">
            当前为本地沙箱计费模式，不会产生真实信用卡、支付宝或微信支付扣款。
          </p>
        ) : null}

        {planIntentBanner}

        {msg ? <Alert tone={msg.tone}>{msg.text}</Alert> : null}

        {!isOwner ? (
          <div className="dash-panel p-8">
            <EmptyState
              kind="forbidden"
              title="仅空间所有者可管理订阅与付款"
              description={`当前工作空间处于「${formatTierLabel(currentWs.tier)}」套餐。如需升级额度、查看发票或申请退款，请联系空间所有者。`}
            />
          </div>
        ) : (
          <>
            {/* 当前订阅与配额 */}
            <section className="dash-panel space-y-5 p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold tracking-tight text-[var(--fg)]">
                    当前套餐：{formatTierLabel(bill?.tier ?? currentWs.tier)}
                  </h2>
                  <p className="text-xs text-[var(--muted)]">
                    计费模式：{formatBillModeLabel(bill?.mode ?? "free")} · 状态：{formatSubStatusLabel(bill?.status ?? "active")}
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
                  ) : bill?.tier && bill.tier !== "free" ? (
                    <Button variant="danger" size="sm" onClick={() => setCancelOpen(true)}>
                      期末取消续费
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
                          if (navigator.clipboard) void navigator.clipboard.writeText(validPortalLink.url);
                          setMsg({ tone: "ok", text: "已复制账单门户链接至剪贴板。" });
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
                  const atLimit = typeof u.limit === "number" && u.limit > 0 && u.used + u.reserved >= u.limit;
                  return (
                    <div key={u.metric} className="space-y-1">
                      <QuotaBar
                        label={atLimit ? `${formatMetricLabel(u.metric)}（已达上限）` : formatMetricLabel(u.metric)}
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

            {/* 升级结账 */}
            <section className="dash-panel space-y-4 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-[var(--fg)]">
                  {isCheckoutDisabled ? "升级套餐（暂未开售）" : isLiveBilling ? "升级套餐" : "升级套餐（测试模式）"}
                </h2>
                <StatusBadge
                  tone={isCheckoutDisabled ? "neutral" : isLiveBilling ? "ok" : "warn"}
                  dot={false}
                  label={isCheckoutDisabled ? "暂未开放结账" : isLiveBilling ? "正式结账" : "沙箱测试"}
                />
              </div>
              {isCheckoutDisabled ? (
                <p className="text-xs text-[var(--muted)]">
                  当前环境暂未开放付费结账，以下套餐与配额仅作参考，不会发起任何扣款。
                </p>
              ) : null}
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
                      <Select {...props} value={period} onChange={(e) => setPeriod(e.target.value as "month" | "year")}>
                        <option value="month">按月计费</option>
                        <option value="year">按年计费（8 折）</option>
                      </Select>
                    )}
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="币种">
                    {(props) => (
                      <Select {...props} value={currency} onChange={(e) => setCurrency(e.target.value as "CNY" | "USD")}>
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
                          if ((nextMethod === "alipay" || nextMethod === "wechat_pay") && mode === "recurring") {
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

                {/* 实时当前结账报价摘要卡：严格随表单选项与 /api/v1/plans 实时派生 */}
                <div
                  data-testid="current-checkout-quote"
                  className="dash-subpanel space-y-2.5 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-[var(--fg)]">当前结账报价</div>
                      <div className="text-[11.5px] text-[var(--muted)]">
                        以下金额与计费参数按当前选择实时核定
                      </div>
                    </div>
                    <div className="lk-tabular text-lg font-semibold tracking-tight text-[var(--fg)]">
                      {currentQuoteMinor !== null
                        ? `${formatMoney(currentQuoteMinor, currency)} / ${period === "year" ? "年" : "月"}`
                        : plansQuery.isLoading
                          ? "正在核定报价…"
                          : "暂未定价"}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--line)] pt-2.5 text-xs text-[var(--muted)]">
                    <span>
                      套餐：<strong className="font-medium text-[var(--fg)]">{selectedPlan ? formatTierLabel(selectedPlan.tier) : "未选择"}</strong>
                    </span>
                    <span>
                      周期：<strong className="font-medium text-[var(--fg)]">{formatPeriodLabel(period)}</strong>
                    </span>
                    <span>
                      币种：<strong className="font-medium text-[var(--fg)]">{formatCurrencyLabel(currency)}</strong>
                    </span>
                    <span>
                      支付方式：<strong className="font-medium text-[var(--fg)]">{formatPayMethodLabel(method)}</strong>
                    </span>
                    <span>
                      续费模式：<strong className="font-medium text-[var(--fg)]">{formatBillModeLabel(mode)}</strong>
                    </span>
                  </div>
                </div>

                <Button
                  type="submit"
                  variant="primary"
                  pending={checkoutBusy}
                  disabled={isCheckoutDisabled}
                  loadingLabel="创建结账会话…"
                >
                  {isCheckoutDisabled ? "暂未开放结账" : isLiveBilling ? "前往收银台付款" : "发起测试结账"}
                </Button>

                {validCheckoutSession ? (
                  <div data-testid="checkout-session-box">
                    {validCheckoutSession.actionType === "qrcode" ? (
                      <div className="dash-subpanel flex flex-col items-center gap-4 p-6 text-center sm:flex-row sm:items-start sm:text-left">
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
                            {typeof validCheckoutSession.amountMinor === "number"
                              ? formatMoney(
                                  validCheckoutSession.amountMinor,
                                  validCheckoutSession.sessionCurrency || validCheckoutSession.currency,
                                )
                              : validCheckoutSession.quoteMinor !== null
                                ? formatMoney(validCheckoutSession.quoteMinor, validCheckoutSession.currency)
                                : "金额以收银台为准"}
                          </div>
                          <p className="text-xs leading-relaxed text-[var(--muted)]">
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
                            对应订单：<strong>{validCheckoutSession.planLabel}</strong> ·{" "}
                            {formatPeriodLabel(validCheckoutSession.period)} ·{" "}
                            {validCheckoutSession.currency} ·{" "}
                            {formatPayMethodLabel(validCheckoutSession.method)} ·{" "}
                            {formatBillModeLabel(validCheckoutSession.mode)}
                            {validCheckoutSession.quoteMinor !== null
                              ? ` · 核定金额 ${formatMoney(validCheckoutSession.quoteMinor, validCheckoutSession.currency)}`
                              : ""}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={validCheckoutSession.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                            >
                              {validCheckoutSession.method === "alipay" ? "前往支付宝收银台付款" : "立即打开链接"}
                            </a>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                if (navigator.clipboard) void navigator.clipboard.writeText(validCheckoutSession.url);
                                setMsg({ tone: "ok", text: "已复制结账链接至剪贴板。" });
                              }}
                            >
                              复制链接
                            </Button>
                          </div>
                        </div>
                      </Alert>
                    )}
                  </div>
                ) : null}
              </form>
            </section>

            {/* 发票列表与退款申请 */}
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <section className="dash-panel overflow-hidden">
                <div className="border-b border-[var(--line)] px-5 py-3.5">
                  <h2 className="text-base font-semibold text-[var(--fg)]">账单与发票</h2>
                </div>
                {validReceiptLink ? (
                  <div data-testid="receipt-link-box" className="border-b border-[var(--line)] p-4">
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
                            if (navigator.clipboard) void navigator.clipboard.writeText(validReceiptLink.url);
                            setMsg({ tone: "ok", text: "已复制收据链接至剪贴板。" });
                          }}
                        >
                          复制收据链接
                        </Button>
                      </div>
                    </Alert>
                  </div>
                ) : null}
                {invoices.length === 0 ? (
                  <div className="p-8">
                    <EmptyState
                      kind="empty"
                      title="暂无发票记录"
                      description="完成套餐订阅或续费后，电子发票与收据将展示在此处。"
                    />
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="dash-table">
                      <thead>
                        <tr>
                          <th>发票 ID</th>
                          <th>金额</th>
                          <th>状态</th>
                          <th>时间</th>
                          <th className="text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {invoices.map((inv) => {
                          const invMeta = formatInvoiceState(inv.state);
                          return (
                            <tr key={inv.id}>
                              <td className="lk-mono text-xs">{inv.id}</td>
                              <td className="lk-tabular font-medium">
                                {formatMoney(inv.amount_minor, inv.currency)}
                              </td>
                              <td>
                                <StatusBadge
                                  tone={invMeta.tone}
                                  icon="info"
                                  label={invMeta.label}
                                />
                              </td>
                              <td className="lk-tabular text-xs text-[var(--muted)]">
                                {formatDateTime(inv.created_at)}
                              </td>
                              <td className="whitespace-nowrap text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                      const reqWid = wid;
                                      const reqInvId = inv.id;
                                      void runWithStepUp(async () => {
                                        const url = await getInvoiceReceipt(reqWid, reqInvId);
                                        if (latestWidRef.current !== reqWid) return;
                                        setReceiptLink({
                                          invoiceId: reqInvId,
                                          url,
                                          workspaceId: reqWid,
                                        });
                                        setMsg({ tone: "ok", text: `已获取发票 ${reqInvId} 的收据链接。` });
                                      });
                                    }}
                                  >
                                    收据
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => setRefundInvoiceId(inv.id)}
                                  >
                                    退款
                                  </Button>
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

              {(bill?.tier && bill.tier !== "free") || invoices.length > 0 ? (
                <section className="dash-panel space-y-4 p-6">
                  <h2 className="text-base font-semibold text-[var(--fg)]">申请退款</h2>
                  <p className="text-xs text-[var(--muted)]">
                    退款申请提交后将由财务岗位复核并按原路处理（累计已退不得超过实付金额）。
                  </p>
                  <Field label="待退款发票编号">
                    {(props) => (
                      <TextInput
                        {...props}
                        placeholder="请输入发票编号"
                        value={refundInvoiceId}
                        onChange={(e) => setRefundInvoiceId(e.target.value)}
                      />
                    )}
                  </Field>
                  <Field label="退款原因">
                    {(props) => (
                      <TextArea
                        {...props}
                        rows={3}
                        placeholder="请说明退款事由…"
                        value={refundReason}
                        onChange={(e) => setRefundReason(e.target.value)}
                      />
                    )}
                  </Field>
                  <Button
                    variant="secondary"
                    disabled={busy || !refundInvoiceId.trim() || !refundReason.trim()}
                    onClick={() =>
                      void runWithStepUp(async () => {
                        await requestRefund(
                          wid,
                          refundInvoiceId.trim(),
                          refundReason.trim(),
                        );
                        setRefundInvoiceId("");
                        setRefundReason("");
                        setMsg({ tone: "ok", text: "已提交退款申请，请等待财务复核。" });
                      })
                    }
                  >
                    提交退款申请
                  </Button>
                </section>
              ) : null}
            </div>
          </>
        )}
      </div>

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

      <StepUpDialog
        open={stepUpOpen}
        reason="账单变更、升级与退款属于高敏感操作，需近期身份验证。"
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
        onSuccess={() => {
          setStepUpOpen(false);
          const act = pendingAction;
          setPendingAction(null);
          if (act) void act();
        }}
      />
    </DashboardShell>
  );
}
