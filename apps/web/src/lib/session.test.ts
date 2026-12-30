import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type * as SessionModule from "./session";

// Node 直接运行 TypeScript 时解析无后缀同级导入与 react 占位导出，无需新增 npm 依赖
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./meta" && context.parentURL?.endsWith("/session.ts")) {
      return nextResolve("./meta.ts", context);
    }
    if (specifier === "react") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const useEffect=()=>{};export const useState=(v)=>[typeof v==='function'?v():v,()=>{}];",
      };
    }
    return nextResolve(specifier, context);
  },
});

class FakeEventTarget {
  private map = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    let set = this.map.get(type);
    if (!set) {
      set = new Set();
      this.map.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.map.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    const list = this.map.get(event.type);
    if (!list) return true;
    for (const listener of Array.from(list)) {
      listener(event);
    }
    return true;
  }

  listenerCount(type: string): number {
    return this.map.get(type)?.size ?? 0;
  }
}

function createFakeLocalStorage() {
  const data = new Map<string, string>();
  return {
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
    removeItem(key: string) {
      data.delete(key);
    },
    clear() {
      data.clear();
    },
    snapshot() {
      return Object.fromEntries(data.entries());
    },
  };
}

class FakeCustomEvent<T = unknown> extends Event {
  detail: T;
  constructor(type: string, init?: { detail?: T }) {
    super(type);
    this.detail = init?.detail as T;
  }
}

class FakeStorageEvent extends Event {
  key: string | null;
  newValue: string | null;
  constructor(type: string, init?: { key?: string | null; newValue?: string | null }) {
    super(type);
    this.key = init?.key ?? null;
    this.newValue = init?.newValue ?? null;
  }
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setupBrowserEnv(hostname = "www.linketic.test") {
  const winTarget = new FakeEventTarget();
  const docTarget = new FakeEventTarget();
  const storage = createFakeLocalStorage();

  const fakeWindow = Object.assign(winTarget, {
    location: { hostname, protocol: "https:" },
    localStorage: storage,
    setTimeout,
    clearTimeout,
  });

  const fakeDocument = Object.assign(docTarget, {
    visibilityState: "visible",
  });

  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });
  Object.defineProperty(globalThis, "CustomEvent", { value: FakeCustomEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, "StorageEvent", { value: FakeStorageEvent, configurable: true, writable: true });

  return { win: fakeWindow, doc: fakeDocument, storage };
}

const sessionMod = (await import(new URL("./session.ts", import.meta.url).href)) as typeof SessionModule;
const {
  AUTH_SESSION_PING_STORAGE_KEY,
  AUTH_SESSION_UPDATED_EVENT,
  SESSION_COALESCE_MS,
  fetchAuthSession,
  getAuthSessionSnapshot,
  getDashboardHref,
  invalidateAuthSessionCache,
  notifyAuthSessionChanged,
  subscribeAuthSession,
} = sessionMod;

test("常规缓存与 in-flight 去重，force 强制穿透缓存", async () => {
  setupBrowserEnv();
  const origin = "https://app-cache.linketic.test";
  invalidateAuthSessionCache(origin);

  let calls = 0;
  let currentPayload: unknown = {
    authenticated: true,
    user: { id: "u-alpha", display_name: "Alpha" },
    default_workspace_slug: "alpha",
  };
  let seenCacheMode: RequestCache | undefined;

  globalThis.fetch = async (_url, init) => {
    calls += 1;
    seenCacheMode = init?.cache;
    await sleep(15);
    return createJsonResponse(currentPayload);
  };

  // 并发常规请求只发起 1 次
  const [r1, r2] = await Promise.all([fetchAuthSession(origin), fetchAuthSession(origin)]);
  assert.equal(calls, 1);
  assert.equal(seenCacheMode, "no-store");
  assert.equal(r1.authenticated, true);
  assert.equal(r2.default_workspace_slug, "alpha");

  // 命中缓存不再请求
  currentPayload = { authenticated: false };
  const r3 = await fetchAuthSession(origin);
  assert.equal(calls, 1);
  assert.equal(r3.authenticated, true);

  // force: true 必须穿透缓存并刷新为新状态
  const r4 = await fetchAuthSession(origin, { force: true });
  assert.equal(calls, 2);
  assert.equal(r4.authenticated, false);
  assert.equal(getAuthSessionSnapshot(origin).status, "ok");
  assert.equal(getDashboardHref(origin, "alpha"), `${origin}/w/alpha`);
});

test("单调 reqSeq 守卫：迟到的旧请求响应绝不覆盖新状态", async () => {
  setupBrowserEnv();
  const origin = "https://app-seq.linketic.test";
  invalidateAuthSessionCache(origin);

  const resolvers: Array<(res: Response) => void> = [];
  globalThis.fetch = () =>
    new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });

  const updates: Array<{ authenticated: boolean; slug?: string }> = [];
  const unsubscribe = subscribeAuthSession(origin, (snap) => {
    updates.push({
      authenticated: snap.session.authenticated,
      slug: snap.session.default_workspace_slug,
    });
  });

  // 发起第 1 次慢请求（alpha）
  const pOld = fetchAuthSession(origin, { force: true });
  // 第 2 次快速请求（beta）随后发出并先返回
  const pNew = fetchAuthSession(origin, { force: true });
  assert.equal(resolvers.length, 3); // 初始订阅 1 + pOld 1 + pNew 1

  // 先让最早的订阅请求返回 guest（必须被 seq 丢弃）
  resolvers[0]!(createJsonResponse({ authenticated: false }));
  // 让最新请求返回 beta
  resolvers[2]!(
    createJsonResponse({
      authenticated: true,
      user: { id: "u-beta", display_name: "Beta" },
      default_workspace_slug: "beta",
    }),
  );
  const newRes = await pNew;
  assert.equal(newRes.default_workspace_slug, "beta");

  // 此时 pOld 迟到返回 alpha，必须被 reqSeq 丢弃
  resolvers[1]!(
    createJsonResponse({
      authenticated: true,
      user: { id: "u-alpha", display_name: "Alpha" },
      default_workspace_slug: "alpha",
    }),
  );
  await pOld;

  const snap = getAuthSessionSnapshot(origin);
  assert.equal(snap.session.authenticated, true);
  assert.equal(snap.session.default_workspace_slug, "beta");
  assert.equal(updates.at(-1)?.slug, "beta");
  assert.ok(!updates.some((item) => item.slug === "alpha"), "迟到响应 alpha 不得写入监听器");

  unsubscribe();
});

test("5xx、网络异常与非 JSON 响应绝不永久固化为访客，也不会维持旧账号入口", async () => {
  setupBrowserEnv();
  const origin = "https://app-err.linketic.test";
  invalidateAuthSessionCache(origin);

  let mode: "alpha" | "503" | "network" | "html" | "401" | "beta" = "alpha";
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (mode === "alpha") {
      return createJsonResponse({
        authenticated: true,
        user: { id: "u-alpha", display_name: "Alpha" },
        default_workspace_slug: "alpha",
      });
    }
    if (mode === "503") {
      return createJsonResponse({ detail: "upstream unavailable" }, 503);
    }
    if (mode === "network") {
      throw new TypeError("Failed to fetch");
    }
    if (mode === "html") {
      return new Response("<html>502</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (mode === "401") {
      return createJsonResponse({ detail: "unauthorized" }, 401);
    }
    return createJsonResponse({
      authenticated: true,
      user: { id: "u-beta", display_name: "Beta" },
      default_workspace_slug: "beta",
    });
  };

  // 先建立 alpha 已登录态
  const s1 = await fetchAuthSession(origin);
  assert.equal(s1.authenticated, true);
  assert.equal(calls, 1);

  // 遇到 503 时：清除旧账号入口，但标记 status=error 且不写入缓存
  mode = "503";
  const s2 = await fetchAuthSession(origin, { force: true });
  assert.equal(s2.authenticated, false);
  assert.equal(getAuthSessionSnapshot(origin).status, "error");
  assert.equal(calls, 2);

  // 下一次常规调用（force=false）也必须重试，证明 503 未固化为访客缓存
  mode = "network";
  const s3 = await fetchAuthSession(origin);
  assert.equal(s3.authenticated, false);
  assert.equal(getAuthSessionSnapshot(origin).status, "error");
  assert.equal(calls, 3);

  mode = "html";
  const s4 = await fetchAuthSession(origin);
  assert.equal(s4.authenticated, false);
  assert.equal(getAuthSessionSnapshot(origin).status, "error");
  assert.equal(calls, 4);

  // 恢复后自动拿到 beta 并缓存
  mode = "beta";
  const s5 = await fetchAuthSession(origin);
  assert.equal(s5.authenticated, true);
  assert.equal(s5.default_workspace_slug, "beta");
  assert.equal(getAuthSessionSnapshot(origin).status, "ok");
  assert.equal(calls, 5);

  // 401 属于权威未认证响应，应缓存为访客 ok
  mode = "401";
  const s6 = await fetchAuthSession(origin, { force: true });
  assert.equal(s6.authenticated, false);
  assert.equal(getAuthSessionSnapshot(origin).status, "ok");
  assert.equal(calls, 6);
  await fetchAuthSession(origin);
  assert.equal(calls, 6);
});

test("生命周期事件与跨标签页通知在 250ms 内合并为单次强制请求并正确卸载监听", async () => {
  const { win, doc, storage } = setupBrowserEnv();
  const origin = "https://app-sync.linketic.test";
  invalidateAuthSessionCache(origin);

  let serverState: unknown = {
    authenticated: true,
    user: { id: "u-alpha", display_name: "Alpha" },
    default_workspace_slug: "alpha",
  };
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return createJsonResponse(serverState);
  };

  const seen: boolean[] = [];
  const unsubscribe = subscribeAuthSession(origin, (snap) => {
    if (snap.loaded) seen.push(snap.session.authenticated);
  });
  await sleep(30);
  assert.equal(calls, 1);
  assert.deepEqual(seen, [true]);

  // 模拟另一标签页退出后，连续触发 pageshow(persisted)、focus、visibilitychange 与 lk-auth-session-updated
  serverState = { authenticated: false };
  const pageShowEvent = new Event("pageshow");
  Object.defineProperty(pageShowEvent, "persisted", { value: true });
  win.dispatchEvent(pageShowEvent);
  win.dispatchEvent(new Event("focus"));
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new CustomEvent(AUTH_SESSION_UPDATED_EVENT));

  await sleep(SESSION_COALESCE_MS + 100);
  assert.equal(calls, 2, "近邻生命周期事件应合并为 1 次强制刷新");
  assert.equal(getAuthSessionSnapshot(origin).session.authenticated, false);
  assert.equal(seen.at(-1), false);

  // 模拟跨标签页 storage 脉冲切到 beta
  serverState = {
    authenticated: true,
    user: { id: "u-beta", display_name: "Beta" },
    default_workspace_slug: "beta",
  };
  win.dispatchEvent(
    new StorageEvent("storage", {
      key: AUTH_SESSION_PING_STORAGE_KEY,
      newValue: JSON.stringify({ appOrigin: origin, ts: Date.now() }),
    }),
  );
  await sleep(SESSION_COALESCE_MS + 100);
  assert.equal(calls, 3);
  assert.equal(getAuthSessionSnapshot(origin).session.default_workspace_slug, "beta");

  // notifyAuthSessionChanged 只写入无凭证脉冲，且 skipRefetch 时不重复请求
  notifyAuthSessionChanged({ appOrigin: origin, skipRefetch: true });
  const pingRaw = storage.getItem(AUTH_SESSION_PING_STORAGE_KEY);
  assert.ok(pingRaw);
  const parsed = JSON.parse(pingRaw!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ["appOrigin", "seq", "ts"]);
  await sleep(SESSION_COALESCE_MS + 60);
  assert.equal(calls, 3, "skipRefetch 本页不得重复发起请求");

  // 卸载后所有监听器必须清空
  unsubscribe();
  assert.equal(win.listenerCount("focus"), 0);
  assert.equal(win.listenerCount("pageshow"), 0);
  assert.equal(win.listenerCount("storage"), 0);
  assert.equal(win.listenerCount(AUTH_SESSION_UPDATED_EVENT), 0);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
});

test("非本地域名严禁探测本地回环 appOrigin", async () => {
  setupBrowserEnv("www.linketic.com");
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return createJsonResponse({ authenticated: true });
  };

  const res = await fetchAuthSession("http://127.0.0.1:5173", { force: true });
  assert.equal(res.authenticated, false);
  assert.equal(calls, 0);
});
