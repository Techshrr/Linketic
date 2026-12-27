import { StrictMode, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { BrandAssetsProvider, Toaster, type BrandMeta } from "@linketic/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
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
 * 隔离域品牌上下文桥接器：
 * - 禁用默认 /api/v1/meta 自动拉取（运营后台仅允许请求 /api/v1/staff/*）；
 * - 仅在已登录员工且有权限时从 /api/v1/staff/settings/brand-assets 与 /api/v1/staff/overview 读取最新品牌资产与名称；
 * - 当上传中心更新/删除品牌资产后 invalidateQueries 会自动触发全局 Logo 与 Favicon 热更新。
 */
function AdminBrandBridge({ children }: { children: ReactNode }) {
  const { staff, role } = useStaffAuth();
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

  const initialMeta = useMemo<BrandMeta | null>(() => {
    const brandName = overviewBrandQuery.data?.settings_summary?.brand_name;
    const brandAssets = brandAssetsQuery.data?.brand_assets;
    if (!brandName && !brandAssets) return null;
    return {
      brand_name: brandName || "Linketic",
      brand_assets: brandAssets
        ? {
            logo_light_url: brandAssets.logo_light_url || undefined,
            logo_dark_url: brandAssets.logo_dark_url || undefined,
            favicon_url: brandAssets.favicon_url || undefined,
            og_image_url: brandAssets.og_image_url || undefined,
          }
        : undefined,
    };
  }, [
    overviewBrandQuery.data?.settings_summary?.brand_name,
    brandAssetsQuery.data?.brand_assets,
  ]);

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
