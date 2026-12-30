export const MFA_NUDGE_DISMISS_PREFIX = "lk_mfa_nudge_dismissed_until:v2:";
export const LEGACY_MFA_NUDGE_DISMISS_KEY = "lk_mfa_nudge_dismissed_until";
export const MFA_NUDGE_DISMISS_MS = 7 * 86400 * 1000;

export type MfaNudgeStorage = Pick<Storage, "getItem" | "setItem">;

export interface MfaNudgeOptions {
  storage?: MfaNudgeStorage | null;
  now?: number;
  ttlMs?: number;
}

// 隐私模式或存储不可用时的会话内回退缓存（仍严格按 user.id 隔离）
const memoryDismissUntil = new Map<string, number>();

export function buildMfaNudgeKey(userId: string | null | undefined): string {
  const normalized = typeof userId === "string" ? userId.trim() : "";
  if (!normalized) return "";
  return `${MFA_NUDGE_DISMISS_PREFIX}${normalized}`;
}

function resolveStorage(options?: MfaNudgeOptions): MfaNudgeStorage | null {
  if (options && "storage" in options) {
    return options.storage ?? null;
  }
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * 判断指定账号当前是否处于“7 天内不再提醒”窗口内。
 * 严格忽略旧版全局键 `lk_mfa_nudge_dismissed_until`，确保多账号互不干扰。
 */
export function isMfaNudgeDismissed(
  userId: string | null | undefined,
  options?: MfaNudgeOptions,
): boolean {
  const key = buildMfaNudgeKey(userId);
  if (!key) return false;

  const now = options?.now ?? Date.now();
  const storage = resolveStorage(options);

  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw !== null && raw !== "") {
        const until = Number(raw);
        if (Number.isFinite(until) && until > now) {
          return true;
        }
        memoryDismissUntil.delete(key);
        return false;
      }
    } catch {
      // 存储读取异常时回退到内存 Map
    }
  }

  const fallbackUntil = memoryDismissUntil.get(key);
  if (fallbackUntil === undefined) return false;
  if (Number.isFinite(fallbackUntil) && fallbackUntil > now) {
    return true;
  }
  memoryDismissUntil.delete(key);
  return false;
}

/**
 * 为指定账号写入“不再提醒”截止时间；若 localStorage 抛错或不可用，则写入内存回退。
 */
export function dismissMfaNudge(
  userId: string | null | undefined,
  options?: MfaNudgeOptions,
): void {
  const key = buildMfaNudgeKey(userId);
  if (!key) return;

  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? MFA_NUDGE_DISMISS_MS;
  const until = now + ttlMs;
  const storage = resolveStorage(options);

  if (storage) {
    try {
      storage.setItem(key, String(until));
      memoryDismissUntil.delete(key);
      return;
    } catch {
      // 存储写入异常（如隐私模式/配额已满）时回退到内存 Map
    }
  }

  memoryDismissUntil.set(key, until);
}

/** 仅用于测试重置进程内回退状态 */
export function resetMfaNudgeMemoryFallback(): void {
  memoryDismissUntil.clear();
}
