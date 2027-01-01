import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const CORE_API_TARGET = process.env.LINKETIC_CORE_API_URL ?? "http://127.0.0.1:18080";
const STAFF_PATH_PATTERN = /^\/(?:api\/v1\/staff|staff\/auth)(?:\/|$|\?)/i;

function rejectStaffPaths(
  req: { url?: string },
  res: {
    statusCode: number;
    setHeader: (name: string, value: string) => void;
    end: (body: string) => void;
  },
  next: () => void,
) {
  const url = req.url ?? "";
  if (STAFF_PATH_PATTERN.test(url)) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/problem+json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(
      JSON.stringify({
        type: "https://linketic.invalid/problems/not-found",
        title: "资源不存在",
        status: 404,
        code: "not_found",
        detail: "用户控制台入口不提供平台运营管理接口。",
      }),
    );
    return;
  }
  next();
}

function dashboardIsolationPlugin(): Plugin {
  return {
    name: "linketic-dashboard-isolation",
    configureServer(server) {
      server.middlewares.use(rejectStaffPaths);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rejectStaffPaths);
    },
  };
}

const proxyConfig = {
  "/api/v1": {
    target: CORE_API_TARGET,
    changeOrigin: false,
    xfwd: true,
  },
};

function extractNodeModulePackage(id: string): string | null {
  const normalized = id.replace(/\\/g, "/");
  const marker = "/node_modules/";
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? null;
}

export default defineConfig({
  plugins: [dashboardIsolationPlugin(), react(), tailwindcss()],
  build: {
    rolldownOptions: {
      treeshake: {
        // 避免仅引用 @linketic/ui 其他组件时因 barrel 文件保守保留对 vendor-qr 的空副作用 import
        moduleSideEffects(id: string) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("/packages/ui/src/components/QrCodeSvg.tsx")) {
            return false;
          }
          const pkg = extractNodeModulePackage(normalized);
          if (pkg === "qrcode" || pkg === "jsqr") {
            return false;
          }
          return true;
        },
      },
      output: {
        codeSplitting: {
          // 禁用递归吞入共享依赖，避免 react / jsx-runtime 被拉入 vendor-charts 或 vendor-qr 造成首屏预加载
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "vendor-react",
              priority: 50,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return (
                  pkg === "react" ||
                  pkg === "react-dom" ||
                  pkg === "scheduler" ||
                  pkg === "use-sync-external-store"
                );
              },
            },
            {
              name: "vendor-tanstack",
              priority: 40,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return Boolean(pkg && pkg.startsWith("@tanstack/"));
              },
            },
            {
              name: "vendor-geo",
              priority: 30,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return (
                  pkg === "d3-geo" ||
                  pkg === "topojson-client" ||
                  pkg === "world-atlas" ||
                  pkg === "cobe"
                );
              },
            },
            {
              name: "vendor-charts",
              priority: 25,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return Boolean(
                  pkg &&
                    (pkg === "recharts" ||
                      pkg.startsWith("d3-") ||
                      pkg === "internmap" ||
                      pkg === "victory-vendor" ||
                      pkg === "@reduxjs/toolkit" ||
                      pkg === "react-redux" ||
                      pkg === "redux" ||
                      pkg === "redux-thunk" ||
                      pkg === "reselect" ||
                      pkg === "immer" ||
                      pkg === "es-toolkit" ||
                      pkg === "eventemitter3" ||
                      pkg === "decimal.js-light" ||
                      pkg === "tiny-invariant"),
                );
              },
            },
            {
              name: "vendor-qr",
              priority: 20,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return pkg === "qrcode" || pkg === "dijkstrajs" || pkg === "jsqr";
              },
            },
            {
              name: "vendor-dnd",
              priority: 20,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return Boolean(pkg && pkg.startsWith("@dnd-kit/"));
              },
            },
            {
              name: "vendor-md",
              priority: 20,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return pkg === "marked" || pkg === "dompurify";
              },
            },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: proxyConfig,
  },
  preview: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: proxyConfig,
  },
});
