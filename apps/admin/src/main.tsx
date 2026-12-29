import { StrictMode, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { BrandAssetsProvider, Toaster, type BrandMeta } from "@linketic/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  applyBrandDomHints,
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

  // 监听上传中心主动更新事件
  useEffect(() => {
    const onBrandUpdated = (event: Event) => {
      const detail = (event as CustomEvent<BrandBootstrapMeta>).detail;
      if (detail && typeof detail === "object") {
        setBootstrapMeta(detail);
      } else {
        setBootstrapMeta(readAdminBootstrapBrand());
      }
    };
    window.addEventListener("lk-admin-brand-updated", onBrandUpdated);
    return () => {
      window.removeEventListener("lk-admin-brand-updated", onBrandUpdated);
    };
  }, []);

  const liveBrandName = overviewBrandQuery.data?.settings_summary?.brand_name;
  const liveBrandAssets = brandAssetsQuery.data?.brand_assets;

  const resolvedMeta = useMemo<BrandBootstrapMeta | null>(() => {
    const hasLive = Boolean(liveBrandName || liveBrandAssets);
    if (!hasLive) return bootstrapMeta;
    return {
      brand_name: liveBrandName || bootstrapMeta?.brand_name || "Linketic",
      brand_assets: liveBrandAssets
        ? {
            logo_light_url: liveBrandAssets.logo_light_url || undefined,
            logo_dark_url: liveBrandAssets.logo_dark_url || undefined,
            favicon_url: liveBrandAssets.favicon_url || undefined,
            og_image_url: liveBrandAssets.og_image_url || undefined,
            footer_qr_1_url: liveBrandAssets.footer_qr_1_url || undefined,
            footer_qr_2_url: liveBrandAssets.footer_qr_2_url || undefined,
          }
        : bootstrapMeta?.brand_assets,
    };
  }, [bootstrapMeta, liveBrandName, liveBrandAssets]);

  // 真实员工接口返回更新数据时覆盖并回写 window.__LINKETIC_BRAND__ 与 localStorage("lk_brand_meta")
  useEffect(() => {
    if (!liveBrandName && !liveBrandAssets) return;
    if (!resolvedMeta) return;
    syncAdminBootstrapBrand(resolvedMeta);
  }, [liveBrandName, liveBrandAssets, resolvedMeta]);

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
    () => toUiBrandMeta(resolvedMeta),
    [resolvedMeta],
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
