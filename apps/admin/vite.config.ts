import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const STAFF_API_TARGET = process.env.LINKETIC_STAFF_API_URL ?? "http://127.0.0.1:18082";
const ALLOWED_API_PREFIX = /^\/(?:api\/v1\/staff|staff\/auth)(?:\/|$|\?)/i;

function rejectNonStaffApiPaths(
  req: { url?: string },
  res: {
    statusCode: number;
    setHeader: (name: string, value: string) => void;
    end: (body: string) => void;
  },
  next: () => void,
) {
  const url = req.url ?? "";
  if (/^\/api(?:\/|$|\?)/i.test(url) && !ALLOWED_API_PREFIX.test(url)) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/problem+json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(
      JSON.stringify({
        type: "https://linketic.invalid/problems/not-found",
        title: "接口不存在",
        status: 404,
        code: "not_found",
        detail: "平台运营后台仅允许代理 /api/v1/staff 与 /staff/auth，禁止访问客户 API。",
      }),
    );
    return;
  }
  next();
}

function adminIsolationPlugin(): Plugin {
  return {
    name: "linketic-admin-isolation",
    configureServer(server) {
      server.middlewares.use(rejectNonStaffApiPaths);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rejectNonStaffApiPaths);
    },
  };
}

// 严格隔离：仅代理 /api/v1/staff 与 /staff/auth 至独立员工端口 127.0.0.1:18082
const proxyConfig = {
  "/api/v1/staff": {
    target: STAFF_API_TARGET,
    changeOrigin: false,
    xfwd: true,
  },
  "/staff/auth": {
    target: STAFF_API_TARGET,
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
  plugins: [adminIsolationPlugin(), react(), tailwindcss()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 禁用递归吞入共享依赖，避免 react / jsx-runtime 被拉入非 React vendor 包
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
              name: "vendor-icons",
              priority: 30,
              test(id: string) {
                const pkg = extractNodeModulePackage(id);
                return pkg === "lucide-react";
              },
            },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    proxy: proxyConfig,
  },
  preview: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    proxy: proxyConfig,
  },
});
