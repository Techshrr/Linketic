import { StrictMode, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { BrandAssetsProvider, Toaster, type BrandMeta } from "@linketic/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  applyBrandDomHints,
  isSameBrandBootstrapMeta,
  readAdminBootstrapBrand,
  syncAdminBootstrapBrand,
  toUiBrandMeta,
  type BrandBootstrapMeta,
} from "./components/brandBootstrap";
import { StaffAuthProvider, useStaffAuth } from "./lib/staffAuth";
import { staffFetch } from "./lib/staffClient";
import type { BrandAssetsResponse } from "./components/BrandAssetUploader";
import { router } from "./routes";
import "./index.css";

const PRELOAD_RETRY_KEY = "lk_admin_preload_retry";
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (event) => {
    try {
      if (window.sessionStorage.getItem(PRELOAD_RETRY_KEY) === "1") {
        return;
      }
      window.sessionStorage.setItem(PRELOAD_RETRY_KEY, "1");
      event.preventDefault();
      window.location.reload();
    } catch {
      // 存储受限时不强行循环刷新，交由错误边界提示手动刷新
    }
  });
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: false,
    },
  },
});

/**
 * 隔离域品牌上下文桥接器（0ms 零闪烁）：
 * - 第 0 帧同步从 window.__LINKETIC_BRAND__ / localStorage("lk_brand_meta") 读取品牌资产注入 BrandAssetsProvider，
 *   确保未登录的 /login 与刷新后台任意页面首帧即直出用户自定义 Logo；
 * - 禁用默认 /api/v1/meta 自动拉取（运营后台仅允许请求 /api/v1/staff/*）；
 * - 登录后从 /api/v1/staff/settings/brand-assets 与 /api/v1/staff/overview 取得最新权威数据时覆盖并回写本地引导缓存；
 * - 监听主题切换与上传中心事件，实时同步 data-has-brand-logo 属性与全局 Logo / Favicon。
 */
function AdminBrandBridge({ children }: { children: ReactNode }) {
  const { staff, role } = useStaffAuth();
  const [bootstrapMeta, setBootstrapMeta] = useState<BrandBootstrapMeta | null>(() =>
    readAdminBootstrapBrand(),
  );

  const canReadAssets = Boolean(
    staff && (role === "super_admin" || role === "ops" || role === "security"),
  );

  const brandAssetsQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "brand-assets"],
    queryFn: () =>
      staffFetch<BrandAssetsResponse>("/api/v1/staff/settings/brand-assets"),
    enabled: canReadAssets,
    staleTime: 60_000,
  });

  const overviewBrandQuery = useQuery({
    queryKey: ["staff", role ?? "anon", "overview"],
    queryFn: () =>
      staffFetch<{ settings_summary?: { brand_name?: string } }>(
        "/api/v1/staff/overview",
      ),
    enabled: Boolean(staff),
    staleTime: 30_000,
  });

  // 监听上传中心主动更新事件（结构等价短路，避免冗余 setState）
  useEffect(() => {
    const onBrandUpdated = (event: Event) => {
      const detail = (event as CustomEvent<BrandBootstrapMeta>).detail;
      const next =
        detail && typeof detail === "object"
          ? detail
          : readAdminBootstrapBrand();
      setBootstrapMeta((prev) => (isSameBrandBootstrapMeta(prev, next) ? prev : next));
    };
    window.addEventListener("lk-admin-brand-updated", onBrandUpdated);
    return () => {
      window.removeEventListener("lk-admin-brand-updated", onBrandUpdated);
    };
  }, []);

  const liveBrandName = overviewBrandQuery.data?.settings_summary?.brand_name;
  const liveBrandAssets = brandAssetsQuery.data?.brand_assets;
  const hasLiveBrand = Boolean(liveBrandName || liveBrandAssets);
  const bootAssets = bootstrapMeta?.brand_assets;

  const hasResolvedMeta = hasLiveBrand || bootstrapMeta !== null;
  const hasResolvedAssets = hasLiveBrand
    ? Boolean(liveBrandAssets || bootAssets)
    : Boolean(bootAssets);
  const resolvedBrandName = hasLiveBrand
    ? liveBrandName || bootstrapMeta?.brand_name || "Linketic"
    : bootstrapMeta?.brand_name;
  const resolvedLogoLightUrl =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.logo_light_url
      : bootAssets?.logo_light_url) || undefined;
  const resolvedLogoDarkUrl =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.logo_dark_url
      : bootAssets?.logo_dark_url) || undefined;
  const resolvedFaviconUrl =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.favicon_url
      : bootAssets?.favicon_url) || undefined;
  const resolvedOgImageUrl =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.og_image_url
      : bootAssets?.og_image_url) || undefined;
  const resolvedFooterQr1Url =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.footer_qr_1_url
      : bootAssets?.footer_qr_1_url) || undefined;
  const resolvedFooterQr2Url =
    (hasLiveBrand && liveBrandAssets
      ? liveBrandAssets.footer_qr_2_url
      : bootAssets?.footer_qr_2_url) || undefined;

  const resolvedMeta = useMemo<BrandBootstrapMeta | null>(() => {
    if (!hasResolvedMeta) return null;
    return {
      brand_name: resolvedBrandName,
      brand_assets: hasResolvedAssets
        ? {
            logo_light_url: resolvedLogoLightUrl,
            logo_dark_url: resolvedLogoDarkUrl,
            favicon_url: resolvedFaviconUrl,
            og_image_url: resolvedOgImageUrl,
            footer_qr_1_url: resolvedFooterQr1Url,
            footer_qr_2_url: resolvedFooterQr2Url,
          }
        : undefined,
    };
  }, [
    hasResolvedMeta,
    hasResolvedAssets,
    resolvedBrandName,
    resolvedLogoLightUrl,
    resolvedLogoDarkUrl,
    resolvedFaviconUrl,
    resolvedOgImageUrl,
    resolvedFooterQr1Url,
    resolvedFooterQr2Url,
  ]);

  // 真实员工接口返回更新数据时覆盖并回写缓存（禁用回播事件，彻底切断自激循环）
  useEffect(() => {
    if (!hasLiveBrand || !resolvedMeta) return;
    syncAdminBootstrapBrand(resolvedMeta, { emitEvent: false });
  }, [hasLiveBrand, resolvedMeta]);

  // 主题切换时实时重算 data-has-brand-logo（兼容仅上传单模式 Logo 场景）
  useEffect(() => {
    applyBrandDomHints(resolvedMeta?.brand_assets);
    if (typeof document === "undefined") return;
    const syncOnTheme = () => {
      applyBrandDomHints(resolvedMeta?.brand_assets);
    };
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "data-theme") {
          syncOnTheme();
          break;
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener("lk-theme-change", syncOnTheme);
    return () => {
      observer.disconnect();
      window.removeEventListener("lk-theme-change", syncOnTheme);
    };
  }, [resolvedMeta]);

  const initialMeta = useMemo<BrandMeta | null>(
    () =>
      toUiBrandMeta(
        hasResolvedMeta
          ? {
              brand_name: resolvedBrandName,
              brand_assets: hasResolvedAssets
                ? {
                    logo_light_url: resolvedLogoLightUrl,
                    logo_dark_url: resolvedLogoDarkUrl,
                    favicon_url: resolvedFaviconUrl,
                    og_image_url: resolvedOgImageUrl,
                    footer_qr_1_url: resolvedFooterQr1Url,
                    footer_qr_2_url: resolvedFooterQr2Url,
                  }
                : undefined,
            }
          : null,
      ),
    [
      hasResolvedMeta,
      hasResolvedAssets,
      resolvedBrandName,
      resolvedLogoLightUrl,
      resolvedLogoDarkUrl,
      resolvedFaviconUrl,
      resolvedOgImageUrl,
      resolvedFooterQr1Url,
      resolvedFooterQr2Url,
    ],
  );

  return (
    <BrandAssetsProvider initialMeta={initialMeta} disableAutoFetch>
      {children}
    </BrandAssetsProvider>
  );
}

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("未找到 #root 挂载节点");
}

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <StaffAuthProvider>
          <AdminBrandBridge>
            <RouterProvider router={router} />
            <Toaster />
          </AdminBrandBridge>
        </StaffAuthProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
