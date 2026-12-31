import { StrictMode, type ReactNode } from "react";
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
  return (
    <BrandAssetsProvider
      disableAutoFetch
      initialMeta={
        hasBrandPayload && meta
          ? {
              brand_name: meta.brand_name,
              brand_assets: meta.brand_assets,
            }
          : undefined
      }
    >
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
