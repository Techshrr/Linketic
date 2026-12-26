/**
 * 员工后台专用受限请求封装。
 * 严禁访问任何客户 API（仅允许 /api/v1/staff/* 与 /staff/auth/*）。
 */
const ALLOWED_PREFIX = /^\/(?:api\/v1\/staff|staff\/auth)(?:\/|$|\?)/;

let staffCsrfToken: string | null = null;

export function setStaffCsrfToken(token: string | null) {
  staffCsrfToken = token;
}

export function getStaffCsrfToken(): string | null {
  return staffCsrfToken;
}

export interface StaffProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  request_id?: string;
}

export class StaffApiError extends Error {
  readonly status: number;
  readonly problem?: StaffProblemDetails;

  constructor(message: string, status: number, problem?: StaffProblemDetails) {
    super(message);
    this.name = "StaffApiError";
    this.status = status;
    this.problem = problem;
  }
}

export async function staffFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!ALLOWED_PREFIX.test(path)) {
    throw new Error(`运营后台禁止请求非员工路径：${path}`);
  }

  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    if (staffCsrfToken && !headers.has("X-CSRF-Token")) {
      headers.set("X-CSRF-Token", staffCsrfToken);
    }
    if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
  }

  const res = await fetch(path, {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers,
  });

  if (!res.ok) {
    let problem: StaffProblemDetails | undefined;
    try {
      problem = (await res.json()) as StaffProblemDetails;
    } catch {
      problem = undefined;
    }
    throw new StaffApiError(
      problem?.detail ?? problem?.title ?? `请求失败（HTTP ${res.status}）`,
      res.status,
      problem,
    );
  }

  return (await res.json()) as T;
}
