import { defineConfig } from "astro/config";
import react from "@astrojs/react";

const apiTarget = process.env.CORE_API_ORIGIN || "http://127.0.0.1:18080";

/**
 * 严格前端隔离插件：在 dev 与 preview 模式下显式拦截员工前缀，
 * 返回 404 Problem Details JSON 与 no-store，禁止误转发至客户 API。
 */
function blockStaffPrefixPlugin() {
  const middleware = (req, res, next) => {
    const rawUrl = req.url || "";
    const pathname = rawUrl.split("?")[0] || "";
    if (
      pathname === "/api/v1/staff" ||
      pathname.startsWith("/api/v1/staff/") ||
      pathname === "/staff/auth" ||
      pathname.startsWith("/staff/auth/")
    ) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/problem+json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(
        JSON.stringify({
          type: "https://linketic.invalid/problems/not-found",
          title: "未找到资源",
          status: 404,
          detail: "官网前台不提供员工管理接口。",
        }),
      );
      return;
    }
    next();
  };

  return {
    name: "linketic-block-staff-prefix",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

const isDevOrPreview =
  process.argv.some((arg) => arg === "dev" || arg === "preview") ||
  process.env.NODE_ENV === "development";
// 生产静态构建默认使用规范构建占位 https://www.linketic.com（部署到其他域名时由 render-site 替换，严禁固化 127.0.0.1:4321）
const defaultSiteOrigin = isDevOrPreview
  ? "http://127.0.0.1:4321"
  : "https://www.linketic.com";

export default defineConfig({
  site: process.env.PUBLIC_SITE_ORIGIN || defaultSiteOrigin,
  output: "static",
  trailingSlash: "ignore",
  build: {
    assets: "linketic",
  },
  integrations: [react()],
  server: {
    host: "127.0.0.1",
    port: 4321,
  },
  vite: {
    plugins: [blockStaffPrefixPlugin()],
    server: {
      host: "127.0.0.1",
      port: 4321,
      strictPort: true,
      proxy: {
        "/api/v1": {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
    preview: {
      host: "127.0.0.1",
      port: 4321,
      strictPort: true,
      proxy: {
        "/api/v1": {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
  },
});
