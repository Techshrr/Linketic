/**
 * 高级路由配置、权重校验、透传白名单与地域顺序调整纯函数（零框架/网络依赖，便于 Node 直接单测）。
 */

export interface RoutingGeoRule {
  countries: string[];
  regions?: string[];
  url: string;
}

export interface RoutingVariantRule {
  key: string;
  weight: number;
  url: string;
}

export interface RoutingDevicesRule {
  ios?: string;
  android?: string;
  desktop?: string;
}

export interface RoutingAbRule {
  enabled: boolean;
  variants?: RoutingVariantRule[];
  sticky_cookie?: boolean;
}

export interface SmartRoutingFormState {
  smartEnabled: boolean;
  iosUrl: string;
  androidUrl: string;
  desktopUrl: string;
  geoRules: Array<{
    countriesText: string;
    regionsText: string;
    url: string;
  }>;
  abEnabled: boolean;
  abStickyCookie: boolean;
  abVariants: Array<{
    key: string;
    weight: string;
    url: string;
  }>;
  passthroughKeysText: string;
  attributionWindowDays: string;
}

export const SENSITIVE_QUERY_EXACT = new Set([
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "password",
  "passwd",
  "pwd",
  "secret",
  "session",
  "sessionid",
  "sess",
  "sid",
  "cookie",
  "cookies",
  "key",
  "apikey",
  "accesskey",
  "secretkey",
  "privatekey",
  "code",
  "auth",
  "authorization",
  "bearer",
  "jwt",
  "csrf",
  "xsrf",
  "sig",
  "signature",
  "hmac",
  "nonce",
  "state",
  "credential",
  "credentials",
  "email",
  "phone",
  "mobile",
  "otp",
  "totp",
  "pin",
  "ssn",
]);

const SENSITIVE_QUERY_SUBSTRINGS = [
  "token",
  "password",
  "passwd",
  "secret",
  "session",
  "cookie",
  "apikey",
  "accesskey",
  "privatekey",
  "signature",
  "authorization",
  "credential",
  "bearer",
  "csrf",
  "xsrf",
];

const SAFE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

export function isSensitiveQueryKey(raw: string): boolean {
  const k = raw.trim().toLowerCase();
  if (!k) return true;
  const compact = k.replace(/[_-]/g, "");
  if (SENSITIVE_QUERY_EXACT.has(k) || SENSITIVE_QUERY_EXACT.has(compact)) return true;
  for (const part of k.split(/[_-]+/)) {
    if (SENSITIVE_QUERY_EXACT.has(part)) return true;
  }
  return SENSITIVE_QUERY_SUBSTRINGS.some((sub) => compact.includes(sub));
}

export function parsePassthroughKeys(text: string): {
  keys: string[];
  error: string | null;
} {
  const rawList = text
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawList.length === 0) return { keys: [], error: null };
  if (rawList.length > 20) {
    return { keys: [], error: "白名单键数量不能超过 20 个。" };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of rawList) {
    if (!SAFE_KEY_RE.test(k)) {
      return { keys: [], error: `参数键「${k}」格式无效，仅允许字母、数字、下划线或连字符。` };
    }
    if (isSensitiveQueryKey(k)) {
      return { keys: [], error: `安全拦截：禁止透传敏感参数键「${k}」。` };
    }
    const lower = k.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(k);
  }
  return { keys: out, error: null };
}

export function sumAbWeights(variants: ReadonlyArray<{ weight: string | number }>): number {
  let sum = 0;
  for (const v of variants) {
    const n = typeof v.weight === "number" ? v.weight : Number(String(v.weight).trim());
    if (Number.isInteger(n) && n > 0) sum += n;
  }
  return sum;
}

export function validateAbVariants(
  variants: ReadonlyArray<{ key: string; weight: string | number; url: string }>,
): { valid: boolean; total: number; error: string | null } {
  if (variants.length < 2 || variants.length > 5) {
    return { valid: false, total: sumAbWeights(variants), error: "A/B 分流开启时需配置 2–5 个分支。" };
  }
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i];
    if (!v) continue;
    const key = v.key.trim();
    if (!key || Array.from(key).length > 16) {
      return { valid: false, total, error: `第 ${i + 1} 个分支键需为 1–16 个字符。` };
    }
    if (seen.has(key)) {
      return { valid: false, total, error: `分支键「${key}」重复（已忽略首尾空白）。` };
    }
    seen.add(key);
    const rawW = String(v.weight).trim();
    const w = Number(rawW);
    if (!rawW || !Number.isInteger(w) || w < 1 || w > 100) {
      return { valid: false, total, error: `分支「${key}」的权重需为 1–100 的整数。` };
    }
    total += w;
    const u = v.url.trim();
    if (!u || !/^https?:\/\//i.test(u)) {
      return { valid: false, total, error: `分支「${key}」的目标网址须以 http:// 或 https:// 开头。` };
    }
  }
  if (total !== 100) {
    return { valid: false, total, error: `各项权重总和必须等于 100%（当前 ${total}%）。` };
  }
  return { valid: true, total, error: null };
}

export function moveGeoRule<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const nextIndex = index + delta;
  if (index < 0 || index >= items.length || nextIndex < 0 || nextIndex >= items.length) {
    return [...items];
  }
  const copy = [...items];
  const [moved] = copy.splice(index, 1);
  if (moved === undefined) return copy;
  copy.splice(nextIndex, 0, moved);
  return copy;
}

export function createEmptySmartRoutingForm(): SmartRoutingFormState {
  return {
    smartEnabled: false,
    iosUrl: "",
    androidUrl: "",
    desktopUrl: "",
    geoRules: [],
    abEnabled: false,
    abStickyCookie: false,
    abVariants: [
      { key: "a", weight: "50", url: "" },
      { key: "b", weight: "50", url: "" },
    ],
    passthroughKeysText: "",
    attributionWindowDays: "30",
  };
}

export function smartRoutingFormFromRules(
  rules?: Record<string, unknown> | null,
): SmartRoutingFormState {
  const base = createEmptySmartRoutingForm();
  if (!rules || typeof rules !== "object") return base;
  base.smartEnabled = rules.smart_enabled === true;

  const dev = rules.mobile_deep_links as RoutingDevicesRule | undefined;
  if (dev && typeof dev === "object") {
    base.iosUrl = typeof dev.ios === "string" ? dev.ios : "";
    base.androidUrl = typeof dev.android === "string" ? dev.android : "";
    base.desktopUrl = typeof dev.desktop === "string" ? dev.desktop : "";
  }

  const geos = rules.geo_targets as RoutingGeoRule[] | undefined;
  if (Array.isArray(geos)) {
    base.geoRules = geos.map((g) => ({
      countriesText: Array.isArray(g.countries) ? g.countries.join(", ") : "",
      regionsText: Array.isArray(g.regions) ? g.regions.join(", ") : "",
      url: typeof g.url === "string" ? g.url : "",
    }));
  }

  const ab = rules.ab_testing as RoutingAbRule | undefined;
  if (ab && typeof ab === "object") {
    base.abEnabled = ab.enabled === true;
    base.abStickyCookie = ab.sticky_cookie === true;
    if (Array.isArray(ab.variants) && ab.variants.length > 0) {
      base.abVariants = ab.variants.map((v) => ({
        key: typeof v.key === "string" ? v.key : "",
        weight: typeof v.weight === "number" ? String(v.weight) : "",
        url: typeof v.url === "string" ? v.url : "",
      }));
    }
  }

  if (Array.isArray(rules.passthrough_keys)) {
    base.passthroughKeysText = rules.passthrough_keys
      .filter((k): k is string => typeof k === "string")
      .join(", ");
  }

  if (typeof rules.attribution_window_days === "number" && Number.isFinite(rules.attribution_window_days)) {
    base.attributionWindowDays = String(Math.round(rules.attribution_window_days));
  }

  return base;
}

export function hasArchivedSmartRules(rules?: Record<string, unknown> | null): boolean {
  if (!rules || typeof rules !== "object") return false;
  if (rules.smart_enabled === true) return false;
  const dev = rules.mobile_deep_links as RoutingDevicesRule | undefined;
  const hasDev = Boolean(dev && (dev.ios?.trim() || dev.android?.trim() || dev.desktop?.trim()));
  const hasGeo = Array.isArray(rules.geo_targets) && rules.geo_targets.length > 0;
  const ab = rules.ab_testing as RoutingAbRule | undefined;
  const hasAb = Boolean(ab && ab.enabled);
  const hasPt = Array.isArray(rules.passthrough_keys) && rules.passthrough_keys.length > 0;
  return hasDev || hasGeo || hasAb || hasPt;
}

export function buildSmartRoutingPatch(form: SmartRoutingFormState): {
  patch: Record<string, unknown>;
  error: string | null;
} {
  const patch: Record<string, unknown> = {};
  const ios = form.iosUrl.trim();
  const android = form.androidUrl.trim();
  const desktop = form.desktopUrl.trim();
  if (ios || android || desktop) {
    const dev: RoutingDevicesRule = {};
    if (ios) {
      if (!/^https:\/\//i.test(ios)) return { patch, error: "iOS 设备目标网址必须使用 https:// 协议。" };
      dev.ios = ios;
    }
    if (android) {
      if (!/^https:\/\//i.test(android)) return { patch, error: "Android 设备目标网址必须使用 https:// 协议。" };
      dev.android = android;
    }
    if (desktop) {
      if (!/^https:\/\//i.test(desktop)) return { patch, error: "桌面端目标网址必须使用 https:// 协议。" };
      dev.desktop = desktop;
    }
    patch.mobile_deep_links = dev;
  }

  const geoTargets: RoutingGeoRule[] = [];
  for (let i = 0; i < form.geoRules.length; i += 1) {
    const row = form.geoRules[i];
    if (!row) continue;
    const countries = row.countriesText
      .split(/[\s,，;；]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const regions = row.regionsText
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const u = row.url.trim();
    if (countries.length === 0 && regions.length === 0 && !u) continue;
    if (countries.length === 0) {
      return { patch, error: `第 ${i + 1} 条地域规则需至少填写一个 2 位 ISO 国家代码（如 CN、JP）。` };
    }
    for (const cc of countries) {
      if (!/^[A-Z]{2}$/.test(cc)) {
        return { patch, error: `第 ${i + 1} 条地域规则国家代码「${cc}」无效，需为 2 位大写字母。` };
      }
    }
    if (!u || !/^https?:\/\//i.test(u)) {
      return { patch, error: `第 ${i + 1} 条地域规则目标网址无效，须以 http:// 或 https:// 开头。` };
    }
    geoTargets.push({
      countries,
      ...(regions.length > 0 ? { regions } : {}),
      url: u,
    });
  }
  if (geoTargets.length > 0) {
    patch.geo_targets = geoTargets;
  }

  if (form.abEnabled) {
    const check = validateAbVariants(form.abVariants);
    if (!check.valid) {
      return { patch, error: check.error };
    }
    patch.ab_testing = {
      enabled: true,
      sticky_cookie: form.abStickyCookie,
      variants: form.abVariants.map((v) => ({
        key: v.key.trim(),
        weight: Number(v.weight.trim()),
        url: v.url.trim(),
      })),
    };
  }

  const pt = parsePassthroughKeys(form.passthroughKeysText);
  if (pt.error) return { patch, error: pt.error };
  if (pt.keys.length > 0) {
    patch.passthrough_keys = pt.keys;
  }

  const awRaw = form.attributionWindowDays.trim();
  if (awRaw) {
    const aw = Number(awRaw);
    if (!Number.isInteger(aw) || aw < 1 || aw > 365) {
      return { patch, error: "归因窗口需为 1–365 之间的整数天。" };
    }
    if (aw !== 30 || form.smartEnabled) {
      patch.attribution_window_days = aw;
    }
  }

  patch.smart_enabled = form.smartEnabled;
  return { patch, error: null };
}

export function hasAnySmartRuleInput(form: SmartRoutingFormState): boolean {
  return Boolean(
    form.smartEnabled ||
      form.iosUrl.trim() ||
      form.androidUrl.trim() ||
      form.desktopUrl.trim() ||
      form.geoRules.some((g) => g.countriesText.trim() || g.regionsText.trim() || g.url.trim()) ||
      form.abEnabled ||
      form.passthroughKeysText.trim(),
  );
}
