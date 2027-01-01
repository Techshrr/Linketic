import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export type BrandThemeMode = "light" | "dark";

export interface BrandAssets {
  logo_light_url?: string;
  logo_dark_url?: string;
  favicon_url?: string;
  og_image_url?: string;
  footer_qr_1_url?: string;
  footer_qr_2_url?: string;
}

export interface BrandMeta {
  brand_name?: string;
  brand_assets?: BrandAssets;
}

export interface BrandAssetsContextValue {
  /** 当前展示品牌名称（默认回落「Linketic」） */
  brandName: string;
  /** 经协议校验后的品牌资源地址 */
  brandAssets: BrandAssets;
  /** 是否正在拉取远程 /api/v1/meta */
  loading: boolean;
  /** 拉取失败时的错误信息（成功或未触发时为 null） */
  error: string | null;
  /** 主动重新拉取最新 /api/v1/meta */
  refresh: () => Promise<void>;
}

export interface BrandAssetsProviderProps {
  /** 服务端或父应用已取得的初始元信息，传入后可免首屏闪烁 */
  initialMeta?: BrandMeta | null;
  /** 自定义元数据端点（默认同源 /api/v1/meta） */
  fetchUrl?: string;
  /** 是否禁用自动拉取（例如纯本地 Storybook / 静态演示场景） */
  disableAutoFetch?: boolean;
  /** 延后读取引导数据至客户端 layoutEffect（用于 Astro SSR 岛屿防 React Hydration #418） */
  deferBootstrapToEffect?: boolean;
  children: ReactNode;
}

export const DEFAULT_BRAND_NAME = "Linketic";
export const BRAND_META_STORAGE_KEY = "lk_brand_meta";
export const BRAND_LOGO_ATTR = "data-has-brand-logo";
const DEFAULT_META_ENDPOINT = "/api/v1/meta";

type BrandBootstrapWindow = Window & {
  __LINKETIC_BRAND__?: BrandMeta;
};

const BrandAssetsContext = createContext<BrandAssetsContextValue | null>(null);

const metaCache = new Map<string, BrandMeta>();
const inflightRequests = new Map<string, Promise<BrandMeta>>();

/** 校验品牌素材 URL：仅放行 http(s) 与同源单斜杠相对路径，阻断危险协议 */
export function sanitizeBrandAssetUrl(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeBrandAssets(assets?: BrandAssets | null): BrandAssets {
  return {
    logo_light_url: sanitizeBrandAssetUrl(assets?.logo_light_url),
    logo_dark_url: sanitizeBrandAssetUrl(assets?.logo_dark_url),
    favicon_url: sanitizeBrandAssetUrl(assets?.favicon_url),
    og_image_url: sanitizeBrandAssetUrl(assets?.og_image_url),
    footer_qr_1_url: sanitizeBrandAssetUrl(assets?.footer_qr_1_url),
    footer_qr_2_url: sanitizeBrandAssetUrl(assets?.footer_qr_2_url),
  };
}

function normalizeBrandName(raw?: string | null): string {
  if (typeof raw !== "string") return DEFAULT_BRAND_NAME;
  const trimmed = raw.trim();
  return trimmed || DEFAULT_BRAND_NAME;
}

function hasUsableBrandMeta(raw?: unknown): raw is BrandMeta {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as BrandMeta;
  return Boolean(
    (typeof candidate.brand_name === "string" && candidate.brand_name.trim()) ||
      (candidate.brand_assets && typeof candidate.brand_assets === "object"),
  );
}

function normalizeMeta(raw?: BrandMeta | null): BrandMeta {
  if (!raw || typeof raw !== "object") {
    return {
      brand_name: DEFAULT_BRAND_NAME,
      brand_assets: {},
    };
  }
  return {
    brand_name: normalizeBrandName(raw.brand_name),
    brand_assets: normalizeBrandAssets(raw.brand_assets),
  };
}

/** 结构等价比较两份规范化后的品牌元数据（含品牌名与全部 6 个资产 URL） */
export function isSameBrandMeta(
  a: BrandMeta | null | undefined,
  b: BrandMeta | null | undefined,
): boolean {
  if (a === b) return true;
  const normA = normalizeMeta(a);
  const normB = normalizeMeta(b);
  return (
    normA.brand_name === normB.brand_name &&
    (normA.brand_assets?.logo_light_url ?? "") === (normB.brand_assets?.logo_light_url ?? "") &&
    (normA.brand_assets?.logo_dark_url ?? "") === (normB.brand_assets?.logo_dark_url ?? "") &&
    (normA.brand_assets?.favicon_url ?? "") === (normB.brand_assets?.favicon_url ?? "") &&
    (normA.brand_assets?.og_image_url ?? "") === (normB.brand_assets?.og_image_url ?? "") &&
    (normA.brand_assets?.footer_qr_1_url ?? "") === (normB.brand_assets?.footer_qr_1_url ?? "") &&
    (normA.brand_assets?.footer_qr_2_url ?? "") === (normB.brand_assets?.footer_qr_2_url ?? "")
  );
}

/** 按当前主题解析应展示的品牌 Logo URL（深色优先 logo_dark_url 回落 logo_light_url） */
export function resolveActiveBrandLogoUrl(
  assets?: BrandAssets | null,
  theme?: BrandThemeMode,
): string | undefined {
  const mode = theme ?? readDocumentTheme();
  const light = sanitizeBrandAssetUrl(assets?.logo_light_url);
  const dark = sanitizeBrandAssetUrl(assets?.logo_dark_url);
  return mode === "dark" ? dark ?? light : light;
}

/** 同步 documentElement 的 data-has-brand-logo 属性以配合首屏防闪烁样式 */
function applyBrandLogoAttribute(
  assets?: BrandAssets | null,
  theme?: BrandThemeMode,
): void {
  if (typeof document === "undefined") return;
  const activeUrl = resolveActiveBrandLogoUrl(assets, theme);
  const currentAttr = document.documentElement.getAttribute(BRAND_LOGO_ATTR);
  if (activeUrl) {
    if (currentAttr !== "1") {
      document.documentElement.setAttribute(BRAND_LOGO_ATTR, "1");
    }
  } else if (currentAttr !== null) {
    document.documentElement.removeAttribute(BRAND_LOGO_ATTR);
  }
}

/** 同步读取首屏品牌引导数据：优先 window.__LINKETIC_BRAND__，其次 localStorage("lk_brand_meta") */
export function readBootstrapBrandMeta(): BrandMeta | null {
  if (typeof window === "undefined") return null;
  const winBrand = (window as BrandBootstrapWindow).__LINKETIC_BRAND__;
  if (hasUsableBrandMeta(winBrand)) {
    return normalizeMeta(winBrand);
  }
  try {
    const raw = window.localStorage.getItem(BRAND_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (hasUsableBrandMeta(parsed)) {
      return normalizeMeta(parsed);
    }
  } catch {
    // 兼容禁用 Web Storage 或隐私浏览模式
  }
  return null;
}

/** 安全回写 window.__LINKETIC_BRAND__、localStorage("lk_brand_meta") 与 data-has-brand-logo */
export function syncBootstrapBrandMeta(
  meta: BrandMeta | null | undefined,
  theme?: BrandThemeMode,
): void {
  if (typeof window === "undefined") return;
  const normalized = normalizeMeta(meta);
  const win = window as BrandBootstrapWindow & { __LINKETIC_BRAND__?: Record<string, unknown> };
  const prev =
    win.__LINKETIC_BRAND__ && typeof win.__LINKETIC_BRAND__ === "object"
      ? (win.__LINKETIC_BRAND__ as Record<string, unknown>)
      : {};
  // 保留同一引导对象上的非品牌字段（如 site_appearance）
  const serialized: Record<string, unknown> = {
    ...prev,
    brand_name: normalized.brand_name ?? DEFAULT_BRAND_NAME,
    brand_assets: {
      logo_light_url: normalized.brand_assets?.logo_light_url ?? "",
      logo_dark_url: normalized.brand_assets?.logo_dark_url ?? "",
      favicon_url: normalized.brand_assets?.favicon_url ?? "",
      og_image_url: normalized.brand_assets?.og_image_url ?? "",
      footer_qr_1_url: normalized.brand_assets?.footer_qr_1_url ?? "",
      footer_qr_2_url: normalized.brand_assets?.footer_qr_2_url ?? "",
    },
  };
  const serializedJson = JSON.stringify(serialized);
  let prevWindowJson: string | null = null;
  try {
    prevWindowJson = JSON.stringify(win.__LINKETIC_BRAND__ ?? null);
  } catch {
    prevWindowJson = null;
  }
  const winChanged = prevWindowJson !== serializedJson;
  if (winChanged) {
    win.__LINKETIC_BRAND__ = serialized;
  }

  let prevStorageRaw: string | null = null;
  let canReadStorage = true;
  try {
    prevStorageRaw = window.localStorage.getItem(BRAND_META_STORAGE_KEY);
  } catch {
    canReadStorage = false;
  }
  const storageChanged = canReadStorage && prevStorageRaw !== serializedJson;
  if (storageChanged) {
    try {
      window.localStorage.setItem(BRAND_META_STORAGE_KEY, serializedJson);
    } catch {
      // 兼容禁用 Web Storage 或隐私浏览模式
    }
  }
  if (winChanged || storageChanged) {
    applyBrandLogoAttribute(normalized.brand_assets, theme);
    if (normalized.brand_assets?.favicon_url) {
      applyFavicon(normalized.brand_assets.favicon_url);
    }
  }
}

/** 读取当前文档主题（SSR 安全，默认 light） */
export function readDocumentTheme(): BrandThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/** 订阅 documentElement data-theme 变更与 lk-theme-change 自定义事件 */
export function subscribeDocumentTheme(onChange: (theme: BrandThemeMode) => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let current = readDocumentTheme();
  const notify = () => {
    const next = readDocumentTheme();
    if (next !== current) {
      current = next;
      onChange(next);
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes" && mutation.attributeName === "data-theme") {
        notify();
        break;
      }
    }
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });

  const handleThemeEvent = (event: Event) => {
    const detailTheme = (event as CustomEvent<{ theme?: unknown }>).detail?.theme;
    if (detailTheme === "dark" || detailTheme === "light") {
      if (detailTheme !== current) {
        current = detailTheme;
        onChange(detailTheme);
      }
      return;
    }
    notify();
  };

  window.addEventListener("lk-theme-change", handleThemeEvent);

  return () => {
    observer.disconnect();
    window.removeEventListener("lk-theme-change", handleThemeEvent);
  };
}

function applyFavicon(faviconUrl?: string): void {
  if (typeof document === "undefined" || !faviconUrl) return;
  const safeUrl = sanitizeBrandAssetUrl(faviconUrl);
  if (!safeUrl) return;

  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.setAttribute("data-lk-brand-favicon", "true");
    document.head.appendChild(link);
  }
  if (!/\.svg(?:$|\?)/i.test(safeUrl)) {
    link.removeAttribute("type");
  }
  if (link.getAttribute("href") !== safeUrl) {
    link.setAttribute("href", safeUrl);
  }
}

async function fetchBrandMeta(endpoint: string, bypassCache: boolean): Promise<BrandMeta> {
  if (!bypassCache && metaCache.has(endpoint)) {
    return metaCache.get(endpoint)!;
  }
  if (!bypassCache && inflightRequests.has(endpoint)) {
    return inflightRequests.get(endpoint)!;
  }

  const request = fetch(endpoint, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
  })
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(`品牌元信息加载失败（HTTP ${res.status}）`);
      }
      const data = (await res.json()) as BrandMeta;
      const normalized = normalizeMeta(data);
      metaCache.set(endpoint, normalized);
      syncBootstrapBrandMeta(normalized);
      return normalized;
    })
    .finally(() => {
      inflightRequests.delete(endpoint);
    });

  inflightRequests.set(endpoint, request);
  return request;
}

/**
 * 品牌资产上下文提供者：
 * - 首帧按 initialMeta -> 内存缓存 -> bootstrap(window.__LINKETIC_BRAND__ / localStorage) -> 默认值 同步初始化，实现 0ms 零闪烁；
 * - 缓存 brand_name 与 brand_assets（含 logo、favicon、og_image 与 footer 二维码）；
 * - 监听 data-theme，实时同步 html[data-has-brand-logo] 与 <link rel="icon">。
 */
export function BrandAssetsProvider({
  initialMeta,
  fetchUrl = DEFAULT_META_ENDPOINT,
  disableAutoFetch = false,
  deferBootstrapToEffect = false,
  children,
}: BrandAssetsProviderProps) {
  const hasInitialMeta = hasUsableBrandMeta(initialMeta);

  const [meta, setMeta] = useState<BrandMeta>(() => {
    if (hasInitialMeta) {
      return normalizeMeta(initialMeta);
    }
    const cached = metaCache.get(fetchUrl);
    if (cached) return cached;
    if (!deferBootstrapToEffect) {
      const bootstrapped = readBootstrapBrandMeta();
      if (bootstrapped) return bootstrapped;
    }
    return normalizeMeta(null);
  });

  useIsomorphicLayoutEffect(() => {
    if (!deferBootstrapToEffect || hasInitialMeta) return;
    const bootstrapped = readBootstrapBrandMeta();
    if (bootstrapped) {
      metaCache.set(fetchUrl, bootstrapped);
      setMeta((prev) => (isSameBrandMeta(prev, bootstrapped) ? prev : bootstrapped));
      applyBrandLogoAttribute(bootstrapped.brand_assets, readDocumentTheme());
    }
  }, [deferBootstrapToEffect, hasInitialMeta, fetchUrl]);

  const [loading, setLoading] = useState<boolean>(
    () => !disableAutoFetch && !hasInitialMeta && !metaCache.has(fetchUrl),
  );
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<BrandThemeMode>(() => readDocumentTheme());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 外部更新 initialMeta 时同步内存缓存、bootstrap 持久化与状态（等价短路防震荡）
  useEffect(() => {
    if (!hasInitialMeta) return;
    const normalized = normalizeMeta(initialMeta);
    const cached = metaCache.get(fetchUrl);
    if (!cached || !isSameBrandMeta(cached, normalized)) {
      metaCache.set(fetchUrl, normalized);
    }
    syncBootstrapBrandMeta(normalized, readDocumentTheme());
    setMeta((prev) => (isSameBrandMeta(prev, normalized) ? prev : normalized));
    setError((prev) => (prev === null ? prev : null));
    setLoading((prev) => (prev === false ? prev : false));
  }, [hasInitialMeta, initialMeta, fetchUrl]);

  const loadMeta = useCallback(
    async (bypassCache: boolean) => {
      if (typeof window === "undefined") return;
      setLoading(true);
      setError(null);
      try {
        const next = await fetchBrandMeta(fetchUrl, bypassCache);
        if (!mountedRef.current) return;
        setMeta((prev) => (isSameBrandMeta(prev, next) ? prev : next));
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : "品牌元信息加载失败");
      } finally {
        if (mountedRef.current) {
          setLoading(false);
        }
      }
    },
    [fetchUrl],
  );

  useEffect(() => {
    if (disableAutoFetch) return;
    if (hasInitialMeta) return;
    if (metaCache.has(fetchUrl)) {
      const cached = metaCache.get(fetchUrl)!;
      setMeta((prev) => (isSameBrandMeta(prev, cached) ? prev : cached));
      syncBootstrapBrandMeta(cached, readDocumentTheme());
      setLoading((prev) => (prev === false ? prev : false));
      return;
    }
    void loadMeta(false);
  }, [disableAutoFetch, hasInitialMeta, fetchUrl, loadMeta]);

  // 监听主题变化，实时同步 data-has-brand-logo 与 favicon
  useEffect(() => {
    setTheme(readDocumentTheme());
    return subscribeDocumentTheme((nextTheme) => {
      setTheme(nextTheme);
    });
  }, []);

  useEffect(() => {
    if (deferBootstrapToEffect && !hasInitialMeta && !metaCache.has(fetchUrl)) {
      return;
    }
    applyBrandLogoAttribute(meta.brand_assets, theme);
  }, [deferBootstrapToEffect, hasInitialMeta, fetchUrl, meta.brand_assets, theme]);

  const faviconUrl = meta.brand_assets?.favicon_url;
  useEffect(() => {
    if (!faviconUrl) return;
    applyFavicon(faviconUrl);
  }, [faviconUrl, theme]);

  const refresh = useCallback(async () => {
    await loadMeta(true);
  }, [loadMeta]);

  const value = useMemo<BrandAssetsContextValue>(
    () => ({
      brandName: normalizeBrandName(meta.brand_name),
      brandAssets: meta.brand_assets ?? {},
      loading,
      error,
      refresh,
    }),
    [meta.brand_name, meta.brand_assets, loading, error, refresh],
  );

  return (
    <BrandAssetsContext.Provider value={value}>
      {children}
    </BrandAssetsContext.Provider>
  );
}

const FALLBACK_CONTEXT_VALUE: BrandAssetsContextValue = {
  brandName: DEFAULT_BRAND_NAME,
  brandAssets: {},
  loading: false,
  error: null,
  refresh: async () => {},
};

/**
 * 读取当前品牌资产上下文（可在无 Provider 的独立场景安全回落默认值）。
 */
export function useBrandAssets(): BrandAssetsContextValue {
  const ctx = useContext(BrandAssetsContext);
  return ctx ?? FALLBACK_CONTEXT_VALUE;
}
