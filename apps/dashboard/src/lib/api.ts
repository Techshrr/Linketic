import {
  createIdempotencyKey,
  createLinketicClient,
  type ApiClient,
  type ProblemDetails,
} from "@linketic/api-client";

let csrfTokenMemory: string | null = null;

export function setCsrfToken(token: string | null) {
  csrfTokenMemory = token;
}

export function getCsrfToken(): string | null {
  return csrfTokenMemory;
}

/**
 * 用户控制台唯一允许的同源 API 客户端。
 * 固定指向 /api/v1，经 Vite dev/preview proxy 转发至 127.0.0.1:18080，
 * 代理层显式拦截并拒绝 /api/v1/staff/* 与 /staff/auth/*。
 */
export const apiClient: ApiClient = createLinketicClient({
  baseUrl: "/api/v1",
  getCsrfToken: () => csrfTokenMemory,
});

export { createIdempotencyKey, type ProblemDetails };
