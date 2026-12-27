import fs from "node:fs";
import path from "node:path";
import type { APIRoute } from "astro";

function readAppVersion(): string {
  const envVer = (process.env.LINKETIC_VERSION || process.env.PUBLIC_APP_VERSION || "").trim();
  if (envVer) return envVer.replace(/^v/i, "");

  try {
    const versionFile = path.resolve(process.cwd(), "../../VERSION");
    const raw = fs.readFileSync(versionFile, "utf8").trim();
    if (raw) return raw.replace(/^v/i, "");
  } catch {
    // 若构建上下文不含根 VERSION 文件，回退至当前包版本
  }

  try {
    const pkgFile = path.resolve(process.cwd(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // 忽略异常
  }

  return "unknown";
}

const APP_VERSION = readAppVersion();

export const GET: APIRoute = () => {
  return new Response(
    JSON.stringify({
      status: "ok",
      service: "linketic-web",
      version: APP_VERSION,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
};
