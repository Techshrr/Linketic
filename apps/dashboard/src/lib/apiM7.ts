import {
  apiClient,
  ApiError,
  createIdempotencyKey,
  ensureCsrf,
} from "./api";
import type { components } from "@linketic/api-client";

export type PlanItem = components["schemas"]["Plan"];
export type PlanIntentDetail = components["schemas"]["PlanIntentDetail"];
export type BillData = components["schemas"]["Bill"];
export type CheckoutInput = components["schemas"]["CheckoutInput"] & {
  use_credit?: boolean;
  promo_slug?: string;
};

export interface InvoiceLineItem {
  description?: string;
  title?: string;
  qty?: number;
  quantity?: number;
  unit_minor?: number;
  amount_minor?: number;
  plan_tier?: string;
  period?: string;
}

export interface InvoiceRefundItem {
  id: string;
  amount_minor: number;
  currency?: string;
  reason?: string;
  status?: string;
  state?: string;
  destination?: string;
  created_at?: string;
}

export interface InvoiceItem {
  id: string;
  invoice_no?: string;
  invoice_type?: "plan" | "topup" | "manual" | string;
  amount_minor: number;
  subtotal_minor?: number;
  discount_minor?: number;
  credit_applied_minor?: number;
  paid_minor?: number;
  refunded_minor?: number;
  currency: string;
  state: string;
  status?: string;
  payment_method?: string;
  provider_ref?: string;
  promo_slug?: string;
  items?: InvoiceLineItem[];
  notes?: string;
  waive_reason?: string;
  due_at?: string | null;
  paid_at?: string | null;
  cancelled_at?: string | null;
  created_at: string;
}

export interface InvoiceDetail extends InvoiceItem {
  workspace_name?: string;
  workspace_slug?: string;
  customer_name?: string;
  customer_email?: string;
  refunds?: InvoiceRefundItem[];
  hosted_url?: string;
  url?: string;
}

export interface CheckoutResult {
  url: string;
  action_type?: "redirect" | "qrcode";
  qr_code_url?: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
  invoice_id?: string;
  invoice_no?: string;
  paid_by_credit?: boolean;
  credit_applied_minor?: number;
  discount_minor?: number;
  payable_minor?: number;
}

export interface CheckoutStatusResult {
  status: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
  paid_at?: string;
  invoice_id?: string;
  invoice_no?: string;
}

export interface CreditBalancePair {
  CNY: number;
  USD: number;
}

export interface CreditLedgerItem {
  id: string;
  workspace_id?: string | null;
  invoice_id?: string | null;
  currency: "CNY" | "USD" | string;
  delta_minor: number;
  balance_after_minor: number;
  kind: string;
  reason?: string;
  actor_kind?: string;
  created_at: string;
}

export interface MyCreditsResponse {
  balances: CreditBalancePair;
  ledger: CreditLedgerItem[];
  topup_enabled?: boolean;
  auto_apply_enabled?: boolean;
}

export interface TopupCreditInput {
  currency: "CNY" | "USD";
  amount_minor: number;
  method: "alipay" | "wechat_pay" | "card";
  workspace_id?: string;
}

export interface TopupCreditResult {
  url?: string;
  action_type?: "redirect" | "qrcode";
  qr_code_url?: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
  invoice_id?: string;
  invoice_no?: string;
  workspace_id?: string;
  workspace_slug?: string;
}

export interface PayInvoiceInput {
  method: "alipay" | "wechat_pay" | "card";
  use_credit?: boolean;
}

export interface PayInvoiceResult {
  url?: string;
  action_type?: "redirect" | "qrcode";
  qr_code_url?: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
  invoice_id?: string;
  invoice_no?: string;
  paid_by_credit?: boolean;
  credit_applied_minor?: number;
  payable_minor?: number;
}

export interface PublicPromoResponse {
  slug: string;
  name?: string;
  active: boolean;
  status: "active" | "upcoming" | "ended" | "inactive" | string;
  theme?: string;
  badge?: string;
  headline?: string;
  subheadline?: string;
  description?: string;
  highlights?: string[];
  rules?: string[];
  starts_at?: string;
  ends_at?: string;
  discount_pct?: number;
  plan_prices?: Record<string, Record<string, Record<string, number>>>;
}

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-store",
      ...(init?.headers ?? {}),
    },
  });
  let body: unknown = undefined;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = undefined;
    }
  }
  if (!res.ok) {
    throw toApiErr(res, body);
  }
  return body as T;
}

export async function listPlans(signal?: AbortSignal): Promise<PlanItem[]> {
  const { data, error, response } = await apiClient.GET("/plans", { signal });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function getPlanIntent(token: string, signal?: AbortSignal): Promise<PlanIntentDetail> {
  const { data, error, response } = await apiClient.GET("/plan-intents/{token}", {
    params: { path: { token } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function getWorkspaceBill(wid: string, signal?: AbortSignal): Promise<BillData> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/billing", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data;
}

export async function listWorkspaceInvoices(wid: string, signal?: AbortSignal): Promise<InvoiceItem[]> {
  const raw = await fetchJson<{ items?: InvoiceItem[] }>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/invoices`,
    { method: "GET", signal },
  );
  return Array.isArray(raw?.items) ? raw.items : [];
}

/** 获取完整账单/收据详情（兼容旧版仅返回 { url }） */
export async function getInvoiceDetail(
  wid: string,
  id: string,
  signal?: AbortSignal,
): Promise<InvoiceDetail> {
  const raw = await fetchJson<Partial<InvoiceDetail> & { url?: string }>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/invoices/${encodeURIComponent(id)}`,
    { method: "GET", signal },
  );
  return {
    id: typeof raw?.id === "string" && raw.id ? raw.id : id,
    invoice_no: raw?.invoice_no,
    invoice_type: raw?.invoice_type,
    amount_minor: typeof raw?.amount_minor === "number" ? raw.amount_minor : 0,
    subtotal_minor: typeof raw?.subtotal_minor === "number" ? raw.subtotal_minor : undefined,
    discount_minor: typeof raw?.discount_minor === "number" ? raw.discount_minor : undefined,
    credit_applied_minor: typeof raw?.credit_applied_minor === "number" ? raw.credit_applied_minor : undefined,
    paid_minor: typeof raw?.paid_minor === "number" ? raw.paid_minor : undefined,
    refunded_minor: typeof raw?.refunded_minor === "number" ? raw.refunded_minor : undefined,
    currency: typeof raw?.currency === "string" && raw.currency ? raw.currency : "CNY",
    state: typeof raw?.state === "string" && raw.state ? raw.state : typeof raw?.status === "string" ? raw.status : "open",
    status: raw?.status,
    payment_method: raw?.payment_method,
    provider_ref: raw?.provider_ref,
    promo_slug: raw?.promo_slug,
    items: Array.isArray(raw?.items) ? raw.items : [],
    notes: raw?.notes,
    waive_reason: raw?.waive_reason,
    due_at: raw?.due_at ?? null,
    paid_at: raw?.paid_at ?? null,
    cancelled_at: raw?.cancelled_at ?? null,
    created_at: typeof raw?.created_at === "string" ? raw.created_at : "",
    workspace_name: raw?.workspace_name,
    workspace_slug: raw?.workspace_slug,
    customer_name: raw?.customer_name,
    customer_email: raw?.customer_email,
    refunds: Array.isArray(raw?.refunds) ? raw.refunds : [],
    hosted_url: raw?.hosted_url,
    url: raw?.url,
  };
}

/** 保留旧导出函数签名供向后兼容 */
export async function getInvoiceReceipt(wid: string, id: string): Promise<string> {
  const detail = await getInvoiceDetail(wid, id);
  return detail.hosted_url || detail.url || "";
}

export async function createCheckout(wid: string, input: CheckoutInput): Promise<CheckoutResult> {
  const csrf = await ensureCsrf();
  const raw = await fetchJson<CheckoutResult>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/checkout`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify(input),
    },
  );
  return {
    url: raw?.url ?? "",
    action_type: raw?.action_type,
    qr_code_url: raw?.qr_code_url,
    session_ref: raw?.session_ref,
    provider: raw?.provider,
    amount_minor: raw?.amount_minor,
    currency: raw?.currency,
    invoice_id: raw?.invoice_id,
    invoice_no: raw?.invoice_no,
    paid_by_credit: raw?.paid_by_credit,
    credit_applied_minor: raw?.credit_applied_minor,
    discount_minor: raw?.discount_minor,
    payable_minor: raw?.payable_minor,
  };
}

export async function getCheckoutStatus(
  wid: string,
  sessionRef: string,
  signal?: AbortSignal,
): Promise<CheckoutStatusResult> {
  return fetchJson<CheckoutStatusResult>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/checkout/${encodeURIComponent(sessionRef)}`,
    { method: "GET", signal },
  );
}

export async function payWorkspaceInvoice(
  wid: string,
  invoiceId: string,
  input: PayInvoiceInput,
): Promise<PayInvoiceResult> {
  const csrf = await ensureCsrf();
  return fetchJson<PayInvoiceResult>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/invoices/${encodeURIComponent(invoiceId)}/pay`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify(input),
    },
  );
}

export async function cancelWorkspaceInvoice(wid: string, invoiceId: string): Promise<void> {
  const csrf = await ensureCsrf();
  await fetchJson<unknown>(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/invoices/${encodeURIComponent(invoiceId)}/cancel`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify({}),
    },
  );
}

export async function getMyCredits(signal?: AbortSignal): Promise<MyCreditsResponse> {
  const raw = await fetchJson<{
    balances?:
      | Partial<Record<string, unknown>>
      | Array<{ currency?: string; balance_minor?: unknown }>;
    accounts?: Array<{ currency?: string; balance_minor?: unknown }>;
    ledger?: CreditLedgerItem[];
    items?: CreditLedgerItem[];
    topup_enabled?: unknown;
    auto_apply_enabled?: unknown;
  }>("/api/v1/me/credits", { method: "GET", signal });

  let cny = 0;
  let usd = 0;
  const listSource = Array.isArray(raw?.balances)
    ? raw.balances
    : Array.isArray(raw?.accounts)
      ? raw.accounts
      : null;

  if (listSource) {
    for (const item of listSource) {
      const cur = (item?.currency ?? "").toUpperCase();
      const val = Number(item?.balance_minor ?? 0);
      if (!Number.isFinite(val)) continue;
      if (cur === "CNY") cny = val;
      if (cur === "USD") usd = val;
    }
  } else if (raw?.balances && typeof raw.balances === "object" && !Array.isArray(raw.balances)) {
    const rawCny = Number(raw.balances.CNY ?? raw.balances.cny ?? 0);
    const rawUsd = Number(raw.balances.USD ?? raw.balances.usd ?? 0);
    cny = Number.isFinite(rawCny) ? rawCny : 0;
    usd = Number.isFinite(rawUsd) ? rawUsd : 0;
  }

  return {
    balances: { CNY: cny, USD: usd },
    ledger: Array.isArray(raw?.ledger)
      ? raw.ledger
      : Array.isArray(raw?.items)
        ? raw.items
        : [],
    ...(typeof raw?.topup_enabled === "boolean" ? { topup_enabled: raw.topup_enabled } : {}),
    ...(typeof raw?.auto_apply_enabled === "boolean"
      ? { auto_apply_enabled: raw.auto_apply_enabled }
      : {}),
  };
}

export async function topupCredit(input: TopupCreditInput): Promise<TopupCreditResult> {
  const csrf = await ensureCsrf();
  return fetchJson<TopupCreditResult>("/api/v1/me/credits/topup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": createIdempotencyKey(),
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify(input),
  });
}

export async function getPublicPromo(
  slug: string,
  signal?: AbortSignal,
): Promise<PublicPromoResponse> {
  return fetchJson<PublicPromoResponse>(
    `/api/v1/promos/${encodeURIComponent(slug)}`,
    { method: "GET", signal },
  );
}

export async function openBillingPortal(wid: string): Promise<string> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/billing/portal", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.url;
}

export async function cancelSubscription(wid: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/workspaces/{wid}/billing/cancel", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function resumeSubscription(wid: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/workspaces/{wid}/billing/resume", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
  });
  if (error) throw toApiErr(response, error);
}

export async function requestRefund(
  wid: string,
  invoice_id: string,
  reason: string,
): Promise<string> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/billing/refund", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: {
      invoice_id,
      reason,
    },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.id;
}

export function formatMoney(amountMinor: number, currency: string): string {
  const cur = (currency || "CNY").toUpperCase();
  const sym = cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${cur} `;
  const safe = Number.isFinite(amountMinor) ? amountMinor : 0;
  return `${sym}${(safe / 100).toFixed(2)}`;
}

export function formatMetricLabel(metric: string): string {
  switch (metric) {
    case "creations":
      return "本月新建资源";
    case "bytes_stored":
      return "文件存储空间";
    case "bytes_egress":
      return "本月分发流量";
    case "domains":
      return "自定义域名";
    case "bio":
      return "个人主页数量";
    case "seats":
      return "团队成员席位";
    default:
      return metric;
  }
}

export function formatInvoiceTypeLabel(type?: string): string {
  switch ((type || "plan").toLowerCase()) {
    case "topup":
      return "余额充值";
    case "manual":
      return "人工账单";
    case "plan":
    default:
      return "套餐订阅";
  }
}

export function formatPaymentMethodZh(method?: string): string {
  switch ((method || "").toLowerCase()) {
    case "alipay":
      return "支付宝";
    case "wechat_pay":
      return "微信支付";
    case "card":
    case "stripe":
      return "银行卡 / Stripe";
    case "credit":
      return "账户余额";
    case "waived":
      return "管理员免单";
    case "manual":
      return "人工入账";
    case "sandbox":
      return "沙箱测试";
    case "":
      return "—";
    default:
      return method || "—";
  }
}

export function formatCreditKindLabel(kind: string): string {
  switch (kind.toLowerCase()) {
    case "topup":
      return "余额充值";
    case "admin_add":
      return "管理员调增";
    case "admin_deduct":
      return "管理员调减";
    case "invoice_apply":
      return "账单抵扣";
    case "invoice_refund":
      return "退款入账";
    case "void_release":
      return "取消退回";
    default:
      return kind;
  }
}

export function formatInvoiceState(
  state: string,
): { label: string; tone: "ok" | "warn" | "danger" | "neutral" | "brand" } {
  switch ((state || "").toLowerCase()) {
    case "paid":
      return { label: "已支付", tone: "ok" };
    case "unpaid":
    case "open":
      return { label: "待支付", tone: "warn" };
    case "overdue":
      return { label: "已逾期", tone: "danger" };
    case "waived":
      return { label: "已免单", tone: "brand" };
    case "cancelled":
    case "canceled":
    case "void":
      return { label: "已取消", tone: "neutral" };
    case "draft":
      return { label: "草稿", tone: "neutral" };
    case "uncollectible":
      return { label: "无法收款", tone: "danger" };
    case "partially_refunded":
      return { label: "部分退款", tone: "warn" };
    case "refunded":
      return { label: "已全额退款", tone: "warn" };
    default:
      return { label: state || "未知", tone: "neutral" };
  }
}

export function isInvoicePayable(state?: string): boolean {
  const s = (state || "").toLowerCase();
  return s === "unpaid" || s === "open" || s === "overdue";
}

export function isInvoiceRefundable(state?: string): boolean {
  const s = (state || "").toLowerCase();
  return s === "paid" || s === "partially_refunded";
}

export function summarizeInvoiceItems(inv: InvoiceItem): string {
  const items = Array.isArray(inv.items) ? inv.items : [];
  if (items.length > 0 && items[0]) {
    const first = (items[0].description || items[0].title || "").trim();
    if (first) {
      return items.length > 1 ? `${first} 等 ${items.length} 项` : first;
    }
  }
  if (inv.invoice_type === "topup") {
    return `账户余额充值（${(inv.currency || "CNY").toUpperCase()}）`;
  }
  if (inv.invoice_type === "manual") {
    return inv.notes?.trim() || "人工开具账单";
  }
  return "套餐订阅与续费";
}
