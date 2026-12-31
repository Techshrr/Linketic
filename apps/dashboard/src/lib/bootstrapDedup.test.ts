import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type * as ApiModule from "./api";
import type * as MetaModule from "./meta";

// 兼容 Vite 无后缀相对 TS import 在 Node 24 直接单测时解析
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file:")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

// Node 24 undici Request 不接受相对 URL，且 openapi-fetch 会在模块初始化时读取 globalThis.fetch；
// 在 import ./api.ts 前安装可替换的 fetch 代理与相对路径 Request 适配（仅限单测环境）。
const OrigRequest = globalThis.Request;
const OrigFetch = globalThis.fetch;
let activeFetchImpl: typeof fetch = OrigFetch;

globalThis.Request = class TestRequest extends OrigRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    if (typeof input === "string" && input.startsWith("/")) {
      super(`http://127.0.0.1${input}`, init);
      return;
    }
    super(input, init);
  }
} as typeof Request;

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  activeFetchImpl(input, init)) as typeof fetch;

const apiMod = (await import(
  new URL("./api.ts", import.meta.url).href
)) as typeof ApiModule;
const metaMod = (await import(
  new URL("./meta.ts", import.meta.url).href
)) as typeof MetaModule;

const {
  ensureBootstrap,
  ensureCsrf,
  fetchLegalPolicies,
  getCsrfToken,
  resetCsrfCache,
  setCsrfToken,
} = apiMod;
const { fetchPublicMeta, resetPublicMetaCache } = metaMod;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("ensureBootstrap 与 ensureCsrf: 并发调用（即使 csrf 为空）合并为单次请求", async () => {
  resetCsrfCache();
  const gate = deferred<Response>();
  let calls = 0;
  const prevFetch = activeFetchImpl;
  activeFetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/bootstrap")) {
      calls += 1;
      return gate.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const p1 = ensureBootstrap(false);
    const p2 = ensureBootstrap(false);
    const p3 = ensureCsrf();
    await flushMicrotasks();
    assert.equal(calls, 1);

    gate.resolve(jsonResponse({ csrf: "csrf-1", authenticated: false }));
    const [r1, r2, t3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.csrf, "csrf-1");
    assert.equal(r2.csrf, "csrf-1");
    assert.equal(t3, "csrf-1");
    assert.equal(getCsrfToken(), "csrf-1");
    assert.equal(calls, 1);
  } finally {
    activeFetchImpl = prevFetch;
    resetCsrfCache();
  }
});

test("resetCsrfCache（登出/切号）后重新拉取，且旧并发响应不覆盖新 token", async () => {
  resetCsrfCache();
  const oldGate = deferred<Response>();
  const newGate = deferred<Response>();
  let calls = 0;
  const prevFetch = activeFetchImpl;
  activeFetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/bootstrap")) {
      calls += 1;
      return calls === 1 ? oldGate.promise : newGate.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const pOld = ensureBootstrap(false);
    await flushMicrotasks();
    assert.equal(calls, 1);

    resetCsrfCache();
    const pNew = ensureCsrf();
    await flushMicrotasks();
    assert.equal(calls, 2);

    newGate.resolve(jsonResponse({ csrf: "csrf-new", authenticated: true }));
    assert.equal(await pNew, "csrf-new");
    assert.equal(getCsrfToken(), "csrf-new");

    oldGate.resolve(jsonResponse({ csrf: "csrf-old", authenticated: false }));
    await pOld;
    assert.equal(getCsrfToken(), "csrf-new");
  } finally {
    activeFetchImpl = prevFetch;
    resetCsrfCache();
  }
});

test("bootstrap 失败后自动清理挂起 Promise 并支持下次重试成功", async () => {
  resetCsrfCache();
  let calls = 0;
  const prevFetch = activeFetchImpl;
  activeFetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ code: "service_unavailable", detail: "暂时不可用" }, 503);
    }
    return jsonResponse({ csrf: "csrf-retry", authenticated: false });
  }) as typeof fetch;

  try {
    await assert.rejects(() => ensureBootstrap(false));
    const token = await ensureCsrf();
    assert.equal(token, "csrf-retry");
    assert.equal(calls, 2);
  } finally {
    activeFetchImpl = prevFetch;
    resetCsrfCache();
  }
});

test("CSRF 失效（403 csrf_*）自动清理缓存并在下次 ensureCsrf 重新拉取", async () => {
  resetCsrfCache();
  setCsrfToken("csrf-stale");
  let bootstrapCalls = 0;
  const prevFetch = activeFetchImpl;
  activeFetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/legal")) {
      return jsonResponse({ code: "csrf_invalid", detail: "CSRF 校验失败" }, 403);
    }
    if (url.includes("/auth/bootstrap")) {
      bootstrapCalls += 1;
      return jsonResponse({ csrf: "csrf-refreshed", authenticated: false });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    await assert.rejects(() => fetchLegalPolicies());
    assert.equal(getCsrfToken(), null);
    const fresh = await ensureCsrf();
    assert.equal(fresh, "csrf-refreshed");
    assert.equal(bootstrapCalls, 1);
  } finally {
    activeFetchImpl = prevFetch;
    resetCsrfCache();
  }
});

test("fetchPublicMeta: 并发合并、失败后可重试、resetPublicMetaCache 后重拉", async () => {
  resetPublicMetaCache();
  let calls = 0;
  const gate = deferred<Response>();
  const prevFetch = activeFetchImpl;
  activeFetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ code: "err" }, 503);
    }
    if (calls === 2) {
      return gate.promise;
    }
    return jsonResponse({ brand_name: "Linketic V2", allow_registration: false });
  }) as typeof fetch;

  try {
    // 第 1 次失败，不应锁定缓存或 metaPromise
    const failed = await fetchPublicMeta();
    assert.deepEqual(failed, {});
    assert.equal(calls, 1);

    // 第 2 次并发调用必须合并为同一次请求
    const p1 = fetchPublicMeta();
    const p2 = fetchPublicMeta();
    assert.equal(calls, 2);
    gate.resolve(jsonResponse({ brand_name: "Linketic", allow_registration: true }));
    const [m1, m2] = await Promise.all([p1, p2]);
    assert.equal(m1.brand_name, "Linketic");
    assert.equal(m2.brand_name, "Linketic");
    assert.equal(calls, 2);

    // 重置后再次拉取
    resetPublicMetaCache();
    const m3 = await fetchPublicMeta();
    assert.equal(m3.brand_name, "Linketic V2");
    assert.equal(m3.allow_registration, false);
    assert.equal(calls, 3);
  } finally {
    activeFetchImpl = prevFetch;
    resetPublicMetaCache();
  }
});
