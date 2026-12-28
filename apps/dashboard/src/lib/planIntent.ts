export const PLAN_INTENT_STORAGE_KEY = "lk_plan_intent_token";
const LEGACY_PLAN_INTENT_KEY = "linketic-plan-intent-v1";
const PLAN_INTENT_RE = /^[A-Za-z0-9._-]{16,256}$/;

/** 校验短时套餐选择引用令牌格式（与后端及 OpenAPI 契约保持一致）。 */
export function isValidPlanIntentToken(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return PLAN_INTENT_RE.test(trimmed);
}

/** 清洗并校验 plan_intent 查询参数，合法则返回去空白字符串，否则返回 undefined。 */
export function sanitizePlanIntent(raw: unknown): string | undefined {
  if (!isValidPlanIntentToken(raw)) return undefined;
  return raw.trim();
}

function getSafeStorage(kind: "session" | "local"): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return kind === "session" ? window.sessionStorage : window.localStorage;
  } catch {
    return undefined;
  }
}

function safeGetItem(kind: "session" | "local", key: string): string | null {
  const storage = getSafeStorage(kind);
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(kind: "session" | "local", key: string, value: string): boolean {
  const storage = getSafeStorage(kind);
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveItem(kind: "session" | "local", key: string): void {
  const storage = getSafeStorage(kind);
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 忽略浏览器禁用存储时的异常
  }
}

/** 将有效 plan_intent token 尽力写入 sessionStorage（禁用存储时不抛错）。 */
export function savePlanIntentToken(token: string): boolean {
  if (!isValidPlanIntentToken(token)) return false;
  if (typeof window === "undefined") return false;
  return safeSetItem("session", PLAN_INTENT_STORAGE_KEY, token.trim());
}

/**
 * 读取当前有效的 plan_intent token：
 * 1. 显式传入的 searchParam 优先
 * 2. 其次当前 URL 查询参数 `?plan_intent=`
 * 3. 再次容错读取 sessionStorage / localStorage
 */
export function readPlanIntentToken(searchParam?: string | null): string | null {
  if (isValidPlanIntentToken(searchParam)) {
    return searchParam.trim();
  }
  if (typeof window === "undefined") return null;

  try {
    const urlToken = new URLSearchParams(window.location.search).get("plan_intent");
    if (isValidPlanIntentToken(urlToken)) {
      return urlToken.trim();
    }
  } catch {
    // 忽略异常查询串
  }

  const fromSession = safeGetItem("session", PLAN_INTENT_STORAGE_KEY);
  if (isValidPlanIntentToken(fromSession)) {
    return fromSession.trim();
  }

  const fromLocal = safeGetItem("local", PLAN_INTENT_STORAGE_KEY);
  if (isValidPlanIntentToken(fromLocal)) {
    return fromLocal.trim();
  }

  return null;
}

/** 清理本地缓存中的 plan_intent 引用（含旧版键名）。 */
export function clearPlanIntentToken(): void {
  if (typeof window === "undefined") return;
  safeRemoveItem("session", PLAN_INTENT_STORAGE_KEY);
  safeRemoveItem("local", PLAN_INTENT_STORAGE_KEY);
  safeRemoveItem("session", LEGACY_PLAN_INTENT_KEY);
  safeRemoveItem("local", LEGACY_PLAN_INTENT_KEY);
}

export interface PostAuthWorkspaceRef {
  slug: string;
  role: string;
}

/** 从工作空间列表中优先选择 owner 空间，用于套餐确认与账单跳转。 */
export function pickPreferredBillingWorkspace<T extends PostAuthWorkspaceRef>(
  workspaces: readonly T[],
): T | null {
  if (workspaces.length === 0) return null;
  return workspaces.find((ws) => ws.role === "owner") ?? workspaces[0] ?? null;
}

export type PostAuthDestination =
  | {
      kind: "external_replace";
      href: string;
    }
  | {
      kind: "route";
      to: "/w/$slug/billing";
      params: { slug: string };
      search: { plan_intent: string };
    }
  | {
      kind: "route";
      to: "/";
      search: { plan_intent?: string };
    }
  | {
      kind: "route";
      to: "/w/$slug/resources";
      params: { slug: string };
      search: { handoff?: string };
    };

export interface ResolvePostAuthDestinationInput<
  T extends PostAuthWorkspaceRef = PostAuthWorkspaceRef,
> {
  safeNext?: string | null;
  planIntent?: string | null;
  workspaces: readonly T[];
  handoffTicket?: string | null;
  /**
   * 常规默认跳转策略：
   * - "home"：已登录用户直接访问 /login 或 /register 时默认回 `/`
   * - "workspace"：刚完成登录/社交授权/邮箱验证时优先进入首个工作空间 `/w/$slug/resources`
   */
  defaultTarget?: "home" | "workspace";
}

/**
 * 统一解析认证后（含已登录自动跳转、账号密码/社交登录完成）的目标路由：
 * 1. 有安全 `safeNext` 时优先回跳 `safeNext`
 * 2. 否则若有有效 `planIntent`：
 *    - 有可用空间 → 跳优先工作空间（owner 优先）的 `/w/$slug/billing` 且 search 显式带 `plan_intent`
 *    - 无可用空间 → 跳 `/` 且 search 显式带 `plan_intent`（禁用存储时 URL 仍完整保留）
 * 3. 否则走常规默认跳转
 */
export function resolvePostAuthDestination<T extends PostAuthWorkspaceRef>({
  safeNext,
  planIntent,
  workspaces,
  handoffTicket,
  defaultTarget = "home",
}: ResolvePostAuthDestinationInput<T>): PostAuthDestination {
  const trimmedNext = typeof safeNext === "string" ? safeNext.trim() : "";
  if (trimmedNext && trimmedNext.startsWith("/") && !trimmedNext.startsWith("//")) {
    return {
      kind: "external_replace",
      href: trimmedNext,
    };
  }

  const validIntent = sanitizePlanIntent(planIntent);
  if (validIntent) {
    const billingWs = pickPreferredBillingWorkspace(workspaces);
    if (billingWs) {
      return {
        kind: "route",
        to: "/w/$slug/billing",
        params: { slug: billingWs.slug },
        search: { plan_intent: validIntent },
      };
    }
    return {
      kind: "route",
      to: "/",
      search: { plan_intent: validIntent },
    };
  }

  if (defaultTarget === "workspace") {
    const firstSlug = workspaces[0]?.slug;
    if (firstSlug) {
      const trimmedTicket = typeof handoffTicket === "string" ? handoffTicket.trim() : "";
      return {
        kind: "route",
        to: "/w/$slug/resources",
        params: { slug: firstSlug },
        search: trimmedTicket ? { handoff: trimmedTicket } : {},
      };
    }
  }

  return {
    kind: "route",
    to: "/",
    search: {},
  };
}
