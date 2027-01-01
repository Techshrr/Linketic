import {
  createIdempotencyKey,
  createLinketicClient,
  type ApiClient,
  type components,
  type ProblemDetails,
} from "@linketic/api-client";
import { LEGAL_FETCH_TIMEOUT_MS, LegalPolicyError, parseLegalPolicies } from "./legal";

export type BootstrapData = components["schemas"]["Bootstrap"];
export type PolicyItem = components["schemas"]["Policy"];
export type LoginResult = components["schemas"]["LoginResult"];
export type UserData = components["schemas"]["User"] & {
  step_up_methods?: string[];
};
export type WorkspaceItem = components["schemas"]["Workspace"] & {
  is_personal?: boolean;
};
export type DomainItem = components["schemas"]["Domain"];
export type ResourceItem = components["schemas"]["Resource"];
export type ResourceDetail = components["schemas"]["Detail"];
export type ResourcePage = components["schemas"]["ResourcePage"];
export type CaptchaSubmission = components["schemas"]["CaptchaSubmission"];

let csrfTokenMemory: string | null = null;
let bootstrapPromise: Promise<BootstrapData> | null = null;
let bootstrapSeq = 0;

export function setCsrfToken(token: string | null) {
  csrfTokenMemory = token;
}

export function getCsrfToken(): string | null {
  return csrfTokenMemory;
}

/**
 * 用户控制台唯一允许的同源 API 客户端。
 * 固定指向 /api/v1，经代理转发至 127.0.0.1:18080，
 * 代理层显式拦截并拒绝 /api/v1/staff/* 与 /staff/auth/*。
 */
export const apiClient: ApiClient = createLinketicClient({
  baseUrl: "/api/v1",
  getCsrfToken: () => csrfTokenMemory,
  defaultHeaders: {
    "Cache-Control": "no-store",
  },
});

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly fieldErrors?: Record<string, string>;
  readonly retryAfter?: number;
  readonly problem?: ProblemDetails;

  constructor(status: number, problem?: Partial<ProblemDetails>, fallback?: string) {
    const message =
      problem?.detail?.trim() ||
      problem?.title?.trim() ||
      fallback ||
      defaultMessageForStatus(status);
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = problem?.code ?? `http_${status}`;
    this.requestId = problem?.request_id;
    this.fieldErrors = problem?.errors;
    this.retryAfter = problem?.retry_after;
    this.problem = problem as ProblemDetails | undefined;
  }
}

function defaultMessageForStatus(status: number): string {
  switch (status) {
    case 400:
      return "请求参数格式不正确，请检查输入后重试。";
    case 401:
      return "登录状态已失效，请重新登录。";
    case 403:
      return "当前账号或角色无权执行此操作。";
    case 404:
      return "未找到请求的资源，或当前无权访问。";
    case 409:
      return "操作冲突，请检查别名、额度或重复提交状态。";
    case 410:
      return "链接或验证凭证已过期或已被使用。";
    case 412:
      return "数据已被其他窗口或任务更新，请刷新最新版本后重试。";
    case 422:
      return "填写的信息未通过校验，请修正标记字段。";
    case 428:
      return "缺少数据版本标识，请刷新页面后重试。";
    case 429:
      return "操作过于频繁，请稍后再试。";
    case 503:
      return "服务暂时不可用，请稍后重试。";
    default:
      return `请求失败（HTTP ${status}），请稍后重试。`;
  }
}

export function formatApiError(err: unknown): string {
  if (err instanceof ApiError) {
    // 不在面向用户的提示中暴露 36 位原始 UUID 请求编号，避免界面噪点与信息冗余
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "网络异常或服务暂时不可用，请稍后重试。";
}

function isCsrfFailure(status: number, code: string | undefined): boolean {
  if (status !== 403 && status !== 401) return false;
  if (!code) return false;
  const normalized = code.toLowerCase();
  return normalized.includes("csrf");
}

function toApiError(response: Response, errorBody: unknown): ApiError {
  const err =
    errorBody && typeof errorBody === "object"
      ? new ApiError(response.status, errorBody as Partial<ProblemDetails>)
      : new ApiError(response.status);
  if (isCsrfFailure(err.status, err.code)) {
    resetCsrfCache();
  }
  return err;
}

/**
 * 确保匿名或已登录会话已初始化并持有内存 CSRF token。
 * 并发调用自动合并为同一次请求（即使 csrfTokenMemory 尚为空）。
 */
export async function ensureBootstrap(force = false): Promise<BootstrapData> {
  if (!force && bootstrapPromise) {
    return bootstrapPromise;
  }
  const seq = ++bootstrapSeq;
  const currentPromise = (async () => {
    try {
      const { data, error, response } = await apiClient.GET("/auth/bootstrap");
      if (error || !data) {
        throw toApiError(response, error);
      }
      if (bootstrapSeq === seq) {
        setCsrfToken(data.csrf);
      }
      return data;
    } catch (err) {
      if (bootstrapSeq === seq) {
        bootstrapPromise = null;
      }
      throw err;
    }
  })();
  bootstrapPromise = currentPromise;
  return currentPromise;
}

export async function ensureCsrf(): Promise<string> {
  if (csrfTokenMemory) return csrfTokenMemory;
  const data = await ensureBootstrap(false);
  if (!data?.csrf) {
    resetCsrfCache();
    throw new Error("未能获取有效的安全校验令牌，请稍后重试。");
  }
  return data.csrf;
}

export function resetCsrfCache() {
  bootstrapSeq += 1;
  csrfTokenMemory = null;
  bootstrapPromise = null;
}

/** 封装带自动 bootstrap CSRF、Idempotency-Key 与 Problem Details 解析的快捷 API */
export async function fetchLegalPolicies(options?: {
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PolicyItem[]> {
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : LEGAL_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    const { data, error, response } = await apiClient.GET("/legal", {
      signal: controller.signal,
    });
    if (error || !data) throw toApiError(response, error);
    return parseLegalPolicies(data.items);
  } catch (err) {
    if (timedOut) {
      throw new LegalPolicyError(
        "legal_timeout",
        "加载协议超时，请检查网络后点击“重新加载协议”，已填写的内容将保留。",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export type RegisterResult = LoginResult & {
  watch_token?: string;
};

export type EmailVerifyStatusResponse =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "verified";
      authenticated: true;
      csrf?: string;
      user: UserData;
      workspaces: WorkspaceItem[];
    };

export async function registerAccount(input: {
  email: string;
  password: string;
  confirm_password?: string;
  captcha?: CaptchaSubmission | null;
  terms_id: string;
  privacy_id: string;
  marketing: boolean;
  plan_intent?: string;
  idempotencyKey?: string;
}): Promise<RegisterResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/register", {
    params: {
      header: {
        "Idempotency-Key": input.idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: {
      email: input.email,
      password: input.password,
      ...(input.confirm_password !== undefined ? { confirm_password: input.confirm_password } : {}),
      ...(input.captcha ? { captcha: input.captcha } : {}),
      ...(input.plan_intent ? { plan_intent: input.plan_intent } : {}),
      legal: {
        terms_id: input.terms_id,
        privacy_id: input.privacy_id,
        accept_terms: true,
        marketing: input.marketing,
      },
    },
  });
  if (error || !data) throw toApiError(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data as RegisterResult;
}

export async function checkEmailVerifyStatus(
  watchToken: string,
  signal?: AbortSignal,
): Promise<EmailVerifyStatusResponse> {
  const csrf = await ensureCsrf();
  const res = await fetch("/api/v1/auth/email/verify-status", {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ watch_token: watchToken }),
    signal,
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiError(res, body);
  }
  const data = (await res.json()) as EmailVerifyStatusResponse;
  if (data.status === "verified" && data.csrf) {
    setCsrfToken(data.csrf);
  }
  return data;
}

export async function loginAccount(input: {
  email: string;
  password: string;
  return_path?: string;
  captcha?: CaptchaSubmission | null;
  idempotencyKey?: string;
}): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/login", {
    params: {
      header: {
        "Idempotency-Key": input.idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: {
      email: input.email,
      password: input.password,
      ...(input.return_path ? { return_path: input.return_path } : {}),
      ...(input.captcha ? { captcha: input.captcha } : {}),
    },
  });
  if (error || !data) throw toApiError(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function logoutAccount(): Promise<void> {
  const csrf = await ensureCsrf().catch(() => null);
  const { error, response } = await apiClient.POST("/auth/logout", {
    params: {
      header: {
        "Idempotency-Key": createIdempotencyKey(),
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
    },
  });
  resetCsrfCache();
  if (error && response.status !== 401) {
    throw toApiError(response, error);
  }
}

export async function verifyEmailToken(token: string, idempotencyKey?: string): Promise<LoginResult> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/auth/email/verify", {
    params: {
      header: {
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: { token },
  });
  if (error || !data) throw toApiError(response, error);
  if (data.csrf) setCsrfToken(data.csrf);
  return data;
}

export async function resendVerificationEmail(email: string): Promise<void> {
  const csrf = await ensureCsrf();
  const { error, response } = await apiClient.POST("/auth/email/resend", {
    params: {
      header: {
        "Idempotency-Key": createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: { email },
  });
  if (error) throw toApiError(response, error);
}

export async function fetchMe(signal?: AbortSignal): Promise<UserData> {
  const { data, error, response } = await apiClient.GET("/me", { signal });
  if (error || !data) throw toApiError(response, error);
  return data;
}

export async function redeemHandoffTicket(
  ticket: string,
  idempotencyKey?: string,
): Promise<{ target_url: string }> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.POST("/handoffs/redeem", {
    params: {
      header: {
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: { ticket },
  });
  if (error || !data) throw toApiError(response, error);
  return data;
}

export async function fetchWorkspaces(signal?: AbortSignal): Promise<WorkspaceItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces", {
    params: { query: { limit: 100 } },
    signal,
  });
  if (error || !data) throw toApiError(response, error);
  return data.items;
}

export async function fetchWorkspaceDomains(
  wid: string,
  signal?: AbortSignal,
): Promise<DomainItem[]> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/domains", {
    params: { path: { wid } },
    signal,
  });
  if (error || !data) throw toApiError(response, error);
  return data.items;
}

export async function fetchWorkspaceResources(
  wid: string,
  query: { q?: string; status?: string; kind?: "url" | "file" | "text" | "bio"; cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<ResourcePage> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/resources", {
    params: {
      path: { wid },
      query: {
        ...(query.q ? { q: query.q } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
        limit: query.limit ?? 20,
      },
    },
    signal,
  });
  if (error || !data) throw toApiError(response, error);
  return data;
}

export interface ResourceWithETag {
  data: ResourceDetail;
  etag: string;
}

export async function fetchResourceDetail(
  wid: string,
  id: string,
  signal?: AbortSignal,
): Promise<ResourceWithETag> {
  const { data, error, response } = await apiClient.GET("/workspaces/{wid}/resources/{id}", {
    params: { path: { wid, id } },
    signal,
  });
  if (error || !data) throw toApiError(response, error);
  const etag = response.headers.get("ETag") ?? `"${data.version}"`;
  return { data, etag };
}

export async function createUrlResource(
  wid: string,
  input: {
    domain_id: string;
    target_url: string;
    slug?: string;
    title?: string;
    routing_rules?: components["schemas"]["Routing"];
  },
  idempotencyKey: string,
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const body: components["schemas"]["CreateUrl"] = {
    resource_type: "url",
    domain_id: input.domain_id,
    target_url: input.target_url,
    ...(input.slug ? { slug: input.slug } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.routing_rules ? { routing_rules: input.routing_rules } : {}),
  };
  const { data, error, response } = await apiClient.POST("/workspaces/{wid}/resources", {
    params: {
      path: { wid },
      header: {
        "Idempotency-Key": idempotencyKey,
        "X-CSRF-Token": csrf,
      },
    },
    body,
  });
  if (error || !data) throw toApiError(response, error);
  const etag = response.headers.get("ETag") ?? `"${data.version}"`;
  return { data, etag };
}

export async function patchResource(
  wid: string,
  id: string,
  etag: string,
  patch: components["schemas"]["PatchResource"],
  idempotencyKey?: string,
): Promise<ResourceWithETag> {
  const csrf = await ensureCsrf();
  const { data, error, response } = await apiClient.PATCH("/workspaces/{wid}/resources/{id}", {
    params: {
      path: { wid, id },
      header: {
        "If-Match": etag,
        "Idempotency-Key": idempotencyKey ?? createIdempotencyKey(),
        "X-CSRF-Token": csrf,
      },
    },
    body: patch,
  });
  if (error || !data) throw toApiError(response, error);
  const nextEtag = response.headers.get("ETag") ?? `"${data.version}"`;
  return { data, etag: nextEtag };
}

// -------- 客户工单支持（18080，严禁携带或信任任何客户端自报 IP） --------
export type CustomerTicketCategory = "support" | "billing" | "domain" | "abuse" | "ops";
export type TicketPriority = "low" | "normal" | "high" | "urgent";
export type TicketStatus =
  | "open"
  | "in_progress"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "resolved"
  | "closed";

export interface CustomerTicketComment {
  id: string;
  author_kind: "user" | "staff" | "system";
  author_id?: string;
  author_label: string;
  event_type: "comment" | "internal_note" | "status_change" | "assign" | "approval";
  internal: boolean;
  body: string;
  created_at: string;
}

export interface CustomerTicketItem {
  id: string;
  ticket_no: string;
  workspace_id?: string;
  workspace_name?: string;
  category: CustomerTicketCategory | string;
  priority: TicketPriority | string;
  status: TicketStatus | string;
  title: string;
  description: string;
  created_ip: string;
  version: number;
  created_at: string;
  updated_at: string;
  closed_at?: string;
  comments?: CustomerTicketComment[];
}

export interface CustomerTicketListResponse {
  items: CustomerTicketItem[];
  next_cursor: string | null;
  client_ip: string;
}

export async function listCustomerTickets(
  params?: { status?: string; category?: string; cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<CustomerTicketListResponse> {
  const qs = new URLSearchParams();
  if (params?.status) qs.set("status", params.status);
  if (params?.category) qs.set("category", params.category);
  if (params?.cursor) qs.set("cursor", params.cursor);
  if (params?.limit) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await fetch(`/api/v1/tickets${suffix}`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiError(res, body);
  }
  return (await res.json()) as CustomerTicketListResponse;
}

export async function createCustomerTicket(input: {
  category: CustomerTicketCategory;
  priority: TicketPriority;
  title: string;
  description: string;
  workspace_id?: string;
}): Promise<CustomerTicketItem> {
  const csrf = await ensureCsrf();
  const res = await fetch("/api/v1/tickets", {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      "Idempotency-Key": createIdempotencyKey(),
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiError(res, body);
  }
  return (await res.json()) as CustomerTicketItem;
}

export async function getCustomerTicket(
  id: string,
  signal?: AbortSignal,
): Promise<CustomerTicketItem> {
  const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    throw toApiError(res, body);
  }
  return (await res.json()) as CustomerTicketItem;
}

export async function replyCustomerTicket(
  id: string,
  body: string,
): Promise<{ comment: CustomerTicketComment; status: string }> {
  const csrf = await ensureCsrf();
  const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/comments`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
      "Idempotency-Key": createIdempotencyKey(),
    },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) {
    let errBody: unknown = undefined;
    try {
      errBody = await res.json();
    } catch {
      // ignore
    }
    throw toApiError(res, errBody);
  }
  return (await res.json()) as { comment: CustomerTicketComment; status: string };
}

// -------- handoff 票据暂存（仅存不透明 ticket，严禁存原始 URL/口令） --------
const HANDOFF_STORAGE_KEY = "lk_pending_handoff_ticket";

export function savePendingHandoffTicket(ticket: string) {
  try {
    window.sessionStorage.setItem(HANDOFF_STORAGE_KEY, ticket);
  } catch {
    // 忽略受限存储环境
  }
}

export function readPendingHandoffTicket(): string | null {
  try {
    const val = window.sessionStorage.getItem(HANDOFF_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function clearPendingHandoffTicket() {
  try {
    window.sessionStorage.removeItem(HANDOFF_STORAGE_KEY);
  } catch {
    // 忽略受限存储环境
  }
}

export { createIdempotencyKey, type ProblemDetails };
