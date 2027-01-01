import test from "node:test";
import assert from "node:assert/strict";
import type * as ThemeModule from "./theme";

const mod = (await import(new URL("./theme.ts", import.meta.url).href)) as typeof ThemeModule;

const {
  DEFAULT_SITE_APPEARANCE,
  applyDocumentTheme,
  deriveSharedCookieDomain,
  expireSharedCookie,
  isGoogleOneTapPageEnabled,
  isOneTapSuppressed,
  normalizeSiteAppearancePolicy,
  normalizeThemePreference,
  parseCookieValue,
  readOneTapSuppressReason,
  resolveThemeState,
  setOneTapSuppressCookie,
  writeSharedCookie,
} = mod;

test("deriveSharedCookieDomain 正确处理多段后缀、.localhost、本机与 IP", () => {
  assert.equal(deriveSharedCookieDomain("www.linketic.com"), ".linketic.com");
  assert.equal(deriveSharedCookieDomain("app.linketic.com"), ".linketic.com");
  assert.equal(deriveSharedCookieDomain("linketic.com"), ".linketic.com");
  assert.equal(deriveSharedCookieDomain("app.custom.example"), ".custom.example");
  assert.equal(deriveSharedCookieDomain("app.example.com.cn"), ".example.com.cn");
  assert.equal(deriveSharedCookieDomain("example.com.cn"), ".example.com.cn");
  assert.equal(deriveSharedCookieDomain("portal.univ.edu.cn"), ".univ.edu.cn");
  assert.equal(deriveSharedCookieDomain("lab.inst.ac.cn"), ".inst.ac.cn");
  assert.equal(deriveSharedCookieDomain("app.service.co.kr"), ".service.co.kr");
  assert.equal(deriveSharedCookieDomain("app.example.com.my"), ".example.com.my");
  assert.equal(deriveSharedCookieDomain("app.example.co.nz"), ".example.co.nz");
  assert.equal(deriveSharedCookieDomain("app.example.co.in"), ".example.co.in");
  assert.equal(deriveSharedCookieDomain("app.example.gov.br"), ".example.gov.br");
  assert.equal(deriveSharedCookieDomain("app.example.edu.br"), ".example.edu.br");
  assert.equal(deriveSharedCookieDomain("app.example.org.sg"), ".example.org.sg");
  assert.equal(deriveSharedCookieDomain("app.example.net.hk"), ".example.net.hk");
  assert.equal(deriveSharedCookieDomain("app.example.org.tw"), ".example.org.tw");
  assert.equal(deriveSharedCookieDomain("app.example.ac.jp"), ".example.ac.jp");
  assert.equal(deriveSharedCookieDomain("app.example.go.jp"), ".example.go.jp");
  assert.equal(deriveSharedCookieDomain("app.example.co.za"), ".example.co.za");
  assert.equal(deriveSharedCookieDomain("app.example.com.mx"), ".example.com.mx");
  assert.equal(deriveSharedCookieDomain("app.example.com.ar"), ".example.com.ar");
  assert.equal(deriveSharedCookieDomain("app.example.co.id"), ".example.co.id");
  assert.equal(deriveSharedCookieDomain("app.example.com.ph"), ".example.com.ph");
  assert.equal(deriveSharedCookieDomain("app.example.com.tr"), ".example.com.tr");
  assert.equal(deriveSharedCookieDomain("app.example.com.vn"), ".example.com.vn");
  assert.equal(deriveSharedCookieDomain("app.example.co.th"), ".example.co.th");
  assert.equal(deriveSharedCookieDomain("app.example.com.co"), ".example.com.co");
  assert.equal(deriveSharedCookieDomain("app.example.com.pe"), ".example.com.pe");
  assert.equal(deriveSharedCookieDomain("app.example.com.ua"), ".example.com.ua");
  assert.equal(deriveSharedCookieDomain("app.example.org.nz"), ".example.org.nz");
  assert.equal(deriveSharedCookieDomain("app.example.net.nz"), ".example.net.nz");
  assert.equal(deriveSharedCookieDomain("app.example.ac.nz"), ".example.ac.nz");
  assert.equal(deriveSharedCookieDomain("app.example.edu.au"), ".example.edu.au");
  assert.equal(deriveSharedCookieDomain("app.example.gov.au"), ".example.gov.au");
  assert.equal(deriveSharedCookieDomain("app.example.org.jp"), ".example.org.jp");
  assert.equal(deriveSharedCookieDomain("app.example.gov.jp"), ".example.gov.jp");
  assert.equal(deriveSharedCookieDomain("app.example.go.kr"), ".example.go.kr");
  assert.equal(deriveSharedCookieDomain("app.example.ne.kr"), ".example.ne.kr");
  assert.equal(deriveSharedCookieDomain("app.example.or.kr"), ".example.or.kr");
  assert.equal(deriveSharedCookieDomain("app.example.edu.hk"), ".example.edu.hk");
  assert.equal(deriveSharedCookieDomain("app.example.gov.hk"), ".example.gov.hk");
  assert.equal(deriveSharedCookieDomain("app.example.edu.tw"), ".example.edu.tw");
  assert.equal(deriveSharedCookieDomain("app.example.gov.tw"), ".example.gov.tw");
  assert.equal(deriveSharedCookieDomain("sub.example.sh.cn"), ".example.sh.cn");
  assert.equal(deriveSharedCookieDomain("sub.example.bj.cn"), ".example.bj.cn");
  assert.equal(deriveSharedCookieDomain("sub.example.gd.cn"), ".example.gd.cn");
  assert.equal(deriveSharedCookieDomain("app.example.me.uk"), ".example.me.uk");
  assert.equal(deriveSharedCookieDomain("app.example.co.il"), ".example.co.il");
  assert.equal(deriveSharedCookieDomain("app.example.eu.org"), ".example.eu.org");
  assert.equal(deriveSharedCookieDomain("tenant.github.io"), ".tenant.github.io");
  assert.equal(deriveSharedCookieDomain("preview.pages.dev"), ".preview.pages.dev");
  assert.equal(deriveSharedCookieDomain("demo.vercel.app"), ".demo.vercel.app");
  assert.equal(deriveSharedCookieDomain("site.netlify.app"), ".site.netlify.app");
  assert.equal(deriveSharedCookieDomain("co.za"), "");
  assert.equal(deriveSharedCookieDomain("com.mx"), "");
  assert.equal(deriveSharedCookieDomain("github.io"), "");
  assert.equal(deriveSharedCookieDomain("pages.dev"), "");
  assert.equal(deriveSharedCookieDomain("vercel.app"), "");
  assert.equal(deriveSharedCookieDomain("netlify.app"), "");
  assert.equal(deriveSharedCookieDomain("com.cn"), "");
  assert.equal(deriveSharedCookieDomain("edu.cn"), "");
  assert.equal(deriveSharedCookieDomain("localhost"), "");
  assert.equal(deriveSharedCookieDomain("app.localhost"), "");
  assert.equal(deriveSharedCookieDomain("127.0.0.1"), "");
  assert.equal(deriveSharedCookieDomain("::1"), "");
  assert.equal(deriveSharedCookieDomain("[::1]"), "");
  assert.equal(deriveSharedCookieDomain("intranet"), "");
  assert.equal(deriveSharedCookieDomain(""), "");
});

test("writeSharedCookie/expireSharedCookie 在 HTTPS 下附带 Secure，且 One Tap 拒绝废弃 dismiss", () => {
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevDoc = (globalThis as { document?: unknown }).document;
  const writes: string[] = [];
  (globalThis as { window?: unknown }).window = {
    location: { hostname: "app.example.edu.cn", protocol: "https:" },
  };
  (globalThis as { document?: unknown }).document = {
    get cookie() {
      return "";
    },
    set cookie(v: string) {
      writes.push(v);
    },
  };
  try {
    writeSharedCookie("lk_theme_pref", "dark", 3600);
    assert.equal(writes[0], "lk_theme_pref=dark; Path=/; Max-Age=3600; SameSite=Lax; Domain=.example.edu.cn; Secure");
    writes.length = 0;
    expireSharedCookie("lk_theme_pref");
    assert.equal(writes[0], "lk_theme_pref=; Path=/; Max-Age=0; SameSite=Lax; Secure");
    assert.equal(writes[1], "lk_theme_pref=; Path=/; Max-Age=0; SameSite=Lax; Secure; Domain=.example.edu.cn");

    writes.length = 0;
    setOneTapSuppressCookie("dismiss" as "logout");
    assert.equal(writes.length, 0);
    setOneTapSuppressCookie("handoff");
    assert.match(writes[0] ?? "", /^lk_onetap_suppress=handoff;.*; Domain=\.example\.edu\.cn; Secure$/);

    writes.length = 0;
    writeSharedCookie("lk_theme_pref", "light", 3600, { hostname: "app.localhost", protocol: "http:" });
    assert.equal(writes[0], "lk_theme_pref=light; Path=/; Max-Age=3600; SameSite=Lax");
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
    (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test("normalizeSiteAppearancePolicy 对未知值安全回落 system / true", () => {
  assert.deepEqual(normalizeSiteAppearancePolicy(null), DEFAULT_SITE_APPEARANCE);
  assert.deepEqual(normalizeSiteAppearancePolicy("bad"), DEFAULT_SITE_APPEARANCE);
  assert.deepEqual(
    normalizeSiteAppearancePolicy({ theme_default: "sepia", allow_user_theme_switch: "no" }),
    { theme_default: "system", allow_user_theme_switch: true },
  );
  assert.deepEqual(
    normalizeSiteAppearancePolicy({ theme_default: "dark", allow_user_theme_switch: false }),
    { theme_default: "dark", allow_user_theme_switch: false },
  );
  assert.equal(normalizeThemePreference("light"), "light");
  assert.equal(normalizeThemePreference("dark"), "dark");
  assert.equal(normalizeThemePreference("invalid"), "system");
});

test("resolveThemeState 站点解锁优先级严格符合契约且不混淆旧键", () => {
  // 新显式 Cookie > 新显式 localStorage > 旧 Cookie > 旧 localStorage > 站点默认 > 系统偏好
  assert.deepEqual(
    resolveThemeState({
      scope: "site",
      sitePolicy: { theme_default: "light", allow_user_theme_switch: true },
      explicitCookiePref: "dark",
      explicitStoragePref: "light",
      legacyCookieTheme: "light",
      legacyStorageTheme: "light",
      prefersDark: false,
    }),
    {
      effectiveTheme: "dark",
      source: "explicit_cookie",
      hasExplicitPreference: true,
      usesSystem: false,
      locked: false,
      policy: { theme_default: "light", allow_user_theme_switch: true },
    },
  );

  const fromStorage = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "light", allow_user_theme_switch: true },
    explicitStoragePref: "dark",
    legacyCookieTheme: "light",
    prefersDark: false,
  });
  assert.equal(fromStorage.effectiveTheme, "dark");
  assert.equal(fromStorage.source, "explicit_storage");
  assert.equal(fromStorage.hasExplicitPreference, true);

  // 无新显式键且旧 Cookie 与旧 localStorage 矛盾时，仅读取共享 lk_theme Cookie
  const legacyConflict = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "light", allow_user_theme_switch: true },
    legacyCookieTheme: "dark",
    legacyStorageTheme: "light",
    prefersDark: false,
  });
  assert.equal(legacyConflict.effectiveTheme, "dark");
  assert.equal(legacyConflict.source, "legacy_cookie");
  assert.equal(legacyConflict.hasExplicitPreference, true);

  const fromLegacyStorage = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "light", allow_user_theme_switch: true },
    legacyStorageTheme: "dark",
    prefersDark: false,
  });
  assert.equal(fromLegacyStorage.effectiveTheme, "dark");
  assert.equal(fromLegacyStorage.source, "legacy_storage");
  assert.equal(fromLegacyStorage.hasExplicitPreference, true);

  const fromPolicyDefault = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "dark", allow_user_theme_switch: true },
    prefersDark: false,
  });
  assert.equal(fromPolicyDefault.effectiveTheme, "dark");
  assert.equal(fromPolicyDefault.source, "policy_default");
  assert.equal(fromPolicyDefault.hasExplicitPreference, false);
  assert.equal(fromPolicyDefault.usesSystem, false);

  const fromSystem = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "system", allow_user_theme_switch: true },
    prefersDark: true,
  });
  assert.equal(fromSystem.effectiveTheme, "dark");
  assert.equal(fromSystem.source, "system");
  assert.equal(fromSystem.hasExplicitPreference, false);
  assert.equal(fromSystem.usesSystem, true);
});

test("resolveThemeState 站点锁定时仅按站点默认并保留已存偏好标志", () => {
  const lockedLight = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "light", allow_user_theme_switch: false },
    explicitCookiePref: "dark",
    explicitStoragePref: "dark",
    prefersDark: true,
  });
  assert.equal(lockedLight.effectiveTheme, "light");
  assert.equal(lockedLight.source, "policy_locked");
  assert.equal(lockedLight.locked, true);
  assert.equal(lockedLight.usesSystem, false);
  assert.equal(lockedLight.hasExplicitPreference, true);

  const lockedSystem = resolveThemeState({
    scope: "site",
    sitePolicy: { theme_default: "system", allow_user_theme_switch: false },
    explicitCookiePref: "light",
    prefersDark: true,
  });
  assert.equal(lockedSystem.effectiveTheme, "dark");
  assert.equal(lockedSystem.source, "policy_locked");
  assert.equal(lockedSystem.locked, true);
  assert.equal(lockedSystem.usesSystem, true);
});

test("resolveThemeState 运营后台独立于站点锁定与站点 Cookie", () => {
  const adminSys = resolveThemeState({
    scope: "admin",
    sitePolicy: { theme_default: "light", allow_user_theme_switch: false },
    explicitCookiePref: "light",
    prefersDark: true,
  });
  assert.equal(adminSys.effectiveTheme, "dark");
  assert.equal(adminSys.source, "system");
  assert.equal(adminSys.locked, false);
  assert.equal(adminSys.usesSystem, true);

  const adminPref = resolveThemeState({
    scope: "admin",
    sitePolicy: { theme_default: "dark", allow_user_theme_switch: false },
    adminStoragePref: "light",
    prefersDark: true,
  });
  assert.equal(adminPref.effectiveTheme, "light");
  assert.equal(adminPref.source, "admin_storage");
  assert.equal(adminPref.hasExplicitPreference, true);
  assert.equal(adminPref.usesSystem, false);
});

test("Cookie 解析、One Tap 抑制原因与分页面兼容校验", () => {
  assert.equal(parseCookieValue("a=1; lk_theme_pref=dark; b=2", "lk_theme_pref"), "dark");
  assert.equal(parseCookieValue("lk_theme=light", "lk_theme_pref"), null);

  assert.equal(readOneTapSuppressReason("lk_onetap_suppress=dismiss"), null);
  assert.equal(readOneTapSuppressReason("lk_onetap_suppress=logout"), "logout");
  assert.equal(readOneTapSuppressReason("lk_onetap_suppress=handoff"), "handoff");
  assert.equal(readOneTapSuppressReason("lk_onetap_suppress=bad%20value%20with%20pii@a.com"), null);
  assert.equal(isOneTapSuppressed("lk_onetap_suppress=dismiss"), false);
  assert.equal(isOneTapSuppressed("lk_onetap_suppress=logout"), true);
  assert.equal(isOneTapSuppressed("lk_onetap_suppress=handoff"), true);
  assert.equal(readOneTapSuppressReason("lk_onetap_suppress=unknown"), null);
  assert.equal(isOneTapSuppressed("foo=bar"), false);

  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: true, google_onetap_pages: ["login"] }, "home"), false);
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: true, google_onetap_pages: ["login"] }, "login"), true);
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: true, google_onetap_pages: [] }, "home"), false);
  // 总开关关闭时即使页面数组非空也必须拦截
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: false, google_onetap_pages: ["home", "login", "register"] }, "home"), false);
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: false, google_onetap_pages: ["login"] }, "login"), false);
  assert.equal(isGoogleOneTapPageEnabled({ google_onetap_pages: ["home"] }, "home"), false);
  // 旧数据缺 google_onetap_pages 且 enable_google_onetap === true 时视为仅含 home
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: true }, "home"), true);
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: true }, "login"), false);
  assert.equal(isGoogleOneTapPageEnabled({ enable_google_onetap: false }, "home"), false);
});

test("isOneTapSuppressed 清理残留 dismiss Cookie 且 applyDocumentTheme 携带 source", () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const cookiesWritten: string[] = [];
  const attrs = new Map<string, string>();
  const events: Array<{ type: string; detail?: unknown }> = [];
  let cookieJar = "lk_onetap_suppress=dismiss";

  try {
    (globalThis as Record<string, unknown>).window = {
      location: { hostname: "www.linketic.com", protocol: "https:" },
      dispatchEvent(ev: { type: string; detail?: unknown }) {
        events.push(ev);
        return true;
      },
    };
    (globalThis as Record<string, unknown>).document = {
      get cookie() {
        return cookieJar;
      },
      set cookie(val: string) {
        cookiesWritten.push(val);
        if (val.includes("Max-Age=0")) {
          cookieJar = "";
        }
      },
      documentElement: {
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        getAttribute(k: string) {
          return attrs.get(k) ?? null;
        },
      },
    };

    assert.equal(isOneTapSuppressed(), false);
    assert.ok(cookiesWritten.length > 0, "应主动过期残留 dismiss Cookie");
    assert.ok(cookiesWritten.some((c) => c.includes("lk_onetap_suppress=") && c.includes("Max-Age=0") && c.includes("; Secure")));
    assert.ok(cookiesWritten.some((c) => c.includes("Domain=.linketic.com")));

    applyDocumentTheme("dark", true, "system");
    applyDocumentTheme("light", true, "user");
    assert.equal(attrs.get("data-theme"), "light");
    assert.deepEqual(events.map((e) => e.detail), [
      { theme: "dark", source: "system" },
      { theme: "light", source: "user" },
    ]);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
  }
});
