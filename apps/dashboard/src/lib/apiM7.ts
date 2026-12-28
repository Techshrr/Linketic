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
export type InvoiceItem = components["schemas"]["Invoice"];
export type CheckoutInput = components["schemas"]["CheckoutInput"];

export interface CheckoutResult {
  url: string;
  action_type?: "redirect" | "qrcode";
  qr_code_url?: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
}

export interface CheckoutStatusResult {
  status: string;
  session_ref?: string;
  provider?: string;
  amount_minor?: number;
  currency?: string;
  paid_at?: string;
}

function toApiErr(response: Response, errorBody: unknown): ApiError {
  if (errorBody && typeof errorBody === "object") {
    return new ApiError(response.status, errorBody as Partial<components["schemas"]["Problem"]>);
  }
  return new ApiError(response.status);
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
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/billing/invoices", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiErr(response, error);
  return data.items;
}

export async function getInvoiceReceipt(wid: string, id: string): Promise<string> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/billing/invoices/{id}", {
    params: { path: { wid, id } },
  });
  if (error || !data) throw toApiErr(response, error);
  return data.url;
}

export async function createCheckout(wid: string, input: CheckoutInput): Promise<CheckoutResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/billing/checkout", {
    params: {
      path: { wid },
      header: { "Idempotency-Key": createIdempotencyKey(), "X-CSRF-Token": csrf },
    },
    body: input,
  });
  if (error || !data) throw toApiErr(response, error);
  const raw = data as CheckoutResult;
  return {
    url: raw.url,
    action_type: raw.action_type,
    qr_code_url: raw.qr_code_url,
    session_ref: raw.session_ref,
    provider: raw.provider,
    amount_minor: raw.amount_minor,
    currency: raw.currency,
  };
}

export async function getCheckoutStatus(
  wid: string,
  sessionRef: string,
  signal?: AbortSignal,
): Promise<CheckoutStatusResult> {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(wid)}/billing/checkout/${encodeURIComponent(sessionRef)}`,
    {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-store",
      },
      signal,
    },
  );
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    throw toApiErr(res, body);
  }
  return (await res.json()) as CheckoutStatusResult;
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
  const sym = currency.toUpperCase() === "CNY" ? "¥" : currency.toUpperCase() === "USD" ? "$" : `${currency.toUpperCase()} `;
  return `${sym}${(amountMinor / 100).toFixed(2)}`;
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
