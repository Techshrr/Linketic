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

export default defineConfig({
  plugins: [dashboardIsolationPlugin(), react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/recharts") || id.includes("node_modules/d3-") || id.includes("node_modules/victory-vendor")) {
            return "vendor-charts";
          }
          if (id.includes("node_modules/qrcode") || id.includes("node_modules/jsqr")) {
            return "vendor-qr";
          }
          if (id.includes("node_modules/@dnd-kit")) {
            return "vendor-dnd";
          }
          if (id.includes("node_modules/marked") || id.includes("node_modules/dompurify")) {
            return "vendor-md";
          }
          if (id.includes("node_modules/@tanstack")) {
            return "vendor-tanstack";
          }
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
            return "vendor-react";
          }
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
