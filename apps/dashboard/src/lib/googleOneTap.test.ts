import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type * as OneTapModule from "./googleOneTap";
import type * as GisModule from "./googleGis";
import type * as ThemeModule from "./themeBridge";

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

const oneTapMod = (await import(
  new URL("./googleOneTap.ts", import.meta.url).href
)) as typeof OneTapModule;
const gisMod = (await import(
  new URL("./googleGis.ts", import.meta.url).href
)) as typeof GisModule;
const themeMod = (await import(
  new URL("./themeBridge.ts", import.meta.url).href
)) as typeof ThemeModule;

const {
  ONE_TAP_TX_TTL_MS,
  canTriggerGoogleOneTap,
  getReusableOneTapTransaction,
  isOneTapTransactionReusable,
  markOneTapTransactionConsumed,
  readOneTapSuppressReason,
  resetOneTapStateForTest,
  resolveOneTapPages,
  saveOneTapTransaction,
  shouldSuppressFromPromptMoment,
  writeOneTapSuppressCookie,
} = oneTapMod;
const {
  initializeGoogleIdOnce,
  resetGoogleIdInitGuardForTest,
  setActiveGoogleCredentialHandler,
} = gisMod;
const {
  clearExplicitThemePref,
  normalizeSiteAppearance,
  readExplicitThemePref,
  resolveEffectiveTheme,
  resolveSharedCookieDomain,
} = themeMod;

const baseMeta = {
  auth_mode: "live",
  google_enabled: true,
  google_client_id: "12345.apps.googleusercontent.com",
  enable_google_onetap: true,
  google_onetap_pages: ["home", "login", "register"],
  allow_registration: true,
};

test("resolveOneTapPages: 缺字段且 enable_google_onetap=true 兼容视为仅 home", () => {
  assert.deepEqual(
    resolveOneTapPages({ enable_google_onetap: true }),
    ["home"],
  );
  assert.deepEqual(
    resolveOneTapPages({ enable_google_onetap: false, google_onetap_pages: ["login"] }),
    [],
  );
  assert.deepEqual(
    resolveOneTapPages({ enable_google_onetap: true, google_onetap_pages: ["login", "register", "unknown"] }),
    ["login", "register"],
  );
});

test("canTriggerGoogleOneTap: 覆盖全部触发门禁条件", () => {
  const okInput = {
    page: "login" as const,
    meta: baseMeta,
    loading: false,
    authenticated: false,
    inBlockingFlow: false,
    hasOneTapHash: false,
    pathname: "/login",
    userInteracted: false,
    submitting: false,
    suppressed: false,
  };
  assert.equal(canTriggerGoogleOneTap(okInput), true);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, auth_mode: "local_fixture" } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, google_enabled: false } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, google_client_id: "  " } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, enable_google_onetap: false } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, google_onetap_pages: undefined } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, meta: { ...baseMeta, google_onetap_pages: ["home"] } }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, loading: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, authenticated: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, inBlockingFlow: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, hasOneTapHash: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, pathname: "/forgot-password" }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, pathname: "/reset-password" }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, pathname: "/verify-email" }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, pathname: "/auth/github/callback" }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, userInteracted: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, submitting: true }), false);
  assert.equal(canTriggerGoogleOneTap({ ...okInput, suppressed: true }), false);

  // 注册页另需 allow_registration !== false
  assert.equal(canTriggerGoogleOneTap({ ...okInput, page: "register" }), true);
  assert.equal(
    canTriggerGoogleOneTap({
      ...okInput,
      page: "register",
      meta: { ...baseMeta, allow_registration: false },
    }),
    false,
  );
  // 登录页不受 allow_registration=false 限制
  assert.equal(
    canTriggerGoogleOneTap({
      ...okInput,
      page: "login",
      meta: { ...baseMeta, allow_registration: false },
    }),
    true,
  );
});

test("事务生命周期: 未消费且 <=4 分钟可复用，消费或过期后不可复用", () => {
  resetOneTapStateForTest();
  const now = 1_700_000_000_000;
  saveOneTapTransaction({
    transaction: "tx-1",
    nonce: "n-1",
    createdAt: now,
    consumed: false,
    clientId: "cid-1",
  });
  assert.ok(getReusableOneTapTransaction("cid-1", now + 60_000));
  assert.equal(getReusableOneTapTransaction("cid-2", now + 60_000), null);
  assert.equal(
    isOneTapTransactionReusable(
      { transaction: "tx-1", nonce: "n-1", createdAt: now, consumed: false, clientId: "cid-1" },
      "cid-1",
      now + ONE_TAP_TX_TTL_MS + 1,
    ),
    false,
  );

  markOneTapTransactionConsumed("tx-1");
  assert.equal(getReusableOneTapTransaction("cid-1", now + 1000), null);
});

test("shouldSuppressFromPromptMoment: 排除 credential_returned 与 auto_cancel", () => {
  assert.equal(
    shouldSuppressFromPromptMoment({
      isDismissedMoment: () => true,
      getDismissedReason: () => "credential_returned",
    }),
    false,
  );
  assert.equal(
    shouldSuppressFromPromptMoment({
      isDismissedMoment: () => true,
      getDismissedReason: () => "cancel_called",
    }),
    true,
  );
  assert.equal(
    shouldSuppressFromPromptMoment({
      isSkippedMoment: () => true,
      getSkippedReason: () => "auto_cancel",
    }),
    false,
  );
  assert.equal(
    shouldSuppressFromPromptMoment({
      isSkippedMoment: () => true,
      getSkippedReason: () => "user_cancel",
    }),
    true,
  );
});

test("lk_onetap_suppress Cookie: 域规则、Max-Age=600 与零 PII 仅原因", () => {
  assert.equal(resolveSharedCookieDomain("127.0.0.1"), "");
  assert.equal(resolveSharedCookieDomain("localhost"), "");
  assert.equal(resolveSharedCookieDomain("::1"), "");
  assert.equal(resolveSharedCookieDomain("app.linketic.com"), ".linketic.com");
  assert.equal(resolveSharedCookieDomain("console.example.co.uk"), ".example.co.uk");

  const written: string[] = [];
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    get cookie() {
      return written.join("; ");
    },
    set cookie(val: string) {
      written.push(val);
    },
  };
  try {
    writeOneTapSuppressCookie("dismiss", { hostname: "app.linketic.com" });
    assert.equal(written.length, 1);
    assert.match(written[0]!, /^lk_onetap_suppress=dismiss; Path=\/; Max-Age=600; SameSite=Lax; Domain=\.linketic\.com$/);
    assert.equal(readOneTapSuppressReason(written[0]), "dismiss");

    writeOneTapSuppressCookie("logout", { hostname: "127.0.0.1" });
    assert.match(written[1]!, /^lk_onetap_suppress=logout; Path=\/; Max-Age=600; SameSite=Lax$/);
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test("initializeGoogleIdOnce: 单文档仅 initialize 一次，强制 auto_select=false 并路由最新回调", () => {
  resetGoogleIdInitGuardForTest();
  let initCalls = 0;
  let capturedInitCfg: GisModule.GoogleGisInitConfig | null = null;
  const received: string[] = [];

  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    google: {
      accounts: {
        id: {
          initialize(cfg: GisModule.GoogleGisInitConfig) {
            initCalls += 1;
            capturedInitCfg = cfg;
          },
          renderButton() {},
          prompt() {},
        },
      },
    },
  };
  try {
    const first = initializeGoogleIdOnce({
      clientId: "cid-1",
      nonce: "n-1",
      callback: (r) => received.push(`first:${r.credential}`),
    });
    const second = initializeGoogleIdOnce({
      clientId: "cid-1",
      nonce: "n-2",
      callback: (r) => received.push(`second:${r.credential}`),
    });
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(initCalls, 1);
    assert.equal(capturedInitCfg!.auto_select, false);

    capturedInitCfg!.callback({ credential: "tok-a" });
    assert.deepEqual(received, ["second:tok-a"]);

    setActiveGoogleCredentialHandler(null);
    capturedInitCfg!.callback({ credential: "tok-b" });
    assert.deepEqual(received, ["second:tok-a"]);
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
    resetGoogleIdInitGuardForTest();
  }
});

test("themeBridge: 策略解析、优先级与锁定时不删除已存偏好", () => {
  assert.deepEqual(normalizeSiteAppearance(null), {
    theme_default: "system",
    allow_user_theme_switch: true,
  });
  assert.deepEqual(
    normalizeSiteAppearance({ theme_default: "dark", allow_user_theme_switch: false }),
    { theme_default: "dark", allow_user_theme_switch: false },
  );
  assert.equal(
    resolveEffectiveTheme({ theme_default: "light", allow_user_theme_switch: false }, "dark", true),
    "light",
  );
  assert.equal(
    resolveEffectiveTheme({ theme_default: "system", allow_user_theme_switch: false }, "light", true),
    "dark",
  );
  assert.equal(
    resolveEffectiveTheme({ theme_default: "light", allow_user_theme_switch: true }, "dark", false),
    "dark",
  );

  const store = new Map<string, string>([["linketic-theme-pref", "dark"]]);
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { cookie: "lk_theme=light" };
  (globalThis as { window?: unknown }).window = {
    location: { hostname: "127.0.0.1" },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  };
  try {
    // 新 localStorage 优先于旧 Cookie lk_theme
    assert.equal(readExplicitThemePref(), "dark");
    // 显式清除仅在用户点击「恢复站点默认」时触发
    clearExplicitThemePref();
    assert.equal(store.has("linketic-theme-pref"), false);
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});
