import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Alert,
  BillingPageSkeleton,
  BrandMark,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  QrCodeSvg,
  Select,
  StatusBadge,
  useFeedback,
  writeClipboard,
} from "@linketic/ui";
import { DashboardShell } from "../components/DashboardShell";
import { StepUpDialog } from "../components/StepUpDialog";
import { ApiError, formatApiError } from "../lib/api";
import {
  cancelWorkspaceInvoice,
  formatInvoiceState,
  formatInvoiceTypeLabel,
  formatMoney,
  formatPaymentMethodZh,
  getCheckoutStatus,
  getInvoiceDetail,
  getMyCredits,
  isInvoicePayable,
  isInvoiceRefundable,
  payWorkspaceInvoice,
  type PayInvoiceResult,
} from "../lib/apiM7";
import { useAuth } from "../lib/auth";
import { formatDateTime } from "../lib/resourceStatus";
import { buildScopePrefix, useScope } from "../lib/scope";

const DEFAULT_ENABLED_PAYMENT_METHODS: Array<"alipay" | "wechat_pay" | "card"> = [
  "alipay",
  "wechat_pay",
  "card",
];

function formatRefundStatusZh(raw?: string): {
  label: string;
  tone: "ok" | "warn" | "danger" | "neutral";
} {
  switch ((raw || "").toLowerCase()) {
    case "succeeded":
      return { label: "已退款", tone: "ok" };
    case "failed":
      return { label: "失败", tone: "danger" };
    case "rejected":
      return { label: "已驳回", tone: "danger" };
    case "pending":
    default:
      return { label: "处理中", tone: "warn" };
  }
}

function formatRefundDestinationZh(destination?: string): string {
  if (!destination) return "退款";
  return destination === "credit" ? "退回账户余额" : "原路退回";
}

function formatPayMethodSelectLabel(method: "alipay" | "wechat_pay" | "card"): string {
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

export function InvoiceDetailPage() {
  const { slug, id } = useParams({ from: "/w/$slug/billing/invoices/$id" });
  const navigate = useNavigate();
  const { user, workspaces, loading, meta } = useAuth();
  const { scope, setWorkspaceScope } = useScope();
  const currentWs = useMemo(() => workspaces.find((w) => w.slug === slug) ?? null, [workspaces, slug]);
  const wid = currentWs?.id;
  const basePrefix = buildScopePrefix({ ...scope, workspaceId: wid ?? null });
  const isOwner = currentWs?.role === "owner";
  const latestWidRef = useRef<string | undefined>(wid);
  latestWidRef.current = wid;

  const enabledMethods = useMemo<Array<"alipay" | "wechat_pay" | "card">>(() => {
    const raw = meta?.enabled_payment_methods;
    if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_ENABLED_PAYMENT_METHODS;
    const filtered = raw.filter(
      (item): item is "alipay" | "wechat_pay" | "card" =>
        item === "alipay" || item === "wechat_pay" || item === "card",
    );
    return filtered.length > 0 ? filtered : DEFAULT_ENABLED_PAYMENT_METHODS;
  }, [meta?.enabled_payment_methods]);

  const [payMethod, setPayMethod] = useState<"alipay" | "wechat_pay" | "card">(
    () => enabledMethods[0] ?? "alipay",
  );
  const [useCredit, setUseCredit] = useState(true);
  const [payOpen, setPayOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [payResult, setPayResult] = useState<PayInvoiceResult | null>(null);
  const [payPollStatus, setPayPollStatus] = useState<"idle" | "pending" | "completed" | "failed">("idle");
  const [payPollBusy, setPayPollBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useFeedback<{ tone: "ok" | "warn" | "danger" | "info"; text: string }>();
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setWorkspaceScope({ workspaceId: wid ?? null, workspaceSlug: slug });
  }, [wid, slug, setWorkspaceScope]);

  useEffect(() => {
    if (!enabledMethods.includes(payMethod)) {
      setPayMethod(enabledMethods[0] ?? "alipay");
    }
  }, [enabledMethods, payMethod]);

  useEffect(() => {
    setPayOpen(false);
    setCancelOpen(false);
    setPayResult(null);
    setPayPollStatus("idle");
    setPayPollBusy(false);
    setStepUpOpen(false);
    setPendingAction(null);
    setMsg(null);
  }, [wid, id, setMsg]);

  const invoiceQuery = useQuery({
    queryKey: [...basePrefix, "invoice-detail", id],
    queryFn: ({ signal }) => getInvoiceDetail(wid as string, id, signal),
    enabled: Boolean(user && wid && isOwner && id),
  });

  const creditsQuery = useQuery({
    queryKey: ["me", "credits", user?.id ?? "anon"],
    queryFn: ({ signal }) => getMyCredits(signal),
    enabled: Boolean(user && isOwner),
  });

  const checkPayQrStatus = async (targetWid: string, targetRef: string, manual = false) => {
    if (manual) setPayPollBusy(true);
    try {
      const statusRes = await getCheckoutStatus(targetWid, targetRef);
      if (latestWidRef.current !== targetWid) return;
      const status = (statusRes.status ?? "").toLowerCase();
      if (status === "completed" || status === "paid") {
        setPayPollStatus("completed");
        setMsg({ tone: "ok", text: "支付成功，账单已更新为已支付状态。" });
        await Promise.all([invoiceQuery.refetch(), creditsQuery.refetch()]);
      } else if (
        status === "failed" ||
        status === "expired" ||
        status === "cancelled" ||
        status === "canceled"
      ) {
        setPayPollStatus("failed");
        setMsg({ tone: "warn", text: "当前支付二维码已失效或未完成，请重新发起付款。" });
      } else {
        setPayPollStatus("pending");
      }
    } catch (err) {
      if (manual) setMsg({ tone: "danger", text: formatApiError(err) });
    } finally {
      if (manual) setPayPollBusy(false);
    }
  };

  // 微信扫码支付 3 秒自动轮询（完成后或切换空间/卸载时自动停止）
  useEffect(() => {
    if (
      !wid ||
      !payResult ||
      payResult.action_type !== "qrcode" ||
      !payResult.session_ref ||
      payPollStatus === "completed" ||
      payPollStatus === "failed"
    ) {
      return;
    }
    const targetWid = wid;
    const targetRef = payResult.session_ref;
    const timer = window.setInterval(() => {
      void checkPayQrStatus(targetWid, targetRef, false);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [wid, payResult, payPollStatus]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const inv = invoiceQuery.data;
  const currency: "CNY" | "USD" = (inv?.currency || "CNY").toUpperCase() === "USD" ? "USD" : "CNY";
  const availableCredit = creditsQuery.data?.balances?.[currency] ?? 0;
  const invState = inv ? formatInvoiceState(inv.state) : null;
  const displayNo = inv?.invoice_no || inv?.id || id;
  const subtotalMinor =
    inv && typeof inv.subtotal_minor === "number" && inv.subtotal_minor > 0
      ? inv.subtotal_minor
      : inv?.amount_minor ?? 0;
  const discountMinor = inv?.discount_minor ?? 0;
  const creditAppliedMinor = inv?.credit_applied_minor ?? 0;
  const refundedMinor = inv?.refunded_minor ?? 0;
  const totalMinor = inv?.amount_minor ?? 0;
  const paidMinor =
    inv && typeof inv.paid_minor === "number"
      ? inv.paid_minor
      : inv && inv.state.toLowerCase() === "paid"
        ? Math.max(0, totalMinor - creditAppliedMinor)
        : 0;
  const outstandingMinor =
    inv && isInvoicePayable(inv.state)
      ? Math.max(0, totalMinor - creditAppliedMinor - paidMinor)
      : 0;
  const estimatedCreditApply = useCredit ? Math.min(availableCredit, outstandingMinor) : 0;
  const estimatedPayable = Math.max(0, outstandingMinor - estimatedCreditApply);

  const lineItems = useMemo(() => {
    if (!inv) return [];
    if (Array.isArray(inv.items) && inv.items.length > 0) return inv.items;
    return [
      {
        description:
          inv.invoice_type === "topup"
            ? `账户余额充值（${currency}）`
            : inv.invoice_type === "manual"
              ? inv.notes?.trim() || "人工开具账单"
              : "套餐订阅与续费服务",
        quantity: 1,
        unit_minor: subtotalMinor,
        amount_minor: subtotalMinor,
      },
    ];
  }, [inv, currency, subtotalMinor]);

  const visibleRefunds = useMemo(
    () =>
      (inv?.refunds ?? []).filter(
        (rf) => (rf.status || rf.state || "").toLowerCase() !== "superseded",
      ),
    [inv?.refunds],
  );

  const timeline = useMemo(() => {
    if (!inv) return [];
    const events: Array<{ label: string; time: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" }> = [];
    if (inv.created_at) {
      events.push({ label: "账单已生成", time: formatDateTime(inv.created_at), tone: "neutral" });
    }
    if (inv.due_at && isInvoicePayable(inv.state)) {
      events.push({
        label: inv.state.toLowerCase() === "overdue" ? "已超过付款截止时间" : "付款截止时间",
        time: formatDateTime(inv.due_at),
        tone: inv.state.toLowerCase() === "overdue" ? "danger" : "warn",
      });
    }
    if (inv.paid_at) {
      events.push({
        label: inv.state.toLowerCase() === "waived" ? "管理员免单结清" : "款项已结清",
        time: formatDateTime(inv.paid_at),
        tone: inv.state.toLowerCase() === "waived" ? "brand" : "ok",
      });
    }
    if (inv.cancelled_at) {
      events.push({ label: "账单已取消", time: formatDateTime(inv.cancelled_at), tone: "neutral" });
    }
    for (const ref of visibleRefunds) {
      const rfStatus = formatRefundStatusZh(ref.status || ref.state);
      events.push({
        label: `${formatRefundDestinationZh(ref.destination)}（${formatMoney(ref.amount_minor, ref.currency || currency)} · ${rfStatus.label}）`,
        time: ref.created_at ? formatDateTime(ref.created_at) : "—",
        tone: rfStatus.tone,
      });
    }
    return events;
  }, [inv, currency, visibleRefunds]);

  if (loading) {
    return (
      <DashboardShell title="账单详情">
        <BillingPageSkeleton />
      </DashboardShell>
    );
  }

  if (!user || !currentWs || !wid || !isOwner) {
    return (
      <DashboardShell title="账单详情">
        <div className="py-12">
          <EmptyState
            kind="forbidden"
            title="无权查看该账单"
            description="仅工作空间所有者可查看电子账单与收据详情。"
            action={
              <Link to="/w/$slug/billing" params={{ slug }} className="lk-btn lk-btn-secondary no-underline">
                返回套餐与账单
              </Link>
            }
          />
        </div>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell
      title={`账单 ${displayNo}`}
      subtitle={currentWs.name}
    >
      <div className="space-y-6">
        {/* 开放式顶部操作栏（打印时隐藏） */}
        <div className="no-print dash-toolbar">
          <Link
            to="/w/$slug/billing"
            params={{ slug }}
            className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
          >
            返回套餐与账单
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            {inv && isInvoicePayable(inv.state) ? (
              <>
                <Button variant="primary" size="sm" onClick={() => setPayOpen((v) => !v)}>
                  立即支付
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setCancelOpen(true)}>
                  取消账单
                </Button>
              </>
            ) : null}
            {inv && isInvoiceRefundable(inv.state) ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  void navigate({
                    to: "/w/$slug/billing",
                    params: { slug },
                    search: { refund_invoice: inv.id },
                  })
                }
              >
                申请退款
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              disabled={!inv}
              onClick={() => window.print()}
            >
              打印 / 导出 PDF
            </Button>
          </div>
        </div>

        {msg ? <Alert tone={msg.tone} className="no-print">{msg.text}</Alert> : null}

        {/* 待付账单快捷支付开放分节（彻底拆除 .dash-panel -> .dash-subpanel 套娃） */}
        {inv && isInvoicePayable(inv.state) && payOpen ? (
          <section className="no-print space-y-4 border-b border-[var(--line)] pb-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--fg)]">支付账单 {displayNo}</h2>
              <span className="lk-tabular text-sm font-semibold text-[var(--fg)]">
                待付 {formatMoney(outstandingMinor, currency)}
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="支付方式">
                {(props) => (
                  <Select
                    {...props}
                    value={payMethod}
                    onChange={(e) => setPayMethod(e.target.value as "alipay" | "wechat_pay" | "card")}
                  >
                    {enabledMethods.map((m) => (
                      <option key={m} value={m}>
                        {formatPayMethodSelectLabel(m)}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <div className="flex items-end">
                <label className="flex h-11 w-full cursor-pointer items-center gap-2 border-b border-[var(--line)] px-1 text-xs text-[var(--fg)]">
                  <input
                    type="checkbox"
                    checked={useCredit}
                    onChange={(e) => setUseCredit(e.target.checked)}
                    disabled={availableCredit <= 0}
                    className="accent-[var(--brand)]"
                  />
                  <span>
                    使用账户余额抵扣（可用{" "}
                    <strong className="lk-tabular">{formatMoney(availableCredit, currency)}</strong>）
                  </span>
                </label>
              </div>
            </div>
            <p className="text-xs text-[var(--muted)]">
              预计余额抵扣 <strong className="lk-tabular text-[var(--fg)]">{formatMoney(estimatedCreditApply, currency)}</strong>
              ，还需实付 <strong className="lk-tabular text-[var(--fg)]">{formatMoney(estimatedPayable, currency)}</strong>
              （最终金额以服务端核定为准）。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="sm"
                pending={busy}
                loadingLabel="发起支付中…"
                onClick={() =>
                  void runWithStepUp(async () => {
                    const res = await payWorkspaceInvoice(wid, inv.id, {
                      method: payMethod,
                      use_credit: useCredit && availableCredit > 0,
                    });
                    setPayResult(res);
                    setPayPollStatus(res.action_type === "qrcode" ? "pending" : "idle");
                    await Promise.all([invoiceQuery.refetch(), creditsQuery.refetch()]);
                    if (res.paid_by_credit) {
                      setPayOpen(false);
                      setMsg({ tone: "ok", text: "已使用账户余额支付成功，账单已结清。" });
                    } else if (res.action_type === "qrcode") {
                      setMsg({ tone: "ok", text: "请扫描下方二维码完成付款。" });
                    } else {
                      setMsg({ tone: "ok", text: "支付链接已生成，请点击前往收银台完成付款。" });
                    }
                  })
                }
              >
                确认支付
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setPayOpen(false)}>
                收起
              </Button>
            </div>
            {payResult && !payResult.paid_by_credit ? (
              <div className="border-t border-[var(--line)] pt-4">
                {payResult.action_type === "qrcode" ? (
                  <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                    <div className="shrink-0 rounded-[10px] border border-[var(--line)] bg-white p-2.5">
                      <QrCodeSvg
                        value={payResult.qr_code_url || payResult.url || ""}
                        size={180}
                        ariaLabel="账单扫码支付二维码"
                      />
                    </div>
                    <div className="space-y-1.5 text-xs text-[var(--muted)]">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold text-[var(--fg)]">请使用微信扫一扫完成支付</p>
                        <StatusBadge
                          tone={
                            payPollStatus === "completed"
                              ? "ok"
                              : payPollStatus === "failed"
                                ? "danger"
                                : "brand"
                          }
                          label={
                            payPollStatus === "completed"
                              ? "支付成功"
                              : payPollStatus === "failed"
                                ? "已失效"
                                : "等待扫码支付"
                          }
                        />
                      </div>
                      <p>
                        {payPollStatus === "completed"
                          ? "支付已完成，账单状态已更新。"
                          : payPollStatus === "failed"
                            ? "二维码已失效，请重新发起付款。"
                            : "系统每 3 秒自动同步支付结果，您也可手动刷新。"}
                      </p>
                      {payPollStatus !== "completed" ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          pending={payPollBusy}
                          loadingLabel="查询中…"
                          onClick={() => {
                            if (payResult.session_ref) {
                              void checkPayQrStatus(wid, payResult.session_ref, true);
                            } else {
                              void Promise.all([invoiceQuery.refetch(), creditsQuery.refetch()]);
                            }
                          }}
                        >
                          刷新账单状态
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : payResult.url ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={payResult.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="lk-btn lk-btn-primary lk-btn-sm no-underline"
                    >
                      前往收银台付款
                    </a>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        if (!payResult.url) return;
                        void writeClipboard(payResult.url).then((ok) => {
                          setMsg(
                            ok
                              ? { tone: "ok", text: "已复制付款链接。" }
                              : { tone: "warn", text: "复制失败，请手动复制付款链接。" },
                          );
                        });
                      }}
                    >
                      复制付款链接
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {invoiceQuery.isLoading ? (
          <BillingPageSkeleton />
        ) : invoiceQuery.isError || !inv ? (
          <div className="py-10">
            <EmptyState
              kind="error"
              title="未能加载账单详情"
              description={invoiceQuery.isError ? formatApiError(invoiceQuery.error) : "未找到对应的账单记录。"}
              action={
                <Button variant="secondary" size="sm" onClick={() => void invoiceQuery.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : (
          <article className="invoice-print-sheet mx-auto max-w-4xl space-y-6 py-2">
            {/* WHMCS 风格顶部抬头 */}
            <header className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--line)] pb-6">
              <div className="space-y-2">
                <BrandMark
                  brandName={meta?.brand_name || "Linketic"}
                  logoLightUrl={meta?.brand_assets?.logo_light_url}
                  logoDarkUrl={meta?.brand_assets?.logo_dark_url}
                  size="md"
                />
                <p className="text-xs text-[var(--muted)]">电子账单与付款收据</p>
              </div>
              <div className="space-y-2 text-left sm:text-right">
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  <span className="lk-mono text-lg font-semibold tracking-tight text-[var(--fg)]">
                    {displayNo}
                  </span>
                  {invState ? (
                    <StatusBadge tone={invState.tone} dot={false} label={invState.label} />
                  ) : null}
                </div>
                <div className="space-y-0.5 text-xs text-[var(--muted)]">
                  <p>账单类型：{formatInvoiceTypeLabel(inv.invoice_type)}</p>
                  <p className="lk-tabular">开具时间：{formatDateTime(inv.created_at)}</p>
                  {inv.due_at ? (
                    <p className="lk-tabular">到期时间：{formatDateTime(inv.due_at)}</p>
                  ) : null}
                  {inv.paid_at ? (
                    <p className="lk-tabular">结清时间：{formatDateTime(inv.paid_at)}</p>
                  ) : null}
                </div>
              </div>
            </header>

            {/* 客户与空间 / 支付信息 */}
            <section className="grid gap-6 border-b border-[var(--line)] pb-6 sm:grid-cols-2">
              <div className="space-y-1.5 text-xs">
                <div className="font-semibold text-[var(--fg)]">客户与工作空间</div>
                <p className="text-[var(--muted)]">
                  客户名称：<span className="text-[var(--fg)]">{inv.customer_name || user.display_name || "—"}</span>
                </p>
                <p className="text-[var(--muted)]">
                  联系邮箱：<span className="lk-mono text-[var(--fg)]">{inv.customer_email || user.email}</span>
                </p>
                <p className="text-[var(--muted)]">
                  所属空间：<span className="text-[var(--fg)]">{inv.workspace_name || currentWs.name}</span>{" "}
                  <span className="lk-mono text-[var(--muted)]">({inv.workspace_slug || currentWs.slug})</span>
                </p>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="font-semibold text-[var(--fg)]">结算与渠道信息</div>
                <p className="text-[var(--muted)]">
                  结算币种：<span className="text-[var(--fg)]">{currency}</span>
                </p>
                <p className="text-[var(--muted)]">
                  支付方式：<span className="text-[var(--fg)]">{formatPaymentMethodZh(inv.payment_method)}</span>
                </p>
                <p className="text-[var(--muted)]">
                  渠道流水号：<span className="lk-mono break-all text-[var(--fg)]">{inv.provider_ref || "—"}</span>
                </p>
                {inv.promo_slug ? (
                  <p className="text-[var(--muted)]">
                    关联活动：<span className="lk-mono text-[var(--fg)]">{inv.promo_slug}</span>
                  </p>
                ) : null}
              </div>
            </section>

            {/* 免单或备注说明 */}
            {inv.waive_reason ? (
              <Alert tone="info" title="管理员免单说明">
                {inv.waive_reason}
              </Alert>
            ) : null}
            {inv.notes ? (
              <p className="border-b border-[var(--line)] pb-4 text-xs text-[var(--muted)]">
                <span className="font-semibold text-[var(--fg)]">账单备注：</span>
                {inv.notes}
              </p>
            ) : null}

            {/* 明细台账（开放式上下细线表，零外框套娃） */}
            <section className="space-y-2.5">
              <h2 className="text-sm font-semibold text-[var(--fg)]">账单明细</h2>
              <div className="dash-ledger overflow-x-auto">
                <table className="dash-table" style={{ minWidth: 480 }}>
                  <thead>
                    <tr>
                      <th>项目说明</th>
                      <th className="text-right">数量</th>
                      <th className="text-right">单价</th>
                      <th className="text-right">小计</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lineItems.map((item, idx) => {
                      const rawQty = item.qty ?? item.quantity;
                      const qty = typeof rawQty === "number" && rawQty > 0 ? rawQty : 1;
                      const amt = typeof item.amount_minor === "number" ? item.amount_minor : subtotalMinor;
                      const unit =
                        typeof item.unit_minor === "number"
                          ? item.unit_minor
                          : Math.round(amt / qty);
                      return (
                        <tr key={idx}>
                          <td className="text-[var(--fg)]">
                            {item.description || item.title || "平台服务项目"}
                          </td>
                          <td className="lk-tabular text-right text-[var(--muted)]">{qty}</td>
                          <td className="lk-tabular text-right text-[var(--muted)]">
                            {formatMoney(unit, currency)}
                          </td>
                          <td className="lk-tabular text-right font-medium text-[var(--fg)]">
                            {formatMoney(amt, currency)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* 金额汇总 */}
            <section className="flex justify-end">
              <dl className="w-full max-w-sm space-y-2 border-t border-[var(--line)] pt-4 text-xs">
                <div className="flex items-center justify-between gap-4">
                  <dt className="text-[var(--muted)]">明细小计</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">
                    {formatMoney(subtotalMinor, currency)}
                  </dd>
                </div>
                {discountMinor > 0 ? (
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[var(--muted)]">活动折扣</dt>
                    <dd className="lk-tabular font-medium text-[var(--ok)]">
                      -{formatMoney(discountMinor, currency)}
                    </dd>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-2">
                  <dt className="font-semibold text-[var(--fg)]">账单总额</dt>
                  <dd className="lk-tabular text-sm font-semibold text-[var(--fg)]">
                    {formatMoney(totalMinor, currency)}
                  </dd>
                </div>
                {creditAppliedMinor > 0 ? (
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[var(--muted)]">余额抵扣</dt>
                    <dd className="lk-tabular font-medium text-[var(--brand)]">
                      -{formatMoney(creditAppliedMinor, currency)}
                    </dd>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-4">
                  <dt className="text-[var(--muted)]">渠道实付</dt>
                  <dd className="lk-tabular font-medium text-[var(--fg)]">
                    {formatMoney(paidMinor, currency)}
                  </dd>
                </div>
                {refundedMinor > 0 ? (
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-[var(--muted)]">累计已退</dt>
                    <dd className="lk-tabular font-medium text-[var(--warn)]">
                      {formatMoney(refundedMinor, currency)}
                    </dd>
                  </div>
                ) : null}
                {outstandingMinor > 0 ? (
                  <div className="flex items-center justify-between gap-4 border-t border-[var(--line)] pt-2">
                    <dt className="font-semibold text-[var(--danger)]">尚需支付</dt>
                    <dd className="lk-tabular text-sm font-semibold text-[var(--danger)]">
                      {formatMoney(outstandingMinor, currency)}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </section>

            {/* 外部托管收据（仅 Stripe 等提供时展示） */}
            {inv.hosted_url ? (
              <div data-testid="receipt-link-box" className="no-print">
                <Alert tone="ok" title="外部支付渠道收据已就绪">
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <a
                      href={inv.hosted_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="lk-btn lk-btn-secondary lk-btn-sm no-underline"
                    >
                      查看渠道原始收据
                    </a>
                  </div>
                </Alert>
              </div>
            ) : null}

            {/* 状态时间轴 */}
            {timeline.length > 0 ? (
              <section className="space-y-3 border-t border-[var(--line)] pt-5">
                <h2 className="text-sm font-semibold text-[var(--fg)]">状态时间轴</h2>
                <ol className="relative space-y-3 border-l border-[var(--line-strong)] pl-4 text-xs">
                  {timeline.map((ev, idx) => (
                    <li key={idx} className="relative flex flex-wrap items-center justify-between gap-2">
                      <span
                        className="absolute -left-[20.5px] top-1.5 h-2 w-2 rounded-full bg-[var(--muted)]"
                        style={
                          ev.tone === "ok"
                            ? { backgroundColor: "var(--ok)" }
                            : ev.tone === "danger"
                              ? { backgroundColor: "var(--danger)" }
                              : ev.tone === "warn"
                                ? { backgroundColor: "var(--warn)" }
                                : ev.tone === "brand"
                                  ? { backgroundColor: "var(--brand)" }
                                  : undefined
                        }
                        aria-hidden="true"
                      />
                      <span className="text-[var(--fg)]">{ev.label}</span>
                      <span className="lk-tabular text-[var(--muted)]">{ev.time}</span>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}

            {/* 退款记录（开放式上下细线表） */}
            {visibleRefunds.length > 0 ? (
              <section className="space-y-2.5 border-t border-[var(--line)] pt-5">
                <h2 className="text-sm font-semibold text-[var(--fg)]">退款记录</h2>
                <div className="dash-ledger overflow-x-auto">
                  <table className="dash-table" style={{ minWidth: 420 }}>
                    <thead>
                      <tr>
                        <th>退款单号</th>
                        <th>金额</th>
                        <th>去向</th>
                        <th>状态</th>
                        <th>时间</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleRefunds.map((rf) => {
                        const rfStatus = formatRefundStatusZh(rf.status || rf.state);
                        return (
                          <tr key={rf.id}>
                            <td className="lk-mono text-xs">{rf.id}</td>
                            <td className="lk-tabular font-medium">
                              {formatMoney(rf.amount_minor, rf.currency || currency)}
                            </td>
                            <td className="text-xs text-[var(--muted)]">
                              {formatRefundDestinationZh(rf.destination)}
                            </td>
                            <td className="text-xs">
                              <StatusBadge tone={rfStatus.tone} dot={false} label={rfStatus.label} />
                            </td>
                            <td className="lk-tabular text-xs text-[var(--muted)]">
                              {rf.created_at ? formatDateTime(rf.created_at) : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            ) : null}

            <footer className="border-t border-[var(--line)] pt-4 text-center text-[11.5px] text-[var(--muted)]">
              本电子收据由 {meta?.brand_name || "Linketic"} 平台系统自动生成。如有疑问，请携带账单号{" "}
              <span className="lk-mono">{displayNo}</span> 提交工单联系财务支持。
            </footer>
          </article>
        )}
      </div>

      <ConfirmDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="确认取消该待付账单？"
        description={
          creditAppliedMinor > 0
            ? `取消后账单将失效，已预扣的账户余额 ${formatMoney(creditAppliedMinor, currency)} 将自动原路退回您的账户余额。`
            : "取消后该账单将失效，不会产生任何扣款。"
        }
        reversible={false}
        tone="danger"
        confirmLabel="确认取消账单"
        onConfirm={async () => {
          setCancelOpen(false);
          if (!inv) return;
          await runWithStepUp(async () => {
            await cancelWorkspaceInvoice(wid, inv.id);
            await Promise.all([invoiceQuery.refetch(), creditsQuery.refetch()]);
            setMsg({
              tone: "warn",
              text:
                creditAppliedMinor > 0
                  ? `账单 ${displayNo} 已取消，预扣余额已自动退回。`
                  : `账单 ${displayNo} 已取消。`,
            });
          });
        }}
      />

      <StepUpDialog
        open={stepUpOpen}
        reason="账单支付与取消属于高敏感操作，请先确认本人身份。"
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
