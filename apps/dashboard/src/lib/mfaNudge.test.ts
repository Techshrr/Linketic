import test from "node:test";
import assert from "node:assert/strict";
import type * as MfaNudgeModule from "./mfaNudge";

const mod = (await import(
  new URL("./mfaNudge.ts", import.meta.url).href
)) as typeof MfaNudgeModule;
const {
  LEGACY_MFA_NUDGE_DISMISS_KEY,
  MFA_NUDGE_DISMISS_MS,
  MFA_NUDGE_DISMISS_PREFIX,
  buildMfaNudgeKey,
  dismissMfaNudge,
  isMfaNudgeDismissed,
  resetMfaNudgeMemoryFallback,
} = mod;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
  };
}

test("按账号隔离：账号 A 关闭提醒不会隐藏账号 B 的提醒", () => {
  resetMfaNudgeMemoryFallback();
  const storage = createMockStorage();
  const now = 1_700_000_000_000;

  assert.equal(buildMfaNudgeKey("usr_a"), `${MFA_NUDGE_DISMISS_PREFIX}usr_a`);
  dismissMfaNudge("usr_a", { storage, now });

  assert.equal(isMfaNudgeDismissed("usr_a", { storage, now: now + 1000 }), true);
  assert.equal(isMfaNudgeDismissed("usr_b", { storage, now: now + 1000 }), false);
  assert.equal(
    storage.getItem(`${MFA_NUDGE_DISMISS_PREFIX}usr_a`),
    String(now + MFA_NUDGE_DISMISS_MS),
  );
  assert.equal(storage.getItem(LEGACY_MFA_NUDGE_DISMISS_KEY), null);
});

test("彻底忽略旧版全局键 lk_mfa_nudge_dismissed_until", () => {
  resetMfaNudgeMemoryFallback();
  const storage = createMockStorage();
  const now = 1_700_000_000_000;
  storage.setItem(LEGACY_MFA_NUDGE_DISMISS_KEY, String(now + 365 * 86400 * 1000));

  assert.equal(isMfaNudgeDismissed("usr_a", { storage, now }), false);
  assert.equal(isMfaNudgeDismissed("usr_b", { storage, now }), false);
});

test("过期时间戳到期后自动恢复显示", () => {
  resetMfaNudgeMemoryFallback();
  const storage = createMockStorage();
  const now = 1_700_000_000_000;

  dismissMfaNudge("usr_a", { storage, now, ttlMs: 1000 });
  assert.equal(isMfaNudgeDismissed("usr_a", { storage, now: now + 999 }), true);
  assert.equal(isMfaNudgeDismissed("usr_a", { storage, now: now + 1000 }), false);
  assert.equal(isMfaNudgeDismissed("usr_a", { storage, now: now + 5000 }), false);
});

test("空 userId 不会读取旧键也不会写入存储", () => {
  resetMfaNudgeMemoryFallback();
  const storage = createMockStorage();
  const now = 1_700_000_000_000;
  storage.setItem(LEGACY_MFA_NUDGE_DISMISS_KEY, String(now + 999999));

  dismissMfaNudge("", { storage, now });
  dismissMfaNudge("   ", { storage, now });

  assert.equal(isMfaNudgeDismissed("", { storage, now }), false);
  assert.equal(isMfaNudgeDismissed("   ", { storage, now }), false);
  assert.equal(isMfaNudgeDismissed(null, { storage, now }), false);
  assert.equal(storage.map.size, 1);
});

test("localStorage 不可用或抛错时回退内存 Map 且仍按账号隔离与过期", () => {
  resetMfaNudgeMemoryFallback();
  const now = 1_700_000_000_000;

  // 1) storage 为 null
  dismissMfaNudge("usr_mem_a", { storage: null, now, ttlMs: 5000 });
  assert.equal(isMfaNudgeDismissed("usr_mem_a", { storage: null, now: now + 1000 }), true);
  assert.equal(isMfaNudgeDismissed("usr_mem_b", { storage: null, now: now + 1000 }), false);
  assert.equal(isMfaNudgeDismissed("usr_mem_a", { storage: null, now: now + 5000 }), false);

  // 2) getItem / setItem 均抛异常
  const throwingStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  dismissMfaNudge("usr_throw_a", { storage: throwingStorage, now, ttlMs: 5000 });
  assert.equal(
    isMfaNudgeDismissed("usr_throw_a", { storage: throwingStorage, now: now + 1000 }),
    true,
  );
  assert.equal(
    isMfaNudgeDismissed("usr_throw_b", { storage: throwingStorage, now: now + 1000 }),
    false,
  );

  // 3) getItem 返回 null 但 setItem 抛异常
  const quotaOnlyStorage = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  dismissMfaNudge("usr_quota_a", { storage: quotaOnlyStorage, now, ttlMs: 5000 });
  assert.equal(
    isMfaNudgeDismissed("usr_quota_a", { storage: quotaOnlyStorage, now: now + 1000 }),
    true,
  );
  assert.equal(
    isMfaNudgeDismissed("usr_quota_b", { storage: quotaOnlyStorage, now: now + 1000 }),
    false,
  );
});
