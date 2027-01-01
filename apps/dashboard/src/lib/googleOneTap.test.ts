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
    if (specifier === "@linketic/ui/theme") {
      return {
        url: new URL("../../../../packages/ui/src/utils/theme.ts", import.meta.url).href,
        shortCircuit: true,
      };
    }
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

  const bound = getReusableOneTapTransaction("cid-1", now + 1000);
  assert.ok(bound);
  assert.equal(markOneTapTransactionConsumed("tx-previous"), false);
  assert.equal(markOneTapTransactionConsumed("tx-1"), true);
  assert.equal(isOneTapTransactionReusable(bound, "cid-1", now + 1000), false);
  assert.equal(markOneTapTransactionConsumed("tx-1"), false);
  assert.equal(getReusableOneTapTransaction("cid-1", now + 1000), null);
});

test("shouldSuppressFromPromptMoment: 恒返回 false，杜绝关闭/跳过导致跨子域自锁", () => {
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
    false,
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
    false,
  );
});

test("lk_onetap_suppress Cookie: 仅认可 logout/handoff，检测到旧 dismiss 自动清理，公共后缀与 HTTPS Secure 一致", () => {
  assert.equal(resolveSharedCookieDomain("127.0.0.1"), "");
  assert.equal(resolveSharedCookieDomain("localhost"), "");
  assert.equal(resolveSharedCookieDomain("app.localhost"), "");
  assert.equal(resolveSharedCookieDomain("::1"), "");
  assert.equal(resolveSharedCookieDomain("[::1]"), "");
  assert.equal(resolveSharedCookieDomain("app.linketic.com"), ".linketic.com");
  assert.equal(resolveSharedCookieDomain("console.example.co.uk"), ".example.co.uk");
  assert.equal(resolveSharedCookieDomain("console.univ.edu.cn"), ".univ.edu.cn");
  assert.equal(resolveSharedCookieDomain("app.example.com.cn"), ".example.com.cn");
  assert.equal(resolveSharedCookieDomain("app.example.co.kr"), ".example.co.kr");
  assert.equal(resolveSharedCookieDomain("app.example.com.br"), ".example.com.br");

  let jar = "lk_onetap_suppress=dismiss; foo=bar";
  const writes: string[] = [];
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    get cookie() {
      return jar;
    },
    set cookie(val: string) {
      writes.push(val);
      if (val.includes("Max-Age=0")) {
        jar = "foo=bar";
      } else {
        jar = val;
      }
    },
  };
  try {
    assert.equal(readOneTapSuppressReason("lk_onetap_suppress=dismiss"), null);
    assert.equal(readOneTapSuppressReason(), null);
    assert.ok(writes.some((w) => w.startsWith("lk_onetap_suppress=; Path=/; Max-Age=0")));

    writes.length = 0;
    writeOneTapSuppressCookie("handoff", { hostname: "app.linketic.com" });
    assert.match(writes[0]!, /^lk_onetap_suppress=handoff; Path=\/; Max-Age=600; SameSite=Lax; Domain=\.linketic\.com$/);
    assert.equal(readOneTapSuppressReason(writes[0]), "handoff");

    writeOneTapSuppressCookie("logout", { hostname: "127.0.0.1" });
    assert.match(writes[1]!, /^lk_onetap_suppress=logout; Path=\/; Max-Age=600; SameSite=Lax$/);
    assert.equal(readOneTapSuppressReason(writes[1]), "logout");
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test("initializeGoogleIdOnce: 相同 nonce 复用，新 nonce 安全重初始化，透传 prompt_parent_id 且默认不点外关闭", () => {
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
      promptParentId: "lk-auth-onetap-anchor",
      callback: (r) => received.push(`first:${r.credential}`),
    });
    const sameReuse = initializeGoogleIdOnce({
      clientId: "cid-1",
      nonce: "n-1",
      promptParentId: "lk-auth-onetap-anchor",
      callback: (r) => received.push(`same:${r.credential}`),
    });
    assert.equal(first, true);
    assert.equal(sameReuse, false);
    assert.equal(initCalls, 1);
    assert.equal(capturedInitCfg!.auto_select, false);
    assert.equal(capturedInitCfg!.cancel_on_tap_outside, false);
    assert.equal(capturedInitCfg!.prompt_parent_id, "lk-auth-onetap-anchor");

    const nextNonce = initializeGoogleIdOnce({
      clientId: "cid-1",
      nonce: "n-2",
      promptParentId: "lk-auth-onetap-anchor",
      callback: (r) => received.push(`second:${r.credential}`),
    });
    assert.equal(nextNonce, true);
    assert.equal(initCalls, 2);
    assert.equal(capturedInitCfg!.nonce, "n-2");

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
