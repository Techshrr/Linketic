/**
 * 控制台 Google One Tap 门禁、事务生命周期与抑制 Cookie 工具。
 * - 零 PII：Cookie lk_onetap_suppress 仅存原因（dismiss / logout / handoff），Max-Age=600。
 * - 单文档仅 initialize 一次，auto_select: false；不复用已消费或超过 4 分钟的事务。
 * - 严格门禁：仅在 auth_mode === "live" 且 google_onetap_pages 包含当前页时触发。
 *   兼容缺字段且 enable_google_onetap === true 视为仅 ["home"]（故控制台不触发）。
 */
import type { GooglePromptMomentNotification } from "./googleGis";
import { resolveSharedCookieDomain } from "./themeBridge";

export type OneTapPage = "home" | "login" | "register";
export type OneTapSuppressReason = "dismiss" | "logout" | "handoff";

export const ONE_TAP_SUPPRESS_COOKIE = "lk_onetap_suppress";
export const ONE_TAP_SUPPRESS_MAX_AGE_SECONDS = 600;
export const ONE_TAP_TX_TTL_MS = 4 * 60 * 1000;

export interface OneTapMetaLike {
  auth_mode?: string;
  google_enabled?: boolean;
  google_client_id?: string;
  enable_google_onetap?: boolean;
  google_onetap_pages?: ReadonlyArray<string> | null;
  allow_registration?: boolean;
}

export interface OneTapEligibilityInput {
  page: "login" | "register";
  meta: OneTapMetaLike | null | undefined;
  loading: boolean;
  authenticated: boolean;
  inBlockingFlow: boolean;
  hasOneTapHash?: boolean;
  pathname?: string;
  userInteracted: boolean;
  submitting: boolean;
  suppressed?: boolean;
}

export interface OneTapTransaction {
  transaction: string;
  nonce?: string;
  createdAt: number;
  consumed: boolean;
  clientId: string;
}

const BLOCKED_PATH_PREFIXES = [
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/auth/github/callback",
];

let cachedTx: OneTapTransaction | null = null;
let sessionGeneration = 0;

/** 规范化允许触发 One Tap 的页面列表；缺字段且开启总开关时兼容视为仅 ["home"] */
export function resolveOneTapPages(meta: OneTapMetaLike | null | undefined): OneTapPage[] {
  if (!meta || meta.enable_google_onetap !== true) return [];
  if (!Array.isArray(meta.google_onetap_pages)) {
    return ["home"];
  }
  const out: OneTapPage[] = [];
  for (const item of meta.google_onetap_pages) {
    if (item === "home" || item === "login" || item === "register") {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

/** 读取是否存在 One Tap 抑制 Cookie */
export function readOneTapSuppressReason(cookieString?: string): OneTapSuppressReason | null {
  const source =
    typeof cookieString === "string"
      ? cookieString
      : typeof document !== "undefined"
        ? document.cookie
        : "";
  if (!source) return null;
  const match = source.match(
    new RegExp(`(?:^|;\\s*)${ONE_TAP_SUPPRESS_COOKIE}=(dismiss|logout|handoff)(?:;|$)`),
  );
  if (!match?.[1]) return null;
  return match[1] as OneTapSuppressReason;
}

/** 写入 10 分钟同站共享抑制 Cookie（零 PII，仅非 localhost/IP 写 Domain=.xxx） */
export function writeOneTapSuppressCookie(
  reason: OneTapSuppressReason,
  options?: { hostname?: string },
): void {
  if (typeof document === "undefined") return;
  const host =
    options?.hostname ?? (typeof window !== "undefined" ? window.location.hostname : "");
  const domain = resolveSharedCookieDomain(host);
  const domainAttr = domain ? `; Domain=${domain}` : "";
  document.cookie = `${ONE_TAP_SUPPRESS_COOKIE}=${reason}; Path=/; Max-Age=${ONE_TAP_SUPPRESS_MAX_AGE_SECONDS}; SameSite=Lax${domainAttr}`;
}

/** 严格评估当前页面是否满足 Google One Tap 触发门禁 */
export function canTriggerGoogleOneTap(input: OneTapEligibilityInput): boolean {
  const { meta } = input;
  if (!meta) return false;
  if (meta.auth_mode !== "live") return false;
  if (meta.google_enabled !== true) return false;
  if (typeof meta.google_client_id !== "string" || !meta.google_client_id.trim()) return false;
  if (meta.enable_google_onetap !== true) return false;

  const allowedPages = resolveOneTapPages(meta);
  if (!allowedPages.includes(input.page)) return false;

  if (input.page === "register" && meta.allow_registration === false) return false;
  if (input.loading || input.authenticated) return false;
  if (input.inBlockingFlow) return false;
  if (input.hasOneTapHash) return false;

  if (input.pathname) {
    for (const prefix of BLOCKED_PATH_PREFIXES) {
      if (input.pathname === prefix || input.pathname.startsWith(`${prefix}/`)) {
        return false;
      }
    }
  }

  if (input.userInteracted || input.submitting) return false;

  const isSuppressed =
    typeof input.suppressed === "boolean"
      ? input.suppressed
      : readOneTapSuppressReason() !== null;
  if (isSuppressed) return false;

  return true;
}

/** 判断缓存的 One Tap 事务是否可复用（未消费、未过期且 clientId 一致） */
export function isOneTapTransactionReusable(
  tx: OneTapTransaction | null | undefined,
  clientId: string,
  now = Date.now(),
): tx is OneTapTransaction {
  if (!tx) return false;
  if (tx.consumed) return false;
  if (tx.clientId !== clientId) return false;
  if (!tx.transaction.trim()) return false;
  const age = now - tx.createdAt;
  if (!Number.isFinite(age) || age < 0 || age > ONE_TAP_TX_TTL_MS) return false;
  return true;
}

export function getReusableOneTapTransaction(
  clientId: string,
  now = Date.now(),
): OneTapTransaction | null {
  return isOneTapTransactionReusable(cachedTx, clientId, now) ? cachedTx : null;
}

export function saveOneTapTransaction(tx: OneTapTransaction): void {
  cachedTx = tx;
}

export function markOneTapTransactionConsumed(transactionId: string): void {
  if (cachedTx && cachedTx.transaction === transactionId) {
    cachedTx = { ...cachedTx, consumed: true };
  }
}

export function nextOneTapSessionGeneration(): number {
  sessionGeneration += 1;
  return sessionGeneration;
}

export function isOneTapSessionActive(generation: number): boolean {
  return generation === sessionGeneration;
}

/**
 * 判断 GIS prompt 通知回调是否属于“用户主动关闭或跳过”，
 * 排除 credential_returned 与 auto_cancel，避免成功或卸载误写抑制 Cookie。
 */
export function shouldSuppressFromPromptMoment(
  notification: GooglePromptMomentNotification | null | undefined,
): boolean {
  if (!notification) return false;
  if (notification.isDismissedMoment?.()) {
    const reason = notification.getDismissedReason?.() ?? "";
    if (reason === "credential_returned") return false;
    return true;
  }
  if (notification.isSkippedMoment?.()) {
    const reason = notification.getSkippedReason?.() ?? "";
    if (reason === "auto_cancel" || reason === "issuing_failed") return false;
    return true;
  }
  return false;
}

/** 仅用于单元测试重置模块级状态 */
export function resetOneTapStateForTest(): void {
  cachedTx = null;
  sessionGeneration = 0;
}
