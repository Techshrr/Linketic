// Linketic 统一 API 客户端封装（仅同源 /api/v1 或受保护的独立员工入口）
// 浏览器端所有写操作必须携带预会话 CSRF，非 GET 请求建议携带 Idempotency-Key。
import createClient, { type Client, type Middleware } from "openapi-fetch";
import type { paths, components } from "./schema";

export type { paths, components };
export type ApiClient = Client<paths>;
export type ProblemDetails = components["schemas"]["Problem"];

export interface CreateLinketicClientOptions {
  baseUrl?: string;
  getCsrfToken?: () => string | null | undefined;
  defaultHeaders?: Record<string, string>;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function createLinketicClient(options: CreateLinketicClientOptions = {}): ApiClient {
  const client = createClient<paths>({
    baseUrl: options.baseUrl ?? "",
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...options.defaultHeaders,
    },
  });

  const middleware: Middleware = {
    async onRequest({ request }) {
      const method = request.method.toUpperCase();
      if (MUTATING_METHODS.has(method)) {
        const csrf = options.getCsrfToken?.();
        if (csrf && !request.headers.has("X-CSRF-Token")) {
          request.headers.set("X-CSRF-Token", csrf);
        }
      }
      return request;
    },
  };

  client.use(middleware);
  return client;
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lk-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
