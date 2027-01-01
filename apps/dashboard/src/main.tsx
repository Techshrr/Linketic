import { StrictMode, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { BrandAssetsProvider, Toaster } from "@linketic/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AuthProvider, useAuth } from "./lib/auth";
import { ScopeProvider } from "./lib/scope";
import { router } from "./routes";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 15_000,
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: false,
    },
  },
});

function BrandAssetsBridge({ children }: { children: ReactNode }) {
  const { meta } = useAuth();
  const hasBrandPayload = Boolean(meta && (meta.brand_name || meta.brand_assets));
  const brandName = meta?.brand_name;
  const hasBrandAssets = Boolean(meta?.brand_assets);
  const logoLightUrl = meta?.brand_assets?.logo_light_url;
  const logoDarkUrl = meta?.brand_assets?.logo_dark_url;
  const faviconUrl = meta?.brand_assets?.favicon_url;
  const ogImageUrl = meta?.brand_assets?.og_image_url;
  const footerQr1Url = meta?.brand_assets?.footer_qr_1_url;
  const footerQr2Url = meta?.brand_assets?.footer_qr_2_url;

  const initialMeta = useMemo(
    () =>
      hasBrandPayload
        ? {
            brand_name: brandName,
            brand_assets: hasBrandAssets
              ? {
                  logo_light_url: logoLightUrl,
                  logo_dark_url: logoDarkUrl,
                  favicon_url: faviconUrl,
                  og_image_url: ogImageUrl,
                  footer_qr_1_url: footerQr1Url,
                  footer_qr_2_url: footerQr2Url,
                }
              : undefined,
          }
        : undefined,
    [
      hasBrandPayload,
      brandName,
      hasBrandAssets,
      logoLightUrl,
      logoDarkUrl,
      faviconUrl,
      ogImageUrl,
      footerQr1Url,
      footerQr2Url,
    ],
  );

  return (
    <BrandAssetsProvider disableAutoFetch initialMeta={initialMeta}>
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
        <ScopeProvider initialRegion="global" queryClient={queryClient}>
          <AuthProvider>
            <BrandAssetsBridge>
              <RouterProvider router={router} />
              <Toaster />
            </BrandAssetsBridge>
          </AuthProvider>
        </ScopeProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
