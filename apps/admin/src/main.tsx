import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { Toaster } from "@linketic/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { StaffAuthProvider } from "./lib/staffAuth";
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

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("未找到 #root 挂载节点");
}

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <StaffAuthProvider>
          <RouterProvider router={router} />
          <Toaster />
        </StaffAuthProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
