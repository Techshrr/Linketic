import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type BrandThemeMode = "light" | "dark";

export interface BrandAssets {
  logo_light_url?: string;
  logo_dark_url?: string;
  favicon_url?: string;
  og_image_url?: string;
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
  children: ReactNode;
}

export const DEFAULT_BRAND_NAME = "Linketic";
const DEFAULT_META_ENDPOINT = "/api/v1/meta";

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
  };
}

function normalizeBrandName(raw?: string | null): string {
  if (typeof raw !== "string") return DEFAULT_BRAND_NAME;
  const trimmed = raw.trim();
  return trimmed || DEFAULT_BRAND_NAME;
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
 * - 支持 initialMeta 直接注入（避免首屏闪烁）或自动拉取同源 /api/v1/meta；
 * - 缓存 brand_name 与 brand_assets（logo_light_url / logo_dark_url / favicon_url / og_image_url）；
 * - 监听 data-theme，在存在合法 favicon_url 时动态更新 <link rel="icon">。
 */
export function BrandAssetsProvider({
  initialMeta,
  fetchUrl = DEFAULT_META_ENDPOINT,
  disableAutoFetch = false,
  children,
}: BrandAssetsProviderProps) {
  const hasInitialMeta = Boolean(
    initialMeta && (initialMeta.brand_name || initialMeta.brand_assets),
  );

  const [meta, setMeta] = useState<BrandMeta>(() => {
    if (hasInitialMeta) {
      return normalizeMeta(initialMeta);
    }
    const cached = metaCache.get(fetchUrl);
    if (cached) return cached;
    return normalizeMeta(null);
  });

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

  // 外部更新 initialMeta 时同步缓存与状态
  useEffect(() => {
    if (!hasInitialMeta) return;
    const normalized = normalizeMeta(initialMeta);
    metaCache.set(fetchUrl, normalized);
    setMeta(normalized);
    setError(null);
    setLoading(false);
  }, [hasInitialMeta, initialMeta, fetchUrl]);

  const loadMeta = useCallback(
    async (bypassCache: boolean) => {
      if (typeof window === "undefined") return;
      setLoading(true);
      setError(null);
      try {
        const next = await fetchBrandMeta(fetchUrl, bypassCache);
        if (!mountedRef.current) return;
        setMeta(next);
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
      setMeta(metaCache.get(fetchUrl)!);
      setLoading(false);
      return;
    }
    void loadMeta(false);
  }, [disableAutoFetch, hasInitialMeta, fetchUrl, loadMeta]);

  // 监听主题变化，并在存在 favicon_url 时动态同步 <link rel="icon">
  useEffect(() => {
    setTheme(readDocumentTheme());
    return subscribeDocumentTheme((nextTheme) => {
      setTheme(nextTheme);
    });
  }, []);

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
