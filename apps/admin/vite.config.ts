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

export default defineConfig({
  plugins: [adminIsolationPlugin(), react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/@tanstack/")) {
            return "vendor-tanstack";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          return undefined;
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
